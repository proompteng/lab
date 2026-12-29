import { Effect, Metric } from 'effect'
import type { ResearchReceipt } from './contract'

const attempts = Metric.counter('bayn_research_attempts', { incremental: true })
const elapsed = Metric.histogram('bayn_research_inference_duration_ms', {
  boundaries: [10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 120000, 180000],
})
const ttft = Metric.histogram('bayn_research_first_token_ms', {
  boundaries: [10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000, 180000],
})
const tokens = Metric.counter('bayn_research_completion_tokens', { incremental: true })
export const recordResearchMetrics = (receipt: ResearchReceipt) =>
  Effect.gen(function* () {
    yield* Metric.update(Metric.withAttributes(attempts, { outcome: receipt.outcome }), 1)
    yield* Metric.update(elapsed, receipt.completedAtMs - receipt.startedAtMs)
    if (receipt.firstTokenAtMs !== null) yield* Metric.update(ttft, receipt.firstTokenAtMs - receipt.startedAtMs)
    if (receipt.usage !== null) yield* Metric.update(tokens, receipt.usage.completion_tokens)
  })
export const researchReplayCounter = Metric.counter('bayn_research_retained_replays', { incremental: true })
export const researchHeartbeat = Metric.gauge('bayn_research_worker_heartbeat_seconds')

export const researchUnpriced = Metric.gauge('bayn_research_unpriced_attempts')
export const researchUnpricedReason = Metric.gauge('bayn_research_unpriced_by_reason')
export const researchReceiptsByCostStatus = Metric.gauge('bayn_research_receipts_by_cost_status')
export const researchLastUnpriced = Metric.gauge('bayn_research_last_unpriced_timestamp_seconds')
export const researchPendingExpenses = Metric.gauge('bayn_research_pending_expense_receipts')
export const researchExpenseLag = Metric.gauge('bayn_research_oldest_pending_expense_seconds')
export const researchAmbiguous = Metric.gauge('bayn_research_ambiguous_attempts')

export interface ResearchCoverageSnapshot {
  readonly unpriced: number
  readonly unallocated: number
  readonly unsuccessful: number
  readonly verified: number
  readonly activeVerified: number
  readonly activePending: number
  readonly activeUnpriced: number
  readonly activeUnallocated: number
  readonly activeUnsuccessful: number
  readonly lastUnpriced: number
  readonly pending: number
  readonly lag: number
  readonly ambiguous: number
}

export const researchCostCoverageSamples = (row: ResearchCoverageSnapshot) => ({
  byReason: [
    { reason: 'missing_allocation', value: row.unallocated },
    { reason: 'incomplete', value: row.unsuccessful },
    { reason: 'unexplained', value: row.unpriced - row.unallocated - row.unsuccessful },
  ] as const,
  byContractStatus: [
    { contract: 'active', status: 'verified_priced', value: row.activeVerified },
    { contract: 'active', status: 'pending_priced', value: row.activePending },
    { contract: 'active', status: 'unpriced', value: row.activeUnpriced },
    { contract: 'historical', status: 'verified_priced', value: row.verified - row.activeVerified },
    { contract: 'historical', status: 'pending_priced', value: row.pending - row.activePending },
    { contract: 'historical', status: 'unpriced', value: row.unpriced - row.activeUnpriced },
  ] as const,
})
