import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Redacted, Result, Schema, Stream } from 'effect'
import { ConnectionError, SqlError, StatementTimeoutError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { gzipSync } from 'node:zlib'
import { provideTestLayer } from '../effect-test-support'
import { canonicalJsonV1Result, canonicalHashV1Result, sha256 } from '../hash'
import { verifyOriginalMarketArrivalPayload, type OriginalMarketArrivalV2 } from '../market-data/streaming/historical'
import {
  decodeNativeArrivalChunk,
  makeNativeArrivalChunk,
  nativeArrival,
  nativeArrivalCaptureId,
  NativeArrivalCaptureError,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeaderV1,
} from '../market-data/streaming/native-arrival'
import {
  nativeArrivalEpochFixture as epoch,
  nativeArrivalObservationFixture as observation,
} from '../market-data/streaming/native-arrival.test-support'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { makeNativeArrivalJournal } from '../market-data/streaming/native-arrival-journal'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import { makeNativeArrivalStore, streamNativeArrivalChunkPage, readNativeArrivalEpoch } from './native-arrival-postgres'
import { nativeArrivalPostgresFailure } from './native-arrival-postgres.test-support'
import { PostgresClientLive } from './postgres-client'
import { PostgresMigrationsLive, postgresMigrations } from './postgres-migrations'
import { acquireValuationQuotes } from '../system-assessment/valuation-quotes'
import { registrationFixture } from '../system-assessment/fixtures.test-support'
import { resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'

const readNativeArrivalChunks = (sql: PgClient.PgClient, captureId: string, afterOrdinal: number) =>
  Effect.gen(function* () {
    const epoch = yield* readNativeArrivalEpoch(sql, captureId)
    return yield* streamNativeArrivalChunkPage(sql, epoch, afterOrdinal).pipe(
      Stream.mapEffect((chunk) => Effect.fromResult(decodeNativeArrivalChunk(chunk, epoch)).pipe(Effect.as(chunk))),
      Stream.runCollect,
    )
  })

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55436/bayn_native_arrival_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const postgres = (url: string) => ({ url: Redacted.make(url), tls: false, caPath: '/unused' })
const makeRuntime = (url: string, operationTimeoutMs: number) =>
  ManagedRuntime.make(
    PostgresClientLive({ operationTimeoutMs, postgres: postgres(url) }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
const chunk = (ordinal: number, previousHash: string | null) =>
  Result.getOrThrow(
    makeNativeArrivalChunk(epoch, ordinal, previousHash, [nativeArrival(epoch, observation(ordinal + 1))]),
  )
const legacyV1Chunk = (ordinal: number, previousHash: string | null, value?: string): NativeArrivalChunk => {
  const obs = observation(ordinal + 1, value)
  const v3 = nativeArrival(epoch, obs)
  const verified = verifyOriginalMarketArrivalPayload(v3, epoch.sources[0])
  if (verified === undefined || verified.rawBytes === null) throw new Error('Expected verified fixture observation')
  const legacyRecord: OriginalMarketArrivalV2 = {
    schemaVersion: 'bayn.original-market-arrival.v2',
    availableAtMs: v3.availableAtMs,
    record: { ...v3.record, value: verified.value },
    originalTransport: v3.originalTransport,
    rawValueBase64: verified.rawBytes.toString('base64'),
    receipt: v3.receipt,
  }
  const utf8 = Buffer.from(`${JSON.stringify(legacyRecord)}\n`, 'utf8')
  const compressed = gzipSync(utf8, { level: 6 })
  const header: NativeArrivalChunkHeaderV1 = {
    schemaVersion: 'bayn.native-arrival-chunk.v1',
    captureId: epoch.captureId,
    ordinal,
    previousHash,
    firstConsumerSequence: legacyRecord.receipt.consumerSequence,
    lastConsumerSequence: legacyRecord.receipt.consumerSequence,
    firstAvailableAtMs: legacyRecord.availableAtMs,
    lastAvailableAtMs: legacyRecord.availableAtMs,
    uncompressedBytes: utf8.byteLength,
    recordsHash: sha256(utf8),
    compressedHash: sha256(compressed),
  }
  return {
    header,
    contentHash: Result.getOrThrow(canonicalHashV1Result(header)),
    compressed,
  }
}

describePostgres('PostgreSQL native arrival retention', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  beforeAll(async () => {
    // Run schema setup on the startup connection and reserve part of the 15s hook for teardown.
    template = await prepareClonedPostgres(testUrl, (url) =>
      Effect.runPromise(
        Effect.void.pipe(
          Effect.provide(PostgresMigrationsLive({ postgres: postgres(url) }).pipe(Layer.provide(NodeServices.layer))),
          Effect.timeout('10 seconds'),
        ),
      ),
    )
  })
  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url, 5000)
  })
  afterEach(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await database?.dispose()
    }
  })
  afterAll(async () => template?.dispose())

  test('records native arrivals alongside the existing financial schema without changing its migrations', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const migrations = yield* sql`SELECT migration_id,name FROM schema_migrations ORDER BY migration_id`
        expect(migrations.length).toBeGreaterThan(100)
        expect(yield* sql`SELECT to_regclass('public.broker_events') IS NOT NULL AS present`).toEqual([
          { present: true },
        ])
        const store = makeNativeArrivalStore(sql)
        yield* store.begin(epoch)
        const first = chunk(0, null)
        yield* store.append([first])
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
        expect(yield* sql`SELECT migration_id,name FROM schema_migrations ORDER BY migration_id`).toEqual(migrations)
      }),
    )
  })

  test('valuation requires an observed frontier strictly after the mark even when an incomplete journal still has a fresh quote', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        yield* store.begin(epoch)
        const sourceTime = new Date(900).toISOString()
        const records = [100, 99].map((bid, index) =>
          nativeArrival(epoch, {
            ...observation(
              index + 1,
              JSON.stringify({
                version: 2,
                provider: 'alpaca',
                feed: 'us',
                delayClass: 'real_time_crypto',
                marketSession: 'continuous',
                symbol: 'BTC/USD',
                channel: 'quotes',
                seq: index + 1,
                eventTs: sourceTime,
                ingestTs: sourceTime,
                payload: { T: 'q', S: 'BTC/USD', bp: bid, ap: bid + 1, bs: 1, as: 1, t: sourceTime },
              }),
            ),
            availableAtMs: index === 0 ? 1_001 : 1_004,
          }),
        )
        const prefix = yield* Effect.fromResult(makeNativeArrivalChunk(epoch, 0, null, records))
        yield* store.append([prefix])
        yield* store.end({
          captureId: epoch.captureId,
          status: 'INCOMPLETE',
          observedConsumerSequence: 3,
          durableConsumerSequence: 2,
          lastChunkHash: prefix.contentHash,
          reason: 'TEST_UNRETAINED_INPUT',
          consumerScopeCompleted: false,
        })
        const definition = {
          ...registrationFixture().policies[0]!,
          sourceRevision: epoch.build.sourceRevision,
          imageDigest: epoch.build.imageDigest.slice('sha256:'.length),
          strategyHash: epoch.build.strategyBehaviorHash,
          parametersHash: epoch.build.strategyParameterHash,
        }
        const beforeFrontier = new Date(1_002).toISOString()
        const equalFrontier = new Date(1_004).toISOString()
        const afterFrontier = new Date(1_005).toISOString()
        const quotes = yield* (yield* acquireValuationQuotes(
          definition,
          [beforeFrontier, equalFrontier, afterFrontier].map((at) => ({ at, symbols: ['BTC/USD'] })),
        )).verify
        expect(quotes.get(beforeFrontier)?.get('BTC/USD')?.value.bidPrice).toBe(100)
        expect(quotes.get(beforeFrontier)?.get('BTC/USD')?.source.frontier).toEqual({
          chunk: prefix.contentHash,
          availableAtMs: 1_004,
          consumerSequence: 2,
        })
        expect(quotes.get(equalFrontier)?.get('BTC/USD')).toBeUndefined()
        expect(quotes.get(afterFrontier)?.get('BTC/USD')).toBeUndefined()
      }),
    )
  })

  test('valuation decodes only chunks needed for its frontiers and rejects foreign consumer epochs when reached', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        yield* store.begin(epoch)
        const sourceTime = new Date(900).toISOString()
        const quoteRecord = (sequence: number, bid: number, availableAtMs: number) =>
          nativeArrival(epoch, {
            ...observation(
              sequence,
              JSON.stringify({
                version: 2,
                provider: 'alpaca',
                feed: 'us',
                delayClass: 'real_time_crypto',
                marketSession: 'continuous',
                symbol: 'BTC/USD',
                channel: 'quotes',
                seq: sequence,
                eventTs: sourceTime,
                ingestTs: sourceTime,
                payload: { T: 'q', S: 'BTC/USD', bp: bid, ap: bid + 1, bs: 1, as: 1, t: sourceTime },
              }),
            ),
            availableAtMs,
          })
        const first = yield* Effect.fromResult(
          makeNativeArrivalChunk(epoch, 0, null, [quoteRecord(1, 100, 1_001), quoteRecord(2, 99, 1_004)]),
        )
        const foreignSecond = yield* Effect.fromResult(
          makeNativeArrivalChunk(epoch, 1, first.contentHash, [
            {
              ...quoteRecord(3, 98, 1_010),
              receipt: { ...quoteRecord(3, 98, 1_010).receipt, consumerEpoch: 'different-consumer' },
            },
          ]),
        )
        yield* store.append([first, foreignSecond])
        const definition = {
          ...registrationFixture().policies[0]!,
          sourceRevision: epoch.build.sourceRevision,
          imageDigest: epoch.build.imageDigest.slice('sha256:'.length),
          strategyHash: epoch.build.strategyBehaviorHash,
          parametersHash: epoch.build.strategyParameterHash,
        }
        const coveredMark = new Date(1_002).toISOString()
        const covered = yield* (yield* acquireValuationQuotes(definition, [{ at: coveredMark, symbols: ['BTC/USD'] }]))
          .verify
        expect(covered.get(coveredMark)?.get('BTC/USD')?.value.bidPrice).toBe(100)
        const unreachedForeign = yield* Effect.exit(
          acquireValuationQuotes(definition, [{ at: new Date(1_006).toISOString(), symbols: ['BTC/USD'] }]).pipe(
            Effect.flatMap((snapshot) => snapshot.verify),
          ),
        )
        expect(Exit.isFailure(unreachedForeign)).toBe(true)
      }),
    )
  })

  test.each(['connection', '57P03'] as const)(
    'a 35-second %s refusal retains the capture and its exact queued prefix',
    async (failure) => {
      await runtime.runPromise(
        provideTestLayer(
          Effect.scoped(
            Effect.gen(function* () {
              const sql = yield* PgClient.PgClient
              const firstCommitted = yield* Deferred.make<void>()
              const secondCommitted = yield* Deferred.make<void>()
              let available = false
              let commits = 0
              const disconnected =
                failure === '57P03'
                  ? yield* nativeArrivalPostgresFailure(failure)
                  : new SqlError({
                      reason: new ConnectionError({
                        cause: new Error('connect ECONNREFUSED during PostgreSQL switchover'),
                        message: 'PgConnection: Failed to connect',
                        operation: 'connect',
                      }),
                    })
              const reconnecting = new Proxy(sql, {
                get(target, property, receiver) {
                  if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
                  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                    Effect.suspend(() =>
                      available
                        ? target
                            .withTransaction(effect)
                            .pipe(
                              Effect.tap(() =>
                                Deferred.succeed(++commits === 1 ? firstCommitted : secondCommitted, undefined),
                              ),
                            )
                        : Effect.fail(disconnected),
                    )
                },
              })
              const capture = yield* makeNativeArrivalJournal(epoch, makeNativeArrivalStore(reconnecting), {
                chunkBytes: 1,
                queueBytes: 1024 * 1024,
              })
              yield* capture.observe(observation(1))
              yield* TestClock.adjust('35 seconds')
              const duringOutage = capture.status()
              available = true
              expect(duringOutage).toMatchObject({
                status: 'RECORDING',
                observedConsumerSequence: 1,
                durableConsumerSequence: 0,
                failure: null,
              })
              yield* TestClock.adjust('30 seconds')
              yield* Deferred.await(firstCommitted)
              yield* capture.observe(observation(2))
              yield* Deferred.await(secondCommitted)
              yield* TestClock.adjust(0)
              expect(capture.status()).toMatchObject({
                status: 'RECORDING',
                observedConsumerSequence: 2,
                durableConsumerSequence: 2,
                failure: null,
              })
              const first = chunk(0, null)
              expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([
                first,
                chunk(1, first.contentHash),
              ])
            }),
          ),
          TestClock.layer(),
        ),
      )
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const [end] = yield* sql`SELECT payload FROM native_arrival_ends WHERE capture_id=${epoch.captureId}`
          expect(end?.['payload']).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 2 })
        }),
      )
    },
  )

  test.each(['connection', 'statement-timeout', '57P03'] as const)(
    'a lost %s append acknowledgement resumes from the exact committed prefix without losing the recorder',
    async (failure) => {
      await runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            let acknowledgements = 0
            const disconnected =
              failure === '57P03'
                ? yield* nativeArrivalPostgresFailure(failure)
                : new SqlError({
                    reason:
                      failure === 'connection'
                        ? new ConnectionError({
                            cause: new Error('PostgreSQL connection exceeded its inactivity deadline'),
                            message: 'PgConnection: Socket error',
                            operation: 'query',
                          })
                        : new StatementTimeoutError({
                            cause: new Error('canceling statement due to statement timeout'),
                            message: 'PgConnection: Query failed',
                            operation: 'query',
                          }),
                  })
            const losingAcknowledgement = new Proxy(sql, {
              get(target, property, receiver) {
                if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  target.withTransaction(effect).pipe(
                    Effect.tap(() =>
                      Effect.suspend(() => {
                        acknowledgements++
                        return acknowledgements === 1 ? Effect.die(disconnected) : Effect.void
                      }),
                    ),
                  )
              },
            })
            const capture = yield* makeNativeArrivalJournal(epoch, makeNativeArrivalStore(losingAcknowledgement), {
              chunkBytes: 1,
              queueBytes: 1024 * 1024,
            })
            const durable = (sequence: number) =>
              Effect.gen(function* () {
                while (capture.status().durableConsumerSequence < sequence) {
                  expect(capture.status()).toMatchObject({ status: 'RECORDING', failure: null })
                  yield* Effect.sleep('10 millis')
                }
              }).pipe(Effect.timeout('2 seconds'))
            yield* capture.observe(observation(1))
            yield* durable(1)
            yield* capture.observe(observation(2))
            yield* durable(2)
            expect(capture.status()).toMatchObject({ status: 'RECORDING', failure: null })
            expect(acknowledgements).toBe(3)
            const first = chunk(0, null)
            expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([
              first,
              chunk(1, first.contentHash),
            ])
          }),
        ),
      )
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const [end] = yield* sql`SELECT payload FROM native_arrival_ends WHERE capture_id=${epoch.captureId}`
          expect(end?.['payload']).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 2 })
        }),
      )
    },
  )

  test.each([
    ['connection', 'pre-commit'],
    ['connection', 'post-commit'],
    ['statement-timeout', 'pre-commit'],
    ['statement-timeout', 'post-commit'],
    ['57P03', 'pre-commit'],
    ['57P03', 'post-commit'],
  ] as const)(
    'a lost %s %s end seal recovers within the 5-second finalizer deadline and seals STOPPED',
    async (failure, phase) => {
      let endAttempts = 0
      const capture = await runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const disconnected =
              failure === '57P03'
                ? yield* nativeArrivalPostgresFailure(failure)
                : new SqlError({
                    reason:
                      failure === 'connection'
                        ? new ConnectionError({
                            cause: new Error('PostgreSQL connection exceeded its inactivity deadline'),
                            message: 'PgConnection: Socket error',
                            operation: 'query',
                          })
                        : new StatementTimeoutError({
                            cause: new Error('canceling statement due to statement timeout'),
                            message: 'PgConnection: Query failed',
                            operation: 'query',
                          }),
                  })
            const baseStore = makeNativeArrivalStore(sql)
            const flakyEndSql = new Proxy(sql, {
              get(target, property, receiver) {
                if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
                return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.suspend(() => {
                    if (endAttempts === 0 && phase === 'pre-commit') {
                      endAttempts++
                      return Effect.fail(disconnected)
                    }
                    return target.withTransaction(effect).pipe(
                      Effect.tap(() =>
                        Effect.suspend(() => {
                          endAttempts++
                          return endAttempts === 1 && phase === 'post-commit' ? Effect.die(disconnected) : Effect.void
                        }),
                      ),
                    )
                  })
              },
            })
            const flakyEndStore = makeNativeArrivalStore(flakyEndSql)
            const capture = yield* makeNativeArrivalJournal(
              epoch,
              {
                begin: baseStore.begin,
                append: baseStore.append,
                end: flakyEndStore.end,
              },
              { chunkBytes: 1, queueBytes: 1024 * 1024 },
            )
            const durable = (sequence: number) =>
              Effect.gen(function* () {
                while (capture.status().durableConsumerSequence < sequence) {
                  expect(capture.status()).toMatchObject({ status: 'RECORDING', failure: null })
                  yield* Effect.sleep('10 millis')
                }
              }).pipe(Effect.timeout('2 seconds'))
            yield* capture.observe(observation(1))
            yield* durable(1)
            yield* capture.observe(observation(2))
            yield* durable(2)
            expect(endAttempts).toBe(0)
            return capture
          }),
        ),
      )
      expect(endAttempts).toBe(2)
      expect(capture.status()).toMatchObject({
        status: 'STOPPED',
        observedConsumerSequence: 2,
        durableConsumerSequence: 2,
        failure: null,
      })
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const first = chunk(0, null)
          const second = chunk(1, first.contentHash)
          const [end] = yield* sql`SELECT payload FROM native_arrival_ends WHERE capture_id=${epoch.captureId}`
          expect(end?.['payload']).toMatchObject({
            status: 'STOPPED',
            observedConsumerSequence: 2,
            durableConsumerSequence: 2,
            lastChunkHash: second.contentHash,
          })
        }),
      )
    },
  )

  test('a PostgreSQL statement timeout rolls back the first end seal, retries, and emits transactional WAL on identical retry', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        let attempts = 0
        const acknowledgements: { readonly xid: string | null; readonly walAdvanced: boolean }[] = []
        const timedOut = new Proxy(sql, {
          get(target, property, receiver) {
            if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(
                Effect.gen(function* () {
                  yield* target`SET LOCAL statement_timeout='50ms'`
                  const [before] = yield* target`SELECT pg_current_wal_insert_lsn()::text AS lsn`.pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ lsn: Schema.String })]))),
                  )
                  const result = yield* effect
                  if (++attempts === 1) yield* target`SELECT pg_sleep(0.2)`
                  const [after] = yield* target`
                    SELECT pg_current_xact_id_if_assigned()::text AS xid,
                      pg_current_wal_insert_lsn() > ${before.lsn}::pg_lsn AS "walAdvanced"
                  `.pipe(
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(
                        Schema.Tuple([
                          Schema.Struct({ xid: Schema.NullOr(Schema.String), walAdvanced: Schema.Boolean }),
                        ]),
                      ),
                    ),
                  )
                  acknowledgements.push(after)
                  return result
                }),
              )
          },
        })
        const first = chunk(0, null)
        const baseStore = makeNativeArrivalStore(sql)
        yield* baseStore.begin(epoch)
        yield* baseStore.append([first])
        const end = {
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          lastChunkHash: first.contentHash,
          reason: null,
          consumerScopeCompleted: true,
        } as const
        const store = makeNativeArrivalStore(timedOut)
        yield* store.end(end)
        expect(attempts).toBe(2)
        yield* store.end(end)
        expect(attempts).toBe(3)
        expect(acknowledgements).toHaveLength(2)
        for (const acknowledgement of acknowledgements) {
          expect(acknowledgement.xid).not.toBeNull()
          expect(acknowledgement.walAdvanced).toBe(true)
        }
        const [stored] = yield* sql`SELECT payload FROM native_arrival_ends WHERE capture_id=${epoch.captureId}`
        expect(stored?.['payload']).toMatchObject(end)
      }),
    )
  })

  test.each(['prefix-mismatch', 'defect', 'mixed', 'interruption'] as const)(
    'end recovery fails closed on attempt 1 for non-transient %s',
    async (failure) => {
      const first = chunk(0, null)
      const disconnected = new SqlError({
        reason: new ConnectionError({
          cause: new Error('fixture socket disconnected'),
          message: 'fixture connection lost',
          operation: 'query',
        }),
      })
      const unrelated = new Error('unrelated seal defect')
      let attempts = 0
      const exit = await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const baseStore = makeNativeArrivalStore(sql)
          yield* baseStore.begin(epoch)
          yield* baseStore.append([first])
          const broken =
            failure === 'prefix-mismatch'
              ? sql
              : new Proxy(sql, {
                  get(target, property, receiver) {
                    if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
                    return () =>
                      Effect.suspend(() => {
                        attempts++
                        return failure === 'interruption'
                          ? Effect.interrupt
                          : failure === 'mixed'
                            ? Effect.failCause(
                                Cause.fromReasons([Cause.makeDieReason(disconnected), Cause.makeDieReason(unrelated)]),
                              )
                            : Effect.die(unrelated)
                      })
                  },
                })
          const end = {
            captureId: epoch.captureId,
            status: 'STOPPED',
            observedConsumerSequence: 1,
            durableConsumerSequence: failure === 'prefix-mismatch' ? 0 : 1,
            lastChunkHash: first.contentHash,
            reason: null,
            consumerScopeCompleted: true,
          } as const
          const result = yield* Effect.exit(makeNativeArrivalStore(broken).end(end))
          expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends`).toEqual([{ count: 0 }])
          return result
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (failure === 'prefix-mismatch') {
        expect(attempts).toBe(0)
      } else {
        expect(attempts).toBe(1)
        if (Exit.isFailure(exit)) {
          if (failure === 'interruption') expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          if (failure === 'defect' || failure === 'mixed')
            expect(exit.cause.reasons.some((reason) => reason._tag === 'Die' && reason.defect === unrelated)).toBe(true)
        }
      }
    },
  )

  test('a PostgreSQL statement timeout rolls back the first append and retries the same exact prefix', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        let attempts = 0
        const timedOut = new Proxy(sql, {
          get(target, property, receiver) {
            if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(
                Effect.gen(function* () {
                  yield* target`SET LOCAL statement_timeout='50ms'`
                  const result = yield* effect
                  if (++attempts === 1) yield* target`SELECT pg_sleep(0.2)`
                  return result
                }),
              )
          },
        })
        const store = makeNativeArrivalStore(timedOut)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        yield* store.append([first])
        expect(attempts).toBe(2)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
        yield* store.append([first])
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
      }),
    )
  })

  test.each([
    'connection-defect',
    'connection-failure',
    'statement-timeout-defect',
    'statement-timeout-failure',
    'defect',
    'interruption',
    'validation',
    'mixed',
  ] as const)('append recovery preserves failure boundaries: %s', async (failure) => {
    let attempts = 0
    const disconnected = new SqlError({
      reason: failure.startsWith('statement-timeout-')
        ? new StatementTimeoutError({
            cause: new Error('fixture statement deadline exceeded'),
            message: 'fixture statement timeout',
            operation: 'query',
          })
        : new ConnectionError({
            cause: new Error('fixture socket disconnected'),
            message: 'fixture connection lost',
            operation: 'query',
          }),
    })
    const unrelated = new Error('unrelated archive defect')
    const failureEffect = failure.endsWith('-defect')
      ? Effect.die(disconnected)
      : failure.endsWith('-failure')
        ? Effect.fail(disconnected)
        : failure === 'interruption'
          ? Effect.interrupt
          : failure === 'validation'
            ? Effect.fail(new NativeArrivalCaptureError({ message: 'invalid archive evidence' }))
            : failure === 'mixed'
              ? Effect.failCause(Cause.fromReasons([Cause.makeDieReason(disconnected), Cause.makeDieReason(unrelated)]))
              : Effect.die(unrelated)
    const store = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const broken = new Proxy(sql, {
          get(target, property, receiver) {
            if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
            return () =>
              Effect.suspend(() => {
                attempts++
                return failureEffect
              })
          },
        })
        const store = makeNativeArrivalStore(broken)
        yield* store.begin(epoch)
        return store
      }),
    )
    const exit = await runtime.runPromise(
      provideTestLayer(
        Effect.gen(function* () {
          const append = yield* store.append([chunk(0, null)]).pipe(Effect.forkChild)
          yield* TestClock.adjust('2 minutes')
          if (failure.startsWith('connection-') || failure.startsWith('statement-timeout-')) {
            expect(append.pollUnsafe()).toBeUndefined()
            yield* Fiber.interrupt(append)
          }
          return yield* Fiber.await(append)
        }),
        TestClock.layer(),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    const retryable = failure.startsWith('connection-') || failure.startsWith('statement-timeout-')
    if (retryable) {
      expect(attempts).toBeGreaterThan(1)
      expect(attempts).toBeLessThan(12)
    } else expect(attempts).toBe(1)
    if (Exit.isFailure(exit)) {
      if (retryable || failure === 'interruption') expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      if (failure === 'defect' || failure === 'mixed')
        expect(exit.cause.reasons.some((reason) => reason._tag === 'Die' && reason.defect === unrelated)).toBe(true)
      if (failure === 'validation') expect(Cause.squash(exit.cause)).toBeInstanceOf(NativeArrivalCaptureError)
    }
    expect(
      await runtime.runPromise(
        Effect.flatMap(PgClient.PgClient, (sql) => readNativeArrivalChunks(sql, epoch.captureId, -1)),
      ),
    ).toEqual([])
  })

  test('acknowledging an existing prefix still produces transactional WAL for synchronous durability', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const acknowledgements: { readonly xid: string | null; readonly walAdvanced: boolean }[] = []
        const inspected = new Proxy(sql, {
          get(target, property, receiver) {
            if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(
                Effect.gen(function* () {
                  const [before] = yield* target`SELECT pg_current_wal_insert_lsn()::text AS lsn`.pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ lsn: Schema.String })]))),
                  )
                  const result = yield* effect
                  const [after] = yield* target`
                    SELECT pg_current_xact_id_if_assigned()::text AS xid,
                      pg_current_wal_insert_lsn() > ${before.lsn}::pg_lsn AS "walAdvanced"
                  `.pipe(
                    Effect.flatMap(
                      Schema.decodeUnknownEffect(
                        Schema.Tuple([
                          Schema.Struct({ xid: Schema.NullOr(Schema.String), walAdvanced: Schema.Boolean }),
                        ]),
                      ),
                    ),
                  )
                  acknowledgements.push(after)
                  return result
                }),
              )
          },
        })
        const store = makeNativeArrivalStore(inspected)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        yield* store.append([first])
        yield* store.append([first])
        expect(acknowledgements).toHaveLength(2)
        for (const acknowledgement of acknowledgements) {
          expect(acknowledgement.xid).not.toBeNull()
          expect(acknowledgement.walAdvanced).toBe(true)
        }
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
      }),
    )
  })

  test('an append-locality upgrade preserves retained bytes and still rejects invalid prefix extensions', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 142)
        const store = makeNativeArrivalStore(sql)
        const first = legacyV1Chunk(0, null)
        const second = legacyV1Chunk(1, first.contentHash)
        yield* store.begin(epoch)
        yield* store.append([first, second])
        const retained = sql`SELECT capture_id,ordinal,content_hash,header,compressed
          FROM native_arrival_chunks ORDER BY capture_id,ordinal`
        const before = yield* retained
        yield* postgresMigrations
        yield* postgresMigrations
        expect(yield* retained).toEqual(before)
        expect(yield* readNativeArrivalEpoch(sql, epoch.captureId)).toEqual(epoch)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first, second])
        expect(yield* sql`SELECT migration_id FROM schema_migrations WHERE migration_id=142`).toEqual([
          { migration_id: 142 },
        ])
        const third = chunk(2, second.contentHash)
        const duplicate = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, observation(1, 'changed'))]),
        )
        const wrongLink = chunk(2, first.contentHash)
        for (const invalid of [
          duplicate,
          wrongLink,
          { ...third, contentHash: 'a'.repeat(64) },
          { ...third, compressed: Uint8Array.of(0, 1, 2) },
        ]) {
          const header = Result.getOrThrow(canonicalJsonV1Result(invalid.header))
          expect(
            Exit.isFailure(
              yield* Effect.exit(
                sql`INSERT INTO native_arrival_chunks (capture_id,ordinal,content_hash,header,compressed)
                  VALUES (${epoch.captureId},${invalid.header.ordinal},${invalid.contentHash},${header},${Buffer.from(invalid.compressed)})`,
              ),
            ),
          ).toBe(true)
        }
        expect(yield* retained).toEqual(before)
        yield* store.append([third])
        const end = {
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          lastChunkHash: third.contentHash,
          reason: null,
          consumerScopeCompleted: true,
        } as const
        expect(Exit.isFailure(yield* Effect.exit(store.end({ ...end, durableConsumerSequence: 2 })))).toBe(true)
        yield* store.end(end)
        expect(Exit.isFailure(yield* Effect.exit(store.append([chunk(3, third.contentHash)])))).toBe(true)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first, second, third])
      }),
    )
  })

  test('persists exact bytes, immutable epoch metadata and idempotent concurrent chunk acknowledgements', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        yield* store.begin(epoch)
        yield* Effect.all([store.append([first]), store.append([first])], { concurrency: 2 })
        expect(yield* readNativeArrivalEpoch(sql, epoch.captureId)).toEqual(epoch)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 1 }])
      }),
    )
  })

  test('a failed ordered append rolls back its whole batch and a changed duplicate cannot replace evidence', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        const prefix: NativeArrivalChunk[] = []
        let previous: string | null = null
        for (let ordinal = 0; ordinal < 32; ordinal++) {
          const next = chunk(ordinal, previous)
          prefix.push(next)
          previous = next.contentHash
        }
        expect(Exit.isFailure(yield* Effect.exit(store.append([...prefix, chunk(33, previous)])))).toBe(true)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([])
        expect(Exit.isFailure(yield* Effect.exit(store.append([first, chunk(2, first.contentHash)])))).toBe(true)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([])
        yield* store.append([first])
        const changed = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, observation(1, 'different'))]),
        )
        expect(Exit.isFailure(yield* Effect.exit(store.append([changed])))).toBe(true)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first])
      }),
    )
  })

  test('a whole valid chunk above the SQL byte target preserves its neighbouring prefix', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        const input = observation(2, Array.from({ length: 35_000 }, (_, index) => sha256(String(index))).join(''))
        const large = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 1, first.contentHash, [nativeArrival(epoch, input)]),
        )
        expect(large.compressed.byteLength).toBeGreaterThan(1024 * 1024)
        const last = chunk(2, large.contentHash)
        yield* store.begin(epoch)
        yield* store.append([first, large, last])
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first, large, last])
      }),
    )
  })

  test('a backpressured journal resumes into PostgreSQL with every original delivery exactly once', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const paused = yield* Deferred.make<void>()
        const writing = yield* Deferred.make<void>()
        const capture = yield* Effect.scoped(
          Effect.gen(function* () {
            const capture = yield* makeNativeArrivalJournal(
              epoch,
              {
                ...store,
                append: (batch) =>
                  Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(paused)),
                    Effect.andThen(store.append(batch)),
                  ),
              },
              { chunkBytes: 1, queueBytes: 1_500 },
            )
            const producer = yield* Effect.forEach(
              Array.from({ length: 100 }, (_, index) => index + 1),
              (sequence) => capture.observe(observation(sequence)),
              { discard: true },
            ).pipe(Effect.forkChild)
            yield* Deferred.await(writing)
            for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
            const pressured = capture.status()
            yield* Deferred.succeed(paused, undefined)
            yield* Fiber.join(producer)
            expect(pressured.status).toBe('RECORDING')
            expect(pressured.observedConsumerSequence).toBeLessThan(100)
            expect(pressured.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
            return capture
          }),
        )
        const retained: NativeArrivalChunk[] = []
        while (retained.length < 100) {
          const page = yield* readNativeArrivalChunks(sql, epoch.captureId, retained.length - 1)
          expect(page.length).toBeGreaterThan(0)
          retained.push(...page)
        }
        expect(retained).toHaveLength(100)
        expect(retained.map((chunk) => chunk.header.firstConsumerSequence)).toEqual(
          Array.from({ length: 100 }, (_, index) => index + 1),
        )
        expect(capture.status()).toMatchObject({
          status: 'STOPPED',
          observedConsumerSequence: 100,
          durableConsumerSequence: 100,
          queuedCompressedBytes: 0,
        })
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 100 }])
      }),
    )
  })

  test('bootstrap backlog persists its exact prefix under a real PostgreSQL statement deadline', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`CREATE TABLE native_arrival_test_transactions (transaction_id xid8 PRIMARY KEY)`
        yield* sql`CREATE FUNCTION native_arrival_test_insert_delay() RETURNS trigger LANGUAGE plpgsql AS $delay$
          BEGIN
            INSERT INTO native_arrival_test_transactions VALUES (pg_current_xact_id()) ON CONFLICT DO NOTHING;
            PERFORM pg_sleep(0.02);
            RETURN NEW;
          END $delay$`
        yield* sql`CREATE TRIGGER native_arrival_test_insert_delay BEFORE INSERT ON native_arrival_chunks
          FOR EACH ROW EXECUTE FUNCTION native_arrival_test_insert_delay()`
      }),
    )
    const bounded = makeRuntime(database.url, 2000)
    try {
      await bounded.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const store = makeNativeArrivalStore(sql)
          const writing = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const inputs = Array.from({ length: 96 }, (_, index) => observation(index + 1))
          const capture = yield* Effect.scoped(
            Effect.gen(function* () {
              const capture = yield* makeNativeArrivalJournal(
                epoch,
                {
                  ...store,
                  append: (batch) =>
                    Deferred.succeed(writing, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                      Effect.andThen(store.append(batch)),
                    ),
                },
                { chunkBytes: 1, queueBytes: 64 * 1024 * 1024 },
              )
              for (const input of inputs) yield* capture.observe(input)
              yield* Deferred.await(writing)
              yield* Deferred.succeed(resume, undefined)
              while (
                capture.status().status === 'RECORDING' &&
                capture.status().durableConsumerSequence < inputs.length
              )
                yield* Effect.yieldNow
              expect(capture.status().durableConsumerSequence).toBe(inputs.length)
              return capture
            }),
          )
          expect(capture.status()).toMatchObject({
            status: 'STOPPED',
            observedConsumerSequence: inputs.length,
            durableConsumerSequence: inputs.length,
            queuedCompressedBytes: 0,
          })
          const retained: NativeArrivalChunk[] = []
          while (retained.length < inputs.length) {
            const page = yield* readNativeArrivalChunks(sql, epoch.captureId, retained.length - 1)
            expect(page.length).toBeGreaterThan(0)
            retained.push(...page)
          }
          expect(retained.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
            inputs.map((input) => nativeArrival(epoch, input)),
          )
          expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([
            { count: inputs.length },
          ])
          expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_test_transactions`).toEqual([
            { count: 2 },
          ])
          expect(yield* sql`SELECT payload->>'status' AS status FROM native_arrival_ends`).toEqual([
            { status: 'STOPPED' },
          ])
        }),
      )
    } finally {
      await bounded.dispose()
    }
  }, 15_000)

  test('shutdown recovers a committed chunk whose acknowledgement was interrupted without duplicating it', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const persisted = yield* Deferred.make<void>()
        let calls = 0
        const capture = yield* Effect.scoped(
          Effect.gen(function* () {
            const capture = yield* makeNativeArrivalJournal(
              epoch,
              {
                ...store,
                append: (chunks) =>
                  store.append(chunks).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        calls++
                        return calls === 1
                          ? Deferred.succeed(persisted, undefined).pipe(Effect.andThen(Effect.never))
                          : Effect.void
                      }),
                    ),
                  ),
              },
              { chunkBytes: 1, queueBytes: 16 * 1024 * 1024 },
            )
            yield* capture.observe(observation(1))
            yield* Deferred.await(persisted)
            return capture
          }),
        )
        expect(calls).toBe(2)
        expect(capture.status()).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 1 })
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 1 }])
        expect(yield* sql`SELECT payload->>'status' AS status FROM native_arrival_ends`).toEqual([
          { status: 'STOPPED' },
        ])
      }),
    )
  })

  test('sealing requires the exact stored prefix, forbids new chunks and permits an identical retry', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        yield* store.append([first])
        const end = {
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          lastChunkHash: first.contentHash,
          reason: null,
          consumerScopeCompleted: true,
        } as const
        expect(Exit.isFailure(yield* Effect.exit(store.end({ ...end, durableConsumerSequence: 0 })))).toBe(true)
        yield* store.end(end)
        yield* store.end(end)
        yield* store.append([first])
        expect(Exit.isFailure(yield* Effect.exit(store.append([chunk(1, first.contentHash)])))).toBe(true)
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends`).toEqual([{ count: 1 }])
      }),
    )
  })

  test('null or absent required header fields and changed compressed bytes fail the SQL boundary', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        for (const header of [
          { ...first.header, firstConsumerSequence: null },
          { ...first.header, lastAvailableAtMs: null },
          { ...first.header, recordsHash: null },
        ]) {
          const payload = Result.getOrThrow(canonicalJsonV1Result(header))
          const contentHash = Result.getOrThrow(canonicalHashV1Result(header))
          expect(
            Exit.isFailure(
              yield* Effect.exit(sql`INSERT INTO native_arrival_chunks (capture_id,ordinal,content_hash,header,compressed)
          VALUES (${epoch.captureId},0,${contentHash},${payload},${Buffer.from(first.compressed)})`),
            ),
          ).toBe(true)
        }
        expect(
          Exit.isFailure(yield* Effect.exit(store.append([{ ...first, compressed: Uint8Array.of(0, 1, 2) }]))),
        ).toBe(true)
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([])
      }),
    )
  })

  test('an internally consistent chunk cannot substitute a different native consumer epoch', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        yield* store.begin(epoch)
        const record = nativeArrival(epoch, observation(1))
        const changed = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 0, null, [
            {
              ...record,
              receipt: { ...record.receipt, consumerEpoch: 'different-consumer' },
            },
          ]),
        )
        yield* store.append([changed])
        expect(Exit.isFailure(yield* Effect.exit(readNativeArrivalChunks(sql, epoch.captureId, -1)))).toBe(true)
      }),
    )
  })

  test('reads bounded pages and retains a hash-linked delivery sequence across the page boundary', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        yield* store.begin(epoch)
        let previous: string | null = null
        const all: NativeArrivalChunk[] = []
        for (let ordinal = 0; ordinal < 35; ordinal++) {
          const next = chunk(ordinal, previous)
          all.push(next)
          previous = next.contentHash
        }
        yield* store.append(all)
        const first = yield* readNativeArrivalChunks(sql, epoch.captureId, -1)
        const second = yield* readNativeArrivalChunks(sql, epoch.captureId, 31)
        expect(first).toHaveLength(32)
        expect(second).toHaveLength(3)
        expect([...first, ...second]).toEqual(all)
        const firstLast = first.at(-1)
        const secondFirst = second[0]
        if (firstLast === undefined || secondFirst === undefined) throw new Error('Missing retained page boundary')
        expect(secondFirst.header.previousHash).toBe(firstLast.contentHash)
      }),
    )
  })

  test('retained epochs, chunks and final markers reject update, deletion and truncation', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const store = makeNativeArrivalStore(sql)
        const first = chunk(0, null)
        yield* store.begin(epoch)
        yield* store.append([first])
        yield* store.end({
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          lastChunkHash: first.contentHash,
          reason: null,
          consumerScopeCompleted: true,
        })
        for (const table of ['native_arrival_epochs', 'native_arrival_chunks', 'native_arrival_ends']) {
          expect(Exit.isFailure(yield* Effect.exit(sql.unsafe(`DELETE FROM ${table}`)))).toBe(true)
          expect(Exit.isFailure(yield* Effect.exit(sql.unsafe(`UPDATE ${table} SET capture_id=capture_id`)))).toBe(true)
          expect(Exit.isFailure(yield* Effect.exit(sql.unsafe(`TRUNCATE ${table} CASCADE`)))).toBe(true)
        }
      }),
    )
  })

  test('write-throughput upgrades pace only TOAST vacuum, preserve retained chunks and keep every guard rejection', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 239)
        const store = makeNativeArrivalStore(sql)
        const first = legacyV1Chunk(0, null)
        const second = legacyV1Chunk(1, first.contentHash)
        yield* store.begin(epoch)
        yield* store.append([first, second])
        const before = yield* sql`SELECT capture_id,ordinal,content_hash,header,compressed
          FROM native_arrival_chunks ORDER BY capture_id,ordinal`
        const storage = sql`SELECT chunks.relfilenode AS chunks, payload.relfilenode AS payload
          FROM pg_class chunks JOIN pg_class payload ON payload.oid = chunks.reltoastrelid
          WHERE chunks.oid = 'native_arrival_chunks'::regclass`
        const files = yield* storage
        yield* postgresMigrations
        yield* postgresMigrations
        expect(yield* storage).toEqual(files)
        expect(
          yield* sql`SELECT chunks.reloptions AS main, option_name, option_value
            FROM pg_class chunks JOIN pg_class payload ON payload.oid = chunks.reltoastrelid
            CROSS JOIN pg_options_to_table(payload.reloptions)
            WHERE chunks.oid = 'native_arrival_chunks'::regclass ORDER BY option_name`,
        ).toEqual([
          { main: null, option_name: 'autovacuum_vacuum_cost_limit', option_value: '40' },
          { main: null, option_name: 'log_autovacuum_min_duration', option_value: '1000' },
        ])
        expect(yield* sql`SELECT migration_id FROM schema_migrations WHERE migration_id=239`).toEqual([
          { migration_id: 239 },
        ])
        expect(
          yield* sql`SELECT attstorage FROM pg_attribute
            WHERE attrelid='native_arrival_chunks'::regclass AND attname='compressed'`,
        ).toEqual([{ attstorage: 'e' }])
        expect(
          yield* sql`SELECT capture_id,ordinal,content_hash,header,compressed
            FROM native_arrival_chunks ORDER BY capture_id,ordinal`,
        ).toEqual(before)
        const third = chunk(2, second.contentHash)
        const wrongLink = chunk(2, first.contentHash)
        const sequenceGap = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 2, second.contentHash, [nativeArrival(epoch, observation(4))]),
        )
        const timestampRegression = Result.getOrThrow(
          makeNativeArrivalChunk(epoch, 2, second.contentHash, [
            nativeArrival(epoch, { ...observation(3), availableAtMs: 0 }),
          ]),
        )
        for (const invalid of [wrongLink, sequenceGap, timestampRegression]) {
          expect(Exit.isFailure(yield* Effect.exit(store.append([invalid])))).toBe(true)
        }
        // Partial-retry reconciliation over ANY(bigint[]) accepts the already-stored prefix alongside the new tail chunk.
        yield* store.append([first, second, third])
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([first, second, third])
        const end = {
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          lastChunkHash: third.contentHash,
          reason: null,
          consumerScopeCompleted: true,
        } as const
        expect(Exit.isFailure(yield* Effect.exit(store.end({ ...end, durableConsumerSequence: 2 })))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(store.end({ ...end, lastChunkHash: second.contentHash })))).toBe(true)
        yield* store.end(end)
        expect(Exit.isFailure(yield* Effect.exit(store.append([chunk(3, third.contentHash)])))).toBe(true)
      }),
    )
  })

  test('fail-incomplete burst under delayed PostgreSQL acknowledgements seals STOPPED with exact readback', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const baseStore = makeNativeArrivalStore(sql)
        const totalRecords = 640
        const pool = Array.from({ length: 8 }, (_, index) =>
          JSON.stringify({ symbol: `SYM${index}`, seq: index, body: 'delayed-ack-payload-'.repeat(24) }),
        )
        const capture = yield* Effect.scoped(
          Effect.gen(function* () {
            const capture = yield* makeNativeArrivalJournal(
              epoch,
              {
                ...baseStore,
                append: (batch) => Effect.sleep('50 millis').pipe(Effect.andThen(baseStore.append(batch))),
              },
              { chunkBytes: 64 * 1024, queueBytes: 8 * 1024 * 1024, overflow: 'fail-incomplete' },
            )
            for (let sequence = 1; sequence <= totalRecords; sequence++) {
              yield* capture.observe(observation(sequence, pool[sequence % pool.length]))
            }
            while (capture.status().status === 'RECORDING' && capture.status().durableConsumerSequence < totalRecords) {
              yield* Effect.sleep('10 millis')
            }
            return capture
          }),
        )
        expect(capture.status()).toMatchObject({
          status: 'STOPPED',
          observedConsumerSequence: totalRecords,
          durableConsumerSequence: totalRecords,
          queuedCompressedBytes: 0,
          failure: null,
        })
        const retained: NativeArrivalChunk[] = []
        let afterOrdinal = -1
        for (;;) {
          const page = yield* readNativeArrivalChunks(sql, epoch.captureId, afterOrdinal)
          if (page.length === 0) break
          retained.push(...page)
          afterOrdinal = page.at(-1)!.header.ordinal
        }
        const decoded = retained.flatMap((item) => Result.getOrThrow(decodeNativeArrivalChunk(item, epoch)))
        expect(decoded).toHaveLength(totalRecords)
        expect(decoded.map((record) => record.receipt.consumerSequence)).toEqual(
          Array.from({ length: totalRecords }, (_, index) => index + 1),
        )
        expect(yield* sql`SELECT payload->>'status' AS status FROM native_arrival_ends`).toEqual([
          { status: 'STOPPED' },
        ])
      }),
    )
  }, 15_000)

  test('slow overlapped append across four staggered epochs enforces 64-chunk and 4 MiB caps without deadlocks or duplicates', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`CREATE FUNCTION native_arrival_overlap_delay() RETURNS trigger LANGUAGE plpgsql AS $delay$
          BEGIN
            PERFORM pg_sleep(0.001);
            RETURN NEW;
          END $delay$`
        yield* sql`CREATE TRIGGER native_arrival_overlap_delay BEFORE INSERT ON native_arrival_chunks
          FOR EACH ROW EXECUTE FUNCTION native_arrival_overlap_delay()`

        const epochs = Array.from({ length: 4 }, (_, idx) => {
          const bootstrap = { ...epoch.bootstrap, epoch: `overlap-epoch-${idx}` }
          return {
            ...epoch,
            bootstrap,
            captureId: Result.getOrThrow(nativeArrivalCaptureId(epoch.build, bootstrap, epoch.sources)),
          }
        })
        const recordsPerEpoch = 70
        const batchSizes: number[] = []
        const batchBytes: number[] = []
        const appendDurationsMs: number[] = []
        const baseStore = makeNativeArrivalStore(sql)
        const wave1Ready = yield* Deferred.make<void>()
        const releaseWave1First = yield* Deferred.make<void>()
        const wave2Started = yield* Deferred.make<void>()
        const store = {
          ...baseStore,
          append: (batch: readonly NativeArrivalChunk[]) =>
            Effect.gen(function* () {
              const startedAt = performance.now()
              batchSizes.push(batch.length)
              batchBytes.push(batch.reduce((sum, chunk) => sum + chunk.compressed.byteLength, 0))
              if (batch[0]?.header.captureId === epochs[0]!.captureId && batch[0]?.header.ordinal === 0) {
                yield* Deferred.succeed(wave1Ready, undefined)
                yield* Deferred.await(releaseWave1First)
              }
              yield* baseStore.append(batch)
              appendDurationsMs.push(performance.now() - startedAt)
            }),
        }

        const runEpoch = (item: (typeof epochs)[number], waitBeforeClose?: Effect.Effect<void>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const capture = yield* makeNativeArrivalJournal(item, store, {
                chunkBytes: 1,
                queueBytes: 8 * 1024 * 1024,
                overflow: 'fail-incomplete',
                finalizerTimeoutMs: 20_000,
              })
              for (let sequence = 1; sequence <= recordsPerEpoch; sequence++) {
                yield* capture.observe(observation(sequence, sha256(`${item.bootstrap.epoch}-${sequence}`)))
              }
              if (waitBeforeClose !== undefined) yield* waitBeforeClose
            }),
          )

        // Wave 1 (epochs 0, 1) holds epoch 0's first append until Wave 2 (epochs 2, 3) overlaps it and
        // >= 65 chunks accumulate so PostgreSQL executes a capped <= 64-chunk transaction.
        const wave1 = yield* Effect.forkChild(
          Effect.forEach(
            [epochs[0]!, epochs[1]!],
            (item, idx) => runEpoch(item, idx === 0 ? Deferred.await(wave2Started) : undefined),
            {
              concurrency: 2,
            },
          ),
        )
        yield* Deferred.await(wave1Ready)
        const wave2 = yield* Effect.forkChild(
          Effect.forEach(
            [epochs[2]!, epochs[3]!],
            (item, idx) =>
              Effect.gen(function* () {
                if (idx === 0) yield* Deferred.succeed(wave2Started, undefined)
                yield* runEpoch(item)
              }),
            { concurrency: 2 },
          ),
        )
        yield* Deferred.await(wave2Started)
        yield* Effect.sleep('100 millis')
        yield* Deferred.succeed(releaseWave1First, undefined)
        yield* Fiber.await(wave1)
        yield* Fiber.await(wave2)

        expect(batchSizes.length).toBeGreaterThan(0)
        expect(Math.max(...batchSizes)).toBeLessThanOrEqual(64)
        expect(Math.max(...batchBytes)).toBeLessThanOrEqual(4 * 1024 * 1024)
        expect(appendDurationsMs.length).toBe(batchSizes.length)

        for (const item of epochs) {
          const retained: NativeArrivalChunk[] = []
          let afterOrdinal = -1
          for (;;) {
            const page = yield* readNativeArrivalChunks(sql, item.captureId, afterOrdinal)
            if (page.length === 0) break
            retained.push(...page)
            afterOrdinal = page.at(-1)!.header.ordinal
          }
          const decoded = retained.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, item)))
          expect(decoded).toHaveLength(recordsPerEpoch)
          expect(decoded.map((record) => record.receipt.consumerSequence)).toEqual(
            Array.from({ length: recordsPerEpoch }, (_, index) => index + 1),
          )
        }
        const ends =
          yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends WHERE payload->>'status' = 'STOPPED'`
        expect(ends).toEqual([{ count: 4 }])
      }),
    )
  }, 30_000)

  test('migration 0289 adds zstd v2 chunks via instant NOT VALID DDL, preserves retained v1 chunks, and rejects invalid chunk headers', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetAndMigratePostgresSchemaWhere((id) => id < 289)
        const store = makeNativeArrivalStore(sql)
        const firstV1 = legacyV1Chunk(0, null)
        const secondV1 = legacyV1Chunk(1, firstV1.contentHash)
        yield* store.begin(epoch)
        yield* store.append([firstV1, secondV1])
        // Pre-0289 schema must reject v2 zstd chunk headers.
        const rejectedPreUpgrade = chunk(2, secondV1.contentHash)
        expect(Exit.isFailure(yield* Effect.exit(store.append([rejectedPreUpgrade])))).toBe(true)

        const retainedBefore = yield* sql`SELECT capture_id,ordinal,content_hash,header,compressed
          FROM native_arrival_chunks ORDER BY capture_id,ordinal`
        const storageQuery = sql`SELECT chunks.relfilenode AS chunks, payload.relfilenode AS payload
          FROM pg_class chunks JOIN pg_class payload ON payload.oid = chunks.reltoastrelid
          WHERE chunks.oid = 'native_arrival_chunks'::regclass`
        const filesBefore = yield* storageQuery

        yield* postgresMigrations
        yield* postgresMigrations

        expect(yield* storageQuery).toEqual(filesBefore)
        expect(yield* sql`SELECT migration_id,name FROM schema_migrations WHERE migration_id=289`).toEqual([
          { migration_id: 289, name: 'native_arrival_chunk_v2' },
        ])
        expect(
          yield* sql`SELECT capture_id,ordinal,content_hash,header,compressed
            FROM native_arrival_chunks ORDER BY capture_id,ordinal`,
        ).toEqual(retainedBefore)

        // Post-0289 schema accepts v2 zstd chunks alongside retained v1 gzip chunks.
        const thirdV2 = chunk(2, secondV1.contentHash)
        yield* store.append([thirdV2])
        expect(yield* readNativeArrivalChunks(sql, epoch.captureId, -1)).toEqual([firstV1, secondV1, thirdV2])

        // Legacy v1 chunks remain accepted in new epochs as well.
        const v1Bootstrap = { ...epoch.bootstrap, epoch: 'legacy-v1-compat-epoch' }
        const v1Epoch = {
          ...epoch,
          bootstrap: v1Bootstrap,
          captureId: Result.getOrThrow(nativeArrivalCaptureId(epoch.build, v1Bootstrap, epoch.sources)),
        }
        yield* store.begin(v1Epoch)
        const v1Record = nativeArrival(v1Epoch, observation(1))
        const verifiedV1 = verifyOriginalMarketArrivalPayload(v1Record, v1Epoch.sources[0])
        if (verifiedV1 === undefined || verifiedV1.rawBytes === null) throw new Error('Expected verified observation')
        const legacyPayload = Buffer.from(
          `${JSON.stringify({
            schemaVersion: 'bayn.original-market-arrival.v2',
            availableAtMs: v1Record.availableAtMs,
            record: { ...v1Record.record, value: verifiedV1.value },
            originalTransport: v1Record.originalTransport,
            rawValueBase64: verifiedV1.rawBytes.toString('base64'),
            receipt: v1Record.receipt,
          })}\n`,
          'utf8',
        )
        const legacyGzip = gzipSync(legacyPayload, { level: 6 })
        const legacyV1Header: NativeArrivalChunkHeaderV1 = {
          schemaVersion: 'bayn.native-arrival-chunk.v1',
          captureId: v1Epoch.captureId,
          ordinal: 0,
          previousHash: null,
          firstConsumerSequence: 1,
          lastConsumerSequence: 1,
          firstAvailableAtMs: v1Record.availableAtMs,
          lastAvailableAtMs: v1Record.availableAtMs,
          uncompressedBytes: legacyPayload.byteLength,
          recordsHash: sha256(legacyPayload),
          compressedHash: sha256(legacyGzip),
        }
        const legacyV1Row: NativeArrivalChunk = {
          header: legacyV1Header,
          contentHash: Result.getOrThrow(canonicalHashV1Result(legacyV1Header)),
          compressed: legacyGzip,
        }
        yield* store.append([legacyV1Row])
        expect(yield* readNativeArrivalChunks(sql, v1Epoch.captureId, -1)).toEqual([legacyV1Row])

        // SQL CHECK must reject unknown schemaVersion, missing compression, non-zstd compression, and null bounds on v2.
        const nextValid = chunk(3, thirdV2.contentHash)
        const invalidHeaders: readonly Record<string, unknown>[] = [
          { ...nextValid.header, schemaVersion: 'bayn.native-arrival-chunk.v3' },
          (() => {
            const { compression: _omitted, ...withoutCompression } = nextValid.header as Record<string, unknown>
            return withoutCompression
          })(),
          { ...nextValid.header, compression: 'gzip' },
          { ...nextValid.header, firstConsumerSequence: null },
          { ...nextValid.header, recordsHash: null },
        ]
        for (const badHeader of invalidHeaders) {
          const payload = Result.getOrThrow(canonicalJsonV1Result(badHeader))
          const contentHash = Result.getOrThrow(canonicalHashV1Result(badHeader))
          expect(
            Exit.isFailure(
              yield* Effect.exit(
                sql`INSERT INTO native_arrival_chunks (capture_id,ordinal,content_hash,header,compressed)
                  VALUES (${epoch.captureId},3,${contentHash},${payload},${Buffer.from(nextValid.compressed)})`,
              ),
            ),
          ).toBe(true)
        }
      }),
    )
  })
})
