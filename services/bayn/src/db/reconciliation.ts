import { isStopProtection, isEquityShortProtection } from '../execution/contracts'
import { PgClient } from '@effect/sql-pg'
import { databaseUtcInstant, postgresWallClock, type DatabaseClock } from './clock'
import { brokerActivitySourceContentIsConsistent } from './broker-activity-conflicts'
import { Cause, Data, Effect, Option, Result, Schema } from 'effect'
import {
  CryptoFeeTierSchema,
  cryptoTakerFeeBps,
  effectiveCryptoFeeTier,
  type CryptoTakerFeeBps,
} from '../broker/crypto-fees'

import type { AccountingTransaction } from '../accounting/schema'
import { cashFeesPending, type BrokerReadError } from '../broker/alpaca/failures'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import type { RuntimeConfig } from '../config/model'
import { WriterFenceError, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import {
  Authority,
  DiscrepancyKind,
  DiscrepancySchema,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  SignedMicrosSchema,
  TerminalOutcome,
  TimeInForce,
  UnsignedMicrosSchema,
  decodeAccountingReceipt,
  type AccountSnapshot,
  type AccountingReceipt,
  type Discrepancy,
  type Fill,
  FillSchema,
  NativeProtectionSchema,
  type Order,
  type Position,
  type Reconciliation,
  type Valuation,
} from '../execution/contracts'
import {
  type IntentExpectation,
  type ReconciliationComparison,
  type ReconciliationMetrics,
  type ReconciliationRiskContext,
} from '../simulation-reconciliation/broker-model'
import {
  isExecutionMandateFailureRestriction,
  isExecutionMandateRecoveryRestriction,
  isRetiredOneShotMandateRestriction,
} from '../execution/mandate'
import {
  IsoDateSchema,
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  UtcDatabaseInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { MutationEventType } from '../execution/mutations/model'
import {
  AccountingReceiptRowSchema,
  AccountingTransactionRowSchema,
  accountingReceiptFromRow,
  accountingTransactionFromRow,
  tryDecodeAccountingHistoryFlatRow,
  tryDecodeAccountingReceiptRow,
} from './accounting-rows'
import {
  compareOpeningCash,
  decideReconciliation,
  makeAccountingHistoryVerifier,
  makeAccountingReceiptVerifier,
  projectIntentExpectations,
  reconciliationAlgebraFailureDetails,
  riskContextFromRow,
  validateReconciliationReadback,
  type AccountingHistoryVerifier,
  type IntentProjectionRow,
  type OpeningCashRow,
  type ReconciliationAlgebraFailure,
} from '../reconciliation/algebra'

import { retainAccountCashReporting, readOpeningCash } from './account-baseline'
import { firstSessionEquityQuery, peakEquityQuery } from './risk-valuation-query'
import { postCashSettlements, prepareCashSettlementsTracked, type CashSettlementAccounting } from './cash-settlements'
import type { CashReportingQuantum } from '../broker/alpaca/cash-reporting'
import { prepareFeeActivitiesTracked, postBrokerFeePlans, type BrokerFeeAccounting } from './broker-fees'
import { feeActivitiesCovered, readPendingPostedCashFeeCount } from './fee-posting'
import {
  cashAccrualReportingOffsetMicros,
  prepareObservedCoinFeesTracked,
  prepareObservedCashFeesTracked,
} from './fee-accruals'
import type { FeeAccrual } from '../accounting/fee-accrual'
import type { FeeActivity } from '../broker/alpaca/model'
import { compareText, type Observed } from '../simulation-reconciliation/broker-reconciler-model'
import type { BrokerStateVersion } from '../execution/broker-state-cache'
import { withObservedStage } from '../telemetry'
import { readIntentBindings } from './intent-bindings'
import {
  createBoundedLruMap,
  fillsEqual,
  isSha256,
  isSignedMicros,
  isStrictNonEmptyString,
  isUtcInstant,
  isUtcOrderTimestamp,
  MAX_ACCOUNT_CACHE_ENTRIES,
  MAX_ROW_CACHE_ENTRIES,
  readReconciliationFingerprints,
  valuesDeepEqual,
  type ReconciliationTableFingerprints,
} from './reconciliation-cache'
import type { PreparedAccounting } from '../accounting/model'
import type { LedgerPlan } from '../ledger-plan'

export interface BrokerSnapshot {
  readonly account: AccountSnapshot
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly positions: readonly Position[]
  readonly positionsObservedAt: string
  readonly positionSnapshotId: string
  readonly accountEventId: string
  readonly orders: readonly Order[]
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
  readonly accountingHash: string
  readonly riskContext: ReconciliationRiskContext
}

type ReconciliationFinalization = ReconciliationWriteResult | { readonly pendingCashFeeCount: number }

export interface ReconciledBrokerSnapshot {
  readonly snapshot: BrokerSnapshot
  readonly persisted: ReconciliationWriteResult
}

/** Ingestion reports whether it required fill accounting, including recovery of an incomplete receipt. */
export interface ReconciliationIngestion extends BrokerSnapshot {
  readonly ledgerPostingRequired: boolean
}

interface AccountingReadPhase {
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
  readonly cashSettlements: CashSettlementAccounting
}

interface ComparisonReadPhase {
  readonly accountingHash: string
  readonly comparison: ReconciliationComparison
}

export class ReconciliationStoreError extends Data.TaggedError('ReconciliationStoreError')<{
  readonly operation: 'bindings' | 'reconcile' | 'restrict-authority' | 'risk-context'
  readonly failure: 'decode' | 'invariant' | 'ledger' | 'preparation-contention' | 'query'
  readonly message: string
  readonly cause?: unknown
}> {}

const IntentRow = Schema.Struct({
  intent_id: Sha256,
  client_order_id: NonEmptyString,
  symbol: Schema.String,
  side: Schema.Enum(OrderSide),
  order_type: Schema.Enum(OrderType),
  time_in_force: Schema.Enum(TimeInForce),
  quantity_atoms: Schema.String,
  notional_limit_micros: Schema.String,
  state: Schema.Enum(IntentState),
  terminal_outcome: Schema.NullOr(Schema.Enum(TerminalOutcome)),
  broker_order_id: Schema.NullOr(NonEmptyString),
  mutation_operation: Schema.NullOr(Schema.Enum(MutationOperation)),
  mutation_event_type: Schema.NullOr(Schema.Enum(MutationEventType)),
  mutation_occurred_at: Schema.NullOr(UtcInstant),
  submit_request_hash: Schema.NullOr(Sha256),
  submit_request_body: Schema.Unknown,
})
const ProtectionChildRow = Schema.Struct({
  intent_id: Sha256,
  broker_order_id: NonEmptyString,
  client_order_id: NonEmptyString,
  parent_broker_order_id: NonEmptyString,
  symbol: Schema.String,
  quantity_atoms: Schema.String,
  order_type: Schema.Literals([OrderType.Limit, OrderType.StopLimit]),
  protection: NativeProtectionSchema,
})

const DurableFillRow = Schema.Struct({
  source_timestamp: UtcOrderTimestampSchema,
  fill_id: NonEmptyString,
  broker_order_id: NonEmptyString,
  broker_event_id: Sha256,
  transaction_id: Schema.NullOr(Sha256),
  receipt_id: Schema.NullOr(Sha256),
})
const ProjectedPositionRow = Schema.Struct({
  symbol: Schema.String,
  quantity_atoms: Schema.String,
  cost_basis_micros: Schema.String,
})
const PreviousReconciliationRows = Schema.Array(
  Schema.Struct({ discrepancies: Schema.Array(DiscrepancySchema) }),
).check(Schema.isMaxLength(1))
const ReconciliationContentRow = Schema.Tuple([Schema.Struct({ content_hash: Sha256, same_source: Schema.Boolean })])
const PositionSourceRow = Schema.Tuple([Schema.Struct({ matches: Schema.Boolean })])
const FinalExecutionRiskContextRow = Schema.Tuple([
  Schema.Struct({
    daily_traded_notional_micros: UnsignedMicrosSchema,
    peak_equity_micros: Schema.NullOr(SignedMicrosSchema),
  }),
])
const ReconciliationRiskContextRow = Schema.Tuple([
  Schema.Struct({
    trading_date: IsoDateSchema,
    authority_schema_version: Schema.NullOr(Schema.Literal('bayn.paper-authority.v1')),
    authority_generation_hash: Schema.NullOr(Sha256),
    authority_maximum: Schema.NullOr(Schema.Enum(Authority)),
    authority_effective: Schema.NullOr(Schema.Enum(Authority)),
    authority_kill: Schema.NullOr(Schema.Enum(KillState)),
    authority_reason: Schema.NullOr(NonEmptyString),
    authority_version: Schema.NullOr(Schema.String),
    authority_updated_at: Schema.NullOr(UtcDatabaseInstantSchema),
    authority_observed_at: Schema.NullOr(Schema.Date),
    daily_traded_notional_micros: UnsignedMicrosSchema,
    day_start_equity_micros: SignedMicrosSchema,
    peak_equity_micros: SignedMicrosSchema,
  }),
])

const decodeIntents = Schema.decodeUnknownEffect(Schema.Array(IntentRow), strictParseOptions)
const decodeDurableFills = Schema.decodeUnknownEffect(Schema.Array(DurableFillRow), strictParseOptions)
const decodeProjectedPositions = Schema.decodeUnknownEffect(Schema.Array(ProjectedPositionRow), strictParseOptions)
const decodeAccountingHistoryRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...AccountingTransactionRowSchema.fields,
      fill: FillSchema,
      prior_quantity_atoms: Schema.String,
      prior_cost_micros: Schema.String,
    }),
  ),
  strictParseOptions,
)
const decodeReceipts = Schema.decodeUnknownEffect(Schema.Array(AccountingReceiptRowSchema), strictParseOptions)
const decodePreviousReconciliation = Schema.decodeUnknownEffect(PreviousReconciliationRows, strictParseOptions)
const decodeContent = Schema.decodeUnknownEffect(ReconciliationContentRow, strictParseOptions)
const decodeFinalExecutionRiskContext = Schema.decodeUnknownEffect(FinalExecutionRiskContextRow, strictParseOptions)
const decodeRiskContext = Schema.decodeUnknownEffect(ReconciliationRiskContextRow, strictParseOptions)
const encodeDiscrepancies = Schema.encodeSync(Schema.Array(DiscrepancySchema))

