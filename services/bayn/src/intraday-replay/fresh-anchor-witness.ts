import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { databaseUtcInstant } from '../db/clock'
import { operationalError, type OperationalError } from '../errors'
import type { JevEntryTarget } from '../jev/decision'
import type { IntradayBar } from '../market-data/intraday/model'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcDatabaseInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
  type IsoDate,
} from '../schemas'
import {
  evaluateReplayFreshAnchor,
  extractJevEntryDefiningBar,
  FreshAnchorWitnessClosureFactSchema,
  FreshAnchorWitnessFillFactSchema,
  FreshAnchorWitnessOrderFactSchema,
  FreshAnchorWitnessProtectionCancelFactSchema,
  FreshAnchorWitnessProtectionSchema,
  FreshAnchorWitnessReconciliationFactSchema,
  isReplayFreshAnchorGateActive,
  resolveFreshAnchorStopWitnessFromFacts,
  type FreshAnchorWitnessClosureFact,
  type FreshAnchorWitnessFillFact,
  type FreshAnchorWitnessOrderFact,
  type FreshAnchorWitnessProtectionCancelFact,
  type FreshAnchorWitnessQueryFacts,
  type FreshAnchorWitnessReconciliationFact,
  type ReplayFreshAnchorControl,
  type ReplayFreshAnchorEvaluation,
} from '../target-planner/fresh-anchor-control'

export const replayFreshAnchorEvidenceSchemaVersion = 'bayn.replay-fresh-anchor-evidence.v1' as const

export const ReplayFreshAnchorReconciliationReportRowSchema = Schema.Struct({
  reconciliationId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  expectedHash: Sha256Schema,
  observedHash: Sha256Schema,
  contentHash: Sha256Schema,
  status: Schema.Literals(['EXACT', 'DISCREPANCY']),
  discrepancyCount: NonNegativeIntegerSchema,
  reconciledAt: UtcDatabaseInstantSchema,
  positionSnapshotId: Schema.NullOr(Sha256Schema),
  positionSnapshotObservedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  positionCount: Schema.NullOr(NonNegativeIntegerSchema),
  openPositionRowCount: NonNegativeIntegerSchema,
  positions: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      quantityAtoms: SignedMicrosSchema,
    }),
  ),
})
export type ReplayFreshAnchorReconciliationReportRow = typeof ReplayFreshAnchorReconciliationReportRowSchema.Type

export const ReplayFreshAnchorEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(replayFreshAnchorEvidenceSchemaVersion),
  accountId: StrictNonEmptyStringSchema,
  fills: Schema.Array(FreshAnchorWitnessFillFactSchema),
  orders: Schema.Array(FreshAnchorWitnessOrderFactSchema),
  protectionCancels: Schema.Array(FreshAnchorWitnessProtectionCancelFactSchema),
  reconciliations: Schema.Array(ReplayFreshAnchorReconciliationReportRowSchema),
})
export type ReplayFreshAnchorEvidence = typeof ReplayFreshAnchorEvidenceSchema.Type

const witnessError = (message: string, cause?: unknown): OperationalError =>
  operationalError({
    component: 'strategy',
    operation: 'replay-fresh-anchor-witness',
    message,
    cause,
  })

