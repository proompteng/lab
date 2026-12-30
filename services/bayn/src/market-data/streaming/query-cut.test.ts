import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { serialize } from 'node:v8'
import { MessageChannel } from 'node:worker_threads'
import { Deferred, Effect, Exit, Fiber, Logger, Result } from 'effect'

import { compareCodePoint } from '../../compare'
import { canonicalCollectionHashesV1Result, canonicalHashV1Result, sha256 } from '../../hash'
import { cryptoMarketFixture } from '../../testing/crypto-market-fixture'
import { streamingFixture, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import {
  IntradayBenchmarkEvidencePolicy,
  IntradayCandidateEvidencePolicy,
  IntradaySnapshotPurpose,
  type IntradaySnapshotQuery,
} from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { incorporateHftOfiQuoteTick, incorporateHftOfiTradeTick, emptyHftOfiProjection } from './hft-ofi-buckets'
import { selectStreamingInputs } from './inputs'
import type { KafkaProjectionCut } from './kafka'
import { serveProjectionWorker } from './market-projection-worker'
import { incorporateMarketRecord, topicPartitionKey, type StreamingProjection } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceStreamingSnapshot } from './replay'
import {
  constructStreamingSnapshot,
  hftOfiBucketsForSnapshot,
  isOwnedMarketSnapshot,
  trailing5sTradeBucketsForSnapshot,
} from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalsTopic, taSignalWireMagicByte } from './ta-signal'
import { emptyTaSignalsProjection, selectTaSignals } from './ta-signals-projection'
import { emptyWebullProjection } from './webull-projection'
import type { ProjectionWorkerRequest, ProjectionWorkerResponse } from './worker'

const equivalent = (cut: KafkaProjectionCut, query: IntradaySnapshotQuery) => {
  const expected = constructStreamingSnapshot(cut, query)
  const compact = compactStreamingProjection(cut, query)
  const actual = Result.flatMap(compact, (projection) => constructStreamingSnapshot({ ...cut, projection }, query))
  if (Result.isFailure(expected)) {
    if (Result.isSuccess(actual)) throw new Error('Compaction accepted a rejected source cut')
    expect(actual.failure).toMatchObject({ reason: expected.failure.reason, message: expected.failure.message })
    expect(actual.failure.facts).toEqual(expected.failure.facts)
  } else {
    if (Result.isFailure(actual)) throw actual.failure
    expect(actual.success).toEqual(expected.success)
    expect(persistIntradayRecordRows(actual.success)).toEqual(persistIntradayRecordRows(expected.success))
  }
  return compact
}

test('query compaction preserves snapshot bytes with histories at their existing entry caps', () => {
  const fixture = streamingFixture()
  const fill = <A>(histories: ReadonlyMap<string, readonly A[]>, size: number, latest = false) =>
    new Map(
      [...histories].map(([symbol, entries]) => [
        symbol,
        Array.from({ length: size }, (_, index) =>
          structuredClone(entries[latest ? entries.length - 1 : index % entries.length]),
        ),
      ]),
    )
  const source = fixture.cut.projection
  const cut = {
    ...fixture.cut,
    projection: {
      ...source,
      bars: fill(source.bars, 244),
      features: fill(source.features, 64),
      technicalFeatures: fill(source.technicalFeatures, 64),
      quoteHistory: fill(source.quoteHistory, 512, true),
      tradeHistory: fill(source.tradeHistory, 512, true),
    },
  }
  const compact = Result.getOrThrow(equivalent(cut, fixture.query))
  expect([...compact.quoteHistory.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.tradeHistory.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.features.values()].every((entries) => entries.length === 1)).toBe(true)
  expect([...compact.technicalFeatures.values()].every((entries) => entries.length === 1)).toBe(true)
  expect(compact.sequence).toBe(source.sequence)
  expect(compact.minimumObservationMs).toBe(source.minimumObservationMs)
})

test('Liquidation retains only the original executable quotes despite full signal history and later quotes', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const symbols = ['QQQ', 'SMH']
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.Liquidation,
    symbols,
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const expected = Result.getOrThrow(constructStreamingSnapshot(cut, request))
  const quoteHistory = new Map(cut.projection.quoteHistory)
  for (const symbol of symbols) {
    const history = quoteHistory.get(symbol)
    const last = history?.at(-1)
    if (history === undefined || last === undefined) throw new Error(`Missing ${symbol} quote fixture`)
    quoteHistory.set(symbol, [...history, { ...last, availableAtMs: Date.parse(query.observedAt) + 1 }])
  }
  const compact = Result.getOrThrow(equivalent({ ...cut, projection: { ...cut.projection, quoteHistory } }, request))
  expect(compact.bars.size).toBe(0)
  expect(compact.trades.size).toBe(0)
  expect(compact.features.size).toBe(0)
  const actual = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, request))
  expect(actual).toEqual(expected)
  expect(actual.manifest.streaming.records).toHaveLength(2)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(actual.manifest, Result.getOrThrow(persistIntradayRecordRows(actual))),
    ),
  ).toEqual(actual)
})

