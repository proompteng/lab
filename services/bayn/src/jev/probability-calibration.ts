import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SymbolSchema,
  UnitIntervalSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const BPS_SCALE_NUM = 10_000
const MAX_MULTIPLIER_BPS = 15_000
const PASSTHROUGH_MULTIPLIER_BPS = 10_000
const PARAMETER_SCALE = 1_000_000_000
const PARAMETER_SCALE_BIGINT = 1_000_000_000n
const MAX_PARAMETER_ABS_NANO = 1_000_000_000_000
const MAX_LOGIT_ABS = 60
const MAX_TARGET_EXTENSION_BPS = 50_000
const MAX_RR_CAP_BPS = 100_000
const MAX_COST_REF_BPS = 1_000
const MAX_EV_SCALE_BPS = 100_000
const MAX_BPS_BOUND = 10_000
const MAX_FEATURE_AGE_MS = 3_600_000

const DIR_GAP_CLAMP_BPS = 300
const DIR_GAP_DIVISOR = 100
const QQQ_ALIGN_CLAMP_BPS = 150
const QQQ_ALIGN_DIVISOR = 50
const RAW_RR_MIN = 0.1
const RAW_RR_MAX = 5.0

const FALLBACK_HASH = '0'.repeat(64)

export enum JevProbabilityCalibrationSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum JevProbabilityCalibrationMode {
  Enabled = 'ENABLED',
  DisabledPassthrough = 'DISABLED_PASSTHROUGH',
}

export enum JevProbabilityCalibrationFeatureSet {
  CalOnly = 'cal_only',
  CalGapQqq = 'cal_gap_qqq',
}

export enum JevProbabilityCalibrationRejectionReason {
  InvalidPolicy = 'INVALID_PROBABILITY_CALIBRATION_POLICY',
  InvalidCandidate = 'INVALID_PROBABILITY_CALIBRATION_CANDIDATE',
  InvalidBracketGeometry = 'INVALID_BRACKET_GEOMETRY',
  StopDistanceOutOfBounds = 'STOP_DISTANCE_OUT_OF_BOUNDS',
  TargetDistanceOutOfBounds = 'TARGET_DISTANCE_OUT_OF_BOUNDS',
  MissingRequiredFeature = 'MISSING_REQUIRED_FEATURE',
  StaleFeatureTimestamp = 'STALE_FEATURE_TIMESTAMP',
  FutureFeatureTimestamp = 'FUTURE_FEATURE_TIMESTAMP',
  NonPositiveExpectedValue = 'NON_POSITIVE_EXPECTED_VALUE',
  ZeroQuantizedMultiplier = 'ZERO_QUANTIZED_MULTIPLIER',
}

const featureSetDimension = (featureSet: JevProbabilityCalibrationFeatureSet): number =>
  featureSet === JevProbabilityCalibrationFeatureSet.CalOnly ? 2 : 4

const ParameterNanoSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(-MAX_PARAMETER_ABS_NANO),
  Schema.isLessThanOrEqualTo(MAX_PARAMETER_ABS_NANO),
)
const PositiveParameterNanoSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_PARAMETER_ABS_NANO))
const ProbabilityNanoSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(PARAMETER_SCALE))
const MultiplierBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_MULTIPLIER_BPS))
const MaxMultiplierBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_MULTIPLIER_BPS))
const BpsBoundSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS_BOUND))
const TargetExtensionBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_TARGET_EXTENSION_BPS))
const RrCapBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_RR_CAP_BPS))
const CostRefBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_COST_REF_BPS))
const EvScaleBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_EV_SCALE_BPS))
const MaxFeatureAgeMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_FEATURE_AGE_MS))

/**
 * Exact-integer, JSON-canonical policy for causal Jev probability calibration and
 * continuous `[0.0x, 1.5x]` cost-adjusted EV sizing. All model parameters are scaled
 * by `1e9` (`nano`) so canonical SHA-256 hashing is exact across runtimes.
 */
export const JevProbabilityCalibrationPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-probability-calibration-policy.v1'),
  mode: Schema.Enum(JevProbabilityCalibrationMode),
  featureSet: Schema.Enum(JevProbabilityCalibrationFeatureSet),
  meansNano: Schema.Array(ParameterNanoSchema),
  stdsNano: Schema.Array(PositiveParameterNanoSchema),
  weightsNano: Schema.Array(ParameterNanoSchema),
  interceptNano: ParameterNanoSchema,
  targetExtensionMultiplierBps: TargetExtensionBpsSchema,
  rrCapBps: RrCapBpsSchema,
  costRefBps: CostRefBpsSchema,
  costFloorStopBps: BpsBoundSchema,
  minimumAllowedStopBps: BpsBoundSchema,
  maximumAllowedStopBps: BpsBoundSchema,
  minimumAllowedTargetBps: BpsBoundSchema,
  maximumAllowedTargetBps: BpsBoundSchema,
  evScaleBps: EvScaleBpsSchema,
  maxMultiplierBps: MaxMultiplierBpsSchema,
  maximumFeatureAgeMs: MaxFeatureAgeMsSchema,
  trainSessions: NonNegativeIntegerSchema,
  trainExamples: NonNegativeIntegerSchema,
  sourceModelHash: Sha256Schema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    const expectedDim = featureSetDimension(policy.featureSet)
    if (policy.meansNano.length !== expectedDim) {
      issues.push({
        path: ['meansNano'],
        issue: `meansNano must have length ${expectedDim} for featureSet ${policy.featureSet}`,
      })
    }
    if (policy.stdsNano.length !== expectedDim) {
      issues.push({
        path: ['stdsNano'],
        issue: `stdsNano must have length ${expectedDim} for featureSet ${policy.featureSet}`,
      })
    }
    if (policy.weightsNano.length !== expectedDim) {
      issues.push({
        path: ['weightsNano'],
        issue: `weightsNano must have length ${expectedDim} for featureSet ${policy.featureSet}`,
      })
    }
    if (policy.minimumAllowedStopBps > policy.maximumAllowedStopBps) {
      issues.push({
        path: ['minimumAllowedStopBps'],
        issue: 'minimumAllowedStopBps must not exceed maximumAllowedStopBps',
      })
    }
    if (policy.minimumAllowedTargetBps > policy.maximumAllowedTargetBps) {
      issues.push({
        path: ['minimumAllowedTargetBps'],
        issue: 'minimumAllowedTargetBps must not exceed maximumAllowedTargetBps',
      })
    }
    if (
      policy.mode === JevProbabilityCalibrationMode.DisabledPassthrough &&
      policy.maxMultiplierBps < PASSTHROUGH_MULTIPLIER_BPS
    ) {
      issues.push({
        path: ['maxMultiplierBps'],
        issue: 'maxMultiplierBps must be at least 10000 when mode is DISABLED_PASSTHROUGH',
      })
    }
    return issues
  }),
)
export type JevProbabilityCalibrationPolicy = typeof JevProbabilityCalibrationPolicySchema.Type

export const JevProbabilityCalibrationCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(JevProbabilityCalibrationSide),
  evaluatedAt: UtcSourceTimestampSchema,
  featureObservedAt: UtcSourceTimestampSchema,
  entryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  targetPriceMicros: PositiveMicrosSchema,
  pMin2: UnitIntervalSchema,
  dirGapBps: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  qqqAlignBps: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
})
export type JevProbabilityCalibrationCandidate = typeof JevProbabilityCalibrationCandidateSchema.Type

const JevProbabilityCalibrationDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-probability-calibration-decision.v1'),
  policyHash: Sha256Schema,
  mode: Schema.Enum(JevProbabilityCalibrationMode),
  featureSet: Schema.Enum(JevProbabilityCalibrationFeatureSet),
  symbol: SymbolSchema,
  side: Schema.Enum(JevProbabilityCalibrationSide),
  admitted: Schema.Boolean,
  passthrough: Schema.Boolean,
  sizeMultiplierBps: MultiplierBpsSchema,
  rejectionReasons: Schema.Array(Schema.Enum(JevProbabilityCalibrationRejectionReason)),
  stopBpsNano: Schema.NullOr(NonNegativeIntegerSchema),
  targetBpsNano: Schema.NullOr(NonNegativeIntegerSchema),
  rawRrNano: Schema.NullOr(NonNegativeIntegerSchema),
  calibratedProbabilityNano: Schema.NullOr(ProbabilityNanoSchema),
  effectiveRrNano: Schema.NullOr(NonNegativeIntegerSchema),
  costRNano: Schema.NullOr(NonNegativeIntegerSchema),
  evRNano: Schema.NullOr(Schema.Int),
})

