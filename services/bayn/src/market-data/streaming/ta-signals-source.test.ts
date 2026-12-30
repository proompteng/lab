import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Effect, FileSystem, Redacted, Result, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import { workerStreamingUniverse } from '../../composition/resources'
import type { ApplicationIdentity } from '../../app'
import { MarketChangeReason } from '../../execution/events'
import { sha256 } from '../../hash'
import { cryptoMarketProfile, currentEquityMarketProfile } from '../../jev/markets'
import { streamingDiagnosticMarketSource } from '../../streaming-diagnostics-command'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import {
  canonicalPositions,
  KafkaBootstrapTimestampPolicy,
  kafkaBootstrapComplete,
  type KafkaPartitionPosition,
} from './bootstrap'
import { advanceHistoricalMarketCursor, createHistoricalMarketCursor } from './historical'
import { hasObservedEntryFeature, selectStreamingInputs } from './inputs'
import {
  decodeKafkaTransportValue,
  kafkaCaptureDisposition,
  makeKafkaMarketProjection,
  type KafkaConsumedRecord,
  type KafkaMarketConfig,
  type KafkaProjectionStream,
  type KafkaProjectionTransport,
} from './kafka'
import {
  decodeNativeArrivalChunk,
  makeNativeArrivalChunk,
  nativeArrival,
  nativeArrivalCaptureId,
} from './native-arrival'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { emptyStreamingProjection, incorporateMarketRecord } from './projection'
import {
  base64MarketTopics,
  expectedKafkaRecordValue,
  isBase64MarketTopic,
  isLiveMarketRoster,
  type StreamingUniverse,
} from './raw-events'
import { constructStreamingSnapshot } from './snapshot'
import { CaptureDisposition } from './transport-evidence'
import { exportNativeArrivalPrefix } from '../../intraday-replay/native-arrival-export'

const taSignalsTopic = 'torghut.ta.signals.v1'

// Confluent wire header (magic 0x00 + schema id 9 BE) + invalid UTF-8 bytes + embedded NUL.
const avroFrame = (
  schemaId = 9,
  suffix: readonly number[] = [0x80, 0x81, 0xfe, 0xff, 0xc0, 0xaf, 0x00, 0x01, 0x7f, 0x99],
) => {
  const header = Buffer.alloc(5)
  header.writeUInt8(0x00, 0)
  header.writeUInt32BE(schemaId, 1)
  return Buffer.concat([header, Buffer.from(suffix)])
}

const baseConfig: KafkaMarketConfig = {
  brokers: ['kafka.test:9092'],
  username: 'bayn-market-data',
  password: Redacted.make('unused-secret'),
  groupPrefix: 'bayn-ta-test',
  operationTimeoutMs: 1_000,
  bootstrapTimeoutMs: 5_000,
  timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
  taSignalsTopic,
}

const equitySource: StreamingUniverse = {
  universeId: currentEquityMarketProfile.universeId,
  universeSymbolHash: currentEquityMarketProfile.universeSymbolHash,
  symbols: currentEquityMarketProfile.universe,
  topics: {
    ...currentEquityMarketProfile.sourceTopics,
    features: currentEquityMarketProfile.streamingInput.featureTopic,
    taSignals: taSignalsTopic,
  },
}

const cryptoSource: StreamingUniverse = {
  universeId: cryptoMarketProfile.universeId,
  universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
  symbols: cryptoMarketProfile.universe,
  topics: {
    ...cryptoMarketProfile.sourceTopics,
    features: cryptoMarketProfile.streamingInput.featureTopic,
  },
}

class FakeTaTransport implements KafkaProjectionTransport {
  drained: readonly KafkaPartitionPosition[] | undefined = []
  queued: KafkaConsumedRecord[] = []
  seeks: { topics: readonly string[]; timestamp: bigint }[] = []
  requested: readonly KafkaPartitionPosition[] = []
  closeCount = 0
  private waiters: Array<(result: IteratorResult<KafkaConsumedRecord>) => void> = []
  private closed = false

  constructor(private readonly endOffset = '0') {}

  async offsets(topics: readonly string[], timestamp: bigint): Promise<readonly KafkaPartitionPosition[]> {
    if (timestamp >= 0n) this.seeks.push({ topics, timestamp })
    return topics.map((topic) => ({
      topic,
      partition: 0,
      offset: timestamp === -1n ? this.endOffset : '0',
    }))
  }

