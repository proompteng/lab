import type { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Schema } from 'effect'

import { BrokerEnvironment } from '@/src/broker/identity'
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

const validTimeoutMs = (value: number | undefined, fallback: number): number => {
  const candidate = value ?? fallback
  if (!Number.isInteger(candidate) || candidate < 1 || candidate > 300_000) return fallback
  return candidate
}

const withReadOnlySnapshot =
  (sql: PgClient.PgClient, timeoutMs: number) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ControllerEvidenceError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
          yield* sql`SET LOCAL jit = off`
          yield* sql`SET LOCAL timezone = 'UTC'`
          yield* sql`SET LOCAL lock_timeout = '2s'`
          yield* sql.unsafe(`SET LOCAL statement_timeout = '${validTimeoutMs(timeoutMs, 2_000)}ms'`)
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

const validateInterval = (startAt: string, endAtExclusive: string) =>
  Effect.gen(function* () {
    const start = yield* Schema.decodeUnknownEffect(
      UtcSourceTimestampSchema,
      strictParseOptions,
    )(startAt).pipe(
      Effect.mapError(
        (cause) =>
          new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid startAt UTC instant', cause }),
      ),
    )
    const end = yield* Schema.decodeUnknownEffect(
      UtcSourceTimestampSchema,
      strictParseOptions,
    )(endAtExclusive).pipe(
      Effect.mapError(
        (cause) =>
          new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid endAtExclusive UTC instant', cause }),
      ),
    )
    if (Date.parse(end) <= Date.parse(start)) {
      return yield* new ControllerEvidenceError({
        code: 'INVALID_INPUT',
        message: 'endAtExclusive must be strictly greater than startAt',
      })
    }
    return { startAt: start, endAtExclusive: end }
  })

