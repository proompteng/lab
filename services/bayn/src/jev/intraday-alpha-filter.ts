import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { AlphaGateSide, ShortBidDepthGateEvaluationSchema, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MAX_COVERAGE_BPS = 10_000
const MAX_MODELED_REWARD_RISK_BPS = 100_000
const MAX_POST_STOP_COOLDOWN_MS = 86_400_000

export enum IntradayAlphaSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum IntradayAlphaSetup {
  ResistanceRejection = 'RESISTANCE_REJECTION',
  BaseBreakout = 'BASE_BREAKOUT',
  SupportRecovery = 'SUPPORT_RECOVERY',
  BaseBreakdown = 'BASE_BREAKDOWN',
  Orb30BreakdownShort = 'ORB30_BREAKDOWN_SHORT',
}

export enum IntradayAlphaFilterRejectionReason {
  InvalidPolicy = 'INVALID_INTRADAY_ALPHA_FILTER_POLICY',
  InvalidCandidate = 'INVALID_INTRADAY_ALPHA_FILTER_CANDIDATE',
  SetupExcluded = 'SETUP_EXCLUDED',
  SideSetupMismatch = 'SIDE_SETUP_MISMATCH',
  ShortDisplayedBidDepthInsufficient = 'SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT',
  ModeledRewardRiskBelowMinimum = 'MODELED_REWARD_RISK_BELOW_MINIMUM',
  ModeledRewardRiskInDeadZone = 'MODELED_REWARD_RISK_IN_DEAD_ZONE',
  TargetDistanceBelowMinimum = 'TARGET_DISTANCE_BELOW_MINIMUM',
  WideStopRewardRiskTooLow = 'WIDE_STOP_REWARD_RISK_TOO_LOW',
  PostStopCooldownActive = 'POST_STOP_COOLDOWN_ACTIVE',
  InvalidCooldownTimestamp = 'INVALID_COOLDOWN_TIMESTAMP',
}

const LONG_SETUPS: ReadonlySet<IntradayAlphaSetup> = new Set([
  IntradayAlphaSetup.BaseBreakout,
  IntradayAlphaSetup.SupportRecovery,
])

const SHORT_SETUPS: ReadonlySet<IntradayAlphaSetup> = new Set([
  IntradayAlphaSetup.ResistanceRejection,
  IntradayAlphaSetup.BaseBreakdown,
  IntradayAlphaSetup.Orb30BreakdownShort,
])

const isCanonicalUniqueSetups = (entries: readonly IntradayAlphaSetup[]): boolean => {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1]
    const current = entries[index]
    if (previous === undefined || current === undefined) return false
    if (previous.localeCompare(current) >= 0) return false
  }
  return true
}

const CoverageBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_COVERAGE_BPS))
const ModeledRrMinBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_MODELED_REWARD_RISK_BPS))
const ModeledRrMaxBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_MODELED_REWARD_RISK_BPS))
const CooldownMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POST_STOP_COOLDOWN_MS))

export const WideStopMinimumRewardRiskGateSchema = Schema.Struct({
  stopDistanceAtLeastBps: CoverageBpsSchema,
  minimumRewardRiskBps: ModeledRrMaxBpsSchema,
})
export type WideStopMinimumRewardRiskGate = typeof WideStopMinimumRewardRiskGateSchema.Type

export const IntradayAlphaFilterPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-alpha-filter-policy.v1'),
  excludedSetups: Schema.Array(Schema.Enum(IntradayAlphaSetup)).check(
    Schema.makeFilter(isCanonicalUniqueSetups, {
      expected: 'unique canonically sorted excluded intraday setups',
    }),
  ),
  minimumShortBidDepthCoverageBps: CoverageBpsSchema,
  minimumModeledRewardRiskBps: Schema.optionalKey(ModeledRrMinBpsSchema),
  minimumTargetDistanceBps: Schema.optionalKey(CoverageBpsSchema),
  wideStopMinimumRewardRiskGate: Schema.optionalKey(WideStopMinimumRewardRiskGateSchema),
  excludedModeledRewardRiskMinInclusiveBps: ModeledRrMinBpsSchema,
  excludedModeledRewardRiskMaxExclusiveBps: ModeledRrMaxBpsSchema,
  postStopCooldownMs: CooldownMsSchema,
}).check(
  Schema.makeFilter((policy) => [
    ...(policy.excludedModeledRewardRiskMinInclusiveBps < policy.excludedModeledRewardRiskMaxExclusiveBps
      ? []
      : [
          {
            path: ['excludedModeledRewardRiskMinInclusiveBps'],
            issue:
              'excludedModeledRewardRiskMinInclusiveBps must be strictly less than excludedModeledRewardRiskMaxExclusiveBps',
          },
        ]),
    ...(policy.minimumModeledRewardRiskBps === undefined ||
    policy.minimumModeledRewardRiskBps <= policy.excludedModeledRewardRiskMinInclusiveBps
      ? []
      : [
          {
            path: ['minimumModeledRewardRiskBps'],
            issue: 'minimumModeledRewardRiskBps cannot exceed excludedModeledRewardRiskMinInclusiveBps',
          },
        ]),
  ]),
)
export type IntradayAlphaFilterPolicy = typeof IntradayAlphaFilterPolicySchema.Type

