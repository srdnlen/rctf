import { config } from '@rctf/config'
import type { DatabaseClient } from '@rctf/db'
import { challenges, scoreEvents, users } from '@rctf/db'
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm'
import { CompetitionMode } from '@rctf/types'
import { inJsonbArray } from '../lib/db-bulk'
import {
  challengeIsPublicSql,
  challengeModeSql,
} from '../services/challenge-queries'
import { getModeTiming } from '../services/settings'
import type { TypedRedis } from './scripts'

// Jeopardy keeps the original unprefixed keys; other modes are namespaced.
const graphKeys = (mode: CompetitionMode) => {
  const prefix = mode === CompetitionMode.JEOPARDY ? '' : `${mode}:`
  return {
    update: `${prefix}graph-update`,
    data: `${prefix}graph-data`,
    cursor: `${prefix}graph-cursor`,
    fingerprint: `${prefix}graph-fingerprint`,
    source: `${prefix}graph-source`,
    dynamicGraph: `${prefix}dynamic-graph`,
  }
}
const graphSourceEvents = 'events'
const graphSourceSamples = 'samples'
const keyDynamicFeedVersion = 'dynamic-feed-version'
const dynamicGraphCacheTtlSeconds = 60

type GraphSource = typeof graphSourceEvents | typeof graphSourceSamples

export type InternalChallengeInfo = {
  id: string
  tiebreakEligible: boolean
  name: string
  category: string
  solves: number
  score: number
  minPoints: number
  maxPoints: number
  sortWeight: number | null
  firstSolveTime: number | null
}

export type InternalUserInfo = {
  id: string
  name: string
  division: string | null
  banned: boolean
  score: number
  lastSolve: number | undefined
  lastTiebreakEligibleSolve: number | undefined
  solvedChallengeIds: string[]
}

export type Sample = {
  time: number
  userScores: Array<{ id: string; score: number }>
}

export type CalculatedLeaderboard = {
  users: Array<
    Pick<InternalUserInfo, 'id' | 'name' | 'division' | 'score'> & {
      hadAnySolve: boolean
      lastSolve: number | undefined
      lastTiebreakEligibleSolve: number | undefined
    }
  >
  challengeInfos: Map<
    string,
    Pick<
      InternalChallengeInfo,
      'score' | 'solves' | 'name' | 'category' | 'sortWeight'
    >
  >
  samples: Array<Sample>
}

// Per-mode rank columns on `users`; jeopardy uses the original ones.
export const rankColumns = {
  [CompetitionMode.JEOPARDY]: {
    score: users.score,
    globalRank: users.globalRank,
    divisionRank: users.divisionRank,
    lastSolveAt: users.lastSolveAt,
    lastTiebreakSolveAt: users.lastTiebreakSolveAt,
  },
  [CompetitionMode.ADVENT]: {
    score: users.adventScore,
    globalRank: users.adventGlobalRank,
    divisionRank: users.adventDivisionRank,
    lastSolveAt: users.adventLastSolveAt,
    lastTiebreakSolveAt: users.adventLastTiebreakSolveAt,
  },
} as const

const rankColumnNames = (mode: CompetitionMode) => {
  const prefix = mode === CompetitionMode.JEOPARDY ? '' : `${mode}_`
  return {
    score: sql.identifier(`${prefix}score`),
    globalRank: sql.identifier(`${prefix}global_rank`),
    divisionRank: sql.identifier(`${prefix}division_rank`),
    lastSolveAt: sql.identifier(`${prefix}last_solve_at`),
    lastTiebreakSolveAt: sql.identifier(`${prefix}last_tiebreak_solve_at`),
  }
}

