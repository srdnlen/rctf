import { config } from '@rctf/config'
import { challenges, createDatabase, users } from '@rctf/db'
import {
  BadBody,
  BadEnded,
  BadNotStarted,
  CompetitionMode,
  GoodChallengesV2,
  GoodChallengeUpdateV2,
  GoodFlag,
  GoodUserDataV2,
  Permissions,
} from '@rctf/types'
import { adventReleaseTimes } from '@rctf/util'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import type { Hono } from 'hono'
import { cacheLeaderboardAndGraph } from '../../../../apps/api/src/cache/leaderboard'
import { calculateLeaderboard } from '../../../../apps/api/src/services/leaderboard-calculation'
import { createRedis } from '../../../../apps/api/src/util/redis'
import { getApp, request } from '../../app'
import {
  expectResponse,
  generateAuthToken,
  generateChallenge,
  generateRealTestUser,
} from '../../util'

const getDb = () => createDatabase(config.database.sql).db

let app: Hono<any>
let adminToken: string
const cleanups: Array<() => Promise<void>> = []
const adventIds: string[] = []
const originalModes = structuredClone(config.modes)
const originalEndTime = config.endTime

// Started ten days ago: doors 1-10 are open and the event runs until a day after door 25.
const ADVENT_START = Date.now() - 10 * 24 * 60 * 60 * 1000
const enableAdvent = () => {
  config.modes.advent = { enabled: true, startTime: ADVENT_START }
}

const putChallenge = (id: string, data: Record<string, unknown>) =>
  request(app, `/api/v2/admin/challs/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ data }),
  })

const adventChallenge = (day: number, flag: string) => ({
  name: `advent-${day}`,
  description: 'door',
  category: 'misc',
  author: 'santa',
  points: { min: 100, max: 500 },
  flags: [{ provider: 'flags/static', config: { flag } }],
  mode: CompetitionMode.ADVENT,
  adventDay: day,
})

const createAdvent = async (day: number) => {
  const id = `advent-test-${crypto.randomUUID()}`
  const flag = `flag{${crypto.randomUUID()}}`
  adventIds.push(id)
  const res = await putChallenge(id, adventChallenge(day, flag))
  return { id, flag, res }
}

const submit = async (token: string, id: string, flag: string) =>
  request(app, `/api/v1/challs/${encodeURIComponent(id)}/submit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ flag }),
  })

beforeAll(async () => {
  app = await getApp()
  enableAdvent()
  const admin = await generateRealTestUser(
    Permissions.challsRead | Permissions.challsWrite
  )
  cleanups.push(admin.cleanup)
  adminToken = await generateAuthToken(admin.user.id)
})

afterAll(async () => {
  config.modes = originalModes
  config.endTime = originalEndTime
  for (const cleanup of cleanups) {
    await cleanup()
  }
  if (adventIds.length > 0) {
    await getDb().delete(challenges).where(inArray(challenges.id, adventIds))
  }
})

describe('advent release times', () => {
  test('doors open one a day from the start time', () => {
    const times = adventReleaseTimes(Date.UTC(2025, 11, 1, 6))
    expect(times).toHaveLength(25)
    expect(times[0]).toBe(Date.UTC(2025, 11, 1, 6))
    expect(times[24]).toBe(Date.UTC(2025, 11, 25, 6))
  })

  test('door 1 opens at the first release time from the start', () => {
    const start = Date.UTC(2025, 11, 1, 6)
    expect(adventReleaseTimes(start, '17:30')[0]).toBe(
      Date.UTC(2025, 11, 1, 17, 30)
    )
    expect(adventReleaseTimes(start, '05:00')[0]).toBe(Date.UTC(2025, 11, 2, 5))
    expect(adventReleaseTimes(start, '06:00')[0]).toBe(start)
  })
})

