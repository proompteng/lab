import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  resolveBaynFeatureFlagsOverride,
} from '../../feature-flags/catalog'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import { evaluateXenonPlanWithFullBasket } from '../../jev/xenon-signals'
import { streamingFixtureRequest } from '../../testing/streaming-market-fixture'
import { F3_VALUE_PAIR_SPEC, computeObservedF3OpeningScores, selectObservedF3ValuePair } from './f3-value-pair'
import type { XenonObservedQuote } from './observed-ranking'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from './policy'
import { XenonIntradayCorePlanner, type XenonSymbolMeta } from './signals'

const clusterFor = (symbol: string): XenonSymbolMeta['cluster'] => {
  if (symbol === 'IWM' || symbol === 'QQQ' || symbol === 'SMH') return 'BROAD_INDEX'
  if (
    symbol === 'AMD' ||
    symbol === 'AVGO' ||
    symbol === 'COHR' ||
    symbol === 'INTC' ||
    symbol === 'MRVL' ||
    symbol === 'MU' ||
    symbol === 'NVDA'
  ) {
    return 'SEMICONDUCTORS'
  }
  return 'MEGACAP_TECH'
}

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return { symbol, cluster: clusterFor(symbol), baseHalfSpreadBps, tobUsd }
})

const idxOf = (sym: string): number => v52CandidateSymbols.indexOf(sym as (typeof v52CandidateSymbols)[number])

const makeQuote = (
  midPrice: number,
  spreadBps: number,
  bidNotionalUsd = 60_000,
  askNotionalUsd = 60_000,
): XenonObservedQuote => {
  const half = midPrice * (spreadBps / 20_000)
  const bidPrice = midPrice - half
  const askPrice = midPrice + half
  const trueMid = 0.5 * (bidPrice + askPrice)
  return {
    bidPrice,
    askPrice,
    midPrice: trueMid,
    spreadBps: ((askPrice - bidPrice) / trueMid) * 10_000,
    bidNotionalUsd,
    askNotionalUsd,
  }
}

const makePlanner = (prevClose: readonly (number | null)[] | null, atrBps = 200) => {
  const planner = new XenonIntradayCorePlanner(defaultXenonIntradayCorePolicy)
  const ranges = symbols.map(() => atrBps)
  const closes = symbols.map((_, i) => prevClose?.[i] ?? 100)
  const volumes = symbols.map(() => 10_000_000)
  planner.importHistory({
    histCloses: Array.from({ length: 10 }, () => [...closes]),
    histRanges: Array.from({ length: 10 }, () => [...ranges]),
    histDvols: Array.from({ length: 10 }, () => volumes.map((v, i) => v * (closes[i] ?? 100))),
    lastSymbols: [...v52CandidateSymbols],
  })
  planner.onSessionStart({
    date: '2026-10-15',
    equityUsd: 92_905.77,
    totalMinutes: 390,
    flattenBeforeCloseMinutes: 5,
    symbols,
    hasPrevDay: prevClose !== null,
    prevDay: prevClose === null ? null : { close: prevClose, rangeBps: ranges },
  })
  return planner
}

