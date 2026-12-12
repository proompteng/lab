import { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { MutationOperation, MutationRoutingSchema } from '../../../broker/alpaca-mutations/model'
import { ExecutionBuildSchema } from '../../../build'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
  strictParseOptions,
} from '../../../schemas'
import { legacyMutationEventSchemaVersion } from '../../legacy-wire'
import { SubmissionDenialReasonSchema } from '../../submission-denial'
import { storeError, verifyMutationEventWithExecutionBuild } from '../decisions'
import {
  ConsistencyDelay,
  HttpStatus,
  MutationEventType,
  Sequence,
  type MutationEvent,
  type MutationStoreError,
  type ScopedMutationExecutionBuildWitness,
} from '../model'
import { fromDecision } from './shared'

const StoredExecutionBuildRows = Schema.Array(
  Schema.Struct({
    authority_generation_hash: Sha256,
    strategy_decision_hash: Sha256,
    schema_version: Schema.Literal(legacyMutationEventSchemaVersion),
    event_id: Sha256,
    mutation_id: Sha256,
    intent_id: Sha256,
    sequence: Sequence,
    operation: Schema.Enum(MutationOperation),
    event_type: Schema.Enum(MutationEventType),
    request_hash: Sha256,
    consistency_delay_ms: ConsistencyDelay,
    broker_order_id: Schema.NullOr(NonEmptyString),
    request_id: Schema.NullOr(NonEmptyString),
    response_status: Schema.NullOr(HttpStatus),
    response_content_hash: Schema.NullOr(Sha256),
    routing: Schema.NullOr(MutationRoutingSchema),
    denial_reason: Schema.NullOr(SubmissionDenialReasonSchema),
    execution_build: Schema.NullOr(ExecutionBuildSchema),
    execution_build_digest: Schema.NullOr(Sha256),
    occurred_at: UtcInstant,
  }),
)

const decodeStoredExecutionBuildRows = Schema.decodeUnknownResult(StoredExecutionBuildRows, strictParseOptions)

const toEvent = (row: (typeof StoredExecutionBuildRows.Type)[number]): MutationEvent => ({
  schemaVersion: row.schema_version,
  eventId: row.event_id,
  mutationId: row.mutation_id,
  intentId: row.intent_id,
  sequence: row.sequence,
  operation: row.operation,
  eventType: row.event_type,
  requestHash: row.request_hash,
  consistencyDelayMs: row.consistency_delay_ms,
  ...(row.broker_order_id === null ? {} : { brokerOrderId: row.broker_order_id }),
  ...(row.request_id === null ? {} : { requestId: row.request_id }),
  ...(row.response_status === null ? {} : { responseStatus: row.response_status }),
  ...(row.response_content_hash === null ? {} : { responseContentHash: row.response_content_hash }),
  ...(row.routing === null ? {} : { routing: row.routing }),
  ...(row.denial_reason === null ? {} : { denialReason: row.denial_reason }),
  occurredAt: row.occurred_at,
})

export const decodeStoredMutationExecutionBuildWitnesses = (
  rows: unknown,
): Result.Result<readonly ScopedMutationExecutionBuildWitness[], MutationStoreError> =>
  Result.flatMap(
    Result.mapError(decodeStoredExecutionBuildRows(rows), (cause) =>
      storeError({
        operation: 'read',
        failure: 'decode',
        message: 'stored mutation execution build witness failed decoding',
        cause,
      }),
    ),
    (decoded) =>
      Result.all(
        decoded.map((row) =>
          Result.map(
            verifyMutationEventWithExecutionBuild(toEvent(row), row.execution_build, row.execution_build_digest),
            (witness): ScopedMutationExecutionBuildWitness => ({
              authorityGenerationHash: row.authority_generation_hash,
              strategyDecisionHash: row.strategy_decision_hash,
              event: witness.event,
              attribution: witness.attribution,
            }),
          ),
        ),
      ),
  )

/** Dedicated latency-proof read path; general system-assessment cuts and Jev study exports stay unchanged. */
export const readMutationExecutionBuildWitnesses = (
  accountId: string,
  generationHash: string,
  from: string,
): Effect.Effect<readonly ScopedMutationExecutionBuildWitness[], MutationStoreError | SqlError, PgClient.PgClient> =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const rows = yield* sql`
      WITH latest AS MATERIALIZED (
        SELECT DISTINCT ON (event.mutation_id) event.mutation_id, event.event_type, event.occurred_at
        FROM mutation_events AS event JOIN intents AS intent USING (intent_id)
        WHERE intent.account_id = ${accountId} AND intent.authority_generation_hash = ${generationHash}
        ORDER BY event.mutation_id, event.sequence DESC
      )
      SELECT
        intent.authority_generation_hash,
        intent.decision_hash AS strategy_decision_hash,
        event.schema_version,
        event.event_id,
        event.mutation_id,
        event.intent_id,
        event.sequence::integer AS sequence,
        event.operation,
        event.event_type,
        event.request_hash,
        event.consistency_delay_ms,
        event.broker_order_id,
        event.request_id,
        event.response_status::integer AS response_status,
        event.response_content_hash,
        event.routing,
        event.denial_reason,
        event.execution_build,
        event.execution_build_digest,
        to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
      FROM mutation_events AS event JOIN intents AS intent USING (intent_id) JOIN latest USING (mutation_id)
      WHERE intent.account_id = ${accountId} AND intent.authority_generation_hash = ${generationHash}
        AND (latest.occurred_at >= ${from}::timestamptz OR latest.event_type IN (
          'SUBMIT_STARTED', 'CANCEL_STARTED', 'SUBMIT_UNKNOWN', 'CANCEL_UNKNOWN', 'RECOVERY_UNKNOWN'))
      ORDER BY event.mutation_id, event.sequence`
    return yield* fromDecision(() => decodeStoredMutationExecutionBuildWitnesses(rows))
  })
