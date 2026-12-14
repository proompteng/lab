import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import {
  E_PROCESS_INITIAL_WEALTH,
  createCohortRegistry,
  hashRegisteredCohort,
  unsafeBrandStoppedEValue,
  type CohortRegistry,
  type RegisteredCohort,
} from '../system-assessment/sequential-confidence'
import {
  CandidateBirthManifestSchema,
  RecursiveDiscoveryVerdict,
  StrategyFamilySchema,
  computeCpcvPbo,
  computeDeflatedSharpeRatio,
  computeMatrixLogGrowthAndCapacity,
  evaluateRecursiveCandidate,
  generateHypothesisGrid,
  hashCandidateBirthManifest,
  validateCohortAlphaBudget,
  type CandidateBirthManifest,
} from './recursive-discovery'

type LegacyManifest = Extract<CandidateBirthManifest, { family: typeof StrategyFamilySchema.Type }>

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

const commitCohort = (
  cohort: RegisteredCohort,
  committedAt = '2026-10-01T13:00:00.000Z',
): { readonly registry: CohortRegistry; readonly cohortDigest: string } => {
  const registry = Result.getOrThrow(createCohortRegistry())
  const record = Result.getOrThrow(registry.register(cohort, committedAt))
  return { registry, cohortDigest: record.cohortDigest }
}

const makeManifest = (cohort: RegisteredCohort, overrides: Partial<LegacyManifest> = {}): LegacyManifest => ({
  schemaVersion: 'bayn.recursive-candidate-manifest.v1',
  candidateId: cohort.memberIds[0] ?? 'cand-ortho-1',
  cohortId: cohort.cohortId,
  cohortDigest: Result.getOrThrow(hashRegisteredCohort(cohort)),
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
  cohortAlphaNumerator: cohort.alphaNumerator,
  cohortAlphaDenominator: cohort.alphaDenominator,
  bornAt: '2026-10-01T13:30:00.000Z',
  ...overrides,
})

const makeSingletonSetup = (
  candidateId = 'cand-ortho-1',
  overrides: Partial<LegacyManifest> = {},
): {
  readonly cohort: RegisteredCohort
  readonly registry: CohortRegistry
  readonly manifest: CandidateBirthManifest
} => {
  const cohort: RegisteredCohort = {
    cohortId: overrides.cohortId ?? 'cohort-2026-q4',
    memberIds: [candidateId],
    alphaNumerator: overrides.cohortAlphaNumerator ?? 1,
    alphaDenominator: overrides.cohortAlphaDenominator ?? 40,
  }
  const { registry } = commitCohort(cohort)
  const manifest = makeManifest(cohort, { candidateId, ...overrides })
  return { cohort, registry, manifest }
}

test('retrospective equity BAB manifest binds the preregistered signal and cadence', () => {
  const { cohort } = makeSingletonSetup()
  const input = {
    ...makeManifest(cohort),
    candidateId: 'ALPHA-34',
    family: 'equity-bab-semibeta',
    evaluationMode: 'retrospective-only',
    universe: ['AAPL', 'MSFT', 'SHY'],
    parameters: {
      signal: 'bab_semibeta_skew',
      cadenceSessions: 63,
      neutrality: 'sector_and_beta',
      varianceShareCapBps: 1000,
      protocolSha256: 'a'.repeat(64),
      packSha256: 'b'.repeat(64),
    },
  } satisfies CandidateBirthManifest
  const parse = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  expect(parse(input)).toEqual(input)
  expect(() => parse({ ...input, parameters: { ...input.parameters, cadenceSessions: 42 } })).toThrow()
  expect(() => parse({ ...input, parameters: { ...input.parameters, protocolSha256: 'unknown' } })).toThrow()
})

test('SDF-GAN Kelly manifests bind the study inputs and cannot opt into prospective evaluation', () => {
  const { cohort } = makeSingletonSetup()
  const parameters = {
    objective: 'sdf_gan_kelly',
    trainFeeBps: 15,
    rebalanceSessions: 21,
    seedCount: 5,
    strategySourceSha256: '1'.repeat(64),
    packSha256: '2'.repeat(64),
    tensorSha256: '3'.repeat(64),
  } as const
  const input = {
    ...makeManifest(cohort),
    family: 'equity-sdf-gan-kelly',
    evaluationMode: 'retrospective-only',
    universe: ['AAPL', 'MSFT'],
    parameters,
  }
  const decode = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  const manifest = decode(input)
  expect(manifest.parameters).toEqual(parameters)
  const withoutMode = { ...input, evaluationMode: undefined }
  expect(() => decode(withoutMode)).toThrow()
  expect(() => decode({ ...input, parameters: { ...parameters, trainFeeBps: 0 } })).toThrow()
  const other = decode({ ...input, parameters: { ...parameters, tensorSha256: '4'.repeat(64) } })
  expect(Result.getOrThrow(hashCandidateBirthManifest(manifest))).not.toBe(
    Result.getOrThrow(hashCandidateBirthManifest(other)),
  )
})

