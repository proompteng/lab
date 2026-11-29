import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition } from 'xstate'

import { checkWakeEligibility, controllerWakeMachine, inspectWakeHint } from './controller-wake'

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
