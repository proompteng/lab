import { Result, Schema } from 'effect'

import { PositiveMicrosSchema, SignedMicrosSchema, StrictNonEmptyStringSchema, UnsignedMicrosSchema } from '../schemas'
import { SystemAssessmentError } from './economics'

export const E_PROCESS_SCALE = 1_000_000n
export const E_PROCESS_INITIAL_WEALTH = 1_000_000_000n

declare const SelectorEValueBrand: unique symbol

/**
 * Opaque branded valid e-value (`E_0[E] <= 1`) safe to submit to Wang–Ramdas e-BH.
 * Constructed strictly from a globally stopped e-process (`E_i(t ∧ τ_i)`), a convex mixture of
 * valid e-values, or an explicitly adjusted peak (`floor(sqrt(W0 * peak) / 2)`), NEVER raw `peakWealth`.
 */
export type SelectorEValue = string & { readonly [SelectorEValueBrand]: 'SelectorEValue' }

export const SequentialBetStepSchema = Schema.Struct({
  betMicros: UnsignedMicrosSchema,
  decayBetMicros: UnsignedMicrosSchema,
  diffMicros: SignedMicrosSchema,
  decayDiffMicros: SignedMicrosSchema,
})
export type SequentialBetStep = typeof SequentialBetStepSchema.Type

export const SequentialEProcessConfigSchema = Schema.Struct({
  scale: PositiveMicrosSchema,
  initialWealth: PositiveMicrosSchema,
  promotionMultiplier: PositiveMicrosSchema,
  decayMultiplier: PositiveMicrosSchema,
  returnBoundMicros: PositiveMicrosSchema,
})
export type SequentialEProcessConfig = typeof SequentialEProcessConfigSchema.Type

export const SequentialEvidenceStatus = {
  Promoted: 'PROMOTED',
  Continue: 'CONTINUE',
  Decayed: 'DECAYED',
} as const
export type SequentialEvidenceStatus = (typeof SequentialEvidenceStatus)[keyof typeof SequentialEvidenceStatus]

export interface SequentialEProcessOutcome {
  /** Current wealth `E_t * W0` (valid e-value at deterministic horizon `t`). */
  readonly wealth: string
  /** Diagnostic running maximum `max_{s<=t} E_s * W0` (NOT valid as raw e-BH input). */
  readonly diagnosticPeakWealth: string
  /** Globally stopped witness `E_i(t ∧ τ_i) * W0` frozen at first qualification — valid for e-BH. */
  readonly selectorEValue: SelectorEValue
  /** Conservative Ramdas–Wang `q = 1/2` peak-adjusted e-value `floor(sqrt(W0 * peak) / 2)`. */
  readonly adjustedPeakEValue: SelectorEValue
  /** Current Page-CUSUM decay e-detector wealth (ARL guarantee `E_inf[tau_h] >= h`, not lifetime Type-I). */
  readonly decayWealth: string
  readonly peakDecayWealth: string
  readonly steps: number
  readonly promoted: boolean
  readonly decayed: boolean
  readonly status: SequentialEvidenceStatus
  readonly auditSteps: readonly SequentialBetStep[]
}

export interface AdaptiveBettingOptions {
  /** Prior second-moment regularizer in micro-return^2 (1 pseudo-observation, default: (1% std)^2 = 100_000_000n). */
  readonly variancePriorMicros2?: bigint
  /** Base conservative decay-detector sensitivity in micro-bet units (default: 4_000_000n = 4.0). */
  readonly baseDecayBetMicros?: bigint
  /** Maximum fraction of the theoretical 1/M ruin boundary allowed per bet (default: 750_000n = 75%). */
  readonly maxSafetyFractionMicros?: bigint
  /** Rolling lookback window for predictable decay bet estimation so old profits never blind decay detection. */
  readonly decayLookbackWindow?: number
}

