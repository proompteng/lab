import { expect, test } from 'bun:test'
import { getNextSnapshot, type EventFrom, type SnapshotFrom } from 'xstate'

import { nativeJevFixture } from '../../jev/native.test-support'
import { JevPurpose } from '../../jev/portfolio'
import { makeInitialCycle } from '../store/decisions'
import { advanceCyclePass, cyclePassMachine, startCyclePass } from './pass-continuation'

test('progress can only advance; a completed pass ignores every event', () => {
  type State = SnapshotFrom<typeof cyclePassMachine>['value']
  type Event = EventFrom<typeof cyclePassMachine>['type']
  const edges: Record<State, Partial<Record<Event, State>>> = {
    Start: { DISCOVERED_EXISTING: 'Discovered', ACTIVATED: 'Activated', DECISION_BOUND: 'Bound', RETURN: 'Returned' },
    Discovered: { ACTIVATED: 'Activated', DECISION_BOUND: 'Bound', RETURN: 'Returned' },
    Activated: { DECISION_BOUND: 'Bound', RETURN: 'Returned' },
    Bound: { RETURN: 'Returned' },
    Returned: {},
  }
  const states = ['Start', 'Discovered', 'Activated', 'Bound', 'Returned'] as const
  const events = ['DISCOVERED_EXISTING', 'ACTIVATED', 'DECISION_BOUND', 'RETURN'] as const
  for (const value of states) {
    const state = cyclePassMachine.resolveState({ value })
    for (const type of events) {
      const target = edges[value][type]
      expect(state.can({ type })).toBe(target !== undefined)
      expect(getNextSnapshot(cyclePassMachine, state, { type }).value).toBe(target ?? value)
    }
  }
})

test('the runner rejects a discovery reported after activation instead of revisiting an older phase', () => {
  const { draft } = nativeJevFixture(JevPurpose.Manage)
  const observedAt = draft.window.submissionOpenAt
  const cycle = makeInitialCycle(draft, observedAt)
  const activated = advanceCyclePass(startCyclePass(), { outcome: 'RECOVERED', action: 'ACTIVATED', observedAt, cycle })
  if (activated._tag !== 'CONTINUE') throw new Error('expected activation to advance')
  expect(advanceCyclePass(activated.snapshot, { outcome: 'ALREADY_ACQUIRED', observedAt, cycle })).toEqual({
    _tag: 'INVALID_PROGRESS',
    progress: 'DISCOVERED_EXISTING',
  })
})
