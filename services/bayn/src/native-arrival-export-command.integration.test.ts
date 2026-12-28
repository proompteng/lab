import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { ConfigProvider, Effect, FileSystem, Layer, ManagedRuntime, Redacted, Result, Schedule, Schema } from 'effect'

import { makeNativeArrivalStore } from './db/native-arrival-postgres'
import { PostgresClientLive } from './db/postgres-client'
import { nativeArrivalExportFixture } from './intraday-replay/native-arrival-export.test-support'
import { runNativeArrivalExportCommand } from './native-arrival-export-command'
import { baynTestPostgresUrl } from './test-environment.test-support'
import {
  createPostgresTlsCertificates,
  standbyDnsServerName,
  startPostgresTlsListener,
} from './testing/postgres-tls-fixture.test-support'
import {
  prepareMigratedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from './testing/postgres-template.test-support'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55436/bayn_native_arrival_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const makeReader = (url: string) => {
  const writableUrl = new URL(url)
  writableUrl.searchParams.set('options', '-c default_transaction_read_only=off')
  return PostgresClientLive(
    {
      postgres: { url: Redacted.make(writableUrl.toString()), tls: false, caPath: '/unused' },
      operationTimeoutMs: 30_000,
    },
    {
      maxConnections: 1,
      applicationName: 'bayn-native-arrival-export',
      readOnly: true,
    },
  )
}
const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PostgresClientLive(
      { postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' }, operationTimeoutMs: 5_000 },
      {
        maxConnections: 1,
        applicationName: 'bayn-export-observer',
      },
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  )

describePostgres('read-only native prefix command lifecycle', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  beforeAll(async () => {
    const parsed = new URL(testUrl)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test'))
      throw new Error('Native export integration requires a local _test database')
    template = await prepareMigratedPostgres(testUrl)
  })
  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url)
  })
  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })
  afterAll(async () => template?.dispose())

  test('the archive reader overrides a writable URL and recovers from a rejected write without an open transaction', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        expect(yield* sql`SHOW transaction_read_only`).toEqual([{ transaction_read_only: 'on' }])
        const attempted = yield* sql`CREATE TABLE forbidden_export_write(value integer)`.pipe(Effect.result)
        expect(Result.isFailure(attempted)).toBe(true)
        if (Result.isFailure(attempted))
          expect(
            Schema.is(
              Schema.Struct({ reason: Schema.Struct({ cause: Schema.Struct({ code: Schema.Literal('25006') }) }) }),
            )(attempted.failure),
          ).toBe(true)
        expect(yield* sql`SELECT 1 AS alive`).toEqual([{ alive: 1 }])
      }).pipe(Effect.provide(makeReader(database.url))),
    )
  })

  test('whole-file verification and receipt publication run after every archive connection is released', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const observer = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const data = nativeArrivalExportFixture()
        const store = makeNativeArrivalStore(observer)
        yield* store.begin(data.epoch)
        yield* store.append(data.chunks)
        const root = yield* fs.makeTempDirectoryScoped()
        const outputPath = `${root}/export`
        let validations = 0
        const noArchiveConnections = Effect.gen(function* () {
          const rows = yield* observer`SELECT count(*)::text AS count FROM pg_stat_activity
          WHERE datname=current_database() AND application_name='bayn-native-arrival-export'`
          if (!Schema.is(Schema.Tuple([Schema.Struct({ count: Schema.Literal('0') })]))(rows))
            return yield* Effect.fail('Archive connection is still held during local verification')
        }).pipe(Effect.retry({ times: 5, schedule: Schedule.spaced('10 millis') }), Effect.orDie)
        yield* runNativeArrivalExportCommand([
          '--capture-id',
          data.epoch.captureId,
          '--through-ordinal',
          '1',
          '--output',
          outputPath,
        ]).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              BAYN_POSTGRES_URL: database.url,
              BAYN_POSTGRES_TLS: 'false',
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            makeTempFileScoped: (options) =>
              Effect.gen(function* () {
                yield* noArchiveConnections
                expect(yield* fs.exists(`${outputPath}/source-receipt.json`)).toBe(false)
                validations++
                return yield* fs.makeTempFileScoped(options)
              }),
          }),
        )
        expect(validations).toBe(1)
        expect(yield* fs.exists(`${outputPath}/source-receipt.json`)).toBe(true)
        yield* noArchiveConnections
      }).pipe(Effect.scoped),
    )
  })

  test('exports read-only over verified TLS on a loopback port-forward with BAYN_POSTGRES_TLS_SERVERNAME and rejects mismatches', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const observer = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const data = nativeArrivalExportFixture()
        const store = makeNativeArrivalStore(observer)
        yield* store.begin(data.epoch)
        yield* store.append(data.chunks)

        const root = yield* fs.makeTempDirectoryScoped()
        const certs = yield* Effect.promise(() => createPostgresTlsCertificates(root))
        const upstreamUrl = new URL(database.url)
        const tlsProxy = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startPostgresTlsListener({
              key: certs.standbyKey,
              cert: certs.standbyCert,
              upstream: {
                host: upstreamUrl.hostname.replace(/^\[|\]$/g, ''),
                port: Number(upstreamUrl.port || '5432'),
              },
            }),
          ),
          (server) => Effect.promise(() => server.close()),
        )
        const portForwardUrl = new URL(database.url)
        portForwardUrl.hostname = '127.0.0.1'
        portForwardUrl.port = String(tlsProxy.port)

        const runExport = (outputPath: string, env: Record<string, string>) =>
          runNativeArrivalExportCommand([
            '--capture-id',
            data.epoch.captureId,
            '--through-ordinal',
            '1',
            '--output',
            outputPath,
          ]).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({
                env: {
                  BAYN_POSTGRES_URL: portForwardUrl.toString(),
                  BAYN_POSTGRES_TLS: 'true',
                  ...env,
                },
                preserveEmptyStrings: true,
              }),
            ),
            Effect.result,
          )

        const matchedOutput = `${root}/matched`
        const matched = yield* runExport(matchedOutput, {
          BAYN_POSTGRES_CA_PATH: certs.trustedCaPath,
          BAYN_POSTGRES_TLS_SERVERNAME: standbyDnsServerName,
        })
        expect(Result.isSuccess(matched)).toBe(true)
        expect(yield* fs.exists(`${matchedOutput}/source-receipt.json`)).toBe(true)
        expect(tlsProxy.seenServernames.filter((name) => name === standbyDnsServerName).length).toBeGreaterThanOrEqual(
          2,
        )

        const mismatchOutput = `${root}/mismatch`
        const mismatch = yield* runExport(mismatchOutput, {
          BAYN_POSTGRES_CA_PATH: certs.trustedCaPath,
          BAYN_POSTGRES_TLS_SERVERNAME: 'wrong.bayn.svc.cluster.local',
        })
        expect(Result.isFailure(mismatch)).toBe(true)
        expect(yield* fs.exists(`${mismatchOutput}/source-receipt.json`)).toBe(false)

        const omittedOutput = `${root}/omitted`
        const omitted = yield* runExport(omittedOutput, {
          BAYN_POSTGRES_CA_PATH: certs.trustedCaPath,
        })
        expect(Result.isFailure(omitted)).toBe(true)
        expect(yield* fs.exists(`${omittedOutput}/source-receipt.json`)).toBe(false)

        const untrustedOutput = `${root}/untrusted`
        const untrusted = yield* runExport(untrustedOutput, {
          BAYN_POSTGRES_CA_PATH: certs.untrustedCaPath,
          BAYN_POSTGRES_TLS_SERVERNAME: standbyDnsServerName,
        })
        expect(Result.isFailure(untrusted)).toBe(true)
        expect(yield* fs.exists(`${untrustedOutput}/source-receipt.json`)).toBe(false)
      }).pipe(Effect.scoped),
    )
  })
})
