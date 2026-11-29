import { CompetitionMode } from '@rctf/types'
import { getContext, setContext } from 'svelte'

const MODE_CONTEXT = Symbol('competition-mode')

// Pages under /advent set this; everything else stays jeopardy.
export const setCompetitionMode = (mode: CompetitionMode): void => {
  setContext(MODE_CONTEXT, mode)
}

export const getCompetitionMode = (): CompetitionMode =>
  getContext<CompetitionMode | undefined>(MODE_CONTEXT) ??
  CompetitionMode.JEOPARDY

type ModesConfig = {
  startTime: number
  endTime: number
  modes: { advent: { startTime: number; endTime: number } }
}

export const modeTiming = (
  config: ModesConfig | undefined,
  mode: CompetitionMode
): { startTime: number; endTime: number } | null => {
  if (!config) return null
  return mode === CompetitionMode.ADVENT
    ? config.modes.advent
    : { startTime: config.startTime, endTime: config.endTime }
}
