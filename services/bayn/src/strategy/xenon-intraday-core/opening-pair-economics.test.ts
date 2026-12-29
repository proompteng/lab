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
import {
  evaluateFundedF1PairEconomics,
  evaluateObservedF1BasketEdge,
  evaluateObservedF1DirectionalLeg,
  roundTripOpeningSpreadCostBps,
} from './opening-pair-economics'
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

describe('opening F1 pair economics', () => {
  test('roundTripOpeningSpreadCostBps rejects invalid spreads and includes fee floor', () => {
    expect(roundTripOpeningSpreadCostBps(1)).toBeCloseTo(2.5, 10)
    expect(roundTripOpeningSpreadCostBps(0)).toBeCloseTo(0.5, 10)
    expect(roundTripOpeningSpreadCostBps(-1)).toBe(Number.POSITIVE_INFINITY)
    expect(roundTripOpeningSpreadCostBps(Number.NaN)).toBe(Number.POSITIVE_INFINITY)
  })

  test('directional leg rejects wrong direction, wrong relative move, and vanished net edge symmetrically', () => {
    for (const dm of [1, -1] as const) {
      expect(
        evaluateObservedF1DirectionalLeg({
          dm,
          dirObBps: -dm * 5,
          hedgeObBps: -dm * 10,
          dirSpreadBps: 1,
          pinned: false,
        }),
      ).toMatchObject({ admitted: false, reason: 'WRONG_DIRECTIONAL_MOVE' })

      expect(
        evaluateObservedF1DirectionalLeg({
          dm,
          dirObBps: dm * 10,
          hedgeObBps: dm * 15,
          dirSpreadBps: 1,
          pinned: false,
        }),
      ).toMatchObject({ admitted: false, reason: 'WRONG_RELATIVE_DIRECTION' })

      expect(
        evaluateObservedF1DirectionalLeg({
          dm,
          dirObBps: dm * 4,
          hedgeObBps: -dm * 5,
          dirSpreadBps: 2,
          pinned: false,
        }),
      ).toMatchObject({ admitted: false, reason: 'VANISHED_NET_EDGE' })

      expect(
        evaluateObservedF1DirectionalLeg({
          dm,
          dirObBps: dm * 12,
          hedgeObBps: dm * 12,
          dirSpreadBps: 1,
          pinned: false,
        }),
      ).toMatchObject({ admitted: true, reason: null })

      expect(
        evaluateObservedF1DirectionalLeg({
          dm,
          dirObBps: -dm * 20,
          hedgeObBps: dm * 20,
          dirSpreadBps: 100,
          pinned: true,
        }),
      ).toMatchObject({ admitted: true, reason: null })
    }
  })

  test('basket edge rejects invalid hedge ratios and vanished net pair edge after costs', () => {
    for (const dm of [1, -1] as const) {
      expect(
        evaluateObservedF1BasketEdge({
          dm,
          hedge: { notionalUsd: 30_000, obBps: dm * 20, spreadBps: 1, pinned: false },
          dirs: [{ notionalUsd: 35_000, obBps: dm * 20, spreadBps: 1, pinned: false }],
        }),
      ).toMatchObject({ admitted: false, reason: 'INVALID_HEDGE_RATIO' })

      expect(
        evaluateObservedF1BasketEdge({
          dm,
          hedge: { notionalUsd: 30_000, obBps: dm * 15, spreadBps: 3, pinned: false },
          dirs: [{ notionalUsd: 100_000, obBps: dm * 10, spreadBps: 2.5, pinned: false }],
        }),
      ).toMatchObject({ admitted: false, reason: 'VANISHED_PAIR_NET_EDGE' })

      expect(
        evaluateObservedF1BasketEdge({
          dm,
          hedge: { notionalUsd: 30_000, obBps: -dm * 5, spreadBps: 1, pinned: false },
          dirs: [{ notionalUsd: 100_000, obBps: dm * 20, spreadBps: 1, pinned: false }],
        }),
      ).toMatchObject({ admitted: true, reason: null })
    }
  })

  test('funded pair economics rejects same-side, zero/negative, reversed, overhedged, and insufficient offsets', () => {
    for (const [dirSide, hedgeSide] of [
      ['LONG', 'SHORT'],
      ['SHORT', 'LONG'],
    ] as const) {
      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide: dirSide,
          dirSide,
          hedgeNotionalMicros: 30_000_000_000n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'WRONG_RELATIVE_DIRECTION' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 0n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'UNUSABLE_HEDGE' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 45_000_000_000n,
          dirNotionalMicros: 36_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 36_000_000_000n,
          dirNotionalMicros: 36_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'HEDGE_REVERSES_OR_ZEROES_NET' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 80_000_000_000n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'OVERHEDGED_VANISHED_DIRECTIONAL_NET' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 9_000_000_000n,
          dirNotionalMicros: 100_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'INSUFFICIENT_HEDGE_OFFSET' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 12_000_000_000n,
          dirNotionalMicros: 100_000_000_000n,
          plannedHedgeNotionalMicros: 36_000_000_000n,
          plannedOrigDirNotionalMicros: 117_000_000_000n,
        }),
      ).toMatchObject({ admitted: false, reason: 'INSUFFICIENT_HEDGE_OFFSET' })

      expect(
        evaluateFundedF1PairEconomics({
          hedgeSide,
          dirSide,
          hedgeNotionalMicros: 36_000_000_000n,
          dirNotionalMicros: 117_000_000_000n,
          plannedHedgeNotionalMicros: 36_000_000_000n,
          plannedOrigDirNotionalMicros: 117_000_000_000n,
        }),
      ).toMatchObject({ admitted: true, reason: null })
    }
  })

  test('observed F1 scan emits no-trade on vanished net edge and mirrors LONG vs inverted SHORT', () => {
    for (const direction of [1, -1] as const) {
      const orders = runObservedF1({
        direction,
        defaultObBps: direction * 3,
        defaultSpreadBps: 2,
      })
      expect(orders).toEqual([])
    }
  })

  test('observed F1 scan emits no unhedged legs when all megacap hedges are unusable', () => {
    const noMegas = Object.fromEntries(megacaps.map((symbol) => [symbol, null]))
    for (const direction of [1, -1] as const) {
      const orders = runObservedF1({ direction, quoteOverrides: noMegas })
      expect(orders).toEqual([])
    }
  })

  test('observed F1 scan drops wrong-direction top semi and selects valid runner-up peer symmetrically', () => {
    expect(semis.length).toBeGreaterThanOrEqual(3)
    const [firstSemi, secondSemi, thirdSemi] = semis as [string, string, string]
    for (const direction of [1, -1] as const) {
      const orders = runObservedF1({
        direction,
        obBpsOverrides: {
          [firstSemi]: -direction * 15,
          [secondSemi]: direction * 25,
          [thirdSemi]: direction * 20,
        },
        quoteOverrides: {
          [firstSemi]: makeQuote(100, 0.5, 250_000, 250_000),
          [secondSemi]: makeQuote(100, 0.8, 120_000, 120_000),
          [thirdSemi]: makeQuote(100, 0.8, 110_000, 110_000),
        },
      })
      const enters = orders.filter((order) => order.action === 'ENTER')
      const dirSemis = enters.filter((order) => order.tag === 'F1_DIR_SEMI').map((order) => order.symbol)
      expect(dirSemis).not.toContain(firstSemi)
      expect(dirSemis).toContain(secondSemi)
      expect(dirSemis).toContain(thirdSemi)
      expect(enters.some((order) => order.tag === 'F1_MEGA_HEDGE')).toBe(true)
      expect(enters.some((order) => order.tag === 'F1_DIR_ETF')).toBe(true)
    }
  })

  test('observed F1 scan emits no orphan hedge when every directional leg fails economics', () => {
    const obBpsOverrides: Record<string, number> = {}
    for (const symbol of [...semis, ...etfs]) obBpsOverrides[symbol] = -10
    for (const symbol of megacaps) obBpsOverrides[symbol] = 30
    for (const direction of [1, -1] as const) {
      const signedOverrides = Object.fromEntries(
        Object.entries(obBpsOverrides).map(([symbol, bps]) => [symbol, direction * bps]),
      )
      const orders = runObservedF1({
        direction,
        obBpsOverrides: signedOverrides,
      })
      expect(orders).toEqual([])
    }
  })

  test('observed F1 scan ranks runner-up hedge by spread cost and skips pinned side mismatch', () => {
    expect(megacaps.length).toBeGreaterThanOrEqual(2)
    const [megaA, megaB] = megacaps as [string, string]
    for (const direction of [1, -1] as const) {
      const hedgeSide = direction === 1 ? 'SHORT' : 'LONG'
      const oppositeSide = direction === 1 ? 'LONG' : 'SHORT'
      const orders = runObservedF1({
        direction,
        obBpsOverrides: {
          [megaA]: -direction * 10,
          [megaB]: -direction * 9,
        },
        quoteOverrides: Object.fromEntries(
          megacaps.map((symbol) => [
            symbol,
            symbol === megaA
              ? makeQuote(100, 3.0, 90_000, 90_000)
              : symbol === megaB
                ? makeQuote(100, 0.5, 90_000, 90_000)
                : null,
          ]),
        ),
        pinnedSymbols: new Set([megaA]),
        pinnedSides: new Map([[megaA, oppositeSide]]),
      })
      const hedge = orders.find((order) => order.action === 'ENTER' && order.tag === 'F1_MEGA_HEDGE')
      expect(hedge?.action === 'ENTER' ? hedge.symbol : null).toBe(megaB)
      expect(hedge?.action === 'ENTER' ? hedge.side : null).toBe(hedgeSide)
    }
  })

  test('observed F1 scan excludes zero-hedge-budget ETF starvation when a semi fails economics', () => {
    expect(semis.length).toBeGreaterThanOrEqual(1)
    expect(etfs.length).toBeGreaterThanOrEqual(1)
    const badSemi = semis[0]!
    const goodSemi = semis[1]!
    const goodEtf = etfs[0]!
    for (const direction of [1, -1] as const) {
      const orders = runObservedF1({
        direction,
        riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
        obBpsOverrides: {
          [badSemi]: direction * 2,
          [goodSemi]: direction * 25,
          [goodEtf]: direction * 25,
        },
        quoteOverrides: {
          [badSemi]: makeQuote(100, 2.0, 300_000, 300_000),
          [goodSemi]: makeQuote(100, 0.6, 120_000, 120_000),
          [goodEtf]: makeQuote(100, 0.4, 200_000, 200_000),
        },
      })
      const enters = orders.filter((order) => order.action === 'ENTER')
      const etfOrder = enters.find((order) => order.tag === 'F1_DIR_ETF')
      const semiOrders = enters.filter((order) => order.tag === 'F1_DIR_SEMI')
      expect(semiOrders.map((order) => order.symbol)).not.toContain(badSemi)
      expect(etfOrder).toBeDefined()
    }
  })
})
