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
  runCohortSequentialEBh,
  runSequentialEProcess,
  selectEBhStrategies,
  stepEValue,
  unsafeBrandStoppedEValue,
} from './sequential-confidence'

describe('sequential betting e-process, normalized witnesses, directed quantization, and Wang-Ramdas e-BH', () => {
  test('promotes a Sharpe ~1.5 scale-invariant return stream and freezes stopped witness at first crossing', () => {
    const series: bigint[] = []
    for (let i = 0; i < 120; i += 1) {
      series.push(i % 2 === 0 ? 6_500n : -1_500n)
    }
    const outcome = Result.getOrThrow(evaluateAdaptiveReturnSeries(defaultSequentialEProcessConfig, series))
    expect(outcome.promoted).toBe(true)
    expect(outcome.decayed).toBe(false)
    expect(outcome.status).toBe(SequentialEvidenceStatus.Promoted)
    expect(BigInt(outcome.selectorEValue.wealth)).toBeGreaterThanOrEqual(E_PROCESS_INITIAL_WEALTH * 20n)
    expect(BigInt(outcome.selectorEValue.initialWealth)).toBe(E_PROCESS_INITIAL_WEALTH)
    expect(BigInt(outcome.selectorEValue.wealth)).toBeLessThanOrEqual(BigInt(outcome.diagnosticPeakWealth))
  })

  test('Oracle Finding #1 regression: rescaling an empty-history peer W0 cannot manufacture e-BH qualification', () => {
    // Candidate has E = 22.008051519 (W0 = 1e9). Peer has 0 observations (E = 1.0), represented with W0 = 20e9!
    const selection = Result.getOrThrow(
      selectEBhStrategies(
        [
          { strategyId: 'cand', selectorEValue: unsafeBrandStoppedEValue(22_008_051_519n, 1_000_000_000n) },
          { strategyId: 'empty-peer', selectorEValue: unsafeBrandStoppedEValue(20_000_000_000n, 20_000_000_000n) },
        ],
        20n,
      ),
    )
    expect(selection.selectedCount).toBe(0)
    expect(selection.selectedIds).toEqual([])
  })

  test('Oracle Finding #5 regression: fixed-cohort simultaneous sequential e-BH qualifies a sparse discovery in a 100-strategy cohort', () => {
    const memberIds = Array.from({ length: 100 }, (_, i) => `sleeve-${i}`)
    const result = Result.getOrThrow(
      runCohortSequentialEBh({
        cohort: {
          cohortId: 'sparse-100',
          memberIds,
          alphaNumerator: 1,
          alphaDenominator: 20,
        },
        config: defaultSequentialEProcessConfig,
        memberSeriesByStrategyId: {
          'sleeve-0': Array.from({ length: 40 }, () => 50_000n),
        },
      }),
    )
    expect(result.registeredMemberCount).toBe(100)
    expect(result.qualifiedIds).toEqual(['sleeve-0'])
    const winner = result.members.find((m) => m.strategyId === 'sleeve-0')
    expect(winner?.firstSelectionBatchSize).toBe(1)
    expect(BigInt(winner?.selectorEValue.wealth ?? '0')).toBeGreaterThanOrEqual(2_000_000_000_000n)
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
    const pos = Result.getOrThrow(directedReturnDifferencesMicros(190n, 100n, 0n, 100n, 1n))
    const neg = Result.getOrThrow(directedReturnDifferencesMicros(-95n, 100n, 0n, 100n, 1n))
    expect(pos.promotionDiffMicros).toBe(1n)
    expect(neg.promotionDiffMicros).toBe(-1n)
    expect(pos.promotionDiffMicros + 2n * neg.promotionDiffMicros).toBeLessThanOrEqual(0n)
    expect(pos.decayDiffMicros).toBe(2n)
    expect(neg.decayDiffMicros).toBe(0n)
    expect(-pos.decayDiffMicros + 2n * -neg.decayDiffMicros).toBeLessThanOrEqual(0n)

    expect(floorDiv(-1n, 2n)).toBe(-1n)
    expect(ceilDiv(1n, 2n)).toBe(1n)
  })

  test('Oracle 4-event counterexample: raw peakWealth breaches e-BH FDR (0.25 > 0.20) while valid stopped e-values preserve FDR <= 0.20', () => {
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
            { strategyId: 's1', selectorEValue: unsafeBrandStoppedEValue(scale(ev.rawPeak[0]), W0) },
            { strategyId: 's2', selectorEValue: unsafeBrandStoppedEValue(scale(ev.rawPeak[1]), W0) },
          ],
          5n,
        ),
      )
      if (rawSel.selectedCount > 0) rawPeakFdr += ev.prob

      const validSel = Result.getOrThrow(
        selectEBhStrategies(
          [
            { strategyId: 's1', selectorEValue: unsafeBrandStoppedEValue(scale(ev.t2[0]), W0) },
            { strategyId: 's2', selectorEValue: unsafeBrandStoppedEValue(scale(ev.t2[1]), W0) },
          ],
          5n,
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
        ),
      )
      if (adjSel.selectedCount > 0) adjustedPeakFdr += ev.prob
    }

    expect(rawPeakFdr).toBeCloseTo(0.25, 10)
    expect(validStoppedFdr).toBeLessThanOrEqual(0.2 + 1e-12)
    expect(adjustedPeakFdr).toBeLessThanOrEqual(0.2 + 1e-12)
  })

  test('betting mixture e-process combines adaptive Kelly and fixed-bet grid validly', () => {
    const series = Array.from({ length: 140 }, (_, i) => (i % 2 === 0 ? 6_500n : -1_500n))
    const mixed = Result.getOrThrow(evaluateBettingMixtureSeries(defaultSequentialEProcessConfig, series))
    expect(mixed.componentFinalWealths.length).toBe(5)
    expect(mixed.mixturePromoted).toBe(true)
    expect(BigInt(mixed.mixtureSelectorEValue.wealth)).toBeGreaterThanOrEqual(E_PROCESS_INITIAL_WEALTH * 20n)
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
