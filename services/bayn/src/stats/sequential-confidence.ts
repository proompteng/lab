import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result, renderCanonicalJsonFailure } from '../hash'
import {
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
} from '../schemas'
import { compareCodePoint } from '../compare'
export class SequentialConfidenceError extends Data.TaggedError('SequentialConfidenceError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const E_PROCESS_SCALE = 1_000_000n
export const E_PROCESS_INITIAL_WEALTH = 1_000_000_000n

declare const SelectorEValueBrand: unique symbol

/**
 * Opaque normalized e-value witness (`E = wealth / initialWealth`, `E_0[E] <= 1`) safe for Wang–Ramdas e-BH.
 * Carrying `initialWealth` alongside `wealth` prevents bookkeeping unit rescaling from fabricating evidence.
 * Constructed strictly from a globally stopped e-process (`E_i(t ∧ τ_i)`), a normalized convex mixture,
 * or an explicitly adjusted peak (`floor(sqrt(W0 * peak) / 2)`), NEVER raw `diagnosticPeakWealth`.
 */
export interface SelectorEValue {
  readonly wealth: string
  readonly initialWealth: string
  readonly [SelectorEValueBrand]: 'SelectorEValue'
}

const makeSelectorEValue = (wealth: bigint, initialWealth: bigint): SelectorEValue =>
  ({
    wealth: wealth.toString(),
    initialWealth: initialWealth.toString(),
  }) as SelectorEValue

export const RegisteredCohortSchema = Schema.Struct({
  cohortId: StrictNonEmptyStringSchema,
  memberIds: Schema.Array(StrictNonEmptyStringSchema),
  alphaNumerator: PositiveIntegerSchema,
  alphaDenominator: PositiveIntegerSchema,
})
export type RegisteredCohort = typeof RegisteredCohortSchema.Type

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
  readonly initialWealth: string
  /** Diagnostic running maximum `max_{s<=t} E_s * W0` (NOT valid as raw e-BH input). */
  readonly diagnosticPeakWealth: string
  /** Globally stopped witness `E_i(t ∧ τ_i)` carrying its own `initialWealth` — valid for e-BH. */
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

export interface CohortSequentialMemberOutcome {
  readonly strategyId: string
  readonly qualified: boolean
  readonly firstSelectionStep: number | null
  readonly firstSelectionBatchSize: number | null
  readonly decayed: boolean
  readonly selectorEValue: SelectorEValue
}

export interface CohortSequentialEBhOutcome {
  readonly cohortId: string
  readonly registeredMemberCount: number
  readonly qualifiedIds: readonly string[]
  readonly members: readonly CohortSequentialMemberOutcome[]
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
 * Conservative Ramdas–Wang `q = 1/2` adjuster turning a diagnostic peak wealth into a normalized valid e-value:
 * `floor(sqrt(initialWealth * peakWealth) / 2) / initialWealth`. Matches `Bayn.adjustPeakToValidEValue`.
 */
export const adjustPeakToValidEValue = (initialWealth: bigint, peakWealth: bigint): SelectorEValue => {
  if (initialWealth <= 0n) return makeSelectorEValue(0n, E_PROCESS_INITIAL_WEALTH)
  if (peakWealth <= 0n) return makeSelectorEValue(0n, initialWealth)
  return makeSelectorEValue(integerSqrtFloor(initialWealth * peakWealth) / 2n, initialWealth)
}

/**
 * Constructs a valid normalized `SelectorEValue` from a convex mixture of valid `SelectorEValue`s
 * (`sum(weights) <= scale`), normalizing each component conservatively by its own `initialWealth`
 * so heterogeneous `W0` scales cannot distort the mixture (`Bayn.e_value_convex_mixture_valid`).
 */
export const combineValidEValues = (
  components: readonly { readonly weightMicros: bigint; readonly selectorEValue: SelectorEValue }[],
  scale: bigint = E_PROCESS_SCALE,
  targetInitialWealth: bigint = E_PROCESS_INITIAL_WEALTH,
): Result.Result<SelectorEValue, SequentialConfidenceError> => {
  if (scale <= 0n || targetInitialWealth <= 0n) {
    return Result.fail(
      new SequentialConfidenceError({ message: 'Mixture scale and targetInitialWealth must be positive' }),
    )
  }
  let weightSum = 0n
  let normalizedSum = 0n
  for (const component of components) {
    if (component.weightMicros < 0n) {
      return Result.fail(new SequentialConfidenceError({ message: 'E-value mixture weights must be non-negative' }))
    }
    const w = BigInt(component.selectorEValue.wealth)
    const w0 = BigInt(component.selectorEValue.initialWealth)
    if (w < 0n || w0 <= 0n) {
      return Result.fail(
        new SequentialConfidenceError({ message: 'Component e-value requires non-negative wealth and W0 > 0' }),
      )
    }
    weightSum += component.weightMicros
    // Conservative per-component floor normalization: floor((weight * wealth * W0_target) / (scale * W0_i))
    normalizedSum += (component.weightMicros * w * targetInitialWealth) / (scale * w0)
  }
  if (weightSum > scale) {
    return Result.fail(new SequentialConfidenceError({ message: 'E-value mixture weights must sum to at most scale' }))
  }
  return Result.succeed(makeSelectorEValue(normalizedSum, targetInitialWealth))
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
): Result.Result<DirectedReturnDifference, SequentialConfidenceError> => {
  if (candidateEquityMicros <= 0n || benchmarkEquityMicros <= 0n || scale <= 0n) {
    return Result.fail(
      new SequentialConfidenceError({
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

export interface EProcessState {
  readonly wealth: bigint
  readonly peakWealth: bigint
  readonly frozenQualificationWealth: bigint | undefined
  readonly decayWealth: bigint
  readonly peakDecayWealth: bigint
  readonly steps: number
}

export const initialEProcessState = (initialWealth: bigint): EProcessState => ({
  wealth: initialWealth,
  peakWealth: initialWealth,
  frozenQualificationWealth: undefined,
  decayWealth: initialWealth,
  peakDecayWealth: initialWealth,
  steps: 0,
})

/** Exact transition from `Bayn.advanceEProcessState`, with the registered support and bet checks. */
export const advanceEProcessState = (
  config: {
    readonly scale: bigint
    readonly initialWealth: bigint
    readonly promotionMultiplier: bigint
    readonly returnBoundMicros: bigint
  },
  state: EProcessState,
  step: SequentialBetStep,
): Result.Result<EProcessState, SequentialConfidenceError> => {
  const { scale, initialWealth, promotionMultiplier, returnBoundMicros } = config
  const bet = BigInt(step.betMicros)
  const decayBet = BigInt(step.decayBetMicros)
  const diff = BigInt(step.diffMicros)
  const decayDiff = BigInt(step.decayDiffMicros)
  if (bet < 0n || decayBet < 0n) {
    return Result.fail(new SequentialConfidenceError({ message: 'Sequential betting fractions must be non-negative' }))
  }
  if (diff > decayDiff) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'Conservative directed bounds require promotion diffMicros <= decayDiffMicros',
      }),
    )
  }
  if (diff < -returnBoundMicros || decayDiff > returnBoundMicros) {
    return Result.fail(
      new SequentialConfidenceError({
        message: `Observed return difference exceeds registered support bound ${returnBoundMicros.toString()} — contract invalidated`,
      }),
    )
  }
  const limit = scale * scale
  if (bet * returnBoundMicros >= limit || decayBet * returnBoundMicros >= limit) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'Predictable bet exceeds strict positivity boundary for the registered return support',
      }),
    )
  }

  const wealth = stepEValue(scale, state.wealth, bet, diff)
  const rawDecay = stepEValue(scale, state.decayWealth, decayBet, -decayDiff)
  const decayWealth = rawDecay > initialWealth ? rawDecay : initialWealth
  return Result.succeed({
    wealth,
    peakWealth: wealth > state.peakWealth ? wealth : state.peakWealth,
    frozenQualificationWealth:
      state.frozenQualificationWealth ??
      (initialWealth > 0n && promotionMultiplier > 0n && wealth >= initialWealth * promotionMultiplier
        ? wealth
        : undefined),
    decayWealth,
    peakDecayWealth: decayWealth > state.peakDecayWealth ? decayWealth : state.peakDecayWealth,
    steps: state.steps + 1,
  })
}

