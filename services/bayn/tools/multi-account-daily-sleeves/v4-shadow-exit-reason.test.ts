import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { decideV4TicketExitReason, type V4ShadowExitReasonKind } from './v4-shadow/evaluation'

describe('decideV4TicketExitReason', () => {
  test('property: once a V4 shadow ticket triggers an exit reason, flattenMinute never overwrites it', () => {
    const reasons = fc.constantFrom<V4ShadowExitReasonKind>(
      'PROTECTIVE_STOP',
      'PROFIT_TARGET',
      'OPPOSITE_BAND',
      'TIMED_FLATTEN',
    )
    fc.assert(
      fc.property(reasons, fc.boolean(), fc.option(reasons, { nil: null }), (existing, flattenReached, fresh) => {
        expect(
          decideV4TicketExitReason({
            existingExitReason: existing,
            flattenReached,
            freshSignalReason: fresh,
          }),
        ).toBe(existing)
      }),
    )
  })

  test('falls back to TIMED_FLATTEN only when no prior exit reason exists', () => {
    expect(
      decideV4TicketExitReason({
        existingExitReason: null,
        flattenReached: true,
        freshSignalReason: 'PROTECTIVE_STOP',
      }),
    ).toBe('TIMED_FLATTEN')
    expect(
      decideV4TicketExitReason({
        existingExitReason: 'PROTECTIVE_STOP',
        flattenReached: true,
        freshSignalReason: null,
      }),
    ).toBe('PROTECTIVE_STOP')
  })
})
