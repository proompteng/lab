import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { MessageChannel } from 'node:worker_threads'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Cause,
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Path,
  Redacted,
  Schedule,
  Schema,
} from 'effect'

import { postgresMigrations } from '../../db/postgres-migrations'
import { readNativeArrivalEpoch } from '../../db/native-arrival-postgres'
import { PostgresClientLive } from '../../db/postgres-client'
import { MarketChangeReason } from '../../execution/events'
import {
  openBacktestSource,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from '../../intraday-replay/source'
import { runNativeArrivalExportCommand } from '../../native-arrival-export-command'
import { sha256 } from '../../hash'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import { retainedReplayFixture } from '../../testing/retained-replay-fixture'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../../testing/postgres-template.test-support'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import {
  decodeKafkaTransportValue,
  KafkaMarketFailure,
  type KafkaConsumedRecord,
  type KafkaProjectionStream,
  type KafkaProjectionTransportFactory,
} from './kafka'
import { projectionWorkerProgram } from './market-projection-worker'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { projectionWorkerOptions, type ProjectionWorkerRequest, type ProjectionWorkerResponse } from './worker'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55436/bayn_worker_native_arrival_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const makeRuntime = (url: string) =>
  ManagedRuntime.make(
    PostgresClientLive(
      {
        operationTimeoutMs: 5_000,
        postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
      },
      { maxConnections: 1, applicationName: 'bayn-worker-capture-observer' },
    ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(Logger.layer([]))),
  )

const makeFixtureTransport = (): {
  readonly fixture: ReturnType<typeof retainedReplayFixture>
  readonly factory: KafkaProjectionTransportFactory
} => {
  const fixture = retainedReplayFixture()
  const starts = fixture.manifest.positions.map(({ topic, partition, startOffset }) => ({
    topic,
    partition,
    offset: startOffset,
  }))
  const ends = fixture.manifest.positions.map(({ topic, partition, endOffsetExclusive }) => ({
    topic,
    partition,
    offset: endOffsetExclusive,
  }))
  const records: readonly KafkaConsumedRecord[] = fixture.events.map((event) => ({
    topic: event.record.topic,
    partition: event.record.partition,
    offset: event.record.offset,
    timestampMs: event.record.timestampMs ?? event.availableAtMs,
    leaderEpoch: 1,
    ...decodeKafkaTransportValue(Buffer.from(event.record.value), true, true),
  }))

  const factory: KafkaProjectionTransportFactory = () => {
    let closed = false
    let waiting: ((value: IteratorResult<KafkaConsumedRecord>) => void) | undefined
    let index = 0
    const stream: KafkaProjectionStream = {
      queuedRecords: () => Math.max(0, records.length - index),
      drainedPositions: () => (index >= records.length ? ends : undefined),
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (index < records.length) {
            const value = records[index++]
            if (value !== undefined) return Promise.resolve({ done: false, value })
          }
          if (closed) return Promise.resolve({ done: true, value: undefined })
          return new Promise((resolve) => {
            waiting = resolve
          })
        },
      }),
    }
    return {
      offsets: async (topics, timestampMs) =>
        (timestampMs === -1n ? ends : starts).filter((position) => topics.includes(position.topic)),
      consume: async () => stream,
      close: async () => {
        if (!closed) {
          closed = true
          waiting?.({ done: true, value: undefined })
        }
        return { _tag: 'Closed' }
      },
    }
  }
  return { fixture, factory }
}

const waitForPortMessage = <Tag extends ProjectionWorkerResponse['_tag']>(
  port: MessageChannel['port1'],
  tag: Tag,
  id?: number,
) =>
  Effect.callback<Extract<ProjectionWorkerResponse, { readonly _tag: Tag }>>((resume) => {
    const onMessage = (message: ProjectionWorkerResponse) => {
      if (message._tag === 'MarketChanged') {
        port.postMessage({
          operation: 'market-changed-ack',
          eventId: message.event.eventId,
        } satisfies ProjectionWorkerRequest)
        if (tag !== 'MarketChanged') return
      }
      if (message._tag === 'Memory') {
        port.postMessage({ operation: 'memory-ack' } satisfies ProjectionWorkerRequest)
        return
      }
      if (message._tag === tag && (id === undefined || ('id' in message && message.id === id))) {
        port.off('message', onMessage)
        resume(Effect.succeed(message as Extract<ProjectionWorkerResponse, { readonly _tag: Tag }>))
      }
    }
    port.on('message', onMessage)
    return Effect.sync(() => port.off('message', onMessage))
  }).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const waitForMarketReady = (port: MessageChannel['port1']) =>
  Effect.callback<void>((resume) => {
    const onMessage = (message: ProjectionWorkerResponse) => {
      if (message._tag === 'Memory') {
        port.postMessage({ operation: 'memory-ack' } satisfies ProjectionWorkerRequest)
        return
      }
      if (message._tag === 'MarketChanged') {
        port.postMessage({
          operation: 'market-changed-ack',
          eventId: message.event.eventId,
        } satisfies ProjectionWorkerRequest)
        if (message.event.reason === MarketChangeReason.Ready) {
          port.off('message', onMessage)
          resume(Effect.void)
        }
      }
    }
    port.on('message', onMessage)
    return Effect.sync(() => port.off('message', onMessage))
  }).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const awaitNoNativeArrivalConnections = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const rows = yield* sql`SELECT count(*)::text AS count FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'bayn-native-arrival'`
    if (!Schema.is(Schema.Tuple([Schema.Struct({ count: Schema.Literal('0') })]))(rows))
      return yield* Effect.fail('Native arrival capture connection is still open')
  }).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

