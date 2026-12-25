import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition } from 'xstate'

import {
  checkWakeEligibility,
  controllerWakeMachine,
  decideSharedMarketDataWake,
  inspectWakeHint,
  sharedMarketDataWakeNeedsClock,
} from './controller-wake'

test('market suppression and eligibility never affect other hints and one sequence gets one wake', () => {
  const base = { nextSequence: 4 }
  const scheduled = { ...base, wakeScheduledSequence: 4 }
  const suppressed = { ...base, marketDataWakeSuppressed: true as const }
  const eligibleAt = '2026-11-19T14:30:30.000Z'
  const due = Date.parse(eligibleAt)
  const gated = { ...base, marketEligibleAt: eligibleAt }
  expect(inspectWakeHint(base, true).value).toBe('Schedule')
  expect(inspectWakeHint(scheduled, false).value).toBe('RetainOnly')
  expect(inspectWakeHint(suppressed, true).value).toBe('RetainOnly')
  expect(inspectWakeHint(suppressed, false).value).toBe('Schedule')
  expect(inspectWakeHint(gated, false).value).toBe('Schedule')
  const waiting = inspectWakeHint(gated, true)
  expect(waiting.value).toBe('CheckEligibility')
  expect(checkWakeEligibility(waiting, gated, due - 1).value).toBe('RetainOnly')
  expect(checkWakeEligibility(waiting, gated, due).value).toBe('Schedule')
  expect(checkWakeEligibility(waiting, { ...gated, ...scheduled }, due).value).toBe('RetainOnly')

  const hint = { type: 'HINT', state: base, marketData: false } as const
  const clock = { type: 'CHECK_TIME', state: gated, nowMs: due } as const
  const initial = initialTransition(controllerWakeMachine)[0]
  expect(getNextSnapshot(controllerWakeMachine, initial, clock)).toBe(initial)
  expect(getNextSnapshot(controllerWakeMachine, waiting, hint)).toBe(waiting)
  for (const value of ['RetainOnly', 'Schedule'] as const) {
    const snapshot = controllerWakeMachine.resolveState({ value })
    expect(snapshot.status).toBe('done')
    expect(getNextSnapshot(controllerWakeMachine, snapshot, hint)).toBe(snapshot)
    expect(getNextSnapshot(controllerWakeMachine, snapshot, clock)).toBe(snapshot)
  }
})

test('shared market-data wake gating skips only ineligible idle data hints and never masks due or scheduled wakes', () => {
  const eligibleAt = '2026-11-19T14:30:30.000Z'
  const dueMs = Date.parse(eligibleAt)
  const nextDueAt = '2026-11-19T14:30:40.000Z'
  const nextDueMs = Date.parse(nextDueAt)
  const active = { active: true, nextSequence: 4 }

  expect(decideSharedMarketDataWake(null, dueMs)).toEqual({ _tag: 'Forward' })
  expect(decideSharedMarketDataWake({ ...active, active: false, marketEligibleAt: eligibleAt }, dueMs - 1)).toEqual({
    _tag: 'Forward',
  })
  expect(sharedMarketDataWakeNeedsClock({ ...active, active: false, marketEligibleAt: eligibleAt })).toBe(false)

  // Unrestricted active state needs no clock read and forwards immediately.
  expect(sharedMarketDataWakeNeedsClock(active)).toBe(false)
  expect(decideSharedMarketDataWake(active, dueMs)).toEqual({ _tag: 'Forward' })

  // In-flight wakeScheduledSequence must always forward so no wake is masked.
  const scheduled = { ...active, wakeScheduledSequence: 4, marketEligibleAt: eligibleAt }
  expect(sharedMarketDataWakeNeedsClock(scheduled)).toBe(false)
  expect(decideSharedMarketDataWake(scheduled, dueMs - 1)).toEqual({ _tag: 'Forward' })
  const scheduledSuppressed = { ...active, wakeScheduledSequence: 4, marketDataWakeSuppressed: true as const }
  expect(sharedMarketDataWakeNeedsClock(scheduledSuppressed)).toBe(false)
  expect(decideSharedMarketDataWake(scheduledSuppressed, dueMs - 1)).toEqual({ _tag: 'Forward' })

  // Suppressed without nextDueAt avoids any clock read and suppresses immediately.
  const suppressedNoDue = { ...active, marketDataWakeSuppressed: true as const }
  expect(sharedMarketDataWakeNeedsClock(suppressedNoDue)).toBe(false)
  expect(decideSharedMarketDataWake(suppressedNoDue, dueMs)).toEqual({ _tag: 'Suppressed' })

  // Suppressed with nextDueAt checks clock and forwards once nextDueAt is reached.
  const suppressedWithDue = { ...active, marketDataWakeSuppressed: true as const, nextDueAt }
  expect(sharedMarketDataWakeNeedsClock(suppressedWithDue)).toBe(true)
  expect(decideSharedMarketDataWake(suppressedWithDue, nextDueMs - 1)).toEqual({ _tag: 'Suppressed' })
  expect(decideSharedMarketDataWake(suppressedWithDue, nextDueMs)).toEqual({ _tag: 'Forward' })

  // Deferred before marketEligibleAt and forwarded at or after marketEligibleAt.
  const gated = { ...active, marketEligibleAt: eligibleAt }
  expect(sharedMarketDataWakeNeedsClock(gated)).toBe(true)
  expect(decideSharedMarketDataWake(gated, dueMs - 1)).toEqual({ _tag: 'Deferred', marketEligibleAt: eligibleAt })
  expect(decideSharedMarketDataWake(gated, dueMs)).toEqual({ _tag: 'Forward' })
  expect(decideSharedMarketDataWake(gated, dueMs + 1)).toEqual({ _tag: 'Forward' })

  // Overdue nextDueAt forwards even if marketEligibleAt is still in the future.
  const overdueWithFutureGate = {
    ...active,
    marketEligibleAt: '2026-11-19T14:31:00.000Z',
    nextDueAt,
  }
  expect(sharedMarketDataWakeNeedsClock(overdueWithFutureGate)).toBe(true)
  expect(decideSharedMarketDataWake(overdueWithFutureGate, nextDueMs - 1)).toEqual({
    _tag: 'Deferred',
    marketEligibleAt: '2026-11-19T14:31:00.000Z',
  })
  expect(decideSharedMarketDataWake(overdueWithFutureGate, nextDueMs)).toEqual({ _tag: 'Forward' })
})
