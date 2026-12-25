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
        REFRESH_FAILED: { target: 'Empty', actions: 'clearCached' },
        INVALIDATE: { target: 'Empty', actions: 'clearCached' },
      },
    },
    PreflightFresh: {
      on: {
        CONSUME_PREFLIGHT: [
          { guard: 'authorityMatches', target: 'ConfirmedFresh' },
          { target: 'Empty', actions: 'clearCached' },
        ],
        USE_FOR_PRICING: { target: 'ConfirmedFresh' },
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Empty', actions: 'clearCached' },
        INVALIDATE: { target: 'Empty', actions: 'clearCached' },
      },
    },
    ConfirmedFresh: {
      on: {
        REFRESH_SUCCEEDED: { target: 'ConfirmedFresh', actions: 'storeCached' },
        REFRESH_FAILED: { target: 'Empty', actions: 'clearCached' },
        INVALIDATE: { target: 'Empty', actions: 'clearCached' },
      },
    },
  },
})
