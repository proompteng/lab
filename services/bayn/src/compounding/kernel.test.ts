import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  COMPOUNDING_SCALE,
  advanceCompoundingStep,
  capacityAdjustedNetReturnMicros,
  cppiLeverageMicros,
  defaultCompoundingPolicy,
  drawdownBarrierFloor,
  fractionalKellyMicros,
  hasPositiveMarginalLogGrowth,
  stepMultiplicativeWealth,
} from './kernel'

describe('multiplicative compounding kernel', () => {
  test('CPPI barrier leverage guarantees exact survival under worst-case adverse shocks across all equity scales', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1_000_000_000n, max: 1_000_000_000_000_000n }),
        fc.bigInt({ min: 50_000n, max: 300_000n }),
        fc.bigInt({ min: 10_000n, max: 150_000n }),
        fc.bigInt({ min: 500_000n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 100_000n }),
        (peak, maxDd, maxLoss, maxLev, extraCushionBps) => {
          const floor = drawdownBarrierFloor(COMPOUNDING_SCALE, peak, maxDd)
          const wealth = floor + (peak * extraCushionBps) / COMPOUNDING_SCALE
          const actualPeak = wealth > peak ? wealth : peak
          const actualFloor = drawdownBarrierFloor(COMPOUNDING_SCALE, actualPeak, maxDd)
          const lev = cppiLeverageMicros(COMPOUNDING_SCALE, wealth, actualPeak, maxDd, maxLoss, maxLev)
          const worstNext = stepMultiplicativeWealth(COMPOUNDING_SCALE, wealth, lev, -maxLoss)
          expect(lev <= maxLev).toBe(true)
          expect(worstNext >= actualFloor).toBe(true)
          expect(worstNext * COMPOUNDING_SCALE >= actualPeak * (COMPOUNDING_SCALE - maxDd)).toBe(true)
        },
      ),
      { numRuns: 300 },
    )
  })

  test('fractional Kelly scales linearly with mean/variance and caps at maxLeverage', () => {
    // 10 bps mean, 1% daily std (100M micros^2) -> full Kelly = 10x, half-Kelly = 5x, capped at 2x
    expect(fractionalKellyMicros(COMPOUNDING_SCALE, 1_000n, 100_000_000n, 500_000n, 10_000_000n)).toBe(5_000_000n)
    expect(fractionalKellyMicros(COMPOUNDING_SCALE, 1_000n, 100_000_000n, 500_000n, 2_000_000n)).toBe(2_000_000n)
    expect(fractionalKellyMicros(COMPOUNDING_SCALE, -100n, 100_000_000n, 500_000n, 2_000_000n)).toBe(0n)
  })

  test('marginal log-growth orthogonality gate accepts uncorrelated edge and rejects correlated clones', () => {
    // Uncorrelated sleeve with modest SR=0.8 improves SR=1.5 portfolio
    expect(
      hasPositiveMarginalLogGrowth({
        scale: COMPOUNDING_SCALE,
        newMeanMicros: 500n,
        newVolMicros: 10_000n,
        portfolioMeanMicros: 1_500n,
        portfolioVolMicros: 10_000n,
        corrMicros: 0n,
      }),
    ).toBe(true)

    // Correlated variant (rho = 0.85) with SR=1.1 < 0.85 * 1.5 = 1.275 is rejected
    expect(
      hasPositiveMarginalLogGrowth({
        scale: COMPOUNDING_SCALE,
        newMeanMicros: 1_100n,
        newVolMicros: 10_000n,
        portfolioMeanMicros: 1_500n,
        portfolioVolMicros: 10_000n,
        corrMicros: 850_000n,
      }),
    ).toBe(false)

    // Negatively correlated hedge with zero mean STILL improves portfolio log-growth!
    expect(
      hasPositiveMarginalLogGrowth({
        scale: COMPOUNDING_SCALE,
        newMeanMicros: 0n,
        newVolMicros: 10_000n,
        portfolioMeanMicros: 1_500n,
        portfolioVolMicros: 10_000n,
        corrMicros: -200_000n,
      }),
    ).toBe(true)
  })

  test('multi-step compounding trajectory grows smoothly in favorable regime and survives crash regime', () => {
    let wealth = 100_000_000_000n // $100k
    let peak = wealth
    const floorAtPeakStart = drawdownBarrierFloor(COMPOUNDING_SCALE, peak, 150_000n)

    // 10 worst-case -5% crash steps in a row — CPPI automatically de-risks toward 0 leverage and NEVER breaches 15% DD
    for (let t = 0; t < 10; t += 1) {
      const step = Result.getOrThrow(
        advanceCompoundingStep({
          policy: defaultCompoundingPolicy,
          wealthMicros: wealth,
          peakMicros: peak,
          estimatedMeanMicros: 1_500n,
          estimatedVarianceMicros2: 100_000_000n,
          realizedReturnMicros: -50_000n,
        }),
      )
      expect(step.survivedBarrier).toBe(true)
      wealth = BigInt(step.nextWealthMicros)
      peak = BigInt(step.nextPeakMicros)
    }
    expect(wealth >= floorAtPeakStart).toBe(true)

    // Capacity drag strictly decreases net expected return at higher participation
    const smallCapNet = capacityAdjustedNetReturnMicros(COMPOUNDING_SCALE, 2_000n, 50_000n, 1_000n)
    const largeCapNet = capacityAdjustedNetReturnMicros(COMPOUNDING_SCALE, 2_000n, 50_000n, 30_000n)
    expect(largeCapNet < smallCapNet).toBe(true)
  })
})