export const JevProbabilityCalibrationDecisionSchema = Schema.Struct({
  ...JevProbabilityCalibrationDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    let consistent = false
    if (decision.passthrough) {
      consistent =
        decision.mode === JevProbabilityCalibrationMode.DisabledPassthrough &&
        decision.admitted &&
        decision.sizeMultiplierBps === PASSTHROUGH_MULTIPLIER_BPS &&
        decision.rejectionReasons.length === 0 &&
        decision.evRNano === null
    } else if (decision.admitted) {
      consistent =
        decision.sizeMultiplierBps > 0 &&
        decision.rejectionReasons.length === 0 &&
        decision.evRNano !== null &&
        decision.evRNano > 0
    } else {
      consistent = decision.sizeMultiplierBps === 0 && decision.rejectionReasons.length > 0
    }
    return consistent && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'probability calibration verdict, multiplier, metrics, and decisionHash must agree' }]
  }),
)
export type JevProbabilityCalibrationDecision = typeof JevProbabilityCalibrationDecisionSchema.Type

const cachedPolicies = new WeakMap<
  object,
  { readonly policy: JevProbabilityCalibrationPolicy; readonly policyHash: string }
>()

export const decodeJevProbabilityCalibrationPolicy = (
  input: unknown,
): Result.Result<JevProbabilityCalibrationPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    JevProbabilityCalibrationPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Jev probability calibration policy is invalid', cause }),
    ),
  )

export const decodeJevProbabilityCalibrationCandidate = (
  input: unknown,
): Result.Result<JevProbabilityCalibrationCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    JevProbabilityCalibrationCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Jev probability calibration candidate is invalid', cause }),
    ),
  )

const isFrozenDataArray = (value: unknown): boolean => Array.isArray(value) && Object.isFrozen(value)

const isDeeplyFrozenPolicy = (input: unknown): input is object => {
  if (typeof input !== 'object' || input === null || !Object.isFrozen(input)) {
    return false
  }
  const candidate = input as {
    readonly meansNano?: unknown
    readonly stdsNano?: unknown
    readonly weightsNano?: unknown
  }
  return (
    isFrozenDataArray(candidate.meansNano) &&
    isFrozenDataArray(candidate.stdsNano) &&
    isFrozenDataArray(candidate.weightsNano)
  )
}

const decodeCachedPolicy = (
  input: unknown,
): Result.Result<
  { readonly policy: JevProbabilityCalibrationPolicy; readonly policyHash: string },
  JevContractError
> => {
  const canCache = isDeeplyFrozenPolicy(input)
  if (canCache) {
    const cached = cachedPolicies.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return decodeJevProbabilityCalibrationPolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash Jev probability calibration policy', cause }),
        ),
        Result.map((policyHash) => {
          const entry = { policy, policyHash }
          if (canCache) {
            cachedPolicies.set(input, entry)
          }
          return entry
        }),
      ),
    ),
  )
}

export const jevProbabilityCalibrationPolicyHash = (
  policy: JevProbabilityCalibrationPolicy,
): Result.Result<string, JevContractError> =>
  decodeCachedPolicy(policy).pipe(Result.map(({ policyHash }) => policyHash))

/**
 * Frozen 2-DOF (`log_raw_rr`, `p_min2`) expanding-window L2-logistic (`C=0.05`) preset anchored to
 * the final verified #17456 OOS fold (`2026-12-18`, 38 prior sessions, 2,560 morning proposals).
 * Cuts OOS ECE from `0.1861` -> `0.0217` (Brier `0.3012` -> `0.2489`).
 * Unchoked v53 @2bp/side: +$160.16/d (SR +4.93, MaxDD $958.60, chop +$210.81/d, bull +$115.13/d).
 */
export const calOnlyV53OosFoldPolicy: JevProbabilityCalibrationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-probability-calibration-policy.v1',
  mode: JevProbabilityCalibrationMode.Enabled,
  featureSet: JevProbabilityCalibrationFeatureSet.CalOnly,
  meansNano: Object.freeze([-625_238_124, 602_886_719]),
  stdsNano: Object.freeze([843_312_169, 196_664_736]),
  weightsNano: Object.freeze([-214_689_945, -52_468_096]),
  interceptNano: -25_253_637,
  targetExtensionMultiplierBps: 15_000,
  rrCapBps: 20_000,
  costRefBps: 4,
  costFloorStopBps: 15,
  minimumAllowedStopBps: 1,
  maximumAllowedStopBps: 2_500,
  minimumAllowedTargetBps: 1,
  maximumAllowedTargetBps: 5_000,
  evScaleBps: 30_000,
  maxMultiplierBps: 15_000,
  maximumFeatureAgeMs: 120_000,
  trainSessions: 38,
  trainExamples: 2_560,
  sourceModelHash: '7a81726b0021fc65d5eb850416f8ecbde3af6c15068ffce355f0c1390e3b99dd',
})