export const eProcessDecayed = (initialWealth: bigint, decayMultiplier: bigint, state: EProcessState): boolean =>
  initialWealth > 0n && decayMultiplier > 0n && state.peakDecayWealth >= initialWealth * decayMultiplier

/**
 * Runs the exact Lean-verified sequential betting e-process and Page-CUSUM decay e-detector
 * on an explicit sequence of predictable steps.
 * Fails closed on any support breach (recording a contract violation rather than winsorizing or zeroing).
 */
export const runSequentialEProcess = (
  config: SequentialEProcessConfig,
  steps: readonly SequentialBetStep[],
): Result.Result<SequentialEProcessOutcome, SequentialConfidenceError> => {
  const scale = BigInt(config.scale)
  const initialWealth = BigInt(config.initialWealth)
  const promotionMultiplier = BigInt(config.promotionMultiplier)
  const decayMultiplier = BigInt(config.decayMultiplier)
  const returnBoundMicros = BigInt(config.returnBoundMicros)
  if (
    scale <= 0n ||
    initialWealth <= 0n ||
    promotionMultiplier <= 0n ||
    decayMultiplier <= 0n ||
    returnBoundMicros <= 0n
  ) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'Sequential e-process config requires strictly positive scale, wealth, thresholds, and return bound',
      }),
    )
  }

  const terms = { scale, initialWealth, promotionMultiplier, returnBoundMicros }
  let state = initialEProcessState(initialWealth)
  for (const step of steps) {
    const next = advanceEProcessState(terms, state, step)
    if (Result.isFailure(next)) return Result.fail(next.failure)
    state = next.success
  }

  const { wealth, peakWealth, frozenQualificationWealth, decayWealth, peakDecayWealth } = state
  const promoted = peakWealth >= initialWealth * promotionMultiplier
  const decayed = eProcessDecayed(initialWealth, decayMultiplier, state)
  const status: SequentialEvidenceStatus = decayed
    ? SequentialEvidenceStatus.Decayed
    : promoted
      ? SequentialEvidenceStatus.Promoted
      : SequentialEvidenceStatus.Continue
  const stoppedWitness = frozenQualificationWealth ?? wealth

  return Result.succeed({
    wealth: wealth.toString(),
    initialWealth: initialWealth.toString(),
    diagnosticPeakWealth: peakWealth.toString(),
    selectorEValue: makeSelectorEValue(stoppedWitness, initialWealth),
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
 * bets for promotion and a rolling-window predictable bet for the Page-CUSUM decay e-detector.
 *
 * Statistical evidence only: a `PROMOTED` outcome never grants broker or live capital authority.
 */
export const evaluateAdaptiveReturnSeries = (
  config: SequentialEProcessConfig,
  series: readonly (bigint | DirectedReturnDifference)[],
  options: AdaptiveBettingOptions = {},
): Result.Result<SequentialEProcessOutcome, SequentialConfidenceError> => {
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
 * Returns both the stopped witness (`mixtureSelectorEValue`, frozen at `config.promotionMultiplier`)
 * AND the step-by-step trajectory (`stepMixtureWealths`) for simultaneous fixed-cohort e-BH stopping.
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
    readonly stepMixtureWealths: readonly bigint[]
    readonly adaptiveOutcome: SequentialEProcessOutcome
    readonly componentFinalWealths: readonly string[]
  },
  SequentialConfidenceError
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
    const stepMixtureWealths: bigint[] = []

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
      stepMixtureWealths.push(mixWealth)
      if (mixWealth > mixPeak) mixPeak = mixWealth
      if (mixFrozen === undefined && mixWealth >= promoThreshold) {
        mixFrozen = mixWealth
      }
    }

    const stoppedMix = mixFrozen ?? mixWealth
    return {
      mixtureSelectorEValue: makeSelectorEValue(stoppedMix, initialWealth),
      mixtureCurrentWealth: mixWealth.toString(),
      mixtureDiagnosticPeakWealth: mixPeak.toString(),
      mixturePromoted: mixPeak >= promoThreshold,
      stepMixtureWealths,
      adaptiveOutcome,
      componentFinalWealths: componentWealths.map((w) => w.toString()),
    }
  })

