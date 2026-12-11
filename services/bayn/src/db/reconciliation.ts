import { isStopProtection, isEquityShortProtection } from '../execution/contracts'
import { PgClient } from '@effect/sql-pg'
import { databaseUtcInstant, postgresWallClock, type DatabaseClock } from './clock'
import { brokerActivitySourceContentIsConsistent } from './broker-activity-conflicts'
import { Data, Effect, Option, Result, Schema } from 'effect'
import {
  CryptoFeeTierSchema,
  cryptoTakerFeeBps,
  effectiveCryptoFeeTier,
  type CryptoTakerFeeBps,
} from '../broker/crypto-fees'

import type { AccountingTransaction } from '../accounting/schema'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import type { RuntimeConfig } from '../config/model'
import { WriterFenceError, type WriterFenceService } from '../execution/writer-fence'
import type { JournalService } from '../ledger'
import {
  Authority,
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
  type ReconciliationAlgebraFailure,
} from '../reconciliation/algebra'

import { retainAccountCashReporting, readOpeningCash } from './account-baseline'
import { firstSessionEquityQuery, peakEquityQuery } from './risk-valuation-query'
import { postCashSettlements, prepareCashSettlements, type CashSettlementAccounting } from './cash-settlements'
import type { CashReportingQuantum } from '../broker/alpaca/cash-reporting'
import { prepareFeeActivities, postBrokerFeePlans, type BrokerFeeAccounting } from './broker-fees'
import { cashAccrualReportingOffsetMicros, prepareObservedCoinFees, prepareObservedCashFees } from './fee-accruals'
import type { FeeAccrual } from '../accounting/fee-accrual'
import type { FeeActivity } from '../broker/alpaca/model'
import { compareText, type Observed } from '../simulation-reconciliation/broker-reconciler-model'
import type { BrokerStateVersion } from '../execution/broker-state-cache'
import { withObservedStage } from '../telemetry'
import { readIntentBindings } from './intent-bindings'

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