/**
 * Frozen 4-DOF (`dir_gap_bps`, `qqq_align_bps`, `log_raw_rr`, `p_min2`) expanding-window
 * L2-logistic (`C=0.05`) preset anchored to the final verified #17456 OOS fold (`2026-12-18`,
 * 38 prior sessions, 2,560 morning proposals). Cuts OOS ECE from `0.1861` -> `0.0204`
 * (Brier `0.3012` -> `0.2496`). Unchoked v53 @2bp/side: +$142.61/d (SR +4.01, MaxDD $1,495.57).
 */
export const calGapQqqV53OosFoldPolicy: JevProbabilityCalibrationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-probability-calibration-policy.v1',
  mode: JevProbabilityCalibrationMode.Enabled,
  featureSet: JevProbabilityCalibrationFeatureSet.CalGapQqq,
  meansNano: Object.freeze([131_021_122, 97_841_130, -625_238_124, 602_886_719]),
  stdsNano: Object.freeze([1_697_147_237, 903_870_565, 843_312_169, 196_664_736]),
  weightsNano: Object.freeze([58_766_233, 112_534_533, -208_763_763, -38_851_350]),
  interceptNano: -25_274_365,
  targetExtensionMultiplierBps: 15_000,
  rrCapBps: 20_000,
  costRefBps: 4,
  costFloorStopBps: 15,
  minimumAllowedStopBps: 1,
  maximumAllowedStopBps: 2_500,
  minimumAllowedTargetBps: 1,
  maximumAllowedTargetBps: 5_000,
  evScaleBps: 30_000,
  maxMultiplierBps: 15_000,
  maximumFeatureAgeMs: 120_000,
  trainSessions: 38,
  trainExamples: 2_560,
  sourceModelHash: '25b11d80a382c9463abb8675ef48a15baaee1f5058dd2e9473955d7b52f7bef1',
})

/**
 * Identity passthrough preset (`1.0x` = `10_000` bps) that still validates candidate schema,
 * bracket geometry, distance bounds, and non-future timestamps fail-closed.
 */
export const disabledProbabilityCalibrationPolicy: JevProbabilityCalibrationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-probability-calibration-policy.v1',
  mode: JevProbabilityCalibrationMode.DisabledPassthrough,
  featureSet: JevProbabilityCalibrationFeatureSet.CalOnly,
  meansNano: Object.freeze([0, 0]),
  stdsNano: Object.freeze([PARAMETER_SCALE, PARAMETER_SCALE]),
  weightsNano: Object.freeze([0, 0]),
  interceptNano: 0,
  targetExtensionMultiplierBps: 15_000,
  rrCapBps: 20_000,
  costRefBps: 0,
  costFloorStopBps: 15,
  minimumAllowedStopBps: 1,
  maximumAllowedStopBps: 2_500,
  minimumAllowedTargetBps: 1,
  maximumAllowedTargetBps: 5_000,
  evScaleBps: 30_000,
  maxMultiplierBps: PASSTHROUGH_MULTIPLIER_BPS,
  maximumFeatureAgeMs: MAX_FEATURE_AGE_MS,
  trainSessions: 0,
  trainExamples: 0,
  sourceModelHash: FALLBACK_HASH,
})

const registerPreset = (id: string, policy: JevProbabilityCalibrationPolicy) => {
  Result.getOrThrow(decodeJevProbabilityCalibrationPolicy(policy))
  return Object.freeze({
    id,
    policy,
    policyHash: Result.getOrThrow(jevProbabilityCalibrationPolicyHash(policy)),
  })
}

export const jevProbabilityCalibrationPolicyPresets = Object.freeze({
  calOnly: registerPreset('cal-only-v53-oos-20261218', calOnlyV53OosFoldPolicy),
  calGapQqq: registerPreset('cal-gap-qqq-v53-oos-20261218', calGapQqqV53OosFoldPolicy),
  disabled: registerPreset('disabled-passthrough', disabledProbabilityCalibrationPolicy),
})

