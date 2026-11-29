import {
  CompetitionMode,
  type ClientConfig,
  type PublicUserProfile,
  type UserProfile,
} from '@rctf/types'
import {
  useLeaderboardChallenges,
  useSelfUserGraph,
  type GraphCachingPolicy,
} from '$lib/query/leaderboard'
import { modeTiming } from '$lib/utils/competition-mode'
import { toChallengeInfos } from './analytics/analytics-data'

type Profile = UserProfile | PublicUserProfile

// Shared by the profile pages: one competition mode at a time drives the
// solves list, analytics graph and challenge set; jeopardy-only setups never switch.
export function createProfileMode(
  user: () => Profile | null | undefined,
  clientConfig: () => ClientConfig | undefined,
  userId: () => string | null,
  caching?: GraphCachingPolicy
) {
  let selected = $state<CompetitionMode | null>(null)

  const modes = $derived(Object.keys(user()?.modes ?? {}) as CompetitionMode[])
  const mode = $derived(
    selected !== null && modes.includes(selected)
      ? selected
      : (modes[0] ?? CompetitionMode.JEOPARDY)
  )
  const isJeopardy = $derived(mode === CompetitionMode.JEOPARDY)

  const challengesQuery = useLeaderboardChallenges(() => mode)
  const graphQuery = useSelfUserGraph(
    () => user()?.modes[mode]?.globalPlace ?? null,
    userId,
    caching,
    () => mode
  )

  return {
    get modes() {
      return modes
    },
    get mode() {
      return mode
    },
    set mode(value: CompetitionMode) {
      selected = value
    },
    get challenges() {
      return toChallengeInfos(challengesQuery.data)
    },
    get graphData() {
      return graphQuery.data ?? null
    },
    get solves() {
      return (user()?.solves ?? []).filter(
        solve => (solve.mode ?? CompetitionMode.JEOPARDY) === mode
      )
    },
    // dynamic scoring only exists in jeopardy
    get dynamicScores() {
      return isJeopardy ? (user()?.dynamicScores ?? []) : []
    },
    get clientConfig(): ClientConfig | undefined {
      const config = clientConfig()
      if (!config || isJeopardy) return config
      return { ...config, ...modeTiming(config, mode) }
    },
  }
}