export const readAccountingHistory = (
  sql: PgClient.PgClient,
  accountId: string,
  observedFills: readonly Fill[],
  verify: AccountingHistoryVerifier,
) =>
  runStore(
    'reconcile',
    Effect.gen(function* () {
      const rows = yield* sql<Record<string, unknown>>`
      WITH inventory_debits AS MATERIALIZED (
        SELECT account_id, symbol, sum(quantity_atoms) AS quantity_atoms,
          sum(cost_basis_micros) AS cost_basis_micros, effective_at
        FROM broker_inventory_debits
        WHERE account_id = ${accountId} AND posted
        GROUP BY account_id, symbol, effective_at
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
          jsonb_strip_nulls(jsonb_build_object(
            'schemaVersion', historical_fill.schema_version,
            'accountId', historical_fill.account_id,
            'fillId', historical_fill.fill_id,
            'brokerOrderId', historical_fill.broker_order_id,
            'clientOrderId', historical_fill.client_order_id,
            'intentId', historical_fill.intent_id,
            'symbol', historical_fill.symbol,
            'side', historical_fill.side,
            'quantityAtoms', historical_fill.quantity_atoms::text,
            'priceAtoms', historical_fill.price_atoms::text,
            'feeMicros', historical_fill.fee_micros::text,
            'occurredAt', to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )) AS fill,
          (COALESCE(sum(transaction.quantity_delta_atoms) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.quantity_atoms, 0))::text AS prior_quantity_atoms,
          (COALESCE(sum(transaction.cost_basis_delta_micros) OVER (
            PARTITION BY transaction.account_id, transaction.symbol
            ORDER BY historical_fill.source_timestamp COLLATE "C", historical_fill.fill_id COLLATE "C"
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) - COALESCE(debits.cost_basis_micros, 0))::text AS prior_cost_micros
        FROM accounting_transactions AS transaction
        JOIN fills AS historical_fill ON historical_fill.event_id = transaction.broker_event_id
        JOIN broker_events AS event ON event.event_id = transaction.broker_event_id
        LEFT JOIN LATERAL (
          SELECT sum(fee.quantity_atoms) AS quantity_atoms, sum(fee.cost_basis_micros) AS cost_basis_micros
          FROM inventory_debits AS fee
          WHERE fee.account_id = transaction.account_id AND fee.symbol = transaction.symbol
            AND fee.effective_at <= transaction.occurred_at
        ) AS debits ON true
        WHERE transaction.account_id = ${accountId}
      )
      SELECT * FROM ranked ORDER BY occurred_at, transaction_id COLLATE "C"
  `.pipe(Effect.flatMap(decodeAccountingHistoryRows))
      const observed = new Map(observedFills.map((fill) => [fill.fillId, fill]))
      return yield* fromDecision(
        'reconcile',
        verify(
          rows.map((row) => ({
            transaction: accountingTransactionFromRow(row),
            fill: observed.get(row.fill.fillId) ?? row.fill,
            prior: { quantityAtoms: row.prior_quantity_atoms, costMicros: row.prior_cost_micros },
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
      AND NOT EXISTS (SELECT 1 FROM broker_fee_accounting WHERE account_id = ${accountId} AND posted_at IS NULL)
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
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.entry-ablation-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.entry-ablation-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.repeated-momentum-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.repeated-momentum-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v1'
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' = 'bayn.intraday-alpha-policy.v1'
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46'))
            OR (d.document #>> '{strategyDecision,schemaVersion}' IN ('bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3')
              AND d.document #>> '{strategyDecision,policy,schemaVersion}' IN ('bayn.intraday-alpha-policy.v2', 'bayn.intraday-alpha-policy.v3')
              AND d.document #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v33', 'bayn.jev.protocol.v34', 'bayn.jev.protocol.v35', 'bayn.jev.protocol.v36', 'bayn.jev.protocol.v37', 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46'))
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

  const readAccountingPhase = (
    snapshot: BrokerSnapshot,
    feeAccounting: BrokerFeeAccounting,
    cashSettlements: CashSettlementAccounting,
  ): Effect.Effect<AccountingReadPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        const accruals = feeAccounting.accruals
        const intentRows = yield* sql<Record<string, unknown>>`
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
          LEFT JOIN LATERAL (
 SELECT (array_agg(operation ORDER BY CASE operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, sequence DESC))[1] AS operation,
 (array_agg(event_type ORDER BY CASE operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, sequence DESC))[1] AS event_type,
 (array_agg(occurred_at ORDER BY CASE operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, sequence DESC))[1] AS occurred_at,
 (array_agg(broker_order_id ORDER BY CASE operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC, sequence DESC) FILTER (WHERE broker_order_id IS NOT NULL))[1] AS broker_order_id,
 (array_agg(request_hash ORDER BY sequence DESC) FILTER (WHERE operation = 'SUBMIT'))[1] AS request_hash,
 (array_agg(request_body ORDER BY sequence DESC) FILTER (WHERE event_type = 'SUBMIT_STARTED'))[1] AS request_body
 FROM mutation_events WHERE intent_id=intent.intent_id
 ) AS events ON true
 WHERE intent.account_id = ${accountId}
          ORDER BY intent.client_order_id COLLATE "C"
        `.pipe(Effect.flatMap(decodeIntents))
        const projected = yield* fromDecision('reconcile', projectIntentExpectations(intentRows))
        const children = yield* Schema.decodeUnknownEffect(
          Schema.Array(ProtectionChildRow),
          strictParseOptions,
        )(
          yield* sql`
          SELECT DISTINCT ON (o.broker_order_id)
            o.intent_id, o.broker_order_id, o.client_order_id, o.parent_broker_order_id, o.symbol,
            o.quantity_atoms::text, o.order_type, i.protection
          FROM orders o JOIN intents i ON i.intent_id = o.intent_id JOIN broker_events e ON e.event_id = o.event_id
          WHERE o.account_id = ${accountId} AND o.parent_broker_order_id IS NOT NULL
          ORDER BY o.broker_order_id, e.source_sequence DESC
        `,
        )
        const childExpectations = yield* Effect.forEach(children, (child) =>
          Effect.gen(function* () {
            const terms = child.protection
            if (isStopProtection(terms))
              return yield* storeError(
                'reconcile',
                'invariant',
                'a standalone stop cannot own broker-generated children',
              )
            return {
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
              ...(child.order_type === OrderType.StopLimit ? { submittedStopPriceMicros: terms.stopPriceMicros } : {}),
              state: IntentState.Acknowledged,
              expectsBrokerOrder: true,
            }
          }),
        )
        const intents: readonly IntentExpectation[] = [...projected.intents, ...childExpectations]
        const unknownMutationCount = projected.unknownMutationCount

        const prepared = yield* readAccountingHistory(sql, accountId, snapshot.fills, verifyAccountingHistory).pipe(
          withObservedStage('bayn.reconciliation.accounting-history'),
        )
        const transactions = prepared.map(({ transaction }) => transaction)
        const receiptRows = yield* sql<Record<string, unknown>>`
          SELECT
            schema_version, receipt_id, intent_id, broker_event_id,
            tigerbeetle_cluster_id::text AS tigerbeetle_cluster_id,
            tigerbeetle_ledger::integer AS tigerbeetle_ledger,
            ARRAY(
              SELECT item.value::text FROM unnest(account_ids) AS item(value) ORDER BY item.value
            ) AS account_ids,
            ARRAY(
              SELECT item.value::text FROM unnest(transfer_ids) AS item(value) ORDER BY item.value
            ) AS transfer_ids,
            debit_micros::text AS debit_micros, credit_micros::text AS credit_micros,
            content_hash, recorded_at
          FROM accounting_receipts
          WHERE broker_event_id IN (SELECT broker_event_id FROM accounting_transactions WHERE account_id = ${accountId})
          ORDER BY broker_event_id COLLATE "C"
        `.pipe(
          Effect.flatMap(decodeReceipts),
          withObservedStage('bayn.reconciliation.accounting-receipt-read', { dependency: 'postgresql' }),
        )
        const receipts = yield* Effect.forEach(receiptRows, (row) =>
          decodeAccountingReceipt(accountingReceiptFromRow(row)),
        )
        const { exactReceipts, plans } = yield* Effect.suspend(() =>
          fromDecision('reconcile', verifyAccountingReceipts(prepared, receipts)),
        ).pipe(withObservedStage('bayn.reconciliation.accounting-receipt-verify'))
        const ledgerExact = yield* journal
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

        return {
          intents,
          unknownMutationCount,
          transactions,
          receipts,
          exactReceipts,
          ledgerExact,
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
  ): Effect.Effect<ComparisonReadPhase, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const durableFillRows = yield* sql<Record<string, unknown>>`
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
        `.pipe(Effect.flatMap(decodeDurableFills))
        const durableFills = durableFillRows.map((row) => ({
          fillId: row.fill_id,
          brokerOrderId: row.broker_order_id,
          accounted:
            row.transaction_id !== null &&
            row.receipt_id !== null &&
            accounting.exactReceipts.get(row.broker_event_id) === true,
        }))

        const projectedPositionRows = yield* sql<Record<string, unknown>>`
          SELECT symbol, sum(quantity_atoms)::text AS quantity_atoms, sum(cost_basis_micros)::text AS cost_basis_micros
          FROM (
            SELECT symbol, quantity_delta_atoms AS quantity_atoms, cost_basis_delta_micros AS cost_basis_micros
            FROM accounting_transactions WHERE account_id = ${accountId}
            UNION ALL
            SELECT symbol, -quantity_atoms, -cost_basis_micros
            FROM broker_inventory_debits WHERE account_id = ${accountId} AND posted
          ) AS inventory
          GROUP BY symbol HAVING sum(quantity_atoms) <> 0 ORDER BY symbol COLLATE "C"
        `.pipe(Effect.flatMap(decodeProjectedPositions))
        const projectedPositions = projectedPositionRows.map((row) => ({
          symbol: row.symbol,
          quantityAtoms: row.quantity_atoms,
          costBasisMicros: row.cost_basis_micros,
        }))

        const openingCash = yield* readOpeningCash(sql, accountId)
        return yield* fromDecision(
          'reconcile',
          compareOpeningCash({
            accountId,
            openingCash,
            transactions: accounting.transactions,
            fillExecutionTimes: new Map(durableFillRows.map((row) => [row.broker_event_id, row.source_timestamp])),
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
  ): Effect.Effect<Reconciliation, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const { account, accountEventId, positionSnapshotId, reconciledAt } = snapshot
        const { accountId } = account
        const [previous] = yield* sql<Record<string, unknown>>`
          SELECT discrepancies
          FROM reconciliations
          WHERE account_id = ${accountId}
          ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC
          LIMIT 1
        `.pipe(Effect.flatMap(decodePreviousReconciliation))
        const reconciliation = yield* fromDecision(
          'reconcile',
          decideReconciliation({
            accountId,
            comparison,
            previous: previous?.discrepancies ?? [],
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
  ): Effect.Effect<ReconciliationWriteResult, ReconciliationStoreError> =>
    runStore(
      'reconcile',
      Effect.gen(function* () {
        const accountId = snapshot.account.accountId
        // Inline verification retains the account lock acquired before preparation on this same transaction.
        if (mode === 'post') yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ALPACA:${accountId}`}, 0))`
        const cashSettlements = yield* postCashSettlements(sql, journal, accountId, config.tigerBeetle, mode).pipe(
          withObservedStage('bayn.reconciliation.cash-settlement'),
        )
        const feeAccounting = yield* postBrokerFeePlans(sql, journal, accountId, config.tigerBeetle, mode).pipe(
          withObservedStage('bayn.reconciliation.fee-posting'),
        )
        const accounting = yield* readAccountingPhase(snapshot, feeAccounting, cashSettlements).pipe(
          withObservedStage('bayn.reconciliation.accounting-verify'),
        )
        const { accountingHash, comparison } = yield* readComparisonPhase(accountId, snapshot, accounting).pipe(
          withObservedStage('bayn.reconciliation.compare'),
        )
        const reconciliation = yield* writeReconciliationPhase(snapshot, comparison).pipe(
          withObservedStage('bayn.reconciliation.record', { dependency: 'postgresql' }),
        )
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
  ): Effect.Effect<ReconciledBrokerSnapshot, E | ReconciliationStoreError, R> =>
    Effect.gen(function* () {
      yield* requireAutocommit
      type Phase =
        | { readonly _tag: 'Prepared'; readonly snapshot: BrokerSnapshot; readonly inline: boolean }
        | { readonly _tag: 'Completed'; readonly result: ReconciledBrokerSnapshot }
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
        yield* runStore(
          'reconcile',
          Effect.gen(function* () {
            yield* retainAccountCashReporting(sql, snapshot)
            yield* verifyPositionSource(sql, snapshot)
            yield* prepareCashSettlements(sql, snapshot, config.tigerBeetle)
            yield* prepareObservedCoinFees(sql, snapshot, config.tigerBeetle)
            yield* prepareFeeActivities(sql, accountId, snapshot.fees, config.tigerBeetle)
            yield* prepareObservedCashFees(sql, snapshot, config.tigerBeetle)
          }),
        )
        const inline = !recoveryRequired && !ledgerPostingRequired
        return { _tag: 'Prepared', snapshot, inline }
      })
      const phase = yield* writerFence
        .transaction(preparation, (prepared): Effect.Effect<Phase, ReconciliationStoreError> | undefined =>
          prepared._tag === 'Prepared' && prepared.inline
            ? Effect.gen(function* () {
                // This added read belongs to finalization: a failed query must not erase prepared broker facts.
                if (yield* hasPendingPosting(accountId)) return prepared
                const persisted = yield* reconcileTransaction(prepared.snapshot, 'verify-only')
                return { _tag: 'Completed', result: { snapshot: prepared.snapshot, persisted } }
              })
            : undefined,
        )
        .pipe(
          Effect.mapError((cause) =>
            cause instanceof WriterFenceError
              ? storeError(
                  'reconcile',
                  cause.failure === 'busy' ? 'preparation-contention' : 'query',
                  'Reconciliation preparation transaction failed',
                  cause,
                )
              : cause,
          ),
        )
      if (phase._tag === 'Completed') return phase.result
      const persisted = yield* runStore('reconcile', writerFence.transaction(reconcileTransaction(phase.snapshot)))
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