describe('advent challenge admin rules', () => {
  // Konata never sends mode/adventDay: a placeholder reserves the ID, then the sync merges into it.
  test('a konata sync keeps the advent placeholder mode and day', async () => {
    const id = `advent-test-${crypto.randomUUID()}`
    adventIds.push(id)
    await expectResponse(
      await putChallenge(id, {
        mode: CompetitionMode.ADVENT,
        adventDay: 2,
        hidden: true,
      }),
      GoodChallengeUpdateV2
    )

    const res = await putChallenge(id, {
      name: 'Synced by konata',
      author: 'santa',
      category: 'misc',
      description: 'door',
      tags: [],
      files: [],
      points: { min: 100, max: 500 },
      flags: [{ provider: 'flags/static', config: { flag: 'flag{x}' } }],
      tiebreakEligible: true,
      hidden: false,
      sortWeight: 0,
      releaseTime: Date.UTC(2030, 0, 1),
      scoring: { kind: 'decay' },
      instancerConfig: null,
      adminBotConfig: null,
    })
    const body = await expectResponse(res, GoodChallengeUpdateV2)
    expect(body.data.mode).toBe(CompetitionMode.ADVENT)
    expect(body.data.adventDay).toBe(2)
    expect(body.data.releaseTime).toBe(ADVENT_START + 24 * 60 * 60 * 1000)
  })

  test('the mode can change after creation in both directions', async () => {
    const id = `advent-test-${crypto.randomUUID()}`
    adventIds.push(id)
    const { mode: _, adventDay: __, ...jeopardy } = adventChallenge(1, 'f')
    await expectResponse(
      await putChallenge(id, jeopardy),
      GoodChallengeUpdateV2
    )

    const toAdvent = await expectResponse(
      await putChallenge(id, { mode: CompetitionMode.ADVENT, adventDay: 3 }),
      GoodChallengeUpdateV2
    )
    expect(toAdvent.data.mode).toBe(CompetitionMode.ADVENT)
    expect(toAdvent.data.releaseTime).toBe(
      ADVENT_START + 2 * 24 * 60 * 60 * 1000
    )

    const back = await expectResponse(
      await putChallenge(id, { mode: CompetitionMode.JEOPARDY }),
      GoodChallengeUpdateV2
    )
    expect(back.data.mode).toBe(CompetitionMode.JEOPARDY)
    expect(back.data.adventDay).toBeNull()
  })

  test('derives releaseTime from the advent day', async () => {
    const { res } = await createAdvent(1)
    const body = await expectResponse(res, GoodChallengeUpdateV2)
    expect(body.data.adventDay).toBe(1)
    expect(body.data.releaseTime).toBe(ADVENT_START)
  })

  test('rejects a day already taken', async () => {
    const { res } = await createAdvent(1)
    await expectResponse(res, BadBody)
  })

  test('rejects advent challenges without a day', async () => {
    const id = `advent-test-${crypto.randomUUID()}`
    adventIds.push(id)
    const { adventDay: _, ...data } = adventChallenge(2, 'flag{x}')
    await expectResponse(await putChallenge(id, data), BadBody)
  })
})

describe('advent mode separation', () => {
  test('jeopardy and advent lists are disjoint', async () => {
    const jeopardy = await generateChallenge()
    cleanups.push(jeopardy.cleanup)
    const advent = await createAdvent(3)
    await expectResponse(advent.res, GoodChallengeUpdateV2)

    const jeopardyList = await expectResponse(
      await request(app, '/api/v2/challs', { method: 'GET' }),
      GoodChallengesV2
    )
    const adventList = await expectResponse(
      await request(app, '/api/v2/challs?mode=advent', { method: 'GET' }),
      GoodChallengesV2
    )

    const jeopardyIds = jeopardyList.data.map(c => c.id)
    const adventListIds = adventList.data.map(c => c.id)
    expect(jeopardyIds).toContain(jeopardy.challenge.id)
    expect(jeopardyIds).not.toContain(advent.id)
    expect(adventListIds).toContain(advent.id)
    expect(adventListIds).not.toContain(jeopardy.challenge.id)
    expect(adventList.data.find(c => c.id === advent.id)?.adventDay).toBe(3)
  })

  test('advent submits use the advent window, not the global one', async () => {
    const player = await generateRealTestUser()
    cleanups.push(player.cleanup)
    const token = await generateAuthToken(player.user.id)
    const jeopardy = await generateChallenge()
    cleanups.push(jeopardy.cleanup)
    const advent = await createAdvent(4)

    config.endTime = Date.now() - 1
    try {
      await expectResponse(
        await submit(token, jeopardy.challenge.id, jeopardy.challenge.flag),
        BadEnded
      )
      await expectResponse(
        await submit(token, advent.id, advent.flag),
        GoodFlag
      )
    } finally {
      config.endTime = originalEndTime
    }
  })

  test('a disabled mode is not reachable', async () => {
    const player = await generateRealTestUser()
    cleanups.push(player.cleanup)
    const token = await generateAuthToken(player.user.id)
    const advent = await createAdvent(5)

    config.modes.advent.enabled = false
    try {
      await expectResponse(
        await request(app, '/api/v2/challs?mode=advent', { method: 'GET' }),
        BadNotStarted
      )
      await expectResponse(
        await submit(token, advent.id, advent.flag),
        BadNotStarted
      )
    } finally {
      enableAdvent()
    }
  })
})

