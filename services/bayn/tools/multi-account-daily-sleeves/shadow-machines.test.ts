import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { classifyXenonPrewarmState } from '@/src/observe-composition/xenon-prewarm-machine'
import {
  decideV4TicketExitReason,
  verifyShadowMachinesInstantiate,
  type V4ShadowExitReasonKind,
} from './shadow-machines'

describe('shadow and prewarm explicit state machines', () => {
  test('all shadow XState machines instantiate in valid initial states', () => {
    expect(verifyShadowMachinesInstantiate()).toEqual([
      'bayn.v4ShadowSession:DiscoveringCalendar',
      'bayn.v4ShadowTicket:PendingEntry',
      'bayn.intradayShadowSession:DiscoveringCalendar',
      'bayn.scorecardRefresh:Idle',
    ])
  })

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

  test('decideV4TicketExitReason falls back to TIMED_FLATTEN only when no prior exit reason exists', () => {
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

  test('classifyXenonPrewarmState surfaces DegradedStaleAtOpen instead of silent AlreadyWarm', () => {
    expect(
      classifyXenonPrewarmState({
        alreadyCached: true,
        inPreOpenVerifyWindow: false,
        openReached: true,
        verifiedForSession: false,
      }),
    ).toBe('DegradedStaleAtOpen')
    expect(
      classifyXenonPrewarmState({
        alreadyCached: true,
        inPreOpenVerifyWindow: false,
        openReached: true,
        verifiedForSession: true,
      }),
    ).toBe('VerifiedForSession')
    expect(
      classifyXenonPrewarmState({
        alreadyCached: true,
        inPreOpenVerifyWindow: true,
        openReached: false,
        verifiedForSession: false,
      }),
    ).toBe('VerifyingPreOpen')
  })
})
