import { sha256 } from '../../hash'
import { MarketChangeReason } from '../../execution/events'
import { makeMarketHints } from './readiness'
import {
  bootstrapKafkaPartitions,
  kafkaBootstrapComplete,
  KafkaBootstrapTimestampPolicy,
  type KafkaBootstrapEvidence,
  type KafkaPartitionPosition,
} from './bootstrap'
import { describe, expect, test } from 'bun:test'
import { Clock, Deferred, Effect, Exit, Fiber, Logger, Redacted, Result, Scope } from 'effect'
import { readFileSync } from 'node:fs'
import { AuthenticationError, Consumer, ProtocolError } from '@platformatic/kafka'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { decodeRollingMarketFeature, featureBarContentHash } from '../features/contract'
import rollingFixture from '../features/fixtures/observed-price-window-v1.json'
import technicalFixture from '../features/fixtures/technical-indicators-v1.json'
import { decodeTechnicalMarketFeature } from '../features/technical-contract'
import { observedMarketForCandidate } from '../../jev/xenon-observed-market'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { canonicalHashV1Result } from '../../hash'
import type { IntradaySnapshotQuery } from '../intraday/model'
import { compactStreamingProjection } from './query-cut'
import { TestClock } from 'effect/testing'

import { provideTestLayer } from '../../effect-test-support'
import { historicalRawArrivals } from '../../testing/historical-streaming-fixture'
import { streamingFixture, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { CaptureDisposition } from './transport-evidence'
import {
  decodeNativeArrivalChunk,
  nativeArrivalCaptureId,
  type NativeArrivalChunk,
  type NativeArrivalEpoch,
  type NativeArrivalObservation,
} from './native-arrival'
import { makeNativeArrivalJournal, type NativeArrivalCapture, type NativeArrivalEnd } from './native-arrival-journal'
import { advanceHistoricalMarketCursor, createHistoricalMarketCursor, type HistoricalMarketCursor } from './historical'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { intradayEquityClockSession } from '../intraday/time'
import { persistIntradayRecordRows } from '../intraday/verification'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot } from './snapshot'
import {
  makeKafkaMarketProjection,
  decodeKafkaTransportValue,
  platformaticProjectionTransport,
  type KafkaConsumedRecord,
  type KafkaMarketConfig,
  type KafkaProjectionStream,
  type KafkaProjectionTransport,
  type KafkaProjectionClosed,
} from './kafka'
import type { StreamingUniverse } from './raw-events'

const config: KafkaMarketConfig = {
  brokers: ['unused:9092'],
  username: 'test',
  password: Redacted.make('unused'),
  groupPrefix: 'test',
  operationTimeoutMs: 1000,
  bootstrapTimeoutMs: 5000,
  timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
}
const universe: StreamingUniverse = {
  universeId: 'test',
  universeSymbolHash: '0'.repeat(64),
  symbols: ['AAPL'],
  topics: { bars: 'bars', quotes: 'quotes', trades: 'trades', features: 'features' },
}
const positions = (offset: string): readonly KafkaPartitionPosition[] =>
  Object.values(universe.topics).map((topic) => ({ topic, partition: 0, offset }))
class FakeTransport implements KafkaProjectionTransport {
  closeCount = 0
  commits: readonly KafkaConsumedRecord[][] = []
  lookups: bigint[] = []
  invalidated: ((cause: unknown) => void) | undefined
  private drainedValue: readonly KafkaPartitionPosition[] | undefined = positions('0')
  private progressed: (() => void) | undefined
  get drained() {
    return this.drainedValue
  }
  set drained(value: readonly KafkaPartitionPosition[] | undefined) {
    this.drainedValue = value
    this.progressed?.()
  }
  queue: KafkaConsumedRecord[] = []
  pending: ((value: IteratorResult<KafkaConsumedRecord>) => void) | undefined
  closed = false
  offsets: KafkaProjectionTransport['offsets'] = async (topics, timestamp) => {
    this.lookups.push(timestamp)
    return positions('0').filter((position) => topics.includes(position.topic))
  }
  consume = async (
    _positions: readonly KafkaPartitionPosition[],
    invalidated: (cause: unknown) => void,
    progressed: () => void,
  ): Promise<KafkaProjectionStream> => {
    this.invalidated = invalidated
    this.progressed = progressed
    return {
      queuedRecords: () => this.queue.length,
      drainedPositions: () => this.drained,
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<KafkaConsumedRecord>>((resolve) => {
            const next = this.queue.shift()
            if (next !== undefined) resolve({ done: false, value: next })
            else if (this.closed) resolve({ done: true, value: undefined })
            else this.pending = resolve
          }),
        return: async () => {
          await this.close()
          return { done: true, value: undefined }
        },
      }),
    }
  }
  send(record: KafkaConsumedRecord) {
    const pending = this.pending
    this.pending = undefined
    if (pending === undefined) this.queue.push(record)
    else pending({ done: false, value: record })
  }
  commit = async (records: readonly KafkaConsumedRecord[]) => {
    this.commits = [...this.commits, [...records]]
  }
  close = async (): Promise<KafkaProjectionClosed> => {
    if (this.closed) return { _tag: 'Closed' }
    this.closed = true
    this.closeCount++
    this.pending?.({ done: true, value: undefined })
    this.pending = undefined
    return { _tag: 'Closed' }
  }
}
/** Models broker timestamp lookup and an immutable retained log, including skipped/control offsets. */
class RetainedLogTransport extends FakeTransport {
  maximumQueuedRecords = 0
  deliveredRecords = 0
  deliveredRawBytes = 0
  requested: readonly KafkaPartitionPosition[] = []
  constructor(
    readonly log: KafkaConsumedRecord[],
    readonly topics: readonly string[],
    readonly headTopics: readonly string[] = [],
  ) {
    super()
    const ends = () =>
      this.topics.map((topic) => ({
        topic,
        partition: 0,
        offset: String(
          this.log
            .filter((record) => record.topic === topic)
            .reduce((end, record) => (BigInt(record.offset) >= end ? BigInt(record.offset) + 1n : end), 0n),
        ),
      }))
    this.offsets = async (topics, timestamp) => {
      this.lookups.push(timestamp)
      return ends()
        .filter((position) => topics.includes(position.topic))
        .map((end) => {
          if (timestamp === -2n) return { ...end, offset: '0' }
          if (timestamp === -1n || this.headTopics.includes(end.topic)) return end
          const first = this.log
            .filter((record) => record.topic === end.topic && BigInt(record.timestampMs) >= timestamp)
            .toSorted((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)))[0]
          return { ...end, offset: first?.offset ?? '-1' }
        })
    }
    const consume = this.consume
    this.consume = async (positions, invalidated, progressed) => {
      this.requested = positions
      const starts = new Map(positions.map((position) => [position.topic, BigInt(position.offset)]))
      const retained = this.log
        .filter((record) => BigInt(record.offset) >= (starts.get(record.topic) ?? 0n))
        .toSorted((a, b) => a.topic.localeCompare(b.topic) || Number(BigInt(a.offset) - BigInt(b.offset)))
      let cursor = 0
      const refill = () => {
        if (this.queue.length === 0 && cursor < retained.length) {
          this.queue.push(...retained.slice(cursor, cursor + 256))
          cursor += this.queue.length
          this.maximumQueuedRecords = Math.max(this.maximumQueuedRecords, this.queue.length)
        }
      }
      this.queue = []
      refill()
      const stream = await consume(positions, invalidated, progressed)
      const iterator = stream[Symbol.asyncIterator]()
      return {
        queuedRecords: stream.queuedRecords,
        drainedPositions: () => (cursor === retained.length && this.queue.length === 0 ? ends() : undefined),
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            refill()
            if (cursor === retained.length && this.queue.length === 0) progressed()
            const item = await iterator.next()
            if (item.done !== true) {
              this.deliveredRecords += 1
              this.deliveredRawBytes += item.value.rawByteLength ?? Buffer.byteLength(item.value.value)
            }
            return item
          },
          return: async () => {
            await this.close()
            return { done: true, value: undefined }
          },
        }),
      }
    }
  }
}

const readyLogProjection = (transport: RetainedLogTransport, source: StreamingUniverse) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const projection = yield* makeKafkaMarketProjection(config, [source], () => transport, undefined, undefined, {
      changed: (reason) =>
        reason === MarketChangeReason.Ready ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid) : Effect.void,
    })
    yield* Deferred.await(ready)
    return projection
  })

type ReplayFixture = ReturnType<typeof streamingFixtureFromRaw>

const marketLog = (snapshot: ReplayFixture['snapshot']): KafkaConsumedRecord[] =>
  historicalRawArrivals(snapshot, Date.parse(snapshot.manifest.observedAt)).map(({ record }) => ({
    ...record,
    timestampMs: Date.parse(JSON.parse(record.value).ingestTs),
    leaderEpoch: 1,
    rawByteLength: Buffer.byteLength(record.value),
  }))

const featureLog = (cut: ReplayFixture['cut']): KafkaConsumedRecord[] =>
  [...cut.projection.features.values()].flat().map((feature) => {
    const value = JSON.stringify(feature.value)
    return {
      topic: feature.topic,
      partition: feature.partition,
      offset: feature.offset,
      timestampMs: feature.value.computedAtMs,
      value,
      leaderEpoch: 1,
      rawByteLength: Buffer.byteLength(value),
    }
  })

const fixture = streamingFixture()
const source: StreamingUniverse = {
  universeId: fixture.protocol.universeId,
  universeSymbolHash: fixture.protocol.universeSymbolHash,
  symbols: fixture.protocol.universe,
  topics: { ...fixture.protocol.sourceTopics, features: fixture.protocol.streamingInput.featureTopic },
}
const barsAndTicks = marketLog(fixture.snapshot)
const features = featureLog(fixture.cut)
const retainedLog: readonly KafkaConsumedRecord[] = [...barsAndTicks, ...features]

const retimeTick = (record: KafkaConsumedRecord) => {
  const envelope = JSON.parse(record.value)
  return (eventAt: string, ingestedAt: string, timestampMs: number): KafkaConsumedRecord => {
    const value = JSON.stringify({
      ...envelope,
      eventTs: eventAt,
      ingestTs: ingestedAt,
      payload: { ...envelope.payload, t: eventAt },
    })
    return {
      ...record,
      value,
      timestampMs,
      ...(record.rawByteLength === undefined ? {} : { rawByteLength: Buffer.byteLength(value) }),
    }
  }
}

const clockEdges = [
  { ingestionSkewMs: -5_000, kafkaSkewMs: -5_000 },
  { ingestionSkewMs: -5_000, kafkaSkewMs: 5_000 },
  { ingestionSkewMs: 5_000, kafkaSkewMs: -5_000 },
  { ingestionSkewMs: 5_000, kafkaSkewMs: 5_000 },
]

const program = <A, E>(effect: Effect.Effect<A, E, import('effect').Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect).pipe((self) => provideTestLayer(self, TestClock.layer())))

test.each(clockEdges)(
  'quote seek includes the valid age boundary with ingestion skew $ingestionSkewMs and Kafka skew $kafkaSkewMs',
  async ({ ingestionSkewMs, kafkaSkewMs }) => {
    await program(
      Effect.gen(function* () {
        const now = Date.parse(fixture.query.observedAt)
        const eventAt = new Date(now - 10_000).toISOString()
        const ingestedAt = new Date(Date.parse(eventAt) + ingestionSkewMs).toISOString()
        const log = retainedLog.map((record) =>
          record.topic === source.topics.quotes && JSON.parse(record.value).symbol === 'AAPL'
            ? retimeTick(record)(eventAt, ingestedAt, Date.parse(ingestedAt) + kafkaSkewMs)
            : record,
        )
        yield* TestClock.setTime(now)
        const transport = new RetainedLogTransport(log, Object.values(source.topics))
        const projection = yield* readyLogProjection(transport, source)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(yield* projection.read, fixture.query))
        expect(transport.lookups).toContain(BigInt(now - 20_000))
        expect(snapshot.manifest.candidateExclusions).toEqual([])
        expect(Date.parse(snapshot.latestQuotes['AAPL']?.eventAt ?? '')).toBe(now - 10_000)
        expect(Date.parse(snapshot.latestQuotes['AAPL']?.ingestedAt ?? '')).toBe(Date.parse(ingestedAt))
        const row = snapshot.quotes.find((quote) => quote.symbol === 'AAPL')
        expect(row).toBeDefined()
        const receipt = snapshot.manifest.streaming.records.find(
          (entry) => entry.sourceTopic === row?.sourceTopic && entry.sourceOffset === row.sourceOffset,
        )
        expect(receipt?.availableAtMs).toBe(now)
        expect(snapshot.manifest.rangeEndAt).toBe(fixture.query.rangeEndAt)
      }),
    )
  },
)

const alignedTradeFixture = (() => {
  const end = Date.parse(fixture.query.rangeEndAt) - 60_000
  const start = end - 30 * 60_000
  const now = end + 61_999
  const query = {
    ...fixture.query,
    rangeStartAt: new Date(start).toISOString(),
    rangeEndAt: new Date(end).toISOString(),
    observedAt: new Date(now).toISOString(),
  }
  const shifted = (value: string) => new Date(Date.parse(value) - 60_000).toISOString()
  const eventAt = new Date(start).toISOString()
  const quoteAt = new Date(now - 1).toISOString()
  const { snapshot, cut } = streamingFixtureFromRaw(
    {
      bars: fixture.snapshot.bars.map((bar) => ({
        ...bar,
        eventAt: shifted(bar.eventAt),
        ingestedAt: shifted(bar.ingestedAt),
      })),
      quotes: fixture.snapshot.quotes.map((quote) => ({ ...quote, eventAt: quoteAt, ingestedAt: quoteAt })),
      trades: fixture.snapshot.trades.map((trade) =>
        trade.symbol === 'AAPL'
          ? { ...trade, eventAt, ingestedAt: eventAt }
          : { ...trade, eventAt: shifted(trade.eventAt), ingestedAt: shifted(trade.ingestedAt) },
      ),
    },
    query,
  )
  return { now, start, query, eventAt, records: [...marketLog(snapshot), ...featureLog(cut)] }
})()

test.each(clockEdges)(
  'aligned trade context includes its first row with ingestion skew $ingestionSkewMs and Kafka skew $kafkaSkewMs',
  async ({ ingestionSkewMs, kafkaSkewMs }) => {
    await program(
      Effect.gen(function* () {
        const { now, query, start, eventAt, records } = alignedTradeFixture
        const ingestedAt = new Date(start + ingestionSkewMs).toISOString()
        const log = records.map((record) =>
          record.topic === source.topics.trades && JSON.parse(record.value).symbol === 'AAPL'
            ? retimeTick(record)(eventAt, ingestedAt, Date.parse(ingestedAt) + kafkaSkewMs)
            : record,
        )
        yield* TestClock.setTime(now)
        const transport = new RetainedLogTransport(log, Object.values(source.topics))
        const projection = yield* readyLogProjection(transport, source)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(yield* projection.read, query))
        expect(now - 30 * 60_000 - start).toBe(61_999)
        expect(transport.lookups).toContain(BigInt(start - 10_000))
        const trade = snapshot.trades.find((entry) => entry.symbol === 'AAPL')
        expect(Date.parse(trade?.eventAt ?? '')).toBe(start)
        expect(Date.parse(trade?.ingestedAt ?? '')).toBe(Date.parse(ingestedAt))
        expect(snapshot.manifest.candidateExclusions).toEqual([])
        expect(snapshot.manifest.rangeStartAt).toBe(query.rangeStartAt)
        expect(snapshot.manifest.rangeEndAt).toBe(query.rangeEndAt)
      }),
    )
  },
)

test('a timestamp lookup racing appended records consumes from the captured end without skipping either append', async () => {
  await program(
    Effect.gen(function* () {
      const now = Date.parse(fixture.query.observedAt)
      const template = barsAndTicks.find(
        (record) => record.topic === source.topics.quotes && JSON.parse(record.value).symbol === 'AAPL',
      )
      if (template === undefined) throw new Error('Missing quote envelope')
      const quote = (offset: string, ageMs: number): KafkaConsumedRecord => ({
        ...retimeTick(template)(
          new Date(now - ageMs).toISOString(),
          new Date(now - ageMs - 5_000).toISOString(),
          now - ageMs - 10_000,
        ),
        topic: universe.topics.quotes,
        partition: 0,
        offset,
      })
      const log = [quote('0', 30_000)]
      const transport = new RetainedLogTransport(log, Object.values(universe.topics))
      const offsets = transport.offsets
      let appended = false
      transport.offsets = async (topics, timestamp) => {
        if (timestamp >= 0n && topics.includes(universe.topics.quotes) && !appended) {
          appended = true
          log.push(quote('1', 10_001), quote('2', 9_999))
        }
        return offsets(topics, timestamp)
      }
      yield* TestClock.setTime(now)
      const incorporated = yield* Deferred.make<void>()
      let records = 0
      const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport, undefined, undefined, {
        changed: (reason) =>
          reason === MarketChangeReason.Data && ++records === 2
            ? Deferred.succeed(incorporated, undefined).pipe(Effect.asVoid)
            : Effect.void,
      })
      yield* Deferred.await(incorporated)
      const cut = yield* projection.read
      expect(cut.bootstrap.partitions.find((partition) => partition.topic === universe.topics.quotes)).toMatchObject({
        startOffset: '1',
        endOffset: '1',
      })
      expect(transport.requested.find((position) => position.topic === universe.topics.quotes)?.offset).toBe('1')
      expect(cut.projection.quoteHistory.get('AAPL')?.map((entry) => entry.value.sourceOffset)).toEqual(['1', '2'])
      expect(cut.projection.quotes.get('AAPL')?.value.sourceOffset).toBe('2')
      expect(transport.deliveredRecords).toBe(2)
    }),
  )
})

test('history arriving after the original bootstrap deadline cannot make a cold worker ready', async () => {
  const transport = new FakeTransport()
  transport.offsets = async (topics, timestamp) =>
    positions(timestamp === -1n ? '10' : '0').filter((position) => topics.includes(position.topic))
  await program(
    Effect.gen(function* () {
      const market = yield* makeKafkaMarketProjection(config, [universe], () => transport)
      yield* Effect.sleep(5500).pipe(
        Effect.andThen(
          Effect.sync(() => {
            transport.drained = positions('10')
          }),
        ),
        Effect.forkChild,
      )
      yield* TestClock.adjust(5501)
      const status = yield* market.status
      expect(status.ready).toBe(false)
      expect(status.bootstrapDeadlineAtMs).toBe(5000)
      expect(status.failure).toBe('Kafka bootstrap deadline exceeded')
      expect(Result.isFailure(yield* market.read.pipe(Effect.result))).toBe(true)
    }),
  )
  expect(transport.closeCount).toBe(1)
})