describe('f3-value-pair pure pre-registered interface', () => {
  test('F3_VALUE_PAIR_SPEC freezes exact pre-registered parameters', () => {
    expect(F3_VALUE_PAIR_SPEC).toEqual({
      benchmark: 'prev_close',
      commonShock: 'cross_sectional_median',
      riskNormalization: 'atr10_bps_floor_50',
      sign: -1,
      direction: 'REVERSAL',
      minValidNonEtfSymbols: 4,
    })
  })

  test('is invariant to uniform common market shock and uses REVERSAL sign', () => {
    const prevClose = symbols.map(() => 100)
    const atr = symbols.map((s) => (s.symbol === 'AAPL' ? 120 : s.symbol === 'TSLA' ? 300 : 200))
    const okOpen = symbols.map(() => true)

    const baseCm = symbols.map((s) => {
      if (s.symbol === 'COHR') return 99.0 // -100bp -> positive score (LONG)
      if (s.symbol === 'AMD') return 101.0 // +100bp -> negative score (SHORT)
      return 100.0
    })
    const shockedCm = baseCm.map((px) => px + 1.5) // uniform +150bp additive shock to displacement from prevClose=100

    const base = computeObservedF3OpeningScores({ symbols, prevClose, cm: baseCm, okOpen, atr })
    const shocked = computeObservedF3OpeningScores({ symbols, prevClose, cm: shockedCm, okOpen, atr })

    expect(base.mktDispBps).toBeCloseTo(0, 6)
    expect(shocked.mktDispBps).toBeCloseTo(150, 6)
    expect(base.scores[idxOf('COHR')]!).toBeGreaterThan(0)
    expect(base.scores[idxOf('AMD')]!).toBeLessThan(0)
    expect(shocked.scores[idxOf('COHR')]!).toBeCloseTo(base.scores[idxOf('COHR')]!, 6)
    expect(shocked.scores[idxOf('AMD')]!).toBeCloseTo(base.scores[idxOf('AMD')]!, 6)
    expect(Number.isNaN(base.scores[idxOf('QQQ')]!)).toBe(true)
    expect(Number.isNaN(base.scores[idxOf('IWM')]!)).toBe(true)
    expect(Number.isNaN(base.scores[idxOf('SMH')]!)).toBe(true)
  })

  test('normalizes displacement by ATR10 (equal raw bps picks lower-ATR name)', () => {
    const prevClose = symbols.map(() => 100)
    const atr = symbols.map((s) => {
      if (s.symbol === 'AAPL') return 100 // -80bp / 100 = -0.80 -> score +0.80
      if (s.symbol === 'TSLA') return 250 // -80bp / 250 = -0.32 -> score +0.32
      if (s.symbol === 'NVDA') return 100 // +80bp / 100 = +0.80 -> score -0.80
      if (s.symbol === 'AMD') return 250 // +80bp / 250 = +0.32 -> score -0.32
      return 200
    })
    const cm = symbols.map((s) => {
      if (s.symbol === 'AAPL' || s.symbol === 'TSLA') return 99.2
      if (s.symbol === 'NVDA' || s.symbol === 'AMD') return 100.8
      return 100
    })
    const okOpen = symbols.map(() => true)
    const { scores } = computeObservedF3OpeningScores({ symbols, prevClose, cm, okOpen, atr })
    expect(scores[idxOf('AAPL')]!).toBeGreaterThan(scores[idxOf('TSLA')]!)
    expect(scores[idxOf('NVDA')]!).toBeLessThan(scores[idxOf('AMD')]!)
  })

  test('fails closed on missing prevClose or fewer than 4 valid non-ETF symbols', () => {
    const cm = symbols.map(() => 100)
    const okOpen = symbols.map(() => true)
    const atr = symbols.map(() => 200)

    const missingPrev = computeObservedF3OpeningScores({ symbols, prevClose: null, cm, okOpen, atr })
    expect(missingPrev.mktDispBps).toBeNull()
    expect(missingPrev.scores.every((v) => Number.isNaN(v))).toBe(true)

    const fewOk = symbols.map((s) => s.symbol === 'AAPL' || s.symbol === 'MSFT' || s.symbol === 'NVDA')
    const fewRes = computeObservedF3OpeningScores({ symbols, prevClose: cm, cm, okOpen: fewOk, atr })
    expect(fewRes.mktDispBps).toBeNull()
    expect(fewRes.scores.every((v) => Number.isNaN(v))).toBe(true)
  })

  test('selectObservedF3ValuePair enforces opposite sides of zero and preserves pinned fills', () => {
    const scores = [0.8, 0.2, -0.1, -0.9]
    expect(
      selectObservedF3ValuePair({
        scores,
        pinnedLongs: [],
        pinnedShorts: [],
        longElig: [0, 1],
        shortElig: [2, 3],
      }),
    ).toEqual({ longs: [0], shorts: [3] })

    // All unpinned eligible shorts have positive scores -> fail closed (no same-side pair).
    expect(
      selectObservedF3ValuePair({
        scores,
        pinnedLongs: [],
        pinnedShorts: [],
        longElig: [0],
        shortElig: [1],
      }),
    ).toEqual({ longs: [], shorts: [] })

    // Pinned leg is retained and paired with best opposite-side candidate.
    expect(
      selectObservedF3ValuePair({
        scores,
        pinnedLongs: [1],
        pinnedShorts: [],
        longElig: [0, 1],
        shortElig: [2, 3],
      }),
    ).toEqual({ longs: [1], shorts: [3] })

    // Multiple pinned legs on one side fail closed.
    expect(
      selectObservedF3ValuePair({
        scores,
        pinnedLongs: [0, 1],
        pinnedShorts: [],
        longElig: [0, 1],
        shortElig: [2, 3],
      }),
    ).toEqual({ longs: [], shorts: [] })
  })
})