test('EntryPricing retains latest quote and latest trade per symbol while ignoring later records', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const symbols = ['QQQ', 'SMH']
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.EntryPricing,
    symbols,
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const expected = Result.getOrThrow(constructStreamingSnapshot(cut, request))
  const quoteHistory = new Map(cut.projection.quoteHistory)
  const tradeHistory = new Map(cut.projection.tradeHistory)
  for (const symbol of symbols) {
    const quotes = quoteHistory.get(symbol)
    const lastQuote = quotes?.at(-1)
    if (quotes === undefined || lastQuote === undefined) throw new Error(`Missing ${symbol} quote fixture`)
    quoteHistory.set(symbol, [...quotes, { ...lastQuote, availableAtMs: Date.parse(query.observedAt) + 1 }])
    const trades = tradeHistory.get(symbol)
    const lastTrade = trades?.at(-1)
    if (trades === undefined || lastTrade === undefined) throw new Error(`Missing ${symbol} trade fixture`)
    tradeHistory.set(symbol, [...trades, { ...lastTrade, availableAtMs: Date.parse(query.observedAt) + 1 }])
  }
  const compact = Result.getOrThrow(
    equivalent({ ...cut, projection: { ...cut.projection, quoteHistory, tradeHistory } }, request),
  )
  expect(compact.bars.size).toBe(0)
  expect(compact.trades.size).toBe(2)
  expect(compact.features.size).toBe(0)
  const actual = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, request))
  expect(actual).toEqual(expected)
  expect(actual.manifest.streaming.records).toHaveLength(4)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(actual.manifest, Result.getOrThrow(persistIntradayRecordRows(actual))),
    ),
  ).toEqual(actual)
})

test('legacy quote-only EntryPricing snapshot reproduces identically with empty trades', () => {
  const { cut, query } = streamingFixture()
  const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...base } = query
  const request = {
    ...base,
    purpose: IntradaySnapshotPurpose.EntryPricing,
    symbols: ['QQQ', 'SMH'],
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const legacyCut = {
    ...cut,
    projection: {
      ...cut.projection,
      trades: new Map(),
      tradeHistory: new Map(),
    },
  }
  const legacy = Result.getOrThrow(constructStreamingSnapshot(legacyCut, request))
  expect(legacy.trades).toHaveLength(0)
  expect(legacy.manifest.streaming.records).toHaveLength(2)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(legacy.manifest, Result.getOrThrow(persistIntradayRecordRows(legacy))),
    ),
  ).toEqual(legacy)
})

test('each boundary rechecks the calendar before source bounds and input selection', () => {
  const { cut, query } = streamingFixture()
  const request = structuredClone(query)
  const selected = Result.getOrThrow(selectStreamingInputs(cut.projection, request))
  const projection = Result.getOrThrow(compactStreamingProjection(cut, request))
  const invalidCut = {
    ...cut,
    projection: { ...projection, features: new Map() },
    positions: [...cut.positions].reverse(),
  }
  expect(constructStreamingSnapshot(invalidCut, request)).toMatchObject({ failure: { reason: 'watermark' } })
  expect(compactStreamingProjection(invalidCut, request)).toMatchObject({ failure: { reason: 'watermark' } })

  Object.assign(request.calendar.providerSessions[0]!, { regularCloseAt: request.rangeEndAt })
  expect(selected.request.calendar).toEqual(query.calendar)
  const invalidCalendar = {
    failure: { reason: 'request', message: 'intraday calendar observation hash does not match its normalized content' },
  }
  expect(constructStreamingSnapshot({ ...cut, projection }, request)).toMatchObject(invalidCalendar)
  expect(compactStreamingProjection(invalidCut, request)).toMatchObject(invalidCalendar)
  expect(selectStreamingInputs(projection, request)).toMatchObject(invalidCalendar)
})

test('both the original and copied query must satisfy policy before selecting inputs', () => {
  const { cut, query } = streamingFixture()
  const invalidPolicy = Object.defineProperty({ ...query }, 'allowSparseExcursionBars', { value: true })
  const forbidden = {
    failure: { reason: 'request', message: 'sparse excursion bars require a protection excursion query' },
  }
  expect(compactStreamingProjection(cut, invalidPolicy)).toMatchObject(forbidden)
  expect(constructStreamingSnapshot(cut, invalidPolicy)).toMatchObject(forbidden)
  const request = Object.defineProperty({ ...query }, 'maximumQuoteAgeMs', { enumerable: false })
  const missingLimit = {
    failure: { reason: 'request', message: 'maximum quote age must be between one second and five minutes' },
  }
  expect(compactStreamingProjection(cut, request)).toMatchObject(missingLimit)
  expect(constructStreamingSnapshot(cut, request)).toMatchObject(missingLimit)
})

test('compaction retains candidate exclusions and rejected, incomplete or unobserved cut failures', () => {
  const fixture = streamingFixture()
  const query = { ...fixture.query, candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2 }
  const withdrawn = streamingFixtureFromRaw(
    {
      ...fixture.archive,
      quotes: fixture.archive.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, askPrice: 0, askSize: 0 } : quote,
      ),
    },
    query,
  )
  equivalent(withdrawn.cut, query)
  equivalent({ ...fixture.cut, positions: [] }, fixture.query)
  equivalent(
    { ...fixture.cut, projection: { ...fixture.cut.projection, availabilityMode: 'simulated' } },
    fixture.query,
  )
  equivalent(fixture.cut, {
    ...fixture.query,
    observedAt: new Date(fixture.cut.bootstrap.observedAtMs - 1).toISOString(),
  })
  equivalent(
    {
      ...fixture.cut,
      projection: {
        ...fixture.cut.projection,
        rejections: new Map([
          [
            `${fixture.query.sourceTopics.quotes}:0`,
            [{ availableAtMs: Date.parse(fixture.query.observedAt) - 1, offset: '999', reason: 'malformed-source' }],
          ],
        ]),
      },
    },
    fixture.query,
  )
})

