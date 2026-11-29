export function getTimeOrdinal(n: number): string {
  const suffixes = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  const suffix = suffixes[(v - 20) % 10] ?? suffixes[v] ?? suffixes[0]
  return `${n}${suffix}`
}

export const ADVENT_DAYS = 25

const DAY_MS = 24 * 60 * 60 * 1000

// Daily release time of the advent doors, "HH:MM" in UTC.
export const ADVENT_RELEASE_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

// Release instants of advent doors 1..25: door 1 at the first `releaseTime` (UTC "HH:MM")
// at or after `startTime`, then one a day; without a release time door 1 opens at `startTime`.
export function adventReleaseTimes(
  startTime: number,
  releaseTime?: string
): number[] {
  let first = startTime
  if (releaseTime) {
    const [hours, minutes] = releaseTime.split(':').map(Number)
    first = startTime - (startTime % DAY_MS) + (hours! * 60 + minutes!) * 60_000
    if (first < startTime) first += DAY_MS
  }
  return Array.from({ length: ADVENT_DAYS }, (_, i) => first + i * DAY_MS)
}