const FillSqlRowSchema = Schema.Struct({
  eventId: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: Schema.Literals(['BUY', 'SELL']),
  brokerOrderId: StrictNonEmptyStringSchema,
  clientOrderId: StrictNonEmptyStringSchema,
  intentId: Schema.NullOr(Sha256Schema),
  cycleId: Schema.NullOr(Sha256Schema),
  cycleSessionDate: Schema.NullOr(IsoDateSchema),
  intentQuantityAtoms: Schema.NullOr(UnsignedMicrosSchema),
  intentSide: Schema.NullOr(Schema.Literals(['BUY', 'SELL'])),
  intentClientOrderId: Schema.NullOr(StrictNonEmptyStringSchema),
  intentLimitPriceMicros: Schema.NullOr(UnsignedMicrosSchema),
  intentProtection: Schema.NullOr(Schema.Unknown),
  quantityAtoms: UnsignedMicrosSchema,
  priceAtoms: UnsignedMicrosSchema,
  feeMicros: UnsignedMicrosSchema,
  sourceTimestamp: UtcOrderTimestampSchema,
  occurredAt: UtcDatabaseInstantSchema,
  observedAt: UtcDatabaseInstantSchema,
  txTransactionId: Schema.NullOr(Sha256Schema),
  txSchemaVersion: Schema.NullOr(
    Schema.Literals(['bayn.accounting-transaction.v2', 'bayn.equity-short-accounting-transaction.v1']),
  ),
  txBrokerEventId: Schema.NullOr(Sha256Schema),
  txIntentId: Schema.NullOr(Sha256Schema),
  txAccountId: Schema.NullOr(StrictNonEmptyStringSchema),
  txSymbol: Schema.NullOr(SymbolSchema),
  txSide: Schema.NullOr(Schema.Literals(['BUY', 'SELL'])),
  txQuantityAtoms: Schema.NullOr(UnsignedMicrosSchema),
  txPriceAtoms: Schema.NullOr(UnsignedMicrosSchema),
  txFeeMicros: Schema.NullOr(UnsignedMicrosSchema),
  txRealizedPnlMicros: Schema.NullOr(SignedMicrosSchema),
  txQuantityDeltaAtoms: Schema.NullOr(SignedMicrosSchema),
  txOccurredAt: Schema.NullOr(UtcDatabaseInstantSchema),
  receiptId: Schema.NullOr(Sha256Schema),
  receiptBrokerEventId: Schema.NullOr(Sha256Schema),
  receiptIntentId: Schema.NullOr(Sha256Schema),
  receiptDebitMicros: Schema.NullOr(UnsignedMicrosSchema),
  receiptCreditMicros: Schema.NullOr(UnsignedMicrosSchema),
  receiptRecordedAt: Schema.NullOr(UtcDatabaseInstantSchema),
})

const decodeFillSqlRows = Schema.decodeUnknownEffect(Schema.Array(FillSqlRowSchema), strictParseOptions)
const decodeOrderRows = Schema.decodeUnknownEffect(Schema.Array(FreshAnchorWitnessOrderFactSchema), strictParseOptions)
const decodeClosureRows = Schema.decodeUnknownEffect(
  Schema.Array(FreshAnchorWitnessClosureFactSchema),
  strictParseOptions,
)
const decodeProtectionCancelRows = Schema.decodeUnknownEffect(
  Schema.Array(FreshAnchorWitnessProtectionCancelFactSchema),
  strictParseOptions,
)
const decodeReconciliationRows = Schema.decodeUnknownEffect(
  Schema.Array(FreshAnchorWitnessReconciliationFactSchema),
  strictParseOptions,
)
const decodeReportReconciliationRows = Schema.decodeUnknownEffect(
  Schema.Array(ReplayFreshAnchorReconciliationReportRowSchema),
  strictParseOptions,
)
const decodeProtectionProjection = Schema.decodeUnknownResult(FreshAnchorWitnessProtectionSchema)

const toFillFact = (row: typeof FillSqlRowSchema.Type): Result.Result<FreshAnchorWitnessFillFact, OperationalError> => {
  let intentProtection: FreshAnchorWitnessFillFact['intentProtection'] = null
  if (row.intentProtection !== null) {
    const projected = decodeProtectionProjection(row.intentProtection)
    if (Result.isFailure(projected)) {
      return Result.fail(
        witnessError(
          `Intent protection on fill ${row.eventId} does not match native protection contract`,
          projected.failure,
        ),
      )
    }
    intentProtection = projected.success
  }
  const accountingTransaction: FreshAnchorWitnessFillFact['accountingTransaction'] =
    row.txTransactionId === null
      ? null
      : row.txSchemaVersion === null ||
          row.txBrokerEventId === null ||
          row.txAccountId === null ||
          row.txSymbol === null ||
          row.txSide === null ||
          row.txQuantityAtoms === null ||
          row.txPriceAtoms === null ||
          row.txFeeMicros === null ||
          row.txRealizedPnlMicros === null ||
          row.txQuantityDeltaAtoms === null ||
          row.txOccurredAt === null
        ? null
        : {
            transactionId: row.txTransactionId,
            schemaVersion: row.txSchemaVersion,
            brokerEventId: row.txBrokerEventId,
            intentId: row.txIntentId,
            accountId: row.txAccountId,
            symbol: row.txSymbol,
            side: row.txSide,
            quantityAtoms: row.txQuantityAtoms,
            priceAtoms: row.txPriceAtoms,
            feeMicros: row.txFeeMicros,
            realizedPnlMicros: row.txRealizedPnlMicros,
            quantityDeltaAtoms: row.txQuantityDeltaAtoms,
            occurredAt: row.txOccurredAt,
          }
  const accountingReceipt: FreshAnchorWitnessFillFact['accountingReceipt'] =
    row.receiptId === null
      ? null
      : row.receiptBrokerEventId === null ||
          row.receiptDebitMicros === null ||
          row.receiptCreditMicros === null ||
          row.receiptRecordedAt === null
        ? null
        : {
            receiptId: row.receiptId,
            brokerEventId: row.receiptBrokerEventId,
            intentId: row.receiptIntentId,
            debitMicros: row.receiptDebitMicros,
            creditMicros: row.receiptCreditMicros,
            recordedAt: row.receiptRecordedAt,
          }
  return Result.succeed({
    eventId: row.eventId,
    accountId: row.accountId,
    symbol: row.symbol,
    side: row.side,
    brokerOrderId: row.brokerOrderId,
    clientOrderId: row.clientOrderId,
    intentId: row.intentId,
    cycleId: row.cycleId,
    cycleSessionDate: row.cycleSessionDate,
    intentQuantityAtoms: row.intentQuantityAtoms,
    intentSide: row.intentSide,
    intentClientOrderId: row.intentClientOrderId,
    intentLimitPriceMicros: row.intentLimitPriceMicros,
    intentProtection,
    quantityAtoms: row.quantityAtoms,
    priceAtoms: row.priceAtoms,
    feeMicros: row.feeMicros,
    sourceTimestamp: row.sourceTimestamp,
    occurredAt: row.occurredAt,
    observedAt: row.observedAt,
    accountingTransaction,
    accountingReceipt,
  })
}