test('an accepted quote emits a data hint before audit capture or its one-second flush', async () => {
  await program(
    Effect.gen(function* () {
      const now = Date.parse(fixture.query.observedAt) + 1_000
      yield* TestClock.setTime(now)
      const arrival = barsAndTicks.find((record) => record.topic === source.topics.quotes)
      if (arrival === undefined) throw new Error('Missing fresh quote fixture')
      const transport = new FakeTransport()
      const bounds = Object.values(source.topics).map((topic) => ({ topic, partition: 0, offset: '0' }))
      transport.offsets = async (topics) => bounds.filter((position) => topics.includes(position.topic))
      transport.drained = bounds
      const data = yield* Deferred.make<void>()
      const captured = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const reasons: MarketChangeReason[] = []
      let flushed = 0
      const projection = yield* makeKafkaMarketProjection(
        config,
        [source],
        () => transport,
        undefined,
        () =>
          Effect.succeed({
            observe: () => Deferred.succeed(captured, undefined).pipe(Effect.andThen(Deferred.await(release))),
            flush: Effect.sync(() => {
              flushed += 1
            }),
            status: () => ({
              captureId: '0'.repeat(64),
              status: 'RECORDING' as const,
              observedConsumerSequence: 1,
              durableConsumerSequence: 0,
              queuedCompressedBytes: 0,
              failure: null,
              failureSnapshot: null,
            }),
          }),
        {
          changed: (reason) =>
            Effect.gen(function* () {
              reasons.push(reason)
              if (reason === MarketChangeReason.Data) yield* Deferred.succeed(data, undefined)
            }),
        },
        { windows: [{ startMs: now, untilMs: now + 120_000 }] },
      )
      const { rawByteLength: _rawByteLength, ...record } = arrival
      transport.send({ ...record, timestampMs: now })
      yield* Deferred.await(data)
      yield* Deferred.await(captured)
      expect(reasons).toContain(MarketChangeReason.Data)
      expect(flushed).toBe(0)
      const cut = yield* projection.readForLiquidation
      expect(cut.projection.quotes.size).toBe(1)
      expect([...cut.projection.quotes.values()][0]?.availableAtMs).toBe(now)
      expect(yield* Clock.currentTimeMillis).toBe(now)
      yield* Deferred.succeed(release, undefined)
    }),
  )
})

test('quiet metadata failure emits recovery before readiness and recovers without another Kafka input', async () => {
  await program(
    Effect.gen(function* () {
      const reasons: MarketChangeReason[] = []
      let acquired = 0
      let firstLookup = true
      const projection = yield* makeKafkaMarketProjection(
        config,
        [universe],
        () => {
          const transport = new FakeTransport()
          acquired += 1
          transport.offsets = async (topics) => {
            if (firstLookup) {
              firstLookup = false
              throw new Error('Injected metadata outage on quiet topics')
            }
            return positions('0').filter((position) => topics.includes(position.topic))
          }
          return transport
        },
        undefined,
        undefined,
        {
          changed: (reason) =>
            Effect.sync(() => {
              reasons.push(reason)
            }),
        },
      )
      yield* TestClock.adjust('100 millis')
      expect(reasons).toEqual([MarketChangeReason.Startup, MarketChangeReason.Recovery])
      expect((yield* projection.status).ready).toBe(false)
      yield* TestClock.adjust('1 second')
      expect(reasons).toEqual([
        MarketChangeReason.Startup,
        MarketChangeReason.Recovery,
        MarketChangeReason.Startup,
        MarketChangeReason.Ready,
      ])
      expect((yield* projection.status).ready).toBe(true)
      expect(acquired).toBe(2)
      expect((yield* projection.read).projection.sequence).toBe(0)
    }),
  )
})

test('a later worker recovers the final fresh quote and a 15-second-old trade without a new input', async () => {
  await program(
    Effect.gen(function* () {
      const originalObservedAtMs = Date.parse(fixture.query.observedAt)
      const tradeAt = new Date(originalObservedAtMs - 15_000).toISOString()
      const tickTopics = [source.topics.quotes, source.topics.trades]
      const ticks = barsAndTicks
        .filter((record) => tickTopics.includes(record.topic))
        .map((record) =>
          record.topic === source.topics.trades ? retimeTick(record)(tradeAt, tradeAt, Date.parse(tradeAt)) : record,
        )
      const log = retainedLog.filter((record) => !tickTopics.includes(record.topic))
      yield* TestClock.setTime(originalObservedAtMs)
      const transportA = new RetainedLogTransport(log, Object.values(source.topics))
      const A = yield* readyLogProjection(transportA, source)
      yield* A.check
      for (const record of ticks) {
        log.push(record)
        transportA.send(record)
      }
      yield* TestClock.adjust('100 millis')
      const selectedA = Result.getOrThrow(
        constructStreamingSnapshot(yield* A.read, {
          ...fixture.query,
          observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        }),
      )
      expect(selectedA.manifest.candidateExclusions).toEqual([])
      expect(selectedA.trades.every((trade) => Date.parse(trade.eventAt) === originalObservedAtMs - 15_000)).toBe(true)
      yield* TestClock.setTime(originalObservedAtMs + 500)
      const queryB = { ...fixture.query, observedAt: new Date(yield* Clock.currentTimeMillis).toISOString() }
      const oldHead = new RetainedLogTransport(log, Object.values(source.topics), tickTopics)
      const oldB = yield* readyLogProjection(oldHead, source)
      const missing = constructStreamingSnapshot(yield* oldB.read, {
        ...queryB,
        observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      })
      expect(Result.isFailure(missing)).toBe(true)
      if (Result.isFailure(missing)) expect(missing.failure.reason).toBe('not-ready')
      const transportB = new RetainedLogTransport(log, Object.values(source.topics))
      const B = yield* readyLogProjection(transportB, source)
      const cutB = yield* B.read
      const selectedB = Result.getOrThrow(
        constructStreamingSnapshot(cutB, {
          ...queryB,
          observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        }),
      )
      expect(selectedB.manifest.candidateExclusions).toEqual([])
      expect(Result.getOrThrow(persistIntradayRecordRows(selectedB))).toEqual(
        Result.getOrThrow(persistIntradayRecordRows(selectedA)),
      )
      expect(selectedB.manifest.streaming.bootstrap.epoch).not.toBe(selectedA.manifest.streaming.bootstrap.epoch)
      expect(
        selectedB.manifest.streaming.records.every((receipt) => receipt.availableAtMs >= originalObservedAtMs + 500),
      ).toBe(true)
      expect(
        selectedA.manifest.streaming.records.every((receipt) => receipt.availableAtMs <= originalObservedAtMs + 200),
      ).toBe(true)
      expect(selectedB.manifest.rangeStartAt).toBe(fixture.query.rangeStartAt)
      expect(selectedB.manifest.rangeEndAt).toBe(fixture.query.rangeEndAt)
      expect(
        transportB.requested
          .filter((position) => tickTopics.includes(position.topic))
          .every(
            (position) =>
              BigInt(position.offset) <
              BigInt(oldHead.requested.find((other) => other.topic === position.topic)?.offset ?? '-1'),
          ),
      ).toBe(true)
      const staleAt = new Date(originalObservedAtMs - fixture.query.maximumQuoteAgeMs - 1).toISOString()
      const staleLog = log.map((record) =>
        record.topic === source.topics.quotes && JSON.parse(record.value).symbol === 'AAPL'
          ? retimeTick(record)(staleAt, staleAt, Date.parse(staleAt))
          : record,
      )
      const staleTransport = new RetainedLogTransport(staleLog, Object.values(source.topics))
      const stale = yield* readyLogProjection(staleTransport, source)
      const staleSnapshot = Result.getOrThrow(
        constructStreamingSnapshot(yield* stale.read, {
          ...queryB,
          observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        }),
      )
      expect(staleSnapshot.manifest.candidateExclusions).toContainEqual(
        expect.objectContaining({ symbol: 'AAPL', reason: 'freshness' }),
      )
      expect(Date.parse(staleSnapshot.latestQuotes['AAPL']?.eventAt ?? '')).toBe(Date.parse(staleAt))
      expect(staleSnapshot.manifest.rangeEndAt).toBe(fixture.query.rangeEndAt)
    }),
  )
})

test('a bounded simulated retained-log burst cannot block source bootstrap on a busy hint receiver', async () => {
  await program(
    Effect.gen(function* () {
      const now = Date.parse(fixture.query.observedAt)
      const log = barsAndTicks.filter((record) => record.topic === source.topics.bars)
      for (const [topic, seconds] of [
        [source.topics.quotes, 310],
        [source.topics.trades, 1800],
      ] as const) {
        const templates = barsAndTicks.filter((record) => record.topic === topic).map(retimeTick)
        let offset = 0
        for (let second = seconds - 1; second >= 0; second--) {
          const timestamp = now - second * 1000
          const eventAt = new Date(timestamp).toISOString()
          for (const tick of templates) log.push({ ...tick(eventAt, eventAt, timestamp), offset: String(offset++) })
        }
      }
      log.push(...features)
      yield* TestClock.setTime(now)
      const transport = new RetainedLogTransport(log, Object.values(source.topics))
      const hints = yield* makeMarketHints('a'.repeat(40), '96d77600-414a-4211-9342-f3a986254fbc')
      const release = yield* Deferred.make<void>()
      const ready = yield* Deferred.make<void>()
      const delivered = yield* Deferred.make<void>()
      const hintSequences: number[] = []
      yield* hints
        .serve((event) =>
          Effect.gen(function* () {
            hintSequences.push(event.sequence)
            if (hintSequences.length === 1) yield* Deferred.await(release)
            else yield* Deferred.succeed(delivered, undefined)
          }),
        )
        .pipe(Effect.forkScoped)
      const began = performance.now()
      const projection = yield* makeKafkaMarketProjection(config, [source], () => transport, undefined, undefined, {
        changed: (reason) =>
          hints
            .changed(reason)
            .pipe(
              Effect.andThen(
                reason === MarketChangeReason.Ready
                  ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
      })
      yield* Deferred.await(ready)
      const bootstrapElapsedMs = performance.now() - began
      const cut = yield* projection.read
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
      expect(snapshot.manifest.candidateExclusions).toEqual([])
      const requestedStarts = new Map(transport.requested.map((position) => [position.topic, BigInt(position.offset)]))
      expect(transport.deliveredRecords).toBe(
        log.filter((record) => BigInt(record.offset) >= (requestedStarts.get(record.topic) ?? 0n)).length,
      )
      expect(transport.maximumQueuedRecords).toBe(256)
      expect([...cut.projection.quoteHistory.values()].every((history) => history.length <= 512)).toBe(true)
      expect([...cut.projection.tradeHistory.values()].every((history) => history.length <= 512)).toBe(true)
      expect(hintSequences).toHaveLength(1)
      const heldFirst = hintSequences[0]
      expect(heldFirst).toBeGreaterThanOrEqual(1)
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(delivered)
      expect(hintSequences).toEqual([heldFirst, transport.deliveredRecords + 2])
      yield* Effect.logInfo('Simulated retained-log bootstrap measurement', {
        boundary:
          'in-memory timestamp lookup and a fixture queue capped at 256; excludes broker, network, SQL and SDK buffering',
        rateModel: 'one quote and one trade per second per sampled fixture symbol; not the measured live peak',
        sourceUniverseSymbols: source.symbols.length,
        sampledTickSymbols: new Set(fixture.snapshot.quotes.map((quote) => quote.symbol)).size,
        retainedRecords: log.length,
        consumedRecords: transport.deliveredRecords,
        consumedRawBytes: transport.deliveredRawBytes,
        maximumFixtureQueuedRecords: transport.maximumQueuedRecords,
        bootstrapElapsedMs,
        deliveredHints: hintSequences.length,
      })
    }),
  )
}, 30_000)

test('native retention observes the trading consumer cut, including rejected records and repeated deliveries', async () => {
  await program(
    Effect.gen(function* () {
      const transport = new FakeTransport()
      const captured: NativeArrivalObservation[] = []
      let captureEpoch: string | undefined
      const market = yield* makeKafkaMarketProjection(
        config,
        [universe],
        (_config, _epoch, identity, bytes) => {
          expect(identity).toBe(true)
          expect(bytes).toBe(true)
          return transport
        },
        undefined,
        (bootstrap, sources) =>
          Effect.sync(() => {
            captureEpoch = bootstrap.epoch
            expect(sources).toEqual([universe])
            return {
              flush: Effect.void,
              observe: (record) =>
                Effect.sync(() => {
                  captured.push(record)
                }),
              status: () => ({
                captureId: '0'.repeat(64),
                status: 'RECORDING',
                observedConsumerSequence: captured.length,
                durableConsumerSequence: 0,
                queuedCompressedBytes: 0,
                failure: null,
                failureSnapshot: null,
              }),
            }
          }),
        undefined,
        { windows: [{ startMs: 0, untilMs: 0 + 120_000 }] },
      )
      yield* TestClock.adjust(1_000)
      const record = {
        topic: 'quotes',
        partition: 0,
        offset: '0',
        timestampMs: 900,
        leaderEpoch: 1,
        ...decodeKafkaTransportValue(Buffer.from('{'), true, true),
      }
      transport.send(record)
      transport.send(record)
      yield* TestClock.adjust(1_000)
      expect(captured).toHaveLength(2)
      expect(captured.map((record) => record.consumerSequence)).toEqual([1, 2])
      expect(captured.map((record) => record.disposition)).toEqual([
        CaptureDisposition.Rejected,
        CaptureDisposition.Ignored,
      ])
      expect(captured.map((record) => record.record.rawValue)).toEqual([Buffer.from('{'), Buffer.from('{')])
      expect(captured[0]?.availableAtMs).toBe(captured[1]?.availableAtMs)
      if (captureEpoch === undefined) throw new Error('Missing native capture epoch')
      expect((yield* market.status).epoch).toBe(captureEpoch)
    }),
  )
})

test('failed native retention releases Kafka consumption and preserves incomplete evidence across epoch recovery', async () => {
  const transports: FakeTransport[] = []
  const captures: NativeArrivalCapture[] = []
  const chunks: NativeArrivalChunk[] = []
  const ends: NativeArrivalEnd[] = []
  await program(
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>()
      const failWriter = yield* Deferred.make<void>()
      let appendCalls = 0
      const market = yield* makeKafkaMarketProjection(
        config,
        [universe],
        () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        },
        undefined,
        (bootstrap, sources) =>
          Effect.gen(function* () {
            const build = nativeArrivalEpochFixture.build
            const capture = yield* makeNativeArrivalJournal(
              {
                ...nativeArrivalEpochFixture,
                captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                bootstrap,
                sources,
              },
              {
                begin: () => Effect.void,
                append: (batch) =>
                  Effect.gen(function* () {
                    if (++appendCalls === 1) {
                      yield* Deferred.succeed(writing, undefined)
                      yield* Deferred.await(failWriter)
                      return yield* Effect.die('synthetic native writer defect')
                    }
                    chunks.push(...batch)
                  }),
                end: (end) => Effect.sync(() => void ends.push(end)),
              },
              { chunkBytes: 1, queueBytes: 700 },
            )
            captures.push(capture)
            return capture
          }),
        undefined,
        { windows: [{ startMs: 0, untilMs: 0 + 120_000 }] },
      )
      yield* TestClock.adjust(1_000)
      const first = transports[0]
      const capture = captures[0]
      if (first === undefined || capture === undefined) throw new Error('missing initial consumer capture')
      const initial = yield* market.read
      // Malformed records exercise exact delivery retention, not market-content validity or freshness.
      const record = (offset: string): KafkaConsumedRecord => ({
        topic: 'quotes',
        partition: 0,
        offset,
        timestampMs: 900,
        leaderEpoch: 1,
        ...decodeKafkaTransportValue(Buffer.from('{'), true, true),
      })
      first.send(record('0'))
      yield* Deferred.await(writing)
      first.send(record('1'))
      yield* TestClock.adjust(1_000)
      expect(capture.status()).toMatchObject({
        status: 'RECORDING',
        observedConsumerSequence: 2,
        durableConsumerSequence: 0,
      })
      yield* Deferred.succeed(failWriter, undefined)
      yield* TestClock.adjust(1_000)
      first.send(record('2'))
      yield* TestClock.adjust(1_000)
      expect(capture.status()).toMatchObject({
        status: 'INCOMPLETE',
        observedConsumerSequence: 3,
        durableConsumerSequence: 0,
      })
      expect((yield* market.read).projection.epoch).toBe(initial.projection.epoch)
      expect((yield* market.readForLiquidation).consumerSequence).toBe(3)
      expect(transports).toHaveLength(1)
      first.invalidated?.(new Error('synthetic assignment replacement'))
      expect(Exit.isFailure(yield* Effect.exit(market.read))).toBe(true)
      yield* TestClock.adjust(3_000)
      expect(transports).toHaveLength(2)
      expect(captures).toHaveLength(2)
      expect((yield* market.read).projection.epoch).not.toBe(initial.projection.epoch)
      expect(captures[1]?.status()).toMatchObject({
        status: 'RECORDING',
        observedConsumerSequence: 0,
        durableConsumerSequence: 0,
      })
      expect(captures[1]?.status().captureId).not.toBe(capture.status().captureId)
      expect(ends).toHaveLength(1)
      expect(ends[0]).toMatchObject({
        captureId: capture.status().captureId,
        status: 'INCOMPLETE',
        observedConsumerSequence: 3,
        durableConsumerSequence: 1,
      })
      expect(chunks).toHaveLength(1)
      expect(chunks[0]?.header.lastConsumerSequence).toBe(1)
      expect(chunks[0]?.header.captureId).toBe(capture.status().captureId)
      expect(ends[0]?.lastChunkHash).toBe(chunks[0]?.contentHash)
      const sealedEnd = structuredClone(ends[0])
      const sealedStatus = structuredClone(capture.status())
      const sealedChunk = structuredClone(chunks[0])
      transports[1]?.send(record('0'))
      yield* TestClock.adjust(1_000)
      expect(captures[1]?.status()).toMatchObject({
        status: 'RECORDING',
        observedConsumerSequence: 1,
        durableConsumerSequence: 1,
      })
      expect(chunks).toHaveLength(2)
      expect(chunks[1]?.header.captureId).toBe(captures[1]?.status().captureId)
      expect(ends[0]?.status).toBe('INCOMPLETE')
      yield* TestClock.adjust('60 seconds')
      expect(ends).toHaveLength(1)
      expect(ends[0]).toEqual(sealedEnd)
      expect(capture.status()).toEqual(sealedStatus)
      expect(chunks[0]).toEqual(sealedChunk)
    }),
  )
  expect(ends.map((end) => end.status)).toEqual(['INCOMPLETE', 'STOPPED'])
  expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
})