test('compaction retains native Webull capture bytes and first availability alongside the primary source', () => {
  const fixture = streamingFixture()
  const source = fixture.cut.projection.sources.get(fixture.query.universeId)
  if (source === undefined) throw new Error('Fixture source is required')
  const topic = 'webull'
  const universe = { ...source, topics: { ...source.topics, webullBars: topic } }
  const end = Date.parse(fixture.query.rangeEndAt)
  const payload = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol: 'AAPL',
          delay_minutes: '0',
          result: [
            {
              time: new Date(end - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: 'RTH',
              open: '100',
              high: '102',
              low: '99',
              close: '101.000000000000000001',
              volume: '25000',
            },
          ],
        },
      ],
    }),
  )
  const value = JSON.stringify({
    version: 1,
    provider: 'webull',
    feed: 'nasdaq_basic',
    captureId: '96d77600-414a-4211-9342-f3a986254fbc',
    receivedAt: new Date(end).toISOString(),
    source: {
      type: 'http',
      endpoint: '/market-data/stocks/bars/list',
      requestedSymbols: ['AAPL'],
      requestBody: JSON.stringify({
        symbols: ['AAPL'],
        category: 'US_STOCK',
        timespan: 'M1',
        count: '5',
        real_time_required: true,
        trading_sessions: 'PRE,RTH,ATH',
        start_time: end - 300_000,
        end_time: end - 1,
      }),
    },
    payloadBase64: payload.toString('base64'),
    payloadSha256: sha256(payload),
  })
  const projection = incorporateMarketRecord(
    { ...fixture.cut.projection, webull: emptyWebullProjection(topic) },
    { topic, partition: 0, offset: '0', timestampMs: end, value },
    universe,
    end + 1,
  )
  const retained = projection.webull.bars.get('AAPL')
  if (retained === undefined) throw new Error('Webull fixture bar is required')
  const cut = {
    ...fixture.cut,
    projection: {
      ...projection,
      webull: {
        ...projection.webull,
        bars: new Map([['AAPL', Array.from({ length: 64 }, () => structuredClone(retained[0]!))]]),
      },
    },
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
      ],
    },
    positions: [...fixture.cut.positions, { topic, partition: 0, offset: '1' }],
  }
  const compact = Result.getOrThrow(equivalent(cut, fixture.query))
  expect(compact.webull.bars.get('AAPL')).toHaveLength(1)
  const bar = compact.webull.bars.get('AAPL')?.[0]
  expect(bar?.delivery.record.value).toBe(value)
  expect(bar?.delivery.availableAtMs).toBe(end + 1)
})

test('canonical encoding cache preserves exact hashes for frozen bars and never caches mutable unfrozen bars', () => {
  const fixture = streamingFixture()
  const baseBars = fixture.cut.projection.bars
  const frozenBars = new Map(
    [...baseBars].map(([symbol, history]) => [
      symbol,
      history.map((entry) => ({ ...entry, value: Object.freeze({ ...entry.value }) })),
    ]),
  )
  const frozenCut = { ...fixture.cut, projection: { ...fixture.cut.projection, bars: frozenBars } }
  const firstFrozen = Result.getOrThrow(constructStreamingSnapshot(frozenCut, fixture.query))
  const secondFrozen = Result.getOrThrow(constructStreamingSnapshot(frozenCut, fixture.query))
  expect(secondFrozen.manifest).toEqual(firstFrozen.manifest)
  expect(secondFrozen.manifest.barsContentHash).toBe(fixture.snapshot.manifest.barsContentHash)
  expect(secondFrozen.manifest.contentHash).toBe(fixture.snapshot.manifest.contentHash)
  expect(secondFrozen.manifest.snapshotId).toBe(fixture.snapshot.manifest.snapshotId)
  expect(Result.getOrThrow(persistIntradayRecordRows(secondFrozen))).toEqual(
    Result.getOrThrow(persistIntradayRecordRows(fixture.snapshot)),
  )

  const mutableBars = new Map(
    [...baseBars].map(([symbol, history]) => [
      symbol,
      history.map((entry) => ({ ...entry, value: { ...entry.value } })),
    ]),
  )
  const firstMutableEntry = mutableBars.get('AAPL')?.[0]
  if (firstMutableEntry === undefined) throw new Error('Expected mutable AAPL bar')
  const mutableCut = { ...fixture.cut, projection: { ...fixture.cut.projection, bars: mutableBars } }
  const beforeMutation = Result.getOrThrow(constructStreamingSnapshot(mutableCut, fixture.query))
  const originalVolume = beforeMutation.bars.find((bar) => bar.symbol === 'AAPL')?.volume
  ;(firstMutableEntry.value as { volume: number }).volume = firstMutableEntry.value.volume + 1
  // Post-call mutation of caller-owned unfrozen input cannot mutate the owned snapshot.
  expect(beforeMutation.bars.find((bar) => bar.symbol === 'AAPL')?.volume).toBe(originalVolume)
  const afterMutation = Result.getOrThrow(constructStreamingSnapshot(mutableCut, fixture.query))
  expect(afterMutation.manifest.barsContentHash).not.toBe(beforeMutation.manifest.barsContentHash)
  expect(afterMutation.manifest.contentHash).not.toBe(beforeMutation.manifest.contentHash)

  // Tampered price on a snapshot copy loses owned identity and fails replay verification.
  const firstBar = beforeMutation.bars[0]!
  const tampered = {
    ...beforeMutation,
    bars: [{ ...firstBar, close: firstBar.close + 1 }, ...beforeMutation.bars.slice(1)],
  }
  expect(isOwnedMarketSnapshot(beforeMutation)).toBe(true)
  expect(isOwnedMarketSnapshot(tampered)).toBe(false)
  const rows = Result.getOrThrow(persistIntradayRecordRows(tampered))
  expect(Result.isFailure(reproduceStreamingSnapshot(tampered.manifest, rows))).toBe(true)

  // Shared-context collection hashing matches whole-array and per-item canonical hashes bit-for-bit.
  const collection = Result.getOrThrow(canonicalCollectionHashesV1Result(beforeMutation.bars))
  expect(collection.collectionHash).toBe(Result.getOrThrow(canonicalHashV1Result(beforeMutation.bars)))
  expect(collection.itemHashes.get(firstBar)).toBe(Result.getOrThrow(canonicalHashV1Result(firstBar)))
  const invalid = canonicalCollectionHashesV1Result([{ ok: 1 }, { bad: Number.NaN }])
  expect(Result.isFailure(invalid)).toBe(true)
  if (Result.isFailure(invalid)) expect(invalid.failure.path).toBe('$[1].bad')
})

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
  const kafkaReq = createRequire(realpathSync(req.resolve('@platformatic/kafka')))
  return kafkaReq('avsc') as AvscLike
}

