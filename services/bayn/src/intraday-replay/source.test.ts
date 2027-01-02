import { expect, test } from 'bun:test'
import { constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { Clock, Deferred, Effect, Fiber, FileSystem, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { makeReplayTimeline } from './session'
import { sha256, canonicalHashV1Result } from '../hash'
import {
  retainedReplayFixture as fixture,
  retainReplayArrivals,
  retainedReplayCaptureFixture,
} from '../testing/retained-replay-fixture'
import {
  openBacktestSource,
  prepareBacktestSource,
  ReplaySourceFailure,
  validateBacktestSourceCuts,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from './source'
import { cryptoMarketProfile } from '../jev/markets'
import { backtestSourcePartitions } from './source'
import type { IntradayQuote } from '../market-data/intraday/model'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import {
  advanceHistoricalMarketCursor,
  createHistoricalMarketCursor,
  type HistoricalMarketArrival,
  type HistoricalMarketCursor,
} from '../market-data/streaming/historical'
import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  type ObservedMarketValue,
} from '../market-data/streaming/projection'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { CaptureDisposition, captureKafkaTransport } from '../market-data/streaming/transport-evidence'

const archiveTopology = (positions: ReturnType<typeof fixture>['manifest']['positions']) => ({
  positions: positions.filter((position) => position.startOffset !== position.endOffsetExclusive),
  archiveUnobservedPartitions: positions
    .filter((position) => position.startOffset === position.endOffsetExclusive)
    .map(({ topic, partition }) => ({ topic, partition })),
})

test.each(['tombstone', 'assignment-invalidated'] as const)(
  'original source cannot execute through native consumer termination: %s',
  async (termination) => {
    const data = fixture()
    const consumerEpoch = 'SYNTHETIC-original-terminal-source'
    const captureId = sha256(consumerEpoch)
    let projection = emptyStreamingProjection(consumerEpoch)
    const events = data.events.map((arrival, index) => {
      const before = projection
      projection = incorporateMarketRecord(
        projection,
        arrival.record,
        data.manifest.marketSources[0],
        arrival.availableAtMs,
      )
      const raw = Buffer.from(arrival.record.value)
      const record = arrival.record
      return {
        schemaVersion: 'bayn.original-market-arrival.v2' as const,
        availableAtMs: arrival.availableAtMs,
        record,
        originalTransport: captureKafkaTransport(undefined),
        rawValueBase64: raw.toString('base64'),
        receipt: {
          captureId,
          consumerEpoch,
          sequence: index + 1,
          consumerSequence: index + 1,
          projectionSequence: projection.sequence,
          disposition: kafkaCaptureDisposition(before, projection),
          tombstone: false,
          rawValueSha256: sha256(raw),
          rawByteLength: raw.byteLength,
        },
      }
    })
    const last = events.at(-1)
    if (last === undefined) throw new Error('Missing synthetic source events')
    const terminal = {
      ...last,
      ...(termination === 'tombstone' ? { record: { ...last.record, value: '' }, rawValueBase64: null } : {}),
      receipt: {
        ...last.receipt,
        sequence: events.length + 1,
        consumerSequence: events.length + 1,
        disposition: termination === 'tombstone' ? CaptureDisposition.Rejected : CaptureDisposition.Ignored,
        ...(termination === 'tombstone'
          ? { tombstone: true, rawValueSha256: null, rawByteLength: null }
          : { reason: 'assignment-invalidated' }),
      },
    }
    const program = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      for (const [label, records] of [
        ['valid', events],
        ['terminated', [...events, terminal]],
      ] as const) {
        const bytes = gzipSync(records.map((record) => JSON.stringify(record)).join('\n') + '\n')
        const manifest = {
          ...data.manifest,
          transport: 'original-capture' as const,
          dataSha256: sha256(bytes),
          recordCount: records.length,
          nativeVisiblePartitions: data.manifest.positions.map(({ topic, partition }) => ({ topic, partition })),
          deliveryModel: {
            schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
            description: 'Synthetic native transport termination regression',
            tieBreak: 'availability-receipt-sequence' as const,
            captureId,
            consumerEpoch,
            exportManifestHash: '4'.repeat(64),
            intervalReceiptHash: '5'.repeat(64),
            finalConsumerSequence: records.length,
          },
        }
        const receiptText = JSON.stringify({
          schemaVersion: 'bayn.original-capture-replay-receipt.v2',
          recordedAt: new Date(manifest.coverageEndMs + 1).toISOString(),
          origin: manifest.origin,
          coverageStartMs: manifest.coverageStartMs,
          coverageEndMs: manifest.coverageEndMs,
          marketSources: manifest.marketSources,
          positions: manifest.positions,
          nativeVisiblePartitions: manifest.nativeVisiblePartitions,
          deliveryModel: manifest.deliveryModel,
          sourceDataSha256: manifest.dataSha256,
        })
        const receipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
        const path = `${directory}/${label}.gz`
        yield* fs.writeFile(path, bytes)
        const opened = yield* Effect.result(openBacktestSource(path, manifest, data.input.source.runId, receipt))
        expect(Result.isSuccess(opened)).toBe(label === 'valid')
      }
    })
    await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
  },
)

test('one source inventory and pinned receipt bind both markets without dropped or overlapping universes', () => {
  const data = fixture()
  const equity = data.manifest.marketSources[0]
  const crypto = {
    universeId: cryptoMarketProfile.universeId,
    universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
    symbols: cryptoMarketProfile.universe,
    topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
  }
  const material = { ...data.manifest, marketSources: [equity, crypto] as const }
  const positions = new Map(
    data.manifest.positions.map((position) => [`${position.topic}:${position.partition}`, position]),
  )
  const manifest = {
    ...material,
    positions: backtestSourcePartitions(material).map(
      ({ topic, partition }) =>
        positions.get(`${topic}:${partition}`) ?? { topic, partition, startOffset: '0', endOffsetExclusive: '0' },
    ),
  }
  expect(Result.isSuccess(validateBacktestSourceManifest(manifest))).toBe(true)
  const receipt = retainedReplayCaptureFixture(manifest)
  expect(Result.isSuccess(validateBacktestSourceCuts(manifest, receipt))).toBe(true)
  const filtered = { ...data.manifest, marketSources: [equity] as const }
  expect(Result.isFailure(validateBacktestSourceCuts(filtered, receipt))).toBe(true)
  expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, marketSources: [equity] }))).toBe(true)
  for (const changed of [
    { ...crypto, universeId: equity.universeId },
    { ...crypto, symbols: [equity.symbols[0]] },
    { ...crypto, topics: { ...crypto.topics, features: equity.topics.features } },
  ])
    expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, marketSources: [equity, changed] }))).toBe(
      true,
    )
  expect(
    Result.isFailure(validateBacktestSourceManifest({ ...manifest, schemaVersion: 'bayn.backtest-source.v1' })),
  ).toBe(true)
})

