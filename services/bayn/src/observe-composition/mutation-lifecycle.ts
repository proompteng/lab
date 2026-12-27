import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { IntentState } from '../execution/contracts'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'

type Observe = {
  readonly type: 'OBSERVE'
  readonly intentState: IntentState
  readonly submit: MutationEvent | undefined
  readonly cancel: MutationEvent | undefined
}

export type MutationAction = 'SUBMIT' | 'CANCEL' | 'RECOVER_SUBMIT' | 'RECOVER_CANCEL'
type Dispatch = {
  readonly type: 'DISPATCH'
  readonly action: MutationAction
  readonly intentId: string
  readonly existing: MutationEvent | undefined
}

type Settlement = { readonly type: 'SETTLE'; readonly eventType: MutationEventType }
type MutationEventInput = Observe | Dispatch | Settlement

export const operationForMutationAction = (action: MutationAction): MutationOperation =>
  action === 'CANCEL' || action === 'RECOVER_CANCEL' ? MutationOperation.Cancel : MutationOperation.Submit

const submitRejected = (type: MutationEventType | undefined): boolean =>
  type === MutationEventType.SubmitRejected || type === MutationEventType.SubmitDenied

const submitIdentified = (event: MutationEvent | undefined): boolean =>
  event?.eventType === MutationEventType.SubmitAccepted || event?.eventType === MutationEventType.RecoveryFound

export const preparedMutationMachine = setup({
  types: { events: {} as MutationEventInput },
  guards: {
    wrongCancelOperation: ({ event }) =>
      event.type === 'OBSERVE' && event.cancel !== undefined && event.cancel.operation !== MutationOperation.Cancel,
    settledCancel: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.intentState === IntentState.Terminal &&
      event.cancel?.eventType === MutationEventType.RecoveryFound,
    durableCancel: ({ event }) => event.type === 'OBSERVE' && event.cancel !== undefined,
    noSubmit: ({ event }) => event.type === 'OBSERVE' && event.submit === undefined,
    wrongSubmitOperation: ({ event }) =>
      event.type === 'OBSERVE' && event.submit?.operation !== MutationOperation.Submit,
    settledSubmit: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.intentState === IntentState.Terminal &&
      (submitIdentified(event.submit) || submitRejected(event.submit?.eventType)),
    conflictingRejection: ({ event }) => event.type === 'OBSERVE' && submitRejected(event.submit?.eventType),
    unidentifiedAccepted: ({ event }) =>
      event.type === 'OBSERVE' && submitIdentified(event.submit) && event.submit?.brokerOrderId === undefined,
    identifiedSubmit: ({ event }) => event.type === 'OBSERVE' && submitIdentified(event.submit),
    wrongDispatchIdentity: ({ event }) =>
      event.type === 'DISPATCH' &&
      event.existing !== undefined &&
      (event.existing.intentId !== event.intentId ||
        event.existing.operation !== operationForMutationAction(event.action)),
    replayRejectedSubmit: ({ event }) =>
      event.type === 'DISPATCH' &&
      event.existing?.operation === MutationOperation.Submit &&
      submitRejected(event.existing.eventType),
    durableReservation: ({ event }) => event.type === 'DISPATCH' && event.existing !== undefined,
    lookupOnly: ({ event }) =>
      event.type === 'DISPATCH' && (event.action === 'RECOVER_SUBMIT' || event.action === 'RECOVER_CANCEL'),
    cancelRequested: ({ event }) => event.type === 'DISPATCH' && event.action === 'CANCEL',
    accepted: ({ event }) =>
      event.type === 'SETTLE' &&
      (event.eventType === MutationEventType.SubmitAccepted ||
        event.eventType === MutationEventType.CancelAccepted ||
        event.eventType === MutationEventType.RecoveryFound),
    rejected: ({ event }) => event.type === 'SETTLE' && event.eventType === MutationEventType.SubmitRejected,
    denied: ({ event }) => event.type === 'SETTLE' && event.eventType === MutationEventType.SubmitDenied,
  },
}).createMachine({
  id: 'preparedMutation',
  initial: 'Inspect',
  states: {
    Inspect: {
      on: {
        OBSERVE: [
          { guard: 'wrongCancelOperation', target: 'WrongCancelOperation' },
          { guard: 'settledCancel', target: 'NoRecovery' },
          { guard: 'durableCancel', target: 'RecoverCancel' },
          { guard: 'noSubmit', target: 'NoRecovery' },
          { guard: 'wrongSubmitOperation', target: 'WrongSubmitOperation' },
          { guard: 'settledSubmit', target: 'NoRecovery' },
          { guard: 'conflictingRejection', target: 'ConflictingRejection' },
          { guard: 'unidentifiedAccepted', target: 'UnidentifiedAccepted' },
          { guard: 'identifiedSubmit', target: 'ObservePending' },
          { target: 'RecoverSubmit' },
        ],
        DISPATCH: [
          { guard: 'wrongDispatchIdentity', target: 'WrongDispatchIdentity' },
          { guard: 'replayRejectedSubmit', target: 'ReplaySubmit' },
          { guard: 'durableReservation', target: 'Lookup' },
          { guard: 'lookupOnly', target: 'MissingReservation' },
          { guard: 'cancelRequested', target: 'StartCancel' },
          { target: 'StartSubmit' },
        ],
        SETTLE: [
          { guard: 'accepted', target: 'Accepted' },
          { guard: 'rejected', target: 'Rejected' },
          { guard: 'denied', target: 'Denied' },
          { target: 'Unresolved' },
        ],
      },
    },
    WrongCancelOperation: { type: 'final' },
    WrongSubmitOperation: { type: 'final' },
    ConflictingRejection: { type: 'final' },
    UnidentifiedAccepted: { type: 'final' },
    NoRecovery: { type: 'final' },
    ObservePending: { type: 'final' },
    RecoverCancel: { type: 'final' },
    RecoverSubmit: { type: 'final' },
    WrongDispatchIdentity: { type: 'final' },
    ReplaySubmit: { type: 'final' },
    Lookup: { type: 'final' },
    MissingReservation: { type: 'final' },
    StartCancel: { type: 'final' },
    StartSubmit: { type: 'final' },
    Accepted: { type: 'final' },
    Rejected: { type: 'final' },
    Denied: { type: 'final' },
    Unresolved: { type: 'final' },
  },
})

export const inspectPreparedMutation = (event: MutationEventInput) =>
  getNextSnapshot(preparedMutationMachine, initialTransition(preparedMutationMachine)[0], event).value
