import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Result, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

import { makeExecutionCalendarObservation, makeIntradayCycleWindow } from '../cycle/construction'
import { firstIntradayObservationAtMs, selectIntradayExecutionSession } from '../cycle/runner/calendar-decisions'
import {
  ExpectedExecutionSessionSchema,
  ExecutionControllerOutcome,
  ExecutionControllerStatusSchema,
  ExecutionControllerStatusStore,
  ExecutionControllerStatusStoreError,
  executionControllerStatusHasCompletion,
  decideControllerStatusProjection,
  type ExecutionControllerStatus,
  type ExecutionControllerStatusWithCompletion,
  type ExecutionControllerStatusProjection,
  type ExecutionControllerStatusStoreShape,
} from '../execution/controller-status'
import { ExecutionControllerKeySchema } from '../execution/controller-key'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { utcInstantFromEpochMillis } from '../time'

const StatusRow = Schema.Struct({
  controller_key: ExecutionControllerKeySchema,
  plan_hash: Sha256Schema,
  active: Schema.Boolean,
  epoch: Schema.BigInt,
  next_sequence: Schema.BigInt,
  last_sequence: Schema.NullOr(Schema.BigInt),
  last_outcome: Schema.NullOr(Schema.Enum(ExecutionControllerOutcome)),
  last_receipt_hash: Schema.NullOr(Sha256Schema),
  completed_at: Schema.NullOr(UtcInstantSchema),
  next_due_at: Schema.NullOr(UtcInstantSchema),
  last_pass: Schema.NullOr(Schema.Unknown),
  expected_session: Schema.NullOr(ExpectedExecutionSessionSchema),
})
const StatusRows = Schema.Array(StatusRow).check(Schema.isMaxLength(1))

const normalizePreCutoverPassObservation = (candidate: unknown): unknown => {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return candidate
  if (!Object.hasOwn(candidate, 'cadence') || Reflect.get(candidate, 'cadence') !== 'EVERY_SESSION') return candidate
  return Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== 'cadence'))
}

const storeError = (
  operation: ExecutionControllerStatusStoreError['operation'],
  failure: ExecutionControllerStatusStoreError['failure'],
  message: string,
  cause?: unknown,
): ExecutionControllerStatusStoreError =>
  new ExecutionControllerStatusStoreError({ operation, failure, message, cause })

const classifyCause = (
  operation: ExecutionControllerStatusStoreError['operation'],
  cause: unknown,
): ExecutionControllerStatusStoreError => {
  if (cause instanceof ExecutionControllerStatusStoreError) return cause
  if (Schema.isSchemaError(cause)) return storeError(operation, 'decode', 'controller status failed decoding', cause)
  if (isSqlError(cause)) {
    const failure =
      cause.reason._tag === 'ConstraintError' || cause.reason._tag === 'UniqueViolation' ? 'conflict' : 'query'
    return storeError(operation, failure, 'controller status persistence failed', cause)
  }
  return storeError(operation, 'query', 'controller status persistence failed', cause)
}

const statusFromRow = (
  row: typeof StatusRow.Type,
): Effect.Effect<ExecutionControllerStatus, ExecutionControllerStatusStoreError> => {
  const epoch = Number(row.epoch)
  const nextSequence = Number(row.next_sequence)
  const noCompletion =
    row.last_sequence === null &&
    row.last_outcome === null &&
    row.last_receipt_hash === null &&
    row.completed_at === null &&
    row.next_due_at === null
  const completeEvidence =
    row.last_sequence !== null &&
    row.last_outcome !== null &&
    row.last_receipt_hash !== null &&
    row.completed_at !== null
  if (!noCompletion && !completeEvidence) {
    return Effect.fail(storeError('read', 'invariant', 'controller status row contains partial completion evidence'))
  }
  return Schema.decodeUnknownEffect(
    ExecutionControllerStatusSchema,
    strictParseOptions,
  )({
    schemaVersion: 1,
    controllerKey: row.controller_key,
    planHash: row.plan_hash,
    active: row.active,
    epoch,
    nextSequence,
    ...(row.expected_session === null ? {} : { expectedSession: row.expected_session }),
    ...(noCompletion
      ? {}
      : {
          lastSequence: Number(row.last_sequence),
          lastOutcome: row.last_outcome,
          lastReceiptHash: row.last_receipt_hash,
          completedAt: row.completed_at,
          ...(row.next_due_at === null ? {} : { nextDueAt: row.next_due_at }),
          ...(row.last_pass === null ? {} : { lastPass: normalizePreCutoverPassObservation(row.last_pass) }),
        }),
  }).pipe(Effect.mapError((cause) => storeError('read', 'decode', 'controller status row failed decoding', cause)))
}

