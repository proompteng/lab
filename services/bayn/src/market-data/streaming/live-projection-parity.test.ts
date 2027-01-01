import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Clock, Effect, Exit, Logger, Redacted, Result } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { checkProperty } from '../../testing/property-test-support'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { IntradaySnapshotPurpose } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { KafkaBootstrapTimestampPolicy, type KafkaPartitionPosition } from './bootstrap'
import {
  kafkaCaptureDisposition,
  makeKafkaMarketProjection,
  type KafkaConsumedRecord,
  type KafkaMarketConfig,
  type KafkaProjectionStream,
  type KafkaProjectionTransport,
} from './kafka'
import {
  createLiveStreamingProjection,
  emptyStreamingProjection,
  incorporateMarketRecord,
  type StreamingProjection,
} from './projection'
import { compactStreamingProjection } from './query-cut'
import type { KafkaMarketRecord, StreamingUniverse } from './raw-events'
import { BoundedRingBuffer } from './ring-buffer'
import { constructStreamingSnapshot, inspectStreamingPricingQuote } from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalWireMagicByte } from './ta-signal'
import { selectTaSignals } from './ta-signals-projection'
import { CaptureDisposition } from './transport-evidence'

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

const loadTaAvroEncoder = (): AvscTypeLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  const avsc = kafkaReq('avsc') as AvscLike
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
  return avsc.Type.forSchema(taSignalAvroSchema, { wrapUnions: false, registry: { long: bigIntLongType } })
}

const taAvroType = loadTaAvroEncoder()

const encodeTaSignalBase64 = (input: {
  readonly symbol: string
  readonly seq: bigint
  readonly size: 'PT1S' | 'PT1M'
  readonly windowStartMs: number
  readonly windowEndMs: number
  readonly ingestTs: string
}): string => {
  const header = Buffer.alloc(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  const eventTs = new Date(input.size === 'PT1S' ? input.windowEndMs : input.windowStartMs).toISOString()
  const body = taAvroType.toBuffer({
    event_ts: eventTs,
    ingest_ts: input.ingestTs,
    symbol: input.symbol,
    window: {
      size: input.size,
      step: input.size,
      start: new Date(input.windowStartMs).toISOString(),
      end: new Date(input.windowEndMs).toISOString(),
    },
    seq: input.seq,
    source: 'ta',
    is_final: true,
    macd: { macd: 0.25, signal: 0.1, hist: 0.15 },
    ema: { ema12: 200.5, ema26: 199.8 },
    rsi14: 58.2,
    boll: { mid: 200, upper: 202, lower: 198 },
    vwap: { session: 200.1, w5m: 200.2 },
    vol_realized: { w60s: 0.01 },
    imbalance: { spread: 0.02, bid_px: 200, ask_px: 200.02, bid_sz: 100, ask_sz: 120 },
    microstructure_signal_v1: null,
    version: 2,
  })
  return Buffer.concat([header, body]).toString('base64')
}

const makeQuoteRecord = (
  topic: string,
  symbol: string,
  offset: string,
  eventAtMs: number,
  bid: number,
  ask: number,
  bidSize = 100,
  askSize = 100,
  ingestOffsetMs = 0,
): KafkaMarketRecord => {
  const eventTs = new Date(eventAtMs).toISOString()
  const ingestTs = new Date(eventAtMs + ingestOffsetMs).toISOString()
  return {
    topic,
    partition: 0,
    offset,
    timestampMs: eventAtMs + ingestOffsetMs,
    value: JSON.stringify({
      version: 2,
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      symbol,
      eventTs,
      ingestTs,
      payload: { S: symbol, t: eventTs, bp: bid, bs: bidSize, ap: ask, as: askSize },
    }),
  }
}

const makeTradeRecord = (
  topic: string,
  symbol: string,
  offset: string,
  eventAtMs: number,
  price: number,
  size: number,
  executionId?: number,
  ingestOffsetMs = 0,
): KafkaMarketRecord => {
  const eventTs = new Date(eventAtMs).toISOString()
  const ingestTs = new Date(eventAtMs + ingestOffsetMs).toISOString()
  return {
    topic,
    partition: 0,
    offset,
    timestampMs: eventAtMs + ingestOffsetMs,
    value: JSON.stringify({
      version: 2,
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'trades',
      symbol,
      eventTs,
      ingestTs,
      payload: { ...(executionId === undefined ? {} : { i: executionId }), t: eventTs, p: price, s: size },
    }),
  }
}

const makeBarRecord = (
  topic: string,
  symbol: string,
  offset: string,
  minuteMs: number,
  close: number,
  ingestAtMs: number,
): KafkaMarketRecord => {
  const eventTs = new Date(minuteMs).toISOString()
  const ingestTs = new Date(ingestAtMs).toISOString()
  return {
    topic,
    partition: 0,
    offset,
    timestampMs: ingestAtMs,
    value: JSON.stringify({
      version: 2,
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'bars',
      symbol,
      eventTs,
      ingestTs,
      isFinal: true,
      payload: {
        t: eventTs,
        o: close - 0.5,
        h: close + 0.5,
        l: close - 1,
        c: close,
        v: 1_000,
        vw: close,
        n: 20,
      },
    }),
  }
}

const makeWebullBarRecord = (
  topic: string,
  symbol: string,
  offset: string,
  minuteMs: number,
  receivedAtMs: number,
  close: string,
): KafkaMarketRecord => {
  const bytes = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol,
          delay_minutes: '0',
          result: [
            {
              time: new Date(minuteMs).toISOString().replace('Z', '+0000'),
              trading_session: 'RTH',
              open: '100',
              high: '102',
              low: '99',
              close,
              volume: '25000',
            },
          ],
        },
      ],
    }),
  )
  return {
    topic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `8e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: {
        type: 'http',
        endpoint: '/market-data/stocks/bars/list',
        requestedSymbols: [symbol],
        requestBody: JSON.stringify({
          symbols: [symbol],
          category: 'US_STOCK',
          timespan: 'M1',
          count: '5',
          real_time_required: true,
          trading_sessions: 'PRE,RTH,ATH',
          start_time: minuteMs - 240_000,
          end_time: minuteMs + 59_999,
        }),
      },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}

const makeWebullMqttTickRecord = (
  topic: string,
  symbol: string,
  offset: string,
  providerMessageAtMs: number,
  receivedAtMs: number,
  price: string,
  volume: string,
): KafkaMarketRecord => {
  const bytes = Buffer.from(
    JSON.stringify({
      symbol,
      price,
      volume,
      side: 'B',
      trading_session: 'RTH',
      trade_time: String(providerMessageAtMs),
    }),
  )
  return {
    topic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      channel: 'mqtt',
      kind: 'tick',
      sessionId: '11111111-1111-4111-8111-111111111111',
      captureId: `9e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: { type: 'mqtt', topic: 'quotes/ticks', broker: 'usquotes-api.webullfintech.com' },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}

