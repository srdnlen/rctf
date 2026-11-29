import { challenges, type DatabaseClient } from '@rctf/db'
import { CompetitionMode, GetLeaderboardChallengesRouteV2 } from '@rctf/types'
import { and, sql } from 'drizzle-orm'
import { preparedPerDb } from '../../../../lib/prepared'
import {
  challengeIsPublicSql,
  challengeModeSql,
  scoringKindOf,
} from '../../../../services/challenge-queries'
import leaderboardGroup from '../group'

const buildLeaderboardChallenges = (
  db: DatabaseClient,
  mode: CompetitionMode
) =>
  db
    .select({
      id: challenges.id,
      data: challenges.data,
      score: challenges.score,
      solveCount: challenges.solveCount,
      firstBloodIds: sql<string[]>`
        COALESCE((
          SELECT ARRAY_AGG(first_blood.userid ORDER BY first_blood.createdat ASC, first_blood.id ASC)
          FROM (
            SELECT solves.userid, solves.createdat, solves.id
            FROM solves
            INNER JOIN "users" ON "users".id = solves.userid
            WHERE solves.challengeid = challenges.id
              AND solves.source = 'flag'
              AND "users".banned = false
            ORDER BY solves.createdat ASC, solves.id ASC
            LIMIT 3
          ) AS first_blood
        ), ARRAY[]::text[])
      `.as('first_blood_ids'),
    })
    .from(challenges)
    .where(and(challengeIsPublicSql, challengeModeSql(mode)))
    .prepare(
      mode === CompetitionMode.JEOPARDY
        ? 'rctf_leaderboard_challenges'
        : `rctf_leaderboard_challenges_${mode}`
    )

const preparedLeaderboardChallenges = {
  [CompetitionMode.JEOPARDY]: preparedPerDb(db =>
    buildLeaderboardChallenges(db, CompetitionMode.JEOPARDY)
  ),
  [CompetitionMode.ADVENT]: preparedPerDb(db =>
    buildLeaderboardChallenges(db, CompetitionMode.ADVENT)
  ),
}

leaderboardGroup.route(
  GetLeaderboardChallengesRouteV2,
  async ({ ctx, res, query }) => {
    const rows = await preparedLeaderboardChallenges[
      query.mode ?? CompetitionMode.JEOPARDY
    ](ctx.var.db).execute()

    return res.goodLeaderboardChallengesV2({
      challenges: Object.fromEntries(
        rows.map(row => {
          const scoringKind = scoringKindOf(row.data)
          return [
            row.id,
            {
              name: row.data.name ?? '',
              category: row.data.category ?? '',
              points: row.score ?? 0,
              solves: row.solveCount ?? 0,
              sortWeight: row.data.sortWeight ?? null,
              scoringKind,
              firstSolvers: (row.firstBloodIds ?? []).map(id => ({ id })),
            },
          ]
        })
      ),
    })
  }
)
