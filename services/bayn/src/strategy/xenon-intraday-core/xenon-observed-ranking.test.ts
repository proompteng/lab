import { describe, expect, test } from 'bun:test'

import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from './policy'
import {
  computeObservedAtr10Bps,
  estimateObservedP2RoundTripCostBps,
  fitObservedP2ExpectancyModel,
  OBSERVED_P2_EXPECTANCY_SCHEMA_VERSION,
  OBSERVED_P2_RANKING_CONFIG,
  observedP2ContinuationRejection,
  selectObservedP2Candidates,
  summarizePriorSessionExpectancy,
  type XenonObservedBarWindowStats,
  type XenonObservedP2PriorSessionSummary,
  type XenonObservedQuote,
} from './observed-ranking'
import { XenonIntradayCorePlanner, type XenonSymbolMeta } from './signals'

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

const makeQuote = (
  midPrice: number,
  spreadBps: number,
  bidNotionalUsd = 50_000,
  askNotionalUsd = 50_000,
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

const makeStats = (overrides?: Partial<XenonObservedBarWindowStats>): XenonObservedBarWindowStats => ({
  retRecentBps: 10,
  windowVwap: 100,
  windowDollarVolumeUsd: 2_000_000,
  pathEfficiency: 0.8,
  ...overrides,
})

const makePriorDays = (
  count: number,
  options?: {
    readonly benchSlope?: number
    readonly breadthSlope?: number
    readonly relativeSlope?: number
    readonly spread?: number
    readonly featureVar?: number
    readonly observationCount?: number
  },
): XenonObservedP2PriorSessionSummary[] => {
  const baseBench = options?.benchSlope ?? 0.35
  const baseBreadth = options?.breadthSlope ?? 0.0
  const baseRel = options?.relativeSlope ?? 0.2
  const spread = options?.spread ?? 0.01
  const featureVar = options?.featureVar ?? 0.25
  const clamp = (v: number) => Math.max(-1, Math.min(1, v))
  return Array.from({ length: count }, (_, i) => {
    const sign = i % 2 === 0 ? 1 : -1
    return {
      checkpointCount: 19,
      observationCount: options?.observationCount ?? 300,
      benchCov: clamp(baseBench + sign * spread) * featureVar,
      benchVar: featureVar,
      breadthCov: clamp(baseBreadth + sign * spread) * featureVar,
      breadthVar: featureVar,
      relativeCov: clamp(baseRel + sign * spread) * featureVar,
      relativeVar: featureVar,
    }
  })
}

const continuationPriorDays = makePriorDays(10)
const reversalPriorDays = makePriorDays(10, { benchSlope: -0.35, breadthSlope: 0.0, relativeSlope: -0.2 })

const baseScenario = (options?: {
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly quotes?: Readonly<Record<string, XenonObservedQuote | null>>
  readonly stats?: Readonly<Record<string, XenonObservedBarWindowStats | null>>
  readonly atrBps?: number
  readonly equityUsd?: number
  readonly riskMultiplier?: typeof XENON_BASE_RISK_MULTIPLIER | typeof XENON_TRIPLE_RISK_MULTIPLIER
  readonly defaultRet30Bps?: number
  readonly defaultSpreadBps?: number
  readonly defaultSideNotionalUsd?: number
  readonly priorSessions?: readonly (XenonObservedP2PriorSessionSummary | null)[]
  readonly feeAt?: string
}) => {
  const defaultRet = options?.defaultRet30Bps ?? 15
  const defaultSpread = options?.defaultSpreadBps ?? 2
  const defaultNotional = options?.defaultSideNotionalUsd ?? 60_000
  const priorSessions = options?.priorSessions ?? continuationPriorDays
  const c150 = symbols.map(() => 100)
  const cm = symbols.map((s) => 100 * (1 + (options?.ret30Bps?.[s.symbol] ?? defaultRet) / 10_000))
  const vm = symbols.map(() => 1_000)
  const val150 = symbols.map(() => true)
  const valM = symbols.map(() => true)
  const quotes = symbols.map((s, i) => {
    if (options?.quotes !== undefined && Object.hasOwn(options.quotes, s.symbol)) {
      return options.quotes[s.symbol] ?? null
    }
    return makeQuote(cm[i]!, defaultSpread, defaultNotional, defaultNotional)
  })
  const windowStats = symbols.map((s, i) => {
    if (options?.stats !== undefined && Object.hasOwn(options.stats, s.symbol)) {
      return options.stats[s.symbol] ?? null
    }
    const px = cm[i]!
    const ret = options?.ret30Bps?.[s.symbol] ?? defaultRet
    const dir = ret >= 0 ? 1 : -1
    return makeStats({
      retRecentBps: dir * Math.min(Math.abs(ret) * 0.25, 20),
      windowVwap: px * (1 - dir * 0.001),
      windowDollarVolumeUsd: 2_000_000,
      pathEfficiency: 0.75,
    })
  })
  const atr = symbols.map(() => options?.atrBps ?? 200)
  const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : s.symbol === 'IWM' ? 300_000_000 : 100_000_000))
  const feeAt = options?.feeAt ?? '2026-10-15'

  const makePlanner = () => {
    const planner = new XenonIntradayCorePlanner(policy, {
      riskMultiplier: options?.riskMultiplier ?? XENON_BASE_RISK_MULTIPLIER,
    })
    planner.importHistory({
      histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
      histRanges: Array.from({ length: 10 }, () => [...atr]),
      histDvols: Array.from({ length: 10 }, () => [...dvol]),
      histP2Expectancy: priorSessions,
      lastSymbols: v52CandidateSymbols,
    })
    planner.onSessionStart({
      date: feeAt,
      equityUsd: options?.equityUsd ?? 93_005.28,
      totalMinutes: 390,
      flattenBeforeCloseMinutes: 5,
      symbols,
      hasPrevDay: true,
      prevDay: { close: symbols.map(() => 99), rangeBps: [...atr] },
    })
    return planner
  }

  return { c150, cm, vm, val150, valM, quotes, windowStats, atr, dvol, priorSessions, feeAt, makePlanner }
}

