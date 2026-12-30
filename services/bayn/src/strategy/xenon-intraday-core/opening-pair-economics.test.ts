import { describe, expect, test } from 'bun:test'

import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from './policy'
import type { XenonObservedQuote } from './observed-ranking'
import { evaluateFundedF1Pair } from './opening-pair-economics'
import { usdToNotionalMicros, XenonIntradayCorePlanner, type XenonSymbolMeta } from './signals'

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

const symbolsInCluster = (cluster: XenonSymbolMeta['cluster']): readonly string[] =>
  symbols.filter((meta) => meta.cluster === cluster).map((meta) => meta.symbol)

const megacaps = symbolsInCluster('MEGACAP_TECH')
const semis = symbolsInCluster('SEMICONDUCTORS')
const etfs = symbolsInCluster('BROAD_INDEX')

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

const makeOpeningPlanner = (
  direction: 1 | -1,
  riskMultiplier: typeof XENON_BASE_RISK_MULTIPLIER | typeof XENON_TRIPLE_RISK_MULTIPLIER = XENON_BASE_RISK_MULTIPLIER,
) => {
  const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
  planner.importHistory({
    histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 100 + direction * d)),
    histRanges: Array.from({ length: 10 }, () => symbols.map(() => 200)),
    histDvols: Array.from({ length: 10 }, () =>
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
    prevDay: { close: symbols.map(() => 100), rangeBps: symbols.map(() => 200) },
  })
  return planner
}

const runObservedF1 = (input: {
  readonly direction: 1 | -1
  readonly obBpsOverrides?: Readonly<Record<string, number>>
  readonly defaultObBps?: number
  readonly quoteOverrides?: Readonly<Record<string, XenonObservedQuote | null>>
  readonly defaultSpreadBps?: number
  readonly defaultDepthUsd?: number
  readonly riskMultiplier?: typeof XENON_BASE_RISK_MULTIPLIER | typeof XENON_TRIPLE_RISK_MULTIPLIER
  readonly eligibleF1Hedge?: (order: { readonly symbol: string }) => boolean
  readonly eligibleCandidate?: (symbol: string, side?: 'LONG' | 'SHORT') => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
  readonly pinnedSides?: ReadonlyMap<string, 'LONG' | 'SHORT'>
}) => {
  const { direction } = input
  const defaultObBps = input.defaultObBps ?? direction * 20
  const defaultSpreadBps = input.defaultSpreadBps ?? 1.5
  const defaultDepthUsd = input.defaultDepthUsd ?? 60_000
  const o0 = symbols.map(() => 100)
  const cm = symbols.map((meta) => {
    const bps =
      input.obBpsOverrides !== undefined && Object.hasOwn(input.obBpsOverrides, meta.symbol)
        ? input.obBpsOverrides[meta.symbol]!
        : defaultObBps
    return 100 * (1 + bps / 10_000)
  })
  const c0 = symbols.map((_, i) => 0.5 * (100 + cm[i]!))
  const vm = symbols.map(() => 10_000)
  const val = symbols.map(() => true)
  const quotes = symbols.map((meta) => {
    if (input.quoteOverrides !== undefined && Object.hasOwn(input.quoteOverrides, meta.symbol)) {
      return input.quoteOverrides[meta.symbol] ?? null
    }
    return makeQuote(100, defaultSpreadBps, defaultDepthUsd, defaultDepthUsd)
  })
  const planner = makeOpeningPlanner(direction, input.riskMultiplier)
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
    ...(input.eligibleF1Hedge === undefined ? {} : { eligibleF1Hedge: input.eligibleF1Hedge }),
    ...(input.eligibleCandidate === undefined ? {} : { eligibleCandidate: input.eligibleCandidate }),
    ...(input.pinnedSymbols === undefined ? {} : { pinnedSymbols: input.pinnedSymbols }),
    ...(input.pinnedSides === undefined ? {} : { pinnedSides: input.pinnedSides }),
  })
}

const minOrderNotionalMicros = usdToNotionalMicros(policy.minOrderNotionalUsd)

