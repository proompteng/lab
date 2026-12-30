import { describe, expect, test } from 'bun:test'

import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import {
  allocateF1NeutralRiskBasket,
  DEFAULT_F1_NEUTRAL_RISK_CONFIG,
  estimatePreSignalCorrelationMatrix,
  solveTargetedRiskBudgetWeights,
  type F1JointLegInput,
} from './f1-neutral-risk-allocation'
import { evaluateFundedF1Pair } from './opening-pair-economics'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from './policy'
import { XenonIntradayCorePlanner, type XenonSymbolMeta } from './signals'

const buildPriorCloses = (returnsMatrix: readonly (readonly number[])[], start = 100): number[][] => {
  const nLegs = returnsMatrix[0]?.length ?? 0
  const rows: number[][] = [Array.from({ length: nLegs }, () => start)]
  for (const stepRets of returnsMatrix) {
    const prev = rows.at(-1)!
    rows.push(stepRets.map((r, i) => prev[i]! * Math.exp(r)))
  }
  return rows
}

/** Deterministic factor series with orthogonal noise so sample correlations match economic structure. */
const makeFactorCloses = (
  nReturns: number,
  loadings: readonly { readonly mkt: number; readonly semi: number; readonly idio: number; readonly seed: number }[],
) => {
  const series = (seed: number, len: number): number[] => {
    let x = seed >>> 0
    const out: number[] = []
    for (let i = 0; i < len; i++) {
      x = (1664525 * x + 1013904223) >>> 0
      const u1 = Math.max(1e-6, (x & 0xffffff) / 0x1000000)
      x = (1664525 * x + 1013904223) >>> 0
      const u2 = (x & 0xffffff) / 0x1000000
      out.push(Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * 0.01)
    }
    return out
  }
  const fMkt = series(11, nReturns)
  const fSemi = series(29, nReturns)
  const idioByLeg = loadings.map((l) => series(l.seed, nReturns))
  const returnsMatrix: number[][] = []
  for (let t = 0; t < nReturns; t++) {
    returnsMatrix.push(loadings.map((l, i) => l.mkt * fMkt[t]! + l.semi * fSemi[t]! + l.idio * idioByLeg[i]![t]!))
  }
  const closes = buildPriorCloses(returnsMatrix)
  return loadings.map((_, i) => closes.map((row) => row[i]!))
}

const makeLegs = (
  specs: readonly {
    readonly symbol: string
    readonly tag: 'F1_MEGA_HEDGE' | 'F1_DIR_SEMI' | 'F1_DIR_ETF'
    readonly side: 'LONG' | 'SHORT'
    readonly baselineNotionalUsd: number
    readonly maxNotionalUsd: number
    readonly atr10Bps: number
    readonly halfSpreadBps: number
    readonly priorCloses: readonly number[]
  }[],
): readonly F1JointLegInput[] => specs

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