test('stalled native retention under fail-incomplete keeps live Kafka projection advancing while default backpressure pauses delivery', async () => {
  const quoteTemplate = barsAndTicks.find((record) => record.topic === source.topics.quotes)
  if (quoteTemplate === undefined) throw new Error('Missing quote fixture')
  const makeQuote = (offset: number, nowMs: number): KafkaConsumedRecord => {
    const eventAt = new Date(nowMs - 500 + offset).toISOString()
    const timed = retimeTick(quoteTemplate)(eventAt, eventAt, nowMs - 500 + offset)
    return {
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offset),
      timestampMs: timed.timestampMs,
      leaderEpoch: 1,
      ...decodeKafkaTransportValue(Buffer.from(timed.value, 'utf8'), true, true),
    }
  }

  const runScenario = async (overflow: 'backpressure' | 'fail-incomplete') => {
    const chunks: NativeArrivalChunk[] = []
    const ends: NativeArrivalEnd[] = []
    let capture: NativeArrivalCapture | undefined
    let transport: FakeTransport | undefined
    const whileStalled = await program(
      Effect.gen(function* () {
        const now = Date.parse(fixture.query.observedAt)
        yield* TestClock.setTime(now)
        const writing = yield* Deferred.make<void>()
        const unblock = yield* Deferred.make<void>()
        const allDelivered = yield* Deferred.make<void>()
        let dataHints = 0
        const market = yield* makeKafkaMarketProjection(
          config,
          [universe],
          () => {
            transport = new FakeTransport()
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const journal = yield* makeNativeArrivalJournal(
                {
                  ...nativeArrivalEpochFixture,
                  captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                  bootstrap,
                  sources,
                },
                {
                  begin: () => Effect.void,
                  append: (batch) =>
                    Deferred.succeed(writing, undefined).pipe(
                      Effect.andThen(Deferred.await(unblock)),
                      Effect.andThen(Effect.sync(() => void chunks.push(...batch))),
                    ),
                  end: (end) => Effect.sync(() => void ends.push(end)),
                },
                { chunkBytes: 1, queueBytes: 1_500, overflow },
              )
              capture = journal
              return journal
            }),
          {
            changed: (reason) =>
              reason === MarketChangeReason.Data && ++dataHints === 20
                ? Deferred.succeed(allDelivered, undefined).pipe(Effect.asVoid)
                : Effect.void,
          },
          { windows: [{ startMs: now, untilMs: now + 120_000 }] },
        )
        yield* TestClock.adjust(1_000)
        if (transport === undefined || capture === undefined) throw new Error('missing transport or capture')
        transport.send(makeQuote(0, now + 1_000))
        yield* Deferred.await(writing)
        for (let offset = 1; offset < 20; offset++) transport.send(makeQuote(offset, now + 1_000))
        if (overflow === 'fail-incomplete') {
          yield* Deferred.await(allDelivered)
          while (capture.status().observedConsumerSequence < 20) yield* Effect.yieldNow
        } else {
          for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow
        }
        const cut = yield* market.read
        const liquidation = yield* market.readForLiquidation
        const captureStatus = capture.status()
        yield* Deferred.succeed(unblock, undefined)
        if (overflow === 'backpressure') {
          yield* Deferred.await(allDelivered)
          while (capture.status().observedConsumerSequence < 20) yield* Effect.yieldNow
        }
        return {
          consumerSequence: cut.consumerSequence,
          projectionSequence: cut.projection.sequence,
          liquidationConsumerSequence: liquidation.consumerSequence,
          latestQuoteOffset: cut.projection.quotes.get('AAPL')?.value.sourceOffset ?? null,
          captureStatus,
        }
      }),
    )
    return { whileStalled, chunks, ends }
  }

  const backpressured = await runScenario('backpressure')
  expect(backpressured.whileStalled.consumerSequence).toBeLessThan(20)
  expect(backpressured.whileStalled.captureStatus.status).toBe('RECORDING')
  expect(backpressured.ends).toHaveLength(1)
  expect(backpressured.ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 20,
    durableConsumerSequence: 20,
  })

  const bounded = await runScenario('fail-incomplete')
  expect(bounded.whileStalled.consumerSequence).toBe(20)
  expect(bounded.whileStalled.projectionSequence).toBe(20)
  expect(bounded.whileStalled.liquidationConsumerSequence).toBe(20)
  expect(bounded.whileStalled.latestQuoteOffset).toBe('19')
  expect(bounded.whileStalled.captureStatus.status).toBe('INCOMPLETE')
  expect(bounded.whileStalled.captureStatus.observedConsumerSequence).toBe(20)
  expect(bounded.whileStalled.captureStatus.durableConsumerSequence).toBe(0)
  expect(bounded.whileStalled.captureStatus.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
  expect(bounded.whileStalled.captureStatus.failure).not.toBeNull()
  expect(bounded.ends).toHaveLength(1)
  expect(bounded.ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 20,
  })
  expect(bounded.ends[0]?.durableConsumerSequence).toBeLessThan(20)
})

