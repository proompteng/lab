import { setup } from 'xstate'

import { MutationEventType } from './model'

const recovery = {
  [MutationEventType.RecoveryFound]: MutationEventType.RecoveryFound,
  [MutationEventType.RecoveryNotFound]: MutationEventType.RecoveryNotFound,
  [MutationEventType.RecoveryUnknown]: MutationEventType.RecoveryUnknown,
} as const

export const mutationLedgerMachine = setup({
  types: { events: {} as { readonly type: MutationEventType } },
}).createMachine({
  id: 'mutationLedger',
  initial: 'Unreserved',
  states: {
    Unreserved: {
      on: {
        [MutationEventType.SubmitStarted]: MutationEventType.SubmitStarted,
        [MutationEventType.CancelStarted]: MutationEventType.CancelStarted,
      },
    },
    [MutationEventType.SubmitStarted]: {
      on: {
        [MutationEventType.SubmitAccepted]: MutationEventType.SubmitAccepted,
        [MutationEventType.SubmitRejected]: MutationEventType.SubmitRejected,
        [MutationEventType.SubmitDenied]: MutationEventType.SubmitDenied,
        [MutationEventType.SubmitUnknown]: MutationEventType.SubmitUnknown,
      },
    },
    [MutationEventType.CancelStarted]: {
      on: {
        [MutationEventType.CancelAccepted]: MutationEventType.CancelAccepted,
        [MutationEventType.CancelUnknown]: MutationEventType.CancelUnknown,
      },
    },
    [MutationEventType.SubmitAccepted]: { on: recovery },
    [MutationEventType.SubmitUnknown]: { on: recovery },
    [MutationEventType.CancelAccepted]: { on: recovery },
    [MutationEventType.CancelUnknown]: { on: recovery },
    [MutationEventType.RecoveryFound]: { on: recovery },
    [MutationEventType.RecoveryNotFound]: { on: recovery },
    [MutationEventType.RecoveryUnknown]: { on: recovery },
    [MutationEventType.SubmitRejected]: { type: 'final' },
    [MutationEventType.SubmitDenied]: { type: 'final' },
  },
})
