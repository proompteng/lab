import { Schema } from 'effect'
import { getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import { strictParseOptions, UtcInstantSchema } from '../schemas'
import { parseUtcMillis } from '../time'
import type { ExecutionControllerState } from './controller'

export const MarketChangedAckSchema = Schema.Union([
  Schema.Struct({ wake: Schema.Literal('forwarded') }),
  Schema.Struct({ wake: Schema.Literal('suppressed') }),
  Schema.Struct({ wake: Schema.Literal('deferred'), marketEligibleAt: UtcInstantSchema }),
])
export type MarketChangedAck = typeof MarketChangedAckSchema.Type
export const decodeMarketChangedAck = Schema.decodeUnknownResult(MarketChangedAckSchema, strictParseOptions)

export type SharedMarketDataGateState = Pick<
  ExecutionControllerState,
  'active' | 'nextSequence' | 'wakeScheduledSequence' | 'marketDataWakeSuppressed' | 'marketEligibleAt' | 'nextDueAt'
>

export type SharedMarketDataWakeDisposition =
  | { readonly _tag: 'Forward' }
  | { readonly _tag: 'Suppressed' }
  | { readonly _tag: 'Deferred'; readonly marketEligibleAt: string }

export const sharedMarketDataWakeNeedsClock = (state: SharedMarketDataGateState): boolean =>
  state.active &&
  state.wakeScheduledSequence === undefined &&
  (state.marketDataWakeSuppressed === true ? state.nextDueAt !== undefined : state.marketEligibleAt !== undefined)

export const decideSharedMarketDataWake = (
  state: SharedMarketDataGateState | null,
  nowMs: number,
): SharedMarketDataWakeDisposition => {
  if (state === null || !state.active) return { _tag: 'Forward' }
  if (state.wakeScheduledSequence !== undefined) return { _tag: 'Forward' }
  if (state.nextDueAt !== undefined) {
    const nextDueMs = parseUtcMillis(state.nextDueAt)
    if (nextDueMs === undefined || nowMs >= nextDueMs) return { _tag: 'Forward' }
  }
  if (state.marketDataWakeSuppressed === true) return { _tag: 'Suppressed' }
  if (state.marketEligibleAt !== undefined) {
    const eligibleMs = parseUtcMillis(state.marketEligibleAt)
    if (eligibleMs !== undefined && nowMs < eligibleMs) {
      return { _tag: 'Deferred', marketEligibleAt: state.marketEligibleAt }
    }
  }
  return { _tag: 'Forward' }
}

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
    beforeEligibility: ({ event }) => {
      if (event.type !== 'CHECK_TIME' || event.state.marketEligibleAt === undefined) return false
      const eligibleMs = parseUtcMillis(event.state.marketEligibleAt)
      return eligibleMs !== undefined && event.nowMs < eligibleMs
    },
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