describe('bounded native arrival capture deadline', () => {
  const quoteTemplate = barsAndTicks.find((record) => record.topic === source.topics.quotes)
  if (quoteTemplate === undefined) throw new Error('Missing quote fixture')
  const makeQuote = (offset: number, nowMs: number, captureRaw = true): KafkaConsumedRecord => {
    const eventAt = new Date(nowMs - 500 + offset).toISOString()
    const timed = retimeTick(quoteTemplate)(eventAt, eventAt, nowMs - 500 + offset)
    return {
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offset),
      timestampMs: timed.timestampMs,
      leaderEpoch: 1,
      ...decodeKafkaTransportValue(Buffer.from(timed.value, 'utf8'), captureRaw, captureRaw),
    }
  }

  test('seals the on-time continuous prefix at deadline, ignores post-expiry deliveries, and keeps projection reads and recovery running without raw-byte capture', async () => {
    const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> = []
    const transports: FakeTransport[] = []
    const captures: NativeArrivalCapture[] = []
    const epochs: NativeArrivalEpoch[] = []
    const chunks: NativeArrivalChunk[] = []
    const ends: NativeArrivalEnd[] = []
    let expiredNotifications = 0
    let dataHints = 0
    const now = Date.parse(fixture.query.observedAt)
    const untilMs = now + 5_000

    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(now)
        const expired = yield* Deferred.make<void>()
        const market = yield* makeKafkaMarketProjection(
          config,
          [universe],
          (_config, _epoch, captureRawIdentity = false, captureRawValues = false) => {
            rawSelections.push({ captureRawIdentity, captureRawValues })
            const transport = new FakeTransport()
            transports.push(transport)
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const epoch: NativeArrivalEpoch = {
                ...nativeArrivalEpochFixture,
                captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                bootstrap,
                sources,
              }
              const journal = yield* makeNativeArrivalJournal(
                epoch,
                {
                  begin: () => Effect.void,
                  append: (batch) => Effect.sync(() => void chunks.push(...batch)),
                  end: (end) => Effect.sync(() => void ends.push(end)),
                },
                { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
              )
              captures.push(journal)
              epochs.push(epoch)
              return journal
            }),
          {
            changed: (reason) =>
              Effect.sync(() => {
                if (reason === MarketChangeReason.Data) dataHints += 1
              }),
          },
          {
            windows: [{ startMs: untilMs - 60_000, untilMs }],
            onAllExpired: Effect.sync(() => {
              expiredNotifications += 1
            }).pipe(Effect.andThen(Deferred.succeed(expired, undefined)), Effect.asVoid),
          },
        )
        yield* TestClock.adjust('1 second')
        const first = transports[0]
        const capture = captures[0]
        const captureEpoch = epochs[0]
        if (first === undefined || capture === undefined || captureEpoch === undefined)
          throw new Error('missing initial transport or capture')
        expect(rawSelections).toEqual([{ captureRawIdentity: true, captureRawValues: true }])

        first.send(makeQuote(0, now + 1_000))
        first.send(makeQuote(1, now + 1_000))
        yield* TestClock.adjust('2 seconds')
        first.send(makeQuote(2, now + 3_000))
        while ((yield* market.read).consumerSequence < 3) yield* Effect.yieldNow
        expect(capture.status()).toMatchObject({ status: 'RECORDING', observedConsumerSequence: 3 })

        // Cross the exact deadline: capture freezes at 1..3, seals STOPPED, and notifies onAllExpired once.
        yield* TestClock.adjust('2 seconds')
        yield* Deferred.await(expired)
        expect(yield* Clock.currentTimeMillis).toBe(untilMs)
        expect(ends).toHaveLength(1)
        expect(ends[0]).toMatchObject({
          captureId: capture.status().captureId,
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          reason: null,
          consumerScopeCompleted: true,
        })
        expect(expiredNotifications).toBe(1)
        expect(capture.status()).toMatchObject({
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          queuedCompressedBytes: 0,
          failure: null,
        })
        const sealedRecords = chunks.flatMap((chunk) =>
          Result.getOrThrow(decodeNativeArrivalChunk(chunk, captureEpoch)),
        )
        expect(sealedRecords.map((record) => record.receipt.consumerSequence)).toEqual([1, 2, 3])
        expect(sealedRecords.every((record) => record.availableAtMs < untilMs)).toBe(true)

        // Post-expiry deliveries advance live projection, reads, liquidation cuts, checks, and hints without recording.
        yield* TestClock.adjust('1 second')
        first.send(makeQuote(3, now + 6_000))
        first.send(makeQuote(4, now + 6_000))
        while ((yield* market.read).consumerSequence < 5) yield* Effect.yieldNow
        yield* market.check
        const postExpiryCut = yield* market.read
        const postExpiryLiquidation = yield* market.readForLiquidation
        expect(postExpiryCut.consumerSequence).toBe(5)
        expect(postExpiryCut.projection.quotes.get('AAPL')?.value.sourceOffset).toBe('4')
        expect(postExpiryLiquidation.consumerSequence).toBe(5)
        expect(dataHints).toBe(5)
        expect(capture.status()).toMatchObject({
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          queuedCompressedBytes: 0,
        })
        expect(ends).toHaveLength(1)

        // A post-expiry epoch replacement must not reopen capture or request raw-byte capture.
        first.invalidated?.(new Error('synthetic post-expiry rebalance'))
        yield* TestClock.adjust('3 seconds')
        expect(transports).toHaveLength(2)
        expect(captures).toHaveLength(1)
        expect(rawSelections).toEqual([
          { captureRawIdentity: true, captureRawValues: true },
          { captureRawIdentity: false, captureRawValues: false },
        ])
        transports[1]?.send(makeQuote(0, now + 9_000, false))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow
        expect((yield* market.read).projection.quotes.get('AAPL')?.value.sourceOffset).toBe('0')
        expect(ends).toHaveLength(1)
        expect(expiredNotifications).toBe(1)
      }),
    )
    expect(ends).toHaveLength(1)
    expect(expiredNotifications).toBe(1)
  })

  test('delivery arriving at or after expiry before the deadline timer wakes is excluded from capture and triggers sealing without blocking projection', async () => {
    const chunks: NativeArrivalChunk[] = []
    const ends: NativeArrivalEnd[] = []
    let transport: FakeTransport | undefined
    let capture: NativeArrivalCapture | undefined
    let captureEpoch: NativeArrivalEpoch | undefined
    let expiredNotifications = 0
    const now = Date.parse(fixture.query.observedAt)
    const untilMs = now + 5_000
    let currentUnsafeMs = now + 1_000

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const real = yield* Clock.Clock
          const steppedClock: Clock.Clock = {
            currentTimeMillisUnsafe: () => currentUnsafeMs,
            currentTimeMillis: Effect.sync(() => currentUnsafeMs),
            currentTimeNanosUnsafe: () => BigInt(currentUnsafeMs) * 1_000_000n,
            currentTimeNanos: Effect.sync(() => BigInt(currentUnsafeMs) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: real.monotonicTimeNanos,
            sleep: (duration) => real.sleep(duration),
          }
          const market = yield* makeKafkaMarketProjection(
            config,
            [universe],
            () => {
              transport = new FakeTransport()
              return transport
            },
            undefined,
            (bootstrap, sources) =>
              Effect.gen(function* () {
                const build = nativeArrivalEpochFixture.build
                const epoch: NativeArrivalEpoch = {
                  ...nativeArrivalEpochFixture,
                  captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                  bootstrap,
                  sources,
                }
                const journal = yield* makeNativeArrivalJournal(
                  epoch,
                  {
                    begin: () => Effect.void,
                    append: (batch) => Effect.sync(() => void chunks.push(...batch)),
                    end: (end) => Effect.sync(() => void ends.push(end)),
                  },
                  { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
                )
                capture = journal
                captureEpoch = epoch
                return journal
              }),
            undefined,
            {
              windows: [{ startMs: untilMs - 60_000, untilMs }],
              onAllExpired: Effect.sync(() => {
                expiredNotifications += 1
              }),
            },
          ).pipe(Effect.provideService(Clock.Clock, steppedClock))

          while (!(yield* market.status).ready) yield* Effect.yieldNow
          if (transport === undefined || capture === undefined || captureEpoch === undefined)
            throw new Error('missing transport or capture')
          const activeEpoch = captureEpoch
          transport.send(makeQuote(0, currentUnsafeMs))
          while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow
          expect(capture.status()).toMatchObject({ status: 'RECORDING', observedConsumerSequence: 1 })

          // Jump the wall clock to the exact deadline before the real sleep timer fires, then deliver a record.
          currentUnsafeMs = untilMs
          transport.send(makeQuote(1, untilMs))
          while ((yield* market.read).consumerSequence < 2) yield* Effect.yieldNow
          while (ends.length === 0 || expiredNotifications === 0) yield* Effect.yieldNow

          expect((yield* market.read).projection.quotes.get('AAPL')?.value.sourceOffset).toBe('1')
          expect(ends).toHaveLength(1)
          expect(ends[0]).toMatchObject({
            status: 'STOPPED',
            observedConsumerSequence: 1,
            durableConsumerSequence: 1,
            reason: null,
            consumerScopeCompleted: true,
          })
          expect(expiredNotifications).toBe(1)
          const sealedRecords = chunks.flatMap((chunk) =>
            Result.getOrThrow(decodeNativeArrivalChunk(chunk, activeEpoch)),
          )
          expect(sealedRecords.map((record) => record.receipt.consumerSequence)).toEqual([1])
        }),
      ),
    )
    expect(ends).toHaveLength(1)
    expect(expiredNotifications).toBe(1)
  })

  test.each(['deadline-first', 'shutdown-first'] as const)(
    'shutdown racing expiry (%s) seals idempotently exactly once and awaits in-flight finalization',
    async (raceOrder) => {
      const chunks: NativeArrivalChunk[] = []
      const ends: NativeArrivalEnd[] = []
      let transport: FakeTransport | undefined
      let expiredNotifications = 0
      const now = Date.parse(fixture.query.observedAt)
      const untilMs = now + 5_000

      await program(
        Effect.gen(function* () {
          yield* TestClock.setTime(now)
          const endStarted = yield* Deferred.make<void>()
          const releaseEnd = yield* Deferred.make<void>()
          const projectionScope = yield* Scope.make()
          const market = yield* makeKafkaMarketProjection(
            config,
            [universe],
            () => {
              transport = new FakeTransport()
              return transport
            },
            undefined,
            (bootstrap, sources) =>
              makeNativeArrivalJournal(
                {
                  ...nativeArrivalEpochFixture,
                  captureId: Result.getOrThrow(
                    nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, sources),
                  ),
                  bootstrap,
                  sources,
                },
                {
                  begin: () => Effect.void,
                  append: (batch) => Effect.sync(() => void chunks.push(...batch)),
                  end: (end) =>
                    Deferred.succeed(endStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseEnd)),
                      Effect.andThen(Effect.sync(() => void ends.push(end))),
                    ),
                },
                { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
              ),
            undefined,
            {
              windows: [{ startMs: untilMs - 60_000, untilMs }],
              onAllExpired: Effect.sync(() => {
                expiredNotifications += 1
              }),
            },
          ).pipe(Effect.provideService(Scope.Scope, projectionScope))

          yield* TestClock.adjust('1 second')
          if (transport === undefined) throw new Error('missing transport')
          transport.send(makeQuote(0, now + 1_000))
          while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow

          const shutdownDone = yield* Deferred.make<void>()
          if (raceOrder === 'deadline-first') {
            yield* TestClock.adjust('4 seconds')
            yield* Deferred.await(endStarted)
            const closing = yield* Scope.close(projectionScope, Exit.void).pipe(
              Effect.andThen(Deferred.succeed(shutdownDone, undefined)),
              Effect.forkChild,
            )
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
            expect(yield* Deferred.isDone(shutdownDone)).toBe(false)
            expect(expiredNotifications).toBe(0)
            yield* Deferred.succeed(releaseEnd, undefined)
            yield* Fiber.join(closing)
          } else {
            const closing = yield* Scope.close(projectionScope, Exit.void).pipe(
              Effect.andThen(Deferred.succeed(shutdownDone, undefined)),
              Effect.forkChild,
            )
            yield* Deferred.await(endStarted)
            yield* TestClock.adjust('4 seconds')
            expect(yield* Deferred.isDone(shutdownDone)).toBe(false)
            yield* Deferred.succeed(releaseEnd, undefined)
            yield* Fiber.join(closing)
          }

          expect(ends).toHaveLength(1)
          expect(ends[0]).toMatchObject({
            status: 'STOPPED',
            observedConsumerSequence: 1,
            durableConsumerSequence: 1,
            reason: null,
            consumerScopeCompleted: raceOrder === 'deadline-first',
          })
          expect(expiredNotifications).toBe(raceOrder === 'deadline-first' ? 1 : 0)
        }),
      )
      expect(ends).toHaveLength(1)
    },
  )

  test.each([0, 60_000] as const)(
    'already expired boot (+%sms past deadline) skips raw-byte capture and never opens a journal',
    async (pastMs) => {
      const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> = []
      let transport: FakeTransport | undefined
      let captureFactoryCalls = 0
      let expiredNotifications = 0
      const now = Date.parse(fixture.query.observedAt)
      const untilMs = now - pastMs

      await program(
        Effect.gen(function* () {
          yield* TestClock.setTime(now)
          const market = yield* makeKafkaMarketProjection(
            config,
            [universe],
            (_config, _epoch, captureRawIdentity = false, captureRawValues = false) => {
              rawSelections.push({ captureRawIdentity, captureRawValues })
              transport = new FakeTransport()
              return transport
            },
            undefined,
            () => {
              captureFactoryCalls += 1
              return Effect.die('captureFactory must not be called for an expired-at-start run')
            },
            undefined,
            {
              windows: [{ startMs: untilMs - 60_000, untilMs }],
              onAllExpired: Effect.sync(() => {
                expiredNotifications += 1
              }),
            },
          )
          yield* TestClock.adjust('1 second')
          expect(rawSelections).toEqual([{ captureRawIdentity: false, captureRawValues: false }])
          expect(captureFactoryCalls).toBe(0)
          expect(expiredNotifications).toBe(1)
          if (transport === undefined) throw new Error('missing transport')
          transport.send(makeQuote(0, now + 1_000, false))
          while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow
          expect((yield* market.read).projection.quotes.get('AAPL')?.value.sourceOffset).toBe('0')
        }),
      )
      expect(captureFactoryCalls).toBe(0)
      expect(expiredNotifications).toBe(1)
    },
  )

  test('stalled persistence at deadline respects the five-second finalization bound, never fabricates STOPPED, and never blocks live projection reads', async () => {
    const ends: NativeArrivalEnd[] = []
    let transport: FakeTransport | undefined
    let capture: NativeArrivalCapture | undefined
    let expiredNotifications = 0
    const now = Date.parse(fixture.query.observedAt)
    const untilMs = now + 5_000

    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(now)
        const appendEntered = yield* Deferred.make<void>()
        const market = yield* makeKafkaMarketProjection(
          config,
          [universe],
          () => {
            transport = new FakeTransport()
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const journal = yield* makeNativeArrivalJournal(
                {
                  ...nativeArrivalEpochFixture,
                  captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                  bootstrap,
                  sources,
                },
                {
                  begin: () => Effect.void,
                  append: () => Deferred.succeed(appendEntered, undefined).pipe(Effect.andThen(Effect.never)),
                  end: (end) => Effect.sync(() => void ends.push(end)),
                },
                { chunkBytes: 1, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
              )
              capture = journal
              return journal
            }),
          undefined,
          {
            windows: [{ startMs: untilMs - 60_000, untilMs }],
            onAllExpired: Effect.sync(() => {
              expiredNotifications += 1
            }),
          },
        )
        yield* TestClock.adjust('1 second')
        if (transport === undefined || capture === undefined) throw new Error('missing transport or capture')
        transport.send(makeQuote(0, now + 1_000))
        yield* Deferred.await(appendEntered)

        // Hit the deadline while append is stalled; live projection and reads must keep advancing immediately.
        yield* TestClock.adjust('4 seconds')
        transport.send(makeQuote(1, untilMs))
        transport.send(makeQuote(2, untilMs))
        while ((yield* market.read).consumerSequence < 3) yield* Effect.yieldNow
        expect((yield* market.read).projection.quotes.get('AAPL')?.value.sourceOffset).toBe('2')
        expect((yield* market.readForLiquidation).consumerSequence).toBe(3)
        expect(ends).toHaveLength(0)

        // Before 5 seconds elapse, finalizer has not timed out yet; at 5 seconds it marks INCOMPLETE without STOPPED.
        yield* TestClock.adjust('4 seconds')
        expect(expiredNotifications).toBe(0)
        yield* TestClock.adjust('1 second')
        expect(expiredNotifications).toBe(1)
        expect(ends).toHaveLength(0)
        expect(capture.status()).toMatchObject({
          status: 'INCOMPLETE',
          observedConsumerSequence: 1,
          durableConsumerSequence: 0,
          failure: 'Native arrival finalization did not confirm a sealed prefix',
        })

        // Post-timeout deliveries continue advancing market reads without mutating the frozen capture sequence.
        transport.send(makeQuote(3, untilMs + 5_000))
        while ((yield* market.read).consumerSequence < 4) yield* Effect.yieldNow
        expect((yield* market.read).projection.quotes.get('AAPL')?.value.sourceOffset).toBe('3')
        expect(capture.status().observedConsumerSequence).toBe(1)
      }),
    )
    expect(ends).toHaveLength(0)
    expect(expiredNotifications).toBe(1)
  })

  test('rotates off-session epochs across early-close, overnight, holiday, and off-window reconnect without restarting or fabricating mid-stream journals', async () => {
    const rawSelections: Array<{ readonly captureRawIdentity: boolean; readonly captureRawValues: boolean }> = []
    const transports: FakeTransport[] = []
    const openedEpochs: Array<{
      readonly captureId: string
      readonly epoch: string
      readonly observedAtMs: number
      readonly captureEpoch: NativeArrivalEpoch
    }> = []
    const chunksByCapture = new Map<string, NativeArrivalChunk[]>()
    const ends: NativeArrivalEnd[] = []
    let windowClosedCount = 0
    let allExpiredCount = 0

    const bootMs = Date.parse('2026-12-24T12:30:00.000Z')
    const dec24StartMs = Date.parse('2026-12-24T12:45:00.000Z')
    const dec24RthEarlyCloseMs = Date.parse('2026-12-24T18:00:00.000Z')
    const dec24UntilMs = Date.parse('2026-12-24T22:05:00.000Z')
    const dec25HolidayMs = Date.parse('2026-12-25T15:00:00.000Z')
    const dec28StartMs = Date.parse('2026-12-28T12:45:00.000Z')
    const dec28UntilMs = Date.parse('2026-12-28T22:05:00.000Z')

    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(bootMs)
        const allExpired = yield* Deferred.make<void>()
        const market = yield* makeKafkaMarketProjection(
          config,
          [universe],
          (_config, _epoch, captureRawIdentity = false, captureRawValues = false) => {
            rawSelections.push({ captureRawIdentity, captureRawValues })
            const transport = new FakeTransport()
            transports.push(transport)
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const captureId = Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources))
              const captureEpoch: NativeArrivalEpoch = { ...nativeArrivalEpochFixture, captureId, bootstrap, sources }
              openedEpochs.push({
                captureId,
                epoch: bootstrap.epoch,
                observedAtMs: bootstrap.observedAtMs,
                captureEpoch,
              })
              chunksByCapture.set(captureId, [])
              return yield* makeNativeArrivalJournal(
                captureEpoch,
                {
                  begin: () => Effect.void,
                  append: (batch) => Effect.sync(() => void chunksByCapture.get(captureId)?.push(...batch)),
                  end: (end) => Effect.sync(() => void ends.push(end)),
                },
                { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
              )
            }),
          undefined,
          {
            windows: [
              { startMs: dec24StartMs, untilMs: dec24UntilMs },
              { startMs: dec28StartMs, untilMs: dec28UntilMs },
            ],
            onWindowClosed: Effect.sync(() => {
              windowClosedCount += 1
            }),
            onAllExpired: Effect.sync(() => {
              allExpiredCount += 1
            }).pipe(Effect.andThen(Deferred.succeed(allExpired, undefined)), Effect.asVoid),
          },
        ).pipe(Effect.provide(Logger.layer([])))

        // 1. Off-window boot before Dec 24 lead-in: zero capture, zero raw-byte hashing, live reads work.
        while (!(yield* market.status).ready) yield* Effect.yieldNow
        expect(rawSelections).toEqual([{ captureRawIdentity: false, captureRawValues: false }])
        expect(openedEpochs).toHaveLength(0)
        const preWindowTransport = transports[0]
        if (preWindowTransport === undefined) throw new Error('missing initial off-window transport')
        preWindowTransport.send(makeQuote(0, bootMs + 1_000, false))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow
        expect(openedEpochs).toHaveLength(0)

        // 2. Dec 24 lead-in (12:45Z): clean off-session epoch rotation into fresh original-capture epoch.
        yield* TestClock.adjust(`${dec24StartMs - bootMs} millis`)
        while (openedEpochs.length < 1 || !(yield* market.status).ready) yield* Effect.yieldNow
        expect(rawSelections).toEqual([
          { captureRawIdentity: false, captureRawValues: false },
          { captureRawIdentity: true, captureRawValues: true },
        ])
        const dec24Epoch = openedEpochs[0]
        const dec24Transport = transports[1]
        if (dec24Epoch === undefined || dec24Transport === undefined) throw new Error('missing Dec 24 epoch')
        expect(dec24Epoch.observedAtMs).toBe(dec24StartMs)
        expect((yield* market.status).epoch).toBe(dec24Epoch.epoch)

        // Deliver across native open (13:00Z), RTH early close (18:00Z — still capturing!), and native close (22:00Z).
        yield* TestClock.adjust(`${15 * 60_000} millis`)
        dec24Transport.send(makeQuote(10, Date.parse('2026-12-24T13:00:00.000Z')))
        yield* TestClock.adjust(`${dec24RthEarlyCloseMs - Date.parse('2026-12-24T13:00:00.000Z')} millis`)
        dec24Transport.send(makeQuote(11, dec24RthEarlyCloseMs))
        yield* TestClock.adjust(`${4 * 60 * 60_000} millis`)
        dec24Transport.send(makeQuote(12, Date.parse('2026-12-24T22:00:00.000Z')))
        while ((yield* market.read).consumerSequence < 3) yield* Effect.yieldNow
        expect(ends).toHaveLength(0)

        // 3. Dec 24 completion guard (22:05Z): seals Dec 24 STOPPED without rotating or stopping live projection.
        yield* TestClock.adjust(`${5 * 60_000} millis`)
        while (ends.length < 1) yield* Effect.yieldNow
        expect(ends[0]).toMatchObject({
          captureId: dec24Epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 3,
          durableConsumerSequence: 3,
          reason: null,
          consumerScopeCompleted: true,
        })
        expect(windowClosedCount).toBe(1)
        expect(allExpiredCount).toBe(0)

        // 4. Overnight + Christmas holiday (Dec 25): zero capture even across deliveries and an off-window reconnect.
        yield* TestClock.adjust(`${dec25HolidayMs - dec24UntilMs} millis`)
        dec24Transport.send(makeQuote(13, dec25HolidayMs))
        while ((yield* market.read).consumerSequence < 4) yield* Effect.yieldNow
        expect(openedEpochs).toHaveLength(1)
        dec24Transport.invalidated?.(new Error('holiday broker bounce'))
        yield* TestClock.adjust('2 seconds')
        while (transports.length < 3 || !(yield* market.status).ready) yield* Effect.yieldNow
        expect(rawSelections[2]).toEqual({ captureRawIdentity: false, captureRawValues: false })
        expect(openedEpochs).toHaveLength(1)
        const holidayTransport = transports[2]
        if (holidayTransport === undefined) throw new Error('missing holiday replacement transport')
        holidayTransport.send(makeQuote(14, dec25HolidayMs + 2_000, false))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow
        expect(openedEpochs).toHaveLength(1)

        // 5. Mon Dec 28 lead-in (12:45Z): clean off-session rotation into a brand-new independent epoch.
        const remainingToDec28 = dec28StartMs - (yield* Clock.currentTimeMillis)
        yield* TestClock.adjust(`${remainingToDec28} millis`)
        while (openedEpochs.length < 2 || !(yield* market.status).ready) yield* Effect.yieldNow
        expect(rawSelections[3]).toEqual({ captureRawIdentity: true, captureRawValues: true })
        const dec28Epoch = openedEpochs[1]
        const dec28Transport = transports[3]
        if (dec28Epoch === undefined || dec28Transport === undefined) throw new Error('missing Dec 28 epoch')
        expect(dec28Epoch.epoch).not.toBe(dec24Epoch.epoch)
        expect(dec28Epoch.captureId).not.toBe(dec24Epoch.captureId)
        expect(dec28Epoch.observedAtMs).toBe(dec28StartMs)

        yield* TestClock.adjust(`${15 * 60_000} millis`)
        dec28Transport.send(makeQuote(20, Date.parse('2026-12-28T13:00:00.000Z')))
        yield* TestClock.adjust(`${9 * 60 * 60_000} millis`)
        dec28Transport.send(makeQuote(21, Date.parse('2026-12-28T22:00:00.000Z')))
        while ((yield* market.read).consumerSequence < 2) yield* Effect.yieldNow

        // 6. Final window expiry (Dec 28 22:05Z): seals STOPPED and fires onAllExpired once.
        yield* TestClock.adjust(`${5 * 60_000} millis`)
        yield* Deferred.await(allExpired)
        expect(ends).toHaveLength(2)
        expect(ends[1]).toMatchObject({
          captureId: dec28Epoch.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 2,
          durableConsumerSequence: 2,
          reason: null,
          consumerScopeCompleted: true,
        })
        expect(allExpiredCount).toBe(1)

        // 7. Verify cache provenance on both sealed epochs: each replays from an empty projection with exact sequences.
        for (const [index, expectedCount] of [
          [0, 3],
          [1, 2],
        ] as const) {
          const epochMeta = openedEpochs[index]!
          const records = (chunksByCapture.get(epochMeta.captureId) ?? []).flatMap((chunk) =>
            Result.getOrThrow(decodeNativeArrivalChunk(chunk, epochMeta.captureEpoch)),
          )
          expect(records).toHaveLength(expectedCount)
          expect(records[0]?.receipt.consumerSequence).toBe(1)
          let cursor: HistoricalMarketCursor = Result.getOrThrow(
            createHistoricalMarketCursor('a'.repeat(64), [universe], undefined, {
              runId: 'a'.repeat(64),
              sourceManifestHash: 'b'.repeat(64),
              deliveryModel: {
                schemaVersion: 'bayn.original-capture-arrivals.v1',
                description: 'test',
                tieBreak: 'availability-receipt-sequence',
                captureId: epochMeta.captureId,
                consumerEpoch: epochMeta.epoch,
                exportManifestHash: 'c'.repeat(64),
                intervalReceiptHash: 'd'.repeat(64),
                finalConsumerSequence: records.length,
              },
              marketSources: [universe],
            }),
          )
          for (const record of records) {
            cursor = Result.getOrThrow(advanceHistoricalMarketCursor(cursor, record))
          }
          expect(cursor.processedRecords).toBe(expectedCount)
        }
      }),
    )
    expect(allExpiredCount).toBe(1)
  })

  test('mid-session reconnect inside an active window seals its pre-reconnect epoch, opens a fresh epoch for the remainder, and still rotates for the next session', async () => {
    const transports: FakeTransport[] = []
    const openedEpochs: Array<{ readonly captureId: string; readonly epoch: string }> = []
    const chunksByCapture = new Map<string, NativeArrivalChunk[]>()
    const ends: NativeArrivalEnd[] = []
    const baseMs = Date.parse('2026-12-14T12:45:00.000Z')
    const w1UntilMs = Date.parse('2026-12-14T22:05:00.000Z')
    const w2StartMs = Date.parse('2026-12-15T12:45:00.000Z')
    const w2UntilMs = Date.parse('2026-12-15T22:05:00.000Z')

    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs)
        const allExpired = yield* Deferred.make<void>()
        const market = yield* makeKafkaMarketProjection(
          config,
          [universe],
          () => {
            const transport = new FakeTransport()
            transports.push(transport)
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const captureId = Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources))
              openedEpochs.push({ captureId, epoch: bootstrap.epoch })
              chunksByCapture.set(captureId, [])
              return yield* makeNativeArrivalJournal(
                { ...nativeArrivalEpochFixture, captureId, bootstrap, sources },
                {
                  begin: () => Effect.void,
                  append: (batch) => Effect.sync(() => void chunksByCapture.get(captureId)?.push(...batch)),
                  end: (end) => Effect.sync(() => void ends.push(end)),
                },
                { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
              )
            }),
          undefined,
          {
            windows: [
              { startMs: baseMs, untilMs: w1UntilMs },
              { startMs: w2StartMs, untilMs: w2UntilMs },
            ],
            onAllExpired: Deferred.succeed(allExpired, undefined).pipe(Effect.asVoid),
          },
        ).pipe(Effect.provide(Logger.layer([])))

        while (openedEpochs.length < 1 || !(yield* market.status).ready) yield* Effect.yieldNow
        transports[0]!.send(makeQuote(0, baseMs + 1_000))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow

        // Mid-session disconnect inside window 1 seals pre-reconnect epoch and recovers with a fresh capturing epoch.
        transports[0]!.invalidated?.(new Error('mid-session broker disconnect'))
        while (ends.length < 1) yield* Effect.yieldNow
        yield* TestClock.adjust('2 seconds')
        while (openedEpochs.length < 2 || !(yield* market.status).ready) yield* Effect.yieldNow
        expect(ends).toHaveLength(1)
        expect(ends[0]).toMatchObject({
          captureId: openedEpochs[0]!.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          consumerScopeCompleted: false,
        })
        expect(openedEpochs[1]!.captureId).not.toBe(openedEpochs[0]!.captureId)

        transports[1]!.send(makeQuote(1, baseMs + 5_000))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow

        // Close window 1 cleanly at 22:05Z.
        yield* TestClock.adjust(`${w1UntilMs - (yield* Clock.currentTimeMillis)} millis`)
        while (ends.length < 2) yield* Effect.yieldNow
        expect(ends[1]).toMatchObject({
          captureId: openedEpochs[1]!.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          consumerScopeCompleted: true,
        })

        // Advance overnight to window 2 (Dec 15 12:45Z): rotates cleanly into a 3rd independent epoch.
        yield* TestClock.adjust(`${w2StartMs - (yield* Clock.currentTimeMillis)} millis`)
        while (openedEpochs.length < 3 || !(yield* market.status).ready) yield* Effect.yieldNow
        transports[2]!.send(makeQuote(2, w2StartMs + 1_000))
        while ((yield* market.read).consumerSequence < 1) yield* Effect.yieldNow

        // Close window 2 cleanly at Dec 15 22:05Z.
        yield* TestClock.adjust(`${w2UntilMs - (yield* Clock.currentTimeMillis)} millis`)
        yield* Deferred.await(allExpired)
        expect(ends).toHaveLength(3)
        expect(ends[2]).toMatchObject({
          captureId: openedEpochs[2]!.captureId,
          status: 'STOPPED',
          observedConsumerSequence: 1,
          durableConsumerSequence: 1,
          consumerScopeCompleted: true,
        })
        expect(new Set(openedEpochs.map((entry) => entry.captureId)).size).toBe(3)
      }),
    )
  })
})

test('projection cuts preserve current offsets and fresh advancing outputs', async () => {
  await program(
    Effect.gen(function* () {
      const market = yield* makeKafkaMarketProjection(config, [universe], () => new FakeTransport())
      yield* TestClock.adjust(1000)
      const initial = yield* market.readForLiquidation
      expect(initial.consumerSequence).toBe(0)
      const position = initial.positions.find((row) => row.topic === 'quotes')
      if (position === undefined) throw new Error('missing quote position')
      const offsets = initial.projection.offsets as Map<string, string>
      const key = 'quotes:0'
      Object.assign(position, { offset: '10' })
      const runSync = Effect.runSyncWith(yield* Effect.context<never>())
      const read = () => runSync(market.readForLiquidation).positions
      yield* Effect.sync(() => {
        for (const last of ['9', '10', '12', '12', '8']) {
          offsets.set(key, last)
          const actual = read()
          const quote = actual.find((row) => row.topic === 'quotes')
          const advances = BigInt(last) >= 10n
          expect(quote?.offset).toBe(advances ? String(BigInt(last) + 1n) : '10')
          expect(quote === position).toBe(!advances)
          expect(actual).not.toBe(initial.positions)
        }
        offsets.set(key, '12')
        const first = read().find((row) => row.topic === 'quotes')
        const second = read().find((row) => row.topic === 'quotes')
        expect(first).not.toBe(second)
        Object.assign(first ?? {}, { offset: '999', topic: 'mutated-output' })
        expect(read().find((row) => row.topic === 'quotes')?.offset).toBe('13')
        Object.assign(position, { offset: '14' })
        expect(read().find((row) => row.topic === 'quotes')).toBe(position)
        for (const [base, last, expected] of [
          ['9007199254740992', '9007199254740992', '9007199254740993'],
          ['9223372036854775806', '9223372036854775806', '9223372036854775807'],
          ['9223372036854775807', '9223372036854775806', '9223372036854775807'],
        ] as const) {
          Object.assign(position, { offset: base })
          offsets.set(key, last)
          expect(read().find((row) => row.topic === 'quotes')?.offset).toBe(expected)
          expect(read().find((row) => row.topic === 'quotes')?.offset).toBe(expected)
        }
        offsets.delete(key)
        Object.defineProperty(position, 'offset', {
          configurable: true,
          enumerable: true,
          get: () => {
            throw new Error('missing last must not read base')
          },
        })
        expect(read().find((row) => row.topic === 'quotes')).toBe(position)
        Object.defineProperty(position, 'offset', { configurable: true, enumerable: true, writable: true, value: '0' })
      })
    }),
  )
})

