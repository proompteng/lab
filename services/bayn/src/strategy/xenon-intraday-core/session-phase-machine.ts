import { setup } from 'xstate'

export const xenonSessionPhaseMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'SESSION_STARTED' }
      | { readonly type: 'BAR0_SCORED' }
      | { readonly type: 'OPENING_F1_FIRED' }
      | { readonly type: 'OPENING_F3_W1A_FIRED' }
      | { readonly type: 'OPENING_FLAT' }
      | { readonly type: 'W1B_EVALUATED' }
      | { readonly type: 'MIDDAY_P2_SINGLE_SHOT' }
      | { readonly type: 'MIDDAY_ROLLING_CHECKPOINT' }
      | { readonly type: 'SESSION_ENDED' },
  },
}).createMachine({
  id: 'bayn.xenonSessionPhase',
  initial: 'PreOpen',
  states: {
    PreOpen: {
      on: {
        SESSION_STARTED: { target: 'Bar0Pending' },
      },
    },
    Bar0Pending: {
      on: {
        BAR0_SCORED: { target: 'Bar0Scored' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    Bar0Scored: {
      on: {
        OPENING_F1_FIRED: { target: 'OpeningF1Active' },
        OPENING_F3_W1A_FIRED: { target: 'OpeningF3W1aActive' },
        OPENING_FLAT: { target: 'OpeningFlat' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    OpeningF1Active: {
      on: {
        MIDDAY_P2_SINGLE_SHOT: { target: 'MiddayP2Completed' },
        MIDDAY_ROLLING_CHECKPOINT: { target: 'MiddayRollingReady' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    OpeningF3W1aActive: {
      on: {
        W1B_EVALUATED: { target: 'W1bSettled' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    OpeningFlat: {
      on: {
        W1B_EVALUATED: { target: 'W1bSettled' },
        MIDDAY_P2_SINGLE_SHOT: { target: 'MiddayP2Completed' },
        MIDDAY_ROLLING_CHECKPOINT: { target: 'MiddayRollingReady' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    W1bSettled: {
      on: {
        MIDDAY_P2_SINGLE_SHOT: { target: 'MiddayP2Completed' },
        MIDDAY_ROLLING_CHECKPOINT: { target: 'MiddayRollingReady' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    MiddayRollingReady: {
      on: {
        MIDDAY_ROLLING_CHECKPOINT: { target: 'MiddayRollingReady' },
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    MiddayP2Completed: {
      on: {
        SESSION_ENDED: { target: 'SessionClosed' },
      },
    },
    SessionClosed: {
      on: {
        SESSION_STARTED: { target: 'Bar0Pending' },
      },
    },
  },
})
