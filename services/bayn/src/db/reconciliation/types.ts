import { Data, Effect, Result, Schema } from 'effect'

import type { FeeAccrual } from '../../accounting/fee-accrual'
import type { PreparedAccounting } from '../../accounting/model'
import type { AccountingTransaction } from '../../accounting/schema'
import type { CashReportingQuantum } from '../../broker/alpaca/cash-reporting'
import type { FeeActivity } from '../../broker/alpaca/model'
import type {
  AccountSnapshot,
  AccountingReceipt,
  Discrepancy,
  Fill,
  Order,
  Position,
  Reconciliation,
  Valuation,
} from '../../execution/contracts'
import type { SessionEquityFee } from '../../jev/session-reentry-fees'
import type { SessionFill } from '../../jev/session-reentry-policy'
import type { DecodedAccountingHistoryFlatRow } from '../../reconciliation/accounting-rows'
import type { LedgerPlan } from '../../ledger-plan'
import { reconciliationAlgebraFailureDetails, type ReconciliationAlgebraFailure } from '../../reconciliation/algebra'
import type {
  IntentExpectation,
  ReconciliationComparison,
  ReconciliationMetrics,
  ReconciliationRiskContext,
  SettledOrderTail,
} from '../../reconciliation/broker-model'
import type { SessionDrawdown } from '../../risk/account-protection'
import type { Observed } from '../../reconciliation/broker-reconciler-model'

export interface BrokerSnapshot {
  readonly account: AccountSnapshot
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly positions: readonly Position[]
  readonly positionsObservedAt: string
  readonly positionSnapshotId: string
  readonly accountEventId: string
  readonly orders: readonly Order[]
  readonly orderOccurredAtById?: ReadonlyMap<string, string>
  readonly ordersObservedAt: string
  readonly fills: readonly Fill[]
  readonly fees: readonly Observed<FeeActivity>[]
  readonly valuation: Valuation
  readonly reconciledAt: string
}

export interface ReconciliationReport {
  readonly reconciliation: Reconciliation
  readonly metrics: ReconciliationMetrics
}

export interface ReconciliationWriteResult extends ReconciliationReport {
  readonly equityFees: readonly SessionEquityFee[]
  readonly reentryFills: readonly SessionFill[]
  readonly accountingHash: string
  readonly brokerOrders?: readonly Order[]
  readonly settledOrderTail?: SettledOrderTail
  readonly riskContext: ReconciliationRiskContext
  readonly protectiveStopIntentIds?: readonly string[]
}

export type ReconciliationFinalization = ReconciliationWriteResult | { readonly pendingCashFeeCount: number }

export interface ReconciledBrokerSnapshot {
  readonly snapshot: BrokerSnapshot
  readonly persisted: ReconciliationWriteResult
}

/** Ingestion reports whether it required fill accounting, including recovery of an incomplete receipt. */
export interface ReconciliationIngestion extends BrokerSnapshot {
  readonly ledgerPostingRequired: boolean
}

export interface FinalExecutionRiskContext {
  readonly dayStartEquityMicros: string | null
  readonly dailyTradedNotionalMicros: string
  readonly peakEquityMicros: string
  readonly sessionDrawdown?: SessionDrawdown
  readonly committedXenonTripleRisk?: boolean
  readonly committedEntryReferencePriceMicros?: string
  readonly committedF1HedgeHeldDirSymbols?: readonly string[]
}