const queryFillFacts = (
  sql: PgClient.PgClient,
  accountId: string,
  symbol?: string,
): Effect.Effect<readonly FreshAnchorWitnessFillFact[], OperationalError> =>
  sql<Record<string, unknown>>`
    SELECT
      f.event_id AS "eventId",
      f.account_id AS "accountId",
      f.symbol,
      f.side,
      f.broker_order_id AS "brokerOrderId",
      f.client_order_id AS "clientOrderId",
      f.intent_id AS "intentId",
      i.cycle_id AS "cycleId",
      c.execution_session_date::text AS "cycleSessionDate",
      i.quantity_atoms::text AS "intentQuantityAtoms",
      i.side AS "intentSide",
      i.client_order_id AS "intentClientOrderId",
      i.limit_price_micros::text AS "intentLimitPriceMicros",
      i.protection AS "intentProtection",
      f.quantity_atoms::text AS "quantityAtoms",
      f.price_atoms::text AS "priceAtoms",
      f.fee_micros::text AS "feeMicros",
      f.source_timestamp AS "sourceTimestamp",
      ${databaseUtcInstant(sql, sql`be.occurred_at`)} AS "occurredAt",
      ${databaseUtcInstant(sql, sql`be.observed_at`)} AS "observedAt",
      t.transaction_id AS "txTransactionId",
      t.schema_version AS "txSchemaVersion",
      t.broker_event_id AS "txBrokerEventId",
      t.intent_id AS "txIntentId",
      t.account_id AS "txAccountId",
      t.symbol AS "txSymbol",
      t.side AS "txSide",
      t.quantity_atoms::text AS "txQuantityAtoms",
      t.price_atoms::text AS "txPriceAtoms",
      t.fee_micros::text AS "txFeeMicros",
      t.realized_pnl_micros::text AS "txRealizedPnlMicros",
      t.quantity_delta_atoms::text AS "txQuantityDeltaAtoms",
      CASE WHEN t.occurred_at IS NULL THEN NULL ELSE ${databaseUtcInstant(sql, sql`t.occurred_at`)} END AS "txOccurredAt",
      r.receipt_id AS "receiptId",
      r.broker_event_id AS "receiptBrokerEventId",
      r.intent_id AS "receiptIntentId",
      r.debit_micros::text AS "receiptDebitMicros",
      r.credit_micros::text AS "receiptCreditMicros",
      CASE WHEN r.recorded_at IS NULL THEN NULL ELSE ${databaseUtcInstant(sql, sql`r.recorded_at`)} END AS "receiptRecordedAt"
    FROM fills AS f
    JOIN broker_events AS be ON be.event_id = f.event_id AND be.account_id = f.account_id
    LEFT JOIN intents AS i ON i.intent_id = f.intent_id AND i.account_id = f.account_id
    LEFT JOIN autonomous_cycles AS c ON c.cycle_id = i.cycle_id AND c.account_id = f.account_id
    LEFT JOIN accounting_transactions AS t ON t.broker_event_id = f.event_id
    LEFT JOIN accounting_receipts AS r ON r.broker_event_id = f.event_id
    WHERE f.account_id = ${accountId}
      AND (${symbol ?? null}::text IS NULL OR f.symbol = ${symbol ?? null})
    ORDER BY f.source_timestamp COLLATE "C" ASC, f.event_id COLLATE "C" ASC
  `.pipe(
    Effect.flatMap(decodeFillSqlRows),
    Effect.mapError((cause) => witnessError('Failed to decode durable fill evidence for fresh-anchor witness', cause)),
    Effect.flatMap((rows) => Effect.forEach(rows, (row) => Effect.fromResult(toFillFact(row)))),
  )

