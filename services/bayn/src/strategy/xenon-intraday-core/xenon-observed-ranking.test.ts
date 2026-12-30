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
  compareObservedP2Priority,
  computeObservedAtr10Bps,
  computeObservedRawAtr10Bps,
  evaluateObservedP2LegEconomics,
  OBSERVED_P2_RANKING_CONFIG,
  observedP2ContinuationRejection,
  observedP2CostAdjustedScore,
  observedP2HorizonScale,
  selectObservedP2Candidates,
  type XenonObservedBarWindowStats,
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
}) => {
  const defaultRet = options?.defaultRet30Bps ?? 15
  const defaultSpread = options?.defaultSpreadBps ?? 2
  const defaultNotional = options?.defaultSideNotionalUsd ?? 60_000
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

  const makePlanner = () => {
    const planner = new XenonIntradayCorePlanner(policy, {
      riskMultiplier: options?.riskMultiplier ?? XENON_BASE_RISK_MULTIPLIER,
    })
    planner.importHistory({
      histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
      histRanges: Array.from({ length: 10 }, () => [...atr]),
      histDvols: Array.from({ length: 10 }, () => [...dvol]),
      lastSymbols: v52CandidateSymbols,
    })
    planner.onSessionStart({
      date: '2026-09-04',
      equityUsd: options?.equityUsd ?? 93_005.28,
      totalMinutes: 390,
      flattenBeforeCloseMinutes: 5,
      symbols,
      hasPrevDay: true,
      prevDay: { close: symbols.map(() => 99), rangeBps: [...atr] },
    })
    return planner
  }

  return { c150, cm, vm, val150, valM, quotes, windowStats, atr, dvol, makePlanner }
}

