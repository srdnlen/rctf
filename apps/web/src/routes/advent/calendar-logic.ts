import { intervalToDuration } from '$lib/utils/time'
import type { Challenge } from '@rctf/types'

export type DoorState = 'open' | 'locked' | 'pending'

export type AdventDoor = {
  day: number
  releaseTime: number
  state: DoorState
  challenge: Challenge | null
}

// locked: not yet released; pending: released but the challenge is missing or hidden.
export function buildDoors(
  challenges: readonly Challenge[],
  releaseTimes: readonly number[],
  now: number
): AdventDoor[] {
  const byDay = new Map(
    challenges
      .filter(challenge => challenge.adventDay !== undefined)
      .map(challenge => [challenge.adventDay!, challenge])
  )
  return releaseTimes.map((releaseTime, index) => {
    const day = index + 1
    const challenge = byDay.get(day) ?? null
    const state: DoorState = challenge
      ? 'open'
      : now < releaseTime
        ? 'locked'
        : 'pending'
    return { day, releaseTime, state, challenge }
  })
}

// Next release still in the future, used to refresh the calendar when a door opens.
export function nextReleaseTime(
  releaseTimes: readonly number[],
  now: number
): number | null {
  return releaseTimes.find(time => time > now) ?? null
}

const pad = (value: number) => String(value).padStart(2, '0')

// "2d 04:05:06" or "04:05:06" when less than a day is left.
export function formatCountdown(ms: number): string {
  const { days, hours, minutes, seconds } = intervalToDuration(Math.max(0, ms))
  const clock = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
  return days > 0 ? `${days}d ${clock}` : clock
}
