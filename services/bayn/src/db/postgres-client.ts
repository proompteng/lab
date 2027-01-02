import { isIP, Socket } from 'node:net'

import { PgClient } from '@effect/sql-pg'
import { Clock, Context, Duration, Effect, Exit, FileSystem, Layer, Redacted, Schedule, Schema, Scope } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import type { RuntimeConfig } from '../config/model'
import { StrictNonEmptyStringSchema } from '../schemas'
import { classifyDatabaseError, databaseError, type DatabaseError, runDatabase } from './database-error'

export const PostgresTlsServerNameSchema = StrictNonEmptyStringSchema.check(
  Schema.makeFilter((value: string) => isIP(value) === 0 && isIP(value.replace(/^\[|\]$/g, '')) === 0, {
    expected: 'a non-empty DNS servername rather than an IP address',
  }),
)

export type PostgresClientConfig = Pick<RuntimeConfig, 'operationTimeoutMs' | 'alpaca'> & {
  readonly postgres: RuntimeConfig['postgres'] & { readonly servername?: string | undefined }
}

export const postgresHealthCheck = (sql: PgClient.PgClient) => runDatabase('health', sql`SELECT 1`.pipe(Effect.asVoid))

const RefusedConnection = Schema.Struct({ code: Schema.Literal('ECONNREFUSED') })
const startupConnectionRefused = (cause: unknown): boolean =>
  isSqlError(cause) && cause.reason._tag === 'ConnectionError' && Schema.is(RefusedConnection)(cause.reason.cause)

export const connectPostgresWithStartupRetry = <A, R>(open: Effect.Effect<A, SqlError, R | Scope.Scope>) =>
  Effect.gen(function* () {
    const parent = yield* Effect.scope
    const attempt = Effect.gen(function* () {
      const scope = yield* Scope.fork(parent)
      return yield* open.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
      )
    })
    return yield* attempt.pipe(
      Effect.tapError((cause) =>
        startupConnectionRefused(cause)
          ? Effect.logWarning('PostgreSQL startup connection refused').pipe(
              Effect.annotateLogs({ dependency: 'postgresql', operation: 'connect', code: 'ECONNREFUSED' }),
            )
          : Effect.void,
      ),
      Effect.retry({ while: startupConnectionRefused, times: 2, schedule: Schedule.spaced('1 second') }),
    )
  })

export const executionReadWritePoolOptions = {
  maxConnections: 8,
  applicationName: 'bayn-exec-rw',
} as const

export const executionReadOnlyPoolOptions = {
  maxConnections: 4,
  applicationName: 'bayn-exec-ro',
  readOnly: true,
} as const

export interface SharedExecutionPostgresPools {
  readonly key: string
  readonly rw: PgClient.PgClient
  readonly ro: PgClient.PgClient
  readonly rwContext: Context.Context<PgClient.PgClient | SqlClient.SqlClient>
  readonly rwLayer: Layer.Layer<PgClient.PgClient | SqlClient.SqlClient>
  readonly roLayer: Layer.Layer<PgClient.PgClient | SqlClient.SqlClient>
}

const sharedExecutionPostgresPools = new Map<string, SharedExecutionPostgresPools>()

const sharedExecutionPoolKey = (config: PostgresClientConfig): string | undefined => {
  if (config.postgres === undefined) return undefined
  return JSON.stringify([
    Redacted.value(config.postgres.url),
    config.postgres.tls,
    config.postgres.caPath,
    config.postgres.servername ?? null,
  ])
}

export const activeSharedExecutionPostgresPools = (
  config: PostgresClientConfig,
): SharedExecutionPostgresPools | undefined => {
  const key = sharedExecutionPoolKey(config)
  return key === undefined ? undefined : sharedExecutionPostgresPools.get(key)
}

export const postgresPoolMaxIdleTimeoutMs = 30_000

export const postgresClientTimeouts = (config: Pick<PostgresClientConfig, 'operationTimeoutMs' | 'alpaca'>) => {
  const passBudgetMs = Math.min(
    config.operationTimeoutMs,
    config.alpaca?.reconciliationIntervalMs ?? config.operationTimeoutMs,
  )
  // The SQL adapter can spend five seconds canceling a query. Let the server abort first and leave rollback time.
  const statementTimeoutMs = Math.max(1, Math.floor(passBudgetMs - Math.min(5_000, passBudgetMs / 2)))
  // Keep the socket inactivity deadline between statement_timeout and passBudgetMs so TCP-blackholed queries
  // close before recovery needs the writer permit while healthy slow queries still abort server-side first.
  const socketTimeoutMs = Math.max(1, Math.floor((statementTimeoutMs + passBudgetMs) / 2))
  // Effect's usage-TTL pool sweeps once per idleTimeout, so an idle socket can wait up to 2 * idleTimeout before
  // clean Terminate retirement. Keep 2 * idleTimeout strictly below socketTimeoutMs so idle pooled connections
  // retire cleanly rather than hitting the blackhole socket inactivity deadline.
  const idleTimeoutMs = Math.max(
    1,
    Math.min(
      postgresPoolMaxIdleTimeoutMs,
      Math.floor((socketTimeoutMs - Math.min(2_500, Math.floor(socketTimeoutMs / 4))) / 2),
    ),
  )
  return { passBudgetMs, statementTimeoutMs, socketTimeoutMs, idleTimeoutMs } as const
}