const assertStepParity = (
  prevPure: StreamingProjection,
  nextPure: StreamingProjection,
  result: ReturnType<ReturnType<typeof createLiveStreamingProjection>['incorporate']>,
) => {
  const expectedDisposition = kafkaCaptureDisposition(prevPure, nextPure)
  const expectedNotify =
    expectedDisposition === CaptureDisposition.Accepted &&
    nextPure.lastUnretainedBarSequence === prevPure.lastUnretainedBarSequence &&
    nextPure.taSignals.symbols === prevPure.taSignals.symbols &&
    nextPure.webull.mqtt === prevPure.webull.mqtt
  expect(result.disposition).toBe(expectedDisposition)
  expect(result.notifyDataChange).toBe(expectedNotify)
  expect(result.sequenceChanged).toBe(nextPure.sequence !== prevPure.sequence)
  expect(result.technicalRejected).toBe(nextPure.technicalRejections !== prevPure.technicalRejections)
  expect(result.webullRejected).toBe(nextPure.webull.rejections !== prevPure.webull.rejections)
  expect(result.webullMqttRejected).toBe(nextPure.webull.mqttRejections !== prevPure.webull.mqttRejections)
  expect(result.taSignalRejected).toBe(nextPure.taSignals.rejections !== prevPure.taSignals.rejections)
  expect(result.webullBarsChanged).toBe(nextPure.webull.bars !== prevPure.webull.bars)
}

describe('BoundedRingBuffer', () => {
  test('property: matches reference bounded FIFO array across arbitrary capacities and pushes', () => {
    checkProperty(
      'bounded-ring-buffer-fifo',
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 0, maxLength: 150 }),
        (capacity, items) => {
          const ring = new BoundedRingBuffer<number>(capacity)
          let reference: number[] = []
          const savedSnapshots: Array<{ readonly snap: readonly number[]; readonly expected: readonly number[] }> = []
          for (let i = 0; i < items.length; i++) {
            const value = items[i]!
            const evicted = ring.push(value)
            const expectedEvicted = reference.length === capacity ? reference[0] : undefined
            expect(evicted).toBe(expectedEvicted)
            reference = reference.length === capacity ? [...reference.slice(1), value] : [...reference, value]
            expect(ring.length).toBe(reference.length)
            expect(ring.at(0)).toBe(reference[0])
            expect(ring.last()).toBe(reference.at(-1))
            expect(ring.findLast((entry) => entry % 2 === 0)).toBe(reference.findLast((entry) => entry % 2 === 0))
            expect(ring.some((entry) => entry < 0)).toBe(reference.some((entry) => entry < 0))
            if (i % 7 === 0) {
              savedSnapshots.push({ snap: ring.toArray(), expected: reference.slice() })
            }
          }
          expect(ring.toArray()).toEqual(reference)
          for (const { snap, expected } of savedSnapshots) {
            expect(snap).toEqual(expected)
          }
        },
      ),
      50,
    )
  })
})