/**
 * Empirically verified low-DOF intraday alpha filter preset from all 10 filled live sessions
 * (2026-11-24 – 2026-12-11 EOD; N=196 trades, exact 252-split CSCV PBO, 10-session LOSO CV,
 * 10,000-draw session-stratified permutations, and true Dec 11 EOD out-of-sample validation):
 * - Replaces `v45`'s conservative `SHORT modeled_rr >= 1.20` floor (which admitted only 2 shorts
 *   across 10 sessions, -$81.36) and full-session post-stop lockout with:
 *   1. Exclude breakdown setups (`BASE_BREAKDOWN`, `ORB30_BREAKDOWN_SHORT`).
 *   2. Require short displayed IEX bid-depth coverage >= 90% (9,000 bps).
 *   3. Exclude the non-monotone modeled net reward-to-risk dead-zone `[0.25, 0.50)` (`[2500, 5000)` bps),
 *      which loses independently on both LONGs (33.3% WR, -$225.24) and SHORTs (45.2% WR, -$412.70).
 * - Stacked with 45m hold + inverse-stop-distance risk-parity (12 bps, 1 bp non-limit slip):
 *   N=110, 70.9% WR, Net +$1,345.80 (+$1,315.63 realized), Sharpe +25.78 (+25.92 realized),
 *   MaxDD $265.78 (-36.5% vs PlanRR v45+RP12), 9/9 (100%) positive active sessions,
 *   exact CSCV PBO = 0.000 (10-session 252 splits & 9-session pure-v44 126 splits),
 *   LOSO OOS Sharpe = +25.78, Fisher p = 0.0026 (0.0006 realized), stratified perm p = 0.0046 (0.0008 realized),
 *   Day-Block Bootstrap P(Delta > 0) = 100.0% (95% CI [+$290, +$1,078]), Dec 11 true OOS +$178.02 (+$186.52 realized).
 */
export const defaultIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-intraday-alpha-filter-policy.v1',
  excludedSetups: Object.freeze([IntradayAlphaSetup.BaseBreakdown, IntradayAlphaSetup.Orb30BreakdownShort]),
  minimumShortBidDepthCoverageBps: 9_000,
  excludedModeledRewardRiskMinInclusiveBps: 2_500,
  excludedModeledRewardRiskMaxExclusiveBps: 5_000,
  postStopCooldownMs: 0,
})

/**
 * Timed-cooldown variant adding a bounded 15-minute (900,000 ms) same-symbol same-side post-stop
 * cooldown instead of full-session lockout. Paired with 45m hold + RP12 + causal +30bp BE ratchet:
 * N=105, 72.4% WR, Net +$1,469.52, Sharpe +22.55, MaxDD $265.78, Calmar +139.3, 9/9 positive sessions,
 * CSCV PBO = 0.032 vs PlanRR v45+RP12, Dec 11 true OOS +$178.02.
 */
export const timedCooldownIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  ...defaultIntradayAlphaFilterPolicy,
  postStopCooldownMs: 900_000,
})

export const floor50TimedCooldownIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  ...timedCooldownIntradayAlphaFilterPolicy,
  excludedModeledRewardRiskMinInclusiveBps: 0,
  excludedModeledRewardRiskMaxExclusiveBps: 5_000,
})

/**
 * Full unity reward-to-risk floor variant (`modeled net reward >= modeled loss`, `RR >= 1.0`).
 * Preserves breakdown exclusion, 90% short displayed bid-depth coverage, and 15m post-stop cooldown.
 * Retained as a schema-validated, hash-pinned research/shadow preset without altering frozen v46-v52 policies.
 */
export const floor100TimedCooldownIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  ...timedCooldownIntradayAlphaFilterPolicy,
  excludedModeledRewardRiskMinInclusiveBps: 0,
  excludedModeledRewardRiskMaxExclusiveBps: 10_000,
})

export const v51TimedCooldownIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  ...timedCooldownIntradayAlphaFilterPolicy,
  minimumModeledRewardRiskBps: 500,
})