/**
 * Exact cross-multiplied Wang–Ramdas e-BH multiple-testing selector under arbitrary dependence
 * for rational `alpha = alphaNumerator / alphaDenominator` using each witness's own `initialWealth`:
 * selects the largest `k <= m` such that at least `k` candidates satisfy
 * `alphaNumerator * k * wealth_i >= alphaDenominator * m * initialWealth_i`.
 *
 * Matches `Bayn.eBhSelectedCountNormalized` bit-for-bit; changing `initialWealth` units cannot create evidence.
 */
export const selectEBhStrategies = (
  candidates: readonly EBhCandidate[],
  alphaDenominator: bigint,
  alphaNumerator: bigint = 1n,
): Result.Result<EBhSelectionOutcome, SequentialConfidenceError> => {
  if (alphaNumerator <= 0n || alphaDenominator <= 0n || alphaNumerator > alphaDenominator) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'e-BH selection requires rational 0 < alphaNumerator <= alphaDenominator',
      }),
    )
  }
  const seen = new Set<string>()
  const parsed: Array<{ readonly strategyId: string; readonly wealth: bigint; readonly initialWealth: bigint }> = []
  for (const candidate of candidates) {
    if (candidate.strategyId.trim().length === 0 || seen.has(candidate.strategyId)) {
      return Result.fail(
        new SequentialConfidenceError({
          message: `e-BH requires unique non-empty strategy IDs (invalid or duplicate: ${candidate.strategyId})`,
        }),
      )
    }
    seen.add(candidate.strategyId)
    const wealth = BigInt(candidate.selectorEValue.wealth)
    const initialWealth = BigInt(candidate.selectorEValue.initialWealth)
    if (wealth < 0n || initialWealth <= 0n) {
      return Result.fail(
        new SequentialConfidenceError({
          message: 'e-BH candidate witnesses require non-negative wealth and strictly positive initialWealth',
        }),
      )
    }
    parsed.push({ strategyId: candidate.strategyId, wealth, initialWealth })
  }

  const m = BigInt(parsed.length)
  let selectedCount = 0
  for (let k = parsed.length; k >= 1; k -= 1) {
    const kBig = BigInt(k)
    let qualifying = 0
    for (const row of parsed) {
      if (alphaNumerator * kBig * row.wealth >= m * alphaDenominator * row.initialWealth) qualifying += 1
    }
    if (qualifying >= k) {
      selectedCount = k
      break
    }
  }

  // Exact rational descending order: wealth_a / initialWealth_a > wealth_b / initialWealth_b
  const sorted = [...parsed].sort((left, right) => {
    const lhs = left.wealth * right.initialWealth
    const rhs = right.wealth * left.initialWealth
    if (lhs !== rhs) return lhs > rhs ? -1 : 1
    return compareCodePoint(left.strategyId, right.strategyId)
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

/**
 * Validates an immutable registered cohort roster (non-empty, unique member IDs, valid rational alpha).
 */
export const validateRegisteredCohort = (
  cohort: RegisteredCohort,
): Result.Result<RegisteredCohort, SequentialConfidenceError> => {
  if (
    cohort.memberIds.length === 0 ||
    cohort.alphaNumerator <= 0 ||
    cohort.alphaDenominator <= 0 ||
    cohort.alphaNumerator > cohort.alphaDenominator
  ) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'Registered cohort requires non-empty memberIds and 0 < alphaNumerator <= alphaDenominator',
      }),
    )
  }
  const unique = new Set(cohort.memberIds)
  if (unique.size !== cohort.memberIds.length) {
    return Result.fail(new SequentialConfidenceError({ message: 'Registered cohort memberIds must be unique' }))
  }
  return Result.succeed(cohort)
}