const finalizeDecision = (
  material: typeof JevProbabilityCalibrationDecisionMaterialSchema.Type,
): JevProbabilityCalibrationDecision => ({
  ...material,
  decisionHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const rawSymbolOrUnknown = (input: unknown): string => {
  if (typeof input === 'object' && input !== null && 'symbol' in input) {
    const candidate = (input as { readonly symbol?: unknown }).symbol
    if (typeof candidate === 'string' && Schema.is(SymbolSchema)(candidate)) return candidate
  }
  return 'UNKNOWN'
}

const rawSideOrLong = (input: unknown): JevProbabilityCalibrationSide => {
  if (typeof input === 'object' && input !== null && 'side' in input) {
    const candidate = (input as { readonly side?: unknown }).side
    if (candidate === JevProbabilityCalibrationSide.Short) return JevProbabilityCalibrationSide.Short
  }
  return JevProbabilityCalibrationSide.Long
}

const clamp = (value: number, min: number, max: number): number => (value < min ? min : value > max ? max : value)

const stableSigmoid = (z: number): number => {
  if (z >= 0) {
    return 1 / (1 + Math.exp(-Math.min(z, MAX_LOGIT_ABS)))
  }
  const ez = Math.exp(Math.max(z, -MAX_LOGIT_ABS))
  return ez / (1 + ez)
}

const safeBigIntToNano = (numerator: bigint, denominator: bigint): number | null => {
  const scaled = (numerator * PARAMETER_SCALE_BIGINT) / denominator
  if (scaled < 0n || scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null
  }
  return Number(scaled)
}

const safeFloatToInt = (value: number, mode: 'round' | 'floor'): number | null => {
  if (!Number.isFinite(value)) return null
  const out = mode === 'floor' ? Math.floor(value) : Math.round(value)
  if (!Number.isSafeInteger(out)) return null
  return out
}

const rejectionDecision = (input: {
  readonly policyHash: string
  readonly mode: JevProbabilityCalibrationMode
  readonly featureSet: JevProbabilityCalibrationFeatureSet
  readonly symbol: string
  readonly side: JevProbabilityCalibrationSide
  readonly reason: JevProbabilityCalibrationRejectionReason
  readonly stopBpsNano?: number | null
  readonly targetBpsNano?: number | null
  readonly rawRrNano?: number | null
  readonly calibratedProbabilityNano?: number | null
  readonly effectiveRrNano?: number | null
  readonly costRNano?: number | null
  readonly evRNano?: number | null
}): JevProbabilityCalibrationDecision =>
  finalizeDecision({
    schemaVersion: 'bayn.jev-probability-calibration-decision.v1',
    policyHash: input.policyHash,
    mode: input.mode,
    featureSet: input.featureSet,
    symbol: input.symbol,
    side: input.side,
    admitted: false,
    passthrough: false,
    sizeMultiplierBps: 0,
    rejectionReasons: [input.reason],
    stopBpsNano: input.stopBpsNano ?? null,
    targetBpsNano: input.targetBpsNano ?? null,
    rawRrNano: input.rawRrNano ?? null,
    calibratedProbabilityNano: input.calibratedProbabilityNano ?? null,
    effectiveRrNano: input.effectiveRrNano ?? null,
    costRNano: input.costRNano ?? null,
    evRNano: input.evRNano ?? null,
  })

/**
 * Pure, deterministic, fail-closed evaluation of causal Jev probability calibration and
 * continuous cost-adjusted EV sizing (`[0, maxMultiplierBps]` bps, capped at `15_000` = `1.5x`).
 *
 * Parity with `FittedMetaLabelModel.score_multiplier()` in
 * `services/bayn/research/src/bayn_research/jev/jev_metalabel_calibration.py`, plus strict
 * bracket geometry, stop/target distance bounds, and nanosecond timestamp causality guards.
 */
export const evaluateJevProbabilityCalibration = (
  rawCandidate: unknown,
  rawPolicy: unknown = calOnlyV53OosFoldPolicy,
): JevProbabilityCalibrationDecision => {
  const decodedPolicy = decodeCachedPolicy(rawPolicy)
  if (Result.isFailure(decodedPolicy)) {
    return rejectionDecision({
      policyHash: FALLBACK_HASH,
      mode: JevProbabilityCalibrationMode.Enabled,
      featureSet: JevProbabilityCalibrationFeatureSet.CalOnly,
      symbol: rawSymbolOrUnknown(rawCandidate),
      side: rawSideOrLong(rawCandidate),
      reason: JevProbabilityCalibrationRejectionReason.InvalidPolicy,
    })
  }
  const { policy, policyHash } = decodedPolicy.success

  const decodedCandidate = decodeJevProbabilityCalibrationCandidate(rawCandidate)
  if (Result.isFailure(decodedCandidate)) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: rawSymbolOrUnknown(rawCandidate),
      side: rawSideOrLong(rawCandidate),
      reason: JevProbabilityCalibrationRejectionReason.InvalidCandidate,
    })
  }
  const candidate = decodedCandidate.success

  const evaluatedNanos = intradayInstantNanos(candidate.evaluatedAt)
  const featureObservedNanos = intradayInstantNanos(candidate.featureObservedAt)
  if (featureObservedNanos > evaluatedNanos) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.FutureFeatureTimestamp,
    })
  }

  const entryMicros = BigInt(candidate.entryPriceMicros)
  const stopMicros = BigInt(candidate.stopPriceMicros)
  const targetMicros = BigInt(candidate.targetPriceMicros)

  const stopDistanceMicros =
    candidate.side === JevProbabilityCalibrationSide.Long ? entryMicros - stopMicros : stopMicros - entryMicros
  const targetDistanceMicros =
    candidate.side === JevProbabilityCalibrationSide.Long ? targetMicros - entryMicros : entryMicros - targetMicros

  if (stopDistanceMicros <= 0n || targetDistanceMicros <= 0n) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.InvalidBracketGeometry,
    })
  }

  const stopBpsNano = safeBigIntToNano(stopDistanceMicros * BPS_SCALE, entryMicros)
  const targetBpsNano = safeBigIntToNano(targetDistanceMicros * BPS_SCALE, entryMicros)
  const rawRrNano = safeBigIntToNano(targetDistanceMicros, stopDistanceMicros)

  if (stopBpsNano === null || targetBpsNano === null || rawRrNano === null) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.InvalidBracketGeometry,
    })
  }

  const stopScaled = stopDistanceMicros * BPS_SCALE
  if (
    stopScaled < entryMicros * BigInt(policy.minimumAllowedStopBps) ||
    stopScaled > entryMicros * BigInt(policy.maximumAllowedStopBps)
  ) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.StopDistanceOutOfBounds,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
    })
  }

  const targetScaled = targetDistanceMicros * BPS_SCALE
  if (
    targetScaled < entryMicros * BigInt(policy.minimumAllowedTargetBps) ||
    targetScaled > entryMicros * BigInt(policy.maximumAllowedTargetBps)
  ) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.TargetDistanceOutOfBounds,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
    })
  }

  if (policy.mode === JevProbabilityCalibrationMode.DisabledPassthrough) {
    return finalizeDecision({
      schemaVersion: 'bayn.jev-probability-calibration-decision.v1',
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      admitted: true,
      passthrough: true,
      sizeMultiplierBps: PASSTHROUGH_MULTIPLIER_BPS,
      rejectionReasons: [],
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
      calibratedProbabilityNano: null,
      effectiveRrNano: null,
      costRNano: null,
      evRNano: null,
    })
  }

  if (evaluatedNanos - featureObservedNanos > millisecondsAsNanos(policy.maximumFeatureAgeMs)) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.StaleFeatureTimestamp,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
    })
  }

  const stopBps = Number(stopDistanceMicros * BPS_SCALE) / Number(entryMicros)
  const targetBps = Number(targetDistanceMicros * BPS_SCALE) / Number(entryMicros)
  if (!Number.isFinite(stopBps) || !Number.isFinite(targetBps) || stopBps <= 0 || targetBps <= 0) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.InvalidBracketGeometry,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
    })
  }

  const rawRr = targetBps / stopBps
  const rrFeature = Math.log(clamp(rawRr, RAW_RR_MIN, RAW_RR_MAX))
  const pFeature = clamp(candidate.pMin2, 0, 1)

  let features: readonly number[]
  if (policy.featureSet === JevProbabilityCalibrationFeatureSet.CalOnly) {
    features = [rrFeature, pFeature]
  } else {
    const dirGapBps = candidate.dirGapBps
    const qqqAlignBps = candidate.qqqAlignBps
    if (
      dirGapBps === undefined ||
      dirGapBps === null ||
      !Number.isFinite(dirGapBps) ||
      qqqAlignBps === undefined ||
      qqqAlignBps === null ||
      !Number.isFinite(qqqAlignBps)
    ) {
      return rejectionDecision({
        policyHash,
        mode: policy.mode,
        featureSet: policy.featureSet,
        symbol: candidate.symbol,
        side: candidate.side,
        reason: JevProbabilityCalibrationRejectionReason.MissingRequiredFeature,
        stopBpsNano,
        targetBpsNano,
        rawRrNano,
      })
    }
    const gapFeature = clamp(dirGapBps, -DIR_GAP_CLAMP_BPS, DIR_GAP_CLAMP_BPS) / DIR_GAP_DIVISOR
    const qqqFeature = clamp(qqqAlignBps, -QQQ_ALIGN_CLAMP_BPS, QQQ_ALIGN_CLAMP_BPS) / QQQ_ALIGN_DIVISOR
    features = [gapFeature, qqqFeature, rrFeature, pFeature]
  }

  let z = policy.interceptNano / PARAMETER_SCALE
  for (let i = 0; i < features.length; i += 1) {
    const xVal = features[i]
    const muNano = policy.meansNano[i]
    const sigmaNano = policy.stdsNano[i]
    const weightNano = policy.weightsNano[i]
    if (xVal === undefined || muNano === undefined || sigmaNano === undefined || weightNano === undefined) {
      return rejectionDecision({
        policyHash,
        mode: policy.mode,
        featureSet: policy.featureSet,
        symbol: candidate.symbol,
        side: candidate.side,
        reason: JevProbabilityCalibrationRejectionReason.InvalidPolicy,
        stopBpsNano,
        targetBpsNano,
        rawRrNano,
      })
    }
    const mu = muNano / PARAMETER_SCALE
    const sigma = sigmaNano / PARAMETER_SCALE
    const weight = weightNano / PARAMETER_SCALE
    z += ((xVal - mu) / sigma) * weight
  }

  const probability = clamp(stableSigmoid(z), 0, 1)
  const rrCap = policy.rrCapBps / BPS_SCALE_NUM
  const targetExtension = policy.targetExtensionMultiplierBps / BPS_SCALE_NUM
  const effectiveRr = Math.min(rrCap, rawRr * targetExtension)
  const costR = policy.costRefBps > 0 ? policy.costRefBps / Math.max(policy.costFloorStopBps, stopBps) : 0
  const evR = probability * effectiveRr - (1 - probability) - costR

  const calibratedProbabilityNano = safeFloatToInt(probability * PARAMETER_SCALE, 'round')
  const effectiveRrNano = safeFloatToInt(effectiveRr * PARAMETER_SCALE, 'round')
  const costRNano = safeFloatToInt(costR * PARAMETER_SCALE, 'round')
  const evRNano = safeFloatToInt(evR * PARAMETER_SCALE, 'round')

  if (
    calibratedProbabilityNano === null ||
    effectiveRrNano === null ||
    costRNano === null ||
    evRNano === null ||
    !Number.isFinite(evR)
  ) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.InvalidCandidate,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
    })
  }

  if (evR <= 0 || evRNano <= 0) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.NonPositiveExpectedValue,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
      calibratedProbabilityNano,
      effectiveRrNano,
      costRNano,
      evRNano,
    })
  }

  const rawMultiplierBps = Math.floor(evR * policy.evScaleBps)
  const sizeMultiplierBps = Math.min(policy.maxMultiplierBps, Math.max(0, rawMultiplierBps))
  if (sizeMultiplierBps <= 0) {
    return rejectionDecision({
      policyHash,
      mode: policy.mode,
      featureSet: policy.featureSet,
      symbol: candidate.symbol,
      side: candidate.side,
      reason: JevProbabilityCalibrationRejectionReason.ZeroQuantizedMultiplier,
      stopBpsNano,
      targetBpsNano,
      rawRrNano,
      calibratedProbabilityNano,
      effectiveRrNano,
      costRNano,
      evRNano,
    })
  }

  return finalizeDecision({
    schemaVersion: 'bayn.jev-probability-calibration-decision.v1',
    policyHash,
    mode: policy.mode,
    featureSet: policy.featureSet,
    symbol: candidate.symbol,
    side: candidate.side,
    admitted: true,
    passthrough: false,
    sizeMultiplierBps,
    rejectionReasons: [],
    stopBpsNano,
    targetBpsNano,
    rawRrNano,
    calibratedProbabilityNano,
    effectiveRrNano,
    costRNano,
    evRNano,
  })
}

