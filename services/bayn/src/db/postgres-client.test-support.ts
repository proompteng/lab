import assert from 'node:assert/strict'
import * as actualNet from 'node:net'
import { mock } from 'bun:test'
import * as actualPostgres from '@effect/sql-pg'
import { Duration, Effect, Exit, FileSystem, Redacted } from 'effect'

const netExports = { ...actualNet }
const postgresExports = { ...actualPostgres }
type PgMakeOptions = Parameters<typeof actualPostgres.PgClient.make>[0]
const configured: PgMakeOptions[] = []
const sockets: TestSocket[] = []
let allowMockPoolCreation = false
let createdMockClients = 0

class TestSocket {
  readonly calls: string[] = []
  destination: unknown
  timeout: (() => void) | undefined
  destroyedWith: Error | undefined

  constructor() {
    sockets.push(this)
  }

  setNoDelay(enabled: boolean) {
    this.calls.push(`no-delay:${enabled}`)
    return this
  }

  setTimeout(milliseconds: number, timeout: () => void) {
    this.calls.push(`deadline:${milliseconds}`)
    this.timeout = timeout
    return this
  }

  connect(destination: unknown) {
    this.calls.push('connect')
    this.destination = destination
    return this
  }

  destroy(cause: Error) {
    this.calls.push('destroy')
    this.destroyedWith = cause
    return this
  }
}

await mock.module('node:net', () => ({ ...netExports, Socket: TestSocket }))
await mock.module('@effect/sql-pg', () => ({
  ...postgresExports,
  PgClient: {
    ...postgresExports.PgClient,
    make: (options: PgMakeOptions) => {
      configured.push(options)
      if (allowMockPoolCreation) {
        const id = ++createdMockClients
        const client = Object.assign(() => Effect.succeed([]), {
          id,
          config: options,
        }) as unknown as actualPostgres.PgClient.PgClient
        return Effect.succeed(client)
      }
      return Effect.fail(new Error('Fixture stops before acquiring a PostgreSQL connection'))
    },
  },
}))