  push(record: KafkaConsumedRecord) {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ done: false, value: record })
    else this.queued.push(record)
  }

  async consume(
    positions: readonly KafkaPartitionPosition[],
    _invalidated: (cause: unknown) => void,
    progressed: () => void,
  ): Promise<KafkaProjectionStream> {
    this.requested = positions
    this.drained = positions
    progressed()
    return {
      queuedRecords: () => this.queued.length,
      drainedPositions: () => this.drained,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const item = this.queued.shift()
          if (item !== undefined) return Promise.resolve({ done: false, value: item })
          if (this.closed) return Promise.resolve({ done: true, value: undefined })
          return new Promise<IteratorResult<KafkaConsumedRecord>>((resolve) => {
            this.waiters.push(resolve)
          })
        },
      }),
    }
  }

  async close() {
    this.closed = true
    this.closeCount++
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined })
    return { _tag: 'Closed' as const }
  }
}

const runWithClock = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())))

describe('TA signals Kafka transport and schema helpers', () => {
  test('decodeKafkaTransportValue preserves exact raw bytes and canonical base64 for binary Avro frames', () => {
    const raw = avroFrame()
    const utf8RoundTrip = Buffer.from(raw.toString('utf-8'), 'utf-8')
    expect(utf8RoundTrip.equals(raw)).toBe(false)

    const decoded = decodeKafkaTransportValue(raw, true, true, 'base64')
    expect(decoded.rawValue).toBe(raw)
    expect(decoded.rawValueSha256).toBe(sha256(raw))
    expect(decoded.rawByteLength).toBe(raw.byteLength)
    expect(decoded.value).toBe(raw.toString('base64'))
    expect(Buffer.from(decoded.value, 'base64').equals(raw)).toBe(true)
    expect(Buffer.from(decoded.value, 'base64').toString('base64')).toBe(decoded.value)

    const minimal = decodeKafkaTransportValue(raw, false, false, 'base64')
    expect(minimal).toEqual({ value: raw.toString('base64'), rawByteLength: raw.byteLength })

    expect(decodeKafkaTransportValue(undefined, true, true, 'base64')).toEqual({
      value: '',
      tombstone: true,
      rawValue: null,
      rawValueSha256: null,
      rawByteLength: null,
    })
  })

  test('base64 topic helpers isolate taSignals to IEX equity only', () => {
    expect(isBase64MarketTopic(equitySource, taSignalsTopic)).toBe(true)
    for (const topic of [
      equitySource.topics.bars,
      equitySource.topics.quotes,
      equitySource.topics.trades,
      equitySource.topics.features,
    ]) {
      expect(isBase64MarketTopic(equitySource, topic)).toBe(false)
    }
    expect([...base64MarketTopics([equitySource, cryptoSource])]).toEqual([taSignalsTopic])
    expect([...base64MarketTopics([cryptoSource])]).toEqual([])

    const raw = avroFrame()
    expect(expectedKafkaRecordValue(raw, equitySource, taSignalsTopic)).toBe(raw.toString('base64'))
    expect(expectedKafkaRecordValue(raw, equitySource, equitySource.topics.quotes)).toBe(raw.toString('utf8'))
    expect(expectedKafkaRecordValue(raw, undefined, taSignalsTopic)).toBe(raw.toString('utf8'))

    expect(isLiveMarketRoster([equitySource, cryptoSource])).toBe(true)
    expect(
      isLiveMarketRoster([
        equitySource,
        { ...cryptoSource, topics: { ...cryptoSource.topics, taSignals: 'bad.crypto.ta' } },
      ]),
    ).toBe(false)
  })

  test('composition and diagnostics attach taSignals only to equity when configured', () => {
    const withTa = workerStreamingUniverse({ config: { kafka: baseConfig } } as unknown as ApplicationIdentity)
    expect(withTa[0]?.topics.taSignals).toBe(taSignalsTopic)
    expect('taSignals' in (withTa[1]?.topics ?? {})).toBe(false)

    const { taSignalsTopic: _omitted, ...withoutTaConfig } = baseConfig
    const withoutTa = workerStreamingUniverse({ config: { kafka: withoutTaConfig } } as unknown as ApplicationIdentity)
    expect('taSignals' in (withoutTa[0]?.topics ?? {})).toBe(false)
    expect('taSignals' in (withoutTa[1]?.topics ?? {})).toBe(false)

    const { query } = streamingFixture()
    const iexDiag = streamingDiagnosticMarketSource(query, baseConfig)
    expect(iexDiag.topics.taSignals).toBe(taSignalsTopic)
    const iexDiagUnset = streamingDiagnosticMarketSource(query, withoutTaConfig)
    expect('taSignals' in iexDiagUnset.topics).toBe(false)
    const cryptoDiag = streamingDiagnosticMarketSource({ ...query, feed: 'us' }, baseConfig)
    expect('taSignals' in cryptoDiag.topics).toBe(false)
  })
})