export interface DirectedReturnDifference {
  /** Conservative lower bound `floor(r_cand) - ceil(r_bench)` for promotion testing `H0: E[d] <= 0`. */
  readonly promotionDiffMicros: bigint
  /** Conservative upper bound `ceil(r_cand) - floor(r_bench)` for decay testing `-d` under `H0_live: E[d] >= 0`. */
  readonly decayDiffMicros: bigint
}

export interface EBhCandidate {
  readonly strategyId: string
  readonly selectorEValue: SelectorEValue
}

export interface EBhSelectionOutcome {
  readonly selectedCount: number
  readonly selectedIds: readonly string[]
  readonly rejectedIds: readonly string[]
  readonly alphaNumerator: string
  readonly alphaDenominator: string
  readonly totalCandidates: number
}

export const defaultSequentialEProcessConfig: SequentialEProcessConfig = {
  scale: E_PROCESS_SCALE.toString(),
  initialWealth: E_PROCESS_INITIAL_WEALTH.toString(),
  promotionMultiplier: '20',
  decayMultiplier: '20',
  returnBoundMicros: '50000',
}

/** Exact integer floor division `floor(a / b)` (toward `-infinity`), matching `Bayn.floorDiv`. */
export const floorDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) throw new Error('floorDiv requires a strictly positive denominator')
  const quotient = numerator / denominator
  return numerator % denominator < 0n ? quotient - 1n : quotient
}

/** Exact integer ceiling division `ceil(a / b)` (toward `+infinity`), matching `Bayn.ceilDiv`. */
export const ceilDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) throw new Error('ceilDiv requires a strictly positive denominator')
  return -floorDiv(-numerator, denominator)
}

/** Exact floor integer square root `floor(sqrt(n))` for nonnegative `bigint`, matching `Nat.sqrt`. */
export const integerSqrtFloor = (value: bigint): bigint => {
  if (value < 0n) throw new Error('integerSqrtFloor requires a non-negative integer')
  if (value < 2n) return value
  let x = value
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + value / x) / 2n
  }
  return x
}

/**
 * Conservative Ramdas–Wang `q = 1/2` adjuster turning a diagnostic peak wealth into a valid e-value:
 * `floor(sqrt(initialWealth * peakWealth) / 2)`. Matches `Bayn.adjustPeakToValidEValue`.
 */
export const adjustPeakToValidEValue = (initialWealth: bigint, peakWealth: bigint): SelectorEValue => {
  if (initialWealth <= 0n || peakWealth <= 0n) return '0' as SelectorEValue
  return (integerSqrtFloor(initialWealth * peakWealth) / 2n).toString() as SelectorEValue
}

/**
 * Constructs a valid `SelectorEValue` from an explicit convex mixture of valid `SelectorEValue`s
 * (`sum(weights) <= scale`), justified by `Bayn.e_value_convex_mixture_valid`.
 */
export const combineValidEValues = (
  components: readonly { readonly weightMicros: bigint; readonly selectorEValue: SelectorEValue }[],
  scale: bigint = E_PROCESS_SCALE,
): Result.Result<SelectorEValue, SystemAssessmentError> => {
  if (scale <= 0n) return Result.fail(new SystemAssessmentError({ message: 'Mixture scale must be positive' }))
  let weightSum = 0n
  let weightedSum = 0n
  for (const component of components) {
    if (component.weightMicros < 0n) {
      return Result.fail(new SystemAssessmentError({ message: 'E-value mixture weights must be non-negative' }))
    }
    weightSum += component.weightMicros
    weightedSum += component.weightMicros * BigInt(component.selectorEValue)
  }
  if (weightSum > scale) {
    return Result.fail(new SystemAssessmentError({ message: 'E-value mixture weights must sum to at most scale' }))
  }
  return Result.succeed((weightedSum / scale).toString() as SelectorEValue)
}

