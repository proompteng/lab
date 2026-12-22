import { gzipSync } from 'node:zlib'
import { Result } from 'effect'

import { equityMarketProfile, currentEquityMarketProfile } from '../jev/markets'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { sha256, canonicalHashV1Result } from '../hash'
import { defaultJevProtocolDocument, decodeJevProtocol } from '../jev/protocol'
import { IntradayCandidateEvidencePolicy, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import {
  advanceHistoricalMarketCursor,
  createHistoricalMarketCursor,
  type HistoricalMarketArrival,
  type HistoricalMarketCursor,
} from '../market-data/streaming/historical'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { emptyStreamingProjection, incorporateSimulatedMarketRecord } from '../market-data/streaming/projection'
import { captureKafkaTransport } from '../market-data/streaming/transport-evidence'
import { validateBacktestSourceReceipt, type BacktestSourceManifest } from './source'

export const sixBarOpenMs = Date.parse('2026-09-04T13:30:00.000Z')
export const sixBarEndMs = sixBarOpenMs + 360_000
export const sixBarObservedMs = sixBarEndMs + 2_000
const iso = (at: number) => new Date(at).toISOString()
const protocol = Result.getOrThrow(decodeJevProtocol(defaultJevProtocolDocument))
export const sixBarUniverse = {
  universeId: equityMarketProfile.universeId,
  universeSymbolHash: equityMarketProfile.universeSymbolHash,
  symbols: equityMarketProfile.universe,
  topics: { ...equityMarketProfile.sourceTopics, features: equityMarketProfile.streamingInput.featureTopic },
}

export interface SixBarFixtureInput {
  readonly availableAtMs: number
  readonly channel: 'bars' | 'updatedBars' | 'quotes' | 'trades'
  readonly symbol: string
  readonly eventAtMs: number
  readonly eventAtText?: string
  readonly ingestedAtMs?: number
  readonly close?: number
  readonly bid?: number
  readonly ask?: number
  readonly bidSize?: number
  readonly askSize?: number
  readonly final?: boolean
  readonly marketSession?: string
}

export const sixBarFixtureInputs = (): SixBarFixtureInput[] => {
  const inputs: SixBarFixtureInput[] = []
  for (let index = 0; index < 6; index++)
    for (const symbol of ['AAPL', 'SPY'])
      inputs.push({
        availableAtMs: sixBarOpenMs + (index + 1) * 60_000 + 1_000,
        channel: 'bars',
        symbol,
        eventAtMs: sixBarOpenMs + index * 60_000,
        close: symbol === 'AAPL' ? 100 + index : 200 + index * 0.4,
      })
  for (const symbol of ['AAPL', 'SPY']) {
    inputs.push({
      availableAtMs: sixBarEndMs + 1_000,
      channel: 'quotes',
      symbol,
      eventAtMs: sixBarEndMs + 1_000,
      bid: symbol === 'AAPL' ? 104.99 : 201.99,
      ask: symbol === 'AAPL' ? 105.01 : 202.01,
      bidSize: symbol === 'AAPL' ? 300 : 500,
      askSize: symbol === 'AAPL' ? 100 : 500,
    })
    inputs.push({
      availableAtMs: sixBarEndMs + 1_000,
      channel: 'trades',
      symbol,
      eventAtMs: sixBarEndMs + 1_000,
      close: symbol === 'AAPL' ? 105 : 202,
    })
  }
  return inputs
}

export const sixBarFixture = (
  inputs = sixBarFixtureInputs(),
  close = '16:00',
  encode = (value: string) => Buffer.from(value),
  market: typeof equityMarketProfile | typeof currentEquityMarketProfile = equityMarketProfile,
) => {
  const universe = {
    ...sixBarUniverse,
    universeId: market.universeId,
    universeSymbolHash: market.universeSymbolHash,
    symbols: market.universe,
  }
  const offsets = new Map<string, number>()
  let projection = emptyStreamingProjection('synthetic-six-bar-receipts')
  const events: Extract<HistoricalMarketArrival, { schemaVersion: 'bayn.original-market-arrival.v2' }>[] = []
  for (const [index, input] of inputs.toSorted((a, b) => a.availableAtMs - b.availableAtMs).entries()) {
    const topic =
      input.channel === 'quotes'
        ? universe.topics.quotes
        : input.channel === 'trades'
          ? universe.topics.trades
          : universe.topics.bars
    const offset = offsets.get(topic) ?? 0
    offsets.set(topic, offset + 1)
    const at = input.eventAtText ?? iso(input.eventAtMs)
    const price = input.close ?? 100
    const value = JSON.stringify({
      version: 2,
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: input.marketSession ?? 'regular',
      symbol: input.symbol,
      channel: input.channel,
      eventTs: at,
      ingestTs: iso(input.ingestedAtMs ?? input.availableAtMs),
      ...(input.channel === 'bars' || input.channel === 'updatedBars' ? { isFinal: input.final ?? true } : {}),
      payload:
        input.channel === 'quotes'
          ? { t: at, bp: input.bid, ap: input.ask, bs: input.bidSize, as: input.askSize }
          : input.channel === 'trades'
            ? { t: at, p: price, s: 100 }
            : { t: at, o: price, h: price + 1, l: price - 1, c: price, v: 1_000, vw: price, n: 100 },
    })
    const bytes = encode(value)
    const record = { topic, partition: 0, offset: String(offset), value: bytes.toString('utf8') }
    const next = incorporateSimulatedMarketRecord(projection, record, universe, input.availableAtMs)
    events.push({
      schemaVersion: 'bayn.original-market-arrival.v2',
      availableAtMs: input.availableAtMs,
      record,
      originalTransport: captureKafkaTransport(undefined),
      rawValueBase64: bytes.toString('base64'),
      receipt: {
        captureId: 'SYNTHETIC-six-bar-contract',
        consumerEpoch: 'SYNTHETIC-epoch-1',
        sequence: index + 1,
        consumerSequence: index + 1,
        projectionSequence: next.sequence,
        disposition: kafkaCaptureDisposition(projection, next),
        tombstone: false,
        rawValueSha256: sha256(bytes),
        rawByteLength: bytes.byteLength,
      },
    })
    projection = next
  }
  const eventsHash = Result.getOrThrow(canonicalHashV1Result(events))
  const source = {
    runId: Result.getOrThrow(canonicalHashV1Result({ fixture: 'six-bar-research', eventsHash })),
    sourceManifestHash: eventsHash,
    marketSources: [universe],
    deliveryModel: {
      schemaVersion: 'bayn.original-capture-arrivals.v1',
      description: 'Synthetic original-format receipts, not a captured market session.',
      tieBreak: 'availability-receipt-sequence',
      captureId: 'SYNTHETIC-six-bar-contract',
      consumerEpoch: 'SYNTHETIC-epoch-1',
      exportManifestHash: eventsHash,
      intervalReceiptHash: Result.getOrThrow(canonicalHashV1Result(events.map((event) => event.receipt))),
      finalConsumerSequence: events.length,
    },
  } satisfies NonNullable<HistoricalMarketCursor['source']>
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ date: '2026-09-04', open: '09:30', close, session_open: '0930', session_close: close.replace(':', '') }],
      {
        start: '2026-09-04',
        end: '2026-09-04',
      },
    ),
  )
  const query: IntradaySnapshotQuery = {
    sessionDate: '2026-09-04',
    calendar,
    rangeStartAt: iso(sixBarOpenMs),
    rangeEndAt: iso(sixBarEndMs),
    observedAt: iso(sixBarObservedMs),
    universeId: market.universeId,
    universeSymbolHash: market.universeSymbolHash,
    universe: market.universe,
    symbols: ['AAPL', 'SPY'],
    candidateSymbols: ['AAPL'],
    candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
    feed: market.feed,
    delayClass: market.delayClass,
    sourceTopics: market.sourceTopics,
    maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
    minimumWatermarkLagMs: 2_000,
  }
  return { source, query, events, universe: universe }
}