const cacheLeaderboard = async (
  db: DatabaseClient,
  data: CalculatedLeaderboard,
  mode: CompetitionMode
): Promise<void> => {
  const col = rankColumnNames(mode)
  const divisionCounters = new Map<string, number>()
  const userUpdates = data.users
    .filter(u => u.hadAnySolve)
    .map((user, idx) => {
      const division = user.division ?? ''
      const divRank = (divisionCounters.get(division) ?? 0) + 1
      divisionCounters.set(division, divRank)
      return {
        id: user.id,
        score: user.score,
        global_rank: idx + 1,
        division_rank: divRank,
        last_solve_at: user.lastSolve
          ? new Date(user.lastSolve).toISOString()
          : null,
        last_tiebreak_solve_at: user.lastTiebreakEligibleSolve
          ? new Date(user.lastTiebreakEligibleSolve).toISOString()
          : null,
      }
    })
  const challengeUpdates = Array.from(
    data.challengeInfos.entries(),
    ([id, info]) => ({ id, score: info.score, solve_count: info.solves })
  )

  await db.transaction(async tx => {
    await tx.execute(sql`
      UPDATE users SET
        ${col.score} = COALESCE(resolved.score, 0),
        ${col.globalRank} = resolved.global_rank,
        ${col.divisionRank} = resolved.division_rank,
        ${col.lastSolveAt} = resolved.last_solve_at,
        ${col.lastTiebreakSolveAt} = resolved.last_tiebreak_solve_at
      FROM (
        SELECT
          u.id,
          vals.score,
          vals.global_rank,
          vals.division_rank,
          vals.last_solve_at,
          vals.last_tiebreak_solve_at
        FROM users u
        LEFT JOIN jsonb_to_recordset(${JSON.stringify(userUpdates)}::jsonb)
          AS vals(id text, score int, global_rank int, division_rank int, last_solve_at timestamptz, last_tiebreak_solve_at timestamptz)
          ON u.id = vals.id
        WHERE u.${col.globalRank} IS NOT NULL OR vals.id IS NOT NULL
      ) resolved
      WHERE users.id = resolved.id
    `)

    await tx.execute(sql`
      UPDATE challenges SET
        score = COALESCE(resolved.score, 0),
        solve_count = COALESCE(resolved.solve_count, 0)
      FROM (
        SELECT c.id, vals.score, vals.solve_count
        FROM challenges c
        LEFT JOIN jsonb_to_recordset(${JSON.stringify(challengeUpdates)}::jsonb)
          AS vals(id text, score int, solve_count int)
          ON c.id = vals.id
        WHERE (c.score != 0 OR c.solve_count != 0 OR vals.id IS NOT NULL)
          AND COALESCE(c.data ->> 'mode', ${CompetitionMode.JEOPARDY}) = ${mode}
      ) resolved
      WHERE challenges.id = resolved.id
    `)
  })
}

type ScoreEventGraphRow = {
  id: string
  userid: string | null
  pointsDelta: number
  eventAt: string
}

type ScoreEventGraphCursor = {
  time: string
  ids: string[]
}

type GraphFold = { lastSample: number; userPoints: Map<string, string[]> }

const lastPointScore = (points: readonly string[]): number =>
  Number.parseInt(points[points.length - 1] ?? '0') || 0

const graphNow = (endTime: number): number => Math.min(Date.now(), endTime)

const emptyFold = (endTime: number): GraphFold => ({
  lastSample: graphNow(endTime),
  userPoints: new Map(),
})

const foldScoreEvents = (
  rows: ScoreEventGraphRow[],
  endTime: number,
  seed?: ReadonlyMap<string, string[]>
): GraphFold => {
  const userPoints = new Map<string, string[]>(seed)
  const sampleTime = Math.max(1000, config.leaderboard.graphSampleTime)
  let lastSample = graphNow(endTime)

  for (const row of rows) {
    const eventAt = new Date(row.eventAt).valueOf()
    if (!row.userid || !Number.isFinite(eventAt)) {
      continue
    }
    lastSample = Math.max(lastSample, eventAt)
    const aligned = Math.ceil(eventAt / sampleTime) * sampleTime
    const bucket = eventAt <= endTime ? Math.min(aligned, endTime) : aligned

    let points = userPoints.get(row.userid)
    if (!points) {
      points = []
      userPoints.set(row.userid, points)
    }

    const score = lastPointScore(points) + row.pointsDelta
    if (points[points.length - 2] === bucket.toString()) {
      points[points.length - 1] = score.toString()
    } else {
      points.push(bucket.toString(), score.toString())
    }
  }

  return { lastSample, userPoints }
}

const buildGraphFromSamples = (
  data: CalculatedLeaderboard,
  endTime: number
): GraphFold => {
  const userPoints = new Map<string, string[]>()

  for (const sample of data.samples) {
    for (const { id, score } of sample.userScores) {
      let points = userPoints.get(id)
      if (!points) {
        points = []
        userPoints.set(id, points)
      }
      points.push(sample.time.toString(), score.toString())
    }
  }

  return {
    lastSample: data.samples.at(-1)?.time ?? graphNow(endTime),
    userPoints,
  }
}

