import type { Challenge } from '@rctf/types'
import {
  buildDoors,
  formatCountdown,
  nextReleaseTime,
} from '$routes/advent/calendar-logic'
import { describe, expect, it } from 'bun:test'

const releaseTimes = [100, 200, 300]
const challenge = (adventDay: number) =>
  ({ id: `day-${adventDay}`, adventDay }) as Challenge

describe('buildDoors', () => {
  it('opens released days, locks future ones and flags missing ones', () => {
    const doors = buildDoors([challenge(1)], releaseTimes, 250)
    expect(doors.map(door => door.state)).toEqual(['open', 'pending', 'locked'])
    expect(doors[0]!.challenge?.id).toBe('day-1')
    expect(doors.map(door => door.day)).toEqual([1, 2, 3])
  })

  it('ignores challenges without an advent day', () => {
    const stray = { id: 'jeopardy' } as Challenge
    const doors = buildDoors([stray], releaseTimes, 0)
    expect(doors.every(door => door.challenge === null)).toBe(true)
  })
})

describe('nextReleaseTime', () => {
  it('returns the next future release or null', () => {
    expect(nextReleaseTime(releaseTimes, 150)).toBe(200)
    expect(nextReleaseTime(releaseTimes, 300)).toBeNull()
  })
})

describe('formatCountdown', () => {
  it('shows days only when at least one is left and clamps negatives', () => {
    expect(formatCountdown(3_723_000)).toBe('01:02:03')
    expect(formatCountdown(90_061_000)).toBe('1d 01:01:01')
    expect(formatCountdown(-5)).toBe('00:00:00')
  })
})
