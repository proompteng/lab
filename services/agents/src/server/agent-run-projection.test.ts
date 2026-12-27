import assert from 'node:assert/strict'
import { expect, it } from 'vitest'

import { reachable } from '../lifecycle-model.test-support'
import { projectAgentRun } from './agent-run-projection'

type State = { status: string; witnessed: string; cancellation?: boolean; receipt?: string }
type Event =
  | { kind: 'Cancel' }
  | { kind: 'Receipt'; phase: string }
  | { kind: 'Missing' }
  | { kind: 'Observed' | 'Deleted'; uid: string; phase: string }

const terminal = ['Succeeded', 'Failed', 'Cancelled']
const resource = (uid: string, phase: string) => ({ metadata: { name: 'same-name', uid }, status: { phase } })
const observations: Event[] = [{ kind: 'Missing' }]
for (const kind of ['Observed', 'Deleted'] as const) {
  for (const uid of ['original', 'replacement', '']) {
    for (const phase of ['Running', ...terminal]) observations.push({ kind, uid, phase })
  }
}

const events = (state: State) => {
  const choices = [...observations]
  if (!state.receipt) {
    for (const phase of terminal) choices.push({ kind: 'Receipt', phase })
    if (!state.cancellation && !terminal.includes(state.status)) choices.push({ kind: 'Cancel' })
  }
  return choices
}

const step = (state: State, event: Event): State => {
  if (event.kind === 'Cancel') return { ...state, cancellation: true, status: 'Cancelling' }
  if (event.kind === 'Receipt') return { ...state, receipt: event.phase }

  const decision = projectAgentRun(
    {
      id: 'row',
      agentName: 'agent',
      deliveryId: 'delivery',
      provider: 'job',
      externalRunId: 'same-name',
      status: state.status,
      receiptPhase: state.receipt,
      payload: {
        resource: resource('original', state.witnessed),
        cancellation: state.cancellation ? { uid: 'original' } : undefined,
      },
    },
    event.kind === 'Missing' ? event : { kind: event.kind, resource: resource(event.uid, event.phase) },
  )

  const phase = event.kind === 'Missing' ? undefined : event.phase
  const outcomes = terminal.filter((value) => [state.witnessed, state.receipt, phase].includes(value))
  if ((event.kind !== 'Missing' && event.uid !== 'original') || outcomes.length > 1) {
    assert.equal(decision.kind, 'Conflict')
    return state
  }
  assert.notEqual(decision.kind, 'Conflict')
  const status = 'status' in decision ? decision.status : state.status
  if (outcomes.length) assert.equal(status, outcomes[0])
  else if (state.status === 'Cancelled') assert.equal(status, 'Cancelled')
  else if (event.kind !== 'Observed') assert.equal(status, state.cancellation ? 'Cancelled' : 'Unknown')
  else assert.equal(status, state.cancellation ? 'Cancelling' : 'Running')

  if (phase && terminal.includes(phase) && state.witnessed !== phase) {
    assert.equal(decision.kind, 'Project', 'a new terminal observation must persist the witness')
  }
  if (decision.kind !== 'Project') return { ...state, status }
  assert(phase)
  assert(!terminal.includes(status) || phase === status, 'a stale snapshot replaced terminal evidence')
  return { ...state, status, witnessed: phase }
}

it('preserves AgentRun identity and terminal evidence across reordered observations, cancellations and receipts', () => {
  const initial: State = { status: 'Running', witnessed: 'Running' }
  const { states } = reachable(initial, (state) => JSON.stringify(state), events, step)
  expect(states).toContainEqual({ status: 'Cancelled', cancellation: true, witnessed: 'Running' })
  expect(states).toContainEqual({ status: 'Cancelled', cancellation: true, witnessed: 'Cancelled' })
})
