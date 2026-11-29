import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  E_PROCESS_INITIAL_WEALTH,
  E_PROCESS_SCALE,
  SequentialEvidenceStatus,
  adjustPeakToValidEValue,
  ceilDiv,
  computePredictableKellyBetMicros,
  defaultSequentialEProcessConfig,
  directedReturnDifferencesMicros,
  evaluateAdaptiveReturnSeries,
  evaluateBettingMixtureSeries,
  floorDiv,
  maxSafeBetMicros,
  runSequentialEProcess,
  selectEBhStrategies,
  stepEValue,
  unsafeBrandStoppedEValue,
} from './sequential-confidence'

describe('sequential betting e-process, directed quantization, and Wang-Ramdas e-BH', () => {
  test('promotes a Sharpe ~1.5 scale-invariant return stream and freezes stopped witness at first crossing', () => {
    const series: bigint[] = []
    for (let i = 0; i < 120; i += 1) {
      series.push(i % 2 === 0 ? 6_500n : -1_500n)
    }
    const outcome = Result.getOrThrow(evaluateAdaptiveReturnSeries(defaultSequentialEProcessConfig, series))
    expect(outcome.promoted).toBe(true)
    expect(outcome.decayed).toBe(false)
    expect(outcome.status).toBe(SequentialEvidenceStatus.Promoted)
    expect(BigInt(outcome.selectorEValue)).toBeGreaterThanOrEqual(E_PROCESS_INITIAL_WEALTH * 20n)
    expect(BigInt(outcome.selectorEValue)).toBeLessThanOrEqual(BigInt(outcome.diagnosticPeakWealth))
  })

  test('rolling decay window detects post-promotion alpha decay even after long profitable history', () => {
    const series: bigint[] = [
      ...Array.from({ length: 120 }, () => 8_000n),
      ...Array.from({ length: 25 }, () => -25_000n),
    ]
    const outcome = Result.getOrThrow(
      evaluateAdaptiveReturnSeries(defaultSequentialEProcessConfig, series, { decayLookbackWindow: 15 }),
    )
    expect(outcome.promoted).toBe(true)
    expect(outcome.decayed).toBe(true)
    expect(outcome.status).toBe(SequentialEvidenceStatus.Decayed)
  })

  test('directed floor/ceil quantization eliminates JS truncation-toward-zero null bias', () => {
    // Oracle's exact counterexample: X = +1.9/S (p=1/3), -0.95/S (p=2/3) has exact mean 0,
    // whereas JS truncation toward zero yields +1/S and 0 (mean +1/3 > 0).
    // Realize via candEq = 100, candPnl = 190 vs -95 (scaled by 1 -> 1.9 vs -0.95).
    const pos = Result.getOrThrow(directedReturnDifferencesMicros(190n, 100n, 0n, 100n, 1n))
    const neg = Result.getOrThrow(directedReturnDifferencesMicros(-95n, 100n, 0n, 100n, 1n))
    // Promotion floors: floor(1.9) = 1, floor(-0.95) = -1 -> expected value 1*(1/3) + (-1)*(2/3) = -1/3 <= 0!
    expect(pos.promotionDiffMicros).toBe(1n)
    expect(neg.promotionDiffMicros).toBe(-1n)
    expect(pos.promotionDiffMicros + 2n * neg.promotionDiffMicros).toBeLessThanOrEqual(0n)
    // Decay ceils before negation: ceil(1.9) = 2, ceil(-0.95) = 0 -> negated expected value -2*(1/3) + 0*(2/3) = -2/3 <= 0!
    expect(pos.decayDiffMicros).toBe(2n)
    expect(neg.decayDiffMicros).toBe(0n)
    expect(-pos.decayDiffMicros + 2n * -neg.decayDiffMicros).toBeLessThanOrEqual(0n)

    expect(floorDiv(-1n, 2n)).toBe(-1n)
    expect(ceilDiv(1n, 2n)).toBe(1n)
  })

  test('Oracle 4-event counterexample: raw peakWealth breaches e-BH FDR (0.25 > 0.20) while valid stopped e-values preserve FDR <= 0.20', () => {
    // Two true nulls (m=2), alpha = 0.20 (alphaNum = 1, alphaDenom = 5).
    // Events with probabilities: A (0.10), B (0.10), C (0.05), D (0.75).
    const W0 = E_PROCESS_INITIAL_WEALTH
    const scale = (x: number) => BigInt(Math.round(x * Number(W0)))
    const events = [
      { prob: 0.1, t2: [10, 0] as const, rawPeak: [10, 2.5] as const },
      { prob: 0.1, t2: [0, 5] as const, rawPeak: [5, 5] as const },
      { prob: 0.05, t2: [0, 10] as const, rawPeak: [1, 10] as const },
      { prob: 0.75, t2: [0, 0] as const, rawPeak: [1, 1] as const },
    ]

    let rawPeakFdr = 0
    let validStoppedFdr = 0
    let adjustedPeakFdr = 0
    for (const ev of events) {
      const rawSel = Result.getOrThrow(
        selectEBhStrategies(
          [
            { strategyId: 's1', selectorEValue: unsafeBrandStoppedEValue(scale(ev.rawPeak[0])) },
            { strategyId: 's2', selectorEValue: unsafeBrandStoppedEValue(scale(ev.rawPeak[1])) },
          ],
          5n,
          W0,
        ),
      )
      if (rawSel.selectedCount > 0) rawPeakFdr += ev.prob

      const validSel = Result.getOrThrow(
        selectEBhStrategies(
          [
            { strategyId: 's1', selectorEValue: unsafeBrandStoppedEValue(scale(ev.t2[0])) },
            { strategyId: 's2', selectorEValue: unsafeBrandStoppedEValue(scale(ev.t2[1])) },
          ],
          5n,
          W0,
        ),
      )
      if (validSel.selectedCount > 0) validStoppedFdr += ev.prob

      const adjSel = Result.getOrThrow(
        selectEBhStrategies(
          [
            { strategyId: 's1', selectorEValue: adjustPeakToValidEValue(W0, scale(ev.rawPeak[0])) },
            { strategyId: 's2', selectorEValue: adjustPeakToValidEValue(W0, scale(ev.rawPeak[1])) },
          ],
          5n,
          W0,
        ),
      )
      if (adjSel.selectedCount > 0) adjustedPeakFdr += ev.prob
    }

    // Raw peaks violate alpha = 0.20 (FDR = 0.25); valid stopped and Ramdas-Wang adjusted e-values obey FDR <= 0.20!
    expect(rawPeakFdr).toBeCloseTo(0.25, 10)
    expect(validStoppedFdr).toBeLessThanOrEqual(0.2 + 1e-12)
    expect(adjustedPeakFdr).toBeLessThanOrEqual(0.2 + 1e-12)
  })

  test('betting mixture e-process combines adaptive Kelly and fixed-bet grid validly', () => {
    const series = Array.from({ length: 140 }, (_, i) => (i % 2 === 0 ? 6_500n : -1_500n))
    const mixed = Result.getOrThrow(evaluateBettingMixtureSeries(defaultSequentialEProcessConfig, series))
    expect(mixed.componentFinalWealths.length).toBe(5)
    expect(mixed.mixturePromoted).toBe(true)
    expect(BigInt(mixed.mixtureSelectorEValue)).toBeGreaterThanOrEqual(E_PROCESS_INITIAL_WEALTH * 20n)
  })

  test('empirical Monte Carlo Type-I error under zero-mean martingale null stays well below alpha = 0.05', () => {
    let state = 0x9e3779b9
    const nextBit = () => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) & 1
    }

    let falsePromotions = 0
    const trials = 400
    for (let trial = 0; trial < trials; trial += 1) {
      const series: bigint[] = []
      for (let t = 0; t < 60; t += 1) {
        series.push(nextBit() === 1 ? 15_000n : -15_000n)
      }
      const outcome = Result.getOrThrow(evaluateAdaptiveReturnSeries(defaultSequentialEProcessConfig, series))
      if (outcome.promoted) falsePromotions += 1
    }
    expect(falsePromotions / trials).toBeLessThanOrEqual(0.05)
  })

  test('fails closed on out-of-support observations, reversed directed bounds, or unsafe bets', () => {
    const outOfSupport = runSequentialEProcess(defaultSequentialEProcessConfig, [
      { betMicros: '1000000', decayBetMicros: '1000000', diffMicros: '60000', decayDiffMicros: '60000' },
    ])
    expect(Result.isFailure(outOfSupport)).toBe(true)

    const reversedBounds = runSequentialEProcess(defaultSequentialEProcessConfig, [
      { betMicros: '1000000', decayBetMicros: '1000000', diffMicros: '2000', decayDiffMicros: '1000' },
    ])
    expect(Result.isFailure(reversedBounds)).toBe(true)

    const unsafeBet = runSequentialEProcess(defaultSequentialEProcessConfig, [
      { betMicros: '20000000', decayBetMicros: '1000000', diffMicros: '1000', decayDiffMicros: '1000' },
    ])
    expect(Result.isFailure(unsafeBet)).toBe(true)
  })

  test('property: floored stepEValue is conservative and non-negative across arbitrary safe bets', () => {
    const maxBet = maxSafeBetMicros(E_PROCESS_SCALE, 50_000n)
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000_000n }),
        fc.bigInt({ min: 0n, max: maxBet }),
        fc.bigInt({ min: -50_000n, max: 50_000n }),
        (wealth, bet, diff) => {
          const next = stepEValue(E_PROCESS_SCALE, wealth, bet, diff)
          expect(next >= 0n).toBe(true)
          const denom = E_PROCESS_SCALE * E_PROCESS_SCALE
          const numer = denom + bet * diff
          expect(next * denom <= wealth * numer).toBe(true)
          if (bet === 0n) expect(next).toBe(wealth)
        },
      ),
      { numRuns: 200 },
    )
    expect(computePredictableKellyBetMicros(-10_000n, 1_000_000n, 5n, E_PROCESS_SCALE, maxBet)).toBe(0n)
  })
})