const queryOrderFacts = (
  sql: PgClient.PgClient,
  accountId: string,
  symbol?: string,
): Effect.Effect<readonly FreshAnchorWitnessOrderFact[], OperationalError> =>
  sql<Record<string, unknown>>`
    SELECT
      o.event_id AS "eventId",
      o.account_id AS "accountId",
      o.broker_order_id AS "brokerOrderId",
      o.client_order_id AS "clientOrderId",
      o.parent_broker_order_id AS "parentBrokerOrderId",
      o.intent_id AS "intentId",
      o.symbol,
      o.side,
      o.order_type AS "orderType",
      o.time_in_force AS "timeInForce",
      o.quantity_atoms::text AS "quantityAtoms",
      o.filled_quantity_atoms::text AS "filledQuantityAtoms",
      o.limit_price_micros::text AS "limitPriceMicros",
      o.stop_price_micros::text AS "stopPriceMicros",
      ${databaseUtcInstant(sql, sql`e.occurred_at`)} AS "occurredAt",
      ${databaseUtcInstant(sql, sql`e.observed_at`)} AS "observedAt"
    FROM orders AS o
    JOIN broker_events AS e ON e.event_id = o.event_id AND e.account_id = o.account_id
    WHERE o.account_id = ${accountId}
      AND (${symbol ?? null}::text IS NULL OR o.symbol = ${symbol ?? null})
    ORDER BY e.observed_at ASC, o.event_id COLLATE "C" ASC
  `.pipe(
    Effect.flatMap(decodeOrderRows),
    Effect.mapError((cause) => witnessError('Failed to decode durable order evidence for fresh-anchor witness', cause)),
  )

const queryClosureFacts = (
  sql: PgClient.PgClient,
  accountId: string,
  sessionDate: IsoDate,
): Effect.Effect<readonly FreshAnchorWitnessClosureFact[], OperationalError> =>
  sql<Record<string, unknown>>`
    SELECT
      source.cycle_id AS "cycleId",
      source.document #>> '{document,contentHash}' AS "decisionHash",
      COALESCE(source.document #> '{document,orderedIntentIds}', '[]'::jsonb) AS "orderedIntentIds",
      source.document #>> '{document,strategyDecision,schemaVersion}' AS "strategySchemaVersion",
      source.document #>> '{document,strategyDecision,reason}' AS "exitReason"
    FROM (
      SELECT closure.cycle_id, closure.document
      FROM autonomous_cycle_paper_closures AS closure
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = closure.cycle_id
      WHERE cycle.account_id = ${accountId}
        AND cycle.execution_session_date = ${sessionDate}::date
      UNION ALL
      SELECT replan.cycle_id, replan.document
      FROM autonomous_cycle_paper_close_replans AS replan
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = replan.cycle_id
      WHERE cycle.account_id = ${accountId}
        AND cycle.execution_session_date = ${sessionDate}::date
    ) AS source
    ORDER BY source.cycle_id COLLATE "C" ASC, (source.document #>> '{document,contentHash}') COLLATE "C" ASC
  `.pipe(
    Effect.flatMap(decodeClosureRows),
    Effect.mapError((cause) =>
      witnessError('Failed to decode durable closing decision evidence for fresh-anchor witness', cause),
    ),
  )

