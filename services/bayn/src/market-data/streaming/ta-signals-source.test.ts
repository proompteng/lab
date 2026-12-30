import { describe, expect, test } from 'bun:test'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Effect, FileSystem, Redacted, Result, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import { workerStreamingUniverse } from '../../composition/resources'
import type { ApplicationIdentity } from '../../app'
import { MarketChangeReason } from '../../execution/events'
import { sha256 } from '../../hash'
import { cryptoMarketProfile, currentEquityMarketProfile } from '../../jev/markets'
import { streamingDiagnosticMarketSource, summarizeStreamingSymbol } from '../../streaming-diagnostics-command'
import { historicalRawArrivals } from '../../testing/historical-streaming-fixture'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { IntradayBenchmarkEvidencePolicy } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import {
  canonicalPositions,
  KafkaBootstrapTimestampPolicy,
  kafkaBootstrapComplete,
  type KafkaPartitionPosition,
} from './bootstrap'
import { advanceHistoricalMarketCursor, createHistoricalMarketCursor, type HistoricalMarketCursor } from './historical'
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
  type NativeArrivalChunk,
  type NativeArrivalEpoch,
} from './native-arrival'
import { makeNativeArrivalJournal, type NativeArrivalEnd, type NativeArrivalStore } from './native-arrival-journal'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceStreamingSnapshot } from './replay'
import {
  base64MarketTopics,
  expectedKafkaRecordValue,
  isBase64MarketTopic,
  isLiveMarketRoster,
  type StreamingUniverse,
} from './raw-events'
import { constructStreamingSnapshot } from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalWireMagicByte } from './ta-signal'
import { CaptureDisposition } from './transport-evidence'
import { exportNativeArrivalPrefix } from '../../intraday-replay/native-arrival-export'

const taSignalsTopic = 'torghut.ta.signals.v1'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
}

interface AvscLike {
  readonly Type: {
    forSchema(
      schema: unknown,
      options: { readonly wrapUnions: boolean; readonly registry: Readonly<Record<string, unknown>> },
    ): AvscTypeLike
  }
  readonly types: {
    readonly LongType: {
      __with(spec: {
        fromBuffer(buf: Buffer): bigint
        toBuffer(value: bigint): Buffer
        fromJSON(value: string | number): bigint
        toJSON(value: bigint): string
        isValid(value: unknown): boolean
        compare(left: bigint, right: bigint): number
      }): unknown
    }
  }
}

const loadAvsc = (): AvscLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  return kafkaReq('avsc') as AvscLike
}

const avsc = loadAvsc()
const bigIntLongType = avsc.types.LongType.__with({
  fromBuffer: (buf) => buf.readBigInt64LE(0),
  toBuffer: (value) => {
    const buf = Buffer.allocUnsafe(8)
    buf.writeBigInt64LE(value, 0)
    return buf
  },
  fromJSON: (value) => BigInt(value),
  toJSON: (value) => value.toString(),
  isValid: (value) => typeof value === 'bigint',
  compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
})
const taAvroType = avsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: { long: bigIntLongType },
})