describe('TA signals Kafka bootstrap, isolation, and non-blocking projection seam', () => {
  test('bootstrap seeks taSignals with 2m lookback, passes base64Topics, and tracks positions', async () => {
    const transport = new FakeTaTransport('0')
    let capturedBase64Topics: ReadonlySet<string> | undefined
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-10-29T01:00:03.000Z'))
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          [equitySource, cryptoSource],
          (_cfg, _epoch, _captureId, _captureRaw, binaryTopics) => {
            capturedBase64Topics = binaryTopics
            return transport
          },
        )
        yield* TestClock.adjust('1 second')
        expect(capturedBase64Topics).toBeDefined()
        expect([...(capturedBase64Topics ?? [])]).toEqual([taSignalsTopic])
        const taSeek = transport.seeks.find((seek) => seek.topics.includes(taSignalsTopic))
        expect(taSeek?.timestamp).toBe(BigInt(Date.parse('2026-10-29T00:57:55.000Z')))
        const cut = yield* projection.read
        expect(cut.bootstrap.partitions.some((partition) => partition.topic === taSignalsTopic)).toBe(true)
        expect(cut.positions.some((position) => position.topic === taSignalsTopic)).toBe(true)
        expect(kafkaBootstrapComplete(cut.bootstrap, cut.positions)).toBe(true)
      }),
    )
    expect(transport.closeCount).toBe(1)

    const diagTransport = new FakeTaTransport('0')
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-10-29T01:00:03.000Z'))
        yield* makeKafkaMarketProjection(baseConfig, [equitySource], () => diagTransport, 123_000)
        yield* TestClock.adjust('1 second')
        expect(diagTransport.seeks).toEqual([{ topics: Object.values(equitySource.topics), timestamp: 123_000n }])
      }),
    )
  })

  test('rejects crypto taSignals topic and duplicate topic reuse at bootstrap', async () => {
    const badCrypto: StreamingUniverse = {
      ...cryptoSource,
      topics: { ...cryptoSource.topics, taSignals: taSignalsTopic },
    }
    await runWithClock(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(baseConfig, [badCrypto], () => new FakeTaTransport())
        yield* TestClock.adjust('1 second')
        const status = yield* projection.status
        expect(status.ready).toBe(false)
        expect(status.failure).toBe('Market source topics violate their channel contract')
      }),
    )

    const duplicate: StreamingUniverse = {
      ...equitySource,
      topics: { ...equitySource.topics, taSignals: equitySource.topics.bars },
    }
    await runWithClock(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(baseConfig, [duplicate], () => new FakeTaTransport())
        yield* TestClock.adjust('1 second')
        const status = yield* projection.status
        expect(status.ready).toBe(false)
        expect(status.failure).toBe('Market source topics violate their channel contract')
      }),
    )

    const sharedAcrossSources: StreamingUniverse = {
      ...cryptoSource,
      topics: { ...cryptoSource.topics, features: taSignalsTopic },
    }
    await runWithClock(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          [equitySource, sharedAcrossSources],
          () => new FakeTaTransport(),
        )
        yield* TestClock.adjust('1 second')
        const status = yield* projection.status
        expect(status.ready).toBe(false)
        expect(status.failure).toBe('Market sources cannot share topics')
      }),
    )
  })

  test('binary taSignals frames advance offsets without rejections or blocking SPY/entries', async () => {
    const { cut, query, snapshot } = streamingFixture()
    const baseSource = cut.projection.sources.get(query.universeId)
    if (baseSource === undefined) throw new Error('missing fixture source')
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, taSignals: taSignalsTopic },
    }
    const observedAtMs = Date.parse(query.observedAt)
    const taBootstrap = {
      ...cut.bootstrap,
      partitions: [
        ...cut.bootstrap.partitions,
        { topic: taSignalsTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '0' },
      ].toSorted((a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.partition - b.partition)),
    }
    const taPositions = canonicalPositions([...cut.positions, { topic: taSignalsTopic, partition: 0, offset: '0' }])

    // Case A: 0 TA messages (empty partition) does not block SPY or entries.
    const emptyProj = {
      ...cut.projection,
      sources: new Map([[universe.universeId, universe]]),
    }
    expect(hasObservedEntryFeature(emptyProj, query)).toBe(true)
    expect(Result.isSuccess(selectStreamingInputs(emptyProj, query))).toBe(true)
    const emptySnap = Result.getOrThrow(
      constructStreamingSnapshot({ projection: emptyProj, bootstrap: taBootstrap, positions: taPositions }, query),
    )
    expect(emptySnap.manifest.snapshotId).toBeDefined()
    expect(emptySnap.latestQuotes['SPY']?.symbol ?? emptySnap.bars.some((b) => b.symbol === 'SPY')).toBeTruthy()
    expect(emptySnap.manifest.candidateExclusions ?? []).toEqual([])

    // Case B: binary Avro frames on taSignals advance offsets/sequence, emit no rejections, and emit no Data wakeup.
    const frame0 = avroFrame(9, [0x80, 0x81, 0xfe, 0xff, 0x00, 0x11])
    const frame1 = avroFrame(9, [0xc0, 0xaf, 0xee, 0xdd, 0x00, 0x22])
    const rec0 = {
      topic: taSignalsTopic,
      partition: 0,
      offset: '0',
      ...decodeKafkaTransportValue(frame0, true, true, 'base64'),
    }
    const rec1 = {
      topic: taSignalsTopic,
      partition: 0,
      offset: '1',
      ...decodeKafkaTransportValue(frame1, true, true, 'base64'),
    }
    const after0 = incorporateMarketRecord(emptyProj, rec0, universe, observedAtMs)
    expect(after0.sequence).toBe(emptyProj.sequence + 1)
    expect(after0.offsets.get(`${taSignalsTopic}:0`)).toBe('0')
    expect(after0.rejections.size).toBe(0)
    expect(kafkaCaptureDisposition(emptyProj, after0)).toBe(CaptureDisposition.Ignored)

    // Duplicate/older offset is idempotent.
    expect(incorporateMarketRecord(after0, rec0, universe, observedAtMs)).toBe(after0)

    const after1 = incorporateMarketRecord(after0, rec1, universe, observedAtMs)
    expect(after1.sequence).toBe(emptyProj.sequence + 2)
    expect(after1.offsets.get(`${taSignalsTopic}:0`)).toBe('1')
    expect(after1.rejections.size).toBe(0)
    expect(kafkaCaptureDisposition(after0, after1)).toBe(CaptureDisposition.Ignored)

    expect(hasObservedEntryFeature(after1, query)).toBe(true)
    expect(Result.isSuccess(selectStreamingInputs(after1, query))).toBe(true)
    const withTaSnap = Result.getOrThrow(
      constructStreamingSnapshot(
        {
          projection: after1,
          bootstrap: taBootstrap,
          positions: taPositions.map((p) => (p.topic === taSignalsTopic ? { ...p, offset: '2' } : p)),
        },
        query,
      ),
    )
    expect(withTaSnap.manifest.candidateExclusions ?? []).toEqual([])
    expect(withTaSnap.latestQuotes['AAPL']).toEqual(snapshot.latestQuotes['AAPL'])

    // Verify no spurious Data wakeup via makeKafkaMarketProjection.
    const reasons: MarketChangeReason[] = []
    const transport = new FakeTaTransport('0')
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(observedAtMs)
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          [equitySource],
          () => transport,
          undefined,
          undefined,
          {
            changed: (reason) =>
              Effect.sync(() => {
                reasons.push(reason)
              }),
          },
        )
        yield* TestClock.adjust('1 second')
        expect((yield* projection.status).ready).toBe(true)
        transport.push({
          topic: taSignalsTopic,
          partition: 0,
          offset: '0',
          timestampMs: observedAtMs,
          leaderEpoch: 1,
          ...decodeKafkaTransportValue(frame0, false, false, 'base64'),
        })
        yield* TestClock.adjust('100 millis')
        const cutAfter = yield* projection.read
        expect(cutAfter.projection.offsets.get(`${taSignalsTopic}:0`)).toBe('0')
        expect(cutAfter.projection.rejections.size).toBe(0)
        expect(reasons).not.toContain(MarketChangeReason.Data)
      }),
    )
  })
})

