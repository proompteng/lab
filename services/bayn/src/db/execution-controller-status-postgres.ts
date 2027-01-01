import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Layer, Result, Schema } from 'effect'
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
import { canonicalHashV1Result } from '../hash'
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
  has_orders_ref: Schema.Boolean,
  expected_session: Schema.NullOr(ExpectedExecutionSessionSchema),
})
const StatusRows = Schema.Array(StatusRow).check(Schema.isMaxLength(1))

const OrdersRefRow = Schema.Struct({
  ordersBlobSha256Hex: Sha256Schema,
})
const OrdersRefRows = Schema.Array(OrdersRefRow).check(Schema.isMaxLength(1))

interface RetainedControllerOrders {
  readonly ordersRef: readonly unknown[]
  readonly ordersJsHash: string
  readonly ordersLength: number
  readonly ordersBlobSha256Hex: string
}

const maximumRetainedOrdersEntries = 16
const observationPartitionEnsureIntervalMs = 12 * 60 * 60 * 1_000
const observationPartitionHorizonWeeks = 12

interface ObservationPartitionMaintainerState {
  lastEnsuredAtMs: number
  inFlight: boolean
}

const ensureObservationPartitionsAfterCommit = (
  sql: PgClient.PgClient,
  state: ObservationPartitionMaintainerState,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (state.inFlight || now - state.lastEnsuredAtMs < observationPartitionEnsureIntervalMs) {
      return
    }
    state.inFlight = true
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL lock_timeout = '500ms'`
          yield* sql`
            SELECT public.ensure_execution_controller_observation_partition(
              (date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC') + (w * interval '7 days')) AT TIME ZONE 'UTC'
            )
            FROM generate_series(0, ${observationPartitionHorizonWeeks}) AS w
            WHERE to_regprocedure('public.ensure_execution_controller_observation_partition(timestamptz)') IS NOT NULL
          `
        }),
      )
      .pipe(
        Effect.tap(() =>
          Clock.currentTimeMillis.pipe(
            Effect.tap((completedAtMs) =>
              Effect.sync(() => {
                state.lastEnsuredAtMs = completedAtMs
              }),
            ),
          ),
        ),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            state.inFlight = false
          }),
        ),
      )
  })

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const extractPositionHoldOrders = (
  lastPass: unknown,
): { readonly orders: readonly unknown[]; readonly stripOrders: () => Record<string, unknown> } | undefined => {
  if (!isPlainRecord(lastPass)) return undefined
  const positionHold = lastPass['positionHold']
  if (!isPlainRecord(positionHold)) return undefined
  const evidence = positionHold['evidence']
  if (!isPlainRecord(evidence)) return undefined
  const portfolio = evidence['portfolio']
  if (!isPlainRecord(portfolio)) return undefined
  const brokerState = portfolio['brokerState']
  if (!isPlainRecord(brokerState)) return undefined
  const orders = brokerState['orders']
  if (!Array.isArray(orders) || orders.length === 0) return undefined
  return {
    orders,
    stripOrders: () => {
      const { orders: _omitted, ...brokerStateWithoutOrders } = brokerState
      return {
        ...lastPass,
        positionHold: {
          ...positionHold,
          evidence: {
            ...evidence,
            portfolio: {
              ...portfolio,
              brokerState: brokerStateWithoutOrders,
            },
          },
        },
      }
    },
  }
}

const setRetainedOrders = (
  cache: Map<string, RetainedControllerOrders>,
  controllerKey: string,
  entry: RetainedControllerOrders,
): void => {
  cache.delete(controllerKey)
  if (cache.size >= maximumRetainedOrdersEntries) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(controllerKey, entry)
}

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
  if (row.has_orders_ref && row.last_pass === null) {
    return Effect.fail(storeError('read', 'invariant', 'controller status order reference failed reconstruction'))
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

const reconstructedLastPass = (sql: PgClient.PgClient) => sql`
  CASE
    WHEN s.last_pass_orders_blob_sha256 IS NULL THEN s.last_pass
    ELSE jsonb_set(
      s.last_pass,
      '{positionHold,evidence,portfolio,brokerState,orders}',
      (
        SELECT b.payload
        FROM public.execution_controller_blob_sources AS b
        WHERE b.blob_sha256 = s.last_pass_orders_blob_sha256
          AND b.kind = 'ORDERS'
          AND pg_catalog.sha256(pg_catalog.convert_to(b.payload::text, 'UTF8')) = s.last_pass_orders_blob_sha256
      ),
      true
    )
  END
`

const selectStatus = (sql: PgClient.PgClient, controllerKey: string) =>
  sql<Record<string, unknown>>`
    SELECT
      s.controller_key,
      s.plan_hash,
      s.active,
      s.epoch,
      s.next_sequence,
      s.last_sequence,
      s.last_outcome,
      s.last_receipt_hash,
      CASE
        WHEN s.completed_at IS NULL THEN NULL
        ELSE to_char(s.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS completed_at,
      CASE
        WHEN s.next_due_at IS NULL THEN NULL
        ELSE to_char(s.next_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS next_due_at,
      ${reconstructedLastPass(sql)} AS last_pass,
      s.last_pass_orders_blob_sha256 IS NOT NULL AS has_orders_ref,
      s.expected_session
    FROM execution_controller_status AS s
    WHERE s.controller_key = ${controllerKey}
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(StatusRows, strictParseOptions)))

const selectStatusForAdvance = (sql: PgClient.PgClient, controllerKey: string, epoch: number, sequence: number) =>
  sql<Record<string, unknown>>`
    SELECT
      s.controller_key,
      s.plan_hash,
      s.active,
      s.epoch,
      s.next_sequence,
      s.last_sequence,
      s.last_outcome,
      s.last_receipt_hash,
      CASE
        WHEN s.completed_at IS NULL THEN NULL
        ELSE to_char(s.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS completed_at,
      CASE
        WHEN s.next_due_at IS NULL THEN NULL
        ELSE to_char(s.next_due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      END AS next_due_at,
      CASE
        WHEN s.epoch = ${epoch} AND s.next_sequence = ${sequence + 1} THEN ${reconstructedLastPass(sql)}
        ELSE NULL
      END AS last_pass,
      CASE
        WHEN s.epoch = ${epoch} AND s.next_sequence = ${sequence + 1} THEN s.last_pass_orders_blob_sha256 IS NOT NULL
        ELSE false
      END AS has_orders_ref,
      s.expected_session
    FROM execution_controller_status AS s
    WHERE s.controller_key = ${controllerKey}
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

const readForAdvance = (
  sql: PgClient.PgClient,
  candidate: string,
  epoch: number,
  sequence: number,
): Effect.Effect<ExecutionControllerStatus | null, ExecutionControllerStatusStoreError> =>
  Schema.decodeUnknownEffect(
    ExecutionControllerKeySchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((controllerKey) =>
      !Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(sequence) || sequence < 0
        ? selectStatus(sql, controllerKey)
        : selectStatusForAdvance(sql, controllerKey, epoch, sequence),
    ),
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

const isRecoverableOrdersRefError = (cause: unknown): boolean =>
  isSqlError(cause) && cause.reason._tag === 'ConstraintError'

const project = (
  sql: PgClient.PgClient,
  candidate: ExecutionControllerStatus,
  retainedOrdersCache: Map<string, RetainedControllerOrders>,
  partitionMaintainer: ObservationPartitionMaintainerState,
): Effect.Effect<ExecutionControllerStatusProjection, ExecutionControllerStatusStoreError> =>
  Schema.decodeUnknownEffect(
    ExecutionControllerStatusSchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((status) => {
      const completion = executionControllerStatusHasCompletion(status) ? status : undefined
      const extracted = extractPositionHoldOrders(completion?.lastPass)
      const cached = extracted === undefined ? undefined : retainedOrdersCache.get(status.controllerKey)
      let computedOrdersJsHash: string | undefined
      let matchedCached: RetainedControllerOrders | undefined
      if (extracted !== undefined && cached !== undefined) {
        if (extracted.orders === cached.ordersRef) {
          matchedCached = cached
          computedOrdersJsHash = cached.ordersJsHash
        } else if (extracted.orders.length === cached.ordersLength) {
          const hashResult = canonicalHashV1Result(extracted.orders)
          if (Result.isSuccess(hashResult)) {
            computedOrdersJsHash = hashResult.success
            if (computedOrdersJsHash === cached.ordersJsHash) {
              matchedCached = cached
            }
          }
        }
      }
      const expectedSession = sessionFromPass(completion?.lastPass)

      const executeUpsert = (ordersRef: RetainedControllerOrders | undefined) => {
        const lastPass =
          completion?.lastPass === undefined
            ? null
            : ordersRef !== undefined && extracted !== undefined
              ? sql.json(extracted.stripOrders())
              : sql.json(completion.lastPass)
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
            last_pass_orders_blob_sha256,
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
            ${ordersRef === undefined ? null : sql`decode(${ordersRef.ordersBlobSha256Hex}, 'hex')`},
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
            last_pass_orders_blob_sha256 = EXCLUDED.last_pass_orders_blob_sha256,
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
                AND registration.controller_plan_hash = ${status.planHash}
            ) AS has_active_registration
        `
      }

      // Bound the lookup to the partitioned (controller_key, recorded_at) index range and read
      // promoted direct columns without detoasting status (falling back cleanly if untrusted).
      const lookupCommittedOrdersRef = (lastReceiptHash: string, lastSequence: number) =>
        sql<Record<string, unknown>>`
          WITH recent AS MATERIALIZED (
            SELECT
              observation_id,
              orders_blob_sha256,
              CASE
                WHEN inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
                THEN last_receipt_hash
                ELSE status->>'last_receipt_hash'
              END AS resolved_last_receipt_hash,
              CASE
                WHEN inserted_xid IS NOT NULL AND xmin <> '2'::xid AND xmin = inserted_xid::xid
                THEN last_sequence::text
                ELSE status->>'last_sequence'
              END AS resolved_last_sequence
            FROM execution_controller_observations
            WHERE controller_key = ${status.controllerKey}
              AND recorded_at >= statement_timestamp() - interval '10 seconds'
              AND orders_blob_sha256 IS NOT NULL
          )
          SELECT encode(o.orders_blob_sha256, 'hex') AS "ordersBlobSha256Hex"
          FROM recent AS o
          WHERE o.resolved_last_receipt_hash = ${lastReceiptHash}
            AND o.resolved_last_sequence = ${String(lastSequence)}
          ORDER BY o.observation_id DESC
          LIMIT 1
        `.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(OrdersRefRows, strictParseOptions)),
          Effect.map((rows) => rows[0]),
          Effect.orElseSucceed(() => undefined),
        )

      const runUpsert =
        matchedCached === undefined
          ? executeUpsert(undefined)
          : executeUpsert(matchedCached).pipe(
              Effect.catchIf(isRecoverableOrdersRefError, () =>
                Effect.sync(() => {
                  retainedOrdersCache.delete(status.controllerKey)
                  matchedCached = undefined
                }).pipe(Effect.andThen(executeUpsert(undefined))),
              ),
            )

      return runUpsert.pipe(
        Effect.flatMap((rows) => {
          const row = rows[0]
          if (row !== undefined) {
            const hasActiveRegistration = row['has_active_registration'] === true
            return Schema.decodeUnknownEffect(
              Schema.NullOr(ExpectedExecutionSessionSchema),
              strictParseOptions,
            )(row['expected_session']).pipe(
              Effect.tap(() =>
                extracted === undefined || completion === undefined
                  ? Effect.void
                  : matchedCached !== undefined
                    ? Effect.sync(() => {
                        setRetainedOrders(retainedOrdersCache, status.controllerKey, {
                          ...matchedCached!,
                          ordersRef: extracted.orders,
                        })
                      }).pipe(sql.afterCommit)
                    : lookupCommittedOrdersRef(completion.lastReceiptHash, completion.lastSequence).pipe(
                        Effect.tap((ref) =>
                          Effect.sync(() => {
                            if (ref === undefined) return
                            const ordersJsHash =
                              computedOrdersJsHash ?? Result.getOrUndefined(canonicalHashV1Result(extracted.orders))
                            if (ordersJsHash === undefined) return
                            setRetainedOrders(retainedOrdersCache, status.controllerKey, {
                              ordersRef: extracted.orders,
                              ordersJsHash,
                              ordersLength: extracted.orders.length,
                              ordersBlobSha256Hex: ref.ordersBlobSha256Hex,
                            })
                          }).pipe(sql.afterCommit),
                        ),
                        Effect.asVoid,
                      ),
              ),
              Effect.tap(() => ensureObservationPartitionsAfterCommit(sql, partitionMaintainer).pipe(sql.afterCommit)),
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
    // Only the status trigger can witness a committed source. Keep its exact row fence
    // on retries, but avoid rewriting the status when there is nothing due for the plan.
    Effect.tap(({ projection, needsWitness }) =>
      !needsWitness || projection._tag === 'Stale' || !executionControllerStatusHasCompletion(projection.status)
        ? Effect.void
        : sql`UPDATE execution_controller_status SET last_receipt_hash = last_receipt_hash
          WHERE controller_key = ${projection.status.controllerKey} AND plan_hash = ${projection.status.planHash}
            AND epoch = ${projection.status.epoch} AND next_sequence = ${projection.status.nextSequence}
            AND active = ${projection.status.active} AND last_receipt_hash = ${projection.status.lastReceiptHash}
            AND EXISTS (
              SELECT 1 FROM system_pending_evidence AS pending
              JOIN system_qualification_registrations AS registration USING (registration_hash)
              WHERE registration.controller_plan_hash = ${projection.status.planHash}
                AND registration.first_open_at <= statement_timestamp()
                AND registration.last_close_at >= statement_timestamp() - interval '1 day'
                AND pending.source_at <= statement_timestamp()
                AND system_evidence_source_committed(pending.xmin)
            )`.pipe(Effect.asVoid),
    ),
    Effect.map(({ projection }) => projection),
    Effect.mapError((cause) => classifyCause('project', cause)),
  )

const makeStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const retainedOrdersCache = new Map<string, RetainedControllerOrders>()
  const partitionMaintainer: ObservationPartitionMaintainerState = { lastEnsuredAtMs: 0, inFlight: false }
  return {
    project: (status) => project(sql, status, retainedOrdersCache, partitionMaintainer),
    read: (controllerKey) => read(sql, controllerKey),
    readForAdvance: (controllerKey, epoch, sequence) => readForAdvance(sql, controllerKey, epoch, sequence),
  } satisfies ExecutionControllerStatusStoreShape
})

export const ExecutionControllerStatusStoreLive = Layer.effect(ExecutionControllerStatusStore, makeStore)