export class ReconciliationStoreError extends Data.TaggedError('ReconciliationStoreError')<{
  readonly operation: 'bindings' | 'reconcile' | 'restrict-authority' | 'risk-context'
  readonly failure: 'decode' | 'invariant' | 'ledger' | 'preparation-contention' | 'query'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface CashSettlementSummary {
  readonly plans: readonly LedgerPlan[]
  readonly settlements: readonly import('../../accounting/cash-settlement').CashSettlementData[]
  readonly cashDeltaMicros: string
}

export interface AccountingReadPhase {
  readonly reentryFills: readonly SessionFill[]
  readonly intents: readonly IntentExpectation[]
  readonly unknownMutationCount: number
  readonly transactions: readonly AccountingTransaction[]
  readonly receipts: readonly AccountingReceipt[]
  readonly exactReceipts: ReadonlyMap<string, boolean>
  readonly ledgerExact: boolean
  readonly previousDiscrepancies: readonly Discrepancy[]
  readonly fees: readonly FeeActivity[]
  readonly accruals: readonly FeeAccrual[]
  readonly brokerFeeCashDeltaMicros: string
  readonly cashReportingOffsetMicros: string
  readonly cashSettlements: CashSettlementSummary
}

export interface ComparisonReadPhase {
  readonly accountingHash: string
  readonly comparison: ReconciliationComparison
  readonly brokerOrders: readonly Order[]
  readonly settledOrderTail?: SettledOrderTail
  readonly settledTailOrders?: readonly Order[]
}

export interface DurableFillDecodedRow {
  readonly source_timestamp: string
  readonly fill_id: string
  readonly broker_order_id: string
  readonly broker_event_id: string
  readonly transaction_id: string | null
  readonly receipt_id: string | null
}

export interface AccountReconciliationCache {
  intents?: {
    readonly key: string
    readonly intents: readonly IntentExpectation[]
    readonly unknownMutationCount: number
  }
  children?:
    | {
        readonly key: string
        readonly hasNonUniform: boolean
        readonly expectations: readonly IntentExpectation[]
      }
    | undefined
  accountingHistory?: {
    readonly key: string
    readonly baseRows: readonly DecodedAccountingHistoryFlatRow[]
    readonly reentryFills: readonly SessionFill[]
    readonly fillsByFillId: ReadonlyMap<string, Fill>
    readonly prepared: readonly PreparedAccounting[]
  }
  receipts?: {
    readonly key: string
    readonly receipts: readonly AccountingReceipt[]
  }
  receiptVerification?: {
    readonly receipts: readonly AccountingReceipt[]
    readonly prepared: readonly PreparedAccounting[]
    readonly exactReceipts: ReadonlyMap<string, boolean>
    readonly plans: readonly LedgerPlan[]
  }
  durableFills?: {
    readonly key: string
    readonly rows: readonly DurableFillDecodedRow[]
    readonly fillExecutionTimes: ReadonlyMap<string, string>
    lastExactReceipts?: ReadonlyMap<string, boolean>
    lastDurableFills?: readonly {
      readonly fillId: string
      readonly brokerOrderId: string
      readonly accounted: boolean
    }[]
  }
  projectedPositions?: {
    readonly key: string
    readonly positions: readonly {
      readonly symbol: string
      readonly quantityAtoms: string
      readonly costBasisMicros: string
    }[]
  }
  protectiveStopIntents?: {
    readonly key: string
    readonly intentIds: readonly string[]
  }
}

export const storeError = (
  operation: ReconciliationStoreError['operation'],
  failure: ReconciliationStoreError['failure'],
  message: string,
  cause?: unknown,
): ReconciliationStoreError => new ReconciliationStoreError({ operation, failure, message, cause })

export const runStore = <A, E, R>(
  operation: ReconciliationStoreError['operation'],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, ReconciliationStoreError, R> =>
  effect.pipe(
    Effect.mapError((cause) => {
      if (cause instanceof ReconciliationStoreError) return cause
      return storeError(
        operation,
        Schema.isSchemaError(cause) ? 'decode' : 'query',
        `execution reconciliation ${operation} failed`,
        cause,
      )
    }),
  )

export const attempt = <A>(
  operation: ReconciliationStoreError['operation'],
  evaluate: () => A,
): Result.Result<A, ReconciliationStoreError> =>
  Result.try({
    try: evaluate,
    catch: (cause) =>
      storeError(operation, 'invariant', `execution reconciliation ${operation} invariant failed`, cause),
  })

export const fromDecision = <A>(
  operation: ReconciliationStoreError['operation'],
  decision: Result.Result<A, ReconciliationAlgebraFailure>,
): Effect.Effect<A, ReconciliationStoreError> =>
  Effect.fromResult(decision).pipe(
    Effect.mapError((failure) => {
      const details = reconciliationAlgebraFailureDetails(failure)
      return storeError(operation, details.failure, details.message, details.cause)
    }),
  )
