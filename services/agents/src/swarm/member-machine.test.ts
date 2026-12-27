import assert from 'node:assert/strict'
import { expect, it } from 'vitest'

import { chaos, reachable } from '../lifecycle-model.test-support'
import { advanceMember, pendingSteering, type MemberEvent } from './member-machine'
import type { Member } from './state'

const at = '2026-11-29T00:00:00.000Z'
const initial: Member = {
  name: 'worker',
  provider: 'codex',
  agentRef: 'codex-agent',
  workspaceMode: 'inherit',
  workspaceClaim: 'worker-pvc',
  workspaceBinding: '00000000-0000-4000-8000-000000000000',
  spawnedBy: 'human',
  briefSeq: '1',
  state: 'stopped',
  stateSince: at,
  attempt: 0,
  seen: '0',
  addressed: '1',
  unresolved: true,
}

type World = {
  member: Member
  resource: 'missing' | 'running' | 'finished' | 'deleting'
  // Independent of the AgentRun API: an old Pod can still be using the workspace.
  writer?: string
}
type Event = MemberEvent | { type: 'poll' | 'finish' | 'removeResource' | 'removeWriter' }

const world: World = { member: initial, resource: 'missing' }
const update = ({ member }: World) => ({ at, nonce: `run-${member.attempt + 1}` })
const observe = (resource: World['resource']) =>
  resource === 'missing'
    ? null
    : {
        uid: 'current-uid',
        phase: resource === 'finished' ? 'Succeeded' : 'Running',
        terminal: resource === 'finished',
        deleting: resource === 'deleting',
      }
const post = (world: World, seq: string, sender: string, urgent: boolean): MemberEvent => ({
  type: 'post',
  post: {
    sender,
    seq,
    createdAt: at,
    kind: sender === 'worker' ? 'handoff' : 'message',
    text: 'Board post',
    mentions: sender === 'worker' ? [] : ['worker'],
  },
  urgent,
  nonce: update(world).nonce,
})

const events = (world: World, fuzz = false): Event[] => {
  const next = update(world)
  const runNonce = world.member.run?.nonce ?? 'stale'
  const result: Event[] = [
    { type: 'assign', seq: '1', ...next },
    { type: 'retry', ...next },
    { type: 'markWriteOutcome', runNonce, writeOutcome: 'unknown_outcome' },
    { type: 'markWriteOutcome', runNonce: 'stale', writeOutcome: 'unknown_outcome' },
    { type: 'kill', cleanupWorkspace: false, at },
    { type: 'kill', cleanupWorkspace: true, at },
    { type: 'poll' },
    { type: 'finish' },
    { type: 'removeResource' },
    { type: 'removeWriter' },
    { type: 'reconcile', runNonce: 'stale', run: observe('running') },
    { type: 'drained', runNonce: 'stale', observed: null, ...next },
    { type: 'drained', runNonce, observed: observe('running'), ...next },
  ]
  for (const by of ['human', 'worker']) {
    result.push({
      type: 'replace',
      by,
      seq: '3',
      profile: { provider: 'codex', agentRef: 'codex-agent', model: 'new' },
      ...next,
    })
  }
  for (const seq of fuzz ? ['1', '2', '3', '4'] : ['1', '2', '3']) {
    result.push(post(world, seq, 'human', true), post(world, seq, 'human', false))
    if (fuzz) result.push(post(world, seq, 'worker', false))
    result.push({ type: 'steered', runNonce, seq }, { type: 'steered', runNonce: 'stale', seq })
  }
  for (const ready of [true, false]) {
    for (const cursor of fuzz ? ['0', '2', '4'] : ['0', '2']) {
      for (const previousId of [undefined, 'current', 'superseded']) {
        result.push({
          type: 'wait',
          runNonce,
          ready,
          at,
          previousId,
          wait: { id: 'current', since: cursor, mentionsOnly: true },
        })
      }
    }
  }
  return result
}

