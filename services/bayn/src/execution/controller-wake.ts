import { getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import type { ExecutionControllerState } from './controller'

type WakeSchedulingState = Pick<
  ExecutionControllerState,
  'nextSequence' | 'wakeScheduledSequence' | 'marketDataWakeSuppressed' | 'marketEligibleAt'
>

type WakeEvent =
  | { readonly type: 'HINT'; readonly state: WakeSchedulingState; readonly marketData: boolean }
  | { readonly type: 'CHECK_TIME'; readonly state: WakeSchedulingState; readonly nowMs: number }

export const controllerWakeMachine = setup({
  types: { events: {} as WakeEvent },
  guards: {
    marketSuppressed: ({ event }) =>
      event.type === 'HINT' && event.marketData && event.state.marketDataWakeSuppressed === true,
    needsEligibilityClock: ({ event }) =>
      event.type === 'HINT' && event.marketData && event.state.marketEligibleAt !== undefined,
    beforeEligibility: ({ event }) =>
      event.type === 'CHECK_TIME' &&
      event.state.marketEligibleAt !== undefined &&
      event.nowMs < Date.parse(event.state.marketEligibleAt),
    alreadyScheduled: ({ event }) => event.state.wakeScheduledSequence === event.state.nextSequence,
  },
}).createMachine({
  id: 'controllerWake',
  initial: 'InspectHint',
  states: {
    InspectHint: {
      on: {
        HINT: [
          { guard: 'marketSuppressed', target: 'RetainOnly' },
          { guard: 'needsEligibilityClock', target: 'CheckEligibility' },
          { guard: 'alreadyScheduled', target: 'RetainOnly' },
          { target: 'Schedule' },
        ],
      },
    },
    CheckEligibility: {
      on: {
        CHECK_TIME: [
          { guard: 'beforeEligibility', target: 'RetainOnly' },
          { guard: 'alreadyScheduled', target: 'RetainOnly' },
          { target: 'Schedule' },
        ],
      },
    },
    RetainOnly: { type: 'final' },
    Schedule: { type: 'final' },
  },
})

export const inspectWakeHint = (state: WakeSchedulingState, marketData: boolean) =>
  getNextSnapshot(controllerWakeMachine, initialTransition(controllerWakeMachine)[0], {
    type: 'HINT',
    state,
    marketData,
  })

export const checkWakeEligibility = (
  snapshot: SnapshotFrom<typeof controllerWakeMachine>,
  state: WakeSchedulingState,
  nowMs: number,
) => getNextSnapshot(controllerWakeMachine, snapshot, { type: 'CHECK_TIME', state, nowMs })
