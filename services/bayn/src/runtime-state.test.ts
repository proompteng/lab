import { expect, test } from 'bun:test'
import { getNextSnapshot } from 'xstate'

import { readyState } from './testing/runtime-fixtures'
import {
  capitalProjectionMachine,
  initialState,
  isReady,
  projectCapitalReadback,
  runtimeHealthMachine,
} from './runtime-state'

test('healthy and failing probes can move any live runtime state, but never revive FAILED', () => {
  const runtime = readyState()
  expect(initialState({}).status).toBe('STARTING')
  for (const value of ['STARTING', 'READY', 'DEGRADED', 'FAILED'] as const) {
    const state = runtimeHealthMachine.resolveState({ value })
    const ready = { type: 'SERVE_READY', runtime } as const
    const failedProbe = { type: 'PROBE', failures: ['dependency unavailable'] } as const
    const healthyProbe = { type: 'PROBE', failures: [] } as const
    expect(state.can(ready)).toBe(value === 'READY')
    expect(getNextSnapshot(runtimeHealthMachine, state, failedProbe).value).toBe(
      value === 'FAILED' ? 'FAILED' : 'DEGRADED',
    )
    expect(getNextSnapshot(runtimeHealthMachine, state, healthyProbe).value).toBe(
      value === 'FAILED' ? 'FAILED' : 'READY',
    )
    if (value === 'FAILED') {
      for (const event of [ready, failedProbe, healthyProbe]) {
        expect(state.can(event)).toBe(false)
        expect(getNextSnapshot(runtimeHealthMachine, state, event)).toBe(state)
      }
    }
  }
})

test('failed authority readback revokes projected eligibility atomically, without altering broker evidence', () => {
  const initial = {
    ...readyState(),
    broker: initialState({
      broker: { expectedAccountId: 'test-account', executionEligible: false, executionDisabledReason: null },
    }).broker,
  }
  const pending = {
    type: 'UNAVAILABLE',
    observation: { _tag: 'Pending', requestHash: null, reason: 'PREPARATION_FAILED' },
  } as const
  const verified = {
    type: 'VERIFIED',
    observation: {
      _tag: 'Realized',
      requestHash: '1'.repeat(64),
      generationHash: '2'.repeat(64),
      grant: 'Research',
      scope: 'Standing',
    },
  } as const
  for (const value of ['NotConfigured', 'Pending', 'Realized'] as const) {
    const state = capitalProjectionMachine.resolveState({ value })
    expect(getNextSnapshot(capitalProjectionMachine, state, pending).value).toBe('Pending')
    expect(getNextSnapshot(capitalProjectionMachine, state, verified).value).toBe('Realized')
  }
  const realized = projectCapitalReadback(initial, verified)
  const failed = projectCapitalReadback(realized, pending)
  if (realized.broker === null) throw new Error('expected a configured broker')
  expect(failed.capitalActivation).toEqual(pending.observation)
  expect(failed.broker).toEqual({
    ...realized.broker,
    executionEligible: false,
    executionDisabledReason: 'CAPITAL_ACTIVATION_NOT_PREPARED',
  })
  expect(isReady(failed)).toBe(false)
})