/**
 * Exact BigInt downward-quantized whole-increment share scaling for continuous EV meta-sizing.
 * Supports `multiplierBps` in `[0, 15_000]` (`0.0x` to `1.5x`) and optional `maxQuantityAtoms` cap.
 */
export const applyProbabilityCalibrationSizeMultiplier = (input: {
  readonly baseQuantityAtoms: bigint
  readonly quantityIncrementAtoms: bigint
  readonly multiplierBps: number
  readonly maxQuantityAtoms?: bigint
}): bigint => {
  if (
    input.baseQuantityAtoms < 0n ||
    input.quantityIncrementAtoms <= 0n ||
    !Number.isSafeInteger(input.multiplierBps) ||
    input.multiplierBps < 0 ||
    input.multiplierBps > MAX_MULTIPLIER_BPS ||
    (input.maxQuantityAtoms !== undefined && input.maxQuantityAtoms < 0n)
  ) {
    throw new RangeError('Invalid probability calibration size multiplier inputs')
  }
  const scaled = (input.baseQuantityAtoms * BigInt(input.multiplierBps)) / BPS_SCALE
  const bounded =
    input.maxQuantityAtoms !== undefined && scaled > input.maxQuantityAtoms ? input.maxQuantityAtoms : scaled
  return (bounded / input.quantityIncrementAtoms) * input.quantityIncrementAtoms
}