const taAvsc = loadAvsc()
const taAvroType = taAvsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: {
    long: taAvsc.types.LongType.__with({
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
    }),
  },
})

const encodeTaBase64 = (input: {
  readonly symbol: string
  readonly size: 'PT1S' | 'PT1M'
  readonly windowEndMs: number
  readonly seq?: bigint
  readonly ema12?: number
}) => {
  const durationMs = input.size === 'PT1M' ? 60_000 : 1_000
  const windowStartMs = input.windowEndMs - durationMs
  const eventTs = new Date(input.size === 'PT1S' ? input.windowEndMs : windowStartMs).toISOString()
  const ingestTs = new Date(input.windowEndMs + 200).toISOString()
  const body = taAvroType.toBuffer({
    ingest_ts: ingestTs,
    event_ts: eventTs,
    symbol: input.symbol,
    seq: input.seq ?? 1n,
    is_final: true,
    source: 'ta',
    window: {
      size: input.size,
      step: input.size,
      start: new Date(windowStartMs).toISOString(),
      end: new Date(input.windowEndMs).toISOString(),
    },
    macd: { macd: 0.12, signal: 0.08, hist: 0.04 },
    ema: { ema12: input.ema12 ?? 101.25, ema26: 100.75 },
    rsi14: 58.5,
    boll: { mid: 100.5, upper: 102.0, lower: 99.0 },
    vwap: { session: 100.8, w5m: 101.0 },
    imbalance: { spread: 0.01, bid_px: 101.0, ask_px: 101.01, bid_sz: 200, ask_sz: 150 },
    vol_realized: { w60s: 0.0012 },
    microstructure_signal_v1: null,
    version: 2,
  })
  const header = Buffer.allocUnsafe(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, body]).toString('base64')
}

const makeTaRecord = (
  partition: number,
  offset: string,
  symbol: string,
  size: 'PT1S' | 'PT1M',
  windowEndMs: number,
  overrides: { readonly value?: string; readonly ema12?: number; readonly seq?: bigint } = {},
) => {
  const durationMs = size === 'PT1M' ? 60_000 : 1_000
  const eventMs = size === 'PT1S' ? windowEndMs : windowEndMs - durationMs
  return {
    topic: taSignalsTopic,
    partition,
    offset,
    timestampMs: eventMs,
    value:
      overrides.value ??
      encodeTaBase64({
        symbol,
        size,
        windowEndMs,
        ...(overrides.ema12 === undefined ? {} : { ema12: overrides.ema12 }),
        ...(overrides.seq === undefined ? {} : { seq: overrides.seq }),
      }),
  }
}

const makeWebullRecord = (topic: string, symbol: string, rangeEndMs: number, offset = '0') => {
  const payload = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol,
          delay_minutes: '0',
          result: [
            {
              time: new Date(rangeEndMs - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: 'RTH',
              open: '100',
              high: '102',
              low: '99',
              close: '101',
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
    timestampMs: rangeEndMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: '96d77600-414a-4211-9342-f3a986254fbc',
      receivedAt: new Date(rangeEndMs).toISOString(),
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
          start_time: rangeEndMs - 300_000,
          end_time: rangeEndMs - 1,
        }),
      },
      payloadBase64: payload.toString('base64'),
      payloadSha256: sha256(payload),
    }),
  }
}

