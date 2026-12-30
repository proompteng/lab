import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, Schema } from 'effect'
import type { Connection } from 'effect/sql/SqlConnection'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import type { RuntimeConfig } from '../config/model'
import { classifyDatabaseError, databaseError, DatabaseError } from './database-error'
import { migrationLoader } from './migrations'
import { migrationTimeoutMs, withMigrationRetry, type MigrationRetryPolicy } from './migration-deadline'
import { PostgresClientLive } from './postgres-client'

export const MIGRATION_STARTUP_LOCK_NAMESPACE = 1_111_578_958 // ASCII "BAYN"
export const MIGRATION_STARTUP_LOCK_KEY = 2

export interface StartupMigrationOptions {
  readonly loader?: typeof migrationLoader
  readonly operationTimeoutMs?: number
  readonly retryPolicy?: Partial<MigrationRetryPolicy>
  readonly lockWaitChunkMs?: number
  readonly lockKey?: readonly [number, number]
}

const PositiveInteger = Schema.Int.check(Schema.isGreaterThan(0))
const MigrationBoundaryRow = Schema.Struct({
  current_exists: Schema.Boolean,
  legacy_exists: Schema.Boolean,
})
const MigrationIdentityRow = Schema.Struct({ migration_id: PositiveInteger, name: Schema.String })
const MigrationLatestRow = Schema.Struct({ latest_id: Schema.Int })
const StrictParseOptions = { onExcessProperty: 'error' } as const
const decodeMigrationBoundary = Schema.decodeUnknownEffect(Schema.Tuple([MigrationBoundaryRow]), StrictParseOptions)
const decodeMigrationIdentities = Schema.decodeUnknownEffect(Schema.Array(MigrationIdentityRow), StrictParseOptions)
const decodeMigrationLatest = Schema.decodeUnknownEffect(Schema.Tuple([MigrationLatestRow]), StrictParseOptions)
const decodeBooleanValue = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Boolean])]))

const mapMigrationError = (cause: unknown): DatabaseError =>
  cause instanceof DatabaseError
    ? cause
    : isSqlError(cause)
      ? classifyDatabaseError('migrate', cause)
      : databaseError({ failure: 'migration', operation: 'migrate', message: 'PostgreSQL migration failed', cause })

type QueryRunner = (statement: string) => Effect.Effect<ReadonlyArray<unknown>, SqlError>

const inspectMigrationState = (runQuery: QueryRunner, loader: typeof migrationLoader) =>
  Effect.gen(function* () {
    const planned = yield* loader
    const maxMigrationId = planned.reduce((max, [id]) => Math.max(max, id), 0)
    const hasDuplicateIds = new Set(planned.map(([id]) => id)).size !== planned.length
    const [boundary] = yield* decodeMigrationBoundary(
      yield* runQuery(`
        SELECT
          to_regclass('public.schema_migrations') IS NOT NULL AS current_exists,
          to_regclass('public.bayn_schema_migrations') IS NOT NULL AS legacy_exists
      `),
    )
    if (boundary.legacy_exists) {
      return yield* databaseError({
        failure: 'migration',
        operation: 'migrate',
        message: 'legacy migration tracker is unsupported after the hard cut',
      })
    }
    if (boundary.current_exists) {
      const identities = yield* decodeMigrationIdentities(
        yield* runQuery('SELECT migration_id, name FROM schema_migrations WHERE migration_id = 1'),
      )
      const [initial] = identities
      if (identities.length !== 1 || initial?.name !== 'initial_schema') {
        return yield* databaseError({
          failure: 'migration',
          operation: 'migrate',
          message: 'legacy migration history is unsupported after the hard cut',
        })
      }
      const [latest] = yield* decodeMigrationLatest(
        yield* runQuery('SELECT COALESCE(max(migration_id), 0)::integer AS latest_id FROM schema_migrations'),
      )
      if (!hasDuplicateIds && latest.latest_id >= maxMigrationId) {
        return 'up-to-date' as const
      }
    }
    return 'pending' as const
  })

const migrateWithLoader = (loader: typeof migrationLoader) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const state = yield* inspectMigrationState((statement) => sql.unsafe(statement), loader)
    if (state === 'up-to-date') return
    yield* PgMigrator.run({ loader, table: 'schema_migrations' })
  })

export const postgresMigrations = migrateWithLoader(migrationLoader).pipe(
  Effect.mapError(mapMigrationError),
  Effect.asVoid,
)

const tryAcquireStartupLock = (connection: Connection, lockNamespace: number, lockKey: number) =>
  connection.executeValues('SELECT pg_try_advisory_lock($1::integer, $2::integer)', [lockNamespace, lockKey]).pipe(
    Effect.flatMap(decodeBooleanValue),
    Effect.map(([[acquired]]) => acquired),
  )

const isStartupLockHeld = (connection: Connection, lockNamespace: number, lockKey: number) =>
  connection
    .executeValues(
      `SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE pid = pg_backend_pid()
          AND locktype = 'advisory'
          AND objsubid = 2
          AND classid = ($1::integer)::oid
          AND objid = ($2::integer)::oid
          AND granted
      )`,
      [lockNamespace, lockKey],
    )
    .pipe(
      Effect.flatMap(decodeBooleanValue),
      Effect.map(([[held]]) => held),
    )