/** Exact integer numerator `scale^2 + lam * diff` matching `Bayn.bettingMultiplierNumerator`. */
export const bettingMultiplierNumerator = (scale: bigint, lam: bigint, diff: bigint): bigint =>
  scale * scale + lam * diff

/**
 * Conservative floored betting wealth transition `floor(wealth * (scale^2 + lam * diff) / scale^2)`.
 * Matches `Bayn.stepEValue` bit-for-bit; truncation never overstates the real supermartingale value.
 */
export const stepEValue = (scale: bigint, wealth: bigint, lam: bigint, diff: bigint): bigint => {
  if (scale <= 0n || wealth <= 0n || lam < 0n) return 0n
  const denom = scale * scale
  const numer = bettingMultiplierNumerator(scale, lam, diff)
  if (numer <= 0n) return 0n
  return (wealth * numer) / denom
}

/**
 * Conservatively directed return differences for promotion (`floor(r_cand) - ceil(r_bench)`) and
 * decay (`ceil(r_cand) - floor(r_bench)`), preventing JS truncation-toward-zero bias under the null.
 * Matches `Bayn.directedPromotionDiffMicros` and `Bayn.directedDecayDiffMicros` bit-for-bit.
 */
export const directedReturnDifferencesMicros = (
  candidatePnlMicros: bigint,
  candidateEquityMicros: bigint,
  benchmarkPnlMicros: bigint,
  benchmarkEquityMicros: bigint,
  scale: bigint = E_PROCESS_SCALE,
): Result.Result<DirectedReturnDifference, SystemAssessmentError> => {
  if (candidateEquityMicros <= 0n || benchmarkEquityMicros <= 0n || scale <= 0n) {
    return Result.fail(
      new SystemAssessmentError({
        message: 'Return normalization requires strictly positive candidate equity, benchmark equity, and scale',
      }),
    )
  }
  const promotionDiffMicros =
    floorDiv(candidatePnlMicros * scale, candidateEquityMicros) -
    ceilDiv(benchmarkPnlMicros * scale, benchmarkEquityMicros)
  const decayDiffMicros =
    ceilDiv(candidatePnlMicros * scale, candidateEquityMicros) -
    floorDiv(benchmarkPnlMicros * scale, benchmarkEquityMicros)
  return Result.succeed({ promotionDiffMicros, decayDiffMicros })
}

/** Maximum safe bet `floor((safetyFraction * scale) / returnBound)` ensuring `1 + lam * d > 0` for `|d| <= M`. */
export const maxSafeBetMicros = (
  scale: bigint,
  returnBoundMicros: bigint,
  safetyFractionMicros: bigint = 750_000n,
): bigint => {
  if (scale <= 0n || returnBoundMicros <= 0n || safetyFractionMicros <= 0n) return 0n
  const clampedSafety = safetyFractionMicros >= scale ? scale - 1n : safetyFractionMicros
  const raw = (clampedSafety * scale) / returnBoundMicros
  const strictLimit = (scale * scale - 1n) / returnBoundMicros
  return raw <= strictLimit ? raw : strictLimit
}

/**
 * Strictly predictable (`F_{t-1}`-measurable) empirical-Kelly betting fraction for `H0: E[d_t | F_{t-1}] <= 0`.
 * Uses ONLY prior observations `d_1..d_{t-1}` with a 1-observation Bayesian second-moment regularizer.
 */
export const computePredictableKellyBetMicros = (
  priorSumDiffs: bigint,
  priorSumSquares: bigint,
  priorCount: bigint,
  scale: bigint,
  maxBetMicros: bigint,
  variancePriorMicros2: bigint = 100_000_000n,
): bigint => {
  if (maxBetMicros <= 0n || scale <= 0n) return 0n
  if (priorCount <= 0n) {
    const starter = maxBetMicros / 20n
    const cap = scale / 2n
    return starter <= cap ? starter : cap
  }
  if (priorSumDiffs <= 0n) return 0n
  const denom = priorSumSquares + variancePriorMicros2
  if (denom <= 0n) return 0n
  const kelly = (priorSumDiffs * scale * scale) / denom
  if (kelly <= 0n) return 0n
  return kelly <= maxBetMicros ? kelly : maxBetMicros
}