test('archive reconstruction cannot masquerade as a directly captured Kafka stream or prove live availability', () => {
  const data = fixture()
  const manifest = { ...data.manifest, transport: 'archive-reconstruction' as const }
  const { capturedAt, ...cut } = data.capture.value as Extract<
    typeof data.capture.value,
    { schemaVersion: 'bayn.replay-source-capture.v2' }
  >
  const receipt = {
    ...cut,
    schemaVersion: 'bayn.archive-reconstruction-receipt.v2',
    recordedAt: capturedAt,
    origin: manifest.origin,
    queryHashes: ['1'.repeat(64)],
    archiveResponseHashes: ['2'.repeat(64)],
    sourceDataSha256: manifest.dataSha256,
    normalization: 'bayn.archive-envelope-reconstruction.v1',
    originalStreamAvailability: 'NOT_OBSERVED',
    completeness: 'RETAINED_ROWS_ONLY',
    emptyPartitions: 'NO_RETAINED_RECORDS_NOT_PROOF_OF_EMPTY_LOG',
  }
  const text = JSON.stringify(receipt)
  const verified = Result.getOrThrow(validateBacktestSourceReceipt(text, sha256(text)))
  expect(Result.isSuccess(validateBacktestSourceCuts(manifest, verified))).toBe(true)
  expect(Result.isFailure(validateBacktestSourceCuts({ ...manifest, transport: 'captured-kafka' }, verified))).toBe(
    true,
  )
  expect(Result.isFailure(validateBacktestSourceCuts({ ...manifest, dataSha256: '3'.repeat(64) }, verified))).toBe(true)
  const claimedLive = JSON.stringify({ ...receipt, originalStreamAvailability: 'OBSERVED' })
  expect(Result.isFailure(validateBacktestSourceReceipt(claimedLive, sha256(claimedLive)))).toBe(true)
})

test('archive reconstruction rejects invented empty cuts while captured empty cuts remain valid', () => {
  const data = fixture()
  const positions = data.manifest.positions.map((position, index) =>
    index === 0 ? { ...position, endOffsetExclusive: position.startOffset } : position,
  )
  expect(Result.isSuccess(validateBacktestSourceManifest({ ...data.manifest, positions }))).toBe(true)
  expect(
    Result.isFailure(
      validateBacktestSourceManifest({ ...data.manifest, positions, transport: 'archive-reconstruction' }),
    ),
  ).toBe(true)
})

test('archive reconstruction accounts for partitions without retained rows without inventing empty log offsets', () => {
  const data = fixture()
  const missing = data.manifest.positions[0]
  if (missing === undefined) throw new Error('Fixture partition missing')
  const partition = { topic: missing.topic, partition: missing.partition }
  const manifest = {
    ...data.manifest,
    transport: 'archive-reconstruction' as const,
    ...archiveTopology(data.manifest.positions.slice(1)),
    archiveUnobservedPartitions: [
      partition,
      ...archiveTopology(data.manifest.positions.slice(1)).archiveUnobservedPartitions,
    ],
  }
  expect(Result.isSuccess(validateBacktestSourceManifest(manifest))).toBe(true)
  expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, archiveUnobservedPartitions: [] }))).toBe(true)
  expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, positions: data.manifest.positions }))).toBe(
    true,
  )
  expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, transport: 'captured-kafka' }))).toBe(true)
  expect(
    Result.isFailure(
      validateBacktestSourceManifest({ ...manifest, archiveUnobservedPartitions: [partition, partition] }),
    ),
  ).toBe(true)
})

