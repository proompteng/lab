import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { MessageChannel } from 'node:worker_threads'
import { zstdDecompressSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Cause,
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Path,
  Redacted,
  Result,
  Schedule,
  Schema,
} from 'effect'

import { postgresMigrations } from '../../db/postgres-migrations'
import { readNativeArrivalEpoch } from '../../db/native-arrival-postgres'
import { PostgresClientLive } from '../../db/postgres-client'
import { MarketChangeReason } from '../../execution/events'
import { canonicalHashV1Result, sha256 } from '../../hash'
import { NativeArrivalExportManifestSchema } from '../../intraday-replay/native-arrival-export'
import {
  openBacktestSource,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from '../../intraday-replay/source'
import { makeJevObservation } from '../../jev/observation'
import { runNativeArrivalExportCommand } from '../../native-arrival-export-command'
import { strictParseOptions } from '../../schemas'
import { baynTestPostgresUrl } from '../../test-environment.test-support'
import { nativeReplayFixture } from '../../testing/retained-replay-fixture'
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
import { HistoricalMarketArrivalSchema } from './historical'
import { projectionWorkerProgram } from './market-projection-worker'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { constructStreamingSnapshot } from './snapshot'
import { projectionWorkerOptions, type ProjectionWorkerRequest, type ProjectionWorkerResponse } from './worker'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55436/bayn_worker_native_arrival_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe

const makeRuntime = (url: string, operationTimeoutMs = 5_000) =>
  ManagedRuntime.make(
    PostgresClientLive(
      {
        operationTimeoutMs,
        postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
      },
      { maxConnections: 1, applicationName: 'bayn-worker-capture-observer' },
    ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(Logger.layer([]))),
  )

const makePinnedWallClock = (firstArrivalMs: number, observedAtMs: number): Clock.Clock => {
  const real = Clock.Clock.defaultValue()
  let unsafeReads = 0
  const nextUnsafeMs = () => (unsafeReads++ === 0 ? firstArrivalMs : observedAtMs)
  return {
    currentTimeMillisUnsafe: nextUnsafeMs,
    currentTimeMillis: Effect.succeed(observedAtMs),
    currentTimeNanosUnsafe: () => BigInt(observedAtMs) * 1_000_000n,
    currentTimeNanos: Effect.succeed(BigInt(observedAtMs) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  }
}

const makeFixtureTransport = (): {
  readonly fixture: ReturnType<typeof nativeReplayFixture>
  readonly factory: KafkaProjectionTransportFactory
} => {
  const fixture = nativeReplayFixture()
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
  const records: readonly KafkaConsumedRecord[] = fixture.events.map((event) => {
    const payload = JSON.parse(event.record.value) as {
      readonly ingestTs?: unknown
      readonly computedAtMs?: unknown
    }
    const timestampMs =
      typeof payload.ingestTs === 'string'
        ? Date.parse(payload.ingestTs)
        : typeof payload.computedAtMs === 'number'
          ? payload.computedAtMs
          : (event.record.timestampMs ?? event.availableAtMs)
    return {
      topic: event.record.topic,
      partition: event.record.partition,
      offset: event.record.offset,
      timestampMs,
      leaderEpoch: 1,
      ...decodeKafkaTransportValue(Buffer.from(event.record.value), true, true),
    }
  })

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
      if (id !== undefined && 'id' in message && message.id === id && message._tag !== tag) {
        port.off('message', onMessage)
        resume(Effect.die(`Expected ${tag} reply for id=${id}, received ${JSON.stringify(message)}`))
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

const countNativeArrivalConnections = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const rows = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.Number })]))(
      yield* sql`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'bayn-native-arrival'`,
    )
    return rows[0].count
  })

const awaitNoNativeArrivalConnections = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    if ((yield* countNativeArrivalConnections(sql)) !== 0)
      return yield* Effect.fail('Native arrival capture connection is still open')
  }).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

const assertZeroTradingTableRows = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const counts = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          cycles: Schema.Number,
          intents: Schema.Number,
          orders: Schema.Number,
          fills: Schema.Number,
          mutations: Schema.Number,
          broker_events: Schema.Number,
          transactions: Schema.Number,
        }),
      ]),
    )(
      yield* sql`SELECT
        (SELECT count(*)::int FROM autonomous_cycles) AS cycles,
        (SELECT count(*)::int FROM intents) AS intents,
        (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM fills) AS fills,
        (SELECT count(*)::int FROM mutation_events) AS mutations,
        (SELECT count(*)::int FROM broker_events) AS broker_events,
        (SELECT count(*)::int FROM accounting_transactions) AS transactions`,
    )
    expect(counts[0]).toEqual({
      cycles: 0,
      intents: 0,
      orders: 0,
      fills: 0,
      mutations: 0,
      broker_events: 0,
      transactions: 0,
    })
  })

const IntervalReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.native-arrival-export-interval.v1'),
  exportManifestHash: Schema.String,
  firstConsumerSequence: Schema.Number,
  finalConsumerSequence: Schema.Number,
  firstAvailableAtMs: Schema.Number,
  lastAvailableAtMs: Schema.Number,
  positions: Schema.Array(
    Schema.Struct({
      topic: Schema.String,
      partition: Schema.Number,
      startOffset: Schema.String,
      endOffsetExclusive: Schema.String,
    }),
  ),
})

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

  test('opt-in worker capture preserves exact projection cuts, seals explicit first/last raw arrivals and retained SHAs, binds build/feed/account, and enforces fail-closed read-only export', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { fixture, factory } = makeFixtureTransport()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
        const firstArrivalMs = observedAtMs - 5
        const query = fixture.input.query

        const runWorkerCut = (captureEnabled: boolean) =>
          Effect.scoped(
            Effect.gen(function* () {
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
                  groupPrefix: captureEnabled ? 'bayn-worker-capture' : 'bayn-worker-baseline',
                  operationTimeoutMs: 5_000,
                  bootstrapTimeoutMs: 10_000,
                  timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
                },
                fixture.manifest.marketSources,
                nativeArrivalEpochFixture.build.sourceRevision,
                captureEnabled
                  ? {
                      database: {
                        operationTimeoutMs: 5_000,
                        postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
                      },
                      build: nativeArrivalEpochFixture.build,
                      windows: [
                        {
                          startAt: new Date(observedAtMs - 60_000).toISOString(),
                          until: new Date(observedAtMs + 60_000).toISOString(),
                        },
                      ],
                    }
                  : undefined,
              )

              const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
              const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
              const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
                Effect.scoped,
                Effect.provideService(Clock.Clock, makePinnedWallClock(firstArrivalMs, observedAtMs)),
                Effect.forkChild,
              )
              yield* Fiber.join(ready)
              yield* Fiber.join(marketReady)

              const readReply = yield* waitForPortMessage(channel.port1, 'Read', 1).pipe(Effect.forkChild)
              channel.port1.postMessage({ operation: 'read', id: 1, query } satisfies ProjectionWorkerRequest)
              const read = yield* Fiber.join(readReply)
              const connectionsWhileRunning = yield* countNativeArrivalConnections(sql)

              const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 2).pipe(Effect.forkChild)
              channel.port1.postMessage({ operation: 'stop', id: 2 } satisfies ProjectionWorkerRequest)
              yield* Fiber.join(stopped)

              // Shutdown acknowledgement must wait for journal finalization and database connection release.
              yield* awaitNoNativeArrivalConnections(sql)
              yield* Fiber.interrupt(worker)
              return { cut: read.value, status: read.status, connectionsWhileRunning }
            }),
          )

        // 1. Capture baseline projection cut with default production configuration (capture off).
        const baseline = yield* runWorkerCut(false)
        expect(baseline.status.ready).toBe(true)
        expect(baseline.connectionsWhileRunning).toBe(0)
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_epochs`).toEqual([{ count: 0 }])

        // 2. Capture opt-in projection cut on identical feed/clock and prove zero strategy/order side-effects.
        const captured = yield* runWorkerCut(true)
        expect(captured.status.ready).toBe(true)
        expect(captured.connectionsWhileRunning).toBeLessThanOrEqual(1)
        expect(captured.cut.consumerSequence).toBe(fixture.events.length)
        expect(captured.cut.consumerSequence).toBe(baseline.cut.consumerSequence)
        expect(captured.cut.projection.sequence).toBe(baseline.cut.projection.sequence)
        expect(captured.cut.positions).toEqual(baseline.cut.positions)
        expect(captured.cut.deliveredPositions).toEqual(baseline.cut.deliveredPositions)

        const baselineSnapshot = Result.getOrThrow(constructStreamingSnapshot(baseline.cut, query))
        const capturedSnapshot = Result.getOrThrow(constructStreamingSnapshot(captured.cut, query))
        expect(capturedSnapshot.bars).toEqual(baselineSnapshot.bars)
        expect(capturedSnapshot.quotes).toEqual(baselineSnapshot.quotes)
        expect(capturedSnapshot.trades).toEqual(baselineSnapshot.trades)
        expect(capturedSnapshot.latestQuotes).toEqual(baselineSnapshot.latestQuotes)
        expect(captured.cut.projection.features).toEqual(baseline.cut.projection.features)
        expect(capturedSnapshot.manifest.feed).toBe(baselineSnapshot.manifest.feed)
        expect(capturedSnapshot.manifest.delayClass).toBe(baselineSnapshot.manifest.delayClass)
        expect(capturedSnapshot.manifest.universeId).toBe(baselineSnapshot.manifest.universeId)
        expect(capturedSnapshot.manifest.universeSymbolHash).toBe(baselineSnapshot.manifest.universeSymbolHash)
        expect(capturedSnapshot.manifest.symbols).toEqual(baselineSnapshot.manifest.symbols)
        yield* assertZeroTradingTableRows(sql)

        // 3. Verify sealed database prefix and exact STOPPED end marker.
        const epochRows = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ capture_id: Schema.String })]),
        )(yield* sql`SELECT capture_id FROM native_arrival_epochs`)
        const epoch = yield* readNativeArrivalEpoch(sql, epochRows[0].capture_id)
        expect(epoch.captureId).toBe(epochRows[0].capture_id)
        expect(epoch.build).toEqual(nativeArrivalEpochFixture.build)
        expect(epoch.bootstrap.epoch).toBe(captured.status.epoch)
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

        // 4. Run disposable read-only exporter and assert explicit first/last raw arrivals, retained SHAs, and build/feed/account binding.
        const root = yield* fs.makeTempDirectoryScoped()
        const outputPath = path.join(root, 'native-arrival-export')
        const exporterConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
        })
        yield* runNativeArrivalExportCommand([
          '--capture-id',
          epoch.captureId,
          '--through-ordinal',
          String(lastChunk.ordinal),
          '--output',
          outputPath,
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, exporterConfig))

        expect(Number((yield* fs.stat(outputPath)).mode) & 0o777).toBe(0o700)
        expect(Number((yield* fs.stat(path.join(outputPath, 'source-receipt.json'))).mode) & 0o777).toBe(0o600)

        const arrivalsBytes = yield* fs.readFile(path.join(outputPath, 'arrivals.ndjson.zst'))
        const actualDataSha256 = sha256(arrivalsBytes)
        const exportManifestText = yield* fs.readFileString(path.join(outputPath, 'export-manifest.json'))
        const exportManifest = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(NativeArrivalExportManifestSchema),
        )(exportManifestText)
        const expectedExportManifestHash = Result.getOrThrow(canonicalHashV1Result(exportManifest))
        const interval = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(IntervalReceiptSchema))(
          yield* fs.readFileString(path.join(outputPath, 'interval-receipt.json')),
        )
        const expectedIntervalHash = Result.getOrThrow(canonicalHashV1Result(interval))
        const manifest = yield* Effect.fromResult(
          validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(path.join(outputPath, 'source.json')))),
        )
        const receiptText = yield* fs.readFileString(path.join(outputPath, 'source-receipt.json'))
        const receiptSha256 = sha256(receiptText)
        const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, receiptSha256))

        expect(exportManifest.epoch.build).toEqual(nativeArrivalEpochFixture.build)
        expect(exportManifest.epoch.sources).toEqual(fixture.manifest.marketSources)
        expect(exportManifest.throughOrdinal).toBe(lastChunk.ordinal)
        expect(exportManifest.finalChunkHash).toBe(lastChunk.content_hash)
        expect(exportManifest.dataSha256).toBe(actualDataSha256)

        expect(interval.exportManifestHash).toBe(expectedExportManifestHash)
        expect(interval.firstConsumerSequence).toBe(1)
        expect(interval.finalConsumerSequence).toBe(fixture.events.length)
        expect(interval.firstAvailableAtMs).toBe(firstArrivalMs)
        expect(interval.lastAvailableAtMs).toBe(observedAtMs)
        expect(interval.firstAvailableAtMs).toBeLessThan(interval.lastAvailableAtMs)

        expect(manifest.encoding).toBe('ndjson-zstd')
        expect(manifest.transport).toBe('original-capture')
        expect(manifest.dataSha256).toBe(actualDataSha256)
        expect(manifest.recordCount).toBe(fixture.events.length)
        expect(manifest.firstAvailableAtMs).toBe(firstArrivalMs)
        expect(manifest.lastAvailableAtMs).toBe(observedAtMs)
        expect(manifest.coverageStartMs).toBe(firstArrivalMs)
        expect(manifest.coverageEndMs).toBe(observedAtMs)
        expect(manifest.marketSources).toEqual(fixture.manifest.marketSources)
        expect(manifest.deliveryModel).toMatchObject({
          schemaVersion: 'bayn.original-capture-arrivals.v1',
          captureId: epoch.captureId,
          consumerEpoch: captured.status.epoch,
          exportManifestHash: expectedExportManifestHash,
          intervalReceiptHash: expectedIntervalHash,
          finalConsumerSequence: fixture.events.length,
        })
        expect(receipt.contentHash).toBe(receiptSha256)
        expect(receipt.value.schemaVersion).toBe('bayn.original-capture-replay-receipt.v2')
        expect(receipt.value.marketSources).toEqual(fixture.manifest.marketSources)
        expect(receipt.value.coverageStartMs).toBe(firstArrivalMs)
        expect(receipt.value.coverageEndMs).toBe(observedAtMs)
        if (receipt.value.schemaVersion !== 'bayn.original-capture-replay-receipt.v2')
          throw new Error('Expected original-capture-replay-receipt.v2')
        expect(receipt.value.sourceDataSha256).toBe(actualDataSha256)

        // Decode exported zstd NDJSON and pin exact first and last raw arrivals against fixture inputs.
        const decodedLines = zstdDecompressSync(arrivalsBytes).toString('utf8').trimEnd().split('\n')
        expect(decodedLines).toHaveLength(fixture.events.length)
        const firstDecoded = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(HistoricalMarketArrivalSchema),
          strictParseOptions,
        )(decodedLines[0])
        const lastDecoded = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(HistoricalMarketArrivalSchema),
          strictParseOptions,
        )(decodedLines.at(-1))
        if (
          !('schemaVersion' in firstDecoded) ||
          firstDecoded.schemaVersion !== 'bayn.original-market-arrival.v3' ||
          !('schemaVersion' in lastDecoded) ||
          lastDecoded.schemaVersion !== 'bayn.original-market-arrival.v3'
        )
          throw new Error('Expected original-market-arrival.v3 records')
        const expectedFirst = fixture.events[0]
        const expectedLast = fixture.events.at(-1)
        if (expectedFirst === undefined || expectedLast === undefined) throw new Error('Expected non-empty fixture')

        expect(firstDecoded.receipt.consumerSequence).toBe(1)
        expect(firstDecoded.receipt.consumerEpoch).toBe(captured.status.epoch)
        expect(firstDecoded.availableAtMs).toBe(firstArrivalMs)
        expect(firstDecoded.record.topic).toBe(expectedFirst.record.topic)
        expect(firstDecoded.record.partition).toBe(expectedFirst.record.partition)
        expect(firstDecoded.record.offset).toBe(expectedFirst.record.offset)
        expect('value' in firstDecoded.record).toBe(false)
        expect(firstDecoded.rawEncoding).toBe('utf8')
        expect(firstDecoded.rawValue).toBe(expectedFirst.record.value)
        expect(firstDecoded.receipt.rawValueSha256).toBe(sha256(Buffer.from(expectedFirst.record.value)))

        expect(lastDecoded.receipt.consumerSequence).toBe(fixture.events.length)
        expect(lastDecoded.receipt.consumerEpoch).toBe(captured.status.epoch)
        expect(lastDecoded.availableAtMs).toBe(observedAtMs)
        expect(lastDecoded.record.topic).toBe(expectedLast.record.topic)
        expect(lastDecoded.record.partition).toBe(expectedLast.record.partition)
        expect(lastDecoded.record.offset).toBe(expectedLast.record.offset)
        expect('value' in lastDecoded.record).toBe(false)
        expect(lastDecoded.rawEncoding).toBe('utf8')
        expect(lastDecoded.rawValue).toBe(expectedLast.record.value)
        expect(lastDecoded.receipt.rawValueSha256).toBe(sha256(Buffer.from(expectedLast.record.value)))

        // Paired account-bound observation joins cleanly to the exact exported worker epoch and feed.
        const observation = Result.getOrThrow(
          makeJevObservation({
            cycleId: fixture.input.observation.payload.cycleId,
            authorityGenerationHash: fixture.input.observation.payload.authorityGenerationHash,
            protocol: fixture.input.protocol,
            portfolio: fixture.input.portfolio,
            snapshot: capturedSnapshot,
          }),
        )
        expect(observation.payload.portfolio.brokerState.account.accountId).toBe(
          fixture.input.portfolio.brokerState.account.accountId,
        )
        const streamingEvidence = observation.payload.manifest.streaming
        if (streamingEvidence === undefined || !('bootstrap' in streamingEvidence))
          throw new Error('Expected live streaming snapshot evidence')
        expect(streamingEvidence.bootstrap.epoch).toBe(exportManifest.epoch.bootstrap.epoch)
        expect(observation.payload.manifest.feed).toBe('iex')
        expect(observation.payload.manifest.universeId).toBe(fixture.manifest.marketSources[0].universeId)

        // Whole-file replay reproduces the exact live worker cut via advanceToNativeCut.
        const source = yield* openBacktestSource(
          path.join(outputPath, 'arrivals.ndjson.zst'),
          manifest,
          expectedExportManifestHash,
          receipt,
        )
        yield* source.advanceToNativeCut(observedAtMs, {
          bootstrap: captured.cut.bootstrap,
          sequence: captured.cut.projection.sequence,
          positions: captured.cut.positions,
        })
        expect((yield* source.cursor).processedRecords).toBe(fixture.events.length)

        // 5. Fail-closed read-only controls: missing/truncated prefix and overwrite both fail without corrupting receipts.
        const missingPrefixPath = path.join(root, 'missing-prefix')
        const missingPrefix = yield* runNativeArrivalExportCommand([
          '--capture-id',
          epoch.captureId,
          '--through-ordinal',
          String(lastChunk.ordinal + 1),
          '--output',
          missingPrefixPath,
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, exporterConfig), Effect.result)
        expect(Result.isFailure(missingPrefix)).toBe(true)
        expect(yield* fs.exists(path.join(missingPrefixPath, 'source-receipt.json'))).toBe(false)

        const overwrite = yield* runNativeArrivalExportCommand([
          '--capture-id',
          epoch.captureId,
          '--through-ordinal',
          String(lastChunk.ordinal),
          '--output',
          outputPath,
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, exporterConfig), Effect.result)
        expect(Result.isFailure(overwrite)).toBe(true)
        expect(sha256(yield* fs.readFileString(path.join(outputPath, 'source-receipt.json')))).toBe(receiptSha256)
      }).pipe(Effect.scoped),
    )
  }, 20_000)

  test('non-retryable capture write failure isolates bounded IO without disrupting the trading projection loop', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        // Simulate a non-retryable database write refusal after epoch begin.
        yield* sql`CREATE FUNCTION reject_native_arrival_chunk_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'simulated non-retryable capture write refusal' USING ERRCODE = '42501';
          END $$`
        yield* sql`CREATE TRIGGER reject_native_arrival_chunk_for_test
          BEFORE INSERT ON native_arrival_chunks
          FOR EACH ROW EXECUTE FUNCTION reject_native_arrival_chunk_for_test()`

        const { fixture, factory } = makeFixtureTransport()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
        const query = fixture.input.query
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
            groupPrefix: 'bayn-worker-io-isolation',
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
            windows: [
              {
                startAt: new Date(observedAtMs - 60_000).toISOString(),
                until: new Date(observedAtMs + 60_000).toISOString(),
              },
            ],
          },
        )

        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, makePinnedWallClock(observedAtMs - 5, observedAtMs)),
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)

        // Trading projection reads remain healthy despite non-retryable capture write refusal.
        const readReply = yield* waitForPortMessage(channel.port1, 'Read', 1).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'read', id: 1, query } satisfies ProjectionWorkerRequest)
        const read = yield* Fiber.join(readReply)
        expect(read.status.ready).toBe(true)
        expect(read.value.consumerSequence).toBe(fixture.events.length)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(read.value, query))
        expect(snapshot.manifest.universeId).toBe(fixture.manifest.marketSources[0].universeId)

        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 2).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 2 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)
        yield* awaitNoNativeArrivalConnections(sql)
        yield* Fiber.interrupt(worker)

        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 0 }])
        yield* assertZeroTradingTableRows(sql)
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
          windows: [{ startAt: '2099-12-14T12:45:00.000Z', until: '2099-12-14T22:05:00.000Z' }],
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

        const emptyWindowsOptions = projectionWorkerOptions(
          kafka,
          fixture.manifest.marketSources,
          nativeArrivalEpochFixture.build.sourceRevision,
          {
            database: {
              operationTimeoutMs: 500,
              postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
            },
            build: nativeArrivalEpochFixture.build,
            windows: [],
          },
        )
        const emptyWindowsExit = yield* Effect.exit(
          projectionWorkerProgram(emptyWindowsOptions, channel.port2, unexpectedTransport).pipe(Effect.scoped),
        )
        expect(Exit.isFailure(emptyWindowsExit)).toBe(true)
        if (Exit.isFailure(emptyWindowsExit)) {
          const failure = Cause.squash(emptyWindowsExit.cause)
          expect(failure).toBeInstanceOf(KafkaMarketFailure)
          expect(failure).toMatchObject({
            operation: 'bootstrap',
            message: 'Native arrival capture windows must include at least one bounded UTC interval',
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
            windows: [{ startAt: '2099-12-14T12:45:00.000Z', until: '2099-12-14T22:05:00.000Z' }],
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

  test('stalled PostgreSQL chunk lock does not block live worker projection reads and drains cleanly once unblocked', async () => {
    // Keep the test locker's idle-in-transaction timeout above the worker's 5s flushIntervalMs ticker
    // because single-copy v3 fixture records fit below the 512 KiB chunk threshold.
    const locker = makeRuntime(database.url, 15_000)
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { fixture, factory } = makeFixtureTransport()
          const observedAtMs = Date.parse(fixture.input.query.observedAt)
          const query = fixture.input.query
          const locked = yield* Deferred.make<void>()
          const releaseLock = yield* Deferred.make<void>()

          const lockFiber = yield* Effect.promise(() =>
            locker.runPromise(
              Effect.gen(function* () {
                const lockSql = yield* PgClient.PgClient
                yield* lockSql.withTransaction(
                  Effect.gen(function* () {
                    yield* lockSql`LOCK TABLE native_arrival_chunks IN ACCESS EXCLUSIVE MODE`
                    yield* Deferred.succeed(locked, undefined)
                    yield* Deferred.await(releaseLock)
                  }),
                )
              }),
            ),
          ).pipe(Effect.forkChild)
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(releaseLock, undefined).pipe(Effect.andThen(Fiber.await(lockFiber)), Effect.asVoid),
          )
          yield* Deferred.await(locked)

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
              groupPrefix: 'bayn-worker-pg-stall',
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
              windows: [
                {
                  startAt: new Date(observedAtMs - 60_000).toISOString(),
                  until: new Date(observedAtMs + 60_000).toISOString(),
                },
              ],
            },
          )

          const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
          const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
          const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
            Effect.scoped,
            Effect.provideService(Clock.Clock, makePinnedWallClock(observedAtMs - 5, observedAtMs)),
            Effect.forkChild,
          )
          yield* Fiber.join(ready)
          yield* Fiber.join(marketReady)

          // Live worker projection serves complete cuts even while native_arrival_chunks writes are lock-blocked.
          const readReply = yield* waitForPortMessage(channel.port1, 'Read', 1).pipe(Effect.forkChild)
          channel.port1.postMessage({ operation: 'read', id: 1, query } satisfies ProjectionWorkerRequest)
          const read = yield* Fiber.join(readReply)
          expect(read.status.ready).toBe(true)
          expect(read.value.consumerSequence).toBe(fixture.events.length)
          const snapshot = Result.getOrThrow(constructStreamingSnapshot(read.value, query))
          expect(snapshot.manifest.universeId).toBe(fixture.manifest.marketSources[0].universeId)

          // Confirm the worker capture writer is genuinely waiting on the PG table lock while projection served reads.
          yield* Effect.gen(function* () {
            const waiting = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.Number })]))(
              yield* sql`SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database()
                  AND application_name = 'bayn-native-arrival'
                  AND wait_event_type = 'Lock'`,
            )
            if (waiting[0].count === 0) return yield* Effect.fail('Capture writer has not reached PG chunk lock yet')
            // Single-copy v3 fixture records fit below the 512 KiB chunk threshold and flush on the 5s ticker.
          }).pipe(Effect.retry({ times: 280, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

          // Release the transient PG lock before shutdown; the bounded buffer drains and seals the complete prefix.
          yield* Deferred.succeed(releaseLock, undefined)
          yield* Fiber.join(lockFiber)

          const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 2).pipe(Effect.forkChild)
          channel.port1.postMessage({ operation: 'stop', id: 2 } satisfies ProjectionWorkerRequest)
          yield* Fiber.join(stopped)
          yield* awaitNoNativeArrivalConnections(sql)
          yield* Fiber.interrupt(worker)

          const endRows = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([
              Schema.Struct({
                status: Schema.String,
                observed: Schema.Number,
                durable: Schema.Number,
              }),
            ]),
          )(
            yield* sql`SELECT payload->>'status' AS status,
              (payload->>'observedConsumerSequence')::int AS observed,
              (payload->>'durableConsumerSequence')::int AS durable
              FROM native_arrival_ends`,
          )
          expect(endRows[0]).toEqual({
            status: 'STOPPED',
            observed: fixture.events.length,
            durable: fixture.events.length,
          })
          yield* assertZeroTradingTableRows(sql)
        }).pipe(Effect.scoped),
      )
    } finally {
      await locker.dispose()
    }
  }, 20_000)

  test('bounded capture seals its pre-deadline prefix in PostgreSQL, closes its archive connection on expiry, and keeps worker reads advancing on post-expiry deliveries', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = nativeReplayFixture()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
        const query = fixture.input.query
        const prefixCount = fixture.events.length - 1
        const allRecords: readonly KafkaConsumedRecord[] = fixture.events.map((event) => {
          const payload = JSON.parse(event.record.value) as {
            readonly ingestTs?: unknown
            readonly computedAtMs?: unknown
          }
          const timestampMs =
            typeof payload.ingestTs === 'string'
              ? Date.parse(payload.ingestTs)
              : typeof payload.computedAtMs === 'number'
                ? payload.computedAtMs
                : (event.record.timestampMs ?? event.availableAtMs)
          return {
            topic: event.record.topic,
            partition: event.record.partition,
            offset: event.record.offset,
            timestampMs,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(Buffer.from(event.record.value), true, true),
          }
        })
        const starts = fixture.manifest.positions.map(({ topic, partition, startOffset }) => ({
          topic,
          partition,
          offset: startOffset,
        }))
        const prefixEnds = new Map(starts.map((pos) => [`${pos.topic}:${pos.partition}`, { ...pos }]))
        for (const record of allRecords.slice(0, prefixCount)) {
          prefixEnds.set(`${record.topic}:${record.partition}`, {
            topic: record.topic,
            partition: record.partition,
            offset: String(BigInt(record.offset) + 1n),
          })
        }
        const bootstrapEnds = [...prefixEnds.values()]
        const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> = []
        let releasePostExpiry: (() => void) | undefined
        const factory: KafkaProjectionTransportFactory = (
          _config,
          _epoch,
          captureRawIdentity = false,
          captureRawValues = false,
        ) => {
          rawSelections.push({ captureRawIdentity, captureRawValues })
          let closed = false
          let unlocked = false
          let index = 0
          let waiting: ((value: IteratorResult<KafkaConsumedRecord>) => void) | undefined
          const wake = () => {
            if (waiting === undefined) return
            const limit = unlocked ? allRecords.length : prefixCount
            if (index < limit) {
              const resolve = waiting
              waiting = undefined
              const value = allRecords[index++]
              if (value !== undefined) resolve({ done: false, value })
            }
          }
          releasePostExpiry = () => {
            unlocked = true
            wake()
          }
          const stream: KafkaProjectionStream = {
            queuedRecords: () => Math.max(0, (unlocked ? allRecords.length : prefixCount) - index),
            drainedPositions: () => (index >= prefixCount ? bootstrapEnds : undefined),
            [Symbol.asyncIterator]: () => ({
              next: () => {
                const limit = unlocked ? allRecords.length : prefixCount
                if (index < limit) {
                  const value = allRecords[index++]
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
              (timestampMs === -1n ? bootstrapEnds : starts).filter((position) => topics.includes(position.topic)),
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

        const realClock = Clock.Clock.defaultValue()
        const initialMs = observedAtMs - 5
        const untilMs = observedAtMs - 2
        const until = new Date(untilMs).toISOString()
        const deadlineDelayMs = untilMs - initialMs
        let currentMs = initialMs
        const deadlineGate = yield* Deferred.make<void>()
        const controllableClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => currentMs,
          currentTimeMillis: Effect.sync(() => currentMs),
          currentTimeNanosUnsafe: () => BigInt(currentMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(currentMs) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: realClock.monotonicTimeNanos,
          sleep: (duration) =>
            Duration.toMillis(duration) === deadlineDelayMs ? Deferred.await(deadlineGate) : realClock.sleep(duration),
        }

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
            groupPrefix: 'bayn-worker-bounded-deadline',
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
            windows: [{ startAt: new Date(untilMs - 60_000).toISOString(), until }],
          },
        )

        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, controllableClock),
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)
        expect(rawSelections).toEqual([{ captureRawIdentity: true, captureRawValues: true }])

        // Trigger the configured deadline deterministically after the pre-deadline prefix is incorporated.
        currentMs = untilMs
        yield* Deferred.succeed(deadlineGate, undefined)

        // Wait for the configured deadline to seal the pre-deadline prefix in PostgreSQL while worker keeps running.
        const endRow = yield* Effect.gen(function* () {
          const rows = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                capture_id: Schema.String,
                status: Schema.String,
                observed: Schema.Number,
                durable: Schema.Number,
                completed: Schema.Boolean,
                reason: Schema.NullOr(Schema.String),
              }),
            ),
          )(
            yield* sql`SELECT capture_id,
              payload->>'status' AS status,
              (payload->>'observedConsumerSequence')::int AS observed,
              (payload->>'durableConsumerSequence')::int AS durable,
              (payload->'consumerScopeCompleted')::boolean AS completed,
              payload->>'reason' AS reason
              FROM native_arrival_ends`,
          )
          const row = rows[0]
          if (row === undefined) return yield* Effect.fail('Bounded capture has not sealed at deadline yet')
          return row
        }).pipe(Effect.retry({ times: 120, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

        expect(endRow).toMatchObject({
          status: 'STOPPED',
          observed: prefixCount,
          durable: prefixCount,
          completed: true,
          reason: null,
        })
        // Archive connection pool closes immediately on deadline while the worker keeps serving projection reads.
        yield* awaitNoNativeArrivalConnections(sql)

        // Deliver the remaining record AFTER expiry; live worker projection advances while PostgreSQL stays frozen.
        currentMs = observedAtMs
        releasePostExpiry?.()
        const postExpiryRead = yield* Effect.gen(function* () {
          const replyFiber = yield* waitForPortMessage(channel.port1, 'Read', 1).pipe(Effect.forkChild)
          channel.port1.postMessage({ operation: 'read', id: 1, query } satisfies ProjectionWorkerRequest)
          const reply = yield* Fiber.join(replyFiber)
          if (reply.value.consumerSequence < fixture.events.length) {
            return yield* Effect.fail('Post-expiry delivery has not reached live projection yet')
          }
          return reply
        }).pipe(Effect.retry({ times: 40, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

        expect(postExpiryRead.status.ready).toBe(true)
        expect(postExpiryRead.value.consumerSequence).toBe(fixture.events.length)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(postExpiryRead.value, query))
        expect(snapshot.manifest.universeId).toBe(fixture.manifest.marketSources[0].universeId)

        const checked = yield* waitForPortMessage(channel.port1, 'Checked', 2).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'check', id: 2 } satisfies ProjectionWorkerRequest)
        expect((yield* Fiber.join(checked)).status.ready).toBe(true)

        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 3).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 3 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)
        yield* awaitNoNativeArrivalConnections(sql)
        yield* Fiber.interrupt(worker)

        // Verify PostgreSQL retained the exact contiguous pre-deadline prefix with no post-expiry additions.
        const chunkSummary = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ max_seq: Schema.Number, count: Schema.Number })]),
        )(
          yield* sql`SELECT max((header::jsonb->>'lastConsumerSequence')::int) AS max_seq,
            count(*)::int AS count
            FROM native_arrival_chunks WHERE capture_id = ${endRow.capture_id}`,
        )
        expect(chunkSummary[0].max_seq).toBe(prefixCount)
        expect(chunkSummary[0].count).toBeGreaterThanOrEqual(1)
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends`).toEqual([{ count: 1 }])
        yield* assertZeroTradingTableRows(sql)
      }).pipe(Effect.scoped),
    )
  }, 20_000)

  test('already expired worker boot opens zero PostgreSQL capture connections, disables raw-byte capture, and serves live reads', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { fixture, factory } = makeFixtureTransport()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
        const query = fixture.input.query
        const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> = []
        const observingFactory: KafkaProjectionTransportFactory = (
          kafkaConfig,
          epoch,
          captureRawIdentity = false,
          captureRawValues = false,
        ) => {
          rawSelections.push({ captureRawIdentity, captureRawValues })
          return factory(kafkaConfig, epoch, captureRawIdentity, captureRawValues)
        }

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
            groupPrefix: 'bayn-worker-expired-boot',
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
            windows: [
              {
                startAt: new Date(observedAtMs - 60_000).toISOString(),
                until: new Date(observedAtMs - 1_000).toISOString(),
              },
            ],
          },
        )

        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, observingFactory).pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, makePinnedWallClock(observedAtMs - 5, observedAtMs)),
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)

        expect(rawSelections).toEqual([{ captureRawIdentity: false, captureRawValues: false }])
        expect(yield* countNativeArrivalConnections(sql)).toBe(0)

        const readReply = yield* waitForPortMessage(channel.port1, 'Read', 1).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'read', id: 1, query } satisfies ProjectionWorkerRequest)
        const read = yield* Fiber.join(readReply)
        expect(read.status.ready).toBe(true)
        expect(read.value.consumerSequence).toBe(fixture.events.length)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(read.value, query))
        expect(snapshot.manifest.universeId).toBe(fixture.manifest.marketSources[0].universeId)

        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 2).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 2 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)
        yield* Fiber.interrupt(worker)

        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_epochs`).toEqual([{ count: 0 }])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_chunks`).toEqual([{ count: 0 }])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_ends`).toEqual([{ count: 0 }])
        yield* assertZeroTradingTableRows(sql)
      }).pipe(Effect.scoped),
    )
  }, 15_000)

  test('multi-window schedule rotates two independent worker replicas off-session across two windows, closes DB pools between windows, and exports four verifiable original-capture epochs', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const fixture = nativeReplayFixture()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
        const query = fixture.input.query
        const realClock = Clock.Clock.defaultValue()

        // Distinct non-colliding sleep delays, all strictly <= fixture query.observedAt so snapshot cuts stay causal.
        const bootMs = observedAtMs - 5_000
        const w1StartMs = observedAtMs - 4_500 // boot -> w1Start = 500ms
        const w1UntilMs = observedAtMs - 3_800 // w1Start -> w1Until = 700ms
        const w2StartMs = observedAtMs - 2_900 // w1Until -> w2Start = 900ms (overnight/holiday gap)
        const w2UntilMs = observedAtMs - 1_800 // w2Start -> w2Until = 1100ms
        const w1StartDelayMs = w1StartMs - bootMs
        const w1UntilDelayMs = w1UntilMs - w1StartMs
        const w2StartDelayMs = w2StartMs - w1UntilMs
        const w2UntilDelayMs = w2UntilMs - w2StartMs

        let currentMs = bootMs
        const w1StartGate = yield* Deferred.make<void>()
        const w1UntilGate = yield* Deferred.make<void>()
        const w2StartGate = yield* Deferred.make<void>()
        const w2UntilGate = yield* Deferred.make<void>()
        const controllableClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => currentMs,
          currentTimeMillis: Effect.sync(() => currentMs),
          currentTimeNanosUnsafe: () => BigInt(currentMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(currentMs) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: realClock.monotonicTimeNanos,
          sleep: (duration) => {
            const ms = Duration.toMillis(duration)
            if (ms === w1StartDelayMs) return Deferred.await(w1StartGate)
            if (ms === w1UntilDelayMs) return Deferred.await(w1UntilGate)
            if (ms === w2StartDelayMs) return Deferred.await(w2StartGate)
            if (ms === w2UntilDelayMs) return Deferred.await(w2UntilGate)
            return realClock.sleep(duration)
          },
        }

        const makeReplicaHarness = (groupPrefix: string) =>
          Effect.gen(function* () {
            const channel = new MessageChannel()
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                channel.port1.close()
                channel.port2.close()
              }),
            )
            const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> =
              []
            const { factory } = makeFixtureTransport()
            const observingFactory: KafkaProjectionTransportFactory = (
              kafkaConfig,
              epoch,
              captureRawIdentity = false,
              captureRawValues = false,
            ) => {
              rawSelections.push({ captureRawIdentity, captureRawValues })
              return factory(kafkaConfig, epoch, captureRawIdentity, captureRawValues)
            }
            const options = projectionWorkerOptions(
              {
                brokers: ['unused:9092'],
                username: 'unused',
                password: Redacted.make('unused-kafka-secret'),
                groupPrefix,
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
                windows: [
                  { startAt: new Date(w1StartMs).toISOString(), until: new Date(w1UntilMs).toISOString() },
                  { startAt: new Date(w2StartMs).toISOString(), until: new Date(w2UntilMs).toISOString() },
                ],
              },
            )
            const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
            const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
            const worker = yield* projectionWorkerProgram(options, channel.port2, observingFactory).pipe(
              Effect.scoped,
              Effect.provideService(Clock.Clock, controllableClock),
              Effect.forkChild,
            )
            yield* Fiber.join(ready)
            yield* Fiber.join(marketReady)
            return { channel, worker, rawSelections }
          })

        const replicaA = yield* makeReplicaHarness('bayn-worker-replica-a')
        const replicaB = yield* makeReplicaHarness('bayn-worker-replica-b')

        // 1. Off-window boot: zero archive connections, capture off, live projection serves reads on both replicas.
        yield* awaitNoNativeArrivalConnections(sql)
        expect(replicaA.rawSelections).toEqual([{ captureRawIdentity: false, captureRawValues: false }])
        expect(replicaB.rawSelections).toEqual([{ captureRawIdentity: false, captureRawValues: false }])
        expect(yield* sql`SELECT count(*)::int AS count FROM native_arrival_epochs`).toEqual([{ count: 0 }])

        const readReplica = (replica: { readonly channel: MessageChannel }, id: number, expectedEpoch?: string) =>
          Effect.gen(function* () {
            let statusId = id * 1_000
            if (expectedEpoch !== undefined) {
              yield* Effect.gen(function* () {
                const requestId = ++statusId
                const statusFiber = yield* waitForPortMessage(replica.channel.port1, 'Status', requestId).pipe(
                  Effect.forkChild,
                )
                replica.channel.port1.postMessage({
                  operation: 'status',
                  id: requestId,
                } satisfies ProjectionWorkerRequest)
                const statusReply = yield* Fiber.join(statusFiber)
                if (!statusReply.value.ready || statusReply.value.epoch === expectedEpoch) {
                  return yield* Effect.fail('Replica has not finished rotating into new epoch yet')
                }
              }).pipe(Effect.retry({ times: 160, schedule: Schedule.spaced('25 millis') }))
            }
            return yield* Effect.gen(function* () {
              const requestId = ++statusId
              const replyFiber = yield* waitForPortMessage(replica.channel.port1, 'Read', requestId).pipe(
                Effect.forkChild,
              )
              replica.channel.port1.postMessage({
                operation: 'read',
                id: requestId,
                query,
              } satisfies ProjectionWorkerRequest)
              const reply = yield* Fiber.join(replyFiber)
              if (!reply.status.ready || reply.value.consumerSequence < fixture.events.length) {
                return yield* Effect.fail('Replica projection has not caught up yet')
              }
              return reply
            }).pipe(Effect.retry({ times: 100, schedule: Schedule.spaced('25 millis') }))
          }).pipe(Effect.orDie)

        const preReadA = yield* readReplica(replicaA, 1)
        const preReadB = yield* readReplica(replicaB, 1)

        // 2. Window 1 opens: both replicas rotate cleanly off-session and record independent epochs.
        currentMs = w1StartMs
        yield* Deferred.succeed(w1StartGate, undefined)
        const w1ReadA = yield* readReplica(replicaA, 2, preReadA.status.epoch)
        const w1ReadB = yield* readReplica(replicaB, 2, preReadB.status.epoch)
        expect(w1ReadA.status.epoch).not.toBe(preReadA.status.epoch)
        expect(w1ReadB.status.epoch).not.toBe(preReadB.status.epoch)
        expect(w1ReadA.status.epoch).not.toBe(w1ReadB.status.epoch)
        expect(replicaA.rawSelections.at(-1)).toEqual({ captureRawIdentity: true, captureRawValues: true })
        expect(replicaB.rawSelections.at(-1)).toEqual({ captureRawIdentity: true, captureRawValues: true })

        const awaitEndCount = (expected: number) =>
          Effect.gen(function* () {
            const rows = yield* Schema.decodeUnknownEffect(
              Schema.Array(
                Schema.Struct({
                  capture_id: Schema.String,
                  status: Schema.String,
                  observed: Schema.Number,
                  durable: Schema.Number,
                  completed: Schema.Boolean,
                  reason: Schema.NullOr(Schema.String),
                }),
              ),
            )(
              yield* sql`SELECT capture_id,
                payload->>'status' AS status,
                (payload->>'observedConsumerSequence')::int AS observed,
                (payload->>'durableConsumerSequence')::int AS durable,
                (payload->'consumerScopeCompleted')::boolean AS completed,
                payload->>'reason' AS reason
                FROM native_arrival_ends ORDER BY recorded_at, capture_id`,
            )
            if (rows.length < expected) return yield* Effect.fail(`Waiting for ${expected} sealed epochs`)
            return rows
          }).pipe(Effect.retry({ times: 160, schedule: Schedule.spaced('25 millis') }), Effect.orDie)

        // 3. Window 1 closes: both epochs seal STOPPED and both archive pools close to 0 connections during gap.
        currentMs = w1UntilMs
        yield* Deferred.succeed(w1UntilGate, undefined)
        const w1Ends = yield* awaitEndCount(2)
        expect(w1Ends).toHaveLength(2)
        for (const end of w1Ends) {
          expect(end).toMatchObject({
            status: 'STOPPED',
            observed: fixture.events.length,
            durable: fixture.events.length,
            completed: true,
            reason: null,
          })
        }
        yield* awaitNoNativeArrivalConnections(sql)

        // 4. Window 2 opens after overnight/holiday gap: both replicas rotate cleanly into two new epochs.
        currentMs = w2StartMs
        yield* Deferred.succeed(w2StartGate, undefined)
        const w2ReadA = yield* readReplica(replicaA, 3, w1ReadA.status.epoch)
        const w2ReadB = yield* readReplica(replicaB, 3, w1ReadB.status.epoch)
        expect(
          new Set([w1ReadA.status.epoch, w1ReadB.status.epoch, w2ReadA.status.epoch, w2ReadB.status.epoch]).size,
        ).toBe(4)

        // 5. Window 2 closes: all four independent epochs sealed STOPPED and zero archive connections remain.
        currentMs = w2UntilMs
        yield* Deferred.succeed(w2UntilGate, undefined)
        const allEnds = yield* awaitEndCount(4)
        expect(allEnds).toHaveLength(4)
        expect(new Set(allEnds.map((row) => row.capture_id)).size).toBe(4)
        for (const end of allEnds) {
          expect(end).toMatchObject({
            status: 'STOPPED',
            observed: fixture.events.length,
            durable: fixture.events.length,
            completed: true,
            reason: null,
          })
        }
        yield* awaitNoNativeArrivalConnections(sql)

        for (const [id, replica] of [
          [4, replicaA],
          [4, replicaB],
        ] as const) {
          const stopped = yield* waitForPortMessage(replica.channel.port1, 'Stopped', id).pipe(Effect.forkChild)
          replica.channel.port1.postMessage({ operation: 'stop', id } satisfies ProjectionWorkerRequest)
          yield* Fiber.join(stopped)
          yield* Fiber.interrupt(replica.worker)
        }
        yield* awaitNoNativeArrivalConnections(sql)
        yield* assertZeroTradingTableRows(sql)

        // 6. Export all 4 sealed epochs through the real read-only native exporter and replay each via openBacktestSource.
        const exportRoot = yield* fs.makeTempDirectoryScoped()
        const exporterConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
        })
        const cutsByEpoch = new Map([
          [w1ReadA.status.epoch, w1ReadA.value],
          [w1ReadB.status.epoch, w1ReadB.value],
          [w2ReadA.status.epoch, w2ReadA.value],
          [w2ReadB.status.epoch, w2ReadB.value],
        ])
        for (const [index, endRow] of allEnds.entries()) {
          const ordinalRows = yield* Schema.decodeUnknownEffect(
            Schema.Tuple([Schema.Struct({ max_ordinal: Schema.Number })]),
          )(
            yield* sql`SELECT max(ordinal)::int AS max_ordinal FROM native_arrival_chunks WHERE capture_id = ${endRow.capture_id}`,
          )
          const outputPath = path.join(exportRoot, `epoch-${index}`)
          yield* runNativeArrivalExportCommand([
            '--capture-id',
            endRow.capture_id,
            '--through-ordinal',
            String(ordinalRows[0].max_ordinal),
            '--output',
            outputPath,
          ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, exporterConfig))

          const manifest = yield* Effect.fromResult(
            validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(path.join(outputPath, 'source.json')))),
          )
          const exportManifest = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(NativeArrivalExportManifestSchema),
          )(yield* fs.readFileString(path.join(outputPath, 'export-manifest.json')))
          const expectedExportManifestHash = Result.getOrThrow(canonicalHashV1Result(exportManifest))
          const receiptText = yield* fs.readFileString(path.join(outputPath, 'source-receipt.json'))
          const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
          const source = yield* openBacktestSource(
            path.join(outputPath, 'arrivals.ndjson.zst'),
            manifest,
            expectedExportManifestHash,
            receipt,
          )
          const liveCut = cutsByEpoch.get(exportManifest.epoch.bootstrap.epoch)
          if (liveCut === undefined) throw new Error('Expected matching live cut for exported worker epoch')
          yield* source.advanceToNativeCut(Math.max(observedAtMs, manifest.lastAvailableAtMs), {
            bootstrap: liveCut.bootstrap,
            sequence: liveCut.projection.sequence,
            positions: liveCut.positions,
          })
          expect((yield* source.cursor).processedRecords).toBe(fixture.events.length)
        }
      }).pipe(Effect.scoped),
    )
  }, 30_000)

  test('worker fails closed on invalid capture windows or unreachable PostgreSQL during off-window boot without leaking credentials', async () => {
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
          throw new Error('Transport must not start when native arrival capture schedule fails closed')
        }
        const kafka = {
          brokers: ['unused:9092'],
          username: 'unused',
          password: Redacted.make('unused-kafka-secret'),
          groupPrefix: 'bayn-worker-schedule-fail-closed',
          operationTimeoutMs: 500,
          bootstrapTimeoutMs: 1_000,
          timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
        }

        // >24h single window fails closed before opening PostgreSQL or Kafka transport.
        const oversizedExit = yield* Effect.exit(
          projectionWorkerProgram(
            projectionWorkerOptions(
              kafka,
              fixture.manifest.marketSources,
              nativeArrivalEpochFixture.build.sourceRevision,
              {
                database: {
                  operationTimeoutMs: 500,
                  postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
                },
                build: nativeArrivalEpochFixture.build,
                windows: [{ startAt: '2026-12-14T12:45:00.000Z', until: '2027-01-12T22:05:00.000Z' }],
              },
            ),
            channel.port2,
            unexpectedTransport,
          ).pipe(Effect.scoped),
        )
        expect(Exit.isFailure(oversizedExit)).toBe(true)
        expect(transportCalls).toBe(0)

        // Broken PostgreSQL URL fails closed even when booting off-window before the first future window.
        const secretPassword = 'never-leak-off-window-pg-password'
        const offWindowBrokenExit = yield* Effect.exit(
          projectionWorkerProgram(
            projectionWorkerOptions(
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
                windows: [{ startAt: '2099-12-14T12:45:00.000Z', until: '2099-12-14T22:05:00.000Z' }],
              },
            ),
            channel.port2,
            unexpectedTransport,
          ).pipe(Effect.scoped),
        )
        expect(Exit.isFailure(offWindowBrokenExit)).toBe(true)
        if (Exit.isFailure(offWindowBrokenExit)) {
          expect(Cause.pretty(offWindowBrokenExit.cause)).not.toContain(secretPassword)
        }
        expect(transportCalls).toBe(0)
      }).pipe(Effect.scoped),
    )
  }, 15_000)

  test('worker rolling handover with slow native_arrival_chunks append seals STOPPED cleanly within extended finalizer timeout', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* sql`CREATE FUNCTION native_arrival_handover_delay() RETURNS trigger LANGUAGE plpgsql AS $delay$
          BEGIN
            IF NEW.ordinal = 0 THEN
              PERFORM pg_sleep(5.5);
            END IF;
            RETURN NEW;
          END $delay$`
        yield* sql`CREATE TRIGGER native_arrival_handover_delay BEFORE INSERT ON native_arrival_chunks
          FOR EACH ROW EXECUTE FUNCTION native_arrival_handover_delay()`
        const { fixture, factory } = makeFixtureTransport()
        const observedAtMs = Date.parse(fixture.input.query.observedAt)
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
            groupPrefix: 'bayn-worker-slow-handover',
            operationTimeoutMs: 12_000,
            bootstrapTimeoutMs: 15_000,
            timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
          },
          fixture.manifest.marketSources,
          nativeArrivalEpochFixture.build.sourceRevision,
          {
            database: {
              operationTimeoutMs: 12_000,
              postgres: { url: Redacted.make(database.url), tls: false, caPath: '/unused' },
            },
            build: nativeArrivalEpochFixture.build,
            windows: [
              {
                startAt: new Date(observedAtMs - 60_000).toISOString(),
                until: new Date(observedAtMs + 60_000).toISOString(),
              },
            ],
          },
        )
        const ready = yield* waitForPortMessage(channel.port1, 'Ready').pipe(Effect.forkChild)
        const marketReady = yield* waitForMarketReady(channel.port1).pipe(Effect.forkChild)
        const worker = yield* projectionWorkerProgram(options, channel.port2, factory).pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, makePinnedWallClock(observedAtMs - 5, observedAtMs)),
          Effect.forkChild,
        )
        yield* Fiber.join(ready)
        yield* Fiber.join(marketReady)

        // Stop immediately while the 5.5s ordinal=0 insert is in flight (> old hardcoded 5s finalizer timeout).
        const stopped = yield* waitForPortMessage(channel.port1, 'Stopped', 1).pipe(Effect.forkChild)
        channel.port1.postMessage({ operation: 'stop', id: 1 } satisfies ProjectionWorkerRequest)
        yield* Fiber.join(stopped)
        yield* awaitNoNativeArrivalConnections(sql)
        yield* Fiber.interrupt(worker)

        const endRows = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              capture_id: Schema.String,
              status: Schema.String,
              observed: Schema.Number,
              durable: Schema.Number,
              completed: Schema.Boolean,
              reason: Schema.NullOr(Schema.String),
            }),
          ]),
        )(
          yield* sql`SELECT capture_id,
            payload->>'status' AS status,
            (payload->>'observedConsumerSequence')::int AS observed,
            (payload->>'durableConsumerSequence')::int AS durable,
            (payload->'consumerScopeCompleted')::boolean AS completed,
            payload->>'reason' AS reason
            FROM native_arrival_ends`,
        )
        expect(endRows[0]).toMatchObject({
          status: 'STOPPED',
          observed: fixture.events.length,
          durable: fixture.events.length,
          completed: false,
          reason: null,
        })
        const ordinalRows = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ max_ordinal: Schema.Number })]),
        )(
          yield* sql`SELECT max(ordinal)::int AS max_ordinal FROM native_arrival_chunks WHERE capture_id = ${endRows[0].capture_id}`,
        )
        const exportRoot = yield* fs.makeTempDirectoryScoped()
        const outputPath = path.join(exportRoot, 'slow-handover-export')
        yield* runNativeArrivalExportCommand([
          '--capture-id',
          endRows[0].capture_id,
          '--through-ordinal',
          String(ordinalRows[0].max_ordinal),
          '--output',
          outputPath,
        ]).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ BAYN_POSTGRES_URL: database.url, BAYN_POSTGRES_TLS: 'false' }),
          ),
        )
        yield* assertZeroTradingTableRows(sql)
      }).pipe(Effect.scoped),
    )
  }, 30_000)
})
