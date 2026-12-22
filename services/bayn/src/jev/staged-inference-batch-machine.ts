import { setup } from 'xstate'

export const stagedInferenceBatchMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'READY_COMMIT_STARTED' }
      | { readonly type: 'READY_COMMIT_FINISHED' }
      | { readonly type: 'STAGE1_DRAINED' }
      | { readonly type: 'NON_READY_FLUSH_STARTED' }
      | { readonly type: 'BATCH_COMPLETED' }
      | { readonly type: 'BATCH_ABORTED' },
  },
}).createMachine({
  id: 'bayn.stagedInferenceBatch',
  initial: 'Stage1Running',
  states: {
    Stage1Running: {
      on: {
        READY_COMMIT_STARTED: { target: 'FlushingReady' },
        STAGE1_DRAINED: { target: 'FlushingNonReady' },
        BATCH_ABORTED: { target: 'Aborted' },
      },
    },
    FlushingReady: {
      on: {
        READY_COMMIT_FINISHED: { target: 'Stage1Running' },
        STAGE1_DRAINED: { target: 'FlushingNonReady' },
        BATCH_ABORTED: { target: 'Aborted' },
      },
    },
    FlushingNonReady: {
      on: {
        NON_READY_FLUSH_STARTED: { target: 'FlushingNonReady' },
        BATCH_COMPLETED: { target: 'Completed' },
        BATCH_ABORTED: { target: 'Aborted' },
      },
    },
    Completed: {
      type: 'final',
    },
    Aborted: {
      type: 'final',
    },
  },
})