const buildMultiPartitionTaCut = (options: { readonly futureConflictOnPartition0?: boolean } = {}) => {
  const fixture = streamingFixture()
  const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
  if (baseSource === undefined) throw new Error('Missing fixture source')
  const universe = { ...baseSource, topics: { ...baseSource.topics, taSignals: taSignalsTopic } }
  const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
  const observedAtMs = Date.parse(fixture.query.observedAt)
  let state: StreamingProjection = {
    ...fixture.cut.projection,
    sources: new Map(fixture.cut.projection.sources).set(universe.universeId, universe),
    taSignals: emptyTaSignalsProjection(taSignalsTopic),
  }

  // Partition 0: older resolved conflict, selected AAPL + SPY (PT1M + PT1S), unselected windows, rejections, 256 hashes.
  const oldP0 = makeTaRecord(0, '0', 'AAPL', 'PT1S', observedAtMs - 15_000, { ema12: 99 })
  state = incorporateMarketRecord(state, oldP0, universe, observedAtMs - 14_000)
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '0', 'AAPL', 'PT1S', observedAtMs - 15_000, { ema12: 199 }),
    universe,
    observedAtMs - 13_500,
  )
  for (let i = 1; i <= 5; i++) {
    state = incorporateMarketRecord(
      state,
      makeTaRecord(0, String(i), 'AAPL', 'PT1S', observedAtMs - (12 - i) * 1_000),
      universe,
      observedAtMs - (11 - i) * 1_000,
    )
  }
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '6', 'AAPL', 'PT1M', rangeEndMs, { ema12: 101 }),
    universe,
    rangeEndMs + 200,
  )
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '7', 'AAPL', 'PT1S', observedAtMs - 1_000, { ema12: 102 }),
    universe,
    observedAtMs - 500,
  )
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '8', 'SPY', 'PT1M', rangeEndMs, { ema12: 580 }),
    universe,
    rangeEndMs + 250,
  )
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '9', 'SPY', 'PT1S', observedAtMs - 1_000, { ema12: 581 }),
    universe,
    observedAtMs - 400,
  )
  // Fill non-selected partition-0 hashes with invalid-base64 rejections and extra non-conflicting records.
  state = incorporateMarketRecord(
    state,
    makeTaRecord(0, '10', 'AAPL', 'PT1S', observedAtMs - 2_000, { value: 'not-base64!' }),
    universe,
    observedAtMs - 300,
  )

  // Partition 1: AMZN signal disqualified by an active conflict plus 256 rejections and 256 hashes.
  const amznRec = makeTaRecord(1, '0', 'AMZN', 'PT1M', rangeEndMs, { ema12: 200 })
  state = incorporateMarketRecord(state, amznRec, universe, rangeEndMs + 300)
  for (let i = 1; i <= 260; i++) {
    state = incorporateMarketRecord(
      state,
      makeTaRecord(1, String(i), 'AMZN', 'PT1S', observedAtMs - 1_000, { ema12: 200 + i }),
      universe,
      observedAtMs - 200,
    )
  }
  for (let i = 1; i <= 260; i++) {
    state = incorporateMarketRecord(
      state,
      makeTaRecord(1, String(i), 'AMZN', 'PT1S', observedAtMs - 1_000, { ema12: 900 + i }),
      universe,
      observedAtMs - 100,
    )
  }

  let futureConflictAtMs: number | undefined
  if (options.futureConflictOnPartition0 === true) {
    futureConflictAtMs = observedAtMs + 5_000
    state = incorporateMarketRecord(
      state,
      makeTaRecord(0, '7', 'AAPL', 'PT1S', observedAtMs - 1_000, { ema12: 999 }),
      universe,
      futureConflictAtMs,
    )
  }

  const p0End = String(BigInt(state.offsets.get(topicPartitionKey(taSignalsTopic, 0)) ?? '0') + 1n)
  const p1End = String(BigInt(state.offsets.get(topicPartitionKey(taSignalsTopic, 1)) ?? '0') + 1n)
  const sortPartitions = <T extends { readonly topic: string; readonly partition: number }>(items: readonly T[]) =>
    items.toSorted((a, b) => compareCodePoint(a.topic, b.topic) || a.partition - b.partition)
  const cut: KafkaProjectionCut = {
    ...fixture.cut,
    projection: state,
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: sortPartitions([
        ...fixture.cut.bootstrap.partitions,
        { topic: taSignalsTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: p0End },
        { topic: taSignalsTopic, partition: 1, logStartOffset: '0', startOffset: '0', endOffset: p1End },
      ]),
    },
    positions: sortPartitions([
      ...fixture.cut.positions,
      { topic: taSignalsTopic, partition: 0, offset: p0End },
      { topic: taSignalsTopic, partition: 1, offset: p1End },
    ]),
  }
  return { fixture, cut, universe, futureConflictAtMs }
}

test('compaction strips TA non-selected partitions, rejections, hashes, and resolved conflicts while preserving future conflicts', () => {
  const { fixture, cut } = buildMultiPartitionTaCut({ futureConflictOnPartition0: false })
  const full = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
  // Partition 1 AMZN must be excluded by its active conflict; partition 0 AAPL & SPY retained.
  expect(full.manifest.streaming.taSignals?.records.map((r) => [r.symbol, r.partition])).toEqual([
    ['AAPL', 0],
    ['AAPL', 0],
    ['SPY', 0],
    ['SPY', 0],
  ])

  const compact = Result.getOrThrow(compactStreamingProjection(cut, fixture.query))
  expect(compact.taSignals.rejections).toHaveLength(0)
  expect(compact.taSignals.recentRecordHashes?.size ?? -1).toBe(0)
  expect(compact.taSignals.conflictsByPartition?.has(topicPartitionKey(taSignalsTopic, 1))).toBe(false)
  expect(compact.taSignals.discardedConflictsByPartition?.has(topicPartitionKey(taSignalsTopic, 1))).toBe(false)
  expect(compact.taSignals.conflictsByPartition?.get(topicPartitionKey(taSignalsTopic, 0)) ?? []).toHaveLength(0)
  expect(compact.taSignals.symbols.has('AMZN')).toBe(false)
  expect(compact.taSignals.symbols.get('AAPL')?.pt1m).toHaveLength(1)
  expect(compact.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(1)
  expect(compact.taSignals.symbols.get('SPY')?.pt1m).toHaveLength(1)
  expect(compact.taSignals.symbols.get('SPY')?.pt1s).toHaveLength(1)

  const actual = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, fixture.query))
  expect(actual.manifest).toEqual(full.manifest)
  const rows = Result.getOrThrow(persistIntradayRecordRows(actual))
  expect(rows).toEqual(Result.getOrThrow(persistIntradayRecordRows(full)))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(actual.manifest, rows)).manifest).toEqual(full.manifest)

  // Future conflict on selected partition 0 stays enforced when evaluated at the future timestamp.
  const future = buildMultiPartitionTaCut({ futureConflictOnPartition0: true })
  const futureFull = Result.getOrThrow(constructStreamingSnapshot(future.cut, future.fixture.query))
  const futureCompact = Result.getOrThrow(compactStreamingProjection(future.cut, future.fixture.query))
  const futureActual = Result.getOrThrow(
    constructStreamingSnapshot({ ...future.cut, projection: futureCompact }, future.fixture.query),
  )
  expect(futureActual.manifest).toEqual(futureFull.manifest)
  const laterQuery = {
    ...future.fixture.query,
    observedAt: new Date(future.futureConflictAtMs!).toISOString(),
  }
  expect(selectTaSignals(futureCompact.taSignals, laterQuery, ['AAPL'])).toEqual(
    selectTaSignals(future.cut.projection.taSignals, laterQuery, ['AAPL']),
  )
  expect(selectTaSignals(futureCompact.taSignals, laterQuery, ['AAPL'])).toHaveLength(0)

  // Non-entry purposes and non-IEX feeds drop all TA state while reproducing identical bytes.
  const { candidateSymbols: _c, candidateEvidencePolicy: _p, ...base } = fixture.query
  const liqQuery = {
    ...base,
    purpose: IntradaySnapshotPurpose.Liquidation,
    symbols: ['QQQ', 'SMH'],
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const liqCompact = Result.getOrThrow(compactStreamingProjection(cut, liqQuery))
  expect(liqCompact.taSignals.symbols.size).toBe(0)
  expect(liqCompact.taSignals.rejections).toHaveLength(0)
  expect(liqCompact.taSignals.conflictsByPartition?.size ?? -1).toBe(0)
  expect(liqCompact.taSignals.discardedConflictsByPartition?.size ?? -1).toBe(0)
  expect(liqCompact.taSignals.recentRecordHashes?.size ?? -1).toBe(0)
  expect(Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: liqCompact }, liqQuery)).manifest).toEqual(
    Result.getOrThrow(constructStreamingSnapshot(cut, liqQuery)).manifest,
  )
})