const preparationContentionRetryDelayMs = 50

const isPreEffectPreparationBusy = (cause: Cause.Cause<unknown>, preparationEntered: boolean): boolean => {
  if (preparationEntered || cause.reasons.length !== 1) return false
  const [reason] = cause.reasons
  return (
    reason !== undefined &&
    Cause.isFailReason(reason) &&
    reason.error instanceof WriterFenceError &&
    reason.error.failure === 'busy' &&
    reason.error.operation === 'transaction'
  )
}

const storeError = (
  operation: ReconciliationStoreError['operation'],
  failure: ReconciliationStoreError['failure'],
  message: string,
  cause?: unknown,
): ReconciliationStoreError => new ReconciliationStoreError({ operation, failure, message, cause })

const runStore = <A, E, R>(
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

const attempt = <A>(
  operation: ReconciliationStoreError['operation'],
  evaluate: () => A,
): Result.Result<A, ReconciliationStoreError> =>
  Result.try({
    try: evaluate,
    catch: (cause) =>
      storeError(operation, 'invariant', `execution reconciliation ${operation} invariant failed`, cause),
  })

const isTransientReconciliationRestriction = (reason: string | null): boolean =>
  reason === 'reconciliation pass incomplete' ||
  (reason?.startsWith('reconciliation discrepancy ') === true && isExecutionMandateFailureRestriction(reason))

const isRecoverableRestriction = (reason: string | null): boolean =>
  isExecutionMandateRecoveryRestriction(reason ?? undefined) || isRetiredOneShotMandateRestriction(reason ?? undefined)

const shouldPromoteRestrictionReason = (currentReason: string | null, nextReason: string): boolean =>
  (isRecoverableRestriction(currentReason) && !isRecoverableRestriction(nextReason)) ||
  (currentReason === 'reconciliation pass incomplete' && nextReason.startsWith('reconciliation discrepancy ')) ||
  (isTransientReconciliationRestriction(currentReason) &&
    !isTransientReconciliationRestriction(nextReason) &&
    isExecutionMandateFailureRestriction(nextReason))

const fromDecision = <A>(
  operation: ReconciliationStoreError['operation'],
  decision: Result.Result<A, ReconciliationAlgebraFailure>,
): Effect.Effect<A, ReconciliationStoreError> =>
  Effect.fromResult(decision).pipe(
    Effect.mapError((failure) => {
      const details = reconciliationAlgebraFailureDetails(failure)
      return storeError(operation, details.failure, details.message, details.cause)
    }),
  )

interface AccountingHistoryBaseEntry {
  readonly transaction: AccountingTransaction
  readonly fill: Fill
  readonly prior: { readonly quantityAtoms: string; readonly costMicros: string }
}

const reshapeFlatAccountingHistoryRow = (row: Record<string, unknown>): Record<string, unknown> => {
  const fill: Record<string, unknown> = {
    schemaVersion: row['fill_schema_version'],
    accountId: row['fill_account_id'],
    fillId: row['fill_id'],
    brokerOrderId: row['fill_broker_order_id'],
    clientOrderId: row['fill_client_order_id'],
    ...(row['fill_intent_id'] === null ? {} : { intentId: row['fill_intent_id'] }),
    symbol: row['fill_symbol'],
    side: row['fill_side'],
    quantityAtoms: row['fill_quantity_atoms'],
    priceAtoms: row['fill_price_atoms'],
    feeMicros: row['fill_fee_micros'],
    occurredAt: row['event_occurred_at'],
  }
  return {
    schema_version: row['schema_version'],
    transaction_id: row['transaction_id'],
    broker_event_id: row['broker_event_id'],
    intent_id: row['intent_id'],
    account_id: row['account_id'],
    symbol: row['symbol'],
    side: row['side'],
    quantity_atoms: row['quantity_atoms'],
    price_atoms: row['price_atoms'],
    notional_micros: row['notional_micros'],
    fee_micros: row['fee_micros'],
    cost_basis_micros: row['cost_basis_micros'],
    realized_pnl_micros: row['realized_pnl_micros'],
    quantity_delta_atoms: row['quantity_delta_atoms'],
    cost_basis_delta_micros: row['cost_basis_delta_micros'],
    cash_delta_micros: row['cash_delta_micros'],
    ledger_plan_hash: row['ledger_plan_hash'],
    content_hash: row['content_hash'],
    occurred_at: row['occurred_at'],
    fill,
    prior_quantity_atoms: row['prior_quantity_atoms'],
    prior_cost_micros: row['prior_cost_micros'],
  }
}

const readAccountingHistoryBase = (sql: PgClient.PgClient, accountId: string) =>
  Effect.gen(function* () {
    const rawRows = yield* sql<Record<string, unknown>>`
      WITH inventory_debits AS MATERIALIZED (
        SELECT account_id, symbol, effective_at,
          sum(quantity_atoms) AS quantity_atoms,
          sum(cost_basis_micros) AS cost_basis_micros
        FROM broker_inventory_debits
        WHERE account_id = ${accountId} AND posted
        GROUP BY account_id, symbol, effective_at
      ), debit_prefix AS MATERIALIZED (
        SELECT symbol, effective_at,
          sum(quantity_atoms) OVER (PARTITION BY symbol ORDER BY effective_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_qty,
          sum(cost_basis_micros) OVER (PARTITION BY symbol ORDER BY effective_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_cost
        FROM inventory_debits
      ), debit_symbols AS MATERIALIZED (
        SELECT DISTINCT symbol FROM debit_prefix
      ), ranked AS (
        SELECT
          transaction.schema_version, transaction.transaction_id, transaction.broker_event_id,
          transaction.intent_id, transaction.account_id, transaction.symbol, transaction.side,
          transaction.quantity_atoms::text AS quantity_atoms,
          transaction.price_atoms::text AS price_atoms,
          transaction.notional_micros::text AS notional_micros,
          transaction.fee_micros::text AS fee_micros,
          transaction.cost_basis_micros::text AS cost_basis_micros,
          transaction.realized_pnl_micros::text AS realized_pnl_micros,
          transaction.quantity_delta_atoms::text AS quantity_delta_atoms,
          transaction.cost_basis_delta_micros::text AS cost_basis_delta_micros,
          transaction.cash_delta_micros::text AS cash_delta_micros,
          transaction.ledger_plan_hash, transaction.content_hash, transaction.occurred_at,
          historical_fill.schema_version AS fill_schema_version,
          historical_fill.account_id AS fill_account_id,
          historical_fill.fill_id,
          historical_fill.broker_order_id AS fill_broker_order_id,
          historical_fill.client_order_id AS fill_client_order_id,
          historical_fill.intent_id AS fill_intent_id,
          historical_fill.symbol AS fill_symbol,
          historical_fill.side AS fill_side,
          historical_fill.quantity_atoms::text AS fill_quantity_atoms,
          historical_fill.price_atoms::text AS fill_price_atoms,
          historical_fill.fee_micros::text AS fill_fee_micros,
          to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS event_occurred_at,
          (COALESCE(sum(transaction.quantity_delta_atoms) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.cum_qty, 0))::text AS prior_quantity_atoms,
          (COALESCE(sum(transaction.cost_basis_delta_micros) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.cum_cost, 0))::text AS prior_cost_micros
        FROM accounting_transactions AS transaction
        JOIN fills AS historical_fill ON historical_fill.event_id = transaction.broker_event_id
        JOIN broker_events AS event ON event.event_id = transaction.broker_event_id
        LEFT JOIN LATERAL (
          SELECT dp.cum_qty, dp.cum_cost
          FROM debit_prefix dp
          WHERE transaction.symbol IN (SELECT symbol FROM debit_symbols)
            AND dp.symbol = transaction.symbol AND dp.effective_at <= transaction.occurred_at
          ORDER BY dp.effective_at DESC
          LIMIT 1
        ) AS debits ON true
        WHERE transaction.account_id = ${accountId}
      )
      SELECT * FROM ranked ORDER BY occurred_at, transaction_id COLLATE "C"
    `
    if (rawRows.length === 0) return [] as readonly AccountingHistoryBaseEntry[]

    const entries: AccountingHistoryBaseEntry[] = []
    for (let i = 0; i < rawRows.length; i += 1) {
      const parsed = tryDecodeAccountingHistoryFlatRow(rawRows[i]!)
      if (parsed === null) {
        const decoded = yield* decodeAccountingHistoryRows(rawRows.map(reshapeFlatAccountingHistoryRow))
        return decoded.map((row) => ({
          transaction: accountingTransactionFromRow(row),
          fill: row.fill,
          prior: { quantityAtoms: row.prior_quantity_atoms, costMicros: row.prior_cost_micros },
        })) as readonly AccountingHistoryBaseEntry[]
      }
      entries.push(parsed)
    }
    return entries as readonly AccountingHistoryBaseEntry[]
  })

export const readAccountingHistory = (
  sql: PgClient.PgClient,
  accountId: string,
  observedFills: readonly Fill[],
  verify: AccountingHistoryVerifier,
) =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const baseRows = yield* readAccountingHistoryBase(sql, accountId)
      const observed = new Map(observedFills.map((fill) => [fill.fillId, fill]))
      return yield* fromDecision(
        'reconcile',
        verify(
          baseRows.map((row) => ({
            transaction: row.transaction,
            fill: observed.get(row.fill.fillId) ?? row.fill,
            prior: row.prior,
          })),
        ),
      )
    }),
  )