export const replaySixBarFixture = (fixture: ReturnType<typeof sixBarFixture>, observedAtMs = sixBarObservedMs) => {
  let cursor: HistoricalMarketCursor = Result.getOrThrow(
    createHistoricalMarketCursor(fixture.source.runId, [fixture.universe], undefined, fixture.source),
  )
  for (const event of fixture.events) {
    if (event.availableAtMs > observedAtMs) break
    cursor = Result.getOrThrow(advanceHistoricalMarketCursor(cursor, event))
  }
  return cursor
}

const gapTodayOpenMs = Date.parse('2026-09-04T13:30:00.000Z')
const gapTodayDecisionMs = gapTodayOpenMs + 1_830_000
const gapTodaySymbols = [
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'COHR',
  'CRDO',
  'IWM',
  'LITE',
  'MRVL',
  'MU',
  'NVDA',
  'QQQ',
  'SMH',
  'SNDK',
  'SPY',
  'WDC',
] as const

export const gapTodayFixture = () => {
  const current: SixBarFixtureInput[] = []
  for (const symbol of gapTodaySymbols) {
    const [o, d] = symbol === 'SPY' ? [200, 200.2] : symbol === 'AAPL' ? [99, 99.3] : [100, 100.1]
    const quote = (at: number, price: number): SixBarFixtureInput => ({
      availableAtMs: at,
      channel: 'quotes',
      symbol,
      eventAtMs: at,
      bid: price,
      ask: price,
      bidSize: 100,
      askSize: 100,
    })
    current.push(quote(gapTodayOpenMs + 25_000, o))
    for (let i = 0; i < 6; i++) {
      const t = gapTodayOpenMs + (24 + i) * 60_000
      current.push({ availableAtMs: t + 61_000, eventAtMs: t, channel: 'bars', symbol, close: d })
    }
    current.push(quote(gapTodayDecisionMs - 5_000, d), {
      availableAtMs: gapTodayDecisionMs - 5_000,
      eventAtMs: gapTodayDecisionMs - 5_000,
      channel: 'trades',
      symbol,
      close: d,
    })
  }
  return sixBarFixture(current)
}

