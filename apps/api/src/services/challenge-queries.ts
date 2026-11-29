import { challenges, users, type DatabaseClient } from '@rctf/db'
import { takeUnique } from '@rctf/db/util'
import { ChallengeScoringKind, CompetitionMode } from '@rctf/types'
import { and, eq, sql } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'

export const userIsNotBanned = eq(users.banned, false)
export const nonBannedUserJoin = (ownerId: PgColumn) =>
  and(eq(users.id, ownerId), userIsNotBanned)

export const challengeIsPublicSql = and(
  sql`COALESCE((${challenges.data} ->> 'hidden')::boolean, false) = false`,
  sql`COALESCE((${challenges.data} ->> 'releaseTime')::bigint, 0) <= ${sql.raw('extract(epoch from now())::bigint * 1000')}`
)!

export const modeOf = (data: { mode?: CompetitionMode | null }) =>
  data.mode ?? CompetitionMode.JEOPARDY

// Challenges without a `mode` belong to jeopardy, so existing data needs no backfill.
export const challengeModeSql = (mode: CompetitionMode) =>
  sql`COALESCE(${challenges.data} ->> 'mode', ${CompetitionMode.JEOPARDY}) = ${mode}`

// Mode of a challenge by id; unknown ids fall back to jeopardy (routes 404 them later).
export const getChallengeMode = async (
  db: DatabaseClient,
  id: string
): Promise<CompetitionMode> => {
  const row = await db
    .select({
      mode: sql<CompetitionMode | null>`${challenges.data} ->> 'mode'`,
    })
    .from(challenges)
    .where(eq(challenges.id, id))
    .limit(1)
    .then(takeUnique)
  return row?.mode ?? CompetitionMode.JEOPARDY
}

export const scoringKindOf = (data: {
  scoring?: { kind: ChallengeScoringKind } | null
}): ChallengeScoringKind => data.scoring?.kind ?? ChallengeScoringKind.DECAY

export const isDecayKind = sql`COALESCE(${challenges.data} -> 'scoring' ->> 'kind', ${ChallengeScoringKind.DECAY}) = ${ChallengeScoringKind.DECAY}`