describe('LiveStreamingProjection parity and CoW isolation', () => {
  test('matches pure incorporateMarketRecord bit-for-bit across >512 quote/trade evictions, bar revisions, features, technical, TA signals, Webull, duplicates, rejections, and CoW snapshots', () => {
    const fixture = streamingFixture()
    const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)!
    const technicalTopic = 'torghut.technical-features.v1'
    const webullTopic = 'dorvud.webull.raw.v1'
    const taTopic = 'torghut.ta-signals.v1'
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: {
        ...baseSource.topics,
        technicalFeatures: technicalTopic,
        webullBars: webullTopic,
        taSignals: taTopic,
      },
    }
    const baseMs = Date.parse('2026-09-04T14:30:00.000Z')
    let pure = emptyStreamingProjection('parity-epoch', technicalTopic, webullTopic, taTopic)
    const live = createLiveStreamingProjection('parity-epoch', technicalTopic, webullTopic, taTopic)

    const savedSnapshots: Array<{ readonly liveSnap: StreamingProjection; readonly pureSnap: StreamingProjection }> = []
    const step = (record: KafkaMarketRecord, availableAtMs: number, captureSnapshot = false) => {
      const prevPure = pure
      pure = incorporateMarketRecord(pure, record, universe, availableAtMs)
      const res = live.incorporate(record, universe, availableAtMs)
      assertStepParity(prevPure, pure, res)
      if (captureSnapshot) {
        savedSnapshots.push({ liveSnap: live.snapshot(), pureSnap: pure })
      }
    }

    // 1. Ingest 540 quotes across two symbols (>512 eviction for AAPL + >12 HFT OFI 5s buckets) + duplicates & rejections.
    let quoteOffset = 0
    for (let i = 0; i < 540; i++) {
      const at = baseMs + i * 250
      const sym = i % 15 === 0 ? 'MSFT' : 'AAPL'
      step(
        makeQuoteRecord(universe.topics.quotes, sym, String(quoteOffset++), at, 200 + (i % 50) * 0.01, 200.6, 100, 120),
        at + 5,
        i === 10 || i === 511 || i === 520,
      )
      if (i === 200) {
        // Same-eventAt duplicate with newer ingestedAt (records in duplicateRecordHashes without updating quotes).
        step(
          makeQuoteRecord(
            universe.topics.quotes,
            sym,
            String(quoteOffset++),
            at,
            200 + (i % 50) * 0.01,
            200.6,
            100,
            120,
            10,
          ),
          at + 15,
          true,
        )
        // Redelivery of an existing offset with identical bytes (ignored) and conflicting bytes (rejected).
        step(
          makeQuoteRecord(
            universe.topics.quotes,
            sym,
            String(quoteOffset - 2),
            at,
            200 + (i % 50) * 0.01,
            200.6,
            100,
            120,
          ),
          at + 16,
        )
        step(makeQuoteRecord(universe.topics.quotes, sym, String(quoteOffset - 2), at, 199, 200.6, 100, 120), at + 17)
      }
    }
    // Invalid quote payload (rejection) + out-of-order quote (ignored).
    step(
      { topic: universe.topics.quotes, partition: 0, offset: String(quoteOffset++), value: '{bad-json' },
      baseMs + 200_000,
      true,
    )

    // 2. Ingest 530 trades (>512 eviction + executionId deduplication).
    let tradeOffset = 0
    for (let i = 0; i < 530; i++) {
      const at = baseMs + i * 250
      step(
        makeTradeRecord(
          universe.topics.trades,
          'AAPL',
          String(tradeOffset++),
          at,
          200.25 + (i % 10) * 0.01,
          25,
          10_000 + i,
        ),
        at + 5,
        i === 512,
      )
      if (i === 100) {
        step(
          makeTradeRecord(
            universe.topics.trades,
            'AAPL',
            String(tradeOffset++),
            at,
            200.25 + (i % 10) * 0.01,
            25,
            10_000 + i,
            5,
          ),
          at + 10,
        )
      }
    }

    // 3. Ingest bars including >4 revisions for the same minute (triggers minimumBarRevisionObservationMs & firstPublication)
    // and fill the 391-minute equity window + send an older unretained bar (triggers lastUnretainedBarSequence).
    let barOffset = 0
    for (let rev = 0; rev < 6; rev++) {
      const close = rev < 2 ? 201 : 201 + rev * 0.1
      step(
        makeBarRecord(universe.topics.bars, 'AAPL', String(barOffset++), baseMs, close, baseMs + 60_000 + rev * 100),
        baseMs + 60_500 + rev * 100,
        rev === 3,
      )
    }
    for (let minute = 1; minute <= 392; minute++) {
      const minuteMs = baseMs + minute * 60_000
      step(
        makeBarRecord(
          universe.topics.bars,
          'AAPL',
          String(barOffset++),
          minuteMs,
          200 + (minute % 20) * 0.1,
          minuteMs + 1_000,
        ),
        minuteMs + 1_500,
        minute === 391,
      )
    }
    // Bar older than fullBarWindowStarts triggers lastUnretainedBarSequence (Accepted, notifyDataChange: false).
    step(
      makeBarRecord(universe.topics.bars, 'AAPL', String(barOffset++), baseMs - 60_000, 199, baseMs + 393 * 60_000),
      baseMs + 393 * 60_000 + 500,
    )

    // 4. Ingest valid rolling features, duplicate featureId, ignored foreign definitionId, and invalid JSON.
    let featureOffset = 0
    for (const entries of fixture.cut.projection.features.values()) {
      for (const entry of entries.slice(0, 2)) {
        const rec: KafkaMarketRecord = {
          topic: universe.topics.features,
          partition: 0,
          offset: String(featureOffset++),
          timestampMs: entry.value.computedAtMs,
          value: JSON.stringify(entry.value),
        }
        step(rec, entry.availableAtMs, featureOffset === 1)
        // Duplicate featureId at a newer offset (ignored, sequenceChanged = true).
        step({ ...rec, offset: String(featureOffset++) }, entry.availableAtMs + 10)
      }
    }
    step(
      {
        topic: universe.topics.features,
        partition: 0,
        offset: String(featureOffset++),
        value: JSON.stringify({ material: { definitionId: 'other-feature-def-v1' } }),
      },
      baseMs + 65_000,
    )
    step(
      { topic: universe.topics.features, partition: 0, offset: String(featureOffset++), value: '{bad-feature' },
      baseMs + 65_100,
    )

    // 5. Ingest TA signals (PT1S, PT1M, invalid base64 rejection, conflicting duplicate offset).
    const taPayload0 = encodeTaSignalBase64({
      symbol: 'AAPL',
      seq: 1n,
      size: 'PT1S',
      windowStartMs: baseMs,
      windowEndMs: baseMs + 1_000,
      ingestTs: new Date(baseMs + 1_050).toISOString(),
    })
    const taPayload1 = encodeTaSignalBase64({
      symbol: 'AAPL',
      seq: 2n,
      size: 'PT1M',
      windowStartMs: baseMs,
      windowEndMs: baseMs + 60_000,
      ingestTs: new Date(baseMs + 60_050).toISOString(),
    })
    step(
      { topic: taTopic, partition: 0, offset: '0', timestampMs: baseMs + 1_050, value: taPayload0 },
      baseMs + 1_100,
      true,
    )
    step(
      { topic: taTopic, partition: 0, offset: '1', timestampMs: baseMs + 60_050, value: taPayload1 },
      baseMs + 60_100,
    )
    step(
      { topic: taTopic, partition: 0, offset: '2', timestampMs: baseMs + 60_100, value: '!!!not-base64!!!' },
      baseMs + 60_200,
    )
    step(
      { topic: taTopic, partition: 0, offset: '0', timestampMs: baseMs + 60_200, value: taPayload1 },
      baseMs + 60_300,
    )

    // 6. Ingest Webull bars, MQTT ticks, and invalid payload rejection.
    step(makeWebullBarRecord(webullTopic, 'AAPL', '0', baseMs, baseMs + 61_000, '101.5'), baseMs + 61_100, true)
    step(
      makeWebullMqttTickRecord(webullTopic, 'AAPL', '1', baseMs + 62_000, baseMs + 62_050, '201.75', '100'),
      baseMs + 62_100,
    )
    step(
      makeWebullMqttTickRecord(webullTopic, 'AAPL', '2', baseMs + 63_000, baseMs + 63_050, '202.00', '50'),
      baseMs + 63_100,
    )
    step(
      { topic: webullTopic, partition: 0, offset: '3', timestampMs: baseMs + 64_000, value: '{bad-webull' },
      baseMs + 64_100,
    )

    // 7. Technical features: valid acceptance, duplicate featureId, conflicting offset, and invalid payload.
    let techOffset = 0
    for (const entries of fixture.cut.projection.technicalFeatures.values()) {
      for (const entry of entries.slice(0, 2)) {
        const rec: KafkaMarketRecord = {
          topic: technicalTopic,
          partition: 0,
          offset: String(techOffset++),
          timestampMs: entry.value.computedAtMs,
          value: JSON.stringify(entry.value),
        }
        step(rec, entry.availableAtMs, techOffset === 1)
        step({ ...rec, offset: String(techOffset++) }, entry.availableAtMs + 10)
      }
    }
    step(
      { topic: technicalTopic, partition: 0, offset: '0', timestampMs: baseMs + 65_000, value: '{"conflict":true}' },
      baseMs + 65_050,
    )
    step(
      {
        topic: technicalTopic,
        partition: 0,
        offset: String(techOffset++),
        timestampMs: baseMs + 65_000,
        value: '{bad-tech',
      },
      baseMs + 65_100,
    )

    // Final live snapshot must match pure StreamingProjection bit-for-bit.
    expect(live.snapshot()).toEqual(pure)

    // Every historical CoW snapshot captured mid-stream must remain 100% isolated from all later arrivals!
    expect(savedSnapshots.length).toBeGreaterThanOrEqual(7)
    for (const { liveSnap, pureSnap } of savedSnapshots) {
      expect(liveSnap).toEqual(pureSnap)
    }
  })

  test('invalidates parent snapshotCache on non-advancing delegated TA-signal and Webull conflict/transport rejections', () => {
    const fixture = streamingFixture()
    const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)!
    const webullTopic = 'dorvud.webull.raw.v1'
    const taTopic = 'torghut.ta-signals.v1'
    const universe: StreamingUniverse = {
      ...baseSource,
      topics: { ...baseSource.topics, webullBars: webullTopic, taSignals: taTopic },
    }
    const baseMs = Date.parse('2026-09-04T14:30:00.000Z')
    let pure = emptyStreamingProjection('delegated-cache-epoch', undefined, webullTopic, taTopic)
    const live = createLiveStreamingProjection('delegated-cache-epoch', undefined, webullTopic, taTopic)

    // 1. Ingest a valid TA signal at offset 0 and cache the snapshot.
    const taPayload0 = encodeTaSignalBase64({
      symbol: 'AAPL',
      seq: 1n,
      size: 'PT1S',
      windowStartMs: baseMs,
      windowEndMs: baseMs + 1_000,
      ingestTs: new Date(baseMs + 1_050).toISOString(),
    })
    const taPayloadConflict = encodeTaSignalBase64({
      symbol: 'AAPL',
      seq: 2n,
      size: 'PT1S',
      windowStartMs: baseMs,
      windowEndMs: baseMs + 1_000,
      ingestTs: new Date(baseMs + 1_060).toISOString(),
    })
    const taValid: KafkaMarketRecord = {
      topic: taTopic,
      partition: 0,
      offset: '0',
      timestampMs: baseMs + 1_050,
      value: taPayload0,
    }
    pure = incorporateMarketRecord(pure, taValid, universe, baseMs + 1_100)
    live.incorporate(taValid, universe, baseMs + 1_100)

    const taQuery = {
      ...fixture.query,
      observedAt: new Date(baseMs + 2_000).toISOString(),
    }
    const snapBeforeTaConflict = live.snapshot()
    const pureBeforeTaConflict = pure
    expect(snapBeforeTaConflict).toEqual(pureBeforeTaConflict)
    expect(snapBeforeTaConflict.taSignals.rejections).toHaveLength(0)
    expect(snapBeforeTaConflict.taSignals.conflictsByPartition.size).toBe(0)
    expect(selectTaSignals(snapBeforeTaConflict.taSignals, taQuery, ['AAPL'])).toHaveLength(1)

    // Redeliver conflicting bytes at the SAME offset 0 (sequence does NOT advance!).
    const taConflict: KafkaMarketRecord = {
      topic: taTopic,
      partition: 0,
      offset: '0',
      timestampMs: baseMs + 1_060,
      value: taPayloadConflict,
    }
    const prevPureTa = pure
    pure = incorporateMarketRecord(pure, taConflict, universe, baseMs + 1_200)
    const taRes = live.incorporate(taConflict, universe, baseMs + 1_200)
    assertStepParity(prevPureTa, pure, taRes)
    expect(taRes.sequenceChanged).toBe(false)
    expect(taRes.taSignalRejected).toBe(true)

    const snapAfterTaConflict = live.snapshot()
    expect(snapAfterTaConflict).not.toBe(snapBeforeTaConflict)
    expect(snapAfterTaConflict).toEqual(pure)
    expect(snapAfterTaConflict.taSignals.conflictsByPartition.get(`${taTopic}:0`)?.recent).toHaveLength(1)
    expect(snapAfterTaConflict.taSignals.rejections).toHaveLength(1)
    // selectTaSignals now excludes the conflicted TA evidence on the updated snapshot!
    expect(selectTaSignals(snapAfterTaConflict.taSignals, taQuery, ['AAPL'])).toHaveLength(0)
    // Prior cached snapshot stays completely isolated!
    expect(snapBeforeTaConflict).toEqual(pureBeforeTaConflict)
    expect(snapBeforeTaConflict.taSignals.conflictsByPartition.size).toBe(0)
    expect(selectTaSignals(snapBeforeTaConflict.taSignals, taQuery, ['AAPL'])).toHaveLength(1)

    // 2. Ingest a valid Webull bar at offset 0 and cache the snapshot.
    const webullValid = makeWebullBarRecord(webullTopic, 'AAPL', '0', baseMs, baseMs + 61_000, '101.5')
    pure = incorporateMarketRecord(pure, webullValid, universe, baseMs + 61_100)
    live.incorporate(webullValid, universe, baseMs + 61_100)

    const snapBeforeWebullConflict = live.snapshot()
    const pureBeforeWebullConflict = pure
    expect(snapBeforeWebullConflict).toEqual(pureBeforeWebullConflict)
    expect(snapBeforeWebullConflict.webull.bars.get('AAPL')).toHaveLength(1)
    expect(snapBeforeWebullConflict.webull.rejections).toHaveLength(0)
    expect(snapBeforeWebullConflict.webull.mqttRejections).toHaveLength(0)

    // Redeliver conflicting bytes at the SAME offset 0 (sequence does NOT advance!).
    const webullConflict = makeWebullBarRecord(webullTopic, 'AAPL', '0', baseMs, baseMs + 61_000, '101.75')
    const prevPureWb = pure
    pure = incorporateMarketRecord(pure, webullConflict, universe, baseMs + 61_200)
    const wbRes = live.incorporate(webullConflict, universe, baseMs + 61_200)
    assertStepParity(prevPureWb, pure, wbRes)
    expect(wbRes.sequenceChanged).toBe(false)
    expect(wbRes.webullRejected).toBe(true)
    expect(wbRes.webullMqttRejected).toBe(true)

    const snapAfterWebullConflict = live.snapshot()
    expect(snapAfterWebullConflict).not.toBe(snapBeforeWebullConflict)
    expect(snapAfterWebullConflict).toEqual(pure)
    expect(snapAfterWebullConflict.webull.rejections).toHaveLength(1)
    expect(snapAfterWebullConflict.webull.mqttRejections).toHaveLength(1)
    // Prior cached snapshot stays completely isolated!
    expect(snapBeforeWebullConflict).toEqual(pureBeforeWebullConflict)

    // 3. Invalid-transport Webull rejection (negative partition, sequence does NOT advance!) also invalidates cache.
    const snapBeforeWebullInvalid = live.snapshot()
    const pureBeforeWebullInvalid = pure
    const webullInvalidTransport: KafkaMarketRecord = { ...webullValid, partition: -1 }
    const prevPureWbInv = pure
    pure = incorporateMarketRecord(pure, webullInvalidTransport, universe, baseMs + 61_300)
    const wbInvRes = live.incorporate(webullInvalidTransport, universe, baseMs + 61_300)
    assertStepParity(prevPureWbInv, pure, wbInvRes)
    expect(wbInvRes.sequenceChanged).toBe(false)
    const snapAfterWebullInvalid = live.snapshot()
    expect(snapAfterWebullInvalid).not.toBe(snapBeforeWebullInvalid)
    expect(snapAfterWebullInvalid).toEqual(pure)
    expect(snapBeforeWebullInvalid).toEqual(pureBeforeWebullInvalid)
  })

  test('property: randomized multi-symbol quote/trade/bar/rejection streams stay bit-exact between pure and live paths', () => {
    const universe: StreamingUniverse = {
      universeId: 'prop-parity',
      universeSymbolHash: '0'.repeat(64),
      symbols: ['AAPL', 'MSFT'],
      topics: { bars: 'bars', quotes: 'quotes', trades: 'trades', features: 'features' },
    }
    const baseMs = Date.parse('2026-09-04T14:30:00.000Z')
    checkProperty(
      'live-vs-pure-streaming-parity',
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constantFrom('quote', 'trade', 'bar', 'invalid-quote'),
            symbol: fc.constantFrom('AAPL', 'MSFT'),
            priceCents: fc.integer({ min: 10000, max: 10500 }),
            deltaMs: fc.integer({ min: 1, max: 2_500 }),
            takeSnapshot: fc.boolean(),
          }),
          { minLength: 10, maxLength: 80 },
        ),
        (events) => {
          let pure = emptyStreamingProjection('prop-epoch')
          const live = createLiveStreamingProjection('prop-epoch')
          const offsets = { quotes: 0, trades: 0, bars: 0 }
          let clockMs = baseMs
          const checkpoints: Array<{ readonly liveSnap: StreamingProjection; readonly pureSnap: StreamingProjection }> =
            []
          for (const event of events) {
            clockMs += event.deltaMs
            const price = event.priceCents / 100
            let record: KafkaMarketRecord
            if (event.kind === 'quote') {
              record = makeQuoteRecord('quotes', event.symbol, String(offsets.quotes++), clockMs, price, price + 0.05)
            } else if (event.kind === 'trade') {
              record = makeTradeRecord(
                'trades',
                event.symbol,
                String(offsets.trades++),
                clockMs,
                price,
                10,
                offsets.trades,
              )
            } else if (event.kind === 'bar') {
              const minuteMs = Math.floor(clockMs / 60_000) * 60_000
              record = makeBarRecord('bars', event.symbol, String(offsets.bars++), minuteMs, price, clockMs)
            } else {
              record = { topic: 'quotes', partition: 0, offset: String(offsets.quotes++), value: 'not-json' }
            }
            const prevPure = pure
            pure = incorporateMarketRecord(pure, record, universe, clockMs + 5)
            const res = live.incorporate(record, universe, clockMs + 5)
            assertStepParity(prevPure, pure, res)
            if (event.takeSnapshot) {
              checkpoints.push({ liveSnap: live.snapshot(), pureSnap: pure })
            }
          }
          expect(live.snapshot()).toEqual(pure)
          for (const { liveSnap, pureSnap } of checkpoints) {
            expect(liveSnap).toEqual(pureSnap)
          }
        },
      ),
      25,
    )
  })
})

