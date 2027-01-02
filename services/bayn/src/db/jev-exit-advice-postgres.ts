import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Option, Result, Schema } from 'effect'

import { operationalError } from '../errors'
import {
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JevExitAdviceEvaluationReceiptSchema,
  JevExitAdviceEvaluationRequestSchema,
  JevExitAdviceStore,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import {
  deriveJevExitConsultationOutcome,
  deriveJevHttpStatusRow,
  summarizeJevConsultations,
  summarizeJevHttpStatusByPurpose,
  type JevConsultationOutcomeRecord,
  type JevConsultationSummary,
  type JevHttpStatusByPurposeSummary,
  type JevHttpStatusRow,
} from '../jev/exit-advice-reporting'
import { JevResolutionSchema } from '../jev/resolution'
import { UtcDatabaseInstantSchema, strictParseOptions } from '../schemas'
import { parseUtcMillis } from '../time'

const EXIT_ADVICE_STATEMENT_TIMEOUT = '5000ms'
const EXIT_ADVICE_LOCK_TIMEOUT = '2000ms'
const MAX_TRACKED_POSITION_HISTORIES = 256

const HistoryRowSchema = Schema.Struct({
  evaluationCount: Schema.Int,
  latestCheckpointMinuteEndAt: Schema.NullOr(UtcDatabaseInstantSchema),
})
const decodeHistoryRows = Schema.decodeUnknownEffect(Schema.Tuple([HistoryRowSchema]), strictParseOptions)

const persistError = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'jev-exit-advice',
    message: 'Jev exit advice evidence could not be durably persisted',
    cause,
  })

const positionKey = (cycleId: string, entryDecisionHash: string, symbol: string): string =>
  `${cycleId}:${entryDecisionHash}:${symbol}`

const maxInstant = (left: string | null, right: string | null): string | null => {
  if (left === null) return right
  if (right === null) return left
  return left >= right ? left : right
}

export const recordedExitAuthorization = (
  sql: PgClient.PgClient,
  binding: {
    readonly cycleId: string
    readonly authorityGenerationHash: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt: string
    readonly requestId: string
    readonly receiptHash: string
    readonly factsHash: string
    readonly policyHash: string
    readonly subreason: string
  },
) => sql`EXISTS (
  SELECT 1 FROM jev_exit_advice_claims claim
  JOIN jev_exit_advice_evaluations decision USING (request_id)
  JOIN jev_evaluation_requests request USING (request_id)
  JOIN jev_evaluation_receipts receipt USING (request_id)
  JOIN jev_evaluation_resolutions resolution USING (request_id,receipt_hash)
  WHERE claim.request_id=${binding.requestId}
    AND claim.cycle_id=${binding.cycleId} AND request.cycle_id=claim.cycle_id
    AND claim.symbol=${binding.symbol} AND request.symbol=claim.symbol
    AND claim.entry_decision_hash=${binding.entryDecisionHash}
    AND claim.checkpoint_minute_end_at=${binding.checkpointMinuteEndAt}::timestamptz
    AND request.authority_generation_hash=${binding.authorityGenerationHash}
    AND decision.action='EXIT' AND decision.subreason=${binding.subreason}
    AND decision.facts_hash=${binding.factsHash} AND decision.policy_hash=${binding.policyHash}
    AND receipt.receipt_hash=${binding.receiptHash} AND receipt.payload #>> '{outcome,status}'='RECEIVED'
    AND resolution.payload->>'status'='RECORDED'
)`