const buildGraphFingerprint = (
  userIds: string[],
  challengeIds: string[],
  endTime: number
): string =>
  JSON.stringify({
    users: [...userIds].sort(),
    challenges: [...challengeIds].sort(),
    endTime,
  })

const buildGraphCursor = (
  rows: ScoreEventGraphRow[],
  previous?: ScoreEventGraphCursor
): ScoreEventGraphCursor | null => {
  const lastRow = rows[rows.length - 1]
  if (!lastRow) {
    return previous ?? null
  }

  const ids = rows
    .filter(row => row.eventAt === lastRow.eventAt)
    .map(row => row.id)
  if (previous?.time === lastRow.eventAt) {
    ids.push(...previous.ids)
  }
  return { time: lastRow.eventAt, ids: [...new Set(ids)].sort() }
}

const getScoreEventGraphRows = async (
  db: DatabaseClient,
  userIds: string[],
  challengeIds: string[],
  cursor: ScoreEventGraphCursor | null = null
): Promise<ScoreEventGraphRow[]> => {
  const rows = await db
    .select({
      id: scoreEvents.id,
      userid: scoreEvents.userid,
      pointsDelta: scoreEvents.pointsDelta,
      eventAt: scoreEvents.eventAt,
    })
    .from(scoreEvents)
    .where(
      and(
        inJsonbArray(scoreEvents.userid, userIds),
        inArray(scoreEvents.challengeid, challengeIds),
        cursor ? gte(scoreEvents.eventAt, cursor.time) : undefined
      )
    )
    .orderBy(asc(scoreEvents.eventAt), asc(scoreEvents.id))

  if (!cursor) {
    return rows
  }

  const processedAtCursor = new Set(cursor.ids)
  return rows.filter(
    row => row.eventAt !== cursor.time || !processedAtCursor.has(row.id)
  )
}

const loadGraphSeed = async (
  redis: TypedRedis,
  rows: ScoreEventGraphRow[],
  mode: CompetitionMode
): Promise<Map<string, string[]>> => {
  const userIds = Array.from(
    new Set(rows.map(row => row.userid).filter((id): id is string => !!id))
  )
  if (userIds.length === 0) {
    return new Map()
  }

  const packed = await redis.hmget(graphKeys(mode).data, userIds)
  const seed = new Map<string, string[]>()
  userIds.forEach((id, idx) => {
    const points = packed[idx]
    if (points) {
      seed.set(id, points.split(','))
    }
  })
  return seed
}

const packGraphUpdates = (
  userPoints: ReadonlyMap<string, string[]>
): string[] =>
  Array.from(userPoints).flatMap(([id, points]) => [id, points.join(',')])

const writeGraph = (
  redis: TypedRedis,
  command: 'rctfReplaceGraph' | 'rctfMergeGraph',
  fold: GraphFold,
  fingerprint: string,
  cursor: ScoreEventGraphCursor | null,
  source: GraphSource,
  mode: CompetitionMode
): Promise<void> =>
  redis[command](
    graphKeys(mode).update,
    graphKeys(mode).data,
    graphKeys(mode).fingerprint,
    graphKeys(mode).cursor,
    graphKeys(mode).source,
    fold.lastSample.toString(),
    fingerprint,
    cursor ? JSON.stringify(cursor) : '',
    source,
    packGraphUpdates(fold.userPoints)
  )

const loadIncrementalCursor = async (
  redis: TypedRedis,
  fingerprint: string,
  mode: CompetitionMode
): Promise<ScoreEventGraphCursor | null> => {
  const keys = graphKeys(mode)
  const [cachedFingerprint, cachedSource, cachedCursor] = await Promise.all([
    redis.get(keys.fingerprint),
    redis.get(keys.source),
    redis.get(keys.cursor),
  ])
  if (
    cachedFingerprint !== fingerprint ||
    cachedSource !== graphSourceEvents ||
    !cachedCursor
  ) {
    return null
  }
  try {
    return JSON.parse(cachedCursor) as ScoreEventGraphCursor
  } catch {
    return null
  }
}

