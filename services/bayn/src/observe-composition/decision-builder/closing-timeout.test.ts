import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { computeClosingArchiveTimeoutMs } from './closing'

describe('computeClosingArchiveTimeoutMs', () => {
  test('property: stays positive and bounded by half the remaining pass budget', () => {
    fc.assert(
      fc.property(fc.integer({ min: 30, max: 30_000 }), fc.integer({ min: 0, max: 60_000 }), (remainingMs, prepMs) => {
        const timeout = computeClosingArchiveTimeoutMs(remainingMs, prepMs)
        expect(timeout).toBeGreaterThanOrEqual(1)
        expect(timeout).toBeLessThanOrEqual(Math.floor(remainingMs / 2))
        if (2 * prepMs < remainingMs) {
          expect(timeout).toBe(Math.max(1, Math.floor(Math.min(remainingMs / 2, remainingMs - 2 * prepMs))))
        } else {
          expect(timeout).toBe(1)
        }
      }),
    )
  })

  test('reserves 2x prep latency for fallback reconciliation', () => {
    expect(computeClosingArchiveTimeoutMs(20_000, 10_000)).toBe(1)
    expect(computeClosingArchiveTimeoutMs(27_000, 3_000)).toBe(13_500)
    expect(computeClosingArchiveTimeoutMs(1_000, undefined)).toBe(500)
  })
})
