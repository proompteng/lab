import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition, type EventFrom } from 'xstate'

import { MutationOperation as O } from '../broker/alpaca-mutations/model'
import { IntentState as I } from '../execution/contracts'
import { MutationEventType as M, type MutationEvent } from '../execution/mutations/model'
import { inspectPreparedMutation, preparedMutationMachine } from './mutation-lifecycle'

const intentId = '1'.repeat(64)
const event = (eventType: M, operation: O, brokerOrderId?: string): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: '2'.repeat(64),
  mutationId: '3'.repeat(64),
  requestHash: '4'.repeat(64),
  intentId,
  eventType,
  operation,
  sequence: 2,
  consistencyDelayMs: 1000,
  occurredAt: '2026-10-19T15:00:00.000Z',
  ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
})

test('prepared mutation recovery prioritizes cancellation and refuses contradictory evidence', () => {
  const submit = event(M.SubmitAccepted, O.Submit, 'order')
  const cancel = event(M.CancelUnknown, O.Cancel, 'order')
  const rejected = event(M.SubmitRejected, O.Submit)
  const found = event(M.RecoveryFound, O.Cancel, 'order')
  const cases = [
    [I.Approved, undefined, undefined, 'NoRecovery'],
    [I.Acknowledged, submit, submit, 'WrongCancelOperation'],
    [I.Acknowledged, rejected, cancel, 'RecoverCancel'],
    [I.Terminal, submit, cancel, 'RecoverCancel'],
    [I.Terminal, submit, found, 'NoRecovery'],
    [I.Acknowledged, submit, found, 'RecoverCancel'],
    [I.Acknowledged, cancel, undefined, 'WrongSubmitOperation'],
    [I.Terminal, rejected, undefined, 'NoRecovery'],
    [I.Terminal, submit, undefined, 'NoRecovery'],
    [I.Acknowledged, rejected, undefined, 'ConflictingRejection'],
    [I.Acknowledged, event(M.SubmitDenied, O.Submit), undefined, 'ConflictingRejection'],
    [I.Acknowledged, event(M.RecoveryFound, O.Submit), undefined, 'UnidentifiedAccepted'],
    [I.Acknowledged, submit, undefined, 'ObservePending'],
    [I.Terminal, event(M.SubmitUnknown, O.Submit), undefined, 'RecoverSubmit'],
    [I.Unknown, event(M.SubmitStarted, O.Submit), undefined, 'RecoverSubmit'],
  ] as const
  for (const [intentState, submit, cancel, expected] of cases) {
    expect(inspectPreparedMutation({ type: 'OBSERVE', intentState, submit, cancel })).toBe(expected)
  }
})

test('dispatch cannot replay an uncertain POST or DELETE, nor dispatch without matching evidence on recovery', () => {
  const submitStart = event(M.SubmitStarted, O.Submit)
  const cancelAccepted = event(M.CancelAccepted, O.Cancel, 'order')
  const cases = [
    ['SUBMIT', undefined, 'StartSubmit'],
    ['CANCEL', undefined, 'StartCancel'],
    ['RECOVER_CANCEL', undefined, 'MissingReservation'],
    ['RECOVER_SUBMIT', undefined, 'MissingReservation'],
    ['SUBMIT', submitStart, 'Lookup'],
    ['SUBMIT', event(M.SubmitDenied, O.Submit), 'ReplaySubmit'],
    ['RECOVER_SUBMIT', event(M.SubmitRejected, O.Submit), 'ReplaySubmit'],
    ['CANCEL', cancelAccepted, 'Lookup'],
    ['RECOVER_CANCEL', cancelAccepted, 'Lookup'],
    ['CANCEL', submitStart, 'WrongDispatchIdentity'],
    ['SUBMIT', { ...submitStart, intentId: 'other' }, 'WrongDispatchIdentity'],
  ] as const
  for (const [action, existing, expected] of cases) {
    expect(inspectPreparedMutation({ type: 'DISPATCH', action, intentId, existing })).toBe(expected)
  }
})

test('settlement classifies each wire event and all final decisions absorb later input', () => {
  const outcomes: Record<M, string> = {
    [M.SubmitStarted]: 'Unresolved',
    [M.SubmitUnknown]: 'Unresolved',
    [M.CancelStarted]: 'Unresolved',
    [M.CancelUnknown]: 'Unresolved',
    [M.RecoveryNotFound]: 'Unresolved',
    [M.RecoveryUnknown]: 'Unresolved',
    [M.SubmitAccepted]: 'Accepted',
    [M.RecoveryFound]: 'Accepted',
    [M.CancelAccepted]: 'Accepted',
    [M.SubmitDenied]: 'Denied',
    [M.SubmitRejected]: 'Rejected',
  }
  const events: EventFrom<typeof preparedMutationMachine>[] = [
    { type: 'DISPATCH', action: 'SUBMIT', intentId, existing: undefined },
    { type: 'OBSERVE', intentState: I.Approved, submit: undefined, cancel: undefined },
    ...Object.values(M).map((eventType) => ({ type: 'SETTLE' as const, eventType })),
  ]
  expect(initialTransition(preparedMutationMachine)[0].value).toBe('Inspect')
  for (const eventType of Object.values(M)) {
    expect(String(inspectPreparedMutation({ type: 'SETTLE', eventType }))).toBe(outcomes[eventType])
  }
  for (const state of Object.values(preparedMutationMachine.states)) {
    if (state.type !== 'final') continue
    const snapshot = preparedMutationMachine.resolveState({ value: state.key })
    for (const nextEvent of events) {
      expect(snapshot.can(nextEvent)).toBe(false)
      expect(getNextSnapshot(preparedMutationMachine, snapshot, nextEvent)).toBe(snapshot)
    }
  }
})