const buildRichMixedCut = () => {
  const {
    fixture,
    cut: taCut,
    universe: baseUniverse,
  } = buildMultiPartitionTaCut({
    futureConflictOnPartition0: false,
  })
  const crypto = cryptoMarketFixture('BTC/USD')
  const cryptoSource = crypto.cut.projection.sources.get(crypto.query.universeId)
  if (cryptoSource === undefined) throw new Error('Missing crypto source fixture')
  const webullTopic = 'dorvud.webull.raw.v1'
  const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const universe = { ...baseUniverse, topics: { ...baseUniverse.topics, webullBars: webullTopic } }
  let state: StreamingProjection = {
    ...taCut.projection,
    sources: new Map(taCut.projection.sources)
      .set(universe.universeId, universe)
      .set(cryptoSource.universeId, cryptoSource),
    webull: emptyWebullProjection(webullTopic),
    duplicateRecordHashes: new Map([
      [
        topicPartitionKey(universe.topics.quotes, 0),
        Array.from({ length: 128 }, (_, i) => ({ offset: String(i), recordHash: sha256(`dup-${i}`) })),
      ],
    ]),
    discardedRejectionsThroughMs: new Map(taCut.projection.discardedRejectionsThroughMs).set(
      topicPartitionKey(cryptoSource.topics.quotes, 0),
      observedAtMs - 10_000,
    ),
    rejections: new Map(taCut.projection.rejections).set(topicPartitionKey(cryptoSource.topics.quotes, 0), [
      { availableAtMs: observedAtMs - 1_000, offset: '99', reason: 'unrelated-crypto-rejection' },
    ]),
    technicalRejections: Array.from({ length: 64 }, (_, i) => ({
      availableAtMs: observedAtMs - 50_000 + i,
      sequence: i + 1,
      topic: 'torghut.technical-features.v1',
      partition: 0,
      offset: String(i),
      reason: 'stale-tech-rejection',
    })),
  }
  state = incorporateMarketRecord(state, makeWebullRecord(webullTopic, 'AAPL', rangeEndMs), universe, rangeEndMs + 1)
  state = {
    ...state,
    webull: {
      ...state.webull,
      rejections: Array.from({ length: 64 }, (_, i) => ({
        availableAtMs: observedAtMs - 50_000 + i,
        sequence: i + 1,
        reason: 'old-webull-rejection',
        symbols: ['SMH'],
      })),
    },
  }
  // Populate HFT OFI buckets from a clean ring buffer for candidate AAPL, benchmark SPY, and unrelated BTC/USD.
  let hftOfi = emptyHftOfiProjection()
  for (const symbol of ['AAPL', 'SPY', 'BTC/USD']) {
    for (let i = 0; i < 6; i++) {
      const atMs = rangeEndMs - (6 - i) * 5_000 + 500
      hftOfi = incorporateHftOfiQuoteTick(hftOfi, {
        symbol,
        eventAtNanos: BigInt(atMs) * 1_000_000n,
        availableAtMs: atMs + 100,
        bidPriceMicros: 100_000_000n + BigInt(i) * 10_000n,
        askPriceMicros: 100_020_000n + BigInt(i) * 10_000n,
        bidSizeAtoms: 100_000_000_000n,
        askSizeAtoms: 100_000_000_000n,
        coordinate: { sourceTopic: universe.topics.quotes, sourcePartition: 0, sourceOffset: String(i) },
      })
      hftOfi = incorporateHftOfiTradeTick(hftOfi, {
        symbol,
        eventAtNanos: BigInt(atMs) * 1_000_000n,
        availableAtMs: atMs + 100,
        priceMicros: 100_010_000n + BigInt(i) * 10_000n,
        sizeAtoms: 10_000_000_000n,
        coordinate: { sourceTopic: universe.topics.trades, sourcePartition: 0, sourceOffset: String(i) },
      })
    }
  }
  // Add an incomplete future-bucket trade for AAPL that compaction must strip.
  hftOfi = incorporateHftOfiTradeTick(hftOfi, {
    symbol: 'AAPL',
    eventAtNanos: BigInt(rangeEndMs + 500) * 1_000_000n,
    availableAtMs: rangeEndMs + 600,
    priceMicros: 101_000_000n,
    sizeAtoms: 5_000_000_000n,
    coordinate: { sourceTopic: universe.topics.trades, sourcePartition: 0, sourceOffset: '99' },
  })
  state = { ...state, hftOfi }

  const sortPartitions = <T extends { readonly topic: string; readonly partition: number }>(items: readonly T[]) =>
    items.toSorted((a, b) => compareCodePoint(a.topic, b.topic) || a.partition - b.partition)
  const webullEnd = String(BigInt(state.offsets.get(topicPartitionKey(webullTopic, 0)) ?? '0') + 1n)
  const cut: KafkaProjectionCut = {
    ...taCut,
    projection: state,
    bootstrap: {
      ...taCut.bootstrap,
      partitions: sortPartitions([
        ...taCut.bootstrap.partitions,
        { topic: webullTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: webullEnd },
        ...crypto.cut.bootstrap.partitions,
      ]),
    },
    positions: sortPartitions([
      ...taCut.positions,
      { topic: webullTopic, partition: 0, offset: webullEnd },
      ...crypto.cut.positions,
    ]),
  }
  const optionalSpyQuery: IntradaySnapshotQuery = {
    ...fixture.query,
    benchmarkSymbols: ['SPY'],
    benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
  }
  return { fixture, cut, query: optionalSpyQuery, cryptoSource }
}

