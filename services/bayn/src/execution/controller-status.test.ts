import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { getNextSnapshot, initialTransition, type EventFrom } from 'xstate'

import {
  controllerStatusMachine,
  decideControllerStatusProjection,
  type ExecutionControllerStatus,
} from './controller-status'

test('compare-and-set readback distinguishes exact replay, supersession, absence and conflicting evidence', () => {
  const candidate: ExecutionControllerStatus = {
    schemaVersion: 1,
    active: true,
    controllerKey: '1'.repeat(64),
    epoch: 4,
    nextSequence: 5,
    planHash: '2'.repeat(64),
  }
  const stored = [
    [null, 'Missing'],
    [candidate, 'Replayed'],
    [{ ...candidate, epoch: 5 }, 'Stale'],
    [{ ...candidate, nextSequence: 6 }, 'Stale'],
    [{ ...candidate, planHash: '3'.repeat(64) }, 'Conflict'],
    [{ ...candidate, nextSequence: 4 }, 'Conflict'],
    [{ ...candidate, active: false }, 'Conflict'],
  ] as const
  const initial = initialTransition(controllerStatusMachine)[0]
  const commit = { type: 'COMMITTED', status: candidate } as const
  const cases: readonly (readonly [EventFrom<typeof controllerStatusMachine>, string])[] = [
    [commit, 'Applied'],
    ...stored.map(
      ([storedStatus, state]) => [{ type: 'READ_BACK' as const, stored: storedStatus, candidate }, state] as const,
    ),
    [{ type: 'READ_BACK', stored: candidate, candidate: { ...candidate, active: false } }, 'Stale'],
  ]
  for (const [event, target] of cases) {
    const snapshot = getNextSnapshot(controllerStatusMachine, initial, event)
    expect(String(snapshot.value)).toBe(target)
    expect(snapshot.status).toBe('done')
    for (const [next] of cases) expect(getNextSnapshot(controllerStatusMachine, snapshot, next)).toBe(snapshot)
    if (event.type === 'READ_BACK') {
      const receipt = decideControllerStatusProjection(event)
      if (target === 'Replayed' || target === 'Stale') expect(Result.getOrThrow(receipt)._tag).toBe(target)
      else expect(Result.isFailure(receipt)).toBe(true)
    }
  }
})
