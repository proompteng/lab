import { setup } from 'xstate'

export const closingDecisionSourceMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'BUDGET_COMPUTED' }
      | { readonly type: 'ARCHIVE_PLANNED' }
      | { readonly type: 'ARCHIVE_AWAITING_DATA' }
      | { readonly type: 'FALLBACK_ELIGIBLE' }
      | { readonly type: 'FALLBACK_INELIGIBLE' }
      | { readonly type: 'FALLBACK_PLANNED' }
      | { readonly type: 'FALLBACK_AWAITING_RECONCILIATION' }
      | { readonly type: 'FALLBACK_AWAITING_DATA' },
  },
}).createMachine({
  id: 'bayn.closingDecisionSource',
  initial: 'Budgeting',
  states: {
    Budgeting: {
      on: {
        BUDGET_COMPUTED: { target: 'ReadingArchive' },
      },
    },
    ReadingArchive: {
      on: {
        ARCHIVE_PLANNED: { target: 'Planned' },
        ARCHIVE_AWAITING_DATA: { target: 'EvaluatingFallbackEligibility' },
      },
    },
    EvaluatingFallbackEligibility: {
      on: {
        FALLBACK_ELIGIBLE: { target: 'ReadingReconciledMark' },
        FALLBACK_INELIGIBLE: { target: 'AwaitingMarketData' },
      },
    },
    ReadingReconciledMark: {
      on: {
        FALLBACK_PLANNED: { target: 'Planned' },
        FALLBACK_AWAITING_RECONCILIATION: { target: 'AwaitingReconciliation' },
        FALLBACK_AWAITING_DATA: { target: 'AwaitingMarketData' },
      },
    },
    Planned: {
      type: 'final',
    },
    AwaitingMarketData: {
      type: 'final',
    },
    AwaitingReconciliation: {
      type: 'final',
    },
  },
})

/**
 * Computes the archive-read timeout budget without collapsing to a 1ms cliff when
 * preparatory work exceeds one-third of `remainingMs`. Guarantees a fair floor up to
 * min(250ms, remainingMs / 3) while still reserving room for reconciled-mark fallback.
 */
export const computeClosingArchiveTimeoutMs = (remainingMs: number, elapsedPrepMs: number | undefined): number => {
  if (!Number.isFinite(remainingMs) || remainingMs <= 1) return 1
  const halfRemaining = remainingMs / 2
  if (elapsedPrepMs === undefined) return Math.max(1, Math.floor(halfRemaining))
  const fallbackReserveMs = 2 * Math.max(0, elapsedPrepMs)
  const unfloored = Math.min(halfRemaining, remainingMs - fallbackReserveMs)
  const minFairFloor = Math.min(250, remainingMs / 3)
  return Math.max(1, Math.floor(Math.max(unfloored, minFairFloor)))
}