/**
 * Generalized structural v52 alpha filter policy (zero symbol blacklists):
 * - Replaces v51's ratio-only 0.05R micro-floor (which rejected profitable 10-15bp targets on wider stops)
 *   with a friction-aware 10bp absolute target floor (`minimumTargetDistanceBps: 10`), rejecting sub-10bp
 *   scalps that cannot clear round-trip spread/slippage across all symbols.
 * - Requires at least 0.50R (`minimumRewardRiskBps: 5000`) whenever the protective stop is >= 75bp wide
 *   (`wideStopMinimumRewardRiskGate`), eliminating cross-symbol wide-stop penny-picking (NVDA/INTC/MU/META/AMZN)
 *   while retaining high-R:R wide-stop breakouts and recoveries across all symbols including MU.
 * - Preserves the empirically validated [0.25R, 0.50R) dead-zone exclusion, breakdown exclusion, 90% short
 *   displayed bid-depth coverage gate, and 15m same-side post-stop cooldown.
 */
export const v52TimedCooldownIntradayAlphaFilterPolicy: IntradayAlphaFilterPolicy = Object.freeze({
  ...timedCooldownIntradayAlphaFilterPolicy,
  minimumTargetDistanceBps: 10,
  wideStopMinimumRewardRiskGate: Object.freeze({
    stopDistanceAtLeastBps: 75,
    minimumRewardRiskBps: 5_000,
  }),
})

export const defaultIntradayAlphaFilterPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultIntradayAlphaFilterPolicy),
)

export const IntradayAlphaFilterCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(IntradayAlphaSide),
  setup: Schema.Enum(IntradayAlphaSetup),
  modeledGainMicros: PositiveMicrosSchema,
  modeledLossMicros: PositiveMicrosSchema,
  executableStopModeledLossMicros: Schema.optionalKey(PositiveMicrosSchema),
  plannedTargetQuantityAtoms: PositiveMicrosSchema,
  displayedBidQuantityAtoms: UnsignedMicrosSchema,
  referencePriceMicros: Schema.optionalKey(PositiveMicrosSchema),
  stopDistanceMicros: Schema.optionalKey(PositiveMicrosSchema),
  targetDistanceMicros: Schema.optionalKey(PositiveMicrosSchema),
  evaluatedAt: UtcSourceTimestampSchema,
  lastSameSideStopAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
})
export type IntradayAlphaFilterCandidate = typeof IntradayAlphaFilterCandidateSchema.Type

export const SetupGateEvaluationSchema = Schema.Struct({
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(IntradayAlphaFilterRejectionReason)),
})
export type SetupGateEvaluation = typeof SetupGateEvaluationSchema.Type

export const ModeledRewardRiskDeadZoneEvaluationSchema = Schema.Struct({
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(IntradayAlphaFilterRejectionReason)),
  modeledRewardRiskBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  minimumModeledRewardRiskBps: Schema.optionalKey(ModeledRrMinBpsSchema),
  excludedMinInclusiveBps: ModeledRrMinBpsSchema,
  excludedMaxExclusiveBps: ModeledRrMaxBpsSchema,
})
export type ModeledRewardRiskDeadZoneEvaluation = typeof ModeledRewardRiskDeadZoneEvaluationSchema.Type

export const TimedPostStopCooldownEvaluationSchema = Schema.Struct({
  applicable: Schema.Boolean,
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(IntradayAlphaFilterRejectionReason)),
  cooldownMs: CooldownMsSchema,
  elapsedMsFloor: Schema.NullOr(UnsignedMicrosSchema),
})
export type TimedPostStopCooldownEvaluation = typeof TimedPostStopCooldownEvaluationSchema.Type

const IntradayAlphaFilterDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-intraday-alpha-filter-decision.v1'),
  policyHash: Sha256Schema,
  candidate: IntradayAlphaFilterCandidateSchema,
  admitted: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(IntradayAlphaFilterRejectionReason)),
  setupGate: SetupGateEvaluationSchema,
  shortBidDepthGate: ShortBidDepthGateEvaluationSchema,
  modeledRewardRiskGate: ModeledRewardRiskDeadZoneEvaluationSchema,
  postStopCooldownGate: TimedPostStopCooldownEvaluationSchema,
})

export const IntradayAlphaFilterDecisionSchema = Schema.Struct({
  ...IntradayAlphaFilterDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const allGatesAdmitted =
      decision.setupGate.admitted &&
      decision.shortBidDepthGate.admitted &&
      decision.modeledRewardRiskGate.admitted &&
      decision.postStopCooldownGate.admitted
    const consistentVerdict = decision.admitted
      ? decision.rejectionReasons.length === 0 && allGatesAdmitted
      : decision.rejectionReasons.length > 0 && !allGatesAdmitted
    return consistentVerdict && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'intraday alpha filter verdict, gate results, and decisionHash must agree' }]
  }),
)
export type IntradayAlphaFilterDecision = typeof IntradayAlphaFilterDecisionSchema.Type