const cacheGraphIncremental = async (
  db: DatabaseClient,
  redis: TypedRedis,
  userIds: string[],
  challengeIds: string[],
  fingerprint: string,
  cursor: ScoreEventGraphCursor,
  endTime: number,
  mode: CompetitionMode
): Promise<void> => {
  const keyGraphUpdate = graphKeys(mode).update
  const rows = await getScoreEventGraphRows(db, userIds, challengeIds, cursor)
  if (rows.length === 0) {
    // no new events since the cursor: bump freshness only, cursor/fingerprint/source stay valid
    const stored = Number.parseInt((await redis.get(keyGraphUpdate)) ?? '0')
    await redis.set(
      keyGraphUpdate,
      Math.max(stored || 0, graphNow(endTime)).toString()
    )
    return
  }

  const seed = await loadGraphSeed(redis, rows, mode)
  await writeGraph(
    redis,
    'rctfMergeGraph',
    foldScoreEvents(rows, endTime, seed),
    fingerprint,
    buildGraphCursor(rows, cursor),
    graphSourceEvents,
    mode
  )
}

const cacheGraph = async (
  db: DatabaseClient,
  redis: TypedRedis,
  data: CalculatedLeaderboard,
  mode: CompetitionMode
): Promise<void> => {
  const { endTime } = await getModeTiming(db, mode, redis)
  const userIds = data.users.filter(u => u.hadAnySolve).map(u => u.id)
  const challengeIds = Array.from(data.challengeInfos.keys())
  const fingerprint = buildGraphFingerprint(userIds, challengeIds, endTime)
  const replaceGraph = (
    fold: GraphFold,
    cursor: ScoreEventGraphCursor | null,
    source: GraphSource
  ): Promise<void> =>
    writeGraph(
      redis,
      'rctfReplaceGraph',
      fold,
      fingerprint,
      cursor,
      source,
      mode
    )

  if (userIds.length === 0 || challengeIds.length === 0) {
    return replaceGraph(emptyFold(endTime), null, graphSourceEvents)
  }

  const cursor = await loadIncrementalCursor(redis, fingerprint, mode)
  if (cursor) {
    return cacheGraphIncremental(
      db,
      redis,
      userIds,
      challengeIds,
      fingerprint,
      cursor,
      endTime,
      mode
    )
  }

  const rows = await getScoreEventGraphRows(db, userIds, challengeIds)
  if (rows.length > 0) {
    return replaceGraph(
      foldScoreEvents(rows, endTime),
      buildGraphCursor(rows),
      graphSourceEvents
    )
  }
  if (data.samples.length > 0) {
    return replaceGraph(
      buildGraphFromSamples(data, endTime),
      null,
      graphSourceSamples
    )
  }
  return replaceGraph(emptyFold(endTime), null, graphSourceEvents)
}

interface GraphPoint {
  time: number
  score: number
}

interface GraphEntry {
  id: string
  name: string
  points: Array<GraphPoint>
  dynamicPoints: Array<GraphPoint>
}

type GraphSourceEntry = {
  id: string
  name: string
  score: number
}

// newest-first points: the current score at lastUpdate, then the packed history
const parseGraphPoints = (
  lastUpdate: number,
  curScore: number,
  packedPoints: string | null
): Array<GraphPoint> => {
  const points: Array<GraphPoint> = []
  if (lastUpdate > 0) {
    points.push({ time: lastUpdate, score: curScore })
  }

  if (packedPoints) {
    const parts = packedPoints.split(',')
    for (let i = 0; i < parts.length; i += 2) {
      points.push({
        time: Number.parseInt(parts[i] ?? '0'),
        score: Number.parseInt(parts[i + 1] ?? '0'),
      })
    }
  }

  points.sort((a, b) => b.time - a.time)
  return points
}

export const bumpDynamicFeedVersion = async (
  redis: TypedRedis
): Promise<void> => {
  await redis.incr(keyDynamicFeedVersion)
}

const dynamicGraphCacheKey = (
  feedVersion: string,
  userIds: string[],
  mode: CompetitionMode
): string => {
  const digest = Bun.hash([...userIds].sort().join(',')).toString(36)
  return `${graphKeys(mode).dynamicGraph}:${feedVersion}:${digest}`
}

const deserializeDynamicPoints = (
  raw: string | null
): Map<string, Array<GraphPoint>> | null => {
  if (raw === null) {
    return null
  }
  try {
    return new Map(JSON.parse(raw) as Array<[string, Array<GraphPoint>]>)
  } catch {
    return null
  }
}

