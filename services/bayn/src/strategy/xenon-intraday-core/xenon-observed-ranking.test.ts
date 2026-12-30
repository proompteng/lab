import { describe, expect, test } from 'bun:test'

import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import {
  computeObservedAtr10Bps,
  computeRecurringTimeOfDayScores,
  extractRecurringWindowPrices,
  OBSERVED_P2_RANKING_CONFIG,
  observedP2ContinuationRejection,
  p2HoldingWindow,
  RECURRING_P2_BOUNDARY_MINUTES,
  selectObservedP2Candidates,
  type XenonObservedQuote,
  type XenonRecurringPriorSession,
} from './observed-ranking'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from './policy'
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

const makePriorSessions = (input: {
  readonly count?: number
  readonly sessionMinutes?: number
  readonly entryMinute?: number
  readonly exitMinute?: number
  readonly returnsBpsBySymbol?: Readonly<Record<string, number>>
  readonly perSessionReturnsBps?: readonly Readonly<Record<string, number>>[]
}): readonly XenonRecurringPriorSession[] => {
  const count = input.count ?? 10
  const sessionMinutes = input.sessionMinutes ?? 390
  const entryMinute = input.entryMinute ?? 181
  const exitMinute = input.exitMinute ?? 329
  return Array.from({ length: count }, (_, day) => ({
    sessionMinutes,
    windowPricesBySymbol: symbols.map((meta) => {
      const override = input.perSessionReturnsBps?.[day]?.[meta.symbol]
      const retBps = override ?? input.returnsBpsBySymbol?.[meta.symbol] ?? 0
      const map = new Map<number, number>([
        [entryMinute, 100],
        [exitMinute, 100 * (1 + retBps / 10_000)],
      ])
      return map
    }),
  }))
}

const makePlanner = (
  atrBps = 200,
  equityUsd = 93_005.28,
  riskMultiplier: typeof XENON_BASE_RISK_MULTIPLIER | typeof XENON_TRIPLE_RISK_MULTIPLIER = XENON_BASE_RISK_MULTIPLIER,
) => {
  const atr = symbols.map(() => atrBps)
  const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : s.symbol === 'IWM' ? 300_000_000 : 100_000_000))
  const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
  planner.importHistory({
    histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
    histRanges: Array.from({ length: 10 }, () => [...atr]),
    histDvols: Array.from({ length: 10 }, () => [...dvol]),
    lastSymbols: v52CandidateSymbols,
  })
  planner.onSessionStart({
    date: '2026-09-04',
    equityUsd,
    totalMinutes: 390,
    flattenBeforeCloseMinutes: 5,
    symbols,
    hasPrevDay: true,
    prevDay: { close: symbols.map(() => 99), rangeBps: [...atr] },
  })
  return { planner, atr }
}

describe('recurring time-of-day P2 holding windows and boundary extraction', () => {
  test('aligns exact holding windows for regular 390m and early-close 210m sessions', () => {
    expect(p2HoldingWindow(45, 390)).toEqual({ entryMinute: 46, exitMinute: 194 })
    expect(p2HoldingWindow(180, 390)).toEqual({ entryMinute: 181, exitMinute: 329 })
    expect(p2HoldingWindow(315, 390)).toEqual({ entryMinute: 316, exitMinute: 329 })
    expect(p2HoldingWindow(330, 390)).toBeNull()

    // Early close 13:00 ET (210 minutes): flatten - 30 = 175 exclusive; exit cap = 200.
    expect(p2HoldingWindow(45, 210)).toEqual({ entryMinute: 46, exitMinute: 194 })
    expect(p2HoldingWindow(60, 210)).toEqual({ entryMinute: 61, exitMinute: 200 })
    expect(p2HoldingWindow(165, 210)).toEqual({ entryMinute: 166, exitMinute: 200 })
    expect(p2HoldingWindow(180, 210)).toBeNull()
    expect(RECURRING_P2_BOUNDARY_MINUTES).toContain(181)
    expect(RECURRING_P2_BOUNDARY_MINUTES).toContain(200)
    expect(RECURRING_P2_BOUNDARY_MINUTES).toContain(329)
  })

  test('uses exact open for entry, exact close for exit, causal <=5m backward fallback, and ignores future/out-of-session bars', () => {
    const bars: (readonly [number, number, number])[] = [
      [43, 98, 99.5], // 3m before entry 46
      [46, 100.25, 101.0], // exact entry 46 -> uses open 100.25
      [60, 102.0, 102.5], // 1m before missing entry 61 -> fallback close 102.5
      [62, 110.0, 111.0], // future relative to 61 -> must NOT be used for 61
      [70, 103.0, 103.5], // 6m before missing entry 76 -> exceeds 5m cap
      [194, 104.0, 104.75], // exact exit 194 -> uses close 104.75
      [197, 105.0, 105.5], // 3m before missing exit 200 -> fallback close 105.5
      [210, 999.0, 999.0], // out-of-session for 210m early close -> ignored
    ]
    const extracted = new Map(extractRecurringWindowPrices(bars, 210, 5))
    expect(extracted.get(46)).toBe(100.25)
    expect(extracted.get(61)).toBe(102.5)
    expect(extracted.has(76)).toBe(false)
    expect(extracted.get(194)).toBe(104.75)
    expect(extracted.get(200)).toBe(105.5)
    expect(extracted.has(209)).toBe(false)
    expect(extracted.has(329)).toBe(false)
  })
})

