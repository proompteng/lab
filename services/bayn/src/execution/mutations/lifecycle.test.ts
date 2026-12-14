import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition } from 'xstate'

import { allowsOutcomeEvent } from './decisions'
import { mutationLedgerMachine } from './lifecycle'
import { MutationEventType as M } from './model'

test('a reserved operation cannot dispatch again and rejected or denied mutations absorb every append', () => {
  const recoveryEvents = [M.RecoveryFound, M.RecoveryNotFound, M.RecoveryUnknown]
  const outcomes: Record<M, readonly M[]> = {
    [M.SubmitStarted]: [M.SubmitAccepted, M.SubmitRejected, M.SubmitDenied, M.SubmitUnknown],
    [M.CancelStarted]: [M.CancelAccepted, M.CancelUnknown],
    [M.SubmitAccepted]: recoveryEvents,
    [M.SubmitUnknown]: recoveryEvents,
    [M.CancelAccepted]: recoveryEvents,
    [M.CancelUnknown]: recoveryEvents,
    [M.RecoveryFound]: recoveryEvents,
    [M.RecoveryNotFound]: recoveryEvents,
    [M.RecoveryUnknown]: recoveryEvents,
    [M.SubmitRejected]: [],
    [M.SubmitDenied]: [],
  }
  const initial = initialTransition(mutationLedgerMachine)[0]
  expect(initial.value).toBe('Unreserved')
  for (const type of Object.values(M)) {
    const reserve = type === M.SubmitStarted || type === M.CancelStarted
    expect(getNextSnapshot(mutationLedgerMachine, initial, { type }).value).toBe(reserve ? type : initial.value)
    for (const from of Object.values(M)) {
      const current = mutationLedgerMachine.resolveState({ value: from })
      const allowed = outcomes[from].includes(type)
      expect(current.status).toBe(outcomes[from].length === 0 ? 'done' : 'active')
      expect(allowsOutcomeEvent(from, type)).toBe(allowed)
      expect(getNextSnapshot(mutationLedgerMachine, current, { type }).value).toBe(allowed ? type : from)
    }
  }
})