/**
 * Canonical SHA-256 digest committing to the immutable cohort roster (`cohortId`, sorted `memberIds`,
 * and rational `alpha = alphaNumerator / alphaDenominator`).
 */
export const hashRegisteredCohort = (cohort: RegisteredCohort): Result.Result<string, SequentialConfidenceError> =>
  Result.gen(function* () {
    const valid = yield* validateRegisteredCohort(cohort)
    const sortedMemberIds = [...valid.memberIds].sort()
    return yield* canonicalHashV1Result({
      schemaVersion: 'bayn.registered-cohort.v1',
      cohortId: valid.cohortId,
      memberIds: sortedMemberIds,
      alphaNumerator: valid.alphaNumerator,
      alphaDenominator: valid.alphaDenominator,
    }).pipe(
      Result.mapError(
        (error) =>
          new SequentialConfidenceError({
            message: `Failed to hash registered cohort ${valid.cohortId}: ${renderCanonicalJsonFailure(error)}`,
          }),
      ),
    )
  })

export const CommittedCohortRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.committed-cohort-record.v1'),
  cohortId: StrictNonEmptyStringSchema,
  cohortDigest: Sha256Schema,
  committedAt: UtcInstantSchema,
  cohort: RegisteredCohortSchema,
})
export type CommittedCohortRecord = typeof CommittedCohortRecordSchema.Type

export const CohortRegistrySnapshotSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.cohort-registry.v1'),
  lifetimeAlphaNumerator: PositiveIntegerSchema,
  lifetimeAlphaDenominator: PositiveIntegerSchema,
  records: Schema.Array(CommittedCohortRecordSchema),
})
export type CohortRegistrySnapshot = typeof CohortRegistrySnapshotSchema.Type

export interface CohortLifetimeAlphaBudget {
  readonly alphaNumerator: number
  readonly alphaDenominator: number
}

export const defaultCohortLifetimeAlphaBudget: CohortLifetimeAlphaBudget = {
  alphaNumerator: 1,
  alphaDenominator: 20,
}

const gcdBigInt = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    const t = x % y
    x = y
    y = t
  }
  return x
}

const validateCumulativeRegistryAlpha = (
  entries: Iterable<{ readonly alphaNumerator: number; readonly alphaDenominator: number }>,
  lifetime: CohortLifetimeAlphaBudget,
): Result.Result<void, SequentialConfidenceError> => {
  const maxNum = BigInt(lifetime.alphaNumerator)
  const maxDenom = BigInt(lifetime.alphaDenominator)
  if (maxNum <= 0n || maxDenom <= 0n || maxNum > maxDenom) {
    return Result.fail(
      new SequentialConfidenceError({
        message: 'Cohort registry lifetime alpha requires 0 < alphaNumerator <= alphaDenominator',
      }),
    )
  }
  let sumNum = 0n
  let sumDenom = 1n
  for (const entry of entries) {
    const num = BigInt(entry.alphaNumerator)
    const denom = BigInt(entry.alphaDenominator)
    if (num <= 0n || denom <= 0n || num > denom) {
      return Result.fail(
        new SequentialConfidenceError({
          message: 'Each registered cohort requires 0 < alphaNumerator <= alphaDenominator',
        }),
      )
    }
    const nextNum = sumNum * denom + num * sumDenom
    const nextDenom = sumDenom * denom
    const divisor = gcdBigInt(nextNum, nextDenom)
    sumNum = nextNum / divisor
    sumDenom = nextDenom / divisor
  }
  if (sumNum * maxDenom > maxNum * sumDenom) {
    return Result.fail(
      new SequentialConfidenceError({
        message: `Cumulative registered cohort alpha ${sumNum.toString()}/${sumDenom.toString()} exceeds lifetime registry budget ${maxNum.toString()}/${maxDenom.toString()}`,
      }),
    )
  }
  return Result.succeed(undefined)
}

/**
 * Single-assignment registry enforcing `cohortId -> cohortDigest` immutability AND cumulative
 * lifetime FDR alpha conservation (`sum_g alpha_g <= lifetimeAlpha`) across all registered cohorts.
 */
export interface CohortRegistry {
  readonly lifetimeAlphaNumerator: number
  readonly lifetimeAlphaDenominator: number
  register(
    cohort: RegisteredCohort,
    committedAt: string,
  ): Result.Result<CommittedCohortRecord, SequentialConfidenceError>
  verifyCommitted(
    cohort: RegisteredCohort,
    expectedCohortDigest: string,
    candidateBornAt?: string,
  ): Result.Result<CommittedCohortRecord, SequentialConfidenceError>
  get(cohortId: string): CommittedCohortRecord | undefined
  snapshot(): CohortRegistrySnapshot
}

const cloneFrozenCohortRecord = (record: CommittedCohortRecord): CommittedCohortRecord =>
  Object.freeze({
    schemaVersion: record.schemaVersion,
    cohortId: record.cohortId,
    cohortDigest: record.cohortDigest,
    committedAt: record.committedAt,
    cohort: Object.freeze({
      cohortId: record.cohort.cohortId,
      memberIds: Object.freeze([...record.cohort.memberIds]),
      alphaNumerator: record.cohort.alphaNumerator,
      alphaDenominator: record.cohort.alphaDenominator,
    }),
  })