/**
 * Runs the exact Lean-verified sequential betting e-process and Page-CUSUM decay e-detector
 * on an explicit sequence of predictable steps.
 * Fails closed on any support breach (recording a contract violation rather than winsorizing or zeroing).
 */
export const runSequentialEProcess = (
  config: SequentialEProcessConfig,
  steps: readonly SequentialBetStep[],
): Result.Result<SequentialEProcessOutcome, SystemAssessmentError> => {
  const scale = BigInt(config.scale)
  const initialWealth = BigInt(config.initialWealth)
  const promotionMultiplier = BigInt(config.promotionMultiplier)
  const decayMultiplier = BigInt(config.decayMultiplier)
  const returnBound = BigInt(config.returnBoundMicros)
  if (scale <= 0n || initialWealth <= 0n || promotionMultiplier <= 0n || decayMultiplier <= 0n || returnBound <= 0n) {
    return Result.fail(
      new SystemAssessmentError({
        message: 'Sequential e-process config requires strictly positive scale, wealth, thresholds, and return bound',
      }),
    )
  }

  let wealth = initialWealth
  let peakWealth = initialWealth
  let frozenQualificationWealth: bigint | undefined = undefined
  let decayWealth = initialWealth
  let peakDecayWealth = initialWealth
  const limit = scale * scale
  const promoThreshold = initialWealth * promotionMultiplier

  for (const step of steps) {
    const bet = BigInt(step.betMicros)
    const decayBet = BigInt(step.decayBetMicros)
    const diff = BigInt(step.diffMicros)
    const decayDiff = BigInt(step.decayDiffMicros)
    if (bet < 0n || decayBet < 0n) {
      return Result.fail(new SystemAssessmentError({ message: 'Sequential betting fractions must be non-negative' }))
    }
    if (diff > decayDiff) {
      return Result.fail(
        new SystemAssessmentError({
          message: 'Conservative directed bounds require promotion diffMicros <= decayDiffMicros',
        }),
      )
    }
    const absDiff = diff < 0n ? -diff : diff
    const absDecayDiff = decayDiff < 0n ? -decayDiff : decayDiff
    if (absDiff > returnBound || absDecayDiff > returnBound) {
      return Result.fail(
        new SystemAssessmentError({
          message: `Observed return difference exceeds registered support bound ${returnBound.toString()} — contract invalidated`,
        }),
      )
    }
    if (bet * returnBound >= limit || decayBet * returnBound >= limit) {
      return Result.fail(
        new SystemAssessmentError({
          message: 'Predictable bet exceeds strict positivity boundary for the registered return support',
        }),
      )
    }

    wealth = stepEValue(scale, wealth, bet, diff)
    if (wealth > peakWealth) peakWealth = wealth
    if (frozenQualificationWealth === undefined && wealth >= promoThreshold) {
      frozenQualificationWealth = wealth
    }

    const rawDecay = stepEValue(scale, decayWealth, decayBet, -decayDiff)
    decayWealth = rawDecay > initialWealth ? rawDecay : initialWealth
    if (decayWealth > peakDecayWealth) peakDecayWealth = decayWealth
  }

  const promoted = peakWealth >= promoThreshold
  const decayed = peakDecayWealth >= initialWealth * decayMultiplier
  const status: SequentialEvidenceStatus = decayed
    ? SequentialEvidenceStatus.Decayed
    : promoted
      ? SequentialEvidenceStatus.Promoted
      : SequentialEvidenceStatus.Continue
  const stoppedWitness = frozenQualificationWealth ?? wealth

  return Result.succeed({
    wealth: wealth.toString(),
    diagnosticPeakWealth: peakWealth.toString(),
    selectorEValue: stoppedWitness.toString() as SelectorEValue,
    adjustedPeakEValue: adjustPeakToValidEValue(initialWealth, peakWealth),
    decayWealth: decayWealth.toString(),
    peakDecayWealth: peakDecayWealth.toString(),
    steps: steps.length,
    promoted,
    decayed,
    status,
    auditSteps: steps,
  })
}

