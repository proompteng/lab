import { feesSettled } from '@/tools/reports/live-profitability/evidence'
import type { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'

export type PaperAudit = ReturnType<typeof analyzeProfitability>['sessions'][number]
interface Ledger {
  readonly evidence: PaperAudit['evidence']
  readonly flatToFlat: boolean
  readonly overnightCash: { readonly cashMicros: string } | null
  readonly netRealizedMicros: string | null
}

export const paperSettlementFailure = ({ evidence, flatToFlat, overnightCash, netRealizedMicros }: Ledger) => {
  const { feeSettlementStatus, pendingFees } = evidence
  if (pendingFees > 0 || feeSettlementStatus === 'PENDING' || feeSettlementStatus === 'AWAITING_POSTING')
    return 'Cash fees are still pending'
  if (feeSettlementStatus === 'UNVERIFIED_FEES') return 'Cash fees cannot be verified for the trading date'
  if (overnightCash === null) return 'Missing fresh overnight broker cash'
  if (
    !feesSettled(feeSettlementStatus) ||
    !evidence.eodEvidence ||
    evidence.reconciliationExact !== true ||
    !flatToFlat ||
    evidence.unresolvedOrders !== 0 ||
    evidence.unresolvedFills !== 0 ||
    evidence.unverifiedDecisions !== 0 ||
    evidence.missingFillEvents !== 0 ||
    evidence.openingEquityMicros === null ||
    netRealizedMicros === null
  )
    return 'Incomplete intraday ledger'
  return BigInt(evidence.openingEquityMicros) + BigInt(netRealizedMicros) === BigInt(overnightCash.cashMicros)
    ? null
    : 'Overnight broker cash does not match intraday net'
}