describe('recurring time-of-day Empirical-Bayes scoring and selection', () => {
  test('shrinks noisy/null history to lambda=0 and rejects every candidate', () => {
    const alternating = Array.from({ length: 10 }, (_, d) => {
      const sign = d % 2 === 0 ? 1 : -1
      return { AMD: 40 * sign, MSFT: -30 * sign, NVDA: 20 * sign, QQQ: 10 * sign }
    })
    const scores = computeRecurringTimeOfDayScores({
      policy,
      symbols,
      priorSessions: makePriorSessions({ perSessionReturnsBps: alternating }),
      entryMinute: 181,
      exitMinute: 329,
    })
    expect(scores.shrinkageLambda).toBe(0)
    expect(scores.validSymbolCount).toBe(symbols.length)
    expect(scores.scoresBySymbol.every((entry) => entry === null || entry.shrunkenSignalBps === 0)).toBe(true)

    const { atr } = makePlanner()
    const selection = selectObservedP2Candidates({
      policy,
      symbols,
      originatingMinute: 180,
      totalMinutes: 390,
      cm: symbols.map(() => 100),
      valM: symbols.map(() => true),
      atr,
      observed: {
        quotes: symbols.map(() => makeQuote(100, 2)),
        recurringPriorSessions: makePriorSessions({ perSessionReturnsBps: alternating }),
      },
    })
    expect(selection.coreLegs).toEqual([])
    expect(selection.etfLegs).toEqual([])
    expect(selection.side).toBeNull()
  })

  test('skips short early-close prior sessions and enforces minPriorSessions=5', () => {
    const shortPrior = [
      ...makePriorSessions({ count: 4, sessionMinutes: 390, returnsBpsBySymbol: { AMD: 40, MSFT: -40 } }),
      ...makePriorSessions({ count: 6, sessionMinutes: 210, entryMinute: 181, exitMinute: 200 }),
    ]
    const scores = computeRecurringTimeOfDayScores({
      policy,
      symbols,
      priorSessions: shortPrior,
      entryMinute: 181,
      exitMinute: 329,
    })
    expect(scores.validSymbolCount).toBe(0)
    expect(scores.shrinkageLambda).toBe(0)
  })

  test('hard-replaces trailing 30m momentum: enters on persistent recurring window edge even with zero/negative trailing 30m return', () => {
    const priorSessions = makePriorSessions({
      returnsBpsBySymbol: {
        AMD: 45,
        NVDA: 25,
        MSFT: -40,
        QQQ: 30,
      },
    })
    const { planner } = makePlanner(200)
    // Trailing 30m return (c150 -> cm) is strongly NEGATIVE for AMD/QQQ and POSITIVE for MSFT!
    const cm = symbols.map(() => 98)
    const c150 = symbols.map(() => 100)
    const orders = planner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm,
      vm: symbols.map(() => 1_000),
      c150,
      valM: symbols.map(() => true),
      val150: symbols.map(() => true),
      rollingEntry: true,
      observedRanking: {
        quotes: symbols.map(() => makeQuote(98, 2)),
        recurringPriorSessions: priorSessions,
      },
    })

    // Cross-sectional recurring legs admit LONG AMD (SEMI), SHORT MSFT (MEGA), LONG QQQ (ETF).
    const enterOrders = orders.filter((o) => o.action === 'ENTER')
    const bySym = new Map(enterOrders.map((o) => [o.symbol, o]))
    expect(orders).toHaveLength(3)
    expect(bySym.get('AMD')?.side).toBe('LONG')
    expect(bySym.get('MSFT')?.side).toBe('SHORT')
    expect(bySym.get('QQQ')?.side).toBe('LONG')
    const exported = planner.exportObservedP2()!
    expect(exported.netSignalBpsBySymbol.get('AMD')!).toBeGreaterThan(0)
    expect(exported.netSignalBpsBySymbol.get('MSFT')!).toBeLessThan(0)
    expect(exported.shortEligibilitySymbols).toContain('MSFT')
  })

  test('rejects strong same-day trailing 30m rally when prior recurring history is flat', () => {
    const { planner } = makePlanner(200)
    const orders = planner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: symbols.map(() => 103), // +300bp trailing 30m surge
      vm: symbols.map(() => 1_000),
      c150: symbols.map(() => 100),
      valM: symbols.map(() => true),
      val150: symbols.map(() => true),
      rollingEntry: true,
      observedRanking: {
        quotes: symbols.map(() => makeQuote(103, 1.5)),
        recurringPriorSessions: makePriorSessions({ returnsBpsBySymbol: {} }),
      },
    })
    expect(orders).toEqual([])
  })

  test('enforces spread, TOB, quote drift, adverse drift, exact 25bp spread boundary, cluster cap, and vol-norm floor', () => {
    const priorSessions = makePriorSessions({
      returnsBpsBySymbol: {
        AMD: 45,
        NVDA: 40,
        AVGO: 35,
        MSFT: -42,
        AAPL: 38,
        QQQ: 30,
        MU: 12, // below 10bp net after 2bp*2 = 4bp spread -> 8bp net < 10bp
        INTC: 15, // 15 - 4 = 11bp net, but with 250bp ATR -> 11/250 = 0.044 < 0.05
      },
    })
    const atr = symbols.map((s) => (s.symbol === 'INTC' ? 250 : 200))
    const quotes = symbols.map((s) => {
      if (s.symbol === 'NVDA') return makeQuote(100, OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps + 1)
      if (s.symbol === 'AVGO') return makeQuote(100, 2, 100_000, OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd - 1)
      if (s.symbol === 'AAPL') return makeQuote(100.4, 2) // 40bp quote-to-bar drift > 35bp
      if (s.symbol === 'AMD') return makeQuote(99.85, 2) // -15bp adverse drift for LONG < -10bp
      return makeQuote(100, 2)
    })
    const sel = selectObservedP2Candidates({
      policy,
      symbols,
      originatingMinute: 180,
      totalMinutes: 390,
      cm: symbols.map(() => 100),
      valM: symbols.map(() => true),
      atr,
      observed: { quotes, recurringPriorSessions: priorSessions },
    })
    expect(sel.coreLegs.map((leg) => [leg.sym, leg.side])).toEqual([['MSFT', -1]])
    expect(sel.etfLegs.map((leg) => [leg.sym, leg.side])).toEqual([['QQQ', 1]])

    // Exact 25bp spread boundary on $24.00 mid ($23.97 / $24.03) is admitted when signal clears 2*25 + 10 = 60bp.
    const boundaryQuote: XenonObservedQuote = {
      bidPrice: 23.97,
      askPrice: 24.03,
      midPrice: 24.0,
      spreadBps: 25,
      bidNotionalUsd: 20_000,
      askNotionalUsd: 20_000,
    }
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        endClose: 24.0,
        quote: boundaryQuote,
        atrBps: 200,
        shrunkenSignalBps: 61,
      }),
    ).toBeUndefined()
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'LONG',
        endClose: 24.0,
        quote: boundaryQuote,
        atrBps: 200,
        shrunkenSignalBps: 59,
      }),
    ).toContain('10bp net recurring signal')
    expect(
      observedP2ContinuationRejection({
        symbol: 'AMD',
        side: 'SHORT',
        endClose: 24.0,
        quote: makeQuote(24.0, 2),
        atrBps: 200,
        shrunkenSignalBps: 25,
      }),
    ).toContain('confirming recurring time-of-day signal')
  })

  test('preserves pinned legs with explicit sides when signal is absent and detects signal reversals', () => {
    const priorSessions = makePriorSessions({
      returnsBpsBySymbol: { AMD: 45, MSFT: -45, QQQ: 0 },
    })
    const { planner } = makePlanner(200, 93_005.28, XENON_TRIPLE_RISK_MULTIPLIER)
    const orders = planner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: symbols.map(() => 100),
      vm: symbols.map(() => 1_000),
      valM: symbols.map(() => true),
      rollingEntry: true,
      pinnedSymbols: new Set(['QQQ']),
      pinnedSides: new Map([['QQQ', 'SHORT']]),
      observedRanking: {
        quotes: symbols.map(() => makeQuote(100, 2)),
        recurringPriorSessions: priorSessions,
      },
    })
    const qqq = orders.find((o) => o.symbol === 'QQQ')
    expect(qqq?.action === 'ENTER' && qqq.side).toBe('SHORT')
    const exported = planner.exportObservedP2()!
    expect(exported.etfLegs).toMatchObject([{ sym: 'QQQ', side: -1, pinned: true }])
    expect(exported.shortEligibilitySymbols).not.toContain('QQQ')

    // When a strong recurring signal exists, it governs pinned-leg side so reconciliation rejects reversals.
    const reversedSessions = makePriorSessions({
      returnsBpsBySymbol: { AMD: 45, MSFT: -45, QQQ: 35 },
    })
    const { planner: revPlanner } = makePlanner(200, 93_005.28, XENON_TRIPLE_RISK_MULTIPLIER)
    const revOrders = revPlanner.onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: symbols.map(() => 100),
      vm: symbols.map(() => 1_000),
      valM: symbols.map(() => true),
      rollingEntry: true,
      pinnedSymbols: new Set(['QQQ']),
      pinnedSides: new Map([['QQQ', 'SHORT']]),
      observedRanking: {
        quotes: symbols.map(() => makeQuote(100, 2)),
        recurringPriorSessions: reversedSessions,
      },
    })
    const revQqq = revOrders.find((o) => o.symbol === 'QQQ')
    expect(revQqq?.action === 'ENTER' && revQqq.side).toBe('LONG')
    expect(computeObservedAtr10Bps([100, 120, 140, 160, 180, 200, 220, 240, 260, 280], 10)).toBe(190)
  })
})
