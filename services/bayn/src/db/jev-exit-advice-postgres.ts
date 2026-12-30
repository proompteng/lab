import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Option, Schema } from 'effect'

import { operationalError } from '../errors'
import {
  JevExitAdviceEvaluationReceiptSchema,
  JevExitAdviceEvaluationRequestSchema,
  JevExitAdviceStore,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import { JevResolutionSchema } from '../jev/resolution'
import { Sha256Schema, UtcDatabaseInstantSchema, strictParseOptions } from '../schemas'

const HistoryRowSchema = Schema.Struct({
  evaluationCount: Schema.Int,
  latestCheckpointMinuteEndAt: Schema.NullOr(UtcDatabaseInstantSchema),
  hasActiveSlotRequest: Schema.Boolean,
})
const decodeHistoryRows = Schema.decodeUnknownEffect(Schema.Tuple([HistoryRowSchema]), strictParseOptions)

const InsertedRequestSchema = Schema.Array(Schema.Struct({ request_id: Sha256Schema }))
const decodeInsertedRequest = Schema.decodeUnknownEffect(InsertedRequestSchema, strictParseOptions)

const persistError = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'jev-exit-advice',
    message: 'Jev exit advice evidence could not be durably persisted',
    cause,
  })

export const makeJevExitAdviceStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* persistError('Jev exit advice must commit independently before inference or exit dispatch')
    }
  })

  const readPositionHistory = (input: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt: string
    readonly nowIso: string
  }): Effect.Effect<JevExitAdvicePositionHistory, ReturnType<typeof persistError>> =>
    sql`
      SELECT
        (SELECT count(*)::integer
          FROM jev_exit_advice_evaluations
          WHERE cycle_id = ${input.cycleId}
            AND entry_decision_hash = ${input.entryDecisionHash}
            AND symbol = ${input.symbol}) AS "evaluationCount",
        (SELECT to_char(max(checkpoint_minute_end_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          FROM jev_exit_advice_evaluations
          WHERE cycle_id = ${input.cycleId}
            AND entry_decision_hash = ${input.entryDecisionHash}
            AND symbol = ${input.symbol}) AS "latestCheckpointMinuteEndAt",
        (EXISTS (
          SELECT 1
          FROM jev_exit_advice_evaluations
          WHERE cycle_id = ${input.cycleId}
            AND entry_decision_hash = ${input.entryDecisionHash}
            AND symbol = ${input.symbol}
            AND checkpoint_minute_end_at = ${input.checkpointMinuteEndAt}::timestamptz
        ) OR EXISTS (
          SELECT 1
          FROM jev_evaluation_requests req
          LEFT JOIN jev_evaluation_resolutions res USING (request_id)
          WHERE req.cycle_id = ${input.cycleId}
            AND req.symbol = ${input.symbol}
            AND req.payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
            AND req.payload #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
            AND res.request_id IS NULL
            AND (req.payload->>'expiresAt')::timestamptz > ${input.nowIso}::timestamptz
        )) AS "hasActiveSlotRequest"
    `.pipe(
      Effect.flatMap(decodeHistoryRows),
      Effect.map(([row]) => ({
        evaluationCount: row.evaluationCount,
        latestCheckpointMinuteEndAt: row.latestCheckpointMinuteEndAt,
        hasActiveSlotRequest: row.hasActiveSlotRequest,
      })),
      Effect.mapError(persistError),
    )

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
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          // Serialize claims per (cycle, entryDecisionHash, symbol) to enforce dedup and cap atomically.
          yield* sql`SELECT pg_advisory_xact_lock(hashtext(${request.cycleId}), hashtext(${input.entryDecisionHash} || ':' || ${request.symbol}))`
          const [exists] = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ duplicate: Schema.Boolean })]),
            strictParseOptions,
          )(
            yield* sql`
              SELECT (
                EXISTS (
                  SELECT 1 FROM jev_exit_advice_evaluations
                  WHERE cycle_id = ${request.cycleId}
                    AND entry_decision_hash = ${input.entryDecisionHash}
                    AND symbol = ${request.symbol}
                    AND checkpoint_minute_end_at = ${input.checkpointMinuteEndAt}::timestamptz
                )
                OR EXISTS (
                  SELECT 1 FROM jev_evaluation_requests req
                  LEFT JOIN jev_evaluation_resolutions res USING (request_id)
                  WHERE req.cycle_id = ${request.cycleId}
                    AND req.symbol = ${request.symbol}
                    AND req.payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
                    AND req.payload #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
                    AND res.request_id IS NULL
                    AND (req.payload->>'expiresAt')::timestamptz > ${request.observedAt}::timestamptz
                )
                OR (
                  SELECT count(*)::integer FROM jev_exit_advice_evaluations
                  WHERE cycle_id = ${request.cycleId}
                    AND entry_decision_hash = ${input.entryDecisionHash}
                    AND symbol = ${request.symbol}
                ) >= 12
              ) AS duplicate
            `,
          )
          if (exists.duplicate) return 'DUPLICATE' as const
          const inserted = yield* sql`
            INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${request.requestId}, ${request.cycleId}, ${request.authorityGenerationHash}, ${sql.json(request)})
            ON CONFLICT DO NOTHING
            RETURNING request_id
          `.pipe(Effect.flatMap(decodeInsertedRequest))
          return inserted.length === 1 ? ('CLAIMED' as const) : ('DUPLICATE' as const)
        }),
      )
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
          yield* sql`
            INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
            VALUES (${request.requestId}, ${receipt.receiptHash}, ${sql.json(receipt)})
            ON CONFLICT (request_id) DO NOTHING
          `
          yield* sql`
            INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
            VALUES (${request.requestId}, ${resolution.resolutionHash}, ${sql.json(resolution)})
            ON CONFLICT (request_id) DO NOTHING
          `
          yield* sql`
            INSERT INTO jev_exit_advice_evaluations (
              cycle_id,
              entry_decision_hash,
              symbol,
              checkpoint_minute_end_at,
              request_id,
              facts_hash,
              policy_hash,
              action,
              subreason,
              evaluated_at
            )
            VALUES (
              ${request.cycleId},
              ${input.entryDecisionHash},
              ${request.symbol},
              ${input.checkpointMinuteEndAt}::timestamptz,
              ${request.requestId},
              ${input.factsHash},
              ${input.policyHash},
              ${input.action},
              ${input.subreason},
              ${receipt.completedAt}::timestamptz
            )
            ON CONFLICT (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at) DO NOTHING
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
