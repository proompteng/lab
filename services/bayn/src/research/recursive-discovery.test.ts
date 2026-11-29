import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  RecursiveDiscoveryVerdict,
  computeCpcvPbo,
  computeDeflatedSharpeRatio,
  computeMatrixLogGrowthAndCapacity,
  evaluateRecursiveCandidate,
  generateHypothesisGrid,
  validateCohortAlphaBudget,
  type CandidateBirthManifest,
} from './recursive-discovery'

const seededSeries = (seed: number, length: number, mean: number, amplitude: number): number[] => {
  let state = seed >>> 0
  const out: number[] = []
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const u = (state / 0xffffffff) * 2 - 1
    out.push(mean + amplitude * u)
  }
  return out
}

const makeManifest = (overrides: Partial<CandidateBirthManifest> = {}): CandidateBirthManifest => ({
  schemaVersion: 'bayn.recursive-candidate-manifest.v1',
  candidateId: 'cand-ortho-1',
  cohortId: 'cohort-2026-q4',
  generation: 1,
  family: 'etf-noise-area',
  universe: ['QQQ', 'SMH'],
  parameters: {
    lookbackSessions: 14,
    bandMultiplierBps: 12_000,
    rebalanceDeadbandBps: 500,
    stopAtrMultipleBps: 15_000,
    collarFloorBps: 50,
    collarCapBps: 150,
    volTargetBps: 1_500,
  },
  oneWaySlippageBps: 3,
  impactCoeffBps: 10,
  targetAumUsd: 250_000,
  referenceAdvUsd: 500_000_000,
  cohortAlphaNumerator: 1,
  cohortAlphaDenominator: 40,
  bornAt: '2026-10-01T13:30:00.000Z',
  ...overrides,
})