describe('Xenon V60 observed adaptive P2 expectancy ranking', () => {
  test('replaces static NVDA/SMH/QQQ selection when leadership rotates to MSFT, AMD, and IWM', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 35,
        IWM: 55,
        NVDA: 2,
        SMH: 5,
        INTC: 4,
        MSFT: 95,
        AMZN: 70,
        AMD: 110,
        MU: 80,
      },
      quotes: {
        QQQ: makeQuote(100.35, 10),
        IWM: makeQuote(100.55, 1.5, 90_000, 90_000),
      },
    })

    const legacyOrders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
    })
    expect(legacyOrders.map((o) => (o.action === 'ENTER' ? o.symbol : o.action))).toEqual(['NVDA', 'INTC', 'QQQ'])

    const obsPlanner = scenario.makePlanner()
    const obsOrders = obsPlanner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    const enters = obsOrders.filter((o) => o.action === 'ENTER')
    expect(enters.map((o) => [o.tag, o.symbol, o.side])).toEqual([
      ['P2_MID_SEMI', 'AMD', 'LONG'],
      ['P2_MID_MEGA', 'MSFT', 'LONG'],
      ['P2_MID_ETF', 'IWM', 'LONG'],
    ])
    const selected = obsPlanner.exportObservedP2()!
    expect(selected.expectancyModel?.priorSessionCount).toBe(10)
    expect(selected.netSignalBpsBySymbol.get('AMD')).toBeGreaterThan(selected.netSignalBpsBySymbol.get('MSFT')!)
    expect(selected.netSignalBpsBySymbol.get('MSFT')).toBeGreaterThan(selected.netSignalBpsBySymbol.get('IWM')!)
  })

  test('flips leadership on wide spread blowout or thin execution-side quote notional with zero frozen fallback', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 30,
        AMD: 90,
        NVDA: 85,
        AVGO: 60,
        MSFT: 75,
        AAPL: 55,
      },
      quotes: {
        AMD: makeQuote(100.9, OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps + 5),
        NVDA: makeQuote(100.85, 2, 100_000, OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd - 1),
        MSFT: null,
      },
    })

    const obsOrders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    expect(obsOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['AVGO', 'AAPL', 'QQQ'])
  })

  test('rejects leaders with adverse quote-to-bar drift exceeding 10bp', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 30,
        NVDA: 80,
        AVGO: 75,
        INTC: 60,
        MSFT: 65,
      },
      quotes: {
        NVDA: makeQuote(100.8 * (1 - 15 / 10_000), 2),
        AVGO: makeQuote(100.75 * (1 + 15 / 10_000), 2),
      },
    })

    const obsOrders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    expect(obsOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'INTC', 'QQQ'])
  })

  test('does not backfill top-k on zero-edge noise, wide spreads, or single qualifying cluster', () => {
    const noisy = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 40, IWM: 40, NVDA: 100, MSFT: 100 },
      priorSessions: makePriorDays(20, { benchSlope: 0, breadthSlope: 0, relativeSlope: 0, spread: 0.4 }),
    })
    expect(
      noisy.makePlanner().onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: noisy.cm,
        vm: noisy.vm,
        c150: noisy.c150,
        valM: noisy.valM,
        val150: noisy.val150,
        observedRanking: { quotes: noisy.quotes, windowStats: noisy.windowStats, feeAt: noisy.feeAt },
      }),
    ).toEqual([])

    const allWide = baseScenario({ defaultRet30Bps: 30, defaultSpreadBps: 40 })
    expect(
      allWide.makePlanner().onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: allWide.cm,
        vm: allWide.vm,
        c150: allWide.c150,
        valM: allWide.valM,
        val150: allWide.val150,
        observedRanking: { quotes: allWide.quotes, windowStats: allWide.windowStats, feeAt: allWide.feeAt },
      }),
    ).toEqual([])

    const oneCluster = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 25, NVDA: 80, AMD: 75 },
      quotes: Object.fromEntries(
        symbols.map((s) => [s.symbol, s.symbol === 'NVDA' || s.symbol === 'AMD' ? makeQuote(100.8, 2) : null]),
      ),
    })
    const singleOrders = oneCluster.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: oneCluster.cm,
      vm: oneCluster.vm,
      c150: oneCluster.c150,
      valM: oneCluster.valM,
      val150: oneCluster.val150,
      observedRanking: { quotes: oneCluster.quotes, windowStats: oneCluster.windowStats, feeAt: oneCluster.feeAt },
    })
    expect(singleOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['NVDA'])
  })

  test('enforces max 1 core leg per cluster across SEMICONDUCTORS and MEGACAP_TECH', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 30,
        NVDA: 120,
        AMD: 110,
        AVGO: 100,
        TSLA: 55,
      },
    })
    const selection = selectObservedP2Candidates({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: scenario.atr,
      dvol: scenario.dvol,
      priorSessions: scenario.priorSessions,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    expect(selection.coreLegs.map((c) => [c.sym, c.cluster])).toEqual([
      ['NVDA', 'SEMICONDUCTORS'],
      ['TSLA', 'MEGACAP_TECH'],
    ])
    expect(selection.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
  })

  test('SHORT direction uses bidNotionalUsd (not askNotionalUsd) and enforces downside brackets', () => {
    const scenario = baseScenario({
      defaultRet30Bps: -20,
      ret30Bps: {
        QQQ: -40,
        AMD: -100,
        MRVL: -90,
        META: -85,
      },
      quotes: {
        AMD: makeQuote(99.0, 2, 1_000, 100_000),
        MRVL: makeQuote(99.1, 2, 80_000, 1_000),
        META: makeQuote(99.15, 2, 80_000, 1_000),
      },
    })
    const orders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    const enters = orders.filter((o) => o.action === 'ENTER')
    expect(enters.map((o) => [o.symbol, o.side])).toEqual([
      ['MRVL', 'SHORT'],
      ['META', 'SHORT'],
      ['QQQ', 'SHORT'],
    ])
    for (const order of enters) {
      expect(order.bracketMicros.stopPriceMicros).toBeGreaterThan(order.bracketMicros.entryLimitPriceMicros)
      expect(order.bracketMicros.stopLimitPriceMicros).toBeGreaterThanOrEqual(order.bracketMicros.stopPriceMicros)
    }
  })

  test('preserves pinned symbols and scales consistently for 1x and 3x V60 riskMultiplier', () => {
    const scenario1x = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, AMD: 80, MSFT: 70 },
      riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
      quotes: { AMD: null },
    })
    const scenario3x = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, AMD: 80, MSFT: 70 },
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
    })
    const orders1x = scenario1x
      .makePlanner()
      .onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: scenario1x.cm,
        vm: scenario1x.vm,
        c150: scenario1x.c150,
        valM: scenario1x.valM,
        val150: scenario1x.val150,
        pinnedSymbols: new Set(['AMD']),
        observedRanking: { quotes: scenario1x.quotes, windowStats: scenario1x.windowStats, feeAt: scenario1x.feeAt },
      })
      .filter((o) => o.action === 'ENTER')
    expect(orders1x.map((o) => o.symbol)).toEqual(['AMD', 'MSFT', 'QQQ'])

    const orders3x = scenario3x
      .makePlanner()
      .onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: scenario3x.cm,
        vm: scenario3x.vm,
        c150: scenario3x.c150,
        valM: scenario3x.valM,
        val150: scenario3x.val150,
        observedRanking: { quotes: scenario3x.quotes, windowStats: scenario3x.windowStats, feeAt: scenario3x.feeAt },
      })
      .filter((o) => o.action === 'ENTER')
    const base3x = scenario3x
      .makePlanner()
      .onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: scenario3x.cm,
        vm: scenario3x.vm,
        c150: scenario3x.c150,
        valM: scenario3x.valM,
        val150: scenario3x.val150,
        observedRanking: { quotes: scenario3x.quotes, windowStats: scenario3x.windowStats, feeAt: scenario3x.feeAt },
      })
      .filter((o) => o.action === 'ENTER')

    expect(orders3x).toEqual(base3x)
    expect(orders1x[0]!.symbol).toBe('AMD')
    expect(orders3x[0]!.symbol).toBe('AMD')
    expect(orders3x[0]!.notionalUsd).toBeGreaterThan(orders1x[0]!.notionalUsd * 2.5)
  })

  test('rejects one-sided and internally inconsistent quotes for both benchmark ETFs and candidates', () => {
    const medNeg = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: {
        QQQ: 40,
        IWM: -20,
        AMD: -90,
        NVDA: -85,
        AVGO: -80,
        INTC: -60,
        MSFT: -55,
      },
      quotes: {
        QQQ: { ...makeQuote(100.4, 2, 0, 80_000) },
        IWM: makeQuote(99.8, 2, 80_000, 80_000),
        AMD: { ...makeQuote(99.1, 2, 0, 80_000) },
        NVDA: { ...makeQuote(99.15, 2, 80_000, 80_000), midPrice: 99.25 },
        AVGO: { ...makeQuote(99.2, 2, 80_000, 80_000), spreadBps: 0.5 },
      },
    })

    const selection = selectObservedP2Candidates({
      policy,
      symbols,
      cm: medNeg.cm,
      c150: medNeg.c150,
      valM: medNeg.valM,
      val150: medNeg.val150,
      atr: medNeg.atr,
      dvol: medNeg.dvol,
      priorSessions: medNeg.priorSessions,
      observed: { quotes: medNeg.quotes, windowStats: medNeg.windowStats, feeAt: medNeg.feeAt },
    })
    expect(selection.rqBps).toBeCloseTo(-20, 6)
    expect(selection.side).toBe(-1)
    expect(selection.coreLegs.map((c) => c.sym)).toEqual(['INTC', 'MSFT'])
    expect(selection.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
  })

  test('never lets an unpriced, wide-spread, or zero-volume preferred ETF become the benchmark', () => {
    const unpricedQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 40, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: { QQQ: null, IWM: makeQuote(99.8, 2, 80_000, 80_000) },
    })
    const wideQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: { QQQ: makeQuote(100.35, 40, 80_000, 80_000), IWM: makeQuote(99.8, 2, 80_000, 80_000) },
    })
    const zeroVolQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 40, IWM: -20, AMD: -80, MSFT: -70 },
      stats: { QQQ: makeStats({ windowDollarVolumeUsd: 0 }) },
    })
    const nullStatsQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 40, IWM: -20, AMD: -80, MSFT: -70 },
      stats: { QQQ: null },
    })
    for (const s of [unpricedQqq, wideQqq, zeroVolQqq, nullStatsQqq]) {
      const sel = selectObservedP2Candidates({
        policy,
        symbols,
        cm: s.cm,
        c150: s.c150,
        valM: s.valM,
        val150: s.val150,
        atr: s.atr,
        dvol: s.dvol,
        priorSessions: s.priorSessions,
        observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
      })
      expect(sel.rqBps).toBeCloseTo(-20, 6)
      expect(sel.side).toBe(-1)
      expect(sel.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
    }
  })

  test('handles non-finite/non-positive atr, dvol, and malformed pathEfficiency without NaN bypass', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, IWM: 25, AMD: 15, NVDA: 80, AVGO: 75, MSFT: 70, AAPL: 65, AMZN: 60 },
      stats: {
        QQQ: makeStats({ retRecentBps: 10, windowVwap: 100.2, windowDollarVolumeUsd: 5_000_000, pathEfficiency: 0.75 }),
        IWM: makeStats({
          retRecentBps: 10,
          windowVwap: 100.15,
          windowDollarVolumeUsd: 2_000_000,
          pathEfficiency: 0.75,
        }),
        NVDA: makeStats({ retRecentBps: 10, windowVwap: 100.7, pathEfficiency: Number.NaN }),
        AVGO: makeStats({ retRecentBps: 10, windowVwap: 100.6, pathEfficiency: Number.POSITIVE_INFINITY }),
        MSFT: makeStats({ retRecentBps: 10, windowVwap: 100.6, pathEfficiency: 1 + 1e-12 }),
      },
    })
    const badAtr = [...scenario.atr]
    badAtr[symbols.findIndex((s) => s.symbol === 'AMD')] = Number.NaN
    badAtr[symbols.findIndex((s) => s.symbol === 'QQQ')] = -50
    badAtr[symbols.findIndex((s) => s.symbol === 'AAPL')] = Number.POSITIVE_INFINITY
    badAtr[symbols.findIndex((s) => s.symbol === 'AMZN')] = 0

    const badDvol: number[] = [...scenario.dvol]
    badDvol[symbols.findIndex((s) => s.symbol === 'QQQ')] = Number.NaN
    badDvol[symbols.findIndex((s) => s.symbol === 'IWM')] = Number.POSITIVE_INFINITY

    const sel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: badAtr,
      dvol: badDvol,
      priorSessions: scenario.priorSessions,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats, feeAt: scenario.feeAt },
    })
    expect(sel.rqBps).toBeCloseTo(25, 6)
    expect(sel.rqBenchmarkAtr10Bps).toBe(200)
    expect(sel.side).toBe(1)
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AMD')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AAPL')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AMZN')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('NVDA')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AVGO')
    expect(sel.coreLegs.map((c) => c.sym)).toContain('MSFT')
    expect(sel.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
  })

  test('uses current, well-covered session ranges for P2 sizing and feature inputs, never a synthetic 240', () => {
    const s = baseScenario({
      ret30Bps: { QQQ: 35, IWM: 30, AMD: 110, AVGO: 100, INTC: 70, AAPL: 90, MSFT: 65, NVDA: 60 },
    })
    const planner = s.makePlanner()
    const ranges = Array.from({ length: 10 }, (_, day) =>
      symbols.map(({ symbol }) => {
        if (day === 9 && ['AMD', 'AAPL', 'QQQ'].includes(symbol)) return 0
        if (symbol === 'AVGO' && day < 6) return Number.NaN
        if (symbol === 'NVDA' && day < 4) return 0
        return 400
      }),
    )
    const run = (histRanges: number[][], pinnedSymbols?: Set<string>) => {
      planner.importHistory({ ...planner.exportHistory(), histRanges })
      return planner.onBar(180, {
        ...s,
        totalMinutes: 390,
        positions: [],
        rollingEntry: true,
        observedRanking: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
        ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
      })
    }
    const orders = run(ranges)
    expect(orders.map((o) => o.symbol)).toEqual(['INTC', 'MSFT', 'IWM'])
    const metrics = planner.exportSignalMetrics()
    expect(metrics.atr10Bps[v52CandidateSymbols.indexOf('NVDA')]).toBe(400)
    expect(metrics.atr10Bps[v52CandidateSymbols.indexOf('AMD')]).toBeNaN()
    expect(metrics.volScale).toBe(0.625)
    expect(run(ranges, new Set(['AMD'])).map((o) => o.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
    expect(run([])).toEqual([])
    expect(run(ranges.slice(-1))).toEqual([])
  })

  test('passes actual computed direction to eligibleCandidate before ranking and replaces blocked cluster leaders', () => {
    const longScenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, AMD: 110, NVDA: 85, MSFT: 95 },
    })
    const longCalls: [string, 'LONG' | 'SHORT'][] = []
    const longSelection = selectObservedP2Candidates({
      policy,
      symbols,
      cm: longScenario.cm,
      c150: longScenario.c150,
      valM: longScenario.valM,
      val150: longScenario.val150,
      atr: longScenario.atr,
      dvol: longScenario.dvol,
      priorSessions: longScenario.priorSessions,
      observed: { quotes: longScenario.quotes, windowStats: longScenario.windowStats, feeAt: longScenario.feeAt },
      eligibleCandidate: (symbol, side) => {
        longCalls.push([symbol, side])
        return !(symbol === 'AMD' && side === 'LONG')
      },
    })
    expect(longCalls.some(([sym, side]) => sym === 'AMD' && side === 'LONG')).toBe(true)
    expect(longSelection.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'NVDA'])
    expect(longSelection.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])

    const shortScenario = baseScenario({
      defaultRet30Bps: -20,
      ret30Bps: { QQQ: -35, AMD: -110, NVDA: -85, MSFT: -95 },
    })
    const shortSelection = selectObservedP2Candidates({
      policy,
      symbols,
      cm: shortScenario.cm,
      c150: shortScenario.c150,
      valM: shortScenario.valM,
      val150: shortScenario.val150,
      atr: shortScenario.atr,
      dvol: shortScenario.dvol,
      priorSessions: shortScenario.priorSessions,
      observed: { quotes: shortScenario.quotes, windowStats: shortScenario.windowStats, feeAt: shortScenario.feeAt },
      eligibleCandidate: (symbol, side) => !(symbol === 'AMD' && side === 'SHORT'),
    })
    expect(shortSelection.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'NVDA'])
  })

  test('a duplicate cannot supply missing breadth or consume another slot', () => {
    const s = baseScenario({ defaultRet30Bps: 30 })
    const result = selectObservedP2Candidates({
      ...s,
      policy,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
      symbols: symbols.map((meta) => (meta.symbol === 'AVGO' ? { ...meta, symbol: 'AMD' } : meta)),
      valM: symbols.map((meta) => ['QQQ', 'AMD', 'AVGO', 'AAPL'].includes(meta.symbol)),
    })
    expect(result.side).toBeNull()
  })

  test('a filled ETF retains validated benchmark evidence without duplicating entry or borrow requests', () => {
    for (const sign of [1, -1] as const) {
      const s = baseScenario({
        defaultRet30Bps: sign * 5,
        ret30Bps: { QQQ: sign * 35, IWM: -sign * 30, AMD: sign * 110, MSFT: sign * 80 },
      })
      const input = {
        ...s,
        policy,
        symbols,
        priorSessions: s.priorSessions,
        observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
      }
      const initial = selectObservedP2Candidates(input)
      expect(initial.side).toBe(sign)
      expect(initial.etfLegs.map((leg) => leg.sym)).toEqual(['QQQ'])

      const held = selectObservedP2Candidates({
        ...input,
        pinnedSymbols: new Set(['QQQ']),
        eligibleCandidate: (symbol: string) => symbol !== 'QQQ',
      })
      expect(held.rqBps).toBe(initial.rqBps)
      expect(held.side).toBe(sign)
      expect(held.etfLegs).toMatchObject([{ sym: 'QQQ', pinned: true }])
      expect(held.netSignalBpsBySymbol.has('QQQ')).toBe(false)
      expect(held.shortEligibilitySymbols).not.toContain('QQQ')
    }
  })

  test('F1 opening rotates hedge, semis, and ETF using side-aware observed quotes with no frozen fallback', () => {
    const makeOpeningPlanner = (trending: boolean) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => (trending ? 91 + d : 100))),
        histRanges: Array.from({ length: 10 }, () => symbols.map(() => 200)),
        histDvols: Array.from({ length: 10 }, () =>
          symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : s.symbol === 'IWM' ? 300_000_000 : 100_000_000)),
        ),
        lastSymbols: v52CandidateSymbols,
      })
      planner.onSessionStart({
        date: '2026-09-04',
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols,
        hasPrevDay: true,
        prevDay: { close: symbols.map(() => 100), rangeBps: symbols.map(() => 200) },
      })
      return planner
    }
    const openingQuotes = (overrides: Readonly<Record<string, XenonObservedQuote | null>> = {}) =>
      symbols.map((s) =>
        Object.hasOwn(overrides, s.symbol) ? (overrides[s.symbol] ?? null) : makeQuote(100, 2, 40_000, 40_000),
      )

    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const cm = symbols.map((s) => (s.symbol === 'AAPL' ? 99.8 : s.symbol === 'META' ? 99.9 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)

    const runF1 = (quotes: readonly (XenonObservedQuote | null)[]) => {
      const planner = makeOpeningPlanner(true)
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      return planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
      })
    }

    const rotated = runF1(
      openingQuotes({
        AAPL: makeQuote(100, 1.0, 5_000, 200_000),
        META: makeQuote(100, 1.0, 80_000, 15_000),
        AMD: makeQuote(100, 0.8, 15_000, 120_000),
        MU: makeQuote(100, 1.0, 15_000, 110_000),
        NVDA: null,
        INTC: makeQuote(100, 2.0, 200_000, 5_000),
        COHR: null,
        QQQ: makeQuote(100, 4.0, 200_000, 20_000),
        IWM: makeQuote(100, 0.8, 15_000, 200_000),
      }),
    )
    expect(rotated.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F1_MEGA_HEDGE:META',
      'F1_DIR_SEMI:AMD',
      'F1_DIR_SEMI:MU',
      'F1_DIR_ETF:IWM',
    ])

    const noMegaQuotes = runF1(
      openingQuotes(
        Object.fromEntries(symbols.filter((s) => s.cluster === 'MEGACAP_TECH').map((s) => [s.symbol, null])),
      ),
    )
    expect(noMegaQuotes.some((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')).toBe(false)
  })
})

