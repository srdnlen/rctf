import type {
  AdminBotConfig,
  Challenge,
  ChallengeData,
  DatabaseClient,
  DatabaseTx,
  InstancerConfig,
  Solve,
} from '@rctf/db'
import {
  challenges,
  dynamicFlags,
  scoreEvents,
  solves,
  submissions,
  users,
} from '@rctf/db'
import { getErrorConstraint, takeUnique } from '@rctf/db/util'
import type {
  BadAlreadySolvedChallenge,
  BadChallenge,
  BadFlag,
  BadPerms,
  BadRateLimit,
  BadUnknownUser,
  GoodFlag,
  ResponseHelpers,
} from '@rctf/types'
import {
  ChallengeScoringKind,
  CompetitionMode,
  SubmissionKind,
  SubmissionResult,
} from '@rctf/types'
import { and, asc, count, desc, eq, inArray, max, sql, sum } from 'drizzle-orm'
import type { PinoLogger } from 'hono-pino'
import { rankColumns } from '../cache/leaderboard'
import type { TypedRedis } from '../cache/scripts'
import { inJsonbArrayPlaceholder } from '../lib/db-bulk'
import { preparedPerDb } from '../lib/prepared'
import { type MatchedFlagEntry, verifyFlagEntries } from '../providers/flags'
import { forceLeaderboardUpdate, requestChallengeRecompute } from '../workers'
import { sendBloodMessage, shouldNotifyBloodbot } from './bloodbot'
import {
  challengeIsPublicSql,
  challengeModeSql,
  isDecayKind,
  modeOf,
  nonBannedUserJoin,
  scoringKindOf,
  userIsNotBanned,
} from './challenge-queries'
import { rateLimitFlag } from './rate-limit'
import {
  getCompetitionTiming,
  getResolvedSettings,
  type ResolvedSettings,
} from './settings'
import { createSubmission } from './submissions'
import { getUser } from './users'

const MAX_GRAPH_POINTS_PER_USER = 500

type SubmitResponseHelpers = ResponseHelpers<
  [
    typeof BadChallenge,
    typeof BadRateLimit,
    typeof BadFlag,
    typeof BadPerms,
    typeof GoodFlag,
    typeof BadAlreadySolvedChallenge,
    typeof BadUnknownUser,
  ]
>