export const createCohortRegistry = (
  initialRecords: readonly CommittedCohortRecord[] = [],
  lifetimeAlpha: CohortLifetimeAlphaBudget = defaultCohortLifetimeAlphaBudget,
): Result.Result<CohortRegistry, SequentialConfidenceError> =>
  Result.gen(function* () {
    yield* validateCumulativeRegistryAlpha([], lifetimeAlpha)
    const records = new Map<string, CommittedCohortRecord>()

    for (const raw of initialRecords) {
      const record = yield* Schema.decodeUnknownResult(CommittedCohortRecordSchema)(raw).pipe(
        Result.mapError(
          (error) => new SequentialConfidenceError({ message: `Invalid committed cohort record: ${String(error)}` }),
        ),
      )
      if (record.cohort.cohortId !== record.cohortId) {
        return yield* Result.fail(
          new SequentialConfidenceError({
            message: `Committed record cohortId ${record.cohortId} disagrees with cohort payload ${record.cohort.cohortId}`,
          }),
        )
      }
      const actualDigest = yield* hashRegisteredCohort(record.cohort)
      if (actualDigest !== record.cohortDigest) {
        return yield* Result.fail(
          new SequentialConfidenceError({
            message: `Committed cohort record ${record.cohortId} failed digest verification`,
          }),
        )
      }
      const existing = records.get(record.cohortId)
      if (existing !== undefined && existing.cohortDigest !== record.cohortDigest) {
        return yield* Result.fail(
          new SequentialConfidenceError({
            message: `Conflicting committed cohort digests for cohortId ${record.cohortId}`,
          }),
        )
      }
      if (existing === undefined) {
        records.set(record.cohortId, cloneFrozenCohortRecord(record))
      }
    }

    yield* validateCumulativeRegistryAlpha(
      [...records.values()].map((entry) => entry.cohort),
      lifetimeAlpha,
    )

    return {
      lifetimeAlphaNumerator: lifetimeAlpha.alphaNumerator,
      lifetimeAlphaDenominator: lifetimeAlpha.alphaDenominator,
      register(cohort, committedAt) {
        return Result.gen(function* () {
          const validTimestamp = yield* Schema.decodeUnknownResult(UtcInstantSchema)(committedAt).pipe(
            Result.mapError(
              (error) =>
                new SequentialConfidenceError({ message: `Invalid cohort committedAt instant: ${String(error)}` }),
            ),
          )
          const validCohort = yield* validateRegisteredCohort(cohort)
          const cohortDigest = yield* hashRegisteredCohort(validCohort)
          const existing = records.get(validCohort.cohortId)
          if (existing !== undefined) {
            if (existing.cohortDigest !== cohortDigest) {
              return yield* Result.fail(
                new SequentialConfidenceError({
                  message: `Cohort ${validCohort.cohortId} is already committed with digest ${existing.cohortDigest}; replacing roster (${cohortDigest}) is forbidden`,
                }),
              )
            }
            return cloneFrozenCohortRecord(existing)
          }
          yield* validateCumulativeRegistryAlpha(
            [...[...records.values()].map((entry) => entry.cohort), validCohort],
            lifetimeAlpha,
          )
          const created = cloneFrozenCohortRecord({
            schemaVersion: 'bayn.committed-cohort-record.v1',
            cohortId: validCohort.cohortId,
            cohortDigest,
            committedAt: validTimestamp,
            cohort: {
              cohortId: validCohort.cohortId,
              memberIds: [...validCohort.memberIds],
              alphaNumerator: validCohort.alphaNumerator,
              alphaDenominator: validCohort.alphaDenominator,
            },
          })
          records.set(validCohort.cohortId, created)
          return cloneFrozenCohortRecord(created)
        })
      },
      verifyCommitted(cohort, expectedCohortDigest, candidateBornAt) {
        return Result.gen(function* () {
          const validCohort = yield* validateRegisteredCohort(cohort)
          const actualDigest = yield* hashRegisteredCohort(validCohort)
          if (actualDigest !== expectedCohortDigest) {
            return yield* Result.fail(
              new SequentialConfidenceError({
                message: `Supplied cohort ${validCohort.cohortId} digest ${actualDigest} does not match manifest cohortDigest ${expectedCohortDigest}`,
              }),
            )
          }
          const committed = records.get(validCohort.cohortId)
          if (committed === undefined) {
            return yield* Result.fail(
              new SequentialConfidenceError({
                message: `Cohort ${validCohort.cohortId} is not pre-registered in the committed cohort registry`,
              }),
            )
          }
          if (committed.cohortDigest !== expectedCohortDigest) {
            return yield* Result.fail(
              new SequentialConfidenceError({
                message: `Cohort ${validCohort.cohortId} was committed with digest ${committed.cohortDigest}, rejecting mismatched digest ${expectedCohortDigest}`,
              }),
            )
          }
          if (candidateBornAt !== undefined) {
            const validBornAt = yield* Schema.decodeUnknownResult(UtcInstantSchema)(candidateBornAt).pipe(
              Result.mapError(
                (error) =>
                  new SequentialConfidenceError({ message: `Invalid candidateBornAt instant: ${String(error)}` }),
              ),
            )
            const committedMs = Date.parse(committed.committedAt)
            const bornAtMs = Date.parse(validBornAt)
            if (!Number.isFinite(committedMs) || !Number.isFinite(bornAtMs) || committedMs > bornAtMs) {
              return yield* Result.fail(
                new SequentialConfidenceError({
                  message: `Cohort ${validCohort.cohortId} was committed at ${committed.committedAt} after candidate birth ${validBornAt}`,
                }),
              )
            }
          }
          return cloneFrozenCohortRecord(committed)
        })
      },
      get(cohortId) {
        const record = records.get(cohortId)
        return record === undefined ? undefined : cloneFrozenCohortRecord(record)
      },
      snapshot() {
        return Object.freeze({
          schemaVersion: 'bayn.cohort-registry.v1' as const,
          lifetimeAlphaNumerator: lifetimeAlpha.alphaNumerator,
          lifetimeAlphaDenominator: lifetimeAlpha.alphaDenominator,
          records: Object.freeze([...records.values()].map(cloneFrozenCohortRecord)),
        })
      },
    }
  })