test('recursive discovery admits a bound intraday log-growth manifest without legacy tuning fields', () => {
  const { cohort } = makeSingletonSetup()
  const input = {
    ...makeManifest(cohort),
    family: 'intraday-loggrowth',
    parameters: {
      architecture: 'attention',
      track: 'B',
      holdingsSessions: 1,
      rollingFitSessions: 756,
      refitEverySessions: 126,
      varianceShareCapBps: 2000,
      strategySourceSha256: 'a'.repeat(64),
      packSha256: 'b'.repeat(64),
    },
  } satisfies CandidateBirthManifest
  const parse = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  expect(parse(input)).toEqual(input)
  expect(() => parse({ ...input, parameters: makeManifest(cohort).parameters })).toThrow()
  expect(() => parse({ ...input, parameters: { ...input.parameters, architecture: 'unregistered' } })).toThrow()
})

test('a spillover birth binds the frozen grid, source and development pack', () => {
  const { cohort } = makeSingletonSetup()
  const input = {
    ...makeManifest(cohort),
    family: 'cross-firm-spillover',
    parameters: {
      signal: 'combined',
      neutrality: 'sector_beta',
      refitEverySessions: 21,
      registrationSha256: 'a'.repeat(64),
      strategySourceSha256: 'b'.repeat(64),
      packSha256: 'c'.repeat(64),
    },
  } satisfies CandidateBirthManifest
  const parse = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  expect(parse(input)).toEqual(input)
  expect(() => parse({ ...input, parameters: { ...input.parameters, refitEverySessions: 5 } })).toThrow()
  const { registrationSha256: _registrationSha256, ...unbound } = input.parameters
  expect(() => parse({ ...input, parameters: unbound })).toThrow()
  const digest = Result.getOrThrow(hashCandidateBirthManifest(input))
  const changed = parse({ ...input, parameters: { ...input.parameters, registrationSha256: 'd'.repeat(64) } })
  expect(Result.getOrThrow(hashCandidateBirthManifest(changed))).not.toBe(digest)
})

test('cost-aware residual PCA manifests bind the controller and are retrospective only', () => {
  const cohort = { cohortId: 'alpha36-retrospective', memberIds: ['ALPHA-36'], alphaNumerator: 1, alphaDenominator: 40 }
  const manifest = {
    ...makeManifest(cohort),
    family: 'equity-residual-pca-mpc',
    evaluationMode: 'retrospective-only',
    universe: ['AAPL', 'MSFT'],
    parameters: {
      pcaWindowSessions: 252,
      eigenfactorCount: 3,
      cadenceSessions: 5,
      controller: 'l1_admm_kappa10bp',
      strategySourceSha256: 'a'.repeat(64),
      packSha256: 'b'.repeat(64),
    },
  }
  const decode = Schema.decodeUnknownResult(CandidateBirthManifestSchema)
  const registered = Result.getOrThrow(decode(manifest))
  const changed = Result.getOrThrow(
    decode({ ...manifest, parameters: { ...manifest.parameters, controller: 'l1_admm_kappa20bp' } }),
  )
  expect(Result.getOrThrow(hashCandidateBirthManifest(registered))).not.toBe(
    Result.getOrThrow(hashCandidateBirthManifest(changed)),
  )
  expect(Result.isFailure(decode({ ...manifest, evaluationMode: undefined }))).toBe(true)
})

test('recursive discovery binds the residual-PCA design and input to its manifest hash', () => {
  const { cohort } = makeSingletonSetup()
  const input = {
    ...makeManifest(cohort),
    family: 'equity-residual-pca',
    universe: ['AAPL', 'MSFT'],
    parameters: {
      lookbackSessions: 60,
      eigenfactorCount: 3,
      factorMode: 'sector_plus_pca',
      entryScoreHundredths: 125,
      strategySourceSha256: 'a'.repeat(64),
      packSha256: 'b'.repeat(64),
    },
  } satisfies CandidateBirthManifest
  const parse = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  expect(parse(input)).toEqual(input)
  expect(() => parse({ ...input, parameters: { ...input.parameters, eigenfactorCount: 1 } })).toThrow()
  expect(() => parse({ ...input, parameters: { ...input.parameters, lookbackSessions: 90 } })).toThrow()
  const digest = Result.getOrThrow(hashCandidateBirthManifest(input))
  const changed = parse({ ...input, parameters: { ...input.parameters, packSha256: 'c'.repeat(64) } })
  expect(Result.getOrThrow(hashCandidateBirthManifest(changed))).not.toBe(digest)
})

