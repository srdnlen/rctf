import { CompetitionMode } from '@rctf/types'
import { challengesQueryOptionsFor } from '$lib/query/challenges'
import type { PageLoad } from './$types'

export const load: PageLoad = async ({ parent }) => {
  const { queryClient } = await parent()
  await queryClient.prefetchQuery(
    challengesQueryOptionsFor(CompetitionMode.ADVENT)
  )
}