test('optional SPY mixed IEX cut drops unrelated universe, hashes, rejections, and SPY tick/OFI payloads with exact bytes', () => {
  const { cut, query, cryptoSource } = buildRichMixedCut()
  const full = Result.getOrThrow(constructStreamingSnapshot(cut, query))
  const compact = Result.getOrThrow(compactStreamingProjection(cut, query))

  expect(compact.sources.has(cryptoSource.universeId)).toBe(false)
  expect(compact.offsets.size).toBe(0)
  expect(compact.duplicateRecordHashes.size).toBe(0)
  expect(compact.rejections.has(topicPartitionKey(cryptoSource.topics.quotes, 0))).toBe(false)
  expect(compact.discardedRejectionsThroughMs.has(topicPartitionKey(cryptoSource.topics.quotes, 0))).toBe(false)
  expect(compact.technicalRejections).toHaveLength(0)
  expect(compact.webull.rejections).toHaveLength(0)
  expect(compact.quotes.has('SPY')).toBe(false)
  expect(compact.trades.has('SPY')).toBe(false)
  expect(compact.hftOfi.quotes.has('SPY')).toBe(false)
  expect(compact.hftOfi.trades.has('SPY')).toBe(false)
  expect(compact.hftOfi.quotes.has('BTC/USD')).toBe(false)
  expect(compact.hftOfi.trades.has('BTC/USD')).toBe(false)
  expect(
    compact.hftOfi.trades
      .get('AAPL')
      ?.buckets.every((b) => BigInt(b.bucketStartNanos) < BigInt(Date.parse(query.rangeEndAt)) * 1_000_000n),
  ).toBe(true)

  const actual = Result.getOrThrow(constructStreamingSnapshot(structuredClone({ ...cut, projection: compact }), query))
  expect(actual.manifest).toEqual(full.manifest)
  expect(hftOfiBucketsForSnapshot(actual)).toEqual(hftOfiBucketsForSnapshot(full))
  expect(trailing5sTradeBucketsForSnapshot(actual)).toEqual(trailing5sTradeBucketsForSnapshot(full))
  const rows = Result.getOrThrow(persistIntradayRecordRows(actual))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(actual.manifest, rows)).manifest).toEqual(full.manifest)
})

test('Liquidation and EntryPricing drop unused trades and HFT OFI buckets while preserving exact bytes', () => {
  const { cut, query } = buildRichMixedCut()
  const {
    candidateSymbols: _c,
    candidateEvidencePolicy: _p,
    benchmarkSymbols: _b,
    benchmarkEvidencePolicy: _bp,
    ...base
  } = query
  const liqQuery: IntradaySnapshotQuery = {
    ...base,
    purpose: IntradaySnapshotPurpose.Liquidation,
    symbols: ['QQQ', 'SMH'],
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const liqFull = Result.getOrThrow(constructStreamingSnapshot(cut, liqQuery))
  const liqCompact = Result.getOrThrow(compactStreamingProjection(cut, liqQuery))
  expect(liqCompact.trades.size).toBe(0)
  expect(liqCompact.tradeHistory.size).toBe(0)
  expect(liqCompact.hftOfi.quotes.size).toBe(0)
  expect(liqCompact.hftOfi.trades.size).toBe(0)
  expect(liqCompact.minimumTradeObservationMs.size).toBe(0)
  expect(Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: liqCompact }, liqQuery)).manifest).toEqual(
    liqFull.manifest,
  )

  const pricingQuery: IntradaySnapshotQuery = {
    ...base,
    purpose: IntradaySnapshotPurpose.EntryPricing,
    symbols: ['AAPL'],
    rangeStartAt: '2026-09-04T14:29:00.000Z',
  }
  const pricingFull = Result.getOrThrow(constructStreamingSnapshot(cut, pricingQuery))
  const pricingCompact = Result.getOrThrow(compactStreamingProjection(cut, pricingQuery))
  expect(pricingCompact.hftOfi.quotes.size).toBe(0)
  expect(pricingCompact.hftOfi.trades.get('AAPL')?.buckets).toHaveLength(1)
  expect(pricingCompact.hftOfi.trades.get('SPY')?.buckets).toHaveLength(1)
  expect(pricingCompact.hftOfi.trades.has('BTC/USD')).toBe(false)
  const pricingActual = Result.getOrThrow(
    constructStreamingSnapshot(structuredClone({ ...cut, projection: pricingCompact }), pricingQuery),
  )
  expect(pricingActual.manifest).toEqual(pricingFull.manifest)
  expect(trailing5sTradeBucketsForSnapshot(pricingActual)).toEqual(trailing5sTradeBucketsForSnapshot(pricingFull))
})

