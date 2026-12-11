import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result, renderCanonicalJsonFailure } from '../hash'
import {
  PositiveFiniteSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
} from '../schemas'
import { COMPOUNDING_SCALE, capacityAdjustedNetReturnMicros, hasPositiveMarginalLogGrowth } from '../compounding/kernel'
import {
  E_PROCESS_INITIAL_WEALTH,
  defaultSequentialEProcessConfig,
  evaluateBettingMixtureSeries,
  hashRegisteredCohort,
  runCohortSequentialEBh,
  selectEBhStrategies,
  unsafeBrandStoppedEValue,
  validateRegisteredCohort,
  type CohortRegistry,
  type RegisteredCohort,
  type SelectorEValue,
  type SequentialEProcessConfig,
} from '../system-assessment/sequential-confidence'

export class RecursiveDiscoveryError extends Data.TaggedError('RecursiveDiscoveryError')<{
  readonly message: string
}> {}

export const StrategyFamilySchema = Schema.Literals([
  'etf-noise-area',
  'macro-etf-core',
  'cross-sectional-carry',
  'volatility-managed-trend',
  'fundamental-xbrl',
])
export type StrategyFamily = typeof StrategyFamilySchema.Type

export const HypothesisParametersSchema = Schema.Struct({
  lookbackSessions: PositiveIntegerSchema,
  bandMultiplierBps: PositiveIntegerSchema,
  rebalanceDeadbandBps: PositiveIntegerSchema,
  stopAtrMultipleBps: PositiveIntegerSchema,
  collarFloorBps: PositiveIntegerSchema,
  collarCapBps: PositiveIntegerSchema,
  volTargetBps: PositiveIntegerSchema,
})

const birthManifestFields = {
  schemaVersion: Schema.Literal('bayn.recursive-candidate-manifest.v1'),
  candidateId: StrictNonEmptyStringSchema,
  cohortId: StrictNonEmptyStringSchema,
  /** Canonical SHA-256 commitment to the full registered cohort roster (`memberIds` + `cohortId` + `alpha`). */
  cohortDigest: Sha256Schema,
  generation: PositiveIntegerSchema,
  universe: Schema.Array(SymbolSchema),
  oneWaySlippageBps: PositiveFiniteSchema,
  impactCoeffBps: PositiveFiniteSchema,
  targetAumUsd: PositiveFiniteSchema,
  referenceAdvUsd: PositiveFiniteSchema,
  cohortAlphaNumerator: PositiveIntegerSchema,
  cohortAlphaDenominator: PositiveIntegerSchema,
  bornAt: UtcInstantSchema,
  evaluationMode: Schema.optional(Schema.Literal('retrospective-only')),
}