/**
 * Exact fixed-cohort simultaneous sequential e-BH runner (`Bayn.first_selection_witness_fdr`):
 * advances ALL registered cohort members together step-by-step and freezes each member's witness
 * ONLY at its **first actual fixed-cohort e-BH selection time `τ_i`**, retaining the full cohort
 * denominator `m` throughout (preventing premature freezing at `1/alpha` when `m > 1`).
 */
export const runCohortSequentialEBh = (input: {
  readonly cohort: RegisteredCohort
  readonly config: SequentialEProcessConfig
  readonly memberSeriesByStrategyId: Readonly<Record<string, readonly (bigint | DirectedReturnDifference)[]>>
}): Result.Result<CohortSequentialEBhOutcome, SequentialConfidenceError> =>
  Result.gen(function* () {
    const cohort = yield* validateRegisteredCohort(input.cohort)
    const initialWealth = BigInt(input.config.initialWealth)
    const memberSet = new Set(cohort.memberIds)
    for (const suppliedId of Object.keys(input.memberSeriesByStrategyId)) {
      if (!memberSet.has(suppliedId)) {
        return yield* Result.fail(
          new SequentialConfidenceError({
            message: `Unregistered strategy ${suppliedId} supplied for cohort ${cohort.cohortId}`,
          }),
        )
      }
    }

    const trajectories = new Map<string, { readonly steps: readonly bigint[]; readonly decayed: boolean }>()
    let maxSteps = 0
    for (const memberId of cohort.memberIds) {
      const series = input.memberSeriesByStrategyId[memberId] ?? []
      const evalResult = yield* evaluateBettingMixtureSeries(input.config, series)
      trajectories.set(memberId, {
        steps: evalResult.stepMixtureWealths,
        decayed: evalResult.adaptiveOutcome.decayed,
      })
      if (evalResult.stepMixtureWealths.length > maxSteps) maxSteps = evalResult.stepMixtureWealths.length
    }

    const frozenByMember = new Map<
      string,
      { readonly step: number; readonly batchSize: number; readonly witness: SelectorEValue }
    >()
    const latestWealthByMember = new Map<string, bigint>()
    for (const memberId of cohort.memberIds) latestWealthByMember.set(memberId, initialWealth)

    for (let t = 0; t < maxSteps; t += 1) {
      const candidates: EBhCandidate[] = cohort.memberIds.map((memberId) => {
        const frozen = frozenByMember.get(memberId)
        if (frozen !== undefined) {
          return { strategyId: memberId, selectorEValue: frozen.witness }
        }
        const traj = trajectories.get(memberId)
        const w =
          traj !== undefined && t < traj.steps.length
            ? (traj.steps[t] ?? initialWealth)
            : (latestWealthByMember.get(memberId) ?? initialWealth)
        latestWealthByMember.set(memberId, w)
        return { strategyId: memberId, selectorEValue: makeSelectorEValue(w, initialWealth) }
      })

      const stepSelection = yield* selectEBhStrategies(
        candidates,
        BigInt(cohort.alphaDenominator),
        BigInt(cohort.alphaNumerator),
      )
      if (stepSelection.selectedCount > 0) {
        for (const selectedId of stepSelection.selectedIds) {
          if (!frozenByMember.has(selectedId)) {
            const w = latestWealthByMember.get(selectedId) ?? initialWealth
            frozenByMember.set(selectedId, {
              step: t + 1,
              batchSize: stepSelection.selectedCount,
              witness: makeSelectorEValue(w, initialWealth),
            })
          }
        }
      }
    }

    const members: CohortSequentialMemberOutcome[] = cohort.memberIds.map((memberId) => {
      const frozen = frozenByMember.get(memberId)
      const traj = trajectories.get(memberId)
      const latest = latestWealthByMember.get(memberId) ?? initialWealth
      return {
        strategyId: memberId,
        qualified: frozen !== undefined,
        firstSelectionStep: frozen?.step ?? null,
        firstSelectionBatchSize: frozen?.batchSize ?? null,
        decayed: traj?.decayed ?? false,
        selectorEValue: frozen?.witness ?? makeSelectorEValue(latest, initialWealth),
      }
    })

    return {
      cohortId: cohort.cohortId,
      registeredMemberCount: cohort.memberIds.length,
      qualifiedIds: members.filter((m) => m.qualified).map((m) => m.strategyId),
      members,
    }
  })