describe('Xenon observed P2 prospective expectancy challenger (TDD, causality, adverse costs)', () => {
  test('versioned schema identity is pinned and fails closed without prior sessions or with < 10 independent days', () => {
    expect(OBSERVED_P2_RANKING_CONFIG.schemaVersion).toBe(OBSERVED_P2_EXPECTANCY_SCHEMA_VERSION)
    expect(fitObservedP2ExpectancyModel([])).toBeNull()
    expect(fitObservedP2ExpectancyModel(makePriorDays(9, { observationCount: 500 }))).toBeNull()

    const s = baseScenario({ ret30Bps: { QQQ: 40, AMD: 120, MSFT: 100 } })
    const noHistory = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      priorSessions: [],
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
    })
    expect(noHistory.side).toBeNull()
    expect(noHistory.expectancyModel).toBeNull()
    expect(noHistory.coreLegs).toEqual([])
    expect(noHistory.etfLegs).toEqual([])
  })

  test('prior failure caught: noisy alternating days shrink +100bp backward momentum to FLAT instead of chasing', () => {
    const noisyModel = fitObservedP2ExpectancyModel(
      makePriorDays(20, { benchSlope: 0, breadthSlope: 0, relativeSlope: 0, spread: 0.45 }),
    )
    expect(noisyModel).not.toBeNull()
    expect(Math.abs(noisyModel!.bench.shrunkSlope)).toBeLessThan(1e-12)
    expect(noisyModel!.bench.posteriorVariance).toBeGreaterThan(0)

    const s = baseScenario({
      defaultRet30Bps: 20,
      ret30Bps: { QQQ: 60, IWM: 50, AMD: 120, MSFT: 100, NVDA: 95 },
      priorSessions: makePriorDays(20, { benchSlope: 0, breadthSlope: 0, relativeSlope: 0, spread: 0.45 }),
    })
    const sel = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
    })
    expect(sel.side).toBeNull()
    expect(sel.coreLegs).toEqual([])
    expect(sel.etfLegs).toEqual([])
  })

  test('reversal regime selects opposite-side legs ranked by prospective expectancy net of short borrow', () => {
    const s = baseScenario({
      defaultRet30Bps: 20,
      ret30Bps: { QQQ: 40, IWM: 35, AMD: 120, MSFT: 100 },
      priorSessions: reversalPriorDays,
    })
    const sel = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
    })
    expect(sel.side).toBe(-1)
    expect(sel.coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])
    expect(sel.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
    expect(sel.shortEligibilitySymbols.toSorted()).toContain('AMD')
    const amd = sel.coreLegs[0]!
    if (amd.pinned) throw new Error('Unexpected pinned')
    expect(amd.expectedMoveBps).toBeLessThan(0)
    expect(amd.costBreakdown.shortBorrowBps).toBe(OBSERVED_P2_RANKING_CONFIG.shortBorrowFeeBps)
    expect(amd.netExpectedMoveBps).toBeGreaterThanOrEqual(OBSERVED_P2_RANKING_CONFIG.minNetExpectedMoveBps)
    expect(sel.netSignalBpsBySymbol.get('AMD')).toBeCloseTo(-amd.netExpectedMoveBps, 8)
  })

  test('independent-day pooling weights each day equally regardless of within-day observation count', () => {
    const uniformDays = makePriorDays(10, { benchSlope: 0.25, breadthSlope: 0, relativeSlope: 0, spread: 0 })
    const skewedDays = uniformDays.map((d, i) => ({
      ...d,
      observationCount: i === 0 ? 5_000 : 16,
      benchCov: (i === 0 ? 0.9 : 0.2) * d.benchVar,
    }))
    const equalDayWeighted = makePriorDays(10, { benchSlope: 0.27, breadthSlope: 0, relativeSlope: 0, spread: 0 })
    const mSkew = fitObservedP2ExpectancyModel(skewedDays)!
    const mEqual = fitObservedP2ExpectancyModel(equalDayWeighted)!
    expect(mSkew.bench.meanSlope).toBeCloseTo(mEqual.bench.meanSlope, 10)
  })

  test('no Cauchy-Schwarz abstention cliff: admits cost-clearing opportunities even when ||shrunkSlope / posteriorSD|| < 1', () => {
    // 10 days with mean slope ~ +0.16 and alternating spread 0.45 -> |shrunkSlope| / posteriorSD < 1.0.
    // Under v1 (uncertaintyPenaltyZ = 1.0), Cauchy-Schwarz proved expected - SE <= 0 before cost for every stock.
    // Under v2 (uncertaintyPenaltyZ = 0, shrinkage already discounts noisy slopes), a strong low-cost candidate clears cost + 1bp.
    const days = makePriorDays(10, { benchSlope: 0.16, breadthSlope: 0, relativeSlope: 0.16, spread: 0.45 })
    const model = fitObservedP2ExpectancyModel(days)!
    expect(model.priorSessionCount).toBe(10)
    const tNorm = Math.hypot(
      model.bench.posteriorVariance > 0 ? model.bench.shrunkSlope / Math.sqrt(model.bench.posteriorVariance) : 0,
      model.breadth.posteriorVariance > 0 ? model.breadth.shrunkSlope / Math.sqrt(model.breadth.posteriorVariance) : 0,
      model.relative.posteriorVariance > 0
        ? model.relative.shrunkSlope / Math.sqrt(model.relative.posteriorVariance)
        : 0,
    )
    expect(tNorm).toBeLessThan(1.0)
    expect(OBSERVED_P2_RANKING_CONFIG.uncertaintyPenaltyZ).toBe(0)

    const s = baseScenario({
      defaultRet30Bps: 0,
      ret30Bps: { QQQ: 80, IWM: 70, AMD: 240, MSFT: 200 },
      priorSessions: days,
    })
    const sel = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt },
    })
    expect(sel.side).toBe(1)
    expect(sel.coreLegs.map((c) => c.sym)).toContain('AMD')
  })

  test('exact cost netting accounts for spread, tick quantization, date-effective fees, borrow, and chase drift', () => {
    const lowPxCost = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: 1,
      barClosePrice: 15,
      quote: makeQuote(15, 2),
      feeAt: '2026-10-15',
    })!
    const highPxCost = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: 1,
      barClosePrice: 200,
      quote: makeQuote(200, 2),
      feeAt: '2026-10-15',
    })!
    expect(lowPxCost.quantizationBps).toBeCloseTo((2 * 0.01 * 10_000) / 15, 6)
    expect(highPxCost.quantizationBps).toBeCloseTo((2 * 0.01 * 10_000) / 200, 6)
    expect(lowPxCost.totalCostBps).toBeGreaterThan(highPxCost.totalCostBps + 12)

    // Date-effective TAF: Q4 2026 has tafSellPerShareMicros = 0; Q3 2026 has 195 micros/share
    const q4Cost = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: 1,
      barClosePrice: 100,
      quote: makeQuote(100, 2),
      feeAt: '2026-10-15',
    })!
    const q3Cost = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: 1,
      barClosePrice: 100,
      quote: makeQuote(100, 2),
      feeAt: '2026-09-15',
    })!
    expect(q3Cost.variableFeeBps).toBeGreaterThan(q4Cost.variableFeeBps)
    expect(q4Cost.shortBorrowBps).toBe(0)

    const shortCost = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: -1,
      barClosePrice: 100,
      quote: makeQuote(100, 2),
      feeAt: '2026-10-15',
    })!
    expect(shortCost.shortBorrowBps).toBe(1.0)
    expect(shortCost.totalCostBps).toBeCloseTo(q4Cost.totalCostBps + 1.0, 8)

    // Unsupported fee date fails closed
    expect(
      estimateObservedP2RoundTripCostBps({
        symbol: 'AMD',
        side: 1,
        barClosePrice: 100,
        quote: makeQuote(100, 2),
        feeAt: '2025-01-01',
      }),
    ).toBeNull()

    // Adverse chase drift adds exact bps
    const chased = estimateObservedP2RoundTripCostBps({
      symbol: 'AMD',
      side: 1,
      barClosePrice: 100,
      quote: makeQuote(100.05, 2),
      feeAt: '2026-10-15',
    })!
    expect(chased.adverseQuoteDriftBps).toBeCloseTo(5, 4)
  })

  test('scales expected move by sqrt(holdMinutes / 149) and rejects holdMinutes < 15', () => {
    const s = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 40, AMD: 110, MSFT: 90 },
    })
    const full = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt, holdMinutes: 149 },
    })
    const late = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt, holdMinutes: 30 },
    })
    const tooShort = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { quotes: s.quotes, windowStats: s.windowStats, feeAt: s.feeAt, holdMinutes: 14 },
    })
    expect(tooShort.side).toBeNull()
    const amdFull = full.coreLegs[0]!
    const amdLate = late.coreLegs[0]!
    if (amdFull.pinned || amdLate.pinned) throw new Error('Unexpected pinned')
    expect(amdLate.expectedMoveBps / amdFull.expectedMoveBps).toBeCloseTo(Math.sqrt(30 / 149), 6)
  })

  test('pinnedSides locks basket side and fails closed on conflicting pinned sides', () => {
    const s = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 40, AMD: 110, MSFT: 90 },
    })
    const conflict = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      pinnedSymbols: new Set(['AMD', 'MSFT']),
      observed: {
        quotes: s.quotes,
        windowStats: s.windowStats,
        feeAt: s.feeAt,
        pinnedSides: new Map([
          ['AMD', 'LONG'],
          ['MSFT', 'SHORT'],
        ]),
      },
    })
    expect(conflict.side).toBeNull()
    expect(conflict.coreLegs).toEqual([])
  })

  test('summarizePriorSessionExpectancy skips missing ATR/closes without fake zeroes and supports half-day sessions', () => {
    const priorAtr: Record<string, number | null> = {}
    const closesBySym: Record<string, Map<number, number>> = {}
    symbols.forEach((meta, idx) => {
      priorAtr[meta.symbol] = meta.symbol === 'COHR' ? null : 180
      const m = new Map<number, number>()
      for (let t = 15; t < 210; t++) {
        m.set(t, 100 + t * 0.05 + idx * 0.02)
      }
      closesBySym[meta.symbol] = m
    })
    const halfDay = summarizePriorSessionExpectancy({
      totalMinutes: 210,
      symbols,
      checkpointClosesBySymbol: closesBySym,
      priorAtr10BpsBySymbol: priorAtr,
      priorDvol10UsdBySymbol: { QQQ: 500_000_000, IWM: 300_000_000 },
    })
    expect(halfDay).not.toBeNull()
    expect(halfDay!.checkpointCount).toBeGreaterThan(0)
    expect(halfDay!.benchVar).toBeGreaterThan(0)
    expect(halfDay!.benchCov).toBeGreaterThan(0)

    // Flat prices -> zero variance -> null slopes -> null summary (no fake zero slope)
    const flatCloses: Record<string, Map<number, number>> = {}
    for (const meta of symbols) {
      const m = new Map<number, number>()
      for (let t = 15; t < 390; t++) m.set(t, 100)
      flatCloses[meta.symbol] = m
    }
    expect(
      summarizePriorSessionExpectancy({
        totalMinutes: 390,
        symbols,
        checkpointClosesBySymbol: flatCloses,
        priorAtr10BpsBySymbol: priorAtr,
      }),
    ).toBeNull()
  })
})

