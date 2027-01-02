import { PgClient } from '@effect/sql-pg'
import { equityShortAccountingSchemaVersion } from '../../accounting/schema'
import { Context, Data, Effect, Layer, pipe, Result, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'
import { databaseUtcInstant } from '../../db/clock'
import { createBoundedLruMap } from '../../lru'

import {
  type CycleEconomicsObservation,
  type CycleExecutionFunnelObservation,
  type CycleOperationsProjection,
  type CycleOperationsSnapshot,
  type DurableAuthorityObservation,
  type ReconciliationObservation,
  ForwardPerformanceUnavailableReason,
} from '../observability'
import { CycleState, CycleTerminalReason, ExecutionCalendarObservationMaterialSchema } from '../model'
import { describeEntryAllocation, EntryAllocationFactsSchema } from '../entry-allocation-observation'
import { entryAllocationDocumentColumns, lastEntryAllocationQuery } from './entry-allocation-query'
import { releasedStopQuery } from './released-stop-query'
import { Authority, KillState, NativeProtectionSchema, ReconciliationStatus } from '../../execution/contracts'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
  SignedMicrosSchema,
  SourceRevisionSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  UtcDatabaseInstantSchema,
  strictParseOptions,
} from '../../schemas'

export class CycleObservabilityError extends Data.TaggedError('CycleObservabilityError')<{
  readonly operation: 'read'
  readonly failure: 'decode' | 'invariant' | 'query'
  readonly message: string
  readonly cause?: unknown
}> {}

const ConcurrentHolding = Schema.Struct({
  symbol: StrictNonEmptyStringSchema,
  parentOrderId: Schema.NullOr(StrictNonEmptyStringSchema),
  quantityAtoms: StrictNonEmptyStringSchema,
  protection: NativeProtectionSchema,
})

export interface CycleReadProjection extends CycleOperationsProjection {
  readonly concurrentHoldings?: readonly (typeof ConcurrentHolding.Type)[]
}

export interface CycleObservabilityShape {
  readonly read: (
    qualificationRunId: string,
    accountId?: string,
  ) => Effect.Effect<CycleReadProjection, CycleObservabilityError>
}

export class CycleObservability extends Context.Service<CycleObservability, CycleObservabilityShape>()(
  '@proompteng/bayn/cycle/store/CycleObservability',
) {}

const NullableDate = Schema.NullOr(Schema.Date)
const NullableString = Schema.NullOr(Schema.String)
const NullableSha256 = Schema.NullOr(Sha256Schema)
const NullableInstant = Schema.NullOr(Schema.Date)
const NullableCycleState = Schema.NullOr(Schema.Enum(CycleState))
const NullableTerminalReason = Schema.NullOr(Schema.Enum(CycleTerminalReason))
const NullableSignedMicros = Schema.NullOr(SignedMicrosSchema)
const NullableForwardPerformanceEvidenceStatus = Schema.NullOr(Schema.Literals(['SUFFICIENT', 'INSUFFICIENT_EVIDENCE']))
const NullableForwardPerformanceProfitability = Schema.NullOr(
  Schema.Literals(['PROFITABLE', 'NOT_PROFITABLE', 'UNDETERMINED']),
)
const NullableReturnDecimal = Schema.NullOr(Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/)))

const CycleDecisionObservationRowSchema = Schema.Struct({
  createdAt: UtcInstantSchema,
  marketDataObservedAt: Schema.NullOr(UtcInstantSchema),
  barCount: NonNegativeIntegerSchema,
  quoteCount: NonNegativeIntegerSchema,
  tradeCount: NonNegativeIntegerSchema,
  targetPlanStatus: Schema.Literals(['PLANNED', 'NO_TRADE', 'BLOCKED']),
  targetPlanReason: NullableString,
  candidateScreen: Schema.NullOr(
    Schema.Struct({
      screenedCount: NonNegativeIntegerSchema,
      requestedSymbols: Schema.Array(Schema.NonEmptyString),
      excludedSymbols: Schema.Record(Schema.String, Schema.NonEmptyString),
      receivedSymbols: Schema.Array(Schema.NonEmptyString),
    }),
  ),
  targetCount: NonNegativeIntegerSchema,
  orderedIntentCount: NonNegativeIntegerSchema,
  dispatchable: Schema.Boolean,
  riskBlockReason: NullableString,
  riskBlockReasonCount: NonNegativeIntegerSchema,
})

const CycleExecutionFunnelObservationRowSchema = Schema.Struct({
  decision: Schema.NullOr(CycleDecisionObservationRowSchema),
  intentCount: NonNegativeIntegerSchema,
  plannedIntentCount: NonNegativeIntegerSchema,
  approvedIntentCount: NonNegativeIntegerSchema,
  ioStartedIntentCount: NonNegativeIntegerSchema,
  acknowledgedIntentCount: NonNegativeIntegerSchema,
  unknownIntentCount: NonNegativeIntegerSchema,
  terminalIntentCount: NonNegativeIntegerSchema,
  recoveredIntentCount: NonNegativeIntegerSchema,
  filledIntentCount: NonNegativeIntegerSchema,
  canceledIntentCount: NonNegativeIntegerSchema,
  expiredIntentCount: NonNegativeIntegerSchema,
  rejectedIntentCount: NonNegativeIntegerSchema,
  blockedIntentCount: NonNegativeIntegerSchema,
  orderCount: NonNegativeIntegerSchema,
  openOrderCount: NonNegativeIntegerSchema,
  filledOrderCount: NonNegativeIntegerSchema,
  executedOrderCount: NonNegativeIntegerSchema,
  canceledOrderCount: NonNegativeIntegerSchema,
  expiredOrderCount: NonNegativeIntegerSchema,
  rejectedOrderCount: NonNegativeIntegerSchema,
  fillCount: NonNegativeIntegerSchema,
  buyFillCount: NonNegativeIntegerSchema,
  sellFillCount: NonNegativeIntegerSchema,
  latestIntentAt: Schema.NullOr(UtcInstantSchema),
  latestOrderAt: Schema.NullOr(UtcInstantSchema),
  latestFillAt: Schema.NullOr(UtcInstantSchema),
  maximumIntentToSubmitLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  maximumOrderAcknowledgementLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  maximumOrderObservationLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  maximumIntentToBrokerFillLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  maximumFillIngestionLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  latencyClockRegressionCount: NonNegativeIntegerSchema,
  maximumFillLatencyMs: Schema.NullOr(NonNegativeIntegerSchema),
  positionSnapshotObservedAt: Schema.NullOr(UtcInstantSchema),
  positionCount: Schema.NullOr(NonNegativeIntegerSchema),
  grossExposureMicros: NullableSignedMicros,
  netExposureMicros: NullableSignedMicros,
  unrealizedPnlMicros: NullableSignedMicros,
  accountObservedAt: Schema.NullOr(UtcInstantSchema),
  cashMicros: NullableSignedMicros,
  equityMicros: NullableSignedMicros,
  buyingPowerMicros: NullableSignedMicros,
})