export const PostgresClientLive = (
  config: PostgresClientConfig,
  options: { readonly maxConnections: number; readonly applicationName: string; readonly readOnly?: boolean } = {
    maxConnections: 8,
    applicationName: 'bayn',
  },
) => {
  const { statementTimeoutMs, socketTimeoutMs, idleTimeoutMs } = postgresClientTimeouts(config)
  const sessionConnection = Effect.try({
    try: () => {
      const url = new URL(Redacted.value(config.postgres.url))
      const existingOptions = url.searchParams.get('options')
      url.searchParams.set(
        'options',
        `${existingOptions === null ? '' : `${existingOptions} `}-c statement_timeout=${statementTimeoutMs}${options.readOnly === true ? ' -c default_transaction_read_only=on' : ''}`,
      )
      return {
        url: Redacted.make(url.toString()),
        host:
          url.searchParams.getAll('host').at(-1) ??
          (decodeURIComponent(url.hostname.replace(/^\[|\]$/g, '')) || 'localhost'),
        port: Number(url.searchParams.getAll('port').at(-1) ?? (url.port || '5432')),
        username: url.searchParams.getAll('user').at(-1) ?? (decodeURIComponent(url.username) || undefined),
        database:
          url.searchParams.getAll('dbname').at(-1) ??
          (decodeURIComponent(url.pathname.replace(/^\//, '')) || undefined),
      }
    },
    catch: () =>
      databaseError({ failure: 'invariant', operation: 'connect', message: 'invalid PostgreSQL connection URL' }),
  })
  const servername = config.postgres.tls ? config.postgres.servername : undefined
  const readTlsOptions = Effect.gen(function* () {
    if (!config.postgres.tls) return undefined
    if (servername !== undefined && !Schema.is(PostgresTlsServerNameSchema)(servername)) {
      return yield* databaseError({
        failure: 'invariant',
        operation: 'tls',
        message: 'invalid PostgreSQL TLS servername',
      })
    }
    const fileSystem = yield* FileSystem.FileSystem
    const ca = yield* fileSystem.readFileString(config.postgres.caPath).pipe(
      Effect.mapError((cause) =>
        databaseError({
          failure: 'unavailable',
          operation: 'tls',
          message: 'failed to read PostgreSQL CA certificate',
          cause,
        }),
      ),
    )
    return {
      ca,
      rejectUnauthorized: true,
      ...(servername === undefined ? {} : { servername }),
    } as const
  })
  return Layer.merge(
    Layer.succeed(Statement.SpanPropagationEnabled, true),
    Layer.unwrap(
      readTlsOptions.pipe(
        Effect.flatMap((ssl) =>
          sessionConnection.pipe(
            Effect.map(({ url, host, port, username, database }) =>
              PgClient.layerFrom(
                PgClient.make({
                  url,
                  host,
                  port,
                  username,
                  database,
                  ssl,
                  applicationName: options.applicationName,
                  connectTimeout: statementTimeoutMs,
                  stream: () => {
                    const socket = new Socket()
                    socket.setNoDelay(true)
                    socket.setTimeout(socketTimeoutMs, () => {
                      socket.destroy(new Error('PostgreSQL connection exceeded its inactivity deadline'))
                    })
                    return socket.connect(host.startsWith('/') ? { path: `${host}/.s.PGSQL.${port}` } : { host, port })
                  },
                  idleTimeout: Duration.millis(idleTimeoutMs),
                  maxConnections: options.maxConnections,
                  minConnections: 0,
                  transformJson: false,
                }).pipe(
                  // Warm the connection before exposing the client. Only initialization is retried, never caller SQL.
                  Effect.tap((sql) => sql`SELECT 1`),
                  connectPostgresWithStartupRetry,
                  Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
                  Effect.mapError((cause) => classifyDatabaseError('connect', cause)),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

export const acquireSharedExecutionPostgresPools = (
  config: PostgresClientConfig,
): Effect.Effect<SharedExecutionPostgresPools, DatabaseError, Scope.Scope | FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const key = sharedExecutionPoolKey(config)
    if (key === undefined) {
      return yield* databaseError({
        failure: 'invariant',
        operation: 'connect',
        message: 'missing PostgreSQL configuration for shared execution pools',
      })
    }
    const existing = sharedExecutionPostgresPools.get(key)
    if (existing !== undefined) return existing
    const rwContext = yield* Layer.build(PostgresClientLive(config, executionReadWritePoolOptions))
    const roContext = yield* Layer.build(PostgresClientLive(config, executionReadOnlyPoolOptions))
    const rw = Context.get(rwContext, PgClient.PgClient)
    const ro = Context.get(roContext, PgClient.PgClient)
    const pools: SharedExecutionPostgresPools = {
      key,
      rw,
      ro,
      rwContext,
      rwLayer: Layer.succeedContext(rwContext),
      roLayer: Layer.succeedContext(roContext),
    }
    const previous = sharedExecutionPostgresPools.get(key)
    sharedExecutionPostgresPools.set(key, pools)
    yield* Scope.addFinalizer(
      yield* Effect.scope,
      Effect.sync(() => {
        if (sharedExecutionPostgresPools.get(key) !== pools) return
        if (previous === undefined) sharedExecutionPostgresPools.delete(key)
        else sharedExecutionPostgresPools.set(key, previous)
      }),
    )
    return pools
  })

export const SharedExecutionReadWritePostgresLive = (config: PostgresClientConfig) =>
  Layer.unwrap(
    Effect.sync(
      () =>
        activeSharedExecutionPostgresPools(config)?.rwLayer ??
        PostgresClientLive(config, executionReadWritePoolOptions),
    ),
  )

export const SharedExecutionReadOnlyPostgresLive = (config: PostgresClientConfig) =>
  Layer.unwrap(
    Effect.sync(
      () =>
        activeSharedExecutionPostgresPools(config)?.roLayer ?? PostgresClientLive(config, executionReadOnlyPoolOptions),
    ),
  )
