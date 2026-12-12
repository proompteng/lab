import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { universe } from './policy'

// Closed-form synthetic input from the signed 7B CUDA verifier, not market data.
export const synthetic = (length = 226) =>
  Array.from({ length }, (_, day) =>
    universe.map((_, i) => 100_000 + i * 1103 + day * (23 - 3 * i) + ((day * (i + 5) * 97) % 4201)),
  )

export const fixture = (length = 201) => {
  const calendar = Array.from({ length: length + 1 }, (_, t) => {
    const openAt = Date.parse('2025-01-06T14:30:00Z') + (t + 2 * Math.floor(t / 5)) * 86_400_000
    return { openAt, closeAt: openAt + 23_400_000, date: new Date(openAt).toISOString().slice(0, 10) }
  })
  const bars = synthetic(length).map((row, t) =>
    universe.map((symbol, i) => ({
      symbol,
      date: calendar[t].date,
      availableAt: calendar[t].closeAt + 60_000,
      close: row[i],
    })),
  )
  return {
    schema: 'bayn.macro-swing-growth-close-snapshot.v1',
    datasetVersion: 'synthetic.v1',
    adjustment: 'all',
    calendar,
    bars,
  }
}

export const evidence = (snapshot: ReturnType<typeof fixture>) => ({
  snapshot,
  snapshotHash: Result.getOrThrow(canonicalHashV1Result(snapshot)),
  asOf: snapshot.calendar[snapshot.calendar.length - 1].openAt,
})