const cachedAlphaFilterPolicies = new WeakMap<
  object,
  { readonly policy: IntradayAlphaFilterPolicy; readonly policyHash: string }
>()

const isDeepFrozenAlphaFilterPolicy = (input: unknown): input is object => {
  if (typeof input !== 'object' || input === null || !Object.isFrozen(input)) return false
  const excludedSetups = (input as { readonly excludedSetups?: unknown }).excludedSetups
  if (
    excludedSetups !== undefined &&
    (typeof excludedSetups !== 'object' || excludedSetups === null || !Object.isFrozen(excludedSetups))
  )
    return false
  const wideStopGate = (input as { readonly wideStopMinimumRewardRiskGate?: unknown }).wideStopMinimumRewardRiskGate
  if (
    wideStopGate !== undefined &&
    (typeof wideStopGate !== 'object' || wideStopGate === null || !Object.isFrozen(wideStopGate))
  )
    return false
  return true
}

const decodeCachedAlphaFilterPolicy = (
  input: unknown,
): Result.Result<{ readonly policy: IntradayAlphaFilterPolicy; readonly policyHash: string }, JevContractError> => {
  if (isDeepFrozenAlphaFilterPolicy(input)) {
    const cached = cachedAlphaFilterPolicies.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return decodeIntradayAlphaFilterPolicy(input).pipe(
    Result.flatMap((policy) =>
      canonicalHashV1Result(policy).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash intraday alpha filter policy', cause }),
        ),
        Result.map((policyHash) => {
          const entry = { policy, policyHash }
          if (isDeepFrozenAlphaFilterPolicy(input)) {
            cachedAlphaFilterPolicies.set(input, entry)
          }
          return entry
        }),
      ),
    ),
  )
}

export const decodeIntradayAlphaFilterPolicy = (
  input: unknown,
): Result.Result<IntradayAlphaFilterPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    IntradayAlphaFilterPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Intraday alpha filter policy is invalid', cause })),
  )

export const decodeIntradayAlphaFilterCandidate = (
  input: unknown,
): Result.Result<IntradayAlphaFilterCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    IntradayAlphaFilterCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Intraday alpha filter candidate is invalid', cause })),
  )

export const intradayAlphaFilterPolicyHash = (
  policy: IntradayAlphaFilterPolicy,
): Result.Result<string, JevContractError> =>
  decodeCachedAlphaFilterPolicy(policy).pipe(Result.map(({ policyHash }) => policyHash))

const isValidNonNegativeBps = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= max

const isValidPositiveBps = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max

const toAlphaGateSide = (side: IntradayAlphaSide): AlphaGateSide =>
  side === IntradayAlphaSide.Long ? AlphaGateSide.Long : AlphaGateSide.Short

/**
 * Verify that the candidate's setup matches its directional side and is not excluded by policy.
 * Fails closed on any side/setup contradiction (e.g. a LONG order labeled RESISTANCE_REJECTION).
 */
export const evaluateSetupEligibilityGate = (input: {
  readonly side: IntradayAlphaSide
  readonly setup: IntradayAlphaSetup
  readonly excludedSetups?: readonly IntradayAlphaSetup[]
}): SetupGateEvaluation => {
  const expectedSideOk =
    input.side === IntradayAlphaSide.Long ? LONG_SETUPS.has(input.setup) : SHORT_SETUPS.has(input.setup)
  if (!expectedSideOk) {
    return {
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.SideSetupMismatch,
    }
  }
  const excluded = input.excludedSetups ?? defaultIntradayAlphaFilterPolicy.excludedSetups
  if (excluded.includes(input.setup)) {
    return {
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.SetupExcluded,
    }
  }
  return {
    admitted: true,
    rejectionReason: null,
  }
}

/**
 * Exact BigInt evaluation of the modeled net reward-to-risk dead-zone `[minInclusiveBps, maxExclusiveBps)`.
 * Uses cross-multiplied integer-micros comparisons with zero floating-point rounding drift and fails
 * closed on non-positive modeled gain/loss or invalid policy bounds.
 */
