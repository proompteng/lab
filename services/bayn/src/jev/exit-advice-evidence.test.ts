import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Result } from 'effect'

import taSignalAvroSchema from '../../../dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc' with { type: 'json' }
import { MarketFeatureSessionPolicy, featureBarContentHash, marketFeatureHash } from '../market-data/features/contract'
import {
  TechnicalFeatureContract,
  TechnicalFeatureDefinition,
  TechnicalReadiness,
  technicalFeatureDefinitionMaterial,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  constructStreamingSnapshot,
  replayWithTrailing5sTradeBuckets,
  type StrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { taSignalSchemaId, taSignalWireMagicByte, taSignalsTopic } from '../market-data/streaming/ta-signal'
import { utcInstantFromEpochMillis } from '../time'
import { buildJevExitAdviceEvidenceState, extractJevExitAdviceMarketEvidence } from './exit-advice-evidence'
import { makeJevEntryQuery } from './observation-query'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from './protocol'
import { checkSingleStageStateValue, type SingleStageJaggednessLintIssue } from './single-stage-kernel'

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
const taSignalAvroType = avsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: { long: bigIntLongType },
})

const encodeTaSignal = (input: {
  readonly symbol: string
  readonly seq: bigint
  readonly size: 'PT1S' | 'PT1M'
  readonly start: string
  readonly end: string
  readonly eventTs?: string
  readonly ingestTs?: string
  readonly ema?: { readonly ema12: number; readonly ema26: number } | null
  readonly macd?: { readonly macd: number; readonly signal: number; readonly hist: number } | null
  readonly rsi14?: number | null
  readonly boll?: { readonly mid: number; readonly upper: number; readonly lower: number } | null
  readonly vwap?: { readonly session: number; readonly w5m: number | null } | null
  readonly volRealized?: { readonly w60s: number } | null
  readonly imbalance?: {
    readonly spread: number
    readonly bidPx: number
    readonly askPx: number
    readonly bidSz: number
    readonly askSz: number
  } | null
}): string => {
  const payload = taSignalAvroType.toBuffer({
    ingest_ts: input.ingestTs ?? input.end,
    event_ts: input.eventTs ?? (input.size === 'PT1S' ? input.end : input.start),
    symbol: input.symbol,
    seq: input.seq,
    is_final: true,
    source: 'ta',
    window: { size: input.size, step: input.size, start: input.start, end: input.end },
    macd: input.macd ?? null,
    ema: input.ema ?? null,
    rsi14: input.rsi14 ?? null,
    boll: input.boll ?? null,
    vwap: input.vwap ?? null,
    imbalance:
      input.imbalance === undefined || input.imbalance === null
        ? null
        : {
            spread: input.imbalance.spread,
            bid_px: input.imbalance.bidPx,
            ask_px: input.imbalance.askPx,
            bid_sz: input.imbalance.bidSz,
            ask_sz: input.imbalance.askSz,
          },
    vol_realized: input.volRealized ?? null,
    microstructure_signal_v1: null,
    version: 2,
  })
  const header = Buffer.allocUnsafe(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, payload]).toString('base64')
}

const protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const fixtureReq = streamingFixtureRequest()
const sessionOpenAt = '2026-09-04T13:30:00.000Z'
const definitionHash = Result.getOrThrow(marketFeatureHash(technicalFeatureDefinitionMaterial))

const makeBar = (
  symbol: string,
  eventAt: string,
  open: number,
  close: number,
  options?: {
    readonly high?: number
    readonly low?: number
    readonly volume?: number
    readonly vwap?: number
    readonly ingestedAt?: string
    readonly offset?: string
    readonly final?: boolean
    readonly universeId?: string
    readonly universeSymbolHash?: string
  },
): IntradayBar => {
  const high = options?.high ?? Math.max(open, close) + 0.05
  const low = options?.low ?? Math.min(open, close) - 0.05
  return {
    provider: 'alpaca',
    universeId: options?.universeId ?? fixtureReq.universeId,
    universeSymbolHash: options?.universeSymbolHash ?? fixtureReq.universeSymbolHash,
    feed: 'iex',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol,
    eventAt,
    ingestedAt: options?.ingestedAt ?? utcInstantFromEpochMillis(Date.parse(eventAt) + 61_000),
    sourceTopic: fixtureReq.sourceTopics.bars,
    sourcePartition: 0,
    sourceOffset: options?.offset ?? '1',
    schemaVersion: 1,
    channel: 'bars',
    final: options?.final ?? true,
    open,
    high,
    low,
    close,
    volume: options?.volume ?? 1000,
    vwap: options?.vwap ?? (high + low + close) / 3,
    tradeCount: '10',
  }
}

const makeQuote = (
  symbol: string,
  bidPrice: number,
  askPrice: number,
  eventAt: string,
  bidSize = 300,
  askSize = 300,
): IntradayQuote => ({
  provider: 'alpaca',
  universeId: fixtureReq.universeId,
  universeSymbolHash: fixtureReq.universeSymbolHash,
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: fixtureReq.sourceTopics.quotes,
  sourcePartition: 0,
  sourceOffset: '1',
  schemaVersion: 1,
  bidPrice,
  bidSize,
  askPrice,
  askSize,
})

const makeTrade = (symbol: string, price: number, eventAt: string, offset = '1', size = 100): IntradayTrade => ({
  provider: 'alpaca',
  universeId: fixtureReq.universeId,
  universeSymbolHash: fixtureReq.universeSymbolHash,
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: fixtureReq.sourceTopics.trades,
  sourcePartition: 0,
  sourceOffset: offset,
  schemaVersion: 1,
  price,
  size,
})

