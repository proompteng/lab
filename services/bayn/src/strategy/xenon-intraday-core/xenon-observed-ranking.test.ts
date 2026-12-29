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
  OBSERVED_P2_RANKING_CONFIG,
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
    const netSignals = obsPlanner.exportObservedNetSignalBps()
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
    // AMD has netRet30 = 15 - 4 = 11bp -> 11 / 240 = 0.0458 < minVolNormNetSignal (0.05) -> MUST be rejected even with NaN/0/neg atr!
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

    // Non-positive/non-finite QQQ ATR is reported as null rather than -50
    expect(sel.rqBenchmarkAtr10Bps).toBeNull()
    expect(sel.side).toBe(1)
    // AMD must NOT bypass minVolNormNetSignal via NaN atr; AAPL/AMZN/QQQ rejected for invalid ATR; NVDA/AVGO rejected for non-finite pathEfficiency
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AMD')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AAPL')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AMZN')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('NVDA')
    expect(sel.coreLegs.map((c) => c.sym)).not.toContain('AVGO')
    expect(sel.coreLegs.map((c) => c.sym)).toContain('MSFT')
    expect(sel.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
    for (const leg of [...sel.coreLegs, ...sel.etfLegs]) {
      expect(Number.isFinite(leg.score)).toBe(true)
      expect(leg.score).toBeGreaterThan(0)
    }
  })

  test('rejects strong candidates with invalid or missing volatility without 240 fallback in both LONG and SHORT', () => {
    for (const dir of [1, -1] as const) {
      const scenario = baseScenario({
        defaultRet30Bps: dir * 15,
        ret30Bps: {
          QQQ: dir * 30,
          IWM: dir * 20,
          AMD: dir * 90,
          NVDA: dir * 85,
          AVGO: dir * 80,
          SMH: dir * 75,
          INTC: dir * 60,
          MSFT: dir * 95,
          AAPL: dir * 85,
          AMZN: dir * 55,
        },
      })
      const badAtr = [...scenario.atr]
      badAtr[symbols.findIndex((s) => s.symbol === 'AMD')] = Number.NaN
      badAtr[symbols.findIndex((s) => s.symbol === 'NVDA')] = 0
      badAtr[symbols.findIndex((s) => s.symbol === 'AVGO')] = -50
      badAtr[symbols.findIndex((s) => s.symbol === 'SMH')] = Number.POSITIVE_INFINITY
      badAtr[symbols.findIndex((s) => s.symbol === 'MSFT')] = Number.NaN
      badAtr[symbols.findIndex((s) => s.symbol === 'AAPL')] = 0

      const sel = selectObservedP2Candidates({
        policy,
        symbols,
        cm: scenario.cm,
        c150: scenario.c150,
        valM: scenario.valM,
        val150: scenario.val150,
        atr: badAtr,
        dvol: scenario.dvol,
        observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
      })
      expect(sel.side).toBe(dir)
      expect(sel.coreLegs.map((c) => c.sym)).toEqual(['INTC', 'AMZN'])
      expect(sel.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
    }

    // Completely missing volatility history must fail closed for observed P2, F1, and F3_W1A
    const makeNoVolHistoryPlanner = (trending: boolean) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => (trending ? 91 + d : 100))),
        histRanges: [],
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
        prevDay: { close: symbols.map(() => 100), rangeBps: null },
      })
      return planner
    }

    const p2Scenario = baseScenario({ defaultRet30Bps: 20, ret30Bps: { QQQ: 40, AMD: 90, MSFT: 80 } })
    const p2Planner = makeNoVolHistoryPlanner(false)
    expect(
      p2Planner.onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm: p2Scenario.cm,
        vm: p2Scenario.vm,
        c150: p2Scenario.c150,
        valM: p2Scenario.valM,
        val150: p2Scenario.val150,
        observedRanking: { quotes: p2Scenario.quotes, windowStats: p2Scenario.windowStats },
      }),
    ).toEqual([])

    const o0 = symbols.map(() => 100)
    const c0 = symbols.map((s) =>
      s.symbol === 'AMD' ? 100.8 : s.symbol === 'AAPL' ? 100.6 : s.symbol === 'TSLA' ? 99.2 : 100.2,
    )
    const val = symbols.map(() => true)
    const vm = symbols.map(() => 1_000)
    const obsQuotes = symbols.map(() => makeQuote(100, 1.5, 60_000, 60_000))

    const f1Planner = makeNoVolHistoryPlanner(true)
    f1Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    expect(
      f1Planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm: c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: obsQuotes,
      }),
    ).toEqual([])

    const f3Planner = makeNoVolHistoryPlanner(false)
    f3Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    expect(
      f3Planner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm: c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: obsQuotes,
      }),
    ).toEqual([])
  })

  test('rejects stale or zero-corrupted historical volatility across observed P2, F1, F3_W1A, and F3_W1B while keeping pinned reconciliation', () => {
    const idx = (sym: string) => symbols.findIndex((s) => s.symbol === sym)
    const makeHistoryPlanner = (histRanges: number[][], prevRangeBps: (number | null)[], trending: boolean) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => (trending ? 91 + d : 100))),
        histRanges,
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
        prevDay: { close: symbols.map(() => 100), rangeBps: prevRangeBps },
      })
      return planner
    }

    const histRanges = Array.from({ length: 10 }, (_, day) =>
      symbols.map((s) => {
        if (s.symbol === 'AMD' && day === 9) return 0 // stale latest session = 0
        if (s.symbol === 'AVGO' && day < 6) return Number.NaN // majority missing (6/10)
        if (s.symbol === 'AAPL' && day === 9) return Number.NaN // stale latest session = NaN
        if (s.symbol === 'QQQ' && day === 9) return 0 // stale latest session = 0
        if (s.symbol === 'NVDA' && day < 4) return 0 // 4 zero days, 6 valid days -> median must stay 200, not dilute
        return 200
      }),
    )
    const prevRangeBps = symbols.map((s) => {
      if (s.symbol === 'AMD' || s.symbol === 'QQQ') return 0
      if (s.symbol === 'SMH') return 0 // contradicts histRanges
      if (s.symbol === 'AAPL') return null
      return 200
    })

    // Observed P2 rotates away from stale AMD/AVGO/SMH/QQQ to INTC/IWM and preserves NVDA median=200
    const p2Scenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 35, IWM: 30, AMD: 110, AVGO: 100, SMH: 95, INTC: 70, AAPL: 90, MSFT: 65, NVDA: 60 },
    })
    const p2Planner = makeHistoryPlanner(histRanges, prevRangeBps, false)
    const p2Orders = p2Planner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: p2Scenario.cm,
      vm: p2Scenario.vm,
      c150: p2Scenario.c150,
      valM: p2Scenario.valM,
      val150: p2Scenario.val150,
      observedRanking: { quotes: p2Scenario.quotes, windowStats: p2Scenario.windowStats },
    })
    expect(p2Orders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['INTC', 'MSFT', 'IWM'])
    const metrics = p2Planner.exportSignalMetrics()
    expect(metrics.atr10Bps[idx('NVDA')]).toBeCloseTo(200, 6)
    expect(Number.isNaN(metrics.atr10Bps[idx('AMD')]!)).toBe(true)
    expect(Number.isNaN(metrics.atr10Bps[idx('AVGO')]!)).toBe(true)
    expect(Number.isNaN(metrics.atr10Bps[idx('SMH')]!)).toBe(true)
    expect(Number.isNaN(metrics.atr10Bps[idx('QQQ')]!)).toBe(true)

    // Pinned symbol still reconciles even with stale volatility and missing quote
    const pinnedPlanner = makeHistoryPlanner(histRanges, prevRangeBps, false)
    const pinnedQuotes = p2Scenario.quotes.map((q, i) => (i === idx('AMD') ? null : q))
    const pinnedOrders = pinnedPlanner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: p2Scenario.cm,
      vm: p2Scenario.vm,
      c150: p2Scenario.c150,
      valM: p2Scenario.valM,
      val150: p2Scenario.val150,
      pinnedSymbols: new Set(['AMD']),
      observedRanking: { quotes: pinnedQuotes, windowStats: p2Scenario.windowStats },
    })
    expect(pinnedOrders.filter((o) => o.action === 'ENTER').map((o) => o.symbol)).toEqual(['AMD', 'MSFT', 'IWM'])

    // Observed F1 rotates away from stale AAPL hedge, stale AMD/AVGO/SMH semis, and stale QQQ ETF
    const o0 = symbols.map(() => 100)
    const c0 = symbols.map(() => 100.1)
    const f1Cm = symbols.map((s) => (s.symbol === 'AAPL' ? 99.7 : s.symbol === 'META' ? 99.8 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const f1Quotes = symbols.map((s) => {
      if (
        s.symbol === 'AMD' ||
        s.symbol === 'AVGO' ||
        s.symbol === 'SMH' ||
        s.symbol === 'AAPL' ||
        s.symbol === 'QQQ'
      ) {
        return makeQuote(100, 0.6, 200_000, 200_000)
      }
      if (s.symbol === 'INTC' || s.symbol === 'NVDA' || s.symbol === 'META' || s.symbol === 'IWM') {
        return makeQuote(100, 1.0, 100_000, 100_000)
      }
      return makeQuote(100, 1.2, 40_000, 40_000)
    })
    const f1Planner = makeHistoryPlanner(histRanges, prevRangeBps, true)
    f1Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    const f1Orders = f1Planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0,
      cm: f1Cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: f1Quotes,
    })
    expect(f1Orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F1_MEGA_HEDGE:META',
      'F1_DIR_SEMI:INTC',
      'F1_DIR_SEMI:NVDA',
      'F1_DIR_ETF:IWM',
    ])

    // Observed F3_W1A rejects stale AMD/AAPL/AVGO even when their bar0 scores lead
    const f3C0 = symbols.map((s) => {
      if (s.symbol === 'AMD') return 101.2
      if (s.symbol === 'AAPL') return 101.0
      if (s.symbol === 'NVDA') return 100.8
      if (s.symbol === 'MSFT') return 100.6
      if (s.symbol === 'AVGO') return 98.8
      if (s.symbol === 'TSLA') return 99.1
      if (s.symbol === 'INTC') return 99.3
      return 100
    })
    const f3Quotes = symbols.map(() => makeQuote(100, 1.2, 80_000, 80_000))
    const f3Planner = makeHistoryPlanner(histRanges, prevRangeBps, false)
    f3Planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: f3C0, val0: val })
    const f3Orders = f3Planner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0: f3C0,
      cm: f3C0,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: f3Quotes,
    })
    expect(f3Orders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:NVDA',
      'F3_W1A_L:MSFT',
      'F3_W1A_S:TSLA',
      'F3_W1A_S:INTC',
    ])

    // Observed F3_W1B rotates away from stale QQQ to fresh IWM
    const closes0to29 = symbols.map(() => Array.from({ length: 30 }, (_, t) => 100 + (0.3 * (t + 1)) / 30))
    const w1bPlanner = makeHistoryPlanner(histRanges, prevRangeBps, false)
    w1bPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0: o0, val0: val })
    w1bPlanner.onBar(1, { totalMinutes: 390, positions: [], o0, c0: o0, cm: o0, vm, val0: val, valM: val })
    const w1bOrders = w1bPlanner.onBar(29, {
      totalMinutes: 390,
      positions: [],
      o0,
      closes0to29,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: f1Quotes,
    })
    expect(w1bOrders.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual(['F3_W1B_ETF:IWM'])
  })

  test('excludes sparse-window, malformed stats, broken/drifted quotes, and non-policy symbols from breadth, benchmark, and ranking', () => {
    // 1. Sparse candidate (pathEfficiency === null) cannot receive fabricated 0.5 and beat choppy complete peer (0.25)
    for (const dir of [1, -1] as const) {
      const scenario = baseScenario({
        defaultRet30Bps: dir * 15,
        ret30Bps: { QQQ: dir * 30, AMD: dir * 80, INTC: dir * 80, MSFT: dir * 70 },
        stats: {
          AMD: makeStats({
            retRecentBps: dir * 10,
            windowVwap: 100 * (1 + (dir * 70) / 10_000),
            pathEfficiency: null,
          }),
          INTC: makeStats({
            retRecentBps: dir * 10,
            windowVwap: 100 * (1 + (dir * 70) / 10_000),
            pathEfficiency: 0.25,
          }),
        },
      })
      const sel = selectObservedP2Candidates({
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
      expect(sel.side).toBe(dir)
      expect(sel.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'INTC'])
    }

    // 2. Sparse QQQ (pathEfficiency === null) cannot set benchmark rqBps or side in either direction
    for (const dir of [1, -1] as const) {
      const scenario = baseScenario({
        defaultRet30Bps: -dir * 15,
        ret30Bps: { QQQ: dir * 40, IWM: -dir * 20, AMD: -dir * 80, MSFT: -dir * 70 },
        stats: {
          QQQ: makeStats({
            retRecentBps: dir * 10,
            windowVwap: 100 * (1 + (dir * 30) / 10_000),
            pathEfficiency: null,
          }),
        },
      })
      const sel = selectObservedP2Candidates({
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
      expect(sel.rqBps).toBeCloseTo(-dir * 20, 6)
      expect(sel.side).toBe(-dir as 1 | -1)
      expect(sel.etfLegs.map((c) => c.sym)).toEqual(['IWM'])
    }

    // 3. Sparse/malformed stats, broken non-null quote, drifted quote, and non-policy symbols cannot satisfy minValidUniverseSymbols or skew breadth
    const extraSymbol: XenonSymbolMeta = {
      symbol: 'ZZZ',
      cluster: 'OTHER',
      baseHalfSpreadBps: 0.5,
      tobUsd: 100_000,
      candidateSymbol: true,
    }
    const extSymbols = [...symbols, extraSymbol]
    const validThree = new Set(['QQQ', 'AMD', 'MSFT'])
    const skewQuotes = extSymbols.map((s) => {
      if (s.symbol === 'NVDA') return { ...makeQuote(99.2, 2), midPrice: 99.9 } // broken non-null quote
      if (s.symbol === 'AVGO') return makeQuote(99.2 * 1.005, 2) // drifted > 35bp from bar close
      return makeQuote(validThree.has(s.symbol) ? 100.3 : 99.2, 2)
    })
    const skewStats = extSymbols.map((s) => {
      if (s.symbol === 'INTC') return makeStats({ pathEfficiency: null })
      if (s.symbol === 'SMH') return makeStats({ retRecentBps: Number.NaN })
      if (s.symbol === 'MU') return makeStats({ windowVwap: -1 })
      if (
        s.symbol === 'MRVL' ||
        s.symbol === 'COHR' ||
        s.symbol === 'AAPL' ||
        s.symbol === 'AMZN' ||
        s.symbol === 'GOOGL' ||
        s.symbol === 'META' ||
        s.symbol === 'NFLX' ||
        s.symbol === 'TSLA' ||
        s.symbol === 'IWM'
      ) {
        return makeStats({ pathEfficiency: null })
      }
      return makeStats({ windowVwap: 99.5, pathEfficiency: 0.8 })
    })
    const skewCm = extSymbols.map((s) => (validThree.has(s.symbol) ? 100.3 : 99.2))
    const skewC150 = extSymbols.map(() => 100)
    const skewVal = extSymbols.map(() => true)
    const skewAtr = extSymbols.map(() => 200)
    const skewDvol = extSymbols.map(() => 100_000_000)

    const tooFewValid = selectObservedP2Candidates({
      policy,
      symbols: extSymbols,
      cm: skewCm,
      c150: skewC150,
      valM: skewVal,
      val150: skewVal,
      atr: skewAtr,
      dvol: skewDvol,
      observed: { quotes: skewQuotes, windowStats: skewStats },
    })
    expect(tooFewValid.rqBps).toBeNull()
    expect(tooFewValid.side).toBeNull()

    // With 4 valid positive symbols (+20..+80bp) and 5 invalid/non-policy negative symbols (-80bp), median stays positive
    const validFour = new Set(['QQQ', 'AMD', 'MSFT', 'AAPL'])
    const skew4Cm = extSymbols.map((s) =>
      s.symbol === 'QQQ'
        ? 100.3
        : s.symbol === 'AMD'
          ? 100.8
          : s.symbol === 'MSFT'
            ? 100.7
            : s.symbol === 'AAPL'
              ? 100.2
              : 99.2,
    )
    const skew4Quotes = extSymbols.map((s, i) => {
      if (s.symbol === 'NVDA') return { ...makeQuote(skew4Cm[i]!, 2), midPrice: skew4Cm[i]! + 0.5 }
      if (s.symbol === 'AVGO') return makeQuote(skew4Cm[i]! * 1.005, 2)
      return makeQuote(skew4Cm[i]!, 2)
    })
    const skew4Stats = extSymbols.map((s) => {
      if (validFour.has(s.symbol)) return makeStats({ retRecentBps: 5, windowVwap: 100.1, pathEfficiency: 0.8 })
      if (s.symbol === 'NVDA' || s.symbol === 'AVGO' || s.symbol === 'ZZZ') {
        return makeStats({ retRecentBps: -5, windowVwap: 99.5, pathEfficiency: 0.8 })
      }
      if (s.symbol === 'SMH') return makeStats({ retRecentBps: Number.NaN })
      if (s.symbol === 'MU') return makeStats({ windowVwap: -1 })
      return makeStats({ pathEfficiency: null })
    })
    const skew4Sel = selectObservedP2Candidates({
      policy,
      symbols: extSymbols,
      cm: skew4Cm,
      c150: skewC150,
      valM: skewVal,
      val150: skewVal,
      atr: skewAtr,
      dvol: skewDvol,
      observed: { quotes: skew4Quotes, windowStats: skew4Stats },
    })
    expect(skew4Sel.side).toBe(1)
    expect(skew4Sel.coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])
    expect(skew4Sel.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])

    // 4. Legitimate context-only peers (quote: null with valid non-sparse bars, or eligibleCandidate === false) still supply breadth
    const contextOnly = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, AMD: 80, MSFT: 70, INTC: 20 },
      quotes: Object.fromEntries(
        symbols.map((s) => [
          s.symbol,
          s.symbol === 'QQQ' || s.symbol === 'AMD' || s.symbol === 'MSFT'
            ? makeQuote(100 + (s.symbol === 'QQQ' ? 0.3 : s.symbol === 'AMD' ? 0.8 : 0.7), 2)
            : null,
        ]),
      ),
    })
    const ctxSel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: contextOnly.cm,
      c150: contextOnly.c150,
      valM: contextOnly.valM,
      val150: contextOnly.val150,
      atr: contextOnly.atr,
      dvol: contextOnly.dvol,
      observed: { quotes: contextOnly.quotes, windowStats: contextOnly.windowStats },
      eligibleCandidate: (sym) => sym !== 'INTC',
    })
    expect(ctxSel.side).toBe(1)
    expect(ctxSel.coreLegs.map((c) => c.sym)).toEqual(['AMD', 'MSFT'])
    expect(ctxSel.etfLegs.map((c) => c.sym)).toEqual(['QQQ'])
  })

  test('reacts to price and volume mutations on both LONG and SHORT and stays invariant to frozen metadata', () => {
    // 1. ETF benchmark tie-break keeps 10-day dvol separate from 30m windowDollarVolumeUsd
    const tieScenario = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, IWM: 40, AMD: 80, MSFT: 70 },
      stats: {
        QQQ: makeStats({ retRecentBps: 5, windowVwap: 100.2, windowDollarVolumeUsd: 1_000_000, pathEfficiency: 0.8 }),
        IWM: makeStats({ retRecentBps: 5, windowVwap: 100.3, windowDollarVolumeUsd: 50_000_000, pathEfficiency: 0.8 }),
      },
    })
    const mixedDvol: number[] = [...tieScenario.dvol]
    mixedDvol[symbols.findIndex((s) => s.symbol === 'QQQ')] = 10_000_000
    mixedDvol[symbols.findIndex((s) => s.symbol === 'IWM')] = Number.NaN
    const tieSel = selectObservedP2Candidates({
      policy,
      symbols,
      cm: tieScenario.cm,
      c150: tieScenario.c150,
      valM: tieScenario.valM,
      val150: tieScenario.val150,
      atr: tieScenario.atr,
      dvol: mixedDvol,
      observed: { quotes: tieScenario.quotes, windowStats: tieScenario.windowStats },
    })
    expect(tieSel.rqBps).toBeCloseTo(30, 6)

    // 2. Price and volume mutations shift direction and selection symmetrically for LONG and SHORT
    for (const dir of [1, -1] as const) {
      const mut = baseScenario({
        defaultRet30Bps: dir * 15,
        ret30Bps: { QQQ: dir * 35, AMD: dir * 95, INTC: dir * 70, MSFT: dir * 80 },
        quotes: {
          AMD: makeQuote(100 * (1 + (dir * 95) / 10_000), 2, dir > 0 ? 80_000 : 1_000, dir > 0 ? 1_000 : 80_000),
        },
        stats: {
          INTC: makeStats({
            retRecentBps: dir * 10,
            windowVwap: 100 * (1 + (dir * 60) / 10_000),
            windowDollarVolumeUsd: 2_000_000,
            pathEfficiency: 0.8,
          }),
        },
      })
      const mutSel = selectObservedP2Candidates({
        policy,
        symbols,
        cm: mut.cm,
        c150: mut.c150,
        valM: mut.valM,
        val150: mut.val150,
        atr: mut.atr,
        dvol: mut.dvol,
        observed: { quotes: mut.quotes, windowStats: mut.windowStats },
      })
      expect(mutSel.side).toBe(dir)
      expect(mutSel.coreLegs.map((c) => c.sym)).toEqual(['MSFT', 'INTC'])
    }

    // 3. Adversarial mutations to frozen metadata (baseHalfSpreadBps, tobUsd) do not alter observed orders
    const adversarialSymbols: readonly XenonSymbolMeta[] = symbols.map((s) => ({
      ...s,
      baseHalfSpreadBps: s.symbol === 'NVDA' || s.symbol === 'QQQ' ? 0.01 : 99,
      tobUsd: s.symbol === 'NVDA' || s.symbol === 'QQQ' ? 99_999_999 : 1,
    }))
    const makeWithSymbols = (metaSymbols: readonly XenonSymbolMeta[], trending: boolean) => {
      const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier: XENON_BASE_RISK_MULTIPLIER })
      planner.importHistory({
        histCloses: Array.from({ length: 10 }, (_, d) => metaSymbols.map(() => (trending ? 91 + d : 100))),
        histRanges: Array.from({ length: 10 }, () => metaSymbols.map(() => 200)),
        histDvols: Array.from({ length: 10 }, () =>
          metaSymbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : s.symbol === 'IWM' ? 300_000_000 : 100_000_000)),
        ),
        lastSymbols: v52CandidateSymbols,
      })
      planner.onSessionStart({
        date: '2026-09-04',
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols: metaSymbols,
        hasPrevDay: true,
        prevDay: { close: metaSymbols.map(() => 100), rangeBps: metaSymbols.map(() => 200) },
      })
      return planner
    }

    const p2 = baseScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 30, IWM: 45, AMD: 95, MSFT: 85 },
      quotes: { QQQ: makeQuote(100.3, 8), IWM: makeQuote(100.45, 1.5, 90_000, 90_000) },
    })
    const p2Base = makeWithSymbols(symbols, false).onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: p2.cm,
      vm: p2.vm,
      c150: p2.c150,
      valM: p2.valM,
      val150: p2.val150,
      observedRanking: { quotes: p2.quotes, windowStats: p2.windowStats },
    })
    const p2Adv = makeWithSymbols(adversarialSymbols, false).onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: p2.cm,
      vm: p2.vm,
      c150: p2.c150,
      valM: p2.valM,
      val150: p2.val150,
      observedRanking: { quotes: p2.quotes, windowStats: p2.windowStats },
    })
    expect(p2Adv).toEqual(p2Base)

    const o0 = symbols.map(() => 100)
    const c0 = symbols.map((s) => (s.symbol === 'AMD' ? 100.8 : s.symbol === 'META' ? 99.8 : 100.2))
    const vm = symbols.map(() => 1_000)
    const val = symbols.map(() => true)
    const obsQ = symbols.map((s) =>
      s.symbol === 'AMD' || s.symbol === 'META' || s.symbol === 'IWM'
        ? makeQuote(100, 0.8, 120_000, 120_000)
        : makeQuote(100, 1.2, 40_000, 40_000),
    )

    const runOpen = (metaSymbols: readonly XenonSymbolMeta[], trending: boolean) => {
      const p = makeWithSymbols(metaSymbols, trending)
      p.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      return p.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm: c0,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: obsQ,
      })
    }
    expect(runOpen(adversarialSymbols, true)).toEqual(runOpen(symbols, true))
    expect(runOpen(adversarialSymbols, false)).toEqual(runOpen(symbols, false))

    const closes0to29 = symbols.map(() => Array.from({ length: 30 }, (_, t) => 100 + (0.3 * (t + 1)) / 30))
    const runW1b = (metaSymbols: readonly XenonSymbolMeta[]) => {
      const p = makeWithSymbols(metaSymbols, false)
      p.onBar(0, { totalMinutes: 390, positions: [], o0, c0: o0, val0: val })
      p.onBar(1, { totalMinutes: 390, positions: [], o0, c0: o0, cm: o0, vm, val0: val, valM: val })
      return p.onBar(29, {
        totalMinutes: 390,
        positions: [],
        o0,
        closes0to29,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: obsQ,
      })
    }
    expect(runW1b(adversarialSymbols)).toEqual(runW1b(symbols))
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
      'F3_W1A_L:AAPL',
      'F3_W1A_S:AMD',
      'F3_W1A_S:MSFT',
    ])

    // Pinned side retains committed fill even when live quote is missing.
    const pinnedRes = runF3(openingQuotes({ COHR: null, TSLA: null }), new Set(['COHR']), new Map([['COHR', 'LONG']]))
    expect(pinnedRes.map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}` : o.tag))).toEqual([
      'F3_W1A_L:COHR',
      'F3_W1A_L:AAPL',
      'F3_W1A_S:AMD',
      'F3_W1A_S:MSFT',
    ])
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
})
