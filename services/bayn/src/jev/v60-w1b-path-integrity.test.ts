import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'

import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { quantityScale } from '../quantity'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { OBSERVED_P2_RANKING_CONFIG, type XenonObservedQuote } from '../strategy/xenon-intraday-core/observed-ranking'
import { XenonIntradayCorePlanner } from '../strategy/xenon-intraday-core/signals'
import { JevCandidatePlanStatus } from './batch'
import { entryCapacity } from './entry-capacity'
import { makeJevObservation, ownJevObservation } from './observation'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { loadNativeEntryObservation } from './runtime'
import {
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
  type JevTradingSignalOptions,
} from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { bucketXenonSignalStrength, lintV59XenonJevRequest, mapXenonTagToSemantics } from './v59-xenon-jev-questions'
import { matchesObservedXenonEvidence } from './v60-xenon-evidence'
import { resolveV59XenonAdmissionMode, selectFundedXenonBasket } from './xenon-basket'
import {
  makeObservedEntryFixture,
  prepareObservedBatchRequests,
  xenonTestSession,
  type ObservedEntryFixtureOptions,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrdersWithFeatures, xenonOrders } from './xenon-signals'

const { calendar, sessionDate, openAt, openMs, at } = xenonTestSession

const PINNED_V59_EQUITY_POLICY_HASH = '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89'
const PINNED_V60_EQUITY_POLICY_HASH = '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab'

const makeFlatHistory = (symbols: readonly string[] = v52CandidateSymbols) =>
  v59SessionFixture(symbols, 'paper-account-1', at(30, 1_000), openMs, true, false).xenonHistory

const makeQuote = (
  symbol: string,
  midPrice: number,
  spreadBps = 2,
  bidSize = 600,
  askSize = 600,
  eventAt = at(30, 500),
  ingestedAt = eventAt,
) => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    symbol,
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    bidSize,
    askSize,
    eventAt,
    ingestedAt,
  }
}

const makeObservedQuote = (
  midPrice: number,
  spreadBps = 2,
  bidNotionalUsd = 60_000,
  askNotionalUsd = 60_000,
): XenonObservedQuote => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    midPrice,
    spreadBps,
    bidNotionalUsd,
    askNotionalUsd,
  }
}

const computeSymbolEr = (o0: number, closes: readonly number[]): number => {
  let path = Math.abs(closes[0]! - o0) + 1e-6
  for (let t = 1; t < 30; t++) path += Math.abs(closes[t]! - closes[t - 1]!)
  return (closes[29]! - o0) / path
}

const buildWavyCloses = (o0: number, delta: number, amplitude: number): number[] => {
  const closes: number[] = []
  for (let t = 0; t < 30; t++) {
    const linear = o0 + (delta * (t + 1)) / 30
    const wave = t === 29 ? 0 : (t % 2 === 0 ? 1 : -1) * amplitude
    closes.push(linear + wave)
  }
  return closes
}

const buildStraightCloses = (o0: number, delta: number): number[] =>
  Array.from({ length: 30 }, (_, t) => o0 + (delta * (t + 1)) / 30)

interface MinimalBar {
  readonly symbol: string
  readonly final: boolean
  readonly eventAt: string
  readonly open: number
  readonly high?: number
  readonly low?: number
  readonly close: number
  readonly volume: number
  readonly vwap?: number | null
  readonly ingestedAt?: string
  readonly marketSession?: 'pre' | 'regular' | 'post' | 'continuous'
  readonly provider?: 'alpaca'
  readonly feed?: 'iex' | 'sip' | 'delayed_sip' | 'us'
  readonly delayClass?: 'real_time_exchange_only' | 'real_time_consolidated'
  readonly universeId?: string
  readonly universeSymbolHash?: string
}

const IEX_META = {
  provider: 'alpaca' as const,
  feed: 'iex' as const,
  delayClass: 'real_time_exchange_only' as const,
  universeId: 'xenon-w1b-test-universe',
  universeSymbolHash: 'a'.repeat(64),
}