describe('programmatic recursive discovery funnel', () => {
  test('cohort alpha budgeting enforces sum(alpha_g) <= lifetime alpha across generations', () => {
    expect(
      Result.isSuccess(
        validateCohortAlphaBudget(
          [
            { alphaNumerator: 1n, alphaDenominator: 40n },
            { alphaNumerator: 1n, alphaDenominator: 80n },
            { alphaNumerator: 1n, alphaDenominator: 80n },
          ],
          1n,
          20n,
        ),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        validateCohortAlphaBudget(
          [
            { alphaNumerator: 1n, alphaDenominator: 25n },
            { alphaNumerator: 1n, alphaDenominator: 50n },
          ],
          1n,
          20n,
        ),
      ),
    ).toBe(true)
  })

  test('CPCV/PBO exposes all-losing family trap via negative median OOS Sharpe even when PBO is low', () => {
    const losingBest = seededSeries(101, 180, -0.0004, 0.002)
    const losingWorse = seededSeries(202, 180, -0.003, 0.002)
    const pbo = Result.getOrThrow(computeCpcvPbo({ candidateReturnMatrix: [losingBest, losingWorse] }))
    expect(pbo.splitCount).toBe(15)
    expect(pbo.medianOosSharpe).toBeLessThan(0)
  })

  test('DSR uses ordinary kurtosis and Newey-West HAC penalizes positively autocorrelated returns', () => {
    const iidPositive = seededSeries(303, 240, 0.0025, 0.008)
    const dsrIid = Result.getOrThrow(computeDeflatedSharpeRatio({ returns: iidPositive, totalTrialsEvaluated: 10 }))
    expect(dsrIid.ordinaryKurtosis).toBeGreaterThan(1)
    expect(dsrIid.dsrProbability).toBeGreaterThan(0.95)

    // Autocorrelated AR(1) series with same unconditional mean/var has larger HAC SE
    const ar1: number[] = []
    let prev = 0
    for (const shock of seededSeries(404, 240, 0.001, 0.006)) {
      prev = 0.65 * prev + shock
      ar1.push(prev)
    }
    const dsrAr1 = Result.getOrThrow(computeDeflatedSharpeRatio({ returns: ar1, totalTrialsEvaluated: 10 }))
    expect(dsrAr1.hacSharpeSe).toBeGreaterThan(0)
  })

  test('rejects Oracle arithmetic-positive / geometric-negative trap (+5% / -4.9%)', () => {
    const trap = Array.from({ length: 180 }, (_, idx) => (idx % 2 === 0 ? 0.05 : -0.049))
    const incumbent = Array.from({ length: 180 }, () => 0.0001)
    const diag = Result.getOrThrow(
      computeMatrixLogGrowthAndCapacity({
        candidateReturns: trap,
        incumbentSleeveReturns: [incumbent],
        incumbentPortfolioReturns: incumbent,
        oneWaySlippageBps: 1,
        impactCoeffBps: 5,
        targetAumUsd: 100_000,
        referenceAdvUsd: 100_000_000,
      }),
    )
    expect(diag.incrementalArithmeticMean).toBeGreaterThan(0)
    expect(diag.incrementalLogGrowthMean).toBeLessThan(0)
  })

  test('full 5-gate funnel promotes genuine orthogonal alpha, rejects correlated clones, rejects capacity exhaustion, and demotes decay', () => {
    const T = 240
    const incumbent1 = seededSeries(11, T, 0.0012, 0.007)
    const incumbent2 = seededSeries(22, T, 0.001, 0.006)
    const incumbentPortfolio = incumbent1.map((v, i) => 0.5 * v + 0.5 * (incumbent2[i] ?? 0))

    // 1. Genuine orthogonal alpha with strong OOS Sharpe and positive log-growth
    const orthoAlpha = seededSeries(777, T, 0.0038, 0.008)
    const weakNoise = seededSeries(888, T, 0.0, 0.009)
    const familyMatrix = [orthoAlpha, weakNoise, seededSeries(999, T, -0.0005, 0.008)]

    const preLive = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: makeManifest(),
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
      }),
    )
    expect(preLive.verdict).toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(preLive.grantsLiveCapitalAuthority).toBe(false)

    // 2. Same orthogonal alpha with strong prospective post-birth e-process qualifies for authority review
    const postBirthQualified = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: makeManifest(),
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
        prospectiveReturnDiffsMicros: Array.from({ length: 150 }, (_, i) => (i % 2 === 0 ? 7_500n : -1_500n)),
      }),
    )
    expect(postBirthQualified.verdict).toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)
    expect(postBirthQualified.prospectivePromoted).toBe(true)
    expect(postBirthQualified.grantsLiveCapitalAuthority).toBe(false)

    // 3. Post-birth alpha decay triggers immediate Page-CUSUM demotion
    const postBirthDecayed = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: makeManifest(),
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
        prospectiveReturnDiffsMicros: [
          ...Array.from({ length: 40 }, () => 10_000n),
          ...Array.from({ length: 25 }, () => -25_000n),
        ],
      }),
    )
    expect(postBirthDecayed.verdict).toBe(RecursiveDiscoveryVerdict.DemoteDecay)
    expect(postBirthDecayed.prospectiveDecayed).toBe(true)

    // 4. Correlated clone of incumbent portfolio with slightly lower Sharpe is rejected as redundant
    const correlatedClone = incumbentPortfolio.map((r, i) => 0.92 * r + 0.0001 + (i % 2 === 0 ? 0.0005 : -0.0005))
    const cloneEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: makeManifest({ candidateId: 'cand-clone' }),
        candidateReturns: correlatedClone,
        familyReturnMatrix: [correlatedClone, weakNoise],
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 4,
      }),
    )
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)

    // 5. Same orthogonal alpha scaled to excessive AUM hits capacity ceiling and is rejected
    const overCapacity = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: makeManifest({
          candidateId: 'cand-overcap',
          targetAumUsd: 50_000_000_000,
          referenceAdvUsd: 100_000_000,
        }),
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
      }),
    )
    expect(overCapacity.verdict).toBe(RecursiveDiscoveryVerdict.RejectCapacity)

    const grid = generateHypothesisGrid({
      cohortId: 'cohort-1',
      generation: 1,
      family: 'etf-noise-area',
      universe: ['QQQ', 'SMH'],
      lookbackGrid: [10, 14],
      bandMultiplierBpsGrid: [10_000, 12_000],
      volTargetBpsGrid: [1_200, 1_500],
      bornAt: '2026-10-01T13:30:00.000Z',
      targetAumUsd: 250_000,
      referenceAdvUsd: 500_000_000,
      cohortAlphaNumerator: 1,
      cohortAlphaDenominator: 40,
    })
    expect(grid.length).toBe(8)
  })
})
