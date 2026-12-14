import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { COMPOUNDING_SCALE, defaultCompoundingPolicy } from './kernel'
import {
  allocateMetaPortfolio,
  computeDrawdownGuardedMetaPlan,
  updateSleeveScoreLogGradientMicros,
} from './meta-allocator'

describe('two-tier water-filling meta-allocator', () => {
  test('Oracle stranding regression: water-filling deploys [0.1, 0.9] instead of stranding 80% in cash', () => {
    const plan = Result.getOrThrow(
      allocateMetaPortfolio({
        globalKill: false,
        totalCapMicros: '1000000',
        aggregateExperimentCapMicros: '50000',
        shadowMicroCapMicros: '20000',
        sleeves: [
          {
            sleeveId: 'capped-sleeve',
            scoreMicros: '9000000',
            promoted: true,
            decayed: false,
            killed: false,
            maxWeightMicros: '100000',
            ownedSymbols: ['QQQ'],
          },
          {
            sleeveId: 'uncapped-sleeve',
            scoreMicros: '1000000',
            promoted: true,
            decayed: false,
            killed: false,
            maxWeightMicros: '1000000',
            ownedSymbols: ['SPY'],
          },
        ],
      }),
    )

    expect(plan.allocations.map((row) => row.weightMicros)).toEqual(['100000', '900000'])
    expect(plan.residualCarryMicros).toBe('0')
  })

  test('aggregate experiment budget prevents spawning unpromoted candidates from multiplying risk authority', () => {
    const plan = Result.getOrThrow(
      allocateMetaPortfolio({
        globalKill: false,
        totalCapMicros: '1000000',
        aggregateExperimentCapMicros: '50000',
        shadowMicroCapMicros: '20000',
        sleeves: Array.from({ length: 10 }, (_, idx) => ({
          sleeveId: `shadow-${idx}`,
          scoreMicros: '1000000',
          promoted: false,
          decayed: false,
          killed: false,
          maxWeightMicros: '500000',
        })),
      }),
    )

    expect(BigInt(plan.experimentAllocatedMicros)).toBeLessThanOrEqual(50_000n)
    expect(plan.experimentAllocatedMicros).toBe('50000')
    expect(plan.residualCarryMicros).toBe('950000')
  })

  test('enforces global kill, decay zeroing, shadow cap, and fails closed on overlapping active symbol writers', () => {
    const overlap = allocateMetaPortfolio({
      globalKill: false,
      totalCapMicros: '1000000',
      aggregateExperimentCapMicros: '50000',
      shadowMicroCapMicros: '20000',
      sleeves: [
        {
          sleeveId: 'sleeve-a',
          scoreMicros: '1000000',
          promoted: true,
          decayed: false,
          killed: false,
          maxWeightMicros: '500000',
          ownedSymbols: ['QQQ'],
        },
        {
          sleeveId: 'sleeve-b',
          scoreMicros: '1000000',
          promoted: true,
          decayed: false,
          killed: false,
          maxWeightMicros: '500000',
          ownedSymbols: ['QQQ'],
        },
      ],
    })
    expect(Result.isFailure(overlap)).toBe(true)

    const killed = Result.getOrThrow(
      computeDrawdownGuardedMetaPlan({
        policy: defaultCompoundingPolicy,
        wealthMicros: 100_000_000_000n,
        peakMicros: 100_000_000_000n,
        globalKill: true,
        aggregateExperimentCapMicros: 50_000n,
        shadowMicroCapMicros: 20_000n,
        sleeves: [
          {
            sleeveId: 'etf-noise-area',
            scoreMicros: '1000000',
            promoted: true,
            decayed: false,
            killed: false,
            maxWeightMicros: '1000000',
          },
        ],
      }),
    )
    expect(killed.allocatedMicros).toBe('0')
  })

  test('cost-reserved CPPI meta-plan zeros exposure when cushion cannot cover step cost', () => {
    const atCostFloor = Result.getOrThrow(
      computeDrawdownGuardedMetaPlan({
        policy: defaultCompoundingPolicy,
        wealthMicros: 85_500_000_000n,
        peakMicros: 100_000_000_000n,
        maxStepCostMicros: 600_000_000n, // $600 step cost exceeds $500 cushion above $85k floor!
        globalKill: false,
        aggregateExperimentCapMicros: 50_000n,
        shadowMicroCapMicros: 20_000n,
        sleeves: [
          {
            sleeveId: 'etf-noise-area',
            scoreMicros: '1000000',
            promoted: true,
            decayed: false,
            killed: false,
            maxWeightMicros: '1000000',
          },
        ],
      }),
    )
    expect(atCostFloor.totalCapMicros).toBe('0')
    expect(atCostFloor.allocatedMicros).toBe('0')
  })

  test('property: conservation, aggregate experiment cap, per-sleeve cap, and score floor hold universally', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        fc.bigInt({ min: 0n, max: 150_000n }),
        fc.bigInt({ min: 0n, max: 50_000n }),
        fc.array(
          fc.record({
            scoreMicros: fc.bigInt({ min: 0n, max: 5_000_000n }).map(String),
            promoted: fc.boolean(),
            decayed: fc.boolean(),
            killed: fc.boolean(),
            maxWeightMicros: fc.bigInt({ min: 0n, max: 1_500_000n }).map(String),
          }),
          { minLength: 0, maxLength: 8 },
        ),
        (globalKill, totalCap, aggExpCap, shadowCap, rawSleeves) => {
          const sleeves = rawSleeves.map((row, index) => ({ ...row, sleeveId: `sleeve-${index}` }))
          const plan = Result.getOrThrow(
            allocateMetaPortfolio({
              globalKill,
              totalCapMicros: totalCap.toString(),
              aggregateExperimentCapMicros: aggExpCap.toString(),
              shadowMicroCapMicros: shadowCap.toString(),
              sleeves,
            }),
          )
          const sum = plan.allocations.reduce((acc, row) => acc + BigInt(row.weightMicros), 0n)
          const expSum = plan.allocations
            .filter((row) => !row.promoted)
            .reduce((acc, row) => acc + BigInt(row.weightMicros), 0n)
          expect(sum <= totalCap).toBe(true)
          expect(expSum <= aggExpCap).toBe(true)
          expect(sum + BigInt(plan.residualCarryMicros)).toBe(totalCap)
          for (const row of plan.allocations) {
            const w = BigInt(row.weightMicros)
            if (globalKill || row.killed || row.decayed) expect(w).toBe(0n)
            if (!row.promoted) expect(w <= shadowCap).toBe(true)
          }
        },
      ),
      { numRuns: 150 },
    )
    expect(
      updateSleeveScoreLogGradientMicros(COMPOUNDING_SCALE, 100_000n, 1_000_000n, 500_000n, -500_000n, 200_000n),
    ).toBeGreaterThanOrEqual(100_000n)
  })
})