const getSubmitterState = async (
  db: DatabaseClient,
  userId: string
): Promise<{ banned: boolean } | undefined> => {
  return await db
    .select({
      banned: users.banned,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .then(takeUnique)
}

export type LeaderboardSolve = {
  challengeId: string
  solveTime: number
}
export type LeaderboardDynamicScore = {
  id: string
  points: number
  pointDelta: number
}
export type UserDisplayInfo = {
  avatarUrl: string | null
  countryCode: string | null
  statusText: string | null
}
export type LeaderboardChallengeData = {
  solves: Map<string, LeaderboardSolve[]>
  dynamicScores: Map<string, LeaderboardDynamicScore[]>
  userInfo: Map<string, UserDisplayInfo>
}

type ChallengeSolvesWithPosition = {
  challengeExists: boolean
  solves: {
    id: string
    createdAt: string
    userId: string
    userName: string
    userAvatarUrl: string | null
    userCountryCode: string | null
    userStatusText: string | null
    globalPlace: number
    division: string
    divisionPlace: number
    bloodIndex: number | null
  }[]
  solvePosition: number | null
  total: number
}

const createRankedSolvesForChallenges = (
  db: DatabaseClient,
  challengeIds: string[]
) =>
  db.$with('ranked').as(
    db
      .select({
        solveId: solves.id,
        challengeId: solves.challengeid,
        userId: solves.userid,
        userName: users.name,
        userAvatarUrl: users.avatarUrl,
        userCountryCode: users.countryCode,
        userStatusText: users.statusText,
        userDivision: users.division,
        createdAt: solves.createdat,
        position:
          sql<number>`row_number() over (partition by ${solves.challengeid} order by ${solves.createdat})::int`.as(
            'position'
          ),
      })
      .from(solves)
      .innerJoin(users, nonBannedUserJoin(solves.userid))
      .where(
        and(
          inArray(solves.challengeid, challengeIds),
          eq(solves.source, 'flag')
        )
      )
  )

export const getPrivateChallenges = async (
  db: DatabaseClient
): Promise<Challenge[]> => {
  return await db
    .select({
      id: challenges.id,
      data: challenges.data,
      score: challenges.score,
      solveCount: challenges.solveCount,
    })
    .from(challenges)
    .orderBy(...challengeDefaultOrder)
}

export const getPrivateChallenge = async (
  db: DatabaseClient | DatabaseTx,
  id: string
): Promise<Challenge | undefined> => {
  return await db
    .select()
    .from(challenges)
    .where(eq(challenges.id, id))
    .limit(1)
    .then(takeUnique)
}

export const isChallengePublic = (challenge: Challenge): boolean => {
  // Hidden takes priority over releaseTime
  if (challenge.data.hidden) {
    return false
  }
  return +new Date() >= (challenge.data.releaseTime ?? 0)
}

const challengeDefaultOrder = [
  desc(sql`COALESCE((${challenges.data} ->> 'sortWeight')::int, 0)`),
  desc(challenges.id),
] as const

export type ChallengeWithMyScore = Challenge & {
  myScore?: number
  myPointDelta?: number
}

const challengesBaseSelection = {
  id: challenges.id,
  data: challenges.data,
  score: challenges.score,
  solveCount: challenges.solveCount,
}

// Jeopardy keeps its original statement names; other modes get a suffix.
const statementName = (name: string, mode: CompetitionMode) =>
  mode === CompetitionMode.JEOPARDY ? name : `${name}_${mode}`

const buildPublicChallenges = (db: DatabaseClient, mode: CompetitionMode) =>
  db
    .select(challengesBaseSelection)
    .from(challenges)
    .where(and(challengeIsPublicSql, challengeModeSql(mode)))
    .orderBy(...challengeDefaultOrder)
    .prepare(statementName('rctf_public_challenges', mode))

const buildPublicChallengesWithMyScore = (
  db: DatabaseClient,
  mode: CompetitionMode
) =>
  db
    .select({ ...challengesBaseSelection, myScore: solves.points })
    .from(challenges)
    .leftJoin(
      solves,
      and(
        eq(solves.challengeid, challenges.id),
        eq(solves.userid, sql.placeholder('userId'))
      )
    )
    .where(and(challengeIsPublicSql, challengeModeSql(mode)))
    .orderBy(...challengeDefaultOrder)
    .prepare(statementName('rctf_public_challenges_my_score', mode))

const preparedPublicChallenges = {
  [CompetitionMode.JEOPARDY]: preparedPerDb(db =>
    buildPublicChallenges(db, CompetitionMode.JEOPARDY)
  ),
  [CompetitionMode.ADVENT]: preparedPerDb(db =>
    buildPublicChallenges(db, CompetitionMode.ADVENT)
  ),
}

const preparedPublicChallengesWithMyScore = {
  [CompetitionMode.JEOPARDY]: preparedPerDb(db =>
    buildPublicChallengesWithMyScore(db, CompetitionMode.JEOPARDY)
  ),
  [CompetitionMode.ADVENT]: preparedPerDb(db =>
    buildPublicChallengesWithMyScore(db, CompetitionMode.ADVENT)
  ),
}

export const getChallenges = async (
  db: DatabaseClient,
  userId?: string,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
): Promise<ChallengeWithMyScore[]> => {
  if (!userId) {
    return await preparedPublicChallenges[mode](db).execute()
  }

  const [rows, dynamicScoresByUser] = await Promise.all([
    preparedPublicChallengesWithMyScore[mode](db).execute({ userId }),
    getDynamicScoresForUsers(db, [userId]),
  ])

  const deltaByChallenge = new Map(
    (dynamicScoresByUser.get(userId) ?? []).map(s => [s.id, s.pointDelta])
  )

  return rows.map(({ myScore, ...rest }) => ({
    ...rest,
    myScore: myScore ?? undefined,
    myPointDelta: deltaByChallenge.get(rest.id),
  }))
}

export const getChallenge = async (
  db: DatabaseClient,
  id: string
): Promise<Challenge | undefined> => {
  return await db
    .select()
    .from(challenges)
    .where(and(eq(challenges.id, id), challengeIsPublicSql))
    .limit(1)
    .then(takeUnique)
}

export const lockChallenge = (tx: DatabaseTx, challengeId: string) =>
  tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${challengeId}, 0))`
  )

export type DecayChallenge = Pick<Challenge, 'id' | 'data'>

export const getDecayChallenge = (
  tx: DatabaseTx,
  challengeId: string
): Promise<DecayChallenge | undefined> =>
  tx
    .select({ id: challenges.id, data: challenges.data })
    .from(challenges)
    .where(and(eq(challenges.id, challengeId), isDecayKind))
    .limit(1)
    .then(takeUnique)

export const getDecayChallenges = (tx: DatabaseTx): Promise<DecayChallenge[]> =>
  tx
    .select({ id: challenges.id, data: challenges.data })
    .from(challenges)
    .where(isDecayKind)
    .orderBy(asc(challenges.id))

export const countNonBannedSolvesForChallenge = async (
  db: DatabaseClient | DatabaseTx,
  challengeId: string
): Promise<number> => {
  const row = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(solves)
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .where(and(eq(solves.challengeid, challengeId), eq(solves.source, 'flag')))
    .then(takeUnique)
  return row?.count ?? 0
}

export const getChallengeSolveCount = async (
  db: DatabaseClient | DatabaseTx,
  challengeId: string
): Promise<number> => {
  const row = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(solves)
    .where(eq(solves.challengeid, challengeId))
    .then(takeUnique)
  return row?.count ?? 0
}

export const getMaxSolveCount = async (
  db: DatabaseClient | DatabaseTx
): Promise<number> => {
  // dynamic challenges are excluded
  const perChallenge = db
    .select({ count: sql<number>`COUNT(*)::int`.as('count') })
    .from(solves)
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .innerJoin(challenges, eq(challenges.id, solves.challengeid))
    .where(isDecayKind)
    .groupBy(solves.challengeid)
    .as('per_challenge')

  const row = await db
    .select({ max: sql<number>`COALESCE(MAX(${perChallenge.count}), 0)::int` })
    .from(perChallenge)
    .then(takeUnique)
  return row?.max ?? 0
}

export const createSolveAndGetBloodNumber = async (
  db: DatabaseClient,
  params: {
    challengeId: string
    userId: string
    submissionIp?: string | null
    submittedFlag?: string
    matchedFlag?: MatchedFlagEntry
    cheated?: boolean
    cheatedFrom?: string
  }
): Promise<number | null> => {
  const solveId = crypto.randomUUID()
  const submissionId = crypto.randomUUID()

  // the leaderboard worker picks up the recompute request and reprices
  // every solver of this challenge on its next tick
  return await db.transaction(async tx => {
    await lockChallenge(tx, params.challengeId)

    // re-check under the lock so a concurrent delete can't orphan this solve
    if (!(await getPrivateChallenge(tx, params.challengeId))) {
      return null
    }

    const priorSolveCount = await countNonBannedSolvesForChallenge(
      tx,
      params.challengeId
    )

    await tx.insert(solves).values({
      id: solveId,
      challengeid: params.challengeId,
      userid: params.userId,
      createdat: sql`NOW()`,
      submissionip: params.submissionIp ?? null,
    })

    await tx.insert(submissions).values({
      id: submissionId,
      kind: SubmissionKind.FLAG,
      challengeId: params.challengeId,
      userId: params.userId,
      ip: params.submissionIp ?? 'unknown',
      result: params.cheated
        ? SubmissionResult.CHEATED
        : SubmissionResult.CORRECT,
      details: {
        ...(params.submittedFlag
          ? { submittedFlag: params.submittedFlag }
          : {}),
        ...(params.matchedFlag
          ? {
              matchedFlagIndex: params.matchedFlag.index,
              matchedFlagProvider: params.matchedFlag.provider,
              matchedFlagConfig: params.matchedFlag.config,
            }
          : {}),
        ...(params.cheatedFrom ? { cheatedFrom: params.cheatedFrom } : {}),
      },
      relatedId: solveId,
      createdAt: new Date().toISOString(),
    })

    return priorSolveCount + 1
  })
}

const defaultChallengeData: ChallengeData = {
  name: '',
  description: '',
  category: '',
  author: '',
  files: [],
  points: { min: 0, max: 0 },
  flags: [],
  tiebreakEligible: true,
  hidden: false,
  scoring: { kind: ChallengeScoringKind.DECAY },
}

const defaultInstancerConfig: InstancerConfig = {
  challengeIntegrationId: '',
  config: {},
  expose: [],
  timeoutMilliseconds: 0,
}

export class ChallengeKindChangeBlockedError extends Error {
  constructor(
    public readonly fromKind: ChallengeScoringKind,
    public readonly toKind: ChallengeScoringKind,
    public readonly solveCount: number
  ) {
    super(
      `cannot change scoring kind from ${fromKind} to ${toKind} while ${solveCount} solves exist`
    )
    this.name = 'ChallengeKindChangeBlockedError'
  }
}

// Rejected mode/advent-day edits; routes report them as badBody.
export class ChallengeModeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChallengeModeError'
  }
}

const ADVENT_DAY_CONSTRAINT = 'challenges_advent_day_unique'

// Applies mode rules to merged challenge data. Advent release times derive from the day.
const applyModeRules = async (
  db: DatabaseClient,
  id: string,
  current: Challenge | undefined,
  data: ChallengeData
): Promise<void> => {
  if (current && modeOf(current.data) !== modeOf(data)) {
    throw new ChallengeModeError('mode cannot change after creation')
  }

  if (modeOf(data) !== CompetitionMode.ADVENT) {
    delete data.adventDay
    return
  }

  if (data.adventDay === undefined) {
    throw new ChallengeModeError('adventDay is required for advent challenges')
  }
  if (scoringKindOf(data) !== ChallengeScoringKind.DECAY) {
    throw new ChallengeModeError('advent challenges must use decay scoring')
  }

  const taken = await db
    .select({ id: challenges.id })
    .from(challenges)
    .where(
      and(
        challengeModeSql(CompetitionMode.ADVENT),
        sql`(${challenges.data} ->> 'adventDay')::int = ${data.adventDay}`,
        sql`${challenges.id} <> ${id}`
      )
    )
    .limit(1)
    .then(takeUnique)
  if (taken) {
    throw new ChallengeModeError(
      `advent day ${data.adventDay} is already assigned to ${taken.id}`
    )
  }

  const { releaseTimes } = (await getResolvedSettings(db)).modes.advent
  data.releaseTime = releaseTimes[data.adventDay - 1]!
}

// Re-derives every advent releaseTime after the calendar settings change.
export const syncAdventReleaseTimes = async (
  db: DatabaseClient,
  resolved: ResolvedSettings
): Promise<void> => {
  const rows = resolved.modes.advent.releaseTimes.map((t, i) => ({
    day: i + 1,
    t,
  }))
  await db.execute(sql`
    UPDATE ${challenges}
    SET data = jsonb_set(${challenges.data}, '{releaseTime}', to_jsonb(r.t))
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(day int, t bigint)
    WHERE ${challengeModeSql(CompetitionMode.ADVENT)}
      AND (${challenges.data} ->> 'adventDay')::int = r.day
      AND COALESCE((${challenges.data} ->> 'releaseTime')::bigint, -1) <> r.t
  `)
}

export const upsertChallenge = async (
  db: DatabaseClient,
  id: string,
  partial: Partial<
    Omit<ChallengeData, 'instancerConfig' | 'adminBotConfig'> & {
      instancerConfig?: Partial<InstancerConfig> | null
      adminBotConfig?: AdminBotConfig | null
    }
  >
): Promise<Challenge> => {
  const current = await getPrivateChallenge(db, id)
  const {
    instancerConfig: partialInstancerConfig,
    adminBotConfig: partialAdminBotConfig,
    ...partialRest
  } = partial

  if (current && partial.scoring) {
    const currentKind = current.data.scoring?.kind ?? ChallengeScoringKind.DECAY
    const nextKind = partial.scoring.kind
    if (currentKind !== nextKind) {
      const solveCountRow = await db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(solves)
        .where(eq(solves.challengeid, id))
        .then(takeUnique)

      const solveCount = solveCountRow?.count ?? 0
      if (solveCount > 0) {
        throw new ChallengeKindChangeBlockedError(
          currentKind,
          nextKind,
          solveCount
        )
      }
    }
  }

  // null = clear, undefined = keep current, object = merge
  let instancerConfig: InstancerConfig | undefined
  if (partialInstancerConfig === null) {
    instancerConfig = undefined // Explicitly cleared
  } else if (partialInstancerConfig !== undefined) {
    instancerConfig = {
      ...defaultInstancerConfig,
      ...current?.data.instancerConfig,
      ...partialInstancerConfig,
    }
  } else {
    instancerConfig = current?.data.instancerConfig
  }

  // null = clear, undefined = keep current, object = replace
  let adminBotConfig: AdminBotConfig | undefined
  if (partialAdminBotConfig === null) {
    adminBotConfig = undefined
  } else if (partialAdminBotConfig !== undefined) {
    adminBotConfig = partialAdminBotConfig
  } else {
    adminBotConfig = current?.data.adminBotConfig
  }

  // Filter out undefined values, otherwise we will include them
  const filteredPartial = Object.fromEntries(
    Object.entries(partialRest).filter(([_, v]) => v !== undefined)
  )

  const data: ChallengeData = {
    ...defaultChallengeData,
    ...current?.data,
    ...filteredPartial,
    instancerConfig,
    adminBotConfig,
  }

  await applyModeRules(db, id, current, data)

  const challenge: Challenge = {
    id,
    data,
  }

  try {
    if (current) {
      await db.update(challenges).set(challenge).where(eq(challenges.id, id))
    } else {
      await db.insert(challenges).values(challenge)
    }
  } catch (error) {
    if (getErrorConstraint(error) === ADVENT_DAY_CONSTRAINT) {
      throw new ChallengeModeError(
        `advent day ${data.adventDay} is already assigned`
      )
    }
    throw error
  }

  return challenge
}

export const deleteChallenge = async (
  db: DatabaseClient,
  id: string
): Promise<void> => {
  await db.transaction(async tx => {
    await lockChallenge(tx, id)
    await tx.delete(solves).where(eq(solves.challengeid, id))
    await tx.delete(dynamicFlags).where(eq(dynamicFlags.challengeId, id))
    await tx.delete(challenges).where(eq(challenges.id, id))
  })
}

export const getChallengeSolves = async (
  db: DatabaseClient,
  challengeId: string,
  limit: number,
  offset: number
): Promise<
  { solve: Solve; userName: string; userAvatarUrl: string | null }[]
> => {
  return await db
    .select({
      solve: solves,
      userName: users.name,
      userAvatarUrl: users.avatarUrl,
    })
    .from(solves)
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .where(and(eq(solves.challengeid, challengeId), eq(solves.source, 'flag')))
    .orderBy(asc(solves.createdat))
    .limit(limit)
    .offset(offset)
}

export const getChallengeSolvesWithPosition = async (
  db: DatabaseClient,
  challengeId: string,
  userId: string | null,
  limit: number,
  offset: number,
  { includeHidden = false }: { includeHidden?: boolean } = {}
): Promise<ChallengeSolvesWithPosition> => {
  const challenge = includeHidden
    ? await getPrivateChallenge(db, challengeId)
    : await getChallenge(db, challengeId)
  if (!challenge) {
    return {
      challengeExists: false,
      solvePosition: null,
      solves: [],
      total: 0,
    }
  }

  const ranks = rankColumns[modeOf(challenge.data)]
  const ranked = createRankedSolvesForChallenges(db, [challengeId])
  const rows = await db
    .with(ranked)
    .select({
      solveId: ranked.solveId,
      createdAt: ranked.createdAt,
      userId: ranked.userId,
      userName: ranked.userName,
      userAvatarUrl: ranked.userAvatarUrl,
      userCountryCode: ranked.userCountryCode,
      userStatusText: ranked.userStatusText,
      userDivision: ranked.userDivision,
      userGlobalRank: ranks.globalRank,
      userDivisionRank: ranks.divisionRank,
      position: ranked.position,
      userSolvePosition: sql<number | null>`(
        SELECT position FROM ranked WHERE challengeid = ${challengeId} AND userid = ${userId}
      )`.as('user_solve_position'),
      total: sql<number>`count(*) over ()::int`.as('total'),
    })
    .from(ranked)
    .innerJoin(users, eq(users.id, ranked.userId))
    .where(eq(ranked.challengeId, challengeId))
    .orderBy(asc(ranked.position))
    .limit(limit)
    .offset(offset)

  if (rows.length === 0) {
    const summary = await db
      .with(ranked)
      .select({
        total: count(),
        userSolvePosition: sql<number | null>`(
          SELECT position FROM ranked WHERE challengeid = ${challengeId} AND userid = ${userId}
        )`.as('user_solve_position'),
      })
      .from(ranked)
      .where(eq(ranked.challengeId, challengeId))
      .then(takeUnique)
    return {
      challengeExists: true,
      solvePosition: summary?.userSolvePosition ?? null,
      solves: [],
      total: summary?.total ?? 0,
    }
  }

  return {
    challengeExists: true,
    solvePosition: rows[0]!.userSolvePosition,
    total: rows[0]!.total,
    solves: rows.map(r => ({
      id: r.solveId,
      createdAt: r.createdAt,
      userId: r.userId,
      userName: r.userName,
      userAvatarUrl: r.userAvatarUrl,
      userCountryCode: r.userCountryCode,
      userStatusText: r.userStatusText,
      globalPlace: r.userGlobalRank ?? 0,
      division: r.userDivision,
      divisionPlace: r.userDivisionRank ?? 0,
      bloodIndex: r.position <= 3 ? r.position - 1 : null,
    })),
  }
}

export type DynamicScoreRow = {
  userId: string
  userName: string
  userAvatarUrl: string | null
  userCountryCode: string | null
  userStatusText: string | null
  points: number
  pointDelta: number
  globalPlace: number
  division: string
  divisionPlace: number
}

type ChallengeScoresWithPosition = {
  challengeExists: boolean
  scores: DynamicScoreRow[]
  total: number
  myPosition: number | null
}

export const getChallengeScoresWithPosition = async (
  db: DatabaseClient,
  challengeId: string,
  userId: string | null,
  limit: number,
  offset: number
): Promise<ChallengeScoresWithPosition> => {
  const challenge = await getChallenge(db, challengeId)
  if (!challenge) {
    return {
      challengeExists: false,
      scores: [],
      total: 0,
      myPosition: null,
    }
  }

  const ranked = db.$with('ranked').as(
    db
      .select({
        userId: solves.userid,
        userName: users.name,
        userAvatarUrl: users.avatarUrl,
        userCountryCode: users.countryCode,
        userStatusText: users.statusText,
        division: users.division,
        globalRank: users.globalRank,
        divisionRank: users.divisionRank,
        points: solves.points,
        position:
          sql<number>`row_number() over (order by ${solves.points} desc, ${solves.pointsUpdatedAt} asc, ${solves.userid} asc)::int`.as(
            'position'
          ),
      })
      .from(solves)
      .innerJoin(users, nonBannedUserJoin(solves.userid))
      .where(
        and(eq(solves.challengeid, challengeId), eq(solves.source, 'feed'))
      )
  )

  const challengeFeedFilter = and(
    eq(solves.challengeid, challengeId),
    eq(solves.source, 'feed')
  )

  const [pageRows, totalRow] = await Promise.all([
    db
      .with(ranked)
      .select({
        userId: ranked.userId,
        userName: ranked.userName,
        userAvatarUrl: ranked.userAvatarUrl,
        userCountryCode: ranked.userCountryCode,
        userStatusText: ranked.userStatusText,
        division: ranked.division,
        globalRank: ranked.globalRank,
        divisionRank: ranked.divisionRank,
        points: ranked.points,
        position: ranked.position,
        myPosition: sql<
          number | null
        >`(SELECT position FROM ranked WHERE userid = ${userId})`.as(
          'my_position'
        ),
      })
      .from(ranked)
      .orderBy(asc(ranked.position))
      .limit(limit)
      .offset(offset),
    db
      .select({ value: count() })
      .from(solves)
      .innerJoin(users, nonBannedUserJoin(solves.userid))
      .where(challengeFeedFilter)
      .then(takeUnique),
  ])

  const total = totalRow?.value ?? 0
  const myPosition = pageRows[0]?.myPosition ?? null

  if (pageRows.length === 0) {
    return { challengeExists: true, scores: [], total, myPosition }
  }

  const deltas = await getLatestDynamicPointDeltasForChallenge(
    db,
    challengeId,
    pageRows.map(r => r.userId)
  )

  return {
    challengeExists: true,
    total,
    myPosition,
    scores: pageRows.map(r => ({
      userId: r.userId,
      userName: r.userName,
      userAvatarUrl: r.userAvatarUrl,
      userCountryCode: r.userCountryCode,
      userStatusText: r.userStatusText,
      points: r.points,
      pointDelta: deltas.get(r.userId) ?? 0,
      globalPlace: r.globalRank ?? 0,
      division: r.division,
      divisionPlace: r.divisionRank ?? 0,
    })),
  }
}

export type ChallengeGraphEntry = {
  id: string
  name: string
  points: { time: number; score: number }[]
}

export const getChallengeScoresGraph = async (
  db: DatabaseClient,
  challengeId: string,
  userIds: string[],
  redis?: TypedRedis
): Promise<ChallengeGraphEntry[]> => {
  if (userIds.length === 0) {
    return []
  }

  const { endTime } = await getCompetitionTiming(db, redis)

  const series = db.$with('series').as(
    db
      .select({
        userId: scoreEvents.userid,
        userName: users.name,
        eventAtMs:
          sql<number>`(EXTRACT(EPOCH FROM ${scoreEvents.eventAt}) * 1000)::bigint`.as(
            'event_at_ms'
          ),
        cumulative:
          sql<number>`SUM(${scoreEvents.pointsDelta}) OVER (PARTITION BY ${scoreEvents.userid} ORDER BY ${scoreEvents.eventAt}, ${scoreEvents.id})::int`.as(
            'cumulative'
          ),
        rn: sql<number>`row_number() OVER (PARTITION BY ${scoreEvents.userid} ORDER BY ${scoreEvents.eventAt}, ${scoreEvents.id})::int`.as(
          'rn'
        ),
        total:
          sql<number>`count(*) OVER (PARTITION BY ${scoreEvents.userid})::int`.as(
            'total'
          ),
      })
      .from(scoreEvents)
      .innerJoin(users, nonBannedUserJoin(scoreEvents.userid))
      .where(
        and(
          eq(scoreEvents.challengeid, challengeId),
          inArray(scoreEvents.userid, userIds)
        )
      )
  )

  const rows = await db
    .with(series)
    .select({
      userId: series.userId,
      userName: series.userName,
      points: sql<Array<{ time: number; score: number }>>`JSONB_AGG(
        JSONB_BUILD_OBJECT('time', ${series.eventAtMs}, 'score', ${series.cumulative})
        ORDER BY ${series.rn}
      )`,
    })
    .from(series)
    // keep the first and last point plus a uniform stride sample so the
    // per-user series is bounded regardless of how many feed ticks fire
    .where(
      sql`${series.rn} = 1 OR ${series.rn} = ${series.total} OR ${series.rn} % GREATEST(1, CEIL(${series.total}::float / ${MAX_GRAPH_POINTS_PER_USER}))::int = 0`
    )
    .groupBy(series.userId, series.userName)

  const rowByUserId = new Map<string, (typeof rows)[number]>()
  for (const row of rows) {
    if (row.userId) {
      rowByUserId.set(row.userId, row)
    }
  }

  const now = Math.min(Date.now(), endTime)
  const result: ChallengeGraphEntry[] = []
  for (const userId of userIds) {
    const row = rowByUserId.get(userId)
    if (!row || row.points.length === 0) {
      continue
    }
    const last = row.points[row.points.length - 1]!
    const points =
      last.time < now
        ? [...row.points, { time: now, score: last.score }]
        : row.points
    result.push({ id: userId, name: row.userName, points })
  }
  return result
}

export const getUserChallengeSolves = async (
  db: DatabaseClient,
  userId: string
): Promise<
  { solve: Solve; challengeData: ChallengeData; bloodIndex: number | null }[]
> => {
  const userChallenges = db.$with('user_challenges').as(
    db
      .selectDistinct({
        challengeId: sql<string>`${solves.challengeid}`.as('uc_cid'),
      })
      .from(solves)
      .where(and(eq(solves.userid, userId), eq(solves.source, 'flag')))
  )

  const ranked = db.$with('ranked').as(
    db
      .with(userChallenges)
      .select({
        solveId: sql<string>`${solves.id}`.as('r_solve_id'),
        position:
          sql<number>`row_number() OVER (PARTITION BY ${solves.challengeid} ORDER BY ${solves.createdat})::int`.as(
            'r_pos'
          ),
      })
      .from(solves)
      .innerJoin(users, nonBannedUserJoin(solves.userid))
      .innerJoin(
        userChallenges,
        eq(userChallenges.challengeId, solves.challengeid)
      )
      .where(eq(solves.source, 'flag'))
  )

  return await db
    .with(userChallenges, ranked)
    .select({
      solve: solves,
      challengeData: challenges.data,
      bloodIndex: sql<
        number | null
      >`CASE WHEN ${ranked.position} BETWEEN 1 AND 3 THEN ${ranked.position} - 1 ELSE NULL END`,
    })
    .from(solves)
    .innerJoin(
      challenges,
      and(eq(challenges.id, solves.challengeid), challengeIsPublicSql)
    )
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .leftJoin(ranked, eq(ranked.solveId, solves.id))
    .where(and(eq(solves.userid, userId), eq(solves.source, 'flag')))
    .orderBy(desc(solves.createdat))
}

const buildLeaderboardSolves = (db: DatabaseClient, mode: CompetitionMode) =>
  db
    .select({
      userId: solves.userid,
      solves: sql<LeaderboardSolve[]>`JSONB_AGG(JSONB_BUILD_OBJECT(
        'challengeId', ${solves.challengeid},
        'solveTime', (EXTRACT(EPOCH FROM ${solves.createdat}) * 1000)::bigint
      ) ORDER BY ${solves.createdat})`,
    })
    .from(solves)
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .innerJoin(challenges, eq(challenges.id, solves.challengeid))
    .where(
      and(
        inJsonbArrayPlaceholder(solves.userid, sql.placeholder('userIds')),
        challengeIsPublicSql,
        challengeModeSql(mode),
        eq(solves.source, 'flag')
      )
    )
    .groupBy(solves.userid)
    .prepare(statementName('rctf_leaderboard_solves', mode))

const preparedLeaderboardSolves = {
  [CompetitionMode.JEOPARDY]: preparedPerDb(db =>
    buildLeaderboardSolves(db, CompetitionMode.JEOPARDY)
  ),
  [CompetitionMode.ADVENT]: preparedPerDb(db =>
    buildLeaderboardSolves(db, CompetitionMode.ADVENT)
  ),
}

const preparedLeaderboardUserInfo = preparedPerDb(db =>
  db
    .select({
      id: users.id,
      avatarUrl: users.avatarUrl,
      countryCode: users.countryCode,
      statusText: users.statusText,
    })
    .from(users)
    .where(
      and(
        inJsonbArrayPlaceholder(users.id, sql.placeholder('userIds')),
        userIsNotBanned
      )
    )
    .prepare('rctf_leaderboard_user_info')
)

export const getLeaderboardChallengeData = async (
  db: DatabaseClient,
  userIds: string[],
  mode: CompetitionMode = CompetitionMode.JEOPARDY
): Promise<LeaderboardChallengeData> => {
  if (userIds.length === 0) {
    return {
      solves: new Map(),
      dynamicScores: new Map(),
      userInfo: new Map(),
    }
  }

  const userIdsJson = JSON.stringify(userIds)
  const [solveRows, userRows, dynamicScores] = await Promise.all([
    preparedLeaderboardSolves[mode](db).execute({ userIds: userIdsJson }),
    preparedLeaderboardUserInfo(db).execute({ userIds: userIdsJson }),
    // advent challenges are decay-only, so only jeopardy has dynamic scores
    mode === CompetitionMode.JEOPARDY
      ? getDynamicScoresForUsers(db, userIds)
      : new Map<string, LeaderboardDynamicScore[]>(),
  ])

  const solvesMap = new Map<string, LeaderboardSolve[]>()
  const userInfo = new Map<string, UserDisplayInfo>()

  for (const row of userRows) {
    userInfo.set(row.id, {
      avatarUrl: row.avatarUrl,
      countryCode: row.countryCode,
      statusText: row.statusText,
    })
  }

  for (const row of solveRows) {
    solvesMap.set(row.userId, row.solves)
  }

  return { solves: solvesMap, dynamicScores, userInfo }
}

const preparedDynamicScores = preparedPerDb(db => {
  const latestTick = db.$with('latest_tick').as(
    db
      .select({
        challengeId: sql<string>`${scoreEvents.challengeid}`.as('tick_cid'),
        eventAt: max(scoreEvents.eventAt).as('tick_at'),
      })
      .from(scoreEvents)
      .where(eq(scoreEvents.source, 'feed'))
      .groupBy(scoreEvents.challengeid)
  )

  const deltas = db.$with('deltas').as(
    db
      .with(latestTick)
      .select({
        challengeId: sql<string>`${scoreEvents.challengeid}`.as('d_cid'),
        userId: sql<string>`${scoreEvents.userid}`.as('d_uid'),
        pointDelta: sql<number>`SUM(${scoreEvents.pointsDelta})::int`.as(
          'd_delta'
        ),
      })
      .from(scoreEvents)
      .innerJoin(
        latestTick,
        and(
          eq(latestTick.challengeId, scoreEvents.challengeid),
          eq(latestTick.eventAt, scoreEvents.eventAt)
        )
      )
      .innerJoin(users, nonBannedUserJoin(scoreEvents.userid))
      .where(
        and(
          eq(scoreEvents.source, 'feed'),
          inJsonbArrayPlaceholder(
            scoreEvents.userid,
            sql.placeholder('userIds')
          )
        )
      )
      .groupBy(scoreEvents.challengeid, scoreEvents.userid)
  )

  return db
    .with(latestTick, deltas)
    .select({
      userId: solves.userid,
      // this is a bit silly
      scores: sql<LeaderboardDynamicScore[]>`JSONB_AGG(JSONB_BUILD_OBJECT(
        'id', ${solves.challengeid},
        'points', ${solves.points},
        'pointDelta', COALESCE(${deltas.pointDelta}, 0)
      ))`,
    })
    .from(solves)
    .innerJoin(users, nonBannedUserJoin(solves.userid))
    .innerJoin(
      challenges,
      and(eq(challenges.id, solves.challengeid), challengeIsPublicSql)
    )
    .leftJoin(
      deltas,
      and(
        eq(deltas.challengeId, solves.challengeid),
        eq(deltas.userId, solves.userid)
      )
    )
    .where(
      and(
        inJsonbArrayPlaceholder(solves.userid, sql.placeholder('userIds')),
        eq(solves.source, 'feed')
      )
    )
    .groupBy(solves.userid)
    .prepare('rctf_dynamic_scores')
})

export const getDynamicScoresForUsers = async (
  db: DatabaseClient,
  userIds: string[]
): Promise<Map<string, LeaderboardDynamicScore[]>> => {
  if (userIds.length === 0) {
    return new Map()
  }

  const rows = await preparedDynamicScores(db).execute({
    userIds: JSON.stringify(userIds),
  })

  const result = new Map<string, LeaderboardDynamicScore[]>()
  for (const row of rows) {
    result.set(row.userId, row.scores)
  }
  return result
}

const getLatestDynamicPointDeltasForChallenge = async (
  db: DatabaseClient,
  challengeId: string,
  userIds: string[]
): Promise<Map<string, number>> => {
  if (userIds.length === 0) {
    return new Map()
  }

  const latestTick = db.$with('latest_tick').as(
    db
      .select({ eventAt: max(scoreEvents.eventAt).as('tick_at') })
      .from(scoreEvents)
      .where(
        and(
          eq(scoreEvents.challengeid, challengeId),
          eq(scoreEvents.source, 'feed')
        )
      )
  )

  const rows = await db
    .with(latestTick)
    .select({
      userId: scoreEvents.userid,
      pointDelta: sum(scoreEvents.pointsDelta).mapWith(Number),
    })
    .from(scoreEvents)
    .innerJoin(latestTick, eq(latestTick.eventAt, scoreEvents.eventAt))
    .innerJoin(users, nonBannedUserJoin(scoreEvents.userid))
    .where(
      and(
        eq(scoreEvents.challengeid, challengeId),
        eq(scoreEvents.source, 'feed'),
        inArray(scoreEvents.userid, userIds)
      )
    )
    .groupBy(scoreEvents.userid)

  const result = new Map<string, number>()
  for (const row of rows) {
    if (row.userId) {
      result.set(row.userId, row.pointDelta)
    }
  }
  return result
}

export const submitFlag = async (
  res: SubmitResponseHelpers,
  db: DatabaseClient,
  redis: TypedRedis,
  log: PinoLogger,
  params: {
    userId: string
    challengeId: string
    flag: string
    submissionIp: string | undefined
  }
): Promise<ReturnType<SubmitResponseHelpers[keyof SubmitResponseHelpers]>> => {
  // NOTE(es3n1n): Directly querying from the database to bypass any stale cache entries
  const submitter = await getSubmitterState(db, params.userId)
  if (!submitter) {
    return res.badUnknownUser()
  }

  if (submitter.banned) {
    return res.badPerms()
  }

  const challenge = await getChallenge(db, params.challengeId)
  const flagEntries = challenge?.data.flags ?? []
  if (!challenge || flagEntries.length === 0) {
    return res.badChallenge()
  }

  if (scoringKindOf(challenge.data) !== ChallengeScoringKind.DECAY) {
    // we can assign scores by ourselves only for these
    return res.badChallenge()
  }

  const timeLeft = await rateLimitFlag(redis, params.userId, params.challengeId)
  if (timeLeft !== undefined) {
    log.info(
      {
        user: params.userId,
        chall: challenge.id,
        timeLeft,
      },
      'flag submission rate limit exceeded'
    )
    return res.badRateLimit({ timeLeft })
  }

  const { matched, cheated, cheatedFrom } = await verifyFlagEntries(
    flagEntries,
    params.flag,
    { db, teamId: params.userId, challengeId: params.challengeId }
  )
  if (matched === null) {
    await createSubmission(db, {
      kind: SubmissionKind.FLAG,
      challengeId: params.challengeId,
      userId: params.userId,
      ip: params.submissionIp,
      result: SubmissionResult.INCORRECT,
      details: {
        submittedFlag: params.flag,
      },
    }).catch(err =>
      log.error(
        { err, challengeId: params.challengeId, userId: params.userId },
        'failed to record incorrect flag submission'
      )
    )
    return res.badFlag()
  }

  if (cheated) {
    log.warn(
      {
        user: params.userId,
        chall: challenge.id,
        flag: params.flag,
        cheatedFrom,
      },
      'valid flag for another team; possible flag sharing'
    )
  }

  log.info(
    {
      user: params.userId,
      chall: challenge.id,
      flag: params.flag,
      matchedFlagIndex: matched.index,
    },
    'successfull flag submission'
  )

  let bloodNumber: number | null
  try {
    bloodNumber = await createSolveAndGetBloodNumber(db, {
      challengeId: params.challengeId,
      userId: params.userId,
      submissionIp: params.submissionIp,
      submittedFlag: params.flag,
      matchedFlag: matched,
      cheated,
      cheatedFrom,
    })
  } catch (error) {
    const constraintName = getErrorConstraint(error)
    if (constraintName === 'uq') {
      await createSubmission(db, {
        kind: SubmissionKind.FLAG,
        challengeId: params.challengeId,
        userId: params.userId,
        ip: params.submissionIp,
        result: SubmissionResult.ALREADY_SOLVED,
        details: { submittedFlag: params.flag },
      }).catch(err =>
        log.error(
          { err, challengeId: params.challengeId, userId: params.userId },
          'failed to record already-solved flag submission'
        )
      )
      return res.badAlreadySolvedChallenge()
    }
    if (constraintName === 'uuid_fkey') {
      return res.badUnknownUser()
    }
    throw error
  }

  if (bloodNumber === null) {
    return res.badChallenge()
  }

  if (shouldNotifyBloodbot(bloodNumber)) {
    getUser(db, params.userId)
      .then(user => {
        return sendBloodMessage(user!, challenge.data, bloodNumber)
      })
      .catch(err => {
        log.error(
          { err, challengeId: params.challengeId, userId: params.userId },
          'bloodbot notification failed'
        )
      })
  }

  requestChallengeRecompute(redis, params.challengeId, 'flag')
  forceLeaderboardUpdate(redis)
  return res.goodFlag()
}

export const deleteSolve = async (
  db: DatabaseClient,
  params: {
    challengeId: string
    userId: string
  }
): Promise<Solve[]> => {
  return await db.transaction(async tx => {
    await lockChallenge(tx, params.challengeId)

    // share-lock the user row so a concurrent ban can't sweep the same solves
    // we are about to negate
    const targetUser = await tx
      .select({ banned: users.banned })
      .from(users)
      .where(eq(users.id, params.userId))
      .limit(1)
      .for('share')
      .then(takeUnique)

    const removed = await tx
      .delete(solves)
      .where(
        and(
          eq(solves.userid, params.userId),
          eq(solves.challengeid, params.challengeId)
        )
      )
      .returning()

    if (targetUser?.banned === false) {
      const events = removed
        .filter(s => (s.points ?? 0) !== 0)
        .map(s => ({
          id: crypto.randomUUID(),
          challengeid: params.challengeId,
          userid: params.userId,
          pointsDelta: -s.points,
          source: 'delete' as const,
        }))
      if (events.length > 0) {
        await tx.insert(scoreEvents).values(events)
      }
    }

    return removed
  })
}

export const deleteAllSolves = async (
  db: DatabaseClient,
  params: {
    userId: string
  }
): Promise<Solve[]> => {
  return await db.transaction(async tx => {
    const challengeIds = await tx
      .select({ id: solves.challengeid })
      .from(solves)
      .where(eq(solves.userid, params.userId))
      .orderBy(asc(solves.challengeid))
      .then(rows => rows.map(row => row.id))

    if (challengeIds.length === 0) {
      return []
    }

    for (const challengeId of challengeIds) {
      await lockChallenge(tx, challengeId)
    }

    const targetUser = await tx
      .select({ banned: users.banned })
      .from(users)
      .where(eq(users.id, params.userId))
      .limit(1)
      .for('share')
      .then(takeUnique)

    const removed = await tx
      .delete(solves)
      .where(
        and(
          eq(solves.userid, params.userId),
          inArray(solves.challengeid, challengeIds)
        )
      )
      .returning()

    if (targetUser?.banned === false) {
      const events = removed
        .filter(s => (s.points ?? 0) !== 0)
        .map(s => ({
          id: crypto.randomUUID(),
          challengeid: s.challengeid,
          userid: params.userId,
          pointsDelta: -s.points,
          source: 'delete' as const,
        }))
      if (events.length > 0) {
        await tx.insert(scoreEvents).values(events)
      }
    }

    return removed
  })
}