describe('advent leaderboard', () => {
  test('advent scores are cached apart from jeopardy', async () => {
    const db = getDb()
    const redis = await createRedis()
    const player = await generateRealTestUser()
    cleanups.push(player.cleanup)
    const token = await generateAuthToken(player.user.id)
    const advent = await createAdvent(6)
    await expectResponse(await submit(token, advent.id, advent.flag), GoodFlag)

    const jeopardyGraphBefore = await redis.hgetall('graph-data')

    const adventBoard = await calculateLeaderboard(
      db,
      redis,
      CompetitionMode.ADVENT
    )
    expect(adventBoard.users.map(u => u.id)).toContain(player.user.id)
    expect(adventBoard.challengeInfos.has(advent.id)).toBe(true)

    const jeopardyBoard = await calculateLeaderboard(db, redis)
    expect(jeopardyBoard.users.map(u => u.id)).not.toContain(player.user.id)
    expect(jeopardyBoard.challengeInfos.has(advent.id)).toBe(false)

    await cacheLeaderboardAndGraph(db, redis, jeopardyBoard)
    await cacheLeaderboardAndGraph(
      db,
      redis,
      adventBoard,
      CompetitionMode.ADVENT
    )

    const [row] = await db
      .select({
        score: users.score,
        globalRank: users.globalRank,
        adventScore: users.adventScore,
        adventGlobalRank: users.adventGlobalRank,
      })
      .from(users)
      .where(eq(users.id, player.user.id))
    expect(row!.score).toBe(0)
    expect(row!.globalRank).toBeNull()
    expect(row!.adventScore).toBeGreaterThan(0)
    expect(row!.adventGlobalRank).not.toBeNull()

    // jeopardy caching must not zero the advent challenge's score
    const [challengeRow] = await db
      .select({ solveCount: challenges.solveCount })
      .from(challenges)
      .where(eq(challenges.id, advent.id))
    expect(challengeRow!.solveCount).toBe(1)

    expect(await redis.hget('advent:graph-data', player.user.id)).not.toBeNull()
    expect(await redis.hget('graph-data', player.user.id)).toBeNull()
    expect(Object.keys(jeopardyGraphBefore)).not.toContain(player.user.id)

    const profile = await expectResponse(
      await request(app, `/api/v2/users/${player.user.id}`, { method: 'GET' }),
      GoodUserDataV2
    )
    expect(profile.data.modes.advent?.score).toBe(row!.adventScore)
    expect(profile.data.modes.jeopardy?.score).toBe(0)
    expect(profile.data.solves.map(s => s.mode)).toEqual([
      CompetitionMode.ADVENT,
    ])

    config.modes.advent.enabled = false
    try {
      const jeopardyOnly = await expectResponse(
        await request(app, `/api/v2/users/${player.user.id}`, {
          method: 'GET',
        }),
        GoodUserDataV2
      )
      expect(jeopardyOnly.data.modes.advent).toBeUndefined()
      expect(jeopardyOnly.data.modes.jeopardy).toBeDefined()
    } finally {
      enableAdvent()
    }

    await db
      .update(users)
      .set({ adventScore: 0, adventGlobalRank: null, adventDivisionRank: null })
      .where(eq(users.id, player.user.id))
  })
})