/**
 * Exact BigInt downward-quantized per-trade risk budget scaling clamped to optional remaining
 * aggregate open risk, matching `_compute_headroom()` in `jev_metalabel_calibration.py`.
 */
export const scaleRiskBudgetMicrosByCalibrationMultiplier = (input: {
  readonly baseRiskBudgetMicros: bigint
  readonly multiplierBps: number
  readonly remainingOpenRiskMicros?: bigint
}): bigint => {
  if (
    input.baseRiskBudgetMicros < 0n ||
    !Number.isSafeInteger(input.multiplierBps) ||
    input.multiplierBps < 0 ||
    input.multiplierBps > MAX_MULTIPLIER_BPS ||
    (input.remainingOpenRiskMicros !== undefined && input.remainingOpenRiskMicros < 0n)
  ) {
    throw new RangeError('Invalid probability calibration risk budget scaling inputs')
  }
  const scaled = (input.baseRiskBudgetMicros * BigInt(input.multiplierBps)) / BPS_SCALE
  if (input.remainingOpenRiskMicros !== undefined && scaled > input.remainingOpenRiskMicros) {
    return input.remainingOpenRiskMicros
  }
  return scaled
}

/**
 * Computes raw Jev `p_min2 = min(setupConfirmedNoul, stopInvalidatesNoul)` with strict unit bounds.
 */
