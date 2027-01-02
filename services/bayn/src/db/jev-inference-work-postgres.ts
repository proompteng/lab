import { PgClient } from '@effect/sql-pg'
import * as PgConnection from '@effect/sql-pg/PgConnection'
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Scope,
} from 'effect'
import { ConnectionError, isSqlError, SqlError } from 'effect/sql/SqlError'

import { operationalError } from '../errors'
import { KillState } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { decodeJevBatchPlan, JevBatchPlanSchema, JevCandidatePlanStatus } from '../jev/batch'
import { makeClaimedJevSource } from '../jev/batch-evaluation'
import { prewarmNativeChartEvidenceBatch } from '../jev/chart-evidence'
import { makeJevDispatch } from '../jev/evaluation'
import { usesXenonJevSystemOneFilter } from '../jev/protocol-features'
import { prewarmV59XenonChartBatch } from '../jev/v59-xenon-candidate-request'
import {
  JevInferenceWorkStore,
  jevInferenceWorkChannel,
  maximumWatchedInferenceJobs,
  type JevInferenceController,
  type JevInferenceJob,
  type JevInferenceWatchResult,
} from '../jev/inference-work'
import { restoreJevObservation } from '../jev/observation'
import { StagedDispatchClaimSchema } from '../jev/staged-checkpoint'
import { utcInstantFromEpochMillis } from '../time'
import { withObservedStage } from '../telemetry'
import { Sha256Schema, UtcDatabaseInstantSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { makeJevBatchStore } from './jev-batch-postgres'
import {
  getVerifiedObservationTupleForBatch,
  getVerifiedObservationTupleForCycle,
  setVerifiedObservationTuple,
} from './jev-evaluation-read'
import { InferenceWorkPayloadPaths, jsonbText, jsonbTimestamptz, jsonbValue } from './jsonb-paths'

const WorkRow = Schema.Struct({
  batch_id: Sha256Schema,
  cycle_id: Sha256Schema,
  authority_generation_hash: Sha256Schema,
  observed_at: UtcInstantSchema,
  expires_at: UtcInstantSchema,
  plan_version: JevBatchPlanSchema.fields.schemaVersion,
  claimed: Schema.Boolean,
  admission_deadline_at: Schema.NullOr(UtcDatabaseInstantSchema),
}).check(
  Schema.makeFilter(
    (row) => {
      const lifetime = Date.parse(row.expires_at) - Date.parse(row.observed_at)
      return lifetime > 0 && lifetime <= 10_000
    },
    { expected: 'a sealed inference job with a bounded validity window' },
  ),
)
const WorkClaimRow = Schema.Struct({
  plan: Schema.Unknown,
  cycle_id: Sha256Schema,
  observation_hash: Sha256Schema,
  observation_public: Schema.Boolean,
  source_matches: Schema.Boolean,
  source_seal: Schema.NullOr(Sha256Schema),
  admission_deadline_at: Schema.NullOr(UtcDatabaseInstantSchema),
  plan_tuple_version: Schema.String,
  observation_tuple_version: Schema.String,
  observation_bindings_match: Schema.Boolean,
  dispatches: Schema.Array(
    Schema.Struct({
      requestId: Sha256Schema,
      claimedAt: UtcInstantSchema,
      visualClaim: Schema.NullOr(StagedDispatchClaimSchema),
    }),
  ),
})

const InferenceQueue = Schema.Tuple([Schema.Struct({ active: Schema.Boolean, jobs: Schema.Array(Sha256Schema) })])

const activeController = (sql: PgClient.PgClient, scope: JevInferenceController) => sql`
  controller.controller_key = ${scope.controllerKey} AND controller.epoch = ${scope.epoch}
    AND controller.plan_hash = ${scope.planHash} AND controller.active`

const listenerClosedError = () =>
  new SqlError({
    reason: new ConnectionError({
      cause: new Error('Jev inference dispatch listener closed'),
      message: 'Jev inference dispatch listener closed',
      operation: 'listen',
    }),
  })

const listenerConnectionError = (cause: unknown) =>
  isSqlError(cause)
    ? cause
    : new SqlError({
        reason: new ConnectionError({
          cause,
          message: 'Jev inference dispatch listener connection failed',
          operation: 'listen',
        }),
      })

export class JevInferenceDispatchListener extends Context.Service<
  JevInferenceDispatchListener,
  {
    readonly ensureListening: Effect.Effect<void, SqlError>
    readonly version: () => number
    readonly awaitChangeSince: (version: number) => Effect.Effect<void>
  }
>()('@proompteng/bayn/JevInferenceDispatchListener') {}

export const makeJevInferenceDispatchListener = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const resourceScope = yield* Effect.scope
  let closed = false
  let started = false
  let listening = false
  let epoch = 0
  let readyDeferred = Deferred.makeUnsafe<void, SqlError>()
  let nextWake = Deferred.makeUnsafe<void>()
  let supervisorFiber: Fiber.Fiber<void, never> | undefined

  const bumpWake = () => {
    epoch += 1
    const previous = nextWake
    nextWake = Deferred.makeUnsafe<void>()
    Deferred.doneUnsafe(previous, Exit.void)
  }

  const resetReady = () => {
    listening = false
    readyDeferred = Deferred.makeUnsafe<void, SqlError>()
  }

  const pingInterval = Math.max(100, Duration.toMillis(sql.config.connectTimeout ?? '10 seconds') / 2)

  const connectAndListen = Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* PgConnection.make(sql.config)
      const pinned = yield* connection.pin
      // LISTEN is acknowledged before releasing waiters to read the queue, including on reconnect.
      const notifications = yield* pinned.listen(jevInferenceWorkChannel)
      listening = true
      Deferred.doneUnsafe(readyDeferred, Exit.void)
      // Re-poll parked waiters immediately on reconnect so commits during a disconnect are never missed.
      bumpWake()
      const receive = Queue.take(notifications).pipe(Effect.andThen(Effect.sync(bumpWake)), Effect.forever)
      const keepAlive = Effect.sleep(pingInterval).pipe(Effect.andThen(pinned.query('SELECT 1')), Effect.forever)
      return yield* Effect.raceFirst(receive, keepAlive)
    }),
  )

  const supervisor = Effect.gen(function* () {
    let backoffMs = 100
    while (!closed) {
      const exit = yield* Effect.exit(connectAndListen)
      if (closed || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))) return
      const wasListening = listening
      if (Exit.isFailure(exit)) {
        if (!wasListening) {
          Deferred.doneUnsafe(readyDeferred, Exit.fail(listenerConnectionError(Cause.squash(exit.cause))))
        }
        yield* Effect.logWarning('Jev inference LISTEN connection lost; reconnecting').pipe(
          Effect.annotateLogs({
            dependency: 'postgresql',
            channel: jevInferenceWorkChannel,
            backoffMs,
            wasListening,
            cause: Cause.pretty(exit.cause),
          }),
        )
      }
      resetReady()
      if (wasListening) backoffMs = 100
      yield* Effect.sleep(backoffMs)
      backoffMs = Math.min(5_000, backoffMs * 2)
    }
  }).pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()))

  yield* Scope.addFinalizer(
    resourceScope,
    Effect.gen(function* () {
      closed = true
      listening = false
      Deferred.doneUnsafe(readyDeferred, Exit.fail(listenerClosedError()))
      bumpWake()
      if (supervisorFiber !== undefined) {
        yield* Fiber.interrupt(supervisorFiber)
      }
    }),
  )

  const ensureListening: Effect.Effect<void, SqlError> = Effect.suspend(() => {
    if (closed) return Effect.fail(listenerClosedError())
    if (listening) return Effect.void
    if (!started) {
      started = true
      const pendingReady = readyDeferred
      return supervisor.pipe(
        Effect.forkIn(resourceScope),
        Effect.tap((fiber) =>
          Effect.sync(() => {
            supervisorFiber = fiber
          }),
        ),
        Effect.andThen(Deferred.await(pendingReady)),
      )
    }
    return Deferred.await(readyDeferred)
  })

  const awaitChangeSince = (version: number): Effect.Effect<void> =>
    Effect.suspend(() => (epoch !== version ? Effect.void : Deferred.await(nextWake)))

  return {
    ensureListening,
    version: () => epoch,
    awaitChangeSince,
  } satisfies typeof JevInferenceDispatchListener.Service
})