test('serveProjectionWorker transfers compacted cut over MessageChannel with exact snapshot parity', async () => {
  const { cut, query, cryptoSource } = buildRichMixedCut()
  const full = Result.getOrThrow(constructStreamingSnapshot(cut, query))
  const readCut = {
    ...cut,
    positions: [...cut.positions],
    consumerSequence: cut.projection.sequence,
    deliveredPositions: [...cut.positions],
  }
  const channel = new MessageChannel()
  const replies: ProjectionWorkerResponse[] = []
  const readDone = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        const gotRead = yield* Deferred.make<Extract<ProjectionWorkerResponse, { readonly _tag: 'Read' }>>()
        const gotStop = yield* Deferred.make<void>()
        channel.port1.on('message', (reply: ProjectionWorkerResponse) => {
          replies.push(reply)
          if (reply._tag === 'Ready') Deferred.doneUnsafe(ready, Exit.void)
          if (reply._tag === 'Read') Deferred.doneUnsafe(gotRead, Exit.succeed(reply))
          if (reply._tag === 'Stopped') Deferred.doneUnsafe(gotStop, Exit.void)
        })
        const server = yield* serveProjectionWorker(
          {
            startWakeups: () => Effect.void,
            check: Effect.void,
            hasEntryFeature: () => Effect.succeed(true),
            read: Effect.succeed(readCut),
            readForLiquidation: Effect.succeed(readCut),
            status: Effect.succeed({
              epoch: cut.projection.epoch,
              ready: true,
              sequence: cut.projection.sequence,
              bootstrapDeadlineAtMs: null,
            }),
          },
          Effect.void,
          channel.port2,
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(ready)
        channel.port1.postMessage({ id: 1, operation: 'read', query } satisfies ProjectionWorkerRequest)
        const reply = yield* Deferred.await(gotRead)
        channel.port1.postMessage({ id: 2, operation: 'stop' } satisfies ProjectionWorkerRequest)
        yield* Deferred.await(gotStop)
        yield* Fiber.interrupt(server)
        channel.port1.close()
        channel.port2.close()
        return reply
      }),
    ).pipe(Effect.provide(Logger.layer([]))),
  )
  expect(readDone.value.consumerSequence).toBe(readCut.consumerSequence)
  expect(readDone.value.deliveredPositions).toEqual(readCut.deliveredPositions)
  expect(readDone.value.projection.sources.has(cryptoSource.universeId)).toBe(false)
  expect(readDone.value.projection.taSignals.rejections).toHaveLength(0)
  expect(readDone.value.projection.offsets.size).toBe(0)
  expect(
    readDone.value.bootstrap.partitions.some((partition) =>
      Object.values(cryptoSource.topics).includes(partition.topic),
    ),
  ).toBe(false)
  expect(readDone.value.positions.some((position) => Object.values(cryptoSource.topics).includes(position.topic))).toBe(
    false,
  )
  const reconstructed = Result.getOrThrow(constructStreamingSnapshot(readDone.value, query))
  expect(reconstructed.manifest).toEqual(full.manifest)
  expect(hftOfiBucketsForSnapshot(reconstructed)).toEqual(hftOfiBucketsForSnapshot(full))
  expect(trailing5sTradeBucketsForSnapshot(reconstructed)).toEqual(trailing5sTradeBucketsForSnapshot(full))
})

test('structured clone payload bytes drop substantially on saturated entry, Liquidation, and EntryPricing cuts', () => {
  const { cut, query } = buildRichMixedCut()
  const {
    candidateSymbols: _c,
    candidateEvidencePolicy: _p,
    benchmarkSymbols: _b,
    benchmarkEvidencePolicy: _bp,
    ...base
  } = query
  const scenarios = [
    { name: 'entry-spy-ta-mixed', req: query, minReductionPct: 40 },
    {
      name: 'liquidation',
      req: {
        ...base,
        purpose: IntradaySnapshotPurpose.Liquidation,
        symbols: ['QQQ', 'SMH'],
        rangeStartAt: '2026-09-04T14:29:00.000Z',
      },
      minReductionPct: 80,
    },
    {
      name: 'entry-pricing',
      req: {
        ...base,
        purpose: IntradaySnapshotPurpose.EntryPricing,
        symbols: ['AAPL'],
        rangeStartAt: '2026-09-04T14:29:00.000Z',
      },
      minReductionPct: 75,
    },
  ] as const
  const fullBytes = serialize(cut.projection).byteLength
  for (const scenario of scenarios) {
    const compact = Result.getOrThrow(compactStreamingProjection(cut, scenario.req))
    const compactBytes = serialize(compact).byteLength
    const reductionPct = ((fullBytes - compactBytes) / fullBytes) * 100
    console.info(
      `[query-cut structured-clone] ${scenario.name}: full=${fullBytes}B compact=${compactBytes}B reduction=${reductionPct.toFixed(1)}%`,
    )
    expect(reductionPct).toBeGreaterThanOrEqual(scenario.minReductionPct)
  }
})