const makeTechnicalFeature = (
  symbol: string,
  bars: readonly IntradayBar[],
  windowStartMs: number,
  windowEndMs: number,
  overrides: Partial<TechnicalMarketFeature['material']['values']> = {},
): TechnicalMarketFeature => {
  const ready = (value: string) => ({ status: TechnicalReadiness.Ready, value })
  const warming = { status: TechnicalReadiness.Warming, value: null }
  const count = bars.length
  const material: TechnicalMarketFeature['material'] = {
    schemaVersion: TechnicalFeatureContract.V1,
    definitionId: TechnicalFeatureDefinition.Indicators1m,
    definitionHash,
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    universeId: fixtureReq.universeId,
    universeSymbolHash: fixtureReq.universeSymbolHash,
    symbol,
    sessionDate: fixtureReq.sessionDate,
    sessionPolicy: MarketFeatureSessionPolicy.IexClockSegments,
    windowStartMs,
    windowEndMs,
    inputs: bars.map((bar) => ({
      eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset: bar.sourceOffset,
      contentHash: Result.getOrThrow(featureBarContentHash(bar)),
    })),
    values: {
      ema12PriceMicros: count >= 12 ? ready('400000000') : warming,
      ema26PriceMicros: count >= 26 ? ready('400000000') : warming,
      macdPriceMicros: count >= 34 ? ready('0') : warming,
      macdSignalPriceMicros: count >= 34 ? ready('0') : warming,
      macdHistogramPriceMicros: count >= 34 ? ready('0') : warming,
      rsi14Micros: count >= 15 ? ready('50000000') : warming,
      bollingerMiddlePriceMicros: count >= 20 ? ready('400000000') : warming,
      bollingerUpperPriceMicros: count >= 20 ? ready('401000000') : warming,
      bollingerLowerPriceMicros: count >= 20 ? ready('399000000') : warming,
      weightedClose5mPriceMicros: count >= 5 ? ready('400000000') : warming,
      weightedCloseSessionPriceMicros: ready('400000000'),
      vwap5mPriceMicros: count >= 5 ? ready('400000000') : warming,
      vwapSessionPriceMicros: ready('400000000'),
      realizedVolatility60ReturnsPpm: count >= 61 ? ready('800') : warming,
      ...overrides,
    },
  }
  return {
    material,
    featureId: Result.getOrThrow(marketFeatureHash(material)),
    computedAtMs: windowEndMs,
    producerRevision: 'a'.repeat(40),
  }
}

const makeFullSnapshot = (options: {
  readonly symbol: string
  readonly rangeEndAt: string
  readonly observedAt: string
  readonly bars: readonly IntradayBar[]
  readonly quotes: readonly IntradayQuote[]
  readonly trades: readonly IntradayTrade[]
  readonly technical?: readonly TechnicalMarketFeature[]
  readonly taSignals?: StrategyMarketSnapshot['manifest']['streaming']['taSignals']
  readonly excludedSymbols?: readonly string[]
  readonly symbols?: readonly string[]
  readonly minimumWatermarkLagMs?: number
}): StrategyMarketSnapshot => {
  const symbols = options.symbols ?? [...new Set(options.bars.map((b) => b.symbol))].sort()
  return {
    bars: options.bars,
    quotes: options.quotes,
    trades: options.trades,
    latestQuotes: Object.fromEntries(options.quotes.map((q) => [q.symbol, q])),
    manifest: {
      schemaVersion: 'bayn.streaming-market-snapshot.v1',
      sessionDate: fixtureReq.sessionDate,
      calendar: fixtureReq.calendar,
      rangeStartAt: sessionOpenAt,
      rangeEndAt: options.rangeEndAt,
      observedAt: options.observedAt,
      universeId: fixtureReq.universeId,
      universeSymbolHash: fixtureReq.universeSymbolHash,
      universe: protocol.universe,
      symbols,
      candidateSymbols: protocol.candidateSymbols,
      ...(options.excludedSymbols === undefined
        ? {}
        : {
            candidateExclusions: options.excludedSymbols.map((sym) => ({
              symbol: sym,
              reason: 'INCOMPLETE_WINDOW',
              message: 'excluded for test',
            })),
          }),
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      sourceTopics: {
        bars: fixtureReq.sourceTopics.bars,
        quotes: fixtureReq.sourceTopics.quotes,
        trades: fixtureReq.sourceTopics.trades,
      },
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      minimumWatermarkLagMs: options.minimumWatermarkLagMs ?? 0,
      barCount: options.bars.length,
      quoteCount: options.quotes.length,
      tradeCount: options.trades.length,
      barsContentHash: '1'.repeat(64),
      quotesContentHash: '2'.repeat(64),
      tradesContentHash: '3'.repeat(64),
      lineage: { barCount: options.bars.length, quoteCount: options.quotes.length, tradeCount: options.trades.length },
      contentHash: '4'.repeat(64),
      snapshotId: '5'.repeat(64),
      streaming: {
        schemaVersion: 'bayn.streaming-input-cut.v1',
        barPublicationPolicy: 'observed_history',
        bootstrap: { epoch: 'test', observedAtMs: Date.parse(options.observedAt), partitions: [] },
        positions: [],
        sequence: 1,
        records: [],
        features: [],
        ...(options.technical === undefined
          ? {}
          : {
              technical: {
                topic: 'dorvud.technical.1m.v2',
                features: options.technical.map((value, idx) => ({
                  topic: 'dorvud.technical.1m.v2',
                  partition: 0,
                  offset: String(idx),
                  availableAtMs: value.computedAtMs,
                  sequence: idx + 1,
                  value,
                })),
              },
            }),
        ...(options.taSignals === undefined ? {} : { taSignals: options.taSignals }),
      },
    },
  } as unknown as StrategyMarketSnapshot
}