const ProjectionRowSchema = Schema.Struct({
  current_cycle_id: NullableSha256,
  current_account_id: Schema.NullOr(StrictNonEmptyStringSchema),
  current_signal_session_date: Schema.NullOr(IsoDateSchema),
  current_execution_session_date: Schema.NullOr(IsoDateSchema),
  current_execution_calendar_schema_version: Schema.NullOr(
    ExecutionCalendarObservationMaterialSchema.fields.executionCalendarSchemaVersion,
  ),
  current_state: NullableCycleState,
  current_snapshot_id: NullableSha256,
  current_decision_hash: NullableSha256,
  current_terminal_reason: NullableTerminalReason,
  current_publication_deadline_at: NullableDate,
  current_submission_open_at: NullableDate,
  current_submission_cutoff_at: NullableDate,
  current_execution_open_at: NullableDate,
  current_execution_close_at: NullableDate,
  current_created_at: NullableDate,
  current_updated_at: NullableDate,
  current_terminal_at: NullableInstant,
  last_cycle_id: NullableSha256,
  last_account_id: Schema.NullOr(StrictNonEmptyStringSchema),
  last_signal_session_date: Schema.NullOr(IsoDateSchema),
  last_execution_session_date: Schema.NullOr(IsoDateSchema),
  last_execution_calendar_schema_version: Schema.NullOr(
    ExecutionCalendarObservationMaterialSchema.fields.executionCalendarSchemaVersion,
  ),
  last_state: NullableCycleState,
  last_snapshot_id: NullableSha256,
  last_decision_hash: NullableSha256,
  last_terminal_reason: NullableTerminalReason,
  last_publication_deadline_at: NullableDate,
  last_submission_open_at: NullableDate,
  last_submission_cutoff_at: NullableDate,
  last_execution_open_at: NullableDate,
  last_execution_close_at: NullableDate,
  last_created_at: NullableDate,
  last_updated_at: NullableDate,
  last_terminal_at: NullableInstant,
  last_entry_allocation: Schema.optionalKey(Schema.NullOr(EntryAllocationFactsSchema)),
  selected_account_id: Schema.NullOr(StrictNonEmptyStringSchema),
  account_mismatch: Schema.Boolean,
  unfinished_cycle_count: NonNegativeIntegerSchema,
  released_stop_gap: Schema.Struct({ awaitingMs: NonNegativeIntegerSchema, confirmedMs: NonNegativeIntegerSchema }),
  concurrent_holdings: Schema.NullOr(Schema.Array(ConcurrentHolding)),
  authority_generation_hash: NullableSha256,
  authority_maximum: Schema.NullOr(Schema.Enum(Authority)),
  authority_effective: Schema.NullOr(Schema.Enum(Authority)),
  authority_kill: Schema.NullOr(Schema.Enum(KillState)),
  authority_reason: NullableString,
  authority_updated_at: Schema.NullOr(UtcDatabaseInstantSchema),
  reconciliation_id: NullableSha256,
  reconciliation_account_id: Schema.NullOr(StrictNonEmptyStringSchema),
  reconciliation_status: Schema.NullOr(Schema.Enum(ReconciliationStatus)),
  reconciliation_discrepancy_count: Schema.NullOr(NonNegativeIntegerSchema),
  reconciled_at: NullableDate,
  reconciliation_covers_latest_mutation: Schema.NullOr(Schema.Boolean),
  mutation_event_count: NonNegativeIntegerSchema,
  mutation_recovery_found_count: NonNegativeIntegerSchema,
  approved_intent_count: NonNegativeIntegerSchema,
  acknowledged_intent_count: NonNegativeIntegerSchema,
  unresolved_mutation_count: NonNegativeIntegerSchema,
  oldest_unresolved_mutation_at: NullableDate,
  latest_mutation_at: NullableDate,
  execution_funnel: CycleExecutionFunnelObservationRowSchema,
  accounting_fill_count: NonNegativeIntegerSchema,
  accounting_transaction_count: NonNegativeIntegerSchema,
  accounting_receipt_count: NonNegativeIntegerSchema,
  accounting_realized_close_count: NonNegativeIntegerSchema,
  unaccounted_fill_count: NonNegativeIntegerSchema,
  unreceipted_transaction_count: NonNegativeIntegerSchema,
  accounting_gross_realized_pnl_micros: SignedMicrosSchema,
  accounting_execution_fees_micros: SignedMicrosSchema,
  accounting_net_realized_pnl_after_execution_fees_micros: SignedMicrosSchema,
  performance_receipt_created_at: NullableDate,
  performance_authority_generation_hash: NullableSha256,
  performance_source_revision: Schema.NullOr(SourceRevisionSchema),
  performance_window_opened_at: Schema.NullOr(UtcInstantSchema),
  performance_window_closed_at: Schema.NullOr(UtcInstantSchema),
  performance_evidence_status: NullableForwardPerformanceEvidenceStatus,
  performance_profitability: NullableForwardPerformanceProfitability,
  performance_gross_realized_pnl_micros: NullableSignedMicros,
  performance_broker_execution_fees_micros: NullableSignedMicros,
  performance_other_charged_costs_micros: NullableSignedMicros,
  performance_net_realized_pnl_after_costs_micros: NullableSignedMicros,
  performance_net_realized_return_decimal: NullableReturnDecimal,
  performance_completed_execution_count: Schema.NullOr(NonNegativeIntegerSchema),
  performance_realized_close_count: Schema.NullOr(NonNegativeIntegerSchema),
  performance_accounting_receipts_exact: Schema.NullOr(Schema.Boolean),
  performance_ledger_exact: Schema.NullOr(Schema.Boolean),
})
type ProjectionRow = typeof ProjectionRowSchema.Type
export type CycleObservabilityProjectionRow = ProjectionRow

const ProjectionRowsSchema = Schema.Tuple([ProjectionRowSchema])
const decodeRunId = Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)
const decodeAccountId = Schema.decodeUnknownEffect(StrictNonEmptyStringSchema, strictParseOptions)

export const decodeCycleObservabilityProjectionRows = Schema.decodeUnknownResult(
  ProjectionRowsSchema,
  strictParseOptions,
)

const messageOf = (cause: unknown): string =>
  pipe(
    Result.try(() => (cause instanceof Error ? cause.message : String(cause))),
    Result.getOrElse(() => '<unrenderable cause>'),
  )

const readError = (
  failure: CycleObservabilityError['failure'],
  message: string,
  cause?: unknown,
): CycleObservabilityError =>
  new CycleObservabilityError({
    operation: 'read',
    failure,
    message: cause === undefined ? message : `${message}: ${messageOf(cause)}`,
    cause,
  })

const snapshotFromRow = (
  row: ProjectionRow,
  prefix: 'current' | 'last',
): Result.Result<CycleOperationsSnapshot | null, CycleObservabilityError> => {
  const cycleId = row[`${prefix}_cycle_id`]
  if (cycleId === null) return Result.succeed(null)
  const accountId = row[`${prefix}_account_id`]
  const signalSessionDate = row[`${prefix}_signal_session_date`]
  const executionSessionDate = row[`${prefix}_execution_session_date`]
  const executionCalendarSchemaVersion = row[`${prefix}_execution_calendar_schema_version`]
  const authoritySessionDate = signalSessionDate ?? executionSessionDate
  const phase = row[`${prefix}_state`]
  const submissionOpenAt = row[`${prefix}_submission_open_at`]
  const submissionCutoffAt = row[`${prefix}_submission_cutoff_at`]
  const executionOpenAt = row[`${prefix}_execution_open_at`]
  const executionCloseAt = row[`${prefix}_execution_close_at`]
  const createdAt = row[`${prefix}_created_at`]
  const updatedAt = row[`${prefix}_updated_at`]
  if (
    accountId === null ||
    authoritySessionDate === null ||
    executionSessionDate === null ||
    executionCalendarSchemaVersion === null ||
    phase === null ||
    submissionOpenAt === null ||
    submissionCutoffAt === null ||
    executionOpenAt === null ||
    executionCloseAt === null ||
    createdAt === null ||
    updatedAt === null
  ) {
    return Result.fail(readError('invariant', `${prefix} cycle projection is incomplete`))
  }
  return Result.succeed({
    cycleId,
    accountId,
    signalSessionDate: authoritySessionDate,
    executionSessionDate,
    executionCalendarSchemaVersion,
    phase,
    snapshotId: row[`${prefix}_snapshot_id`],
    decisionHash: row[`${prefix}_decision_hash`],
    terminalReason: row[`${prefix}_terminal_reason`],
    publicationDeadlineAt: row[`${prefix}_publication_deadline_at`]?.toISOString() ?? null,
    submissionOpenAt: submissionOpenAt.toISOString(),
    submissionCutoffAt: submissionCutoffAt.toISOString(),
    executionOpenAt: executionOpenAt.toISOString(),
    executionCloseAt: executionCloseAt.toISOString(),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    terminalAt: row[`${prefix}_terminal_at`]?.toISOString() ?? null,
    ...(prefix === 'last' && row.last_entry_allocation !== undefined
      ? { entryAllocationReason: describeEntryAllocation(row.last_entry_allocation) }
      : {}),
  })
}

const authorityFromRow = (
  row: ProjectionRow,
): Result.Result<DurableAuthorityObservation | null, CycleObservabilityError> => {
  if (row.authority_maximum === null) return Result.succeed(null)
  if (
    row.authority_generation_hash === null ||
    row.authority_effective === null ||
    row.authority_kill === null ||
    row.authority_updated_at === null
  ) {
    return Result.fail(readError('invariant', 'durable authority projection is incomplete'))
  }
  return Result.succeed({
    generationHash: row.authority_generation_hash,
    maximum: row.authority_maximum,
    effective: row.authority_effective,
    kill: row.authority_kill,
    reason: row.authority_reason,
    updatedAt: row.authority_updated_at,
  })
}

const reconciliationFromRow = (
  row: ProjectionRow,
): Result.Result<ReconciliationObservation | null, CycleObservabilityError> => {
  if (row.reconciliation_id === null) return Result.succeed(null)
  if (
    row.reconciliation_account_id === null ||
    row.reconciliation_status === null ||
    row.reconciliation_discrepancy_count === null ||
    row.reconciled_at === null ||
    row.reconciliation_covers_latest_mutation === null
  ) {
    return Result.fail(readError('invariant', 'reconciliation projection is incomplete'))
  }
  return Result.succeed({
    reconciliationId: row.reconciliation_id,
    accountId: row.reconciliation_account_id,
    status: row.reconciliation_status,
    discrepancyCount: row.reconciliation_discrepancy_count,
    reconciledAt: row.reconciled_at.toISOString(),
    coversLatestMutation: row.reconciliation_covers_latest_mutation,
  })
}

