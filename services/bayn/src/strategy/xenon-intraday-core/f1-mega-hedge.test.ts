import { describe, expect, test } from 'bun:test'

import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import {
  F1_MEGA_HEDGE_MIN_PRIOR_RETURNS,
  rankF1MegaHedgeCandidates,
  type F1DirectionalBasketLeg,
  type F1MegaHedgeCandidate,
} from './f1-mega-hedge'
import type { XenonObservedQuote } from './observed-ranking'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy as policy } from './policy'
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

const idxOf = (symbol: string): number => {
  const idx = symbols.findIndex((meta) => meta.symbol === symbol)
  if (idx < 0) throw new Error(`Unknown symbol ${symbol}`)
  return idx
}

const megacaps = symbols.filter((meta) => meta.cluster === 'MEGACAP_TECH').map((meta) => meta.symbol)
const semis = symbols.filter((meta) => meta.cluster === 'SEMICONDUCTORS').map((meta) => meta.symbol)
const etfs = symbols.filter((meta) => meta.cluster === 'BROAD_INDEX').map((meta) => meta.symbol)

const makeQuote = (
  midPrice: number,
  spreadBps: number,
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

/**
 * Generates close histories from daily returns in bps for each symbol.
 * Returns `dailyReturnsBps.length + 1` sessions starting at 100.
 */
const closesFromReturns = (dailyReturnsBps: readonly (readonly number[])[]): number[][] => {
  const nSym = symbols.length
  const rows: number[][] = [Array.from({ length: nSym }, () => 100)]
  for (const dayRet of dailyReturnsBps) {
    const prev = rows.at(-1)!
    rows.push(prev.map((px, i) => px * (1 + (dayRet[i] ?? 0) / 10_000)))
  }
  return rows
}

const buildCorrelatedHistory = (options: {
  readonly sessions: number
  readonly direction?: 1 | -1
  readonly dirSymbols: readonly string[]
  readonly hedgeMatch: string
  readonly hedgeUncorrelated: string
  readonly hedgeAnti: string
  readonly hedgeHighIdio: string
}): number[][] => {
  const factor = [120, -90, 60, -140, 110, -70, 150, -100, 80, -130, 50, -60]
  // Orthogonal/uncorrelated idiosyncratic noise so hedgeUncorrelated is genuinely near-zero correlation.
  const idio = [100, 100, -100, -100, 100, 100, -100, -100, 100, 100, -100, -100]
  const dirSet = new Set(options.dirSymbols)
  const dirIdx = options.dirSymbols.map(idxOf)
  const matchIdx = idxOf(options.hedgeMatch)
  const uncorrIdx = idxOf(options.hedgeUncorrelated)
  const antiIdx = idxOf(options.hedgeAnti)
  const highIdioIdx = idxOf(options.hedgeHighIdio)
  const numReturns = options.sessions - 1

  const rets: number[][] = []
  for (let t = 0; t < numReturns; t++) {
    const f = factor[t % factor.length]!
    const u = idio[t % idio.length]!
    const row = Array.from({ length: symbols.length }, () => 0)
    for (const si of dirIdx) row[si] = f
    row[matchIdx] = f
    row[uncorrIdx] = 0.05 * f + 0.8 * u
    row[antiIdx] = -f
    row[highIdioIdx] = f + 3.0 * u
    // Ensure non-directional symbols stay clean if needed.
    for (const sym of megacaps) {
      if (
        !dirSet.has(sym) &&
        sym !== options.hedgeMatch &&
        sym !== options.hedgeUncorrelated &&
        sym !== options.hedgeAnti &&
        sym !== options.hedgeHighIdio
      ) {
        row[idxOf(sym)] = 0.2 * f
      }
    }
    rets.push(row)
  }

  // Override final drift subtly only if direction requested; closesFromReturns preserves macro test separately.
  return closesFromReturns(rets)
}

const makeMacroPlanner = (direction: 1 | -1, histCloses: readonly (readonly number[])[]) => {
  // Ensure ens235CumMedBps meets macroMinBps (12 bp) with requested sign by checking/adjusting tail drift if needed.
  const planner = new XenonIntradayCorePlanner(policy)
  const len = histCloses.length
  const adjustedCloses = histCloses.map((row) => [...row])
  if (len >= 6) {
    // Shift closes uniformly across the last 5 sessions so return correlations stay virtually unchanged
    // while aggregate macro signal cleanly points in `direction`.
    for (let t = len - 5; t < len; t++) {
      const mult = 1 + direction * (t - (len - 6)) * 0.004
      adjustedCloses[t] = adjustedCloses[t]!.map((px) => px * mult)
    }
  }
  planner.importHistory({
    histCloses: adjustedCloses,
    histRanges: Array.from({ length: len }, () => symbols.map(() => 200)),
    histDvols: Array.from({ length: len }, () =>
      symbols.map((meta) => (meta.cluster === 'BROAD_INDEX' ? 500_000_000 : 100_000_000)),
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
      close: adjustedCloses.at(-1) ?? symbols.map(() => 100),
      rangeBps: symbols.map(() => 200),
    },
  })
  return planner
}

describe('rankF1MegaHedgeCandidates', () => {
  test('prefers high-covariance variance-reducing hedge over anti-correlated, uncorrelated, and high-idiosyncratic-vol candidates', () => {
    const dirLegs: readonly F1DirectionalBasketLeg[] = [
      { si: idxOf('NVDA'), notionalUsd: 36_000 },
      { si: idxOf('INTC'), notionalUsd: 36_000 },
      { si: idxOf('QQQ'), notionalUsd: 45_000 },
    ]
    const histCloses = buildCorrelatedHistory({
      sessions: 12,
      dirSymbols: ['NVDA', 'INTC', 'QQQ'],
      hedgeMatch: 'MSFT',
      hedgeUncorrelated: 'AAPL',
      hedgeAnti: 'META',
      hedgeHighIdio: 'TSLA',
    })
    const candidates: readonly F1MegaHedgeCandidate[] = [
      { si: idxOf('AAPL'), sym: 'AAPL', px: 100, spreadBps: 1.0, sideTobUsd: 90_000, pinned: false },
      { si: idxOf('META'), sym: 'META', px: 100, spreadBps: 1.0, sideTobUsd: 90_000, pinned: false },
      { si: idxOf('MSFT'), sym: 'MSFT', px: 100, spreadBps: 1.0, sideTobUsd: 90_000, pinned: false },
      { si: idxOf('TSLA'), sym: 'TSLA', px: 100, spreadBps: 1.0, sideTobUsd: 90_000, pinned: false },
    ]

    const ranked = rankF1MegaHedgeCandidates({
      histCloses,
      directionalLegs: dirLegs,
      hedgeNotionalUsd: 36_000,
      candidates,
      holdMinutes: 119,
      totalMinutes: 390,
    })

    expect(ranked.map((c) => c.sym)).toEqual(['MSFT', 'AAPL', 'TSLA', 'META'])
    expect(ranked[0]!.holdVolReductionBps).toBeGreaterThan(0)
    expect(ranked[0]!.returnObservations).toBe(11)
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score)
    expect(ranked[2]!.holdVolReductionBps).toBeLessThan(0)
    expect(ranked[3]!.holdVolReductionBps).toBeLessThan(ranked[2]!.holdVolReductionBps)
  })

  test('penalizes executable spread cost proportional to hedge notional ratio k', () => {
    const dirLegs: readonly F1DirectionalBasketLeg[] = [
      { si: idxOf('NVDA'), notionalUsd: 36_000 },
      { si: idxOf('QQQ'), notionalUsd: 36_000 },
    ]
    const histCloses = buildCorrelatedHistory({
      sessions: 10,
      dirSymbols: ['NVDA', 'QQQ'],
      hedgeMatch: 'MSFT',
      hedgeUncorrelated: 'AAPL',
      hedgeAnti: 'META',
      hedgeHighIdio: 'TSLA',
    })
    // Give GOOGL identical returns to MSFT but a wider executable spread.
    const msftIdx = idxOf('MSFT')
    const googlIdx = idxOf('GOOGL')
    for (const row of histCloses) row[googlIdx] = row[msftIdx]!

    const ranked = rankF1MegaHedgeCandidates({
      histCloses,
      directionalLegs: dirLegs,
      hedgeNotionalUsd: 36_000,
      candidates: [
        { si: googlIdx, sym: 'GOOGL', px: 100, spreadBps: 2.8, sideTobUsd: 90_000, pinned: false },
        { si: msftIdx, sym: 'MSFT', px: 100, spreadBps: 0.4, sideTobUsd: 90_000, pinned: false },
      ],
      holdMinutes: 119,
      totalMinutes: 390,
    })

    expect(ranked.map((c) => c.sym)).toEqual(['MSFT', 'GOOGL'])
    expect(ranked[0]!.holdVolReductionBps).toBeCloseTo(ranked[1]!.holdVolReductionBps, 10)
    expect(ranked[0]!.roundTripCostBps).toBeCloseTo(0.5 * 0.4, 10)
    expect(ranked[1]!.roundTripCostBps).toBeCloseTo(0.5 * 2.8, 10)
    expect(ranked[0]!.score - ranked[1]!.score).toBeCloseTo(0.5 * (2.8 - 0.4), 10)
  })

  test('adapts hedge selection to actual surviving directional legs', () => {
    const numReturns = 10
    const factorA = [150, -120, 100, -140, 130, -110, 160, -90, 120, -130]
    const factorB = [-130, -110, 140, 120, -150, 100, -120, -140, 130, 110]
    const nvdaIdx = idxOf('NVDA')
    const amdIdx = idxOf('AMD')
    const aaplIdx = idxOf('AAPL')
    const msftIdx = idxOf('MSFT')
    const rets: number[][] = []
    for (let t = 0; t < numReturns; t++) {
      const row = Array.from({ length: symbols.length }, () => 0)
      row[nvdaIdx] = factorA[t]!
      row[aaplIdx] = factorA[t]!
      row[amdIdx] = factorB[t]!
      row[msftIdx] = factorB[t]!
      rets.push(row)
    }
    const histCloses = closesFromReturns(rets)
    const candidates: readonly F1MegaHedgeCandidate[] = [
      { si: aaplIdx, sym: 'AAPL', px: 100, spreadBps: 1.0, sideTobUsd: 80_000, pinned: false },
      { si: msftIdx, sym: 'MSFT', px: 100, spreadBps: 1.0, sideTobUsd: 80_000, pinned: false },
    ]

    const forNvda = rankF1MegaHedgeCandidates({
      histCloses,
      directionalLegs: [{ si: nvdaIdx, notionalUsd: 36_000 }],
      hedgeNotionalUsd: 36_000,
      candidates,
      holdMinutes: 119,
      totalMinutes: 390,
    })
    const forAmd = rankF1MegaHedgeCandidates({
      histCloses,
      directionalLegs: [{ si: amdIdx, notionalUsd: 36_000 }],
      hedgeNotionalUsd: 36_000,
      candidates,
      holdMinutes: 119,
      totalMinutes: 390,
    })

    expect(forNvda[0]!.sym).toBe('AAPL')
    expect(forAmd[0]!.sym).toBe('MSFT')
  })

  test('falls back deterministically when prior returns < F1_MEGA_HEDGE_MIN_PRIOR_RETURNS or variance is zero', () => {
    expect(F1_MEGA_HEDGE_MIN_PRIOR_RETURNS).toBe(5)
    const shortHistory = closesFromReturns(
      Array.from({ length: F1_MEGA_HEDGE_MIN_PRIOR_RETURNS - 1 }, () => symbols.map(() => 50)),
    )
    const candidates: readonly F1MegaHedgeCandidate[] = [
      { si: idxOf('TSLA'), sym: 'TSLA', px: 100, spreadBps: 1.0, sideTobUsd: 50_000, pinned: false },
      { si: idxOf('META'), sym: 'META', px: 100, spreadBps: 1.0, sideTobUsd: 80_000, pinned: false },
      { si: idxOf('AMZN'), sym: 'AMZN', px: 100, spreadBps: 1.0, sideTobUsd: 80_000, pinned: false },
      { si: idxOf('AAPL'), sym: 'AAPL', px: 100, spreadBps: 2.0, sideTobUsd: 90_000, pinned: false },
    ]
    const ranked = rankF1MegaHedgeCandidates({
      histCloses: shortHistory,
      directionalLegs: [{ si: idxOf('NVDA'), notionalUsd: 36_000 }],
      hedgeNotionalUsd: 36_000,
      candidates,
      holdMinutes: 119,
      totalMinutes: 390,
    })
    // holdVolReductionBps is 0 for all -> lower spreadBps wins, then higher sideTobUsd, then lower si.
    expect(ranked.every((c) => c.holdVolReductionBps === 0)).toBe(true)
    expect(ranked.map((c) => c.sym)).toEqual(['AMZN', 'META', 'TSLA', 'AAPL'])

    // Zero-variance flat history gives the same deterministic order.
    const flatHistory = Array.from({ length: 10 }, () => symbols.map(() => 100))
    const flatRanked = rankF1MegaHedgeCandidates({
      histCloses: flatHistory,
      directionalLegs: [{ si: idxOf('NVDA'), notionalUsd: 36_000 }],
      hedgeNotionalUsd: 36_000,
      candidates,
      holdMinutes: 119,
      totalMinutes: 390,
    })
    expect(flatRanked.every((c) => c.holdVolReductionBps === 0)).toBe(true)
    expect(flatRanked.map((c) => c.sym)).toEqual(['AMZN', 'META', 'TSLA', 'AAPL'])
  })

  test('places pinned candidates first regardless of score', () => {
    const histCloses = buildCorrelatedHistory({
      sessions: 10,
      dirSymbols: ['NVDA', 'QQQ'],
      hedgeMatch: 'MSFT',
      hedgeUncorrelated: 'AAPL',
      hedgeAnti: 'META',
      hedgeHighIdio: 'TSLA',
    })
    const ranked = rankF1MegaHedgeCandidates({
      histCloses,
      directionalLegs: [
        { si: idxOf('NVDA'), notionalUsd: 36_000 },
        { si: idxOf('QQQ'), notionalUsd: 36_000 },
      ],
      hedgeNotionalUsd: 36_000,
      candidates: [
        { si: idxOf('MSFT'), sym: 'MSFT', px: 100, spreadBps: 0.4, sideTobUsd: 90_000, pinned: false },
        { si: idxOf('TSLA'), sym: 'TSLA', px: 100, spreadBps: 2.5, sideTobUsd: 15_000, pinned: true },
      ],
      holdMinutes: 119,
      totalMinutes: 390,
    })
    expect(ranked[0]!.sym).toBe('TSLA')
  })
})

