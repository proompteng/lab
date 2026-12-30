import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Option, Schema } from 'effect'

import { operationalError } from '../errors'
import {
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JevExitAdviceEvaluationReceiptSchema,
  JevExitAdviceEvaluationRequestSchema,
  JevExitAdviceStore,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from '../jev/exit-advice'
import { JevResolutionSchema } from '../jev/resolution'
import { UtcDatabaseInstantSchema, strictParseOptions } from '../schemas'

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
  const requireAutocommit = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* persistError('Jev exit advice must commit independently before inference or exit dispatch')
    }
  })

  const readPositionHistory = (input: {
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
          const [lock] = yield* sql<{ acquired: boolean }>`
            SELECT pg_try_advisory_xact_lock(hashtext(${request.cycleId}), hashtext(${input.entryDecisionHash} || ':' || ${request.symbol})) AS acquired
          `
          if (lock?.acquired !== true) return 'DUPLICATE' as const
          const previous = yield* readPositionHistory({
            entryDecisionHash: input.entryDecisionHash,
            cycleId: request.cycleId,
            symbol: request.symbol,
          })
          if (
            previous.evaluationCount >= JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION ||
            (previous.latestCheckpointMinuteEndAt !== null &&
              previous.latestCheckpointMinuteEndAt >= input.checkpointMinuteEndAt)
          )
            return 'DUPLICATE' as const
          yield* sql`INSERT INTO jev_evaluation_requests (request_id, cycle_id, authority_generation_hash, payload)
            VALUES (${request.requestId}, ${request.cycleId}, ${request.authorityGenerationHash}, ${sql.json(request)})`
          yield* sql`INSERT INTO jev_exit_advice_claims (cycle_id,entry_decision_hash,symbol,checkpoint_minute_end_at,request_id)
            VALUES (${request.cycleId},${input.entryDecisionHash},${request.symbol},${input.checkpointMinuteEndAt}::timestamptz,${request.requestId})`
          return 'CLAIMED' as const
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