export const readStandbyIdentity = (
  sql: PgClient.PgClient,
  options?: { readonly requireStandby?: boolean; readonly timeoutMs?: number },
): Effect.Effect<{ readonly standby: StandbyIdentity; readonly queriedAt: string }, ControllerEvidenceError> =>
  withReadOnlySnapshot(
    sql,
    validTimeoutMs(options?.timeoutMs, defaultControllerBuildBudget.subsectionTimeoutMs),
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
 * reusing the exact authority binding contract used by systemControllerPassQuery and live-profitability-audit-postgres.
 */
export const readSourceBoundControllerKeys = (
  sql: PgClient.PgClient,
  accountId: string,
  brokerEnvironment: BrokerEnvironment,
  explicitControllerKey?: string,
  timeoutMs: number = defaultControllerBuildBudget.subsectionTimeoutMs,
): Effect.Effect<readonly string[], ControllerEvidenceError> =>
  Effect.gen(function* () {
    const validatedAccount = yield* Schema.decodeUnknownEffect(
      StrictNonEmptyStringSchema,
      strictParseOptions,
    )(accountId).pipe(
      Effect.mapError(
        (cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid accountId', cause }),
      ),
    )
    const validatedExplicit =
      explicitControllerKey === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(
            Sha256Schema,
            strictParseOptions,
          )(explicitControllerKey).pipe(
            Effect.mapError(
              (cause) =>
                new ControllerEvidenceError({
                  code: 'INVALID_INPUT',
                  message: 'explicitControllerKey must be a 64-character lowercase hex SHA-256 digest',
                  cause,
                }),
            ),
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
 * using execution_controller_observations_pkey while double-checking xmin immutability, controller_key, and interval.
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
      const versions = chunk.map((ref) => ref.version)
      const groups = yield* sql`
        WITH expected(observation_id, version) AS (
          SELECT * FROM unnest(${ids}::bigint[], ${versions}::text[])
        ),
        matched AS (
          SELECT
            o.recorded_at,
            o.status->'last_pass'->'executionBuild' AS build
          FROM expected e
          JOIN public.execution_controller_observations o
            ON o.observation_id = e.observation_id
           AND o.xmin::text = e.version
           AND o.controller_key = ANY(${controllerKeys}::text[])
           AND o.recorded_at >= ${startAt}::timestamptz
           AND o.recorded_at <  ${endAtExclusive}::timestamptz
        )
        SELECT
          COALESCE(build->>'sourceRevision', 'MISSING') AS rev,
          COALESCE(build->>'imageDigest', 'MISSING') AS digest,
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

export const readBoundedControllerBuildEvidence = (
  sql: PgClient.PgClient,
  request: ControllerBuildReadRequest,
): Effect.Effect<ControllerBuildEvidence, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const { startAt, endAtExclusive } = yield* validateInterval(request.startAt, request.endAtExclusive)
    const chunkTimeoutMs = validTimeoutMs(request.chunkTimeoutMs, defaultControllerBuildBudget.chunkTimeoutMs)
    const maxRowsPerChunk = yield* Schema.decodeUnknownEffect(
      PositiveIntegerSchema,
      strictParseOptions,
    )(request.maxRowsPerChunk ?? defaultControllerBuildBudget.maxRowsPerChunk).pipe(
      Effect.mapError(
        (cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid maxRowsPerChunk', cause }),
      ),
    )
    const maxDiskBytesPerChunk = yield* Schema.decodeUnknownEffect(
      PositiveIntegerSchema,
      strictParseOptions,
    )(request.maxDiskBytesPerChunk ?? defaultControllerBuildBudget.maxDiskBytesPerChunk).pipe(
      Effect.mapError(
        (cause) =>
          new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid maxDiskBytesPerChunk', cause }),
      ),
    )
    const maxTotalDurationMs = yield* Schema.decodeUnknownEffect(
      PositiveIntegerSchema,
      strictParseOptions,
    )(request.maxTotalDurationMs ?? defaultControllerBuildBudget.maxTotalDurationMs).pipe(
      Effect.mapError(
        (cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid maxTotalDurationMs', cause }),
      ),
    )
    const maxChunks = yield* Schema.decodeUnknownEffect(
      PositiveIntegerSchema,
      strictParseOptions,
    )(request.maxChunks ?? defaultControllerBuildBudget.maxChunks).pipe(
      Effect.mapError(
        (cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid maxChunks', cause }),
      ),
    )

    yield* readStandbyIdentity(sql, {
      requireStandby: request.requireStandby ?? true,
      timeoutMs: chunkTimeoutMs,
    })

    const controllerKeys = yield* readSourceBoundControllerKeys(
      sql,
      request.accountId,
      request.brokerEnvironment,
      request.explicitControllerKey,
      chunkTimeoutMs,
    )
    const scope = {
      accountId: request.accountId,
      brokerEnvironment: request.brokerEnvironment,
      controllerKeys,
      startAt,
      endAtExclusive,
    }
    const refs = yield* readControllerObservationRefs(sql, controllerKeys, startAt, endAtExclusive, chunkTimeoutMs)
    const queue = [...planByteBudgetedChunks(refs, { maxRowsPerChunk, maxDiskBytesPerChunk })]
    const builds = new Map<string, ControllerBuildGroup>()
    const startedAtMs = yield* Clock.currentTimeMillis
    let scannedCount = 0
    let chunksCompleted = 0
    let chunksTimedOutAndSplit = 0
    let truncationReason: ControllerBuildTruncationReason | null = null

    while (queue.length > 0) {
      const nowMs = yield* Clock.currentTimeMillis
      if (nowMs - startedAtMs >= maxTotalDurationMs) {
        truncationReason = ControllerBuildTruncationReason.WallClockBudgetExceeded
        break
      }
      if (chunksCompleted >= maxChunks) {
        truncationReason = ControllerBuildTruncationReason.ChunkLimitExceeded
        break
      }
      const chunk = queue.shift()
      if (chunk === undefined || chunk.length === 0) continue

      const outcome = yield* readControllerBuildChunk(
        sql,
        controllerKeys,
        startAt,
        endAtExclusive,
        chunk,
        chunkTimeoutMs,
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
        if (chunk.length === 1) {
          truncationReason = ControllerBuildTruncationReason.SingleRowStatementTimeout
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

/**
 * Full bounded post-close standby witness combining the four fast companion sections (each in its own short
 * read-only transaction) with the byte-budgeted controller build aggregator, preserving promotionEligible=false.
 */
export const readPostcloseStandbyWitness = (
  sql: PgClient.PgClient,
  request: StandbyWitnessReadRequest,
): Effect.Effect<PostcloseStandbyWitness, ControllerEvidenceError> =>
  Effect.gen(function* () {
    const sessionDate = yield* Schema.decodeUnknownEffect(
      IsoDateSchema,
      strictParseOptions,
    )(request.sessionDate).pipe(
      Effect.mapError(
        (cause) => new ControllerEvidenceError({ code: 'INVALID_INPUT', message: 'Invalid sessionDate', cause }),
      ),
    )
    const { startAt, endAtExclusive } = yield* validateInterval(request.startAt, request.endAtExclusive)
    const sealedBindingSha256 =
      request.sealedBindingSha256 === undefined || request.sealedBindingSha256 === null
        ? null
        : yield* Schema.decodeUnknownEffect(
            Sha256Schema,
            strictParseOptions,
          )(request.sealedBindingSha256).pipe(
            Effect.mapError(
              (cause) =>
                new ControllerEvidenceError({
                  code: 'INVALID_INPUT',
                  message: 'sealedBindingSha256 must be a 64-character lowercase hex SHA-256 digest',
                  cause,
                }),
            ),
          )
    if (request.promotionEligible !== undefined && request.promotionEligible !== false) {
      return yield* new ControllerEvidenceError({
        code: 'INVALID_INPUT',
        message: 'Post-close diagnostic standby witness must preserve promotionEligible=false',
      })
    }

    const subsectionTimeoutMs = validTimeoutMs(
      request.subsectionTimeoutMs,
      defaultControllerBuildBudget.subsectionTimeoutMs,
    )
    const { standby, queriedAt } = yield* readStandbyIdentity(sql, {
      requireStandby: request.requireStandby ?? true,
      timeoutMs: subsectionTimeoutMs,
    })
    const includeAll = request.includeAllAccountsInCompanions === true

    const brokerObs = yield* withReadOnlySnapshot(
      sql,
      subsectionTimeoutMs,
    )(
      (includeAll
        ? sql`
            SELECT
              account_id,
              source_revision,
              available,
              CASE
                WHEN completed_at IS NULL THEN NULL
                ELSE to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              END AS completed_at
            FROM public.broker_observations
            ORDER BY account_id
          `
        : sql`
            SELECT
              account_id,
              source_revision,
              available,
              CASE
                WHEN completed_at IS NULL THEN NULL
                ELSE to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
              END AS completed_at
            FROM public.broker_observations
            WHERE account_id = ${request.accountId}
            ORDER BY account_id
          `
      ).pipe(decodeRows(BrokerObservationSummarySchema, 'broker_observations')),
    )

    const reconciliations = yield* withReadOnlySnapshot(
      sql,
      subsectionTimeoutMs,
    )(
      (includeAll
        ? sql`
            SELECT
              account_id,
              status,
              count(*)::integer AS n,
              to_char(max(reconciled_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS hi
            FROM public.reconciliations
            WHERE reconciled_at >= ${startAt}::timestamptz
              AND reconciled_at <  ${endAtExclusive}::timestamptz
            GROUP BY 1, 2
            ORDER BY 1, 2
          `
        : sql`
            SELECT
              account_id,
              status,
              count(*)::integer AS n,
              to_char(max(reconciled_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS hi
            FROM public.reconciliations
            WHERE account_id = ${request.accountId}
              AND reconciled_at >= ${startAt}::timestamptz
              AND reconciled_at <  ${endAtExclusive}::timestamptz
            GROUP BY 1, 2
            ORDER BY 1, 2
          `
      ).pipe(decodeRows(ReconciliationSummarySchema, 'reconciliations')),
    )

    const orderChurnRows = yield* withReadOnlySnapshot(
      sql,
      subsectionTimeoutMs,
    )(
      (includeAll
        ? sql`
            SELECT row_to_json(c) AS row
            FROM public.execution_order_churn_daily c
            WHERE c.session_date = ${sessionDate}::date
            ORDER BY c.account_id, c.symbol, c.strategy_name
          `
        : sql`
            SELECT row_to_json(c) AS row
            FROM public.execution_order_churn_daily c
            WHERE c.account_id = ${request.accountId}
              AND c.session_date = ${sessionDate}::date
            ORDER BY c.account_id, c.symbol, c.strategy_name
          `
      ).pipe(decodeRows(JsonRowSchema, 'execution_order_churn_daily')),
    )

    const fillSlippageRows = yield* withReadOnlySnapshot(
      sql,
      subsectionTimeoutMs,
    )(
      (includeAll
        ? sql`
            SELECT row_to_json(s) AS row
            FROM public.execution_fill_slippage_daily s
            WHERE s.session_date = ${sessionDate}::date
            ORDER BY s.account_id, s.symbol, s.side, s.strategy_name
          `
        : sql`
            SELECT row_to_json(s) AS row
            FROM public.execution_fill_slippage_daily s
            WHERE s.account_id = ${request.accountId}
              AND s.session_date = ${sessionDate}::date
            ORDER BY s.account_id, s.symbol, s.side, s.strategy_name
          `
      ).pipe(decodeRows(JsonRowSchema, 'execution_fill_slippage_daily')),
    )

    const controllerBuilds = yield* readBoundedControllerBuildEvidence(sql, request)

    return {
      schemaVersion: 'bayn.postclose-standby-witness.v1',
      queriedAt,
      standbyVerified: standby.isInRecovery && standby.transactionReadOnly,
      standby,
      scope: {
        accountId: request.accountId,
        brokerEnvironment: request.brokerEnvironment,
        sessionDate,
        startAt,
        endAtExclusive,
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