describe('TA signals native arrival capture and historical replay round-trip', () => {
  const buildInterleavedFixture = () => {
    const fixture = streamingFixture()
    const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
    const quote = fixture.snapshot.quotes[0]
    if (baseSource === undefined || quote === undefined) throw new Error('missing quote fixture')
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, taSignals: taSignalsTopic },
    }
    const at = Date.parse(fixture.query.observedAt)
    const quoteJson = JSON.stringify({
      version: 2,
      provider: quote.provider,
      feed: quote.feed,
      delayClass: quote.delayClass,
      marketSession: quote.marketSession,
      symbol: quote.symbol,
      channel: 'quotes',
      eventTs: quote.eventAt,
      ingestTs: quote.ingestedAt,
      payload: { t: quote.eventAt, bp: quote.bidPrice, ap: quote.askPrice, bs: quote.bidSize, as: quote.askSize },
    })
    const rawTa = avroFrame()
    const rawQuote = Buffer.from(quoteJson, 'utf8')
    const marketSources = [universe] as const
    const bootstrap = {
      ...nativeArrivalEpochFixture.bootstrap,
      observedAtMs: at - 1_000,
      partitions: Object.values(universe.topics)
        .filter((topic): topic is string => topic !== undefined)
        .toSorted()
        .map((topic) => ({
          topic,
          partition: 0,
          logStartOffset: '0',
          startOffset: '0',
          endOffset: topic === taSignalsTopic || topic === universe.topics.quotes ? '1' : '0',
        })),
    }
    const epoch = {
      ...nativeArrivalEpochFixture,
      bootstrap,
      sources: marketSources,
      captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, marketSources)),
    }
    let proj = emptyStreamingProjection(epoch.bootstrap.epoch)
    const taPayload = decodeKafkaTransportValue(rawTa, true, true, 'base64')
    const beforeTa = proj
    const taRecord = { topic: taSignalsTopic, partition: 0, offset: '0', timestampMs: at, leaderEpoch: 1, ...taPayload }
    proj = incorporateMarketRecord(proj, taRecord, universe, at)
    const taArrival = nativeArrival(epoch, {
      record: taRecord,
      availableAtMs: at,
      consumerSequence: 1,
      projectionSequence: proj.sequence,
      disposition: kafkaCaptureDisposition(beforeTa, proj),
      assignmentInvalidated: false,
    })

    const quotePayload = decodeKafkaTransportValue(rawQuote, true, true, 'utf-8')
    const beforeQuote = proj
    const quoteRecord = {
      topic: universe.topics.quotes,
      partition: 0,
      offset: '0',
      timestampMs: at,
      leaderEpoch: 1,
      ...quotePayload,
    }
    proj = incorporateMarketRecord(proj, quoteRecord, universe, at)
    const quoteArrival = nativeArrival(epoch, {
      record: quoteRecord,
      availableAtMs: at,
      consumerSequence: 2,
      projectionSequence: proj.sequence,
      disposition: kafkaCaptureDisposition(beforeQuote, proj),
      assignmentInvalidated: false,
    })

    return { epoch, marketSources, rawTa, rawQuote, taArrival, quoteArrival, finalProjection: proj }
  }

  test('chunk decode, export verification, and replay preserve exact raw bytes and canonical base64', async () => {
    const { epoch, marketSources, rawTa, rawQuote, taArrival, quoteArrival, finalProjection } =
      buildInterleavedFixture()
    const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [taArrival, quoteArrival]))
    const decoded = Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))
    expect(decoded[0]?.record.value).toBe(rawTa.toString('base64'))
    expect(decoded[0]?.rawValueBase64).toBe(rawTa.toString('base64'))
    expect(Buffer.from(decoded[0]?.rawValueBase64 ?? '', 'base64').equals(rawTa)).toBe(true)
    expect(decoded[1]?.record.value).toBe(rawQuote.toString('utf8'))

    // Reject UTF-8 corruption on taSignals in chunk decode.
    const corruptedTa = { ...taArrival, record: { ...taArrival.record, value: rawTa.toString('utf8') } }
    expect(
      Result.isFailure(
        decodeNativeArrivalChunk(
          Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [corruptedTa, quoteArrival])),
          epoch,
        ),
      ),
    ).toBe(true)

    // Reject base64-encoded payload on non-taSignals topic (quotes).
    const base64Quote = { ...quoteArrival, record: { ...quoteArrival.record, value: rawQuote.toString('base64') } }
    expect(
      Result.isFailure(
        decodeNativeArrivalChunk(
          Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [taArrival, base64Quote])),
          epoch,
        ),
      ),
    ).toBe(true)

    // Historical cursor replay reproduces exact state and rejects corrupted encodings.
    const source = {
      runId: '9'.repeat(64),
      sourceManifestHash: '8'.repeat(64),
      marketSources,
      deliveryModel: {
        schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
        description: 'TA signals base64 capture replay test',
        tieBreak: 'availability-receipt-sequence' as const,
        captureId: epoch.captureId,
        consumerEpoch: epoch.bootstrap.epoch,
        exportManifestHash: '7'.repeat(64),
        intervalReceiptHash: '6'.repeat(64),
        finalConsumerSequence: 2,
      },
    }
    const start = Result.getOrThrow(createHistoricalMarketCursor(source.runId, marketSources, undefined, source))
    const step1 = Result.getOrThrow(advanceHistoricalMarketCursor(start, taArrival))
    expect(step1.projection.offsets.get(`${taSignalsTopic}:0`)).toBe('0')
    expect(step1.projection.rejections.size).toBe(0)
    const step2 = Result.getOrThrow(advanceHistoricalMarketCursor(step1, quoteArrival))
    expect(step2.projection.sequence).toBe(finalProjection.sequence)
    expect(step2.projection.offsets).toEqual(finalProjection.offsets)
    expect(step2.projection.rejections.size).toBe(0)

    expect(Result.isFailure(advanceHistoricalMarketCursor(start, corruptedTa))).toBe(true)
    expect(Result.isFailure(advanceHistoricalMarketCursor(step1, base64Quote))).toBe(true)

    // Full exportNativeArrivalPrefix round-trip (runs openBacktestSource validation).
    const exported = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-ta-export-' })
          return yield* exportNativeArrivalPrefix({
            epoch,
            throughOrdinal: 0,
            outputPath: `${dir}/out`,
            chunks: Stream.make(chunk),
          })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    )
    expect(exported.recordCount).toBe(2)
  })
})