describe('Jev exit advice evidence extraction', () => {
  test('extracts verified 1m technicals symmetrically for LONG and SHORT, plus early-session warming states', () => {
    const startMs = Date.parse(sessionOpenAt)
    const minutes = 40
    const windowEndMs = startMs + minutes * 60_000
    const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
    const observedAt = utcInstantFromEpochMillis(windowEndMs + 10_000)

    const msftBars = Array.from({ length: minutes }, (_, i) => {
      const eventAt = utcInstantFromEpochMillis(startMs + i * 60_000)
      const close = 400 - i * 0.05
      return makeBar('MSFT', eventAt, close + 0.05, close, { offset: String(i), vwap: 400.5 })
    })
    const tech = makeTechnicalFeature('MSFT', msftBars, startMs, windowEndMs, {
      ema12PriceMicros: { status: TechnicalReadiness.Ready, value: '399000000' },
      ema26PriceMicros: { status: TechnicalReadiness.Ready, value: '399800000' },
      macdPriceMicros: { status: TechnicalReadiness.Ready, value: '-500000' },
      macdSignalPriceMicros: { status: TechnicalReadiness.Ready, value: '-100000' },
      macdHistogramPriceMicros: { status: TechnicalReadiness.Ready, value: '-400000' },
      rsi14Micros: { status: TechnicalReadiness.Ready, value: '25000000' },
      bollingerLowerPriceMicros: { status: TechnicalReadiness.Ready, value: '398200000' },
      bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: '399200000' },
      bollingerUpperPriceMicros: { status: TechnicalReadiness.Ready, value: '400200000' },
      vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '398800000' },
      vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '400500000' },
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    })
    const quote = makeQuote('MSFT', 397.95, 398.05, observedAt, 200, 400)
    const snapshot = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt,
      bars: msftBars,
      quotes: [quote],
      trades: [],
      technical: [tech],
    })

    const shortEvidence = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 20 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 397_950_000n,
      askMicros: 398_050_000n,
      executablePrice: 398.05,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: msftBars,
      sessionSymbolBars: msftBars,
      postFillBars: msftBars.slice(20),
      latestTrade: undefined,
      windowEndMs,
    })

    expect(shortEvidence.technicalEvidence.minuteBarCoverage).toBe('COMPLETE')
    expect(shortEvidence.technicalEvidence.technicalAvailability).toBe('PARTIAL_WARMING')
    expect(shortEvidence.technicalEvidence.trendAlignment).toBe('STRONG_FAVORABLE')
    expect(shortEvidence.technicalEvidence.shortWindowVwapPosture).toBe('FAVORABLE')
    expect(shortEvidence.technicalEvidence.oscillatorStretch).toBe('STRETCHED_FAVORABLE')
    // Realized vol is WARMING at 40m so it falls back to Bollinger bandwidth (2/399.2 ~= 50bp -> NORMAL).
    expect(shortEvidence.technicalEvidence.volatilityRegime).toBe('NORMAL')
    expect(shortEvidence.vwapPosture).toBe('FAVORABLE')
    expect(shortEvidence.orderFlowEvidence.quoteDepthBalance).toBe('FAVORABLE_LEAN')

    const longEvidence = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'LONG',
      firstFillMs: startMs + 20 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 397_950_000n,
      askMicros: 398_050_000n,
      executablePrice: 397.95,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: msftBars,
      sessionSymbolBars: msftBars,
      postFillBars: msftBars.slice(20),
      latestTrade: undefined,
      windowEndMs,
    })

    expect(longEvidence.technicalEvidence.trendAlignment).toBe('STRONG_ADVERSE')
    expect(longEvidence.technicalEvidence.shortWindowVwapPosture).toBe('ADVERSE')
    expect(longEvidence.technicalEvidence.oscillatorStretch).toBe('STRETCHED_ADVERSE')
    expect(longEvidence.vwapPosture).toBe('ADVERSE')
    expect(longEvidence.orderFlowEvidence.quoteDepthBalance).toBe('ADVERSE_LEAN')

    // Zero jaggedness issues on projected state
    const issues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(
      buildJevExitAdviceEvidenceState({
        ...shortEvidence,
        latestPrintAlignment: 'UNAVAILABLE',
        spreadCondition: 'TIGHT',
        depthCondition: 'ADEQUATE',
      }),
      '$',
      issues,
      new Set(),
    )
    expect(issues).toEqual([])
  })

  test('fails closed on tampered technical receipt and reports GAP coverage truthfully', () => {
    const startMs = Date.parse(sessionOpenAt)
    const minutes = 25
    const windowEndMs = startMs + minutes * 60_000
    const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
    const observedAt = utcInstantFromEpochMillis(windowEndMs + 10_000)

    // Remove minute 10 to create an interior gap.
    const gappedBars = Array.from({ length: minutes }, (_, i) => i)
      .filter((i) => i !== 10)
      .map((i) => makeBar('MSFT', utcInstantFromEpochMillis(startMs + i * 60_000), 400, 400, { offset: String(i) }))
    const validTech = makeTechnicalFeature('MSFT', gappedBars, startMs, windowEndMs, {
      ema12PriceMicros: { status: TechnicalReadiness.Gap, value: null },
      ema26PriceMicros: { status: TechnicalReadiness.Warming, value: null },
      macdPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      macdSignalPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      macdHistogramPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      rsi14Micros: { status: TechnicalReadiness.Gap, value: null },
      weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Gap, value: null },
      vwapSessionPriceMicros: { status: TechnicalReadiness.Gap, value: null },
    })
    const quote = makeQuote('MSFT', 399.95, 400.05, observedAt)
    const tamperedTech: TechnicalMarketFeature = { ...validTech, featureId: 'f'.repeat(64) }
    const snapshot = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt,
      bars: gappedBars,
      quotes: [quote],
      trades: [],
      technical: [tamperedTech],
    })

    const evidence = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 12 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 399_950_000n,
      askMicros: 400_050_000n,
      executablePrice: 400.05,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: gappedBars,
      sessionSymbolBars: gappedBars,
      postFillBars: gappedBars.slice(11),
      latestTrade: undefined,
      windowEndMs,
    })

    expect(evidence.technicalEvidence.minuteBarCoverage).toBe('GAPS')
    expect(evidence.technicalEvidence.technicalAvailability).toBe('MISSING')
    expect(evidence.technicalEvidence.trendAlignment).toBe('UNAVAILABLE')
  })

  test('MSFT Dec30 short thin/wide ask spike vs confirmed adverse reversal vs orderly pullback', () => {
    const startMs = Date.parse(sessionOpenAt)
    const minutes = 35
    const windowEndMs = startMs + minutes * 60_000
    const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
    const observedAt = utcInstantFromEpochMillis(windowEndMs + 10_000)

    const bars = Array.from({ length: minutes }, (_, i) => {
      const eventAt = utcInstantFromEpochMillis(startMs + i * 60_000)
      // Favorable drop until m=30, then mild pause/bounce inside prior range.
      const close = i < 30 ? 420 - i * 0.1 : 417 + (i - 30) * 0.05
      return makeBar('MSFT', eventAt, close + 0.02, close, { offset: String(i), volume: 2000 })
    })

    // Case 1: MSFT thin ask (40sh), wide 47bp spread where ask spikes far above flat 5s prints -> QUOTE_UNCONFIRMED.
    const wideQuote = makeQuote('MSFT', 417.0, 418.96, observedAt, 200, 40)
    const flatTrades = [
      makeTrade('MSFT', 417.2, utcInstantFromEpochMillis(windowEndMs + 6_000), '1', 50),
      makeTrade('MSFT', 417.25, utcInstantFromEpochMillis(windowEndMs + 7_000), '2', 50),
      makeTrade('MSFT', 417.22, utcInstantFromEpochMillis(windowEndMs + 8_000), '3', 50),
    ]
    const wideSnap = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt,
      bars,
      quotes: [wideQuote],
      trades: flatTrades,
    })
    const wideEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: wideSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: wideQuote,
      bidMicros: 417_000_000n,
      askMicros: 418_960_000n,
      executablePrice: 418.96,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: flatTrades.at(-1),
      windowEndMs,
    })
    expect(wideEv.orderFlowEvidence.trailingTradeConfirmation).toBe('QUOTE_UNCONFIRMED')
    expect(wideEv.orderFlowEvidence.trailingTradeActivity).toBe('ACTIVE')
    expect(wideEv.orderFlowEvidence.fiveToOneMinutePath).toBe('ADVERSE_FOLLOW_THROUGH')

    // Case 2: Confirmed adverse reversal — active prints lifting above last bar close.
    const revQuote = makeQuote('MSFT', 417.9, 418.0, observedAt, 400, 100)
    const revSnap = replayWithTrailing5sTradeBuckets(
      makeFullSnapshot({
        symbol: 'MSFT',
        rangeEndAt: windowEndAt,
        observedAt,
        bars,
        quotes: [revQuote],
        trades: [],
      }),
      {
        MSFT: {
          highPriceMicros: '418000000',
          lowPriceMicros: '417600000',
          closePriceMicros: '417950000',
          tradeCount: 5,
        },
      },
    )
    const revEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: revSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: revQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(revEv.orderFlowEvidence.trailingTradeConfirmation).toBe('ADVERSE_CONFIRMED')
    expect(revEv.orderFlowEvidence.trailingTradeActivity).toBe('ACTIVE')

    // Case 2b: Same MSFT Dec30 revSnap evaluated +48s later in the same minute with a fresh quote and no new trades.
    // Untimed precompacted bucket must NOT outlive its snapshot.
    const staleObservedAt = utcInstantFromEpochMillis(windowEndMs + 58_000)
    const staleQuote = makeQuote('MSFT', 417.9, 418.0, staleObservedAt, 400, 100)
    const staleUntimedEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: revSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt: staleObservedAt,
      observedMs: Date.parse(staleObservedAt),
      quote: staleQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(staleUntimedEv.orderFlowEvidence.trailingTradeConfirmation).toBe('UNAVAILABLE')
    expect(staleUntimedEv.orderFlowEvidence.trailingTradeActivity).toBe('NONE')

    // Case 2c: Timed precompacted bucket stays valid while <= 30s old, expires past 30s, and yields to currentSnapshot.
    const timedRevSnap = replayWithTrailing5sTradeBuckets(
      makeFullSnapshot({
        symbol: 'MSFT',
        rangeEndAt: windowEndAt,
        observedAt,
        bars,
        quotes: [revQuote],
        trades: [],
      }),
      {
        MSFT: {
          bucketStartAt: utcInstantFromEpochMillis(windowEndMs + 5_000),
          bucketEndAt: utcInstantFromEpochMillis(windowEndMs + 10_000),
          highPriceMicros: '418000000',
          lowPriceMicros: '417600000',
          closePriceMicros: '417950000',
          tradeCount: 5,
        },
      },
    )
    const midObservedAt = utcInstantFromEpochMillis(windowEndMs + 35_000)
    const midQuote = makeQuote('MSFT', 417.9, 418.0, midObservedAt, 400, 100)
    const freshTimedEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: timedRevSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt: midObservedAt,
      observedMs: Date.parse(midObservedAt),
      quote: midQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(freshTimedEv.orderFlowEvidence.trailingTradeConfirmation).toBe('ADVERSE_CONFIRMED')
    expect(freshTimedEv.orderFlowEvidence.trailingTradeActivity).toBe('ACTIVE')

    const expiredAt = utcInstantFromEpochMillis(windowEndMs + 40_001)
    const expiredQuote = makeQuote('MSFT', 417.9, 418.0, expiredAt, 400, 100)
    const expiredTimedEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: timedRevSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt: expiredAt,
      observedMs: Date.parse(expiredAt),
      quote: expiredQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(expiredTimedEv.orderFlowEvidence.trailingTradeConfirmation).toBe('UNAVAILABLE')
    expect(expiredTimedEv.orderFlowEvidence.trailingTradeActivity).toBe('NONE')

    const currentSnap = replayWithTrailing5sTradeBuckets(
      makeFullSnapshot({
        symbol: 'MSFT',
        rangeEndAt: windowEndAt,
        observedAt: staleObservedAt,
        bars,
        quotes: [staleQuote],
        trades: [],
      }),
      {
        MSFT: {
          bucketStartAt: utcInstantFromEpochMillis(windowEndMs + 50_000),
          bucketEndAt: utcInstantFromEpochMillis(windowEndMs + 55_000),
          highPriceMicros: '418000000',
          lowPriceMicros: '417600000',
          closePriceMicros: '417950000',
          tradeCount: 4,
        },
      },
    )
    const refreshedEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: timedRevSnap,
      currentSnapshot: currentSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt: staleObservedAt,
      observedMs: Date.parse(staleObservedAt),
      quote: staleQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(refreshedEv.orderFlowEvidence.trailingTradeConfirmation).toBe('ADVERSE_CONFIRMED')
    expect(refreshedEv.orderFlowEvidence.trailingTradeActivity).toBe('ACTIVE')

    // Case 2d: Sparse raw trades (17.101s old, within 30s) match compacted semantics instead of dropping to UNAVAILABLE.
    const sparseObservedAt = utcInstantFromEpochMillis(windowEndMs + 22_000)
    const sparseQuote = makeQuote('MSFT', 417.0, 418.96, sparseObservedAt, 200, 40)
    const sparseTrades = [
      makeTrade('MSFT', 417.2, utcInstantFromEpochMillis(windowEndMs + 4_899), '1', 50),
      makeTrade('MSFT', 417.25, utcInstantFromEpochMillis(windowEndMs + 4_950), '2', 50),
      makeTrade('MSFT', 417.22, utcInstantFromEpochMillis(windowEndMs + 4_999), '3', 50),
    ]
    const sparseSnap = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt: sparseObservedAt,
      bars,
      quotes: [sparseQuote],
      trades: sparseTrades,
    })
    const sparseEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: sparseSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt: sparseObservedAt,
      observedMs: Date.parse(sparseObservedAt),
      quote: sparseQuote,
      bidMicros: 417_000_000n,
      askMicros: 418_960_000n,
      executablePrice: 418.96,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: sparseTrades.at(-1),
      windowEndMs,
    })
    expect(sparseEv.orderFlowEvidence.trailingTradeConfirmation).toBe('QUOTE_UNCONFIRMED')
    expect(sparseEv.orderFlowEvidence.trailingTradeActivity).toBe('ACTIVE')

    // Case 2e: Lookahead snapshot suppresses trailing trade range cleanly.
    const lookaheadSnap = replayWithTrailing5sTradeBuckets(
      makeFullSnapshot({
        symbol: 'MSFT',
        rangeEndAt: windowEndAt,
        observedAt: utcInstantFromEpochMillis(windowEndMs + 25_000),
        bars,
        quotes: [revQuote],
        trades: [],
      }),
      {
        MSFT: {
          bucketStartAt: utcInstantFromEpochMillis(windowEndMs + 5_000),
          bucketEndAt: utcInstantFromEpochMillis(windowEndMs + 10_000),
          highPriceMicros: '418000000',
          lowPriceMicros: '417600000',
          closePriceMicros: '417950000',
          tradeCount: 5,
        },
      },
    )
    const lookaheadRangeEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: lookaheadSnap,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: revQuote,
      bidMicros: 417_900_000n,
      askMicros: 418_000_000n,
      executablePrice: 418.0,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: bars,
      sessionSymbolBars: bars,
      postFillBars: bars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(lookaheadRangeEv.orderFlowEvidence.trailingTradeConfirmation).toBe('UNAVAILABLE')
    expect(lookaheadRangeEv.orderFlowEvidence.trailingTradeActivity).toBe('NONE')

    // Case 3: Orderly pullback — short moves favorably m=30..33 then pulls back mildly at m=34, net still favorable.
    const pullbackBars = bars.map((bar, i) => {
      if (i < 30) return bar
      if (i === 30) return makeBar('MSFT', bar.eventAt, 417.0, 416.8, { offset: String(i), volume: 1500 })
      if (i === 31) return makeBar('MSFT', bar.eventAt, 416.8, 416.4, { offset: String(i), volume: 1500 })
      if (i === 32) return makeBar('MSFT', bar.eventAt, 416.4, 416.0, { offset: String(i), volume: 1500 })
      if (i === 33) return makeBar('MSFT', bar.eventAt, 416.0, 415.8, { offset: String(i), volume: 1500 })
      return makeBar('MSFT', bar.eventAt, 415.8, 416.1, { offset: String(i), volume: 1000 })
    })
    const pbQuote = makeQuote('MSFT', 416.08, 416.12, observedAt, 200, 300)
    const pbEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: makeFullSnapshot({
        symbol: 'MSFT',
        rangeEndAt: windowEndAt,
        observedAt,
        bars: pullbackBars,
        quotes: [pbQuote],
        trades: [],
      }),
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs: startMs + 5 * 60_000,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: pbQuote,
      bidMicros: 416_080_000n,
      askMicros: 416_120_000n,
      executablePrice: 416.12,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: pullbackBars,
      sessionSymbolBars: pullbackBars,
      postFillBars: pullbackBars.slice(5),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(pbEv.orderFlowEvidence.fiveToOneMinutePath).toBe('FAVORABLE_PULLBACK')
    expect(pbEv.orderFlowEvidence.latestOneMinuteMoveVsVolatility).toBe('ELEVATED_VS_VOLATILITY')
  })

  test('enforces strict endpoint alignment for peers, SPY, momentum, volume, and zero lookahead', () => {
    const startMs = Date.parse(sessionOpenAt)
    const minutes = 12
    const windowEndMs = startMs + minutes * 60_000
    const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
    const observedAt = utcInstantFromEpochMillis(windowEndMs + 10_000)
    const firstFillMs = startMs + 2 * 60_000

    const msftBars = Array.from({ length: minutes }, (_, i) =>
      makeBar('MSFT', utcInstantFromEpochMillis(startMs + i * 60_000), 400 + i * 0.1, 400 + (i + 1) * 0.1, {
        offset: String(i),
      }),
    )
    // Stale AAPL (missing last bar), late-starting AMZN (missing startBarMs), valid META? Use META + GOOGL or SPY.
    const aaplStale = Array.from({ length: minutes - 1 }, (_, i) =>
      makeBar('AAPL', utcInstantFromEpochMillis(startMs + i * 60_000), 200, 205, { offset: String(i) }),
    )
    const amznLate = Array.from({ length: minutes - 3 }, (_, i) =>
      makeBar('AMZN', utcInstantFromEpochMillis(startMs + (i + 3) * 60_000), 180, 185, { offset: String(i) }),
    )
    const spyStale = Array.from({ length: minutes - 1 }, (_, i) =>
      makeBar('SPY', utcInstantFromEpochMillis(startMs + i * 60_000), 500, 505, { offset: String(i) }),
    )
    const allBars = [...msftBars, ...aaplStale, ...amznLate, ...spyStale]
    const quote = makeQuote('MSFT', 401.18, 401.22, observedAt)
    const snapshot = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt,
      bars: allBars,
      quotes: [quote],
      trades: [],
    })

    const evidence = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'LONG',
      firstFillMs,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 401_180_000n,
      askMicros: 401_220_000n,
      executablePrice: 401.18,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars,
      sessionSymbolBars: msftBars,
      postFillBars: msftBars.slice(2),
      latestTrade: undefined,
      windowEndMs,
    })

    expect(evidence.peerAlignment).toBe('UNAVAILABLE')
    expect(evidence.spyBenchmarkAlignment).toBe('UNAVAILABLE')
    expect(evidence.recentBarMomentum).toBe('FAVORABLE')
    expect(evidence.recentVolumeParticipation).toBe('NORMAL')

    // Missing endBarMs for MSFT itself -> momentum & volume MUST be UNAVAILABLE.
    const msftWithoutLast = msftBars.slice(0, -1)
    const staleSelfEvidence = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'LONG',
      firstFillMs,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 401_180_000n,
      askMicros: 401_220_000n,
      executablePrice: 401.18,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: [...msftWithoutLast, ...aaplStale, ...amznLate, ...spyStale],
      sessionSymbolBars: msftWithoutLast,
      postFillBars: msftWithoutLast.slice(2),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(staleSelfEvidence.recentBarMomentum).toBe('UNAVAILABLE')
    expect(staleSelfEvidence.recentVolumeParticipation).toBe('UNAVAILABLE')
  })

  test('verifies subminute TA signals (fresh vs stale vs lookahead) and 5s CKS OFI buckets from live streaming snapshot', () => {
    const observedAt = '2026-09-04T13:32:01.000Z'
    const query = makeJevEntryQuery({
      protocol,
      calendar: fixtureReq.calendar,
      sessionDate: fixtureReq.sessionDate,
      observedAtMs: Date.parse(observedAt),
      candidates: ['NVDA'],
    })
    const raw = makeIntradayMomentumTestSnapshot(protocol, {
      ...query,
      archiveWatermarks: fixtureReq.archiveWatermarks,
    })
    const nvdaQuote = raw.quotes.find((q) => q.symbol === 'NVDA')!
    const nvdaTrade = raw.trades.find((t) => t.symbol === 'NVDA')!
    const { cut } = streamingFixtureFromRaw(
      {
        bars: raw.bars,
        quotes: [
          { ...nvdaQuote, sourceOffset: '0', eventAt: '2026-09-04T13:31:54.500Z', ingestedAt: observedAt, bidSize: 50 },
          { ...nvdaQuote, sourceOffset: '1', eventAt: '2026-09-04T13:31:59.999999999Z', ingestedAt: query.rangeEndAt },
          { ...nvdaQuote, sourceOffset: '2' },
        ],
        trades: [
          { ...nvdaTrade, sourceOffset: '0', eventAt: '2026-09-04T13:31:54.500Z', ingestedAt: observedAt, price: 99 },
          { ...nvdaTrade, sourceOffset: '1', eventAt: '2026-09-04T13:31:59.999999999Z', ingestedAt: query.rangeEndAt },
          { ...nvdaTrade, sourceOffset: '2' },
        ],
      },
      query,
    )
    const liveSnapshot = Result.getOrThrow(constructStreamingSnapshot(cut, query))
    const freshPt1s = encodeTaSignal({
      symbol: 'NVDA',
      seq: 1n,
      size: 'PT1S',
      start: '2026-09-04T13:31:59.000Z',
      end: '2026-09-04T13:32:00.000Z',
      ema: { ema12: 100.2, ema26: 99.8 },
      macd: { macd: 0.3, signal: 0.1, hist: 0.2 },
      rsi14: 60,
      boll: { mid: 100, upper: 101, lower: 99 },
      vwap: { session: 99.5, w5m: 99.8 },
      volRealized: { w60s: 0.00015 },
      imbalance: { spread: 0.02, bidPx: 99.99, askPx: 100.01, bidSz: 500, askSz: 100 },
    })
    const stalePt1s = encodeTaSignal({
      symbol: 'NVDA',
      seq: 2n,
      size: 'PT1S',
      start: '2026-09-04T13:31:20.000Z',
      end: '2026-09-04T13:31:21.000Z',
      ema: { ema12: 100.2, ema26: 99.8 },
      macd: { macd: 0.3, signal: 0.1, hist: 0.2 },
    })

    // Attach TA signals via a shallow clone (hftOfiBuckets only lives on the live WeakMap snapshot object).
    const nvdaBars = liveSnapshot.bars.filter((b) => b.symbol === 'NVDA')
    const baseQuote = liveSnapshot.latestQuotes['NVDA']!
    const liveEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: liveSnapshot,
      symbol: 'NVDA',
      positionSide: 'LONG',
      firstFillMs: Date.parse('2026-09-04T13:30:00.000Z'),
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: baseQuote,
      bidMicros: 99_990_000n,
      askMicros: 100_010_000n,
      executablePrice: 99.99,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: liveSnapshot.bars,
      sessionSymbolBars: nvdaBars,
      postFillBars: nvdaBars,
      latestTrade: liveSnapshot.trades.find((t) => t.symbol === 'NVDA'),
      windowEndMs: Date.parse(query.rangeEndAt),
    })
    expect(liveEv.orderFlowEvidence.sampledQuoteFlowCoverage).toBe('MULTI_BUCKET')
    expect(liveEv.orderFlowEvidence.sampledTradeFlowCoverage).toBe('MULTI_BUCKET')
    expect(liveEv.orderFlowEvidence.sampledQuoteOrderFlow).toBe('FAVORABLE')
    expect(liveEv.orderFlowEvidence.sampledTradeTickFlow).toBe('FAVORABLE')

    // Fresh TA signal receipt verifies & decodes cleanly.
    const withFreshTa = {
      ...liveSnapshot,
      manifest: {
        ...liveSnapshot.manifest,
        streaming: {
          ...liveSnapshot.manifest.streaming,
          taSignals: {
            topic: taSignalsTopic,
            records: [
              {
                symbol: 'NVDA',
                partition: 0,
                offset: '1',
                sequence: 1,
                availableAtMs: Date.parse('2026-09-04T13:32:00.500Z'),
                value: freshPt1s,
              },
            ],
          },
        },
      },
    } as StrategyMarketSnapshot
    const taEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: withFreshTa,
      symbol: 'NVDA',
      positionSide: 'LONG',
      firstFillMs: Date.parse('2026-09-04T13:30:00.000Z'),
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: baseQuote,
      bidMicros: 99_990_000n,
      askMicros: 100_010_000n,
      executablePrice: 99.99,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: withFreshTa.bars,
      sessionSymbolBars: nvdaBars,
      postFillBars: nvdaBars,
      latestTrade: undefined,
      windowEndMs: Date.parse(query.rangeEndAt),
    })
    expect(taEv.technicalEvidence.secondTrendConfirmation).toBe('CONFIRMING')
    expect(taEv.technicalEvidence.secondSessionVwapPosture).toBe('FAVORABLE_FAR')
    expect(taEv.technicalEvidence.endDepthBalance).toBe('FAVORABLE_HEAVY')
    expect(taEv.technicalEvidence.endDepthCadence).toBe('SECOND')

    // Stale PT1S (>30s) must stay UNAVAILABLE.
    const withStaleTa = {
      ...withFreshTa,
      manifest: {
        ...withFreshTa.manifest,
        streaming: {
          ...withFreshTa.manifest.streaming,
          taSignals: {
            topic: taSignalsTopic,
            records: [
              {
                symbol: 'NVDA',
                partition: 0,
                offset: '2',
                sequence: 2,
                availableAtMs: Date.parse('2026-09-04T13:31:21.500Z'),
                value: stalePt1s,
              },
            ],
          },
        },
      },
    } as StrategyMarketSnapshot
    const staleEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: withStaleTa,
      symbol: 'NVDA',
      positionSide: 'LONG',
      firstFillMs: Date.parse('2026-09-04T13:30:00.000Z'),
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: baseQuote,
      bidMicros: 99_990_000n,
      askMicros: 100_010_000n,
      executablePrice: 99.99,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: withStaleTa.bars,
      sessionSymbolBars: nvdaBars,
      postFillBars: nvdaBars,
      latestTrade: undefined,
      windowEndMs: Date.parse(query.rangeEndAt),
    })
    expect(staleEv.technicalEvidence.secondTrendConfirmation).toBe('UNAVAILABLE')
    expect(staleEv.technicalEvidence.endDepthCadence).toBe('UNAVAILABLE')

    // Future manifest.observedAt (lookahead) MUST suppress streaming TA signals & technicals.
    const lookaheadTa = {
      ...withFreshTa,
      manifest: {
        ...withFreshTa.manifest,
        observedAt: utcInstantFromEpochMillis(Date.parse(observedAt) + 5_000),
      },
    } as StrategyMarketSnapshot
    const lookaheadEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: lookaheadTa,
      symbol: 'NVDA',
      positionSide: 'LONG',
      firstFillMs: Date.parse('2026-09-04T13:30:00.000Z'),
      observedAt,
      observedMs: Date.parse(observedAt),
      quote: baseQuote,
      bidMicros: 99_990_000n,
      askMicros: 100_010_000n,
      executablePrice: 99.99,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars: lookaheadTa.bars,
      sessionSymbolBars: nvdaBars,
      postFillBars: nvdaBars,
      latestTrade: undefined,
      windowEndMs: Date.parse(query.rangeEndAt),
    })
    expect(lookaheadEv.technicalEvidence.secondTrendConfirmation).toBe('UNAVAILABLE')
    expect(lookaheadEv.technicalEvidence.endDepthCadence).toBe('UNAVAILABLE')
  })

  test('computes aligned peer, SPY benchmark regime, and verified SPY session VWAP alignment', () => {
    const startMs = Date.parse(sessionOpenAt)
    const minutes = 10
    const windowEndMs = startMs + minutes * 60_000
    const windowEndAt = utcInstantFromEpochMillis(windowEndMs)
    const observedAt = utcInstantFromEpochMillis(windowEndMs + 10_000)
    const firstFillMs = startMs + 2 * 60_000

    const makeRisingSeries = (sym: string, base: number, step: number, vwapOffset = -1) =>
      Array.from({ length: minutes }, (_, i) =>
        makeBar(sym, utcInstantFromEpochMillis(startMs + i * 60_000), base + i * step, base + (i + 1) * step, {
          offset: String(i),
          vwap: base + vwapOffset,
        }),
      )
    const msftBars = makeRisingSeries('MSFT', 400, 0.2, -0.5)
    const aaplBars = makeRisingSeries('AAPL', 200, 0.15)
    const amznBars = makeRisingSeries('AMZN', 180, 0.12)
    // Duplicate minute corrupts META so it MUST be ignored.
    const metaBase = makeRisingSeries('META', 500, -0.5)
    const metaCorrupt = [...metaBase, { ...metaBase[5]!, sourceOffset: '999' }]
    const spyBars = makeRisingSeries('SPY', 550, 0.1, -0.8)

    const msftTech = makeTechnicalFeature('MSFT', msftBars, startMs, windowEndMs, {
      vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '399500000' },
      vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '401000000' },
    })
    const spyTech = makeTechnicalFeature('SPY', spyBars, startMs, windowEndMs, {
      vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '549200000' },
      vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: '550500000' },
    })

    const quote = makeQuote('MSFT', 401.98, 402.02, observedAt)
    const allBars = [...msftBars, ...aaplBars, ...amznBars, ...metaCorrupt, ...spyBars]
    const snapshot = makeFullSnapshot({
      symbol: 'MSFT',
      rangeEndAt: windowEndAt,
      observedAt,
      bars: allBars,
      quotes: [quote],
      trades: [],
      technical: [msftTech, spyTech],
      symbols: ['AAPL', 'AMZN', 'META', 'MSFT', 'SPY'],
    })

    const longEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'LONG',
      firstFillMs,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 401_980_000n,
      askMicros: 402_020_000n,
      executablePrice: 401.98,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars,
      sessionSymbolBars: msftBars,
      postFillBars: msftBars.slice(2),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(longEv.peerAlignment).toBe('CONFIRMING')
    expect(longEv.spyBenchmarkAlignment).toBe('FAVORABLE')
    expect(longEv.marketEvidence.peerRecentReversal).toBe('CONFIRMING')
    expect(longEv.marketEvidence.benchmarkSessionVwapDirection).toBe('FAVORABLE')
    expect(longEv.marketEvidence.positionVsBenchmarkVwapAlignment).toBe('BOTH_FAVORABLE')

    // Opposite position side flips every signed directional alignment cleanly.
    const shortEv = extractJevExitAdviceMarketEvidence({
      contextSnapshot: snapshot,
      symbol: 'MSFT',
      positionSide: 'SHORT',
      firstFillMs,
      observedAt,
      observedMs: Date.parse(observedAt),
      quote,
      bidMicros: 401_980_000n,
      askMicros: 402_020_000n,
      executablePrice: 402.02,
      maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      allBars,
      sessionSymbolBars: msftBars,
      postFillBars: msftBars.slice(2),
      latestTrade: undefined,
      windowEndMs,
    })
    expect(shortEv.peerAlignment).toBe('REVERSING')
    expect(shortEv.spyBenchmarkAlignment).toBe('ADVERSE')
    expect(shortEv.marketEvidence.peerRecentReversal).toBe('REVERSING')
    expect(shortEv.marketEvidence.benchmarkSessionVwapDirection).toBe('ADVERSE')
    expect(shortEv.marketEvidence.positionVsBenchmarkVwapAlignment).toBe('BOTH_ADVERSE')
  })
})