describe('makeKafkaMarketProjection monitor churn, offsetMemo stability, and readCompact parity', () => {
  const config: KafkaMarketConfig = {
    brokers: ['unused:9092'],
    username: 'test',
    password: Redacted.make('unused'),
    groupPrefix: 'test',
    operationTimeoutMs: 1000,
    bootstrapTimeoutMs: 5000,
    timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
  }

  class TrackingTransport implements KafkaProjectionTransport {
    drainedCalls = 0
    invalidated: ((cause: unknown) => void) | undefined
    private progressed: (() => void) | undefined
    private drainedValue: readonly KafkaPartitionPosition[] | undefined
    private queue: KafkaConsumedRecord[] = []
    private pending: ((value: IteratorResult<KafkaConsumedRecord>) => void) | undefined
    private closed = false

    constructor(topics: readonly string[]) {
      this.drainedValue = topics.map((topic) => ({ topic, partition: 0, offset: '0' }))
    }

    get drained() {
      return this.drainedValue
    }
    set drained(value: readonly KafkaPartitionPosition[] | undefined) {
      this.drainedValue = value
      this.progressed?.()
    }

    send(record: KafkaConsumedRecord) {
      if (this.pending !== undefined) {
        const resolve = this.pending
        this.pending = undefined
        resolve({ done: false, value: record })
      } else {
        this.queue.push(record)
      }
    }

    offsets: KafkaProjectionTransport['offsets'] = async (topics) =>
      topics.map((topic) => ({ topic, partition: 0, offset: '0' }))

    consume = async (
      _positions: readonly KafkaPartitionPosition[],
      invalidated: (cause: unknown) => void,
      progressed: () => void,
    ): Promise<KafkaProjectionStream> => {
      this.invalidated = invalidated
      this.progressed = progressed
      return {
        queuedRecords: () => this.queue.length,
        drainedPositions: () => {
          this.drainedCalls++
          return this.drainedValue
        },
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

    close = async () => {
      this.closed = true
      this.pending?.({ done: true, value: undefined })
      this.pending = undefined
      return { _tag: 'Closed' as const }
    }
  }

  test('monitor stays parked post-bootstrap, preserves offsetMemo on untouched partitions, updates lazily, and still reacts to invalidation', async () => {
    const universe: StreamingUniverse = {
      universeId: 'monitor-test',
      universeSymbolHash: '0'.repeat(64),
      symbols: ['AAPL'],
      topics: { bars: 'bars', quotes: 'quotes', trades: 'trades', features: 'features' },
    }
    const topics = Object.values(universe.topics)
    const transports: TrackingTransport[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const startMs = Date.parse('2026-09-04T14:30:00.000Z')
          yield* TestClock.setTime(startMs)
          const market = yield* makeKafkaMarketProjection(config, [universe], () => {
            const transport = new TrackingTransport(topics)
            transports.push(transport)
            return transport
          })
          yield* TestClock.adjust('1 second')
          const transport = transports[0]!
          const beforeCut = yield* market.read
          const beforeBarsPos = beforeCut.positions.find((p) => p.topic === 'bars')
          const beforeTradesPos = beforeCut.positions.find((p) => p.topic === 'trades')
          const beforeFeaturesPos = beforeCut.positions.find((p) => p.topic === 'features')
          const drainedCallsAfterBootstrap = transport.drainedCalls

          // Stream 100 post-bootstrap quotes: monitor MUST NOT wake or poll drainedPositions().
          for (let i = 0; i < 100; i++) {
            const at = yield* Clock.currentTimeMillis
            transport.send({
              ...makeQuoteRecord('quotes', 'AAPL', String(i), at, 200 + i * 0.01, 202),
              timestampMs: at,
              leaderEpoch: 1,
            })
            yield* TestClock.adjust('10 millis')
          }
          while ((yield* market.status).sequence < 100) yield* Effect.yieldNow

          expect(transport.drainedCalls).toBe(drainedCallsAfterBootstrap)

          const afterCut = yield* market.read
          expect(afterCut.positions.find((p) => p.topic === 'quotes')?.offset).toBe('100')
          // Untouched partitions keep the exact same position object reference (no full positions rebuild!).
          expect(afterCut.positions.find((p) => p.topic === 'bars')).toBe(beforeBarsPos)
          expect(afterCut.positions.find((p) => p.topic === 'trades')).toBe(beforeTradesPos)
          expect(afterCut.positions.find((p) => p.topic === 'features')).toBe(beforeFeaturesPos)
          // Earlier readCut snapshot remains isolated from the 100 subsequent quote arrivals.
          expect(beforeCut.projection.sequence).toBe(0)
          expect(beforeCut.projection.quotes.size).toBe(0)
          expect(afterCut.projection.sequence).toBe(100)
          expect(afterCut.projection.quotes.get('AAPL')?.value.sourceOffset).toBe('99')

          // Drained skip advances lazily on next read without waking monitor.
          transport.drained = topics.map((topic) => ({ topic, partition: 0, offset: '250' }))
          for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
          expect(transport.drainedCalls).toBe(drainedCallsAfterBootstrap)
          const drainedCut = yield* market.readForLiquidation
          expect(transport.drainedCalls).toBe(drainedCallsAfterBootstrap + 1)
          expect(drainedCut.positions.find((p) => p.topic === 'quotes')?.offset).toBe('250')

          // Post-bootstrap invalidation still tears down the epoch immediately and triggers recovery.
          transport.invalidated?.(new Error('reassigned post-bootstrap'))
          expect(Exit.isFailure(yield* Effect.exit(market.read))).toBe(true)
          yield* TestClock.adjust('3 seconds')
          const recovered = yield* market.read
          expect(recovered.projection.epoch).not.toBe(beforeCut.projection.epoch)
          expect(transports).toHaveLength(2)
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
    )
  })

  test('readCompact(query) and inspectPricingQuote match read + compactStreamingProjection bit-for-bit and stay isolated', async () => {
    const fixture = streamingFixture()
    const source = fixture.cut.projection.sources.get(fixture.query.universeId)!
    const topics = [source.topics.bars, source.topics.quotes, source.topics.trades, source.topics.features]
    const observedMs = Date.parse(fixture.query.observedAt)
    const records: KafkaConsumedRecord[] = []
    for (const bar of fixture.archive.bars) {
      records.push({
        topic: bar.sourceTopic,
        partition: bar.sourcePartition,
        offset: bar.sourceOffset,
        timestampMs: Date.parse(bar.ingestedAt),
        leaderEpoch: 1,
        value: JSON.stringify({
          version: 2,
          provider: bar.provider,
          feed: bar.feed,
          delayClass: bar.delayClass,
          marketSession: bar.marketSession,
          channel: bar.channel,
          symbol: bar.symbol,
          eventTs: bar.eventAt,
          ingestTs: bar.ingestedAt,
          isFinal: bar.final,
          payload: {
            t: bar.eventAt,
            o: bar.open,
            h: bar.high,
            l: bar.low,
            c: bar.close,
            v: bar.volume,
            vw: bar.vwap,
            n: bar.tradeCount === null ? null : Number(bar.tradeCount),
          },
        }),
      })
    }
    for (const quote of fixture.archive.quotes) {
      records.push({
        topic: quote.sourceTopic,
        partition: quote.sourcePartition,
        offset: quote.sourceOffset,
        timestampMs: Date.parse(quote.ingestedAt),
        leaderEpoch: 1,
        value: JSON.stringify({
          version: 2,
          provider: quote.provider,
          feed: quote.feed,
          delayClass: quote.delayClass,
          marketSession: quote.marketSession,
          channel: 'quotes',
          symbol: quote.symbol,
          eventTs: quote.eventAt,
          ingestTs: quote.ingestedAt,
          payload: {
            S: quote.symbol,
            t: quote.eventAt,
            bp: quote.bidPrice,
            bs: quote.bidSize,
            ap: quote.askPrice,
            as: quote.askSize,
          },
        }),
      })
    }
    for (const trade of fixture.archive.trades) {
      records.push({
        topic: trade.sourceTopic,
        partition: trade.sourcePartition,
        offset: trade.sourceOffset,
        timestampMs: Date.parse(trade.ingestedAt),
        leaderEpoch: 1,
        value: JSON.stringify({
          version: 2,
          provider: trade.provider,
          feed: trade.feed,
          delayClass: trade.delayClass,
          marketSession: trade.marketSession,
          channel: 'trades',
          symbol: trade.symbol,
          eventTs: trade.eventAt,
          ingestTs: trade.ingestedAt,
          payload: { t: trade.eventAt, p: trade.price, s: trade.size },
        }),
      })
    }
    for (const entries of fixture.cut.projection.features.values()) {
      for (const entry of entries) {
        records.push({
          topic: entry.topic,
          partition: entry.partition,
          offset: entry.offset,
          timestampMs: entry.value.computedAtMs,
          leaderEpoch: 1,
          value: JSON.stringify(entry.value),
        })
      }
    }

    // Sort per (topic, partition) in ascending Kafka offset order, just as a real Kafka partition delivers records.
    records.sort((a, b) =>
      a.topic !== b.topic
        ? a.topic < b.topic
          ? -1
          : 1
        : a.partition !== b.partition
          ? a.partition - b.partition
          : Number(BigInt(a.offset) - BigInt(b.offset)),
    )

    const transport = new TrackingTransport(topics)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(observedMs - 1_000)
          const market = yield* makeKafkaMarketProjection(config, [source], () => transport)
          yield* TestClock.adjust('1 second')
          for (const rec of records) transport.send(rec)
          while ((yield* market.read).consumerSequence < records.length) yield* Effect.yieldNow

          const compactDecision = yield* market.readCompact(fixture.query)
          const fullCut = yield* market.read
          const referenceCompact = Result.getOrThrow(compactStreamingProjection(fullCut, fixture.query))
          expect(compactDecision.projection).toEqual(referenceCompact)
          expect(compactDecision.positions).toEqual(fullCut.positions)
          expect(compactDecision.deliveredPositions).toEqual(fullCut.deliveredPositions)
          expect(compactDecision.consumerSequence).toBe(fullCut.consumerSequence)

          const snapCompact = Result.getOrThrow(constructStreamingSnapshot(compactDecision, fixture.query))
          const snapFull = Result.getOrThrow(constructStreamingSnapshot(fullCut, fixture.query))
          expect(snapCompact).toEqual(snapFull)
          expect(persistIntradayRecordRows(snapCompact)).toEqual(persistIntradayRecordRows(snapFull))

          // Liquidation & inspectPricingQuote parity.
          const {
            candidateSymbols: _candidates,
            candidateEvidencePolicy: _policy,
            benchmarkSymbols: _benchmarks,
            benchmarkEvidencePolicy: _benchmarkPolicy,
            ...baseQuery
          } = fixture.query
          const liquidationQuery = {
            ...baseQuery,
            purpose: IntradaySnapshotPurpose.Liquidation,
            symbols: ['QQQ'],
            rangeStartAt: '2026-09-04T14:29:00.000Z',
            minimumWatermarkLagMs: 0,
          }
          const compactLiq = yield* market.readCompact(liquidationQuery)
          const fullLiq = yield* market.readForLiquidation
          expect(compactLiq.projection).toEqual(
            Result.getOrThrow(compactStreamingProjection(fullLiq, liquidationQuery)),
          )
          expect(yield* market.inspectPricingQuote(liquidationQuery, 60_000)).toEqual(
            inspectStreamingPricingQuote(fullLiq, liquidationQuery, 60_000),
          )

          // Rejected query fails with the same IntradaySnapshotFailure as compactStreamingProjection.
          const badQuery = {
            ...fixture.query,
            observedAt: new Date(fullCut.bootstrap.observedAtMs - 1).toISOString(),
          }
          const badCompact = yield* market.readCompact(badQuery).pipe(Effect.result)
          const badRef = compactStreamingProjection(fullCut, badQuery)
          expect(Result.isFailure(badCompact)).toBe(true)
          expect(Result.isFailure(badRef)).toBe(true)
          if (Result.isFailure(badCompact) && Result.isFailure(badRef)) {
            expect(badCompact.failure).toMatchObject({ reason: badRef.failure.reason, message: badRef.failure.message })
          }

          // Subsequent arrivals MUST NOT mutate the returned compactDecision projection.
          const compactBeforeLaterQuotes = structuredClone(compactDecision.projection)
          const nextQuoteOffset = Number(fullCut.projection.offsets.get(`${source.topics.quotes}:0`) ?? '0') + 1
          for (let i = 0; i < 20; i++) {
            const at = observedMs + 1_000 + i * 500
            yield* TestClock.setTime(at)
            transport.send({
              ...makeQuoteRecord(source.topics.quotes, 'AAPL', String(nextQuoteOffset + i), at, 250 + i, 251 + i),
              timestampMs: at,
              leaderEpoch: 1,
            })
          }
          while ((yield* market.read).consumerSequence < records.length + 20) yield* Effect.yieldNow
          expect(compactDecision.projection).toEqual(compactBeforeLaterQuotes)
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
    )
  })
})