for (const { name, rolling, technical } of [
  { name: 'original features', rolling: false, technical: false },
  { name: 'regenerated rolling only', rolling: true, technical: false },
  { name: 'regenerated technical only', rolling: false, technical: true },
  { name: 'both regenerated feature families', rolling: true, technical: true },
])
  test(`captured source binds separate rolling and technical partition counts: ${name}`, () => {
    const { regeneratedFeaturesRecordedAtMs: _recordedAt, ...base } = fixture().manifest
    const topics = { ...base.marketSources[0].topics, technicalFeatures: 'torghut.technical-features.v1' }
    const expectedCounts = [
      [topics.bars, 3],
      [topics.quotes, 13],
      [topics.trades, 3],
      [topics.features, rolling ? 1 : 3],
      [topics.technicalFeatures, technical ? 1 : 3],
    ] as const
    const manifest = {
      ...base,
      transport: 'captured-kafka' as const,
      marketSources: [{ ...base.marketSources[0], topics }] as const,
      ...(rolling ? { regeneratedFeaturesRecordedAtMs: base.lastAvailableAtMs } : {}),
      ...(technical ? { regeneratedTechnicalFeaturesRecordedAtMs: base.lastAvailableAtMs } : {}),
      positions: expectedCounts
        .flatMap(([topic, count]) =>
          Array.from({ length: count }, (_, partition) => ({
            topic,
            partition,
            startOffset: '0',
            endOffsetExclusive: '1',
          })),
        )
        .toSorted((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition),
    }
    expect(Result.getOrThrow(validateBacktestSourceManifest(manifest))).toEqual(manifest)
  })

test('retained source preflights its bytes and advances only available records across the whole file', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(data.body))
      const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
      expect(source.source.sourceManifestHash).toBe(Result.getOrThrow(canonicalHashV1Result(data.manifest)))
      yield* source.advanceTo(data.manifest.firstAvailableAtMs - 1, (work) => work)
      expect((yield* source.cursor).processedRecords).toBe(0)
      yield* source.advanceTo(data.manifest.lastAvailableAtMs, (work) => work)
      expect((yield* source.cursor).processedRecords).toBe(data.events.length)
      expect((yield* source.cursor).projection.sequence).toBe(data.input.cursor.projection.sequence)
      yield* source.advanceTo(data.manifest.lastAvailableAtMs + 1000, (work) => work)
      yield* source.finish
      expect((yield* Effect.exit(source.advanceTo(data.manifest.firstAvailableAtMs, (work) => work)))._tag).toBe(
        'Failure',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('the retained source delivers each accepted quote to one scoped broker in availability order', async () => {
  const data = fixture()
  const quotes: { at: number; offset: string; topic: string }[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(data.body))
      const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
      yield* Effect.scoped(source.observeBroker(() => Effect.void))
      yield* source.observeBroker((at, quote) =>
        Effect.sync(() => {
          if (quote !== null) {
            expect(quote.availableAtMs).toBe(at)
            quotes.push({ at, offset: quote.value.sourceOffset, topic: quote.value.sourceTopic })
          }
        }),
      )
      expect((yield* Effect.exit(source.observeBroker(() => Effect.void)))._tag).toBe('Failure')
      yield* source.advanceTo(data.manifest.lastAvailableAtMs, (work) => work)
      expect(quotes).toEqual(
        data.events
          .filter((event) => event.record.topic === data.manifest.marketSources[0].topics.quotes)
          .map((event) => ({ at: event.availableAtMs, offset: event.record.offset, topic: event.record.topic })),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('source clock exclusion covers reads and causal arrivals while empty polls still advance broker deadlines', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(data.body))
      const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
      let paused = false
      let reads = 0
      const readSource = <E>(work: Effect.Effect<void, E>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            expect(paused).toBe(false)
            paused = true
            reads++
          }),
          () => work,
          () =>
            Effect.sync(() => {
              paused = false
            }),
        )
      const quotes: number[] = []
      const deadlines: number[] = []
      yield* source.observeBroker((atMs, quote) =>
        Effect.sync(() => {
          if (quote === null) {
            // Source records also advance the broker; only the final clock-only tick is outside the read.
            if (!paused) deadlines.push(atMs)
          } else {
            expect(paused).toBe(true)
            expect(quote.availableAtMs).toBe(atMs)
            quotes.push(atMs)
          }
        }),
      )
      for (const offset of [-3, -2, -1]) yield* source.advanceTo(data.manifest.firstAvailableAtMs + offset, readSource)
      expect(reads).toBe(1)
      expect((yield* source.cursor).processedRecords).toBe(0)
      expect(deadlines).toEqual([-3, -2, -1].map((offset) => data.manifest.firstAvailableAtMs + offset))
      yield* source.advanceTo(data.manifest.firstAvailableAtMs, readSource)
      expect(reads).toBe(2)
      expect((yield* source.cursor).processedRecords).toBeGreaterThan(0)
      yield* source.advanceTo(data.manifest.lastAvailableAtMs, readSource)
      const completedReads = reads
      for (const offset of [0, 1, 2]) yield* source.advanceTo(data.manifest.lastAvailableAtMs + offset, readSource)
      expect(reads).toBe(completedReads)
      expect((yield* source.cursor).processedRecords).toBe(data.events.length)
      expect(deadlines.at(-1)).toBe(data.manifest.lastAvailableAtMs + 2)
      expect(quotes).toEqual(
        data.events
          .filter((event) => event.record.topic === data.manifest.marketSources[0].topics.quotes)
          .map((event) => event.availableAtMs),
      )
      yield* source.finish
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test.each(['failure', 'defect', 'interruption'] as const)(
  'a source clock %s prevents reuse of a partially advanced replay',
  async (kind) => {
    const data = fixture()
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* fs.makeTempFileScoped()
        yield* fs.writeFile(path, gzipSync(data.body))
        const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
        const entered = yield* Deferred.make<void>()
        const advance = source.advanceTo(data.manifest.lastAvailableAtMs, (work) =>
          work.pipe(
            Effect.andThen(Deferred.succeed(entered, undefined)),
            Effect.andThen(
              kind === 'failure'
                ? Effect.fail(new ReplaySourceFailure({ message: 'synthetic source clock failure' }))
                : kind === 'defect'
                  ? Effect.die(new Error('synthetic source clock defect'))
                  : Effect.never,
            ),
          ),
        )
        if (kind === 'interruption') {
          const pending = yield* advance.pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(pending)
        } else expect((yield* Effect.exit(advance))._tag).toBe('Failure')
        const failed = yield* source.cursor
        expect(failed.processedRecords).toBe(data.events.length)
        expect((yield* Effect.exit(source.advanceTo(data.manifest.lastAvailableAtMs + 1, (work) => work)))._tag).toBe(
          'Failure',
        )
        expect(yield* source.cursor).toEqual(failed)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  },
)

test.each(['failure', 'defect', 'interruption'] as const)(
  'a broker %s prevents further source advancement',
  async (kind) => {
    const data = fixture()
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* fs.makeTempFileScoped()
        yield* fs.writeFile(path, gzipSync(data.body))
        const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
        const entered = yield* Deferred.make<void>()
        yield* source.observeBroker(() =>
          kind === 'failure'
            ? Effect.fail(new ReplaySourceFailure({ message: 'synthetic settlement failure' }))
            : kind === 'defect'
              ? Effect.die(new Error('synthetic settlement defect'))
              : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        )
        if (kind === 'interruption') {
          const pending = yield* source
            .advanceTo(data.manifest.lastAvailableAtMs, (work) => work)
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(pending)
        } else
          expect((yield* Effect.exit(source.advanceTo(data.manifest.lastAvailableAtMs, (work) => work)))._tag).toBe(
            'Failure',
          )
        const failed = yield* source.cursor
        expect((yield* Effect.exit(source.advanceTo(data.manifest.lastAvailableAtMs + 1, (work) => work)))._tag).toBe(
          'Failure',
        )
        expect(yield* source.cursor).toEqual(failed)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )
  },
)

test('a delayed source tail is consumed after trading stops without advancing execution or database time', async () => {
  const data = fixture()
  const closeMs = data.manifest.lastAvailableAtMs - 35
  const sqlTimes: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(data.body))
      const source = yield* openBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
      yield* TestClock.setTime(closeMs - 1)
      const brokerTimes: number[] = []
      yield* source.observeBroker((at) =>
        Effect.sync(() => {
          brokerTimes.push(at)
        }),
      )
      const { advanceTo: advance } = yield* makeReplayTimeline(
        { advanceTo: (atMs) => source.advanceTo(atMs, (work) => work) },
        {
          advanceTo: (at) =>
            Effect.sync(() => {
              sqlTimes.push(at)
            }),
        },
        closeMs + 1,
      )
      yield* advance(closeMs + 1)
      expect((yield* source.cursor).processedRecords).toBeLessThan(data.events.length)
      const beforeTail = [...sqlTimes]
      const brokerBeforeTail = [...brokerTimes]
      yield* source.finish
      expect((yield* source.cursor).processedRecords).toBe(data.events.length)
      expect(yield* Clock.currentTimeMillis).toBe(closeMs + 1)
      expect(sqlTimes).toEqual(beforeTail)
      expect(brokerTimes).toEqual(brokerBeforeTail)
      expect((yield* Effect.exit(advance(data.manifest.lastAvailableAtMs)))._tag).toBe('Failure')
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.provide(NodeServices.layer)),
  )
})