const queryProtectionCancelFacts = (
  sql: PgClient.PgClient,
  accountId: string,
  symbol?: string,
): Effect.Effect<readonly FreshAnchorWitnessProtectionCancelFact[], OperationalError> =>
  sql<Record<string, unknown>>`
    SELECT
      i.cycle_id AS "cycleId",
      c.account_id AS "accountId",
      i.symbol,
      c.intent_id AS "intentId",
      c.reanchor,
      ${databaseUtcInstant(sql, sql`c.requested_at`)} AS "requestedAt",
      c.exit_target ->> 'reason' AS "exitTargetReason"
    FROM native_protection_cancel_commands AS c
    JOIN intents AS i ON i.intent_id = c.intent_id AND i.account_id = c.account_id
    WHERE c.account_id = ${accountId}
      AND (${symbol ?? null}::text IS NULL OR i.symbol = ${symbol ?? null})
    ORDER BY c.requested_at ASC, c.intent_id COLLATE "C" ASC, c.broker_order_id COLLATE "C" ASC
  `.pipe(
    Effect.flatMap(decodeProtectionCancelRows),
    Effect.mapError((cause) =>
      witnessError('Failed to decode durable protection cancel evidence for fresh-anchor witness', cause),
    ),
  )

const queryReconciliationFacts = (
  sql: PgClient.PgClient,
  accountId: string,
  symbol: string,
  sessionDate: IsoDate,
): Effect.Effect<readonly FreshAnchorWitnessReconciliationFact[], OperationalError> =>
  sql<Record<string, unknown>>`
    SELECT
      r.reconciliation_id AS "reconciliationId",
      r.account_id AS "accountId",
      r.expected_hash AS "expectedHash",
      r.observed_hash AS "observedHash",
      r.content_hash AS "contentHash",
      r.status,
      jsonb_array_length(r.discrepancies)::int AS "discrepancyCount",
      ${databaseUtcInstant(sql, sql`r.reconciled_at`)} AS "reconciledAt",
      r.position_snapshot_id AS "positionSnapshotId",
      CASE WHEN ps.observed_at IS NULL THEN NULL ELSE ${databaseUtcInstant(sql, sql`ps.observed_at`)} END AS "positionSnapshotObservedAt",
      ps.position_count AS "positionCount",
      COALESCE((
        SELECT count(*)::int
        FROM positions AS p
        WHERE p.snapshot_id = r.position_snapshot_id AND p.account_id = r.account_id
      ), 0) AS "openPositionRowCount",
      COALESCE((
        SELECT sum(p.quantity_atoms)::text
        FROM positions AS p
        WHERE p.snapshot_id = r.position_snapshot_id
          AND p.account_id = r.account_id
          AND p.symbol = ${symbol}
      ), '0') AS "symbolQuantityAtoms"
    FROM reconciliations AS r
    LEFT JOIN position_snapshots AS ps
      ON ps.snapshot_id = r.position_snapshot_id AND ps.account_id = r.account_id
    WHERE r.account_id = ${accountId}
      AND (r.reconciled_at AT TIME ZONE 'America/New_York')::date = ${sessionDate}::date
    ORDER BY r.reconciled_at ASC, r.reconciliation_id COLLATE "C" ASC
  `.pipe(
    Effect.flatMap(decodeReconciliationRows),
    Effect.mapError((cause) =>
      witnessError('Failed to decode durable reconciliation evidence for fresh-anchor witness', cause),
    ),
  )

export const readReplayFreshAnchorWitnessFacts = (
  sql: PgClient.PgClient,
  scope: {
    readonly accountId: string
    readonly symbol: string
    readonly sessionDate: IsoDate
    readonly selectionAt: string
  },
): Effect.Effect<FreshAnchorWitnessQueryFacts, OperationalError> =>
  Effect.gen(function* () {
    if (!scope.accountId.startsWith('replay-')) {
      return yield* witnessError('Fresh-anchor witness queries are restricted to synthetic replay accounts')
    }
    const [fills, orders, closures, protectionCancels, reconciliations] = yield* Effect.all([
      queryFillFacts(sql, scope.accountId, scope.symbol),
      queryOrderFacts(sql, scope.accountId, scope.symbol),
      queryClosureFacts(sql, scope.accountId, scope.sessionDate),
      queryProtectionCancelFacts(sql, scope.accountId, scope.symbol),
      queryReconciliationFacts(sql, scope.accountId, scope.symbol, scope.sessionDate),
    ])
    return {
      accountId: scope.accountId,
      symbol: scope.symbol,
      sessionDate: scope.sessionDate,
      selectionAt: scope.selectionAt,
      fills,
      orders,
      closures,
      protectionCancels,
      reconciliations,
    }
  })