/**
 * Evaluates a sequence of directed return differences using strictly predictable empirical-Kelly
 * bets for promotion and a rolling-window predictable bet for the Page-CUSUM decay e-detector
 * (preventing stale cumulative history from blinding decay detection).
 *
 * Statistical evidence only: a `PROMOTED` outcome never grants broker or live capital authority.
 */
export const evaluateAdaptiveReturnSeries = (
  config: SequentialEProcessConfig,
  series: readonly (bigint | DirectedReturnDifference)[],
  options: AdaptiveBettingOptions = {},
): Result.Result<SequentialEProcessOutcome, SystemAssessmentError> => {
  const scale = BigInt(config.scale)
  const returnBound = BigInt(config.returnBoundMicros)
  const variancePrior = options.variancePriorMicros2 ?? 100_000_000n
  const safetyFraction = options.maxSafetyFractionMicros ?? 750_000n
  const maxBet = maxSafeBetMicros(scale, returnBound, safetyFraction)
  const baseDecayBet = options.baseDecayBetMicros ?? 4_000_000n
  const clampedBaseDecay = baseDecayBet <= maxBet ? baseDecayBet : maxBet
  const decayWindow = Math.max(1, options.decayLookbackWindow ?? 20)

  let sumDiffs = 0n
  let sumSquares = 0n
  let count = 0n
  const recentDecayDiffs: bigint[] = []
  const steps: SequentialBetStep[] = []

  for (const entry of series) {
    const promotionDiff = typeof entry === 'bigint' ? entry : entry.promotionDiffMicros
    const decayDiff = typeof entry === 'bigint' ? entry : entry.decayDiffMicros

    const bet = computePredictableKellyBetMicros(sumDiffs, sumSquares, count, scale, maxBet, variancePrior)

    let rollingNegSum = 0n
    let rollingSqSum = 0n
    for (const prior of recentDecayDiffs) {
      rollingNegSum += -prior
      rollingSqSum += prior * prior
    }
    const rollingDecayBet = computePredictableKellyBetMicros(
      rollingNegSum,
      rollingSqSum,
      BigInt(recentDecayDiffs.length),
      scale,
      maxBet,
      variancePrior,
    )
    const decayBet = rollingDecayBet > clampedBaseDecay ? rollingDecayBet : clampedBaseDecay

    steps.push({
      betMicros: bet.toString(),
      decayBetMicros: decayBet.toString(),
      diffMicros: promotionDiff.toString(),
      decayDiffMicros: decayDiff.toString(),
    })

    sumDiffs += promotionDiff
    sumSquares += promotionDiff * promotionDiff
    count += 1n
    recentDecayDiffs.push(decayDiff)
    if (recentDecayDiffs.length > decayWindow) recentDecayDiffs.shift()
  }

  return runSequentialEProcess(config, steps)
}

/**
 * Equal-weight betting mixture e-process `E_t^{mix} = (1/J) * sum_j E_t^{(j)}` combining the
 * adaptive empirical-Kelly component with a fixed-bet grid (`{1x, 3x, 7x, 12x}`, clamped to `maxSafeBet`).
 * Components evolve continuously in parallel and the MIXTURE supermartingale freezes at its own
 * first qualification stopping time `τ_mix`, avoiding premature per-component capping and achieving
 * log-evidence within `log(J)` of the best component in hindsight (`Bayn.e_value_convex_mixture_valid`).
 */