const releaseStartupLock = (connection: Connection, lockNamespace: number, lockKey: number) =>
  connection
    .executeValues('SELECT pg_advisory_unlock($1::integer, $2::integer)', [lockNamespace, lockKey])
    .pipe(Effect.timeout('2 seconds'), Effect.ignore)

const waitForStartupLockChunk = (
  connection: Connection,
  lockNamespace: number,
  lockKey: number,
  lockWaitChunkMs: number,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* connection.executeUnprepared('BEGIN', [], undefined)
      const outcome = yield* restore(
        Effect.gen(function* () {
          yield* connection.executeUnprepared(`SET LOCAL lock_timeout = '${lockWaitChunkMs}ms'`, [], undefined)
          yield* connection.executeValues('SELECT pg_advisory_lock($1::integer, $2::integer)', [lockNamespace, lockKey])
        }),
      ).pipe(Effect.exit)
      if (outcome._tag === 'Success') {
        yield* connection.executeUnprepared('COMMIT', [], undefined)
        return 'acquired' as const
      }
      yield* connection.executeUnprepared('ROLLBACK', [], undefined).pipe(Effect.ignore)
      const failure = outcome.cause.reasons.filter((reason) => reason._tag === 'Fail').map((reason) => reason.error)[0]
      if (isSqlError(failure) && failure.reason._tag === 'LockTimeoutError') {
        return 'timed-out' as const
      }
      return yield* Effect.failCause(outcome.cause)
    }),
  )

export const runStartupMigrations = (config: Pick<RuntimeConfig, 'postgres'>, options?: StartupMigrationOptions) => {
  const loader = options?.loader ?? migrationLoader
  const operationTimeoutMs = options?.operationTimeoutMs ?? migrationTimeoutMs
  const [lockNamespace, lockKey] = options?.lockKey ?? [MIGRATION_STARTUP_LOCK_NAMESPACE, MIGRATION_STARTUP_LOCK_KEY]
  const statementTimeoutMs = Math.max(1, Math.floor(operationTimeoutMs - Math.min(5_000, operationTimeoutMs / 2)))
  const lockWaitChunkMs = Math.max(50, Math.min(options?.lockWaitChunkMs ?? 5_000, Math.floor(statementTimeoutMs / 2)))

  const run = Effect.gen(function* () {
    const context = yield* Layer.build(
      PostgresClientLive(
        { postgres: config.postgres, operationTimeoutMs },
        { maxConnections: 2, applicationName: 'bayn-migrations' },
      ),
    )
    yield* Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const initialState = yield* inspectMigrationState((statement) => sql.unsafe(statement), loader).pipe(
        Effect.mapError(mapMigrationError),
      )
      if (initialState === 'up-to-date') return

      const leaseConn = yield* sql.reserve.pipe(Effect.mapError(mapMigrationError))
      let leaseHeld = false
      yield* Effect.gen(function* () {
        leaseHeld = yield* tryAcquireStartupLock(leaseConn, lockNamespace, lockKey).pipe(
          Effect.mapError(mapMigrationError),
        )
        if (!leaseHeld) {
          yield* Effect.logInfo(
            'Another worker holds the PostgreSQL startup migration lease; waiting for migrations to complete.',
          ).pipe(Effect.annotateLogs({ lockNamespace, lockKey }))
          while (!leaseHeld) {
            const current = yield* inspectMigrationState(
              (statement) => leaseConn.execute(statement, [], undefined),
              loader,
            ).pipe(Effect.mapError(mapMigrationError))
            if (current === 'up-to-date') return
            const waitOutcome = yield* waitForStartupLockChunk(leaseConn, lockNamespace, lockKey, lockWaitChunkMs).pipe(
              Effect.mapError(mapMigrationError),
            )
            if (waitOutcome === 'acquired') leaseHeld = true
          }
        }

        const afterLease = yield* inspectMigrationState((statement) => sql.unsafe(statement), loader).pipe(
          Effect.mapError(mapMigrationError),
        )
        if (afterLease === 'up-to-date') return

        const attempt = Effect.gen(function* () {
          const held = yield* isStartupLockHeld(leaseConn, lockNamespace, lockKey).pipe(
            Effect.mapError(mapMigrationError),
          )
          if (!held) {
            return yield* databaseError({
              failure: 'migration',
              operation: 'migrate',
              message: 'PostgreSQL startup migration lease was lost before execution',
            })
          }
          yield* migrateWithLoader(loader).pipe(Effect.mapError(mapMigrationError))
        })
        yield* withMigrationRetry(attempt, options?.retryPolicy)
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => (leaseHeld ? releaseStartupLock(leaseConn, lockNamespace, lockKey) : Effect.void)),
        ),
      )
    }).pipe(Effect.provideContext(context))
  }).pipe(Effect.scoped)

  return run.pipe(
    Effect.mapError(mapMigrationError),
    Effect.timeoutOrElse({
      duration: operationTimeoutMs,
      orElse: () =>
        Effect.fail(
          databaseError({
            failure: 'migration',
            operation: 'migrate',
            message: `PostgreSQL migration timed out after ${operationTimeoutMs}ms`,
          }),
        ),
    }),
  )
}

export const PostgresMigrationsLive = (config: Pick<RuntimeConfig, 'postgres'>) =>
  Layer.effectDiscard(runStartupMigrations(config))