describe('XenonIntradayCorePlanner observed F3 value-pair integration', () => {
  test('selects 1L+1S reversal pair on observed opening quotes and keeps legacy 2L+2S untouched', () => {
    const prevClose = symbols.map(() => 100)
    const o0 = symbols.map(() => 100)
    const cm = symbols.map((s) => {
      if (s.symbol === 'COHR') return 101.0 // +100bp -> SHORT (reversal)
      if (s.symbol === 'AAPL') return 100.7
      if (s.symbol === 'TSLA') return 99.0 // -100bp -> LONG (reversal)
      if (s.symbol === 'AMD') return 99.3
      return 100.0
    })
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = symbols.map((s) => makeQuote(cm[idxOf(s.symbol)] ?? 100, 1.5, 60_000, 60_000))

    // Observed path: 1L+1S REVERSAL (LONG TSLA, SHORT COHR)
    const obsPlanner = makePlanner(prevClose)
    obsPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: cm, val0: val })
    const obsOrders = obsPlanner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0: cm,
      cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
    })
    expect(obsOrders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:TSLA',
      'F3_W1A_S:COHR',
    ])

    // Legacy non-observed path: unchanged 2L+2S continuation
    const legacyPlanner = makePlanner(prevClose)
    legacyPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: cm, val0: val })
    const legacyOrders = legacyPlanner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0: cm,
      cm,
      vm,
      val0: val,
      valM: val,
    })
    expect(legacyOrders.filter((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_L')).toHaveLength(2)
    expect(legacyOrders.filter((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_S')).toHaveLength(2)
    expect(legacyOrders.some((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_L' && o.symbol === 'AAPL')).toBe(true)
    expect(legacyOrders.some((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_S' && o.symbol === 'TSLA')).toBe(true)
  })

  test('fails closed with zero orders when prevClose is missing under observed opening quotes', () => {
    const o0 = symbols.map(() => 100)
    const cm = symbols.map((s) => (s.symbol === 'AAPL' ? 101 : s.symbol === 'TSLA' ? 99 : 100))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = symbols.map((s) => makeQuote(cm[idxOf(s.symbol)] ?? 100, 1.5, 60_000, 60_000))

    const planner = makePlanner(null)
    planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: cm, val0: val })
    const orders = planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0: cm,
      cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
    })
    expect(orders).toEqual([])
  })

  test('emits no dangling leg when short side is unborrowable or illiquid', () => {
    const prevClose = symbols.map(() => 100)
    const o0 = symbols.map(() => 100)
    const cm = symbols.map((s) => (s.symbol === 'COHR' ? 101 : s.symbol === 'TSLA' ? 99 : 100))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = symbols.map((s) => makeQuote(cm[idxOf(s.symbol)] ?? 100, 1.5, 60_000, 60_000))

    const planner = makePlanner(prevClose)
    planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: cm, val0: val })
    const orders = planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0: cm,
      cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
      eligibleCandidate: (_sym, side) => side !== 'SHORT',
    })
    expect(orders).toEqual([])
  })

  test('keeps exact two existing feature flags', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG.map((e) => e.flagKey)).toEqual([
      BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
      BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
    ])
  })

  test('evaluateXenonPlanWithFullBasket propagates signed value-pair scores on V60 observedRanking', () => {
    const { calendar, sessionDate } = streamingFixtureRequest()
    const openAt = '2026-09-04T13:30:00.000Z'
    const openMs = Date.parse(openAt)
    const bars = v52CandidateSymbols.flatMap((symbol) => {
      const close = symbol === 'COHR' ? 101.0 : symbol === 'TSLA' ? 99.0 : 100.0
      return [0, 1].map((m) => ({
        symbol,
        eventAt: new Date(openMs + m * 60_000).toISOString(),
        open: 100,
        high: Math.max(100, close),
        low: Math.min(100, close),
        close,
        volume: 50_000,
        final: true,
        marketSession: 'regular' as const,
      }))
    })
    const latestQuotes = Object.fromEntries(
      v52CandidateSymbols.map((symbol) => {
        const px = symbol === 'COHR' ? 101.0 : symbol === 'TSLA' ? 99.0 : 100.0
        return [
          symbol,
          {
            symbol,
            bidPrice: px - 0.01,
            askPrice: px + 0.01,
            bidSize: 1_000,
            askSize: 1_000,
            eventAt: '2026-09-04T13:31:59.000Z',
          },
        ]
      }),
    )
    const priorDates = [
      '2026-08-21',
      '2026-08-24',
      '2026-08-25',
      '2026-08-26',
      '2026-08-27',
      '2026-08-28',
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
    ] as const
    const xenonHistory = priorDates.map((d) => ({
      sessionDate: d,
      symbols: Object.fromEntries(
        v52CandidateSymbols.map((sym) => [sym, { close: 100, rangeBps: 200, volume: 10_000_000 }]),
      ),
    }))
    const observation = {
      protocol: candidateJevProtocolV60Document,
      snapshot: {
        manifest: {
          calendar,
          sessionDate,
          rangeStartAt: openAt,
          rangeEndAt: '2026-09-04T13:32:00.000Z',
          observedAt: '2026-09-04T13:32:00.000Z',
        },
        bars,
        latestQuotes,
      },
      portfolio: {
        brokerState: {
          account: { equityMicros: '92905770000' },
          positions: [],
        },
      },
      xenonHistory,
    }
    const res = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(observation, {
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }),
      }),
    )
    expect(res.featureContexts.map((c) => `${c.order.tag}:${c.order.symbol}`)).toEqual([
      'F3_W1A_L:TSLA',
      'F3_W1A_S:COHR',
    ])
    const longCtx = res.featureContexts.find((c) => c.order.tag === 'F3_W1A_L')!
    const shortCtx = res.featureContexts.find((c) => c.order.tag === 'F3_W1A_S')!
    expect(longCtx.rawSignalValue).toBeCloseTo(0.5, 6)
    expect(shortCtx.rawSignalValue).toBeCloseTo(-0.5, 6)
    expect(longCtx.bar0Sc).toBeCloseTo(0.5, 6)
    expect(shortCtx.bar0Sc).toBeCloseTo(-0.5, 6)
  })
})
