import type { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
import { forwardPerformanceSnapshot } from '@/src/forward-performance/postgres/snapshot'
import {
  IsoDateSchema,
  NonNegativeFiniteSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcDatabaseInstantSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '@/src/schemas'
import {
  BrokerObservationSummarySchema,
  ControllerBuildGroupSchema,
  ControllerBuildTruncationReason,
  ControllerEvidenceError,
  ControllerObservationRefSchema,
  DiagnosticEvidenceClass,
  ReconciliationSummarySchema,
  StandbyIdentitySchema,
  buildControllerEvidenceResult,
  defaultControllerBuildBudget,
  defaultOmittedAndUnmeasuredSources,
  isStatementTimeoutError,
  mergeBuildGroups,
  planByteBudgetedChunks,
  type ControllerBuildEvidence,
  type ControllerBuildGroup,
  type ControllerObservationRef,
  type PostcloseStandbyWitness,
  type StandbyIdentity,
} from '@/tools/operations/postclose-controller-evidence/core'

const nanosPerMillisecond = 1_000_000n
const maxStatementTimeoutMs = 300_000
const maxLockTimeoutMs = 2_000

const StatementTimeoutMsSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxStatementTimeoutMs }))

const decodeInput = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  value: unknown,
  message: string,
): Effect.Effect<S['Type'], ControllerEvidenceError> =>
  Schema.decodeUnknownEffect(
    schema,
    strictParseOptions,
  )(value).pipe(Effect.mapError((cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message, cause })))

const decodeRows = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, label: string) =>
  Effect.flatMap((rows: unknown) =>
    Schema.decodeUnknownEffect(
      Schema.Array(schema),
      strictParseOptions,
    )(rows).pipe(
      Effect.mapError(
        (cause) =>
          new ControllerEvidenceError({
            code: 'QUERY_FAILED',
            message: `Failed decoding ${label}`,
            cause,
          }),
      ),
    ),
  )

const KeyRowSchema = Schema.Struct({ key: Sha256Schema })
const IdentityRowSchema = Schema.Struct({
  dbUser: StandbyIdentitySchema.fields.dbUser,
  isInRecovery: StandbyIdentitySchema.fields.isInRecovery,
  transactionReadOnly: StandbyIdentitySchema.fields.transactionReadOnly,
  replayLagSeconds: Schema.NullOr(NonNegativeFiniteSchema),
  queriedAt: UtcDatabaseInstantSchema,
})
const JsonRowSchema = Schema.Struct({ row: Schema.Record(Schema.String, Schema.Unknown) })

interface MonotonicBudget {
  readonly remainingWholeMs: Effect.Effect<number>
  readonly isExhausted: Effect.Effect<boolean>
  readonly clampTimeoutMs: (capMs: number) => Effect.Effect<number | null>
  readonly requireTimeoutMs: (capMs: number, stage: string) => Effect.Effect<number, ControllerEvidenceError>
}

const makeMonotonicBudget = (maxTotalDurationMs: number): Effect.Effect<MonotonicBudget> =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((startedAtNanos) => {
      const deadlineNanos = startedAtNanos + BigInt(maxTotalDurationMs) * nanosPerMillisecond
      const remainingNanos = Clock.monotonicTimeNanos.pipe(Effect.map((nowNanos) => deadlineNanos - nowNanos))
      const remainingWholeMs = remainingNanos.pipe(
        Effect.map((remaining) => (remaining <= 0n ? 0 : Number(remaining / nanosPerMillisecond))),
      )
      const clampTimeoutMs = (capMs: number) =>
        remainingWholeMs.pipe(Effect.map((remaining) => (remaining <= 0 ? null : Math.min(capMs, remaining))))
      return {
        remainingWholeMs,
        isExhausted: remainingNanos.pipe(Effect.map((remaining) => remaining <= 0n)),
        clampTimeoutMs,
        requireTimeoutMs: (capMs: number, stage: string) =>
          clampTimeoutMs(capMs).pipe(
            Effect.flatMap((timeoutMs) =>
              timeoutMs === null
                ? Effect.fail(
                    new ControllerEvidenceError({
                      code: 'QUERY_FAILED',
                      message: `Monotonic total budget exhausted before ${stage}`,
                    }),
                  )
                : Effect.succeed(timeoutMs),
            ),
          ),
      }
    }),
  )