export const JevInferenceDispatchListenerLive = Layer.effect(
  JevInferenceDispatchListener,
  makeJevInferenceDispatchListener,
)

export const awaitJevInferenceDispatch = (scope: JevInferenceController, previous: readonly string[]) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const listener = yield* JevInferenceDispatchListener
    const seen = new Set(previous)
    const wait = Effect.gen(function* () {
      while (true) {
        yield* listener.ensureListening
        const version = listener.version()
        const now = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
        const [{ active, jobs }] = yield* sql`
          WITH controller AS MATERIALIZED (
            SELECT 1 FROM execution_controller_status AS controller WHERE ${activeController(sql, scope)}
          )
          SELECT EXISTS (SELECT 1 FROM controller) AS active, ARRAY(
            SELECT work.batch_id
            FROM jev_batch_plans_unresolved AS unresolved_plan
            JOIN jev_inference_work AS work USING (batch_id)
            JOIN jev_batch_plans AS plan USING (batch_id)
            JOIN authority_state AS authority ON authority.singleton
              AND authority.generation_hash = plan.authority_generation_hash
            CROSS JOIN controller
            WHERE unresolved_plan.account_id = ${scope.accountId}
              AND authority.kill_state = ${KillState.Clear} AND authority.effective = authority.maximum
              AND unresolved_plan.expires_at > ${now}::timestamptz
              AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = work.batch_id)
            ORDER BY unresolved_plan.expires_at, work.batch_id
            LIMIT ${maximumWatchedInferenceJobs}
          ) AS jobs`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(InferenceQueue)))
        if (!active) return { active: false } satisfies JevInferenceWatchResult
        const dispatch = jobs.filter((job) => !seen.has(job))
        if (dispatch.length > 0) return { active: true, pending: jobs, dispatch } satisfies JevInferenceWatchResult
        yield* listener.awaitChangeSince(version)
      }
    })
    return Option.getOrElse(
      yield* wait.pipe(Effect.timeoutOption('30 seconds')),
      (): JevInferenceWatchResult => ({ active: true, pending: previous, dispatch: [] }),
    )
  }).pipe(withObservedStage('bayn.jev.watch', { dependency: 'postgresql', slowAfterMs: null }))