describe('Xenon V60 observed adaptive P2 ranking', () => {
  test('replaces static NVDA/SMH/QQQ selection when leadership rotates to MSFT, AMD, and IWM', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 35,
        IWM: 55,
        NVDA: 2, // lagging despite best frozen K
        SMH: 5, // lagging despite good frozen K
        INTC: 4,
        MSFT: 95, // MEGACAP_TECH leader (excluded by legacy P2!)
        AMZN: 70, // #2 MEGACAP_TECH
        AMD: 110, // SEMICONDUCTORS leader (excluded by legacy frozen spread > 1.25!)
        MU: 80, // #2 SEMICONDUCTORS (excluded by legacy frozen spread)
      },
      quotes: {
        QQQ: makeQuote(100.35, 10),
        IWM: makeQuote(100.55, 1.5, 90_000, 90_000),
      },
    })

    // Legacy path still picks NVDA, INTC, QQQ ignoring observed leadership and real spreads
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

    // Observed ranking picks AMD (SEMI leader), MSFT (MEGACAP leader), and IWM (tighter/stronger ETF)
    const obsPlanner = scenario.makePlanner()
    const obsOrders = obsPlanner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    const enters = obsOrders.filter((o) => o.action === 'ENTER')
    expect(enters.map((o) => [o.tag, o.symbol, o.side])).toEqual([
      ['P2_MID_SEMI', 'AMD', 'LONG'],
      ['P2_MID_MEGA', 'MSFT', 'LONG'],
      ['P2_MID_ETF', 'IWM', 'LONG'],
    ])
    const netSignals = obsPlanner.exportObservedP2()!.netSignalBpsBySymbol
    expect(netSignals.get('AMD')).toBeGreaterThan(100)
    expect(netSignals.get('MSFT')).toBeGreaterThan(85)
    expect(netSignals.get('IWM')).toBeGreaterThan(45)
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
        AMD: makeQuote(100.9, OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps + 5), // spread blowout
        NVDA: makeQuote(100.85, 2, 100_000, OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd - 1), // thin ask for LONG
        MSFT: null, // missing quote -> NEVER fall back to frozen metadata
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
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    const enters = obsOrders.filter((o) => o.action === 'ENTER')
    expect(enters.map((o) => o.symbol)).toEqual(['AVGO', 'AAPL', 'QQQ'])
  })

  test('rejects leaders failing recent 5m reversal, adverse quote drift, or 30m VWAP guards', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 30,
        AMD: 80, // failing recent 5m reversal
        NVDA: 80, // quote mid reversed > 10bp below bar close
        AVGO: 80, // bar close > 5bp below 30m VWAP
        INTC: 60, // clean semi leader
        MSFT: 65, // clean megacap leader
      },
      quotes: {
        NVDA: makeQuote(100.8 * (1 - 15 / 10_000), 2),
      },
      stats: {
        AMD: makeStats({ retRecentBps: -25, windowVwap: 100.4, pathEfficiency: 0.7 }),
        AVGO: makeStats({ retRecentBps: 10, windowVwap: 100.9, pathEfficiency: 0.7 }),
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
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    expect(obsOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['MSFT', 'INTC', 'QQQ'])
  })

  test('does not backfill top-k on weak benchmark, breadth divergence, all-wide spreads, or single qualifying cluster', () => {
    // 1. Weak benchmark (< 10bp even though legacy threshold is 3bp)
    const weakBench = baseScenario({
      defaultRet30Bps: 8,
      ret30Bps: { QQQ: 8, IWM: 8, NVDA: 80, MSFT: 80 },
    })
    expect(
      weakBench.makePlanner().onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: weakBench.cm,
        vm: weakBench.vm,
        c150: weakBench.c150,
        valM: weakBench.valM,
        val150: weakBench.val150,
        observedRanking: { quotes: weakBench.quotes, windowStats: weakBench.windowStats },
      }),
    ).toEqual([])

    // 2. Breadth divergence: QQQ up +30bp, universe median down -10bp
    const breadthDiv = baseScenario({
      defaultRet30Bps: -10,
      ret30Bps: { QQQ: 30, IWM: 20, NVDA: 80, MSFT: 80 },
    })
    expect(
      breadthDiv.makePlanner().onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: breadthDiv.cm,
        vm: breadthDiv.vm,
        c150: breadthDiv.c150,
        valM: breadthDiv.valM,
        val150: breadthDiv.val150,
        observedRanking: { quotes: breadthDiv.quotes, windowStats: breadthDiv.windowStats },
      }),
    ).toEqual([])

    // 3. All spreads wide -> zero orders
    const allWide = baseScenario({
      defaultRet30Bps: 30,
      defaultSpreadBps: 40,
    })
    expect(
      allWide.makePlanner().onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: allWide.cm,
        vm: allWide.vm,
        c150: allWide.c150,
        valM: allWide.valM,
        val150: allWide.val150,
        observedRanking: { quotes: allWide.quotes, windowStats: allWide.windowStats },
      }),
    ).toEqual([])

    // 4. Only ONE qualifying single-stock cluster (SEMICONDUCTORS), no ETF quote -> emits 1 leg only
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
      observedRanking: { quotes: oneCluster.quotes, windowStats: oneCluster.windowStats },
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
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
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
        AMD: -100, // thin bid, thick ask -> must be rejected for SHORT!
        MRVL: -90, // thick bid, thin ask -> must be selected for SHORT!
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
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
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
      quotes: {
        AMD: null, // missing quote on grace continuation, but pinned -> preserved!
      },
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
        observedRanking: { quotes: scenario1x.quotes, windowStats: scenario1x.windowStats },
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
        observedRanking: { quotes: scenario3x.quotes, windowStats: scenario3x.windowStats },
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
        observedRanking: { quotes: scenario3x.quotes, windowStats: scenario3x.windowStats },
      })
      .filter((o) => o.action === 'ENTER')

    // Deterministic replay
    expect(orders3x).toEqual(base3x)
    // 3x scaling raises notional above 1x baseline for selected legs
    const amd1x = orders1x[0]!
    const amd3x = orders3x[0]!
    expect(amd1x.symbol).toBe('AMD')
    expect(amd3x.symbol).toBe('AMD')
    expect(amd3x.notionalUsd).toBeGreaterThan(amd1x.notionalUsd * 2.5)
  })

  test('rejects one-sided and internally inconsistent quotes for both benchmark ETFs and candidates', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 40, // one-sided quote (bidNotionalUsd === 0) -> must not be benchmark
        IWM: -20, // healthy priced benchmark
        AMD: 90, // one-sided quote (askNotionalUsd === 0) -> must be rejected
        NVDA: 85, // tampered midPrice inconsistent with bid/ask -> must be rejected
        AVGO: 80, // tampered spreadBps inconsistent with bid/ask -> must be rejected
        INTC: -80,
        MSFT: -70,
      },
      quotes: {
        QQQ: { ...makeQuote(100.4, 2, 0, 80_000) },
        IWM: makeQuote(99.8, 2, 80_000, 80_000),
        AMD: { ...makeQuote(100.9, 2, 80_000, 0) },
        NVDA: { ...makeQuote(100.85, 2, 80_000, 80_000), midPrice: 100.95 },
        AVGO: { ...makeQuote(100.8, 2, 80_000, 80_000), spreadBps: 0.5 },
      },
    })

    // Flip default returns slightly negative so universe median agrees with priced IWM (-20bp)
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
        AMD: { ...makeQuote(99.1, 2, 0, 80_000) }, // one-sided bid=0 -> rejected for SHORT
        NVDA: { ...makeQuote(99.15, 2, 80_000, 80_000), midPrice: 99.25 }, // inconsistent midPrice -> rejected
        AVGO: { ...makeQuote(99.2, 2, 80_000, 80_000), spreadBps: 0.5 }, // inconsistent spreadBps -> rejected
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
      observed: { quotes: medNeg.quotes, windowStats: medNeg.windowStats },
    })
    expect(selection.rqBps).toBeCloseTo(-20, 6)
    expect(selection.side).toBe(-1)
    expect(selection.coreLegs.map((c) => c.sym)).toEqual(['INTC', 'MSFT'])
    expect(selection.etfLegs.map((c) => c.sym)).toEqual(['IWM'])

    // Even when QQQ is the only ETF and has a tampered midPrice, candidate selection must reject tampered candidates
    const candOnly = selectObservedP2Candidates({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: scenario.atr,
      dvol: scenario.dvol,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    expect(candOnly.coreLegs.map((c) => c.sym)).not.toContain('AMD')
    expect(candOnly.coreLegs.map((c) => c.sym)).not.toContain('NVDA')
    expect(candOnly.coreLegs.map((c) => c.sym)).not.toContain('AVGO')
  })

  test('never lets an unpriced, drifted, wide-spread, thin-depth, or zero-volume preferred ETF force direction', () => {
    // 1. Unpriced QQQ (+40bp) must rotate benchmark to freshly priced IWM (-20bp)
    const unpricedQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 40, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: { QQQ: null, IWM: makeQuote(99.8, 2, 80_000, 80_000) },
    })
    const sel1 = selectObservedP2Candidates({
      policy,
      symbols,
      cm: unpricedQqq.cm,
      c150: unpricedQqq.c150,
      valM: unpricedQqq.valM,
      val150: unpricedQqq.val150,
      atr: unpricedQqq.atr,
      dvol: unpricedQqq.dvol,
      observed: { quotes: unpricedQqq.quotes, windowStats: unpricedQqq.windowStats },
    })
    expect(sel1.rqBps).toBeCloseTo(-20, 6)
    expect(sel1.side).toBe(-1)
    expect(sel1.etfLegs.map((c) => c.sym)).toEqual(['IWM'])

    // 2. Both ETFs unpriced: fall back to universe median (+5bp < 10bp) -> flat
    const bothUnpriced = baseScenario({
      defaultRet30Bps: 5,
      ret30Bps: { QQQ: 40, IWM: 35, AMD: 80, MSFT: 70 },
      quotes: { QQQ: null, IWM: null },
    })
    const sel2 = selectObservedP2Candidates({
      policy,
      symbols,
      cm: bothUnpriced.cm,
      c150: bothUnpriced.c150,
      valM: bothUnpriced.valM,
      val150: bothUnpriced.val150,
      atr: bothUnpriced.atr,
      dvol: bothUnpriced.dvol,
      observed: { quotes: bothUnpriced.quotes, windowStats: bothUnpriced.windowStats },
    })
    expect(sel2.rqBps).toBeCloseTo(5, 6)
    expect(sel2.side).toBeNull()
    expect(sel2.coreLegs).toEqual([])
    expect(sel2.etfLegs).toEqual([])

    // 3. Adverse quote-to-bar drift, wide spread, thin depth disqualify QQQ as benchmark
    const driftedQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: {
        QQQ: makeQuote(100.35 * (1 - 15 / 10_000), 2, 80_000, 80_000),
        IWM: makeQuote(99.8, 2, 80_000, 80_000),
      },
    })
    const wideQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: {
        QQQ: makeQuote(100.35, 40, 80_000, 80_000),
        IWM: makeQuote(99.8, 2, 80_000, 80_000),
      },
    })
    const thinQqq = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: {
        QQQ: makeQuote(100.35, 2, 80_000, 4_000), // thin ask for +35bp QQQ
        IWM: makeQuote(99.8, 2, 80_000, 80_000),
      },
    })
    for (const s of [driftedQqq, wideQqq, thinQqq]) {
      const sel = selectObservedP2Candidates({
        policy,
        symbols,
        cm: s.cm,
        c150: s.c150,
        valM: s.valM,
        val150: s.val150,
        atr: s.atr,
        dvol: s.dvol,
        observed: { quotes: s.quotes, windowStats: s.windowStats },
      })
      expect(sel.rqBps).toBeCloseTo(-20, 6)
      expect(sel.side).toBe(-1)
      expect(sel.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
    }

    // 4. Zero-volume or null windowStats QQQ cannot enter validReturns or benchCands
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
    for (const s of [zeroVolQqq, nullStatsQqq]) {
      const sel = selectObservedP2Candidates({
        policy,
        symbols,
        cm: s.cm,
        c150: s.c150,
        valM: s.valM,
        val150: s.val150,
        atr: s.atr,
        dvol: s.dvol,
        observed: { quotes: s.quotes, windowStats: s.windowStats },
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
        // Higher windowDollarVolumeUsd lets QQQ win tie-break over IWM when both dvols are non-finite
        QQQ: makeStats({ retRecentBps: 10, windowVwap: 100.2, windowDollarVolumeUsd: 5_000_000, pathEfficiency: 0.75 }),
        IWM: makeStats({
          retRecentBps: 10,
          windowVwap: 100.15,
          windowDollarVolumeUsd: 2_000_000,
          pathEfficiency: 0.75,
        }),
        // Malformed NaN / Infinity pathEfficiency must reject the candidate
        NVDA: makeStats({ retRecentBps: 10, windowVwap: 100.7, pathEfficiency: Number.NaN }),
        AVGO: makeStats({ retRecentBps: 10, windowVwap: 100.6, pathEfficiency: Number.POSITIVE_INFINITY }),
        // Tiny float overshoot 1 + 1e-12 clips cleanly to 1
        MSFT: makeStats({ retRecentBps: 10, windowVwap: 100.6, pathEfficiency: 1 + 1e-12 }),
      },
    })
    const badAtr = [...scenario.atr]
    const amdIdx = symbols.findIndex((s) => s.symbol === 'AMD')
    const qqqIdx = symbols.findIndex((s) => s.symbol === 'QQQ')
    const iwmIdx = symbols.findIndex((s) => s.symbol === 'IWM')
    const aaplIdx = symbols.findIndex((s) => s.symbol === 'AAPL')
    const amznIdx = symbols.findIndex((s) => s.symbol === 'AMZN')
    badAtr[amdIdx] = Number.NaN
    badAtr[qqqIdx] = -50
    badAtr[aaplIdx] = Number.POSITIVE_INFINITY
    badAtr[amznIdx] = 0

    const badDvol: number[] = [...scenario.dvol]
    badDvol[qqqIdx] = Number.NaN
    badDvol[iwmIdx] = Number.POSITIVE_INFINITY

    const sel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: badAtr,
      dvol: badDvol,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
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
    for (const leg of [...sel.coreLegs, ...sel.etfLegs]) {
      if (leg.pinned) throw new Error('Unexpected pinned fill')
      expect(Number.isFinite(leg.score)).toBe(true)
      expect(leg.score).toBeGreaterThan(0)
    }
  })

  test('rejects missing volatility and sparse paths instead of scoring them as average', () => {
    for (const dir of [1, -1] as const) {
      const s = baseScenario({
        defaultRet30Bps: dir * 15,
        ret30Bps: {
          QQQ: dir * 30,
          AMD: dir * 110,
          NVDA: dir * 105,
          AVGO: dir * 100,
          SMH: dir * 90,
          INTC: dir * 70,
          MSFT: dir * 95,
          AAPL: dir * 85,
          AMZN: dir * 65,
        },
        stats: { AMD: makeStats({ pathEfficiency: null, retRecentBps: null, windowVwap: null }) },
      })
      const invalidAtr = new Map([
        ['NVDA', 0],
        ['AVGO', -50],
        ['SMH', Number.POSITIVE_INFINITY],
        ['MSFT', Number.NaN],
        ['AAPL', 0],
      ])
      const sel = selectObservedP2Candidates({
        ...s,
        policy,
        symbols,
        atr: symbols.map(({ symbol }, i) => invalidAtr.get(symbol) ?? s.atr[i]!),
        observed: s,
      })
      expect(sel.side).toBe(dir)
      expect(sel.coreLegs.map((c) => c.sym)).toEqual(['INTC', 'AMZN'])
      expect(sel.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
    }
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
        observedRanking: s,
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

  test('requires enough distinct approved, well-observed bars for breadth, not executable quotes on every peer', () => {
    const s = baseScenario({
      ret30Bps: { QQQ: 30, AMD: 80, MSFT: 70, INTC: 20 },
      stats: {
        AAPL: makeStats({ pathEfficiency: null }),
        COHR: makeStats({ retRecentBps: Number.NaN }),
        MRVL: makeStats({ windowVwap: 0 }),
      },
      quotes: { INTC: null, NVDA: { ...makeQuote(100.15, 2), midPrice: 101 }, AVGO: makeQuote(101, 2) },
    })
    const visible = new Set(['QQQ', 'AMD', 'MSFT', 'AAPL', 'COHR', 'MRVL', 'NVDA', 'AVGO', 'TSLA'])
    const select = () =>
      selectObservedP2Candidates({
        ...s,
        policy,
        symbols: symbols.map((meta) => (meta.symbol === 'TSLA' ? { ...meta, symbol: 'SPY' } : meta)),
        valM: symbols.map((meta) => visible.has(meta.symbol)),
        observed: s,
      })
    expect(select().side).toBeNull()
    visible.add('INTC')
    expect(select().side).toBe(1)
    expect(select().coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])
  })

  test('keeps 10-day and 30-minute volume separate when breaking benchmark spread ties', () => {
    const s = baseScenario({
      ret30Bps: { QQQ: 30, IWM: 40 },
      stats: { IWM: makeStats({ windowDollarVolumeUsd: 50_000_000 }) },
    })
    const dvol: number[] = [...s.dvol]
    dvol[v52CandidateSymbols.indexOf('QQQ')] = 10_000_000
    dvol[v52CandidateSymbols.indexOf('IWM')] = Number.NaN
    const sel = selectObservedP2Candidates({ ...s, policy, symbols, observed: s, dvol })
    expect(sel.rqBps).toBeCloseTo(30, 6)
  })

  test('keeps a valid contrary benchmark veto active despite account blocks while market failures rotate it', () => {
    for (const dir of [1, -1] as const) {
      const s = baseScenario({
        defaultRet30Bps: dir * 5,
        ret30Bps: { QQQ: -dir * 35, IWM: dir * 25, MU: dir * 80, TSLA: dir * 75 },
        quotes: { QQQ: makeQuote(100 - dir * 0.35, 1) },
      })
      const input = { ...s, policy, symbols, observed: s }
      const blocked = dir === 1 ? 'SHORT' : 'LONG'
      const unblocked = selectObservedP2Candidates({
        ...input,
        eligibleCandidate: (sym, side) => sym !== 'QQQ' || side === blocked,
      })
      expect(unblocked.side).toBeNull()
      const accountBlocked = selectObservedP2Candidates({
        ...input,
        eligibleCandidate: (sym, side) => sym !== 'QQQ' || side !== blocked,
      })
      expect(accountBlocked.rqBps).toBeCloseTo(-dir * 35, 6)
      expect(accountBlocked.side).toBeNull()
      expect(accountBlocked.shortEligibilitySymbols).toEqual([])
      const qqq = v52CandidateSymbols.indexOf('QQQ')
      const invalidStats = (stats: Partial<XenonObservedBarWindowStats>) => ({
        observed: {
          quotes: s.quotes,
          windowStats: s.windowStats.with(qqq, makeStats({ retRecentBps: null, windowVwap: null, ...stats })),
        },
      })
      const thinMoveSide = dir === 1 ? makeQuote(100 - 0.35, 1, 4_000, 80_000) : makeQuote(100 + 0.35, 1, 80_000, 4_000)
      for (const override of [
        { observed: { quotes: s.quotes.with(qqq, thinMoveSide), windowStats: s.windowStats } },
        { atr: s.atr.with(qqq, 0) },
        invalidStats({ pathEfficiency: null }),
        invalidStats({ retRecentBps: dir * 25 }),
        invalidStats({ windowVwap: 100 - dir * 0.7 }),
      ]) {
        const result = selectObservedP2Candidates({ ...input, ...override })
        expect(result.rqBps).toBeCloseTo(dir * 25, 6)
        expect(result.side).toBe(dir)
        expect(result.coreLegs.map((c) => c.sym)).toEqual(['MU', 'TSLA'])
        expect(result.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
        expect(result.netSignalBpsBySymbol.get('MU')).toBeCloseTo(dir * 76, 6)
      }
    }
  })

  test('a filled ETF can still supply validated benchmark evidence but not a new signal or borrow request', () => {
    for (const sign of [1, -1] as const) {
      const s = baseScenario({
        defaultRet30Bps: sign * 5,
        ret30Bps: { QQQ: sign * 35, IWM: -sign * 30, AMD: sign * 110, MSFT: sign * 80 },
      })
      const input = { ...s, policy, symbols, observed: s }
      const initial = selectObservedP2Candidates(input)
      expect(initial.side).toBe(sign)
      expect(initial.etfLegs.map((leg) => leg.sym)).toEqual(['QQQ'])
      const held = {
        ...input,
        pinnedSymbols: new Set(['QQQ']),
        eligibleCandidate: (symbol: string) => symbol !== 'QQQ',
      }
      const continued = selectObservedP2Candidates(held)
      expect(continued.rqBps).toBe(initial.rqBps)
      expect(continued.rqBenchmarkAtr10Bps).toBe(initial.rqBenchmarkAtr10Bps)
      expect(continued.side).toBe(sign)
      expect(continued.coreLegs).toEqual(initial.coreLegs)
      expect(continued.etfLegs).toMatchObject([{ sym: 'QQQ', pinned: true }])
      expect(continued.netSignalBpsBySymbol.has('QQQ')).toBe(false)
      expect(continued.shortEligibilitySymbols).not.toContain('QQQ')

      const missing = selectObservedP2Candidates({
        ...held,
        observed: { ...s, quotes: s.quotes.with(v52CandidateSymbols.indexOf('QQQ'), null) },
      })
      expect(missing.rqBps).toBeCloseTo(-sign * 30, 6)
      expect(missing.side).toBeNull()
    }
  })

  test('does not preflight ETF borrow when a weak benchmark already vetoes a pinned SHORT basket', () => {
    const s = baseScenario({
      defaultRet30Bps: -5,
      ret30Bps: { QQQ: -35, IWM: -5, AMD: -110, MSFT: -80 },
    })
    const input = { ...s, policy, symbols, pinnedSymbols: new Set(['QQQ']) }
    const heldFirst = selectObservedP2Candidates({ ...input, observed: s })
    expect(heldFirst.shortEligibilitySymbols.toSorted()).toEqual(['AMD', 'MSFT'])
    const weakFirst = selectObservedP2Candidates({
      ...input,
      observed: { ...s, quotes: s.quotes.with(v52CandidateSymbols.indexOf('IWM'), makeQuote(99.95, 1)) },
    })
    expect(weakFirst.rqBps).toBeCloseTo(-5, 6)
    expect(weakFirst.side).toBeNull()
    expect(weakFirst.shortEligibilitySymbols).toEqual([])
  })

  test('a flat ETF needs market depth on either side, not account permission, to count as benchmark evidence', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const quote = side === 'LONG' ? makeQuote(100, 1, 500, 50_000) : makeQuote(100, 1, 50_000, 500)
      const s = baseScenario({ ret30Bps: { QQQ: 0, IWM: 30 }, quotes: { QQQ: quote } })
      const input = { ...s, policy, symbols, observed: s }
      const flat = selectObservedP2Candidates(input)
      expect(flat.rqBps).toBe(0)
      expect(flat.side).toBeNull()
      expect(flat.shortEligibilitySymbols).toEqual([])
      const blocked = selectObservedP2Candidates({
        ...input,
        eligibleCandidate: (sym, proposed) => sym !== 'QQQ' || proposed !== side,
      })
      expect(blocked.rqBps).toBe(0)
      expect(blocked.side).toBeNull()
    }
    const bothThin = baseScenario({
      ret30Bps: { QQQ: 0, IWM: 30 },
      quotes: { QQQ: makeQuote(100, 1, 500, 500) },
    })
    expect(selectObservedP2Candidates({ ...bothThin, policy, symbols, observed: bothThin }).rqBps).toBeCloseTo(30, 6)
  })

  test('accepts the exact signed return and net thresholds but not prices a tick below', () => {
    for (const dir of [1, -1] as const) {
      const s = baseScenario({
        defaultRet30Bps: dir * 5,
        ret30Bps: { QQQ: dir * 10, IWM: dir * 8, AMD: dir * 14, AAPL: dir * 13.99 },
      })
      const result = selectObservedP2Candidates({ ...s, policy, symbols, observed: s })
      expect(result.side).toBe(dir)
      expect(result.coreLegs.map((c) => c.sym)).toEqual(['AMD'])
      expect(result.netSignalBpsBySymbol.get('AMD')).toBeCloseTo(dir * 10, 6)
      expect(result.etfLegs).toEqual([])
    }
  })

  test('a duplicate cannot supply missing breadth or consume another slot', () => {
    const s = baseScenario({ defaultRet30Bps: 30 })
    const result = selectObservedP2Candidates({
      ...s,
      policy,
      observed: s,
      symbols: symbols.map((meta) => (meta.symbol === 'AVGO' ? { ...meta, symbol: 'AMD' } : meta)),
      valM: symbols.map((meta) => ['QQQ', 'AMD', 'AVGO', 'AAPL'].includes(meta.symbol)),
    })
    expect(result.side).toBeNull()
  })

  test('passes actual computed direction to eligibleCandidate before ranking and replaces blocked cluster leaders', () => {
    const longScenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: {
        QQQ: 35,
        AMD: 110,
        NVDA: 85,
        MSFT: 95,
      },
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
      observed: { quotes: longScenario.quotes, windowStats: longScenario.windowStats },
      eligibleCandidate: (symbol, side) => {
        longCalls.push([symbol, side])
        return !(symbol === 'AMD' && side === 'LONG')
      },
    })
    expect(longCalls.some(([sym, side]) => sym === 'AMD' && side === 'LONG')).toBe(true)
    expect(longCalls.every(([, side]) => side === 'LONG')).toBe(true)
    expect(longSelection.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'NVDA'])
    expect(longSelection.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])

    // Opposite-side block must NOT disqualify AMD on SHORT, while same-side SHORT block promotes NVDA
    const shortScenario = baseScenario({
      defaultRet30Bps: -20,
      ret30Bps: {
        QQQ: -35,
        AMD: -110,
        NVDA: -85,
        MSFT: -95,
      },
    })
    const shortOppBlock = selectObservedP2Candidates({
      policy,
      symbols,
      cm: shortScenario.cm,
      c150: shortScenario.c150,
      valM: shortScenario.valM,
      val150: shortScenario.val150,
      atr: shortScenario.atr,
      dvol: shortScenario.dvol,
      observed: { quotes: shortScenario.quotes, windowStats: shortScenario.windowStats },
      eligibleCandidate: (symbol, side) => !(symbol === 'AMD' && side === 'LONG'),
    })
    expect(shortOppBlock.coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])

    const shortSameBlockCalls: [string, 'LONG' | 'SHORT'][] = []
    const shortSameBlock = selectObservedP2Candidates({
      policy,
      symbols,
      cm: shortScenario.cm,
      c150: shortScenario.c150,
      valM: shortScenario.valM,
      val150: shortScenario.val150,
      atr: shortScenario.atr,
      dvol: shortScenario.dvol,
      observed: { quotes: shortScenario.quotes, windowStats: shortScenario.windowStats },
      eligibleCandidate: (symbol, side) => {
        shortSameBlockCalls.push([symbol, side])
        return !(symbol === 'AMD' && side === 'SHORT')
      },
    })
    expect(shortSameBlockCalls.some(([sym, side]) => sym === 'AMD' && side === 'SHORT')).toBe(true)
    expect(shortSameBlockCalls.every(([, side]) => side === 'SHORT')).toBe(true)
    expect(shortSameBlock.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'NVDA'])

    // Pinned symbol retains its cluster slot even when eligibleCandidate returns false for it
    const pinnedKept = selectObservedP2Candidates({
      policy,
      symbols,
      cm: longScenario.cm,
      c150: longScenario.c150,
      valM: longScenario.valM,
      val150: longScenario.val150,
      atr: longScenario.atr,
      dvol: longScenario.dvol,
      observed: { quotes: longScenario.quotes, windowStats: longScenario.windowStats },
      pinnedSymbols: new Set(['AMD']),
      eligibleCandidate: (symbol, side) => !(symbol === 'AMD' && side === 'LONG'),
    })
    expect(pinnedKept.coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])
    expect(pinnedKept.netSignalBpsBySymbol.has('AMD')).toBe(false)

    // When all peers in a cluster fail eligibility, no backfill occurs and other clusters keep max 1 leg
    const clusterExhausted = selectObservedP2Candidates({
      policy,
      symbols,
      cm: longScenario.cm,
      c150: longScenario.c150,
      valM: longScenario.valM,
      val150: longScenario.val150,
      atr: longScenario.atr,
      dvol: longScenario.dvol,
      observed: { quotes: longScenario.quotes, windowStats: longScenario.windowStats },
      eligibleCandidate: (symbol) => portfolioRiskClusterForSymbol(symbol) !== 'SEMICONDUCTORS',
    })
    expect(clusterExhausted.coreLegs.map((c) => c.sym)).toEqual(['MSFT'])
    expect(clusterExhausted.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
  })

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

  const openingQuotes = (
    overrides: Readonly<Record<string, XenonObservedQuote | null>> = {},
    defaultSpreadBps = 2,
    defaultBidUsd = 40_000,
    defaultAskUsd = 40_000,
  ): readonly (XenonObservedQuote | null)[] =>
    symbols.map((s) => {
      if (Object.hasOwn(overrides, s.symbol)) return overrides[s.symbol] ?? null
      return makeQuote(100, defaultSpreadBps, defaultBidUsd, defaultAskUsd)
    })

  test('F1 opening rotates hedge, semis, and ETF using side-aware observed quotes with no frozen fallback', () => {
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

    // Legacy frozen bias prefers AAPL hedge, NVDA/INTC semis, QQQ ETF.
    const legacyPlanner = makeOpeningPlanner(true)
    legacyPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    const legacy = legacyPlanner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm, vm, val0: val, valM: val })
    expect(legacy.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F1_MEGA_HEDGE:AAPL',
      'F1_DIR_SEMI:NVDA',
      'F1_DIR_SEMI:INTC',
      'F1_DIR_ETF:QQQ',
    ])

    // Changing only observedOpeningQuotes rotates every slot:
    // - AAPL SHORT hedge disqualified by thin bid depth (even with huge ask depth); META qualifies with tight spread.
    // - AMD/MU beat NVDA/INTC via deeper ask depth and tighter spread; COHR missing quote excluded.
    // - IWM beats QQQ on ask depth/spread.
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

    // When all megacap quotes are missing/stale, F1 emits no hedge (zero frozen fallback).
    const noMegaQuotes = runF1(
      openingQuotes(
        Object.fromEntries(symbols.filter((s) => s.cluster === 'MEGACAP_TECH').map((s) => [s.symbol, null])),
      ),
    )
    expect(noMegaQuotes.some((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')).toBe(false)
  })

  test('F3 opening pair uses side-aware observed quotes, admits live COHR, and honors pinnedSides', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map((s) => {
      if (s.symbol === 'COHR') return 100.9
      if (s.symbol === 'AAPL') return 100.7
      if (s.symbol === 'NVDA') return 100.5
      if (s.symbol === 'TSLA') return 99.1
      if (s.symbol === 'AMD') return 99.3
      if (s.symbol === 'MSFT') return 99.5
      return 100
    })
    const cm = c0
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)

    const runF3 = (
      quotes: readonly (XenonObservedQuote | null)[],
      pinnedSymbols?: ReadonlySet<string>,
      pinnedSides?: ReadonlyMap<string, 'LONG' | 'SHORT'>,
    ) => {
      const planner = makeOpeningPlanner(false)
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
        ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
        ...(pinnedSides === undefined ? {} : { pinnedSides }),
      })
    }

    // COHR (frozen halfSpread=2.5 > maxF3HalfSpreadBps=2.05) enters LONG when live spread is tight & ask deep.
    // TSLA fails SHORT due to thin bid depth (despite deep ask), so AMD takes the SHORT leg.
    const res = runF3(
      openingQuotes({
        COHR: makeQuote(100, 1.5, 5_000, 60_000),
        TSLA: makeQuote(100, 1.5, 4_000, 100_000),
        AMD: makeQuote(100, 1.5, 60_000, 4_000),
        MRVL: null,
      }),
    )
    expect(res.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:COHR',
      'F3_W1A_S:AMD',
    ])

    // Pinned side retains committed fill even when live quote is missing.
    const pinnedRes = runF3(openingQuotes({ COHR: null, TSLA: null }), new Set(['COHR']), new Map([['COHR', 'LONG']]))
    expect(pinnedRes.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:COHR',
      'F3_W1A_S:AMD',
    ])
  })

  test('F3_W1A observed pair selection resolves overlap, single-pair, crossing, and pinned conflicts', () => {
    const o0 = symbols.map(() => 100)
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const nonEtf = symbols.filter((s) => s.cluster !== 'BROAD_INDEX')
    const [A, B, C, D, E, F] = nonEtf.map((s) => s.symbol) as [string, string, string, string, string, string]

    const makeC0 = (prices: Readonly<Record<string, number>>) =>
      symbols.map((s) => (Object.hasOwn(prices, s.symbol) ? prices[s.symbol]! : 100))

    const runF3 = (options: {
      readonly c0: readonly number[]
      readonly quotes: readonly (XenonObservedQuote | null)[]
      readonly eligible?: (symbol: string, side?: 'LONG' | 'SHORT') => boolean
      readonly pinnedSymbols?: ReadonlySet<string>
      readonly pinnedSides?: ReadonlyMap<string, 'LONG' | 'SHORT'>
      readonly prevClose?: readonly number[]
    }) => {
      const planner = makeOpeningPlanner(false)
      if (options.prevClose !== undefined) {
        planner.onSessionStart({
          date: '2026-09-04',
          equityUsd: 93_005.28,
          totalMinutes: 390,
          flattenBeforeCloseMinutes: 5,
          symbols,
          hasPrevDay: true,
          prevDay: { close: [...options.prevClose], rangeBps: symbols.map(() => 200) },
        })
      }
      planner.onBar(0, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0: options.c0,
        val0: val,
        observedOpeningQuotes: options.quotes,
      })
      const sc = planner.exportSessionState().bar0Sc!
      const orders = planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0: options.c0,
        cm: options.c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: options.quotes,
        ...(options.eligible === undefined ? {} : { eligibleCandidate: options.eligible }),
        ...(options.pinnedSymbols === undefined ? {} : { pinnedSymbols: options.pinnedSymbols }),
        ...(options.pinnedSides === undefined ? {} : { pinnedSides: options.pinnedSides }),
      })
      return { orders, sc }
    }

    const fmt = (orders: ReturnType<typeof runF3>['orders']) =>
      orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))

    const dualQuote = makeQuote(100, 1.5, 60_000, 60_000)
    const longOnlyQuote = makeQuote(100, 1.5, 4_000, 60_000)
    const shortOnlyQuote = makeQuote(100, 1.5, 60_000, 4_000)
    const onlyQuotes = (map: Readonly<Record<string, XenonObservedQuote | null>>) =>
      symbols.map((s) => (Object.hasOwn(map, s.symbol) ? (map[s.symbol] ?? null) : null))

    // 1. Long-first greedy overlap conflict: A and B are dual-eligible, C and D are LONG-only with lower scores.
    const overlap = runF3({
      c0: makeC0({ [A]: 101.0, [B]: 100.5, [C]: 99.8, [D]: 99.2 }),
      quotes: onlyQuotes({ [A]: dualQuote, [B]: dualQuote, [C]: longOnlyQuote, [D]: longOnlyQuote }),
    })
    expect(fmt(overlap.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${B}`])

    // 2. Fewer than 4 eligible symbols / only 1 borrow-eligible short -> emit the single valid pair.
    const singleShort = runF3({
      c0: makeC0({ [A]: 101.0, [B]: 100.6, [C]: 99.3 }),
      quotes: onlyQuotes({ [A]: longOnlyQuote, [B]: longOnlyQuote, [C]: shortOnlyQuote }),
      eligible: (sym, side) => side !== 'SHORT' || sym === C,
    })
    expect(fmt(singleShort.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${C}`])

    // 3. Crossed ranking (high-score SHORT-only + low-score LONG-only) -> reject with [].
    const crossed = runF3({
      c0: makeC0({ [A]: 101.0, [B]: 100.7, [C]: 99.4, [D]: 99.1 }),
      quotes: onlyQuotes({ [A]: shortOnlyQuote, [B]: shortOnlyQuote, [C]: longOnlyQuote, [D]: longOnlyQuote }),
    })
    expect(crossed.orders).toEqual([])

    // 4. Exact bar0Sc tie between only eligible LONG and SHORT -> reject with [].
    const tieIdxA = symbols.findIndex((s) => s.symbol === A)
    const tieIdxB = symbols.findIndex((s) => s.symbol === B)
    const tiePrevClose = symbols.map((s) => (s.symbol === A ? 99 : s.symbol === B ? 101 : 100))
    const tieC0 = makeC0({ [A]: 99.9, [B]: 100.1 })
    const tied = runF3({
      c0: tieC0,
      prevClose: tiePrevClose,
      quotes: onlyQuotes({ [A]: longOnlyQuote, [B]: shortOnlyQuote }),
    })
    expect(tied.sc[tieIdxA]).toBe(tied.sc[tieIdxB])
    expect(tied.orders).toEqual([])

    // 5. Partial crossing: outer pair (A, F) is valid while inner (E, B) crosses -> emit only 1 non-crossed pair.
    const partialCross = runF3({
      c0: makeC0({ [A]: 101.2, [B]: 100.8, [E]: 99.5, [F]: 99.0 }),
      quotes: onlyQuotes({ [A]: longOnlyQuote, [B]: shortOnlyQuote, [E]: longOnlyQuote, [F]: shortOnlyQuote }),
    })
    expect(fmt(partialCross.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${F}`])

    // 6. Opposing pinned symbols:
    // 6a. High-rank B pinned SHORT stays SHORT and pairs with higher-score A (LONG).
    const pinnedShortHigh = runF3({
      c0: makeC0({ [A]: 101.0, [B]: 100.6, [C]: 99.5, [D]: 99.0 }),
      quotes: onlyQuotes({ [A]: longOnlyQuote, [B]: null }),
      pinnedSymbols: new Set([B]),
      pinnedSides: new Map([[B, 'SHORT']]),
    })
    expect(fmt(pinnedShortHigh.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${B}`])

    // 6b. Valid opposing pinned A(LONG) + B(SHORT) emits the single valid pair even when others are eligible.
    const opposingPinnedFallback = runF3({
      c0: makeC0({ [A]: 101.0, [B]: 99.0, [C]: 100.5, [D]: 99.5 }),
      quotes: onlyQuotes({ [A]: null, [B]: null, [C]: shortOnlyQuote, [D]: longOnlyQuote }),
      pinnedSymbols: new Set([A, B]),
      pinnedSides: new Map([
        [A, 'LONG'],
        [B, 'SHORT'],
      ]),
    })
    expect(fmt(opposingPinnedFallback.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${B}`])

    // 6c. Inverted opposing pinned A(LONG, low) + B(SHORT, high) -> reject with [].
    const invertedPinned = runF3({
      c0: makeC0({ [A]: 99.0, [B]: 101.0, [C]: 101.5, [D]: 98.5 }),
      quotes: onlyQuotes({ [A]: null, [B]: null, [C]: longOnlyQuote, [D]: shortOnlyQuote }),
      pinnedSymbols: new Set([A, B]),
      pinnedSides: new Map([
        [A, 'LONG'],
        [B, 'SHORT'],
      ]),
    })
    expect(invertedPinned.orders).toEqual([])

    // 6d. Stranded pinned A(LONG) with only 1 eligible short C and no other longs -> pair (A, C).
    const strandedPinned = runF3({
      c0: makeC0({ [A]: 101.0, [C]: 99.0 }),
      quotes: onlyQuotes({ [A]: null, [C]: shortOnlyQuote }),
      pinnedSymbols: new Set([A]),
      pinnedSides: new Map([[A, 'LONG']]),
    })
    expect(fmt(strandedPinned.orders)).toEqual([`F3_W1A_L:${A}`, `F3_W1A_S:${C}`])

    // 7. Equal-score candidates on the same side break ties by observed side liquidity.
    const deepLong = makeQuote(100, 1.0, 4_000, 120_000)
    const thinLong = makeQuote(100, 2.0, 4_000, 20_000)
    const liqTie = runF3({
      c0: makeC0({ [A]: 100.5, [B]: 100.5, [C]: 99.0 }),
      quotes: onlyQuotes({ [A]: thinLong, [B]: deepLong, [C]: shortOnlyQuote }),
    })
    expect(liqTie.sc[tieIdxA]).toBe(liqTie.sc[tieIdxB])
    expect(fmt(liqTie.orders)).toEqual([`F3_W1A_L:${B}`, `F3_W1A_S:${C}`])
  })

  test('F3_W1A observed pair selection matches exhaustive brute-force oracle across seeded admissible sets', () => {
    const o0 = symbols.map(() => 100)
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const pool = symbols.filter((s) => s.cluster !== 'BROAD_INDEX').slice(0, 7)
    const dualQuote = makeQuote(100, 1.5, 60_000, 60_000)
    const longOnlyQuote = makeQuote(100, 1.5, 4_000, 60_000)
    const shortOnlyQuote = makeQuote(100, 1.5, 60_000, 4_000)

    let state = 0x5f3759df
    const nextRand = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) / 0x1_0000_0000
    }

    for (let trial = 0; trial < 80; trial++) {
      const c0 = symbols.map((s) => {
        const idx = pool.findIndex((p) => p.symbol === s.symbol)
        if (idx < 0) return 100
        if (trial % 4 === 0) return 100
        if (trial % 4 === 1) return idx % 2 === 0 ? 100.5 : 99.5
        return Number((98.5 + nextRand() * 3.0).toFixed(4))
      })
      const quotes: (XenonObservedQuote | null)[] = symbols.map(() => null)
      const pinnedSymbols = new Set<string>()
      const pinnedSides = new Map<string, 'LONG' | 'SHORT'>()
      const allowL = new Map<number, boolean>()
      const allowS = new Map<number, boolean>()
      const pinL: number[] = []
      const pinS: number[] = []
      for (const meta of pool) {
        const si = symbols.findIndex((s) => s.symbol === meta.symbol)
        const r = nextRand()
        if (r < 0.08 && pinL.length < 2) {
          pinnedSymbols.add(meta.symbol)
          pinnedSides.set(meta.symbol, 'LONG')
          pinL.push(si)
          allowL.set(si, true)
          allowS.set(si, false)
          quotes[si] = null
        } else if (r < 0.16 && pinS.length < 2) {
          pinnedSymbols.add(meta.symbol)
          pinnedSides.set(meta.symbol, 'SHORT')
          pinS.push(si)
          allowL.set(si, false)
          allowS.set(si, true)
          quotes[si] = null
        } else if (r < 0.4) {
          allowL.set(si, true)
          allowS.set(si, true)
          quotes[si] = dualQuote
        } else if (r < 0.6) {
          allowL.set(si, true)
          allowS.set(si, false)
          quotes[si] = longOnlyQuote
        } else if (r < 0.8) {
          allowL.set(si, false)
          allowS.set(si, true)
          quotes[si] = shortOnlyQuote
        } else {
          allowL.set(si, false)
          allowS.set(si, false)
          quotes[si] = null
        }
      }

      const planner = makeOpeningPlanner(false)
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
      const sc = planner.exportSessionState().bar0Sc!
      const orders = planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm: c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
        pinnedSymbols,
        pinnedSides,
      })

      const poolIdx = pool.map((m) => symbols.findIndex((s) => s.symbol === m.symbol))
      const lCands = poolIdx.filter((si) => allowL.get(si) === true && !pinS.includes(si))
      const sCands = poolIdx.filter((si) => allowS.get(si) === true && !pinL.includes(si))

      let bestK = 0
      let bestSpread = Number.NEGATIVE_INFINITY
      if (pinL.length <= 1 && pinS.length <= 1) {
        const lOpts = pinL.length === 1 ? [pinL[0]!] : lCands
        const sOpts = pinS.length === 1 ? [pinS[0]!] : sCands
        for (const li of lOpts) {
          for (const si of sOpts) {
            if (li === si) continue
            const ls = sc[li]!
            const ss = sc[si]!
            if (!(ls > ss)) continue
            const spread = ls - ss
            if (bestK === 0 || spread > bestSpread + 1e-12) {
              bestK = 1
              bestSpread = spread
            }
          }
        }
      }

      const gotLongs = orders
        .filter((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_L')
        .map((o) => symbols.findIndex((s) => s.symbol === o.symbol))
      const gotShorts = orders
        .filter((o) => o.action === 'ENTER' && o.tag === 'F3_W1A_S')
        .map((o) => symbols.findIndex((s) => s.symbol === o.symbol))
      expect(gotLongs.length).toBe(bestK)
      expect(gotShorts.length).toBe(bestK)
      if (bestK > 0) {
        const gotSpread = sc[gotLongs[0]!]! - sc[gotShorts[0]!]!
        expect(gotSpread).toBeCloseTo(bestSpread, 12)
        expect(sc[gotLongs[0]!]!).toBeGreaterThan(sc[gotShorts[0]!]!)
        expect(pinL.every((p) => gotLongs.includes(p))).toBe(true)
        expect(pinS.every((p) => gotShorts.includes(p))).toBe(true)
      }
    }
  })

  test('F3_W1B_ETF at m=29 rotates ETF on execution-side observed quotes with no frozen fallback', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100)
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const closes0to29 = symbols.map(() => Array.from({ length: 30 }, (_, t) => 100 + (0.3 * (t + 1)) / 30))

    const runW1b = (quotes: readonly (XenonObservedQuote | null)[]) => {
      const planner = makeOpeningPlanner(false)
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      planner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm: c0, vm, val0: val, valM: val })
      return planner.onBar(29, {
        totalMinutes: 390,
        positions: [],
        o0,
        closes0to29,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
      })
    }

    // mktEr > 0 => dAm = -1 (SHORT ETF): bid depth governs. QQQ has thin bid despite huge ask; IWM wins.
    const rotated = runW1b(
      openingQuotes({
        QQQ: makeQuote(100, 0.8, 5_000, 300_000),
        IWM: makeQuote(100, 0.8, 90_000, 5_000),
      }),
    )
    expect(rotated.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.side}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1B_ETF:SHORT:IWM',
    ])

    // Both ETF quotes missing -> no ETF order emitted (zero frozen fallback).
    const missing = runW1b(openingQuotes({ QQQ: null, IWM: null }))
    expect(missing).toEqual([])
  })

  test('F3_W1A observed bar-0 shared ranks prevent array-index ordering on ties without inventing a threshold', () => {
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const dualQuote = makeQuote(100, 1.5, 60_000, 60_000)
    const allDual = symbols.map(() => dualQuote)

    const run = (o0: readonly number[], c0: readonly number[], quotes: readonly (XenonObservedQuote | null)[]) => {
      const planner = makeOpeningPlanner(false)
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
      const sc = planner.exportSessionState().bar0Sc!
      const orders = planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm: c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
      })
      return { sc, orders }
    }

    // 1. All 17 symbols flat at identical prior close 100 -> every score is 0 and zero orders emit.
    const flat17 = run(
      symbols.map(() => 100),
      symbols.map(() => 100),
      allDual,
    )
    expect(flat17.sc.every((s) => s === 0)).toBe(true)
    expect(flat17.orders).toEqual([])

    // 2. All 17 symbols gap uniformly from prior close 100 to 101 -> every score is 0 and zero orders emit.
    const gap17 = run(
      symbols.map(() => 101),
      symbols.map(() => 101),
      allDual,
    )
    expect(gap17.sc.every((s) => s === 0)).toBe(true)
    expect(gap17.orders).toEqual([])

    // 3. Subset tie: only AAPL and NVDA are eligible and share identical bar-0 move while others differ.
    const subsetC0 = symbols.map((s) => (s.symbol === 'AMD' ? 102 : s.symbol === 'MSFT' ? 98 : 100))
    const subsetQuotes = symbols.map((s) => (s.symbol === 'AAPL' || s.symbol === 'NVDA' ? dualQuote : null))
    const subset = run(
      symbols.map(() => 100),
      subsetC0,
      subsetQuotes,
    )
    const aaplIdx = symbols.findIndex((s) => s.symbol === 'AAPL')
    const nvdaIdx = symbols.findIndex((s) => s.symbol === 'NVDA')
    expect(subset.sc[aaplIdx]).toBe(subset.sc[nvdaIdx])
    expect(subset.orders).toEqual([])

    // 4. No invented tie threshold: genuine 1bp difference between AAPL (100.01) and NVDA (100.00) still pairs.
    const tinyC0 = symbols.map((s) => (s.symbol === 'AAPL' ? 100.01 : 100))
    const tiny = run(
      symbols.map(() => 100),
      tinyC0,
      subsetQuotes,
    )
    expect(tiny.sc[aaplIdx]!).toBeGreaterThan(tiny.sc[nvdaIdx]!)
    expect(tiny.orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:AAPL',
      'F3_W1A_S:NVDA',
    ])

    // 5. When 4+ distinct eligible symbols exist, observed F3_W1A emits only the single best pair (max sc[L] - sc[S]).
    const multiC0 = symbols.map((s) => {
      if (s.symbol === 'COHR') return 101.2
      if (s.symbol === 'AAPL') return 100.7
      if (s.symbol === 'NVDA') return 99.5
      if (s.symbol === 'TSLA') return 98.8
      return 100
    })
    const multi = run(
      symbols.map(() => 100),
      multiC0,
      allDual,
    )
    expect(multi.orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:COHR',
      'F3_W1A_S:TSLA',
    ])
  })

  const makeCustomOpeningPlanner = (options: {
    readonly trending: boolean
    readonly histRanges: number[][]
    readonly histDvols?: number[][]
    readonly prevDay?: {
      readonly close: readonly (number | null)[] | null
      readonly rangeBps: readonly (number | null)[] | null
    } | null
    readonly hasPrevDay?: boolean
  }) => {
    const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
    planner.importHistory({
      histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => (options.trending ? 91 + d : 100))),
      histRanges: options.histRanges,
      histDvols:
        options.histDvols ??
        Array.from({ length: 10 }, () =>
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
      hasPrevDay: options.hasPrevDay ?? true,
      prevDay:
        options.prevDay === undefined
          ? {
              close: symbols.map(() => 100),
              rangeBps: options.histRanges.at(-1) ?? null,
            }
          : options.prevDay,
    })
    return planner
  }

  test('F1 opening excludes missing/flat/corrupt range history instead of fabricating 240 or inflating volScale', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const cm = symbols.map((s) => (s.cluster === 'MEGACAP_TECH' ? 99.85 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = openingQuotes({}, 1.0, 60_000, 60_000)

    // 9 symbols have flat/missing history (zero across 10 days -> legacy fabricates 240, inflating volScale from 0.625 to 1.0).
    // AVGO has only 4/10 valid days; NVDA has 6/10 valid days with healthy latest day (control).
    const flatAllTen = new Set(['AAPL', 'AMZN', 'GOOGL', 'MSFT', 'NFLX', 'TSLA', 'AMD', 'COHR', 'MRVL'])
    const histRanges = Array.from({ length: 10 }, (_, day) =>
      symbols.map(({ symbol }) => {
        if (flatAllTen.has(symbol)) return 0
        if (symbol === 'AVGO' && day < 6) return Number.NaN
        if (symbol === 'NVDA' && day < 4) return 0
        return 400
      }),
    )

    const obsPlanner = makeCustomOpeningPlanner({ trending: true, histRanges })
    obsPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    const obsOrders = obsPlanner.onBar(1, {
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
    const obsMetrics = obsPlanner.exportSignalMetrics()
    // True median ATR across healthy symbols is 400 -> volScale = 250 / 400 = 0.625 (not inflated to 1.0 by fake 240s).
    expect(obsMetrics.volScale).toBe(0.625)
    expect(obsMetrics.atr10Bps[v52CandidateSymbols.indexOf('NVDA')]).toBe(400)
    expect(obsMetrics.atr10Bps[v52CandidateSymbols.indexOf('AMD')]).toBeNaN()
    expect(obsMetrics.atr10Bps[v52CandidateSymbols.indexOf('AVGO')]).toBeNaN()
    expect(obsOrders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F1_MEGA_HEDGE:META',
      'F1_DIR_SEMI:INTC',
      'F1_DIR_SEMI:MU',
      'F1_DIR_ETF:QQQ',
    ])

    // Single missing latest day on AMD/AAPL/QQQ excludes them under observed mode.
    const latestZeroRanges = Array.from({ length: 10 }, (_, day) =>
      symbols.map(({ symbol }) => (day === 9 && ['AMD', 'AAPL', 'QQQ'].includes(symbol) ? 0 : 400)),
    )
    const latestZeroPlanner = makeCustomOpeningPlanner({ trending: true, histRanges: latestZeroRanges })
    latestZeroPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    const latestZeroOrders = latestZeroPlanner.onBar(1, {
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
    const latestSyms = latestZeroOrders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))
    expect(latestSyms).not.toContain('AMD')
    expect(latestSyms).not.toContain('AAPL')
    expect(latestSyms).not.toContain('QQQ')
    expect(latestSyms).toContain('IWM')

    // Legacy path remains untouched (still fabricates 240 and inflates volScale to 1.0).
    const legacyPlanner = makeCustomOpeningPlanner({ trending: true, histRanges })
    legacyPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    legacyPlanner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm, vm, val0: val, valM: val })
    expect(legacyPlanner.exportSignalMetrics().volScale).toBe(1.0)
    expect(legacyPlanner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('AMD')]).toBe(240)
  })

  test('observed F1 preserves valid raw low ranges (0 < med <= 20) while P2 enforces > 20bp and admits real CALM ranges', () => {
    const quotes = openingQuotes({}, 1.0, 60_000, 60_000)
    const lowRanges = Array.from({ length: 10 }, () =>
      symbols.map(({ symbol }) => (symbol === 'INTC' || symbol === 'QQQ' ? 18 : 120)),
    )

    // 1. Observed F1 keeps INTC=18 (scoring with 50bp floor > NVDA's 120bp), never inflating INTC to 240.
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const cm = symbols.map((s) => (s.cluster === 'MEGACAP_TECH' ? 99.85 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const f1Planner = makeCustomOpeningPlanner({ trending: true, histRanges: lowRanges })
    f1Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    const f1Orders = f1Planner.onBar(1, {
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
    expect(f1Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('INTC')]).toBe(18)
    expect(f1Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('QQQ')]).toBe(18)
    const semiSyms = f1Orders.filter((o) => o.action === 'ENTER' && o.tag === 'F1_DIR_SEMI').map((o) => o.symbol)
    expect(semiSyms[0]).toBe('INTC')

    // 2. Observed F3_W1A also preserves valid raw 55.3bp ranges (never 240).
    const calmRanges = Array.from({ length: 10 }, () => symbols.map(() => 55.3))
    const f3Planner = makeCustomOpeningPlanner({ trending: false, histRanges: calmRanges })
    f3Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    f3Planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0,
      cm: c0,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
    })
    expect(f3Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('INTC')]).toBe(55.3)
    expect(f3Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('QQQ')]).toBe(55.3)

    // 3. Observed P2 rejects 15bp, 18bp, and 20bp (NaN atr10Bps, excluded from P2 selection).
    const runP2WithRanges = (histRanges: number[][]) => {
      const p2 = baseScenario({
        ret30Bps: { QQQ: 35, IWM: 30, INTC: 95, MSFT: 85, AMD: 40 },
      })
      const p2Planner = p2.makePlanner()
      p2Planner.importHistory({ ...p2Planner.exportHistory(), histRanges })
      p2Planner.onSessionStart({
        date: '2026-09-04',
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols,
        hasPrevDay: true,
        prevDay: { close: symbols.map(() => 99), rangeBps: histRanges.at(-1)! },
      })
      const p2Orders = p2Planner.onBar(180, {
        ...p2,
        totalMinutes: 390,
        positions: [],
        rollingEntry: true,
        observedRanking: p2,
      })
      return { p2Planner, p2Orders }
    }
    for (const belowFloor of [15, 18, 20]) {
      const subFloorRanges = Array.from({ length: 10 }, () =>
        symbols.map(({ symbol }) => (symbol === 'INTC' || symbol === 'QQQ' ? belowFloor : 120)),
      )
      const { p2Planner, p2Orders } = runP2WithRanges(subFloorRanges)
      expect(p2Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('QQQ')]).toBeNaN()
      expect(p2Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('INTC')]).toBeNaN()
      expect(p2Orders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).not.toContain('INTC')
      expect(p2Orders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).not.toContain('QQQ')
    }

    // 4. Observed P2 admits real CALM ranges strictly > 20bp (55.3bp / 60bp) without fabricating 240.
    const realCalmRanges = Array.from({ length: 10 }, () =>
      symbols.map(({ symbol }) => (symbol === 'QQQ' ? 55.3 : symbol === 'INTC' ? 60 : 120)),
    )
    const { p2Planner, p2Orders } = runP2WithRanges(realCalmRanges)
    expect(p2Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('QQQ')]).toBe(55.3)
    expect(p2Planner.exportSignalMetrics().atr10Bps[v52CandidateSymbols.indexOf('INTC')]).toBe(60)
    expect(p2Orders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual(['INTC', 'MSFT', 'QQQ'])
  })

  test('F3_W1A isolates corrupt prevDay/range history from atrCap and bar0Sc rankNorm', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map((s) => {
      if (s.symbol === 'NVDA') return 101.2 // high-vol outlier (350 bps) that must be rejected when healthy atrCap=195
      if (s.symbol === 'AAPL') return 100.8
      if (s.symbol === 'MSFT') return 100.6
      if (s.symbol === 'AMD') return 99.2
      if (s.symbol === 'INTC') return 99.4
      if (s.symbol === 'META') return 100.9 // corrupt range=0
      if (s.symbol === 'AMZN') return 99.1 // corrupt range=0
      return 100
    })
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = openingQuotes({}, 1.0, 60_000, 60_000)

    const corrupt = new Set(['META', 'AMZN', 'COHR', 'MRVL', 'GOOGL', 'NFLX', 'TSLA', 'MU', 'AVGO'])
    const histRanges = Array.from({ length: 10 }, () =>
      symbols.map(({ symbol }) => (corrupt.has(symbol) ? 0 : symbol === 'NVDA' ? 350 : 100)),
    )
    const planner = makeCustomOpeningPlanner({ trending: false, histRanges })
    planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    const state = planner.exportSessionState()
    // Corrupt symbols are excluded from ok0 / bar0Sc instead of shifting healthy peers via fabricated pr=200.
    expect(state.bar0Sc?.[v52CandidateSymbols.indexOf('META')]).toBeNaN()
    expect(Number.isFinite(state.bar0Sc?.[v52CandidateSymbols.indexOf('AAPL')])).toBe(true)

    const orders = planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0,
      cm: c0,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
    })
    const syms = orders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))
    // Healthy non-ETF median ATR is 100 -> atrCap = 195, rejecting NVDA (350) and all corrupt symbols (META/AMZN).
    expect(syms).not.toContain('NVDA')
    expect(syms).not.toContain('META')
    expect(syms).not.toContain('AMZN')
  })

  test('F3_W1B exports observed ATR and dvol10 while excluding zero-range ETFs', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100)
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const closes0to29 = symbols.map(() => Array.from({ length: 30 }, (_, t) => 100 + (0.3 * (t + 1)) / 30))
    const quotes = openingQuotes({}, 0.8, 90_000, 90_000)

    const histRanges = Array.from({ length: 10 }, (_, day) =>
      symbols.map(({ symbol }) => (symbol === 'QQQ' && day === 9 ? 0 : 200)),
    )
    const histDvols = Array.from({ length: 10 }, (_, day) =>
      symbols.map(({ symbol }) =>
        symbol === 'QQQ' ? (day === 9 ? 0 : 500_000_000) : symbol === 'IWM' ? 300_000_000 : 100_000_000,
      ),
    )

    const planner = makeCustomOpeningPlanner({ trending: false, histRanges, histDvols })
    planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
    planner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm: c0, vm, val0: val, valM: val })
    const orders = planner.onBar(29, {
      totalMinutes: 390,
      positions: [],
      o0,
      closes0to29,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
    })
    expect(orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.side}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1B_ETF:SHORT:IWM',
    ])
    const metrics = planner.exportSignalMetrics()
    expect(metrics.atr10Bps[v52CandidateSymbols.indexOf('QQQ')]).toBeNaN()
    expect(metrics.atr10Bps[v52CandidateSymbols.indexOf('IWM')]).toBe(200)
    expect(metrics.dvol10Usd[v52CandidateSymbols.indexOf('QQQ')]).toBe(0)
    expect(metrics.dvol10Usd[v52CandidateSymbols.indexOf('IWM')]).toBe(300_000_000)
  })

  test('observed opening retains an already-filled pinned pair with sides and zero unpinned additions on missing history', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const cm = symbols.map((s) => (s.cluster === 'MEGACAP_TECH' ? 99.85 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = openingQuotes({}, 1.0, 60_000, 60_000)
    const fullRanges = Array.from({ length: 10 }, () => symbols.map(() => 200))

    for (const histRanges of [[], fullRanges.slice(-1)]) {
      const paired = makeCustomOpeningPlanner({ trending: true, histRanges })
      paired.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
      const orders = paired.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
        pinnedSymbols: new Set(['META', 'NVDA']),
        pinnedSides: new Map([
          ['META', 'SHORT'],
          ['NVDA', 'LONG'],
        ]),
      })
      expect(orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.side}:${o.symbol}` : o.tag))).toEqual([
        'F1_MEGA_HEDGE:SHORT:META',
        'F1_DIR_SEMI:LONG:NVDA',
      ])

      const reversed = makeCustomOpeningPlanner({ trending: true, histRanges })
      reversed.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
      expect(
        reversed.onBar(1, {
          totalMinutes: 390,
          positions: [],
          o0,
          c0,
          cm,
          vm,
          val0: val,
          valM: val,
          observedOpeningQuotes: quotes,
          pinnedSymbols: new Set(['META', 'NVDA']),
          pinnedSides: new Map([
            ['META', 'LONG'],
            ['NVDA', 'SHORT'],
          ]),
        }),
      ).toEqual([])
    }
  })

  test('observed opening emits no lone newly tradable orphan from incomplete history', () => {
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const cm = symbols.map((s) => (s.cluster === 'MEGACAP_TECH' ? 99.85 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const quotes = openingQuotes({}, 1.0, 60_000, 60_000)
    const fullRanges = Array.from({ length: 10 }, () => symbols.map(() => 200))
    const runUnpinned = (histRanges: number[][]) => {
      const planner = makeCustomOpeningPlanner({ trending: true, histRanges })
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val, observedOpeningQuotes: quotes })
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

    for (const histRanges of [[], fullRanges.slice(-1)]) {
      expect(runUnpinned(histRanges)).toEqual([])
    }

    // All MEGACAP_TECH corrupt while semis/ETFs are healthy -> no fresh unhedged directional orphan.
    const corruptMegas = fullRanges.map((row, day) =>
      day !== 9 ? row : row.map((v, si) => (symbols[si]!.cluster === 'MEGACAP_TECH' ? 0 : v)),
    )
    expect(runUnpinned(corruptMegas)).toEqual([])

    // All SEMICONDUCTORS and BROAD_INDEX corrupt while megacaps are healthy -> no fresh standalone hedge orphan.
    const corruptDirs = fullRanges.map((row, day) =>
      day !== 9
        ? row
        : row.map((v, si) =>
            symbols[si]!.cluster === 'SEMICONDUCTORS' || symbols[si]!.cluster === 'BROAD_INDEX' ? 0 : v,
          ),
    )
    expect(runUnpinned(corruptDirs)).toEqual([])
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
    expect(computeObservedAtr10Bps([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([15, 15, 15, 15, 15, 15, 15, 15, 15, 15], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([18, 18, 18, 18, 18, 18, 18, 18, 18, 18], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([20, 20, 20, 20, 20, 20, 20, 20, 20, 20], 10)).toBeUndefined()
    expect(computeObservedAtr10Bps([20.01, 20.01, 20.01, 20.01, 20.01, 20.01, 20.01, 20.01, 20.01, 20.01], 10)).toBe(
      20.01,
    )
    expect(computeObservedAtr10Bps([55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3], 10)).toBe(55.3)
    expect(computeObservedAtr10Bps([100, 120, 140, 160, 180, 200, 220, 240, 260, 280], 10)).toBe(190)
    expect(computeObservedRawAtr10Bps([180, 180, 180], 10)).toBeUndefined()
    expect(computeObservedRawAtr10Bps([180, 180, 180, 180, 180, 180, 180, 180, 180, 0], 10)).toBeUndefined()
    expect(computeObservedRawAtr10Bps([0, 0, 0, 0, 0, 0, 180, 180, 180, 180], 10)).toBeUndefined()
    expect(computeObservedRawAtr10Bps([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10)).toBeUndefined()
    expect(computeObservedRawAtr10Bps([15, 15, 15, 15, 15, 15, 15, 15, 15, 15], 10)).toBe(15)
    expect(computeObservedRawAtr10Bps([18, 18, 18, 18, 18, 18, 18, 18, 18, 18], 10)).toBe(18)
    expect(computeObservedRawAtr10Bps([20, 20, 20, 20, 20, 20, 20, 20, 20, 20], 10)).toBe(20)
    expect(computeObservedRawAtr10Bps([55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3, 55.3], 10)).toBe(55.3)
  })

  test('enforces exact LONG and SHORT boundaries from OBSERVED_P2_RANKING_CONFIG', () => {
    // Net signal boundary: 14bp gross - 2 * 2bp spread = 10bp net (exact pass); 13.99bp gross fails.
    const exactLongQuote = makeQuote(100.14, 2, 10_000, 5_000)
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.14,
        quote: exactLongQuote,
        windowStats: { ...validStats, windowVwap: 100.14 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.1399,
        quote: makeQuote(100.1399, 2, 10_000, 5_000),
        windowStats: { ...validStats, windowVwap: 100.1399 },
        atrBps: 180,
      }),
    ).toContain('10bp')

    // SHORT symmetric net signal boundary and bid-side depth check.
    const exactShortQuote = makeQuote(99.86, 2, 5_000, 10_000)
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        startClose: 100,
        endClose: 99.86,
        quote: exactShortQuote,
        windowStats: { ...validStats, windowVwap: 99.86 },
        atrBps: 180,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        startClose: 100,
        endClose: 99.86,
        quote: makeQuote(99.86, 2, 4_999.99, 100_000),
        windowStats: { ...validStats, windowVwap: 99.86 },
        atrBps: 180,
      }),
    ).toContain('liquidity')

    // Vol-normalized boundary: 15bp net / 300bp ATR = 0.05 (exact pass); 301bp ATR fails.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.19,
        quote: makeQuote(100.19, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.19 },
        atrBps: 300,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.19,
        quote: makeQuote(100.19, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.19 },
        atrBps: 301,
      }),
    ).toContain('volatility')
    for (const subFloorAtr of [15, 20]) {
      expect(
        observedP2ContinuationRejection({
          symbol: 'AMD',
          side: 'LONG',
          startClose: 100,
          endClose: 100.19,
          quote: makeQuote(100.19, 2, 10_000, 10_000),
          windowStats: { ...validStats, windowVwap: 100.19 },
          atrBps: subFloorAtr,
        }),
      ).toContain('volatility')
    }
    for (const validLowAtr of [20.01, 55.3]) {
      expect(
        observedP2ContinuationRejection({
          symbol: 'AMD',
          side: 'LONG',
          startClose: 100,
          endClose: 100.19,
          quote: makeQuote(100.19, 2, 10_000, 10_000),
          windowStats: { ...validStats, windowVwap: 100.19 },
          atrBps: validLowAtr,
        }),
      ).toBeUndefined()
    }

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
        startClose: 23.85,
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
        startClose: 23.8,
        endClose: 24,
        quote: overSpreadQuote,
        windowStats: { ...validStats, windowVwap: 24 },
        atrBps: 180,
      }),
    ).toContain('spread')

    // Drift bounds: 35bp abs and -10bp adverse.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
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
        startClose: 100,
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
        startClose: 100,
        endClose: 100.2,
        quote: makeQuote(100.09, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.2 },
        atrBps: 180,
      }),
    ).toContain('drift')

    // Recent reversal and VWAP offset bounds.
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.2,
        quote: makeQuote(100.2, 2, 10_000, 10_000),
        windowStats: { ...validStats, retRecentBps: -8.01, windowVwap: 100.2 },
        atrBps: 180,
      }),
    ).toContain('reversal')
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.2,
        quote: makeQuote(100.2, 2, 10_000, 10_000),
        windowStats: { ...validStats, windowVwap: 100.26 },
        atrBps: 180,
      }),
    ).toContain('VWAP')
  })

  test('keeps Dec 29 P2 rqBps anchored at QQQ (+3.4bp) across own cooldown and borrow blocks', () => {
    const s = baseScenario({
      defaultRet30Bps: 8.2,
      ret30Bps: { QQQ: 3.4, IWM: -13.5 },
    })
    const input = { ...s, policy, symbols, observed: s }
    const clean = selectObservedP2Candidates(input)
    const qqqLongBlocked = selectObservedP2Candidates({
      ...input,
      eligibleCandidate: (symbol, side) => !(symbol === 'QQQ' && side === 'LONG'),
    })
    const qqqAndIwmBlocked = selectObservedP2Candidates({
      ...input,
      eligibleCandidate: (symbol, side) =>
        !(symbol === 'QQQ' && side === 'LONG') && !(symbol === 'IWM' && side === 'SHORT'),
    })

    for (const result of [clean, qqqLongBlocked, qqqAndIwmBlocked]) {
      expect(result.rqBps).toBeCloseTo(3.4, 6)
      expect(result.side).toBeNull()
      expect(result.coreLegs).toEqual([])
      expect(result.etfLegs).toEqual([])
      expect(result.shortEligibilitySymbols).toEqual([])
    }
  })

  test('keeps P2 market axis invariant to account eligibility while honoring benchmark vetoes and market failures', () => {
    // 1. Headwind veto: QQQ -35bp vetoes +25bp IWM even when QQQ SHORT is blocked by account/borrow.
    const vetoScenario = baseScenario({
      defaultRet30Bps: 5,
      ret30Bps: { QQQ: -35, IWM: 25, MU: 80, TSLA: 75 },
      quotes: { QQQ: makeQuote(99.65, 1) },
    })
    const vetoInput = { ...vetoScenario, policy, symbols, observed: vetoScenario }
    const vetoBaseline = selectObservedP2Candidates(vetoInput)
    const vetoShortBlocked = selectObservedP2Candidates({
      ...vetoInput,
      eligibleCandidate: (symbol, side) => !(symbol === 'QQQ' && side === 'SHORT'),
    })
    expect(vetoBaseline.rqBps).toBeCloseTo(-35, 6)
    expect(vetoBaseline.side).toBeNull()
    expect(vetoShortBlocked.rqBps).toBeCloseTo(-35, 6)
    expect(vetoShortBlocked.rqBenchmarkAtr10Bps).toBe(vetoBaseline.rqBenchmarkAtr10Bps)
    expect(vetoShortBlocked.side).toBeNull()
    expect(vetoShortBlocked.shortEligibilitySymbols).toEqual([])

    // 2. Admitted SHORT: unshortable QQQ keeps rqBps/ATR/direction anchored to QQQ and substitutes IWM as ETF leg.
    const shortScenario = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: -35, IWM: -25, AMD: -110, MSFT: -95 },
    })
    const qqqIdx = symbols.findIndex((meta) => meta.symbol === 'QQQ')
    const shortAtr = shortScenario.atr.with(qqqIdx, 180)
    const shortInput = { ...shortScenario, atr: shortAtr, policy, symbols, observed: shortScenario }
    const shortQqqBlocked = selectObservedP2Candidates({
      ...shortInput,
      eligibleCandidate: (symbol, side) => !(symbol === 'QQQ' && side === 'SHORT'),
    })
    expect(shortQqqBlocked.rqBps).toBeCloseTo(-35, 6)
    expect(shortQqqBlocked.rqBenchmarkAtr10Bps).toBe(180)
    expect(shortQqqBlocked.side).toBe(-1)
    expect(shortQqqBlocked.coreLegs.map((leg) => leg.sym)).toEqual(['AMD', 'MSFT'])
    expect(shortQqqBlocked.etfLegs.map((leg) => leg.sym)).toEqual(['IWM'])
    expect(shortQqqBlocked.shortEligibilitySymbols).not.toContain('QQQ')
    expect(shortQqqBlocked.shortEligibilitySymbols).toContain('IWM')

    const shortBothEtfsBlocked = selectObservedP2Candidates({
      ...shortInput,
      eligibleCandidate: (symbol, side) => !(side === 'SHORT' && (symbol === 'QQQ' || symbol === 'IWM')),
    })
    expect(shortBothEtfsBlocked.rqBps).toBeCloseTo(-35, 6)
    expect(shortBothEtfsBlocked.rqBenchmarkAtr10Bps).toBe(180)
    expect(shortBothEtfsBlocked.side).toBe(-1)
    expect(shortBothEtfsBlocked.coreLegs.map((leg) => leg.sym)).toEqual(['AMD', 'MSFT'])
    expect(shortBothEtfsBlocked.etfLegs).toEqual([])
    expect(shortBothEtfsBlocked.shortEligibilitySymbols).not.toContain('QQQ')
    expect(shortBothEtfsBlocked.shortEligibilitySymbols).not.toContain('IWM')

    // 3. Negative market-failure cases STILL disqualify QQQ as benchmark.
    const posThin = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: 35, IWM: -20, AMD: -80, MSFT: -70 },
      quotes: { QQQ: makeQuote(100.35, 2, 80_000, 4_999) },
    })
    expect(selectObservedP2Candidates({ ...posThin, policy, symbols, observed: posThin }).rqBps).toBeCloseTo(-20, 6)

    const negThin = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: -35, IWM: 20, AMD: 80, MSFT: 70 },
      quotes: { QQQ: makeQuote(99.65, 2, 4_999, 80_000) },
    })
    expect(selectObservedP2Candidates({ ...negThin, policy, symbols, observed: negThin }).rqBps).toBeCloseTo(20, 6)

    const flatBothThin = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 0, IWM: 30, AMD: 80, MSFT: 70 },
      quotes: { QQQ: makeQuote(100, 2, 4_999, 4_999) },
    })
    expect(selectObservedP2Candidates({ ...flatBothThin, policy, symbols, observed: flatBothThin }).rqBps).toBeCloseTo(
      30,
      6,
    )
  })

  test('filters unfundable SHORT ETFs from shortEligibilitySymbols while probing backup ETFs at etfProbeCap', () => {
    const s = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: -35, IWM: -25, AMD: -110, MSFT: -95 },
    })
    const qqqIdx = symbols.findIndex((meta) => meta.symbol === 'QQQ')
    const atr = s.atr.with(qqqIdx, 180)
    const runPlanner = (
      eligibleObservedP2Order: (order: { readonly symbol: string; readonly notionalMicros: bigint }) => boolean,
    ) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, () => symbols.map(() => 100)),
        histRanges: Array.from({ length: 10 }, () => symbols.map((meta) => (meta.symbol === 'QQQ' ? 180 : 200))),
        histDvols: Array.from({ length: 10 }, () =>
          symbols.map((meta) =>
            meta.symbol === 'QQQ' ? 500_000_000 : meta.symbol === 'IWM' ? 300_000_000 : 100_000_000,
          ),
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
        prevDay: {
          close: symbols.map(() => 100),
          rangeBps: symbols.map((meta) => (meta.symbol === 'QQQ' ? 180 : 200)),
        },
      })
      const orders = planner.onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: s.cm,
        c150: s.c150,
        valM: s.valM,
        val150: s.val150,
        observedRanking: { quotes: s.quotes, windowStats: s.windowStats },
        eligibleObservedP2Order,
      })
      return { orders, selection: planner.exportObservedP2()! }
    }

    const noneFundable = runPlanner(() => false)
    expect(noneFundable.orders).toEqual([])
    expect(noneFundable.selection.rqBps).toBeCloseTo(-35, 6)
    expect(noneFundable.selection.rqBenchmarkAtr10Bps).toBe(180)
    expect(noneFundable.selection.side).toBe(-1)
    expect(noneFundable.selection.shortEligibilitySymbols).toEqual([])

    const etfsBlocked = runPlanner((order) => portfolioRiskClusterForSymbol(order.symbol) !== 'BROAD_INDEX')
    expect(etfsBlocked.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT'])
    expect(etfsBlocked.selection.rqBps).toBeCloseTo(-35, 6)
    expect(etfsBlocked.selection.side).toBe(-1)
    expect(etfsBlocked.selection.shortEligibilitySymbols).not.toContain('QQQ')
    expect(etfsBlocked.selection.shortEligibilitySymbols).not.toContain('IWM')
    expect(etfsBlocked.selection.shortEligibilitySymbols).toContain('AMD')
    expect(etfsBlocked.selection.shortEligibilitySymbols).toContain('MSFT')

    // When QQQ is rejected and two core legs leave < $40k for the ETF slot, IWM must still be probed
    // at etfProbeCap ($45k * volScale), not rejected based on the residual budget share alone.
    const backupEtfProbe = runPlanner((order) => {
      if (order.symbol === 'QQQ') return false
      if (order.symbol === 'IWM') return order.notionalMicros >= 40_000_000_000n
      return true
    })
    expect(backupEtfProbe.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT'])
    expect(backupEtfProbe.selection.rqBps).toBeCloseTo(-35, 6)
    expect(backupEtfProbe.selection.shortEligibilitySymbols).not.toContain('QQQ')
    expect(backupEtfProbe.selection.shortEligibilitySymbols).toContain('IWM')
    expect(atr[qqqIdx]).toBe(180)
  })

  test('XenonIntradayCorePlanner keeps rqBps, ATR, and side invariant across P3 preferIndependent, pins, and funding rejects', () => {
    const s = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: -35, IWM: -25, AMD: -110, NVDA: -95, MSFT: -90 },
    })
    const runPlanner = (input: {
      readonly eligibleCandidate?: (symbol: string, side?: 'LONG' | 'SHORT') => boolean
      readonly pinnedSymbols?: ReadonlySet<string>
      readonly eligibleObservedP2Order?: (order: { readonly symbol: string }) => boolean
      readonly preferIndependent?: NonNullable<Parameters<typeof selectObservedP2Candidates>[0]['preferIndependent']>
    }) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, () => symbols.map(() => 100)),
        histRanges: Array.from({ length: 10 }, () => symbols.map((meta) => (meta.symbol === 'QQQ' ? 180 : 200))),
        histDvols: Array.from({ length: 10 }, () =>
          symbols.map((meta) =>
            meta.symbol === 'QQQ' ? 500_000_000 : meta.symbol === 'IWM' ? 300_000_000 : 100_000_000,
          ),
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
        prevDay: {
          close: symbols.map(() => 100),
          rangeBps: symbols.map((meta) => (meta.symbol === 'QQQ' ? 180 : 200)),
        },
      })
      const orders = planner.onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: s.cm,
        c150: s.c150,
        valM: s.valM,
        val150: s.val150,
        observedRanking: { quotes: s.quotes, windowStats: s.windowStats },
        ...(input.eligibleCandidate === undefined ? {} : { eligibleCandidate: input.eligibleCandidate }),
        ...(input.pinnedSymbols === undefined ? {} : { pinnedSymbols: input.pinnedSymbols }),
        ...(input.eligibleObservedP2Order === undefined
          ? {}
          : { eligibleObservedP2Order: input.eligibleObservedP2Order }),
        ...(input.preferIndependent === undefined ? {} : { preferIndependent: input.preferIndependent }),
      })
      return { orders, selection: planner.exportObservedP2()! }
    }

    const preferNvdaOverAmd: Parameters<typeof selectObservedP2Candidates>[0]['preferIndependent'] = (slots) =>
      slots.map((slot) =>
        slot.leader.sym === 'AMD' ? (slot.alternatives.find((alt) => alt.sym === 'NVDA') ?? slot.leader) : slot.leader,
      )

    const variants = [
      runPlanner({}),
      runPlanner({ eligibleCandidate: (sym, side) => !(sym === 'QQQ' && side === 'SHORT') }),
      runPlanner({ pinnedSymbols: new Set(['QQQ']) }),
      runPlanner({
        eligibleCandidate: (sym, side) => !(sym === 'QQQ' && side === 'SHORT'),
        preferIndependent: preferNvdaOverAmd,
        eligibleObservedP2Order: (order) => order.symbol !== 'NVDA',
      }),
    ]
    for (const { selection } of variants) {
      expect(selection.rqBps).toBeCloseTo(-35, 6)
      expect(selection.rqBenchmarkAtr10Bps).toBe(180)
      expect(selection.side).toBe(-1)
    }
    expect(variants[1]!.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
    expect(variants[2]!.orders.map((order) => order.symbol)).toEqual(['QQQ', 'AMD', 'MSFT'])
    expect(variants[3]!.orders.map((order) => order.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])
  })
})