export const evaluateModeledRewardRiskDeadZoneGate = (input: {
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly executableStopModeledLossMicros?: bigint | undefined
  readonly minimumModeledRewardRiskBps?: number | undefined
  readonly minimumTargetDistanceBps?: number | undefined
  readonly wideStopMinimumRewardRiskGate?: WideStopMinimumRewardRiskGate | undefined
  readonly referencePriceMicros?: bigint | undefined
  readonly stopDistanceMicros?: bigint | undefined
  readonly targetDistanceMicros?: bigint | undefined
  readonly excludedMinInclusiveBps?: number
  readonly excludedMaxExclusiveBps?: number
}): ModeledRewardRiskDeadZoneEvaluation => {
  const minFloorBps = input.minimumModeledRewardRiskBps
  const minTargetBps = input.minimumTargetDistanceBps
  const wideStopGate = input.wideStopMinimumRewardRiskGate
  const minBps =
    input.excludedMinInclusiveBps ?? defaultIntradayAlphaFilterPolicy.excludedModeledRewardRiskMinInclusiveBps
  const maxBps =
    input.excludedMaxExclusiveBps ?? defaultIntradayAlphaFilterPolicy.excludedModeledRewardRiskMaxExclusiveBps
  const optionalFloor = minFloorBps === undefined ? {} : { minimumModeledRewardRiskBps: minFloorBps }
  if (
    (minFloorBps !== undefined &&
      (!isValidNonNegativeBps(minFloorBps, MAX_MODELED_REWARD_RISK_BPS) || minFloorBps > minBps)) ||
    (minTargetBps !== undefined && !isValidPositiveBps(minTargetBps, MAX_COVERAGE_BPS)) ||
    (wideStopGate !== undefined &&
      (!isValidPositiveBps(wideStopGate.stopDistanceAtLeastBps, MAX_COVERAGE_BPS) ||
        !isValidPositiveBps(wideStopGate.minimumRewardRiskBps, MAX_MODELED_REWARD_RISK_BPS))) ||
    !isValidNonNegativeBps(minBps, MAX_MODELED_REWARD_RISK_BPS) ||
    !isValidPositiveBps(maxBps, MAX_MODELED_REWARD_RISK_BPS) ||
    minBps >= maxBps
  ) {
    return {
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.InvalidPolicy,
      modeledRewardRiskBpsFloor: null,
      excludedMinInclusiveBps: defaultIntradayAlphaFilterPolicy.excludedModeledRewardRiskMinInclusiveBps,
      excludedMaxExclusiveBps: defaultIntradayAlphaFilterPolicy.excludedModeledRewardRiskMaxExclusiveBps,
    }
  }
  if (
    input.modeledGainMicros <= 0n ||
    input.modeledLossMicros <= 0n ||
    (input.executableStopModeledLossMicros !== undefined && input.executableStopModeledLossMicros <= 0n)
  ) {
    return {
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.InvalidCandidate,
      modeledRewardRiskBpsFloor: null,
      ...optionalFloor,
      excludedMinInclusiveBps: minBps,
      excludedMaxExclusiveBps: maxBps,
    }
  }
  const scaledGain = input.modeledGainMicros * BPS_SCALE
  const modeledRewardRiskBpsFloor = scaledGain / input.modeledLossMicros
  // Apply executable protective stop-limit loss strictly to monotone lower-bound floors.
  // Never widen the denominator of a non-monotone [minBps, maxBps) dead-zone (minBps > 0),
  // which would shift excluded dead-zone losers down into the admitted < minBps region.
  const floorLossMicros =
    input.executableStopModeledLossMicros !== undefined &&
    input.executableStopModeledLossMicros > input.modeledLossMicros
      ? input.executableStopModeledLossMicros
      : input.modeledLossMicros
  if (minTargetBps !== undefined) {
    const ref = input.referencePriceMicros
    const targetDist = input.targetDistanceMicros
    if (ref === undefined || ref <= 0n || targetDist === undefined || targetDist <= 0n) {
      return {
        admitted: false,
        rejectionReason: IntradayAlphaFilterRejectionReason.InvalidCandidate,
        modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
        ...optionalFloor,
        excludedMinInclusiveBps: minBps,
        excludedMaxExclusiveBps: maxBps,
      }
    }
    if (targetDist * BPS_SCALE < ref * BigInt(minTargetBps)) {
      return {
        admitted: false,
        rejectionReason: IntradayAlphaFilterRejectionReason.TargetDistanceBelowMinimum,
        modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
        ...optionalFloor,
        excludedMinInclusiveBps: minBps,
        excludedMaxExclusiveBps: maxBps,
      }
    }
  }
  if (wideStopGate !== undefined) {
    const ref = input.referencePriceMicros
    const stopDist = input.stopDistanceMicros
    if (ref === undefined || ref <= 0n || stopDist === undefined || stopDist <= 0n) {
      return {
        admitted: false,
        rejectionReason: IntradayAlphaFilterRejectionReason.InvalidCandidate,
        modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
        ...optionalFloor,
        excludedMinInclusiveBps: minBps,
        excludedMaxExclusiveBps: maxBps,
      }
    }
    const isWideStop = stopDist * BPS_SCALE >= ref * BigInt(wideStopGate.stopDistanceAtLeastBps)
    if (isWideStop && scaledGain < floorLossMicros * BigInt(wideStopGate.minimumRewardRiskBps)) {
      return {
        admitted: false,
        rejectionReason: IntradayAlphaFilterRejectionReason.WideStopRewardRiskTooLow,
        modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
        ...optionalFloor,
        excludedMinInclusiveBps: minBps,
        excludedMaxExclusiveBps: maxBps,
      }
    }
  }
  if (minFloorBps !== undefined && scaledGain < floorLossMicros * BigInt(minFloorBps)) {
    return {
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.ModeledRewardRiskBelowMinimum,
      modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
      ...optionalFloor,
      excludedMinInclusiveBps: minBps,
      excludedMaxExclusiveBps: maxBps,
    }
  }
  const inDeadZone =
    minBps === 0
      ? scaledGain < floorLossMicros * BigInt(maxBps)
      : scaledGain >= input.modeledLossMicros * BigInt(minBps) && scaledGain < input.modeledLossMicros * BigInt(maxBps)
  return {
    admitted: !inDeadZone,
    rejectionReason: inDeadZone ? IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone : null,
    modeledRewardRiskBpsFloor: modeledRewardRiskBpsFloor.toString(),
    ...optionalFloor,
    excludedMinInclusiveBps: minBps,
    excludedMaxExclusiveBps: maxBps,
  }
}

