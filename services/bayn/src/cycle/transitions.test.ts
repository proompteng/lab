import { expect, test } from 'bun:test'
import { getNextSnapshot, type EventFrom } from 'xstate'

import { nativeJevFixture } from '../jev/native.test-support'
import { JevPurpose } from '../jev/portfolio'
import { CycleState } from './model'
import { makeInitialCycle } from './store/decisions'
import { cycleMachine, initialCycleState } from './transitions'

test('cycle commands preserve the durable states and final states absorb every command', () => {
  const { draft } = nativeJevFixture(JevPurpose.Manage)
  const at = draft.window.submissionOpenAt
  const cycle = makeInitialCycle(draft, at)
  const types = ['ACTIVATE', 'BIND_DECISION', 'COMPLETE', 'NO_TRADE', 'BLOCK'] as const satisfies readonly EventFrom<
    typeof cycleMachine
  >['type'][]
  const matrix: Partial<Record<CycleState, Partial<Record<(typeof types)[number], CycleState>>>> = {
    [CycleState.Pending]: { ACTIVATE: CycleState.Active, BLOCK: CycleState.Blocked },
    [CycleState.Active]: {
      ACTIVATE: CycleState.Active,
      BIND_DECISION: CycleState.Active,
      COMPLETE: CycleState.Completed,
      NO_TRADE: CycleState.NoTrade,
      BLOCK: CycleState.Blocked,
    },
  }
  expect(String(initialCycleState())).toBe('PENDING')
  for (const state of Object.values(CycleState)) {
    const snapshot = cycleMachine.resolveState({ value: state })
    expect(snapshot.status).toBe(matrix[state] === undefined ? 'done' : 'active')
    for (const type of types) {
      const target = matrix[state]?.[type]
      const event = { type, observedAt: at, cycle: { ...cycle, state, bindings: { decisionHash: 'a'.repeat(64) } } }
      expect(snapshot.can(event)).toBe(target !== undefined)
      expect(getNextSnapshot(cycleMachine, snapshot, event).value).toBe(target ?? state)
    }
  }
})

test('activation and binding use the half-open cutoff and completion requires a bound decision', () => {
  const { draft } = nativeJevFixture(JevPurpose.Manage)
  const cycle = makeInitialCycle(draft, draft.window.submissionOpenAt)
  const { submissionCutoffAt } = cycle.window
  const pending = cycleMachine.resolveState({ value: CycleState.Pending })
  const active = cycleMachine.resolveState({ value: CycleState.Active })
  expect(
    pending.can({ type: 'ACTIVATE', cycle, observedAt: new Date(Date.parse(cycle.updatedAt) - 1).toISOString() }),
  ).toBe(false)
  expect(
    getNextSnapshot(cycleMachine, pending, { type: 'ACTIVATE', cycle, observedAt: submissionCutoffAt }).value,
  ).toBe(CycleState.Blocked)
  const bound = { ...cycle, state: CycleState.Active, bindings: { decisionHash: 'a'.repeat(64) } }
  expect(
    getNextSnapshot(cycleMachine, active, { type: 'BIND_DECISION', cycle: bound, observedAt: submissionCutoffAt })
      .value,
  ).toBe(CycleState.Blocked)
  for (const type of ['COMPLETE', 'NO_TRADE'] as const) {
    const unbound = { ...cycle, state: CycleState.Active }
    const event = { type, cycle: unbound, observedAt: submissionCutoffAt }
    expect(active.can(event)).toBe(false)
    expect(getNextSnapshot(cycleMachine, active, event)).toBe(active)
  }
})