describe('selectObservedP2Candidates technical completeness tie-breaking', () => {
  test('real economics (score, netRet30Bps, spreadBps, sideTobUsd) strictly outrank technical completeness', () => {
    // 1. Higher score / netRet30Bps wins over 14/14 completeness even for 13/14, 5/14, or unobserved leaders.
    const untied = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 25, AMD: 110, AVGO: 60, MSFT: 90 },
      quotes: {
        AVGO: makeQuote(100.6, 8, 60_000, 60_000),
        IWM: makeQuote(100.25, 8, 60_000, 60_000),
      },
    })
    for (const leaderCompleteness of [
      { readyCount: 13, expectedCount: 14 },
      { readyCount: 5, expectedCount: 14 },
      null,
    ]) {
      const technicalCompleteness = symbols.map(({ symbol }) => {
        if (symbol === 'AVGO' || symbol === 'IWM') return { readyCount: 14, expectedCount: 14 }
        if (symbol === 'AMD' || symbol === 'QQQ') return leaderCompleteness
        return null
      })
      const result = selectObservedP2Candidates({
        ...untied,
        policy,
        symbols,
        observed: { ...untied, technicalCompleteness },
      })
      expect(result.rqBps).toBeCloseTo(35, 6)
      expect(result.side).toBe(1)
      expect(result.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'MSFT'])
      expect(result.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    }

    // 2. When score, netRet30Bps, and spreadBps are identical, deeper sideTobUsd strictly beats 14/14 completeness.
    // Both $200k and $50k exceed 15 * policy.minOrderNotionalUsd ($45k), so liqFactor === 1.0 for both.
    const tobScenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, AMD: 80, AVGO: 80, MSFT: 90 },
      quotes: {
        AMD: makeQuote(100.8, 2, 50_000, 50_000),
        AVGO: makeQuote(100.8, 2, 200_000, 200_000),
      },
    })
    const tobCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AMD') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AVGO') return { readyCount: 13, expectedCount: 14 }
      return null
    })
    const tobResult = selectObservedP2Candidates({
      ...tobScenario,
      policy,
      symbols,
      observed: { ...tobScenario, technicalCompleteness: tobCompleteness },
    })
    const amdTob = tobResult.rankedCoreCandidates.find((l) => l.sym === 'AMD')!
    const avgoTob = tobResult.rankedCoreCandidates.find((l) => l.sym === 'AVGO')!
    expect(amdTob.pinned).toBe(false)
    expect(avgoTob.pinned).toBe(false)
    if (!amdTob.pinned && !avgoTob.pinned) {
      expect(avgoTob.score).toBe(amdTob.score)
      expect(avgoTob.netRet30Bps).toBe(amdTob.netRet30Bps)
      expect(avgoTob.spreadBps).toBe(amdTob.spreadBps)
      expect(avgoTob.sideTobUsd).toBeGreaterThan(amdTob.sideTobUsd)
    }
    expect(tobResult.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AVGO'])

    // 3. Tighter spreadBps (with equal raw return) beats 14/14 completeness even with higher si.
    const spreadScenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, AMD: 60, AVGO: 60, MSFT: 90 },
      quotes: {
        AMD: makeQuote(100.6, 10, 60_000, 60_000),
        AVGO: makeQuote(100.6, 2, 60_000, 60_000),
      },
    })
    const spreadCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AMD') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AVGO') return { readyCount: 13, expectedCount: 14 }
      return null
    })
    const spreadResult = selectObservedP2Candidates({
      ...spreadScenario,
      policy,
      symbols,
      observed: { ...spreadScenario, technicalCompleteness: spreadCompleteness },
    })
    expect(spreadResult.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AVGO'])
  })

  test('economically indistinguishable peers break ties by verified technical readiness without moving Pass 1 benchmark', () => {
    // AMD (si=1) ties AVGO (si=3) in SEMICONDUCTORS; IWM (si=7) ties QQQ (si=14) in BROAD_INDEX.
    const s = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 35, AMD: 80, AVGO: 80, MSFT: 90 },
    })
    const baseline = selectObservedP2Candidates({ ...s, policy, symbols, observed: s })
    expect(baseline.rqBps).toBeCloseTo(35, 6)
    expect(baseline.side).toBe(1)
    expect(baseline.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AMD'])
    expect(baseline.etfLegs.map((l) => l.sym)).toEqual(['IWM'])

    const technicalCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AVGO' || symbol === 'QQQ') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AMD') return { readyCount: 13, expectedCount: 14 }
      if (symbol === 'IWM') return { readyCount: 2, expectedCount: 14 }
      return null
    })
    const treated = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { ...s, technicalCompleteness },
    })
    // Pass 1 benchmark/direction is strictly unchanged (still QQQ at +35bp via higher dvol).
    expect(treated.rqBps).toBeCloseTo(baseline.rqBps!, 6)
    expect(treated.rqBenchmarkAtr10Bps).toBe(baseline.rqBenchmarkAtr10Bps)
    expect(treated.side).toBe(baseline.side)
    // Pass 2 picks AVGO (14/14) over tied AMD (13/14) and QQQ (14/14) over tied IWM (2/14).
    expect(treated.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AVGO'])
    expect(treated.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    // Gapped/unobserved peers are NOT vetoed.
    expect(treated.rankedCoreCandidates.map((l) => l.sym)).toContain('AMD')
    expect(treated.rankedEtfCandidates.map((l) => l.sym)).toEqual(['QQQ', 'IWM'])
  })

  test('orders partial completeness monotonically (14/14 > 6/14 > 5/14 > 2/14 > 0/14) on economically indistinguishable peers', () => {
    const s = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 30, NVDA: 80, AMD: 80, AVGO: 80, INTC: 80, MU: 80 },
    })
    const counts: Readonly<Record<string, { readonly readyCount: number; readonly expectedCount: number } | null>> = {
      MU: { readyCount: 14, expectedCount: 14 },
      INTC: { readyCount: 6, expectedCount: 14 },
      AVGO: { readyCount: 5, expectedCount: 14 },
      AMD: { readyCount: 2, expectedCount: 14 },
      NVDA: null,
    }
    const technicalCompleteness = symbols.map(({ symbol }) => counts[symbol] ?? null)
    const result = selectObservedP2Candidates({
      ...s,
      policy,
      symbols,
      observed: { ...s, technicalCompleteness },
    })
    const semiOrder = result.rankedCoreCandidates.filter((l) => l.cluster === 'SEMICONDUCTORS').map((l) => l.sym)
    expect(semiOrder.slice(0, 5)).toEqual(['MU', 'INTC', 'AVGO', 'AMD', 'NVDA'])
  })

  test('protects early all-available warmup (13/13) over gapped (5/13) and unobserved (null) on ties while keeping economics first', () => {
    const tied = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 30, AMD: 80, AVGO: 80, INTC: 80 },
    })
    // At m=45, RV60 is legitimately WARMING so expectedCount is 13.
    const technicalCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'INTC' || symbol === 'AVGO') return { readyCount: 13, expectedCount: 13 }
      if (symbol === 'AMD') return { readyCount: 5, expectedCount: 13 }
      return null
    })
    const tiedResult = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness },
    })
    const tiedSemis = tiedResult.rankedCoreCandidates.filter((l) => l.cluster === 'SEMICONDUCTORS').map((l) => l.sym)
    // Both AVGO (si=3) and INTC (si=6) are 13/13; true tie preserves si order, and both beat AMD (5/13).
    expect(symbols.findIndex((m) => m.symbol === 'AVGO')).toBeLessThan(symbols.findIndex((m) => m.symbol === 'INTC'))
    expect(tiedSemis.slice(0, 3)).toEqual(['AVGO', 'INTC', 'AMD'])
    expect(tiedResult.coreLegs[0]?.sym).toBe('AVGO')

    // Stronger economics on AMD (120bp vs 80bp) strictly outranks 13/13 warmup readiness on AVGO/INTC.
    const untied = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 30, AMD: 120, AVGO: 80, INTC: 80 },
    })
    const untiedResult = selectObservedP2Candidates({
      ...untied,
      policy,
      symbols,
      observed: { ...untied, technicalCompleteness },
    })
    expect(untiedResult.coreLegs[0]?.sym).toBe('AMD')
  })

  test('preserves SHORT direction, Pass 1 benchmark, and full shortEligibilitySymbols across tied and untied shorts', () => {
    const tied = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: -35, IWM: -35, AMD: -80, AVGO: -80, MSFT: -95 },
    })
    const tiedCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AVGO' || symbol === 'QQQ') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AMD') return { readyCount: 5, expectedCount: 14 }
      if (symbol === 'IWM') return { readyCount: 2, expectedCount: 14 }
      return null
    })
    const tiedResult = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness: tiedCompleteness },
    })
    expect(tiedResult.rqBps).toBeCloseTo(-35, 6)
    expect(tiedResult.side).toBe(-1)
    expect(tiedResult.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AVGO'])
    expect(tiedResult.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    expect(tiedResult.shortEligibilitySymbols).toContain('AVGO')
    expect(tiedResult.shortEligibilitySymbols).toContain('AMD')
    expect(tiedResult.shortEligibilitySymbols).toContain('IWM')
    expect(tiedResult.shortEligibilitySymbols).toContain('QQQ')

    // Untied shorts: stronger AMD (-120bp, 13/14) and QQQ (-35bp, 2/14) beat weaker 14/14 peers.
    const untied = baseScenario({
      defaultRet30Bps: -15,
      ret30Bps: { QQQ: -35, IWM: -25, AMD: -120, AVGO: -70, MSFT: -95 },
    })
    const untiedCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AVGO' || symbol === 'IWM') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AMD') return { readyCount: 13, expectedCount: 14 }
      if (symbol === 'QQQ') return { readyCount: 2, expectedCount: 14 }
      return null
    })
    const untiedResult = selectObservedP2Candidates({
      ...untied,
      policy,
      symbols,
      observed: { ...untied, technicalCompleteness: untiedCompleteness },
    })
    expect(untiedResult.rqBps).toBeCloseTo(-35, 6)
    expect(untiedResult.side).toBe(-1)
    expect(untiedResult.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'MSFT'])
    expect(untiedResult.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    expect(untiedResult.shortEligibilitySymbols).toContain('AMD')
    expect(untiedResult.shortEligibilitySymbols).toContain('AVGO')
    expect(untiedResult.shortEligibilitySymbols).toContain('QQQ')
    expect(untiedResult.shortEligibilitySymbols).toContain('IWM')
  })

  test('preserves true ties, no vetoes, ineligible fallbacks, pinned continuations, and malformed/mismatched completeness', () => {
    const tied = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 35, AMD: 80, AVGO: 80, MSFT: 90, INTC: 80, MU: 80, NVDA: 80 },
    })
    const baseline = selectObservedP2Candidates({ ...tied, policy, symbols, observed: tied })

    // All null -> identical to baseline.
    const allNull = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness: symbols.map(() => null) },
    })
    expect(allNull.coreLegs.map((l) => l.sym)).toEqual(baseline.coreLegs.map((l) => l.sym))
    expect(allNull.etfLegs.map((l) => l.sym)).toEqual(baseline.etfLegs.map((l) => l.sym))

    // Equal 14/14 on tied AMD (si=1) and AVGO (si=3) preserves si order behind MSFT (90bp).
    const allComplete = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness: symbols.map(() => ({ readyCount: 14, expectedCount: 14 })) },
    })
    expect(allComplete.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AMD'])
    expect(allComplete.etfLegs.map((l) => l.sym)).toEqual(['IWM'])

    // Tied complete peer AVGO fails eligibleCandidate -> gapped AMD fills slot behind MSFT (90bp).
    const technicalCompleteness = symbols.map(({ symbol }) => {
      if (symbol === 'AVGO') return { readyCount: 14, expectedCount: 14 }
      if (symbol === 'AMD') return { readyCount: 5, expectedCount: 14 }
      return null
    })
    const avgoIneligible = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness },
      eligibleCandidate: (sym) => sym !== 'AVGO',
    })
    expect(avgoIneligible.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AMD'])

    // Pinned gapped AMD is never displaced by tied complete AVGO.
    const amdPinned = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness },
      pinnedSymbols: new Set(['AMD']),
    })
    expect(amdPinned.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'MSFT'])
    expect(amdPinned.rankedCoreCandidates[0]?.pinned).toBe(true)
    expect(amdPinned.rankedCoreCandidates[0]?.sym).toBe('AMD')

    // Malformed completeness normalizes to unobserved (0/14) so valid 1/14 AVGO beats malformed AMD on a tie.
    const malformed = symbols.map(({ symbol }) => {
      if (symbol === 'AMD') return { readyCount: 15, expectedCount: 14 } // ready > expected
      if (symbol === 'AVGO') return { readyCount: 1, expectedCount: 14 }
      if (symbol === 'INTC') return { readyCount: -1, expectedCount: 14 } // negative
      if (symbol === 'MU') return { readyCount: Number.NaN, expectedCount: 14 } // NaN
      if (symbol === 'NVDA') return { readyCount: 15, expectedCount: 15 } // expected > 14
      return null
    })
    const malformedResult = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness: malformed },
    })
    expect(malformedResult.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AVGO'])

    const mismatched = selectObservedP2Candidates({
      ...tied,
      policy,
      symbols,
      observed: { ...tied, technicalCompleteness: malformed.slice(0, -1) },
    })
    expect(mismatched.rqBps).toBeNull()
    expect(mismatched.side).toBeNull()
    expect(mismatched.coreLegs).toEqual([])
    expect(mismatched.etfLegs).toEqual([])
  })
})