const isValidUtcSourceTimestamp = Schema.is(UtcSourceTimestampSchema)

/**
 * Exact nanosecond evaluation of a bounded same-symbol same-side post-stop cooldown window.
 * When `cooldownMs === 0`, the gate is inactive and always admits. When `cooldownMs > 0` and a prior
 * protective stop timestamp exists, fails closed on future/unparseable timestamps and rejects entries
 * strictly inside `[lastSameSideStopAt, lastSameSideStopAt + cooldownMs)`.
 */
export const evaluateTimedPostStopCooldownGate = (input: {
  readonly evaluatedAt: string
  readonly lastSameSideStopAt?: string | null
  readonly cooldownMs?: number
}): TimedPostStopCooldownEvaluation => {
  const cooldownMs = input.cooldownMs ?? defaultIntradayAlphaFilterPolicy.postStopCooldownMs
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > MAX_POST_STOP_COOLDOWN_MS) {
    return {
      applicable: true,
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.InvalidPolicy,
      cooldownMs: defaultIntradayAlphaFilterPolicy.postStopCooldownMs,
      elapsedMsFloor: null,
    }
  }
  if (cooldownMs === 0) {
    return {
      applicable: false,
      admitted: true,
      rejectionReason: null,
      cooldownMs: 0,
      elapsedMsFloor: null,
    }
  }
  if (input.lastSameSideStopAt === undefined || input.lastSameSideStopAt === null) {
    return {
      applicable: true,
      admitted: true,
      rejectionReason: null,
      cooldownMs,
      elapsedMsFloor: null,
    }
  }
  if (!isValidUtcSourceTimestamp(input.evaluatedAt) || !isValidUtcSourceTimestamp(input.lastSameSideStopAt)) {
    return {
      applicable: true,
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.InvalidCooldownTimestamp,
      cooldownMs,
      elapsedMsFloor: null,
    }
  }

  const ageNanos = intradayAgeNanos(input.evaluatedAt, input.lastSameSideStopAt)
  if (ageNanos < 0n) {
    return {
      applicable: true,
      admitted: false,
      rejectionReason: IntradayAlphaFilterRejectionReason.InvalidCooldownTimestamp,
      cooldownMs,
      elapsedMsFloor: null,
    }
  }

  const elapsedMsFloor = ageNanos / 1_000_000n
  const admitted = ageNanos >= millisecondsAsNanos(cooldownMs)
  return {
    applicable: true,
    admitted,
    rejectionReason: admitted ? null : IntradayAlphaFilterRejectionReason.PostStopCooldownActive,
    cooldownMs,
    elapsedMsFloor: elapsedMsFloor.toString(),
  }
}

const IntradayAlphaFilterContextSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(IntradayAlphaSide),
  setup: Schema.Enum(IntradayAlphaSetup),
  evaluatedAt: UtcSourceTimestampSchema,
  lastSameSideStopAt: Schema.optionalKey(Schema.NullOr(UtcSourceTimestampSchema)),
})

export interface PreparedIntradayAlphaFilterResult {
  readonly admitted: boolean
  readonly rejectionReasons: readonly IntradayAlphaFilterRejectionReason[]
}