export const computeJevPMin2 = (
  setupConfirmedNoul: number,
  stopInvalidatesNoul: number,
): Result.Result<number, JevContractError> => {
  if (
    !Number.isFinite(setupConfirmedNoul) ||
    !Number.isFinite(stopInvalidatesNoul) ||
    setupConfirmedNoul < 0 ||
    setupConfirmedNoul > 1 ||
    stopInvalidatesNoul < 0 ||
    stopInvalidatesNoul > 1
  ) {
    return Result.fail(new JevContractError({ message: 'Jev noul probabilities must be finite values in [0, 1]' }))
  }
  return Result.succeed(Math.min(setupConfirmedNoul, stopInvalidatesNoul))
}

/**
 * Computes causal directional overnight gap in basis points:
 * `direction * ((sessionOpen - previousRthClose) / previousRthClose) * 10_000`.
 */
export const computeCausalDirectionalGapBps = (input: {
  readonly side: JevProbabilityCalibrationSide
  readonly sessionOpenPriceMicros: bigint
  readonly previousRthClosePriceMicros: bigint
}): Result.Result<number, JevContractError> => {
  if (input.sessionOpenPriceMicros <= 0n || input.previousRthClosePriceMicros <= 0n) {
    return Result.fail(new JevContractError({ message: 'Gap reference prices must be strictly positive micros' }))
  }
  const direction = input.side === JevProbabilityCalibrationSide.Long ? 1 : -1
  const delta = input.sessionOpenPriceMicros - input.previousRthClosePriceMicros
  const gapBps = (direction * Number(delta) * BPS_SCALE_NUM) / Number(input.previousRthClosePriceMicros)
  if (!Number.isFinite(gapBps)) {
    return Result.fail(new JevContractError({ message: 'Computed directional gap bps is non-finite' }))
  }
  return Result.succeed(gapBps)
}

/**
 * Computes causal QQQ alignment vs cumulative intraday VWAP in basis points:
 * `direction * ((qqqClose - qqqCumulativeVwap) / qqqCumulativeVwap) * 10_000`.
 */
export const computeCausalQqqAlignBps = (input: {
  readonly side: JevProbabilityCalibrationSide
  readonly qqqClosePriceMicros: bigint
  readonly qqqCumulativeVwapMicros: bigint
}): Result.Result<number, JevContractError> => {
  if (input.qqqClosePriceMicros <= 0n || input.qqqCumulativeVwapMicros <= 0n) {
    return Result.fail(new JevContractError({ message: 'QQQ alignment prices must be strictly positive micros' }))
  }
  const direction = input.side === JevProbabilityCalibrationSide.Long ? 1 : -1
  const delta = input.qqqClosePriceMicros - input.qqqCumulativeVwapMicros
  const alignBps = (direction * Number(delta) * BPS_SCALE_NUM) / Number(input.qqqCumulativeVwapMicros)
  if (!Number.isFinite(alignBps)) {
    return Result.fail(new JevContractError({ message: 'Computed QQQ alignment bps is non-finite' }))
  }
  return Result.succeed(alignBps)
}