const getDynamicGraphPoints = async (
  db: DatabaseClient,
  redis: TypedRedis,
  lastUpdate: number,
  feedVersion: string,
  entries: Array<GraphSourceEntry>,
  endTime: number,
  mode: CompetitionMode
): Promise<Map<string, Array<GraphPoint>>> => {
  const userIds = entries.map(entry => entry.id)
  if (userIds.length === 0) {
    return new Map()
  }

  const cacheKey = dynamicGraphCacheKey(feedVersion, userIds, mode)
  const cached = deserializeDynamicPoints(await redis.get(cacheKey))
  if (cached) {
    return cached
  }

  const rows = await db
    .select({
      id: scoreEvents.id,
      userid: scoreEvents.userid,
      pointsDelta: scoreEvents.pointsDelta,
      eventAt: scoreEvents.eventAt,
    })
    .from(scoreEvents)
    .innerJoin(
      challenges,
      and(
        eq(challenges.id, scoreEvents.challengeid),
        challengeIsPublicSql,
        challengeModeSql(mode)
      )
    )
    .where(
      and(
        inJsonbArray(scoreEvents.userid, userIds),
        eq(scoreEvents.source, 'feed')
      )
    )
    .orderBy(asc(scoreEvents.eventAt), asc(scoreEvents.id))

  const fold = foldScoreEvents(rows, endTime)
  const sampleTime = Math.max(lastUpdate, fold.lastSample)
  const result = new Map<string, Array<GraphPoint>>()
  for (const entry of entries) {
    const points = fold.userPoints.get(entry.id)
    if (points?.length) {
      result.set(
        entry.id,
        parseGraphPoints(sampleTime, lastPointScore(points), points.join(','))
      )
    }
  }

  await redis.set(
    cacheKey,
    JSON.stringify([...result]),
    'EX',
    dynamicGraphCacheTtlSeconds
  )
  return result
}

export const getGraphForEntries = async (
  db: DatabaseClient,
  redis: TypedRedis,
  entries: Array<GraphSourceEntry>,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
): Promise<Array<GraphEntry>> => {
  if (entries.length === 0) {
    return []
  }

  const keys = graphKeys(mode)
  const [lastUpdateRaw, feedVersion, graphData, timing] = await Promise.all([
    redis.get(keys.update),
    redis.get(keyDynamicFeedVersion),
    redis.hmget(
      keys.data,
      entries.map(entry => entry.id)
    ),
    getModeTiming(db, mode, redis),
  ])
  const lastUpdate = Number.parseInt(lastUpdateRaw ?? '0')
  const dynamicPointsByUser = await getDynamicGraphPoints(
    db,
    redis,
    lastUpdate,
    feedVersion ?? '0',
    entries,
    timing.endTime,
    mode
  )

  return entries.map((entry, idx) => ({
    id: entry.id,
    name: entry.name,
    points: parseGraphPoints(lastUpdate, entry.score, graphData[idx] ?? null),
    dynamicPoints: dynamicPointsByUser.get(entry.id) ?? [],
  }))
}

export const userIsRankedSqlFor = (mode: CompetitionMode) =>
  sql`${rankColumns[mode].globalRank} IS NOT NULL`
export const userIsPublicRankedSqlFor = (mode: CompetitionMode) =>
  sql`${userIsRankedSqlFor(mode)} AND ${users.banned} = false`
export const leaderboardOrderSqlFor = (mode: CompetitionMode) =>
  sql`${rankColumns[mode].globalRank} ASC`

export const userIsRankedSql = userIsRankedSqlFor(CompetitionMode.JEOPARDY)
export const userIsPublicRankedSql = userIsPublicRankedSqlFor(
  CompetitionMode.JEOPARDY
)
export const leaderboardOrderSql = leaderboardOrderSqlFor(
  CompetitionMode.JEOPARDY
)

export const getGraph = async (
  db: DatabaseClient,
  redis: TypedRedis,
  limit: number,
  offset: number,
  division?: string,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
): Promise<Array<GraphEntry>> => {
  const publicRanked = userIsPublicRankedSqlFor(mode)
  const topUsers = await db
    .select({
      id: users.id,
      name: users.name,
      score: rankColumns[mode].score,
    })
    .from(users)
    .where(
      division
        ? sql`${publicRanked} AND ${users.division} = ${division}`
        : publicRanked
    )
    .orderBy(leaderboardOrderSqlFor(mode))
    .limit(limit)
    .offset(offset)

  return getGraphForEntries(db, redis, topUsers, mode)
}

export const cacheLeaderboardAndGraph = async (
  db: DatabaseClient,
  redis: TypedRedis,
  data: CalculatedLeaderboard,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
): Promise<void> => {
  await Promise.all([
    cacheLeaderboard(db, data, mode),
    cacheGraph(db, redis, data, mode),
  ])
}
