import { solves, users, type DatabaseClient } from '@rctf/db'
import { takeUnique } from '@rctf/db/util'
import { ChallengeScoringKind, CompetitionMode } from '@rctf/types'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import {
  leaderboardOrderSqlFor,
  rankColumns,
  userIsPublicRankedSqlFor,
} from '../cache/leaderboard'
import { preparedPerDb } from '../lib/prepared'
import { modeOf, scoringKindOf } from './challenge-queries'
import { getChallenge, getLeaderboardChallengeData } from './challenges'
import { userNameSearchFilter } from './users'

type LeaderboardEntryRow = Pick<
  typeof users.$inferSelect,
  'id' | 'name' | 'division' | 'score' | 'globalRank' | 'divisionRank'
>

const leaderboardEntrySelection = (mode: CompetitionMode) => ({
  id: users.id,
  name: users.name,
  score: rankColumns[mode].score,
  division: users.division,
  divisionRank: rankColumns[mode].divisionRank,
  globalRank: rankColumns[mode].globalRank,
})

// Jeopardy keeps its original statement names; other modes get a suffix.
const statementName = (name: string, mode: CompetitionMode) =>
  mode === CompetitionMode.JEOPARDY ? name : `${name}_${mode}`

const hydrateLeaderboardEntries = async (
  db: DatabaseClient,
  entries: LeaderboardEntryRow[],
  mode: CompetitionMode
) => {
  if (entries.length === 0) {
    return []
  }

  const {
    solves: userSolves,
    dynamicScores,
    userInfo,
  } = await getLeaderboardChallengeData(
    db,
    entries.map(entry => entry.id),
    mode
  )

  return entries.map(entry => {
    const info = userInfo.get(entry.id)
    return {
      id: entry.id,
      name: entry.name,
      division: entry.division,
      score: entry.score,
      divisionPlace: entry.divisionRank ?? 0,
      globalPlace: entry.globalRank ?? null,
      avatarUrl: info?.avatarUrl ?? null,
      countryCode: info?.countryCode ?? null,
      statusText: info?.statusText ?? null,
      solves: Array.from(userSolves.get(entry.id) ?? []).map(solve => ({
        id: solve.challengeId,
        solveTime: solve.solveTime,
      })),
      dynamicScores: dynamicScores.get(entry.id) ?? [],
    }
  })
}

export const searchLeaderboard = async (
  db: DatabaseClient,
  search: string,
  limit: number,
  offset: number,
  division?: string,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
) => {
  const searchFilter = userNameSearchFilter(search)

  const whereClause = and(
    searchFilter,
    userIsPublicRankedSqlFor(mode),
    division ? eq(users.division, division) : undefined
  )

  const [totalRow, matchingUsers] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(whereClause)
      .then(takeUnique),
    db
      .select(leaderboardEntrySelection(mode))
      .from(users)
      .where(whereClause)
      .orderBy(
        sql`similarity(${users.name}, ${search}) DESC`,
        asc(users.createdAt)
      )
      .limit(limit)
      .offset(offset),
  ])

  return {
    total: totalRow?.count ?? 0,
    leaderboard: await hydrateLeaderboardEntries(db, matchingUsers, mode),
  }
}

const buildLeaderboardQueries = (db: DatabaseClient, mode: CompetitionMode) => {
  const publicRanked = userIsPublicRankedSqlFor(mode)
  const divisionWhereClause = and(
    publicRanked,
    eq(users.division, sql.placeholder('division'))
  )
  return {
    count: db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(publicRanked)
      .prepare(statementName('rctf_leaderboard_count', mode)),
    divisionCount: db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .where(divisionWhereClause)
      .prepare(statementName('rctf_leaderboard_count_division', mode)),
    page: db
      .select(leaderboardEntrySelection(mode))
      .from(users)
      .where(publicRanked)
      .orderBy(leaderboardOrderSqlFor(mode))
      .limit(sql.placeholder('limit'))
      .offset(sql.placeholder('offset'))
      .prepare(statementName('rctf_leaderboard_page', mode)),
    divisionPage: db
      .select(leaderboardEntrySelection(mode))
      .from(users)
      .where(divisionWhereClause)
      .orderBy(leaderboardOrderSqlFor(mode))
      .limit(sql.placeholder('limit'))
      .offset(sql.placeholder('offset'))
      .prepare(statementName('rctf_leaderboard_page_division', mode)),
  }
}

const preparedLeaderboardQueries = {
  [CompetitionMode.JEOPARDY]: preparedPerDb(db =>
    buildLeaderboardQueries(db, CompetitionMode.JEOPARDY)
  ),
  [CompetitionMode.ADVENT]: preparedPerDb(db =>
    buildLeaderboardQueries(db, CompetitionMode.ADVENT)
  ),
}

export const getLeaderboardWithTotal = async (
  db: DatabaseClient,
  limit: number,
  offset: number,
  division?: string,
  mode: CompetitionMode = CompetitionMode.JEOPARDY
) => {
  const prepared = preparedLeaderboardQueries[mode](db)

  const [totalRow, leaderboard] = await Promise.all([
    (division
      ? prepared.divisionCount.execute({ division })
      : prepared.count.execute()
    ).then(takeUnique),
    limit > 0
      ? division
        ? prepared.divisionPage.execute({ division, limit, offset })
        : prepared.page.execute({ limit, offset })
      : Promise.resolve([]),
  ])

  return {
    total: totalRow?.count ?? 0,
    leaderboard: await hydrateLeaderboardEntries(db, leaderboard, mode),
  }
}

export const getChallengeLeaderboardWithTotal = async (
  db: DatabaseClient,
  challengeId: string,
  limit: number,
  offset: number,
  division?: string,
  search?: string
) => {
  const challenge = await getChallenge(db, challengeId)
  if (!challenge) {
    return { total: 0, leaderboard: [] }
  }

  const mode = modeOf(challenge.data)
  const whereClause = and(
    userIsPublicRankedSqlFor(mode),
    division ? eq(users.division, division) : undefined,
    search ? userNameSearchFilter(search) : undefined
  )
  const solveJoin = and(
    eq(solves.userid, users.id),
    eq(solves.challengeid, challengeId)
  )
  const orderBy =
    scoringKindOf(challenge.data) === ChallengeScoringKind.DYNAMIC
      ? [desc(solves.points), asc(solves.pointsUpdatedAt), asc(solves.userid)]
      : [asc(solves.createdat), asc(solves.userid)]

  const [totalRow, leaderboard] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(users)
      .innerJoin(solves, solveJoin)
      .where(whereClause)
      .then(takeUnique),
    db
      .select(leaderboardEntrySelection(mode))
      .from(users)
      .innerJoin(solves, solveJoin)
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(limit)
      .offset(offset),
  ])

  return {
    total: totalRow?.count ?? 0,
    leaderboard: await hydrateLeaderboardEntries(db, leaderboard, mode),
  }
}

type LeaderboardFilters = {
  limit: number
  offset: number
  division?: string
  search?: string
  challenge?: string
  mode?: CompetitionMode
}

export const getLeaderboardWithFilters = (
  db: DatabaseClient,
  {
    limit,
    offset,
    division,
    search,
    challenge,
    mode = CompetitionMode.JEOPARDY,
  }: LeaderboardFilters
) => {
  if (challenge) {
    return getChallengeLeaderboardWithTotal(
      db,
      challenge,
      limit,
      offset,
      division,
      search
    )
  }

  if (search) {
    return searchLeaderboard(db, search, limit, offset, division, mode)
  }

  return getLeaderboardWithTotal(db, limit, offset, division, mode)
}