describe('f1 neutral-risk joint allocation', () => {
  test('estimatePreSignalCorrelationMatrix requires >= 5 common returns and guarantees SPD shrinkage', () => {
    const tooShort = makeFactorCloses(4, [
      { mkt: 1, semi: 0, idio: 0.2, seed: 1 },
      { mkt: 1, semi: 0, idio: 0.2, seed: 2 },
    ])
    expect(estimatePreSignalCorrelationMatrix(tooShort)).toBeNull()

    const valid = makeFactorCloses(19, [
      { mkt: 1, semi: 0, idio: 0.01, seed: 101 },
      { mkt: 1, semi: 0, idio: 0.01, seed: 202 },
    ])
    const est = estimatePreSignalCorrelationMatrix(valid, DEFAULT_F1_NEUTRAL_RISK_CONFIG)
    expect(est).not.toBeNull()
    expect(est!.commonReturnCount).toBe(19)
    expect(est!.correlation[0]![0]).toBe(1)
    expect(est!.correlation[1]![1]).toBe(1)
    // Shrunk by 0.25 toward identity: even identical factor series cap at <= 0.75 * 0.95 <= 0.75.
    expect(est!.correlation[0]![1]).toBeLessThanOrEqual(0.75 + 1e-9)
    expect(est!.correlation[0]![1]).toBeGreaterThan(0.6)
  })

  test('solveTargetedRiskBudgetWeights achieves exact risk-budget parity across correlated legs', () => {
    const sigma = [
      [0.035 ** 2, 0.65 * 0.035 * 0.03, 0.65 * 0.035 * 0.015],
      [0.65 * 0.035 * 0.03, 0.03 ** 2, 0.65 * 0.03 * 0.015],
      [0.65 * 0.035 * 0.015, 0.65 * 0.03 * 0.015, 0.015 ** 2],
    ]
    const budgets = [1.0, 1.0, 0.4]
    const w = solveTargetedRiskBudgetWeights(sigma, budgets, 100)
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 10)
    const sw = sigma.map((row) => row.reduce((sum, v, j) => sum + v * w[j]!, 0))
    const totalVar = w.reduce((sum, wi, i) => sum + wi * sw[i]!, 0)
    const bSum = budgets.reduce((a, b) => a + b, 0)
    for (let i = 0; i < w.length; i++) {
      expect((w[i]! * sw[i]!) / totalVar).toBeCloseTo(budgets[i]! / bSum, 6)
    }
  })

  test('reduces overlapping sector-index ETF weight and preserves diversifying ETF weight at comparable gross', () => {
    const [hHigh, s1High, s2High, eHigh] = makeFactorCloses(19, [
      { mkt: 1.0, semi: 0.2, idio: 0.5, seed: 10 },
      { mkt: 0.8, semi: 1.4, idio: 0.8, seed: 20 },
      { mkt: 0.8, semi: 1.3, idio: 0.8, seed: 30 },
      { mkt: 1.0, semi: 0.9, idio: 0.3, seed: 40 },
    ])
    const highOverlap = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'MSFT',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 180,
          halfSpreadBps: 1.35,
          priorCloses: hHigh!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1High!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2High!,
        },
        {
          symbol: 'QQQ',
          tag: 'F1_DIR_ETF',
          side: 'LONG',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 150,
          halfSpreadBps: 0.4,
          priorCloses: eHigh!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      minOrderNotionalUsd: 3_000,
    })

    const [hLow, s1Low, s2Low, eLow] = makeFactorCloses(19, [
      { mkt: 1.0, semi: 0.2, idio: 0.5, seed: 10 },
      { mkt: 0.8, semi: 1.4, idio: 0.8, seed: 20 },
      { mkt: 0.8, semi: 1.3, idio: 0.8, seed: 30 },
      { mkt: 0.1, semi: 0.0, idio: 1.2, seed: 41 },
    ])
    const lowOverlap = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'MSFT',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 180,
          halfSpreadBps: 1.35,
          priorCloses: hLow!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1Low!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2Low!,
        },
        {
          symbol: 'IWM',
          tag: 'F1_DIR_ETF',
          side: 'LONG',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 160,
          halfSpreadBps: 0.4,
          priorCloses: eLow!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      minOrderNotionalUsd: 3_000,
    })

    expect(highOverlap.applied).toBe(true)
    expect(lowOverlap.applied).toBe(true)
    // Comparable gross preserved (no shrinking to manufacture lower risk).
    expect(highOverlap.allocatedGrossUsd).toBeCloseTo(278_717, 0)
    expect(lowOverlap.allocatedGrossUsd).toBeCloseTo(278_717, 0)
    // Zero hard vetoes: every leg stays >= $3,000.
    for (const leg of highOverlap.legs) expect(leg.allocatedNotionalUsd).toBeGreaterThanOrEqual(3_000)
    for (const leg of lowOverlap.legs) expect(leg.allocatedNotionalUsd).toBeGreaterThanOrEqual(3_000)
    // High-overlap ETF receives smaller risk budget and smaller dollar weight than diversifying ETF.
    expect(highOverlap.etfRiskBudgetWeight!).toBeLessThan(lowOverlap.etfRiskBudgetWeight!)
    expect(highOverlap.legs[3]!.allocatedNotionalUsd).toBeLessThan(lowOverlap.legs[3]!.allocatedNotionalUsd)
    // Projected stress strictly improves versus fixed baseline on overlapping sector-index basket.
    expect(highOverlap.allocatedProjectedStressUsd!).toBeLessThan(highOverlap.baselineProjectedStressUsd!)
  })

  test('charges 1.5x short collateral asymmetrically on LONG vs SHORT F1 days', () => {
    const [hC, s1C, s2C, eC] = makeFactorCloses(19, [
      { mkt: 1.0, semi: 0.2, idio: 0.4, seed: 12 },
      { mkt: 0.9, semi: 1.2, idio: 0.7, seed: 22 },
      { mkt: 0.9, semi: 1.1, idio: 0.7, seed: 32 },
      { mkt: 1.0, semi: 0.6, idio: 0.3, seed: 42 },
    ])
    const longF1 = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'MSFT',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 180,
          halfSpreadBps: 1.35,
          priorCloses: hC!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1C!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2C!,
        },
        {
          symbol: 'QQQ',
          tag: 'F1_DIR_ETF',
          side: 'LONG',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 150,
          halfSpreadBps: 0.4,
          priorCloses: eC!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      minOrderNotionalUsd: 3_000,
    })
    const shortF1 = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'MSFT',
          tag: 'F1_MEGA_HEDGE',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 180,
          halfSpreadBps: 1.35,
          priorCloses: hC!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1C!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2C!,
        },
        {
          symbol: 'QQQ',
          tag: 'F1_DIR_ETF',
          side: 'SHORT',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 150,
          halfSpreadBps: 0.4,
          priorCloses: eC!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      minOrderNotionalUsd: 3_000,
    })

    expect(longF1.applied).toBe(true)
    expect(shortF1.applied).toBe(true)
    // Short hedge (1.5x collateral) gets strictly smaller hedge-to-dir ratio than long hedge (1.0x collateral).
    expect(longF1.targetHedgeToDirRatio!).toBeLessThan(shortF1.targetHedgeToDirRatio!)
    expect(longF1.legs[0]!.allocatedNotionalUsd).toBeLessThan(shortF1.legs[0]!.allocatedNotionalUsd)
    // Neither side can ever exceed 0.50 hedge-to-dir ratio (cannot reverse or zero net direction).
    expect(shortF1.targetHedgeToDirRatio!).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(shortF1.allocatedNetUsd).toBeGreaterThan(0)
    expect(longF1.allocatedNetUsd).toBeGreaterThan(0)
  })

  test('shrinks noisy low-correlation hedge relative to tight high-correlation hedge and keeps buyingPower cap', () => {
    const [noisyH, s1, s2, e1] = makeFactorCloses(19, [
      { mkt: 0.3, semi: 0.0, idio: 2.5, seed: 55 },
      { mkt: 1.0, semi: 1.2, idio: 0.5, seed: 25 },
      { mkt: 1.0, semi: 1.1, idio: 0.5, seed: 35 },
      { mkt: 1.0, semi: 0.7, idio: 0.3, seed: 45 },
    ])
    const [tightH] = makeFactorCloses(19, [{ mkt: 1.0, semi: 0.5, idio: 0.2, seed: 65 }])

    const noisy = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'TSLA',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 400,
          halfSpreadBps: 1.5,
          priorCloses: noisyH!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2!,
        },
        {
          symbol: 'QQQ',
          tag: 'F1_DIR_ETF',
          side: 'LONG',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 150,
          halfSpreadBps: 0.4,
          priorCloses: e1!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      buyingPowerBudgetUsd: 305_000,
      minOrderNotionalUsd: 3_000,
    })
    const tight = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'AAPL',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 160,
          halfSpreadBps: 0.85,
          priorCloses: tightH!,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: s1!,
        },
        {
          symbol: 'AVGO',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 66_300,
          maxNotionalUsd: 114_766,
          atr10Bps: 300,
          halfSpreadBps: 1.25,
          priorCloses: s2!,
        },
        {
          symbol: 'QQQ',
          tag: 'F1_DIR_ETF',
          side: 'LONG',
          baselineNotionalUsd: 79_817,
          maxNotionalUsd: 114_766,
          atr10Bps: 150,
          halfSpreadBps: 0.4,
          priorCloses: e1!,
        },
      ]),
      netBudgetUsd: 267_569,
      grossBudgetUsd: 278_717,
      minOrderNotionalUsd: 3_000,
    })

    expect(noisy.applied).toBe(true)
    expect(tight.applied).toBe(true)
    expect(noisy.legs[0]!.allocatedNotionalUsd).toBeLessThan(tight.legs[0]!.allocatedNotionalUsd)
    expect(noisy.allocatedBuyingPowerUsd).toBeLessThanOrEqual(305_000.01)
  })

  test('falls back cleanly without altering baseline when insufficient return history exists', () => {
    const shortCloses = [100, 101, 102, 103]
    const result = allocateF1NeutralRiskBasket({
      legs: makeLegs([
        {
          symbol: 'MSFT',
          tag: 'F1_MEGA_HEDGE',
          side: 'SHORT',
          baselineNotionalUsd: 36_000,
          maxNotionalUsd: 43_000,
          atr10Bps: 180,
          halfSpreadBps: 1.35,
          priorCloses: shortCloses,
        },
        {
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
          baselineNotionalUsd: 36_000,
          maxNotionalUsd: 43_000,
          atr10Bps: 350,
          halfSpreadBps: 0.85,
          priorCloses: shortCloses,
        },
      ]),
      netBudgetUsd: 89_000,
      grossBudgetUsd: 162_000,
      minOrderNotionalUsd: 3_000,
    })
    expect(result.applied).toBe(false)
    expect(result.legs.map((l) => l.allocatedNotionalUsd)).toEqual([36_000, 36_000])
  })

  test('evaluateFundedF1Pair rejects conservative exposure-price reversal even when entry notionals look net-positive', () => {
    const okEntry = evaluateFundedF1Pair({
      hedgeSide: 'SHORT',
      dirSide: 'LONG',
      hedgeNotionalMicros: 30_000_000_000n,
      dirNotionalMicros: 31_000_000_000n,
      hedgeExposureNotionalMicros: 31_500_000_000n,
      dirExposureNotionalMicros: 30_500_000_000n,
    })
    expect(okEntry.admitted).toBe(false)
    expect(okEntry.reason).toBe('HEDGE_REVERSES_OR_ZEROES_NET')

    const safe = evaluateFundedF1Pair({
      hedgeSide: 'SHORT',
      dirSide: 'LONG',
      hedgeNotionalMicros: 15_000_000_000n,
      dirNotionalMicros: 35_000_000_000n,
      hedgeExposureNotionalMicros: 15_200_000_000n,
      dirExposureNotionalMicros: 34_800_000_000n,
    })
    expect(safe.admitted).toBe(true)
    expect(safe.reason).toBeNull()
  })

  test('XenonIntradayCorePlanner keeps legacy_fixed byte-identical and applies neutral_risk only when opted in', () => {
    const closes = makeFactorCloses(
      12,
      symbols.map((meta, i) => ({
        mkt: 1.0,
        semi: meta.cluster === 'SEMICONDUCTORS' ? 1.2 : meta.symbol === 'QQQ' ? 0.8 : 0.2,
        idio: 0.4,
        seed: 100 + i * 17,
      })),
    )
    // Add strong upward drift so macro F1 triggers reliably.
    const histCloses = Array.from({ length: 12 }, (_, d) => symbols.map((_, i) => closes[i]![d]! * (1 + 0.008 * d)))
    const histRanges = Array.from({ length: 12 }, () =>
      symbols.map((meta) => (meta.cluster === 'SEMICONDUCTORS' ? 320 : meta.cluster === 'BROAD_INDEX' ? 150 : 180)),
    )
    const histDvols = Array.from({ length: 12 }, () =>
      symbols.map((meta) => (meta.cluster === 'BROAD_INDEX' ? 500_000_000 : 100_000_000)),
    )
    const runPlanner = (
      mode?: 'legacy_fixed' | 'neutral_risk',
      riskMultiplier:
        | typeof XENON_BASE_RISK_MULTIPLIER
        | typeof XENON_TRIPLE_RISK_MULTIPLIER = XENON_BASE_RISK_MULTIPLIER,
      f1GrossCapUsd?: number,
    ) => {
      const planner = new XenonIntradayCorePlanner(policy, {
        riskMultiplier,
        ...(mode === undefined ? {} : { f1AllocationMode: mode }),
        ...(f1GrossCapUsd === undefined ? {} : { f1GrossCapUsd }),
      })
      planner.importHistory({ histCloses, histRanges, histDvols, lastSymbols: v52CandidateSymbols })
      planner.onSessionStart({
        date: '2026-09-04',
        equityUsd: 93_005.28,
        totalMinutes: 390,
        flattenBeforeCloseMinutes: 5,
        symbols,
        hasPrevDay: true,
        prevDay: { close: histCloses.at(-1)!, rangeBps: histRanges.at(-1)! },
      })
      const o0 = symbols.map(() => 100)
      const c0 = symbols.map(() => 100.1)
      const cm = symbols.map(() => 100.2)
      const vm = symbols.map(() => 10_000)
      const val = symbols.map(() => true)
      planner.onBar(0, { totalMinutes: 390, positions: [], o0, c0, val0: val })
      return planner.onBar(1, { totalMinutes: 390, positions: [], o0, c0, cm, vm, val0: val, valM: val })
    }

    const defaultOrders = runPlanner(undefined, XENON_TRIPLE_RISK_MULTIPLIER)
    const legacyOrders = runPlanner('legacy_fixed', XENON_TRIPLE_RISK_MULTIPLIER)
    expect(defaultOrders).toEqual(legacyOrders)

    const neutralOrders = runPlanner('neutral_risk', XENON_TRIPLE_RISK_MULTIPLIER, 278_717)
    expect(neutralOrders.length).toBe(legacyOrders.length)
    expect(neutralOrders.map((o) => (o.action === 'ENTER' ? `${o.symbol}:${o.side}:${o.tag}` : ''))).toEqual(
      legacyOrders.map((o) => (o.action === 'ENTER' ? `${o.symbol}:${o.side}:${o.tag}` : '')),
    )
    const neutralGross = neutralOrders.reduce((s, o) => s + (o.action === 'ENTER' ? o.notionalUsd : 0), 0)
    expect(neutralGross).toBeLessThanOrEqual(278_717.01)
    expect(neutralGross).toBeGreaterThan(270_000)
    // Relative weights must differ from fixed allocation under correlated semi+ETF+megacap returns.
    expect(neutralOrders.map((o) => (o.action === 'ENTER' ? o.notionalMicros : 0n))).not.toEqual(
      legacyOrders.map((o) => (o.action === 'ENTER' ? o.notionalMicros : 0n)),
    )
  })
})