export const makeJevExitAdviceStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const historyCache = new Map<string, JevExitAdvicePositionHistory>()

  const rememberHistory = (key: string, next: JevExitAdvicePositionHistory): void => {
    const existing = historyCache.get(key)
    const merged: JevExitAdvicePositionHistory =
      existing === undefined
        ? next
        : {
            evaluationCount: Math.max(existing.evaluationCount, next.evaluationCount),
            latestCheckpointMinuteEndAt: maxInstant(
              existing.latestCheckpointMinuteEndAt,
              next.latestCheckpointMinuteEndAt,
            ),
          }
    if (existing !== undefined) {
      historyCache.delete(key)
    } else if (historyCache.size >= MAX_TRACKED_POSITION_HISTORIES) {
      const oldest = historyCache.keys().next()
      if (oldest.done !== true) historyCache.delete(oldest.value)
    }
    historyCache.set(key, merged)
  }

  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* persistError('Jev exit advice must commit independently before inference or exit dispatch')
    }
  })

  const readPositionHistoryTx = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
  }): Effect.Effect<JevExitAdvicePositionHistory, ReturnType<typeof persistError>> =>
    sql`
      SELECT count(*)::integer AS "evaluationCount",
        to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "latestCheckpointMinuteEndAt"
      FROM jev_exit_advice_claims
      WHERE cycle_id = ${input.cycleId}
        AND entry_decision_hash = ${input.entryDecisionHash}
        AND symbol = ${input.symbol}
    `.pipe(
      Effect.flatMap(decodeHistoryRows),
      Effect.map(([row]) => ({
        evaluationCount: row.evaluationCount,
        latestCheckpointMinuteEndAt: row.latestCheckpointMinuteEndAt,
      })),
      Effect.mapError(persistError),
    )

  const readPositionHistory = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt?: string
  }): Effect.Effect<JevExitAdvicePositionHistory, ReturnType<typeof persistError>> => {
    const key = positionKey(input.cycleId, input.entryDecisionHash, input.symbol)
    const cached = historyCache.get(key)
    if (
      cached !== undefined &&
      (cached.evaluationCount >= JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION ||
        (input.checkpointMinuteEndAt !== undefined &&
          !isJevExitAdviceCooldownElapsed(cached, input.checkpointMinuteEndAt)))
    ) {
      historyCache.delete(key)
      historyCache.set(key, cached)
      return Effect.succeed(cached)
    }
    return sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL statement_timeout = '5000ms'`
          return yield* readPositionHistoryTx(input)
        }),
      )
      .pipe(
        Effect.tap((fresh) => Effect.sync(() => rememberHistory(key, fresh))),
        Effect.mapError(persistError),
      )
  }

  const claimRequest = (input: {
    readonly request: typeof JevExitAdviceEvaluationRequestSchema.Type
    readonly entryDecisionHash: string
    readonly checkpointMinuteEndAt: string
  }) =>
    Effect.gen(function* () {
      yield* requireAutocommit
      const request = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationRequestSchema,
        strictParseOptions,
      )(input.request)
      const checkpointMs = parseUtcMillis(input.checkpointMinuteEndAt)
      const observedMs = parseUtcMillis(request.observedAt)
      if (checkpointMs === undefined || observedMs === undefined || checkpointMs > observedMs) {
        return yield* persistError('Exit advice checkpoint minute must be a valid UTC instant at or before observedAt')
      }
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL statement_timeout = '5000ms'`
          yield* sql`SET LOCAL lock_timeout = '2000ms'`
          const [lock] = yield* sql<{ acquired: boolean }>`
            SELECT pg_try_advisory_xact_lock(
              hashtextextended(${`bayn.jev-exit-advice.v1:${request.cycleId}:${input.entryDecisionHash}:${request.symbol}`}, 0)
            ) AS acquired
          `
          if (lock?.acquired !== true) return { status: 'CONTENDED' as const }
          const previous = yield* readPositionHistoryTx({
            entryDecisionHash: input.entryDecisionHash,
            cycleId: request.cycleId,
            symbol: request.symbol,
          })
          if (!isJevExitAdviceCooldownElapsed(previous, input.checkpointMinuteEndAt)) {
            return { status: 'DUPLICATE' as const, history: previous }
          }
          yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${request.requestId}, ${request.cycleId}, ${request.authorityGenerationHash}, ${sql.json(request)})`
          yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id,entry_decision_hash,symbol,checkpoint_minute_end_at,request_id)
            VALUES (${request.cycleId},${input.entryDecisionHash},${request.symbol},${input.checkpointMinuteEndAt}::timestamptz,${request.requestId})`
          return {
            status: 'CLAIMED' as const,
            history: {
              evaluationCount: previous.evaluationCount + 1,
              latestCheckpointMinuteEndAt: input.checkpointMinuteEndAt,
            },
          }
        }),
      )
      if (outcome.status === 'CLAIMED' || outcome.status === 'DUPLICATE') {
        rememberHistory(positionKey(request.cycleId, input.entryDecisionHash, request.symbol), outcome.history)
      }
      return outcome.status === 'CLAIMED' ? ('CLAIMED' as const) : ('DUPLICATE' as const)
    }).pipe(Effect.mapError(persistError))

  const recordOutcome = (input: JevExitAdviceStoreRecordOutcomeInput) =>
    Effect.gen(function* () {
      yield* requireAutocommit
      const request = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationRequestSchema,
        strictParseOptions,
      )(input.request)
      const receipt = yield* Schema.decodeUnknownEffect(
        JevExitAdviceEvaluationReceiptSchema,
        strictParseOptions,
      )(input.receipt)
      const resolution = yield* Schema.decodeUnknownEffect(JevResolutionSchema, strictParseOptions)(input.resolution)
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL statement_timeout = '5000ms'`
          yield* sql`SET LOCAL lock_timeout = '2000ms'`
          const [claimed] = yield* sql`
            SELECT 1 FROM jev_exit_advice_claims claim
            JOIN jev_evaluation_requests request USING (request_id)
            WHERE claim.request_id=${request.requestId} AND claim.cycle_id=${request.cycleId}
              AND claim.entry_decision_hash=${input.entryDecisionHash} AND claim.symbol=${request.symbol}
              AND claim.checkpoint_minute_end_at=${input.checkpointMinuteEndAt}::timestamptz
              AND request.payload=${sql.json(request)}
          `
          if (claimed === undefined || (input.action === 'EXIT' && receipt.outcome.status !== 'RECEIVED'))
            return yield* persistError('Advice receipt must match its position and committed request')
          yield* sql`
            INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
            VALUES (${request.requestId}, ${receipt.receiptHash}, ${sql.json(receipt)})
          `
          yield* sql`
            INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
            VALUES (${request.requestId}, ${resolution.resolutionHash}, ${sql.json(resolution)})
          `
          yield* sql`
            INSERT INTO jev_exit_advice_evaluations (request_id, facts_hash, policy_hash, action, subreason, evaluated_at)
            VALUES (${request.requestId},${input.factsHash},${input.policyHash},${input.action},${input.subreason},${receipt.completedAt}::timestamptz)
          `
        }),
      )
    }).pipe(Effect.mapError(persistError), Effect.asVoid)

  return {
    readPositionHistory,
    claimRequest,
    recordOutcome,
  } satisfies JevExitAdviceStore['Service']
})

export const JevExitAdviceStoreLive = Layer.effect(JevExitAdviceStore, makeJevExitAdviceStore)

export const exitAdviceStoreTimeouts = Object.freeze({
  statementTimeout: EXIT_ADVICE_STATEMENT_TIMEOUT,
  lockTimeout: EXIT_ADVICE_LOCK_TIMEOUT,
  maxTrackedPositionHistories: MAX_TRACKED_POSITION_HISTORIES,
})

const ConsultationJoinRowSchema = Schema.Struct({
  requestId: Schema.String,
  symbol: Schema.String,
  checkpointMinuteEndAt: UtcDatabaseInstantSchema,
  request: JevExitAdviceEvaluationRequestSchema,
  receipt: Schema.NullOr(JevExitAdviceEvaluationReceiptSchema),
  action: Schema.NullOr(Schema.Literals(['HOLD', 'EXIT'])),
  subreason: Schema.NullOr(Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])),
  actionTaken: Schema.Boolean,
})
const decodeConsultationJoinRows = Schema.decodeUnknownEffect(
  Schema.Array(ConsultationJoinRowSchema),
  strictParseOptions,
)

const HttpStatusJoinRowSchema = Schema.Struct({
  request: Schema.Unknown,
  receipt: Schema.NullOr(Schema.Unknown),
})
const decodeHttpStatusJoinRows = Schema.decodeUnknownEffect(Schema.Array(HttpStatusJoinRowSchema), strictParseOptions)

const REQUIRED_CONSULTATION_METRIC_TABLES = [
  'public.jev_evaluation_requests',
  'public.jev_evaluation_receipts',
  'public.jev_exit_advice_claims',
  'public.jev_exit_advice_evaluations',
  'public.autonomous_cycle_paper_closures',
  'public.autonomous_cycle_paper_close_replans',
] as const

export type JevSessionConsultationMetrics =
  | {
      readonly status: 'AVAILABLE'
      readonly jevConsultations: JevConsultationSummary
      readonly jevHttpStatusByPurpose: JevHttpStatusByPurposeSummary
    }
  | {
      readonly status: 'UNAVAILABLE'
      readonly reason: 'INSUFFICIENT_PRIVILEGES'
      readonly missingTables: readonly string[]
    }

/**
 * Read truthful MANAGE consultation outcomes (joined on `request_id` across request, receipt,
 * evaluation, and recorded closures) and HTTP status counts by purpose.
 * Returns explicit `UNAVAILABLE` without failing when the caller role (e.g. `bayn_audit_ro`)
 * lacks SELECT grants on any required table.
 */
export const readJevConsultationMetrics = (
  sql: PgClient.PgClient,
  accountId: string,
  sessionDate: string,
  endAt: Date | string,
): Effect.Effect<JevSessionConsultationMetrics, ReturnType<typeof persistError>> =>
  Effect.gen(function* () {
    const [privilege] = yield* sql<{
      readonly jev_evaluation_requests: boolean
      readonly jev_evaluation_receipts: boolean
      readonly jev_exit_advice_claims: boolean
      readonly jev_exit_advice_evaluations: boolean
      readonly autonomous_cycle_paper_closures: boolean
      readonly autonomous_cycle_paper_close_replans: boolean
    }>`
      SELECT
        has_table_privilege('public.jev_evaluation_requests', 'SELECT') AS jev_evaluation_requests,
        has_table_privilege('public.jev_evaluation_receipts', 'SELECT') AS jev_evaluation_receipts,
        has_table_privilege('public.jev_exit_advice_claims', 'SELECT') AS jev_exit_advice_claims,
        has_table_privilege('public.jev_exit_advice_evaluations', 'SELECT') AS jev_exit_advice_evaluations,
        has_table_privilege('public.autonomous_cycle_paper_closures', 'SELECT') AS autonomous_cycle_paper_closures,
        has_table_privilege('public.autonomous_cycle_paper_close_replans', 'SELECT') AS autonomous_cycle_paper_close_replans
    `
    const missingTables: string[] =
      privilege === undefined
        ? [...REQUIRED_CONSULTATION_METRIC_TABLES]
        : [
            ...(privilege.jev_evaluation_requests === true ? [] : ['public.jev_evaluation_requests']),
            ...(privilege.jev_evaluation_receipts === true ? [] : ['public.jev_evaluation_receipts']),
            ...(privilege.jev_exit_advice_claims === true ? [] : ['public.jev_exit_advice_claims']),
            ...(privilege.jev_exit_advice_evaluations === true ? [] : ['public.jev_exit_advice_evaluations']),
            ...(privilege.autonomous_cycle_paper_closures === true ? [] : ['public.autonomous_cycle_paper_closures']),
            ...(privilege.autonomous_cycle_paper_close_replans === true
              ? []
              : ['public.autonomous_cycle_paper_close_replans']),
          ]
    if (missingTables.length > 0) {
      return {
        status: 'UNAVAILABLE' as const,
        reason: 'INSUFFICIENT_PRIVILEGES' as const,
        missingTables,
      }
    }

    const joinedRows = yield* sql`
      SELECT
        claim.request_id AS "requestId",
        claim.symbol AS symbol,
        to_char(claim.checkpoint_minute_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "checkpointMinuteEndAt",
        req.payload AS request,
        rec.payload AS receipt,
        ev.action AS action,
        ev.subreason AS subreason,
        (
          EXISTS (
            SELECT 1 FROM autonomous_cycle_paper_closures cl
            WHERE cl.cycle_id = claim.cycle_id
              AND cl.created_at < ${endAt}
              AND cl.document #>> '{document,strategyDecision,reason}' = 'JEV_EXIT_ADVICE'
              AND cl.document #>> '{document,strategyDecision,evidence,trigger,advice,requestId}' = claim.request_id
          )
          OR EXISTS (
            SELECT 1 FROM autonomous_cycle_paper_close_replans rp
            WHERE rp.cycle_id = claim.cycle_id
              AND rp.created_at < ${endAt}
              AND rp.document #>> '{document,strategyDecision,reason}' = 'JEV_EXIT_ADVICE'
              AND rp.document #>> '{document,strategyDecision,evidence,trigger,advice,requestId}' = claim.request_id
          )
        ) AS "actionTaken"
      FROM jev_exit_advice_claims claim
      JOIN autonomous_cycles c ON c.cycle_id = claim.cycle_id
      JOIN jev_evaluation_requests req ON req.request_id = claim.request_id
      LEFT JOIN jev_evaluation_receipts rec
        ON rec.request_id = claim.request_id
        AND (rec.payload->>'completedAt')::timestamptz < ${endAt}
      LEFT JOIN jev_exit_advice_evaluations ev
        ON ev.request_id = claim.request_id
        AND ev.evaluated_at < ${endAt}
      WHERE c.account_id = ${accountId}
        AND c.execution_session_date = ${sessionDate}::date
        AND (req.payload->>'observedAt')::timestamptz < ${endAt}
      ORDER BY claim.checkpoint_minute_end_at ASC, claim.symbol ASC, claim.request_id ASC
    `.pipe(Effect.flatMap(decodeConsultationJoinRows))

    const records: JevConsultationOutcomeRecord[] = []
    for (const row of joinedRows) {
      const derived = deriveJevExitConsultationOutcome({
        request: row.request,
        checkpointMinuteEndAt: row.checkpointMinuteEndAt,
        receipt: row.receipt,
        evaluation:
          row.action === null ? null : { requestId: row.requestId, action: row.action, subreason: row.subreason },
        actionTaken: row.actionTaken,
        asOf: endAt,
      })
      if (Result.isFailure(derived)) return yield* persistError(derived.failure)
      records.push(derived.success)
    }

    const httpRowsRaw = yield* sql`
      SELECT
        req.payload AS request,
        rec.payload AS receipt
      FROM jev_evaluation_requests req
      JOIN autonomous_cycles c ON c.cycle_id = req.cycle_id
      LEFT JOIN jev_evaluation_receipts rec
        ON rec.request_id = req.request_id
        AND (rec.payload->>'completedAt')::timestamptz < ${endAt}
      WHERE c.account_id = ${accountId}
        AND c.execution_session_date = ${sessionDate}::date
        AND (req.payload->>'observedAt')::timestamptz < ${endAt}
      ORDER BY req.request_id ASC
    `.pipe(Effect.flatMap(decodeHttpStatusJoinRows))

    const httpRows: JevHttpStatusRow[] = []
    for (const row of httpRowsRaw) {
      const derived = deriveJevHttpStatusRow(row)
      if (derived !== null) httpRows.push(derived)
    }

    return {
      status: 'AVAILABLE' as const,
      jevConsultations: summarizeJevConsultations(records),
      jevHttpStatusByPurpose: summarizeJevHttpStatusByPurpose(httpRows),
    }
  }).pipe(Effect.mapError(persistError))