describe('XenonIntradayCorePlanner observed F1 mega hedge selection', () => {
  test('replaces -dm * ob with covariance/risk selection for both LONG and SHORT directional baskets while keeping legacy path byte-identical', () => {
    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
      const histCloses = buildCorrelatedHistory({
        sessions: 12,
        dirSymbols: ['NVDA', 'INTC', 'QQQ'],
        hedgeMatch: 'MSFT',
        hedgeUncorrelated: 'AAPL',
        hedgeAnti: 'META',
        hedgeHighIdio: 'TSLA',
      })

      // Make uncorrelated AAPL the biggest 2-minute loser (-dm * ob) while MSFT has matched covariance.
      const o0 = symbols.map(() => 100)
      const cm = symbols.map((meta) => {
        if (meta.symbol === 'AAPL') return 100 * (1 + (-direction * 40) / 10_000)
        if (meta.symbol === 'MSFT') return 100 * (1 + (direction * 15) / 10_000)
        return 100 * (1 + (direction * 20) / 10_000)
      })
      const c0 = symbols.map((_, i) => 0.5 * (100 + cm[i]!))
      const vm = symbols.map(() => 10_000)
      const val = symbols.map(() => true)

      const quotes = symbols.map((meta) => {
        if (meta.cluster === 'SEMICONDUCTORS') {
          if (meta.symbol === 'NVDA') return makeQuote(100, 0.85, 90_000, 90_000)
          if (meta.symbol === 'INTC') return makeQuote(100, 1.25, 90_000, 90_000)
          return makeQuote(100, 1.5, 40_000, 40_000)
        }
        if (meta.cluster === 'BROAD_INDEX') {
          return meta.symbol === 'QQQ' ? makeQuote(100, 0.4, 200_000, 200_000) : makeQuote(100, 1.0, 50_000, 50_000)
        }
        return makeQuote(100, 1.0, 90_000, 90_000)
      })

      // Legacy path (observedOpeningQuotes === undefined) MUST keep picking AAPL via -dm * ob.
      const legacyPlanner = makeMacroPlanner(direction, histCloses)
      legacyPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      const legacyOrders = legacyPlanner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm,
        vm,
        val0: val,
        valM: val,
      })
      const legacyHedge = legacyOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')
      expect(legacyHedge?.action === 'ENTER' ? legacyHedge.symbol : null).toBe('AAPL')
      expect(legacyHedge?.action === 'ENTER' ? legacyHedge.side : null).toBe(hedgeSide)

      // Observed path MUST pick MSFT (highest covariance/risk reduction) instead of AAPL (uncorrelated loser).
      const obsPlanner = makeMacroPlanner(direction, histCloses)
      obsPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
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
      const obsHedge = obsOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')
      expect(obsHedge?.action === 'ENTER' ? obsHedge.symbol : null).toBe('MSFT')
      expect(obsHedge?.action === 'ENTER' ? obsHedge.side : null).toBe(hedgeSide)
      expect(obsHedge?.action === 'ENTER' ? obsHedge.notionalUsd : null).toBe(
        legacyHedge?.action === 'ENTER' ? legacyHedge.notionalUsd : null,
      )
      // Directional legs and sizing stay identical.
      const legacyDir = legacyOrders
        .filter((o) => o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE')
        .map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}:${o.side}:${o.notionalUsd}` : ''))
      const obsDir = obsOrders
        .filter((o) => o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE')
        .map((o) => (o.action === 'ENTER' ? `${o.tag}:${o.symbol}:${o.side}:${o.notionalUsd}` : ''))
      expect(obsDir).toEqual(legacyDir)
    }
  })

  test('honors eligibleF1Hedge fallback, pins, and emits no orphan hedge or unhedged directional basket', () => {
    const histCloses = buildCorrelatedHistory({
      sessions: 12,
      dirSymbols: ['NVDA', 'INTC', 'QQQ'],
      hedgeMatch: 'MSFT',
      hedgeUncorrelated: 'AAPL',
      hedgeAnti: 'META',
      hedgeHighIdio: 'TSLA',
    })
    const o0 = symbols.map(() => 100)
    const cm = symbols.map(() => 100.2)
    const c0 = symbols.map(() => 100.1)
    const vm = symbols.map(() => 10_000)
    const val = symbols.map(() => true)
    const quotes = symbols.map((meta) => {
      if (meta.symbol === 'NVDA' || meta.symbol === 'INTC') return makeQuote(100, 1.0, 90_000, 90_000)
      if (meta.symbol === 'QQQ') return makeQuote(100, 0.4, 200_000, 200_000)
      return makeQuote(100, 1.0, 90_000, 90_000)
    })

    // Rejecting #1 MSFT via eligibleF1Hedge falls back to next ranked eligible mega (AMZN, +0.2*f beta).
    const fallbackPlanner = makeMacroPlanner(1, histCloses)
    fallbackPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    const fallbackOrders = fallbackPlanner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0,
      cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: quotes,
      eligibleF1Hedge: (order) => order.symbol !== 'MSFT',
    })
    const fallbackHedge = fallbackOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')
    expect(fallbackHedge?.action === 'ENTER' ? fallbackHedge.symbol : null).toBe('AMZN')

    // Same-side pinned mega stays selected even if its quote is null.
    const pinnedQuotes = quotes.map((q, i) => (symbols[i]!.symbol === 'TSLA' ? null : q))
    const pinnedPlanner = makeMacroPlanner(1, histCloses)
    pinnedPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    const pinnedOrders = pinnedPlanner.onBar(1, {
      totalMinutes: 390,
      positions: [],
      o0,
      c0,
      cm,
      vm,
      val0: val,
      valM: val,
      observedOpeningQuotes: pinnedQuotes,
      pinnedSymbols: new Set(['TSLA']),
      pinnedSides: new Map([['TSLA', 'SHORT']]),
    })
    expect(
      pinnedOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')?.action === 'ENTER'
        ? pinnedOrders.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!.symbol
        : null,
    ).toBe('TSLA')

    // No eligible hedge -> empty basket (no unhedged directional legs).
    const noHedgePlanner = makeMacroPlanner(1, histCloses)
    noHedgePlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    expect(
      noHedgePlanner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: quotes,
        eligibleF1Hedge: () => false,
      }),
    ).toEqual([])

    // No eligible directional legs -> empty basket (no orphan hedge).
    const noDirQuotes = quotes.map((q, i) =>
      semis.includes(symbols[i]!.symbol) || etfs.includes(symbols[i]!.symbol) ? null : q,
    )
    const noDirPlanner = makeMacroPlanner(1, histCloses)
    noDirPlanner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
    expect(
      noDirPlanner.onBar(1, {
        totalMinutes: 390,
        positions: [],
        o0,
        c0,
        cm,
        vm,
        val0: val,
        valM: val,
        observedOpeningQuotes: noDirQuotes,
      }),
    ).toEqual([])
  })
})