const encodeTaSignalFrame = (input: {
  readonly symbol?: string
  readonly seq?: bigint
  readonly size?: 'PT1S' | 'PT1M'
  readonly windowStartMs?: number
  readonly windowEndMs: number
  readonly eventTs?: string
  readonly ingestTs?: string
  readonly isFinal?: boolean | null
  readonly source?: string | null
  readonly version?: number | null
}): Buffer => {
  const size = input.size ?? 'PT1S'
  const durationMs = size === 'PT1M' ? 60_000 : 1_000
  const windowStartMs = input.windowStartMs ?? input.windowEndMs - durationMs
  const eventTs = input.eventTs ?? new Date(size === 'PT1S' ? input.windowEndMs : windowStartMs).toISOString()
  const ingestTs = input.ingestTs ?? new Date(input.windowEndMs + 200).toISOString()
  const body = taAvroType.toBuffer({
    ingest_ts: ingestTs,
    event_ts: eventTs,
    symbol: input.symbol ?? 'AAPL',
    seq: input.seq ?? 1n,
    is_final: input.isFinal === undefined ? true : input.isFinal,
    source: input.source === undefined ? 'ta' : input.source,
    window: {
      size,
      step: size,
      start: new Date(windowStartMs).toISOString(),
      end: new Date(input.windowEndMs).toISOString(),
    },
    macd: { macd: 0.12, signal: 0.08, hist: 0.04 },
    ema: { ema12: 101.25, ema26: 100.75 },
    rsi14: 58.5,
    boll: { mid: 101.0, upper: 102.0, lower: 100.0 },
    vwap: { session: 100.9, w5m: 101.1 },
    vol_realized: { w60s: 0.002 },
    imbalance: { spread: 0.01, bid_px: 101.2, ask_px: 101.21, bid_sz: 200, ask_sz: 150 },
    version: input.version === undefined ? 2 : input.version,
    microstructure_signal_v1: null,
  })
  const header = Buffer.alloc(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, body])
}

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
  invalidate: (cause: unknown) => void = () => {}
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
    invalidated: (cause: unknown) => void,
    progressed: () => void,
  ): Promise<KafkaProjectionStream> {
    this.invalidate = invalidated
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
    expect(after0.taSignals.rejections).toHaveLength(1)
    expect(kafkaCaptureDisposition(emptyProj, after0)).toBe(CaptureDisposition.Rejected)

    // Duplicate/older offset is idempotent.
    expect(incorporateMarketRecord(after0, rec0, universe, observedAtMs)).toBe(after0)

    const after1 = incorporateMarketRecord(after0, rec1, universe, observedAtMs)
    expect(after1.sequence).toBe(emptyProj.sequence + 2)
    expect(after1.offsets.get(`${taSignalsTopic}:0`)).toBe('1')
    expect(after1.rejections.size).toBe(0)
    expect(after1.taSignals.rejections).toHaveLength(2)
    expect(kafkaCaptureDisposition(after0, after1)).toBe(CaptureDisposition.Rejected)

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

describe('TA signals lifecycle, disposition, bootstrap contract, and diagnostics regressions', () => {
  test('startup and post-invalidation recovery set taSignals.topic before any TA packet arrives', async () => {
    const transports: FakeTaTransport[] = []
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-10-29T15:00:03.000Z'))
        const projection = yield* makeKafkaMarketProjection(baseConfig, [equitySource, cryptoSource], () => {
          const transport = new FakeTaTransport('0')
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('1 second')
        const cut1 = yield* projection.read
        expect(cut1.projection.taSignals.topic).toBe(taSignalsTopic)

        // Trigger assignment invalidation and wait for epoch 2 recovery with zero TA packets.
        transports[0]?.invalidate(new Error('rebalance'))
        yield* TestClock.adjust('2 seconds')
        const cut2 = yield* projection.read
        expect(cut2.projection.epoch).not.toBe(cut1.projection.epoch)
        expect(cut2.projection.taSignals.topic).toBe(taSignalsTopic)
      }),
    )
    expect(transports.length).toBeGreaterThanOrEqual(2)
  })

  test('kafkaCaptureDisposition distinguishes accepted, ignored rest, and rejected malformed TA frames', () => {
    const { cut, query } = streamingFixture()
    const baseSource = cut.projection.sources.get(query.universeId)
    if (baseSource === undefined) throw new Error('missing fixture source')
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, taSignals: taSignalsTopic },
    }
    const observedAtMs = Date.parse(query.observedAt)
    const initial = emptyStreamingProjection('ta-disp-epoch', undefined, undefined, taSignalsTopic)

    const validPt1s = encodeTaSignalFrame({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 })
    const afterValid = incorporateMarketRecord(
      initial,
      {
        topic: taSignalsTopic,
        partition: 0,
        offset: '0',
        ...decodeKafkaTransportValue(validPt1s, true, true, 'base64'),
      },
      universe,
      observedAtMs - 500,
    )
    expect(afterValid.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(1)
    expect(kafkaCaptureDisposition(initial, afterValid)).toBe(CaptureDisposition.Accepted)

    const outOfUniverseFrame = encodeTaSignalFrame({
      symbol: 'UNCONFIGURED',
      size: 'PT1S',
      windowEndMs: observedAtMs - 2_000,
    })
    const afterIgnored = incorporateMarketRecord(
      afterValid,
      {
        topic: taSignalsTopic,
        partition: 0,
        offset: '1',
        ...decodeKafkaTransportValue(outOfUniverseFrame, true, true, 'base64'),
      },
      universe,
      observedAtMs - 450,
    )
    expect(afterIgnored.taSignals.rejections).toHaveLength(0)
    expect(afterIgnored.rejections.size).toBe(0)
    expect(kafkaCaptureDisposition(afterValid, afterIgnored)).toBe(CaptureDisposition.Ignored)

    // source='rest' fails the frozen Avro decoder contract and lands strictly in taSignals.rejections.
    const restFrame = encodeTaSignalFrame({
      symbol: 'AAPL',
      size: 'PT1S',
      windowEndMs: observedAtMs - 2_000,
      source: 'rest',
    })
    const afterRest = incorporateMarketRecord(
      afterIgnored,
      {
        topic: taSignalsTopic,
        partition: 0,
        offset: '2',
        ...decodeKafkaTransportValue(restFrame, true, true, 'base64'),
      },
      universe,
      observedAtMs - 400,
    )
    expect(afterRest.rejections.size).toBe(0)
    expect(afterRest.taSignals.rejections).toHaveLength(1)
    expect(kafkaCaptureDisposition(afterIgnored, afterRest)).toBe(CaptureDisposition.Rejected)

    const badFrame = avroFrame(9, [0x80, 0x81, 0xfe, 0xff, 0x00, 0x11])
    const afterBad = incorporateMarketRecord(
      afterRest,
      {
        topic: taSignalsTopic,
        partition: 0,
        offset: '3',
        ...decodeKafkaTransportValue(badFrame, true, true, 'base64'),
      },
      universe,
      observedAtMs - 300,
    )
    expect(afterBad.rejections.size).toBe(0)
    expect(afterBad.taSignals.rejections).toHaveLength(2)
    expect(kafkaCaptureDisposition(afterRest, afterBad)).toBe(CaptureDisposition.Rejected)
  })

  test('bootstrap rejects crypto taSignals aliased onto existing crypto topic and multiple TA topics', async () => {
    const aliasedCrypto: StreamingUniverse = {
      ...cryptoSource,
      topics: { ...cryptoSource.topics, taSignals: cryptoSource.topics.bars },
    }
    await runWithClock(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(baseConfig, [aliasedCrypto], () => new FakeTaTransport())
        yield* TestClock.adjust('1 second')
        const status = yield* projection.status
        expect(status.ready).toBe(false)
        expect(status.failure).toBe('Market source topics violate their channel contract')
      }),
    )

    const secondEquity: StreamingUniverse = {
      universeId: 'second-equity',
      universeSymbolHash: sha256('AMD'),
      symbols: ['AMD'],
      topics: {
        bars: 'second.bars',
        quotes: 'second.quotes',
        trades: 'second.trades',
        features: 'second.features',
        taSignals: 'second.ta.signals.v1',
      },
    }
    await runWithClock(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          [equitySource, secondEquity],
          () => new FakeTaTransport(),
        )
        yield* TestClock.adjust('1 second')
        const status = yield* projection.status
        expect(status.ready).toBe(false)
        expect(status.failure).toBe('Market source topics violate their channel contract')
      }),
    )
  })

  test('createHistoricalMarketCursor rejects crypto taSignals and multiple TA topics', () => {
    const runId = 'a'.repeat(64)
    const badCrypto: StreamingUniverse = {
      ...cryptoSource,
      topics: { ...cryptoSource.topics, taSignals: taSignalsTopic },
    }
    expect(Result.isFailure(createHistoricalMarketCursor(runId, [badCrypto]))).toBe(true)

    const secondEquity: StreamingUniverse = {
      universeId: 'second-equity',
      universeSymbolHash: sha256('AMD'),
      symbols: ['AMD'],
      topics: {
        bars: 'second.bars',
        quotes: 'second.quotes',
        trades: 'second.trades',
        features: 'second.features',
        taSignals: 'second.ta.signals.v1',
      },
    }
    expect(Result.isFailure(createHistoricalMarketCursor(runId, [equitySource, secondEquity]))).toBe(true)
  })

  test('summarizeStreamingSymbol exposes taSignals counts when configured', () => {
    const empty = emptyStreamingProjection('diag-ta', undefined, undefined, taSignalsTopic)
    expect(summarizeStreamingSymbol(empty, 'AAPL', 1_000)).toMatchObject({
      taSignals: { topic: taSignalsTopic, retainedPt1s: 0, retainedPt1m: 0 },
    })
  })

  test('pre-first-packet, missing optional PT1S, and malformed TA frames never poison readiness or snapshots', async () => {
    const fixture = streamingFixture()
    const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
    if (baseSource === undefined) throw new Error('missing fixture source')
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, taSignals: taSignalsTopic },
    }
    const observedAtMs = Date.parse(fixture.query.observedAt)
    const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
    const spyQuery = {
      ...fixture.query,
      benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
      benchmarkSymbols: ['SPY'],
    }
    const buildRawRecords = () => {
      const records: KafkaConsumedRecord[] = []
      const rawArrivals = historicalRawArrivals(
        {
          bars: fixture.snapshot.bars,
          quotes: fixture.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY'),
          trades: fixture.snapshot.trades.filter((trade) => trade.symbol !== 'SPY'),
        },
        observedAtMs,
      ).toSorted((a, b) =>
        a.record.topic < b.record.topic
          ? -1
          : a.record.topic > b.record.topic
            ? 1
            : a.record.partition !== b.record.partition
              ? a.record.partition - b.record.partition
              : BigInt(a.record.offset) < BigInt(b.record.offset)
                ? -1
                : BigInt(a.record.offset) > BigInt(b.record.offset)
                  ? 1
                  : 0,
      )
      for (const arrival of rawArrivals) {
        const parsed = JSON.parse(arrival.record.value) as { readonly ingestTs: string }
        const raw = Buffer.from(arrival.record.value, 'utf8')
        records.push({
          topic: arrival.record.topic,
          partition: arrival.record.partition,
          offset: arrival.record.offset,
          timestampMs: Date.parse(parsed.ingestTs),
          leaderEpoch: 1,
          ...decodeKafkaTransportValue(raw, true, true, 'utf-8'),
        })
      }
      for (const feature of fixture.snapshot.manifest.streaming.features) {
        const raw = Buffer.from(JSON.stringify(feature.value), 'utf8')
        records.push({
          topic: feature.topic,
          partition: feature.partition,
          offset: feature.offset,
          timestampMs: feature.value.computedAtMs,
          leaderEpoch: 1,
          ...decodeKafkaTransportValue(raw, true, true, 'utf-8'),
        })
      }
      return records
    }

    const baseRecords = buildRawRecords()
    const endOffsets = new Map<string, bigint>()
    for (const topic of Object.values(universe.topics)) {
      if (topic !== undefined) endOffsets.set(topic, 0n)
    }
    for (const record of baseRecords) {
      const next = BigInt(record.offset) + 1n
      if (next > (endOffsets.get(record.topic) ?? 0n)) endOffsets.set(record.topic, next)
    }
    const reasons: MarketChangeReason[] = []
    let drainedOnce = false
    const transport: KafkaProjectionTransport = {
      offsets: async (topics, timestamp) =>
        topics.map((topic) => ({
          topic,
          partition: 0,
          offset: timestamp === -1n ? String(endOffsets.get(topic) ?? 0n) : '0',
        })),
      consume: async (positions, _invalidated, progressed) => {
        const stream = {
          queuedRecords: () => queue.length,
          drainedPositions: () => {
            if (queue.length > 0) return undefined
            drainedOnce = true
            return positions.map((p) => ({ ...p, offset: String(endOffsets.get(p.topic) ?? 0n) }))
          },
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const item = queue.shift()
              if (item !== undefined) return Promise.resolve({ done: false, value: item })
              if (closed) return Promise.resolve({ done: true as const, value: undefined })
              return new Promise<IteratorResult<KafkaConsumedRecord>>((resolve) => waiters.push(resolve))
            },
          }),
        }
        progressed()
        return stream
      },
      close: async () => {
        closed = true
        for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined })
        return { _tag: 'Closed' as const }
      },
    }
    const queue: KafkaConsumedRecord[] = [...baseRecords]
    const waiters: Array<(result: IteratorResult<KafkaConsumedRecord>) => void> = []
    let closed = false
    const push = (record: KafkaConsumedRecord) => {
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ done: false, value: record })
      else queue.push(record)
    }

    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(observedAtMs - 500)
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          [universe, cryptoSource],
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
        for (let step = 0; step < 50 && !(yield* projection.status).ready; step++) {
          yield* TestClock.adjust('10 millis')
          yield* Effect.yieldNow
        }
        expect(drainedOnce).toBe(true)
        expect((yield* projection.status).ready).toBe(true)

        // Zero TA packets: snapshot, compaction, replay, and optional-SPY readiness all succeed.
        const emptyCut = yield* projection.read
        expect(emptyCut.projection.taSignals.topic).toBe(taSignalsTopic)
        expect(yield* projection.hasEntryFeature(spyQuery)).toBe(true)
        const emptySnap = Result.getOrThrow(constructStreamingSnapshot(emptyCut, spyQuery))
        expect(emptySnap.manifest.streaming.taSignals).toEqual({ topic: taSignalsTopic, records: [] })
        expect(emptySnap.manifest.candidateExclusions ?? []).toEqual([])
        const emptyCompacted = Result.getOrThrow(compactStreamingProjection(emptyCut, spyQuery))
        expect(
          Result.getOrThrow(constructStreamingSnapshot({ ...emptyCut, projection: emptyCompacted }, spyQuery)).manifest,
        ).toEqual(emptySnap.manifest)
        const emptyRows = Result.getOrThrow(persistIntradayRecordRows(emptySnap))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(emptySnap.manifest, emptyRows)).manifest).toEqual(
          emptySnap.manifest,
        )

        reasons.length = 0

        // Live TA stream: PT1M-only + stale PT1S (>30s) + source='rest' + malformed Avro + out-of-universe.
        yield* TestClock.setTime(observedAtMs)
        const taMessages = [
          encodeTaSignalFrame({ symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, seq: 1n }),
          encodeTaSignalFrame({ symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 31_000, seq: 2n }),
          encodeTaSignalFrame({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, source: 'rest', seq: 3n }),
          encodeTaSignalFrame({ symbol: 'UNCONFIGURED', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 4n }),
          avroFrame(9, [0x80, 0x81, 0xfe, 0xff, 0x00, 0x33]),
        ]
        for (const [index, frame] of taMessages.entries()) {
          push({
            topic: taSignalsTopic,
            partition: 0,
            offset: String(index),
            timestampMs: observedAtMs,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(frame, true, true, 'base64'),
          })
        }
        for (let step = 0; step < 50; step++) {
          const cut = yield* projection.read
          if (cut.projection.offsets.get(`${taSignalsTopic}:0`) === '4') break
          yield* Effect.yieldNow
        }

        expect(reasons).not.toContain(MarketChangeReason.Data)
        yield* projection.check
        expect((yield* projection.status).ready).toBe(true)
        expect(yield* projection.hasEntryFeature(spyQuery)).toBe(true)

        const cutAfter = yield* projection.read
        expect(cutAfter.projection.rejections.size).toBe(0)
        expect(cutAfter.projection.taSignals.rejections).toHaveLength(2)
        const snapAfter = Result.getOrThrow(constructStreamingSnapshot(cutAfter, spyQuery))
        // AAPL PT1M selected; stale AMZN PT1S, rest, out-of-universe, and malformed omitted without blocking entries.
        expect(snapAfter.manifest.candidateExclusions ?? []).toEqual([])
        expect(snapAfter.manifest.streaming.taSignals?.records.map((r) => r.symbol)).toEqual(['AAPL'])
        const afterRows = Result.getOrThrow(persistIntradayRecordRows(snapAfter))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(snapAfter.manifest, afterRows)).manifest).toEqual(
          snapAfter.manifest,
        )
      }),
    )
  })

  test('mixed IEX + optional SPY + crypto + TA native capture seals and replays across epoch restart', async () => {
    const fixture = streamingFixture()
    const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
    if (baseSource === undefined) throw new Error('missing fixture source')
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, taSignals: taSignalsTopic },
    }
    const marketSources = [universe, cryptoSource] as const
    const observedAtMs = Date.parse(fixture.query.observedAt)
    const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
    const spyQuery = {
      ...fixture.query,
      benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
      benchmarkSymbols: ['SPY'],
    }

    const quote = fixture.snapshot.quotes.find((q) => q.symbol === 'AAPL')
    if (quote === undefined) throw new Error('missing AAPL quote')
    const rawEquityQuote = Buffer.from(
      JSON.stringify({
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
      }),
      'utf8',
    )
    const rawCryptoQuote = Buffer.from(
      JSON.stringify({
        version: 2,
        provider: 'alpaca',
        feed: 'us',
        delayClass: 'real_time_crypto',
        marketSession: 'continuous',
        symbol: 'BTC/USD',
        channel: 'quotes',
        seq: 1,
        eventTs: new Date(observedAtMs).toISOString(),
        ingestTs: new Date(observedAtMs).toISOString(),
        payload: { T: 'q', S: 'BTC/USD', t: new Date(observedAtMs).toISOString(), bp: 65000, ap: 65001, bs: 1, as: 1 },
      }),
      'utf8',
    )
    const rawTaPt1s = encodeTaSignalFrame({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 1n })
    const rawTaPt1m = encodeTaSignalFrame({ symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, seq: 2n })
    const rawTaRest = encodeTaSignalFrame({
      symbol: 'AAPL',
      size: 'PT1S',
      windowEndMs: observedAtMs - 1_000,
      source: 'rest',
      seq: 3n,
    })
    const rawTaBad = avroFrame(9, [0x80, 0x81, 0xfe, 0xff, 0x00, 0x44])
    const rawTaIgnored = encodeTaSignalFrame({
      symbol: 'UNCONFIGURED',
      size: 'PT1S',
      windowEndMs: observedAtMs - 1_000,
      seq: 4n,
    })
    const rawTaEpoch2 = encodeTaSignalFrame({ symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 5n })

    const epochs: NativeArrivalEpoch[] = []
    const chunksByCapture = new Map<string, NativeArrivalChunk[]>()
    const endsByCapture = new Map<string, NativeArrivalEnd>()
    const store: NativeArrivalStore = {
      begin: (epoch) =>
        Effect.sync(() => {
          epochs.push(epoch)
          chunksByCapture.set(epoch.captureId, [])
        }),
      append: (chunks) =>
        Effect.sync(() => {
          for (const chunk of chunks) chunksByCapture.get(chunk.header.captureId)?.push(chunk)
        }),
      end: (end) =>
        Effect.sync(() => {
          endsByCapture.set(end.captureId, end)
        }),
    }

    const transports: FakeTaTransport[] = []
    await runWithClock(
      Effect.gen(function* () {
        yield* TestClock.setTime(observedAtMs)
        const projection = yield* makeKafkaMarketProjection(
          baseConfig,
          marketSources,
          (_cfg, _epoch, captureRawIdentity, captureRawValues, binaryTopics) => {
            expect(captureRawIdentity).toBe(true)
            expect(captureRawValues).toBe(true)
            expect([...(binaryTopics ?? [])]).toEqual([taSignalsTopic])
            const transport = new FakeTaTransport('0')
            transports.push(transport)
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const epoch: NativeArrivalEpoch = {
                schemaVersion: 'bayn.native-arrival-epoch.v1',
                build: nativeArrivalEpochFixture.build,
                bootstrap,
                sources,
                captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, sources)),
              }
              return yield* makeNativeArrivalJournal(epoch, store, {
                chunkBytes: 1,
                queueBytes: 8 * 1024 * 1024,
              })
            }),
        )
        yield* TestClock.adjust('1 second')
        const cut1 = yield* projection.read
        expect(cut1.projection.taSignals.topic).toBe(taSignalsTopic)
        // Confirm optional SPY query is accepted cleanly by read path without SPY ticks or TA packets.
        expect(yield* projection.hasEntryFeature(spyQuery)).toBe(false)

        const t1 = transports[0]!
        const mixedEpoch1: readonly KafkaConsumedRecord[] = [
          {
            topic: universe.topics.quotes,
            partition: 0,
            offset: '0',
            timestampMs: Date.parse(quote.ingestedAt),
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawEquityQuote, true, true, 'utf-8'),
          },
          {
            topic: cryptoSource.topics.quotes,
            partition: 0,
            offset: '0',
            timestampMs: observedAtMs,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawCryptoQuote, true, true, 'utf-8'),
          },
          {
            topic: taSignalsTopic,
            partition: 0,
            offset: '0',
            timestampMs: observedAtMs - 1_000,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawTaPt1s, true, true, 'base64'),
          },
          {
            topic: taSignalsTopic,
            partition: 0,
            offset: '1',
            timestampMs: rangeEndMs,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawTaPt1m, true, true, 'base64'),
          },
          {
            topic: taSignalsTopic,
            partition: 0,
            offset: '2',
            timestampMs: observedAtMs - 1_000,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawTaIgnored, true, true, 'base64'),
          },
          {
            topic: taSignalsTopic,
            partition: 0,
            offset: '3',
            timestampMs: observedAtMs - 1_000,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawTaRest, true, true, 'base64'),
          },
          {
            topic: taSignalsTopic,
            partition: 0,
            offset: '4',
            timestampMs: observedAtMs - 1_000,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(rawTaBad, true, true, 'base64'),
          },
        ]
        for (const record of mixedEpoch1) t1.push(record)
        for (let step = 0; step < 50; step++) {
          if ((yield* projection.read).consumerSequence >= mixedEpoch1.length) break
          yield* TestClock.adjust('10 millis')
          yield* Effect.yieldNow
        }

        const afterEpoch1 = yield* projection.read
        expect(afterEpoch1.projection.rejections.size).toBe(0)
        expect(afterEpoch1.projection.quotes.has('AAPL')).toBe(true)
        expect(afterEpoch1.projection.quotes.has('BTC/USD')).toBe(true)
        expect(afterEpoch1.projection.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(1)
        expect(afterEpoch1.projection.taSignals.symbols.get('AAPL')?.pt1m).toHaveLength(1)
        expect(afterEpoch1.projection.taSignals.rejections).toHaveLength(2)

        // Force restart into epoch 2.
        t1.invalidate(new Error('synthetic rebalance'))
        for (let step = 0; step < 50; step++) {
          yield* TestClock.adjust('100 millis')
          yield* Effect.yieldNow
          const status = yield* projection.status
          if (status.ready && status.epoch !== cut1.projection.epoch) break
        }

        const cut2 = yield* projection.read
        expect(cut2.projection.epoch).not.toBe(cut1.projection.epoch)
        expect(cut2.projection.taSignals.topic).toBe(taSignalsTopic)
        expect(cut2.projection.taSignals.symbols.size).toBe(0)

        transports[1]!.push({
          topic: taSignalsTopic,
          partition: 0,
          offset: '5',
          timestampMs: observedAtMs - 1_000,
          leaderEpoch: 1,
          ...decodeKafkaTransportValue(rawTaEpoch2, true, true, 'base64'),
        })
        for (let step = 0; step < 50; step++) {
          if ((yield* projection.read).projection.taSignals.symbols.get('AMZN')?.pt1s.length === 1) break
          yield* TestClock.adjust('10 millis')
          yield* Effect.yieldNow
        }
        const afterEpoch2 = yield* projection.read
        expect(afterEpoch2.projection.taSignals.symbols.get('AMZN')?.pt1s).toHaveLength(1)
      }),
    )

    expect(epochs).toHaveLength(2)
    const epoch1 = epochs[0]!
    const epoch2 = epochs[1]!
    expect(epoch1.captureId).not.toBe(epoch2.captureId)
    expect(endsByCapture.get(epoch1.captureId)?.status).toBe('STOPPED')
    expect(endsByCapture.get(epoch2.captureId)?.status).toBe('STOPPED')

    const epoch1Chunks = chunksByCapture.get(epoch1.captureId) ?? []
    const epoch1Records = epoch1Chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch1)))
    expect(epoch1Records).toHaveLength(7)
    expect(epoch1Records.map((r) => r.receipt.disposition)).toEqual([
      CaptureDisposition.Accepted,
      CaptureDisposition.Accepted,
      CaptureDisposition.Accepted,
      CaptureDisposition.Accepted,
      CaptureDisposition.Ignored,
      CaptureDisposition.Rejected,
      CaptureDisposition.Rejected,
    ])
    expect(Buffer.from(epoch1Records[2]!.rawValueBase64!, 'base64').equals(rawTaPt1s)).toBe(true)
    expect(epoch1Records[2]!.record.value).toBe(rawTaPt1s.toString('base64'))
    expect(epoch1Records[0]!.record.value).toBe(rawEquityQuote.toString('utf8'))
    expect(epoch1Records[1]!.record.value).toBe(rawCryptoQuote.toString('utf8'))

    const source = {
      runId: '5'.repeat(64),
      sourceManifestHash: '4'.repeat(64),
      marketSources,
      deliveryModel: {
        schemaVersion: 'bayn.original-capture-arrivals.v1' as const,
        description: 'Mixed IEX + crypto + TA native capture replay',
        tieBreak: 'availability-receipt-sequence' as const,
        captureId: epoch1.captureId,
        consumerEpoch: epoch1.bootstrap.epoch,
        exportManifestHash: '3'.repeat(64),
        intervalReceiptHash: '2'.repeat(64),
        finalConsumerSequence: epoch1Records.length,
      },
    }
    let cursor: HistoricalMarketCursor = Result.getOrThrow(
      createHistoricalMarketCursor(source.runId, marketSources, undefined, source),
    )
    for (const arrival of epoch1Records) {
      cursor = Result.getOrThrow(advanceHistoricalMarketCursor(cursor, arrival))
    }
    expect(cursor.projection.taSignals.topic).toBe(taSignalsTopic)
    expect(cursor.projection.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(1)
    expect(cursor.projection.taSignals.symbols.get('AAPL')?.pt1m).toHaveLength(1)
    expect(cursor.projection.taSignals.rejections).toHaveLength(2)
    expect(cursor.projection.quotes.has('AAPL')).toBe(true)
    expect(cursor.projection.quotes.has('BTC/USD')).toBe(true)
    expect(cursor.projection.rejections.size).toBe(0)
  })
})