export const evaluateReplayFreshAnchorFromPostgres = (
  sql: PgClient.PgClient,
  control: ReplayFreshAnchorControl,
  input: {
    readonly accountId: string
    readonly sessionDate: IsoDate
    readonly decision: JevEntryTarget
    readonly snapshotBars: readonly IntradayBar[]
  },
): Effect.Effect<ReplayFreshAnchorEvaluation, OperationalError> =>
  Effect.gen(function* () {
    if (!input.accountId.startsWith('replay-')) {
      return yield* witnessError('Fresh-anchor candidate control is restricted to synthetic replay accounts')
    }
    const definingBar = yield* Effect.fromResult(extractJevEntryDefiningBar(input.decision, input.snapshotBars)).pipe(
      Effect.mapError((message) => witnessError(message)),
    )
    const selectionAt = input.decision.decidedAt
    const gate = isReplayFreshAnchorGateActive(control, input.sessionDate, selectionAt)
    if (!gate.active) {
      return yield* Effect.fromResult(
        evaluateReplayFreshAnchor({
          control,
          sessionDate: input.sessionDate,
          selectionAt,
          definingBar,
          stopWitness: null,
        }),
      ).pipe(Effect.mapError((message) => witnessError(message)))
    }
    const facts = yield* readReplayFreshAnchorWitnessFacts(sql, {
      accountId: input.accountId,
      symbol: definingBar.symbol,
      sessionDate: input.sessionDate,
      selectionAt,
    })
    const stopWitness = yield* Effect.fromResult(resolveFreshAnchorStopWitnessFromFacts(facts)).pipe(
      Effect.mapError((message) => witnessError(message)),
    )
    return yield* Effect.fromResult(
      evaluateReplayFreshAnchor({
        control,
        sessionDate: input.sessionDate,
        selectionAt,
        definingBar,
        stopWitness,
      }),
    ).pipe(Effect.mapError((message) => witnessError(message)))
  })

/** Account-scoped durable evidence emitted on backtest reports only when freshAnchorControl is bound. */
export const readReplayFreshAnchorReportEvidence = (
  sql: PgClient.PgClient,
  accountId: string,
): Effect.Effect<ReplayFreshAnchorEvidence, OperationalError> =>
  Effect.gen(function* () {
    if (!accountId.startsWith('replay-')) {
      return yield* witnessError('Fresh-anchor report evidence is restricted to synthetic replay accounts')
    }
    const [fills, orders, protectionCancels, reconciliations] = yield* Effect.all([
      queryFillFacts(sql, accountId),
      queryOrderFacts(sql, accountId),
      queryProtectionCancelFacts(sql, accountId),
      sql<Record<string, unknown>>`
        SELECT
          r.reconciliation_id AS "reconciliationId",
          r.account_id AS "accountId",
          r.expected_hash AS "expectedHash",
          r.observed_hash AS "observedHash",
          r.content_hash AS "contentHash",
          r.status,
          jsonb_array_length(r.discrepancies)::int AS "discrepancyCount",
          ${databaseUtcInstant(sql, sql`r.reconciled_at`)} AS "reconciledAt",
          r.position_snapshot_id AS "positionSnapshotId",
          CASE WHEN ps.observed_at IS NULL THEN NULL ELSE ${databaseUtcInstant(sql, sql`ps.observed_at`)} END AS "positionSnapshotObservedAt",
          ps.position_count AS "positionCount",
          COALESCE((
            SELECT count(*)::int
            FROM positions AS p
            WHERE p.snapshot_id = r.position_snapshot_id AND p.account_id = r.account_id
          ), 0) AS "openPositionRowCount",
          COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object('symbol', p.symbol, 'quantityAtoms', p.quantity_atoms::text)
              ORDER BY p.symbol COLLATE "C"
            )
            FROM positions AS p
            WHERE p.snapshot_id = r.position_snapshot_id AND p.account_id = r.account_id
          ), '[]'::jsonb) AS positions
        FROM reconciliations AS r
        LEFT JOIN position_snapshots AS ps
          ON ps.snapshot_id = r.position_snapshot_id AND ps.account_id = r.account_id
        WHERE r.account_id = ${accountId}
        ORDER BY r.reconciled_at ASC, r.reconciliation_id COLLATE "C" ASC
      `.pipe(
        Effect.flatMap(decodeReportReconciliationRows),
        Effect.mapError((cause) =>
          witnessError('Failed to decode durable reconciliation report evidence for fresh-anchor witness', cause),
        ),
      ),
    ])
    return {
      schemaVersion: replayFreshAnchorEvidenceSchemaVersion,
      accountId,
      fills,
      orders,
      protectionCancels,
      reconciliations,
    }
  })