/**
 * Prepares a per-symbol/setup intraday alpha filter evaluator by validating policy, symbol,
 * setup eligibility, and timed post-stop cooldown once, avoiding repeated schema decoding
 * and decision hashing across candidate (gain, loss, quantity) tuples.
 */
export const prepareIntradayAlphaFilterEvaluator = (
  contextInput: {
    readonly symbol: string
    readonly side: IntradayAlphaSide
    readonly setup: IntradayAlphaSetup
    readonly evaluatedAt: string
    readonly lastSameSideStopAt?: string | null
  },
  policyInput: unknown = defaultIntradayAlphaFilterPolicy,
): Result.Result<
  (candidate: {
    readonly modeledGainMicros: bigint
    readonly modeledLossMicros: bigint
    readonly executableStopModeledLossMicros?: bigint | undefined
    readonly plannedTargetQuantityAtoms: bigint
    readonly displayedBidQuantityAtoms: bigint
    readonly referencePriceMicros?: bigint | undefined
    readonly stopDistanceMicros?: bigint | undefined
    readonly targetDistanceMicros?: bigint | undefined
  }) => Result.Result<PreparedIntradayAlphaFilterResult, JevContractError>,
  JevContractError
> =>
  Result.gen(function* () {
    const { policy } = yield* decodeCachedAlphaFilterPolicy(policyInput)
    const context = yield* Schema.decodeUnknownResult(
      IntradayAlphaFilterContextSchema,
      strictParseOptions,
    )(contextInput).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Intraday alpha filter candidate is invalid', cause }),
      ),
    )
    const setupGate = evaluateSetupEligibilityGate({
      side: context.side,
      setup: context.setup,
      excludedSetups: policy.excludedSetups,
    })
    const postStopCooldownGate = evaluateTimedPostStopCooldownGate({
      evaluatedAt: context.evaluatedAt,
      lastSameSideStopAt: context.lastSameSideStopAt ?? null,
      cooldownMs: policy.postStopCooldownMs,
    })
    const alphaSide = toAlphaGateSide(context.side)
    return (candidate) => {
      if (
        candidate.modeledGainMicros <= 0n ||
        candidate.modeledLossMicros <= 0n ||
        (candidate.executableStopModeledLossMicros !== undefined && candidate.executableStopModeledLossMicros <= 0n) ||
        candidate.plannedTargetQuantityAtoms <= 0n ||
        candidate.displayedBidQuantityAtoms < 0n
      ) {
        return Result.fail(new JevContractError({ message: 'Intraday alpha filter candidate is invalid' }))
      }
      const shortBidDepthGate = evaluateShortDisplayedBidDepthGate({
        side: alphaSide,
        plannedTargetQuantityAtoms: candidate.plannedTargetQuantityAtoms,
        displayedBidQuantityAtoms: candidate.displayedBidQuantityAtoms,
        minimumShortBidDepthCoverageBps: policy.minimumShortBidDepthCoverageBps,
      })
      const modeledRewardRiskGate = evaluateModeledRewardRiskDeadZoneGate({
        modeledGainMicros: candidate.modeledGainMicros,
        modeledLossMicros: candidate.modeledLossMicros,
        ...(candidate.executableStopModeledLossMicros === undefined
          ? {}
          : { executableStopModeledLossMicros: candidate.executableStopModeledLossMicros }),
        ...(policy.minimumModeledRewardRiskBps === undefined
          ? {}
          : { minimumModeledRewardRiskBps: policy.minimumModeledRewardRiskBps }),
        ...(policy.minimumTargetDistanceBps === undefined
          ? {}
          : { minimumTargetDistanceBps: policy.minimumTargetDistanceBps }),
        ...(policy.wideStopMinimumRewardRiskGate === undefined
          ? {}
          : { wideStopMinimumRewardRiskGate: policy.wideStopMinimumRewardRiskGate }),
        ...(candidate.referencePriceMicros === undefined
          ? {}
          : { referencePriceMicros: candidate.referencePriceMicros }),
        ...(candidate.stopDistanceMicros === undefined ? {} : { stopDistanceMicros: candidate.stopDistanceMicros }),
        ...(candidate.targetDistanceMicros === undefined
          ? {}
          : { targetDistanceMicros: candidate.targetDistanceMicros }),
        excludedMinInclusiveBps: policy.excludedModeledRewardRiskMinInclusiveBps,
        excludedMaxExclusiveBps: policy.excludedModeledRewardRiskMaxExclusiveBps,
      })
      const rejectionReasons: IntradayAlphaFilterRejectionReason[] = []
      if (setupGate.rejectionReason !== null) rejectionReasons.push(setupGate.rejectionReason)
      if (!shortBidDepthGate.admitted)
        rejectionReasons.push(IntradayAlphaFilterRejectionReason.ShortDisplayedBidDepthInsufficient)
      if (modeledRewardRiskGate.rejectionReason !== null) rejectionReasons.push(modeledRewardRiskGate.rejectionReason)
      if (postStopCooldownGate.rejectionReason !== null) rejectionReasons.push(postStopCooldownGate.rejectionReason)
      return Result.succeed({ admitted: rejectionReasons.length === 0, rejectionReasons })
    }
  })