describe('opening F1 pair invariants', () => {
  test('evaluateFundedF1Pair enforces opposite side, positive legs, non-reversal, and shipped min notional only', () => {
    for (const [dirSide, hedgeSide] of [
      ['LONG', 'SHORT'],
      ['SHORT', 'LONG'],
    ] as const) {
      expect(
        evaluateFundedF1Pair({
          hedgeSide: dirSide,
          dirSide,
          hedgeNotionalMicros: 30_000_000_000n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'WRONG_RELATIVE_DIRECTION' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 0n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'ABSENT_OR_ORPHAN_LEG' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 30_000_000_000n,
          dirNotionalMicros: 0n,
        }),
      ).toEqual({ admitted: false, reason: 'ABSENT_OR_ORPHAN_LEG' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 36_000_000_000n,
          dirNotionalMicros: 36_000_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 45_000_000_000n,
          dirNotionalMicros: 36_000_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 2_500_000_000n,
          dirNotionalMicros: 36_000_000_000n,
          unfilledHedgeNotionalMicros: 2_500_000_000n,
          minOrderNotionalMicros,
        }),
      ).toEqual({ admitted: false, reason: 'UNFILLED_HEDGE_BELOW_MIN_NOTIONAL' })

      // Already-held partial hedge below min order notional is preserved when unfilledHedgeNotionalMicros is omitted.
      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 2_500_000_000n,
          dirNotionalMicros: 36_000_000_000n,
        }),
      ).toEqual({ admitted: true, reason: null })

      // No arbitrary 10%, 50%-of-planned, or 75% hurdles: 8%, 12%, and 80% hedges that strictly reduce net pass.
      for (const hedgeMicros of [8_000_000_000n, 12_000_000_000n, 80_000_000_000n]) {
        expect(
          evaluateFundedF1Pair({
            hedgeSide,
            dirSide,
            hedgeNotionalMicros: hedgeMicros,
            dirNotionalMicros: 100_000_000_000n,
            unfilledHedgeNotionalMicros: hedgeMicros,
            minOrderNotionalMicros,
          }),
        ).toEqual({ admitted: true, reason: null })
      }

      // Worst-case exposure checks reject reversal or zeroed/non-positive exposure even when entry notionals look aligned.
      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 34_000_000_000n,
          dirNotionalMicros: 35_000_000_000n,
          hedgeExposureNotionalMicros: 34_800_000_000n,
          dirExposureNotionalMicros: 34_500_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 34_000_000_000n,
          dirNotionalMicros: 35_000_000_000n,
          hedgeExposureNotionalMicros: 0n,
          dirExposureNotionalMicros: 35_000_000_000n,
        }),
      ).toEqual({ admitted: false, reason: 'ABSENT_OR_ORPHAN_LEG' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 34_000_000_000n,
          dirNotionalMicros: 35_000_000_000n,
          hedgeExposureNotionalMicros: 34_000_000_000n,
          dirExposureNotionalMicros: 0n,
        }),
      ).toEqual({ admitted: false, reason: 'ABSENT_OR_ORPHAN_LEG' })

      expect(
        evaluateFundedF1Pair({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 34_000_000_000n,
          dirNotionalMicros: 35_000_000_000n,
          hedgeExposureNotionalMicros: 34_200_000_000n,
          dirExposureNotionalMicros: 34_600_000_000n,
        }),
      ).toEqual({ admitted: true, reason: null })
    }
  })

  test('observed F1 emits no directional-without-hedge when all megacaps are missing or exceed shipped 1.5bp half-spread', () => {
    const noMegas = Object.fromEntries(megacaps.map((symbol) => [symbol, null]))
    const wideMegas = Object.fromEntries(megacaps.map((symbol) => [symbol, makeQuote(100, 3.2, 60_000, 60_000)]))
    for (const direction of [1, -1] as const) {
      expect(runObservedF1({ direction, quoteOverrides: noMegas })).toEqual([])
      expect(runObservedF1({ direction, quoteOverrides: wideMegas })).toEqual([])
    }
  })

  test('observed F1 emits no orphan hedge when all semis (> 1.25bp half-spread or missing) and ETFs are unusable', () => {
    const unusableDirs = Object.fromEntries([
      ...semis.map((symbol) => [symbol, makeQuote(100, 2.6, 60_000, 60_000)]),
      ...etfs.map((symbol) => [symbol, null]),
    ])
    for (const direction of [1, -1] as const) {
      expect(runObservedF1({ direction, quoteOverrides: unusableDirs })).toEqual([])
    }
  })

  test('observed F1 excludes pinned opposite-side mega, semi, and ETF and preserves same-side pinned symbols', () => {
    const [megaA, megaB] = megacaps as [string, string]
    const [semiA, semiB] = semis as [string, string]
    const [etfA, etfB] = etfs as [string, string]
    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
      const dirSide = direction === 1 ? 'LONG' : 'SHORT'
      const orders = runObservedF1({
        direction,
        obBpsOverrides: {
          [megaA]: -direction * 20,
          [megaB]: -direction * 10,
        },
        quoteOverrides: {
          [megaA]: makeQuote(100, 1.0, 90_000, 90_000),
          [megaB]: makeQuote(100, 1.0, 90_000, 90_000),
          [semiA]: makeQuote(100, 0.5, 250_000, 250_000),
          [semiB]: makeQuote(100, 0.8, 120_000, 120_000),
          [etfA]: makeQuote(100, 0.4, 300_000, 300_000),
          [etfB]: makeQuote(100, 0.8, 120_000, 120_000),
        },
        pinnedSymbols: new Set([megaA, semiA, etfA]),
        pinnedSides: new Map([
          [megaA, dirSide],
          [semiA, hedgeSide],
          [etfA, hedgeSide],
        ]),
      })
      const enters = orders.filter((order) => order.action === 'ENTER')
      const hedge = enters.find((order) => order.tag === 'F1_MEGA_HEDGE')
      expect(hedge?.symbol).toBe(megaB)
      expect(hedge?.side).toBe(hedgeSide)
      expect(enters.filter((order) => order.tag === 'F1_DIR_SEMI').map((o) => o.symbol)).not.toContain(semiA)
      expect(enters.find((order) => order.tag === 'F1_DIR_ETF')?.symbol).toBe(etfB)

      const sameSidePinned = runObservedF1({
        direction,
        quoteOverrides: { [megaA]: null },
        pinnedSymbols: new Set([megaA]),
        pinnedSides: new Map([[megaA, hedgeSide]]),
      })
      expect(sameSidePinned.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')?.symbol).toBe(megaA)
    }
  })

  test('observed F1 preserves shipped mega score (-dm * ob) and does not suppress small valid opening moves', () => {
    const [megaA, megaB] = megacaps as [string, string]
    for (const direction of [1, -1] as const) {
      // Both megas are inside shipped 1.5bp half-spread cap (2.8bp vs 0.4bp full spread).
      // Shipped score picks megaA (-dm * ob = 10 > 9) without ad hoc spread-cost subtraction.
      // Mean opening move across 17 symbols: (15 * 4 - 10 - 9) / 17 = 2.41bp >= 2.0bp openMinBps.
      const orders = runObservedF1({
        direction,
        defaultObBps: direction * 4,
        defaultSpreadBps: 2.0,
        obBpsOverrides: {
          [megaA]: -direction * 10,
          [megaB]: -direction * 9,
        },
        quoteOverrides: Object.fromEntries(
          megacaps.map((symbol) => [
            symbol,
            symbol === megaA
              ? makeQuote(100, 2.8, 90_000, 90_000)
              : symbol === megaB
                ? makeQuote(100, 0.4, 90_000, 90_000)
                : null,
          ]),
        ),
      })
      const hedge = orders.find((order) => order.action === 'ENTER' && order.tag === 'F1_MEGA_HEDGE')
      expect(hedge?.action === 'ENTER' ? hedge.symbol : null).toBe(megaA)
      expect(orders.some((order) => order.action === 'ENTER' && order.tag !== 'F1_MEGA_HEDGE')).toBe(true)
    }
  })

  test('observed F1 keeps a single eligible directional leg (deferring proportional hedge rescaling to funding)', () => {
    const soleSemi = semis[0]!
    for (const direction of [1, -1] as const) {
      const orders = runObservedF1({
        direction,
        eligibleCandidate: (sym, side) => {
          const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
          if (side === hedgeSide) return megacaps.includes(sym)
          return sym === soleSemi
        },
      })
      const enters = orders.filter((order) => order.action === 'ENTER')
      expect(enters.some((o) => o.tag === 'F1_MEGA_HEDGE')).toBe(true)
      expect(enters.filter((o) => o.tag !== 'F1_MEGA_HEDGE').map((o) => o.symbol)).toEqual([soleSemi])
    }
  })

  test('observed F1 preserves pinned directional fill when all quotes are missing without emitting fresh unhedged orders', () => {
    const allNull = Object.fromEntries(symbols.map((meta) => [meta.symbol, null]))
    const noMegas = Object.fromEntries(megacaps.map((symbol) => [symbol, null]))
    const etfPin = etfs[0]!

    for (const direction of [1, -1] as const) {
      const dirSide = direction === 1 ? 'LONG' : 'SHORT'

      // Unpinned with all quotes null emits nothing.
      expect(runObservedF1({ direction, quoteOverrides: allNull })).toEqual([])

      // Exact #17876 xenon-observed-ranking.test.ts reproduction: pinned NVDA with all quotes masked null.
      for (const pinnedSides of [undefined, new Map([['NVDA', dirSide]] as const)] as const) {
        const orders = runObservedF1({
          direction,
          quoteOverrides: allNull,
          pinnedSymbols: new Set(['NVDA']),
          ...(pinnedSides === undefined ? {} : { pinnedSides }),
        })
        expect(orders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual(['NVDA'])
      }

      // Pinned directional semi with liquid unpinned semis/ETFs and missing/blocked megacaps preserves only the pin.
      const semiPinOrders = runObservedF1({
        direction,
        quoteOverrides: noMegas,
        pinnedSymbols: new Set(['NVDA']),
        pinnedSides: new Map([['NVDA', dirSide]]),
        eligibleF1Hedge: () => false,
      })
      expect(semiPinOrders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual(['NVDA'])

      // Pinned directional ETF with liquid unpinned semis/ETFs and missing megacaps preserves only the ETF pin.
      const etfPinOrders = runObservedF1({
        direction,
        quoteOverrides: noMegas,
        pinnedSymbols: new Set([etfPin]),
        pinnedSides: new Map([[etfPin, dirSide]]),
      })
      expect(etfPinOrders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual([etfPin])
    }
  })

  test('observed F1 preserves pinned hedge fill when directional legs are missing or blocked, and drops unpinned orphan hedges', () => {
    const [megaA] = megacaps as [string]
    const unusableDirs = Object.fromEntries([...semis, ...etfs].map((symbol) => [symbol, null]))

    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'

      // Pinned (already filled) hedge survives even when all directional legs are missing or blocked.
      const pinnedMissing = runObservedF1({
        direction,
        quoteOverrides: unusableDirs,
        pinnedSymbols: new Set([megaA]),
        pinnedSides: new Map([[megaA, hedgeSide]]),
      })
      expect(pinnedMissing.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual([megaA])

      const pinnedBlocked = runObservedF1({
        direction,
        pinnedSymbols: new Set([megaA]),
        pinnedSides: new Map([[megaA, hedgeSide]]),
        eligibleCandidate: (sym) => sym === megaA,
      })
      expect(pinnedBlocked.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual([megaA])

      // Unpinned fresh opening with all directional legs blocked emits no standalone hedge.
      const unpinnedBlocked = runObservedF1({
        direction,
        eligibleCandidate: (sym, side) => side === hedgeSide && megacaps.includes(sym),
      })
      expect(unpinnedBlocked).toEqual([])
    }
  })

  test('observed F1 rejects wrong-side pins when megacaps are missing', () => {
    const [megaA] = megacaps as [string]
    const noMegas = Object.fromEntries(megacaps.map((symbol) => [symbol, null]))

    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
      const dirSide = direction === 1 ? 'LONG' : 'SHORT'

      expect(
        runObservedF1({
          direction,
          quoteOverrides: noMegas,
          pinnedSymbols: new Set(['NVDA']),
          pinnedSides: new Map([['NVDA', hedgeSide]]),
        }),
      ).toEqual([])

      expect(
        runObservedF1({
          direction,
          quoteOverrides: noMegas,
          pinnedSymbols: new Set([megaA]),
          pinnedSides: new Map([[megaA, dirSide]]),
        }),
      ).toEqual([])
    }
  })

  test('observed F1 rotates reentry-blocked top megacap even when eligibleF1Hedge is provided', () => {
    const [megaA, megaB] = megacaps as [string, string]
    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
      const rotated = runObservedF1({
        direction,
        obBpsOverrides: {
          [megaA]: -direction * 25,
          [megaB]: -direction * 15,
        },
        eligibleF1Hedge: () => true,
        eligibleCandidate: (sym, side) => !(sym === megaA && side === hedgeSide),
      })
      const hedge = rotated.find((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')
      expect(hedge?.action === 'ENTER' ? hedge.symbol : null).toBe(megaB)

      const allBlocked = runObservedF1({
        direction,
        eligibleF1Hedge: () => true,
        eligibleCandidate: (sym, side) => !(side === hedgeSide && megacaps.includes(sym)),
      })
      expect(allBlocked).toEqual([])
    }
  })
})