test('projection cut offset coercions preserve failure and spread ordering', async () => {
  await program(
    Effect.gen(function* () {
      const market = yield* makeKafkaMarketProjection(config, [universe], () => new FakeTransport())
      yield* TestClock.adjust(1000)
      const initial = yield* market.readForLiquidation
      const position = initial.positions.find((row) => row.topic === 'quotes')
      if (position === undefined) throw new Error('missing quote position')
      const offsets = initial.projection.offsets as Map<string, unknown>
      const calls: string[] = []
      const runSync = Effect.runSyncWith(yield* Effect.context<never>())
      const read = () => runSync(market.readForLiquidation)
      yield* Effect.sync(() => {
        offsets.set('quotes:0', 'invalid')
        Object.defineProperty(position, 'offset', {
          configurable: true,
          enumerable: true,
          get: () => {
            calls.push('base:get')
            return '0'
          },
        })
        expect(read).toThrow()
        expect(calls).toEqual([])
        let conversions = 0
        offsets.set('quotes:0', {
          [Symbol.toPrimitive]: () => {
            calls.push(`last:${++conversions}`)
            return conversions === 1 ? '2' : '3'
          },
        })
        Object.defineProperty(position, 'offset', {
          configurable: true,
          enumerable: true,
          get: () => {
            calls.push('base:get')
            return {
              [Symbol.toPrimitive]: () => {
                calls.push('base:convert')
                return '1'
              },
            }
          },
        })
        expect(read().positions.find((row) => row.topic === 'quotes')?.offset).toBe('4')
        expect(calls).toEqual(['last:1', 'base:get', 'base:convert', 'base:get', 'last:2'])
        calls.length = 0
        offsets.set('quotes:0', '3')
        Object.defineProperty(position, 'offset', {
          configurable: true,
          enumerable: true,
          get: () => {
            calls.push('base:get')
            return 'invalid'
          },
        })
        expect(read).toThrow()
        expect(calls).toEqual(['base:get'])
        Object.defineProperty(position, 'offset', { configurable: true, enumerable: true, writable: true, value: '0' })
        expect(read().positions.find((row) => row.topic === 'quotes')?.offset).toBe('4')
        offsets.set('quotes:0', 'invalid')
        expect(read).toThrow()
        offsets.set('quotes:0', '4')
        expect(read().positions.find((row) => row.topic === 'quotes')?.offset).toBe('5')
      })
    }),
  )
})

test('projection cuts follow replaced positions and reject an invalidated epoch', async () => {
  const transports: FakeTransport[] = []
  await program(
    Effect.gen(function* () {
      const market = yield* makeKafkaMarketProjection(config, [universe], () => {
        const transport = new FakeTransport()
        transports.push(transport)
        return transport
      })
      yield* TestClock.adjust(1000)
      const initial = yield* market.readForLiquidation
      ;(initial.projection.offsets as Map<string, string>).set('quotes:0', '9')
      expect((yield* market.readForLiquidation).positions.find((row) => row.topic === 'quotes')?.offset).toBe('10')
      const transport = transports[0]
      if (transport === undefined) throw new Error('missing transport')
      transport.drained = positions('20')
      yield* TestClock.adjust(1000)
      const replaced = yield* market.readForLiquidation
      expect(replaced.positions.find((row) => row.topic === 'quotes')?.offset).toBe('20')
      expect(replaced.deliveredPositions.every((row) => row.offset === '0')).toBeTrue()
      transport.invalidated?.(new Error('replace test epoch'))
      expect(Result.isFailure(yield* market.readForLiquidation.pipe(Effect.result))).toBe(true)
      yield* TestClock.adjust(3000)
      const recovered = yield* market.readForLiquidation
      expect(recovered.projection.epoch).not.toBe(initial.projection.epoch)
      expect(recovered.positions.every((row) => row.offset === '0')).toBe(true)
      expect(transports.length).toBe(2)
    }),
  )
})

test('Kafka capture hashes exact bytes before UTF8 replacement and distinguishes tombstones from empty payloads', () => {
  const left = decodeKafkaTransportValue(Buffer.from([0x80]), true)
  const right = decodeKafkaTransportValue(Buffer.from([0x81]), true)
  expect(left.value).toBe(right.value)
  expect(left.rawValueSha256).not.toBe(right.rawValueSha256)
  expect(left.rawValueSha256).toBe(sha256(Buffer.from([0x80])))
  expect(decodeKafkaTransportValue(Buffer.from('é'), true)).toEqual({
    value: 'é',
    rawValueSha256: sha256(Buffer.from('é')),
    rawByteLength: 2,
  })
  expect(decodeKafkaTransportValue(undefined, true)).toEqual({
    value: '',
    tombstone: true,
    rawValueSha256: null,
    rawByteLength: null,
  })
  expect(decodeKafkaTransportValue(Buffer.alloc(0), true)).toEqual({
    value: '',
    rawValueSha256: sha256(Buffer.alloc(0)),
    rawByteLength: 0,
  })
  expect(() => decodeKafkaTransportValue(undefined)).toThrow('Kafka market message has no payload')
  expect(decodeKafkaTransportValue(Buffer.from('é'))).toEqual({ value: 'é', rawByteLength: 2 })
  const binary = Buffer.from([0x80])
  expect(decodeKafkaTransportValue(binary, true, true).rawValue).toBe(binary)
  expect(decodeKafkaTransportValue(undefined, true, true).rawValue).toBeNull()
  expect(decodeKafkaTransportValue(Buffer.alloc(0), true, true).rawValue).toEqual(Buffer.alloc(0))
  expect(decodeKafkaTransportValue(binary, true).rawValue).toBeUndefined()
})

test('Kafka payload sizes are exact without enabling hashes or raw-value retention', () => {
  for (const bytes of [Buffer.from('é'), Buffer.from([0x80]), Buffer.alloc(0)]) {
    expect(decodeKafkaTransportValue(bytes)).toEqual({
      value: bytes.toString('utf-8'),
      rawByteLength: bytes.byteLength,
    })
  }
})