export const evaluateBettingMixtureSeries = (
  config: SequentialEProcessConfig,
  series: readonly (bigint | DirectedReturnDifference)[],
  fixedBetGridMicros: readonly bigint[] = [1_000_000n, 3_000_000n, 7_000_000n, 12_000_000n],
): Result.Result<
  {
    readonly mixtureSelectorEValue: SelectorEValue
    readonly mixtureCurrentWealth: string
    readonly mixtureDiagnosticPeakWealth: string
    readonly mixturePromoted: boolean
    readonly adaptiveOutcome: SequentialEProcessOutcome
    readonly componentFinalWealths: readonly string[]
  },
  SystemAssessmentError
> =>
  Result.gen(function* () {
    const scale = BigInt(config.scale)
    const initialWealth = BigInt(config.initialWealth)
    const promotionMultiplier = BigInt(config.promotionMultiplier)
    const returnBound = BigInt(config.returnBoundMicros)
    const maxBet = maxSafeBetMicros(scale, returnBound, 750_000n)
    const adaptiveOutcome = yield* evaluateAdaptiveReturnSeries(config, series)

    const clampedGrid = fixedBetGridMicros.map((gridBet) => (gridBet <= maxBet ? gridBet : maxBet))
    const componentCount = BigInt(1 + clampedGrid.length)
    const componentWealths: bigint[] = Array.from({ length: 1 + clampedGrid.length }, () => initialWealth)
    const promoThreshold = initialWealth * promotionMultiplier

    let mixWealth = initialWealth
    let mixPeak = initialWealth
    let mixFrozen: bigint | undefined = undefined

    for (const step of adaptiveOutcome.auditSteps) {
      const diff = BigInt(step.diffMicros)
      const adaptiveBet = BigInt(step.betMicros)
      const adaptivePrev = componentWealths[0]
      if (adaptivePrev !== undefined) {
        componentWealths[0] = stepEValue(scale, adaptivePrev, adaptiveBet, diff)
      }
      for (let idx = 0; idx < clampedGrid.length; idx += 1) {
        const prev = componentWealths[idx + 1]
        const gridBet = clampedGrid[idx]
        if (prev !== undefined && gridBet !== undefined) {
          componentWealths[idx + 1] = stepEValue(scale, prev, gridBet, diff)
        }
      }
      let sum = 0n
      for (const w of componentWealths) sum += w
      mixWealth = sum / componentCount
      if (mixWealth > mixPeak) mixPeak = mixWealth
      if (mixFrozen === undefined && mixWealth >= promoThreshold) {
        mixFrozen = mixWealth
      }
    }

    const stoppedMix = mixFrozen ?? mixWealth
    return {
      mixtureSelectorEValue: stoppedMix.toString() as SelectorEValue,
      mixtureCurrentWealth: mixWealth.toString(),
      mixtureDiagnosticPeakWealth: mixPeak.toString(),
      mixturePromoted: mixPeak >= promoThreshold,
      adaptiveOutcome,
      componentFinalWealths: componentWealths.map((w) => w.toString()),
    }
  })

/**
 * Exact cross-multiplied Wang–Ramdas e-BH multiple-testing selector under arbitrary dependence
 * for rational `alpha = alphaNumerator / alphaDenominator`:
 * selects the largest `k <= m` such that at least `k` candidates satisfy
 * `alphaNumerator * k * W_i >= alphaDenominator * m * W_0`.
 *
 * Accepts ONLY validated `SelectorEValue`s (stopped `E_i(t ∧ τ_i)`, convex mixtures, or adjusted peaks),
 * NEVER raw retrospective `diagnosticPeakWealth`. Matches `Bayn.eBhSelectedCount` bit-for-bit.
 */