const selectStatus = (sql: PgClient.PgClient, controllerKey: string) =>
  sql<Record<string, unknown>>`
    SELECT
      controller_key,
      plan_hash,
      active,
      epoch,
      next_sequence,
      last_sequence,
      last_outcome,
      last_receipt_hash,
      CASE
        WHEN completed_at IS NULL THEN NULL
        ELSE to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS completed_at,
      CASE
        WHEN next_due_at IS NULL THEN NULL
        ELSE to_char(next_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS next_due_at,
      last_pass,
      expected_session
    FROM execution_controller_status
    WHERE controller_key = ${controllerKey}
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(StatusRows, strictParseOptions)))

const read = (
  sql: PgClient.PgClient,
  candidate: string,
): Effect.Effect<ExecutionControllerStatus | null, ExecutionControllerStatusStoreError> =>
  Schema.decodeUnknownEffect(
    ExecutionControllerKeySchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((controllerKey) => selectStatus(sql, controllerKey)),
    Effect.flatMap((rows) => {
      const row = rows[0]
      return row === undefined ? Effect.succeed(null) : statusFromRow(row)
    }),
    Effect.mapError((cause) => classifyCause('read', cause)),
  )

const sessionFromPass = (pass: ExecutionControllerStatusWithCompletion['lastPass']) => {
  const evidence = pass?.result === 'SUCCESS' ? pass.closedEntryWindow : undefined
  if (evidence === undefined) return undefined
  const { calendar, executionPolicy, evaluatedAt } = evidence
  const session = selectIntradayExecutionSession(calendar, executionPolicy, evaluatedAt)
  if (session === undefined) return null
  const window = Result.flatMap(
    makeExecutionCalendarObservation({ schemaVersion: calendar.schemaVersion, source: calendar.source, ...session }),
    (observation) => makeIntradayCycleWindow(observation, executionPolicy),
  )
  if (Result.isFailure(window)) return null
  return {
    date: session.date,
    submissionOpenAt: window.success.submissionOpenAt,
    firstObservationAt: utcInstantFromEpochMillis(firstIntradayObservationAtMs(session, executionPolicy)),
    submissionCutoffAt: window.success.submissionCutoffAt,
  }
}

const project = (
  sql: PgClient.PgClient,
  candidate: ExecutionControllerStatus,
): Effect.Effect<ExecutionControllerStatusProjection, ExecutionControllerStatusStoreError> =>
  Schema.decodeUnknownEffect(
    ExecutionControllerStatusSchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((status) => {
      const completion = executionControllerStatusHasCompletion(status) ? status : undefined
      const lastPass = completion?.lastPass === undefined ? null : sql.json(completion.lastPass)
      const expectedSession = sessionFromPass(completion?.lastPass)
      return sql<Record<string, unknown>>`
        INSERT INTO execution_controller_status (
          controller_key,
          plan_hash,
          active,
          epoch,
          next_sequence,
          last_sequence,
          last_outcome,
          last_receipt_hash,
          completed_at,
          next_due_at,
          last_pass,
          expected_session
        ) VALUES (
          ${status.controllerKey},
          ${status.planHash},
          ${status.active},
          ${status.epoch},
          ${status.nextSequence},
          ${completion?.lastSequence ?? null},
          ${completion?.lastOutcome ?? null},
          ${completion?.lastReceiptHash ?? null},
          ${completion?.completedAt ?? null},
          ${completion?.nextDueAt ?? null},
          ${lastPass},
          ${expectedSession == null ? null : sql.json(expectedSession)}
        )
        ON CONFLICT (controller_key) DO UPDATE SET
          active = EXCLUDED.active,
          plan_hash = EXCLUDED.plan_hash,
          epoch = EXCLUDED.epoch,
          next_sequence = EXCLUDED.next_sequence,
          last_sequence = EXCLUDED.last_sequence,
          last_outcome = EXCLUDED.last_outcome,
          last_receipt_hash = EXCLUDED.last_receipt_hash,
          completed_at = EXCLUDED.completed_at,
          next_due_at = EXCLUDED.next_due_at,
          last_pass = EXCLUDED.last_pass,
          expected_session = CASE
            WHEN EXCLUDED.plan_hash <> execution_controller_status.plan_hash OR ${expectedSession !== undefined}
            THEN EXCLUDED.expected_session ELSE execution_controller_status.expected_session END,
          updated_at = clock_timestamp()
        WHERE EXCLUDED.epoch > execution_controller_status.epoch
           OR (
             EXCLUDED.epoch = execution_controller_status.epoch
             AND EXCLUDED.next_sequence > execution_controller_status.next_sequence
           )
           OR (
             EXCLUDED.epoch = execution_controller_status.epoch
             AND EXCLUDED.next_sequence = execution_controller_status.next_sequence
             AND execution_controller_status.active = false
             AND EXCLUDED.active = true
           )
        RETURNING
          expected_session,
          EXISTS (
            SELECT 1
            FROM system_qualification_registrations AS registration
            WHERE registration.first_open_at <= clock_timestamp() + interval '1 minute'
              AND registration.last_close_at >= clock_timestamp() - interval '1 day'
              AND registration.payload_text::jsonb #>> '{obligations,configuration,controllerPlanHash}' = ${status.planHash}
          ) AS has_active_registration
      `.pipe(
        Effect.flatMap((rows) => {
          const row = rows[0]
          if (row !== undefined) {
            const hasActiveRegistration = row['has_active_registration'] === true
            return Schema.decodeUnknownEffect(
              Schema.NullOr(ExpectedExecutionSessionSchema),
              strictParseOptions,
            )(row['expected_session']).pipe(
              Effect.flatMap((expectedSession) =>
                Effect.fromResult(
                  decideControllerStatusProjection({
                    type: 'COMMITTED',
                    status: expectedSession === null ? status : { ...status, expectedSession },
                  }),
                ),
              ),
              Effect.map((projection) => ({ projection, needsWitness: hasActiveRegistration })),
              Effect.mapError((cause) => classifyCause('project', cause)),
            )
          }
          return read(sql, status.controllerKey).pipe(
            Effect.flatMap((stored) =>
              Effect.fromResult(decideControllerStatusProjection({ type: 'READ_BACK', stored, candidate: status })),
            ),
            Effect.map((projection) => ({ projection, needsWitness: true })),
          )
        }),
      )
    }),
    // An unchanged update witnesses the preceding commit when an active qualification registration exists for this plan.
    Effect.tap(({ projection, needsWitness }) =>
      !needsWitness || projection._tag === 'Stale' || !executionControllerStatusHasCompletion(projection.status)
        ? Effect.void
        : sql`UPDATE execution_controller_status SET last_receipt_hash=last_receipt_hash
          WHERE controller_key=${projection.status.controllerKey} AND plan_hash=${projection.status.planHash}
            AND epoch=${projection.status.epoch} AND next_sequence=${projection.status.nextSequence}
            AND last_receipt_hash=${projection.status.lastReceiptHash}`.pipe(Effect.asVoid),
    ),
    Effect.map(({ projection }) => projection),
    Effect.mapError((cause) => classifyCause('project', cause)),
  )

const makeStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return {
    project: (status) => project(sql, status),
    read: (controllerKey) => read(sql, controllerKey),
  } satisfies ExecutionControllerStatusStoreShape
})

export const ExecutionControllerStatusStoreLive = Layer.effect(ExecutionControllerStatusStore, makeStore)