test('retained source rejects changed bytes, count, bounds, ordering and duplicate offsets before execution', async () => {
  const data = fixture()
  const reversed =
    [...data.events]
      .reverse()
      .map((event) => JSON.stringify(event))
      .join('\n') + '\n'
  const duplicate = data.body + JSON.stringify(data.events.at(-1)) + '\n'
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      const cases = [
        { body: data.body + ' ', manifest: data.manifest },
        { body: data.body, manifest: { ...data.manifest, recordCount: data.manifest.recordCount + 1 } },
        { body: data.body, manifest: { ...data.manifest, firstAvailableAtMs: data.manifest.firstAvailableAtMs - 1 } },
        { body: data.body, manifest: { ...data.manifest, lastAvailableAtMs: data.manifest.lastAvailableAtMs + 1 } },
        { body: data.body, manifest: { ...data.manifest, positions: [] } },
        {
          body: data.body,
          manifest: { ...data.manifest, regeneratedTechnicalFeaturesRecordedAtMs: data.manifest.lastAvailableAtMs },
        },
        { body: data.body, manifest: { ...data.manifest, positions: [...data.manifest.positions].reverse() } },
        { body: reversed, manifest: { ...data.manifest, dataSha256: sha256(gzipSync(reversed)) } },
        {
          body: duplicate,
          manifest: {
            ...data.manifest,
            dataSha256: sha256(gzipSync(duplicate)),
            recordCount: data.manifest.recordCount + 1,
          },
        },
      ]
      for (const input of cases) {
        yield* fs.writeFile(path, gzipSync(input.body))
        expect(
          (yield* Effect.exit(
            Effect.scoped(openBacktestSource(path, input.manifest, data.input.source.runId, data.capture)),
          ))._tag,
        ).toBe('Failure')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('archive reconstruction admits bound retained-coordinate gaps without weakening captured-stream completeness', async () => {
  const data = fixture()
  const bound = data.manifest.positions.find(
    (value) => BigInt(value.endOffsetExclusive) - BigInt(value.startOffset) > 2n,
  )
  if (bound === undefined) throw new Error('Expected a multi-record fixture partition')
  const missingOffset = String(BigInt(bound.startOffset) + 1n)
  const events = data.events.filter(
    ({ record }) =>
      record.topic !== bound.topic || record.partition !== bound.partition || record.offset !== missingOffset,
  )
  const body = gzipSync(events.map((event) => JSON.stringify(event)).join('\n') + '\n')
  const manifest = {
    ...data.manifest,
    transport: 'archive-reconstruction' as const,
    ...archiveTopology(data.manifest.positions),
    recordCount: events.length,
    dataSha256: sha256(body),
  }
  const text = JSON.stringify({
    ...data.capture.value,
    schemaVersion: 'bayn.archive-reconstruction-receipt.v2',
    capturedAt: undefined,
    recordedAt: '2026-09-10T00:00:00.000Z',
    origin: manifest.origin,
    queryHashes: ['1'.repeat(64)],
    archiveResponseHashes: ['2'.repeat(64)],
    sourceDataSha256: manifest.dataSha256,
    positions: manifest.positions,
    archiveUnobservedPartitions: manifest.archiveUnobservedPartitions,
    normalization: 'bayn.archive-envelope-reconstruction.v1',
    originalStreamAvailability: 'NOT_OBSERVED',
    completeness: 'RETAINED_ROWS_ONLY',
    emptyPartitions: 'NO_RETAINED_RECORDS_NOT_PROOF_OF_EMPTY_LOG',
  })
  const capture = Result.getOrThrow(validateBacktestSourceReceipt(text, sha256(text)))
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, body)
      const source = yield* openBacktestSource(path, manifest, data.input.source.runId, capture)
      yield* source.finish
      expect((yield* source.cursor).processedRecords).toBe(events.length)
      expect(
        (yield* Effect.exit(
          openBacktestSource(path, { ...manifest, transport: 'captured-kafka' }, data.input.source.runId, data.capture),
        ))._tag,
      ).toBe('Failure')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('preflight rejects omitted partition endpoints and interior records even when the file hash and count match', async () => {
  const data = fixture()
  const partition = data.manifest.positions[0]
  if (partition === undefined) throw new Error('Fixture requires partition cuts')
  const matching = data.events.filter(
    ({ record }) => record.topic === partition.topic && record.partition === partition.partition,
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      for (const omitted of [matching[0], matching[1], matching.at(-1)]) {
        const events = data.events.filter((event) => event !== omitted)
        const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
        yield* fs.writeFile(path, gzipSync(body))
        const manifest = {
          ...data.manifest,
          dataSha256: sha256(gzipSync(body)),
          recordCount: events.length,
          firstAvailableAtMs: events[0]?.availableAtMs,
          lastAvailableAtMs: events.at(-1)?.availableAtMs,
        }
        expect(
          (yield* Effect.exit(Effect.scoped(openBacktestSource(path, manifest, data.input.source.runId, data.capture))))
            ._tag,
        ).toBe('Failure')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('execution consumes the validated snapshot after the original file is changed or replaced', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(data.body))
      const tape = yield* prepareBacktestSource(path, data.manifest, data.input.source.runId, data.capture)
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const source = yield* tape.open
          expect((yield* Effect.exit(tape.open))._tag).toBe('Failure')
          yield* fs.writeFileString(path, 'changed in place\n')
          yield* fs.remove(path)
          yield* fs.writeFileString(path, 'replacement file\n')
          yield* source.finish
          return yield* source.cursor
        }),
      )
      expect(first.processedRecords).toBe(data.events.length)
      expect(first.projection.sequence).toBe(data.input.cursor.projection.sequence)
      const closed = yield* Effect.scoped(tape.open)
      const replay = yield* tape.open
      expect((yield* Effect.exit(closed.finish))._tag).toBe('Failure')
      expect((yield* replay.cursor).processedRecords).toBe(0)
      yield* replay.finish
      expect(yield* replay.cursor).toEqual(first)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('an entire omitted partition cannot redefine completeness by changing the file and manifest together', async () => {
  const data = fixture()
  const omitted = data.events[0]?.record
  if (omitted === undefined) throw new Error('fixture must have source records')
  const events = data.events.filter(
    ({ record }) => record.topic !== omitted.topic || record.partition !== omitted.partition,
  )
  const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  const manifest = {
    ...data.manifest,
    dataSha256: sha256(gzipSync(body)),
    recordCount: events.length,
    firstAvailableAtMs: events[0]?.availableAtMs,
    lastAvailableAtMs: events.at(-1)?.availableAtMs,
    positions: data.manifest.positions.filter(
      (position) => position.topic !== omitted.topic || position.partition !== omitted.partition,
    ),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(body))
      const outcome = yield* Effect.exit(openBacktestSource(path, manifest, data.input.source.runId, data.capture))
      expect(outcome._tag).toBe('Failure')
      expect(JSON.stringify(outcome)).toContain('every partition in the declared source topology')
      expect(
        data.manifest.positions.filter((position) => position.topic === data.manifest.marketSources[0].topics.quotes),
      ).toHaveLength(13)
      expect(data.manifest.positions.some((position) => position.startOffset === position.endOffsetExclusive)).toBe(
        true,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('one partition cannot redefine its captured prefix or suffix while other arrivals preserve global coverage', async () => {
  const data = fixture()
  const bound = data.manifest.positions.find(
    (position) => BigInt(position.endOffsetExclusive) - BigInt(position.startOffset) > 2n,
  )
  if (bound === undefined) throw new Error('fixture requires a populated source cut')
  const matching = data.events.filter(
    ({ record }) => record.topic === bound.topic && record.partition === bound.partition,
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      for (const side of ['prefix', 'suffix'] as const) {
        const omitted = side === 'prefix' ? matching[0] : matching.at(-1)
        const events = data.events.filter((event) => event !== omitted)
        const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
        const manifest = {
          ...data.manifest,
          dataSha256: sha256(gzipSync(body)),
          recordCount: events.length,
          firstAvailableAtMs: events[0]?.availableAtMs,
          lastAvailableAtMs: events.at(-1)?.availableAtMs,
          positions: data.manifest.positions.map((position) =>
            position !== bound
              ? position
              : {
                  ...position,
                  ...(side === 'prefix'
                    ? { startOffset: String(BigInt(position.startOffset) + 1n) }
                    : { endOffsetExclusive: String(BigInt(position.endOffsetExclusive) - 1n) }),
                },
          ),
        }
        yield* fs.writeFile(path, gzipSync(body))
        const outcome = yield* Effect.exit(openBacktestSource(path, manifest, data.input.source.runId, data.capture))
        expect(outcome._tag).toBe('Failure')
        expect(JSON.stringify(outcome)).toContain('independently pinned receipt')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('capture receipt replacement fails against the separately pinned hash', () => {
  const data = fixture()
  const original = JSON.stringify(data.capture.value)
  const pinnedHash = sha256(original)
  expect(Result.isSuccess(validateBacktestSourceReceipt(original, pinnedHash))).toBe(true)
  const changed = JSON.stringify({ ...data.capture.value, positions: data.capture.value.positions.slice(1) })
  const result = validateBacktestSourceReceipt(changed, pinnedHash)
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(String(result.failure)).toContain('independently pinned capture hash')
})

test('historical REST receipts bind lot sizes only for acquired symbols and legacy dates', () => {
  const { manifest } = fixture()
  const symbols = manifest.marketSources.flatMap((source) => source.symbols)
  const acquiredSymbols = symbols.slice(0, 1)
  const [symbol] = acquiredSymbols
  if (symbol === undefined) throw new Error('Missing acquired symbol')
  const receipt = {
    schemaVersion: 'bayn.alpaca-rest-replay-receipt.v4',
    normalization: 'bayn.alpaca-rest-arrivals.v3',
    recordedAt: '2026-09-12T00:00:00.000Z',
    origin: manifest.origin,
    datasetId: '1'.repeat(64),
    rawChunkHashes: ['2'.repeat(64)],
    featureReceiptHash: '3'.repeat(64),
    sourceDataSha256: manifest.dataSha256,
    acquiredSymbols,
    unacquiredSymbols: symbols.slice(1),
    coordinates: 'virtual-topic-partition-zero-offset-order',
    originalStreamAvailability: 'NOT_OBSERVED',
    coverageStartMs: Date.parse('2023-12-01T14:30:00Z'),
    coverageEndMs: Date.parse('2023-12-01T21:00:00Z'),
    marketSources: manifest.marketSources,
    positions: manifest.positions,
  }
  const read = (value: unknown, pinnedHash?: string) => {
    const text = JSON.stringify(value)
    return validateBacktestSourceReceipt(text, pinnedHash ?? sha256(text))
  }
  const withLots = { ...receipt, legacyQuoteLotSizes: { [symbol]: 100 } }
  const verified = Result.getOrThrow(read(withLots))
  expect(Result.isFailure(read(receipt))).toBe(true)
  expect(Result.isFailure(read({ ...withLots, legacyQuoteLotSizes: { [symbol]: 100, ZZZZ: 10 } }))).toBe(true)
  expect(Result.isFailure(read({ ...withLots, legacyQuoteLotSizes: { [symbol]: 101 } }))).toBe(true)
  expect(Result.isFailure(read({ ...withLots, legacyQuoteLotSizes: { [symbol]: 10 } }, verified.contentHash))).toBe(
    true,
  )
  expect(Result.isFailure(read({ ...receipt, schemaVersion: 'bayn.alpaca-rest-replay-receipt.v3' }))).toBe(true)
  const newDates = {
    coverageStartMs: Date.parse('2025-11-03T14:30:00Z'),
    coverageEndMs: Date.parse('2025-11-03T21:00:00Z'),
  }
  expect(Result.isSuccess(read({ ...receipt, ...newDates }))).toBe(true)
  expect(Result.isFailure(read({ ...withLots, ...newDates }))).toBe(true)
})

test('native crypto source shares three raw channels with one three-partition topic and separate features', () => {
  const data = fixture()
  const native = {
    ...data.manifest,
    marketSources: [
      {
        universeId: cryptoMarketProfile.universeId,
        universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
        symbols: cryptoMarketProfile.universe,
        topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
      },
    ] as const,
  }
  const topology = backtestSourcePartitions(native)
  expect(topology).toHaveLength(6)
  expect(new Set(topology.map((p) => `${p.topic}:${p.partition}`)).size).toBe(6)
  expect(topology.filter((p) => p.topic === cryptoMarketProfile.sourceTopics.quotes).map((p) => p.partition)).toEqual([
    0, 1, 2,
  ])
  const manifest = { ...native, positions: topology.map((p) => ({ ...p, startOffset: '0', endOffsetExclusive: '0' })) }
  expect(Result.isSuccess(validateBacktestSourceManifest(manifest))).toBe(true)
  for (const universe of [
    { ...manifest.marketSources[0], universeSymbolHash: 'f'.repeat(64) },
    {
      ...manifest.marketSources[0],
      topics: { ...manifest.marketSources[0].topics, features: manifest.marketSources[0].topics.bars },
    },
    { ...manifest.marketSources[0], topics: { ...manifest.marketSources[0].topics, bars: 'unreviewed.raw' } },
  ])
    expect(Result.isFailure(validateBacktestSourceManifest({ ...manifest, marketSources: [universe] as const }))).toBe(
      true,
    )
})

test('broker observer matches projection diff across current, superseded, rejected, ignored, and non-quote arrivals', async () => {
  const base = fixture()
  const equitySymbols = ['AAPL', 'MSFT'] as const
  const equitySource = {
    universeId: 'synthetic-equity-broker-dispatch',
    universeSymbolHash: sha256(equitySymbols.join(',')),
    symbols: equitySymbols,
    topics: base.manifest.marketSources[0].topics,
  }
  const cryptoSource = {
    universeId: cryptoMarketProfile.universeId,
    universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
    symbols: cryptoMarketProfile.universe,
    topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
  }
  const marketSources = [equitySource, cryptoSource] as const
  const quoteTopics = new Set(marketSources.map((source) => source.topics.quotes))
  const t0 = Date.parse('2026-09-04T14:35:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const equity = (
    availableAtMs: number,
    channel: 'bars' | 'quotes' | 'trades',
    partition: number,
    offset: string,
    symbol: string,
    eventMs: number,
    payload: Record<string, unknown>,
    marketSession: 'regular' | 'pre' = 'regular',
  ): HistoricalMarketArrival => ({
    availableAtMs,
    record: {
      topic: equitySource.topics[channel],
      partition,
      offset,
      value: JSON.stringify({
        version: 2,
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession,
        symbol,
        eventTs: iso(eventMs),
        ingestTs: iso(availableAtMs),
        channel,
        isFinal: true,
        payload: { t: iso(eventMs), ...payload },
      }),
    },
  })
  const crypto = (
    availableAtMs: number,
    channel: 'quotes' | 'trades',
    offset: string,
    seq: number,
    eventMs: number,
    payload: Record<string, unknown>,
  ): HistoricalMarketArrival => ({
    availableAtMs,
    record: {
      topic: cryptoSource.topics.quotes,
      partition: 0,
      offset,
      value: JSON.stringify({
        version: 2,
        provider: 'alpaca',
        feed: 'us',
        delayClass: 'real_time_crypto',
        marketSession: 'continuous',
        symbol: 'BTC/USD',
        seq,
        eventTs: iso(eventMs),
        ingestTs: iso(availableAtMs),
        channel,
        isFinal: true,
        payload: { T: channel === 'quotes' ? 'q' : 't', S: 'BTC/USD', t: iso(eventMs), ...payload },
      }),
    },
  })

  const arrivals: readonly HistoricalMarketArrival[] = [
    equity(t0 + 100, 'bars', 0, '0', 'AAPL', t0 - 60_000, {
      o: 100,
      h: 101,
      l: 99,
      c: 100.5,
      v: 500,
      vw: 100.2,
      n: 10,
    }),
    equity(t0 + 1000, 'quotes', 1, '0', 'AAPL', t0 + 1000, { bp: 100, ap: 101, bs: 100, as: 100 }),
    equity(t0 + 1100, 'quotes', 2, '0', 'MSFT', t0 + 1100, { bp: 200, ap: 201, bs: 100, as: 100 }),
    equity(t0 + 1200, 'quotes', 1, '1', 'AAPL', t0 + 500, { bp: 99, ap: 100, bs: 100, as: 100 }),
    equity(t0 + 2000, 'quotes', 2, '1', 'AAPL', t0 + 2000, { bp: 101, ap: 102, bs: 100, as: 100 }),
    equity(t0 + 2100, 'quotes', 1, '2', 'AAPL', t0 + 2000, { bp: 100.5, ap: 101.5, bs: 100, as: 100 }),
    equity(t0 + 2200, 'quotes', 2, '2', 'AAPL', t0 + 2000, { bp: 101.2, ap: 102.2, bs: 100, as: 100 }),
    equity(t0 + 3000, 'quotes', 2, '3', 'AAPL', t0 + 3000, { bp: 105, ap: 100, bs: 100, as: 100 }),
    equity(t0 + 3100, 'quotes', 2, '4', 'MSFT', t0 + 3100, { bp: 200.5, ap: 201.5, bs: 100, as: 100 }, 'pre'),
    equity(t0 + 3200, 'trades', 0, '0', 'AAPL', t0 + 3200, { p: 100.25, s: 10 }),
    crypto(t0 + 4000, 'trades', '0', 1, t0 + 4000, { p: 65_000, s: 0.5 }),
    crypto(t0 + 4500, 'quotes', '1', 2, t0 + 4500, { bp: 65_010, ap: 65_011, bs: 1, as: 1 }),
    crypto(t0 + 5000, 'quotes', '2', 3, t0 + 4400, { bp: 64_900, ap: 64_901, bs: 1, as: 1 }),
  ]

  const retained = retainReplayArrivals(arrivals, marketSources, base.manifest.deliveryModel)
  const runId = 'c'.repeat(64)
  let referenceCursor: HistoricalMarketCursor = Result.getOrThrow(createHistoricalMarketCursor(runId, marketSources))
  const reference: Array<{ readonly atMs: number; readonly quote: ObservedMarketValue<IntradayQuote> | null }> = []
  for (const arrival of retained.events) {
    const previous = referenceCursor.projection
    referenceCursor = Result.getOrThrow(advanceHistoricalMarketCursor(referenceCursor, arrival))
    const changed = quoteTopics.has(arrival.record.topic)
      ? ([...referenceCursor.projection.quotes.values()].find(
          (entry) => previous.quotes.get(entry.value.symbol) !== entry,
        ) ?? null)
      : null
    reference.push({ atMs: arrival.availableAtMs, quote: changed })
  }
  reference.push({ atMs: retained.manifest.lastAvailableAtMs, quote: null })

  const observed: Array<{ readonly atMs: number; readonly quote: ObservedMarketValue<IntradayQuote> | null }> = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, gzipSync(retained.body))
      const source = yield* openBacktestSource(path, retained.manifest, runId, retained.capture)
      expect(source.source.sourceManifestHash).toBe(Result.getOrThrow(canonicalHashV1Result(retained.manifest)))
      yield* source.observeBroker((atMs, quote) =>
        Effect.sync(() => {
          observed.push({ atMs, quote })
        }),
      )
      yield* source.advanceTo(retained.manifest.lastAvailableAtMs, (work) => work)
      yield* source.finish
      expect((yield* source.cursor).projection.quotes).toEqual(referenceCursor.projection.quotes)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  expect(observed).toEqual(reference)
  expect(
    observed.map(({ quote }) =>
      quote === null ? null : `${quote.value.symbol}@p${quote.value.sourcePartition}:${quote.value.sourceOffset}`,
    ),
  ).toEqual([
    null,
    'AAPL@p1:0',
    'MSFT@p2:0',
    null,
    'AAPL@p2:1',
    null,
    'AAPL@p2:2',
    null,
    null,
    null,
    null,
    'BTC/USD@p0:1',
    null,
    null,
  ])
})

test('original source emits null on unchanged redelivery and preserves causal frontier isolation and manifest hashes', async () => {
  const data = fixture()
  const market = data.manifest.marketSources[0]
  const consumerEpoch = 'SYNTHETIC-original-frontier-and-redelivery'
  const captureId = sha256(consumerEpoch)
  const firstQuote = data.events.find((event) => event.record.topic === market.topics.quotes)
  if (firstQuote === undefined) throw new Error('Missing synthetic fixture quote')
  const tailTime = data.manifest.lastAvailableAtMs + 100
  const postCutTime = tailTime + 100
  const quoteKey = `${firstQuote.record.topic}:${firstQuote.record.partition}`
  const existingBound = data.manifest.positions.find(
    (position) => position.topic === firstQuote.record.topic && position.partition === firstQuote.record.partition,
  )
  if (existingBound === undefined) throw new Error('Missing quote partition bound')
  const lastQuoteOffset = String(BigInt(existingBound.endOffsetExclusive) - 1n)
  const nextQuoteOffset = existingBound.endOffsetExclusive
  const parsedQuote = JSON.parse(firstQuote.record.value) as {
    readonly payload: Record<string, unknown>
  }
  const nextEventIso = new Date(postCutTime).toISOString()
  const redeliveredValue =
    data.events.findLast(
      ({ record }) =>
        record.topic === firstQuote.record.topic &&
        record.partition === firstQuote.record.partition &&
        record.offset === lastQuoteOffset,
    )?.record.value ?? firstQuote.record.value
  const rawArrivals = [
    ...data.events,
    { availableAtMs: tailTime, record: { ...firstQuote.record, offset: lastQuoteOffset, value: redeliveredValue } },
    {
      availableAtMs: postCutTime,
      record: {
        ...firstQuote.record,
        offset: nextQuoteOffset,
        value: JSON.stringify({
          ...parsedQuote,
          eventTs: nextEventIso,
          ingestTs: nextEventIso,
          payload: { ...parsedQuote.payload, t: nextEventIso },
        }),
      },
    },
  ]

  let projection = emptyStreamingProjection(consumerEpoch)
  const records = rawArrivals.map((arrival, index) => {
    const before = projection
    projection = incorporateMarketRecord(projection, arrival.record, market, arrival.availableAtMs)
    const raw = Buffer.from(arrival.record.value)
    return {
      schemaVersion: 'bayn.original-market-arrival.v2' as const,
      availableAtMs: arrival.availableAtMs,
      record: arrival.record,
      originalTransport: captureKafkaTransport(undefined),
      rawValueBase64: raw.toString('base64'),
      receipt: {
        captureId,
        consumerEpoch,
        sequence: index + 1,
        consumerSequence: index + 1,
        projectionSequence: projection.sequence,
        disposition: kafkaCaptureDisposition(before, projection),
        tombstone: false,
        rawValueSha256: sha256(raw),
        rawByteLength: raw.byteLength,
      },
    }
  })

  const positions = data.manifest.positions.map((position) =>
    `${position.topic}:${position.partition}` === quoteKey
      ? { ...position, endOffsetExclusive: String(BigInt(nextQuoteOffset) + 1n) }
      : position,
  )
  const bytes = gzipSync(records.map((record) => JSON.stringify(record)).join('\n') + '\n')
  const manifest = {
    ...data.manifest,
    transport: 'original-capture' as const,
    dataSha256: sha256(bytes),
    recordCount: records.length,
    lastAvailableAtMs: postCutTime,
    coverageEndMs: postCutTime,
    positions,
    nativeVisiblePartitions: positions.map(({ topic, partition }) => ({ topic, partition })),
    deliveryModel: {
      schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
      description: 'Synthetic original capture redelivery and benchmark frontier test',
      tieBreak: 'availability-receipt-sequence' as const,
      captureId,
      consumerEpoch,
      exportManifestHash: '4'.repeat(64),
      intervalReceiptHash: '5'.repeat(64),
      finalConsumerSequence: records.length,
    },
  }
  const receiptText = JSON.stringify({
    schemaVersion: 'bayn.original-capture-replay-receipt.v2',
    recordedAt: new Date(manifest.coverageEndMs + 1).toISOString(),
    origin: manifest.origin,
    coverageStartMs: manifest.coverageStartMs,
    coverageEndMs: manifest.coverageEndMs,
    marketSources: manifest.marketSources,
    positions: manifest.positions,
    nativeVisiblePartitions: manifest.nativeVisiblePartitions,
    deliveryModel: manifest.deliveryModel,
    sourceDataSha256: manifest.dataSha256,
  })
  const receipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
  const bootstrap = {
    schemaVersion: 'bayn.kafka-bootstrap.v1' as const,
    epoch: consumerEpoch,
    observedAtMs: manifest.firstAvailableAtMs,
    lowerTimestampMs: manifest.firstAvailableAtMs,
    timestampPolicy: KafkaBootstrapTimestampPolicy.RetainedBeginning,
    partitions: positions.map((position) => ({
      topic: position.topic,
      partition: position.partition,
      logStartOffset: position.startOffset,
      startOffset: position.startOffset,
      endOffset: position.endOffsetExclusive,
    })),
  }
  const fullCut = {
    bootstrap,
    sequence: projection.sequence,
    positions: positions.map((position) => ({
      topic: position.topic,
      partition: position.partition,
      offset: position.endOffsetExclusive,
    })),
  }
  const redeliverySequence = records[records.length - 2]?.receipt.projectionSequence ?? 0

  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      const forgedBytes = gzipSync(
        records
          .map((row, index) =>
            JSON.stringify(
              index === records.length - 1
                ? { ...row, receipt: { ...row.receipt, consumerSequence: row.receipt.consumerSequence + 1 } }
                : row,
            ),
          )
          .join('\n') + '\n',
      )
      const forged = { ...manifest, dataSha256: sha256(forgedBytes) }
      const forgedText = receiptText.replace(manifest.dataSha256, forged.dataSha256)
      const forgedReceipt = Result.getOrThrow(validateBacktestSourceReceipt(forgedText, sha256(forgedText)))
      yield* fs.writeFile(path, forgedBytes)
      const rejected = yield* Effect.exit(
        Effect.scoped(openBacktestSource(path, forged, data.input.source.runId, forgedReceipt)),
      )
      expect(rejected._tag).toBe('Failure')
      yield* fs.writeFile(path, bytes)

      const observedSource = yield* openBacktestSource(path, manifest, data.input.source.runId, receipt)
      expect(observedSource.source.sourceManifestHash).toBe(Result.getOrThrow(canonicalHashV1Result(manifest)))
      const tailObserved: Array<{ readonly atMs: number; readonly offset: string | null }> = []
      yield* observedSource.observeBroker((atMs, quote) =>
        Effect.sync(() => {
          if (atMs >= tailTime) tailObserved.push({ atMs, offset: quote?.value.sourceOffset ?? null })
        }),
      )
      yield* observedSource.advanceTo(postCutTime, (work) => work)
      yield* observedSource.finish
      expect(tailObserved).toEqual([
        { atMs: tailTime, offset: null },
        { atMs: postCutTime, offset: nextQuoteOffset },
        { atMs: postCutTime, offset: null },
      ])

      const benchmarkSource = yield* openBacktestSource(path, manifest, data.input.source.runId, receipt)
      const frontier = yield* benchmarkSource.advanceToBenchmarkCut(tailTime, fullCut, postCutTime + 1)
      expect(frontier.projection.sequence).toBe(fullCut.sequence)
      expect((yield* benchmarkSource.cursor).projection.sequence).toBe(redeliverySequence)
      expect((yield* benchmarkSource.cursor).processedRecords).toBe(records.length - 1)
      yield* benchmarkSource.finish
      expect(yield* benchmarkSource.cursor).toEqual(yield* observedSource.cursor)

      const rejectedFrontier = yield* openBacktestSource(path, manifest, data.input.source.runId, receipt)
      expect((yield* Effect.exit(rejectedFrontier.advanceToBenchmarkCut(tailTime, fullCut, postCutTime)))._tag).toBe(
        'Failure',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('arrival preflight rejects excess properties and invalid offset/partition fields', async () => {
  const data = fixture()
  const baseEvent = data.events[0]
  if (!baseEvent) throw new Error('missing fixture arrival')
  const cases = [
    { ...baseEvent, extra: 1 },
    { ...baseEvent, record: { ...baseEvent.record, extra: 1 } },
    { ...baseEvent, record: { ...baseEvent.record, partition: -1 } },
    { ...baseEvent, record: { ...baseEvent.record, offset: '01' } },
  ]
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      for (const bad of cases) {
        const events = [bad, ...data.events.slice(1)]
        const body = gzipSync(events.map((e) => JSON.stringify(e)).join('\n') + '\n')
        const manifest = { ...data.manifest, dataSha256: sha256(body) }
        yield* fs.writeFile(path, body)
        const outcome = yield* Effect.exit(openBacktestSource(path, manifest, data.input.source.runId, data.capture))
        expect(outcome._tag).toBe('Failure')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('equal-time quotes crossing stream chunks retain exact offsets and wait for their replay clock', async () => {
  const data = fixture()
  const quote = data.events.find((e) => e.record.topic === data.manifest.marketSources[0].topics.quotes)
  if (!quote) throw new Error('Fixture requires a quote')
  const events = Array.from({ length: 256 }, (_, i) => ({
    availableAtMs: quote.availableAtMs + Math.floor(i / 128),
    record: { ...quote.record, offset: String(9_007_199_254_740_990n + BigInt(i)) },
  }))
  const retained = retainReplayArrivals(events, data.manifest.marketSources, data.manifest.deliveryModel)
  const observed: string[] = []
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* fs.makeTempFileScoped()
      yield* fs.writeFile(path, retained.gzipped)
      const source = yield* openBacktestSource(path, retained.manifest, data.input.source.runId, retained.capture)
      yield* source.observeBroker((_, accepted) =>
        Effect.sync(() => {
          if (accepted) observed.push(accepted.value.sourceOffset)
        }),
      )
      yield* source.advanceTo(quote.availableAtMs, (work) => work)
      expect(observed).toEqual(events.slice(0, 128).map((event) => event.record.offset))
      expect(yield* source.nextAvailableAtMs).toBe(quote.availableAtMs + 1)
      yield* source.advanceTo(quote.availableAtMs + 1, (work) => work)
      yield* source.finish
      expect(observed).toEqual(events.map((event) => event.record.offset))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('ndjson-zstd original capture replays multi-frame bayn.original-market-arrival.v3 records and rejects wrong codec or tampered payload', async () => {
  const data = fixture()
  const consumerEpoch = 'SYNTHETIC-zstd-v3-original-source'
  const captureId = sha256(consumerEpoch)
  let projection = emptyStreamingProjection(consumerEpoch)
  const v3Events = data.events.map((arrival, index) => {
    const before = projection
    projection = incorporateMarketRecord(
      projection,
      arrival.record,
      data.manifest.marketSources[0],
      arrival.availableAtMs,
    )
    const raw = Buffer.from(arrival.record.value, 'utf8')
    return {
      schemaVersion: 'bayn.original-market-arrival.v3' as const,
      availableAtMs: arrival.availableAtMs,
      record: {
        topic: arrival.record.topic,
        partition: arrival.record.partition,
        offset: arrival.record.offset,
      },
      originalTransport: captureKafkaTransport(undefined),
      rawEncoding: 'utf8' as const,
      rawValue: arrival.record.value,
      receipt: {
        captureId,
        consumerEpoch,
        sequence: index + 1,
        consumerSequence: index + 1,
        projectionSequence: projection.sequence,
        disposition: kafkaCaptureDisposition(before, projection),
        tombstone: false,
        rawValueSha256: sha256(raw),
        rawByteLength: raw.byteLength,
      },
    }
  })

  const split = Math.ceil(v3Events.length / 2)
  const frame1 = zstdCompressSync(
    `${v3Events
      .slice(0, split)
      .map((record) => JSON.stringify(record))
      .join('\n')}\n`,
    { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } },
  )
  const frame2 = zstdCompressSync(
    `${v3Events
      .slice(split)
      .map((record) => JSON.stringify(record))
      .join('\n')}\n`,
    { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } },
  )
  const zstdBytes = Buffer.concat([frame1, frame2])
  const manifest = {
    ...data.manifest,
    encoding: 'ndjson-zstd' as const,
    transport: 'original-capture' as const,
    dataSha256: sha256(zstdBytes),
    recordCount: v3Events.length,
    nativeVisiblePartitions: data.manifest.positions.map(({ topic, partition }) => ({ topic, partition })),
    deliveryModel: {
      schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
      description: 'Synthetic multi-frame zstd v3 original source',
      tieBreak: 'availability-receipt-sequence' as const,
      captureId,
      consumerEpoch,
      exportManifestHash: '4'.repeat(64),
      intervalReceiptHash: '5'.repeat(64),
      finalConsumerSequence: v3Events.length,
    },
  }
  const makeReceipt = (sourceManifest: typeof manifest) => {
    const text = JSON.stringify({
      schemaVersion: 'bayn.original-capture-replay-receipt.v2',
      recordedAt: new Date(sourceManifest.coverageEndMs + 1).toISOString(),
      origin: sourceManifest.origin,
      coverageStartMs: sourceManifest.coverageStartMs,
      coverageEndMs: sourceManifest.coverageEndMs,
      marketSources: sourceManifest.marketSources,
      positions: sourceManifest.positions,
      nativeVisiblePartitions: sourceManifest.nativeVisiblePartitions,
      deliveryModel: sourceManifest.deliveryModel,
      sourceDataSha256: sourceManifest.dataSha256,
    })
    return Result.getOrThrow(validateBacktestSourceReceipt(text, sha256(text)))
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const zstPath = `${dir}/arrivals.ndjson.zst`
      yield* fs.writeFile(zstPath, zstdBytes)

      const source = yield* openBacktestSource(zstPath, manifest, data.input.source.runId, makeReceipt(manifest))
      yield* source.finish
      expect((yield* source.cursor).processedRecords).toBe(v3Events.length)
      expect((yield* source.cursor).projection.sequence).toBe(projection.sequence)

      // Gzip bytes with encoding='ndjson-zstd' must fail closed.
      const gzBytes = gzipSync(`${v3Events.map((record) => JSON.stringify(record)).join('\n')}\n`)
      const gzPath = `${dir}/wrong-codec.ndjson.zst`
      yield* fs.writeFile(gzPath, gzBytes)
      const wrongCodecManifest = { ...manifest, dataSha256: sha256(gzBytes) }
      const wrongCodecOutcome = yield* Effect.exit(
        openBacktestSource(gzPath, wrongCodecManifest, data.input.source.runId, makeReceipt(wrongCodecManifest)),
      )
      expect(wrongCodecOutcome._tag).toBe('Failure')

      // Zstd bytes with encoding='ndjson-gzip' must also fail closed.
      const swappedManifest = { ...manifest, encoding: 'ndjson-gzip' as const }
      const swappedOutcome = yield* Effect.exit(
        openBacktestSource(zstPath, swappedManifest, data.input.source.runId, makeReceipt(manifest)),
      )
      expect(swappedOutcome._tag).toBe('Failure')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