/** Explicit constructor for externally audited normalized stopped e-values (`wealth / initialWealth`). */
export const unsafeBrandStoppedEValue = (
  wealth: bigint,
  initialWealth: bigint = E_PROCESS_INITIAL_WEALTH,
): SelectorEValue => {
  if (wealth < 0n || initialWealth <= 0n) {
    throw new Error('SelectorEValue requires non-negative wealth and strictly positive initialWealth')
  }
  return makeSelectorEValue(wealth, initialWealth)
}

export const sequentialConfidenceAssumptions = [
  'Predictable betting fractions lam_t and decay fractions gamma_t depend strictly on the global filtration F_{t-1} and are bounded strictly below scale^2 / returnBound so 1 + lam_t * d_t > 0.',
  'Return quantization is conservatively directed: promotion uses floor(r_cand) - ceil(r_bench) and decay uses ceil(r_cand) - floor(r_bench), preventing rounding bias under the null.',
  'Under the global conditional mean null E[d_t | F^{global}_{t-1}] <= 0, Ville’s inequality guarantees P(sup_{t <= n} E_t >= 1/alpha) <= alpha under arbitrary optional stopping.',
  'Every SelectorEValue carries its own initialWealth denominator W0 so unit changes cannot create evidence; Wang–Ramdas e-BH runs over an immutable registered cohort of size m with missing members retaining conservative zero-wealth denominator slots.',
  'Page-CUSUM decay tracking is an e-detector with Average Run Length guarantee E_inf[tau_h] >= h (and finite-horizon bound P_inf(tau_h <= T) <= T/h), not a lifetime Type-I error bound.',
  'Statistical promotion evidence is strictly distinct from broker authorization, risk envelopes, or live capital authority.',
] as const

export const NormalizedEValueSchema = Schema.Struct({
  wealth: UnsignedMicrosSchema,
  initialWealth: PositiveMicrosSchema,
})

export const EBhCandidateSchema = Schema.Struct({
  strategyId: StrictNonEmptyStringSchema,
  eValue: NormalizedEValueSchema,
})