describe('V60 observed P2 cost-adjusted cross-role priority and horizon-scaled floors', () => {
  test('emits tighter-spread higher cost-adjusted ETF before wider core leg while preserving notionals and pinned priority', () => {
    const scenario = baseScenario({
      defaultRet30Bps: 15,
      defaultSpreadBps: 2,
      ret30Bps: {
        QQQ: 50,
        IWM: 16,
        AMD: 58, // 58 - 2*20 = 18bp net, very high cost drag (costSurvival = 18/58 = 0.31)
        MSFT: 40, // 40 - 2*12 = 16bp net, high cost drag (costSurvival = 16/40 = 0.40)
      },
      quotes: {
        QQQ: makeQuote(100.5, 1, 150_000, 150_000), // 50 - 2*1 = 48bp net (costSurvival = 0.96)
        AMD: makeQuote(100.58, 20, 60_000, 60_000),
        MSFT: makeQuote(100.4, 12, 60_000, 60_000),
      },
    })

    const obsPlanner = scenario.makePlanner()
    const obsOrders = obsPlanner
      .onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: scenario.cm,
        vm: scenario.vm,
        c150: scenario.c150,
        valM: scenario.valM,
        val150: scenario.val150,
        observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
      })
      .filter((o) => o.action === 'ENTER')

    expect(obsOrders.map((o) => o.symbol)).toEqual(['QQQ', 'AMD', 'MSFT'])
    const selected = obsPlanner.exportObservedP2()!
    expect(selected.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'MSFT'])
    expect(selected.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])

    // Verify cost-adjusted scores match the emitted priority order.
    const etfLeg = selected.etfLegs[0]!
    const firstCore = selected.coreLegs[0]!
    const secondCore = selected.coreLegs[1]!
    expect(observedP2CostAdjustedScore(etfLeg)).toBeGreaterThan(observedP2CostAdjustedScore(firstCore))
    expect(observedP2CostAdjustedScore(firstCore)).toBeGreaterThan(observedP2CostAdjustedScore(secondCore))

    // Verify notional allocation remains unchanged (core legs sized before ETF budget remainder).
    const qqqOrder = obsOrders.find((o) => o.symbol === 'QQQ')!
    const amdOrder = obsOrders.find((o) => o.symbol === 'AMD')!
    const msftOrder = obsOrders.find((o) => o.symbol === 'MSFT')!
    const budget = 0.96 * 93_005.28
    expect(amdOrder.notionalUsd).toBeLessThanOrEqual(36_000)
    expect(msftOrder.notionalUsd).toBeLessThanOrEqual(36_000)
    expect(qqqOrder.notionalUsd).toBeLessThanOrEqual(45_000)
    expect(amdOrder.notionalUsd + msftOrder.notionalUsd + qqqOrder.notionalUsd).toBeLessThanOrEqual(budget + 0.01)
    expect(qqqOrder.notionalUsd).toBeCloseTo(budget - amdOrder.notionalUsd - msftOrder.notionalUsd, 0)

    // Pinned core leg always stays ahead of higher cost-adjusted ETF.
    const pinnedOrders = scenario
      .makePlanner()
      .onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: scenario.cm,
        vm: scenario.vm,
        c150: scenario.c150,
        valM: scenario.valM,
        val150: scenario.val150,
        pinnedSymbols: new Set(['MSFT']),
        observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
      })
      .filter((o) => o.action === 'ENTER')
    expect(pinnedOrders[0]!.symbol).toBe('MSFT')
    expect(pinnedOrders[1]!.symbol).toBe('QQQ')

    // Direct comparator orders tighter-spread candidate ahead of equal-raw-score wider-spread candidate.
    const tightCore = {
      si: 1,
      sym: 'NVDA',
      cluster: 'SEMICONDUCTORS' as const,
      px: 100,
      pinned: false as const,
      score: 0.25,
      netRet30Bps: 20,
      spreadBps: 1, // costSurvival = 20/22 = 0.909
      sideTobUsd: 50_000,
      technicalAllAvailable: true,
      technicalReadyCount: 14,
    }
    const wideCore = {
      ...tightCore,
      si: 0,
      sym: 'AMD',
      spreadBps: 10, // costSurvival = 20/40 = 0.500
    }
    expect(compareObservedP2Priority(tightCore, wideCore)).toBeLessThan(0)
    expect(compareObservedP2Priority(wideCore, tightCore)).toBeGreaterThan(0)
  })

  test('scales net-edge and volatility floors by sqrt(remainingHold / 149) for late truncated-hold P2 checkpoints', () => {
    expect(observedP2HorizonScale(undefined)).toBe(1)
    expect(observedP2HorizonScale(149)).toBe(1)
    expect(observedP2HorizonScale(200)).toBe(1)
    expect(observedP2HorizonScale(0)).toBe(0)
    expect(observedP2HorizonScale(-5)).toBe(0)
    expect(observedP2HorizonScale(44)).toBeCloseTo(Math.sqrt(44 / 149), 12)
    expect(observedP2HorizonScale(29)).toBeCloseTo(Math.sqrt(29 / 149), 12)
    expect(observedP2HorizonScale(14)).toBeCloseTo(Math.sqrt(14 / 149), 12)

    // At m=300 on a 390m regular session, remainingHold = 329 - 300 = 29m.
    // Horizon scales the aligned gross move by sqrt(29 / 149) ~= 0.4412 while keeping 2*spread (4bp) fixed:
    // requires gross >= (10 + 4) / sqrt(29 / 149) ~= 31.73bp.
    const lateScenario = baseScenario({
      defaultRet30Bps: 15,
      defaultSpreadBps: 2,
      ret30Bps: {
        QQQ: 39, // 39 * sqrt(29/149) - 4 = 13.21bp >= 10bp (ADMIT), raw net = 35bp
        AMD: 20, // 20 * sqrt(29/149) - 4 = 4.82bp < 10bp (REJECT)
        MSFT: 40, // 40 * sqrt(29/149) - 4 = 13.65bp >= 10bp (ADMIT), raw net = 36bp
      },
    })

    // Full hold (m=180, remainingHold=149m) admits AMD, MSFT, and QQQ.
    const fullHold = selectObservedP2Candidates({
      policy,
      symbols,
      cm: lateScenario.cm,
      c150: lateScenario.c150,
      valM: lateScenario.valM,
      val150: lateScenario.val150,
      atr: lateScenario.atr,
      dvol: lateScenario.dvol,
      observed: { quotes: lateScenario.quotes, windowStats: lateScenario.windowStats },
      remainingHoldMinutes: 149,
    })
    expect(fullHold.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'AMD'])
    expect(fullHold.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])

    // Truncated hold (m=300, remainingHold=29m) rejects weak AMD while admitting strong MSFT & QQQ with unscaled netRet30Bps.
    const lateHold = selectObservedP2Candidates({
      policy,
      symbols,
      cm: lateScenario.cm,
      c150: lateScenario.c150,
      valM: lateScenario.valM,
      val150: lateScenario.val150,
      atr: lateScenario.atr,
      dvol: lateScenario.dvol,
      observed: { quotes: lateScenario.quotes, windowStats: lateScenario.windowStats },
      remainingHoldMinutes: 29,
    })
    expect(lateHold.coreLegs.map((l) => l.sym)).toEqual(['MSFT'])
    expect(lateHold.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])
    expect(lateHold.netSignalBpsBySymbol.get('MSFT')).toBeCloseTo(36, 4)
    expect(lateHold.netSignalBpsBySymbol.get('QQQ')).toBeCloseTo(35, 4)

    // Planner on m=300 (390m regular session) enforces the same horizon-scaled rejection automatically.
    const lateOrders = lateScenario
      .makePlanner()
      .onBar(300, {
        totalMinutes: 390,
        positions: [],
        cm: lateScenario.cm,
        vm: lateScenario.vm,
        c150: lateScenario.c150,
        valM: lateScenario.valM,
        val150: lateScenario.val150,
        rollingEntry: true,
        observedRanking: { quotes: lateScenario.quotes, windowStats: lateScenario.windowStats },
      })
      .filter((o) => o.action === 'ENTER')
    expect(lateOrders.map((o) => o.symbol)).toEqual(['MSFT', 'QQQ'])

    // Early-close session (210m total, p2Exit = 200): m=180 has remainingHold=20m -> requires >= ~27.3bp net.
    const earlyClosePlanner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
    earlyClosePlanner.importHistory({
      histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
      histRanges: Array.from({ length: 10 }, () => [...lateScenario.atr]),
      histDvols: Array.from({ length: 10 }, () => [...lateScenario.dvol]),
      lastSymbols: v52CandidateSymbols,
    })
    earlyClosePlanner.onSessionStart({
      date: '2026-11-27',
      equityUsd: 93_005.28,
      totalMinutes: 210,
      flattenBeforeCloseMinutes: 5,
      symbols,
      hasPrevDay: true,
      prevDay: { close: symbols.map(() => 99), rangeBps: [...lateScenario.atr] },
    })
    const earlyCloseOrders = earlyClosePlanner
      .onBar(165, {
        totalMinutes: 210,
        positions: [],
        cm: lateScenario.cm,
        vm: lateScenario.vm,
        c150: lateScenario.c150,
        valM: lateScenario.valM,
        val150: lateScenario.val150,
        rollingEntry: true,
        observedRanking: { quotes: lateScenario.quotes, windowStats: lateScenario.windowStats },
      })
      .filter((o) => o.action === 'ENTER')
    // At m=165 on 210m session, remainingHold = 200 - 165 = 35m -> AMD (20*sqrt(35/149)-4 = 5.69bp) rejected, MSFT/QQQ admitted.
    expect(earlyCloseOrders.map((o) => o.symbol)).toEqual(['MSFT', 'QQQ'])

    // Continuation & submit economics match identically and remain backward-compatible when remainingHoldMinutes is omitted.
    const weakQuote = makeQuote(100.2, 2, 60_000, 60_000)
    const strongQuote = makeQuote(100.39, 2, 60_000, 60_000)
    const weakStats = makeStats({ retRecentBps: 5, windowVwap: 100.05 })
    const strongStats = makeStats({ retRecentBps: 10, windowVwap: 100.1 })

    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.2,
        quote: weakQuote,
        windowStats: weakStats,
        atrBps: 200,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100,
        endClose: 100.2,
        quote: weakQuote,
        windowStats: weakStats,
        atrBps: 200,
        remainingHoldMinutes: 29,
      }),
    ).toContain('net')
    expect(
      observedP2ContinuationRejection({
        symbol: 'MSFT',
        side: 'LONG',
        startClose: 100,
        endClose: 100.39,
        quote: strongQuote,
        windowStats: strongStats,
        atrBps: 200,
        remainingHoldMinutes: 29,
      }),
    ).toBeUndefined()

    const submitOmitted = evaluateObservedP2LegEconomics({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.2,
      quote: weakQuote,
      atrBps: 200,
    })
    expect(submitOmitted.admitted).toBe(true)

    const submitWeakLate = evaluateObservedP2LegEconomics({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.2,
      quote: weakQuote,
      atrBps: 200,
      remainingHoldMinutes: 29,
    })
    expect(submitWeakLate).toMatchObject({ admitted: false, kind: 'NET_RETURN_BELOW_MIN' })

    const submitStrongLate = evaluateObservedP2LegEconomics({
      symbol: 'MSFT',
      side: 'LONG',
      startClose: 100,
      endClose: 100.39,
      quote: strongQuote,
      atrBps: 200,
      remainingHoldMinutes: 29,
    })
    expect(submitStrongLate.admitted).toBe(true)
    if (submitStrongLate.admitted) {
      expect(submitStrongLate.netRet30Bps).toBeCloseTo(35, 3)
    }

    // Also verify vol-normalized net floor scales only the gross move while keeping 2*spread fixed.
    const submitHighAtrLate = evaluateObservedP2LegEconomics({
      symbol: 'AMD',
      side: 'LONG',
      startClose: 100,
      endClose: 100.34, // 34 * sqrt(29/149) - 4 = 11.00bp >= 10bp, but 11.00 / 300 = 0.0367 < 0.05
      quote: makeQuote(100.34, 2, 60_000, 60_000),
      atrBps: 300,
      remainingHoldMinutes: 29,
    })
    expect(submitHighAtrLate).toMatchObject({ admitted: false, kind: 'VOL_NORM_NET_BELOW_MIN' })
  })

  test('keeps round-trip spread cost fixed under truncated hold for both LONG and SHORT', () => {
    // Reproducer: startClose=100, endClose=100.60 (LONG) or 99.40 (SHORT),
    // bid/ask = end*(0.999, 1.001) -> spreadBps = 20bp (round-trip 40bp), atrBps = 100, 45/149m.
    // Scaled gross = 60 * sqrt(45/149) = 32.973bp; fixed-cost net = 32.973 - 40 = -7.027bp < 10bp.
    const makeReproQuote = (endClose: number) => {
      const bidPrice = endClose * 0.999
      const askPrice = endClose * 1.001
      const midPrice = 0.5 * (bidPrice + askPrice)
      return {
        bidPrice,
        askPrice,
        midPrice,
        spreadBps: ((askPrice - bidPrice) / midPrice) * 1e4,
        bidNotionalUsd: bidPrice * 500,
        askNotionalUsd: askPrice * 500,
      }
    }

    for (const [side, endClose, strongEndClose, edgeRejectEndClose] of [
      ['LONG', 100.6, 100.91, 100.9],
      ['SHORT', 99.4, 99.09, 99.1],
    ] as const) {
      const sign: 1 | -1 = side === 'SHORT' ? -1 : 1
      const reproQuote = makeReproQuote(endClose)
      const reproStats = makeStats({ retRecentBps: sign * 10, windowVwap: 100 + sign * 0.1 })

      // Full hold (149/149m): 60 - 40 = +20bp >= 10bp, volNorm = 0.20 >= 0.05 -> admitted.
      const fullHold = evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side,
        startClose: 100,
        endClose,
        quote: reproQuote,
        atrBps: 100,
        remainingHoldMinutes: 149,
      })
      expect(fullHold.admitted).toBe(true)
      if (fullHold.admitted) {
        expect(fullHold.netRet30Bps).toBeCloseTo(20, 3)
      }

      // Truncated hold (45/149m): 60*sqrt(45/149) - 40 = -7.027bp -> rejected across submit & grace.
      expect(
        evaluateObservedP2LegEconomics({
          symbol: 'AMD',
          side,
          startClose: 100,
          endClose,
          quote: reproQuote,
          atrBps: 100,
          remainingHoldMinutes: 45,
        }),
      ).toMatchObject({ admitted: false, kind: 'NET_RETURN_BELOW_MIN' })
      expect(
        observedP2ContinuationRejection({
          symbol: 'AMD',
          side,
          startClose: 100,
          endClose,
          quote: reproQuote,
          windowStats: reproStats,
          atrBps: 100,
          remainingHoldMinutes: 45,
        }),
      ).toContain('net')

      // Selection rejects the 60bp gross / 20bp spread leg at 45/149m as well.
      const selectionScenario = baseScenario({
        defaultRet30Bps: sign * 15,
        defaultSpreadBps: 2,
        atrBps: 100,
        ret30Bps: {
          QQQ: sign * 95,
          AMD: sign * 60,
          MSFT: sign * 95,
        },
        quotes: {
          QQQ: makeReproQuote(100 + sign * 0.95),
          AMD: reproQuote,
          MSFT: makeReproQuote(100 + sign * 0.95),
        },
      })
      const sel45 = selectObservedP2Candidates({
        policy,
        symbols,
        cm: selectionScenario.cm,
        c150: selectionScenario.c150,
        valM: selectionScenario.valM,
        val150: selectionScenario.val150,
        atr: selectionScenario.atr,
        dvol: selectionScenario.dvol,
        observed: { quotes: selectionScenario.quotes, windowStats: selectionScenario.windowStats },
        remainingHoldMinutes: 45,
      })
      expect(sel45.side).toBe(sign)
      expect(sel45.coreLegs.map((l) => l.sym)).toEqual(['MSFT'])
      expect(sel45.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])

      // Exact boundary at 45/149m with 20bp spread (40bp fixed RT):
      // 90bp gross -> 90*sqrt(45/149)-40 = +9.46bp (reject); 91bp gross -> 91*sqrt(45/149)-40 = +10.01bp (admit).
      expect(
        evaluateObservedP2LegEconomics({
          symbol: 'AMD',
          side,
          startClose: 100,
          endClose: edgeRejectEndClose,
          quote: makeReproQuote(edgeRejectEndClose),
          atrBps: 100,
          remainingHoldMinutes: 45,
        }),
      ).toMatchObject({ admitted: false, kind: 'NET_RETURN_BELOW_MIN' })

      const admittedStrong = evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side,
        startClose: 100,
        endClose: strongEndClose,
        quote: makeReproQuote(strongEndClose),
        atrBps: 100,
        remainingHoldMinutes: 45,
      })
      expect(admittedStrong.admitted).toBe(true)
      if (admittedStrong.admitted) {
        expect(admittedStrong.netRet30Bps).toBeCloseTo(51, 3)
      }
    }
  })

  test('ranks peers by cost-adjusted priority before intra-cluster and ETF exclusion while preserving pins and ties', () => {
    // Within SEMICONDUCTORS, AMD has a slightly higher raw score than NVDA due to higher gross return,
    // but AMD carries a 16bp spread (costSurvival = 33/65 = 0.508) vs NVDA 1bp spread (costSurvival = 58/60 = 0.967).
    const semiScenario = baseScenario({
      defaultRet30Bps: 15,
      defaultSpreadBps: 2,
      atrBps: 100,
      ret30Bps: {
        QQQ: 50,
        IWM: 52, // wider 12bp spread -> 28bp net, costSurvival = 28/52 = 0.538
        AMD: 65, // wider 16bp spread -> 33bp net, costSurvival = 33/65 = 0.508
        NVDA: 60, // tighter 1bp spread -> 58bp net, costSurvival = 58/60 = 0.967
        MSFT: 55, // wider 15bp spread -> 25bp net, costSurvival = 25/55 = 0.455
        AAPL: 48, // tighter 1bp spread -> 46bp net, costSurvival = 46/48 = 0.958
      },
      quotes: {
        QQQ: makeQuote(100.5, 1, 150_000, 150_000),
        IWM: makeQuote(100.52, 12, 150_000, 150_000),
        AMD: makeQuote(100.65, 16, 60_000, 60_000),
        NVDA: makeQuote(100.6, 1, 60_000, 60_000),
        MSFT: makeQuote(100.55, 15, 60_000, 60_000),
        AAPL: makeQuote(100.48, 1, 60_000, 60_000),
      },
    })

    const sel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: semiScenario.cm,
      c150: semiScenario.c150,
      valM: semiScenario.valM,
      val150: semiScenario.val150,
      atr: semiScenario.atr,
      dvol: semiScenario.dvol,
      observed: { quotes: semiScenario.quotes, windowStats: semiScenario.windowStats },
    })

    // Cross-sectional cost-adjusted competition elects tighter NVDA/AAPL/QQQ before cluster/ETF truncation.
    expect(sel.rankedCoreCandidates.slice(0, 2).map((l) => l.sym)).toEqual(['NVDA', 'AAPL'])
    expect(sel.coreLegs.map((l) => l.sym)).toEqual(['NVDA', 'AAPL'])
    expect(sel.rankedEtfCandidates.map((l) => l.sym)).toEqual(['QQQ', 'IWM'])
    expect(sel.etfLegs.map((l) => l.sym)).toEqual(['QQQ'])

    // Verify a peer where raw score actually favors the wider-spread candidate still flips under cost-adjusted priority.
    const wideHigherRaw = baseScenario({
      defaultRet30Bps: 15,
      defaultSpreadBps: 2,
      atrBps: 100,
      ret30Bps: {
        QQQ: 35,
        AMD: 72, // 72 - 2*20 = 32bp net; gross=72, relStr=57 -> raw score ~ 0.605, costSurvival=32/72=0.444 -> adj ~ 0.269
        NVDA: 40, // 40 - 2*1 = 38bp net; gross=40, relStr=25 -> raw score ~ 0.505, costSurvival=38/40=0.950 -> adj ~ 0.480
        MSFT: 80,
      },
      quotes: {
        QQQ: makeQuote(100.35, 1, 150_000, 150_000),
        AMD: makeQuote(100.72, 20, 60_000, 60_000),
        NVDA: makeQuote(100.4, 1, 60_000, 60_000),
        MSFT: makeQuote(100.8, 1, 60_000, 60_000),
      },
    })
    const flipSel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: wideHigherRaw.cm,
      c150: wideHigherRaw.c150,
      valM: wideHigherRaw.valM,
      val150: wideHigherRaw.val150,
      atr: wideHigherRaw.atr,
      dvol: wideHigherRaw.dvol,
      observed: { quotes: wideHigherRaw.quotes, windowStats: wideHigherRaw.windowStats },
    })
    const amdCand = flipSel.rankedCoreCandidates.find((l) => l.sym === 'AMD')!
    const nvdaCand = flipSel.rankedCoreCandidates.find((l) => l.sym === 'NVDA')!
    expect(amdCand.pinned).toBe(false)
    expect(nvdaCand.pinned).toBe(false)
    if (!amdCand.pinned && !nvdaCand.pinned) {
      expect(amdCand.score).toBeGreaterThan(nvdaCand.score)
      expect(observedP2CostAdjustedScore(nvdaCand)).toBeGreaterThan(observedP2CostAdjustedScore(amdCand))
    }
    expect(flipSel.coreLegs.map((l) => l.sym)).toEqual(['MSFT', 'NVDA'])

    // Pinned wide-spread AMD is never displaced by tighter NVDA.
    const pinnedSel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: wideHigherRaw.cm,
      c150: wideHigherRaw.c150,
      valM: wideHigherRaw.valM,
      val150: wideHigherRaw.val150,
      atr: wideHigherRaw.atr,
      dvol: wideHigherRaw.dvol,
      observed: { quotes: wideHigherRaw.quotes, windowStats: wideHigherRaw.windowStats },
      pinnedSymbols: new Set(['AMD']),
    })
    expect(pinnedSel.coreLegs.map((l) => l.sym)).toEqual(['AMD', 'MSFT'])
    expect(pinnedSel.rankedCoreCandidates[0]).toMatchObject({ sym: 'AMD', pinned: true })

    // Fixed-cost survival under truncated hold (45/149m): cost-adjusted score uses scaled gross and fixed 2*spread.
    const truncatedLeg = {
      si: 0,
      sym: 'AMD',
      cluster: 'SEMICONDUCTORS' as const,
      px: 100,
      pinned: false as const,
      score: 0.4,
      netRet30Bps: 51, // 91 gross - 40 RT spread
      spreadBps: 20,
      sideTobUsd: 50_000,
      technicalAllAvailable: true,
      technicalReadyCount: 14,
      horizonScale: Math.sqrt(45 / 149),
    }
    const expectedHorizonGross = 91 * Math.sqrt(45 / 149)
    const expectedHorizonNet = expectedHorizonGross - 40
    expect(observedP2CostAdjustedScore(truncatedLeg)).toBeCloseTo(
      0.4 * (expectedHorizonNet / expectedHorizonGross),
      12,
    )
    expect(observedP2CostAdjustedScore({ ...truncatedLeg, netRet30Bps: 20 })).toBe(0)
  })
})