const step = (prior: World, event: Event): World => {
  const member = { ...prior.member }
  const next = { ...prior, member }
  switch (event.type) {
    case 'poll': {
      const observed = observe(prior.resource)
      const plan = advanceMember(member, { type: 'reconcile', runNonce: member.run?.nonce, run: observed })
      if (plan?.type === 'createRun') {
        assert.notEqual(prior.member.state, 'killed', 'a killed member emitted a create')
        assert.equal(prior.resource, 'missing', 'created a second active AgentRun')
        assert.equal(prior.writer, undefined, 'created a new writer before the old Pod drained')
        next.writer = plan.run.nonce
        next.resource = 'running'
        advanceMember(member, { type: 'reconcile', runNonce: plan.run.nonce, run: observe(next.resource) })
      } else if (plan?.type === 'deleteRun') {
        assert.equal(plan.run.nonce, prior.member.run?.nonce)
        next.resource = 'deleting'
      } else if (plan?.type === 'checkDrain' && !prior.writer) {
        advanceMember(member, { type: 'drained', runNonce: plan.run.nonce, observed, ...update(prior) })
        next.resource = 'missing'
      } else if (plan?.type === 'cleanupWorkspace' && !prior.writer) {
        advanceMember(member, { type: 'workspaceDeleted' })
      }
      break
    }
    case 'finish':
      if (next.resource === 'running') next.resource = 'finished'
      break
    case 'removeResource':
      if (next.resource === 'deleting' || next.resource === 'finished') next.resource = 'missing'
      break
    case 'removeWriter':
      if (next.resource !== 'running') next.writer = undefined
      break
    default:
      assert.equal(advanceMember(member, event), undefined, 'stale evidence requested a Kubernetes operation')
  }
  assert(BigInt(member.addressed) >= BigInt(prior.member.addressed), 'regressed the board cursor')
  if (prior.member.state === 'killed') assert.equal(member.state, 'killed', 'a killed member came back to life')
  if (member.state === 'killed' || member.replace) assert.equal(pendingSteering(member), undefined)
  if (next.writer) assert.equal(member.run?.nonce, next.writer, 'released a live workspace writer')
  if (member.run && member.run.nonce !== prior.member.run?.nonce) {
    assert.equal(member.attempt, prior.member.attempt + 1)
    assert.equal(prior.writer, undefined, 'reserved a second assignment while a Pod was still active')
    assert.ok(member.run.operationId, 'every reserved assignment must bind a logical operation ID')
  }
  if (event.type === 'retry' && member.run && member.run.nonce !== prior.member.run?.nonce) {
    assert.equal(prior.member.state, 'stopped', 'retry transitioned from a non-stopped state')
    assert.equal(
      member.run.operationId,
      prior.member.lastOperationId,
      'retry MUST preserve the prior logical operation ID',
    )
  }
  if (event.type === 'post' && member.run?.nonce !== prior.member.run?.nonce) {
    assert.equal(member.pendingSteer, undefined, 'the wake post was redundantly steered into its new run')
  }
  return next
}

const key = ({ member, resource, writer }: World) =>
  JSON.stringify([
    member.state,
    member.replace,
    member.seen,
    member.addressed,
    member.wait?.id,
    member.pendingSteer,
    member.run && [member.run.activatedThrough, Boolean(member.run.uid), member.run.phase, member.run.writeOutcome],
    Boolean(member.lastOperationId),
    member.workspaceCleanup,
    resource,
    Boolean(writer),
  ])
// Epochs are equivalent up to renaming. Posts, sessions and display history do not affect the lifecycle.
it('exhausts the finite lifecycle graph and drains every reachable replacement given a responsive API', () => {
  const { states, edges } = reachable(world, key, (state) => events(state), step)
  expect(new Set(states.map(({ member }) => (member.replace ? 'replacing' : member.state)))).toEqual(
    new Set(['working', 'waiting', 'stopped', 'replacing', 'killed']),
  )
  expect(edges).toBeGreaterThan(1_000)
  for (const state of states) {
    if (!state.member.replace) continue
    const recovered = [
      { type: 'poll' },
      { type: 'removeResource' },
      { type: 'removeWriter' },
      { type: 'poll' },
      { type: 'poll' },
    ].reduce<World>((current, event) => step(current, event as Event), state)
    assert.equal(recovered.member.replace, undefined)
    assert.equal(recovered.member.state, 'working')
    assert.equal(recovered.writer, recovered.member.run?.nonce)
    assert.equal(recovered.member.attempt, state.member.attempt + 1)
  }
})

it('preserves reservation, kill, and steering invariants across 1,024 adversarial sequences', () => {
  chaos(world, (state) => events(state, true), step)
})