export const gapSourceFixture = (
  fixture: ReturnType<typeof sixBarFixture>,
  coverageStartMs: number,
  coverageEndMs: number,
) => {
  const body = fixture.events.map((e) => JSON.stringify(e)).join('\n') + '\n'
  const bytes = gzipSync(body)
  const partitions = Object.values(fixture.universe.topics)
    .sort()
    .map((topic) => ({ topic, partition: 0 }))
  const positions = partitions.map(({ topic, partition }) => {
    const events = fixture.events.filter((e) => e.record.topic === topic)
    return {
      topic,
      partition,
      startOffset: events[0]?.record.offset ?? '0',
      endOffsetExclusive: events.length === 0 ? '0' : String(BigInt(events.at(-1)?.record.offset ?? '0') + 1n),
    }
  })
  const manifest: BacktestSourceManifest = {
    schemaVersion: 'bayn.backtest-source.v2',
    encoding: 'ndjson-gzip',
    transport: 'original-capture',
    dataSha256: sha256(bytes),
    recordCount: fixture.events.length,
    coverageStartMs,
    coverageEndMs,
    firstAvailableAtMs: fixture.events[0]?.availableAtMs ?? coverageStartMs,
    lastAvailableAtMs: fixture.events.at(-1)?.availableAtMs ?? coverageEndMs,
    origin: 'SYNTHETIC original-capture source fixture, not a captured market session',
    positions,
    nativeVisiblePartitions: partitions,
    marketSources: [fixture.universe] as const,
    deliveryModel: fixture.source.deliveryModel,
  }
  const receiptText = JSON.stringify({
    schemaVersion: 'bayn.original-capture-replay-receipt.v2',
    recordedAt: new Date(coverageEndMs + 1).toISOString(),
    origin: manifest.origin,
    coverageStartMs,
    coverageEndMs,
    marketSources: [fixture.universe] as const,
    positions,
    nativeVisiblePartitions: partitions,
    deliveryModel: fixture.source.deliveryModel,
    sourceDataSha256: manifest.dataSha256,
  })
  const receiptHash = sha256(receiptText)
  return {
    bytes,
    manifest,
    receiptText,
    receiptHash,
    receipt: Result.getOrThrow(validateBacktestSourceReceipt(receiptText, receiptHash)),
  }
}
