import { assign, setup } from 'xstate'

import type { AuthorityState } from '../../execution/contracts'
import type { ReconciliationPassResult } from '../../reconciler'

type PreparationCacheContext = {
  readonly cached: ReconciliationPassResult | undefined
}

export type PreparationCacheEvent =
  | { readonly type: 'SEED_PREFLIGHT'; readonly result: ReconciliationPassResult }
  | { readonly type: 'CONSUME_PREFLIGHT'; readonly authority: AuthorityState }
  | { readonly type: 'USE_FOR_PRICING' }
  | { readonly type: 'REFRESH_SUCCEEDED'; readonly result: ReconciliationPassResult }
  | { readonly type: 'REFRESH_FAILED' }
  | { readonly type: 'INVALIDATE' }

export const reconciliationPreparationCacheMachine = setup({
  types: { context: {} as PreparationCacheContext, events: {} as PreparationCacheEvent },
  guards: {
    authorityMatches: ({ context, event }) =>
      event.type === 'CONSUME_PREFLIGHT' &&
      context.cached !== undefined &&
      context.cached.riskContext.authority?.generationHash === event.authority.generationHash &&
      context.cached.riskContext.authority.version === event.authority.version,
  },
  actions: {
    storeCached: assign({
      cached: ({ context, event }) =>
        event.type === 'SEED_PREFLIGHT' || event.type === 'REFRESH_SUCCEEDED' ? event.result : context.cached,
    }),
    clearCached: assign({ cached: () => undefined }),
  },
}).createMachine({
  id: 'reconciliationPreparationCache',
  context: { cached: undefined },
  initial: 'Empty',
  states: {
    Empty: {
      on: {
        SEED_PREFLIGHT: { target: 'PreflightFresh', actions: 'storeCached' },
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Invalidated', actions: 'clearCached' },
      },
    },
    PreflightFresh: {
      on: {
        CONSUME_PREFLIGHT: [
          { guard: 'authorityMatches', target: 'ConfirmedFresh' },
          { target: 'Invalidated', actions: 'clearCached' },
        ],
        USE_FOR_PRICING: { target: 'ConfirmedFresh' },
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Invalidated', actions: 'clearCached' },
        INVALIDATE: { target: 'Invalidated', actions: 'clearCached' },
      },
    },
    ConfirmedFresh: {
      on: {
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Invalidated', actions: 'clearCached' },
        INVALIDATE: { target: 'Invalidated', actions: 'clearCached' },
      },
    },
    Invalidated: {
      on: {
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Invalidated', actions: 'clearCached' },
      },
    },
  },
})

type RecoveryDriverPassContext = {
  readonly interruptedInPreflight: boolean
}

export type RecoveryDriverPassEvent =
  | { readonly type: 'BEGIN_PASS' }
  | { readonly type: 'UNFINISHED_STEP' }
  | { readonly type: 'PROTECTION_RELEASE_STEP' }
  | { readonly type: 'EXPIRED_ENTRY_STEP' }
  | { readonly type: 'PREFLIGHT_STEP' }
  | { readonly type: 'ADVANCE_CYCLES_STEP' }
  | { readonly type: 'COMPUTE_DEADLINE' }
  | { readonly type: 'INTERRUPT' }
  | { readonly type: 'RESET' }
  | { readonly type: 'CONSUME_TIMEOUT' }

export const recoveryDriverPassMachine = setup({
  types: { context: {} as RecoveryDriverPassContext, events: {} as RecoveryDriverPassEvent },
  actions: {
    clearInterrupt: assign({ interruptedInPreflight: () => false }),
    recordPreflightInterrupt: assign({ interruptedInPreflight: () => true }),
    recordNonPreflightInterrupt: assign({ interruptedInPreflight: () => false }),
  },
}).createMachine({
  id: 'recoveryDriverPass',
  context: { interruptedInPreflight: false },
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        BEGIN_PASS: { target: 'ConfirmingCancellation', actions: 'clearInterrupt' },
        CONSUME_TIMEOUT: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    ConfirmingCancellation: {
      on: {
        UNFINISHED_STEP: { target: 'ReadingUnfinished' },
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    ReadingUnfinished: {
      on: {
        PROTECTION_RELEASE_STEP: { target: 'ExecutingProtectionRelease' },
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    ExecutingProtectionRelease: {
      on: {
        EXPIRED_ENTRY_STEP: { target: 'ContainingExpiredEntry' },
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    ContainingExpiredEntry: {
      on: {
        PREFLIGHT_STEP: { target: 'PreflightReconciling' },
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    PreflightReconciling: {
      on: {
        ADVANCE_CYCLES_STEP: { target: 'AdvancingCycles' },
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    AdvancingCycles: {
      on: {
        COMPUTE_DEADLINE: { target: 'ComputingDeadline' },
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
    ComputingDeadline: {
      on: {
        INTERRUPT: { target: 'Idle', actions: 'recordNonPreflightInterrupt' },
        RESET: { target: 'Idle', actions: 'clearInterrupt' },
      },
    },
  },
})