test('recursive discovery admits an equity liquidity manifest with its listing and concentration limits', () => {
  const { cohort } = makeSingletonSetup()
  const input = {
    ...makeManifest(cohort),
    family: 'intraday-liquidity',
    parameters: {
      signal: 'shrink',
      executionClock: 'carry',
      priorObservedSessions: 60,
      diagonalVarianceShareCapBps: 1200,
      strategySourceSha256: 'a'.repeat(64),
      canonicalPackSha256: 'b'.repeat(64),
    },
  } satisfies CandidateBirthManifest
  const parse = Schema.decodeUnknownSync(CandidateBirthManifestSchema)
  expect(parse(input)).toEqual(input)
  expect(() => parse({ ...input, parameters: { ...input.parameters, diagonalVarianceShareCapBps: 1201 } })).toThrow()
  expect(() => parse({ ...input, parameters: { ...input.parameters, priorObservedSessions: 59 } })).toThrow()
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

  test('Oracle Finding #3 regressions: rejects net-negative log-growth trap AND fails closed on net -100% ruin without clipping', () => {
    // Alternating +5% and -4.5% with zero incumbent, slippage 10 bps, impact 10 bps, A = ADV -> c = 0.002
    // Gross log growth = +0.001373, arithmetic net = +0.0005, NET log growth = -0.000628 < 0!
    // Use 2400 bars so CPCV/PBO, DSR/HAC, and arithmetic capacity all pass and ONLY net log-growth stops it.
    const grossSeries = Array.from({ length: 2400 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.045))
    const worseFamilyMember = grossSeries.map((r) => r - 0.001)
    const zeroIncumbent = Array.from({ length: 2400 }, () => 0)
    const { cohort, registry, manifest } = makeSingletonSetup('cand-net-log-trap', {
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
        registeredCohort: cohort,
        cohortRegistry: registry,
        candidateReturns: grossSeries,
        familyReturnMatrix: [grossSeries, worseFamilyMember],
        incumbentSleeveReturns: [zeroIncumbent],
        incumbentPortfolioReturns: zeroIncumbent,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(evalResult.verdict).toBe(RecursiveDiscoveryVerdict.RejectNegativeLogGrowth)

    // Oracle exact ruin-clipping counterexample: bar 0 is -0.98 gross, cost is 0.02 -> rNet = -1.00 (total ruin, log(0) = -inf).
    // Must fail closed instead of clipping rNet to -0.999999 and returning PROMOTE_TO_AUTHORIZED_MICRO!
    const ruinSeries = Array.from({ length: 1000 }, (_, i) => (i === 0 ? -0.98 : i % 2 === 0 ? 0.048 : 0.052))
    const zeroInc1000 = Array.from({ length: 1000 }, () => 0)
    const ruinSetup = makeSingletonSetup('cand-net-ruin', {
      oneWaySlippageBps: 100,
      impactCoeffBps: 100,
      targetAumUsd: 1_000_000,
      referenceAdvUsd: 1_000_000,
    })
    const ruinEval = evaluateRecursiveCandidate({
      manifest: ruinSetup.manifest,
      registeredCohort: ruinSetup.cohort,
      cohortRegistry: ruinSetup.registry,
      candidateReturns: ruinSeries,
      familyReturnMatrix: [ruinSeries, ruinSeries.map((r) => r - 0.001)],
      incumbentSleeveReturns: [zeroInc1000],
      incumbentPortfolioReturns: zeroInc1000,
      totalTrialsEvaluated: 2,
    })
    expect(Result.isFailure(ruinEval)).toBe(true)
  })

  test('Oracle Findings #1, #2, #5 regressions: committed cohort digest, single-assignment registry, W0-invariant peers, and sparse 100-member cohort', () => {
    const T = 240
    const inc1 = seededSeries(11, T, 0.0012, 0.007)
    const inc2 = seededSeries(22, T, 0.001, 0.006)
    const incPort = inc1.map((v, i) => 0.5 * v + 0.5 * (inc2[i] ?? 0))
    const ortho = seededSeries(777, T, 0.0038, 0.008)
    const noise = seededSeries(888, T, 0.0, 0.009)
    const family = [ortho, noise]

    // Finding #1 & #2: Cohort of m=2 at alpha = 1/20. Candidate achieves E ~ 22; empty peer has E = 1 (with W0 = 20e9!).
    // Must stay HOLD_PAPER_SHADOW (needs 40 for singleton discovery in m=2) whether peer is missing OR rescaled!
    const m2Cohort: RegisteredCohort = {
      cohortId: 'cohort-m2-2026-q4',
      memberIds: ['cand-ortho-1', 'empty-peer'],
      alphaNumerator: 1,
      alphaDenominator: 20,
    }
    const { registry: m2Registry, cohortDigest: m2Digest } = commitCohort(m2Cohort)
    const m2Manifest = makeManifest(m2Cohort)
    const m2ManifestHash = Result.getOrThrow(hashCandidateBirthManifest(m2Manifest))

    const shortPositiveSeries = Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 6_500n : -1_500n))
    const rescaledPeerEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m2Cohort,
        cohortRegistry: m2Registry,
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
    expect(rescaledPeerEval.cohortDigest).toBe(m2Digest)

    const missingPeerEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m2Manifest,
        registeredCohort: m2Cohort,
        cohortRegistry: m2Registry,
        candidateReturns: ortho,
        familyReturnMatrix: family,
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 4,
        prospectiveReturnDiffsMicros: shortPositiveSeries,
      }),
    )
    expect(missingPeerEval.verdict).toBe(RecursiveDiscoveryVerdict.HoldPaperShadow)

    // Oracle Finding #2 exact cohort-rebind counterexample:
    // Keeping the exact same candidate manifest + cohortId + alpha + 8x +50000n observations while shrinking
    // registeredCohort.memberIds from ['cand-ortho-1', 'empty-peer'] to ['cand-ortho-1'] MUST fail closed!
    const shrunkCohort: RegisteredCohort = {
      cohortId: m2Cohort.cohortId,
      memberIds: ['cand-ortho-1'],
      alphaNumerator: 1,
      alphaDenominator: 20,
    }
    const eightStrong = Array.from({ length: 8 }, () => 50_000n)
    const shrunkAttemptSameManifest = evaluateRecursiveCandidate({
      manifest: m2Manifest,
      registeredCohort: shrunkCohort,
      cohortRegistry: m2Registry,
      candidateReturns: ortho,
      familyReturnMatrix: family,
      incumbentSleeveReturns: [inc1, inc2],
      incumbentPortfolioReturns: incPort,
      totalTrialsEvaluated: 4,
      prospectiveReturnDiffsMicros: eightStrong,
    })
    expect(Result.isFailure(shrunkAttemptSameManifest)).toBe(true)

    // Attempting to re-register the same cohortId with the shrunk roster in the single-assignment registry MUST fail!
    expect(Result.isFailure(m2Registry.register(shrunkCohort, '2026-10-01T13:05:00.000Z'))).toBe(true)

    // Forging a new manifest with the shrunk cohortDigest changes manifestHash AND still fails against m2Registry!
    const shrunkManifest = makeManifest(shrunkCohort)
    expect(Result.getOrThrow(hashCandidateBirthManifest(shrunkManifest))).not.toBe(m2ManifestHash)
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          manifest: shrunkManifest,
          registeredCohort: shrunkCohort,
          cohortRegistry: m2Registry,
          candidateReturns: ortho,
          familyReturnMatrix: family,
          incumbentSleeveReturns: [inc1, inc2],
          incumbentPortfolioReturns: incPort,
          totalTrialsEvaluated: 4,
          prospectiveReturnDiffsMicros: eightStrong,
        }),
      ),
    ).toBe(true)

    // Cohort committed AFTER candidate bornAt MUST fail closed!
    const lateRegistry = Result.getOrThrow(createCohortRegistry())
    const lateRecord = Result.getOrThrow(lateRegistry.register(m2Cohort, '2026-10-01T14:00:00.000Z'))
    // Returned records and snapshots must be deeply frozen defensive clones (no internal state aliasing)
    expect(Object.isFrozen(lateRecord)).toBe(true)
    expect(Object.isFrozen(lateRecord.cohort)).toBe(true)
    expect(Object.isFrozen(lateRecord.cohort.memberIds)).toBe(true)
    expect(lateRegistry.get(m2Cohort.cohortId)).not.toBe(lateRecord)
    expect(Object.isFrozen(lateRegistry.snapshot().records)).toBe(true)
    // Malformed candidateBornAt must fail closed instead of silently bypassing NaN comparison
    expect(Result.isFailure(lateRegistry.verifyCommitted(m2Cohort, m2Digest, 'not-a-timestamp'))).toBe(true)
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          manifest: m2Manifest,
          registeredCohort: m2Cohort,
          cohortRegistry: lateRegistry,
          candidateReturns: ortho,
          familyReturnMatrix: family,
          incumbentSleeveReturns: [inc1, inc2],
          incumbentPortfolioReturns: incPort,
          totalTrialsEvaluated: 4,
        }),
      ),
    ).toBe(true)

    // Finding #5: Sparse discovery in m=100 cohort with 99 empty peers and strong signal does NOT freeze early at 1/alpha!
    const m100Members = ['cand-ortho-1', ...Array.from({ length: 99 }, (_, i) => `peer-${i}`)]
    const m100Cohort: RegisteredCohort = {
      cohortId: 'cohort-m100-2026-q4',
      memberIds: m100Members,
      alphaNumerator: 1,
      alphaDenominator: 20,
    }
    const { registry: m100Registry } = commitCohort(m100Cohort)
    const m100Manifest = makeManifest(m100Cohort)
    const sparse100Eval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: m100Manifest,
        registeredCohort: m100Cohort,
        cohortRegistry: m100Registry,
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
        cohortRegistry: m2Registry,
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
          cohortRegistry: m2Registry,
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

    const { cohort, registry, manifest } = makeSingletonSetup()

    const preLive = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: cohort,
        cohortRegistry: registry,
        candidateReturns: orthoAlpha,
        familyReturnMatrix: familyMatrix,
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 6,
      }),
    )
    expect(preLive.verdict).toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(preLive.grantsLiveCapitalAuthority).toBe(false)

    const unregistered = {
      manifest: { ...manifest, candidateId: 'unregistered-dev-candidate' },
      registeredCohort: cohort,
      cohortRegistry: registry,
      candidateReturns: orthoAlpha,
      familyReturnMatrix: familyMatrix,
      incumbentSleeveReturns: [incumbent1, incumbent2],
      incumbentPortfolioReturns: incumbentPortfolio,
      totalTrialsEvaluated: 6,
    }
    expect(Result.isFailure(evaluateRecursiveCandidate(unregistered))).toBe(true)
    const retrospective = {
      ...unregistered,
      manifest: { ...unregistered.manifest, evaluationMode: 'retrospective-only' as const },
    }
    const diagnostic = Result.getOrThrow(evaluateRecursiveCandidate(retrospective))
    expect(diagnostic).toMatchObject({
      verdict: RecursiveDiscoveryVerdict.DevDiagnosticOnly,
      retrospectiveOnly: true,
      grantsLiveCapitalAuthority: false,
      prospectiveSelectorEValue: null,
      prospectivePromoted: false,
    })
    expect(diagnostic.cpcvPbo).toEqual(preLive.cpcvPbo)
    expect(diagnostic.logGrowth).toEqual(preLive.logGrowth)
    expect(Result.isFailure(evaluateRecursiveCandidate({ ...retrospective, prospectiveReturnDiffsMicros: [] }))).toBe(
      true,
    )
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          ...retrospective,
          manifest: { ...retrospective.manifest, cohortDigest: '0'.repeat(64) },
        }),
      ),
    ).toBe(true)

    const postBirthQualified = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest,
        registeredCohort: cohort,
        cohortRegistry: registry,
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
        cohortRegistry: registry,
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

    const cloneSetup = makeSingletonSetup('cand-clone')
    const correlatedClone = incumbentPortfolio.map((r, i) => 0.92 * r + 0.0001 + (i % 2 === 0 ? 0.0005 : -0.0005))
    const cloneEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: cloneSetup.manifest,
        registeredCohort: cloneSetup.cohort,
        cohortRegistry: cloneSetup.registry,
        candidateReturns: correlatedClone,
        familyReturnMatrix: [correlatedClone, weakNoise],
        incumbentSleeveReturns: [incumbent1, incumbent2],
        incumbentPortfolioReturns: incumbentPortfolio,
        totalTrialsEvaluated: 4,
      }),
    )
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro)
    expect(cloneEval.verdict).not.toBe(RecursiveDiscoveryVerdict.QualifiedForAuthorityReview)

    const overCapSetup = makeSingletonSetup('cand-overcap', {
      targetAumUsd: 50_000_000_000,
      referenceAdvUsd: 100_000_000,
    })
    const overCapacity = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: overCapSetup.manifest,
        registeredCohort: overCapSetup.cohort,
        cohortRegistry: overCapSetup.registry,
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
    expect(new Set(grid.map((m) => m.cohortDigest)).size).toBe(1)
  })

  test('Codex PR review regressions: net-of-cost DSR, cross-trial Sharpe variance, registry lifetime alpha budget, and exact span-redundancy detection', () => {
    // 1. Net-of-cost DSR: 240 bars alternating 0.001 / 0.009, 46 bps slip + 1 bp impact at A = ADV -> net DSR ~ 0.443 < 0.9
    const costSensitive = Array.from({ length: 240 }, (_, i) => (i % 2 === 0 ? 0.001 : 0.009))
    const zeroInc = Array.from({ length: 240 }, () => 0)
    const costSetup = makeSingletonSetup('cand-net-dsr', {
      oneWaySlippageBps: 46,
      impactCoeffBps: 1,
      targetAumUsd: 100_000_000,
      referenceAdvUsd: 100_000_000,
    })
    const costEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: costSetup.manifest,
        registeredCohort: costSetup.cohort,
        cohortRegistry: costSetup.registry,
        candidateReturns: costSensitive,
        familyReturnMatrix: [costSensitive, costSensitive.map((r) => r - 0.0005)],
        incumbentSleeveReturns: [zeroInc],
        incumbentPortfolioReturns: zeroInc,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(costEval.dsr.dsrProbability).toBeLessThan(0.9)
    expect(costEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectOverfit)

    // 2. Cross-trial Sharpe variance: dispersed trials (trialSharpeVariance = 4, N = 6) defeat candidate SR ~ 0.83
    const strongSeries = seededSeries(777, 240, 0.0038, 0.008)
    const weakSeries = seededSeries(888, 240, 0.0, 0.009)
    const inc1 = seededSeries(11, 240, 0.0012, 0.007)
    const dispersedSetup = makeSingletonSetup('cand-dispersed')
    const dispersedEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: dispersedSetup.manifest,
        registeredCohort: dispersedSetup.cohort,
        cohortRegistry: dispersedSetup.registry,
        candidateReturns: strongSeries,
        familyReturnMatrix: [strongSeries, weakSeries],
        incumbentSleeveReturns: [inc1],
        incumbentPortfolioReturns: inc1,
        totalTrialsEvaluated: 6,
        trialSharpeVariance: 4,
      }),
    )
    expect(dispersedEval.dsr.dsrProbability).toBeLessThan(0.05)
    expect(dispersedEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectOverfit)

    // 3. Registry enforces cumulative lifetime FDR alpha budget (default 1/20) across registrations
    const reg = Result.getOrThrow(createCohortRegistry([], { alphaNumerator: 1, alphaDenominator: 20 }))
    Result.getOrThrow(
      reg.register(
        { cohortId: 'gen-1', memberIds: ['a'], alphaNumerator: 1, alphaDenominator: 40 },
        '2026-10-01T13:00:00.000Z',
      ),
    )
    Result.getOrThrow(
      reg.register(
        { cohortId: 'gen-2', memberIds: ['b'], alphaNumerator: 1, alphaDenominator: 40 },
        '2026-10-02T13:00:00.000Z',
      ),
    )
    // Next cohort pushes sum to 3/40 > 1/20 -> MUST fail closed!
    expect(
      Result.isFailure(
        reg.register(
          { cohortId: 'gen-3', memberIds: ['c'], alphaNumerator: 1, alphaDenominator: 40 },
          '2026-10-03T13:00:00.000Z',
        ),
      ),
    ).toBe(true)

    // 4. Exact unregularized span redundancy: candidate with net returns === incumbent sleeve x must have ZERO novelty!
    const xSleeve = Array.from({ length: 240 }, (_, i) => (i % 2 === 0 ? 0.001 : 0.003))
    const s2Sleeve = Array.from({ length: 240 }, (_, i) => (i % 4 < 2 ? 0.01 : -0.01))
    const compPort = xSleeve.map((v, i) => 0.5 * v + 0.5 * (s2Sleeve[i] ?? 0))
    const grossCopyOfX = xSleeve.map((v) => v + 0.0004)
    const spanSetup = makeSingletonSetup('cand-span-copy', {
      oneWaySlippageBps: 3,
      impactCoeffBps: 1,
      targetAumUsd: 100_000_000,
      referenceAdvUsd: 100_000_000,
    })
    const spanEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: spanSetup.manifest,
        registeredCohort: spanSetup.cohort,
        cohortRegistry: spanSetup.registry,
        candidateReturns: grossCopyOfX,
        familyReturnMatrix: [grossCopyOfX, grossCopyOfX.map((r) => r - 0.0002)],
        incumbentSleeveReturns: [xSleeve, s2Sleeve],
        incumbentPortfolioReturns: compPort,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(spanEval.logGrowth.marginalAlpha).toBe(0)
    expect(spanEval.logGrowth.matrixDeltaLogGrowth).toBe(0)
    expect(spanEval.logGrowth.scalarOrthogonalityPassed).toBe(false)
    expect(spanEval.gates.marginalOrthogonalityPassed).toBe(false)
    expect(spanEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectRedundant)
  })

  test('turnover-weighted execution costs avoid 252x/yr overcharging on low-turnover sleeves while staying fail-closed', () => {
    const T = 504 // 2 trading years
    const inc1 = seededSeries(101, T, 0.0001, 0.004)
    const inc2 = seededSeries(202, T, 0.0001, 0.004)
    const incPort = inc1.map((v, i) => 0.5 * v + 0.5 * (inc2[i] ?? 0))
    // Realistic low-vol, low-turnover K4 sleeve (~9.5%/yr gross -> 0.00038/day, 4.3% annualized vol, 7x/yr turnover)
    const grossCandidate = seededSeries(303, T, 0.00038, 0.0042)
    const grossNoise = seededSeries(404, T, 0.0, 0.0045)
    // Rebalance every 21 trading days with 0.583333 NAV traded => exactly 7.0x/yr turnover
    const lowTurnover = Array.from({ length: T }, (_, t) => (t % 21 === 0 ? 7 / 12 : 0))
    const setup = makeSingletonSetup('cand-low-turnover-k4', {
      oneWaySlippageBps: 5,
      impactCoeffBps: 10,
      targetAumUsd: 250_000,
      referenceAdvUsd: 500_000_000,
      evaluationMode: 'retrospective-only',
    })

    // Without daily turnover (legacy tau=1.0 per bar): 5 bp/day = 1,260 bp/yr wipes out ~950 bp/yr gross edge -> REJECT_CAPACITY
    const legacyEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: setup.manifest,
        registeredCohort: setup.cohort,
        cohortRegistry: setup.registry,
        candidateReturns: grossCandidate,
        familyReturnMatrix: [grossCandidate, grossNoise],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(legacyEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectCapacity)
    expect(legacyEval.gates.capacityPassed).toBe(false)
    expect(legacyEval.logGrowth.turnoverWeightedCosts).toBe(false)
    expect(legacyEval.logGrowth.annualizedTurnover).toBeCloseTo(252, 8)
    expect(legacyEval.logGrowth.meanModeledPeriodCostBps).toBeGreaterThan(5)

    // With true per-session turnover (7.0x/yr): ~35 bp/yr linear + ~1.2 bp/yr impact -> passes all retrospective gates!
    const weightedEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: setup.manifest,
        registeredCohort: setup.cohort,
        cohortRegistry: setup.registry,
        candidateReturns: grossCandidate,
        candidateDailyTurnover: lowTurnover,
        familyReturnMatrix: [grossCandidate, grossNoise],
        familyDailyTurnoverMatrix: [lowTurnover, lowTurnover],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(weightedEval.logGrowth.turnoverWeightedCosts).toBe(true)
    expect(weightedEval.logGrowth.annualizedTurnover).toBeCloseTo(7.0, 6)
    expect(weightedEval.logGrowth.meanModeledPeriodCostBps * 252).toBeGreaterThan(35)
    expect(weightedEval.logGrowth.meanModeledPeriodCostBps * 252).toBeLessThan(38)
    expect(weightedEval.gates.capacityPassed).toBe(true)
    expect(weightedEval.gates.cpcvPboPassed).toBe(true)
    expect(weightedEval.gates.dsrPassed).toBe(true)
    expect(weightedEval.gates.incrementalLogGrowthPassed).toBe(true)
    expect(weightedEval.gates.marginalOrthogonalityPassed).toBe(true)
    expect(weightedEval.verdict).toBe(RecursiveDiscoveryVerdict.DevDiagnosticOnly)
    expect(weightedEval.grantsLiveCapitalAuthority).toBe(false)

    // At extreme AUM ($500B), capacity still fails closed while surfacing individual research gates
    const overCapSetup = makeSingletonSetup('cand-low-turnover-overcap', {
      oneWaySlippageBps: 5,
      impactCoeffBps: 10,
      targetAumUsd: 500_000_000_000,
      referenceAdvUsd: 500_000_000,
      evaluationMode: 'retrospective-only',
    })
    const overCapEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: overCapSetup.manifest,
        registeredCohort: overCapSetup.cohort,
        cohortRegistry: overCapSetup.registry,
        candidateReturns: grossCandidate,
        candidateDailyTurnover: lowTurnover,
        familyReturnMatrix: [grossCandidate, grossNoise],
        familyDailyTurnoverMatrix: [lowTurnover, lowTurnover],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(overCapEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectCapacity)
    expect(overCapEval.gates.capacityPassed).toBe(false)

    // All-zero turnover fails closed on capacity (cannot claim infinite capacity with zero trades)
    const zeroTurnover = Array.from({ length: T }, () => 0)
    const zeroTurnEval = Result.getOrThrow(
      evaluateRecursiveCandidate({
        manifest: setup.manifest,
        registeredCohort: setup.cohort,
        cohortRegistry: setup.registry,
        candidateReturns: grossCandidate,
        candidateDailyTurnover: zeroTurnover,
        familyReturnMatrix: [grossCandidate, grossNoise],
        familyDailyTurnoverMatrix: [zeroTurnover, zeroTurnover],
        incumbentSleeveReturns: [inc1, inc2],
        incumbentPortfolioReturns: incPort,
        totalTrialsEvaluated: 2,
      }),
    )
    expect(zeroTurnEval.logGrowth.estimatedCapacityCeilingUsd).toBe(0)
    expect(zeroTurnEval.gates.capacityPassed).toBe(false)
    expect(zeroTurnEval.verdict).toBe(RecursiveDiscoveryVerdict.RejectCapacity)

    // Missing familyDailyTurnoverMatrix or negative turnover must fail closed
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          manifest: setup.manifest,
          registeredCohort: setup.cohort,
          cohortRegistry: setup.registry,
          candidateReturns: grossCandidate,
          candidateDailyTurnover: lowTurnover,
          familyReturnMatrix: [grossCandidate, grossNoise],
          incumbentSleeveReturns: [inc1, inc2],
          incumbentPortfolioReturns: incPort,
          totalTrialsEvaluated: 2,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          manifest: setup.manifest,
          registeredCohort: setup.cohort,
          cohortRegistry: setup.registry,
          candidateReturns: grossCandidate,
          candidateDailyTurnover: lowTurnover.map((v, i) => (i === 0 ? -0.1 : v)),
          familyReturnMatrix: [grossCandidate, grossNoise],
          familyDailyTurnoverMatrix: [lowTurnover, lowTurnover],
          incumbentSleeveReturns: [inc1, inc2],
          incumbentPortfolioReturns: incPort,
          totalTrialsEvaluated: 2,
        }),
      ),
    ).toBe(true)
  })

  test('prospectiveDates enforces strictly increasing post-birth session dates when supplied directly', () => {
    const T = 240
    const inc1 = seededSeries(11, T, 0.001, 0.006)
    const ortho = seededSeries(77, T, 0.0038, 0.007)
    const noise = seededSeries(88, T, 0.0, 0.007)
    const setup = makeSingletonSetup('cand-prospective-dates')
    const baseInput = {
      manifest: setup.manifest,
      registeredCohort: setup.cohort,
      cohortRegistry: setup.registry,
      candidateReturns: ortho,
      familyReturnMatrix: [ortho, noise],
      incumbentSleeveReturns: [inc1],
      incumbentPortfolioReturns: inc1,
      totalTrialsEvaluated: 2,
      prospectiveReturnDiffsMicros: [5_000n, 6_000n] as const,
    }
    // Valid dates strictly after bornAt ('2026-10-01T13:30:00.000Z')
    const ok = Result.getOrThrow(
      evaluateRecursiveCandidate({
        ...baseInput,
        prospectiveDates: ['2026-10-02', '2026-10-05'],
      }),
    )
    expect(ok.gates.prospectiveEvaluated).toBe(true)
    // Date equal to bornAt date must fail closed
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          ...baseInput,
          prospectiveDates: ['2026-10-01', '2026-10-02'],
        }),
      ),
    ).toBe(true)
    // Non-increasing dates must fail closed
    expect(
      Result.isFailure(
        evaluateRecursiveCandidate({
          ...baseInput,
          prospectiveDates: ['2026-10-05', '2026-10-05'],
        }),
      ),
    ).toBe(true)
  })
})