try {
  const {
    acquireSharedExecutionPostgresPools,
    activeSharedExecutionPostgresPools,
    executionReadOnlyPoolOptions,
    executionReadWritePoolOptions,
    PostgresClientLive,
    SharedExecutionReadOnlyPostgresLive,
    SharedExecutionReadWritePostgresLive,
  } = await import('./postgres-client')
  const cases: readonly {
    readonly name: string
    readonly url: string
    readonly tls: boolean
    readonly servername?: string | undefined
    readonly budgetMs: number
    readonly statementTimeoutMs: number
    readonly socketTimeoutMs: number
    readonly idleTimeoutMs: number
    readonly destination: { readonly host: string; readonly port: number } | { readonly path: string }
    readonly clientTarget: {
      readonly host: string
      readonly port: number
      readonly username: string
      readonly database: string
    }
    readonly options: string
  }[] = [
    {
      name: 'tcp',
      url: 'postgresql://fixture@postgres.example:5433/database?options=-c%20lock_timeout%3D1000',
      tls: false,
      budgetMs: 30_000,
      statementTimeoutMs: 25_000,
      socketTimeoutMs: 27_500,
      idleTimeoutMs: 12_500,
      destination: { host: 'postgres.example', port: 5433 },
      clientTarget: { host: 'postgres.example', port: 5433, username: 'fixture', database: 'database' },
      options: '-c lock_timeout=1000 -c statement_timeout=25000',
    },
    {
      name: 'long-budget',
      url: 'postgresql://fixture@postgres.example:5433/database',
      tls: false,
      budgetMs: 60_000,
      statementTimeoutMs: 55_000,
      socketTimeoutMs: 57_500,
      idleTimeoutMs: 27_500,
      destination: { host: 'postgres.example', port: 5433 },
      clientTarget: { host: 'postgres.example', port: 5433, username: 'fixture', database: 'database' },
      options: '-c statement_timeout=55000',
    },
    {
      name: 'short-blackhole-budget',
      url: 'postgresql://fixture@postgres.example:5433/database',
      tls: false,
      budgetMs: 2_000,
      statementTimeoutMs: 1_000,
      socketTimeoutMs: 1_500,
      idleTimeoutMs: 562,
      destination: { host: 'postgres.example', port: 5433 },
      clientTarget: { host: 'postgres.example', port: 5433, username: 'fixture', database: 'database' },
      options: '-c statement_timeout=1000',
    },
    {
      name: 'tls',
      url: 'postgresql://fixture@secure-postgres.example/database',
      tls: true,
      budgetMs: 6_000,
      statementTimeoutMs: 3_000,
      socketTimeoutMs: 4_500,
      idleTimeoutMs: 1_687,
      destination: { host: 'secure-postgres.example', port: 5432 },
      clientTarget: { host: 'secure-postgres.example', port: 5432, username: 'fixture', database: 'database' },
      options: '-c statement_timeout=3000',
    },
    {
      name: 'tls-servername',
      url: 'postgresql://fixture@127.0.0.1:55432/database',
      tls: true,
      servername: 'bayn-db-ro.bayn.svc.cluster.local',
      budgetMs: 6_000,
      statementTimeoutMs: 3_000,
      socketTimeoutMs: 4_500,
      idleTimeoutMs: 1_687,
      destination: { host: '127.0.0.1', port: 55432 },
      clientTarget: { host: '127.0.0.1', port: 55432, username: 'fixture', database: 'database' },
      options: '-c statement_timeout=3000',
    },
    {
      name: 'unix',
      url: 'postgresql://fixture@localhost/database?host=%2Ftmp%2Ffixture-pg&port=5544',
      tls: false,
      budgetMs: 10_000,
      statementTimeoutMs: 5_000,
      socketTimeoutMs: 7_500,
      idleTimeoutMs: 2_812,
      destination: { path: '/tmp/fixture-pg/.s.PGSQL.5544' },
      clientTarget: { host: '/tmp/fixture-pg', port: 5544, username: 'fixture', database: 'database' },
      options: '-c statement_timeout=5000',
    },
    {
      name: 'target-overrides',
      url: 'postgresql://ignored@original.example:5433/path%20database?host=first.example&host=selected.example&port=5434&port=5545&user=first-user&user=selected-user&dbname=first-db&dbname=selected-db',
      tls: false,
      budgetMs: 10_000,
      statementTimeoutMs: 5_000,
      socketTimeoutMs: 7_500,
      idleTimeoutMs: 2_812,
      destination: { host: 'selected.example', port: 5545 },
      clientTarget: { host: 'selected.example', port: 5545, username: 'selected-user', database: 'selected-db' },
      options: '-c statement_timeout=5000',
    },
    {
      name: 'encoded-target',
      url: 'postgresql://fixture%20owner@[::1]:5546/path%20database',
      tls: false,
      budgetMs: 10_000,
      statementTimeoutMs: 5_000,
      socketTimeoutMs: 7_500,
      idleTimeoutMs: 2_812,
      destination: { host: '::1', port: 5546 },
      clientTarget: { host: '::1', port: 5546, username: 'fixture owner', database: 'path database' },
      options: '-c statement_timeout=5000',
    },
  ]

  for (const fixture of cases) {
    const certificateReads: string[] = []
    const exit = await Effect.runPromiseExit(
      Effect.void.pipe(
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: fixture.budgetMs,
            postgres: {
              url: Redacted.make(fixture.url),
              tls: fixture.tls,
              caPath: '/fixture/ca.pem',
              servername: fixture.servername,
            },
          }),
        ),
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.sync(() => {
                certificateReads.push(path)
                return 'fixture-ca'
              }),
          }),
        ),
      ),
    )
    assert.equal(Exit.isFailure(exit), true)
    const options = configured.shift()
    assert.ok(options?.stream)
    assert.ok(options.url)
    assert.deepEqual(
      { host: options.host, port: options.port, username: options.username, database: options.database },
      fixture.clientTarget,
    )
    assert.equal(options.connectTimeout, fixture.statementTimeoutMs)
    assert.ok(options.idleTimeout !== undefined)
    const configuredIdleMs = Duration.toMillis(Duration.fromInputUnsafe(options.idleTimeout))
    assert.equal(configuredIdleMs, fixture.idleTimeoutMs)
    assert.equal(configuredIdleMs * 2 < fixture.socketTimeoutMs, true)
    assert.equal(fixture.statementTimeoutMs < fixture.socketTimeoutMs, true)
    assert.equal(fixture.socketTimeoutMs < fixture.budgetMs, true)
    assert.equal(new URL(Redacted.value(options.url)).searchParams.get('options'), fixture.options)
    const expectedSsl = fixture.tls
      ? {
          ca: 'fixture-ca',
          rejectUnauthorized: true,
          ...(fixture.servername === undefined ? {} : { servername: fixture.servername }),
        }
      : undefined
    assert.deepEqual(options.ssl, expectedSsl)
    if (fixture.tls && fixture.servername === undefined && typeof options.ssl === 'object' && options.ssl !== null) {
      assert.equal('servername' in options.ssl, false)
    }
    assert.deepEqual(certificateReads, fixture.tls ? ['/fixture/ca.pem'] : [])

    // The adapter uses this same factory for ordinary and cancellation connections.
    for (let connection = 0; connection < 2; connection++) {
      const socket: unknown = options.stream()
      assert.ok(socket instanceof TestSocket)
      assert.deepEqual(socket.calls, ['no-delay:true', `deadline:${fixture.socketTimeoutMs}`, 'connect'])
      assert.deepEqual(socket.destination, fixture.destination)
      assert.ok(socket.timeout)
      socket.timeout()
      assert.equal(socket.destroyedWith?.message, 'PostgreSQL connection exceeded its inactivity deadline')
      assert.equal(socket.calls.at(-1), 'destroy')
    }
  }
  for (const invalidServername of ['', ' ', ' bayn-db-ro.bayn.svc.cluster.local ', '127.0.0.1', '::1', '[::1]']) {
    const certificateReads: string[] = []
    const failure = await Effect.runPromise(
      Effect.void.pipe(
        Effect.provide(
          PostgresClientLive({
            operationTimeoutMs: 6_000,
            postgres: {
              url: Redacted.make('postgresql://fixture@127.0.0.1:55432/database'),
              tls: true,
              caPath: '/fixture/ca.pem',
              servername: invalidServername,
            },
          }),
        ),
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: (path) =>
              Effect.sync(() => {
                certificateReads.push(path)
                return 'fixture-ca'
              }),
          }),
        ),
        Effect.flip,
      ),
    )
    assert.equal(failure.failure, 'invariant')
    assert.equal(failure.operation, 'tls')
    assert.equal(failure.message, 'invalid PostgreSQL TLS servername')
    assert.deepEqual(certificateReads, [])
  }
  assert.equal(configured.length, 0)

  allowMockPoolCreation = true
  const sharedConfig = {
    operationTimeoutMs: 30_000,
    postgres: {
      url: Redacted.make('postgresql://fixture@shared-postgres.example:5432/bayn'),
      tls: false,
      caPath: '/fixture/ca.pem',
    },
  }
  const sharedPoolSummary = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const pools = yield* acquireSharedExecutionPostgresPools(sharedConfig)
        assert.equal(activeSharedExecutionPostgresPools(sharedConfig), pools)
        const rw1 = yield* actualPostgres.PgClient.PgClient.pipe(
          Effect.provide(SharedExecutionReadWritePostgresLive(sharedConfig)),
        )
        const rw2 = yield* actualPostgres.PgClient.PgClient.pipe(
          Effect.provide(SharedExecutionReadWritePostgresLive(sharedConfig)),
        )
        const ro1 = yield* actualPostgres.PgClient.PgClient.pipe(
          Effect.provide(SharedExecutionReadOnlyPostgresLive(sharedConfig)),
        )
        const ro2 = yield* actualPostgres.PgClient.PgClient.pipe(
          Effect.provide(SharedExecutionReadOnlyPostgresLive(sharedConfig)),
        )
        assert.equal(rw1, pools.rw)
        assert.equal(rw2, pools.rw)
        assert.equal(ro1, pools.ro)
        assert.equal(ro2, pools.ro)
        assert.notEqual(pools.rw, pools.ro)
        return {
          createdPools: configured.length,
          rwApplicationName: configured[0]?.applicationName,
          rwMaxConnections: configured[0]?.maxConnections,
          roApplicationName: configured[1]?.applicationName,
          roMaxConnections: configured[1]?.maxConnections,
          roOptions:
            configured[1]?.url === undefined
              ? null
              : new URL(Redacted.value(configured[1].url)).searchParams.get('options'),
        }
      }),
    ).pipe(Effect.provide(FileSystem.layerNoop({}))),
  )
  assert.equal(activeSharedExecutionPostgresPools(sharedConfig), undefined)
  assert.deepEqual(sharedPoolSummary, {
    createdPools: 2,
    rwApplicationName: executionReadWritePoolOptions.applicationName,
    rwMaxConnections: executionReadWritePoolOptions.maxConnections,
    roApplicationName: executionReadOnlyPoolOptions.applicationName,
    roMaxConnections: executionReadOnlyPoolOptions.maxConnections,
    roOptions: '-c statement_timeout=25000 -c default_transaction_read_only=on',
  })

  process.stdout.write(
    `POSTGRES_SOCKET_RESULT=${JSON.stringify({ cases: cases.map(({ name }) => name), sockets: sockets.length, sharedPoolSummary })}\n`,
  )
} finally {
  await mock.module('node:net', () => netExports)
  await mock.module('@effect/sql-pg', () => postgresExports)
}
