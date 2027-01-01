import { PgClient } from '@effect/sql-pg'
import { Clock, Context, Effect, Result, Schema } from 'effect'

import { canonicalHashV1Result } from './hash'
import { InferenceCostError } from './inference-costs'
import {
  makeJevTerminalBatchSettlementCursor,
  settleExpiredTerminalJevBatches,
  type JevTerminalBatchSettlementCursor,
} from './db/jev-batch-postgres'
import {
  decodeInferenceExpenseQuote,
  inferenceExpenseBatchSize,
  inferenceExpenseCoverageFrom,
  makeInferenceExpenseQuoteDecoder,
  InferenceExpenseSourceSchema,
  verifyPendingInferenceExpenses,
  type InferenceExpenseQuote,
} from './inference-expense'
import { IsoDateSchema, Sha256Schema, UtcDatabaseInstantSchema, UtcInstantSchema, strictParseOptions } from './schemas'
import { makeJevInferenceWorkStore } from './db/jev-inference-work-postgres'
import { utcInstantFromEpochMillis } from './time'

const FrozenRowSchema = Schema.Struct({
  quoteHash: Sha256Schema,
  payload: Schema.Unknown,
  source: InferenceExpenseSourceSchema,
})
const ReportRowSchema = Schema.Struct({
  quoteHash: Sha256Schema,
  payload: Schema.Unknown,
  verifiedAt: Schema.NullOr(UtcInstantSchema),
})

export const decodeInferenceExpenseSessionRows = (input: unknown, sessionDate: string) =>
  Effect.gen(function* () {
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(ReportRowSchema), strictParseOptions)(input)
    const decodeQuote = makeInferenceExpenseQuoteDecoder()
    return yield* Effect.forEach(rows, (row) => {
      const decoded = decodeQuote(row.payload)
      if (Result.isFailure(decoded)) return Effect.fail(decoded.failure)
      const quote = decoded.success
      if (quote.quoteHash !== row.quoteHash || quote.sessionDate !== sessionDate)
        return Effect.fail(new InferenceCostError({ message: 'Inference expense session quote identity differs' }))
      return Effect.succeed({ quote, verifiedAt: row.verifiedAt })
    })
  })