const economicsFromRow = (row: ProjectionRow): Result.Result<CycleEconomicsObservation, CycleObservabilityError> => {
  const receiptCreatedAt = row.performance_receipt_created_at
  const authorityGenerationHash = row.performance_authority_generation_hash
  const evidenceStatus = row.performance_evidence_status
  const profitability = row.performance_profitability
  const completedExecutionCount = row.performance_completed_execution_count
  const realizedCloseCount = row.performance_realized_close_count
  const accountingReceiptsExact = row.performance_accounting_receipts_exact
  const ledgerExact = row.performance_ledger_exact
  const receiptFields = [
    authorityGenerationHash,
    row.performance_source_revision,
    row.performance_window_opened_at,
    row.performance_window_closed_at,
    evidenceStatus,
    profitability,
    completedExecutionCount,
    realizedCloseCount,
    accountingReceiptsExact,
    ledgerExact,
  ] as const
  const hasReceiptFields = receiptFields.some((field) => field !== null)
  if (receiptCreatedAt === null && hasReceiptFields) {
    return Result.fail(readError('invariant', 'forward-performance economics projection is incomplete'))
  }

  let forwardPerformance: CycleEconomicsObservation['forwardPerformance'] = null
  if (receiptCreatedAt !== null) {
    if (
      authorityGenerationHash === null ||
      evidenceStatus === null ||
      profitability === null ||
      completedExecutionCount === null ||
      realizedCloseCount === null ||
      accountingReceiptsExact === null ||
      ledgerExact === null
    ) {
      return Result.fail(readError('invariant', 'forward-performance economics projection is incomplete'))
    }
    forwardPerformance = {
      createdAt: receiptCreatedAt.toISOString(),
      authorityGenerationHash,
      sourceRevision: row.performance_source_revision,
      windowOpenedAt: row.performance_window_opened_at,
      windowClosedAt: row.performance_window_closed_at,
      evidenceStatus,
      profitability,
      grossRealizedPnlMicros: row.performance_gross_realized_pnl_micros,
      brokerExecutionFeesMicros: row.performance_broker_execution_fees_micros,
      otherChargedCostsMicros: row.performance_other_charged_costs_micros,
      netRealizedPnlAfterCostsMicros: row.performance_net_realized_pnl_after_costs_micros,
      netRealizedReturnDecimal: row.performance_net_realized_return_decimal,
      completedExecutionCount,
      realizedCloseCount,
      accountingReceiptsExact,
      ledgerExact,
    }
  }

  return Result.succeed({
    accounting: {
      scope: 'ACCOUNT_HISTORY',
      fillCount: row.accounting_fill_count,
      transactionCount: row.accounting_transaction_count,
      receiptCount: row.accounting_receipt_count,
      realizedCloseCount: row.accounting_realized_close_count,
      unaccountedFillCount: row.unaccounted_fill_count,
      unreceiptedTransactionCount: row.unreceipted_transaction_count,
      grossRealizedPnlMicros: row.accounting_gross_realized_pnl_micros,
      executionFeesMicros: row.accounting_execution_fees_micros,
      netRealizedPnlAfterExecutionFeesMicros: row.accounting_net_realized_pnl_after_execution_fees_micros,
    },
    forwardPerformance,
    forwardPerformanceUnavailableReason:
      forwardPerformance === null ? ForwardPerformanceUnavailableReason.NoPersistedReceipt : null,
  })
}

const executionFromRow = (row: ProjectionRow): CycleExecutionFunnelObservation => row.execution_funnel

export const projectCycleObservabilityRow = (
  row: CycleObservabilityProjectionRow,
): Result.Result<CycleReadProjection, CycleObservabilityError> => {
  if (row.account_mismatch) {
    return Result.fail(
      readError(
        'invariant',
        `configured account ${row.selected_account_id ?? 'unknown'} differs from the projected current or last cycle`,
      ),
    )
  }
  return pipe(
    Result.all({
      current: snapshotFromRow(row, 'current'),
      last: snapshotFromRow(row, 'last'),
      authority: authorityFromRow(row),
      reconciliation: reconciliationFromRow(row),
      economics: economicsFromRow(row),
    }),
    Result.map(({ current, last, authority, reconciliation, economics }) => ({
      current,
      last,
      unfinishedCycleCount: row.unfinished_cycle_count,
      releasedStopGap: row.released_stop_gap,
      ...(row.concurrent_holdings === null ? {} : { concurrentHoldings: row.concurrent_holdings }),
      authority,
      reconciliation,
      mutations: {
        eventCount: row.mutation_event_count,
        recoveryFoundCount: row.mutation_recovery_found_count,
        approvedIntentCount: row.approved_intent_count,
        acknowledgedIntentCount: row.acknowledged_intent_count,
        unresolvedCount: row.unresolved_mutation_count,
        oldestUnresolvedAt: row.oldest_unresolved_mutation_at?.toISOString() ?? null,
        latestOccurredAt: row.latest_mutation_at?.toISOString() ?? null,
      },
      execution: executionFromRow(row),
      economics,
    })),
  )
}

interface CycleConcurrency {
  readonly strategyProtocolHash: string
  readonly maximumCycles: number
}

const MAX_HISTORY_CACHE_ENTRIES = 32

interface CachedObservabilityHistory {
  readonly accountId: string
  readonly fp: string
  readonly transactionCount: number
  readonly receiptCount: number
  readonly realizedCloseCount: number
  readonly unreceiptedTransactionCount: number
  readonly grossRealizedPnlMicros: string
  readonly feeMicros: string
  readonly netRealizedPnlMicros: string
  readonly fillCount: number
  readonly unaccountedFillCount: number
  readonly mutationEventCount: number
  readonly mutationRecoveryFoundCount: number
  readonly latestMutationAtText: string | null
}

const InternalHistoryMetaSchema = Schema.Struct({
  _history_fp: Schema.NullOr(StrictNonEmptyStringSchema),
  _history_hit: Schema.Boolean,
  _history_fee_micros: SignedMicrosSchema,
  _history_net_realized_pnl_micros: SignedMicrosSchema,
  _history_latest_mutation_at: Schema.NullOr(StrictNonEmptyStringSchema),
})
const decodeInternalHistoryMeta = Schema.decodeUnknownResult(InternalHistoryMetaSchema, strictParseOptions)

const extractPublicRowsAndHistoryMeta = (rows: readonly Record<string, unknown>[]) => {
  let rawHistoryMeta: Record<string, unknown> | undefined
  const publicRows = rows.map((row, index) => {
    const {
      _history_fp,
      _history_hit,
      _history_fee_micros,
      _history_net_realized_pnl_micros,
      _history_latest_mutation_at,
      ...publicRow
    } = row
    if (index === 0) {
      rawHistoryMeta = {
        _history_fp,
        _history_hit,
        _history_fee_micros,
        _history_net_realized_pnl_micros,
        _history_latest_mutation_at,
      }
    }
    return publicRow
  })
  return { publicRows, rawHistoryMeta }
}