const jobFromRow = (row: typeof WorkRow.Type): JevInferenceJob => ({
  schemaVersion: 'bayn.jev-inference-job.v1',
  jobId: row.batch_id,
  batchId: row.batch_id,
  cycleId: row.cycle_id,
  authorityGenerationHash: row.authority_generation_hash,
  expiresAt: row.expires_at,
  ...(row.admission_deadline_at === null ? {} : { admissionDeadlineAt: Date.parse(row.admission_deadline_at) }),
  status: row.claimed ? 'Claimed' : 'Prepared',
})

export const makeJevInferenceWorkStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const batches = yield* makeJevBatchStore
  const failure = (cause: unknown) =>
    operationalError({
      component: 'database',
      operation: 'jev-batch',
      message: 'Jev inference dispatch ownership could not be durably verified',
      cause,
    })
  const decodeRows = (input: unknown) => Schema.decodeUnknownEffect(Schema.Array(WorkRow), strictParseOptions)(input)
  const read = (input: string) =>
    Effect.gen(function* () {
      const jobId = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(input)
      const rows = yield* decodeRows(
        yield* sql`
        SELECT work.batch_id, plan.cycle_id, plan.authority_generation_hash,
          ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)} AS observed_at, ${jsonbText('plan.payload', InferenceWorkPayloadPaths.expiresAt)} AS expires_at,
          ${jsonbText('plan.payload', InferenceWorkPayloadPaths.schemaVersion)} AS plan_version, work.claimed_at IS NOT NULL AS claimed,
          to_char(work.admission_deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS admission_deadline_at
        FROM jev_inference_work AS work JOIN jev_batch_plans AS plan USING (batch_id)
        WHERE work.batch_id = ${jobId}`,
      )
      const row = rows[0]
      if (row === undefined) return null
      if (row.batch_id !== jobId) return yield* failure('Jev inference work differs from its plan identity')
      return jobFromRow(row)
    }).pipe(Effect.mapError(failure), withObservedStage('bayn.jev.worker.job-read', { dependency: 'postgresql' }))

  const pending = (input?: string) =>
    Effect.gen(function* () {
      const generation =
        input === undefined ? undefined : yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(input)
      const now = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      // Query the small trigger-maintained jev_batch_plans_unresolved queue on public tables
      // (avoiding historical jev_inference_work x jev_batch_results anti-joins), with fallback
      // when session-local pg_temp fixtures shadow the base tables without triggers.
      const rows = yield* decodeRows(
        yield* sql`
        WITH unresolved AS MATERIALIZED (
          SELECT work.batch_id, plan.cycle_id, plan.authority_generation_hash, work.claimed_at, work.admission_deadline_at, plan.payload
          FROM jev_batch_plans_unresolved AS unresolved_plan
          JOIN jev_inference_work AS work USING (batch_id)
          JOIN jev_batch_plans AS plan USING (batch_id)
          WHERE to_regclass('pg_temp.jev_batch_plans') IS NULL
            AND to_regclass('pg_temp.jev_inference_work') IS NULL
            AND to_regclass('pg_temp.jev_batch_results') IS NULL
            AND unresolved_plan.expires_at > ${now}::timestamptz
            AND ${generation === undefined ? sql`true` : sql`plan.authority_generation_hash = ${generation}`}
            AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = work.batch_id)
          UNION ALL
          SELECT work.batch_id, plan.cycle_id, plan.authority_generation_hash, work.claimed_at, work.admission_deadline_at, plan.payload
          FROM jev_inference_work AS work JOIN jev_batch_plans AS plan USING (batch_id)
          WHERE NOT (
              to_regclass('pg_temp.jev_batch_plans') IS NULL
              AND to_regclass('pg_temp.jev_inference_work') IS NULL
              AND to_regclass('pg_temp.jev_batch_results') IS NULL
            )
            AND ${generation === undefined ? sql`true` : sql`plan.authority_generation_hash = ${generation}`}
            AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = work.batch_id)
        )
        SELECT batch_id, cycle_id, authority_generation_hash,
          ${jsonbText('payload', InferenceWorkPayloadPaths.observedAt)} AS observed_at, ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)} AS expires_at,
          ${jsonbText('payload', InferenceWorkPayloadPaths.schemaVersion)} AS plan_version, claimed_at IS NOT NULL AS claimed,
          to_char(admission_deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS admission_deadline_at
        FROM unresolved WHERE ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)} > ${now}
        ORDER BY ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)}, batch_id LIMIT 64`,
      )
      return rows.map(jobFromRow)
    }).pipe(Effect.mapError(failure))

  const settleExpired = (input: string) =>
    Effect.gen(function* () {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* failure('Inference expiry recovery must commit independently')
      const accountId = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString, strictParseOptions)(input)
      const now = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      const CursorRow = Schema.Struct({
        last_expires_at: Schema.String,
        last_batch_id: Sha256Schema,
        next_attempt_at: Schema.NullOr(UtcDatabaseInstantSchema),
        waiting: Schema.Boolean,
      })
      const cursors = yield* Schema.decodeUnknownEffect(
        Schema.Array(CursorRow),
        strictParseOptions,
      )(
        yield* sql`SELECT last_expires_at, last_batch_id,
          COALESCE(next_attempt_at > ${now}::timestamptz, false) AS waiting,
          to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_attempt_at
          FROM jev_inference_recovery_cursor
          WHERE account_id = ${accountId}`,
      )
      const cursor = cursors[0]
      if (cursor !== undefined && cursor.next_attempt_at !== null && cursor.waiting)
        return {
          sealed: 0,
          failed: 0,
          remaining: true,
          nextAttemptAt: cursor.next_attempt_at,
        }
      // Scan the trigger-maintained unresolved queue on public tables so expiry recovery stays
      // O(unresolved) without anti-joining historical jev_inference_work x jev_batch_results,
      // while preserving fallback when pg_temp fixtures shadow base tables without triggers.
      const unresolved = sql`SELECT work.batch_id, plan.payload
        FROM jev_batch_plans_unresolved AS unresolved_plan
        JOIN jev_inference_work AS work USING (batch_id)
        JOIN jev_batch_plans AS plan USING (batch_id)
        WHERE to_regclass('pg_temp.jev_batch_plans') IS NULL
          AND to_regclass('pg_temp.jev_inference_work') IS NULL
          AND to_regclass('pg_temp.jev_batch_results') IS NULL
          AND unresolved_plan.account_id = ${accountId}
          AND unresolved_plan.expires_at <= ${now}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = work.batch_id)
        UNION ALL
        SELECT work.batch_id, plan.payload
        FROM jev_inference_work AS work JOIN jev_batch_plans AS plan USING (batch_id)
        JOIN autonomous_cycles AS cycle ON cycle.cycle_id = plan.cycle_id
        WHERE NOT (
            to_regclass('pg_temp.jev_batch_plans') IS NULL
            AND to_regclass('pg_temp.jev_inference_work') IS NULL
            AND to_regclass('pg_temp.jev_batch_results') IS NULL
          )
          AND cycle.account_id = ${accountId}
          AND NOT EXISTS (SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = work.batch_id)`
      const select = (after: typeof CursorRow.Type | undefined) =>
        sql`WITH unresolved AS MATERIALIZED (${unresolved})
          SELECT batch_id, ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)} AS expires_at FROM unresolved
          WHERE ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)} <= ${now}
            AND ${after === undefined ? sql`true` : sql`(${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)}, batch_id COLLATE "C") > (${after.last_expires_at}, ${after.last_batch_id} COLLATE "C")`}
          ORDER BY ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)}, batch_id COLLATE "C" LIMIT 64`.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ batch_id: Sha256Schema, expires_at: Schema.String })),
              strictParseOptions,
            ),
          ),
        )
      let candidates = yield* select(cursor)
      if (candidates.length === 0 && cursor !== undefined) candidates = yield* select(undefined)
      let sealed = 0
      let failed = 0
      for (const candidate of candidates) {
        const settled = yield* batches.finish(candidate.batch_id).pipe(Effect.result)
        if (Result.isSuccess(settled) && settled.success.result !== null) sealed += 1
        else {
          failed += 1
          yield* Effect.logWarning('Jev inference expiry recovery retained unresolved evidence').pipe(
            Effect.annotateLogs({ batchId: candidate.batch_id }),
          )
        }
      }
      const last = candidates.at(-1)
      const nextAttemptAt =
        failed > 0 ? utcInstantFromEpochMillis((yield* Clock.currentTimeMillis) + 30_000) : undefined
      // Progress is metadata only. Advance across failed historical rows too, so
      // one bad page cannot hide later expense evidence after a process restart.
      if (last !== undefined)
        yield* sql`INSERT INTO jev_inference_recovery_cursor (account_id, last_expires_at, last_batch_id, next_attempt_at)
          VALUES (${accountId}, ${last.expires_at}, ${last.batch_id}, ${nextAttemptAt ?? null}::timestamptz)
          ON CONFLICT (account_id) DO UPDATE
            SET last_expires_at = EXCLUDED.last_expires_at, last_batch_id = EXCLUDED.last_batch_id,
              next_attempt_at = EXCLUDED.next_attempt_at`
      const [remaining] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ remaining: Schema.Boolean })]),
        strictParseOptions,
      )(
        yield* sql`WITH unresolved AS MATERIALIZED (${unresolved})
          SELECT EXISTS (SELECT 1 FROM unresolved WHERE ${jsonbText('payload', InferenceWorkPayloadPaths.expiresAt)} <= ${now}) AS remaining`,
      )
      return {
        sealed,
        failed,
        remaining: remaining.remaining,
        ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
      }
    }).pipe(Effect.mapError(failure))

  const claim = (input: string, scope?: JevInferenceController) =>
    Effect.gen(function* () {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* failure('Jev inference must claim independently before provider work')
      const jobId = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(input)
      const pinnedObservation = getVerifiedObservationTupleForBatch(sql, jobId)
      const pinnedHash = pinnedObservation?.contentHash ?? null
      const pinnedTupleVersion = pinnedObservation?.tupleVersion ?? null
      const pinnedDigest = pinnedObservation?.pgSha256 ?? null
      const pinnedBindings = pinnedObservation?.bindings
      // Commit the exclusive expense claim before any provider I/O. A lost worker
      // leaves a claimed job, which can settle evidence but never regain dispatch.
      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(WorkClaimRow),
        strictParseOptions,
      )(
        yield* sql`WITH claimed AS (
          UPDATE jev_inference_work SET claimed_at = clock_timestamp()
          WHERE batch_id = ${jobId} AND claimed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM jev_batch_results WHERE batch_id = ${jobId})
            AND ${
              scope === undefined
                ? sql`TRUE`
                : sql`EXISTS (
              SELECT 1
              FROM execution_controller_status AS controller
              JOIN jev_batch_plans AS plan ON plan.batch_id = ${jobId}
              JOIN autonomous_cycles AS cycle USING (cycle_id)
              JOIN authority_state AS authority ON authority.singleton
                AND authority.generation_hash = plan.authority_generation_hash
              WHERE ${activeController(sql, scope)} AND cycle.account_id = ${scope.accountId}
                AND authority.kill_state = ${KillState.Clear} AND authority.effective = authority.maximum
              FOR SHARE OF controller, authority
            )`
            }
          RETURNING batch_id, dispatches, source_sha256,
            to_char(admission_deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS admission_deadline_at
        )
        SELECT claimed.dispatches, plan.payload AS plan, plan.cycle_id, plan.observation_hash,
          to_regclass('pg_temp.intraday_candidate_observations') IS NULL AS observation_public,
          encode(claimed.source_sha256, 'hex') AS source_seal,
          claimed.admission_deadline_at,
          (plan.tableoid::text || ':' || pg_relation_filenode(plan.tableoid)::text || ':' || plan.ctid::text || ':' || plan.xmin::text || ':' || plan.cmin::text) AS plan_tuple_version,
          (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) AS observation_tuple_version,
          CASE
            WHEN ${pinnedHash}::text IS NOT NULL
              AND ${pinnedTupleVersion}::text IS NOT NULL
              AND ${pinnedDigest}::text IS NOT NULL
              AND to_regclass('pg_temp.intraday_candidate_observations') IS NULL
              AND plan.observation_hash = ${pinnedHash}::text
              AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedTupleVersion}::text
            THEN claimed.source_sha256 = decode(${pinnedDigest}::text, 'hex')
            ELSE COALESCE(sha256(convert_to(candidate_observation_payload(observation.payload)::text, 'UTF8')) = claimed.source_sha256, false)
          END AS source_matches,
          CASE
            WHEN ${pinnedHash}::text IS NOT NULL
              AND ${pinnedTupleVersion}::text IS NOT NULL
              AND ${pinnedDigest}::text IS NOT NULL
              AND ${pinnedBindings !== undefined}::boolean
              AND to_regclass('pg_temp.intraday_candidate_observations') IS NULL
              AND plan.observation_hash = ${pinnedHash}::text
              AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedTupleVersion}::text
            THEN (
              observation.cycle_id = plan.cycle_id
              AND observation.observed_at = ${jsonbTimestamptz('plan.payload', InferenceWorkPayloadPaths.observedAt)}
              AND ${pinnedBindings?.authorityGenerationHash ?? null}::text = plan.authority_generation_hash
              AND ${pinnedBindings?.observedAt ?? null}::text = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)}
              AND ${pinnedBindings?.manifestObservedAt ?? null}::text = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)}
              AND ${pinnedBindings?.manifestSnapshotId ?? null}::text = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.snapshotId)}
              AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(${jsonbValue('plan.payload', InferenceWorkPayloadPaths.candidates)}) AS candidate
                WHERE candidate->>'status' = ${JevCandidatePlanStatus.Requested}
                  AND NOT (${sql.json(pinnedBindings?.eligibleSymbols ?? [])}::jsonb ? (candidate->>'symbol'))
              )
            )
            ELSE (
              SELECT
                observation.cycle_id = plan.cycle_id
                AND observation.observed_at = ${jsonbTimestamptz('plan.payload', InferenceWorkPayloadPaths.observedAt)}
                AND source."authorityGenerationHash" = plan.authority_generation_hash
                AND source."observedAt" = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)}
                AND source.manifest->>'observedAt' = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)}
                AND source.manifest->>'snapshotId' = ${jsonbText('plan.payload', InferenceWorkPayloadPaths.snapshotId)}
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(${jsonbValue('plan.payload', InferenceWorkPayloadPaths.candidates)}) AS candidate
                  WHERE candidate->>'status' = ${JevCandidatePlanStatus.Requested}
                    AND (
                      NOT ((source.manifest->'candidateSymbols') ? (candidate->>'symbol'))
                      OR EXISTS (
                        SELECT 1 FROM jsonb_array_elements(source.manifest->'candidateExclusions') AS excluded
                        WHERE excluded->>'symbol' = candidate->>'symbol'
                      )
                    )
                )
              FROM jsonb_to_record(candidate_observation_payload(observation.payload)) AS source(
                "authorityGenerationHash" text, "observedAt" text, manifest jsonb
              )
            )
          END AS observation_bindings_match
        FROM claimed JOIN jev_batch_plans AS plan USING (batch_id)
        JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash`.pipe(
          withObservedStage('bayn.jev.worker.source-seal', { dependency: 'postgresql' }),
        ),
      )
      const row = rows[0]
      if (row === undefined) return null
      if (!row.source_matches || row.source_seal === null)
        return yield* failure('Claimed inference differs from its admission source seal')
      if (row.observation_public) {
        setVerifiedObservationTuple(
          sql,
          {
            contentHash: row.observation_hash,
            tupleVersion: row.observation_tuple_version,
            pgSha256: row.source_seal,
          },
          { cycleId: row.cycle_id, batchId: jobId },
        )
      }
      // Concurrently prewarm PNGs on libuv's zlib pool BEFORE synchronous plan decoding so both
      // `decodeJevBatchPlan` and `makeJevDispatch` hit warm caches without serial main-thread stalls.
      if (
        typeof row.plan === 'object' &&
        row.plan !== null &&
        'candidates' in row.plan &&
        Array.isArray(row.plan.candidates)
      ) {
        const v59Inputs: unknown[] = []
        const legacySources: unknown[] = []
        for (const candidate of row.plan.candidates) {
          if (
            typeof candidate !== 'object' ||
            candidate === null ||
            candidate.status !== JevCandidatePlanStatus.Requested ||
            typeof candidate.request !== 'object' ||
            candidate.request === null
          )
            continue
          const input = (
            candidate.request as { readonly request?: { readonly protocol?: unknown; readonly chartSource?: unknown } }
          ).request
          if (typeof input !== 'object' || input === null) continue
          if (
            typeof input.protocol === 'object' &&
            input.protocol !== null &&
            usesXenonJevSystemOneFilter(input.protocol as Parameters<typeof usesXenonJevSystemOneFilter>[0])
          ) {
            v59Inputs.push(input)
          } else if (input.chartSource !== undefined) {
            legacySources.push(input.chartSource)
          }
        }
        if (v59Inputs.length > 0) yield* prewarmV59XenonChartBatch(v59Inputs)
        if (legacySources.length > 0) yield* prewarmNativeChartEvidenceBatch(legacySources)
      }
      const plan = yield* Effect.fromResult(decodeJevBatchPlan(row.plan))
      if (plan.batchId !== jobId) return yield* failure('Claimed inference differs from its immutable plan')
      const requests = plan.candidates.flatMap((candidate) =>
        candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
      )
      if (
        row.dispatches.length !== requests.length ||
        new Set(row.dispatches.map(({ requestId }) => requestId)).size !== requests.length
      )
        return yield* failure('Claimed inference dispatches do not cover the admitted cohort')
      const retainedByRequestId = new Map(row.dispatches.map((entry) => [entry.requestId, entry]))
      const dispatches = yield* Effect.forEach(requests, (request) =>
        Effect.gen(function* () {
          const retained = retainedByRequestId.get(request.requestId)
          if (retained === undefined) return yield* failure('Claimed inference request is absent from its cohort')
          const dispatch = yield* Effect.fromResult(makeJevDispatch({ request, claimedAt: retained.claimedAt }))
          const visualClaimsMatch =
            dispatch.visualClaim === null && retained.visualClaim === null
              ? true
              : dispatch.visualClaim !== null &&
                retained.visualClaim !== null &&
                (yield* Effect.fromResult(canonicalHashV1Result(dispatch.visualClaim))) ===
                  (yield* Effect.fromResult(canonicalHashV1Result(retained.visualClaim)))
          if (!visualClaimsMatch)
            return yield* failure('Claimed inference visual request differs from its original admission')
          return dispatch
        }),
      ).pipe(withObservedStage('bayn.jev.worker.dispatch-replay'))
      const job: JevInferenceJob = {
        schemaVersion: 'bayn.jev-inference-job.v1',
        jobId: plan.batchId,
        batchId: plan.batchId,
        cycleId: plan.cycleId,
        authorityGenerationHash: plan.authorityGenerationHash,
        expiresAt: plan.expiresAt,
        ...(row.admission_deadline_at === null ? {} : { admissionDeadlineAt: Date.parse(row.admission_deadline_at) }),
        status: 'Claimed',
      }
      return {
        job,
        admission: { plan, result: null, dispatches },
        completionSource: makeClaimedJevSource(plan, row.source_seal, {
          planTupleVersion: row.plan_tuple_version,
          observationTupleVersion: row.observation_tuple_version,
          observationBindingsVerified: row.observation_bindings_match,
        }),
      }
    }).pipe(Effect.mapError(failure), withObservedStage('bayn.jev.worker.claim'))

  const resume = (cycleInput: string, generationInput: string) =>
    Effect.gen(function* () {
      const cycleId = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(cycleInput)
      const generation = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(generationInput)
      const now = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      const pinnedTuple = getVerifiedObservationTupleForCycle(sql, cycleId)
      const pinnedHash = pinnedTuple?.contentHash ?? null
      const pinnedTupleVersion = pinnedTuple?.tupleVersion ?? null
      const pinnedDigest = pinnedTuple?.pgSha256 ?? null
      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({
            batch_id: Sha256Schema,
            observation_hash: Sha256Schema,
            observation_tuple_version: Schema.String,
            source_pg_sha256: Sha256Schema,
            source_matches: Schema.Boolean,
          }),
        ),
        strictParseOptions,
      )(
        yield* sql`SELECT work.batch_id, plan.observation_hash,
          (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) AS observation_tuple_version,
          encode(work.source_sha256, 'hex') AS source_pg_sha256,
          CASE
            WHEN ${pinnedHash}::text IS NOT NULL
              AND ${pinnedTupleVersion}::text IS NOT NULL
              AND ${pinnedDigest}::text IS NOT NULL
              AND plan.observation_hash = ${pinnedHash}::text
              AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedTupleVersion}::text
              AND work.source_sha256 = decode(${pinnedDigest}::text, 'hex')
            THEN true
            ELSE COALESCE(sha256(convert_to(candidate_observation_payload(observation.payload)::text, 'UTF8')) = work.source_sha256, false)
          END AS source_matches
        FROM jev_inference_work AS work JOIN jev_batch_plans AS plan USING (batch_id)
        JOIN jev_batch_results AS result USING (batch_id)
        JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
        WHERE plan.cycle_id = ${cycleId} AND plan.authority_generation_hash = ${generation}
          AND ${jsonbTimestamptz('plan.payload', InferenceWorkPayloadPaths.expiresAt)} > ${now}::timestamptz
          AND (work.admission_deadline_at IS NULL OR work.admission_deadline_at > ${now}::timestamptz)
        ORDER BY ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)} DESC, work.batch_id DESC LIMIT 1`,
      )
      const row = rows[0]
      if (row === undefined) return null
      if (!row.source_matches) return yield* failure('Completed inference differs from its admission source seal')
      setVerifiedObservationTuple(
        sql,
        {
          contentHash: row.observation_hash,
          tupleVersion: row.observation_tuple_version,
          pgSha256: row.source_pg_sha256,
        },
        { cycleId },
      )
      const loadSource = Effect.gen(function* () {
        const [source] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ payload: Schema.Unknown })]),
          strictParseOptions,
        )(
          yield* sql`SELECT candidate_observation_payload(payload) AS payload FROM intraday_candidate_observations WHERE content_hash = ${row.observation_hash}`,
        )
        return yield* Effect.fromResult(restoreJevObservation(source.payload))
      }).pipe(
        Effect.mapError(failure),
        withObservedStage('bayn.jev.decision-source-restore', { dependency: 'postgresql' }),
      )
      return { batchId: row.batch_id, loadSource }
    }).pipe(Effect.mapError(failure))

  return { read, pending, claim, resume, settleExpired } satisfies typeof JevInferenceWorkStore.Service
})

export const JevInferenceWorkStoreLive = Layer.effect(JevInferenceWorkStore, makeJevInferenceWorkStore)