describe('Kafka bootstrap and scoped consumption', () => {
  test('live workers retain entry charts and warm only recent pricing history for disabled markets', async () => {
    const equity = { ...universe, topics: { ...universe.topics, webullBars: 'webull' } }
    const crypto: StreamingUniverse = {
      universeId: 'crypto',
      universeSymbolHash: '1'.repeat(64),
      symbols: ['ETH/USD'],
      topics: { bars: 'crypto', quotes: 'crypto', trades: 'crypto', features: 'crypto-features' },
    }
    const bounds = [
      ...positions('100'),
      { topic: 'webull', partition: 0, offset: '100' },
      ...['crypto', 'crypto-features'].map((topic) => ({
        topic,
        partition: 0,
        offset: '100',
      })),
    ]
    const transport = new FakeTransport()
    const seeks: { topics: readonly string[]; timestamp: bigint }[] = []
    transport.offsets = async (topics, timestamp) => {
      if (timestamp >= 0n) seeks.push({ topics, timestamp })
      return bounds
        .filter((position) => topics.includes(position.topic))
        .map((position) => ({ ...position, offset: timestamp === -1n ? position.offset : '0' }))
    }
    const consume = transport.consume
    let requested: readonly KafkaPartitionPosition[] = []
    transport.consume = async (starts, invalidated, progressed) => {
      requested = starts
      transport.drained = starts
      return consume(starts, invalidated, progressed)
    }
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-10-29T01:00:03.000Z'))
        const projection = yield* makeKafkaMarketProjection(config, [equity, crypto], () => transport)
        yield* TestClock.adjust('1 second')
        expect(seeks).toEqual([
          { topics: ['bars'], timestamp: BigInt(Date.parse('2026-10-28T18:29:55.000Z')) },
          { topics: ['quotes'], timestamp: BigInt(Date.parse('2026-10-29T00:59:43.000Z')) },
          { topics: ['trades'], timestamp: BigInt(Date.parse('2026-10-29T00:29:50.000Z')) },
          { topics: ['features'], timestamp: BigInt(Date.parse('2026-10-29T00:29:55.000Z')) },
          {
            topics: ['webull', 'crypto', 'crypto-features'],
            timestamp: BigInt(Date.parse('2026-10-29T00:57:55.000Z')),
          },
        ])
        expect(requested.filter((position) => ['quotes', 'trades'].includes(position.topic))).toEqual(
          bounds
            .filter((position) => ['quotes', 'trades'].includes(position.topic))
            .map((position) => ({ ...position, offset: '0' })),
        )
        expect(
          requested
            .filter((position) => !['quotes', 'trades'].includes(position.topic))
            .every((position) => position.offset === '0'),
        ).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        transport.drained = bounds.map((position) => ({
          ...position,
          offset: ['crypto', 'webull'].includes(position.topic) ? '99' : position.offset,
        }))
        yield* TestClock.adjust('1 second')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        transport.drained = bounds.map((position) => ({
          ...position,
          offset: position.topic === 'webull' ? '99' : position.offset,
        }))
        yield* TestClock.adjust('1 second')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        transport.drained = bounds
        yield* TestClock.adjust('1 second')
        const cut = yield* projection.read
        expect(cut.projection.quotes.size).toBe(0)
        expect(kafkaBootstrapComplete(cut.bootstrap, cut.positions)).toBe(true)
        yield* TestClock.adjust('6 seconds')
        expect((yield* projection.read).projection.epoch).toBe(cut.projection.epoch)
        expect(transport.closeCount).toBe(0)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('explicit historical diagnostics retain equity and disabled-market history', async () => {
    const equity = { ...universe, topics: { ...universe.topics, webullBars: 'webull' } }
    const crypto: StreamingUniverse = {
      universeId: 'crypto',
      universeSymbolHash: '1'.repeat(64),
      symbols: ['ETH/USD'],
      topics: { bars: 'crypto', quotes: 'crypto', trades: 'crypto', features: 'crypto-features' },
    }
    const topics = [...Object.values(equity.topics), 'crypto', 'crypto-features']
    const bounds = (offset: string) => topics.map((topic) => ({ topic, partition: 0, offset }))
    const transport = new FakeTransport()
    const seeks: { topics: readonly string[]; timestamp: bigint }[] = []
    transport.offsets = async (topics, timestamp) => {
      if (timestamp >= 0n) seeks.push({ topics, timestamp })
      return bounds(timestamp === -1n ? '100' : '0')
    }
    const consume = transport.consume
    let requested: readonly KafkaPartitionPosition[] = []
    transport.consume = async (starts, invalidated, progressed) => {
      requested = starts
      transport.drained = starts
      return consume(starts, invalidated, progressed)
    }
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [equity, crypto], () => transport, 0)
        yield* TestClock.adjust('1 second')
        expect(seeks).toEqual([{ topics, timestamp: 0n }])
        expect(requested).toEqual(bounds('0').toSorted((a, b) => a.topic.localeCompare(b.topic)))
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        transport.drained = bounds('100')
        yield* TestClock.adjust('1 second')
        expect(kafkaBootstrapComplete((yield* projection.read).bootstrap, bounds('100'))).toBe(true)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('rebuilds retained RTH history without a new lookback wait or backdated availability', async () => {
    const bootAtMs = Date.parse(fixture.query.observedAt) + 1000
    const records = retainedLog
      .map(({ rawByteLength: _rawByteLength, ...record }) => record)
      .sort(
        (a, b) =>
          a.topic.localeCompare(b.topic) || a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)),
      )
    const delayedBars = records.filter((record) => record.topic === source.topics.bars)
    if (delayedBars.length === 0) throw new Error('retained bar fixture is empty')
    const tickTopics = [source.topics.quotes, source.topics.trades]
    const ticks = records.filter((record) => tickTopics.includes(record.topic))
    const transport = new FakeTransport()
    transport.drained = undefined
    transport.queue = records.filter(
      (record) => record.topic !== source.topics.bars && !tickTopics.includes(record.topic),
    )
    transport.offsets = async (topics, timestamp) => {
      transport.lookups.push(timestamp)
      return fixture.cut.positions
        .filter((position) => topics.includes(position.topic))
        .map((position) => ({
          ...position,
          offset: timestamp === -1n ? position.offset : '0',
        }))
    }
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(bootAtMs)
        const projection = yield* makeKafkaMarketProjection(config, [source], () => transport)
        yield* TestClock.adjust('1 second')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        for (const record of delayedBars) transport.send(record)
        yield* TestClock.adjust('1 second')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        const awaitingQuotes = yield* projection.readForLiquidation
        expect(awaitingQuotes.projection.quotes.size).toBe(0)
        expect(
          Result.isFailure(
            constructStreamingSnapshot(awaitingQuotes, {
              ...fixture.query,
              observedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
            }),
          ),
        ).toBe(true)
        const nextOffsets = new Map(
          fixture.cut.positions.map((position) => [`${position.topic}:${position.partition}`, BigInt(position.offset)]),
        )
        const timestamp = yield* Clock.currentTimeMillis
        const at = new Date(timestamp).toISOString()
        for (const record of ticks) {
          const key = `${record.topic}:${record.partition}`
          const offset = nextOffsets.get(key)
          if (offset === undefined) throw new Error('tick partition missing')
          nextOffsets.set(key, offset + 1n)
          transport.send({ ...retimeTick(record)(at, at, timestamp), offset: String(offset) })
        }
        yield* TestClock.adjust('1 second')
        const cut = yield* projection.read
        const observedAtMs = yield* Clock.currentTimeMillis
        expect(observedAtMs - bootAtMs).toBe(3000)
        expect(kafkaBootstrapComplete(cut.bootstrap, cut.positions)).toBe(true)
        expect(transport.lookups).toContain(BigInt(Date.parse(fixture.query.rangeStartAt) - 5000))
        const snapshot = Result.getOrThrow(
          constructStreamingSnapshot(cut, { ...fixture.query, observedAt: new Date(observedAtMs).toISOString() }),
        )
        expect(snapshot.bars.map((bar) => Result.getOrThrow(featureBarContentHash(bar)))).toEqual(
          fixture.snapshot.bars.map((bar) => Result.getOrThrow(featureBarContentHash(bar))),
        )
        expect(snapshot.manifest.streaming.records.every((receipt) => receipt.availableAtMs >= bootAtMs)).toBe(true)
        expect(snapshot.manifest.streaming.features.every((receipt) => receipt.availableAtMs >= bootAtMs)).toBe(true)
        expect(snapshot.manifest.streaming.features.map(({ value }) => value)).toEqual(
          fixture.snapshot.manifest.streaming.features.map(({ value }) => value),
        )
        expect(
          Result.isFailure(
            constructStreamingSnapshot(cut, {
              ...fixture.query,
              observedAt: new Date(bootAtMs + 500).toISOString(),
            }),
          ),
        ).toBe(true)
        const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))).toEqual(snapshot)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test.each(['rejected', 'stalled'] as const)(
    'ephemeral projection needs no offset commits even when commits would be %s',
    async (commitFailure) => {
      const transports: FakeTransport[] = []
      let commitAttempts = 0
      await program(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
          const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
            const transport = new FakeTransport()
            transport.commit = () => {
              commitAttempts++
              return commitFailure === 'stalled'
                ? new Promise<void>(() => {})
                : Promise.reject(new Error('OffsetCommit coordinator unavailable'))
            }
            transports.push(transport)
            return transport
          })
          yield* TestClock.adjust('2 seconds')
          const initial = yield* projection.read
          const transport = transports[0]
          if (transport === undefined) throw new Error('transport missing')
          for (const offset of ['0', '1']) {
            const at = yield* Clock.currentTimeMillis
            transport.send({
              topic: 'quotes',
              partition: 0,
              offset,
              value: JSON.stringify({
                provider: 'alpaca',
                feed: 'iex',
                delayClass: 'real_time_exchange_only',
                marketSession: 'regular',
                channel: 'quotes',
                symbol: 'AAPL',
                eventTs: new Date(at).toISOString(),
                ingestTs: new Date(at).toISOString(),
                version: 2,
                payload: { t: new Date(at).toISOString(), bp: 100 + Number(offset), ap: 102, bs: 10, as: 10 },
              }),
              timestampMs: at,
              leaderEpoch: 1,
            })
            yield* TestClock.adjust('4 seconds')
          }
          const cut = yield* projection.read
          expect(cut.projection.epoch).toBe(initial.projection.epoch)
          expect(cut.projection.quotes.get('AAPL')?.value.bidPrice).toBe(101)
          expect(cut.positions.find((position) => position.topic === 'quotes')?.offset).toBe('2')
          expect(cut.projection.rejections.size).toBe(0)
          expect(transport.closeCount).toBe(0)
          expect(transports).toHaveLength(1)
          expect(commitAttempts).toBe(0)
        }),
      )
      expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
    },
  )

  test('exposes a liquidation cut during history rebuild and invalidates it immediately on reassignment', async () => {
    const transport = new FakeTransport()
    transport.offsets = async (topics, timestamp) =>
      positions('0')
        .filter((position) => topics.includes(position.topic))
        .map((position) => ({
          ...position,
          offset: timestamp === -1n && position.topic !== universe.topics.quotes ? '100' : '0',
        }))
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport)
        yield* TestClock.adjust('2 seconds')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        const cut = yield* projection.readForLiquidation
        expect(kafkaBootstrapComplete(cut.bootstrap, cut.positions)).toBe(false)
        transport.invalidated?.(new Error('assignment changed'))
        expect(Exit.isFailure(yield* Effect.exit(projection.readForLiquidation))).toBe(true)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('periodic measurements report lookup failure as unknown and close with their consumer scope', async () => {
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    const transport = new FakeTransport()
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport)
        yield* TestClock.adjust('2 seconds')
        transport.offsets = async () => {
          throw new AuthenticationError('private authentication detail')
        }
        yield* TestClock.adjust('30 seconds')
        expect(logs).toContainEqual([
          'Kafka market projection measurements',
          expect.objectContaining({
            bootstrapComplete: true,
            queuedRecords: 0,
            endOffsetLookupFailure: 'Kafka read failed',
            endOffsetLookupFailureCodes: ['PLT_KFK_AUTHENTICATION'],
            partitions: expect.arrayContaining(
              positions('0').map((position) => ({ ...position, endOffset: null, lagOffsets: null })),
            ),
          }),
        ])
        expect((yield* projection.read).projection.sequence).toBe(0)
        expect(transport.closeCount).toBe(0)
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('delivery measurements count ignored and rejected payloads and reset with the consumer epoch', async () => {
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    const transports: FakeTransport[] = []
    const payloads = [Buffer.from([0x80]), Buffer.from([0x80]), Buffer.alloc(0)]
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const market = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const first = transports[0]
        if (first === undefined) throw new Error('first transport missing')
        const firstEpoch = (yield* market.read).projection.epoch
        payloads.forEach((bytes, index) =>
          first.send({
            topic: 'quotes',
            partition: 0,
            offset: String(Math.max(0, index - 1)),
            timestampMs: 0,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(bytes),
          }),
        )
        first.send({ topic: 'quotes', partition: 0, offset: '2', value: '', timestampMs: 0, leaderEpoch: 1 })
        first.send({
          topic: 'quotes',
          partition: 0,
          offset: '3',
          value: '',
          timestampMs: 0,
          leaderEpoch: 1,
          rawByteLength: -1,
        })
        yield* TestClock.adjust('30 seconds')
        expect(logs).toContainEqual([
          'Kafka market projection measurements',
          expect.objectContaining({
            epoch: firstEpoch,
            sequence: 4,
            consumerSequence: 5,
            consumerKnownRawBytes: 2,
            consumerUnknownRawByteLengthRecords: 2,
            arrivalEnvelope: expect.objectContaining({
              schemaVersion: 'bayn.kafka-arrival-envelope.v1',
              valid: true,
              observedRecordCount: 5,
              knownRawBytes: 2,
              unknownRawByteLengthRecords: 2,
              windows: [1, 10, 100, 1000].map((windowMs) => ({
                windowMs,
                maximumAlignedWindowRecords: 5,
                maximumWindowRecordsUpperBound: 5,
                maximumAlignedWindowKnownRawBytes: 2,
                maximumWindowRawBytesUpperBound: null,
              })),
            }),
          }),
        ])
        first.invalidated?.(new Error('assignment changed'))
        yield* TestClock.adjust('3 seconds')
        const replacementEpoch = (yield* market.read).projection.epoch
        expect(replacementEpoch).not.toBe(firstEpoch)
        yield* TestClock.adjust('30 seconds')
        expect(logs).toContainEqual([
          'Kafka market projection measurements',
          expect.objectContaining({
            epoch: replacementEpoch,
            sequence: 0,
            consumerSequence: 0,
            consumerKnownRawBytes: 0,
            consumerUnknownRawByteLengthRecords: 0,
            arrivalEnvelope: expect.objectContaining({
              valid: true,
              firstObservedAtMs: null,
              lastObservedAtMs: null,
              observedRecordCount: 0,
              knownRawBytes: 0,
              unknownRawByteLengthRecords: 0,
              windows: [1, 10, 100, 1000].map((windowMs) => ({
                windowMs,
                maximumAlignedWindowRecords: 0,
                maximumWindowRecordsUpperBound: 0,
                maximumAlignedWindowKnownRawBytes: 0,
                maximumWindowRawBytesUpperBound: 0,
              })),
            }),
          }),
        ])
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(transports).toHaveLength(2)
    expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
  })

  test('an epoch failing before its first periodic report still finalizes its observed arrival burst', async () => {
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    const transports: FakeTransport[] = []
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const market = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const first = transports[0]
        if (first === undefined) throw new Error('first transport missing')
        const epoch = (yield* market.read).projection.epoch
        for (let index = 0; index < 3; index++)
          first.send({
            topic: 'quotes',
            partition: 0,
            offset: String(index),
            value: 'invalid-json',
            rawByteLength: 12,
            timestampMs: 0,
            leaderEpoch: 1,
          })
        yield* TestClock.adjust('1 second')
        first.invalidated?.(new Error('assignment changed'))
        yield* TestClock.adjust('3 seconds')
        expect(logs.some((entry) => Array.isArray(entry) && entry[0] === 'Kafka market projection measurements')).toBe(
          false,
        )
        expect(logs).toContainEqual([
          'Kafka market projection arrival measurements finalized',
          expect.objectContaining({
            epoch,
            consumerSequence: 3,
            arrivalEnvelope: expect.objectContaining({
              valid: true,
              observedRecordCount: 3,
              knownRawBytes: 36,
              unknownRawByteLengthRecords: 0,
              windows: [1, 10, 100, 1000].map((windowMs) => ({
                windowMs,
                maximumAlignedWindowRecords: 3,
                maximumWindowRecordsUpperBound: 3,
                maximumAlignedWindowKnownRawBytes: 36,
                maximumWindowRawBytesUpperBound: 36,
              })),
            }),
          }),
        ])
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
    expect(
      logs.filter(
        (entry) => Array.isArray(entry) && entry[0] === 'Kafka market projection arrival measurements finalized',
      ),
    ).toHaveLength(transports.length)
  })

  test.each(['rolling', 'technical'] as const)(
    '%s feature arrival receipts are emitted once after incorporation, excluding transport and semantic retries',
    async (family) => {
      const fixture: unknown = JSON.parse(
        readFileSync(new URL('../features/fixtures/observed-price-window-v1.json', import.meta.url), 'utf8'),
      )
      const feature =
        family === 'technical'
          ? Result.getOrThrow(decodeTechnicalMarketFeature(technicalFixture))
          : Result.getOrThrow(decodeRollingMarketFeature(fixture))
      const technicalTopic = 'torghut.technical-features.v1'
      const featureTopic = family === 'technical' ? technicalTopic : universe.topics.features
      const logMessage = family === 'technical' ? 'Kafka technical feature incorporated' : 'Kafka feature incorporated'
      const input = feature.material.inputs[0]
      if (input === undefined) throw new Error('fixture has no input')
      const featureUniverse = {
        ...universe,
        universeId: feature.material.universeId,
        universeSymbolHash: feature.material.universeSymbolHash,
        topics: {
          ...universe.topics,
          bars: input.sourceTopic,
          ...(family === 'technical' ? { technicalFeatures: technicalTopic } : {}),
        },
      }
      const logs: unknown[] = []
      const logger = Logger.make(({ message }) => logs.push(message))
      const transport = new FakeTransport()
      const bounds = Object.values(featureUniverse.topics).map((topic) => ({ topic, partition: 0, offset: '0' }))
      const requestedTopics: readonly string[][] = []
      const lookups = [...requestedTopics]
      transport.offsets = async (topics) => {
        lookups.push([...topics])
        return bounds.filter((position) => topics.includes(position.topic))
      }
      transport.drained = bounds
      await program(
        Effect.gen(function* () {
          yield* TestClock.setTime(feature.computedAtMs + 1000)
          const projection = yield* makeKafkaMarketProjection(config, [featureUniverse], () => transport)
          yield* TestClock.adjust('100 millis')
          const record = {
            topic: featureTopic,
            partition: 0,
            offset: '0',
            value: JSON.stringify(feature),
            timestampMs: feature.computedAtMs,
            leaderEpoch: 1,
          }
          transport.send(record)
          yield* TestClock.adjust('100 millis')
          expect((yield* projection.status).ready).toBe(true)
          transport.send(record)
          transport.send({ ...record, offset: '1' })
          yield* TestClock.adjust('1 second')
          const state = (yield* projection.read).projection
          expect((family === 'technical' ? state.technicalFeatures : state.features).get('AAPL')).toHaveLength(1)
          expect(lookups.slice(0, 2).every((topics) => topics.includes(featureTopic))).toBe(true)
          expect(lookups.slice(2).filter((topics) => topics.includes(featureTopic))).toHaveLength(1)
          expect(logs.filter((message) => Array.isArray(message) && message[0] === logMessage)).toEqual([
            [
              logMessage,
              expect.objectContaining({
                featureId: feature.featureId,
                computedAtMs: feature.computedAtMs,
                offset: '0',
                bootstrapEndOffset: '0',
                retainedAtBootstrap: false,
              }),
            ],
          ])
        }).pipe(Effect.provide(Logger.layer([logger]))),
      )
      expect(transport.closeCount).toBe(1)
    },
  )

  test('a slow optional lookup leaves the live projection and consumer running', async () => {
    const transport = new FakeTransport()
    let finishLookup: ((value: readonly KafkaPartitionPosition[]) => void) | undefined
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport)
        yield* TestClock.adjust('2 seconds')
        const original = yield* projection.read
        transport.offsets = () =>
          new Promise((resolve) => {
            finishLookup = resolve
          })
        yield* TestClock.adjust('33 seconds')
        expect(transport.closeCount).toBe(0)
        expect((yield* projection.read).projection.epoch).toBe(original.projection.epoch)
        expect(finishLookup).toBeDefined()
        finishLookup?.(positions('0'))
        yield* TestClock.adjust('1 second')
        expect((yield* projection.read).projection.epoch).toBe(original.projection.epoch)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('binds empty partitions and gaps without assuming contiguous message offsets', () => {
    const partitions = bootstrapKafkaPartitions(positions('10'), positions('100'), positions('-1'))
    expect(partitions.every((partition) => partition.startOffset === '100')).toBe(true)
    const evidence: KafkaBootstrapEvidence = {
      schemaVersion: 'bayn.kafka-bootstrap.v1',
      epoch: 'test',
      observedAtMs: 1,
      lowerTimestampMs: 0,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
      partitions,
    }
    expect(kafkaBootstrapComplete(evidence, positions('100'))).toBe(true)
    expect(kafkaBootstrapComplete(evidence, positions('99'))).toBe(false)
    expect(() => bootstrapKafkaPartitions(positions('11'), positions('100'), positions('10'))).toThrow('retention')
    expect(() => bootstrapKafkaPartitions(positions('10').slice(1), positions('100'), positions('10'))).toThrow(
      'partition set',
    )
  })

  test('replacement workers seek history, wait for barriers, and close an idle iterator exactly once', async () => {
    const transport = new FakeTransport()
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport)
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        yield* TestClock.adjust('2 seconds')
        const cut = yield* projection.read
        expect(cut.projection.sequence).toBe(0)
        expect(transport.lookups).toEqual([
          -2n,
          -1n,
          BigInt(Date.parse('2026-09-11T07:29:55Z')),
          BigInt(Date.parse('2026-09-11T13:59:42Z')),
          BigInt(Date.parse('2026-09-11T13:29:50Z')),
          BigInt(Date.parse('2026-09-11T13:29:55Z')),
        ])
        expect(cut.bootstrap.epoch).toBe(cut.projection.epoch)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('positions follow rejection incorporation and reassignment revokes readiness immediately', async () => {
    const transports: FakeTransport[] = []
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-09-11T14:00:02Z'))
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const transport = transports[0]
        if (transport === undefined) throw new Error('transport missing')
        const prior = yield* projection.read
        transport.send({
          topic: 'quotes',
          partition: 0,
          offset: '0',
          value: 'invalid JSON',
          timestampMs: yield* Clock.currentTimeMillis,
          leaderEpoch: 1,
        })
        yield* TestClock.adjust('2 seconds')
        const cut = yield* projection.read
        expect(cut.projection.rejections.size).toBe(1)
        expect(cut.positions.find((position) => position.topic === 'quotes')?.offset).toBe('1')
        expect(transport.commits).toHaveLength(0)
        transport.invalidated?.(new Error('reassigned'))
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        yield* TestClock.adjust('3 seconds')
        const replacement = yield* projection.read
        expect(replacement.projection.epoch).not.toBe(prior.projection.epoch)
        expect(replacement.projection.sequence).toBe(0)
        expect(transport.closeCount).toBe(1)
      }),
    )
    expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
  })

  test('late invalidation from a closed consumer cannot poison its replacement', async () => {
    const transports: FakeTransport[] = []
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const first = transports[0]
        if (first === undefined) throw new Error('first transport missing')
        first.invalidated?.(new Error('connection lost'))
        yield* TestClock.adjust('3 seconds')
        const replacement = yield* projection.read
        expect(first.closed).toBe(true)
        first.invalidated?.(new Error('delayed heartbeat from closed consumer'))
        expect((yield* projection.read).projection.epoch).toBe(replacement.projection.epoch)
        yield* TestClock.adjust('2 seconds')
        expect((yield* projection.status).failure).toBeUndefined()
        expect((yield* projection.readForLiquidation).projection.epoch).toBe(replacement.projection.epoch)
        expect(transports).toHaveLength(2)
        transports[1]?.invalidated?.(new Error('current consumer invalidation'))
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(projection.readForLiquidation))).toBe(true)
      }),
    )
    expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
  })

  test('reports a local bootstrap deadline distinctly while preserving fail-closed retry and cleanup', async () => {
    const transports: FakeTransport[] = []
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          if (transports.length === 0)
            transport.offsets = async (topics, timestamp) =>
              positions(timestamp === -1n ? '1' : '0').filter((position) => topics.includes(position.topic))
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('5 seconds')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        expect(transports).toHaveLength(1)
        yield* TestClock.adjust('2 seconds')
        expect(logs).toContainEqual([
          'Kafka market projection cycle failed',
          expect.objectContaining({
            operation: 'bootstrap',
            reason: 'BOOTSTRAP_DEADLINE_EXCEEDED',
            failureCodes: [],
            retryableBySupervisor: true,
          }),
        ])
        expect(transports[0]?.closeCount).toBe(1)
        yield* TestClock.adjust('3 seconds')
        expect((yield* projection.status).failure).toBeUndefined()
        yield* projection.read
        expect(logs).toContainEqual([
          'Kafka market projection recovered',
          expect.objectContaining({ reason: 'BOOTSTRAP_DEADLINE_EXCEEDED' }),
        ])
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(transports).toHaveLength(2)
    expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
  })

  test('retains the first invalidation cause and reports recovery without private transport details', async () => {
    const transports: FakeTransport[] = []
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    const firstCause = new AuthenticationError('private transport credential detail')
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const prior = yield* projection.read
        const first = transports[0]
        if (first === undefined) throw new Error('First transport missing')
        first.invalidated?.(firstCause)
        first.invalidated?.(new Error('secondary stream failure'))
        const invalid = yield* Effect.result(projection.read)
        if (Result.isSuccess(invalid)) throw new Error('Invalidated epoch remained readable')
        expect(invalid.failure.cause).toBe(firstCause)
        yield* TestClock.adjust('3 seconds')
        expect((yield* projection.read).projection.epoch).not.toBe(prior.projection.epoch)
        expect(logs).toContainEqual([
          'Kafka market projection cycle failed',
          expect.objectContaining({ reason: 'TRANSPORT_FAILURE', failureCodes: ['PLT_KFK_AUTHENTICATION'] }),
        ])
        expect(logs).toContainEqual([
          'Kafka market projection recovered',
          expect.objectContaining({ failedEpoch: prior.projection.epoch }),
        ])
        expect(JSON.stringify(logs)).not.toContain('private transport credential detail')
        expect(first.closeCount).toBe(1)
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
  })

  test('invalidation without a cause still revokes the epoch and rebuilds', async () => {
    const transports: FakeTransport[] = []
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('2 seconds')
        const prior = yield* projection.read
        const first = transports[0]
        if (first === undefined) throw new Error('first transport missing')
        first.invalidated?.(undefined)
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        yield* TestClock.adjust('3 seconds')
        const replacement = yield* projection.read
        expect(replacement.projection.epoch).not.toBe(prior.projection.epoch)
        expect((yield* projection.status).failure).toBeUndefined()
        expect(first.closed).toBe(true)
        expect(transports).toHaveLength(2)
      }),
    )
  })

  test('rebuilds after bounded connection failure and cooldown without a read', async () => {
    let attempts = 0
    let recovered = false
    const transport = new FakeTransport()
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          attempts++
          if (!recovered) throw new Error('connection unavailable')
          return transport
        })
        yield* TestClock.adjust('5 seconds')
        expect(attempts).toBe(3)
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        recovered = true
        yield* TestClock.adjust('31 seconds')
        expect(attempts).toBe(4)
        expect((yield* projection.status).ready).toBe(true)
        expect((yield* projection.read).projection.sequence).toBe(0)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('rebuilds after local shutdown despite an unavailable group coordinator without the fatal-close cooldown', async () => {
    const first = new FakeTransport()
    const second = new FakeTransport()
    const close = first.close
    first.close = async () => {
      await close()
      return { _tag: 'ClosedAfterCoordinatorFailure', cause: new ProtocolError('COORDINATOR_NOT_AVAILABLE') }
    }
    let attempts = 0
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          attempts++
          if (attempts === 1) return first
          expect(first.closed).toBe(true)
          return second
        })
        yield* TestClock.adjust('2 seconds')
        const initial = yield* projection.read
        first.invalidated?.(new Error('fetch session failed'))
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        yield* TestClock.adjust('3 seconds')
        expect(attempts).toBe(2)
        const recovered = yield* projection.read
        expect(recovered.bootstrap.epoch).not.toBe(initial.bootstrap.epoch)
        expect(recovered.projection.sequence).toBe(0)
        expect(first.closeCount).toBe(1)
      }),
    )
    expect(second.closeCount).toBe(1)
  })

  test('closes a failed consumer before replacing it even when cleanup reports an error', async () => {
    const first = new FakeTransport()
    const second = new FakeTransport()
    let attempts = 0
    const closeFirst = first.close
    first.close = async () => {
      await closeFirst()
      throw new Error('leave group failed after transport closed')
    }
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          attempts += 1
          if (attempts === 1) return first
          expect(first.closed).toBe(true)
          return second
        })
        yield* TestClock.adjust('2 seconds')
        first.invalidated?.(new Error('connection lost'))
        yield* TestClock.adjust('2 seconds')
        expect((yield* projection.status).ready).toBe(false)
        expect(attempts).toBe(1)
        yield* TestClock.adjust('32 seconds')
        expect(attempts).toBe(2)
        expect((yield* projection.status).ready).toBe(true)
        yield* Effect.all([projection.read, projection.read], { concurrency: 'unbounded' })
        expect(attempts).toBe(2)
      }),
    )
    expect(second.closeCount).toBe(1)
  })

  test('scope closure cancels a scheduled reconnect', async () => {
    let attempts = 0
    await program(
      Effect.gen(function* () {
        yield* makeKafkaMarketProjection(config, [universe], () => {
          attempts += 1
          throw new Error('offline')
        })
        yield* TestClock.adjust('5 seconds')
        expect(attempts).toBe(3)
      }),
    )
    expect(attempts).toBe(3)
  })

  test('scope shutdown revokes entry feature readiness, status, check and cuts immediately', async () => {
    const transport = new RetainedLogTransport([...retainedLog], Object.values(source.topics))
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fixture.query.observedAt))
        const scope = yield* Scope.make()
        const projection = yield* readyLogProjection(transport, source).pipe(Effect.provideService(Scope.Scope, scope))
        expect(yield* projection.hasEntryFeature(fixture.query)).toBe(true)
        expect((yield* projection.status).ready).toBe(true)
        yield* Scope.close(scope, Exit.void)
        expect((yield* projection.status).ready).toBe(false)
        expect((yield* projection.status).failure).toBe('Kafka projection is stopped')
        expect(yield* projection.hasEntryFeature(fixture.query).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection is stopped' },
        })
        expect(yield* projection.read.pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection is stopped' },
        })
        expect(yield* projection.check.pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection is stopped' },
        })
      }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
    )
  })

  test('startup timeout cancels the client and retries only within the configured bound', async () => {
    const transports: FakeTransport[] = []
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => {
          const transport = new FakeTransport()
          let cancel: ((positions: readonly KafkaPartitionPosition[]) => void) | undefined
          transport.offsets = () =>
            new Promise((resolve) => {
              cancel = resolve
            })
          const close = transport.close
          transport.close = async () => {
            const closed = await close()
            cancel?.(positions('0'))
            return closed
          }
          transports.push(transport)
          return transport
        })
        yield* TestClock.adjust('8 seconds')
        expect(Exit.isFailure(yield* Effect.exit(projection.read))).toBe(true)
        expect(transports).toHaveLength(3)
        expect(transports.every((transport) => transport.closeCount === 1)).toBe(true)
      }),
    )
  })

  test('clears bootstrapDeadlineAtMs once ready while keeping it while bootstrapping', async () => {
    const transport = new FakeTransport()
    transport.offsets = async (topics, timestamp) =>
      positions(timestamp === -1n ? '1' : '0').filter((position) => topics.includes(position.topic))
    transport.drained = positions('0')
    await program(
      Effect.gen(function* () {
        const projection = yield* makeKafkaMarketProjection(config, [universe], () => transport)
        yield* TestClock.adjust('100 millis')
        const bootstrapping = yield* projection.status
        expect(bootstrapping.ready).toBe(false)
        expect(bootstrapping.bootstrapDeadlineAtMs).toBe(5_000)
        transport.drained = positions('1')
        yield* TestClock.adjust('100 millis')
        const readyStatus = yield* projection.status
        expect(readyStatus.ready).toBe(true)
        expect(readyStatus.bootstrapDeadlineAtMs).toBeNull()
      }),
    )
  })

  test('post-invalidation records cannot mutate deliveredPositions, consumerSequence, or capture and terminate stream cleanly', async () => {
    const transports: FakeTransport[] = []
    let captureObservations = 0
    let streamReturned = 0
    const quoteTemplate = barsAndTicks.find((record) => record.topic === source.topics.quotes)
    if (quoteTemplate === undefined) throw new Error('Missing quote fixture')
    await program(
      Effect.gen(function* () {
        const now = Date.parse(fixture.query.observedAt)
        yield* TestClock.setTime(now)
        const projection = yield* makeKafkaMarketProjection(
          config,
          [source],
          () => {
            const transport = new FakeTransport()
            const baseBounds = Object.values(source.topics).map((topic) => ({ topic, partition: 0, offset: '0' }))
            transport.offsets = async (topics) => baseBounds.filter((p) => topics.includes(p.topic))
            transport.drained = baseBounds
            const origConsume = transport.consume
            transport.consume = async (pos, inv, prog) => {
              const stream = await origConsume(pos, inv, prog)
              return {
                queuedRecords: stream.queuedRecords,
                drainedPositions: stream.drainedPositions,
                [Symbol.asyncIterator]() {
                  const iter = stream[Symbol.asyncIterator]()
                  return {
                    next: () => iter.next(),
                    return: async () => {
                      streamReturned += 1
                      return iter.return?.() ?? { done: true, value: undefined }
                    },
                  }
                },
              }
            }
            transports.push(transport)
            return transport
          },
          undefined,
          () =>
            Effect.succeed({
              observe: () =>
                Effect.sync(() => {
                  captureObservations += 1
                }),
              flush: Effect.void,
              status: () => ({
                captureId: 'cap-post-invalidation',
                status: 'RECORDING' as const,
                observedConsumerSequence: captureObservations,
                durableConsumerSequence: captureObservations,
                queuedCompressedBytes: 0,
                failure: null,
                failureSnapshot: null,
              }),
            }),
          undefined,
          { windows: [{ startMs: now, untilMs: now + 120_000 }] },
        )
        while (!(yield* projection.status).ready) yield* Effect.yieldNow
        const first = transports[0]!
        const makeRecord = (offset: string): KafkaConsumedRecord => {
          const raw = Buffer.from(quoteTemplate.value, 'utf8')
          return {
            ...quoteTemplate,
            offset,
            timestampMs: now,
            rawByteLength: raw.byteLength,
            rawValue: raw,
            rawValueSha256: sha256(raw),
          }
        }
        first.send(makeRecord('0'))
        while ((yield* projection.read).consumerSequence < 1) yield* Effect.yieldNow
        expect(captureObservations).toBe(1)
        // Queue a record AFTER invalidating the epoch; it must be fenced before any mutation or capture.observe.
        first.invalidated?.(new Error('synthetic rebalance'))
        first.send(makeRecord('1'))
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        expect(captureObservations).toBe(1)
        expect(streamReturned).toBeGreaterThanOrEqual(1)
        expect(first.closeCount).toBe(1)
      }),
    )
  })

  test('immediate capture expiry after captureFactory fires onWindowClosed and onAllExpired while closing captureScope', async () => {
    for (const hasSecondWindow of [true, false]) {
      const baseMs = Date.parse('2026-12-24T12:45:00.000Z')
      const firstUntilMs = baseMs + 1_000
      const windows = hasSecondWindow
        ? [
            { startMs: baseMs, untilMs: firstUntilMs },
            { startMs: baseMs + 60_000, untilMs: baseMs + 120_000 },
          ]
        : [{ startMs: baseMs, untilMs: firstUntilMs }]
      let captureScopeClosed = 0
      let windowClosedCount = 0
      let allExpiredCount = 0
      await program(
        Effect.gen(function* () {
          yield* TestClock.setTime(baseMs)
          const projection = yield* makeKafkaMarketProjection(
            config,
            [universe],
            () => new FakeTransport(),
            undefined,
            () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    captureScopeClosed += 1
                  }),
                )
                // Advance time past cycleCaptureUntilMs during captureFactory open.
                yield* TestClock.setTime(firstUntilMs + 50)
                return {
                  observe: () => Effect.void,
                  flush: Effect.void,
                  status: () => ({
                    captureId: 'immediate-expiry',
                    status: 'STOPPED' as const,
                    observedConsumerSequence: 0,
                    durableConsumerSequence: 0,
                    queuedCompressedBytes: 0,
                    failure: null,
                    failureSnapshot: null,
                  }),
                }
              }),
            undefined,
            {
              windows,
              onWindowClosed: Effect.sync(() => {
                windowClosedCount += 1
              }),
              onAllExpired: Effect.sync(() => {
                allExpiredCount += 1
              }),
            },
          )
          while (!(yield* projection.status).ready) yield* Effect.yieldNow
          expect(captureScopeClosed).toBe(1)
          expect(windowClosedCount).toBe(hasSecondWindow ? 1 : 0)
          expect(allExpiredCount).toBe(hasSecondWindow ? 0 : 1)
        }),
      )
    }
  })

  test('platformaticProjectionTransport preserves rebalance/rejoin before join and keeps pending consistent across iterator.next', async () => {
    const originalConsumeDescriptor = Object.getOwnPropertyDescriptor(Consumer.prototype, 'consume')
    const originalCloseDescriptor = Object.getOwnPropertyDescriptor(Consumer.prototype, 'close')
    const fakeSource = Object.assign(
      new Readable({
        objectMode: true,
        read() {},
      }),
      {
        offsetsToFetch: new Map<string, bigint>([['quotes:0', 1n]]),
      },
    )
    let capturedConsumeOptions: { readonly maxWaitTime?: number } | undefined
    Consumer.prototype.consume = function (
      this: EventEmitter,
      options: { readonly maxWaitTime?: number },
      callback?: (err: Error | null, stream: unknown) => void,
    ) {
      capturedConsumeOptions = options
      // Emit rebalance and rejoin BEFORE any consumer:group:join event!
      this.emit('consumer:group:rebalance', { groupId: 'test' })
      this.emit('consumer:group:rejoin')
      callback?.(null, fakeSource)
      return undefined as never
    } as unknown as typeof Consumer.prototype.consume
    Consumer.prototype.close = function (_force?: unknown, callback?: (err: Error | null) => void) {
      callback?.(null)
      return undefined as never
    } as unknown as typeof Consumer.prototype.close
    try {
      const transport = platformaticProjectionTransport(config, 'prejoin-epoch', false, false)
      const invalidations: unknown[] = []
      const stream = await transport.consume(
        [{ topic: 'quotes', partition: 0, offset: '0' }],
        (cause) => invalidations.push(cause),
        () => {},
      )
      expect(capturedConsumeOptions?.maxWaitTime).toBe(25)
      expect(invalidations).toHaveLength(2)
      // Push one buffered message and verify drainedPositions stays undefined across iterator.next().
      fakeSource.push({
        topic: 'quotes',
        partition: 0,
        offset: 0n,
        value: Buffer.from('{"ok":true}', 'utf8'),
        timestamp: 1000n,
        leaderEpoch: 1,
      })
      expect(stream.drainedPositions()).toBeUndefined()
      const iter = stream[Symbol.asyncIterator]()
      const nextPromise = iter.next()
      // Immediately after calling next() while a buffered record was pulled, drainedPositions MUST remain undefined!
      expect(stream.drainedPositions()).toBeUndefined()
      const first = await nextPromise
      expect(first.done).toBe(false)
      expect(stream.drainedPositions()).toBeUndefined()
      // Calling next() when source is genuinely empty clears pending and exposes drainedPositions.
      const waitPromise = iter.next()
      expect(stream.drainedPositions()).toEqual([{ topic: 'quotes', partition: 0, offset: '1' }])
      // Pushing a new message while waiting immediately hides drainedPositions via 'readable'.
      fakeSource.push({
        topic: 'quotes',
        partition: 0,
        offset: 1n,
        value: Buffer.from('{"ok":true}', 'utf8'),
        timestamp: 1001n,
        leaderEpoch: 1,
      })
      expect(stream.drainedPositions()).toBeUndefined()
      const second = await waitPromise
      expect(second.done).toBe(false)
      await iter.return?.()
      await transport.close()
    } finally {
      if (originalConsumeDescriptor !== undefined)
        Object.defineProperty(Consumer.prototype, 'consume', originalConsumeDescriptor)
      if (originalCloseDescriptor !== undefined)
        Object.defineProperty(Consumer.prototype, 'close', originalCloseDescriptor)
    }
  })

  test('historical bars preserve durable dispositions and only changes to retained bars wake readers', async () => {
    await program(
      Effect.gen(function* () {
        const rthOpen = Date.parse('2026-09-11T13:30:00.000Z')
        const availableMs = rthOpen + 400 * 60_000
        yield* TestClock.setTime(availableMs)
        const barRecord = (offset: number, eventMs: number, ingestMs: number): KafkaConsumedRecord => {
          const eventTs = new Date(eventMs).toISOString()
          return {
            topic: universe.topics.bars,
            partition: 0,
            offset: String(offset),
            timestampMs: ingestMs,
            leaderEpoch: 1,
            ...decodeKafkaTransportValue(
              Buffer.from(
                JSON.stringify({
                  provider: 'alpaca',
                  feed: 'iex',
                  delayClass: 'real_time_exchange_only',
                  marketSession: intradayEquityClockSession(eventTs),
                  channel: 'bars',
                  symbol: 'AAPL',
                  eventTs,
                  ingestTs: new Date(ingestMs).toISOString(),
                  version: 2,
                  isFinal: true,
                  payload: { o: 100, h: 101, l: 99, c: 100.5, v: 10, vw: 100, n: 1, t: eventTs },
                }),
                'utf8',
              ),
              true,
              true,
            ),
          }
        }
        const seedBars = Array.from({ length: 391 }, (_, minute) =>
          barRecord(minute, rthOpen + minute * 60_000, rthOpen + minute * 60_000 + 61_000),
        )
        const priorDayOpen = Date.parse('2026-09-10T13:30:00.000Z')
        const droppedBars = Array.from({ length: 10 }, (_, minute) =>
          barRecord(391 + minute, priorDayOpen + minute * 60_000, availableMs),
        )
        const transport = new FakeTransport()
        const bounds = positions('0').map((position) =>
          position.topic === universe.topics.bars ? { ...position, offset: '402' } : position,
        )
        transport.offsets = async (topics, timestamp) =>
          (timestamp === -1n ? bounds : positions('0')).filter((position) => topics.includes(position.topic))
        transport.drained = bounds
        const captured: NativeArrivalObservation[] = []
        const reasons: MarketChangeReason[] = []
        const ready = yield* Deferred.make<void>()
        const retainedRevision = barRecord(401, rthOpen, availableMs)
        for (const record of [...seedBars, ...droppedBars, droppedBars[9]!, retainedRevision]) transport.send(record)
        const projection = yield* makeKafkaMarketProjection(
          config,
          [universe],
          () => transport,
          undefined,
          () =>
            Effect.succeed({
              flush: Effect.void,
              observe: (observation) =>
                Effect.sync(() => {
                  captured.push(observation)
                }),
              status: () => ({
                captureId: '0'.repeat(64),
                status: 'RECORDING',
                observedConsumerSequence: captured.length,
                durableConsumerSequence: 0,
                queuedCompressedBytes: 0,
                failure: null,
                failureSnapshot: null,
              }),
            }),
          {
            changed: (reason) =>
              Effect.sync(() => {
                reasons.push(reason)
                if (reason === MarketChangeReason.Ready) Deferred.doneUnsafe(ready, Exit.void)
              }),
          },
          { windows: [{ startMs: availableMs, untilMs: availableMs + 120_000 }] },
        )
        yield* Deferred.await(ready)
        while (captured.length < 403) yield* Effect.yieldNow
        expect(captured.slice(0, 401).every((item) => item.disposition === CaptureDisposition.Accepted)).toBe(true)
        expect(captured[401]).toMatchObject({ disposition: CaptureDisposition.Ignored, projectionSequence: 401 })
        expect(captured[402]).toMatchObject({ disposition: CaptureDisposition.Accepted, projectionSequence: 402 })
        expect(reasons.filter((reason) => reason === MarketChangeReason.Data)).toHaveLength(392)
        const cut = yield* projection.read
        expect(cut.projection.bars.get('AAPL')).toHaveLength(392)
        expect(cut.projection.offsets.get(`${universe.topics.bars}:0`)).toBe('401')
      }),
    )
  })

  test('restart bootstrap retains exact-window technical receipt across stale delivery, compaction, replay, and observedMarket, and logs malformed withhold', async () => {
    const technicalTopic = 'torghut.technical-features.v1'
    const feature = Result.getOrThrow(
      decodeTechnicalMarketFeature({ ...technicalFixture, computedAtMs: technicalFixture.material.windowEndMs + 1000 }),
    )
    const sessionStartMs = feature.material.windowStartMs
    const windowEndMs = feature.material.windowEndMs
    const bootAtMs = windowEndMs + 10_000
    const techUniverse: StreamingUniverse = {
      universeId: feature.material.universeId,
      universeSymbolHash: feature.material.universeSymbolHash,
      symbols: ['AAPL'],
      topics: {
        bars: 'torghut.bars.1m.v1',
        quotes: 'torghut.quotes.v1',
        trades: 'torghut.trades.v1',
        features: 'torghut.market-features.v1',
        technicalFeatures: technicalTopic,
      },
    }
    const calendar = withProviderSessions({
      schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
      source: 'alpaca-v2-calendar' as const,
      requestedRange: { start: '2026-09-11', end: '2026-09-11' },
      timeZone: 'UTC' as const,
      sessions: [{ date: '2026-09-11', openAt: '2026-09-11T13:30:00.000Z', closeAt: '2026-09-11T20:00:00.000Z' }],
    })
    const correctedMaterial = {
      ...feature.material,
      inputs: feature.material.inputs.map((input, index) =>
        index === feature.material.inputs.length - 1 ? { ...input, sourceOffset: '9999' } : input,
      ),
    }
    const correctedFeature = Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...feature,
        material: correctedMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(correctedMaterial)),
      }),
    )
    const barRecords: KafkaConsumedRecord[] = correctedMaterial.inputs.map((input) => {
      const eventAt = new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString()
      const ingestAt = new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString()
      return {
        topic: input.sourceTopic,
        partition: input.sourcePartition,
        offset: input.sourceOffset,
        timestampMs: Date.parse(ingestAt),
        leaderEpoch: 1,
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel: 'bars',
          isFinal: true,
          symbol: 'AAPL',
          eventTs: eventAt,
          ingestTs: ingestAt,
          version: 2,
          payload: { o: 100, h: 101, l: 99, c: 100, v: 2, vw: 99.5, n: 2, t: eventAt },
        }),
      }
    })
    const rollingMaterial = {
      ...rollingFixture.material,
      windowStartMs: windowEndMs - 30 * 60_000,
      windowEndMs,
      inputs: correctedMaterial.inputs.slice(-30),
      values: {
        referencePriceMicros: '100000000',
        rangeHighPriceMicros: '101000000',
        rangeLowPriceMicros: '99000000',
        lastClosePriceMicros: '100000000',
        totalVolumeMicros: '60000000',
      },
    }
    const rolling = Result.getOrThrow(
      decodeRollingMarketFeature({
        ...rollingFixture,
        material: rollingMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(rollingMaterial)),
        computedAtMs: windowEndMs + 1000,
      }),
    )
    const bounds: readonly KafkaPartitionPosition[] = [
      { topic: techUniverse.topics.bars, partition: 0, offset: '10000' },
      { topic: techUniverse.topics.quotes, partition: 0, offset: '1' },
      { topic: techUniverse.topics.trades, partition: 0, offset: '1' },
      { topic: techUniverse.topics.features, partition: 0, offset: '1' },
      { topic: technicalTopic, partition: 0, offset: '2' },
    ]
    const logs: unknown[] = []
    const logger = Logger.make(({ message }) => logs.push(message))
    const transport = new FakeTransport()
    const seeks: { topics: readonly string[]; timestamp: bigint }[] = []
    transport.offsets = async (topics, timestamp) => {
      if (timestamp >= 0n) seeks.push({ topics: [...topics], timestamp })
      return bounds
        .filter((position) => topics.includes(position.topic))
        .map((position) => ({ ...position, offset: timestamp === -1n ? position.offset : '0' }))
    }
    transport.drained = undefined
    transport.queue = [
      ...barRecords,
      {
        topic: techUniverse.topics.features,
        partition: 0,
        offset: '0',
        timestampMs: rolling.computedAtMs,
        leaderEpoch: 1,
        value: JSON.stringify(rolling),
      },
      {
        topic: technicalTopic,
        partition: 0,
        offset: '0',
        timestampMs: correctedFeature.computedAtMs,
        leaderEpoch: 1,
        value: JSON.stringify(correctedFeature),
      },
      {
        topic: technicalTopic,
        partition: 0,
        offset: '1',
        timestampMs: feature.computedAtMs,
        leaderEpoch: 1,
        value: JSON.stringify(feature),
      },
    ]
    const makeTick = (channel: 'quotes' | 'trades', atMs: number, offset: string): KafkaConsumedRecord => {
      const at = new Date(atMs).toISOString()
      return {
        topic: techUniverse.topics[channel],
        partition: 0,
        offset,
        timestampMs: atMs,
        leaderEpoch: 1,
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel,
          symbol: 'AAPL',
          eventTs: at,
          ingestTs: at,
          version: 2,
          payload: {
            t: at,
            ...(channel === 'quotes' ? { bp: 100, ap: 100.01, bs: 100, as: 100 } : { p: 100, s: 100 }),
          },
        }),
      }
    }
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(bootAtMs)
        const projection = yield* makeKafkaMarketProjection(config, [techUniverse], () => transport)
        yield* TestClock.adjust('1 second')
        expect(
          seeks.some(
            (seek) =>
              seek.topics.includes(technicalTopic) &&
              seek.timestamp === BigInt(Math.floor((bootAtMs - 2000) / 60_000) * 60_000 - 30 * 60_000 - 5000),
          ),
        ).toBe(true)
        const tickAtMs = yield* Clock.currentTimeMillis
        transport.send(makeTick('quotes', tickAtMs, '0'))
        transport.send(makeTick('trades', tickAtMs, '0'))
        transport.drained = bounds
        yield* TestClock.adjust('1 second')
        const cut = yield* projection.read
        const observedAtMs = yield* Clock.currentTimeMillis
        const query: IntradaySnapshotQuery = {
          sessionDate: '2026-09-11',
          calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
          rangeStartAt: new Date(windowEndMs - 30 * 60_000).toISOString(),
          rangeEndAt: new Date(windowEndMs).toISOString(),
          observedAt: new Date(observedAtMs).toISOString(),
          universeId: techUniverse.universeId,
          universeSymbolHash: techUniverse.universeSymbolHash,
          universe: techUniverse.symbols,
          symbols: techUniverse.symbols,
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          sourceTopics: {
            bars: techUniverse.topics.bars,
            quotes: techUniverse.topics.quotes,
            trades: techUniverse.topics.trades,
          },
          maximumQuoteAgeMs: 2000,
          minimumWatermarkLagMs: 2000,
        }
        expect(
          Result.isFailure(
            constructStreamingSnapshot(cut, { ...query, observedAt: new Date(bootAtMs + 500).toISOString() }),
          ),
        ).toBe(true)
        const compact = Result.getOrThrow(compactStreamingProjection(cut, query))
        const snapshot = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, query))
        const technicalReceipt = snapshot.manifest.streaming.technical?.features[0]
        expect(snapshot.manifest.streaming.technical?.unavailableSymbols).toEqual([])
        expect(technicalReceipt?.value.featureId).toBe(correctedFeature.featureId)
        expect(technicalReceipt?.availableAtMs).toBeGreaterThanOrEqual(bootAtMs)
        const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(
          snapshot.manifest,
        )
        const observedMarket = observedMarketForCandidate({
          technical: technicalReceipt?.value,
          technicalAvailableAtMs: technicalReceipt?.availableAtMs,
          symbol: 'AAPL',
          sessionDate: '2026-09-11',
          windowStartMs: sessionStartMs,
          windowEndMs,
          observedAt: query.observedAt,
          observedAtMs,
          lastBarAtMs: windowEndMs - 60_000,
          lastCloseMicros: 100_000_000n,
          hasMinuteGaps: false,
        })
        expect(observedMarket.technicalAvailability).toBe('COMPLETE')

        transport.send({
          topic: technicalTopic,
          partition: 0,
          offset: '2',
          timestampMs: observedAtMs,
          leaderEpoch: 1,
          value: '{',
        })
        yield* TestClock.adjust('1 second')
        expect(logs.some((entry) => Array.isArray(entry) && entry[0] === 'Kafka technical feature withheld')).toBe(true)
      }).pipe(Effect.provide(Logger.layer([logger]))),
    )
    expect(transport.closeCount).toBe(1)
  })

  test('Webull MQTT tick and quote arrivals are accepted without emitting MarketChangeReason.Data wakeups', async () => {
    const webullTopic = 'dorvud.webull.raw.v1'
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const webullUniverse: StreamingUniverse = {
      ...universe,
      topics: { ...universe.topics, webullBars: webullTopic },
    }
    const encodeVarint = (value: number | bigint): number[] => {
      let remaining = BigInt(value)
      const out: number[] = []
      while (remaining >= 0x80n) {
        out.push(Number((remaining & 0x7fn) | 0x80n))
        remaining >>= 7n
      }
      out.push(Number(remaining))
      return out
    }
    const pbBytes = (fieldNumber: number, payload: Uint8Array): Buffer =>
      Buffer.concat([
        Buffer.from(encodeVarint((fieldNumber << 3) | 2)),
        Buffer.from(encodeVarint(payload.byteLength)),
        Buffer.from(payload),
      ])
    const pbString = (fieldNumber: number, value: string): Buffer => pbBytes(fieldNumber, Buffer.from(value, 'utf-8'))
    const mqttRecord = (offset: string, topic: 'tick' | 'quote', providerMessageAtMs: number, receivedAtMs: number) => {
      const basic = Buffer.concat([
        pbString(1, 'AAPL'),
        pbString(2, 'inst-AAPL'),
        pbString(3, String(providerMessageAtMs)),
        pbString(4, 'RTH'),
      ])
      const level = (fieldNumber: number, pair: readonly [string, string]) =>
        pbBytes(fieldNumber, Buffer.concat([pbString(1, pair[0]), pbString(2, pair[1])]))
      const payload =
        topic === 'tick'
          ? Buffer.concat([
              pbBytes(1, basic),
              pbString(2, '10:30:00'),
              pbString(3, '100.50'),
              pbString(4, '200'),
              pbString(5, 'B'),
            ])
          : Buffer.concat([pbBytes(1, basic), level(2, ['100.55', '100']), level(3, ['100.50', '300'])])
      return {
        topic: webullTopic,
        partition: 0,
        offset,
        timestampMs: receivedAtMs,
        leaderEpoch: 1,
        value: JSON.stringify({
          version: 1,
          provider: 'webull',
          feed: 'nasdaq_basic',
          captureId: `8e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
          receivedAt: new Date(receivedAtMs).toISOString(),
          source: { type: 'mqtt', sessionId, topic },
          payloadBase64: payload.toString('base64'),
          payloadSha256: sha256(payload),
        }),
      }
    }
    const baseMs = Date.parse('2026-09-11T14:30:05.000Z')
    const bounds = [...positions('0'), { topic: webullTopic, partition: 0, offset: '0' }]
    const transport = new FakeTransport()
    transport.offsets = async (topics) => bounds.filter((position) => topics.includes(position.topic))
    transport.drained = bounds
    const captured: NativeArrivalObservation[] = []
    const reasons: MarketChangeReason[] = []
    await program(
      Effect.gen(function* () {
        yield* TestClock.setTime(baseMs)
        const ready = yield* Deferred.make<void>()
        const projection = yield* makeKafkaMarketProjection(
          config,
          [webullUniverse],
          () => transport,
          undefined,
          () =>
            Effect.succeed({
              flush: Effect.void,
              observe: (observation) =>
                Effect.sync(() => {
                  captured.push(observation)
                }),
              status: () => ({
                captureId: '0'.repeat(64),
                status: 'RECORDING',
                observedConsumerSequence: captured.length,
                durableConsumerSequence: 0,
                queuedCompressedBytes: 0,
                failure: null,
                failureSnapshot: null,
              }),
            }),
          {
            changed: (reason) =>
              Effect.sync(() => {
                reasons.push(reason)
                if (reason === MarketChangeReason.Ready) Deferred.doneUnsafe(ready, Exit.void)
              }),
          },
          { windows: [{ startMs: baseMs, untilMs: baseMs + 120_000 }] },
        )
        yield* TestClock.adjust('1 second')
        yield* Deferred.await(ready)
        const nowMs = yield* Clock.currentTimeMillis
        transport.send(mqttRecord('0', 'tick', nowMs - 200, nowMs - 100))
        transport.send(mqttRecord('1', 'quote', nowMs - 150, nowMs - 50))
        transport.drained = bounds.map((position) =>
          position.topic === webullTopic ? { ...position, offset: '2' } : position,
        )
        yield* TestClock.adjust('1 second')
        while (captured.length < 2) yield* Effect.yieldNow
        expect(captured.map((item) => item.disposition)).toEqual([
          CaptureDisposition.Accepted,
          CaptureDisposition.Accepted,
        ])
        expect(reasons.filter((reason) => reason === MarketChangeReason.Data)).toHaveLength(0)
        const cut = yield* projection.read
        const aaplMqtt = cut.projection.webull.mqtt.get('AAPL')
        expect(aaplMqtt?.ticks).toHaveLength(1)
        expect(aaplMqtt?.quotes).toHaveLength(1)
      }),
    )
    expect(transport.closeCount).toBe(1)
  })
})

test('startup bootstrap paces fail-incomplete capture on slow progressing appends while live Ready never blocks reads', async () => {
  const quoteTemplate = barsAndTicks.find((record) => record.topic === source.topics.quotes)
  if (quoteTemplate === undefined) throw new Error('Missing quote fixture')
  const makeQuote = (offset: number, nowMs: number): KafkaConsumedRecord => {
    const eventAt = new Date(nowMs - 500 + offset).toISOString()
    const timed = retimeTick(quoteTemplate)(eventAt, eventAt, nowMs - 500 + offset)
    return {
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offset),
      timestampMs: timed.timestampMs,
      leaderEpoch: 1,
      ...decodeKafkaTransportValue(Buffer.from(timed.value, 'utf8'), true, true),
    }
  }

  const chunks: NativeArrivalChunk[] = []
  const ends: NativeArrivalEnd[] = []
  let capture: NativeArrivalCapture | undefined
  let transport: FakeTransport | undefined
  let paceCalls = 0
  let readyBeforeTestEnd = false
  let postReadyPaceCalls = 0
  let stallPostReady = false
  await program(
    Effect.gen(function* () {
      const now = Date.parse(fixture.query.observedAt)
      yield* TestClock.setTime(now)
      const firstAppendStarted = yield* Deferred.make<void>()
      const releaseFirstAppend = yield* Deferred.make<void>()
      const postReadyAppendStarted = yield* Deferred.make<void>()
      const releasePostReadyAppend = yield* Deferred.make<void>()
      let appendCount = 0
      const market = yield* makeKafkaMarketProjection(
        config,
        [universe],
        () => {
          transport = new FakeTransport()
          // Require quotes offsets 0..4 before bootstrap completes so the first 5 deliveries run in CatchingUp.
          transport.offsets = async (topics, timestamp) =>
            positions('0')
              .filter((position) => topics.includes(position.topic))
              .map((position) =>
                timestamp === -1n && position.topic === universe.topics.quotes
                  ? { ...position, offset: '5' }
                  : position,
              )
          return transport
        },
        undefined,
        (bootstrap, sources) =>
          Effect.gen(function* () {
            const build = nativeArrivalEpochFixture.build
            const journal = yield* makeNativeArrivalJournal(
              {
                ...nativeArrivalEpochFixture,
                captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                bootstrap,
                sources,
              },
              {
                begin: () => Effect.void,
                append: (batch) =>
                  Effect.gen(function* () {
                    appendCount++
                    if (appendCount === 1) {
                      yield* Deferred.succeed(firstAppendStarted, undefined)
                      yield* Deferred.await(releaseFirstAppend)
                    } else if (stallPostReady) {
                      yield* Deferred.succeed(postReadyAppendStarted, undefined)
                      yield* Deferred.await(releasePostReadyAppend)
                    }
                    chunks.push(...batch)
                  }),
                end: (end) => Effect.sync(() => void ends.push(end)),
              },
              { chunkBytes: 1, queueBytes: 2_500, overflow: 'fail-incomplete' },
            )
            capture = journal
            return {
              ...journal,
              paceBootstrap: (options) =>
                Effect.suspend(() => {
                  if (stallPostReady) postReadyPaceCalls++
                  else paceCalls++
                  return journal.paceBootstrap?.(options) ?? Effect.void
                }),
            }
          }),
        undefined,
        { windows: [{ startMs: now, untilMs: now + 120_000 }] },
      )
      yield* TestClock.adjust(1_000)
      if (transport === undefined || capture === undefined) throw new Error('missing transport or capture')
      expect((yield* market.status).ready).toBe(false)
      // Feed bootstrap records 0..4; record 0 triggers the delayed first append.
      transport.send(makeQuote(0, now + 1_000))
      yield* Deferred.await(firstAppendStarted)
      for (let offset = 1; offset <= 4; offset++) transport.send(makeQuote(offset, now + 1_000))
      // Allow compression and paceBootstrap to engage during CatchingUp.
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      expect(paceCalls).toBeGreaterThan(0)
      expect(capture.status().status).toBe('RECORDING')
      yield* Deferred.succeed(releaseFirstAppend, undefined)
      while (capture.status().durableConsumerSequence < 5 || !(yield* market.status).ready) {
        yield* Effect.yieldNow
      }
      readyBeforeTestEnd = true
      expect(capture.status().status).toBe('RECORDING')

      // Once Ready, a stalled store must never invoke paceBootstrap or block reads, and must overflow to INCOMPLETE.
      stallPostReady = true
      transport.send(makeQuote(5, now + 1_000))
      yield* Deferred.await(postReadyAppendStarted)
      for (let offset = 6; offset <= 24; offset++) transport.send(makeQuote(offset, now + 1_000))
      while ((yield* market.read).consumerSequence < 25) yield* Effect.yieldNow
      expect((yield* market.readForLiquidation).consumerSequence).toBe(25)
      expect(postReadyPaceCalls).toBe(0)
      while (capture.status().status === 'RECORDING') yield* Effect.yieldNow
      expect(capture.status().status).toBe('INCOMPLETE')
      yield* Deferred.succeed(releasePostReadyAppend, undefined)
    }),
  )
  expect(readyBeforeTestEnd).toBe(true)
  expect(postReadyPaceCalls).toBe(0)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 25,
  })
})

test('live Ready backfill pressure and sibling restart keep reads non-blocking, commits bounded, and epoch sequences non-interchangeable', async () => {
  const quoteTemplate = barsAndTicks.find((record) => record.topic === source.topics.quotes)
  if (quoteTemplate === undefined) throw new Error('Missing quote fixture')
  const makeQuote = (offset: number, nowMs: number): KafkaConsumedRecord => {
    const eventAt = new Date(nowMs - 500 + offset).toISOString()
    const timed = retimeTick(quoteTemplate)(eventAt, eventAt, nowMs - 500 + offset)
    return {
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offset),
      timestampMs: timed.timestampMs,
      leaderEpoch: 1,
      ...decodeKafkaTransportValue(Buffer.from(timed.value, 'utf8'), true, true),
    }
  }

  interface ReplicaState {
    readonly name: string
    readonly startOffset: number
    readonly endOffset: number
    readonly chunks: NativeArrivalChunk[]
    readonly ends: NativeArrivalEnd[]
    readonly batchSizes: number[]
    readonly batchBytes: number[]
    readonly appendDurationsMs: number[]
    readonly sequenceByOffset: Map<string, number>
    epoch: NativeArrivalEpoch | undefined
    capture: NativeArrivalCapture | undefined
    transport: FakeTransport | undefined
    postReadyPaceCalls: number
    ready: boolean
    appendCalls: number
  }
  const makeState = (name: string, startOffset: number, endOffset: number): ReplicaState => ({
    name,
    startOffset,
    endOffset,
    chunks: [],
    ends: [],
    batchSizes: [],
    batchBytes: [],
    appendDurationsMs: [],
    sequenceByOffset: new Map(),
    epoch: undefined,
    capture: undefined,
    transport: undefined,
    postReadyPaceCalls: 0,
    ready: false,
    appendCalls: 0,
  })

  const replicaA = makeState('replica-a', 0, 2)
  const replicaB = makeState('replica-b', 1, 3)

  await program(
    Effect.gen(function* () {
      const now = Date.parse(fixture.query.observedAt)
      yield* TestClock.setTime(now)
      const scopeA = yield* Scope.make()
      const scopeB = yield* Scope.make()
      const bSlowAppendStarted = yield* Deferred.make<void>()
      const releaseBSlowAppend = yield* Deferred.make<void>()
      let holdBSlowAppend = false

      const startReplica = (state: ReplicaState, scope: Scope.Closeable) =>
        makeKafkaMarketProjection(
          config,
          [universe],
          () => {
            const transport = new FakeTransport()
            transport.drained = positions(String(state.startOffset))
            transport.offsets = async (topics, timestamp) =>
              positions(String(state.startOffset))
                .filter((position) => topics.includes(position.topic))
                .map((position) =>
                  timestamp === -1n && position.topic === universe.topics.quotes
                    ? { ...position, offset: String(state.endOffset) }
                    : position,
                )
            state.transport = transport
            return transport
          },
          undefined,
          (bootstrap, sources) =>
            Effect.gen(function* () {
              const build = nativeArrivalEpochFixture.build
              const epoch: NativeArrivalEpoch = {
                ...nativeArrivalEpochFixture,
                captureId: Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, sources)),
                bootstrap,
                sources,
              }
              state.epoch = epoch
              const journal = yield* makeNativeArrivalJournal(
                epoch,
                {
                  begin: () => Effect.void,
                  append: (batch) =>
                    Effect.gen(function* () {
                      const startedAt = performance.now()
                      state.appendCalls++
                      state.batchSizes.push(batch.length)
                      state.batchBytes.push(batch.reduce((sum, chunk) => sum + chunk.compressed.byteLength, 0))
                      if (state.name === 'replica-b' && holdBSlowAppend) {
                        holdBSlowAppend = false
                        yield* Deferred.succeed(bSlowAppendStarted, undefined)
                        yield* Deferred.await(releaseBSlowAppend)
                      }
                      state.chunks.push(...batch)
                      state.appendDurationsMs.push(performance.now() - startedAt)
                    }),
                  end: (end) => Effect.sync(() => void state.ends.push(end)),
                },
                {
                  chunkBytes: 1,
                  queueBytes: 16 * 1024 * 1024,
                  overflow: 'fail-incomplete',
                  finalizerTimeoutMs: 10_000,
                },
              )
              state.capture = journal
              return {
                ...journal,
                observe: (observation) =>
                  Effect.suspend(() => {
                    if (observation.record.topic === universe.topics.quotes) {
                      state.sequenceByOffset.set(observation.record.offset, observation.consumerSequence)
                    }
                    return journal.observe(observation)
                  }),
                paceBootstrap: (options) =>
                  Effect.suspend(() => {
                    if (state.ready) state.postReadyPaceCalls++
                    return journal.paceBootstrap?.(options) ?? Effect.void
                  }),
              }
            }),
          undefined,
          { windows: [{ startMs: now, untilMs: now + 120_000 }] },
        ).pipe(Scope.provide(scope))

      // Start Replica A from offset 0 and reach Ready.
      const marketA = yield* startReplica(replicaA, scopeA)
      yield* TestClock.adjust(1_000)
      for (let offset = 0; offset <= 1; offset++) replicaA.transport!.send(makeQuote(offset, now + 1_000))
      while (!(yield* marketA.status).ready) yield* Effect.yieldNow
      replicaA.ready = true

      // Start Replica B later from offset 1 and reach Ready.
      const marketB = yield* startReplica(replicaB, scopeB)
      yield* TestClock.adjust(1_000)
      for (let offset = 1; offset <= 2; offset++) replicaB.transport!.send(makeQuote(offset, now + 2_000))
      while (!(yield* marketB.status).ready) yield* Effect.yieldNow
      replicaB.ready = true

      // Deliver a live Ready backfill burst through offset 82 to both replicas (no offset gaps).
      // Hold Replica B's next append so reads must advance while DB persistence is in flight.
      holdBSlowAppend = true
      replicaA.transport!.send(makeQuote(2, now + 2_000))
      for (let offset = 3; offset <= 82; offset++) {
        replicaA.transport!.send(makeQuote(offset, now + 2_000))
        replicaB.transport!.send(makeQuote(offset, now + 2_000))
      }
      yield* Deferred.await(bSlowAppendStarted)
      while ((yield* marketA.read).consumerSequence < 83) yield* Effect.yieldNow
      while ((yield* marketB.read).consumerSequence < 82) yield* Effect.yieldNow
      expect(replicaA.postReadyPaceCalls).toBe(0)
      expect(replicaB.postReadyPaceCalls).toBe(0)

      // Gracefully close Replica B mid-append (restart handover) and verify it waits for the in-flight append.
      const closingB = yield* Effect.forkChild(Scope.close(scopeB, Exit.void))
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow
      expect(replicaB.ends).toHaveLength(0)
      yield* Deferred.succeed(releaseBSlowAppend, undefined)
      yield* Fiber.await(closingB)

      yield* Scope.close(scopeA, Exit.void)
    }),
  )

  expect(replicaA.epoch?.captureId).toBeDefined()
  expect(replicaB.epoch?.captureId).toBeDefined()
  expect(replicaA.epoch!.captureId).not.toBe(replicaB.epoch!.captureId)
  for (const [state, expectedObserved] of [
    [replicaA, 83],
    [replicaB, 82],
  ] as const) {
    expect(Math.max(...state.batchSizes)).toBeLessThanOrEqual(64)
    expect(Math.max(...state.batchBytes)).toBeLessThanOrEqual(4 * 1024 * 1024)
    expect(state.postReadyPaceCalls).toBe(0)
    expect(state.ends).toHaveLength(1)
    expect(state.ends[0]).toMatchObject({
      status: 'STOPPED',
      observedConsumerSequence: expectedObserved,
      durableConsumerSequence: expectedObserved,
      reason: null,
    })
  }
  // Exact same Kafka record (quotes:0:5) carries different epoch-local consumerSequence numbers across siblings.
  expect(replicaA.sequenceByOffset.get('5')).toBe(6)
  expect(replicaB.sequenceByOffset.get('5')).toBe(5)
  expect(replicaA.sequenceByOffset.get('5')).not.toBe(replicaB.sequenceByOffset.get('5'))
})
