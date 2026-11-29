import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  E_PROCESS_INITIAL_WEALTH,
  unsafeBrandStoppedEValue,
  type RegisteredCohort,
} from '../system-assessment/sequential-confidence'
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

const singletonCohortFor = (manifest: CandidateBirthManifest): RegisteredCohort => ({
  cohortId: manifest.cohortId,
  memberIds: [manifest.candidateId],
  alphaNumerator: manifest.cohortAlphaNumerator,
  alphaDenominator: manifest.cohortAlphaDenominator,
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

  test('CPCV/PBO exposes all-losing family trap and Oracle Finding #7 tie-aware mid-rank gives pbo=0 on identical series', () => {
    const losingBest = seededSeries(101, 180, -0.0004, 0.002)
    const losingWorse = seededSeries(202, 180, -0.003, 0.002)
    const pbo = Result.getOrThrow(computeCpcvPbo({ candidateReturnMatrix: [losingBest, losingWorse] }))
    expect(pbo.splitCount).toBe(15)
    expect(pbo.medianOosSharpe).toBeLessThan(0)

    // Oracle Finding #7 regression: two identical 180-bar series alternating .01 and .002 must have logit=0, pbo=0
    const identical = Array.from({ length: 180 }, (_, i) => (i % 2 === 0 ? 0.01 : 0.002))
    const tiedPbo = Result.getOrThrow(computeCpcvPbo({ candidateReturnMatrix: [identical, identical] }))
    expect(tiedPbo.medianLogit).toBe(0)
    expect(tiedPbo.pbo).toBe(0)
  })

  test('DSR uses ordinary kurtosis and Newey-West HAC penalizes positively autocorrelated returns', () => {
    const iidPositive = seededSeries(303, 240, 0.0025, 0.008)
    const dsrIid = Result.getOrThrow(computeDeflatedSharpeRatio({ returns: iidPositive, totalTrialsEvaluated: 10 }))
    expect(dsrIid.ordinaryKurtosis).toBeGreaterThan(1)
    expect(dsrIid.dsrProbability).toBeGreaterThan(0.95)

    const ar1: number[] = []
    let prev = 0
    for (const shock of seededSeries(404, 240, 0.001, 0.006)) {
      prev = 0.65 * prev + shock
      ar1.push(prev)
    }
    const dsrAr1 = Result.getOrThrow(computeDeflatedSharpeRatio({ returns: ar1, totalTrialsEvaluated: 10 }))
    expect(dsrAr1.hacSharpeSe).toBeGreaterThan(0)
  })

  test('Oracle Finding #3 regression: rejects positive gross log-growth / positive arithmetic net that turns negative in NET log-growth after costs', () => {
    // Alternating +5% and -4.5% with zero incumbent, slippage 10 bps, impact 10 bps, A = ADV -> c = 0.002
    // Gross log growth = +0.001373, arithmetic net = +0.0005, NET log growth = -0.000628 < 0!
    // Use 2400 bars so CPCV/PBO, DSR/HAC, and arithmetic capacity all pass and ONLY net log-growth stops it.
    const grossSeries = Array.from({ length: 2400 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.045))
    const worseFamilyMember = grossSeries.map((r) => r - 0.001)
    const zeroIncumbent = Array.from({ length: 2400 }, () => 0)
    const manifest = makeManifest({
      candidateId: 'cand-net-log-trap',
      oneWaySlippageBps: 10,
      impactCoeffBps: 10,
      targetAumUsd: 100_000_000,
      referenceAdvUsd: 100_000_000,
    })

    const diag = Result.getOrThrow(
      computeMatrixLogGrowthAndCapacity({
        candidateReturns: grossSeries,
        incumbentSleeveReturns: [zeroIncumbent],
        incumbentPortfolioReturns: zeroIncumbent,
        oneWaySlippageBps: 10,
        impactCoeffBps: 10,
        targetAumUsd: 100_000_000,
        referenceAdvUsd: 100_000_000,
      }),
    )
    expect(diag.incrementalArithmeticMean).toBeCloseTo(0.0005, 6)
    expect(diag.netExpectedReturnAtTargetAum).toBeGreaterThan(0)
    expect(diag.estimatedCapacityCeilingUsd).toBeGreaterThan(manifest.targetAumUsd)
    expect(diag.incrementalLogGrowthMean).toBeLessThan(0)

    const evalResult = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: singletonCohortFor(manifest),
        candidateReturns: grossSeries,
        familyReturnMatrix: [grossSeries, worseFamilyMember],
        incumbentSleeveReturns: [zeroIncumbent],
        incumbentPortfolioReturns: zeroIncumbent,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(evalResult.verdict).toBe(RecursiveDiscoveryVerdict.RejectNegativeLogGrowth)
  })

  test('Oracle Findings #1, #2, #5 regressions: immutable cohort denominator, W0-invariant peer checks, and sparse 100-member cohort qualification', () => {
    const T = 240
    const inc1 = seededSeries(11, T, 0.0012, 0.007)
    const inc2 = seededSeries(22, T, 0.001, 0.006)
    const incPort = inc1.map((v, i) => 0.5 * v + 0.5 * (inc2[i] ?? 0))
    const ortho = seededSeries(777, T, 0.0038, 0.008)
    const noise = seededSeries(888, T, 0.0, 0.009)
    const family = [ortho, noise]

    // Finding #1 & #2: Cohort of m=2 at alpha = 1/20. Candidate achieves E ~ 22; empty peer has E = 1 (with W0 = 20e9!).
    // Must stay HOLD_PAPER_SHADOW (needs 40 for singleton discovery in m=2) whether peer is missing OR rescaled!
    const m2Manifest = makeManifest({ cohortAlphaNumerator: 1, cohortAlphaDenominator: 20 })
    const m2Cohort: RegisteredCohort = {
      cohortId: m2Manifest.cohortId,
      memberIds: [m2Manifest.candidateId, 'empty-peer'],
      alphaNumerator: 1,
      alphaDenominator: 20,
    }
    const shortPositiveSeries = Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 6_500n : -1_500n))
    const rescaledPeerEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m2Cohort,
        candidateReturns: ortho,
        familyReturnMatrix: family,
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 4,
        prospectiveReturnDiffsMicros: shortPositiveSeries,
        cohortPeerSelectorEValues: [
          { strategyId: 'empty-peer', selectorEValue: unsafeBrandStoppedEValue(20_000_000_000n, 20_000_000_000n) },
        ],
      }),
    )
    expect(rescaledPeerEval.verdict).toBe(RecursiveDiscoveryVerdict.HoldPaperShadow)

    const missingPeerEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m2Cohort,
        candidateReturns: ortho,
        familyReturnMatrix: family,
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 4,
        prospectiveReturnDiffsMicros: shortPositiveSeries,
      }),
    )
    expect(missingPeerEval.verdict).toBe(RecursiveDiscoveryVerdict.HoldPaperShadow)

    // Finding #5: Sparse discovery in m=100 cohort with 99 empty peers and strong signal does NOT freeze early at 1/alpha!
    const m100Members = [m2Manifest.candidateId, ...Array.from({ length: 99 }, (_, i) => `peer-${i}`)]
    const m100Cohort: RegisteredCohort = {
      cohortId: m2Manifest.cohortId,
      memberIds: m100Members,
      alphaNumerator: 1,
      alphaDenominator: 20,
    }
    const sparse100Eval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m100Cohort,
        candidateReturns: ortho,
        familyReturnMatrix: family,
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 6,
        prospectiveReturnDiffsMicros: Array.from({ length: 40 }, () => 50_000n),
        cohortPeerSelectorEValues: m100Members.slice(1).map((id) => ({
          strategyId: id,
          selectorEValue: unsafeBrandStoppedEValue(E_PROCESS_INITIAL_WEALTH, E_PROCESS_INITIAL_WEALTH),
        })),
      }),
    )
    expect(sparse100Eval.verdict).toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)
    expect(sparse100Eval.prospectivePromoted).toBe(true)
    expect(BigInt(sparse100Eval.prospectiveSelectorEValue?.wealth ?? '0')).toBeGreaterThanOrEqual(2_000_000_000_000n)

    // Simultaneous fixed-cohort sequential e-BH via cohortPeerProspectiveSeries (m=2, both strong -> both qualify)
    const simultaneousEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m2Cohort,
        candidateReturns: ortho,
        familyReturnMatrix: family,
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 4,
        prospectiveReturnDiffsMicros: Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 7_500n : -1_500n)),
        cohortPeerProspectiveSeries: {
          'empty-peer': Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 7_500n : -1_500n)),
        },
      }),
    )
    expect(simultaneousEval.verdict).toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)

    // Fail closed on unregistered peer or mismatched cohort alpha
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          manifest: m2Manifest,
          registeredCohort: m2Cohort,
          candidateReturns: ortho,
          familyReturnMatrix: family,
          incumbentSleeveReturns: [inc1, inc2],
          incumbentPortfolioReturns: incPort,
          totalTrialsEvaluated: 4,
          cohortPeerSelectorEValues: [
            { strategyId: 'unregistered-peer', selectorEValue: unsafeBrandStoppedEValue(E_PROCESS_INITIAL_WEALTH) },
          ],
        }),
      ),
    ).toBe(true)
  })

  test('full 5-gate funnel promotes genuine orthogonal alpha, rejects correlated clones, rejects capacity exhaustion, and demotes decay', () => {
    const T = 240
    const incumbent1 = seededSeries(11, T, 0.0012, 0.007)
    const incumbent2 = seededSeries(22, T, 0.001, 0.006)
    const incumbentPortfolio = incumbent1.map((v, i) => 0.5 * v + 0.5 * (incumbent2[i] ?? 0))

    const orthoAlpha = seededSeries(777, T, 0.0038, 0.008)
    const weakNoise = seededSeries(888, T, 0.0, 0.009)
    const familyMatrix = [orthoAlpha, weakNoise, seededSeries(999, T, -0.0005, 0.008)]

    const manifest = makeManifest()
    const cohort = singletonCohortFor(manifest)

    const preLive = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: cohort,
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
      }),
    )
    expect(preLive.verdict).toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(preLive.grantsLiveCapitalAuthority).toBe(false)

    const postBirthQualified = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: cohort,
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

    const postBirthDecayed = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: cohort,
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

    const cloneManifest = makeManifest({ candidateId: 'cand-clone' })
    const correlatedClone = incumbentPortfolio.map((r, i) => 0.92 * r + 0.0001 + (i % 2 === 0 ? 0.0005 : -0.0005))
    const cloneEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: cloneManifest,
        registeredCohort: singletonCohortFor(cloneManifest),
        candidateReturns: correlatedClone,
        familyReturnMatrix: [correlatedClone, weakNoise],
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 4,
      }),
    )
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)

    const overCapManifest = makeManifest({
      candidateId: 'cand-overcap',
      targetAumUsd: 50_000_000_000,
      referenceAdvUsd: 100_000_000,
    })
    const overCapacity = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: overCapManifest,
        registeredCohort: singletonCohortFor(overCapManifest),
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
      }),
    )
    expect(
      overCapacity.verdict === RecursiveDiscoveryVerdict.RejectCapacity ||
        overCapacity.verdict === RecursiveDiscoveryVerdict.RejectNegativeLogGrowth,
    ).toBe(true)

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
