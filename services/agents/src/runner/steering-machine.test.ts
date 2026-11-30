import assert from 'node:assert/strict'
import { expect, it } from 'vitest'
import { initialTransition, transition, type SnapshotFrom } from 'xstate'

import { chaos, reachable } from '../lifecycle-model.test-support'
import type { AgentRunSteeringDirective as Directive } from '../steering/schema'
import { steeringMachine, type SteeringEvent } from './steering-machine'

const directive = (mode: Directive['mode'], seq: number, id = String(seq)): Directive => ({
  id,
  mode,
  seq,
  sender: 'operator',
  status: 'queued',
  createdAt: '2026-11-29T00:00:00.000Z',
})
const pause = directive('pause', 1)
const steer = directive('steer', 2)
const resume = directive('resume', 3)
const startTurn = (turnId: string): SteeringEvent => ({
  type: 'turnStarted',
  source: 'notification',
  turnId,
  threadId: 'thread',
})
type Snapshot = SnapshotFrom<typeof steeringMachine>
type Model = {
  snapshot: Snapshot
  applied: ReadonlySet<string>
  started: ReadonlySet<string>
}
const initial: Model = { snapshot: initialTransition(steeringMachine)[0], applied: new Set(), started: new Set() }

const deliveryEvents: SteeringEvent[] = [{ type: 'boundary' }, { type: 'take' }, { type: 'seal' }, { type: 'abort' }]
for (const d of [pause, steer, resume]) {
  deliveryEvents.push({ type: 'offer', directive: d }, { type: 'acknowledged', id: d.id })
  for (const result of ['delivered', 'missing', 'retry'] as const)
    deliveryEvents.push({ type: 'claim', id: d.id, result })
  for (const result of ['applied', 'rejected', 'follow-up'] as const) {
    if (result === 'follow-up' && d.mode !== 'steer') continue
    deliveryEvents.push({ type: 'result', id: d.id, result })
  }
  for (const status of ['applied', 'rejected'] as const)
    deliveryEvents.push({ type: 'settle', id: d.id, ack: { status } })
}
const events = ({ snapshot }: Model): SteeringEvent[] => [
  ...deliveryEvents,
  ...[pause, resume].map((d): SteeringEvent => ({ type: 'gate', directive: { ...d, status: 'applied' } })),
  // A checkpoint can move only through a prefix whose claims have resolved.
  ...[...snapshot.context.handled.values()]
    .filter((after) =>
      [pause, steer, resume].every(
        ({ seq, id }) => seq <= snapshot.context.after || seq > after || snapshot.context.handled.has(id),
      ),
    )
    .map((after): SteeringEvent => ({ type: 'checkpoint', after })),
]

const step = (model: Model, event: SteeringEvent): Model => {
  const before = model.snapshot
  const [snapshot] = transition(steeringMachine, before, event)
  const { context } = snapshot
  const oldDelivery = before.context.delivery
  const delivery = context.delivery
  const applied = new Set(model.applied)
  const started = new Set(model.started)
  if (delivery?.stage === 'applying' && oldDelivery?.stage !== 'applying') {
    assert.equal(event.type, 'claim')
    assert.equal(before.matches('open'), true)
    assert(!applied.has(delivery.directive.id), 'dispatched a directive twice')
    applied.add(delivery.directive.id)
  }
  for (const [id, item] of context.work) {
    if (item.stage === 'starting' && before.context.work.get(id)?.stage !== 'starting') {
      assert.equal(event.type, 'take')
      assert.equal(before.hasTag('holding'), false, 'took a follow-up while the gate was held')
      assert(!started.has(id), 'started a follow-up twice')
      started.add(id)
    }
  }
  if (event.type === 'seal' || event.type === 'abort' || before.status === 'done') {
    assert(!snapshot.hasTag('holding'), 'kept the gate held after termination')
  }
  if (before.status === 'done') {
    assert.equal(snapshot.status, 'done')
    assert.deepEqual(context, before.context)
  }
  if (event.type === 'gate' && event.directive.mode === 'resume' && event.directive.seq > before.context.gateSeq)
    assert(!snapshot.hasTag('holding'), 'did not release the boundary on a newer resume')
  return { snapshot, applied, started }
}

const key = ({ snapshot, applied, started }: Model) =>
  JSON.stringify({
    value: snapshot.value,
    ...snapshot.context,
    work: [...snapshot.context.work],
    handled: [...snapshot.context.handled].sort((a, b) => a[1] - b[1]),
    completed: [...snapshot.context.completed].sort(),
    applied: [...applied].sort(),
    started: [...started].sort(),
  })

it('exhausts delivery/ack/gate interleavings, including duplicates, failures and cancellation', () => {
  const { states, edges } = reachable(initial, key, events, step)
  expect(edges).toBeGreaterThan(1_000)
  for (const state of states) {
    if (!state.snapshot.hasTag('holding')) continue
    // Under a responsive transport, complete or abandon any in-flight claim, then deliver a new resume.
    let current = state
    const pending = current.snapshot.context.delivery
    if (pending?.stage === 'claiming')
      current = step(current, { type: 'claim', id: pending.directive.id, result: 'retry' })
    if (pending?.stage === 'applying')
      current = step(current, { type: 'result', id: pending.directive.id, result: 'rejected' })
    const fresh = directive('resume', 4)
    current = step(current, { type: 'offer', directive: fresh })
    current = step(current, { type: 'claim', id: fresh.id, result: 'delivered' })
    current = step(current, { type: 'result', id: fresh.id, result: 'applied' })
    assert(!current.snapshot.hasTag('holding'), 'a delivered resume left the runner paused')
  }
}, 30_000)

it('exhausts Codex turn ordering without restarting a completed turn or forgetting an interrupt', () => {
  const turnEvents: SteeringEvent[] = [{ type: 'seal' }, { type: 'abort' }, { type: 'steerUnsupported' }]
  for (const turnId of ['first', 'second']) {
    const turn = { turnId, threadId: 'thread' }
    turnEvents.push(
      startTurn(turnId),
      { type: 'turnStarted', source: 'response', ...turn },
      { type: 'turnEnded', ...turn },
    )
    turnEvents.push(
      { type: 'interrupting', ...turn },
      { type: 'goalSuspending', threadId: 'thread' },
      { type: 'goalResumed' },
    )
  }
  const { states } = reachable(
    initial,
    key,
    () => turnEvents,
    (state, event) => {
      const next = step(state, event)
      const before = state.snapshot.context.turn
      const current = next.snapshot.context.turn
      if (current) {
        assert(!next.snapshot.context.completed.has(JSON.stringify([current.threadId, current.turnId])))
        if (before?.turnId === current.turnId && before.stage === 'interrupting')
          assert.equal(current.stage, 'interrupting')
      }
      return next
    },
  )
  expect(states.some(({ snapshot }) => snapshot.context.turn?.stage === 'interrupting')).toBe(true)
})

it('does not double-apply across 1,024 adversarial steering sequences with fresh and late gates', () => {
  chaos(
    initial,
    (state): SteeringEvent[] => [
      ...events(state),
      { type: 'gate', directive: directive('pause', 4, 'later-pause') },
      { type: 'gate', directive: directive('resume', 5, 'later-resume') },
      startTurn('first'),
      { type: 'turnEnded', threadId: 'thread', turnId: 'first' },
    ],
    step,
  )
})