describe('observedP2ContinuationRejection and computeObservedAtr10Bps boundaries', () => {
  const validStats: XenonObservedBarWindowStats = {
    retRecentBps: 0,
    windowVwap: 100.1,
    windowDollarVolumeUsd: 1_000_000,
    pathEfficiency: 0.7,
  }

  test('computeObservedAtr10Bps matches planner observed ATR rules', () => {
    expect(computeObservedAtr10Bps([180, 180, 180], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([180, 180, 180, 180, 180, 180, 180, 180, 180, 0], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([0, 0, 0, 0, 0, 0, 180, 180, 180, 180], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([0, 0, 0, 0, 0, 180, 180, 180, 180, 180], 10)).toBe(180)
    expect(computeObservedAtr10Bps([20, 20, 20, 20, 20, 20, 20, 20, 20, 20], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([100, 120, 140, 160, 180, 200, 220, 240, 260, 280], 10)).toBe(190)
  })

  test('enforces exact LONG and SHORT grace boundaries from OBSERVED_P2_RANKING_CONFIG', () => {
    // Symmetric 25bp grace close-drift boundary supports both continuation and reversal legs.
    const exactLongQuote = makeQuote(100.25, 2, 10_000, 5_000)
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100,
        endClose: 100.25,
        quote: exactLongQuote,
        windowStats: { ...validStats, windowVwap: 100.25 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100,
        endClose: 100.26,
        quote: makeQuote(100.26, 2, 10_000, 5_000),
        windowStats: { ...validStats, windowVwap: 100.26 },
        atrBps: 180,
      }),
    ).toContain('drifted more than 25bp')

    // SHORT symmetric drift boundary and bid-side depth check.
    const exactShortQuote = makeQuote(99.75, 2, 5_000, 10_000)
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        originatingClose: 100,
        endClose: 99.75,
        quote: exactShortQuote,
        windowStats: { ...validStats, windowVwap: 99.75 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        originatingClose: 100,
        endClose: 100.26,
        quote: makeQuote(100.26, 2, 5_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.26 },
        atrBps: 180,
      }),
    ).toContain('drifted more than 25bp')
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        originatingClose: 100,
        endClose: 99.75,
        quote: makeQuote(99.75, 2, 4_999.99, 100_000),
        windowStats: { ...validStats, windowVwap: 99.75 },
        atrBps: 180,
      }),
    ).toContain('liquidity')

    // Missing or invalid ATR fails closed.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100,
        endClose: 100.02,
        quote: makeQuote(100.02, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.02 },
        atrBps: undefined,
      }),
    ).toContain('volatility')

    // Cross-multiplied exact 25bp spread: 23.97 / 24.03 is exactly 25bp (passes spread check).
    const exactSpreadQuote: XenonObservedQuote = {
      bidPrice: 23.97,
      askPrice: 24.03,
      midPrice: 24,
      spreadBps: 25,
      bidNotionalUsd: 20_000,
      askNotionalUsd: 20_000,
    }
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 24,
        endClose: 24,
        quote: exactSpreadQuote,
        windowStats: { ...validStats, windowVwap: 24 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    const overSpreadQuote: XenonObservedQuote = {
      bidPrice: 23.96,
      askPrice: 24.04,
      midPrice: 24,
      spreadBps: (0.08 / 24) * 10_000,
      bidNotionalUsd: 20_000,
      askNotionalUsd: 20_000,
    }
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 24,
        endClose: 24,
        quote: overSpreadQuote,
        windowStats: { ...validStats, windowVwap: 24 },
        atrBps: 180,
      }),
    ).toContain('spread')

    // Drift bounds: 35bp abs and -10bp adverse quote-to-bar drift.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100.2,
        endClose: 100.2,
        quote: makeQuote(100.5507, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.2 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100.2,
        endClose: 100.2,
        quote: makeQuote(100.56, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.2 },
        atrBps: 180,
      }),
    ).toContain('drift')
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100.2,
        endClose: 100.2,
        quote: makeQuote(100.09, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.2 },
        atrBps: 180,
      }),
    ).toContain('drift')

    // Reversal legs are not rejected by recent 5m pullback or VWAP offset as long as grace close drift stays <= 10bp.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        originatingClose: 100.2,
        endClose: 100.2,
        quote: makeQuote(100.2, 2, 10_000, 10_000),
        windowStats: { ...validStats, retRecentBps: -8.01, windowVwap: 100.26 },
        atrBps: 180,
      }),
    ).toBeUndefined()
  })
})
