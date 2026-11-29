import { config } from '@rctf/config'
import { settings, type DatabaseClient, type EditableSettings } from '@rctf/db'
import { takeUnique } from '@rctf/db/util'
import { CompetitionMode, normalizeSponsorIcons } from '@rctf/types'
import { adventReleaseTimes } from '@rctf/util'
import { eq } from 'drizzle-orm'
import type { TypedRedis } from '../cache/scripts'

const VALUE_ID = 'value-0'
const RESOLVED_SETTINGS_CACHE_KEY = 'settings:resolved'
const RESOLVED_SETTINGS_CACHE_TTL = 60_000

export type SettingsPatch = {
  [K in keyof EditableSettings]?: EditableSettings[K] | null
}

export type ResolvedSettings = ReturnType<typeof resolveSettings>
export type CompetitionTiming = Pick<ResolvedSettings, 'startTime' | 'endTime'>

type CachedResolvedSettings = {
  version: 1
  defaultsSignature: string
  resolved: ResolvedSettings
}

export async function getSettings(
  db: DatabaseClient
): Promise<EditableSettings> {
  const row = await db
    .select()
    .from(settings)
    .where(eq(settings.id, VALUE_ID))
    .then(takeUnique)
  const data = row?.data ?? {}
  return data.sponsors
    ? { ...data, sponsors: data.sponsors.map(normalizeSponsorIcons) }
    : data
}

export function patchSettings(
  current: EditableSettings,
  patch: SettingsPatch
): EditableSettings {
  const updated: EditableSettings = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete updated[key as keyof EditableSettings]
    } else if (value !== undefined) {
      ;(updated as Record<string, unknown>)[key] = value
    }
  }

  return updated
}

export async function updateSettings(
  db: DatabaseClient,
  patch: SettingsPatch,
  redis?: TypedRedis
): Promise<EditableSettings> {
  const current = await getSettings(db)
  const updated = patchSettings(current, patch)

  await db
    .insert(settings)
    .values({ id: VALUE_ID, data: updated })
    .onConflictDoUpdate({
      target: settings.id,
      set: { data: updated },
    })

  if (redis) {
    await setCachedResolvedSettings(redis, resolveSettings(updated))
  }

  return updated
}

export function getConfigDefaults(): EditableSettings {
  return {
    ctfName: config.ctfName,
    homeContent: config.homeContent,
    startTime: config.startTime,
    endTime: config.endTime,
    sponsors: config.sponsors,
    meta: config.meta,
    faviconUrl: config.faviconUrl,
    logoLightUrl: config.logoLightUrl,
    logoDarkUrl: config.logoDarkUrl,
    modes: config.modes,
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

export function resolveModes(overrides: EditableSettings['modes']) {
  const advent = { ...config.modes.advent, ...overrides?.advent }
  const startTime =
    advent.startTime ?? Date.UTC(new Date().getUTCFullYear(), 11, 1)
  const releaseTimes = adventReleaseTimes(startTime, advent.releaseTime)
  return {
    advent: {
      enabled: advent.enabled,
      startTime,
      endTime: releaseTimes.at(-1)! + DAY_MS,
      releaseTimes,
    },
  }
}

export function resolveSettings(overrides: EditableSettings) {
  return {
    ctfName: overrides.ctfName ?? config.ctfName,
    homeContent: overrides.homeContent ?? config.homeContent,
    startTime: overrides.startTime ?? config.startTime,
    endTime: overrides.endTime ?? config.endTime,
    sponsors: overrides.sponsors ?? config.sponsors,
    meta: {
      description: overrides.meta?.description ?? config.meta.description,
      imageUrl: overrides.meta?.imageUrl ?? config.meta.imageUrl,
    },
    faviconUrl: overrides.faviconUrl ?? config.faviconUrl ?? null,
    logoLightUrl: (overrides.logoLightUrl ?? config.logoLightUrl) || null,
    logoDarkUrl: (overrides.logoDarkUrl ?? config.logoDarkUrl) || null,
    modes: resolveModes(overrides.modes),
  }
}

const getConfigDefaultsSignature = (): string =>
  JSON.stringify(getConfigDefaults())

const getCachedResolvedSettings = async (
  redis: TypedRedis
): Promise<ResolvedSettings | undefined> => {
  const cached = await redis.get(RESOLVED_SETTINGS_CACHE_KEY)
  if (!cached) {
    return undefined
  }

  try {
    const entry = JSON.parse(cached) as Partial<CachedResolvedSettings>
    if (
      entry.version !== 1 ||
      entry.defaultsSignature !== getConfigDefaultsSignature() ||
      !entry.resolved
    ) {
      await redis.del(RESOLVED_SETTINGS_CACHE_KEY)
      return undefined
    }

    return entry.resolved
  } catch {
    await redis.del(RESOLVED_SETTINGS_CACHE_KEY)
    return undefined
  }
}

const setCachedResolvedSettings = async (
  redis: TypedRedis,
  resolved: ResolvedSettings
): Promise<void> => {
  const entry: CachedResolvedSettings = {
    version: 1,
    defaultsSignature: getConfigDefaultsSignature(),
    resolved,
  }

  await redis.set(
    RESOLVED_SETTINGS_CACHE_KEY,
    JSON.stringify(entry),
    'PX',
    RESOLVED_SETTINGS_CACHE_TTL
  )
}

export const invalidateResolvedSettingsCache = async (
  redis: TypedRedis
): Promise<void> => {
  await redis.del(RESOLVED_SETTINGS_CACHE_KEY)
}

export async function getResolvedSettings(
  db: DatabaseClient,
  redis?: TypedRedis
): Promise<ResolvedSettings> {
  if (redis) {
    const cached = await getCachedResolvedSettings(redis)
    if (cached) {
      return cached
    }
  }

  const resolved = resolveSettings(await getSettings(db))
  if (redis) {
    await setCachedResolvedSettings(redis, resolved)
  }
  return resolved
}

export async function getCompetitionTiming(
  db: DatabaseClient,
  redis?: TypedRedis
): Promise<CompetitionTiming> {
  const { startTime, endTime } = await getResolvedSettings(db, redis)
  return { startTime, endTime }
}

// Timing window of a mode: jeopardy uses the global CTF window, advent its own calendar.
export async function getModeTiming(
  db: DatabaseClient,
  mode: CompetitionMode,
  redis?: TypedRedis
): Promise<CompetitionTiming> {
  return modeTimingFrom(await getResolvedSettings(db, redis), mode)
}

export const modeTimingFrom = (
  resolved: ResolvedSettings,
  mode: CompetitionMode
): CompetitionTiming => {
  if (mode === CompetitionMode.ADVENT) {
    const { startTime, endTime } = resolved.modes.advent
    return { startTime, endTime }
  }
  return { startTime: resolved.startTime, endTime: resolved.endTime }
}

// jeopardy is the core mode and always on; extra events are toggled in settings
export const modeEnabledIn = (
  resolved: ResolvedSettings,
  mode: CompetitionMode
): boolean => mode === CompetitionMode.JEOPARDY || resolved.modes[mode].enabled

export async function isModeEnabled(
  db: DatabaseClient,
  mode: CompetitionMode,
  redis?: TypedRedis
): Promise<boolean> {
  if (mode === CompetitionMode.JEOPARDY) return true
  return modeEnabledIn(await getResolvedSettings(db, redis), mode)
}
