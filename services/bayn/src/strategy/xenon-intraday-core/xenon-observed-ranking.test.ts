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
      ['P2_MID_SEMI', 'MSFT', 'LONG'],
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
})