describePostgres('projection worker opt-in native arrival capture', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, async (url) => {
      const initializer = makeRuntime(url)
      try {
        await initializer.runPromise(postgresMigrations)
      } finally {
        await initializer.dispose()
      }
    })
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

  test('opt-in worker capture seals original arrivals on stop, releases its database connection, and exports a verified replay prefix', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { fixture, factory } = makeFixtureTransport()
        const channel = new MessageChannel()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            channel.port1.close()
            channel.port2.close()
          }),
        )

        const options = projectionWorkerOptions(
          {
            brokers: ['unused:9092'],
            username: 'unused',
            password: Redacted.make('unused-kafka-secret'),
            groupPrefix: 'bayn-worker-capture',
            operationTimeoutMs: 5_000,
            bootstrapTimeoutMs: 10_000,
            timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
          },
          fixture.manifest.marketSources,
          nativeArrivalEpochFixture.build.sourceRevision,
          {
            database: {
              operationTimeoutMs: 5_000,
              postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
            },
            build: nativeArrivalEpochFixture.build,
          },
        )

        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
          Effect.scoped,
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)

        const statusReply = yield* waitForPortMessage(channel.port1, 'Status', 1).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'status', id: 1 } satisfies ProjectionWorkerRequest)
        const readyStatus = (yield* Fiber.join(statusReply)).value
        expect(readyStatus.ready).toBe(true)

        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 2).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 2 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)

        // Shutdown acknowledgement must wait for journal finalization and database connection release.
        yield* awaitNoNativeArrivalConnections(sql)

        const epochRows = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ capture_id: Schema.String })]),
        )(yield* sql`SELECT capture_id FROM native_arrival_epochs`)
        const epoch = yield* readNativeArrivalEpoch(sql, epochRows[0].capture_id)
        expect(epoch.captureId).toBe(epochRows[0].capture_id)
        expect(epoch.build).toEqual(nativeArrivalEpochFixture.build)
        expect(epoch.bootstrap.epoch).toBe(readyStatus.epoch)
        expect(epoch.sources).toEqual(fixture.manifest.marketSources)

        const chunkRows = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ ordinal: Schema.Number, content_hash: Schema.String })),
        )(
          yield* sql`SELECT ordinal::int AS ordinal, content_hash FROM native_arrival_chunks
            WHERE capture_id = ${epoch.captureId} ORDER BY ordinal`,
        )
        expect(chunkRows.length).toBeGreaterThan(0)
        expect(chunkRows.map((row) => row.ordinal)).toEqual(chunkRows.map((_, index) => index))
        const lastChunk = chunkRows.at(-1)
        if (lastChunk === undefined) throw new Error('Expected persisted native arrival chunks')

        const endRows = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              payload: Schema.Struct({
                captureId: Schema.String,
                status: Schema.Literal('STOPPED'),
                observedConsumerSequence: Schema.Number,
                durableConsumerSequence: Schema.Number,
                lastChunkHash: Schema.String,
                reason: Schema.Null,
                consumerScopeCompleted: Schema.Literal(false),
              }),
            }),
          ]),
        )(yield* sql`SELECT payload FROM native_arrival_ends WHERE capture_id = ${epoch.captureId}`)
        expect(endRows[0].payload).toEqual({
          captureId: epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: fixture.events.length,
          durableConsumerSequence: fixture.events.length,
          lastChunkHash: lastChunk.content_hash,
          reason: null,
          consumerScopeCompleted: false,
        })

        yield* Fiber.interrupt(worker)

        const root = yield* fs.makeTempDirectoryScoped()
        const outputPath = path.join(root, 'native-arrival-export')
        yield* runNativeArrivalExportCommand([
          '--capture-id',
          epoch.captureId,
          '--through-ordinal',
          String(lastChunk.ordinal),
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
        )

        const exportManifestText = yield* fs.readFileString(path.join(outputPath, 'export-manifest.json'))
        const manifest = yield* Effect.fromResult(
          validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(path.join(outputPath, 'source.json')))),
        )
        const receiptText = yield* fs.readFileString(path.join(outputPath, 'source-receipt.json'))
        const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
        const source = yield* openBacktestSource(
          path.join(outputPath, 'arrivals.ndjson.gz'),
          manifest,
          sha256(exportManifestText),
          receipt,
        )
        yield* source.advanceTo(Number.MAX_SAFE_INTEGER, (work) => work)
        const cursor = yield* source.cursor
        expect(cursor.processedRecords).toBe(fixture.events.length)
        expect(manifest.transport).toBe('original-capture')
      }).pipe(Effect.scoped),
    )
  }, 15_000)

  test('default worker configuration omits native arrival capture and opens zero archive connections', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { fixture, factory } = makeFixtureTransport()
        const channel = new MessageChannel()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            channel.port1.close()
            channel.port2.close()
          }),
        )

        const options = projectionWorkerOptions(
          {
            brokers: ['unused:9092'],
            username: 'unused',
            password: Redacted.make('unused-kafka-secret'),
            groupPrefix: 'bayn-worker-default',
            operationTimeoutMs: 5_000,
            bootstrapTimeoutMs: 10_000,
            timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
          },
          fixture.manifest.marketSources,
          nativeArrivalEpochFixture.build.sourceRevision,
        )
        expect(options.nativeArrivalCapture).toBeUndefined()

        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
          Effect.scoped,
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)

        yield* awaitNoNativeArrivalConnections(sql)

        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 1).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 1 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)
        yield* Fiber.interrupt(worker)

        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_epochs`).toEqual([{ count: 0 }])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 0 }])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends`).toEqual([{ count: 0 }])
      }).pipe(Effect.scoped),
    )
  }, 15_000)

  test('worker capture fails closed on build source revision drift or broken PostgreSQL configuration without leaking credentials', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const { fixture } = makeFixtureTransport()
        const channel = new MessageChannel()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            channel.port1.close()
            channel.port2.close()
          }),
        )

        let transportCalls = 0
        const unexpectedTransport: KafkaProjectionTransportFactory = () => {
          transportCalls++
          throw new Error('Transport must not start when native arrival capture fails closed')
        }

        const kafka = {
          brokers: ['unused:9092'],
          username: 'unused',
          password: Redacted.make('unused-kafka-secret'),
          groupPrefix: 'bayn-worker-fail-closed',
          operationTimeoutMs: 500,
          bootstrapTimeoutMs: 1_000,
          timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
        }

        const driftOptions = projectionWorkerOptions(kafka, fixture.manifest.marketSources, 'f'.repeat(40), {
          database: {
            operationTimeoutMs: 500,
            postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
          },
          build: nativeArrivalEpochFixture.build,
        })
        const driftExit = yield* Effect.exit(
          projectionWorkerProgram(driftOptions, channel.port2, unexpectedTransport).pipe(Effect.scoped),
        )
        expect(Exit.isFailure(driftExit)).toBe(true)
        if (Exit.isFailure(driftExit)) {
          const failure = Cause.squash(driftExit.cause)
          expect(failure).toBeInstanceOf(KafkaMarketFailure)
          expect(failure).toMatchObject({
            operation: 'bootstrap',
            message: 'Native arrival capture build differs from projection worker source revision',
          })
        }
        expect(transportCalls).toBe(0)

        const secretPassword = 'never-leak-capture-pg-password'
        const brokenUrlOptions = projectionWorkerOptions(
          kafka,
          fixture.manifest.marketSources,
          nativeArrivalEpochFixture.build.sourceRevision,
          {
            database: {
              operationTimeoutMs: 500,
              postgres: {
                url: Redacted.make(`postgresql://bayn:${secretPassword}@127.0.0.1:1/bayn_unreachable`),
                tls: false,
                caPath: '/unused',
              },
            },
            build: nativeArrivalEpochFixture.build,
          },
        )
        const brokenExit = yield* Effect.exit(
          projectionWorkerProgram(brokenUrlOptions, channel.port2, unexpectedTransport).pipe(Effect.scoped),
        )
        expect(Exit.isFailure(brokenExit)).toBe(true)
        if (Exit.isFailure(brokenExit)) {
          expect(Cause.pretty(brokenExit.cause)).not.toContain(secretPassword)
        }
        expect(transportCalls).toBe(0)
      }).pipe(Effect.scoped),
    )
  }, 15_000)
})