describe('execution-controller GitOps manifest', () => {
  test('adds BAYN_KAFKA_TA_SIGNALS_TOPIC while preserving Kargo yaml-parse env indices', () => {
    const manifestText = readFileSync(
      new URL('../../../../../argocd/applications/bayn/execution-controller.yaml', import.meta.url),
      'utf8',
    )
    const envBlock = /\n {10}env:\n([\s\S]*?)\n {10}startupProbe:/.exec(manifestText)?.[1]
    if (envBlock === undefined) throw new Error('Expected container env block in execution-controller.yaml')
    const envNames = [...envBlock.matchAll(/^ {12}- name: (\S+)$/gm)].map((match) => match[1])
    expect(manifestText).toMatch(/ {12}- name: BAYN_KAFKA_TA_SIGNALS_TOPIC\n {14}value: torghut\.ta\.signals\.v1\n/)
    expect(envNames.indexOf('BAYN_CODE_REVISION')).toBe(1)
    expect(envNames.indexOf('BAYN_IMAGE_DIGEST')).toBe(4)
    expect(envNames.indexOf('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE')).toBe(10)
    expect(envNames.indexOf('BAYN_KAFKA_TA_SIGNALS_TOPIC')).toBeGreaterThan(
      envNames.indexOf('BAYN_KAFKA_WEBULL_BARS_TOPIC'),
    )
  })
})