const makeW1bObservation = (options: {
  readonly minute?: number
  readonly protocol?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly closesBySymbol?: Readonly<Record<string, readonly number[]>>
  readonly open0BySymbol?: Readonly<Record<string, number>>
  readonly omitMinutesBySymbol?: Readonly<Record<string, readonly number[]>>
  readonly overrideBar?: (symbol: string, t: number, bar: MinimalBar) => MinimalBar
  readonly withIexSource?: boolean
  readonly observedAt?: string
  readonly positions?: readonly {
    readonly symbol: string
    readonly quantityAtoms: string
    readonly marketPriceMicros: string
  }[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly quoteOverrides?: Readonly<Record<string, ReturnType<typeof makeQuote>>>
  readonly omitQuotes?: readonly string[]
}) => {
  const m = options.minute ?? 29
  const observedAt = options.observedAt ?? at(m + 1, 1_000)
  const quoteAt = at(m + 1, 500)
  const omitQuotes = new Set(options.omitQuotes ?? [])
  const bars: MinimalBar[] = []
  for (const symbol of v52CandidateSymbols) {
    const o0 = options.open0BySymbol?.[symbol] ?? 100
    const series = options.closesBySymbol?.[symbol] ?? buildStraightCloses(o0, -0.3)
    const omit = new Set(options.omitMinutesBySymbol?.[symbol] ?? [])
    for (let t = 0; t <= m; t++) {
      if (omit.has(t)) continue
      const close = series[Math.min(t, series.length - 1)]!
      const open = t === 0 ? o0 : series[Math.min(t - 1, series.length - 1)]!
      const base: MinimalBar = {
        symbol,
        final: true,
        eventAt: at(t),
        open,
        high: Math.max(open, close) + 0.05,
        low: Math.min(open, close) - 0.05,
        close,
        volume: 1_000,
        ingestedAt: at(t + 1, 50),
        marketSession: 'regular',
        ...(options.withIexSource ? IEX_META : {}),
      }
      bars.push(options.overrideBar ? options.overrideBar(symbol, t, base) : base)
    }
  }
  const latestQuotes = Object.fromEntries(
    v52CandidateSymbols
      .filter((s) => !omitQuotes.has(s))
      .map((symbol) => {
        if (options.quoteOverrides?.[symbol] !== undefined) return [symbol, options.quoteOverrides[symbol]!]
        const series = options.closesBySymbol?.[symbol] ?? buildStraightCloses(100, -0.3)
        const px = series[Math.min(m, series.length - 1)]!
        return [symbol, makeQuote(symbol, px, 2, 600, 600, quoteAt)]
      }),
  )
  return {
    protocol: options.protocol ?? candidateJevProtocolV60Document,
    ...(options.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: options.xenonFilledSymbols }),
    xenonHistory: makeFlatHistory(),
    portfolio: {
      brokerState: {
        account: { equityMicros: '93005280000' },
        positions: options.positions ?? [],
      },
    },
    snapshot: {
      manifest: {
        calendar,
        sessionDate,
        rangeStartAt: openAt,
        rangeEndAt: at(m + 1),
        observedAt,
        ...(options.withIexSource
          ? {
              feed: IEX_META.feed,
              delayClass: IEX_META.delayClass,
              universeId: IEX_META.universeId,
              universeSymbolHash: IEX_META.universeSymbolHash,
            }
          : {}),
      },
      bars,
      latestQuotes,
    },
  }
}

