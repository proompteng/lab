import { setup } from 'xstate'

export const inferenceEvaluateMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'STATUS_PENDING' }
      | { readonly type: 'DEADLINE_ELAPSED' }
      | { readonly type: 'STATUS_FINALIZED' }
      | { readonly type: 'PENDING_RETRY_EXHAUSTED' }
      | { readonly type: 'INVALID_DISPATCH' },
  },
}).createMachine({
  id: 'bayn.inferenceEvaluate',
  initial: 'Executing',
  states: {
    Executing: {
      on: {
        STATUS_PENDING: { target: 'WaitingDeadline' },
        STATUS_FINALIZED: { target: 'Completed' },
        PENDING_RETRY_EXHAUSTED: { target: 'FailedRetryable' },
        INVALID_DISPATCH: { target: 'TerminalFailed' },
      },
    },
    WaitingDeadline: {
      on: {
        DEADLINE_ELAPSED: { target: 'Executing' },
      },
    },
    Completed: {
      type: 'final',
    },
    FailedRetryable: {
      type: 'final',
    },
    TerminalFailed: {
      type: 'final',
    },
  },
})

export const inferenceWatchMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'WORK_OBSERVED' }
      | { readonly type: 'WATCH_INACTIVE' }
      | { readonly type: 'DISPATCHED_AND_RESCHEDULED' }
      | { readonly type: 'WATCH_FAILED' },
  },
}).createMachine({
  id: 'bayn.inferenceWatch',
  initial: 'Watching',
  states: {
    Watching: {
      on: {
        WORK_OBSERVED: { target: 'Dispatching' },
        WATCH_INACTIVE: { target: 'Stopped' },
        WATCH_FAILED: { target: 'Recovering' },
      },
    },
    Dispatching: {
      on: {
        DISPATCHED_AND_RESCHEDULED: { target: 'Watching' },
      },
    },
    Recovering: {
      on: {
        DISPATCHED_AND_RESCHEDULED: { target: 'Watching' },
      },
    },
    Stopped: {
      type: 'final',
    },
  },
})