const makeCycleObservability = (concurrency: CycleConcurrency | null) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const historyByAccount = createBoundedLruMap<string, CachedObservabilityHistory>(MAX_HISTORY_CACHE_ENTRIES)
    const accountHintByRunId = createBoundedLruMap<string, string>(MAX_HISTORY_CACHE_ENTRIES)

    const read = (
      qualificationRunId: string,
      accountId?: string,
    ): Effect.Effect<CycleReadProjection, CycleObservabilityError> =>
      Effect.all([
        decodeRunId(qualificationRunId).pipe(
          Effect.mapError((cause) => readError('decode', 'invalid qualification run identity', cause)),
        ),
        accountId === undefined
          ? Effect.void
          : decodeAccountId(accountId).pipe(
              Effect.mapError((cause) => readError('decode', 'invalid cycle observability account identity', cause)),
            ),
      ]).pipe(
        Effect.flatMap(([runId, expectedAccountId]) => {
          const candidateAccountId = expectedAccountId ?? accountHintByRunId.get(runId)
          const cached = candidateAccountId === undefined ? undefined : historyByAccount.get(candidateAccountId)
          const cachedAccountId = cached?.accountId ?? null
          const cachedFp = cached?.fp ?? null
          const cachedTransactionCount = cached?.transactionCount ?? null
          const cachedReceiptCount = cached?.receiptCount ?? null
          const cachedRealizedCloseCount = cached?.realizedCloseCount ?? null
          const cachedUnreceiptedTransactionCount = cached?.unreceiptedTransactionCount ?? null
          const cachedGrossRealizedPnlMicros = cached?.grossRealizedPnlMicros ?? null
          const cachedFeeMicros = cached?.feeMicros ?? null
          const cachedNetRealizedPnlMicros = cached?.netRealizedPnlMicros ?? null
          const cachedFillCount = cached?.fillCount ?? null
          const cachedUnaccountedFillCount = cached?.unaccountedFillCount ?? null
          const cachedMutationEventCount = cached?.mutationEventCount ?? null
          const cachedMutationRecoveryFoundCount = cached?.mutationRecoveryFoundCount ?? null
          const cachedLatestMutationAtText = cached?.latestMutationAtText ?? null
          return sql<Record<string, unknown>>`
          WITH unfinished_cycles AS (
            SELECT *
            FROM autonomous_cycles
            WHERE qualification_run_id = ${runId}
              AND state IN ('PENDING', 'ACTIVE')
          ),
          current_cycle AS (
            SELECT *
            FROM unfinished_cycles
            ORDER BY execution_session_date DESC, created_at DESC, cycle_id
            LIMIT 1
          ),
          last_cycle AS (
            SELECT *
            FROM autonomous_cycles
            WHERE qualification_run_id = ${runId}
              AND state IN ('COMPLETED', 'NO_TRADE', 'BLOCKED')
            ORDER BY execution_session_date DESC, terminal_at DESC, cycle_id
            LIMIT 1
          ),
          observed_cycle AS (
            SELECT * FROM current_cycle
            UNION ALL
            SELECT * FROM last_cycle
            WHERE NOT EXISTS (SELECT 1 FROM current_cycle)
            LIMIT 1
          ),
          requested_account AS (
            SELECT ${expectedAccountId ?? null}::text AS account_id
          ),
          selected_account AS (
            SELECT coalesce(
              (SELECT account_id FROM requested_account),
              (SELECT account_id FROM current_cycle),
              (SELECT account_id FROM last_cycle)
            ) AS account_id
          ),
          observed_decision_meta AS (
            SELECT meta.cycle_id, meta.observability_decision
            FROM execution_shadow_decision_metadata AS meta
            JOIN observed_cycle AS cycle ON cycle.cycle_id = meta.cycle_id
            WHERE meta.metadata_version >= 2
            LIMIT 1
          ),
          observed_decision_row AS (
            SELECT decision.cycle_id, decision.created_at, cycle_decision_document(decision.document) AS document
            FROM autonomous_cycle_shadow_decisions AS decision
            JOIN observed_cycle AS cycle ON cycle.cycle_id = decision.cycle_id
            WHERE NOT EXISTS (SELECT 1 FROM observed_decision_meta)
            LIMIT 1
          ),
          observed_decision AS (
            -- Extract every required field in one JSON_TABLE pass to avoid repeated TOAST detoasts.
            SELECT
              decision.cycle_id,
              decision.created_at,
              jt.*
            FROM observed_decision_row AS decision
            LEFT JOIN LATERAL JSON_TABLE(
              decision.document,
              '$'
              COLUMNS (
                market_data_observed_at text PATH '$.bindings.executionMarketData.observedAt',
                bar_count jsonb PATH '$.bindings.executionMarketData.barCount',
                quote_count jsonb PATH '$.bindings.executionMarketData.quoteCount',
                trade_count jsonb PATH '$.bindings.executionMarketData.tradeCount',
                target_plan_reason text PATH '$.targetPlan.reason',
                target_plan_targets jsonb PATH '$.targetPlan.targets',
                strategy_decision_schema_version text PATH '$.strategyDecision.schemaVersion',
                batch_result_candidates jsonb PATH '$.strategyDecision.evidence.batchResult.candidates',
                batch_plan_candidates jsonb PATH '$.strategyDecision.evidence.batchPlan.candidates',
                entry_plan_rejections jsonb PATH '$.strategyDecision.entryPlanRejections',
                ordered_intent_ids jsonb PATH '$.orderedIntentIds',
                dispatchable jsonb PATH '$.dispatchable',
                risk_block_reason_codes jsonb PATH '$.riskBlock.reasonCodes',
                ${entryAllocationDocumentColumns(sql)}
              )
            ) AS jt ON true
          ),
          last_entry_allocation AS (
            ${lastEntryAllocationQuery(sql)}
          ),
          cycle_intents AS (
            SELECT intent.*
            FROM intents AS intent
            JOIN observed_cycle AS cycle ON cycle.cycle_id = intent.cycle_id
            WHERE intent.account_id = (SELECT account_id FROM selected_account)
          ),
          cycle_intent_summary AS (
            SELECT
              count(*)::integer AS intent_count,
              count(*) FILTER (WHERE state = 'PLANNED')::integer AS planned_intent_count,
              count(*) FILTER (WHERE state = 'APPROVED')::integer AS approved_intent_count,
              count(*) FILTER (WHERE state = 'IO_STARTED')::integer AS io_started_intent_count,
              count(*) FILTER (WHERE state = 'ACKNOWLEDGED')::integer AS acknowledged_intent_count,
              count(*) FILTER (WHERE state = 'UNKNOWN')::integer AS unknown_intent_count,
              count(*) FILTER (WHERE state = 'TERMINAL')::integer AS terminal_intent_count,
              count(*) FILTER (WHERE state = 'RECOVERED')::integer AS recovered_intent_count,
              count(*) FILTER (WHERE terminal_outcome = 'FILLED')::integer AS filled_intent_count,
              count(*) FILTER (WHERE terminal_outcome = 'CANCELED')::integer AS canceled_intent_count,
              count(*) FILTER (WHERE terminal_outcome = 'EXPIRED')::integer AS expired_intent_count,
              count(*) FILTER (WHERE terminal_outcome = 'REJECTED')::integer AS rejected_intent_count,
              count(*) FILTER (WHERE terminal_outcome = 'BLOCKED')::integer AS blocked_intent_count,
              to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS latest_intent_at
            FROM cycle_intents
          ),
          cycle_order_events AS (
            SELECT
              orders.*,
              events.observed_at,
              events.source_sequence,
              intents.created_at AS intent_created_at
            FROM orders
            JOIN broker_events AS events ON events.event_id = orders.event_id
            JOIN cycle_intents AS intents
              ON intents.intent_id = orders.intent_id
              AND intents.account_id = orders.account_id
          ),
          latest_cycle_orders AS (
            SELECT DISTINCT ON (broker_order_id) *
            FROM cycle_order_events
            ORDER BY broker_order_id, source_sequence DESC, observed_at DESC, event_id DESC
          ),
          cycle_order_summary AS (
            SELECT
              count(*)::integer AS order_count,
              count(*) FILTER (WHERE status IN ('NEW', 'PARTIALLY_FILLED', 'PENDING'))::integer AS open_order_count,
              count(*) FILTER (WHERE status = 'FILLED')::integer AS filled_order_count,
              count(*) FILTER (WHERE status = 'CANCELED')::integer AS canceled_order_count,
              count(*) FILTER (WHERE status = 'EXPIRED')::integer AS expired_order_count,
              count(*) FILTER (WHERE status = 'REJECTED')::integer AS rejected_order_count,
              to_char(max(observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS latest_order_at
            FROM latest_cycle_orders
          ),
          first_cycle_orders AS (
            SELECT DISTINCT ON (broker_order_id) *
            FROM cycle_order_events
            ORDER BY broker_order_id, source_sequence, observed_at, event_id
          ),
          cycle_fills AS (
            SELECT
              fills.*,
              events.observed_at,
              intents.created_at AS intent_created_at
            FROM fills
            JOIN broker_events AS events ON events.event_id = fills.event_id
            JOIN cycle_intents AS intents
              ON intents.intent_id = fills.intent_id
              AND intents.account_id = fills.account_id
          ),
          cycle_fill_summary AS (
            SELECT
              count(*)::integer AS fill_count,
              count(DISTINCT broker_order_id)::integer AS executed_order_count,
              count(*) FILTER (WHERE side = 'BUY')::integer AS buy_fill_count,
              count(*) FILTER (WHERE side = 'SELL')::integer AS sell_fill_count,
              to_char(max(observed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS latest_fill_at
            FROM cycle_fills
          ),
          cycle_submit_timings AS (
            SELECT intent.intent_id, intent.created_at,
              min(event.occurred_at) FILTER (WHERE event.event_type = 'SUBMIT_STARTED') AS started_at,
              min(event.occurred_at) FILTER (WHERE event.event_type = 'SUBMIT_ACCEPTED') AS accepted_at
            FROM cycle_intents AS intent
            JOIN mutation_events AS event ON event.intent_id = intent.intent_id AND event.operation = 'SUBMIT'
            GROUP BY intent.intent_id, intent.created_at
          ),
          cycle_latency_samples AS (
            SELECT sample.name, extract(epoch FROM sample.duration) * 1000 AS milliseconds
            FROM cycle_submit_timings AS timing
            CROSS JOIN LATERAL (VALUES
              ('intentToSubmit', timing.started_at - timing.created_at),
              ('acknowledgement', timing.accepted_at - timing.started_at)
            ) AS sample(name, duration)
            UNION ALL
            SELECT 'orderObservation', extract(epoch FROM (observed_at - intent_created_at)) * 1000
            FROM first_cycle_orders
            UNION ALL
            SELECT sample.name, extract(epoch FROM sample.duration) * 1000
            FROM cycle_fills AS fill
            CROSS JOIN LATERAL (VALUES
              ('intentToBrokerFill', fill.source_timestamp::timestamptz - fill.intent_created_at),
              ('fillObservation', fill.observed_at - fill.intent_created_at),
              ('fillIngestion', fill.observed_at - fill.source_timestamp::timestamptz)
            ) AS sample(name, duration)
          ),
          cycle_latency_summary AS (
            SELECT
              round(max(milliseconds) FILTER (WHERE name = 'intentToSubmit' AND milliseconds >= 0))::bigint AS max_intent_to_submit_ms,
              round(max(milliseconds) FILTER (WHERE name = 'acknowledgement' AND milliseconds >= 0))::bigint AS max_acknowledgement_ms,
              round(max(milliseconds) FILTER (WHERE name = 'orderObservation' AND milliseconds >= 0))::bigint AS max_order_observation_ms,
              round(max(milliseconds) FILTER (WHERE name = 'intentToBrokerFill' AND milliseconds >= 0))::bigint AS max_intent_to_broker_fill_ms,
              round(max(milliseconds) FILTER (WHERE name = 'fillObservation' AND milliseconds >= 0))::bigint AS max_fill_observation_ms,
              round(max(milliseconds) FILTER (WHERE name = 'fillIngestion' AND milliseconds >= 0))::bigint AS max_fill_ingestion_ms,
              count(*) FILTER (WHERE milliseconds < 0)::integer AS clock_regression_count
            FROM cycle_latency_samples
          ),
          latest_account_snapshot_candidate AS (
            SELECT snapshot.*, events.observed_at, events.source_sequence
            FROM account_snapshots AS snapshot
            JOIN broker_events AS events ON events.event_id = snapshot.event_id
            WHERE snapshot.account_id = (SELECT account_id FROM selected_account)
              AND events.account_id = (SELECT account_id FROM selected_account)
              AND events.event_kind = 'ACCOUNT'
              AND events.observed_at <= CURRENT_TIMESTAMP
            ORDER BY events.source_sequence DESC, events.observed_at DESC, snapshot.event_id DESC
            LIMIT 1
          ),
          account_snapshot_clock_regressed AS (
            -- Scalar bounds from the same snapshot let PostgreSQL use broker_events_account_snapshot_clock_idx.
            SELECT EXISTS (
              SELECT 1
              FROM broker_events AS previous
              WHERE previous.account_id = (SELECT account_id FROM latest_account_snapshot_candidate)
                AND previous.event_kind = 'ACCOUNT'
                AND previous.source_sequence < (SELECT source_sequence FROM latest_account_snapshot_candidate)
                AND previous.observed_at <= CURRENT_TIMESTAMP
                AND previous.observed_at > (SELECT observed_at FROM latest_account_snapshot_candidate)
            ) AS regressed
          ),
          latest_account_snapshot AS (
            SELECT snapshot.*
            FROM latest_account_snapshot_candidate AS snapshot
            WHERE NOT (SELECT regressed FROM account_snapshot_clock_regressed)
          ),
          latest_trusted_position_snapshot AS (
            SELECT snapshot.*
            FROM position_snapshots AS snapshot
            WHERE snapshot.account_id = (SELECT account_id FROM selected_account)
              AND snapshot.ingestion_order_trusted
              AND snapshot.observed_at <= CURRENT_TIMESTAMP
            ORDER BY snapshot.ingestion_sequence DESC
            LIMIT 1
          ),
          latest_legacy_position_snapshot_time AS (
            SELECT max(snapshot.observed_at) AS observed_at
            FROM position_snapshots AS snapshot
            WHERE snapshot.account_id = (SELECT account_id FROM selected_account)
              AND NOT snapshot.ingestion_order_trusted
              AND snapshot.observed_at <= CURRENT_TIMESTAMP
          ),
          latest_legacy_position_snapshot_candidates AS (
            SELECT snapshot.*
            FROM position_snapshots AS snapshot
            JOIN latest_legacy_position_snapshot_time AS latest ON latest.observed_at = snapshot.observed_at
            WHERE snapshot.account_id = (SELECT account_id FROM selected_account)
              AND NOT snapshot.ingestion_order_trusted
          ),
          trusted_position_snapshot_clock_regressed AS (
            -- Scalar bounds let PostgreSQL use both position_snapshots partial/ordered indexes.
            SELECT EXISTS (
              SELECT 1
              FROM position_snapshots AS previous
              WHERE previous.account_id = (SELECT account_id FROM latest_trusted_position_snapshot)
                AND previous.ingestion_order_trusted
                AND previous.ingestion_sequence < (SELECT ingestion_sequence FROM latest_trusted_position_snapshot)
                AND previous.observed_at <= CURRENT_TIMESTAMP
                AND previous.observed_at > (SELECT observed_at FROM latest_trusted_position_snapshot)
              UNION ALL
              SELECT 1
              FROM position_snapshots AS legacy
              WHERE legacy.account_id = (SELECT account_id FROM latest_trusted_position_snapshot)
                AND NOT legacy.ingestion_order_trusted
                AND legacy.observed_at <= CURRENT_TIMESTAMP
                AND legacy.observed_at > (SELECT observed_at FROM latest_trusted_position_snapshot)
            ) AS regressed
          ),
          latest_position_snapshot AS (
            SELECT snapshot.*
            FROM latest_trusted_position_snapshot AS snapshot
            WHERE NOT (SELECT regressed FROM trusted_position_snapshot_clock_regressed)
            UNION ALL
            SELECT snapshot.*
            FROM latest_legacy_position_snapshot_candidates AS snapshot
            WHERE NOT EXISTS (SELECT 1 FROM latest_trusted_position_snapshot)
              AND (SELECT count(*) FROM latest_legacy_position_snapshot_candidates) = 1
          ),
          current_positions AS (
            SELECT position.*
            FROM positions AS position
            JOIN latest_position_snapshot AS snapshot ON snapshot.snapshot_id = position.snapshot_id
          ),
          history_cache_eligible AS MATERIALIZED (
            SELECT (
              (SELECT account_id FROM selected_account) IS NOT NULL
              AND current_setting('session_replication_role') = 'origin'
              AND to_regclass('public.reconciliation_account_revisions') IS NOT NULL
              AND to_regclass('pg_temp.accounting_transactions') IS NULL
              AND to_regclass('pg_temp.accounting_receipts') IS NULL
              AND to_regclass('pg_temp.fills') IS NULL
              AND to_regclass('pg_temp.intents') IS NULL
              AND to_regclass('pg_temp.mutation_events') IS NULL
            ) AS eligible
          ),
          history_cache_sources AS (
            SELECT
              tracked.table_name,
              string_agg(t.tgrelid::text || ':' || t.oid::text || ':' || t.xmin::text || ':' || t.ctid::text, ',' ORDER BY t.oid) AS stamp
            FROM (
              VALUES
                ('accounting_transactions', to_regclass('public.accounting_transactions')),
                ('accounting_receipts', to_regclass('public.accounting_receipts')),
                ('fills', to_regclass('public.fills')),
                ('intents', to_regclass('public.intents')),
                ('mutation_events', to_regclass('public.mutation_events'))
            ) AS tracked(table_name, relid)
            JOIN pg_catalog.pg_trigger AS t
              ON t.tgrelid = tracked.relid
            WHERE (SELECT eligible FROM history_cache_eligible)
              AND t.tgname IN (
                'reconciliation_rev_insert',
                'reconciliation_rev_delete',
                'reconciliation_rev_update',
                'reconciliation_rev_truncate'
              )
              AND t.tgenabled IN ('O', 'A')
            GROUP BY tracked.table_name
            HAVING count(*) = 4
          ),
          history_cache_revisions AS (
            SELECT
              count(*) AS tracked_table_count,
              string_agg(
                s.table_name || '=' || s.stamp || ':' || COALESCE(a.revision, 0)::text || ':' || COALESCE(g.revision, 0)::text,
                '|'
                ORDER BY s.table_name
              ) AS composite_fp
            FROM history_cache_sources AS s
            LEFT JOIN public.reconciliation_account_revisions AS a
              ON a.table_name = s.table_name
              AND a.account_id = (SELECT account_id FROM selected_account)
            LEFT JOIN public.reconciliation_account_revisions AS g
              ON g.table_name = s.table_name
              AND g.account_id = ''
          ),
          history_cache_status AS MATERIALIZED (
            SELECT
              fp.history_fp,
              coalesce(
                fp.history_fp IS NOT NULL
                AND ${cachedFp}::text IS NOT NULL
                AND fp.history_fp = ${cachedFp}::text
                AND (SELECT account_id FROM selected_account) = ${cachedAccountId}::text,
                false
              ) AS hit
            FROM (
              SELECT
                CASE
                  WHEN (SELECT eligible FROM history_cache_eligible)
                    AND rev.tracked_table_count = 5
                  THEN rev.composite_fp
                  ELSE NULL::text
                END AS history_fp
              FROM history_cache_revisions AS rev
            ) AS fp
          ),
          selected_fills AS (
            SELECT fill.event_id
            FROM fills AS fill
            WHERE NOT (SELECT hit FROM history_cache_status)
              AND fill.account_id = (SELECT account_id FROM selected_account)
          ),
          selected_accounting_transactions AS (
            SELECT
              transaction.transaction_id,
              transaction.broker_event_id,
              transaction.schema_version,
              transaction.side,
              transaction.realized_pnl_micros,
              transaction.fee_micros
            FROM accounting_transactions AS transaction
            WHERE NOT (SELECT hit FROM history_cache_status)
              AND transaction.account_id = (SELECT account_id FROM selected_account)
          ),
          accounting_summary AS MATERIALIZED (
            SELECT
              ${cachedTransactionCount}::integer AS transaction_count,
              ${cachedReceiptCount}::integer AS receipt_count,
              ${cachedRealizedCloseCount}::integer AS realized_close_count,
              ${cachedUnreceiptedTransactionCount}::integer AS unreceipted_transaction_count,
              ${cachedGrossRealizedPnlMicros}::numeric AS gross_realized_pnl_micros,
              ${cachedFeeMicros}::numeric AS fee_micros,
              ${cachedNetRealizedPnlMicros}::numeric AS net_realized_pnl_micros
            WHERE (SELECT hit FROM history_cache_status)
            UNION ALL
            SELECT * FROM (
              SELECT
                count(*)::integer AS transaction_count,
                count(receipt.receipt_id)::integer AS receipt_count,
                count(*) FILTER (
                  WHERE transaction.side = CASE WHEN transaction.schema_version = ${equityShortAccountingSchemaVersion} THEN 'BUY' ELSE 'SELL' END
                )::integer AS realized_close_count,
                count(*) FILTER (WHERE receipt.receipt_id IS NULL)::integer AS unreceipted_transaction_count,
                coalesce(sum(transaction.realized_pnl_micros), 0) AS gross_realized_pnl_micros,
                coalesce(sum(transaction.fee_micros), 0) AS fee_micros,
                coalesce(sum(transaction.realized_pnl_micros - transaction.fee_micros), 0) AS net_realized_pnl_micros
              FROM selected_accounting_transactions AS transaction
              LEFT JOIN accounting_receipts AS receipt
                ON receipt.broker_event_id = transaction.broker_event_id
            ) AS live
            WHERE NOT (SELECT hit FROM history_cache_status)
          ),
          fill_summary AS MATERIALIZED (
            SELECT
              ${cachedFillCount}::integer AS fill_count,
              ${cachedUnaccountedFillCount}::integer AS unaccounted_fill_count
            WHERE (SELECT hit FROM history_cache_status)
            UNION ALL
            SELECT * FROM (
              SELECT
                count(*)::integer AS fill_count,
                count(*) FILTER (WHERE transaction.transaction_id IS NULL)::integer AS unaccounted_fill_count
              FROM selected_fills AS fill
              LEFT JOIN selected_accounting_transactions AS transaction
                ON transaction.broker_event_id = fill.event_id
            ) AS live
            WHERE NOT (SELECT hit FROM history_cache_status)
          ),
          selected_broker_fee_cash AS (
            SELECT coalesce(sum(fee.cash_delta_micros), 0) AS net_amount_micros,
              COALESCE((SELECT sum(cost_basis_micros) FROM broker_inventory_debits WHERE account_id=(SELECT account_id FROM selected_account) AND posted AND effective_at<=CURRENT_TIMESTAMP),0) AS coin_cost_micros
            FROM broker_cash_fee_deltas AS fee
            WHERE fee.account_id = (SELECT account_id FROM selected_account)
              AND fee.effective_at <= CURRENT_TIMESTAMP
              AND fee.posted_at <= CURRENT_TIMESTAMP
          ),
          latest_performance_receipt AS (
            SELECT receipt.authority_generation_hash, receipt.created_at, receipt.document -> 'receipt' AS document
            FROM autonomous_forward_performance_receipts AS receipt
            JOIN authority_generations AS generation
              ON generation.generation_hash = receipt.authority_generation_hash
            WHERE generation.account_id = (SELECT account_id FROM selected_account)
            ORDER BY receipt.created_at DESC, receipt.authority_generation_hash COLLATE "C" DESC
            LIMIT 1
          ),
          latest_reconciliation AS (
            SELECT *
            FROM reconciliations
            WHERE account_id = (SELECT account_id FROM selected_account)
            ORDER BY reconciled_at DESC, reconciliation_id DESC
            LIMIT 1
          ),
          non_terminal_intents AS MATERIALIZED (
            SELECT intent_id, state FROM intents
            WHERE account_id = (SELECT account_id FROM selected_account)
              AND state <> 'TERMINAL'
          ),
          nonterminal_intent_summary AS (
            SELECT
              count(*) FILTER (WHERE state = 'APPROVED')::integer AS approved_intent_count,
              count(*) FILTER (WHERE state = 'ACKNOWLEDGED')::integer AS acknowledged_intent_count
            FROM non_terminal_intents
          ),
          account_mutation_summary AS MATERIALIZED (
            SELECT
              ${cachedMutationEventCount}::integer AS event_count,
              ${cachedMutationRecoveryFoundCount}::integer AS recovery_found_count,
              ${cachedLatestMutationAtText}::timestamptz AS latest_occurred_at
            WHERE (SELECT hit FROM history_cache_status)
            UNION ALL
            SELECT * FROM (
              SELECT
                count(*)::integer AS event_count,
                count(*) FILTER (WHERE events.event_type = 'RECOVERY_FOUND')::integer AS recovery_found_count,
                max(events.occurred_at) AS latest_occurred_at
              FROM mutation_events AS events
              JOIN intents AS intents ON intents.intent_id = events.intent_id
              WHERE intents.account_id = (SELECT account_id FROM selected_account)
            ) AS live
            WHERE NOT (SELECT hit FROM history_cache_status)
          ),
          nonterminal_mutation_events AS (
            SELECT
              events.*,
              (
                events.event_type IN (
                  'SUBMIT_STARTED',
                  'SUBMIT_UNKNOWN',
                  'RECOVERY_NOT_FOUND',
                  'RECOVERY_UNKNOWN',
                  'CANCEL_STARTED',
                  'CANCEL_ACCEPTED',
                  'CANCEL_UNKNOWN'
                )
                OR (
                  events.operation = 'CANCEL'
                  AND events.event_type = 'RECOVERY_FOUND'
                )
              ) AS is_unresolved
            FROM mutation_events AS events
            JOIN non_terminal_intents AS intents ON intents.intent_id = events.intent_id
          ),
          mutation_event_streaks AS (
            SELECT
              events.*,
              count(*) FILTER (WHERE NOT events.is_unresolved) OVER (
                PARTITION BY events.mutation_id
                ORDER BY events.sequence
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS resolved_epoch
            FROM nonterminal_mutation_events AS events
          ),
          latest_mutations AS (
            SELECT DISTINCT ON (events.mutation_id)
              events.mutation_id,
              events.is_unresolved,
              events.resolved_epoch
            FROM mutation_event_streaks AS events
            ORDER BY events.mutation_id, events.sequence DESC
          ),
          unresolved_mutations AS (
            SELECT
              latest.mutation_id,
              min(events.occurred_at) AS occurred_at
            FROM latest_mutations AS latest
            JOIN mutation_event_streaks AS events
              ON events.mutation_id = latest.mutation_id
              AND events.resolved_epoch = latest.resolved_epoch
              AND events.is_unresolved
            WHERE latest.is_unresolved
            GROUP BY latest.mutation_id
          )
          SELECT
            current.cycle_id AS current_cycle_id,
            current.account_id AS current_account_id,
            current.signal_session_date::text AS current_signal_session_date,
            current.execution_session_date::text AS current_execution_session_date,
            current.execution_calendar_schema_version AS current_execution_calendar_schema_version,
            current.state AS current_state,
            current.snapshot_id AS current_snapshot_id,
            current.decision_hash AS current_decision_hash,
            current.terminal_reason AS current_terminal_reason,
            current.publication_deadline_at AS current_publication_deadline_at,
            current.submission_open_at AS current_submission_open_at,
            current.submission_cutoff_at AS current_submission_cutoff_at,
            current.execution_open_at AS current_execution_open_at,
            current.execution_close_at AS current_execution_close_at,
            current.created_at AS current_created_at,
            current.updated_at AS current_updated_at,
            current.terminal_at AS current_terminal_at,
            last.cycle_id AS last_cycle_id,
            last.account_id AS last_account_id,
            last.signal_session_date::text AS last_signal_session_date,
            last.execution_session_date::text AS last_execution_session_date,
            last.execution_calendar_schema_version AS last_execution_calendar_schema_version,
            last.state AS last_state,
            last.snapshot_id AS last_snapshot_id,
            last.decision_hash AS last_decision_hash,
            last.terminal_reason AS last_terminal_reason,
            last.publication_deadline_at AS last_publication_deadline_at,
            last.submission_open_at AS last_submission_open_at,
            last.submission_cutoff_at AS last_submission_cutoff_at,
            last.execution_open_at AS last_execution_open_at,
            last.execution_close_at AS last_execution_close_at,
            last.created_at AS last_created_at,
            last.updated_at AS last_updated_at,
            last.terminal_at AS last_terminal_at,
            (SELECT facts FROM last_entry_allocation) AS last_entry_allocation,
            (SELECT account_id FROM selected_account) AS selected_account_id,
            (
              (SELECT account_id FROM requested_account) IS NOT NULL
              AND (
                (
                  current.account_id IS NOT NULL
                  AND current.account_id <> (SELECT account_id FROM requested_account)
                )
                OR
                (
                  last.account_id IS NOT NULL
                  AND last.account_id <> (SELECT account_id FROM requested_account)
                )
              )
            ) AS account_mismatch,
            (SELECT count(*)::integer FROM unfinished_cycles) AS unfinished_cycle_count,
            (${releasedStopQuery(sql, runId)}) AS released_stop_gap,
            -- Only the newest attempt may still be looking for an entry. Every other
            -- cycle must own protected orders on distinct symbols in this same session.
            CASE WHEN (SELECT count(*) FROM unfinished_cycles)
              BETWEEN 2 AND ${Math.min(concurrency?.maximumCycles ?? 1, Number.MAX_SAFE_INTEGER)}::bigint
            THEN (
              SELECT jsonb_agg(jsonb_build_object(
                'symbol', i.symbol, 'parentOrderId', (
                  SELECT min(o.broker_order_id) FROM orders o
                  WHERE o.account_id = i.account_id AND o.intent_id = i.intent_id
                    AND o.client_order_id = i.client_order_id AND o.parent_broker_order_id IS NULL
                    AND o.symbol = i.symbol AND o.side = i.side AND o.status = 'FILLED'
                    AND o.filled_quantity_atoms = i.quantity_atoms
                  HAVING count(DISTINCT o.broker_order_id) = 1
                ),
                'quantityAtoms', i.quantity_atoms::text, 'protection', i.protection
              )) FILTER (WHERE i.intent_id IS NOT NULL)
              FROM unfinished_cycles AS u
              LEFT JOIN intents AS i ON i.cycle_id = u.cycle_id
              HAVING bool_and((
                u.state = 'ACTIVE'
                AND u.strategy_protocol_hash = ${concurrency?.strategyProtocolHash ?? null}::text
                AND u.account_id = (SELECT account_id FROM selected_account)
                AND u.execution_session_date = current.execution_session_date
                AND u.execution_calendar_hash = current.execution_calendar_hash
                AND u.execution_policy_hash = current.execution_policy_hash
                AND CASE WHEN u.decision_hash IS NULL
                  THEN u.cycle_id = current.cycle_id AND i.intent_id IS NULL
                  ELSE i.account_id = u.account_id AND i.authority_generation_hash = authority.generation_hash
                    AND i.protection IS NOT NULL
                    AND i.state = 'TERMINAL' AND i.terminal_outcome = 'FILLED'
                END
              ) IS TRUE)
              AND count(DISTINCT i.symbol) = count(i.intent_id)
            ) END AS concurrent_holdings,
            authority.generation_hash AS authority_generation_hash,
            authority.maximum AS authority_maximum,
            authority.effective AS authority_effective,
            authority.kill_state AS authority_kill,
            authority.reason AS authority_reason,
            ${databaseUtcInstant(sql, sql`authority.updated_at`)} AS authority_updated_at,
            reconciliation.reconciliation_id,
            reconciliation.account_id AS reconciliation_account_id,
            reconciliation.status AS reconciliation_status,
            jsonb_array_length(reconciliation.discrepancies) AS reconciliation_discrepancy_count,
            reconciliation.reconciled_at,
            CASE
              WHEN reconciliation.reconciliation_id IS NULL THEN NULL
              WHEN (SELECT event_count FROM account_mutation_summary) = 0 THEN true
              ELSE reconciliation.reconciled_at > (SELECT latest_occurred_at FROM account_mutation_summary)
            END AS reconciliation_covers_latest_mutation,
            (SELECT event_count FROM account_mutation_summary) AS mutation_event_count,
            (SELECT recovery_found_count FROM account_mutation_summary) AS mutation_recovery_found_count,
            (SELECT approved_intent_count FROM nonterminal_intent_summary) AS approved_intent_count,
            (SELECT acknowledged_intent_count FROM nonterminal_intent_summary) AS acknowledged_intent_count,
            (SELECT count(*)::integer FROM unresolved_mutations) AS unresolved_mutation_count,
            (SELECT min(occurred_at) FROM unresolved_mutations) AS oldest_unresolved_mutation_at,
            (SELECT latest_occurred_at FROM account_mutation_summary) AS latest_mutation_at,
            jsonb_build_object(
              'decision', CASE
                WHEN decision_meta.cycle_id IS NOT NULL THEN decision_meta.observability_decision
                WHEN decision.cycle_id IS NULL THEN NULL
                ELSE jsonb_build_object(
                  'createdAt', to_char(decision.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'marketDataObservedAt', decision.market_data_observed_at,
                  'barCount', coalesce((decision.bar_count #>> '{}')::integer, 0),
                  'quoteCount', coalesce((decision.quote_count #>> '{}')::integer, 0),
                  'tradeCount', coalesce((decision.trade_count #>> '{}')::integer, 0),
                  'targetPlanStatus', decision.target_plan_status,
                  'candidateScreen', CASE
                    WHEN decision.strategy_decision_schema_version = 'bayn.jev-entry-target.v7'
                      AND jsonb_typeof(decision.batch_result_candidates) = 'array'
                      AND jsonb_typeof(decision.batch_plan_candidates) = 'array'
                    THEN (
                      SELECT jsonb_build_object(
                        'screenedCount', count(*),
                        'requestedSymbols', coalesce(jsonb_agg(candidate->>'symbol' ORDER BY candidate->>'symbol')
                          FILTER (WHERE candidate->>'status' = 'REQUESTED'), '[]'::jsonb),
                        'excludedSymbols', coalesce(jsonb_object_agg(candidate->>'symbol', candidate->>'reason')
                          FILTER (WHERE candidate->>'status' = 'EXCLUDED'), '{}'::jsonb),
                        'receivedSymbols', (
                          SELECT coalesce(jsonb_agg(result->>'symbol' ORDER BY result->>'symbol'), '[]'::jsonb)
                          FROM jsonb_array_elements(decision.batch_result_candidates) result
                          WHERE result #>> '{receipt,outcome,completion,jev,status}' = 'RECEIVED'
                        )
                      )
                      FROM jsonb_array_elements(decision.batch_plan_candidates) candidate
                    )
                  END,
                  'targetPlanReason', CASE
                    WHEN decision.target_plan_status = 'NO_TRADE'
                      AND decision.entry_restriction = 'P2_SHADOW_ONLY'
                    THEN 'P2_SHADOW_ONLY'
                    WHEN decision.target_plan_status = 'NO_TRADE'
                      AND decision.strategy_decision_schema_version IN ('bayn.jev-entry-target.v6', 'bayn.jev-entry-target.v7', 'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
                      AND decision.entry_plan_rejections <> '{}'::jsonb
                    THEN CASE
                      WHEN EXISTS (
                        SELECT 1 FROM jsonb_each_text(decision.entry_plan_rejections) reason
                        WHERE reason.value IS NULL OR reason.value NOT IN (
                          'MODEL_WAIT', 'MODEL_AVOID', 'MODEL_SETUP_UNSUPPORTED', 'NO_FUNDED_CANDIDATES', 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
                        )
                      ) THEN NULL
                      WHEN EXISTS (
                        SELECT 1 FROM jsonb_each_text(decision.entry_plan_rejections) reason
                        WHERE reason.value IN ('MODEL_WAIT', 'MODEL_AVOID', 'MODEL_SETUP_UNSUPPORTED', 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
                      ) THEN 'JEV_MODEL_ABSTAINED'
                      ELSE 'JEV_NO_FUNDED_CANDIDATES'
                    END
                    ELSE decision.target_plan_reason
                  END,
                  'targetCount', (
                    SELECT count(*)::integer
                    FROM jsonb_array_elements(coalesce(decision.target_plan_targets, '[]'::jsonb)) AS target
                    WHERE (target ->> 'currentQuantityAtoms')::numeric <>
                      (target ->> 'targetQuantityAtoms')::numeric
                  ),
                  'orderedIntentCount', coalesce(jsonb_array_length(decision.ordered_intent_ids), 0),
                  'dispatchable', coalesce((decision.dispatchable #>> '{}')::boolean, false),
                  'riskBlockReason', decision.risk_block_reason_codes ->> 0,
                  'riskBlockReasonCount', coalesce(jsonb_array_length(decision.risk_block_reason_codes), 0)
                )
              END,
              'intentCount', (SELECT intent_count FROM cycle_intent_summary),
              'plannedIntentCount', (SELECT planned_intent_count FROM cycle_intent_summary),
              'approvedIntentCount', (SELECT approved_intent_count FROM cycle_intent_summary),
              'ioStartedIntentCount', (SELECT io_started_intent_count FROM cycle_intent_summary),
              'acknowledgedIntentCount', (SELECT acknowledged_intent_count FROM cycle_intent_summary),
              'unknownIntentCount', (SELECT unknown_intent_count FROM cycle_intent_summary),
              'terminalIntentCount', (SELECT terminal_intent_count FROM cycle_intent_summary),
              'recoveredIntentCount', (SELECT recovered_intent_count FROM cycle_intent_summary),
              'filledIntentCount', (SELECT filled_intent_count FROM cycle_intent_summary),
              'canceledIntentCount', (SELECT canceled_intent_count FROM cycle_intent_summary),
              'expiredIntentCount', (SELECT expired_intent_count FROM cycle_intent_summary),
              'rejectedIntentCount', (SELECT rejected_intent_count FROM cycle_intent_summary),
              'blockedIntentCount', (SELECT blocked_intent_count FROM cycle_intent_summary),
              'orderCount', (SELECT order_count FROM cycle_order_summary),
              'openOrderCount', (SELECT open_order_count FROM cycle_order_summary),
              'filledOrderCount', (SELECT filled_order_count FROM cycle_order_summary),
              'executedOrderCount', (SELECT executed_order_count FROM cycle_fill_summary),
              'canceledOrderCount', (SELECT canceled_order_count FROM cycle_order_summary),
              'expiredOrderCount', (SELECT expired_order_count FROM cycle_order_summary),
              'rejectedOrderCount', (SELECT rejected_order_count FROM cycle_order_summary),
              'fillCount', (SELECT fill_count FROM cycle_fill_summary),
              'buyFillCount', (SELECT buy_fill_count FROM cycle_fill_summary),
              'sellFillCount', (SELECT sell_fill_count FROM cycle_fill_summary),
              'latestIntentAt', (SELECT latest_intent_at FROM cycle_intent_summary),
              'latestOrderAt', (SELECT latest_order_at FROM cycle_order_summary),
              'latestFillAt', (SELECT latest_fill_at FROM cycle_fill_summary),
              'maximumIntentToSubmitLatencyMs', (SELECT max_intent_to_submit_ms FROM cycle_latency_summary),
              'maximumOrderAcknowledgementLatencyMs', (SELECT max_acknowledgement_ms FROM cycle_latency_summary),
              'maximumOrderObservationLatencyMs', (SELECT max_order_observation_ms FROM cycle_latency_summary),
              'maximumIntentToBrokerFillLatencyMs', (SELECT max_intent_to_broker_fill_ms FROM cycle_latency_summary),
              'maximumFillLatencyMs', (SELECT max_fill_observation_ms FROM cycle_latency_summary),
              'maximumFillIngestionLatencyMs', (SELECT max_fill_ingestion_ms FROM cycle_latency_summary),
              'latencyClockRegressionCount', (SELECT clock_regression_count FROM cycle_latency_summary),
              'positionSnapshotObservedAt', (
                SELECT to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                FROM latest_position_snapshot
              ),
              'positionCount', CASE
                WHEN EXISTS (SELECT 1 FROM latest_position_snapshot)
                THEN (SELECT count(*)::integer FROM current_positions WHERE quantity_atoms <> 0)
                ELSE NULL
              END,
              'grossExposureMicros', CASE
                WHEN EXISTS (SELECT 1 FROM latest_position_snapshot)
                THEN coalesce((SELECT sum(abs(market_value_micros)) FROM current_positions), 0)::text
                ELSE NULL
              END,
              'netExposureMicros', CASE
                WHEN EXISTS (SELECT 1 FROM latest_position_snapshot)
                THEN coalesce((SELECT sum(market_value_micros) FROM current_positions), 0)::text
                ELSE NULL
              END,
              'unrealizedPnlMicros', CASE
                WHEN EXISTS (SELECT 1 FROM latest_position_snapshot)
                THEN coalesce((SELECT sum(unrealized_pnl_micros) FROM current_positions), 0)::text
                ELSE NULL
              END,
              'accountObservedAt', (
                SELECT to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                FROM latest_account_snapshot
              ),
              'cashMicros', (SELECT cash_micros::text FROM latest_account_snapshot),
              'equityMicros', (SELECT equity_micros::text FROM latest_account_snapshot),
              'buyingPowerMicros', (SELECT buying_power_micros::text FROM latest_account_snapshot)
            ) AS execution_funnel,
            (SELECT fill_count FROM fill_summary) AS accounting_fill_count,
            (SELECT transaction_count FROM accounting_summary) AS accounting_transaction_count,
            (SELECT receipt_count FROM accounting_summary) AS accounting_receipt_count,
            (SELECT realized_close_count FROM accounting_summary) AS accounting_realized_close_count,
            (SELECT unaccounted_fill_count FROM fill_summary) AS unaccounted_fill_count,
            (SELECT unreceipted_transaction_count FROM accounting_summary) AS unreceipted_transaction_count,
            (SELECT gross_realized_pnl_micros FROM accounting_summary)::text
              AS accounting_gross_realized_pnl_micros,
            ((SELECT fee_micros FROM accounting_summary)
              - (SELECT net_amount_micros FROM selected_broker_fee_cash) + (SELECT coin_cost_micros FROM selected_broker_fee_cash))::text
              AS accounting_execution_fees_micros,
            ((SELECT net_realized_pnl_micros FROM accounting_summary)
              + (SELECT net_amount_micros FROM selected_broker_fee_cash) - (SELECT coin_cost_micros FROM selected_broker_fee_cash))::text
              AS accounting_net_realized_pnl_after_execution_fees_micros,
            (SELECT created_at FROM latest_performance_receipt) AS performance_receipt_created_at,
            (SELECT authority_generation_hash FROM latest_performance_receipt) AS performance_authority_generation_hash,
            (SELECT document -> 'bindings' -> 'source' ->> 'sourceRevision' FROM latest_performance_receipt)
              AS performance_source_revision,
            (SELECT document -> 'window' ->> 'openedAt' FROM latest_performance_receipt)
              AS performance_window_opened_at,
            (SELECT document -> 'window' ->> 'closedAt' FROM latest_performance_receipt)
              AS performance_window_closed_at,
            (SELECT document -> 'evidence' ->> 'status' FROM latest_performance_receipt)
              AS performance_evidence_status,
            (SELECT document ->> 'profitability' FROM latest_performance_receipt)
              AS performance_profitability,
            (SELECT document -> 'totals' ->> 'grossRealizedPnlMicros' FROM latest_performance_receipt)
              AS performance_gross_realized_pnl_micros,
            (SELECT document -> 'totals' ->> 'brokerExecutionFeesMicros' FROM latest_performance_receipt)
              AS performance_broker_execution_fees_micros,
            (SELECT document -> 'totals' ->> 'otherChargedCostsMicros' FROM latest_performance_receipt)
              AS performance_other_charged_costs_micros,
            (SELECT document -> 'totals' ->> 'netRealizedPnlAfterCostsMicros' FROM latest_performance_receipt)
              AS performance_net_realized_pnl_after_costs_micros,
            (SELECT document -> 'totals' -> 'netRealizedReturn' ->> 'decimal' FROM latest_performance_receipt)
              AS performance_net_realized_return_decimal,
            (SELECT (document -> 'counts' ->> 'completedExecutionCount')::integer FROM latest_performance_receipt)
              AS performance_completed_execution_count,
            (SELECT (document -> 'counts' ->> 'realizedCloseCount')::integer FROM latest_performance_receipt)
              AS performance_realized_close_count,
            (SELECT (document -> 'reconciliationProof' ->> 'accountingReceiptsExact')::boolean FROM latest_performance_receipt)
              AS performance_accounting_receipts_exact,
            (SELECT (document -> 'reconciliationProof' ->> 'ledgerExact')::boolean FROM latest_performance_receipt)
              AS performance_ledger_exact,
            (SELECT history_fp FROM history_cache_status) AS _history_fp,
            (SELECT hit FROM history_cache_status) AS _history_hit,
            (SELECT fee_micros FROM accounting_summary)::text AS _history_fee_micros,
            (SELECT net_realized_pnl_micros FROM accounting_summary)::text AS _history_net_realized_pnl_micros,
            to_char((SELECT latest_occurred_at FROM account_mutation_summary) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              AS _history_latest_mutation_at
          FROM (VALUES (true)) AS singleton(seed)
          LEFT JOIN current_cycle AS current ON true
          LEFT JOIN last_cycle AS last ON true
          LEFT JOIN authority_state AS authority ON authority.singleton
          LEFT JOIN latest_reconciliation AS reconciliation ON true
          LEFT JOIN observed_decision AS decision ON true
          LEFT JOIN observed_decision_meta AS decision_meta ON true
        `.pipe(
            Effect.mapError((cause) =>
              isSqlError(cause)
                ? readError('query', 'autonomous cycle observability query failed', cause)
                : readError('query', 'autonomous cycle observability failed unexpectedly', cause),
            ),
            Effect.flatMap((rawRows) => {
              const { publicRows, rawHistoryMeta } = extractPublicRowsAndHistoryMeta(rawRows)
              return Effect.fromResult(decodeCycleObservabilityProjectionRows(publicRows)).pipe(
                Effect.mapError((cause) =>
                  readError('decode', 'autonomous cycle observability decoding failed', cause),
                ),
                Effect.flatMap(([row]) =>
                  Effect.fromResult(projectCycleObservabilityRow(row)).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (row.selected_account_id === null) return
                        accountHintByRunId.set(runId, row.selected_account_id)
                        if (rawHistoryMeta === undefined) return
                        const decodedMeta = decodeInternalHistoryMeta(rawHistoryMeta)
                        if (Result.isFailure(decodedMeta)) return
                        const meta = decodedMeta.success
                        if (meta._history_hit || meta._history_fp === null) return
                        historyByAccount.set(row.selected_account_id, {
                          accountId: row.selected_account_id,
                          fp: meta._history_fp,
                          transactionCount: row.accounting_transaction_count,
                          receiptCount: row.accounting_receipt_count,
                          realizedCloseCount: row.accounting_realized_close_count,
                          unreceiptedTransactionCount: row.unreceipted_transaction_count,
                          grossRealizedPnlMicros: row.accounting_gross_realized_pnl_micros,
                          feeMicros: meta._history_fee_micros,
                          netRealizedPnlMicros: meta._history_net_realized_pnl_micros,
                          fillCount: row.accounting_fill_count,
                          unaccountedFillCount: row.unaccounted_fill_count,
                          mutationEventCount: row.mutation_event_count,
                          mutationRecoveryFoundCount: row.mutation_recovery_found_count,
                          latestMutationAtText: meta._history_latest_mutation_at,
                        })
                      }),
                    ),
                  ),
                ),
              )
            }),
          )
        }),
      )

    return { read } satisfies CycleObservabilityShape
  })

export const CycleObservabilityLive = (concurrency: CycleConcurrency | null) =>
  Layer.effect(CycleObservability, makeCycleObservability(concurrency))