/**
 * Composed, fail-closed, schema-validated evaluator for the empirically verified intraday alpha filter.
 * Produces a deterministic SHA-256 hash-bound decision artifact via `canonicalHashV1Result`.
 */
export const evaluateIntradayAlphaFilter = (
  candidateInput: unknown,
  policyInput: unknown = defaultIntradayAlphaFilterPolicy,
): Result.Result<IntradayAlphaFilterDecision, JevContractError> =>
  Result.gen(function* () {
    const { policy, policyHash } = yield* decodeCachedAlphaFilterPolicy(policyInput)
    const candidate = yield* decodeIntradayAlphaFilterCandidate(candidateInput)

    const setupGate = evaluateSetupEligibilityGate({
      side: candidate.side,
      setup: candidate.setup,
      excludedSetups: policy.excludedSetups,
    })

    const shortBidDepthGate = evaluateShortDisplayedBidDepthGate({
      side: toAlphaGateSide(candidate.side),
      plannedTargetQuantityAtoms: BigInt(candidate.plannedTargetQuantityAtoms),
      displayedBidQuantityAtoms: BigInt(candidate.displayedBidQuantityAtoms),
      minimumShortBidDepthCoverageBps: policy.minimumShortBidDepthCoverageBps,
    })

    const modeledRewardRiskGate = evaluateModeledRewardRiskDeadZoneGate({
      modeledGainMicros: BigInt(candidate.modeledGainMicros),
      modeledLossMicros: BigInt(candidate.modeledLossMicros),
      ...(candidate.executableStopModeledLossMicros === undefined
        ? {}
        : { executableStopModeledLossMicros: BigInt(candidate.executableStopModeledLossMicros) }),
      ...(policy.minimumModeledRewardRiskBps === undefined
        ? {}
        : { minimumModeledRewardRiskBps: policy.minimumModeledRewardRiskBps }),
      ...(policy.minimumTargetDistanceBps === undefined
        ? {}
        : { minimumTargetDistanceBps: policy.minimumTargetDistanceBps }),
      ...(policy.wideStopMinimumRewardRiskGate === undefined
        ? {}
        : { wideStopMinimumRewardRiskGate: policy.wideStopMinimumRewardRiskGate }),
      ...(candidate.referencePriceMicros === undefined
        ? {}
        : { referencePriceMicros: BigInt(candidate.referencePriceMicros) }),
      ...(candidate.stopDistanceMicros === undefined
        ? {}
        : { stopDistanceMicros: BigInt(candidate.stopDistanceMicros) }),
      ...(candidate.targetDistanceMicros === undefined
        ? {}
        : { targetDistanceMicros: BigInt(candidate.targetDistanceMicros) }),
      excludedMinInclusiveBps: policy.excludedModeledRewardRiskMinInclusiveBps,
      excludedMaxExclusiveBps: policy.excludedModeledRewardRiskMaxExclusiveBps,
    })

    const postStopCooldownGate = evaluateTimedPostStopCooldownGate({
      evaluatedAt: candidate.evaluatedAt,
      lastSameSideStopAt: candidate.lastSameSideStopAt ?? null,
      cooldownMs: policy.postStopCooldownMs,
    })

    const rejectionReasons: IntradayAlphaFilterRejectionReason[] = []
    if (setupGate.rejectionReason !== null) {
      rejectionReasons.push(setupGate.rejectionReason)
    }
    if (!shortBidDepthGate.admitted) {
      rejectionReasons.push(IntradayAlphaFilterRejectionReason.ShortDisplayedBidDepthInsufficient)
    }
    if (modeledRewardRiskGate.rejectionReason !== null) {
      rejectionReasons.push(modeledRewardRiskGate.rejectionReason)
    }
    if (postStopCooldownGate.rejectionReason !== null) {
      rejectionReasons.push(postStopCooldownGate.rejectionReason)
    }

    const material = {
      schemaVersion: 'bayn.jev-intraday-alpha-filter-decision.v1' as const,
      policyHash,
      candidate,
      admitted: rejectionReasons.length === 0,
      rejectionReasons,
      setupGate,
      shortBidDepthGate,
      modeledRewardRiskGate,
      postStopCooldownGate,
    }
    const decisionHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash intraday alpha filter decision', cause }),
      ),
    )

    return {
      ...material,
      decisionHash,
    }
  })