describe('execution-controller GitOps manifest', () => {
  test('adds BAYN_KAFKA_TA_SIGNALS_TOPIC while preserving Kargo env contract in OBSERVE and signed activation states', () => {
    const manifestText = readFileSync(
      new URL('../../../../../argocd/applications/bayn/execution-controller.yaml', import.meta.url),
      'utf8',
    )
    const envBlock = /\n {10}env:\n([\s\S]*?)\n {10}startupProbe:/.exec(manifestText)?.[1]
    if (envBlock === undefined) throw new Error('Expected container env block in execution-controller.yaml')
    type EnvEntry = { readonly name: string; readonly value?: string }
    const entries: EnvEntry[] = []
    for (const chunk of envBlock.split(/(?=^ {12}- name: )/m)) {
      const nameMatch = /^ {12}- name: (\S+)$/m.exec(chunk)
      if (nameMatch?.[1] === undefined) continue
      const valueMatch = /^ {14}value: (\S+)$/m.exec(chunk)
      entries.push(
        valueMatch?.[1] === undefined ? { name: nameMatch[1] } : { name: nameMatch[1], value: valueMatch[1] },
      )
    }

    const assertExecutionControllerEnvContract = (env: readonly EnvEntry[]) => {
      const names = env.map((entry) => entry.name)
      const named = (name: string) => env.find((entry) => entry.name === name)
      const taEntries = env.filter((entry) => entry.name === 'BAYN_KAFKA_TA_SIGNALS_TOPIC')
      expect(taEntries).toEqual([{ name: 'BAYN_KAFKA_TA_SIGNALS_TOPIC', value: taSignalsTopic }])
      expect(names.indexOf('BAYN_CODE_REVISION')).toBe(1)
      expect(names.indexOf('BAYN_IMAGE_DIGEST')).toBe(4)
      const webullIndex = names.indexOf('BAYN_KAFKA_WEBULL_BARS_TOPIC')
      const taIndex = names.indexOf('BAYN_KAFKA_TA_SIGNALS_TOPIC')
      expect(webullIndex).toBeGreaterThanOrEqual(0)
      expect(taIndex).toBeGreaterThan(webullIndex)

      const activationIndex = names.indexOf('BAYN_CAPITAL_ACTIVATION_REQUEST')
      const lineageIndex = names.indexOf('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE')
      if (activationIndex === -1) {
        // OBSERVE state: mirrors packages/scripts/src/bayn/kargo.test.ts.
        expect(named('BAYN_BROKER_ACCESS')?.value).toBe('read-only')
        expect(named('BAYN_CAPITAL_AUTHORITY')?.value).toBe('none')
        expect(lineageIndex).toBe(-1)
      } else {
        // Signed activation state: BAYN_CAPITAL_ACTIVATION_REQUEST at 9 and lineage at 10.
        expect(activationIndex).toBe(9)
        expect(lineageIndex).toBe(10)
        const lineageValue = named('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE')?.value
        expect(typeof lineageValue).toBe('string')
        expect(lineageValue?.length).toBeGreaterThan(0)
        expect(taIndex).toBeGreaterThan(lineageIndex)
      }
    }

    assertExecutionControllerEnvContract(entries)

    // Verify the complementary state under the same contract without mutating GitOps.
    const hasActivation = entries.some((entry) => entry.name === 'BAYN_CAPITAL_ACTIVATION_REQUEST')
    if (!hasActivation) {
      const activated = [
        ...entries.slice(0, 9),
        { name: 'BAYN_CAPITAL_ACTIVATION_REQUEST' },
        { name: 'BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE', value: '{}' },
        ...entries.slice(9),
      ]
      assertExecutionControllerEnvContract(activated)
    } else {
      const observe = entries
        .filter(
          (entry) =>
            entry.name !== 'BAYN_CAPITAL_ACTIVATION_REQUEST' && entry.name !== 'BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE',
        )
        .map((entry) =>
          entry.name === 'BAYN_BROKER_ACCESS'
            ? { ...entry, value: 'read-only' }
            : entry.name === 'BAYN_CAPITAL_AUTHORITY'
              ? { ...entry, value: 'none' }
              : entry,
        )
      assertExecutionControllerEnvContract(observe)
    }
  })
})