const makeFlatStreamingW1bFixture = (
  options: ObservedEntryFixtureOptions & {
    readonly closesBySymbol?: Readonly<Record<string, readonly number[]>>
    readonly open0BySymbol?: Readonly<Record<string, number>>
    readonly heldOpeningPositions?: readonly { readonly symbol: string; readonly side: 'LONG' | 'SHORT' }[]
    readonly omitBarMinutes?: Readonly<Record<string, readonly number[]>>
  } = {},
) => {
  const minute = options.minute ?? 29
  const filterBars: ObservedEntryFixtureOptions['filterBars'] =
    options.filterBars ??
    (options.omitBarMinutes === undefined
      ? undefined
      : (bar: Parameters<NonNullable<ObservedEntryFixtureOptions['filterBars']>>[0]) => {
          const t = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
          return !(options.omitBarMinutes?.[bar.symbol]?.includes(t) ?? false)
        })
  const base = makeObservedEntryFixture({
    ...options,
    minute,
    closeAtMinute:
      options.closeAtMinute ??
      ((symbol, t) => {
        const series = options.closesBySymbol?.[symbol]
        if (series !== undefined) return series[Math.min(t, series.length - 1)]!
        return 100 - (0.3 * (t + 1)) / 30
      }),
    transformBar:
      options.transformBar ??
      ((bar, t) => {
        const o0 = options.open0BySymbol?.[bar.symbol] ?? 100
        const series = options.closesBySymbol?.[bar.symbol]
        const close = series !== undefined ? series[Math.min(t, series.length - 1)]! : 100 - (0.3 * (t + 1)) / 30
        const open =
          t === 0 ? o0 : series !== undefined ? series[Math.min(t - 1, series.length - 1)]! : 100 - (0.3 * t) / 30
        return {
          ...bar,
          open,
          high: Math.max(open, close) + 0.05,
          low: Math.min(open, close) - 0.05,
          close,
          volume: 2_000,
          vwap: close,
        }
      }),
    ...(filterBars === undefined ? {} : { filterBars }),
  })
  const flatHistory = v59SessionFixture(
    base.query.candidateSymbols ?? v52CandidateSymbols,
    base.accountId,
    base.observedAt,
    openMs,
    options.shortAllowed ?? true,
    false,
  ).xenonHistory
  let portfolio = base.portfolio
  if (options.heldOpeningPositions !== undefined && options.heldOpeningPositions.length > 0) {
    const firstPos = options.heldOpeningPositions[0]!
    const fBase = makeObservedEntryFixture({
      minute,
      heldPosition: firstPos,
    })
    const positions = options.heldOpeningPositions.map((p) => {
      const qty = (p.side === 'LONG' ? 10n : -10n) * quantityScale
      const price = 100_000_000n
      const mv = (qty * price) / quantityScale
      return {
        ...fBase.portfolio.brokerState.positions[0]!,
        symbol: p.symbol,
        quantityAtoms: qty.toString(),
        costBasisMicros: mv.toString(),
        marketPriceMicros: price.toString(),
        marketValueMicros: mv.toString(),
      }
    })
    portfolio = {
      ...base.portfolio,
      brokerState: {
        ...base.portfolio.brokerState,
        positions,
      },
    }
  }
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: base.observation.payload.cycleId,
      authorityGenerationHash: base.observation.payload.authorityGenerationHash,
      portfolio,
      protocol: base.protocol,
      snapshot: base.snapshot,
      xenonHistory: flatHistory,
      ...(base.observation.payload.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: base.observation.payload.equityShortEligibility }),
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { ...base, portfolio, observation, owned }
}

const makeHeld = (symbol: string, side: 'LONG' | 'SHORT') => ({
  symbol,
  quantityAtoms: side === 'LONG' ? (100n * quantityScale).toString() : (-100n * quantityScale).toString(),
  marketPriceMicros: '100000000',
})