const withReadOnlySnapshot =
  (sql: PgClient.PgClient, timeoutMs: number) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ControllerEvidenceError> =>
    decodeInput(
      StatementTimeoutMsSchema,
      timeoutMs,
      `statement_timeout must be an integer between 1 and ${maxStatementTimeoutMs} ms`,
    ).pipe(
      Effect.flatMap((effectiveMs) => {
        const lockTimeoutMs = Math.min(maxLockTimeoutMs, effectiveMs)
        return forwardPerformanceSnapshot(sql)
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                SELECT
                  pg_catalog.set_config('jit', 'off', true),
                  pg_catalog.set_config('timezone', 'UTC', true),
                  pg_catalog.set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true),
                  pg_catalog.set_config('statement_timeout', ${`${effectiveMs}ms`}, true)
              `
              return yield* effect
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              cause instanceof ControllerEvidenceError
                ? cause
                : new ControllerEvidenceError({
                    code: 'QUERY_FAILED',
                    message: 'Read-only PostgreSQL query failed',
                    cause,
                  }),
            ),
          )
      }),
    )

export interface ControllerBuildReadRequest {
  readonly accountId: string
  readonly brokerEnvironment: BrokerEnvironment
  readonly startAt: string
  readonly endAtExclusive: string
  readonly explicitControllerKey?: string
  readonly requireStandby?: boolean
  readonly maxRowsPerChunk?: number
  readonly maxDiskBytesPerChunk?: number
  readonly chunkTimeoutMs?: number
  readonly maxTotalDurationMs?: number
  readonly maxChunks?: number
}

export interface StandbyWitnessReadRequest extends ControllerBuildReadRequest {
  readonly sessionDate: string
  readonly sealedBindingSha256?: string | null
  readonly promotionEligible?: false
  readonly includeAllAccountsInCompanions?: boolean
  readonly subsectionTimeoutMs?: number
}

interface ValidatedBuildRequest {
  readonly accountId: string
  readonly brokerEnvironment: BrokerEnvironment
  readonly startAt: string
  readonly endAtExclusive: string
  readonly explicitControllerKey: string | undefined
  readonly requireStandby: boolean
  readonly maxRowsPerChunk: number
  readonly maxDiskBytesPerChunk: number
  readonly chunkTimeoutMs: number
  readonly maxTotalDurationMs: number
  readonly maxChunks: number
}

const validateBuildRequest = (
  request: ControllerBuildReadRequest,
): Effect.Effect<ValidatedBuildRequest, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const accountId = yield* decodeInput(StrictNonEmptyStringSchema, request.accountId, 'Invalid accountId')
    const startAt = yield* decodeInput(UtcSourceTimestampSchema, request.startAt, 'Invalid startAt UTC instant')
    const endAtExclusive = yield* decodeInput(
      UtcSourceTimestampSchema,
      request.endAtExclusive,
      'Invalid endAtExclusive UTC instant',
    )
    if (Date.parse(endAtExclusive) <= Date.parse(startAt)) {
      return yield* new ControllerEvidenceError({
        code: 'INVALID_INPUT',
        message: 'endAtExclusive must be strictly greater than startAt',
      })
    }
    const explicitControllerKey =
      request.explicitControllerKey === undefined
        ? undefined
        : yield* decodeInput(
            Sha256Schema,
            request.explicitControllerKey,
            'explicitControllerKey must be a 64-character lowercase hex SHA-256 digest',
          )
    const chunkTimeoutMs = yield* decodeInput(
      StatementTimeoutMsSchema,
      request.chunkTimeoutMs ?? defaultControllerBuildBudget.chunkTimeoutMs,
      `Invalid chunkTimeoutMs (must be an integer between 1 and ${maxStatementTimeoutMs} ms)`,
    )
    const maxRowsPerChunk = yield* decodeInput(
      PositiveIntegerSchema,
      request.maxRowsPerChunk ?? defaultControllerBuildBudget.maxRowsPerChunk,
      'Invalid maxRowsPerChunk',
    )
    const maxDiskBytesPerChunk = yield* decodeInput(
      PositiveIntegerSchema,
      request.maxDiskBytesPerChunk ?? defaultControllerBuildBudget.maxDiskBytesPerChunk,
      'Invalid maxDiskBytesPerChunk',
    )
    const maxTotalDurationMs = yield* decodeInput(
      PositiveIntegerSchema,
      request.maxTotalDurationMs ?? defaultControllerBuildBudget.maxTotalDurationMs,
      'Invalid maxTotalDurationMs',
    )
    const maxChunks = yield* decodeInput(
      PositiveIntegerSchema,
      request.maxChunks ?? defaultControllerBuildBudget.maxChunks,
      'Invalid maxChunks',
    )
    return {
      accountId,
      brokerEnvironment: request.brokerEnvironment,
      startAt,
      endAtExclusive,
      explicitControllerKey,
      requireStandby: request.requireStandby ?? true,
      maxRowsPerChunk,
      maxDiskBytesPerChunk,
      chunkTimeoutMs,
      maxTotalDurationMs,
      maxChunks,
    }
  })

export const readStandbyIdentity = (
  sql: PgClient.PgClient,
  options?: { readonly requireStandby?: boolean; readonly timeoutMs?: number },
): Effect.Effect<{ readonly standby: StandbyIdentity; readonly queriedAt: string }, ControllerEvidenceError> =>
  withReadOnlySnapshot(
    sql,
    options?.timeoutMs ?? defaultControllerBuildBudget.subsectionTimeoutMs,
  )(
    Effect.gen(function* () {
      const rows = yield* sql`
        SELECT
          current_user AS "dbUser",
          pg_catalog.pg_is_in_recovery() AS "isInRecovery",
          current_setting('transaction_read_only') = 'on' AS "transactionReadOnly",
          CASE
            WHEN pg_catalog.pg_is_in_recovery() AND pg_catalog.pg_last_xact_replay_timestamp() IS NOT NULL
            THEN GREATEST(0, round(extract(epoch FROM transaction_timestamp() - pg_catalog.pg_last_xact_replay_timestamp())::numeric, 3))::double precision
            ELSE NULL
          END AS "replayLagSeconds",
          to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "queriedAt"
      `.pipe(decodeRows(IdentityRowSchema, 'standby identity'))
      const row = rows[0]
      if (row === undefined) {
        return yield* new ControllerEvidenceError({
          code: 'QUERY_FAILED',
          message: 'PostgreSQL identity probe returned no row',
        })
      }
      if (!row.transactionReadOnly) {
        return yield* new ControllerEvidenceError({
          code: 'STANDBY_REQUIRED',
          message: 'PostgreSQL session did not enforce transaction_read_only=on',
        })
      }
      if ((options?.requireStandby ?? true) && !row.isInRecovery) {
        return yield* new ControllerEvidenceError({
          code: 'STANDBY_REQUIRED',
          message: 'PostgreSQL target is not a read-only standby (pg_is_in_recovery() is false)',
        })
      }
      return {
        standby: {
          dbUser: row.dbUser,
          isInRecovery: row.isInRecovery,
          transactionReadOnly: row.transactionReadOnly,
          replayLagSeconds: row.replayLagSeconds,
        },
        queriedAt: row.queriedAt,
      }
    }),
  )

/**
 * Resolve source-bound controller keys for an account from authority_generations (and live_capital_grants for live),
 * matching the authority binding contract used by systemControllerPassQuery and live-profitability-audit-postgres.
 */
export const readSourceBoundControllerKeys = (
  sql: PgClient.PgClient,
  accountId: string,
  brokerEnvironment: BrokerEnvironment,
  explicitControllerKey?: string,
  timeoutMs: number = defaultControllerBuildBudget.subsectionTimeoutMs,
): Effect.Effect<readonly string[], ControllerEvidenceError> =>
  Effect.gen(function* () {
    const validatedAccount = yield* decodeInput(StrictNonEmptyStringSchema, accountId, 'Invalid accountId')
    const validatedExplicit =
      explicitControllerKey === undefined
        ? undefined
        : yield* decodeInput(
            Sha256Schema,
            explicitControllerKey,
            'explicitControllerKey must be a 64-character lowercase hex SHA-256 digest',
          )
    return yield* withReadOnlySnapshot(
      sql,
      timeoutMs,
    )(
      Effect.gen(function* () {
        const retained = yield* sql`
          SELECT DISTINCT broker_identity_hash AS key
          FROM public.authority_generations
          WHERE account_id = ${validatedAccount}
            AND broker_environment = ${brokerEnvironment}
            AND broker_identity_hash IS NOT NULL
          ORDER BY broker_identity_hash
        `.pipe(decodeRows(KeyRowSchema, 'authority_generations controller keys'))
        const grants =
          brokerEnvironment === BrokerEnvironment.Live
            ? yield* sql`
                SELECT DISTINCT broker_identity_hash AS key
                FROM public.live_capital_grants
                WHERE account_id = ${validatedAccount}
                  AND broker_environment = 'live'
                  AND schema_version = 'bayn.live-capital-grant.v1'
                  AND broker_identity_hash IS NOT NULL
                ORDER BY broker_identity_hash
              `.pipe(decodeRows(KeyRowSchema, 'live_capital_grants controller keys'))
            : []
        const bound = [...new Set([...retained, ...grants].map(({ key }) => key))].sort()
        if (bound.length === 0) {
          return yield* new ControllerEvidenceError({
            code: 'UNBOUND_CONTROLLER_KEY',
            message: `No retained ${brokerEnvironment} controller key found in authority_generations for account ${validatedAccount}`,
          })
        }
        if (validatedExplicit !== undefined) {
          if (!bound.includes(validatedExplicit)) {
            return yield* new ControllerEvidenceError({
              code: 'UNBOUND_CONTROLLER_KEY',
              message: `Explicit controller key ${validatedExplicit} is not bound to ${brokerEnvironment} account ${validatedAccount}`,
            })
          }
          return [validatedExplicit]
        }
        return bound
      }),
    )
  })

/**
 * Pass 1 (ZERO TOAST): scan execution_controller_observations_time (controller_key, recorded_at) and capture
 * (observation_id, xmin, recorded_at, pg_column_size(status)). On PostgreSQL 18, pg_column_size reads the
 * 18-byte TOAST pointer header in the heap without fetching TOAST chunks.
 */
export const readControllerObservationRefs = (
  sql: PgClient.PgClient,
  controllerKeys: readonly string[],
  startAt: string,
  endAtExclusive: string,
  timeoutMs: number = defaultControllerBuildBudget.chunkTimeoutMs,
): Effect.Effect<readonly ControllerObservationRef[], ControllerEvidenceError> =>
  withReadOnlySnapshot(
    sql,
    timeoutMs,
  )(
    sql`
      SELECT
        observation_id::text AS "observationId",
        xmin::text AS version,
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
        pg_column_size(status)::integer AS "statusDiskBytes"
      FROM public.execution_controller_observations
      WHERE controller_key = ANY(${controllerKeys}::text[])
        AND recorded_at >= ${startAt}::timestamptz
        AND recorded_at <  ${endAtExclusive}::timestamptz
      ORDER BY observation_id
    `.pipe(decodeRows(ControllerObservationRefSchema, 'controller observation refs')),
  )

/**
 * Pass 2 (bounded PK chunk): fetch and aggregate executionBuild for one byte-budgeted slice of observation_ids
 * using the partitioned (observation_id, recorded_at) primary key and promoted direct columns (zero TOAST on
 * trusted rows, falling back to status JSONB on legacy/untrusted rows) while double-checking xmin immutability,
 * controller_key, recorded_at, and interval.
 */
const readControllerBuildChunk = (
  sql: PgClient.PgClient,
  controllerKeys: readonly string[],
  startAt: string,
  endAtExclusive: string,
  chunk: readonly ControllerObservationRef[],
  timeoutMs: number,
): Effect.Effect<readonly ControllerBuildGroup[], ControllerEvidenceError> =>
  withReadOnlySnapshot(
    sql,
    timeoutMs,
  )(
    Effect.gen(function* () {
      const ids = chunk.map((ref) => ref.observationId)
      const recordedAts = chunk.map((ref) => ref.recordedAt)
      const versions = chunk.map((ref) => ref.version)
      const groups = yield* sql`
        WITH expected(observation_id, recorded_at, version) AS (
          SELECT * FROM unnest(${ids}::bigint[], ${recordedAts}::timestamptz[], ${versions}::text[])
        ),
        matched AS (
          SELECT
            o.recorded_at,
            CASE
              WHEN o.inserted_xid IS NOT NULL AND o.xmin <> '2'::xid AND o.xmin = o.inserted_xid::xid
              THEN o.execution_build_source_revision
              ELSE o.status #>> '{last_pass,executionBuild,sourceRevision}'
            END AS source_revision,
            CASE
              WHEN o.inserted_xid IS NOT NULL AND o.xmin <> '2'::xid AND o.xmin = o.inserted_xid::xid
              THEN o.execution_build_image_digest
              ELSE o.status #>> '{last_pass,executionBuild,imageDigest}'
            END AS image_digest
          FROM expected e
          JOIN public.execution_controller_observations o
            ON o.observation_id = e.observation_id
           AND o.recorded_at = e.recorded_at
           AND o.xmin::text = e.version
           AND o.controller_key = ANY(${controllerKeys}::text[])
           AND o.recorded_at >= ${startAt}::timestamptz
           AND o.recorded_at <  ${endAtExclusive}::timestamptz
        )
        SELECT
          COALESCE(source_revision, 'MISSING') AS rev,
          COALESCE(image_digest, 'MISSING') AS digest,
          count(*)::integer AS n,
          to_char(min(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS lo,
          to_char(max(recorded_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS hi
        FROM matched
        GROUP BY 1, 2
      `.pipe(decodeRows(ControllerBuildGroupSchema, 'controller build chunk'))
      const matchedCount = groups.reduce((sum, row) => sum + row.n, 0)
      if (matchedCount !== chunk.length) {
        return yield* new ControllerEvidenceError({
          code: 'INTEGRITY_MISMATCH',
          message: `Controller observation chunk matched ${matchedCount} of ${chunk.length} expected immutable rows`,
        })
      }
      return groups
    }),
  )

const collectControllerBuildEvidence = (
  sql: PgClient.PgClient,
  request: ValidatedBuildRequest,
  budget: MonotonicBudget,
): Effect.Effect<ControllerBuildEvidence, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const keyTimeoutMs = yield* budget.requireTimeoutMs(request.chunkTimeoutMs, 'controller key resolution')
    const controllerKeys = yield* readSourceBoundControllerKeys(
      sql,
      request.accountId,
      request.brokerEnvironment,
      request.explicitControllerKey,
      keyTimeoutMs,
    )
    const scope = {
      accountId: request.accountId,
      brokerEnvironment: request.brokerEnvironment,
      controllerKeys,
      startAt: request.startAt,
      endAtExclusive: request.endAtExclusive,
    }
    const refTimeoutMs = yield* budget.requireTimeoutMs(request.chunkTimeoutMs, 'controller observation inventory')
    const refs = yield* readControllerObservationRefs(
      sql,
      controllerKeys,
      request.startAt,
      request.endAtExclusive,
      refTimeoutMs,
    )
    const queue = [
      ...planByteBudgetedChunks(refs, {
        maxRowsPerChunk: request.maxRowsPerChunk,
        maxDiskBytesPerChunk: request.maxDiskBytesPerChunk,
      }),
    ]
    const builds = new Map<string, ControllerBuildGroup>()
    let scannedCount = 0
    let chunksCompleted = 0
    let chunksTimedOutAndSplit = 0
    let truncationReason: ControllerBuildTruncationReason | null = null

    if (queue.length === 0 && (yield* budget.isExhausted)) {
      truncationReason = ControllerBuildTruncationReason.WallClockBudgetExceeded
    }

    while (queue.length > 0) {
      const effectiveTimeoutMs = yield* budget.clampTimeoutMs(request.chunkTimeoutMs)
      if (effectiveTimeoutMs === null) {
        truncationReason = ControllerBuildTruncationReason.WallClockBudgetExceeded
        break
      }
      if (chunksCompleted >= request.maxChunks) {
        truncationReason = ControllerBuildTruncationReason.ChunkLimitExceeded
        break
      }
      const chunk = queue.shift()
      if (chunk === undefined || chunk.length === 0) continue

      const outcome = yield* readControllerBuildChunk(
        sql,
        controllerKeys,
        request.startAt,
        request.endAtExclusive,
        chunk,
        effectiveTimeoutMs,
      ).pipe(
        Effect.matchEffect({
          onFailure: (error) => {
            if (!isStatementTimeoutError(error)) return Effect.fail(error)
            return Effect.succeed({ _tag: 'Timeout' as const })
          },
          onSuccess: (groups) => Effect.succeed({ _tag: 'Ok' as const, groups }),
        }),
      )

      if (outcome._tag === 'Timeout') {
        if ((yield* budget.remainingWholeMs) <= 0) {
          truncationReason = ControllerBuildTruncationReason.WallClockBudgetExceeded
          break
        }
        if (chunk.length === 1) {
          truncationReason =
            effectiveTimeoutMs < request.chunkTimeoutMs
              ? ControllerBuildTruncationReason.WallClockBudgetExceeded
              : ControllerBuildTruncationReason.SingleRowStatementTimeout
          break
        }
        const midpoint = Math.floor(chunk.length / 2)
        const left = chunk.slice(0, midpoint)
        const right = chunk.slice(midpoint)
        queue.unshift(left, right)
        chunksTimedOutAndSplit += 1
        continue
      }

      mergeBuildGroups(builds, outcome.groups)
      scannedCount += chunk.length
      chunksCompleted += 1

      if (yield* budget.isExhausted) {
        truncationReason = ControllerBuildTruncationReason.WallClockBudgetExceeded
        break
      }
    }

    return buildControllerEvidenceResult({
      scope,
      refs,
      scannedCount,
      chunksCompleted,
      chunksTimedOutAndSplit,
      truncationReason,
      builds,
    })
  })

export const readBoundedControllerBuildEvidence = (
  sql: PgClient.PgClient,
  request: ControllerBuildReadRequest,
): Effect.Effect<ControllerBuildEvidence, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const validated = yield* validateBuildRequest(request)
    const budget = yield* makeMonotonicBudget(validated.maxTotalDurationMs)
    const identityTimeoutMs = yield* budget.requireTimeoutMs(validated.chunkTimeoutMs, 'standby identity probe')
    yield* readStandbyIdentity(sql, {
      requireStandby: validated.requireStandby,
      timeoutMs: identityTimeoutMs,
    })
    return yield* collectControllerBuildEvidence(sql, validated, budget)
  })

/**
 * Full bounded post-close standby witness combining the four fast companion sections (each in its own short
 * read-only transaction) with the byte-budgeted controller build aggregator under one shared monotonic budget,
 * preserving promotionEligible=false.
 */
export const readPostcloseStandbyWitness = (
  sql: PgClient.PgClient,
  request: StandbyWitnessReadRequest,
): Effect.Effect<PostcloseStandbyWitness, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const validated = yield* validateBuildRequest(request)
    const sessionDate = yield* decodeInput(IsoDateSchema, request.sessionDate, 'Invalid sessionDate')
    const sealedBindingSha256 =
      request.sealedBindingSha256 === undefined || request.sealedBindingSha256 === null
        ? null
        : yield* decodeInput(
            Sha256Schema,
            request.sealedBindingSha256,
            'sealedBindingSha256 must be a 64-character lowercase hex SHA-256 digest',
          )
    if (request.promotionEligible !== undefined && request.promotionEligible !== false) {
      return yield* new ControllerEvidenceError({
        code: 'INVALID_INPUT',
        message: 'Post-close diagnostic standby witness must preserve promotionEligible=false',
      })
    }
    const subsectionTimeoutMs = yield* decodeInput(
      StatementTimeoutMsSchema,
      request.subsectionTimeoutMs ?? defaultControllerBuildBudget.subsectionTimeoutMs,
      `Invalid subsectionTimeoutMs (must be an integer between 1 and ${maxStatementTimeoutMs} ms)`,
    )

    const budget = yield* makeMonotonicBudget(validated.maxTotalDurationMs)
    const identityTimeoutMs = yield* budget.requireTimeoutMs(subsectionTimeoutMs, 'standby identity probe')
    const { standby, queriedAt } = yield* readStandbyIdentity(sql, {
      requireStandby: validated.requireStandby,
      timeoutMs: identityTimeoutMs,
    })
    const includeAll = request.includeAllAccountsInCompanions === true

    const brokerTimeoutMs = yield* budget.requireTimeoutMs(subsectionTimeoutMs, 'broker_observations query')
    const brokerObs = yield* withReadOnlySnapshot(
      sql,
      brokerTimeoutMs,
    )(
      sql`
        SELECT
          account_id,
          source_revision,
          available,
          CASE
            WHEN completed_at IS NULL THEN NULL
            ELSE to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
          END AS completed_at
        FROM public.broker_observations
        ${includeAll ? sql`` : sql`WHERE account_id = ${validated.accountId}`}
        ORDER BY account_id
      `.pipe(decodeRows(BrokerObservationSummarySchema, 'broker_observations')),
    )

    const reconTimeoutMs = yield* budget.requireTimeoutMs(subsectionTimeoutMs, 'reconciliations query')
    const reconciliations = yield* withReadOnlySnapshot(
      sql,
      reconTimeoutMs,
    )(
      sql`
        SELECT
          account_id,
          status,
          count(*)::integer AS n,
          to_char(max(reconciled_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS hi
        FROM public.reconciliations
        WHERE reconciled_at >= ${validated.startAt}::timestamptz
          AND reconciled_at <  ${validated.endAtExclusive}::timestamptz
          ${includeAll ? sql`` : sql`AND account_id = ${validated.accountId}`}
        GROUP BY 1, 2
        ORDER BY 1, 2
      `.pipe(decodeRows(ReconciliationSummarySchema, 'reconciliations')),
    )

    const churnTimeoutMs = yield* budget.requireTimeoutMs(subsectionTimeoutMs, 'execution_order_churn_daily query')
    const orderChurnRows = yield* withReadOnlySnapshot(
      sql,
      churnTimeoutMs,
    )(
      sql`
        SELECT row_to_json(c) AS row
        FROM public.execution_order_churn_daily c
        WHERE c.session_date = ${sessionDate}::date
          ${includeAll ? sql`` : sql`AND c.account_id = ${validated.accountId}`}
        ORDER BY c.account_id, c.symbol, c.strategy_name NULLS FIRST, c.strategy_parameter_schema_version NULLS FIRST
      `.pipe(decodeRows(JsonRowSchema, 'execution_order_churn_daily')),
    )

    const slippageTimeoutMs = yield* budget.requireTimeoutMs(subsectionTimeoutMs, 'execution_fill_slippage_daily query')
    const fillSlippageRows = yield* withReadOnlySnapshot(
      sql,
      slippageTimeoutMs,
    )(
      sql`
        SELECT row_to_json(s) AS row
        FROM public.execution_fill_slippage_daily s
        WHERE s.session_date = ${sessionDate}::date
          ${includeAll ? sql`` : sql`AND s.account_id = ${validated.accountId}`}
        ORDER BY s.account_id, s.symbol, s.side, s.strategy_name NULLS FIRST, s.strategy_parameter_schema_version NULLS FIRST
      `.pipe(decodeRows(JsonRowSchema, 'execution_fill_slippage_daily')),
    )

    const controllerBuilds = yield* collectControllerBuildEvidence(sql, validated, budget)

    return {
      schemaVersion: 'bayn.postclose-standby-witness.v1',
      queriedAt,
      standbyVerified: standby.isInRecovery && standby.transactionReadOnly,
      standby,
      scope: {
        accountId: validated.accountId,
        brokerEnvironment: validated.brokerEnvironment,
        sessionDate,
        startAt: validated.startAt,
        endAtExclusive: validated.endAtExclusive,
        controllerKeys: controllerBuilds.scope.controllerKeys,
        promotionEligible: false,
        evidenceClass: DiagnosticEvidenceClass.DiagnosticOnlyNonQualifying,
        sealedBindingSha256,
      },
      brokerObs,
      controllerBuilds,
      reconciliations,
      orderChurn: orderChurnRows.map(({ row }) => row),
      fillSlippage: fillSlippageRows.map(({ row }) => row),
      omittedAndUnmeasuredSources: defaultOmittedAndUnmeasuredSources,
    }
  })