export const makeInferenceExpenseStore = (
  sql: PgClient.PgClient,
  accountId: string,
  coverageFrom = inferenceExpenseCoverageFrom,
  settlementCursor: JevTerminalBatchSettlementCursor = makeJevTerminalBatchSettlementCursor(accountId),
) => {
  const source = sql`jsonb_build_object(
    'accountId', cycle.account_id, 'sessionDate', cycle.execution_session_date::text,
    'asOf', to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'requestId', request.request_id, 'cycleId', request.cycle_id,
    'authorityGenerationHash', request.authority_generation_hash,
    'request', request.payload, 'receipt', receipt.payload, 'resolution', resolution.payload, 'handoff', handoff.payload
  ) || CASE WHEN chart_claim.request_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
    'chartCheckpoint', jsonb_build_object('claim', chart_claim.payload, 'terminal', chart_terminal.payload)) END ||
    CASE WHEN request.schema_version='bayn.jev-evaluation-request.v3' THEN jsonb_build_object('stagedCheckpoint',jsonb_build_object(
      'claims',COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C") FROM jev_staged_dispatch_claims WHERE request_id=request.request_id),'[]'::jsonb),
      'terminals',COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C") FROM jev_staged_terminal_receipts WHERE request_id=request.request_id),'[]'::jsonb),
      'skips',COALESCE((SELECT jsonb_agg(payload ORDER BY stage COLLATE "C") FROM jev_staged_skip_receipts WHERE request_id=request.request_id),'[]'::jsonb)
    )) ELSE '{}'::jsonb END`
  // Freeze the covered revisions before locking. Never wait on a Jev receipt writer or
  // delete a newer revision that became visible while acquiring the cleanup lock.
  const retireCoveredSources = (requestIds?: readonly string[]) =>
    sql`
    WITH scoped AS MATERIALIZED (
      SELECT pending.request_id, pending.revision
      FROM inference_expense_source_pending AS pending
      WHERE pending.account_id = ${accountId}
        AND pending.execution_session_date >= ${coverageFrom}::date
        AND ${requestIds === undefined ? sql`TRUE` : sql`pending.request_id = ANY(${requestIds}::text[])`}
    ), covered AS MATERIALIZED (
      SELECT scoped.request_id, scoped.revision
      FROM scoped
      WHERE NOT inference_expense_source_needs_quotes(scoped.request_id)
    ), unlocked AS MATERIALIZED (
      SELECT covered.request_id, covered.revision
      FROM covered JOIN inference_expense_source_pending AS current_source USING (request_id, revision)
      FOR UPDATE OF current_source SKIP LOCKED
    )
    DELETE FROM inference_expense_source_pending AS pending USING unlocked
    WHERE pending.request_id = unlocked.request_id AND pending.revision = unlocked.revision
  `.pipe(Effect.asVoid)
  // Evaluate pending sources once per batch: retire already-covered rows via SKIP LOCKED
  // and return the next uncovered batch in a single round-trip without double-evaluating
  // inference_expense_source_needs_quotes().
  const newSources = sql<Record<string, unknown>>`
    WITH scoped AS MATERIALIZED (
      SELECT pending.request_id, pending.revision
      FROM inference_expense_source_pending AS pending
      WHERE pending.account_id = ${accountId}
        AND pending.execution_session_date >= ${coverageFrom}::date
    ), evaluated AS MATERIALIZED (
      SELECT scoped.request_id, scoped.revision, inference_expense_source_needs_quotes(scoped.request_id) AS needs_quotes
      FROM scoped
    ), unlocked AS MATERIALIZED (
      SELECT evaluated.request_id, evaluated.revision
      FROM evaluated
      JOIN inference_expense_source_pending AS current_source USING (request_id, revision)
      WHERE NOT evaluated.needs_quotes
      FOR UPDATE OF current_source SKIP LOCKED
    ), retired AS (
      DELETE FROM inference_expense_source_pending AS pending USING unlocked
      WHERE pending.request_id = unlocked.request_id AND pending.revision = unlocked.revision
    ), pending_requests AS MATERIALIZED (
      SELECT request_id FROM evaluated WHERE needs_quotes
      ORDER BY request_id COLLATE "C" LIMIT ${inferenceExpenseBatchSize}
    )
    SELECT ${source} AS source
    FROM pending_requests AS pending
    JOIN jev_evaluation_requests AS request ON request.request_id = pending.request_id
    JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
    LEFT JOIN jev_evaluation_resolutions AS resolution ON resolution.request_id = request.request_id
    LEFT JOIN jev_evaluation_receipts AS receipt ON receipt.request_id = request.request_id
    LEFT JOIN jev_inference_handoffs AS handoff ON handoff.request_id = request.request_id
    LEFT JOIN jev_chart_dispatch_claims AS chart_claim ON chart_claim.request_id = request.request_id
    LEFT JOIN jev_chart_terminal_receipts AS chart_terminal ON chart_terminal.request_id = request.request_id
    ORDER BY request.request_id COLLATE "C"
  `.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ source: InferenceExpenseSourceSchema })),
        strictParseOptions,
      ),
    ),
    Effect.map((rows) => rows.map((row) => row.source)),
  )
  const freeze = (quotes: readonly InferenceExpenseQuote[]) =>
    Effect.gen(function* () {
      if (quotes.length === 0) return
      if (quotes.length > inferenceExpenseBatchSize)
        return yield* new InferenceCostError({ message: 'Inference expense freeze exceeds the bounded batch size' })
      const binding = yield* Effect.fromResult(
        canonicalHashV1Result({ schemaVersion: 'bayn.inference-cost-account.v1', accountId }),
      )
      for (const quote of quotes) {
        yield* Effect.fromResult(decodeInferenceExpenseQuote(quote))
        if (quote.accountBindingHash !== binding)
          return yield* new InferenceCostError({ message: 'Inference expense quote belongs to a different account' })
      }
      yield* sql`
      INSERT INTO inference_expense_quotes (quote_hash, account_id, session_date, payload)
      SELECT item->>'quoteHash', cycle.account_id, cycle.execution_session_date, item
      FROM jsonb_array_elements(${sql.json(quotes)}) AS item
      JOIN jev_evaluation_requests AS request ON request.request_id = item #>> '{line,requestId}'
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
      WHERE cycle.account_id = ${accountId} AND cycle.execution_session_date::text = item->>'sessionDate'
      ON CONFLICT DO NOTHING
    `
      const saved = yield* sql<Record<string, unknown>>`
      SELECT quote_hash AS "quoteHash", payload FROM inference_expense_quotes
      WHERE account_id = ${accountId} AND quote_hash = ANY(${quotes.map((quote) => quote.quoteHash)}::text[])
    `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ quoteHash: Sha256Schema, payload: Schema.Unknown })),
            strictParseOptions,
          ),
        ),
      )
      const expected = new Set(quotes.map((quote) => quote.quoteHash))
      if (saved.length !== expected.size)
        return yield* new InferenceCostError({ message: 'Inference expense quote conflicts or could not be frozen' })
      for (const row of saved) {
        const quote = yield* Effect.fromResult(decodeInferenceExpenseQuote(row.payload))
        if (row.quoteHash !== quote.quoteHash || !expected.has(quote.quoteHash))
          return yield* new InferenceCostError({ message: 'Persisted inference expense quote differs' })
      }
      yield* retireCoveredSources([...new Set(quotes.map((quote) => quote.line.requestId))])
    }).pipe(Effect.asVoid)
  const pending = sql<Record<string, unknown>>`
    SELECT quote.quote_hash AS "quoteHash", quote.payload, ${source} AS source
    FROM inference_expense_quotes AS quote
    JOIN jev_evaluation_requests AS request ON request.request_id = quote.request_id
    JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
    LEFT JOIN jev_evaluation_resolutions AS resolution ON resolution.request_id = request.request_id
    LEFT JOIN jev_evaluation_receipts AS receipt ON receipt.request_id = request.request_id
    LEFT JOIN jev_inference_handoffs AS handoff ON handoff.request_id = request.request_id
    LEFT JOIN jev_chart_dispatch_claims AS chart_claim ON chart_claim.request_id = request.request_id
    LEFT JOIN jev_chart_terminal_receipts AS chart_terminal ON chart_terminal.request_id = request.request_id
    WHERE quote.account_id = ${accountId} AND cycle.account_id = ${accountId}
      AND quote.session_date = cycle.execution_session_date AND quote.verified_at IS NULL
    ORDER BY quote.quote_hash COLLATE "C" LIMIT ${inferenceExpenseBatchSize}
  `.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(FrozenRowSchema), strictParseOptions)),
    Effect.flatMap((rows) => Effect.fromResult(verifyPendingInferenceExpenses(rows))),
  )
  const acknowledge = (quotes: readonly InferenceExpenseQuote[]) =>
    quotes.length === 0
      ? Effect.void
      : sql`
    UPDATE inference_expense_quotes SET verified_at = transaction_timestamp()
    WHERE account_id = ${accountId} AND quote_hash = ANY(${quotes.map((quote) => quote.quoteHash)}::text[])
      AND verified_at IS NULL
  `.pipe(Effect.asVoid)
  const session = (sessionDate: string) =>
    Effect.gen(function* () {
      yield* Schema.decodeUnknownEffect(IsoDateSchema)(sessionDate)
      const rows = yield* sql<Record<string, unknown>>`
      SELECT quote_hash AS "quoteHash", payload,
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt"
      FROM inference_expense_quotes WHERE account_id = ${accountId} AND session_date = ${sessionDate}::date
      ORDER BY quote_hash COLLATE "C"
    `
      return yield* decodeInferenceExpenseSessionRows(rows, sessionDate)
    })
  // Owner discovery must see quotes committed after an enclosing report's repeatable-read snapshot.
  const currentSession = (sessionDate: string) =>
    session(sessionDate).pipe(
      Effect.updateContext((context: Context.Context<never>) =>
        Context.omit(sql.transactionService, sql.transactionSemaphoreService)(context),
      ),
    )
  // The owner supplies a cursor that outlives each physical pass/session. Direct
  // callers get a local hint, while the background projection keeps fair progress
  // across its reconnects without making the hint authoritative state.
  const settleExpiredTerminalBatches = settleExpiredTerminalJevBatches(sql, accountId, settlementCursor)
  const settleExpiredInferenceWork = makeJevInferenceWorkStore.pipe(
    Effect.provideService(PgClient.PgClient, sql),
    Effect.flatMap((work) => work.settleExpired(accountId)),
  )
  const continuation = Effect.gen(function* () {
    const now = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
    const [row] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ pending: Schema.Boolean, nextWakeAt: Schema.NullOr(UtcDatabaseInstantSchema) })]),
      strictParseOptions,
    )(
      yield* sql`WITH unresolved AS MATERIALIZED (
        SELECT GREATEST(unresolved_plan.expires_at,
          CASE WHEN work.batch_id IS NOT NULL THEN recovery.next_attempt_at END) AS wake_at
        FROM jev_batch_plans_unresolved AS unresolved_plan
        JOIN autonomous_cycles AS cycle ON cycle.cycle_id = unresolved_plan.cycle_id
          AND cycle.account_id = unresolved_plan.account_id
        LEFT JOIN jev_inference_work AS work ON work.batch_id = unresolved_plan.batch_id
        LEFT JOIN jev_inference_recovery_cursor AS recovery ON recovery.account_id = unresolved_plan.account_id
        WHERE unresolved_plan.account_id = ${accountId}
          AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = unresolved_plan.batch_id)
          AND (work.batch_id IS NOT NULL OR (
            cycle.strategy_name = 'jev' AND cycle.state IN ('COMPLETED', 'NO_TRADE', 'BLOCKED')
            AND cycle.terminal_at IS NOT NULL))
      ), scoped_pending_sources AS MATERIALIZED (
        SELECT pending.request_id
        FROM inference_expense_source_pending AS pending
        WHERE pending.account_id = ${accountId}
          AND pending.execution_session_date >= ${coverageFrom}::date
      )
      SELECT EXISTS (
        SELECT 1 FROM scoped_pending_sources AS pending
        WHERE inference_expense_source_needs_quotes(pending.request_id)
      ) OR EXISTS (
        SELECT 1 FROM inference_expense_quotes AS quote
        JOIN jev_evaluation_requests AS request ON request.request_id = quote.request_id
        JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
        WHERE quote.account_id = ${accountId} AND cycle.account_id = ${accountId}
          AND quote.session_date = cycle.execution_session_date AND quote.verified_at IS NULL
      ) OR EXISTS (SELECT 1 FROM unresolved WHERE wake_at <= ${now}::timestamptz) AS pending,
        (SELECT to_char(wake_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          FROM unresolved WHERE wake_at > ${now}::timestamptz ORDER BY wake_at LIMIT 1) AS "nextWakeAt"`,
    )
    return row
  })
  return {
    newSources,
    freeze,
    pending,
    acknowledge,
    session,
    currentSession,
    settleExpiredTerminalBatches,
    settleExpiredInferenceWork,
    continuation,
  }
}