export const restrictAuthority = (
  sql: PgClient.PgClient,
  reason: string,
  updatedAt: string,
): Effect.Effect<void, ReconciliationStoreError> =>
  runStore(
    'restrict-authority',
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended('bayn.paper-authority-generation.v1', 0)
          )
        `
        const existing = yield* sql<{
          effective: Authority
          kill_state: KillState
          reason: string | null
        }>`
          SELECT effective, kill_state, reason
          FROM authority_state
          WHERE singleton
          FOR UPDATE
        `
        const state = existing[0]
        if (state === undefined) {
          return yield* storeError(
            'restrict-authority',
            'invariant',
            'authority restriction requires initialized durable authority state',
          )
        }
        const isRestricted = state.effective === Authority.Observe && state.kill_state === KillState.Active
        const promoteReason = isRestricted && shouldPromoteRestrictionReason(state.reason, reason)
        if (isRestricted && !promoteReason) return

        const restricted = yield* sql<Record<string, unknown>>`
          UPDATE authority_state
          SET
            effective = 'OBSERVE',
            kill_state = 'ACTIVE',
            reason = ${reason},
            version = version + 1,
            updated_at = greatest(
              ${updatedAt}::timestamptz,
              updated_at + interval '1 millisecond'
            )
          WHERE singleton
          RETURNING singleton
        `
        if (restricted.length !== 1) {
          return yield* storeError('restrict-authority', 'invariant', 'authority restriction was not durably applied')
        }
      }),
    ),
  )

export interface FinalExecutionRiskContext {
  readonly dailyTradedNotionalMicros: string
  readonly peakEquityMicros: string
}

export const readFinalExecutionRiskContext = (
  sql: PgClient.PgClient,
  accountId: string,
  observedAt: string,
  replayOpeningPeakMicros?: string,
): Effect.Effect<FinalExecutionRiskContext, ReconciliationStoreError> =>
  runStore(
    'risk-context',
    Effect.gen(function* () {
      const [row] = yield* sql<Record<string, unknown>>`
        WITH boundary AS (
          SELECT (${observedAt}::timestamptz AT TIME ZONE 'America/New_York')::date AS trading_date
        )
        SELECT coalesce((
          SELECT sum(transaction.notional_micros)::text
          FROM accounting_transactions AS transaction
          WHERE transaction.account_id = ${accountId}
            AND transaction.occurred_at <= ${observedAt}
            AND (transaction.occurred_at AT TIME ZONE 'America/New_York')::date = boundary.trading_date
        ), '0') AS daily_traded_notional_micros,
        (
          ${peakEquityQuery(sql, accountId, observedAt, replayOpeningPeakMicros)}
        ) AS peak_equity_micros
        FROM boundary
      `.pipe(Effect.flatMap(decodeFinalExecutionRiskContext))
      if (row.peak_equity_micros === null) {
        return yield* storeError(
          'risk-context',
          'invariant',
          'durable peak equity is unavailable for final execution authorization',
        )
      }
      return {
        dailyTradedNotionalMicros: row.daily_traded_notional_micros,
        peakEquityMicros: row.peak_equity_micros,
      }
    }),
  )

export const currentAccountPostingBasis = (sql: PgClient.PgClient, accountId: string, reconciledAt: string) =>
  sql`NOT EXISTS (SELECT 1 FROM broker_fee_accruals WHERE account_id = ${accountId} AND posted_at IS NULL)
      AND ${feeActivitiesCovered(sql, accountId, sql`${reconciledAt}::timestamptz`)}
      AND NOT EXISTS (SELECT 1 FROM broker_cash_settlements WHERE account_id = ${accountId}
        AND (posted_at IS NULL OR posted_at > ${reconciledAt}::timestamptz))
      AND NOT EXISTS (SELECT 1 FROM broker_fee_match_corrections WHERE account_id = ${accountId}
        AND (posted_at IS NULL OR posted_at > ${reconciledAt}::timestamptz
          OR (data->'readEvidence'->>'observedAt')::timestamptz > ${reconciledAt}::timestamptz))`

/** A candidate check has no reserved start. Final submission may exclude only its own. */
export const brokerReconciliationVersionMatches = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
  intentId: string | null,
) => sql`(
      (SELECT reconciliation_id FROM reconciliations WHERE account_id = ${accountId}
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1) = ${version.reconciliationId}
      AND EXISTS (SELECT 1 FROM reconciliations WHERE account_id = ${accountId}
        AND reconciliation_id = ${version.reconciliationId}
        AND reconciled_at = ${version.reconciledAt}::timestamptz AND status = 'EXACT')
      AND EXISTS (SELECT 1 FROM authority_state WHERE generation_hash = ${version.authorityGenerationHash}
        AND version = ${version.authorityVersion}::bigint)
      AND NOT EXISTS (SELECT 1 FROM native_protection_cancel_commands c WHERE c.account_id = ${accountId}
        AND c.requested_at >= ${version.reconciledAt}::timestamptz)
      AND NOT EXISTS (
        SELECT 1 FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
        WHERE intent.account_id = ${accountId} AND mutation.occurred_at >= ${version.reconciledAt}::timestamptz
          AND NOT (${intentId}::text IS NOT NULL AND mutation.intent_id = ${intentId}
            AND mutation.event_type = 'SUBMIT_STARTED')
      )
      AND (${currentAccountPostingBasis(sql, accountId, version.reconciledAt)})
      AND NOT EXISTS (SELECT 1 FROM broker_events WHERE account_id = ${accountId}
        AND observed_at > ${version.reconciledAt}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM broker_activity_events WHERE account_id = ${accountId}
        AND recorded_at > ${version.reconciledAt}::timestamptz)
      AND (${brokerActivitySourceContentIsConsistent(sql, accountId)})
      AND NOT EXISTS (SELECT 1 FROM broker_activity_source_conflicts WHERE account_id = ${accountId}
        AND recorded_at > ${version.reconciledAt}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM broker_activity_coverage_receipts WHERE account_id = ${accountId}
        AND status = 'POISONED')
    )`

export const brokerReconciliationVersionIsCurrent = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
) =>
  runStore(
    'risk-context',
    sql`SELECT ${brokerReconciliationVersionMatches(sql, accountId, version, null)} IS TRUE AS valid`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ valid: Schema.Boolean })]), strictParseOptions),
      ),
      Effect.map(([row]) => row.valid),
    ),
  )

/** Called under the account writer fence; the current durable start reserves this cache version. */
export const verifyBrokerStateVersion = (
  sql: PgClient.PgClient,
  accountId: string,
  version: BrokerStateVersion,
  intentId: string,
  requireCryptoEntryFeeBound: boolean,
): Effect.Effect<CryptoTakerFeeBps | null, ReconciliationStoreError> =>
  runStore(
    'risk-context',
    Effect.gen(function* () {
      const [row] = yield* sql<Record<string, unknown>>`
        SELECT ${brokerReconciliationVersionMatches(sql, accountId, version, intentId)} AS valid
  `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ valid: Schema.NullOr(Schema.Boolean) })]),
            strictParseOptions,
          ),
        ),
      )
      if (row.valid !== true)
        return yield* storeError(
          'risk-context',
          'invariant',
          'cached broker reconciliation version changed before submit',
        )
      if (!requireCryptoEntryFeeBound) return null
      const [fee] = yield* sql`
        SELECT
          (d.document #>> '{strategyDecision,evidence,observation,portfolio,brokerState,account,cryptoFeeTier}')::integer AS tier,
          d.document #>> '{strategyDecision,evidence,observation,portfolio,brokerState,account,observedAt}' AS account_observed_at,
          d.document #>> '{strategyDecision,evidence,observation,observedAt}' AS priced_at
        FROM intents i
        JOIN autonomous_cycles c ON c.cycle_id = i.cycle_id
        JOIN autonomous_cycle_shadow_decisions d ON d.cycle_id = c.cycle_id AND d.decision_hash = c.decision_hash
        WHERE i.intent_id = ${intentId} AND i.account_id = ${accountId} AND i.side = 'BUY'
          AND i.decision_hash = d.document #>> '{bindings,strategyDecisionHash}'
          AND d.document #>> '{bindings,accountId}' = ${accountId}
          AND (
            (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.jev-entry-target.v7'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.entry-ablation-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.entry-ablation-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.repeated-momentum-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.repeated-momentum-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.intraday-alpha-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' IN ('bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3')
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' IN ('bayn.intraday-alpha-policy.v2', 'bayn.intraday-alpha-policy.v3')
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49'))
          )
          AND d.document #>> '{strategyDecision,evidence,observation,portfolio,brokerState,account,schemaVersion}' = 'bayn.paper-account-snapshot.v2'
          AND d.document #>> '{strategyDecision,evidence,observation,portfolio,brokerState,account,accountId}' = ${accountId}
          AND (d.document #> '{strategyDecision,evidence,observation,portfolio,brokerState,account}') ? 'cryptoFeeTier'
          AND (d.document -> 'orderedIntentIds') @> ${JSON.stringify([intentId])}::jsonb
      `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                tier: Schema.NullOr(CryptoFeeTierSchema),
                account_observed_at: UtcInstant,
                priced_at: UtcInstant,
              }),
            ]),
            strictParseOptions,
          ),
        ),
      )
      return cryptoTakerFeeBps(effectiveCryptoFeeTier(fee.tier, fee.account_observed_at, fee.priced_at))
    }),
  )

export const readReconciliationRiskContext = (
  sql: PgClient.PgClient,
  clock: DatabaseClock,
  accountId: string,
  reconciledAt: string,
  unknownMutationCount: number,
  replayOpeningPeakMicros?: string,
): Effect.Effect<ReconciliationRiskContext, ReconciliationStoreError> =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const [riskContextRow] = yield* sql<Record<string, unknown>>`
        WITH boundary AS (
          SELECT (${reconciledAt}::timestamptz AT TIME ZONE 'America/New_York')::date AS trading_date
        )
        SELECT
          boundary.trading_date::text AS trading_date,
          authority.schema_version AS authority_schema_version,
          authority.generation_hash AS authority_generation_hash,
          authority.maximum AS authority_maximum,
          authority.effective AS authority_effective,
          authority.kill_state AS authority_kill,
          authority.reason AS authority_reason,
          authority.version::text AS authority_version,
          ${databaseUtcInstant(sql, sql`authority.updated_at`)} AS authority_updated_at,
          CASE WHEN authority.singleton IS NULL THEN NULL ELSE ${clock.now} END AS authority_observed_at,
          coalesce((
            SELECT sum(transaction.notional_micros)::text
            FROM accounting_transactions AS transaction
            WHERE transaction.account_id = ${accountId}
              AND transaction.occurred_at <= ${reconciledAt}
              AND (transaction.occurred_at AT TIME ZONE 'America/New_York')::date = boundary.trading_date
          ), '0') AS daily_traded_notional_micros,
          (
            ${firstSessionEquityQuery(sql, accountId, reconciledAt)}
          ) AS day_start_equity_micros,
          (
            ${peakEquityQuery(sql, accountId, reconciledAt, replayOpeningPeakMicros)}
          ) AS peak_equity_micros
        FROM boundary
        LEFT JOIN authority_state AS authority ON authority.singleton
      `.pipe(Effect.flatMap(decodeRiskContext))
      return yield* fromDecision('risk-context', riskContextFromRow(riskContextRow, unknownMutationCount))
    }),
  )

const verifyPositionSource = (sql: PgClient.PgClient, snapshot: BrokerSnapshot) =>
  Effect.gen(function* () {
    const positions = snapshot.positions.toSorted((left, right) => compareText(left.symbol, right.symbol))
    const [source] = yield* Schema.decodeUnknownEffect(
      PositionSourceRow,
      strictParseOptions,
    )(
      yield* sql`
      SELECT EXISTS (
        SELECT 1 FROM position_snapshots s
        WHERE s.snapshot_id=${snapshot.positionSnapshotId} AND s.account_id=${snapshot.account.accountId}
          AND s.observed_at=${snapshot.positionsObservedAt}::timestamptz AND s.position_count=${positions.length}::integer
          AND ${sql.json(positions)}::jsonb = coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'schemaVersion',p.schema_version,'accountId',p.account_id,'symbol',p.symbol,
              'quantityAtoms',p.quantity_atoms::text,'averageEntryPriceMicros',p.average_entry_price_micros::text,
              'costBasisMicros',p.cost_basis_micros::text,'marketPriceMicros',p.market_price_micros::text,
              'marketValueMicros',p.market_value_micros::text,'unrealizedPnlMicros',p.unrealized_pnl_micros::text,
              'observedAt',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ) ORDER BY p.symbol COLLATE "C")
            FROM positions p JOIN broker_events e USING(event_id,account_id) WHERE p.snapshot_id=s.snapshot_id
          ),'[]'::jsonb)
      ) AS matches`,
    )
    if (!source.matches)
      return yield* storeError('reconcile', 'invariant', 'Positions differ from their retained broker snapshot')
  })

const orderSideValues = new Set<string>(Object.values(OrderSide))
const orderTypeValues = new Set<string>(Object.values(OrderType))
const timeInForceValues = new Set<string>(Object.values(TimeInForce))
const intentStateValues = new Set<string>(Object.values(IntentState))
const terminalOutcomeValues = new Set<string>(Object.values(TerminalOutcome))
const mutationOperationValues = new Set<string>(Object.values(MutationOperation))
const mutationEventTypeValues = new Set<string>(Object.values(MutationEventType))

const isOrderSide = (value: unknown): value is OrderSide => typeof value === 'string' && orderSideValues.has(value)
const isOrderType = (value: unknown): value is OrderType => typeof value === 'string' && orderTypeValues.has(value)
const isTimeInForce = (value: unknown): value is TimeInForce =>
  typeof value === 'string' && timeInForceValues.has(value)
const isIntentState = (value: unknown): value is IntentState =>
  typeof value === 'string' && intentStateValues.has(value)
const isTerminalOutcome = (value: unknown): value is TerminalOutcome =>
  typeof value === 'string' && terminalOutcomeValues.has(value)
const isMutationOperation = (value: unknown): value is MutationOperation =>
  typeof value === 'string' && mutationOperationValues.has(value)
const isMutationEventType = (value: unknown): value is MutationEventType =>
  typeof value === 'string' && mutationEventTypeValues.has(value)

const tryDecodeIntentRow = (row: Record<string, unknown>): IntentProjectionRow | null => {
  if (Object.keys(row).length !== 16) return null
  const intentId = row['intent_id']
  const clientOrderId = row['client_order_id']
  const symbol = row['symbol']
  const side = row['side']
  const orderType = row['order_type']
  const timeInForce = row['time_in_force']
  const quantityAtoms = row['quantity_atoms']
  const notionalLimitMicros = row['notional_limit_micros']
  const state = row['state']
  const terminalOutcome = row['terminal_outcome']
  const brokerOrderId = row['broker_order_id']
  const mutationOperation = row['mutation_operation']
  const mutationEventType = row['mutation_event_type']
  const mutationOccurredAt = row['mutation_occurred_at']
  const submitRequestHash = row['submit_request_hash']
  const submitRequestBody = row['submit_request_body']

  if (
    !isSha256(intentId) ||
    !isStrictNonEmptyString(clientOrderId) ||
    typeof symbol !== 'string' ||
    !isOrderSide(side) ||
    !isOrderType(orderType) ||
    !isTimeInForce(timeInForce) ||
    typeof quantityAtoms !== 'string' ||
    typeof notionalLimitMicros !== 'string' ||
    !isIntentState(state) ||
    (terminalOutcome !== null && !isTerminalOutcome(terminalOutcome)) ||
    (brokerOrderId !== null && !isStrictNonEmptyString(brokerOrderId)) ||
    (mutationOperation !== null && !isMutationOperation(mutationOperation)) ||
    (mutationEventType !== null && !isMutationEventType(mutationEventType)) ||
    (mutationOccurredAt !== null && !isUtcInstant(mutationOccurredAt)) ||
    (submitRequestHash !== null && !isSha256(submitRequestHash))
  )
    return null

  return {
    intent_id: intentId,
    client_order_id: clientOrderId,
    symbol,
    side,
    order_type: orderType,
    time_in_force: timeInForce,
    quantity_atoms: quantityAtoms,
    notional_limit_micros: notionalLimitMicros,
    state,
    terminal_outcome: terminalOutcome,
    broker_order_id: brokerOrderId,
    mutation_operation: mutationOperation,
    mutation_event_type: mutationEventType,
    mutation_occurred_at: mutationOccurredAt,
    submit_request_hash: submitRequestHash,
    submit_request_body: submitRequestBody,
  }
}

type DurableFillDecodedRow = typeof DurableFillRow.Type

const tryDecodeDurableFillRow = (row: Record<string, unknown>): DurableFillDecodedRow | null => {
  if (Object.keys(row).length !== 6) return null
  const fillId = row['fill_id']
  const sourceTimestamp = row['source_timestamp']
  const brokerOrderId = row['broker_order_id']
  const brokerEventId = row['broker_event_id']
  const transactionId = row['transaction_id']
  const receiptId = row['receipt_id']

  if (
    !isStrictNonEmptyString(fillId) ||
    !isUtcOrderTimestamp(sourceTimestamp) ||
    !isStrictNonEmptyString(brokerOrderId) ||
    !isSha256(brokerEventId) ||
    (transactionId !== null && !isSha256(transactionId)) ||
    (receiptId !== null && !isSha256(receiptId))
  )
    return null

  return {
    fill_id: fillId,
    source_timestamp: sourceTimestamp,
    broker_order_id: brokerOrderId,
    broker_event_id: brokerEventId,
    transaction_id: transactionId,
    receipt_id: receiptId,
  }
}

const openingCashFromFingerprints = (
  fingerprints: ReconciliationTableFingerprints | undefined,
): OpeningCashRow | undefined => {
  if (
    fingerprints === undefined ||
    fingerprints.openingCashMicros === null ||
    fingerprints.openingCashObservedAt === null
  )
    return undefined
  if (!isSignedMicros(fingerprints.openingCashMicros) || !isUtcInstant(fingerprints.openingCashObservedAt))
    return undefined
  return {
    cash_micros: fingerprints.openingCashMicros,
    observed_at: fingerprints.openingCashObservedAt,
  }
}

interface AccountReconciliationCache {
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
    readonly baseRows: readonly AccountingHistoryBaseEntry[]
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
}

export const makeReconciliation = (
  sql: PgClient.PgClient,
  journal: JournalService,
  config: Pick<RuntimeConfig, 'tigerBeetle'>,
  writerFence: WriterFenceService,
  clock: DatabaseClock = postgresWallClock(sql),
  replayOpeningPeakMicros?: string,
) => {
  const verifyAccountingHistory = makeAccountingHistoryVerifier(config.tigerBeetle.ledger)
  const verifyAccountingReceipts = makeAccountingReceiptVerifier(config)
  const accountCaches = createBoundedLruMap<string, AccountReconciliationCache>(MAX_ACCOUNT_CACHE_ENTRIES)
  const verifiedIntentRowCache = createBoundedLruMap<
    string,
    { readonly row: IntentProjectionRow; readonly expectation: IntentExpectation }
  >(MAX_ROW_CACHE_ENTRIES)

  const getAccountCache = (accountId: string): AccountReconciliationCache => {
    let cache = accountCaches.get(accountId)
    if (cache === undefined) {
      cache = {}
      accountCaches.set(accountId, cache)
    }
    return cache
  }

  const projectIntentsMemoized = (rows: readonly IntentProjectionRow[]) =>
    Effect.gen(function* () {
      const results: (IntentExpectation | undefined)[] = Array.from({ length: rows.length })
      const missingIndices: number[] = []
      const missingRows: IntentProjectionRow[] = []

      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!
        const cached = verifiedIntentRowCache.get(row.intent_id)
        if (cached !== undefined && valuesDeepEqual(row, cached.row)) {
          results[i] = cached.expectation
        } else {
          missingIndices.push(i)
          missingRows.push(row)
        }
      }

      if (missingRows.length > 0) {
        const projected = yield* fromDecision('reconcile', projectIntentExpectations(missingRows))
        for (let j = 0; j < missingIndices.length; j += 1) {
          const idx = missingIndices[j]!
          const row = missingRows[j]!
          const expectation = Object.freeze(projected.intents[j]!)
          results[idx] = expectation
          verifiedIntentRowCache.set(row.intent_id, { row, expectation })
        }
      }

      const intents = results as IntentExpectation[]
      let unknownMutationCount = 0
      for (const intent of intents) {
        if (intent.unknownSince !== undefined) unknownMutationCount += 1
      }
      return { intents: Object.freeze(intents), unknownMutationCount }
    })

  const readAccountingPhase = (
    snapshot: BrokerSnapshot,
    feeAccounting: BrokerFeeAccounting,
    cashSettlements: CashSettlementAccounting,
    fingerprints: ReconciliationTableFingerprints,
  ): Effect.Effect<AccountingReadPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        const cache = getAccountCache(accountId)
        const accruals = feeAccounting.accruals

        const intentsKey = `${fingerprints.intentsFp}|${fingerprints.mutationsFp}`
        let projectedIntents: readonly IntentExpectation[]
        let unknownMutationCount: number
        if (cache.intents !== undefined && cache.intents.key === intentsKey) {
          projectedIntents = cache.intents.intents
          unknownMutationCount = cache.intents.unknownMutationCount
        } else {
          const rawIntentRows = yield* sql<Record<string, unknown>>`
            WITH events AS (
              SELECT m.intent_id,
                (array_agg(m.operation ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS operation,
                (array_agg(m.event_type ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS event_type,
                (array_agg(m.occurred_at ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC))[1] AS occurred_at,
                (array_agg(m.broker_order_id ORDER BY CASE m.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, m.sequence DESC) FILTER (WHERE m.broker_order_id IS NOT NULL))[1] AS broker_order_id,
                (array_agg(m.request_hash ORDER BY m.sequence DESC) FILTER (WHERE m.operation = 'SUBMIT'))[1] AS request_hash,
                (array_agg(m.request_body ORDER BY m.sequence DESC) FILTER (WHERE m.event_type = 'SUBMIT_STARTED'))[1] AS request_body
              FROM mutation_events m
              WHERE m.intent_id IN (SELECT intent_id FROM intents WHERE account_id = ${accountId})
              GROUP BY m.intent_id
            )
            SELECT
              intent.intent_id,
              intent.client_order_id,
              intent.symbol,
              intent.side,
              intent.order_type,
              intent.time_in_force,
              intent.quantity_atoms::text AS quantity_atoms,
              intent.notional_limit_micros::text AS notional_limit_micros,
              intent.state,
              intent.terminal_outcome,
              events.broker_order_id,
              events.operation AS mutation_operation,
              events.event_type AS mutation_event_type,
              to_char(events.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS mutation_occurred_at,
              events.request_hash AS submit_request_hash,
              events.request_body AS submit_request_body
            FROM intents AS intent
            LEFT JOIN events ON events.intent_id = intent.intent_id
            WHERE intent.account_id = ${accountId}
            ORDER BY intent.client_order_id COLLATE "C"
          `
          let intentRows: IntentProjectionRow[] | null = []
          for (let i = 0; i < rawIntentRows.length; i += 1) {
            const parsed = tryDecodeIntentRow(rawIntentRows[i]!)
            if (parsed === null) {
              intentRows = null
              break
            }
            intentRows.push(parsed)
          }
          const decodedIntents = intentRows ?? (yield* decodeIntents(rawIntentRows))
          const projected = yield* projectIntentsMemoized(decodedIntents)
          projectedIntents = projected.intents
          unknownMutationCount = projected.unknownMutationCount
          cache.intents = {
            key: intentsKey,
            intents: projectedIntents,
            unknownMutationCount,
          }
        }

        const childrenKey = `${fingerprints.childrenFp}|${fingerprints.intentsFp}`
        let childExpectations: readonly IntentExpectation[]
        if (cache.children !== undefined && cache.children.key === childrenKey && !cache.children.hasNonUniform) {
          childExpectations = cache.children.expectations
        } else {
          const rawChildren = yield* sql<Record<string, unknown>>`
            WITH child_orders AS (
              SELECT o.event_id, o.intent_id, o.broker_order_id, o.client_order_id, o.parent_broker_order_id,
                o.symbol, o.quantity_atoms, o.order_type
              FROM orders o
              WHERE o.account_id = ${accountId} AND o.parent_broker_order_id IS NOT NULL AND o.intent_id IS NOT NULL
            ), grouped AS (
              SELECT broker_order_id,
                min(intent_id) AS intent_id,
                min(client_order_id) AS client_order_id,
                min(parent_broker_order_id) AS parent_broker_order_id,
                min(symbol) AS symbol,
                min(quantity_atoms) AS quantity_atoms,
                min(order_type) AS order_type,
                (
                  min(intent_id) IS NOT DISTINCT FROM max(intent_id)
                  AND min(client_order_id) IS NOT DISTINCT FROM max(client_order_id)
                  AND min(parent_broker_order_id) IS NOT DISTINCT FROM max(parent_broker_order_id)
                  AND min(symbol) IS NOT DISTINCT FROM max(symbol)
                  AND min(quantity_atoms) IS NOT DISTINCT FROM max(quantity_atoms)
                  AND min(order_type) IS NOT DISTINCT FROM max(order_type)
                  AND (count(quantity_atoms) = 0 OR count(quantity_atoms) = count(*))
                ) AS uniform
              FROM child_orders
              GROUP BY broker_order_id
            ), resolved AS (
              SELECT intent_id, broker_order_id, client_order_id, parent_broker_order_id, symbol,
                quantity_atoms::text AS quantity_atoms, order_type, true AS is_uniform
              FROM grouped
              WHERE uniform
              UNION ALL
              (SELECT DISTINCT ON (o.broker_order_id)
                o.intent_id, o.broker_order_id, o.client_order_id, o.parent_broker_order_id, o.symbol,
                o.quantity_atoms::text AS quantity_atoms, o.order_type, false AS is_uniform
               FROM child_orders o
               JOIN grouped g ON g.broker_order_id = o.broker_order_id AND NOT g.uniform
               JOIN broker_events e ON e.event_id = o.event_id
               ORDER BY o.broker_order_id, e.source_sequence DESC)
            )
            SELECT r.intent_id, r.broker_order_id, r.client_order_id, r.parent_broker_order_id,
              r.symbol, r.quantity_atoms, r.order_type,
              CASE WHEN ratchet.intent_id IS NOT NULL THEN i.protection || jsonb_build_object(
                'stopPriceMicros',ratchet.command->>'stopPriceMicros',
                'stopLimitPriceMicros',ratchet.command->>'stopLimitPriceMicros')
              ELSE i.protection END AS protection, r.is_uniform
            FROM resolved r
            JOIN intents i ON i.intent_id = r.intent_id
            LEFT JOIN jev_be30_commands ratchet ON ratchet.intent_id=r.intent_id AND ratchet.account_id=i.account_id
              AND r.order_type='STOP_LIMIT' AND ratchet.command->>'replacementClientOrderId'=r.client_order_id
              AND ratchet.command->>'parentBrokerOrderId'=r.parent_broker_order_id
            ORDER BY r.broker_order_id
          `
          let hasNonUniform = false
          const strippedChildren = rawChildren.map((row) => {
            if (row['is_uniform'] !== true) hasNonUniform = true
            const { is_uniform: _uniform, ...rest } = row
            return rest
          })
          const children = yield* Schema.decodeUnknownEffect(
            Schema.Array(ProtectionChildRow),
            strictParseOptions,
          )(strippedChildren)
          const builtChildren = yield* Effect.forEach(children, (child) =>
            Effect.gen(function* () {
              const terms = child.protection
              if (isStopProtection(terms))
                return yield* storeError(
                  'reconcile',
                  'invariant',
                  'a standalone stop cannot own broker-generated children',
                )
              return Object.freeze({
                intentId: child.intent_id,
                clientOrderId: child.client_order_id,
                brokerOrderId: child.broker_order_id,
                parentBrokerOrderId: child.parent_broker_order_id,
                symbol: child.symbol,
                side: isEquityShortProtection(terms) ? OrderSide.Buy : OrderSide.Sell,
                orderType: child.order_type,
                submittedOrderType: child.order_type,
                timeInForce: TimeInForce.Day,
                quantityAtoms: child.quantity_atoms,
                submittedQuantityAtoms: child.quantity_atoms,
                submittedLimitPriceMicros:
                  child.order_type === OrderType.StopLimit ? terms.stopLimitPriceMicros : terms.profitLimitPriceMicros,
                ...(child.order_type === OrderType.StopLimit
                  ? { submittedStopPriceMicros: terms.stopPriceMicros }
                  : {}),
                state: IntentState.Acknowledged,
                expectsBrokerOrder: true,
              })
            }),
          )
          childExpectations = Object.freeze(builtChildren)
          if (!hasNonUniform) {
            cache.children = {
              key: childrenKey,
              hasNonUniform: false,
              expectations: childExpectations,
            }
          } else {
            cache.children = undefined
          }
        }
        const intents: readonly IntentExpectation[] = [...projectedIntents, ...childExpectations]

        const historyKey = `${fingerprints.txFp}|${fingerprints.fillsFp}|${fingerprints.fillEventsFp}|${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}`
        const prepared = yield* Effect.gen(function* () {
          const observed = new Map<string, Fill>()
          for (const fill of snapshot.fills) observed.set(fill.fillId, fill)
          const cachedHistory = cache.accountingHistory
          if (cachedHistory !== undefined && cachedHistory.key === historyKey) {
            let observedMatchesCached = true
            for (const [fillId, observedFill] of observed) {
              const cachedFill = cachedHistory.fillsByFillId.get(fillId)
              if (cachedFill !== undefined && !fillsEqual(observedFill, cachedFill)) {
                observedMatchesCached = false
                break
              }
            }
            if (observedMatchesCached) return cachedHistory.prepared
            return yield* fromDecision(
              'reconcile',
              verifyAccountingHistory(
                cachedHistory.baseRows.map((row) => ({
                  transaction: row.transaction,
                  fill: observed.get(row.fill.fillId) ?? row.fill,
                  prior: row.prior,
                })),
              ),
            )
          }

          const baseRows = yield* readAccountingHistoryBase(sql, accountId)
          let allObservedMatched = true
          const historyInputs = baseRows.map((row) => {
            const observedFill = observed.get(row.fill.fillId)
            if (observedFill !== undefined && !fillsEqual(observedFill, row.fill)) {
              allObservedMatched = false
            }
            return {
              transaction: row.transaction,
              fill: observedFill ?? row.fill,
              prior: row.prior,
            }
          })
          const verified = yield* fromDecision('reconcile', verifyAccountingHistory(historyInputs))
          if (allObservedMatched) {
            const fillsByFillId = new Map<string, Fill>()
            for (const row of baseRows) {
              Object.freeze(row.fill)
              fillsByFillId.set(row.fill.fillId, row.fill)
            }
            cache.accountingHistory = {
              key: historyKey,
              baseRows,
              fillsByFillId,
              prepared: Object.freeze([...verified]),
            }
            return cache.accountingHistory.prepared
          }
          return verified
        }).pipe(withObservedStage('bayn.reconciliation.accounting-history'))

        const transactions = prepared.map(({ transaction }) => transaction)

        const receiptsKey = `${fingerprints.receiptsFp}|${fingerprints.txFp}`
        const receipts = yield* Effect.gen(function* () {
          if (cache.receipts !== undefined && cache.receipts.key === receiptsKey) {
            return cache.receipts.receipts
          }
          const rawReceiptRows = yield* sql<Record<string, unknown>>`
            SELECT
              r.schema_version, r.receipt_id, r.intent_id, r.broker_event_id,
              r.tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
              r.tigerbeetle_ledger::integer AS tigerbeetle_ledger,
              r.account_ids::text[] AS account_ids,
              r.transfer_ids::text[] AS transfer_ids,
              r.debit_micros::text AS debit_micros, r.credit_micros::text AS credit_micros,
              r.content_hash, r.recorded_at
            FROM accounting_receipts r
            JOIN accounting_transactions t ON t.broker_event_id = r.broker_event_id
            WHERE t.account_id = ${accountId}
            ORDER BY r.broker_event_id COLLATE "C"
          `
          let fastReceipts: AccountingReceipt[] | null = []
          for (let i = 0; i < rawReceiptRows.length; i += 1) {
            const parsed = tryDecodeAccountingReceiptRow(rawReceiptRows[i]!)
            if (parsed === null) {
              fastReceipts = null
              break
            }
            Object.freeze(parsed.accountIds)
            Object.freeze(parsed.transferIds)
            fastReceipts.push(Object.freeze(parsed))
          }
          let decodedReceipts: readonly AccountingReceipt[]
          if (fastReceipts !== null) {
            decodedReceipts = Object.freeze(fastReceipts)
          } else {
            const receiptRows = yield* decodeReceipts(rawReceiptRows)
            const fallbackReceipts = yield* Effect.forEach(receiptRows, (row) =>
              decodeAccountingReceipt(accountingReceiptFromRow(row)),
            )
            decodedReceipts = Object.freeze(fallbackReceipts)
          }
          cache.receipts = { key: receiptsKey, receipts: decodedReceipts }
          return decodedReceipts
        }).pipe(withObservedStage('bayn.reconciliation.accounting-receipt-read', { dependency: 'postgresql' }))

        const { exactReceipts, plans } = yield* Effect.suspend(() => {
          const cachedVerification = cache.receiptVerification
          if (
            cachedVerification !== undefined &&
            cachedVerification.receipts === receipts &&
            cachedVerification.prepared === prepared
          ) {
            return Effect.succeed({
              exactReceipts: cachedVerification.exactReceipts,
              plans: cachedVerification.plans,
            })
          }
          return fromDecision('reconcile', verifyAccountingReceipts(prepared, receipts)).pipe(
            Effect.tap((verified) =>
              Effect.sync(() => {
                cache.receiptVerification = {
                  receipts,
                  prepared,
                  exactReceipts: verified.exactReceipts,
                  plans: Object.freeze([...verified.plans]),
                }
              }),
            ),
          )
        }).pipe(withObservedStage('bayn.reconciliation.accounting-receipt-verify'))

        const verifyLedger = journal
          .verifyAccount(accountId, [
            ...plans,
            ...cashSettlements.plans,
            ...feeAccounting.plans,
            ...accruals.map((accrual) => accrual.plan),
          ])
          .pipe(
            withObservedStage('bayn.reconciliation.accounting-ledger-verify', { dependency: 'tigerbeetle' }),
            Effect.mapError((cause) =>
              storeError('reconcile', 'ledger', 'TigerBeetle account verification failed during reconciliation', cause),
            ),
          )

        // The writer already excludes competing reconciliations. Overlap this independent
        // read with the ledger RPCs, but join both before comparing or writing anything.
        const [ledgerExact, [previous]] = yield* Effect.all(
          [
            verifyLedger,
            sql`
              SELECT discrepancies
              FROM reconciliations
              WHERE account_id = ${accountId}
              ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC
              LIMIT 1
            `.pipe(Effect.flatMap(decodePreviousReconciliation)),
          ],
          { concurrency: 2 },
        )
        return {
          intents,
          unknownMutationCount,
          transactions,
          receipts,
          exactReceipts,
          ledgerExact,
          previousDiscrepancies: previous?.discrepancies ?? [],
          fees: feeAccounting.fees,
          accruals: accruals.map((accrual) => accrual.data),
          cashReportingOffsetMicros: cashAccrualReportingOffsetMicros(accruals),
          cashSettlements,
          brokerFeeCashDeltaMicros: (
            BigInt(feeAccounting.cashDeltaMicros) -
            accruals.reduce((sum, accrual) => sum + BigInt(accrual.cashDebitMicros ?? '0'), 0n)
          ).toString(),
        }
      }),
    )

  const readComparisonPhase = (
    accountId: string,
    snapshot: BrokerSnapshot,
    accounting: AccountingReadPhase,
    fingerprints: ReconciliationTableFingerprints,
  ): Effect.Effect<ComparisonReadPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const cache = getAccountCache(accountId)

        const durableFillsKey = `${fingerprints.fillsFp}|${fingerprints.txFp}|${fingerprints.receiptsFp}`
        let durableFillEntry = cache.durableFills
        if (durableFillEntry === undefined || durableFillEntry.key !== durableFillsKey) {
          const rawDurableFills = yield* sql<Record<string, unknown>>`
            SELECT
              fill.fill_id,
              fill.source_timestamp,
              fill.broker_order_id,
              fill.event_id AS broker_event_id,
              transaction.transaction_id,
              receipt.receipt_id
            FROM fills AS fill
            LEFT JOIN accounting_transactions AS transaction ON transaction.broker_event_id = fill.event_id
            LEFT JOIN accounting_receipts AS receipt ON receipt.broker_event_id = fill.event_id
            WHERE fill.account_id = ${accountId}
            ORDER BY fill.fill_id COLLATE "C"
          `
          let fastRows: DurableFillDecodedRow[] | null = []
          for (let i = 0; i < rawDurableFills.length; i += 1) {
            const parsed = tryDecodeDurableFillRow(rawDurableFills[i]!)
            if (parsed === null) {
              fastRows = null
              break
            }
            fastRows.push(parsed)
          }
          const rows = fastRows ?? (yield* decodeDurableFills(rawDurableFills))
          const fillExecutionTimes = new Map(rows.map((row) => [row.broker_event_id, row.source_timestamp]))
          durableFillEntry = {
            key: durableFillsKey,
            rows,
            fillExecutionTimes,
          }
          cache.durableFills = durableFillEntry
        }

        let durableFills: readonly {
          readonly fillId: string
          readonly brokerOrderId: string
          readonly accounted: boolean
        }[]
        if (
          durableFillEntry.lastExactReceipts === accounting.exactReceipts &&
          durableFillEntry.lastDurableFills !== undefined
        ) {
          durableFills = durableFillEntry.lastDurableFills
        } else {
          durableFills = Object.freeze(
            durableFillEntry.rows.map((row) => ({
              fillId: row.fill_id,
              brokerOrderId: row.broker_order_id,
              accounted:
                row.transaction_id !== null &&
                row.receipt_id !== null &&
                accounting.exactReceipts.get(row.broker_event_id) === true,
            })),
          )
          durableFillEntry.lastExactReceipts = accounting.exactReceipts
          durableFillEntry.lastDurableFills = durableFills
        }

        const positionsKey = `${fingerprints.txFp}|${fingerprints.feesFp}|${fingerprints.accrualsFp}|${fingerprints.matchesFp}`
        let projectedPositions: readonly {
          readonly symbol: string
          readonly quantityAtoms: string
          readonly costBasisMicros: string
        }[]
        if (cache.projectedPositions !== undefined && cache.projectedPositions.key === positionsKey) {
          projectedPositions = cache.projectedPositions.positions
        } else {
          const projectedPositionRows = yield* sql<Record<string, unknown>>`
            WITH fee_matches AS (
              SELECT activity_id, sum(coin_quantity_atoms) AS matched_qty
              FROM broker_fee_accrual_matches
              WHERE account_id = ${accountId}
              GROUP BY activity_id
            )
            SELECT symbol, sum(quantity_atoms)::text AS quantity_atoms, sum(cost_basis_micros)::text AS cost_basis_micros
            FROM (
              SELECT symbol, quantity_delta_atoms AS quantity_atoms, cost_basis_delta_micros AS cost_basis_micros
              FROM accounting_transactions WHERE account_id = ${accountId}
              UNION ALL
              SELECT (f.data->'coinDebit'->>'symbol') AS symbol,
                -(((f.data->'coinDebit'->>'quantityAtoms')::numeric) - COALESCE(m.matched_qty, 0)) AS quantity_atoms,
                -f.coin_cost_basis_micros AS cost_basis_micros
              FROM broker_fee_accounting f
              LEFT JOIN fee_matches m ON m.activity_id = f.activity_id
              WHERE f.account_id = ${accountId} AND f.posted_at IS NOT NULL AND f.data ? 'coinDebit'
              UNION ALL
              SELECT symbol, -coin_quantity_atoms, -expense_micros
              FROM broker_fee_accruals
              WHERE account_id = ${accountId} AND posted_at IS NOT NULL AND kind = 'COIN'
            ) AS inventory
            GROUP BY symbol HAVING sum(quantity_atoms) <> 0 ORDER BY symbol COLLATE "C"
          `.pipe(Effect.flatMap(decodeProjectedPositions))
          projectedPositions = Object.freeze(
            projectedPositionRows.map((row) =>
              Object.freeze({
                symbol: row.symbol,
                quantityAtoms: row.quantity_atoms,
                costBasisMicros: row.cost_basis_micros,
              }),
            ),
          )
          cache.projectedPositions = { key: positionsKey, positions: projectedPositions }
        }

        const openingCash = openingCashFromFingerprints(fingerprints) ?? (yield* readOpeningCash(sql, accountId))
        return yield* fromDecision(
          'reconcile',
          compareOpeningCash({
            accountId,
            openingCash,
            transactions: accounting.transactions,
            fillExecutionTimes: durableFillEntry.fillExecutionTimes,
            fees: accounting.fees,
            brokerFeeAccruals: accounting.accruals,
            brokerFeeCashDeltaMicros: accounting.brokerFeeCashDeltaMicros,
            cashReportingOffsetMicros: accounting.cashReportingOffsetMicros,
            cashSettlementDeltaMicros: accounting.cashSettlements.cashDeltaMicros,
            brokerCashSettlements: accounting.cashSettlements.settlements,
            receipts: accounting.receipts,
            ledgerExact: accounting.ledgerExact,
            snapshot,
            intents: accounting.intents,
            durableFills,
            projectedPositions,
          }),
        )
      }),
    )

  const writeReconciliationPhase = (
    snapshot: BrokerSnapshot,
    comparison: ReconciliationComparison,
    previous: readonly Discrepancy[],
  ): Effect.Effect<Reconciliation, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const { account, accountEventId, positionSnapshotId, reconciledAt } = snapshot
        const { accountId } = account
        const reconciliation = yield* fromDecision(
          'reconcile',
          decideReconciliation({
            accountId,
            comparison,
            previous,
            reconciledAt,
          }),
        )
        const encodedDiscrepancies = yield* Effect.fromResult(
          attempt('reconcile', () => encodeDiscrepancies(reconciliation.discrepancies)),
        )
        yield* sql`
          INSERT INTO reconciliations (
            reconciliation_id, schema_version, account_id, expected_hash, observed_hash,
            content_hash, status, discrepancies, reconciled_at, account_event_id, position_snapshot_id
          ) VALUES (
            ${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${reconciliation.accountId},
            ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
            ${reconciliation.status}, ${sql.json(encodedDiscrepancies)},
            ${reconciliation.reconciledAt}, ${accountEventId}, ${positionSnapshotId}
          )
          ON CONFLICT (reconciliation_id) DO NOTHING
          `
        const [stored] = yield* sql<Record<string, unknown>>`
          SELECT content_hash, (
            account_event_id IS NOT DISTINCT FROM ${accountEventId}::text
            AND position_snapshot_id IS NOT DISTINCT FROM ${positionSnapshotId}::text
          ) AS same_source
          FROM reconciliations WHERE reconciliation_id = ${reconciliation.reconciliationId}
        `.pipe(Effect.flatMap(decodeContent))
        yield* fromDecision('reconcile', validateReconciliationReadback(reconciliation, stored.content_hash))
        if (!stored.same_source)
          return yield* storeError('reconcile', 'invariant', 'Stored reconciliation has different source snapshots')

        if (reconciliation.discrepancies.length > 0) {
          yield* restrictAuthority(sql, `reconciliation discrepancy ${reconciliation.reconciliationId}`, reconciledAt)
        }
        return reconciliation
      }),
    )

  const reconcileTransaction = (
    snapshot: BrokerSnapshot,
    mode: 'post' | 'verify-only' = 'post',
    preReadFingerprints?: ReconciliationTableFingerprints,
  ): Effect.Effect<ReconciliationFinalization, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        // Inline verification retains the account lock acquired before preparation on this same transaction.
        if (mode === 'post') yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`
        const postingFingerprints = mode === 'verify-only' ? preReadFingerprints : undefined
        const cashSettlements = yield* postCashSettlements(
          sql,
          journal,
          accountId,
          config.tigerBeetle,
          mode,
          postingFingerprints,
        ).pipe(withObservedStage('bayn.reconciliation.cash-settlement'))
        const feeAccounting = yield* postBrokerFeePlans(
          sql,
          journal,
          accountId,
          config.tigerBeetle,
          mode,
          postingFingerprints,
        ).pipe(withObservedStage('bayn.reconciliation.fee-posting'))
        if (snapshot.fees.length !== feeAccounting.fees.length)
          return yield* storeError('reconcile', 'invariant', 'Broker fee history changed after preparation')
        const fingerprints = postingFingerprints ?? (yield* readReconciliationFingerprints(sql, accountId))
        const accounting = yield* readAccountingPhase(snapshot, feeAccounting, cashSettlements, fingerprints).pipe(
          withObservedStage('bayn.reconciliation.accounting-verify'),
        )
        const { accountingHash, comparison } = yield* readComparisonPhase(
          accountId,
          snapshot,
          accounting,
          fingerprints,
        ).pipe(withObservedStage('bayn.reconciliation.compare'))
        if (
          comparison.discrepancies.length === 1 &&
          comparison.discrepancies[0]?.kind === DiscrepancyKind.Cash &&
          BigInt(comparison.metrics.cashDifferenceMicros) > 0n
        ) {
          const pendingCashFeeCount = yield* readPendingPostedCashFeeCount(
            sql,
            snapshot,
            feeAccounting.fees,
            comparison.metrics.cashDifferenceMicros,
          )
          if (pendingCashFeeCount > 0) return { pendingCashFeeCount }
        }
        const reconciliation = yield* writeReconciliationPhase(
          snapshot,
          comparison,
          accounting.previousDiscrepancies,
        ).pipe(withObservedStage('bayn.reconciliation.record', { dependency: 'postgresql' }))
        const riskContext = yield* readReconciliationRiskContext(
          sql,
          clock,
          accountId,
          snapshot.reconciledAt,
          accounting.unknownMutationCount,
          replayOpeningPeakMicros,
        ).pipe(withObservedStage('bayn.reconciliation.risk-context', { dependency: 'postgresql' }))
        return { reconciliation, metrics: comparison.metrics, accountingHash, riskContext }
      }),
    )

  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* storeError(
        'reconcile',
        'invariant',
        'Broker fee plans must commit independently before ledger posting',
      )
  })
  const hasPendingPosting = (accountId: string) =>
    runStore(
      'reconcile',
      sql`
        SELECT EXISTS (
          SELECT 1 FROM broker_cash_settlements WHERE account_id=${accountId} AND posted_at IS NULL
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accruals a
          JOIN broker_fee_match_corrections c ON c.accrual_id=a.accrual_id AND c.account_id=a.account_id
          WHERE a.account_id=${accountId} AND c.posted_at IS NULL
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accruals a WHERE a.account_id=${accountId}
            AND (a.posted_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM broker_fee_posting_acknowledgements p
              WHERE p.account_id=a.account_id AND p.source_kind='ACCRUAL'
                AND p.source_id=a.accrual_id AND p.ledger_plan_hash=a.ledger_plan_hash
            ))
        ) OR EXISTS (
          SELECT 1 FROM broker_fee_accounting f WHERE f.account_id=${accountId}
            AND (f.posted_at IS NULL OR NOT EXISTS (
              SELECT 1 FROM broker_fee_posting_acknowledgements p
              WHERE p.account_id=f.account_id AND p.source_kind='ACTIVITY'
                AND p.source_id=f.activity_id AND p.ledger_plan_hash=f.ledger_plan_hash
            ))
        ) AS pending
      `.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ pending: Schema.Boolean })]))),
        Effect.map(([row]) => row.pending),
      ),
    )
  const reconcile = <E, R>(
    accountId: string,
    ingestSnapshot: Effect.Effect<ReconciliationIngestion, E, R>,
  ): Effect.Effect<ReconciledBrokerSnapshot, E | ReconciliationStoreError | BrokerReadError, R> =>
    Effect.gen(function* () {
      yield* requireAutocommit
      type Phase =
        | {
            readonly _tag: 'Prepared'
            readonly snapshot: BrokerSnapshot
            readonly inline: boolean
            readonly fingerprints?: ReconciliationTableFingerprints | undefined
          }
        | {
            readonly _tag: 'Completed'
            readonly snapshot: BrokerSnapshot
            readonly persisted: ReconciliationFinalization
          }
      const preparation: Effect.Effect<Phase, E | ReconciliationStoreError, R> = Effect.gen(function* () {
        yield* runStore('reconcile', sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`)
        const recoveryRequired = yield* hasPendingPosting(accountId)
        // Only previously committed plans exist here. Recover them before accounting any new fill.
        // Ingestion and preparation then share one commit; newly prepared fees are posted below it.
        if (recoveryRequired) {
          yield* postCashSettlements(sql, journal, accountId, config.tigerBeetle)
          yield* postBrokerFeePlans(sql, journal, accountId, config.tigerBeetle)
        }
        const { ledgerPostingRequired, ...snapshot } = yield* ingestSnapshot
        if (snapshot.account.accountId !== accountId)
          return yield* storeError('reconcile', 'invariant', 'Reconciliation snapshot account binding changed')
        if (snapshot.fees.some(({ evidence }) => evidence.observedAt > snapshot.reconciledAt))
          return yield* storeError('reconcile', 'invariant', 'Broker fee evidence postdates the reconciliation cut')
        const inline = !recoveryRequired && !ledgerPostingRequired
        const reusedFingerprints = yield* runStore(
          'reconcile',
          Effect.gen(function* () {
            yield* retainAccountCashReporting(sql, snapshot)
            yield* verifyPositionSource(sql, snapshot)
            const initialFp = inline ? yield* readReconciliationFingerprints(sql, accountId) : undefined
            const openingCash = openingCashFromFingerprints(initialFp)
            const mutatedSettlements = yield* prepareCashSettlementsTracked(
              sql,
              snapshot,
              config.tigerBeetle,
              initialFp,
            )
            const mutatedCoinFees = yield* prepareObservedCoinFeesTracked(
              sql,
              snapshot,
              config.tigerBeetle,
              mutatedSettlements ? undefined : initialFp,
            )
            const activeFpBeforeFees = mutatedSettlements || mutatedCoinFees ? undefined : initialFp
            const mutatedFeeActivities = yield* prepareFeeActivitiesTracked(
              sql,
              accountId,
              snapshot.fees,
              config.tigerBeetle,
              { openingCash, fingerprints: activeFpBeforeFees },
            )
            const activeFpBeforeCashFees =
              mutatedSettlements || mutatedCoinFees || mutatedFeeActivities ? undefined : initialFp
            const mutatedCashFees = yield* prepareObservedCashFeesTracked(sql, snapshot, config.tigerBeetle, {
              openingCash,
              fingerprints: activeFpBeforeCashFees,
              useDirectCashDeltaQuery: true,
            })
            return mutatedSettlements || mutatedCoinFees || mutatedFeeActivities || mutatedCashFees
              ? undefined
              : initialFp
          }),
        )
        return { _tag: 'Prepared', snapshot, inline, fingerprints: reusedFingerprints }
      })
      const finalizePreparation = (prepared: Phase): Effect.Effect<Phase, ReconciliationStoreError> | undefined =>
        prepared._tag === 'Prepared' && prepared.inline
          ? Effect.gen(function* () {
              // This added read belongs to finalization: a failed query must not erase prepared broker facts.
              if (yield* hasPendingPosting(accountId)) return prepared
              const persisted = yield* reconcileTransaction(prepared.snapshot, 'verify-only', prepared.fingerprints)
              return { _tag: 'Completed', snapshot: prepared.snapshot, persisted }
            })
          : undefined
      const runPreparation = (allowRetry: boolean): Effect.Effect<Phase, E | ReconciliationStoreError, R> =>
        Effect.suspend(() => {
          let preparationEntered = false
          const enteredPreparation = Effect.suspend(() => {
            preparationEntered = true
            return preparation
          })
          return writerFence.transaction(enteredPreparation, finalizePreparation).pipe(
            Effect.matchCauseEffect({
              onSuccess: Effect.succeed,
              onFailure: (cause) => {
                const preEffectBusy = isPreEffectPreparationBusy(cause, preparationEntered)
                // Retry once after a clean rollback before preparation entered, outside any transaction or pool reservation.
                if (allowRetry && preEffectBusy) {
                  return Effect.sleep(preparationContentionRetryDelayMs).pipe(
                    withObservedStage('bayn.reconciliation.preparation-contention-backoff', {
                      dependency: 'postgresql',
                    }),
                    Effect.andThen(runPreparation(false)),
                  )
                }
                return Effect.failCause(
                  Cause.map(
                    cause,
                    (error: E | ReconciliationStoreError | WriterFenceError): E | ReconciliationStoreError =>
                      error instanceof WriterFenceError
                        ? storeError(
                            'reconcile',
                            preEffectBusy ? 'preparation-contention' : 'query',
                            'Reconciliation preparation transaction failed',
                            error,
                          )
                        : error,
                  ),
                )
              },
            }),
          )
        })
      const phase = yield* runPreparation(true)
      const persisted =
        phase._tag === 'Completed'
          ? phase.persisted
          : yield* runStore('reconcile', writerFence.transaction(reconcileTransaction(phase.snapshot)))
      // Commit the posts and acknowledgements first. A wait must not publish an exact cut or roll back the ledger evidence.
      if ('pendingCashFeeCount' in persisted)
        return yield* cashFeesPending(
          `Awaiting account cash settlement of ${persisted.pendingCashFeeCount} posted fees`,
        )
      return { snapshot: phase.snapshot, persisted }
    })

  const retainCashReporting = (snapshot: Parameters<typeof retainAccountCashReporting>[1]) =>
    runStore('reconcile', writerFence.transaction(retainAccountCashReporting(sql, snapshot)))

  return {
    bindings: (accountId: string) => runStore('bindings', readIntentBindings(sql, accountId)),
    reconcile,
    retainCashReporting,
  }
}