export const CandidateBirthManifestSchema = Schema.Union([
  Schema.Struct({
    ...birthManifestFields,
    family: StrategyFamilySchema,
    parameters: HypothesisParametersSchema,
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('equity-bab-semibeta'),
    parameters: Schema.Struct({
      signal: Schema.Literals(['bab_fp', 'semibeta_asym', 'bab_semibeta_skew']),
      cadenceSessions: Schema.Literals([21, 63]),
      neutrality: Schema.Literals(['beta_only', 'sector_and_beta']),
      varianceShareCapBps: PositiveIntegerSchema,
      protocolSha256: Sha256Schema,
      packSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('intraday-loggrowth'),
    parameters: Schema.Struct({
      architecture: Schema.Literals(['linear', 'bilinear', 'attention']),
      track: Schema.Literals(['A', 'B']),
      holdingsSessions: PositiveIntegerSchema,
      rollingFitSessions: PositiveIntegerSchema,
      refitEverySessions: PositiveIntegerSchema,
      varianceShareCapBps: PositiveIntegerSchema,
      strategySourceSha256: Sha256Schema,
      packSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('cross-firm-spillover'),
    parameters: Schema.Struct({
      signal: Schema.Literals(['leader_follower', 'sparse_cross_graph', 'combined']),
      neutrality: Schema.Literals(['dollar_beta', 'sector_beta']),
      refitEverySessions: Schema.Literals([10, 21]),
      registrationSha256: Sha256Schema,
      strategySourceSha256: Sha256Schema,
      packSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('equity-residual-pca'),
    parameters: Schema.Struct({
      lookbackSessions: Schema.Literals([60, 126]),
      eigenfactorCount: Schema.Literals([3, 5]),
      factorMode: Schema.Literals(['pca', 'sector_plus_pca']),
      entryScoreHundredths: Schema.Literals([125, 175]),
      strategySourceSha256: Sha256Schema,
      packSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('intraday-liquidity'),
    parameters: Schema.Struct({
      signal: Schema.Literals(['close', 'early_close', 'opening', 'hysteresis', 'erc', 'shrink']),
      executionClock: Schema.Literals(['next-open', 'overnight', 'intraday', 'carry']),
      priorObservedSessions: PositiveIntegerSchema.check(Schema.isGreaterThanOrEqualTo(60)),
      diagonalVarianceShareCapBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1200)),
      strategySourceSha256: Sha256Schema,
      canonicalPackSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    evaluationMode: Schema.Literal('retrospective-only'),
    family: Schema.Literal('equity-sdf-gan-kelly'),
    parameters: Schema.Struct({
      objective: Schema.Literals(['sdf_gan_kelly', 'kelly_e2e_l1_only']),
      trainFeeBps: Schema.Literals([5, 15, 25]),
      rebalanceSessions: Schema.Literals([21, 63]),
      seedCount: Schema.Literal(5),
      strategySourceSha256: Sha256Schema,
      packSha256: Sha256Schema,
      tensorSha256: Sha256Schema,
    }),
  }),
  Schema.Struct({
    ...birthManifestFields,
    family: Schema.Literal('equity-residual-pca-mpc'),
    evaluationMode: Schema.Literal('retrospective-only'),
    parameters: Schema.Struct({
      pcaWindowSessions: Schema.Literal(252),
      eigenfactorCount: Schema.Literals([3, 5]),
      cadenceSessions: Schema.Literals([1, 5]),
      controller: Schema.Literals(['l1_admm_kappa10bp', 'l1_admm_kappa20bp', 'gp_aim_deadband']),
      strategySourceSha256: Sha256Schema,
      packSha256: Sha256Schema,
    }),
  }),
])
export type CandidateBirthManifest = typeof CandidateBirthManifestSchema.Type

export const RecursiveDiscoveryVerdict = {
  QualifiedForAuthorityReview: 'QUALIFIED_FOR_AUTHORITY_REVIEW',
  PromoteToAuthorizedMicro: 'PROMOTE_TO_AUTHORIZED_MICRO',
  HoldPaperShadow: 'HOLD_PAPER_SHADOW',
  DemoteDecay: 'DEMOTE_DECAY',
  RejectOverfit: 'REJECT_OVERFIT',
  RejectRedundant: 'REJECT_REDUNDANT',
  RejectCapacity: 'REJECT_CAPACITY',
  RejectNegativeLogGrowth: 'REJECT_NEGATIVE_LOG_GROWTH',
  DevDiagnosticOnly: 'DEV_DIAGNOSTIC_ONLY',
} as const
export type RecursiveDiscoveryVerdict = (typeof RecursiveDiscoveryVerdict)[keyof typeof RecursiveDiscoveryVerdict]

export interface CpcvPboDiagnostics {
  readonly splitCount: number
  readonly pbo: number
  readonly medianOosSharpe: number
  readonly medianLogit: number
  readonly purgeBars: number
  readonly embargoBars: number
}

export interface DsrDiagnostics {
  readonly sampleSharpe: number
  readonly expectedMaxNullSharpe: number
  readonly skewness: number
  /** Ordinary (non-excess) sample kurtosis `gamma_4` per Bailey & Lopez de Prado (2014). */
  readonly ordinaryKurtosis: number
  readonly dsrProbability: number
  /** Newey-West HAC autocorrelation-aware Sharpe SE using exact Sharpe influence function. */
  readonly hacSharpeSe: number
  readonly hacDeflatedProbability: number
  readonly totalTrialsEvaluated: number
}

export interface MatrixLogGrowthDiagnostics {
  readonly incrementalLogGrowthMean: number
  readonly incrementalArithmeticMean: number
  readonly marginalAlpha: number
  readonly residualSecondMoment: number
  readonly matrixDeltaLogGrowth: number
  readonly scalarOrthogonalityPassed: boolean
  readonly netExpectedReturnAtTargetAum: number
  readonly estimatedCapacityCeilingUsd: number
  readonly turnoverWeightedCosts: boolean
  readonly meanDailyTurnover: number
  readonly annualizedTurnover: number
  readonly meanModeledPeriodCostBps: number
}

export interface RecursiveGateVerdicts {
  readonly cpcvPboPassed: boolean
  readonly dsrPassed: boolean
  readonly incrementalLogGrowthPassed: boolean
  readonly marginalOrthogonalityPassed: boolean
  readonly capacityPassed: boolean
  readonly prospectiveEvaluated: boolean
  readonly prospectivePromoted: boolean
  readonly prospectiveDecayed: boolean
}

export interface RecursiveCandidateEvaluation {
  readonly candidateId: string
  readonly manifestHash: string
  readonly cohortId: string
  readonly cohortDigest: string
  readonly generation: number
  readonly verdict: RecursiveDiscoveryVerdict
  /** Strictly advisory research/qualification evidence; never grants broker or live capital authority. */
  readonly grantsLiveCapitalAuthority: false
  readonly retrospectiveOnly?: true
  readonly gates: RecursiveGateVerdicts
  readonly cpcvPbo: CpcvPboDiagnostics
  readonly dsr: DsrDiagnostics
  readonly logGrowth: MatrixLogGrowthDiagnostics
  readonly prospectiveSelectorEValue: SelectorEValue | null
  readonly prospectivePromoted: boolean
  readonly prospectiveDecayed: boolean
  readonly rejectionReasons: readonly string[]
}

export interface RecursiveGateThresholds {
  readonly maxPbo: number
  readonly minMedianOosSharpe: number
  readonly minDsrProbability: number
  readonly minHacDsrProbability: number
  readonly minIncrementalLogGrowth: number
  readonly minMatrixDeltaLogGrowth: number
  readonly eProcessConfig: SequentialEProcessConfig
}

export const defaultRecursiveGateThresholds: RecursiveGateThresholds = {
  maxPbo: 0.35,
  minMedianOosSharpe: 0.01,
  minDsrProbability: 0.9,
  minHacDsrProbability: 0.85,
  minIncrementalLogGrowth: 0.00005,
  minMatrixDeltaLogGrowth: 1e-7,
  eProcessConfig: defaultSequentialEProcessConfig,
}

/** Standard normal CDF via Abramowitz-Stegun 7.1.26 error function approximation (max error < 1.5e-7). */
export const normalCdf = (x: number): number => {
  const sign = x < 0 ? -1 : 1
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
  const erf = 1 - poly * Math.exp(-z * z)
  return 0.5 * (1 + sign * erf)
}

/** Acklam rational approximation to standard normal quantile `Phi^{-1}(p)` for `0 < p < 1`. */
export const normalInvCdf = (p: number): number => {
  if (!(p > 0 && p < 1)) return p <= 0 ? -8 : 8
  const a1 = -3.969683028665376e1
  const a2 = 2.209460984245205e2
  const a3 = -2.759285104469687e2
  const a4 = 1.38357751867269e2
  const a5 = -3.066479806614716e1
  const a6 = 2.506628277459239
  const b1 = -5.447609879822406e1
  const b2 = 1.615858368580409e2
  const b3 = -1.556989798598866e2
  const b4 = 6.680131188771972e1
  const b5 = -1.328068155288572e1
  const c1 = -7.784894002430293e-3
  const c2 = -3.223964580411365e-1
  const c3 = -2.400758277161838
  const c4 = -2.549732539343734
  const c5 = 4.374664141464968
  const c6 = 2.938163982698783
  const d1 = 7.784695709041462e-3
  const d2 = 3.224671290700398e-1
  const d3 = 2.445134137142996
  const d4 = 3.754408661907416
  const pLow = 0.02425
  const pHigh = 1 - pLow
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
  }
  if (p <= pHigh) {
    const q = p - 0.5
    const r = q * q
    return (
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1)
    )
  }
  const q = Math.sqrt(-2 * Math.log(1 - p))
  return -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1)
}

/** Exact rational check that recursive cohort alpha budgets sum to at most lifetime alpha `num/denom`. */
export const validateCohortAlphaBudget = (
  cohorts: readonly { readonly alphaNumerator: bigint; readonly alphaDenominator: bigint }[],
  lifetimeAlphaNumerator: bigint,
  lifetimeAlphaDenominator: bigint,
): Result.Result<true, RecursiveDiscoveryError> => {
  if (
    lifetimeAlphaNumerator <= 0n ||
    lifetimeAlphaDenominator <= 0n ||
    lifetimeAlphaNumerator > lifetimeAlphaDenominator
  ) {
    return Result.fail(new RecursiveDiscoveryError({ message: 'Invalid lifetime alpha budget' }))
  }
  let sumNum = 0n
  let sumDen = 1n
  for (const cohort of cohorts) {
    if (cohort.alphaNumerator <= 0n || cohort.alphaDenominator <= 0n) {
      return Result.fail(new RecursiveDiscoveryError({ message: 'Cohort alpha budget must be strictly positive' }))
    }
    sumNum = sumNum * cohort.alphaDenominator + cohort.alphaNumerator * sumDen
    sumDen = sumDen * cohort.alphaDenominator
  }
  if (sumNum * lifetimeAlphaDenominator > lifetimeAlphaNumerator * sumDen) {
    return Result.fail(
      new RecursiveDiscoveryError({
        message: 'Cumulative cohort alpha budgets exceed the registered lifetime FDR budget',
      }),
    )
  }
  return Result.succeed(true)
}

/** Deterministic canonical SHA-256 hash binding code family, parameters, costs, capital band, and cohort. */
export const hashCandidateBirthManifest = (
  manifest: CandidateBirthManifest,
): Result.Result<string, RecursiveDiscoveryError> =>
  canonicalHashV1Result(manifest).pipe(
    Result.mapError(
      (error) =>
        new RecursiveDiscoveryError({ message: `Manifest hashing failed: ${renderCanonicalJsonFailure(error)}` }),
    ),
  )

/** Deterministic programmatic hypothesis grid over typed parameters (replaces ungrounded LLM prose mutation). */
export const generateHypothesisGrid = (input: {
  readonly cohortId: string
  readonly generation: number
  readonly family: StrategyFamily
  readonly universe: readonly string[]
  readonly lookbackGrid: readonly number[]
  readonly bandMultiplierBpsGrid: readonly number[]
  readonly volTargetBpsGrid: readonly number[]
  readonly bornAt: string
  readonly targetAumUsd: number
  readonly referenceAdvUsd: number
  readonly cohortAlphaNumerator: number
  readonly cohortAlphaDenominator: number
}): readonly CandidateBirthManifest[] => {
  const combinationsGrid: Array<{
    readonly candidateId: string
    readonly lookbackSessions: number
    readonly bandMultiplierBps: number
    readonly volTargetBps: number
  }> = []
  let idx = 0
  for (const lookbackSessions of input.lookbackGrid) {
    for (const bandMultiplierBps of input.bandMultiplierBpsGrid) {
      for (const volTargetBps of input.volTargetBpsGrid) {
        idx += 1
        combinationsGrid.push({
          candidateId: `${input.cohortId}-g${input.generation}-c${idx}`,
          lookbackSessions,
          bandMultiplierBps,
          volTargetBps,
        })
      }
    }
  }
  if (combinationsGrid.length === 0) return []
  const cohortDigest = Result.getOrThrow(
    hashRegisteredCohort({
      cohortId: input.cohortId,
      memberIds: combinationsGrid.map((entry) => entry.candidateId),
      alphaNumerator: input.cohortAlphaNumerator,
      alphaDenominator: input.cohortAlphaDenominator,
    }),
  )
  return combinationsGrid.map((entry) => ({
    schemaVersion: 'bayn.recursive-candidate-manifest.v1',
    candidateId: entry.candidateId,
    cohortId: input.cohortId,
    cohortDigest,
    generation: input.generation,
    family: input.family,
    universe: input.universe,
    parameters: {
      lookbackSessions: entry.lookbackSessions,
      bandMultiplierBps: entry.bandMultiplierBps,
      rebalanceDeadbandBps: 500,
      stopAtrMultipleBps: 15_000,
      collarFloorBps: 50,
      collarCapBps: 150,
      volTargetBps: entry.volTargetBps,
    },
    oneWaySlippageBps: 5,
    impactCoeffBps: 15,
    targetAumUsd: input.targetAumUsd,
    referenceAdvUsd: input.referenceAdvUsd,
    cohortAlphaNumerator: input.cohortAlphaNumerator,
    cohortAlphaDenominator: input.cohortAlphaDenominator,
    bornAt: input.bornAt,
  }))
}

const sampleSharpeRatio = (returns: readonly number[]): number => {
  const n = returns.length
  if (n < 2) return 0
  let sum = 0
  for (const r of returns) sum += r
  const mean = sum / n
  let sq = 0
  for (const r of returns) {
    const d = r - mean
    sq += d * d
  }
  const variance = sq / (n - 1)
  if (variance <= 1e-18) return mean > 0 ? 10 : mean < 0 ? -10 : 0
  return mean / Math.sqrt(variance)
}

const combinations = (n: number, k: number): number[][] => {
  const out: number[][] = []
  const current: number[] = []
  const recurse = (start: number) => {
    if (current.length === k) {
      out.push([...current])
      return
    }
    for (let i = start; i <= n - (k - current.length); i += 1) {
      current.push(i)
      recurse(i + 1)
      current.pop()
    }
  }
  recurse(0)
  return out
}

/**
 * Combinatorial Purged Cross-Validation (CPCV) and Probability of Backtest Overfitting (PBO)
 * per Bailey, Borwein, Lopez de Prado & Zhu (2015).
 * Explicitly reports `medianOosSharpe` alongside `pbo` so losing families with PBO=0 cannot pass.
 * Research diagnostic only — combinatorial paths reuse observations and are NOT independent samples.
 */
export const computeCpcvPbo = (input: {
  /** Matrix `[candidateIdx][barIdx]` of equal-length periodic net returns. */
  readonly candidateReturnMatrix: readonly (readonly number[])[]
  readonly numGroups?: number
  readonly testGroups?: number
  readonly purgeBars?: number
  readonly embargoBars?: number
}): Result.Result<CpcvPboDiagnostics, RecursiveDiscoveryError> => {
  const numCandidates = input.candidateReturnMatrix.length
  const totalBars = input.candidateReturnMatrix[0]?.length ?? 0
  const numGroups = input.numGroups ?? 6
  const testGroups = input.testGroups ?? 2
  const purgeBars = input.purgeBars ?? 2
  const embargoBars = input.embargoBars ?? 2

  if (numCandidates < 2) {
    return Result.fail(new RecursiveDiscoveryError({ message: 'CPCV/PBO requires at least 2 candidate series' }))
  }
  if (input.candidateReturnMatrix.some((row) => row.length !== totalBars)) {
    return Result.fail(new RecursiveDiscoveryError({ message: 'All candidate return rows must have identical length' }))
  }
  if (numGroups < 3 || testGroups < 1 || testGroups >= numGroups || totalBars < numGroups * 4) {
    return Result.fail(
      new RecursiveDiscoveryError({ message: 'Insufficient bars or invalid group partition for CPCV' }),
    )
  }

  const groupBounds: Array<{ readonly start: number; readonly end: number }> = []
  for (let g = 0; g < numGroups; g += 1) {
    const start = Math.floor((g * totalBars) / numGroups)
    const end = Math.floor(((g + 1) * totalBars) / numGroups)
    groupBounds.push({ start, end })
  }

  const splits = combinations(numGroups, testGroups)
  const logits: number[] = []
  const oosWinnerSharpes: number[] = []
  let underperformedCount = 0

  for (const testGroupIndices of splits) {
    const testMask = new Uint8Array(totalBars)
    const excludedTrainMask = new Uint8Array(totalBars)
    for (const g of testGroupIndices) {
      const bounds = groupBounds[g]
      if (bounds === undefined) continue
      for (let t = bounds.start; t < bounds.end; t += 1) {
        testMask[t] = 1
        excludedTrainMask[t] = 1
      }
      const purgeStart = Math.max(0, bounds.start - purgeBars)
      for (let t = purgeStart; t < bounds.start; t += 1) excludedTrainMask[t] = 1
      const embargoEnd = Math.min(totalBars, bounds.end + embargoBars)
      for (let t = bounds.end; t < embargoEnd; t += 1) excludedTrainMask[t] = 1
    }

    const isSharpes: number[] = []
    const oosSharpes: number[] = []
    for (let c = 0; c < numCandidates; c += 1) {
      const row = input.candidateReturnMatrix[c]
      if (row === undefined) continue
      const trainSlice: number[] = []
      const testSlice: number[] = []
      for (let t = 0; t < totalBars; t += 1) {
        const val = row[t]
        if (val === undefined) continue
        if (testMask[t] === 1) testSlice.push(val)
        else if (excludedTrainMask[t] === 0) trainSlice.push(val)
      }
      isSharpes.push(sampleSharpeRatio(trainSlice))
      oosSharpes.push(sampleSharpeRatio(testSlice))
    }

    let bestIdx = 0
    let bestIs = -Infinity
    for (let c = 0; c < isSharpes.length; c += 1) {
      const sr = isSharpes[c]
      if (sr !== undefined && sr > bestIs) {
        bestIs = sr
        bestIdx = c
      }
    }
    const winnerOos = oosSharpes[bestIdx] ?? 0
    oosWinnerSharpes.push(winnerOos)

    let strictlyBelow = 0
    let equalCount = 0
    for (const sr of oosSharpes) {
      if (sr < winnerOos) strictlyBelow += 1
      else if (sr === winnerOos) equalCount += 1
    }
    // Tie-aware mid-rank `(n_< + 0.5 * n_=) / N` strictly inside (0, 1); identical ties map to 0.5 (logit 0).
    const relRank = (strictlyBelow + 0.5 * equalCount) / numCandidates
    const logit = Math.log(relRank / (1 - relRank))
    logits.push(logit)
    if (logit < 0) underperformedCount += 1
  }

  const sortedLogits = [...logits].sort((a, b) => a - b)
  const sortedOos = [...oosWinnerSharpes].sort((a, b) => a - b)
  const mid = Math.floor(sortedLogits.length / 2)
  const medianLogit = sortedLogits[mid] ?? 0
  const medianOosSharpe = sortedOos[mid] ?? 0

  return Result.succeed({
    splitCount: splits.length,
    pbo: underperformedCount / splits.length,
    medianOosSharpe,
    medianLogit,
    purgeBars,
    embargoBars,
  })
}

/**
 * Deflated Sharpe Ratio (DSR) per Bailey & Lopez de Prado (2014) plus Newey-West HAC
 * autocorrelation-aware Sharpe SE using the exact Sharpe influence function
 * `phi_t = (r_t - mu)/sigma - (mu / (2 * sigma^3)) * ((r_t - mu)^2 - sigma^2)`.
 * Uses ORDINARY kurtosis `gamma_4` (not excess kurtosis) and raw `totalTrialsEvaluated`.
 */
export const computeDeflatedSharpeRatio = (input: {
  readonly returns: readonly number[]
  readonly totalTrialsEvaluated: number
  /** Cross-sectional variance of trial Sharpe ratios `V[{SR_n}]` (defaults conservatively to `1 / (T - 1)`). */
  readonly trialSharpeVariance?: number
  readonly hacMaxLag?: number
}): Result.Result<DsrDiagnostics, RecursiveDiscoveryError> => {
  const n = input.returns.length
  if (n < 10 || !Number.isSafeInteger(input.totalTrialsEvaluated) || input.totalTrialsEvaluated < 1) {
    return Result.fail(
      new RecursiveDiscoveryError({ message: 'DSR requires at least 10 observations and totalTrialsEvaluated >= 1' }),
    )
  }

  let sum = 0
  for (const r of input.returns) sum += r
  const mean = sum / n
  let m2 = 0
  let m3 = 0
  let m4 = 0
  for (const r of input.returns) {
    const d = r - mean
    const d2 = d * d
    m2 += d2
    m3 += d2 * d
    m4 += d2 * d2
  }
  const variance = m2 / (n - 1)
  if (variance <= 1e-18) {
    return Result.fail(new RecursiveDiscoveryError({ message: 'DSR undefined for zero-variance return series' }))
  }
  const sd = Math.sqrt(variance)
  const popVar = m2 / n
  const popSd = Math.sqrt(popVar)
  const skewness = m3 / n / (popSd * popSd * popSd)
  const ordinaryKurtosis = m4 / n / (popVar * popVar)
  const sr = mean / sd

  // Expected maximum null Sharpe SR_0 under raw trial count N_trials (Euler-Mascheroni gamma = 0.5772156649)
  const eulerGamma = 0.5772156649015329
  const trials = input.totalTrialsEvaluated
  const trialVar = input.trialSharpeVariance ?? 1 / (n - 1)
  const expectedMaxNullSharpe =
    trials <= 1
      ? 0
      : Math.sqrt(Math.max(0, trialVar)) *
        ((1 - eulerGamma) * normalInvCdf(1 - 1 / trials) + eulerGamma * normalInvCdf(1 - 1 / (trials * Math.E)))

  const denomVar = Math.max(1e-9, 1 - skewness * sr + ((ordinaryKurtosis - 1) / 4) * sr * sr)
  const dsrZ = ((sr - expectedMaxNullSharpe) * Math.sqrt(n - 1)) / Math.sqrt(denomVar)
  const dsrProbability = normalCdf(dsrZ)

  // Newey-West HAC variance of exact Sharpe influence function phi_t
  const phi: number[] = []
  const sigma3 = sd * sd * sd
  for (const r of input.returns) {
    const d = r - mean
    phi.push(d / sd - (mean / (2 * sigma3)) * (d * d - variance))
  }
  const maxLag = Math.min(input.hacMaxLag ?? Math.max(1, Math.floor(Math.pow(n, 1 / 3))), n - 2)
  let longRunVar = 0
  for (let t = 0; t < n; t += 1) {
    const pt = phi[t] ?? 0
    longRunVar += pt * pt
  }
  longRunVar /= n
  for (let lag = 1; lag <= maxLag; lag += 1) {
    const bartlett = 1 - lag / (maxLag + 1)
    let cov = 0
    for (let t = lag; t < n; t += 1) {
      cov += (phi[t] ?? 0) * (phi[t - lag] ?? 0)
    }
    longRunVar += 2 * bartlett * (cov / n)
  }
  const hacSharpeSe = Math.sqrt(Math.max(1e-12, longRunVar / n))
  const hacDeflatedProbability = normalCdf((sr - expectedMaxNullSharpe) / hacSharpeSe)

  return Result.succeed({
    sampleSharpe: sr,
    expectedMaxNullSharpe,
    skewness,
    ordinaryKurtosis,
    dsrProbability,
    hacSharpeSe,
    hacDeflatedProbability,
    totalTrialsEvaluated: trials,
  })
}

/**
 * Unregularized orthogonal projection onto the linear span of `incumbentSleeveReturns` via
 * Modified Gram-Schmidt under the empirical inner product `<u, v> = (1/n) sum_t u_t v_t`.
 * Avoids ridge shrinkage bias that can otherwise manufacture positive marginal alpha for an
 * exact duplicate or linear combination of incumbent sleeves.
 */
const orthogonalResidualFromIncumbentSpan = (
  candidate: readonly number[],
  incumbentRows: readonly (readonly number[])[],
): Result.Result<
  { readonly residual: readonly number[]; readonly residualSecondMoment: number },
  RecursiveDiscoveryError
> => {
  const n = candidate.length
  const basis: number[][] = []
  for (const row of incumbentRows) {
    const v = Array.from({ length: n }, (_, t) => row[t] ?? 0)
    for (let t = 0; t < n; t += 1) {
      if (!Number.isFinite(v[t])) {
        return Result.fail(new RecursiveDiscoveryError({ message: 'Incumbent sleeve returns must be finite' }))
      }
    }
    for (const u of basis) {
      let dot = 0
      for (let t = 0; t < n; t += 1) dot += (v[t] ?? 0) * (u[t] ?? 0)
      dot /= n
      for (let t = 0; t < n; t += 1) v[t] = (v[t] ?? 0) - dot * (u[t] ?? 0)
    }
    let normSq = 0
    for (let t = 0; t < n; t += 1) {
      const vt = v[t] ?? 0
      normSq += vt * vt
    }
    normSq /= n
    if (normSq > 1e-18) {
      const invNorm = 1 / Math.sqrt(normSq)
      for (let t = 0; t < n; t += 1) v[t] = (v[t] ?? 0) * invNorm
      basis.push(v)
    }
  }

  const residual = Array.from({ length: n }, (_, t) => candidate[t] ?? 0)
  for (const u of basis) {
    let dot = 0
    for (let t = 0; t < n; t += 1) dot += (residual[t] ?? 0) * (u[t] ?? 0)
    dot /= n
    for (let t = 0; t < n; t += 1) residual[t] = (residual[t] ?? 0) - dot * (u[t] ?? 0)
  }
  let residualSecondMoment = 0
  for (let t = 0; t < n; t += 1) {
    const rt = residual[t] ?? 0
    residualSecondMoment += rt * rt
  }
  residualSecondMoment /= n
  return Result.succeed({ residual, residualSecondMoment })
}

const computeSampleVariance = (values: readonly number[]): number => {
  if (values.length < 2) return 0
  let sum = 0
  for (const v of values) sum += v
  const mean = sum / values.length
  let sq = 0
  for (const v of values) {
    const d = v - mean
    sq += d * d
  }
  return sq / (values.length - 1)
}

const TRADING_DAYS_PER_YEAR = 252

const validateDailyTurnoverSeries = (
  turnover: readonly number[],
  expectedLength: number,
  label: string,
): Result.Result<void, RecursiveDiscoveryError> => {
  if (turnover.length !== expectedLength) {
    return Result.fail(
      new RecursiveDiscoveryError({
        message: `${label} length (${turnover.length}) must align with return series length (${expectedLength})`,
      }),
    )
  }
  for (let t = 0; t < turnover.length; t += 1) {
    const tau = turnover[t]
    if (tau === undefined || !Number.isFinite(tau) || tau < 0) {
      return Result.fail(
        new RecursiveDiscoveryError({
          message: `${label} must contain finite non-negative traded NAV fractions`,
        }),
      )
    }
  }
  return Result.succeed(undefined)
}

/**
 * Per-session execution cost drag as a fraction of portfolio NAV:
 * `c_t(A) = tau_t * linearSlip + impactCoeff * tau_t^(3/2) * sqrt(A / ADV)`.
 * For `tau_t = 1` (legacy full-turnover-per-bar default), this reduces identically to
 * `linearSlip + impactCoeff * sqrt(A / ADV)`.
 */
const computeBarExecutionCost = (
  linearSlip: number,
  impactCoeff: number,
  participationSqrt: number,
  turnover: number,
): number => {
  if (turnover === 0) return 0
  if (turnover === 1) return linearSlip + impactCoeff * participationSqrt
  return turnover * linearSlip + impactCoeff * turnover * Math.sqrt(turnover) * participationSqrt
}

const isValidIsoDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const validateProspectiveDates = (
  prospectiveDates: readonly string[],
  expectedLength: number,
  bornAtIso: string,
): Result.Result<void, RecursiveDiscoveryError> => {
  if (prospectiveDates.length !== expectedLength) {
    return Result.fail(
      new RecursiveDiscoveryError({
        message: `prospectiveDates length (${prospectiveDates.length}) must match prospectiveReturnDiffsMicros length (${expectedLength})`,
      }),
    )
  }
  const birthDate = bornAtIso.slice(0, 10)
  let previous = ''
  for (const sessionDate of prospectiveDates) {
    if (!isValidIsoDate(sessionDate) || sessionDate <= previous) {
      return Result.fail(
        new RecursiveDiscoveryError({
          message: 'prospectiveDates must be strictly increasing valid YYYY-MM-DD session dates',
        }),
      )
    }
    if (sessionDate <= birthDate) {
      return Result.fail(
        new RecursiveDiscoveryError({
          message: `prospectiveDate ${sessionDate} must be strictly after candidate birth date ${birthDate}`,
        }),
      )
    }
    previous = sessionDate
  }
  return Result.succeed(undefined)
}

/**
 * Full second-moment matrix marginal log-growth & capacity-ceiling evaluator:
 * - Deducts modeled per-period execution cost `c_t(A) = tau_t * linearSlip + impactCoeff * tau_t^(3/2) * sqrt(A / ADV)`
 *   (defaulting to `tau_t = 1` when `candidateDailyTurnover` is omitted) from candidate returns BEFORE evaluating
 *   geometric log-growth, marginal alpha, and orthogonality so strategies that appear positive gross (or positive
 *   arithmetic net) but compound negatively net of costs are rejected fail-closed.
 * - Uses discrete-time second-moment matrix `Q = E[X X^T] = Sigma + mu mu^T` with exact Modified Gram-Schmidt projection.
 * - Computes exact net marginal alpha `a = mu_net - c^T Q^{-1} mu`, residual second moment `v = m_net - c^T Q^{-1} c`,
 *   and unconstrained log-growth gain `Delta g* = max(a, 0)^2 / (2 v)`.
 * - Directly evaluates exact net incremental log-growth `E[log(1 + r_net) - log(1 + r_bench)]` to defeat
 *   arithmetic-positive / geometric-negative volatility drag traps (e.g. +5% / -4.5% with 20 bps cost).
 * - Models turnover-weighted square-root market impact and finite capacity ceiling `A*`.
 */
export const computeMatrixLogGrowthAndCapacity = (input: {
  readonly candidateReturns: readonly number[]
  /** Optional per-session one-way traded NAV fraction (`sum_i |w_{i,t} - w_{i,t-1}|`, >= 0). Defaults to `1.0` per bar. */
  readonly candidateDailyTurnover?: readonly number[]
  /** Incumbent sleeve return series `[sleeveIdx][barIdx]` (at least 1 sleeve). */
  readonly incumbentSleeveReturns: readonly (readonly number[])[]
  /** Incumbent composite portfolio return series `[barIdx]` (same length). */
  readonly incumbentPortfolioReturns: readonly number[]
  readonly oneWaySlippageBps: number
  readonly impactCoeffBps: number
  readonly targetAumUsd: number
  readonly referenceAdvUsd: number
  readonly ridgeShrinkage?: number
}): Result.Result<MatrixLogGrowthDiagnostics, RecursiveDiscoveryError> => {
  const n = input.candidateReturns.length
  const k = input.incumbentSleeveReturns.length
  if (n < 10 || k < 1 || input.incumbentPortfolioReturns.length !== n) {
    return Result.fail(
      new RecursiveDiscoveryError({
        message: 'Matrix log-growth requires >= 10 aligned observations and >= 1 incumbent sleeve',
      }),
    )
  }
  if (input.incumbentSleeveReturns.some((row) => row.length !== n)) {
    return Result.fail(
      new RecursiveDiscoveryError({ message: 'Incumbent sleeve return rows must align with candidate' }),
    )
  }
  if (input.candidateDailyTurnover !== undefined) {
    const turnoverCheck = validateDailyTurnoverSeries(input.candidateDailyTurnover, n, 'candidateDailyTurnover')
    if (Result.isFailure(turnoverCheck)) return Result.fail(turnoverCheck.failure)
  }
  if (
    !Number.isFinite(input.oneWaySlippageBps) ||
    input.oneWaySlippageBps < 0 ||
    !Number.isFinite(input.impactCoeffBps) ||
    input.impactCoeffBps < 0 ||
    !Number.isFinite(input.targetAumUsd) ||
    input.targetAumUsd < 0 ||
    !Number.isFinite(input.referenceAdvUsd) ||
    input.referenceAdvUsd <= 0
  ) {
    return Result.fail(
      new RecursiveDiscoveryError({
        message: 'Capacity and cost inputs require non-negative slippage/impact/AUM and positive referenceAdvUsd',
      }),
    )
  }

  // Per-session modeled cost at targetAumUsd: c_t(A) = tau_t * linearSlip + impactCoeff * tau_t^(3/2) * sqrt(A / ADV)
  const linearSlip = input.oneWaySlippageBps / 10_000
  const impactCoeff = input.impactCoeffBps / 10_000
  const participationSqrt = Math.sqrt(Math.max(0, input.targetAumUsd / input.referenceAdvUsd))
  const turnoverWeightedCosts = input.candidateDailyTurnover !== undefined

  // Exact NET incremental log-growth vs incumbent portfolio (defeats gross/arithmetic-positive, net-geometric-negative traps!)
  const netCandidateReturns: number[] = []
  let incLogSum = 0
  let incArithSum = 0
  let grossCandMean = 0
  let candNetMean = 0
  let candNetM2 = 0
  let portMean = 0
  let turnoverSum = 0
  let turnoverThreeHalvesSum = 0
  let modeledCostSum = 0
  for (let t = 0; t < n; t += 1) {
    const rGross = input.candidateReturns[t] ?? 0
    const rP = input.incumbentPortfolioReturns[t] ?? 0
    if (!Number.isFinite(rGross) || !Number.isFinite(rP) || rGross <= -0.99 || rP <= -0.99) {
      return Result.fail(
        new RecursiveDiscoveryError({ message: 'Return series contains non-finite or total-ruin bar (<= -99%)' }),
      )
    }
    const tau = input.candidateDailyTurnover !== undefined ? (input.candidateDailyTurnover[t] ?? 0) : 1
    const barCost = computeBarExecutionCost(linearSlip, impactCoeff, participationSqrt, tau)
    const rNet = rGross - barCost
    if (!Number.isFinite(rNet) || rNet <= -0.99) {
      return Result.fail(
        new RecursiveDiscoveryError({
          message: `Net return bar after modeled costs (${rNet.toFixed(6)}) breaches total-ruin margin (<= -99%)`,
        }),
      )
    }
    netCandidateReturns.push(rNet)
    incLogSum += Math.log1p(rNet) - Math.log1p(rP)
    incArithSum += rNet - rP
    grossCandMean += rGross
    candNetMean += rNet
    candNetM2 += rNet * rNet
    portMean += rP
    turnoverSum += tau
    turnoverThreeHalvesSum += tau === 1 ? 1 : tau * Math.sqrt(tau)
    modeledCostSum += barCost
  }
  const incrementalLogGrowthMean = incLogSum / n
  const incrementalArithmeticMean = incArithSum / n
  grossCandMean /= n
  candNetMean /= n
  candNetM2 /= n
  portMean /= n
  const meanDailyTurnover = turnoverSum / n
  const meanTurnoverThreeHalves = turnoverThreeHalvesSum / n
  const meanModeledPeriodCostBps = (modeledCostSum / n) * 10_000

  // Exact unregularized projection onto the incumbent span via Modified Gram-Schmidt:
  // y_perp = (I - P_X) y_net gives exact marginal alpha E[y_perp] and residual second moment E[y_perp^2]
  // with zero ridge bias (any linear combination of incumbent sleeves yields y_perp = 0 -> zero novelty).
  const projectionResult = orthogonalResidualFromIncumbentSpan(netCandidateReturns, input.incumbentSleeveReturns)
  if (Result.isFailure(projectionResult)) return Result.fail(projectionResult.failure)
  const { residual: yPerp, residualSecondMoment: exactResidualM2 } = projectionResult.success

  const spanRedundant = exactResidualM2 <= 1e-12 * Math.max(1e-12, candNetM2)
  let exactMarginalAlpha = 0
  if (!spanRedundant) {
    for (let t = 0; t < n; t += 1) exactMarginalAlpha += yPerp[t] ?? 0
    exactMarginalAlpha /= n
  }
  const marginalAlpha = spanRedundant ? 0 : exactMarginalAlpha
  const residualSecondMoment = Math.max(1e-12, exactResidualM2)
  const matrixDeltaLogGrowth =
    !spanRedundant && marginalAlpha > 0 ? (marginalAlpha * marginalAlpha) / (2 * residualSecondMoment) : 0

  // Cross-check scalar orthogonality using exact integer Lean-conformant kernel helper on NET candidate returns
  let varC = 0
  let varP = 0
  let covCP = 0
  for (let t = 0; t < n; t += 1) {
    const dc = (netCandidateReturns[t] ?? 0) - candNetMean
    const dp = (input.incumbentPortfolioReturns[t] ?? 0) - portMean
    varC += dc * dc
    varP += dp * dp
    covCP += dc * dp
  }
  const sdC = Math.sqrt(Math.max(1e-18, varC / (n - 1)))
  const sdP = Math.sqrt(Math.max(1e-18, varP / (n - 1)))
  const corr = Math.max(-1, Math.min(1, covCP / (n - 1) / (sdC * sdP)))
  const scalarOrthogonalityPassed =
    !spanRedundant &&
    hasPositiveMarginalLogGrowth({
      scale: COMPOUNDING_SCALE,
      newMeanMicros: BigInt(Math.round(candNetMean * Number(COMPOUNDING_SCALE))),
      newVolMicros: BigInt(Math.max(1, Math.round(sdC * Number(COMPOUNDING_SCALE)))),
      portfolioMeanMicros: BigInt(Math.round(portMean * Number(COMPOUNDING_SCALE))),
      portfolioVolMicros: BigInt(Math.max(1, Math.round(sdP * Number(COMPOUNDING_SCALE)))),
      corrMicros: BigInt(Math.round(corr * Number(COMPOUNDING_SCALE))),
    })

  // Capacity impact model: net(A) = (grossCandMean - mean(tau) * linearSlip) - mean(tau^(3/2)) * impactCoeff * sqrt(A / ADV)
  const grossAfterLinear = grossCandMean - meanDailyTurnover * linearSlip
  const effectiveImpactCoeff = meanTurnoverThreeHalves * impactCoeff
  const netExpectedReturnAtTargetAum = grossAfterLinear - effectiveImpactCoeff * participationSqrt
  // Also cross-check via Lean-conformant integer capacity drag
  const leanNetMicros = capacityAdjustedNetReturnMicros(
    COMPOUNDING_SCALE,
    BigInt(Math.round(grossAfterLinear * Number(COMPOUNDING_SCALE))),
    BigInt(Math.round(effectiveImpactCoeff * Number(COMPOUNDING_SCALE))),
    BigInt(Math.round(participationSqrt * Number(COMPOUNDING_SCALE))),
  )
  const conservativeNetReturn = Math.min(
    netExpectedReturnAtTargetAum,
    Number(leanNetMicros) / Number(COMPOUNDING_SCALE),
  )
  const estimatedCapacityCeilingUsd =
    grossAfterLinear <= 0 || effectiveImpactCoeff <= 0
      ? 0
      : input.referenceAdvUsd * Math.pow(grossAfterLinear / effectiveImpactCoeff, 2)

  return Result.succeed({
    incrementalLogGrowthMean,
    incrementalArithmeticMean,
    marginalAlpha,
    residualSecondMoment,
    matrixDeltaLogGrowth,
    scalarOrthogonalityPassed,
    netExpectedReturnAtTargetAum: conservativeNetReturn,
    estimatedCapacityCeilingUsd,
    turnoverWeightedCosts,
    meanDailyTurnover,
    annualizedTurnover: meanDailyTurnover * TRADING_DAYS_PER_YEAR,
    meanModeledPeriodCostBps,
  })
}

/**
 * Full 5-gate programmatic recursive discovery evaluation for a frozen candidate manifest:
 * 1. CPCV + PBO anti-overfitting research diagnostic (requiring `pbo <= maxPbo` AND `medianOosSharpe > 0`).
 * 2. DSR + Newey-West HAC autocorrelation-aware Sharpe diagnostic (using raw trial count + ordinary kurtosis).
 * 3. Full-matrix marginal log-growth + exact geometric log-growth trap guard.
 * 4. Capacity & square-root market-impact ceiling check at `targetAumUsd`.
 * 5. Prospective post-birth betting-mixture e-process + Page-CUSUM decay + cohort Wang–Ramdas e-BH.
 *
 * Strictly advisory evidence: `grantsLiveCapitalAuthority` is ALWAYS `false`.
 */
export const evaluateRecursiveCandidate = (input: {
  readonly manifest: CandidateBirthManifest
  /** Immutable pre-registered cohort roster enforcing fixed e-BH denominator `m` across every evaluation. */
  readonly registeredCohort: RegisteredCohort
  /** Single-assignment pre-registration registry binding `cohortId -> cohortDigest` before `manifest.bornAt`. */
  readonly cohortRegistry: CohortRegistry
  readonly candidateReturns: readonly number[]
  /** Optional per-session one-way traded NAV fraction aligned with `candidateReturns` (>= 0). Requires `familyDailyTurnoverMatrix`. */
  readonly candidateDailyTurnover?: readonly number[]
  readonly familyReturnMatrix: readonly (readonly number[])[]
  /** Optional per-arm per-session one-way traded NAV fractions aligned with `familyReturnMatrix` (>= 0). Requires `candidateDailyTurnover`. */
  readonly familyDailyTurnoverMatrix?: readonly (readonly number[])[]
  readonly incumbentSleeveReturns: readonly (readonly number[])[]
  readonly incumbentPortfolioReturns: readonly number[]
  readonly totalTrialsEvaluated: number
  readonly cpcvDesign?: {
    readonly testGroups: number
    readonly purgeBars: number
    readonly embargoBars: number
  }
  /**
   * Optional cross-trial Sharpe variance across all evaluated parameterizations.
   * When omitted, derived conservatively as `max(1 / T, Var(net family Sharpes))`.
   */
  readonly trialSharpeVariance?: number
  /** Optional strictly increasing YYYY-MM-DD session dates for `prospectiveReturnDiffsMicros` (strictly after `manifest.bornAt`). */
  readonly prospectiveDates?: readonly string[]
  /** Prospective post-birth excess log-returns in micro-units (strictly AFTER `manifest.bornAt`). */
  readonly prospectiveReturnDiffsMicros?: readonly bigint[]
  /**
   * Optional simultaneous prospective post-birth series for peer cohort members, keyed by strategyId.
   * When supplied, runs exact fixed-cohort simultaneous sequential e-BH (`runCohortSequentialEBh`)
   * freezing each member only at its first actual e-BH selection time `tau_i`.
   */
  readonly cohortPeerProspectiveSeries?: Readonly<Record<string, readonly bigint[]>>
  /**
   * Peer stopped normalized e-values in the same immutable registered cohort when peer trajectories
   * were audited externally. Missing registered members retain conservative zero-wealth denominator slots.
   */
  readonly cohortPeerSelectorEValues?: readonly {
    readonly strategyId: string
    readonly selectorEValue: SelectorEValue
  }[]
  readonly thresholds?: RecursiveGateThresholds
}): Result.Result<RecursiveCandidateEvaluation, RecursiveDiscoveryError> =>
  Result.gen(function* () {
    const thresholds = input.thresholds ?? defaultRecursiveGateThresholds
    const cohort = yield* validateRegisteredCohort(input.registeredCohort).pipe(
      Result.mapError((error) => new RecursiveDiscoveryError({ message: error.message })),
    )
    if (cohort.cohortId !== input.manifest.cohortId) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({
          message: `Registered cohort ${cohort.cohortId} does not match manifest cohort ${input.manifest.cohortId}`,
        }),
      )
    }
    const cohortMemberSet = new Set(cohort.memberIds)
    const retrospectiveOnly = input.manifest.evaluationMode === 'retrospective-only'
    if (!retrospectiveOnly && !cohortMemberSet.has(input.manifest.candidateId)) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({
          message: `Candidate ${input.manifest.candidateId} is not registered in cohort ${cohort.cohortId}`,
        }),
      )
    }
    if (
      cohort.alphaNumerator !== input.manifest.cohortAlphaNumerator ||
      cohort.alphaDenominator !== input.manifest.cohortAlphaDenominator
    ) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({
          message: `Registered cohort alpha ${cohort.alphaNumerator}/${cohort.alphaDenominator} does not match manifest alpha ${input.manifest.cohortAlphaNumerator}/${input.manifest.cohortAlphaDenominator}`,
        }),
      )
    }
    const committedCohort = yield* input.cohortRegistry
      .verifyCommitted(cohort, input.manifest.cohortDigest, input.manifest.bornAt)
      .pipe(Result.mapError((error) => new RecursiveDiscoveryError({ message: error.message })))
    if (
      retrospectiveOnly &&
      (input.prospectiveDates !== undefined ||
        input.prospectiveReturnDiffsMicros !== undefined ||
        input.cohortPeerProspectiveSeries !== undefined ||
        input.cohortPeerSelectorEValues !== undefined)
    ) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({ message: 'Retrospective-only inputs cannot use prospective evidence' }),
      )
    }
    if ((input.candidateDailyTurnover === undefined) !== (input.familyDailyTurnoverMatrix === undefined)) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({
          message: 'candidateDailyTurnover and familyDailyTurnoverMatrix must be provided together',
        }),
      )
    }
    if (input.familyDailyTurnoverMatrix !== undefined) {
      if (input.familyDailyTurnoverMatrix.length !== input.familyReturnMatrix.length) {
        return yield* Result.fail(
          new RecursiveDiscoveryError({
            message: 'familyDailyTurnoverMatrix row count must match familyReturnMatrix row count',
          }),
        )
      }
      for (let i = 0; i < input.familyDailyTurnoverMatrix.length; i += 1) {
        const rowTurnover = input.familyDailyTurnoverMatrix[i]
        const rowReturns = input.familyReturnMatrix[i]
        if (rowTurnover === undefined || rowReturns === undefined) {
          return yield* Result.fail(new RecursiveDiscoveryError({ message: 'Missing family turnover or return row' }))
        }
        yield* validateDailyTurnoverSeries(rowTurnover, rowReturns.length, `familyDailyTurnoverMatrix[${i}]`)
      }
    }
    if (input.prospectiveDates !== undefined) {
      if (input.prospectiveReturnDiffsMicros === undefined || input.prospectiveReturnDiffsMicros.length === 0) {
        return yield* Result.fail(
          new RecursiveDiscoveryError({
            message: 'prospectiveDates requires non-empty prospectiveReturnDiffsMicros',
          }),
        )
      }
      yield* validateProspectiveDates(
        input.prospectiveDates,
        input.prospectiveReturnDiffsMicros.length,
        input.manifest.bornAt,
      )
    }
    if (input.cohortPeerProspectiveSeries !== undefined && input.cohortPeerSelectorEValues !== undefined) {
      return yield* Result.fail(
        new RecursiveDiscoveryError({
          message: 'Specify either cohortPeerProspectiveSeries or cohortPeerSelectorEValues, not both',
        }),
      )
    }

    const peerById = new Map<string, SelectorEValue>()
    for (const peer of input.cohortPeerSelectorEValues ?? []) {
      if (peer.strategyId === input.manifest.candidateId) {
        return yield* Result.fail(
          new RecursiveDiscoveryError({
            message: `Candidate ${input.manifest.candidateId} cannot also appear in cohortPeerSelectorEValues`,
          }),
        )
      }
      if (!cohortMemberSet.has(peer.strategyId)) {
        return yield* Result.fail(
          new RecursiveDiscoveryError({
            message: `Unregistered peer ${peer.strategyId} supplied for cohort ${cohort.cohortId}`,
          }),
        )
      }
      if (peerById.has(peer.strategyId)) {
        return yield* Result.fail(
          new RecursiveDiscoveryError({
            message: `Duplicate peer ${peer.strategyId} supplied for cohort ${cohort.cohortId}`,
          }),
        )
      }
      peerById.set(peer.strategyId, peer.selectorEValue)
    }
    if (input.cohortPeerProspectiveSeries !== undefined) {
      for (const peerId of Object.keys(input.cohortPeerProspectiveSeries)) {
        if (peerId === input.manifest.candidateId || !cohortMemberSet.has(peerId)) {
          return yield* Result.fail(
            new RecursiveDiscoveryError({
              message: `Invalid peer series key ${peerId} for cohort ${cohort.cohortId}`,
            }),
          )
        }
      }
    }

    const manifestHash = yield* hashCandidateBirthManifest(input.manifest)
    const logGrowth = yield* computeMatrixLogGrowthAndCapacity({
      candidateReturns: input.candidateReturns,
      ...(input.candidateDailyTurnover === undefined ? {} : { candidateDailyTurnover: input.candidateDailyTurnover }),
      incumbentSleeveReturns: input.incumbentSleeveReturns,
      incumbentPortfolioReturns: input.incumbentPortfolioReturns,
      oneWaySlippageBps: input.manifest.oneWaySlippageBps,
      impactCoeffBps: input.manifest.impactCoeffBps,
      targetAumUsd: input.manifest.targetAumUsd,
      referenceAdvUsd: input.manifest.referenceAdvUsd,
    })

    // Consistently apply modeled per-session execution cost BEFORE evaluating CPCV/PBO and DSR/HAC Sharpe gates
    const linearSlip = input.manifest.oneWaySlippageBps / 10_000
    const impactCoeff = input.manifest.impactCoeffBps / 10_000
    const participationSqrt = Math.sqrt(Math.max(0, input.manifest.targetAumUsd / input.manifest.referenceAdvUsd))
    const netCandidateReturns = input.candidateReturns.map((r, t) => {
      const tau = input.candidateDailyTurnover !== undefined ? (input.candidateDailyTurnover[t] ?? 0) : 1
      return r - computeBarExecutionCost(linearSlip, impactCoeff, participationSqrt, tau)
    })
    const netFamilyReturnMatrix = input.familyReturnMatrix.map((row, armIdx) => {
      const armTurnover = input.familyDailyTurnoverMatrix?.[armIdx]
      return row.map((r, t) => {
        const tau = armTurnover !== undefined ? (armTurnover[t] ?? 0) : 1
        return r - computeBarExecutionCost(linearSlip, impactCoeff, participationSqrt, tau)
      })
    })
    const cpcvPbo = yield* computeCpcvPbo({ candidateReturnMatrix: netFamilyReturnMatrix, ...input.cpcvDesign })

    // Derive cross-trial Sharpe variance from the evaluated net family when not explicitly supplied
    const empiricalFamilySharpeVar = computeSampleVariance(netFamilyReturnMatrix.map(sampleSharpeRatio))
    const effectiveTrialSharpeVariance =
      input.trialSharpeVariance ?? Math.max(1 / Math.max(1, netCandidateReturns.length), empiricalFamilySharpeVar)
    const dsr = yield* computeDeflatedSharpeRatio({
      returns: netCandidateReturns,
      totalTrialsEvaluated: input.totalTrialsEvaluated,
      trialSharpeVariance: effectiveTrialSharpeVariance,
    })

    const rejectionReasons: string[] = []
    const cpcvPboPassed = !(cpcvPbo.pbo > thresholds.maxPbo || cpcvPbo.medianOosSharpe < thresholds.minMedianOosSharpe)
    if (!cpcvPboPassed) {
      rejectionReasons.push(
        `CPCV/PBO failed (pbo=${cpcvPbo.pbo.toFixed(3)}, medianOosSharpe=${cpcvPbo.medianOosSharpe.toFixed(4)})`,
      )
    }
    const dsrPassed = !(
      dsr.dsrProbability < thresholds.minDsrProbability || dsr.hacDeflatedProbability < thresholds.minHacDsrProbability
    )
    if (!dsrPassed) {
      rejectionReasons.push(
        `DSR/HAC failed (dsr=${dsr.dsrProbability.toFixed(3)}, hacDsr=${dsr.hacDeflatedProbability.toFixed(3)}, trials=${dsr.totalTrialsEvaluated})`,
      )
    }

    const overfitRejected = !cpcvPboPassed || !dsrPassed

    const incrementalLogGrowthPassed = logGrowth.incrementalLogGrowthMean >= thresholds.minIncrementalLogGrowth
    const negativeLogGrowthRejected = !incrementalLogGrowthPassed
    if (negativeLogGrowthRejected) {
      rejectionReasons.push(
        `Incremental log-growth below hurdle (${logGrowth.incrementalLogGrowthMean.toFixed(6)} < ${thresholds.minIncrementalLogGrowth})`,
      )
    }

    const marginalOrthogonalityPassed =
      logGrowth.matrixDeltaLogGrowth >= thresholds.minMatrixDeltaLogGrowth && logGrowth.scalarOrthogonalityPassed
    const redundantRejected = !marginalOrthogonalityPassed
    if (redundantRejected) {
      rejectionReasons.push(
        `Insufficient marginal portfolio log-growth (deltaG=${logGrowth.matrixDeltaLogGrowth.toExponential(2)}, ortho=${String(logGrowth.scalarOrthogonalityPassed)})`,
      )
    }

    const capacityPassed =
      logGrowth.netExpectedReturnAtTargetAum > 0 && input.manifest.targetAumUsd < logGrowth.estimatedCapacityCeilingUsd
    const capacityRejected = !capacityPassed
    if (capacityRejected) {
      rejectionReasons.push(
        `Capacity exhausted at targetAumUsd=${input.manifest.targetAumUsd} (ceiling=${Math.round(logGrowth.estimatedCapacityCeilingUsd)})`,
      )
    }

    let prospectiveSelectorEValue: SelectorEValue | null = null
    let prospectivePromoted = false
    let prospectiveDecayed = false

    const prospectiveSeries = input.prospectiveReturnDiffsMicros
    if (prospectiveSeries !== undefined && prospectiveSeries.length > 0) {
      if (input.cohortPeerProspectiveSeries !== undefined) {
        const cohortOutcome = yield* runCohortSequentialEBh({
          cohort,
          config: thresholds.eProcessConfig,
          memberSeriesByStrategyId: {
            ...input.cohortPeerProspectiveSeries,
            [input.manifest.candidateId]: prospectiveSeries,
          },
        }).pipe(Result.mapError((error) => new RecursiveDiscoveryError({ message: error.message })))
        const memberOutcome = cohortOutcome.members.find((m) => m.strategyId === input.manifest.candidateId)
        if (memberOutcome === undefined) {
          return yield* Result.fail(
            new RecursiveDiscoveryError({
              message: `Registered candidate ${input.manifest.candidateId} missing from sequential cohort outcome`,
            }),
          )
        }
        prospectiveSelectorEValue = memberOutcome.selectorEValue
        prospectiveDecayed = memberOutcome.decayed
        prospectivePromoted = !prospectiveDecayed && memberOutcome.qualified
      } else {
        // Decoupled single-candidate stopping: freeze only at full registered-cohort singleton threshold
        // ceil(m * alphaDenominator / alphaNumerator) so sparse cohorts never freeze early at 1/alpha
        // and the stopping time never peeks at peer outcomes.
        const cohortSize = BigInt(cohort.memberIds.length)
        const alphaNum = BigInt(cohort.alphaNumerator)
        const alphaDenom = BigInt(cohort.alphaDenominator)
        const cohortSingletonMultiplier = (cohortSize * alphaDenom + alphaNum - 1n) / alphaNum
        const basePromoMultiplier = BigInt(thresholds.eProcessConfig.promotionMultiplier)
        const effectivePromoMultiplier =
          cohortSingletonMultiplier > basePromoMultiplier ? cohortSingletonMultiplier : basePromoMultiplier
        const cohortEConfig: SequentialEProcessConfig = {
          ...thresholds.eProcessConfig,
          promotionMultiplier: effectivePromoMultiplier.toString(),
        }
        const mixed = yield* evaluateBettingMixtureSeries(cohortEConfig, prospectiveSeries).pipe(
          Result.mapError((error) => new RecursiveDiscoveryError({ message: error.message })),
        )
        prospectiveSelectorEValue = mixed.mixtureSelectorEValue
        prospectiveDecayed = mixed.adaptiveOutcome.decayed
        if (!prospectiveDecayed) {
          const zeroPeerWitness = unsafeBrandStoppedEValue(0n, E_PROCESS_INITIAL_WEALTH)
          const fullCohortCandidates = cohort.memberIds.map((memberId) => {
            if (memberId === input.manifest.candidateId) {
              return { strategyId: memberId, selectorEValue: mixed.mixtureSelectorEValue }
            }
            return { strategyId: memberId, selectorEValue: peerById.get(memberId) ?? zeroPeerWitness }
          })
          const ebh = yield* selectEBhStrategies(fullCohortCandidates, alphaDenom, alphaNum).pipe(
            Result.mapError((error) => new RecursiveDiscoveryError({ message: error.message })),
          )
          prospectivePromoted = ebh.selectedIds.includes(input.manifest.candidateId)
        }
      }
    }

    let verdict: RecursiveDiscoveryVerdict
    if (prospectiveDecayed) {
      verdict = RecursiveDiscoveryVerdict.DemoteDecay
    } else if (capacityRejected) {
      verdict = RecursiveDiscoveryVerdict.RejectCapacity
    } else if (negativeLogGrowthRejected) {
      verdict = RecursiveDiscoveryVerdict.RejectNegativeLogGrowth
    } else if (overfitRejected) {
      verdict = RecursiveDiscoveryVerdict.RejectOverfit
    } else if (redundantRejected) {
      verdict = RecursiveDiscoveryVerdict.RejectRedundant
    } else if (retrospectiveOnly) {
      verdict = RecursiveDiscoveryVerdict.DevDiagnosticOnly
    } else if (prospectiveSeries === undefined || prospectiveSeries.length === 0) {
      verdict = RecursiveDiscoveryVerdict.PromoteToAuthorizedMicro
    } else if (prospectivePromoted) {
      verdict = RecursiveDiscoveryVerdict.QualifiedForAuthorityReview
    } else {
      verdict = RecursiveDiscoveryVerdict.HoldPaperShadow
    }

    return {
      candidateId: input.manifest.candidateId,
      manifestHash,
      cohortId: input.manifest.cohortId,
      cohortDigest: committedCohort.cohortDigest,
      generation: input.manifest.generation,
      verdict,
      grantsLiveCapitalAuthority: false,
      ...(retrospectiveOnly ? { retrospectiveOnly: true } : {}),
      gates: {
        cpcvPboPassed,
        dsrPassed,
        incrementalLogGrowthPassed,
        marginalOrthogonalityPassed,
        capacityPassed,
        prospectiveEvaluated: prospectiveSeries !== undefined && prospectiveSeries.length > 0,
        prospectivePromoted,
        prospectiveDecayed,
      },
      cpcvPbo,
      dsr,
      logGrowth,
      prospectiveSelectorEValue,
      prospectivePromoted,
      prospectiveDecayed,
      rejectionReasons,
    }
  })