export const selectEBhStrategies = (
  candidates: readonly EBhCandidate[],
  alphaDenominator: bigint,
  initialWealth: bigint = E_PROCESS_INITIAL_WEALTH,
  alphaNumerator: bigint = 1n,
): Result.Result<EBhSelectionOutcome, SystemAssessmentError> => {
  if (initialWealth <= 0n || alphaNumerator <= 0n || alphaDenominator <= 0n || alphaNumerator > alphaDenominator) {
    return Result.fail(
      new SystemAssessmentError({
        message: 'e-BH selection requires positive initialWealth and rational 0 < alphaNumerator <= alphaDenominator',
      }),
    )
  }
  const seen = new Set<string>()
  const parsed: Array<{ readonly strategyId: string; readonly wealth: bigint }> = []
  for (const candidate of candidates) {
    if (candidate.strategyId.trim().length === 0 || seen.has(candidate.strategyId)) {
      return Result.fail(
        new SystemAssessmentError({
          message: `e-BH requires unique non-empty strategy IDs (invalid or duplicate: ${candidate.strategyId})`,
        }),
      )
    }
    seen.add(candidate.strategyId)
    const wealth = BigInt(candidate.selectorEValue)
    if (wealth < 0n) {
      return Result.fail(new SystemAssessmentError({ message: 'e-BH candidate wealths must be non-negative' }))
    }
    parsed.push({ strategyId: candidate.strategyId, wealth })
  }

  const m = BigInt(parsed.length)
  let selectedCount = 0
  for (let k = parsed.length; k >= 1; k -= 1) {
    const kBig = BigInt(k)
    const rhs = m * alphaDenominator * initialWealth
    let qualifying = 0
    for (const row of parsed) {
      if (alphaNumerator * kBig * row.wealth >= rhs) qualifying += 1
    }
    if (qualifying >= k) {
      selectedCount = k
      break
    }
  }

  const sorted = [...parsed].sort((left, right) => {
    if (left.wealth !== right.wealth) return left.wealth > right.wealth ? -1 : 1
    return left.strategyId.localeCompare(right.strategyId)
  })
  const selectedIds = sorted.slice(0, selectedCount).map((row) => row.strategyId)
  const rejectedIds = sorted.slice(selectedCount).map((row) => row.strategyId)

  return Result.succeed({
    selectedCount,
    selectedIds,
    rejectedIds,
    alphaNumerator: alphaNumerator.toString(),
    alphaDenominator: alphaDenominator.toString(),
    totalCandidates: parsed.length,
  })
}

/** Explicit constructor for externally audited stopped e-values (e.g., unit tests or verified fixtures). */
export const unsafeBrandStoppedEValue = (wealth: bigint): SelectorEValue => {
  if (wealth < 0n) throw new Error('SelectorEValue must be non-negative')
  return wealth.toString() as SelectorEValue
}

export const sequentialConfidenceAssumptions = [
  'Predictable betting fractions lam_t and decay fractions gamma_t depend strictly on the global filtration F_{t-1} and are bounded strictly below scale^2 / returnBound so 1 + lam_t * d_t > 0.',
  'Return quantization is conservatively directed: promotion uses floor(r_cand) - ceil(r_bench) and decay uses ceil(r_cand) - floor(r_bench), preventing rounding bias under the null.',
  'Under the global conditional mean null E[d_t | F^{global}_{t-1}] <= 0, Ville’s inequality guarantees P(sup_{t <= n} E_t >= 1/alpha) <= alpha under arbitrary optional stopping.',
  'Wang–Ramdas e-BH requires valid stopped e-values E_i(t ∧ τ_i) or peak-adjusted e-values floor(sqrt(W0 * peak)/2) on an immutable registered family of size m — never raw retrospective peaks.',
  'Page-CUSUM decay tracking is an e-detector with Average Run Length guarantee E_inf[tau_h] >= h (and finite-horizon bound P_inf(tau_h <= T) <= T/h), not a lifetime Type-I error bound.',
  'Statistical promotion evidence is strictly distinct from broker authorization, risk envelopes, or live capital authority.',
] as const

export const EBhCandidateSchema = Schema.Struct({
  strategyId: StrictNonEmptyStringSchema,
  eWealth: UnsignedMicrosSchema,
})
