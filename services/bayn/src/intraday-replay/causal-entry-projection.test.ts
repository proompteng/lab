import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Result, Stream } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { makeInitialCycle } from '../cycle/store/decisions'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import type { IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { alpacaRestArrivalNormalization, alpacaRestReplayReceiptVersion } from '../market-data/alpaca-history/model'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { makeNativeArrivalChunk, nativeArrival, nativeArrivalCaptureId } from '../market-data/streaming/native-arrival'
import { nativeArrivalEpochFixture } from '../market-data/streaming/native-arrival.test-support'
import { emptyStreamingProjection, incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { CaptureDisposition } from '../market-data/streaming/transport-evidence'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { runCausalEntryProjectionCommand } from '../../tools/research/execution/causal-entry-projection'
import {
  assessCausalDeliveryChronology,
  BenchmarkAlignmentStatus,
  BenchmarkMissingReason,
  CausalDeliveryChronologyStatus,
  CausalDecisionDirection,
  CausalProjectionFailureCode,
  CausalQuoteStatus,
  CausalSessionBucket,
  CausalTradeDirectionMethod,
  CausalTradeSignMethod,
  classifyCausalIexTrade,
  classifyCausalSessionBucket,
  extractRawIexTradeIdentity,
  MissingDeliveryChronologyReason,
  RawTradeDirectionStatus,
  runCausalEntryProjection,
  type CausalQuoteSample,
} from './causal-entry-projection'
import { matchedCommittedDecisionFixture } from './matched-entry.test-support'
import { exportNativeArrivalPrefix } from './native-arrival-export'
import { validateBacktestSourceManifest, validateBacktestSourceReceipt } from './source'

const quoteSample = (
  overrides: Partial<CausalQuoteSample> & {
    readonly eventAt: string
    readonly availableAtMs: number
    readonly sequence: number
  },
): CausalQuoteSample => ({
  eventAt: overrides.eventAt,
  eventAtNanos: intradayInstantNanos(overrides.eventAt),
  availableAtMs: overrides.availableAtMs,
  sequence: overrides.sequence,
  bidMicros: overrides.bidMicros ?? 100_000_000n,
  askMicros: overrides.askMicros ?? 100_020_000n,
  twoSided: overrides.twoSided ?? true,
})

test('classifyCausalIexTrade separates raw trade direction from causal quote-rule, tick-rule, one-sided, stale, and post-trade quote cases', () => {
  const t0 = Date.parse('2026-11-24T15:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const q1 = quoteSample({
    eventAt: iso(t0 - 1_000),
    availableAtMs: t0 - 950,
    sequence: 10,
    bidMicros: 100_000_000n,
    askMicros: 100_040_000n, // mid = 100.02
  })
  const qPostTradeEvent = quoteSample({
    eventAt: iso(t0 + 20), // exchange time AFTER trade, even though worker saw it earlier
    availableAtMs: t0 + 40,
    sequence: 11,
    bidMicros: 101_000_000n,
    askMicros: 101_040_000n,
  })
  const qOneSided = quoteSample({
    eventAt: iso(t0 - 500),
    availableAtMs: t0 - 450,
    sequence: 12,
    bidMicros: 0n,
    askMicros: 100_040_000n,
    twoSided: false,
  })
  const qFutureSequence = quoteSample({
    eventAt: iso(t0 - 100),
    availableAtMs: t0 + 100,
    sequence: 30,
    bidMicros: 90_000_000n,
    askMicros: 90_020_000n,
  })

  // Trade above midpoint (100.03 > 100.02): must use q1 (skipping post-trade eventAt and future sequence).
  const above = classifyCausalIexTrade({
    priceMicros: 100_030_000n,
    eventAtNanos: intradayInstantNanos(iso(t0)),
    availableAtMs: t0 + 50,
    sequence: 20,
    priorQuotes: [q1, qPostTradeEvent, qFutureSequence],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: null,
    priorNonZeroTickSign: 0,
  })
  expect(above).toEqual({
    rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
    causalSign: 1,
    causalMethod: CausalTradeSignMethod.QuoteRuleAboveMid,
    referenceQuoteSequence: 10,
    referenceQuoteEventAt: q1.eventAt,
    nextNonZeroTickSign: 0,
  })

  // Newer pre-trade one-sided quote replaces prior two-sided liquidity -> must fall back to tick rule instead of resurrecting q1!
  const replacedByOneSided = classifyCausalIexTrade({
    priceMicros: 100_030_000n,
    eventAtNanos: intradayInstantNanos(iso(t0)),
    availableAtMs: t0 + 50,
    sequence: 20,
    priorQuotes: [q1, qOneSided, qPostTradeEvent],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: 100_010_000n,
    priorNonZeroTickSign: 0,
  })
  expect(replacedByOneSided).toEqual({
    rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
    causalSign: 1,
    causalMethod: CausalTradeSignMethod.TickRuleNoQuoteUptick,
    referenceQuoteSequence: null,
    referenceQuoteEventAt: null,
    nextNonZeroTickSign: 1,
  })

  // Trade below midpoint (100.01 < 100.02)
  const below = classifyCausalIexTrade({
    priceMicros: 100_010_000n,
    eventAtNanos: intradayInstantNanos(iso(t0 + 5)),
    availableAtMs: t0 + 55,
    sequence: 21,
    priorQuotes: [q1],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: 100_030_000n,
    priorNonZeroTickSign: 0,
  })
  expect(below.causalSign).toBe(-1)
  expect(below.causalMethod).toBe(CausalTradeSignMethod.QuoteRuleBelowMid)
  expect(below.nextNonZeroTickSign).toBe(-1)

  // Exact midpoint with no prior trade -> UNCLASSIFIED_MIDPOINT
  const unclassifiedMid = classifyCausalIexTrade({
    priceMicros: 100_020_000n,
    eventAtNanos: intradayInstantNanos(iso(t0 + 6)),
    availableAtMs: t0 + 56,
    sequence: 22,
    priorQuotes: [q1],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: null,
    priorNonZeroTickSign: 0,
  })
  expect(unclassifiedMid.causalSign).toBe(0)
  expect(unclassifiedMid.causalMethod).toBe(CausalTradeSignMethod.UnclassifiedMidpoint)

  // Exact midpoint with uptick from prior trade -> TICK_RULE_UPTICK
  const midUptick = classifyCausalIexTrade({
    priceMicros: 100_020_000n,
    eventAtNanos: intradayInstantNanos(iso(t0 + 7)),
    availableAtMs: t0 + 57,
    sequence: 23,
    priorQuotes: [q1],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: 100_010_000n,
    priorNonZeroTickSign: -1,
  })
  expect(midUptick.causalSign).toBe(1)
  expect(midUptick.causalMethod).toBe(CausalTradeSignMethod.TickRuleUptick)
  expect(midUptick.nextNonZeroTickSign).toBe(1)

  // Exact midpoint zero-tick inherits prior non-zero tick direction
  const midZeroUptick = classifyCausalIexTrade({
    priceMicros: 100_020_000n,
    eventAtNanos: intradayInstantNanos(iso(t0 + 8)),
    availableAtMs: t0 + 58,
    sequence: 24,
    priorQuotes: [q1],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: 100_020_000n,
    priorNonZeroTickSign: 1,
  })
  expect(midZeroUptick.causalSign).toBe(1)
  expect(midZeroUptick.causalMethod).toBe(CausalTradeSignMethod.TickRuleUptick)

  // Stale quote (> maximumQuoteAgeMs) falls back to tick-rule no-quote
  const staleQuote = quoteSample({
    eventAt: iso(t0 - 15_000),
    availableAtMs: t0 - 14_900,
    sequence: 5,
  })
  const noQuoteDowntick = classifyCausalIexTrade({
    priceMicros: 100_000_000n,
    eventAtNanos: intradayInstantNanos(iso(t0)),
    availableAtMs: t0 + 10,
    sequence: 25,
    priorQuotes: [staleQuote],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: 100_020_000n,
    priorNonZeroTickSign: 1,
  })
  expect(noQuoteDowntick.causalSign).toBe(-1)
  expect(noQuoteDowntick.causalMethod).toBe(CausalTradeSignMethod.TickRuleNoQuoteDowntick)
  expect(noQuoteDowntick.referenceQuoteSequence).toBeNull()

  // No quote and no prior trade -> UNCLASSIFIED_NO_QUOTE
  const noQuoteUnclassified = classifyCausalIexTrade({
    priceMicros: 100_000_000n,
    eventAtNanos: intradayInstantNanos(iso(t0)),
    availableAtMs: t0 + 10,
    sequence: 26,
    priorQuotes: [],
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: null,
    priorNonZeroTickSign: 0,
  })
  expect(noQuoteUnclassified.causalSign).toBe(0)
  expect(noQuoteUnclassified.causalMethod).toBe(CausalTradeSignMethod.UnclassifiedNoQuote)

  // Pruned anchor two-sided quote supplies causal reference when active window is empty
  const fromAnchor = classifyCausalIexTrade({
    priceMicros: 100_035_000n,
    eventAtNanos: intradayInstantNanos(iso(t0)),
    availableAtMs: t0 + 10,
    sequence: 27,
    priorQuotes: [q1],
    priorQuoteStartIndex: 1,
    anchorQuote: q1,
    maximumQuoteAgeMs: 10_000,
    priorTradePriceMicros: null,
    priorNonZeroTickSign: 0,
  })
  expect(fromAnchor.causalSign).toBe(1)
  expect(fromAnchor.causalMethod).toBe(CausalTradeSignMethod.QuoteRuleAboveMid)
  expect(fromAnchor.referenceQuoteSequence).toBe(10)
})

test('classifyCausalSessionBucket classifies New York pre, morning RTH, afternoon RTH, post, and outside sessions', () => {
  // 2026-11-24 is EST (UTC-5)
  expect(classifyCausalSessionBucket('2026-11-24T13:30:00.000Z')).toEqual({
    marketSession: 'pre',
    sessionBucket: CausalSessionBucket.PreMarket,
    newYorkHour: 8,
    newYorkMinute: 30,
  })
  expect(classifyCausalSessionBucket('2026-11-24T16:59:59.000Z')).toEqual({
    marketSession: 'regular',
    sessionBucket: CausalSessionBucket.MorningRth,
    newYorkHour: 11,
    newYorkMinute: 59,
  })
  expect(classifyCausalSessionBucket('2026-11-24T17:00:00.000Z')).toEqual({
    marketSession: 'regular',
    sessionBucket: CausalSessionBucket.AfternoonRth,
    newYorkHour: 12,
    newYorkMinute: 0,
  })
  expect(classifyCausalSessionBucket('2026-11-24T21:15:00.000Z')).toEqual({
    marketSession: 'post',
    sessionBucket: CausalSessionBucket.PostMarket,
    newYorkHour: 16,
    newYorkMinute: 15,
  })
  expect(classifyCausalSessionBucket('2026-11-24T23:00:00.000Z')).toEqual({
    marketSession: null,
    sessionBucket: CausalSessionBucket.OutsideIexSession,
    newYorkHour: 18,
    newYorkMinute: 0,
  })
})

test('extractRawIexTradeIdentity losslessly extracts 64-bit provider trade ID i and exchange x without float rounding', () => {
  const idA = extractRawIexTradeIdentity(
    '{"version":2,"channel":"trades","payload":{"T":"t","S":"AAPL","i":9007199254740993,"x":"V","p":102.01,"s":30,"t":"2026-11-24T14:30:01.000Z"}}',
  )
  const idB = extractRawIexTradeIdentity(
    '{"version":2,"channel":"trades","payload":{"T":"t","S":"AAPL","i":9007199254740994,"x":"V","p":102.01,"s":30,"t":"2026-11-24T14:30:01.000Z"}}',
  )
  expect(idA).toEqual({ providerTradeId: '9007199254740993', exchange: 'V' })
  expect(idB).toEqual({ providerTradeId: '9007199254740994', exchange: 'V' })
  expect(idA.providerTradeId).not.toBe(idB.providerTradeId)

  expect(extractRawIexTradeIdentity('{"payload":{"i":"  trade-42  ","x":" V "}}')).toEqual({
    providerTradeId: 'trade-42',
    exchange: 'V',
  })
  expect(extractRawIexTradeIdentity('{"payload":{"p":102.01,"s":10,"t":"2026-11-24T14:30:01Z"}}')).toEqual({
    providerTradeId: null,
    exchange: null,
  })
  expect(extractRawIexTradeIdentity('{"payload":{"i":12.5,"x":""}}')).toEqual({
    providerTradeId: null,
    exchange: null,
  })
  expect(extractRawIexTradeIdentity('{not-json')).toEqual({
    providerTradeId: null,
    exchange: null,
  })
})

interface SyntheticFixtureOptions {
  readonly spyMode: 'aligned' | 'same-ms-post-cut' | 'late-after-cut' | 'stale'
  readonly frontierDelayMs?: number
  readonly includeLateCandidateEventPrecedingCut?: boolean
  readonly includeCausalTradeSequence?: boolean
  readonly includeOutOfOrderAndExcludedTrades?: boolean
}

const buildFixture = (options: SyntheticFixtureOptions) =>
  Effect.gen(function* () {
    const base = nativeJevFixture()
    const market = base.cut.projection.sources.get(base.query.universeId)
    if (market === undefined) return yield* Effect.die('Missing synthetic equity source')
    const at = Date.parse(base.snapshot.manifest.observedAt)
    const aaplBaseQuote = base.snapshot.latestQuotes['AAPL']
    const spyBaseQuote = base.snapshot.latestQuotes['SPY']
    const aaplBaseTrade = base.snapshot.trades.find((entry) => entry.symbol === 'AAPL')
    const spyBaseTrade = base.snapshot.trades.find((entry) => entry.symbol === 'SPY')
    if (
      aaplBaseQuote === undefined ||
      spyBaseQuote === undefined ||
      aaplBaseTrade === undefined ||
      spyBaseTrade === undefined
    )
      return yield* Effect.die('Missing synthetic AAPL or SPY baseline records')

    const spyQuotes =
      options.spyMode === 'aligned'
        ? base.snapshot.quotes
        : options.spyMode === 'stale'
          ? base.snapshot.quotes.map((quote) =>
              quote.symbol === 'SPY'
                ? {
                    ...quote,
                    eventAt: new Date(at - base.snapshot.manifest.maximumQuoteAgeMs - 5_000).toISOString(),
                    ingestedAt: new Date(at - base.snapshot.manifest.maximumQuoteAgeMs - 4_900).toISOString(),
                  }
                : quote,
            )
          : base.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY')

    const sortByCoordinate = <
      T extends { readonly topic: string; readonly partition: number; readonly offset: string },
    >(
      items: readonly T[],
    ) =>
      [...items].sort(
        (a, b) =>
          a.topic.localeCompare(b.topic) || a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)),
      )
    const rawBars = sortByCoordinate(
      historicalRawArrivals({ bars: base.snapshot.bars, quotes: [], trades: [] }, at).map(({ record }) => ({
        ...record,
        timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
      })),
    )
    const rawQuotes = sortByCoordinate(
      historicalRawArrivals({ bars: [], quotes: spyQuotes, trades: [] }, at).map(({ record }) => ({
        ...record,
        timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
      })),
    )
    const rawTrades = sortByCoordinate(
      historicalRawArrivals({ bars: [], quotes: [], trades: base.snapshot.trades }, at).map(({ record }) => ({
        ...record,
        timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
      })),
    )
    const rawFeatures = [...base.cut.projection.features.values()]
      .flat()
      .map((feature) => ({
        topic: feature.topic,
        partition: feature.partition,
        offset: feature.offset,
        value: JSON.stringify(feature.value),
        timestampMs: feature.value.computedAtMs,
      }))
      .sort(
        (a, b) =>
          a.topic.localeCompare(b.topic) || a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)),
      )

    type WireEvent = {
      readonly topic: string
      readonly partition: number
      readonly offset: string
      readonly value: string
      readonly timestampMs: number
      readonly availableAtMs: number
    }

    const plannedPreCut: WireEvent[] = []
    const assignedOffsets = new Map<string, bigint>()
    const nextPartitionOffset = (topic: string, partition: number, preferred?: string) => {
      const key = `${topic}:${partition}`
      const prior = assignedOffsets.get(key)
      const next =
        preferred !== undefined && (prior === undefined || BigInt(preferred) > prior)
          ? BigInt(preferred)
          : (prior ?? -1n) + 1n
      assignedOffsets.set(key, next)
      return String(next)
    }
    const pushQuotePlan = (quote: IntradayQuote, availableAtMs: number) => {
      const [wrapped] = historicalRawArrivals({ bars: [], trades: [], quotes: [quote] }, availableAtMs)
      if (wrapped === undefined) throw new Error('Failed to encode synthetic quote')
      plannedPreCut.push({
        ...wrapped.record,
        offset: nextPartitionOffset(wrapped.record.topic, wrapped.record.partition),
        timestampMs: Date.parse(quote.ingestedAt),
        availableAtMs,
      })
    }
    const withRawIexTradeIdentity = (
      rawJson: string,
      identity?: { readonly i?: string; readonly x?: string },
    ): string => {
      if (identity === undefined || (identity.i === undefined && identity.x === undefined)) return rawJson
      const suffix = [
        ...(identity.i === undefined ? [] : [`"i":${identity.i}`]),
        ...(identity.x === undefined ? [] : [`"x":${JSON.stringify(identity.x)}`]),
      ].join(',')
      const marker = '"payload":{'
      const index = rawJson.indexOf(marker)
      if (index === -1) throw new Error('Expected payload object in synthetic trade JSON')
      return `${rawJson.slice(0, index + marker.length)}${suffix},${rawJson.slice(index + marker.length)}`
    }

    const pushTradePlan = (
      trade: IntradayTrade,
      availableAtMs: number,
      identity?: { readonly i?: string; readonly x?: string },
    ): WireEvent => {
      const [wrapped] = historicalRawArrivals({ bars: [], trades: [trade], quotes: [] }, availableAtMs)
      if (wrapped === undefined) throw new Error('Failed to encode synthetic trade')
      const item: WireEvent = {
        ...wrapped.record,
        value: withRawIexTradeIdentity(wrapped.record.value, identity),
        offset: nextPartitionOffset(wrapped.record.topic, wrapped.record.partition),
        timestampMs: Date.parse(trade.ingestedAt),
        availableAtMs,
      }
      plannedPreCut.push(item)
      return item
    }

    const outOfOrderEvidence: {
      rejectedOffsets: string[]
      duplicateAcceptedOffset?: string
      crossOffsetDuplicateAcceptedOffset?: string
      oooBuyWire?: WireEvent
      oooSameTsDistinctIdWire?: WireEvent
      oooMidWire?: WireEvent
      duplicateOooMidOffset?: string
      crossOffsetDuplicateT1Offset?: string
      crossOffsetDuplicateOooMidOffset?: string
      offSessionOffset?: string
    } = { rejectedOffsets: [] }

    // 0) Pre-rangeStart rejected trades (valid snapshot window starts at rangeStartAt, so these exercise CaptureDisposition.Rejected)
    if (options.includeOutOfOrderAndExcludedTrades === true) {
      const rangeStartMs = Date.parse(base.snapshot.manifest.rangeStartAt)
      const malformedOffset = nextPartitionOffset(aaplBaseTrade.sourceTopic, aaplBaseTrade.sourcePartition)
      plannedPreCut.push({
        topic: aaplBaseTrade.sourceTopic,
        partition: aaplBaseTrade.sourcePartition,
        offset: malformedOffset,
        value: '{"invalid":"trade-envelope"}',
        timestampMs: rangeStartMs - 1_500,
        availableAtMs: rangeStartMs - 1_500,
      })
      outOfOrderEvidence.rejectedOffsets.push(malformedOffset)

      const [skewWrapped] = historicalRawArrivals(
        {
          bars: [],
          quotes: [],
          trades: [
            {
              ...aaplBaseTrade,
              eventAt: new Date(rangeStartMs - 1_000).toISOString(),
              ingestedAt: new Date(rangeStartMs + 5_000).toISOString(),
              price: 102.5,
              size: 777,
            },
          ],
        },
        rangeStartMs - 1_000,
      )
      if (skewWrapped === undefined) throw new Error('Failed to encode clock-skew rejected trade')
      const skewOffset = nextPartitionOffset(skewWrapped.record.topic, skewWrapped.record.partition)
      plannedPreCut.push({
        ...skewWrapped.record,
        offset: skewOffset,
        timestampMs: rangeStartMs + 5_000,
        availableAtMs: rangeStartMs - 1_000,
      })
      outOfOrderEvidence.rejectedOffsets.push(skewOffset)
    }

    // 1) Early 60s-prior baseline quotes (before bars finish at at - 2_000) for 60s causal quote-mid change
    if (options.includeCausalTradeSequence === true) {
      pushQuotePlan(
        {
          ...aaplBaseQuote,
          eventAt: new Date(at - 60_600).toISOString(),
          ingestedAt: new Date(at - 60_550).toISOString(),
          bidPrice: 101.97,
          askPrice: 101.99, // mid = 101.98
          bidSize: 200,
          askSize: 200,
        },
        at - 60_500,
      )
      if (options.spyMode === 'aligned') {
        pushQuotePlan(
          {
            ...spyBaseQuote,
            eventAt: new Date(at - 60_600).toISOString(),
            ingestedAt: new Date(at - 60_550).toISOString(),
            bidPrice: 99.97,
            askPrice: 99.99, // mid = 99.98
            bidSize: 200,
            askSize: 200,
          },
          at - 60_500,
        )
      }
    }

    // 2) Baseline bars at at - 2_000 preserving exact original offsets required by nativeFeatureMatchesBars
    for (const bar of rawBars) {
      plannedPreCut.push({
        ...bar,
        offset: nextPartitionOffset(bar.topic, bar.partition, bar.offset),
        availableAtMs: at - 2_000,
      })
    }

    // 3) Baseline quotes & trades at at - 1_000
    for (const quote of rawQuotes) {
      plannedPreCut.push({
        ...quote,
        offset: nextPartitionOffset(quote.topic, quote.partition),
        availableAtMs: at - 1_000,
      })
    }
    for (const trade of rawTrades) {
      plannedPreCut.push({
        ...trade,
        offset: nextPartitionOffset(trade.topic, trade.partition),
        availableAtMs: at - 1_000,
      })
    }

    // 4) Causal quote + signed-trade sequence strictly before cut (at - 950 .. at - 400)
    if (options.includeCausalTradeSequence === true) {
      // Pre-trade AAPL quote: bid = 101.98, ask = 102.02 -> mid = 102.00
      pushQuotePlan(
        {
          ...aaplBaseQuote,
          eventAt: new Date(at - 980).toISOString(),
          ingestedAt: new Date(at - 960).toISOString(),
          bidPrice: 101.98,
          askPrice: 102.02,
          bidSize: 300,
          askSize: 100,
        },
        at - 950,
      )
      // 1) Sell print below mid (101.99 < 102.00), size 40 -> QUOTE_RULE_BELOW_MID (-1)
      const withProviderIds = options.includeOutOfOrderAndExcludedTrades === true
      pushTradePlan(
        {
          ...aaplBaseTrade,
          eventAt: new Date(at - 920).toISOString(),
          ingestedAt: new Date(at - 910).toISOString(),
          price: 101.99,
          size: 40,
        },
        at - 900,
        withProviderIds ? { i: '9007199254740991', x: 'V' } : undefined,
      )
      // 2) Exact midpoint print (102.00) -> uptick from 101.99 => TICK_RULE_UPTICK (+1), size 25
      pushTradePlan(
        {
          ...aaplBaseTrade,
          eventAt: new Date(at - 870).toISOString(),
          ingestedAt: new Date(at - 860).toISOString(),
          price: 102.0,
          size: 25,
        },
        at - 850,
        withProviderIds ? { i: '9007199254740992', x: 'V' } : undefined,
      )
      // 3) Buy print above mid (102.02 > 102.00), size 60 -> QUOTE_RULE_ABOVE_MID (+1)
      const latestBuyWire = pushTradePlan(
        {
          ...aaplBaseTrade,
          eventAt: new Date(at - 820).toISOString(),
          ingestedAt: new Date(at - 810).toISOString(),
          price: 102.02,
          size: 60,
        },
        at - 800,
        withProviderIds ? { i: '9007199254740993', x: 'V' } : undefined,
      )
      if (options.includeOutOfOrderAndExcludedTrades === true) {
        // Same-offset exact duplicate re-delivery of the Accepted latest buy print (same coordinate & bytes -> Ignored, unchanged seq)
        plannedPreCut.push({
          ...latestBuyWire,
          availableAtMs: at - 795,
        })
        outOfOrderEvidence.duplicateAcceptedOffset = latestBuyWire.offset

        // Cross-offset duplicate of the Accepted latest buy print (NEW Kafka offset, same eventAt + provider i/x -> reducer marks Accepted, must be deduplicated!)
        const crossDupAccepted = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 820).toISOString(),
            ingestedAt: new Date(at - 792).toISOString(),
            price: 102.02,
            size: 60,
          },
          at - 790,
          { i: '9007199254740993', x: 'V' },
        )
        outOfOrderEvidence.crossOffsetDuplicateAcceptedOffset = crossDupAccepted.offset
      }
      // Causal SPY sell print below mid (99.99 < 100.00), size 100
      if (options.spyMode === 'aligned') {
        pushTradePlan(
          {
            ...spyBaseTrade,
            eventAt: new Date(at - 720).toISOString(),
            ingestedAt: new Date(at - 710).toISOString(),
            price: 99.99,
            size: 100,
          },
          at - 700,
        )
      }
      // Final pre-cut AAPL quote: bid = 102.00, ask = 102.04 (mid = 102.02, spread ~3.92 bps <= 5 bps cap, sizes 400/100)
      pushQuotePlan(
        {
          ...aaplBaseQuote,
          eventAt: new Date(at - 450).toISOString(),
          ingestedAt: new Date(at - 420).toISOString(),
          bidPrice: 102.0,
          askPrice: 102.04,
          bidSize: 400,
          askSize: 100,
        },
        at - 400,
      )
      if (options.includeOutOfOrderAndExcludedTrades === true) {
        // Valid unique exchange-older print #1: eventAt (at - 850) < latestBuyWire.eventAt (at - 820) AND < final quote (at - 450).
        // Latest-price reducer labels this Ignored; causal quote-rule must match Q_early (mid 102.00, NOT Q_late mid 102.02) => QUOTE_RULE_ABOVE_MID (+1).
        outOfOrderEvidence.oooBuyWire = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 850).toISOString(),
            ingestedAt: new Date(at - 360).toISOString(),
            price: 102.01,
            size: 30,
          },
          at - 350,
          { i: '9007199254740994', x: 'V' },
        )
        // Valid unique exchange-older print #2: EXACT SAME eventAt/price/size as oooBuyWire, but DISTINCT 64-bit provider ID i -> MUST be counted!
        outOfOrderEvidence.oooSameTsDistinctIdWire = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 850).toISOString(),
            ingestedAt: new Date(at - 355).toISOString(),
            price: 102.01,
            size: 30,
          },
          at - 348,
          { i: '9007199254740996', x: 'V' },
        )
        // Cross-offset duplicate of T1 arriving OUT OF ORDER (NEW Kafka offset, reducer Ignored, SAME provider i/x as T1 -> must NOT double-count!)
        const crossDupT1 = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 920).toISOString(),
            ingestedAt: new Date(at - 347).toISOString(),
            price: 101.99,
            size: 40,
          },
          at - 345,
          { i: '9007199254740991', x: 'V' },
        )
        outOfOrderEvidence.crossOffsetDuplicateT1Offset = crossDupT1.offset
        // Valid unique exchange-older print #3 at exact Q_early midpoint (102.00): eventAt (at - 890) sits between T1 (at - 920, 101.99)
        // and T2 (at - 870, 102.00), older than latestBuyWire (at - 820, 102.02). Causal tick-rule must compare against T1 (101.99), NOT T3 (102.02) => TICK_RULE_UPTICK (+1).
        outOfOrderEvidence.oooMidWire = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 890).toISOString(),
            ingestedAt: new Date(at - 343).toISOString(),
            price: 102.0,
            size: 15,
          },
          at - 340,
          { i: '9007199254740995', x: 'V' },
        )
        // Same-offset duplicate re-delivery of the Ignored exchange-older print (same coordinate & bytes)
        plannedPreCut.push({
          ...outOfOrderEvidence.oooMidWire,
          availableAtMs: at - 335,
        })
        outOfOrderEvidence.duplicateOooMidOffset = outOfOrderEvidence.oooMidWire.offset
        // Cross-offset duplicate re-delivery of the Ignored exchange-older print (NEW Kafka offset, SAME provider i/x)
        const crossDupOooMid = pushTradePlan(
          {
            ...aaplBaseTrade,
            eventAt: new Date(at - 890).toISOString(),
            ingestedAt: new Date(at - 332).toISOString(),
            price: 102.0,
            size: 15,
          },
          at - 330,
          { i: '9007199254740995', x: 'V' },
        )
        outOfOrderEvidence.crossOffsetDuplicateOooMidOffset = crossDupOooMid.offset
        // Off-session Ignored trade (marketSession: 'pre' for a regular-session eventAt -> RawMarketEventKind.Ignored)
        const [offSessionWrapped] = historicalRawArrivals(
          {
            bars: [],
            quotes: [],
            trades: [
              {
                ...aaplBaseTrade,
                eventAt: new Date(at - 315).toISOString(),
                ingestedAt: new Date(at - 312).toISOString(),
                price: 102.05,
                size: 500,
              },
            ],
          },
          at - 310,
        )
        if (offSessionWrapped === undefined) throw new Error('Failed to encode off-session trade')
        const offSessionOffset = nextPartitionOffset(offSessionWrapped.record.topic, offSessionWrapped.record.partition)
        const offSessionPayload = withRawIexTradeIdentity(
          JSON.stringify({
            ...(JSON.parse(offSessionWrapped.record.value) as Record<string, unknown>),
            marketSession: 'pre',
          }),
          { i: '9007199254740997', x: 'V' },
        )
        plannedPreCut.push({
          ...offSessionWrapped.record,
          offset: offSessionOffset,
          value: offSessionPayload,
          timestampMs: at - 312,
          availableAtMs: at - 310,
        })
        outOfOrderEvidence.offSessionOffset = offSessionOffset
      }
    }

    // 5) Baseline rolling features at exact observedAt (at) preserving original offsets
    for (const feature of rawFeatures) {
      plannedPreCut.push({
        ...feature,
        offset: nextPartitionOffset(feature.topic, feature.partition, feature.offset),
        availableAtMs: at,
      })
    }

    const bootstrap = {
      ...base.cut.bootstrap,
      partitions: base.cut.bootstrap.partitions.map((partition) => {
        const first = plannedPreCut.find(
          (record) => record.topic === partition.topic && record.partition === partition.partition,
        )
        const startOffset = first?.offset ?? partition.startOffset
        return { ...partition, startOffset, endOffset: startOffset }
      }),
    }
    const epoch = {
      ...nativeArrivalEpochFixture,
      bootstrap,
      sources: [market] as const,
      captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, [market])),
    }

    let projection = emptyStreamingProjection(bootstrap.epoch)
    const records: ReturnType<typeof nativeArrival>[] = []

    const pushWire = (
      wire: {
        readonly topic: string
        readonly partition: number
        readonly offset: string
        readonly value: string
        readonly timestampMs: number
      },
      availableAtMs: number,
    ) => {
      const prior = projection
      projection = incorporateMarketRecord(projection, wire, market, availableAtMs)
      const rawValue = Buffer.from(wire.value)
      records.push(
        nativeArrival(epoch, {
          record: {
            ...wire,
            leaderEpoch: 0,
            rawValue,
            rawValueSha256: sha256(rawValue),
            rawByteLength: rawValue.length,
          },
          availableAtMs,
          consumerSequence: records.length + 1,
          projectionSequence: projection.sequence,
          disposition: kafkaCaptureDisposition(prior, projection),
          assignmentInvalidated: false,
        }),
      )
    }

    const nextOffset = (topic: string, partition: number) =>
      String(BigInt(projection.offsets.get(`${topic}:${partition}`) ?? '-1') + 1n)

    const appendQuote = (quote: IntradayQuote, availableAtMs: number) => {
      const [wrapped] = historicalRawArrivals({ bars: [], trades: [], quotes: [quote] }, availableAtMs)
      if (wrapped === undefined) throw new Error('Failed to encode synthetic quote')
      pushWire(
        {
          ...wrapped.record,
          offset: nextOffset(wrapped.record.topic, wrapped.record.partition),
          timestampMs: Date.parse(quote.ingestedAt),
        },
        availableAtMs,
      )
    }

    const appendTrade = (trade: IntradayTrade, availableAtMs: number) => {
      const [wrapped] = historicalRawArrivals({ bars: [], trades: [trade], quotes: [] }, availableAtMs)
      if (wrapped === undefined) throw new Error('Failed to encode synthetic trade')
      pushWire(
        {
          ...wrapped.record,
          offset: nextOffset(wrapped.record.topic, wrapped.record.partition),
          timestampMs: Date.parse(trade.ingestedAt),
        },
        availableAtMs,
      )
    }

    for (const item of plannedPreCut) {
      pushWire(item, item.availableAtMs)
    }

    const frontierDelayMs = options.frontierDelayMs ?? 0
    if (frontierDelayMs > 0) {
      // Frontier advances AFTER observedAtMs (before batchResult.completedAt) with a late quote whose eventAt < observedAtMs!
      appendQuote(
        {
          ...spyBaseQuote,
          eventAt: new Date(at - 50).toISOString(),
          ingestedAt: new Date(at - 10).toISOString(),
          bidPrice: spyBaseQuote.bidPrice + 0.01,
          askPrice: spyBaseQuote.askPrice + 0.01,
        },
        at + frontierDelayMs,
      )
    }

    const positions = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
      const last = projection.offsets.get(`${topic}:${partition}`)
      return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
    })
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(
        { projection, positions, bootstrap },
        { ...base.query, symbols: base.query.candidateSymbols ?? [] },
      ),
    )
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: base.observation.payload.cycleId,
        authorityGenerationHash: base.observation.payload.authorityGenerationHash,
        protocol: base.protocol,
        portfolio: base.portfolio,
        snapshot,
      }),
    )
    const native = { ...base, snapshot, observation }
    const decision = yield* matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native))

    // Append post-cut arrivals that MUST be excluded from this cut!
    if (options.spyMode === 'same-ms-post-cut') {
      appendQuote(
        {
          ...spyBaseQuote,
          eventAt: new Date(at - 100).toISOString(),
          ingestedAt: new Date(at - 50).toISOString(),
        },
        at, // SAME millisecond, strictly AFTER cut projectionSequence!
      )
    }
    if (options.includeLateCandidateEventPrecedingCut === true) {
      // Late AAPL quote & giant sell trade whose eventAt precedes the cut, but worker received them 5ms late!
      appendQuote(
        {
          ...aaplBaseQuote,
          eventAt: new Date(at - 200).toISOString(),
          ingestedAt: new Date(at - 100).toISOString(),
          bidPrice: 199.0,
          askPrice: 199.04,
          bidSize: 9_999,
          askSize: 9_999,
        },
        at + 5,
      )
      appendTrade(
        {
          ...aaplBaseTrade,
          eventAt: new Date(at - 150).toISOString(),
          ingestedAt: new Date(at - 50).toISOString(),
          price: 199.01,
          size: 50_000,
        },
        at + 6,
      )
    }

    if (options.includeOutOfOrderAndExcludedTrades === true) {
      // Late post-cut exchange-older AAPL print (eventAt < latestBuyWire.eventAt < cut, but worker received it 5ms late)
      appendTrade(
        {
          ...aaplBaseTrade,
          eventAt: new Date(at - 860).toISOString(),
          ingestedAt: new Date(at - 50).toISOString(),
          price: 101.95,
          size: 25_000,
        },
        at + 5,
      )
    }

    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    const outputPath = `${root}/capture`
    const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
    const exported = yield* exportNativeArrivalPrefix({
      epoch,
      outputPath,
      throughOrdinal: 0,
      chunks: Stream.make(chunk),
    })
    const source = Result.getOrThrow(
      validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${outputPath}/source.json`))),
    )
    const capture = Result.getOrThrow(
      validateBacktestSourceReceipt(
        yield* fs.readFileString(`${outputPath}/source-receipt.json`),
        exported.sourceReceiptSha256,
      ),
    )
    const decisionText = JSON.stringify(decision)
    const decisionPath = `${root}/decision.json`
    yield* fs.writeFileString(decisionPath, decisionText)
    const input = {
      schemaVersion: 'bayn.jev-causal-entry-projection-input.v1' as const,
      replayRevision: 'a'.repeat(40),
      source,
      tradeFlowWindowsMs: [10_000, 60_000],
      decisions: [{ path: decisionPath, sha256: sha256(decisionText) }],
    }
    return {
      input,
      capture,
      source,
      decision,
      snapshot,
      arrivals: `${outputPath}/arrivals.ndjson.gz`,
      at,
      market,
      records,
      outOfOrderEvidence,
    }
  })

test('projects full-panel IEX quotes/sizes, causal trade flow, session buckets, and same-clock SPY while excluding late arrivals whose event time precedes the cut', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* buildFixture({
        spyMode: 'aligned',
        frontierDelayMs: 2,
        includeLateCandidateEventPrecedingCut: true,
        includeCausalTradeSequence: true,
      })
      const result = yield* runCausalEntryProjection(data.input, data.arrivals, data.capture)
      expect(result.schemaVersion).toBe('bayn.jev-causal-entry-projection.v1')
      expect(result.qualification).toBe('UNQUALIFIED')
      expect(result.sourceDataSha256).toBe(data.source.dataSha256)
      expect(result.sourceReceiptHash).toBe(data.capture.contentHash)
      expect(result.deliveryChronology.status).toBe(CausalDeliveryChronologyStatus.OriginalWorkerArrival)
      expect(result.tradeDirection).toEqual({
        rawTradeDirection: RawTradeDirectionStatus.UnavailableInIexFeed,
        causalDirectionMethod: CausalTradeDirectionMethod.CausalLeeReadyQuoteThenTick,
        quoteSizeUnits: 'RAW_IEX_PROVIDER_SIZE_UNITS',
      })
      expect(result.benchmark).toEqual({
        symbol: 'SPY',
        alignedCuts: 1,
        missingBenchmarkCuts: 0,
        missingReasonCounts: {},
      })
      expect(result.cuts).toHaveLength(1)

      const cut = result.cuts[0]!
      expect(cut.nativeSnapshotIncludedBenchmark).toBe(false)
      expect(cut.decisionHash).toBe(data.decision.contentHash)
      expect(cut.snapshotHash).toBe(data.snapshot.manifest.contentHash)
      expect(cut.frontier.frontierAheadRecords).toBe(1)
      expect(cut.frontier.frontierAheadMs).toBe(2)
      expect(cut.frontier.visibleProjectionSequence).toBe(data.snapshot.manifest.streaming.sequence - 1)
      expect(cut.frontier.frontierProjectionSequence).toBe(data.snapshot.manifest.streaming.sequence)

      // SPY benchmark aligned to the exact same visible cursor (must NOT include the frontierDelayMs=+2 SPY quote!)
      expect(cut.benchmark.status).toBe(BenchmarkAlignmentStatus.Aligned)
      expect(cut.benchmark.missingReasons).toEqual([])
      expect(cut.benchmark.comparatorSnapshotHash).not.toBeNull()
      expect(cut.benchmark.momentumSymbol).toBe('AAPL')
      expect(cut.benchmark.quote.status).toBe(CausalQuoteStatus.Available)
      expect(cut.benchmark.quote.availableAtMs).toBeLessThanOrEqual(data.at)
      expect(cut.benchmark.lastTrade?.rawTradeDirection).toBe(RawTradeDirectionStatus.UnavailableInIexFeed)
      expect(cut.benchmark.lastTrade?.causalSign).toBe(-1)
      expect(cut.benchmark.lastTrade?.causalMethod).toBe(CausalTradeSignMethod.QuoteRuleBelowMid)

      // AAPL candidate must preserve pre-cut best quote/sizes (102.00/102.04, 400/100) and exclude the late 199.00/9999 quote & 50_000-share trade!
      const aapl = cut.candidates.find((entry) => entry.symbol === 'AAPL')
      expect(aapl).toBeDefined()
      expect(aapl!.quote.status).toBe(CausalQuoteStatus.Available)
      expect(aapl!.quote.bidPrice).toBe(102.0)
      expect(aapl!.quote.askPrice).toBe(102.04)
      expect(aapl!.quote.bidSize).toBe(400)
      expect(aapl!.quote.askSize).toBe(100)
      expect(aapl!.quote.sizeImbalance).toBeCloseTo(0.6, 12)
      expect(aapl!.quote.availableAtMs).toBe(data.at - 400)

      // 10s causal trade flow window: baseline AAPL trade (102.00 at exact mid 102.00, size 10 -> UNCLASSIFIED_MIDPOINT)
      // + sell 40 (101.99 < 102.00, QUOTE_RULE_BELOW_MID) + uptick 25 (102.00 > 101.99, TICK_RULE_UPTICK) + buy 60 (102.02 > 102.00, QUOTE_RULE_ABOVE_MID)
      // Total = 135 shares, buy = 85, sell = 40, unclassified = 10, signed = +45 (OFI = 45/135 = +1/3)
      const aapl10s = aapl!.tradeFlowByWindowMs.find((window) => window.windowMs === 10_000)
      expect(aapl10s).toBeDefined()
      expect(aapl10s!.rawTradeDirection).toBe(RawTradeDirectionStatus.UnavailableInIexFeed)
      expect(aapl10s!.tradeCount).toBe(4)
      expect(aapl10s!.outOfOrderTradeCount).toBe(0)
      expect(aapl10s!.duplicateTradeCount).toBe(0)
      expect(aapl10s!.totalVolume).toBe(135)
      expect(aapl10s!.buyVolume).toBe(85)
      expect(aapl10s!.sellVolume).toBe(40)
      expect(aapl10s!.unclassifiedVolume).toBe(10)
      expect(aapl10s!.signedVolume).toBe(45)
      expect(aapl10s!.orderFlowImbalance).toBeCloseTo(45 / 135, 12)
      expect(aapl10s!.quoteRuleBuyCount).toBe(1)
      expect(aapl10s!.quoteRuleSellCount).toBe(1)
      expect(aapl10s!.tickRuleBuyCount).toBe(1)
      expect(aapl10s!.tickRuleSellCount).toBe(0)
      expect(aapl10s!.unclassifiedCount).toBe(1)
      // SPY 10s has baseline trade (size 10, unclassified midpoint 100.00) + sell print (size 100, 99.99 < 100.00) -> OFI = -100/110
      const spy10s = cut.benchmark.tradeFlowByWindowMs.find((window) => window.windowMs === 10_000)
      expect(spy10s!.outOfOrderTradeCount).toBe(0)
      expect(spy10s!.orderFlowImbalance).toBeCloseTo(-100 / 110, 12)
      expect(aapl10s!.residualOrderFlowImbalance).toBeCloseTo(45 / 135 - -100 / 110, 12)
      // 60s causal quoteMidChangeBps: AAPL moved 101.98 -> 102.02, SPY moved 99.98 -> 100.00
      const aapl60s = aapl!.tradeFlowByWindowMs.find((window) => window.windowMs === 60_000)
      const spy60s = cut.benchmark.tradeFlowByWindowMs.find((window) => window.windowMs === 60_000)
      expect(aapl60s!.quoteMidChangeBps).toBeCloseTo(((102.02 - 101.98) / 101.98) * 10_000, 9)
      expect(spy60s!.quoteMidChangeBps).toBeCloseTo(((100.0 - 99.98) / 99.98) * 10_000, 9)
      expect(aapl60s!.residualQuoteMidChangeBps).toBeCloseTo(
        aapl60s!.quoteMidChangeBps! - spy60s!.quoteMidChangeBps!,
        9,
      )

      // Residual 1m return equals candidate minus SPY
      expect(aapl!.returnsBps['1']).not.toBeNull()
      expect(cut.benchmark.returnsBps['1']).not.toBeNull()
      expect(aapl!.residualReturnsBps['1']).toBeCloseTo(aapl!.returnsBps['1']! - cut.benchmark.returnsBps['1']!, 12)

      // Session bucket and decision direction are populated
      expect(cut.session.sessionDate).toBe(data.snapshot.manifest.sessionDate)
      expect(cut.session.sessionBucket).toBe(CausalSessionBucket.MorningRth)
      expect(cut.decision.selectedDirection).toBe(CausalDecisionDirection.Long)

      // Receipt hash reproduces deterministically
      const { receiptHash, ...material } = result
      expect(receiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))

      // Tampering with decision checksum fails closed
      const tampered = {
        ...data.input,
        decisions: [{ ...data.input.decisions[0]!, sha256: '0'.repeat(64) }],
      }
      const failed = yield* Effect.result(runCausalEntryProjection(tampered, data.arrivals, data.capture))
      expect(Result.isFailure(failed)).toBe(true)
      if (Result.isFailure(failed)) {
        expect(failed.failure).toMatchObject({
          _tag: 'CausalEntryProjectionFailure',
          code: CausalProjectionFailureCode.DecisionEvidenceMismatch,
        })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('counts valid unique exchange-older visible prints separately from latest-price state while excluding duplicates, off-session, rejected, and post-cut deliveries', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* buildFixture({
        spyMode: 'aligned',
        frontierDelayMs: 2,
        includeCausalTradeSequence: true,
        includeOutOfOrderAndExcludedTrades: true,
      })

      // Verify the raw captured dispositions prove the exact reducer paths under test.
      const tradeRecords = data.records.filter((entry) => entry.record.topic === data.market.topics.trades)
      const rejectedRecords = tradeRecords.filter((entry) =>
        data.outOfOrderEvidence.rejectedOffsets.includes(entry.record.offset),
      )
      expect(rejectedRecords).toHaveLength(2)
      expect(rejectedRecords.every((entry) => entry.receipt.disposition === CaptureDisposition.Rejected)).toBe(true)

      const duplicateAcceptedRecords = tradeRecords.filter(
        (entry) => entry.record.offset === data.outOfOrderEvidence.duplicateAcceptedOffset,
      )
      expect(duplicateAcceptedRecords).toHaveLength(2)
      expect(duplicateAcceptedRecords[0]!.receipt.disposition).toBe(CaptureDisposition.Accepted)
      expect(duplicateAcceptedRecords[1]!.receipt.disposition).toBe(CaptureDisposition.Ignored)
      expect(duplicateAcceptedRecords[1]!.receipt.projectionSequence).toBe(
        duplicateAcceptedRecords[0]!.receipt.projectionSequence,
      )

      const crossDupAcceptedRecord = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.crossOffsetDuplicateAcceptedOffset,
      )
      expect(crossDupAcceptedRecord).toBeDefined()
      expect(crossDupAcceptedRecord!.receipt.disposition).toBe(CaptureDisposition.Accepted)

      const oooBuyRecord = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.oooBuyWire?.offset,
      )
      expect(oooBuyRecord).toBeDefined()
      expect(oooBuyRecord!.receipt.disposition).toBe(CaptureDisposition.Ignored)

      const oooSameTsDistinctIdRecord = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.oooSameTsDistinctIdWire?.offset,
      )
      expect(oooSameTsDistinctIdRecord).toBeDefined()
      expect(oooSameTsDistinctIdRecord!.receipt.disposition).toBe(CaptureDisposition.Ignored)

      const crossDupT1Record = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.crossOffsetDuplicateT1Offset,
      )
      expect(crossDupT1Record).toBeDefined()
      expect(crossDupT1Record!.receipt.disposition).toBe(CaptureDisposition.Ignored)

      const oooMidRecords = tradeRecords.filter(
        (entry) => entry.record.offset === data.outOfOrderEvidence.duplicateOooMidOffset,
      )
      expect(oooMidRecords).toHaveLength(2)
      expect(oooMidRecords[0]!.receipt.disposition).toBe(CaptureDisposition.Ignored)
      expect(oooMidRecords[1]!.receipt.disposition).toBe(CaptureDisposition.Ignored)
      expect(oooMidRecords[1]!.receipt.projectionSequence).toBe(oooMidRecords[0]!.receipt.projectionSequence)

      const crossDupOooMidRecord = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.crossOffsetDuplicateOooMidOffset,
      )
      expect(crossDupOooMidRecord).toBeDefined()
      expect(crossDupOooMidRecord!.receipt.disposition).toBe(CaptureDisposition.Ignored)

      const offSessionRecord = tradeRecords.find(
        (entry) => entry.record.offset === data.outOfOrderEvidence.offSessionOffset,
      )
      expect(offSessionRecord).toBeDefined()
      expect(offSessionRecord!.receipt.disposition).toBe(CaptureDisposition.Ignored)

      const result = yield* runCausalEntryProjection(data.input, data.arrivals, data.capture)
      expect(result.cuts).toHaveLength(1)
      const cut = result.cuts[0]!

      // Exact source/cut/frontier verification stays intact and does not advance past observedAt.
      expect(cut.decisionHash).toBe(data.decision.contentHash)
      expect(cut.snapshotHash).toBe(data.snapshot.manifest.contentHash)
      expect(cut.frontier.frontierAheadRecords).toBe(1)
      expect(cut.frontier.frontierAheadMs).toBe(2)
      expect(cut.frontier.visibleProjectionSequence).toBe(data.snapshot.manifest.streaming.sequence - 1)
      expect(cut.frontier.frontierProjectionSequence).toBe(data.snapshot.manifest.streaming.sequence)

      const aapl = cut.candidates.find((entry) => entry.symbol === 'AAPL')
      expect(aapl).toBeDefined()

      // Latest-price state remains the first-seen exchange-latest Accepted trade (102.02 @ at - 820, size 60, i=9007199254740993, x=V),
      // NOT overwritten by older prints or cross-offset duplicates.
      expect(aapl!.lastTrade?.price).toBe(102.02)
      expect(aapl!.lastTrade?.size).toBe(60)
      expect(intradayInstantNanos(aapl!.lastTrade!.eventAt)).toBe(
        intradayInstantNanos(new Date(data.at - 820).toISOString()),
      )
      expect(aapl!.lastTrade?.availableAtMs).toBe(data.at - 800)
      expect(aapl!.lastTrade?.providerTradeId).toBe('9007199254740993')
      expect(aapl!.lastTrade?.exchange).toBe('V')

      // 10s flow includes baseline (10 @ 102.00 unclassified) + T1 (40 @ 101.99 sell, i=...991)
      // + T2 (25 @ 102.00 uptick, i=...992) + T3 (60 @ 102.02 buy, i=...993)
      // + T_ooo_buy_1 (30 @ 102.01 buy against Q_early mid 102.00, i=...994)
      // + T_ooo_buy_2 (30 @ 102.01 same eventAt/price/size, distinct 64-bit i=...996)
      // + T_ooo_mid (15 @ 102.00 uptick against T1 101.99, i=...995).
      // Excludes 5 duplicates (same-offset T3, cross-offset Accepted T3, cross-offset Ignored T1,
      // same-offset T_ooo_mid, cross-offset Ignored T_ooo_mid), off-session 500-share print,
      // rejected trades, and late post-cut 25,000-share older print.
      const aapl10s = aapl!.tradeFlowByWindowMs.find((window) => window.windowMs === 10_000)
      expect(aapl10s).toBeDefined()
      expect(aapl10s!.tradeCount).toBe(7)
      expect(aapl10s!.outOfOrderTradeCount).toBe(3)
      expect(aapl10s!.duplicateTradeCount).toBe(5)
      expect(aapl10s!.totalVolume).toBe(210)
      expect(aapl10s!.buyVolume).toBe(160)
      expect(aapl10s!.sellVolume).toBe(40)
      expect(aapl10s!.unclassifiedVolume).toBe(10)
      expect(aapl10s!.signedVolume).toBe(120)
      expect(aapl10s!.orderFlowImbalance).toBeCloseTo(120 / 210, 12)
      expect(aapl10s!.totalNotionalMicros).toBe('21421400000')
      expect(aapl10s!.signedNotionalMicros).toBe('12242200000')
      expect(aapl10s!.quoteRuleBuyCount).toBe(3)
      expect(aapl10s!.quoteRuleSellCount).toBe(1)
      expect(aapl10s!.tickRuleBuyCount).toBe(2)
      expect(aapl10s!.tickRuleSellCount).toBe(0)
      expect(aapl10s!.unclassifiedCount).toBe(1)
      expect(aapl10s!.maxTradeArrivalLagMs).toBeGreaterThanOrEqual(550)

      // Window trade hashes contain the exact 7 unique valid AAPL pre-cut trade deliveries in worker arrival order.
      const excludedDuplicateOffsets = new Set([
        data.outOfOrderEvidence.crossOffsetDuplicateAcceptedOffset,
        data.outOfOrderEvidence.crossOffsetDuplicateT1Offset,
        data.outOfOrderEvidence.crossOffsetDuplicateOooMidOffset,
        data.outOfOrderEvidence.offSessionOffset,
      ])
      const validPreCutAaplHashes = tradeRecords
        .filter((entry) => {
          if (entry.availableAtMs > data.at || entry.availableAtMs <= data.at - 10_000) return false
          if (entry.receipt.disposition === CaptureDisposition.Rejected) return false
          if (excludedDuplicateOffsets.has(entry.record.offset)) return false
          const payload = JSON.parse(entry.record.value) as { symbol?: string }
          return payload.symbol === 'AAPL'
        })
        .reduce<string[]>((acc, entry) => {
          const hash = entry.receipt.rawValueSha256
          if (hash !== null && !acc.includes(hash)) acc.push(hash)
          return acc
        }, [])
      expect(validPreCutAaplHashes).toHaveLength(7)
      expect(aapl10s!.windowTradeHashesDigest).toBe(Result.getOrThrow(canonicalHashV1Result(validPreCutAaplHashes)))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('explicitly emits MISSING_BENCHMARK when SPY arrives after the cut (same millisecond or frontier-ahead) or is stale, without dropping candidate quotes/flow', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      for (const [spyMode, frontierDelayMs, expectedReason, expectedQuoteStatus] of [
        ['same-ms-post-cut', 0, BenchmarkMissingReason.QuoteMissing, CausalQuoteStatus.Missing],
        ['late-after-cut', 2, BenchmarkMissingReason.QuoteMissing, CausalQuoteStatus.Missing],
        ['stale', 0, BenchmarkMissingReason.QuoteStale, CausalQuoteStatus.Stale],
      ] as const) {
        const data = yield* buildFixture({
          spyMode,
          frontierDelayMs,
          includeCausalTradeSequence: true,
        })
        const result = yield* runCausalEntryProjection(data.input, data.arrivals, data.capture)
        expect(result.benchmark.alignedCuts).toBe(0)
        expect(result.benchmark.missingBenchmarkCuts).toBe(1)
        expect(result.benchmark.missingReasonCounts[expectedReason]).toBe(1)

        const cut = result.cuts[0]!
        expect(cut.benchmark.status).toBe(BenchmarkAlignmentStatus.MissingBenchmark)
        expect(cut.benchmark.missingReasons).toContain(expectedReason)
        expect(cut.benchmark.comparatorSnapshotHash).toBeNull()
        expect(cut.benchmark.momentumSymbol).toBeNull()
        expect(cut.benchmark.quote.status).toBe(expectedQuoteStatus)

        // Candidate data stays verified and intact, with all SPY-residualized fields explicitly null
        const aapl = cut.candidates.find((entry) => entry.symbol === 'AAPL')
        expect(aapl).toBeDefined()
        expect(aapl!.quote.status).toBe(CausalQuoteStatus.Available)
        expect(aapl!.quote.bidPrice).toBe(102.0)
        expect(aapl!.residualReturnsBps).toEqual({ '1': null, '5': null, '15': null, '30': null })
        const aapl10s = aapl!.tradeFlowByWindowMs.find((window) => window.windowMs === 10_000)
        expect(aapl10s!.tradeCount).toBe(4)
        expect(aapl10s!.signedVolume).toBe(45)
        expect(aapl10s!.residualQuoteMidChangeBps).toBeNull()
        expect(aapl10s!.residualOrderFlowImbalance).toBeNull()
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('explicitly classifies and fails closed on missing delivery chronology for REST, archive-reconstruction, and captured-kafka sources', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* buildFixture({ spyMode: 'aligned' })
      const basePositions = data.source.positions.map((pos) => ({
        ...pos,
        endOffsetExclusive: String(BigInt(pos.startOffset) + 1n),
      }))
      const nonOriginalCases = [
        {
          name: 'alpaca-rest',
          manifest: {
            ...data.source,
            transport: 'alpaca-rest' as const,
            positions: basePositions,
            deliveryModel: {
              schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
              description: 'Alpaca REST historical reconstruction',
              tieBreak: 'availability-topic-partition-offset' as const,
            },
          },
          receipt: {
            schemaVersion: alpacaRestReplayReceiptVersion,
            recordedAt: new Date(data.source.coverageEndMs + 1).toISOString(),
            origin: data.source.origin,
            datasetId: '1'.repeat(64),
            acquiredSymbols: [...data.market.symbols].sort(),
            unacquiredSymbols: [],
            rawChunkHashes: ['2'.repeat(64)],
            featureReceiptHash: '3'.repeat(64),
            sourceDataSha256: data.source.dataSha256,
            normalization: alpacaRestArrivalNormalization,
            coordinates: 'virtual-topic-partition-zero-offset-order' as const,
            originalStreamAvailability: 'NOT_OBSERVED' as const,
            coverageStartMs: data.source.coverageStartMs,
            coverageEndMs: data.source.coverageEndMs,
            marketSources: data.source.marketSources,
            positions: basePositions,
          },
          expectedReasons: [
            MissingDeliveryChronologyReason.TransportNotOriginalCapture,
            MissingDeliveryChronologyReason.ReceiptNotOriginalCapture,
            MissingDeliveryChronologyReason.OriginalStreamAvailabilityNotObserved,
            MissingDeliveryChronologyReason.DeliveryModelNotOriginalCapture,
            MissingDeliveryChronologyReason.NativeVisiblePartitionsMissing,
          ],
        },
        {
          name: 'archive-reconstruction',
          manifest: {
            ...data.source,
            transport: 'archive-reconstruction' as const,
            positions: basePositions,
            deliveryModel: {
              schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
              description: 'ClickHouse archive reconstruction',
              tieBreak: 'availability-topic-partition-offset' as const,
            },
          },
          receipt: {
            schemaVersion: 'bayn.archive-reconstruction-receipt.v2' as const,
            recordedAt: new Date(data.source.coverageEndMs + 1).toISOString(),
            origin: data.source.origin,
            queryHashes: ['4'.repeat(64)],
            archiveResponseHashes: ['5'.repeat(64)],
            sourceDataSha256: data.source.dataSha256,
            normalization: 'bayn.archive-envelope-reconstruction.v1' as const,
            originalStreamAvailability: 'NOT_OBSERVED' as const,
            completeness: 'RETAINED_ROWS_ONLY' as const,
            emptyPartitions: 'NO_RETAINED_RECORDS_NOT_PROOF_OF_EMPTY_LOG' as const,
            coverageStartMs: data.source.coverageStartMs,
            coverageEndMs: data.source.coverageEndMs,
            marketSources: data.source.marketSources,
            positions: basePositions,
          },
          expectedReasons: [
            MissingDeliveryChronologyReason.TransportNotOriginalCapture,
            MissingDeliveryChronologyReason.ReceiptNotOriginalCapture,
            MissingDeliveryChronologyReason.OriginalStreamAvailabilityNotObserved,
            MissingDeliveryChronologyReason.DeliveryModelNotOriginalCapture,
            MissingDeliveryChronologyReason.NativeVisiblePartitionsMissing,
          ],
        },
        {
          name: 'captured-kafka',
          manifest: {
            ...data.source,
            transport: 'captured-kafka' as const,
            positions: basePositions,
            deliveryModel: {
              schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
              description: 'Independent Kafka capture without worker arrival sequence',
              tieBreak: 'availability-topic-partition-offset' as const,
            },
          },
          receipt: {
            schemaVersion: 'bayn.replay-source-capture.v2' as const,
            capturedAt: new Date(data.source.coverageEndMs + 1).toISOString(),
            origin: data.source.origin,
            coverageStartMs: data.source.coverageStartMs,
            coverageEndMs: data.source.coverageEndMs,
            marketSources: data.source.marketSources,
            positions: basePositions,
          },
          expectedReasons: [
            MissingDeliveryChronologyReason.TransportNotOriginalCapture,
            MissingDeliveryChronologyReason.ReceiptNotOriginalCapture,
            MissingDeliveryChronologyReason.DeliveryModelNotOriginalCapture,
            MissingDeliveryChronologyReason.NativeVisiblePartitionsMissing,
          ],
        },
      ] as const

      for (const testCase of nonOriginalCases) {
        const { nativeVisiblePartitions: _omitted, ...manifestWithoutNative } = testCase.manifest
        const receiptText = JSON.stringify(testCase.receipt)
        const validatedReceipt = Result.getOrThrow(validateBacktestSourceReceipt(receiptText, sha256(receiptText)))
        const assessment = assessCausalDeliveryChronology(manifestWithoutNative, validatedReceipt)
        expect(assessment.status).toBe(CausalDeliveryChronologyStatus.MissingDeliveryChronology)
        if (assessment.status === CausalDeliveryChronologyStatus.MissingDeliveryChronology) {
          expect(assessment.reasons).toEqual(testCase.expectedReasons)
        }

        const rejected = yield* Effect.result(
          runCausalEntryProjection({ ...data.input, source: manifestWithoutNative }, data.arrivals, validatedReceipt),
        )
        expect(Result.isFailure(rejected)).toBe(true)
        if (Result.isFailure(rejected)) {
          expect(rejected.failure).toMatchObject({
            _tag: 'CausalEntryProjectionFailure',
            code: CausalProjectionFailureCode.MissingDeliveryChronology,
          })
          expect(rejected.failure.deliveryChronology?.status).toBe(
            CausalDeliveryChronologyStatus.MissingDeliveryChronology,
          )
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('multi-cut replay keeps late SPY excluded from cut 1 and streams it causally into cut 2', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const base = nativeJevFixture()
      const market = base.cut.projection.sources.get(base.query.universeId)
      if (market === undefined) return yield* Effect.die('Missing synthetic equity source')
      const at1 = Date.parse(base.snapshot.manifest.observedAt)
      const at2 = at1 + 1_000
      const aaplBaseTrade = base.snapshot.trades.find((entry) => entry.symbol === 'AAPL')
      const spyBaseQuote = base.snapshot.latestQuotes['SPY']
      if (aaplBaseTrade === undefined || spyBaseQuote === undefined)
        return yield* Effect.die('Missing synthetic AAPL trade or SPY quote')

      const sortByCoordinate = <
        T extends { readonly topic: string; readonly partition: number; readonly offset: string },
      >(
        items: readonly T[],
      ) =>
        [...items].sort(
          (a, b) =>
            a.topic.localeCompare(b.topic) || a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)),
        )
      const rawBars = sortByCoordinate(
        historicalRawArrivals({ bars: base.snapshot.bars, quotes: [], trades: [] }, at1).map(({ record }) => ({
          ...record,
          timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
        })),
      )
      const rawQuotesWithoutSpy = sortByCoordinate(
        historicalRawArrivals(
          { bars: [], quotes: base.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY'), trades: [] },
          at1,
        ).map(({ record }) => ({
          ...record,
          timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
        })),
      )
      const rawTrades = sortByCoordinate(
        historicalRawArrivals({ bars: [], quotes: [], trades: base.snapshot.trades }, at1).map(({ record }) => ({
          ...record,
          timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
        })),
      )
      const rawFeatures = sortByCoordinate(
        [...base.cut.projection.features.values()].flat().map((feature) => ({
          topic: feature.topic,
          partition: feature.partition,
          offset: feature.offset,
          value: JSON.stringify(feature.value),
          timestampMs: feature.value.computedAtMs,
        })),
      )
      const plannedCut1 = [
        ...rawBars.map((wire) => ({ ...wire, availableAtMs: at1 - 2_000 })),
        ...rawQuotesWithoutSpy.map((wire) => ({ ...wire, availableAtMs: at1 - 1_000 })),
        ...rawTrades.map((wire) => ({ ...wire, availableAtMs: at1 - 1_000 })),
        ...rawFeatures.map((wire) => ({ ...wire, availableAtMs: at1 })),
      ]
      const bootstrap = {
        ...base.cut.bootstrap,
        partitions: base.cut.bootstrap.partitions.map((partition) => {
          const first = plannedCut1.find(
            (record) => record.topic === partition.topic && record.partition === partition.partition,
          )
          const startOffset = first?.offset ?? partition.startOffset
          return { ...partition, startOffset, endOffset: startOffset }
        }),
      }
      const epoch = {
        ...nativeArrivalEpochFixture,
        bootstrap,
        sources: [market] as const,
        captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, [market])),
      }
      let projection = emptyStreamingProjection(bootstrap.epoch)
      const records: ReturnType<typeof nativeArrival>[] = []
      const pushWire = (
        wire: {
          readonly topic: string
          readonly partition: number
          readonly offset: string
          readonly value: string
          readonly timestampMs: number
        },
        availableAtMs: number,
      ) => {
        const prior = projection
        projection = incorporateMarketRecord(projection, wire, market, availableAtMs)
        const rawValue = Buffer.from(wire.value)
        records.push(
          nativeArrival(epoch, {
            record: {
              ...wire,
              leaderEpoch: 0,
              rawValue,
              rawValueSha256: sha256(rawValue),
              rawByteLength: rawValue.length,
            },
            availableAtMs,
            consumerSequence: records.length + 1,
            projectionSequence: projection.sequence,
            disposition: kafkaCaptureDisposition(prior, projection),
            assignmentInvalidated: false,
          }),
        )
      }
      const nextOffset = (topic: string, partition: number) =>
        String(BigInt(projection.offsets.get(`${topic}:${partition}`) ?? '-1') + 1n)
      for (const wire of plannedCut1) pushWire(wire, wire.availableAtMs)

      // SPY arrives 2ms AFTER cut 1's observedAt (even though eventAt precedes cut 1) — inside cut 1's worker frontier
      const [lateSpyWrapped] = historicalRawArrivals(
        {
          bars: [],
          trades: [],
          quotes: [
            {
              ...spyBaseQuote,
              eventAt: new Date(at1 - 50).toISOString(),
              ingestedAt: new Date(at1 - 10).toISOString(),
            },
          ],
        },
        at1 + 2,
      )
      if (lateSpyWrapped === undefined) return yield* Effect.die('Failed to encode late SPY quote')
      pushWire(
        {
          ...lateSpyWrapped.record,
          offset: nextOffset(lateSpyWrapped.record.topic, lateSpyWrapped.record.partition),
          timestampMs: at1 - 10,
        },
        at1 + 2,
      )
      const positionsCut1 = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
        const last = projection.offsets.get(`${topic}:${partition}`)
        return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
      })
      const snapshotCut1 = Result.getOrThrow(
        constructStreamingSnapshot(
          { projection, positions: positionsCut1, bootstrap },
          { ...base.query, symbols: base.query.candidateSymbols ?? [] },
        ),
      )
      const obsCut1 = Result.getOrThrow(
        makeJevObservation({
          cycleId: base.observation.payload.cycleId,
          authorityGenerationHash: base.observation.payload.authorityGenerationHash,
          protocol: base.protocol,
          portfolio: base.portfolio,
          snapshot: snapshotCut1,
        }),
      )
      const nativeCut1 = { ...base, snapshot: snapshotCut1, observation: obsCut1 }
      const decisionCut1 = yield* matchedCommittedDecisionFixture(nativeCut1, nativeJevDecisionEvidence(nativeCut1))

      // Between cut 1 and cut 2, an aggressive AAPL buy trade prints above mid (102.01 > 102.00) at at1 + 500ms
      const [buyTradeWrapped] = historicalRawArrivals(
        {
          bars: [],
          quotes: [],
          trades: [
            {
              ...aaplBaseTrade,
              eventAt: new Date(at1 + 450).toISOString(),
              ingestedAt: new Date(at1 + 480).toISOString(),
              price: 102.01,
              size: 75,
            },
          ],
        },
        at1 + 500,
      )
      if (buyTradeWrapped === undefined) return yield* Effect.die('Failed to encode cut 2 AAPL trade')
      pushWire(
        {
          ...buyTradeWrapped.record,
          offset: nextOffset(buyTradeWrapped.record.topic, buyTradeWrapped.record.partition),
          timestampMs: at1 + 480,
        },
        at1 + 500,
      )
      const positionsCut2 = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
        const last = projection.offsets.get(`${topic}:${partition}`)
        return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
      })
      const observedAt2 = new Date(at2).toISOString()
      const snapshotCut2 = Result.getOrThrow(
        constructStreamingSnapshot(
          { projection, positions: positionsCut2, bootstrap },
          { ...base.query, observedAt: observedAt2, symbols: base.query.candidateSymbols ?? [] },
        ),
      )
      const cut2CycleId = makeInitialCycle(base.draft, observedAt2).identity.cycleId
      const obsCut2 = Result.getOrThrow(
        makeJevObservation({
          cycleId: cut2CycleId,
          authorityGenerationHash: base.observation.payload.authorityGenerationHash,
          protocol: base.protocol,
          portfolio: base.portfolio,
          snapshot: snapshotCut2,
        }),
      )
      const nativeCut2 = {
        ...base,
        snapshot: snapshotCut2,
        observation: obsCut2,
      }
      const decisionCut2 = yield* matchedCommittedDecisionFixture(nativeCut2, nativeJevDecisionEvidence(nativeCut2))

      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = `${root}/capture`
      const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
      const exported = yield* exportNativeArrivalPrefix({
        epoch,
        outputPath,
        throughOrdinal: 0,
        chunks: Stream.make(chunk),
      })
      const source = Result.getOrThrow(
        validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${outputPath}/source.json`))),
      )
      const capture = Result.getOrThrow(
        validateBacktestSourceReceipt(
          yield* fs.readFileString(`${outputPath}/source-receipt.json`),
          exported.sourceReceiptSha256,
        ),
      )
      const d1Text = JSON.stringify(decisionCut1)
      const d2Text = JSON.stringify(decisionCut2)
      const d1Path = `${root}/decision-1.json`
      const d2Path = `${root}/decision-2.json`
      yield* fs.writeFileString(d1Path, d1Text)
      yield* fs.writeFileString(d2Path, d2Text)

      const report = yield* runCausalEntryProjection(
        {
          schemaVersion: 'bayn.jev-causal-entry-projection-input.v1',
          replayRevision: 'a'.repeat(40),
          source,
          tradeFlowWindowsMs: [10_000],
          decisions: [
            { path: d1Path, sha256: sha256(d1Text) },
            { path: d2Path, sha256: sha256(d2Text) },
          ],
        },
        `${outputPath}/arrivals.ndjson.gz`,
        capture,
      )
      expect(report.benchmark).toEqual({
        symbol: 'SPY',
        alignedCuts: 1,
        missingBenchmarkCuts: 1,
        missingReasonCounts: { [BenchmarkMissingReason.QuoteMissing]: 1 },
      })
      expect(report.cuts).toHaveLength(2)
      const [cut1, cut2] = report.cuts
      expect(cut1!.benchmark.status).toBe(BenchmarkAlignmentStatus.MissingBenchmark)
      expect(cut1!.frontier.frontierAheadRecords).toBe(1)
      expect(cut1!.candidates.find((c) => c.symbol === 'AAPL')!.tradeFlowByWindowMs[0]!.tradeCount).toBe(1)

      expect(cut2!.benchmark.status).toBe(BenchmarkAlignmentStatus.Aligned)
      expect(cut2!.frontier.frontierAheadRecords).toBe(0)
      expect(cut2!.benchmark.quote.availableAtMs).toBe(at1 + 2)
      const cut2AaplFlow = cut2!.candidates.find((c) => c.symbol === 'AAPL')!.tradeFlowByWindowMs[0]!
      expect(cut2AaplFlow.tradeCount).toBe(2)
      expect(cut2AaplFlow.buyVolume).toBe(75)
      expect(cut2AaplFlow.quoteRuleBuyCount).toBe(1)
      expect(cut2AaplFlow.signedVolume).toBe(75)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('causal-entry-projection CLI supports --help and rejects invalid arguments fail-closed', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* runCausalEntryProjectionCommand(['--help'])
      const invalid = yield* Effect.result(runCausalEntryProjectionCommand(['--input']))
      expect(Result.isFailure(invalid)).toBe(true)
      if (Result.isFailure(invalid)) {
        expect(invalid.failure).toMatchObject({
          _tag: 'CausalEntryProjectionFailure',
          code: CausalProjectionFailureCode.InvalidInput,
        })
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