describe('V60 PAPER F3_W1B minute-29 path integrity', () => {
  test('prevents incomplete interior paths from fabricating confidence or flipping mktEr sign (both directions)', () => {
    // Adverse Dec-28-shaped case: 15 complete slightly-negative ER paths + 2 incomplete strongly-positive ER paths.
    // Forward-filling the missing interior bars flattens path length and inflates SMH/COHR ER to +1.0,
    // flipping mktEr positive (wrong SHORT ETF) instead of negative (true LONG ETF).
    const closesNeg: Record<string, number[]> = {}
    const completeNegErs: number[] = []
    for (const symbol of v52CandidateSymbols) {
      if (symbol === 'SMH' || symbol === 'COHR') {
        closesNeg[symbol] = buildStraightCloses(100, 1.5)
      } else {
        const series = buildWavyCloses(100, -0.15, 0.35)
        closesNeg[symbol] = series
        completeNegErs.push(computeSymbolEr(100, series))
      }
    }
    const expectedNegMktEr = completeNegErs.reduce((a, b) => a + b, 0) / completeNegErs.length
    expect(expectedNegMktEr).toBeLessThan(0)

    const omitInterior = { SMH: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27], COHR: [5, 10, 15, 20, 25] }
    const heldPositions = [makeHeld('NVDA', 'SHORT'), makeHeld('AVGO', 'SHORT'), makeHeld('AAPL', 'LONG')]

    const negObs = makeW1bObservation({
      closesBySymbol: closesNeg,
      omitMinutesBySymbol: omitInterior,
      positions: heldPositions,
    })
    const negOrders = Result.getOrThrow(xenonOrders(negObs, { featureFlags: OBSERVED_ON_FLAGS }))
    const negFeatures = Result.getOrThrow(xenonEntryOrdersWithFeatures(negObs, { featureFlags: OBSERVED_ON_FLAGS }))

    expect(negFeatures).toHaveLength(1)
    expect(negFeatures[0]!.order.tag).toBe('F3_W1B_ETF')
    expect(negFeatures[0]!.order.side).toBe('LONG')
    expect(negFeatures[0]!.mktEr).toBeCloseTo(expectedNegMktEr, 12)
    expect(negFeatures[0]!.mktEr!).toBeLessThan(0)
    expect(bucketXenonSignalStrength('MORNING_EFFICIENCY_OVERLAY', negFeatures[0]!.rawSignalValue)).toBe('MODEST')
    // Opposite side of LONG is SHORT, so F3_W1B_DROP exits a held SHORT position, never AAPL (LONG).
    const negDrop = negOrders.find((o) => o.action === 'EXIT' && o.tag === 'F3_W1B_DROP')
    expect(negDrop).toBeDefined()
    expect(['NVDA', 'AVGO']).toContain(negDrop!.symbol)

    // Symmetric reverse sign flip: 15 complete slightly-positive paths + 2 incomplete strongly-negative paths.
    const closesPos: Record<string, number[]> = {}
    const completePosErs: number[] = []
    for (const symbol of v52CandidateSymbols) {
      if (symbol === 'SMH' || symbol === 'COHR') {
        closesPos[symbol] = buildStraightCloses(100, -1.5)
      } else {
        const series = buildWavyCloses(100, 0.15, 0.35)
        closesPos[symbol] = series
        completePosErs.push(computeSymbolEr(100, series))
      }
    }
    const expectedPosMktEr = completePosErs.reduce((a, b) => a + b, 0) / completePosErs.length
    expect(expectedPosMktEr).toBeGreaterThan(0)

    const posObs = makeW1bObservation({
      closesBySymbol: closesPos,
      omitMinutesBySymbol: omitInterior,
      positions: [makeHeld('NVDA', 'LONG'), makeHeld('AVGO', 'LONG'), makeHeld('AAPL', 'SHORT')],
    })
    const posOrders = Result.getOrThrow(xenonOrders(posObs, { featureFlags: OBSERVED_ON_FLAGS }))
    const posFeatures = Result.getOrThrow(xenonEntryOrdersWithFeatures(posObs, { featureFlags: OBSERVED_ON_FLAGS }))

    expect(posFeatures).toHaveLength(1)
    expect(posFeatures[0]!.order.side).toBe('SHORT')
    expect(posFeatures[0]!.mktEr).toBeCloseTo(expectedPosMktEr, 12)
    expect(posFeatures[0]!.mktEr!).toBeGreaterThan(0)
    const posDrop = posOrders.find((o) => o.action === 'EXIT' && o.tag === 'F3_W1B_DROP')
    expect(posDrop).toBeDefined()
    expect(['NVDA', 'AVGO']).toContain(posDrop!.symbol)
  })

  test('excludes zero-volume and invalid OHLC bars from ER and rotates zero-volume ETF', () => {
    const closesBySymbol: Record<string, number[]> = {}
    const cleanErs: number[] = []
    for (const symbol of v52CandidateSymbols) {
      if (symbol === 'SMH') {
        closesBySymbol[symbol] = buildStraightCloses(100, 2.0)
      } else if (symbol === 'COHR') {
        closesBySymbol[symbol] = buildStraightCloses(100, 2.0)
      } else if (symbol === 'MRVL') {
        closesBySymbol[symbol] = buildStraightCloses(100, 2.0)
      } else if (symbol === 'MU') {
        closesBySymbol[symbol] = buildStraightCloses(100, 2.0)
      } else {
        const series = buildWavyCloses(100, -0.2, 0.3)
        closesBySymbol[symbol] = series
        cleanErs.push(computeSymbolEr(100, series))
      }
    }
    const expectedMktEr = cleanErs.reduce((a, b) => a + b, 0) / cleanErs.length

    const obs = makeW1bObservation({
      closesBySymbol,
      overrideBar: (symbol, t, bar) => {
        if (symbol === 'SMH' && t === 15) return { ...bar, volume: 0 } // zero-volume interior
        if (symbol === 'COHR' && t === 0) return { ...bar, volume: 0 } // zero-volume open
        if (symbol === 'MRVL' && t === 29) return { ...bar, volume: 0 } // zero-volume close
        if (symbol === 'MU' && t === 10) return { ...bar, low: bar.close + 1 } // invalid OHLC
        if (symbol === 'QQQ' && t === 29) return { ...bar, volume: 0 } // zero-volume ETF at m=29
        return bar
      },
    })

    const features = Result.getOrThrow(xenonEntryOrdersWithFeatures(obs, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(features).toHaveLength(1)
    // QQQ had zero volume at m=29 so it must NOT be selected as the W1B ETF; IWM takes over.
    expect(features[0]!.order.symbol).toBe('IWM')
    expect(features[0]!.order.side).toBe('LONG')
    // QQQ also had zero volume at m=29 so it is excluded from cleanErs!
    const expectedWithoutQqq =
      v52CandidateSymbols
        .filter((s) => !['SMH', 'COHR', 'MRVL', 'MU', 'QQQ'].includes(s))
        .reduce((acc, s) => acc + computeSymbolEr(100, closesBySymbol[s]!), 0) /
      (v52CandidateSymbols.length - 5)
    expect(expectedMktEr).toBeLessThan(0)
    expect(features[0]!.mktEr).toBeCloseTo(expectedWithoutQqq, 12)
  })

  test('enforces causal ingestion cutoff and exact IEX source identity on constituents', () => {
    const closesBySymbol: Record<string, number[]> = {}
    for (const symbol of v52CandidateSymbols) {
      closesBySymbol[symbol] =
        symbol === 'SMH' || symbol === 'COHR' || symbol === 'MRVL' || symbol === 'MU'
          ? buildStraightCloses(100, 2.5)
          : buildWavyCloses(100, -0.2, 0.3)
    }
    const cleanErs = v52CandidateSymbols
      .filter((s) => !['SMH', 'COHR', 'MRVL', 'MU'].includes(s))
      .map((s) => computeSymbolEr(100, closesBySymbol[s]!))
    const expectedCleanMktEr = cleanErs.reduce((a, b) => a + b, 0) / cleanErs.length

    const cutoff = at(30, 1_000)
    const lateObs = makeW1bObservation({
      closesBySymbol,
      withIexSource: true,
      observedAt: cutoff,
      overrideBar: (symbol, t, bar) => {
        if (symbol === 'SMH' && t === 27) return { ...bar, ingestedAt: at(30, 1_500) } // late arrival
        if (symbol === 'COHR' && t === 12) return { ...bar, marketSession: 'pre' } // wrong session
        if (symbol === 'MRVL' && t === 8) return { ...bar, feed: 'sip' } // non-IEX feed
        if (symbol === 'MU' && t === 20) return { ...bar, eventAt: at(20, 500) } // sub-minute timestamp
        return bar
      },
    })
    const lateFeatures = Result.getOrThrow(xenonEntryOrdersWithFeatures(lateObs, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(lateFeatures).toHaveLength(1)
    expect(lateFeatures[0]!.order.side).toBe('LONG')
    expect(lateFeatures[0]!.mktEr).toBeCloseTo(expectedCleanMktEr, 12)

    // Exact causal control: same SMH bar arriving at cutoff IS included.
    const onTimeObs = makeW1bObservation({
      closesBySymbol,
      withIexSource: true,
      observedAt: cutoff,
      overrideBar: (symbol, t, bar) => {
        if (symbol === 'SMH' && t === 27) return { ...bar, ingestedAt: cutoff }
        if (symbol === 'COHR' && t === 12) return { ...bar, marketSession: 'pre' }
        if (symbol === 'MRVL' && t === 8) return { ...bar, feed: 'sip' }
        if (symbol === 'MU' && t === 20) return { ...bar, eventAt: at(20, 500) }
        return bar
      },
    })
    const onTimeFeatures = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(onTimeObs, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    const smhEr = computeSymbolEr(100, closesBySymbol['SMH']!)
    const expectedWithSmh = (cleanErs.reduce((a, b) => a + b, 0) + smhEr) / (cleanErs.length + 1)
    expect(onTimeFeatures[0]!.mktEr).toBeCloseTo(expectedWithSmh, 12)
  })

  test('enforces existing OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols breadth floor (3 fails closed, 4 succeeds)', () => {
    expect(OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols).toBe(4)
    const symbols = v52CandidateSymbols.map((symbol) => {
      const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
      return { symbol, baseHalfSpreadBps, tobUsd, cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER' } as const
    })
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100)
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = symbols.map(() => makeObservedQuote(100, 2, 60_000, 60_000))

    const runWithCompleteCount = (completeCount: number) => {
      const planner = new XenonIntradayCorePlanner(defaultXenonIntradayCorePolicy)
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, () => [...o0]),
        histRanges: Array.from({ length: 10 }, () => symbols.map(() => 200)),
        histDvols: Array.from({ length: 10 }, () => symbols.map(() => 100_000_000)),
        lastSymbols: v52CandidateSymbols,
      })
      planner.onSessionStart({
        date: sessionDate,
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols,
        hasPrevDay: true,
        prevDay: { close: o0, rangeBps: symbols.map(() => 200) },
      })
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      planner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm: c0, vm, val0: val, valM: val })
      const chosenFull = new Set<string>(v52CandidateSymbols.slice(0, completeCount))
      const exactCloses0to29 = symbols.map((meta) => {
        const series = buildStraightCloses(100, -0.3)
        return chosenFull.has(meta.symbol) ? series : series.map((v, t) => (t === 15 ? null : v))
      })
      const orders = planner.onBar(29, {
        totalMinutes: 390,
        positions: [
          { symbol: 'NVDA', side: 'SHORT', shares: 100, markPrice: 100 },
          { symbol: 'AVGO', side: 'SHORT', shares: 100, markPrice: 100 },
        ],
        o0,
        closes0to29: exactCloses0to29,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
      })
      return { orders, mktEr: planner.exportSignalMetrics().mktEr }
    }

    const with3 = runWithCompleteCount(3)
    expect(with3.orders).toEqual([])
    expect(with3.mktEr).toBeNull()

    const with4 = runWithCompleteCount(4)
    expect(with4.orders.length).toBeGreaterThan(0)
    expect(with4.mktEr).not.toBeNull()
    expect(with4.orders.some((o) => o.tag === 'F3_W1B_ETF')).toBe(true)
  })

  test('rotates away from stale last bar at m=29 and grace m=30 while preserving pinned reconciliation', () => {
    // m=29: QQQ missing bar 29 rotates to IWM; both missing emits [].
    const qqqStale29 = makeW1bObservation({
      minute: 29,
      omitMinutesBySymbol: { QQQ: [29] },
    })
    expect(
      Result.getOrThrow(xenonEntryOrdersWithFeatures(qqqStale29, { featureFlags: OBSERVED_ON_FLAGS })).map(
        (c) => c.order.symbol,
      ),
    ).toEqual(['IWM'])

    const bothStale29 = makeW1bObservation({
      minute: 29,
      omitMinutesBySymbol: { QQQ: [29], IWM: [29] },
    })
    expect(Result.getOrThrow(xenonEntryOrdersWithFeatures(bothStale29, { featureFlags: OBSERVED_ON_FLAGS }))).toEqual(
      [],
    )

    // Grace m=30 without candidateExclusions: QQQ has complete 0..29 but is missing bar 30 (stale last bar).
    // Both xenonEntryOrdersWithFeatures and resolveXenonV59LiveSignalOptions must rotate unpinned QQQ to IWM.
    const closesBySymbol: Record<string, number[]> = {}
    for (const symbol of v52CandidateSymbols) {
      closesBySymbol[symbol] = [...buildStraightCloses(100, -0.3), 99.69]
    }
    const qqqStale30Raw = makeW1bObservation({
      minute: 30,
      closesBySymbol,
      omitMinutesBySymbol: { QQQ: [30] },
    })
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(qqqStale30Raw, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      ).map((c) => `${c.order.tag}:${c.order.symbol}:${c.order.side}`),
    ).toEqual(['F3_W1B_ETF:IWM:LONG'])

    const qqqStale30Fixture = makeFlatStreamingW1bFixture({
      minute: 30,
      closesBySymbol,
      omitBarMinutes: { QQQ: [30] },
    })
    // Confirm the unexcluded snapshot check directly via resolveXenonV59LiveSignalOptions
    const unexcludedSnapshot = {
      ...qqqStale30Fixture.snapshot,
      manifest: {
        ...qqqStale30Fixture.snapshot.manifest,
        candidateExclusions: [],
      },
    }
    const liveOptsUnexcluded = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        { ...qqqStale30Fixture.owned.verified, snapshot: unexcludedSnapshot },
        undefined,
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(liveOptsUnexcluded.eligibleCandidate?.('QQQ', 'LONG')).toBe(false)
    expect(liveOptsUnexcluded.eligibleCandidate?.('IWM', 'LONG')).toBe(true)

    const liveOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(qqqStale30Fixture.owned.verified, undefined, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(liveOpts.eligibleCandidate?.('QQQ', 'LONG')).toBe(false)
    expect(liveOpts.eligibleCandidate?.('IWM', 'LONG')).toBe(true)

    const graceCtxs = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(qqqStale30Fixture.owned.verified, {
        ...liveOpts,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(graceCtxs.map((c) => `${c.order.tag}:${c.order.symbol}:${c.order.side}`)).toEqual(['F3_W1B_ETF:IWM:LONG'])
    const batch = prepareObservedBatchRequests(qqqStale30Fixture, { featureFlags: OBSERVED_ON_FLAGS })
    expect(batch.requestedSymbols).toEqual(['IWM'])
    const built = batch.builtBySymbol.get('IWM')!
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    const reqCand = batch.plan.candidates.find((c) => c.symbol === 'IWM')!
    expect(reqCand.status).toBe(JevCandidatePlanStatus.Requested)
    if (reqCand.status === JevCandidatePlanStatus.Requested) {
      const entryInput = reqCand.request.request
      expect(
        matchesObservedXenonEvidence(
          {
            chartSource: entryInput.chartSource,
            numericalState: entryInput.numericalState,
            protocol: qqqStale30Fixture.protocol,
            funding: entryInput.funding,
          },
          built.context,
        ),
      ).toBe(true)
      expect(entryInput.chartSource.bars.at(-1)!.minuteBeforeWindowEnd).toBe(1)
    }

    // Pinned reconciliation at grace m=30: when QQQ is already filled, missing bar 30 still reconciles -> no duplicate IWM.
    const pinnedQqqObs = makeW1bObservation({
      minute: 30,
      closesBySymbol,
      omitMinutesBySymbol: { QQQ: [30] },
      xenonFilledSymbols: ['QQQ'],
      positions: [makeHeld('QQQ', 'LONG')],
    })
    expect(
      Result.getOrThrow(
        xenonEntryOrdersWithFeatures(pinnedQqqObs, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
      ),
    ).toEqual([])
  })

  test('proves end-to-end Jev role, veto/admission, short borrow checks, holdings preservation, and strict replay', async () => {
    // 1. Streaming minute-29 snapshot with incomplete interior SMH + complete negative-ER peers
    const closesNeg: Record<string, number[]> = {}
    const cleanErs: number[] = []
    for (const symbol of v52CandidateSymbols) {
      if (symbol === 'SMH') {
        closesNeg[symbol] = buildStraightCloses(100, 2.0)
      } else {
        const series = buildWavyCloses(100, -0.15, 0.35)
        closesNeg[symbol] = series
        cleanErs.push(computeSymbolEr(100, series))
      }
    }
    const fixture = makeFlatStreamingW1bFixture({
      minute: 29,
      closesBySymbol: closesNeg,
      omitBarMinutes: { SMH: [12, 13, 14, 15, 16, 17, 18, 19, 20] },
    })
    const opts: JevTradingSignalOptions = { featureFlags: OBSERVED_ON_FLAGS }
    const batch = prepareObservedBatchRequests(fixture, opts)
    expect(batch.requestedSymbols).toEqual(['QQQ'])

    const reqCand = batch.plan.candidates.find((c) => c.symbol === 'QQQ')!
    expect(reqCand.status).toBe(JevCandidatePlanStatus.Requested)
    if (reqCand.status !== JevCandidatePlanStatus.Requested) return
    const built = batch.builtBySymbol.get('QQQ')!
    expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
    expect(Result.getOrThrow(mapXenonTagToSemantics('F3_W1B_ETF'))).toEqual({
      sleeveFamily: 'MORNING_EFFICIENCY_OVERLAY',
      basketRole: 'INDEX_ANCHOR',
      sessionWindow: 'MORNING_SETTLE',
    })
    expect(resolveV59XenonAdmissionMode({ protocol: fixture.protocol, tag: 'F3_W1B_ETF' })).toBe('VETO_ONLY')
    expect(built.context.featureInputs.rawSignalValue).toBeCloseTo(
      cleanErs.reduce((a, b) => a + b, 0) / cleanErs.length,
      12,
    )
    expect(
      matchesObservedXenonEvidence(
        {
          chartSource: reqCand.request.request.chartSource,
          numericalState: reqCand.request.request.numericalState,
          protocol: fixture.protocol,
          funding: reqCand.request.request.funding,
        },
        built.context,
      ),
    ).toBe(true)

    // Strict replay hash parity
    const replayedReq = Result.getOrThrow(
      reproduceJevRequestFromObservation(reqCand.request, fixture.observation.payload, opts),
    )
    expect(replayedReq.requestHash).toBe(reqCand.request.requestHash)
    const replayedBatch = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, batch.plan, opts),
    )
    expect(replayedBatch.plan.batchId).toBe(batch.plan.batchId)

    // Jev veto rejects F3_W1B_ETF; Jev admit funds F3_W1B_ETF
    const capacity = entryCapacity(fixture.owned.verified)!
    const liveOpts = Result.getOrThrow(resolveXenonV59LiveSignalOptions(fixture.owned.verified, undefined, opts))
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        ...liveOpts,
        ...opts,
      }),
    )
    const vetoed = Result.getOrThrow(
      selectFundedXenonBasket(
        fixture.owned.verified,
        capacity,
        plan,
        (symbol) =>
          symbol === 'QQQ'
            ? { request: built.jevRequest, rawResponse: makeV59Response(built.jevRequest, { brokenTape: 0.95 }) }
            : undefined,
        opts,
      ),
    )
    expect(vetoed.selected).toHaveLength(0)

    const admitted = Result.getOrThrow(
      selectFundedXenonBasket(
        fixture.owned.verified,
        capacity,
        plan,
        (symbol) =>
          symbol === 'QQQ' ? { request: built.jevRequest, rawResponse: makeV59Response(built.jevRequest) } : undefined,
        opts,
      ),
    )
    expect(admitted.selected.map((leg) => leg.symbol)).toEqual(['QQQ'])

    // 2. Short eligibility check via loadNativeEntryObservation when mktEr > 0 (dAm = -1 -> SHORT ETF)
    const closesPos: Record<string, number[]> = {}
    for (const symbol of v52CandidateSymbols) {
      closesPos[symbol] = symbol === 'SMH' ? buildStraightCloses(100, -2.0) : buildWavyCloses(100, 0.2, 0.3)
    }
    const shortFixture = makeFlatStreamingW1bFixture({
      minute: 29,
      closesBySymbol: closesPos,
      omitBarMinutes: { SMH: [12, 13, 14, 15, 16, 17, 18, 19, 20] },
      mutateShortEligibility: (base) => ({
        ...base,
        QQQ: { ...base['QQQ']!, easyToBorrow: false },
      }),
    })
    const { cycleId, authorityGenerationHash, xenonHistory } = shortFixture.observation.payload
    const intake = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId,
          authorityGenerationHash,
          protocol: shortFixture.protocol,
          portfolio: shortFixture.portfolio,
          xenonHistory: xenonHistory!,
        },
        shortFixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(shortFixture.snapshot),
        (symbols) => {
          const facts = shortFixture.observation.payload.equityShortEligibility!
          return Effect.succeed(Object.fromEntries(Object.entries(facts).filter(([s]) => symbols.includes(s))))
        },
        undefined,
        opts,
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    const shortBatch = prepareObservedBatchRequests({ ...shortFixture, owned: intake.source }, opts)
    expect(shortBatch.requestedSymbols).toEqual(['IWM'])
  })

  test('preserves complete-path V60, V59, non-observed V60 legacy forward-fill, and pinned policy hashes', () => {
    expect(v59EquityPolicyHash).toBe(PINNED_V59_EQUITY_POLICY_HASH)
    expect(v60EquityPolicyHash).toBe(PINNED_V60_EQUITY_POLICY_HASH)

    // Complete 30-bar control: observed ON and OFF compute identical mktEr.
    const completeObs = makeW1bObservation({
      closesBySymbol: Object.fromEntries(v52CandidateSymbols.map((s) => [s, buildWavyCloses(100, -0.25, 0.2)])),
    })
    const completeOn = Result.getOrThrow(xenonEntryOrdersWithFeatures(completeObs, { featureFlags: OBSERVED_ON_FLAGS }))
    const completeOff = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(completeObs, { featureFlags: OBSERVED_OFF_FLAGS }),
    )
    expect(completeOn[0]!.order.side).toBe('LONG')
    expect(completeOff[0]!.order.side).toBe('LONG')
    expect(completeOn[0]!.mktEr).toBeCloseTo(completeOff[0]!.mktEr!, 12)

    // Legacy forward-fill preserved on V59 and non-observed V60.
    const closesNeg: Record<string, number[]> = {}
    for (const symbol of v52CandidateSymbols) {
      closesNeg[symbol] =
        symbol === 'SMH' || symbol === 'COHR' ? buildStraightCloses(100, 1.5) : buildWavyCloses(100, -0.15, 0.35)
    }
    const omitInterior = { SMH: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27], COHR: [5, 10, 15, 20, 25] }
    const v60Legacy = makeW1bObservation({ closesBySymbol: closesNeg, omitMinutesBySymbol: omitInterior })
    const v59Obs = makeW1bObservation({
      protocol: candidateJevProtocolV59Document,
      closesBySymbol: closesNeg,
      omitMinutesBySymbol: omitInterior,
    })
    const v60OffFeatures = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(v60Legacy, { featureFlags: OBSERVED_OFF_FLAGS }),
    )
    const v59Features = Result.getOrThrow(xenonEntryOrdersWithFeatures(v59Obs, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(v60OffFeatures[0]!.mktEr!).toBeGreaterThan(0)
    expect(v60OffFeatures[0]!.order.side).toBe('SHORT')
    expect(v59Features[0]!.mktEr!).toBeCloseTo(v60OffFeatures[0]!.mktEr!, 12)
    expect(v59Features[0]!.order.side).toBe('SHORT')
  })
})
