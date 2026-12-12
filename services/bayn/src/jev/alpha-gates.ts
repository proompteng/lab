import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MAX_POLICY_COVERAGE_BPS = 10_000
const MAX_POLICY_REWARD_RISK_BPS = 100_000

export enum AlphaGateSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum AlphaGateRejectionReason {
  InvalidPolicy = 'INVALID_ALPHA_GATE_POLICY',
  InvalidCandidate = 'INVALID_ALPHA_GATE_CANDIDATE',
  ShortDisplayedBidDepthInsufficient = 'SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT',
  LongRewardRiskExceedsMaximum = 'LONG_REWARD_RISK_EXCEEDS_MAXIMUM',
  ShortRewardRiskInDeadZone = 'SHORT_REWARD_RISK_IN_DEAD_ZONE',
}

const CoverageBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POLICY_COVERAGE_BPS))
const RewardRiskBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POLICY_REWARD_RISK_BPS))

export const FreePlanAlphaGatePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-free-plan-alpha-gates.v1'),
  minimumShortBidDepthCoverageBps: CoverageBpsSchema,
  longMaximumRewardRiskBps: RewardRiskBpsSchema,
  shortExcludedRewardRiskMinBps: RewardRiskBpsSchema,
  shortExcludedRewardRiskMaxBps: RewardRiskBpsSchema,
}).check(
  Schema.makeFilter((policy) =>
    policy.shortExcludedRewardRiskMinBps < policy.shortExcludedRewardRiskMaxBps
      ? []
      : [
          {
            path: ['shortExcludedRewardRiskMinBps'],
            issue: 'shortExcludedRewardRiskMinBps must be strictly less than shortExcludedRewardRiskMaxBps',
          },
        ],
  ),
)
export type FreePlanAlphaGatePolicy = typeof FreePlanAlphaGatePolicySchema.Type

/**
 * Empirically verified free-plan (`feed=iex`) admission gate defaults from 9 live v44 sessions
 * (Nov 24 – Dec 10, 2026; N=172 filled trades, exact session-stratified permutations + LOSO CV + CSCV PBO):
 * - Short displayed IEX bid-depth coverage >= 90% (9,000 bps): p_strat_usd = 0.0294, p_strat_bps = 0.0071, 8/8 sessions improved.
 * - Side-specific payoff geometry (Long RR < 0.25; Short exclude [0.50, 1.00) dead-zone): p_strat_usd = 0.0003, p_strat_bps = 0.0001.
 * - Combined stack: p_strat_usd = 0.0001, p_strat_bps = 0.0001, 8/8 sessions improved, global CSCV PBO = 0.000 (Jev) / 0.024 (all).
 */
export const defaultFreePlanAlphaGatePolicy: FreePlanAlphaGatePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-free-plan-alpha-gates.v1',
  minimumShortBidDepthCoverageBps: 9_000,
  longMaximumRewardRiskBps: 2_500,
  shortExcludedRewardRiskMinBps: 5_000,
  shortExcludedRewardRiskMaxBps: 10_000,
})

export const defaultFreePlanAlphaGatePolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultFreePlanAlphaGatePolicy),
)

export const FreePlanAlphaGateCandidateSchema = Schema.Struct({
  side: Schema.Enum(AlphaGateSide),
  entryLimitPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  profitLimitPriceMicros: PositiveMicrosSchema,
  plannedTargetQuantityAtoms: PositiveMicrosSchema,
  displayedBidQuantityAtoms: UnsignedMicrosSchema,
})
export type FreePlanAlphaGateCandidate = typeof FreePlanAlphaGateCandidateSchema.Type

export const ShortBidDepthGateEvaluationSchema = Schema.Struct({
  applicable: Schema.Boolean,
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(AlphaGateRejectionReason)),
  requiredCoverageBps: CoverageBpsSchema,
  coverageBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
})
export type ShortBidDepthGateEvaluation = typeof ShortBidDepthGateEvaluationSchema.Type

export const PayoffGeometryGateEvaluationSchema = Schema.Struct({
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(AlphaGateRejectionReason)),
  targetDistanceMicros: Schema.NullOr(PositiveMicrosSchema),
  stopDistanceMicros: Schema.NullOr(PositiveMicrosSchema),
  rewardRiskBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
})
export type PayoffGeometryGateEvaluation = typeof PayoffGeometryGateEvaluationSchema.Type

const FreePlanAlphaAdmissionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-free-plan-alpha-admission.v1'),
  policyHash: Sha256Schema,
  candidate: FreePlanAlphaGateCandidateSchema,
  admitted: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(AlphaGateRejectionReason)),
  shortBidDepthGate: ShortBidDepthGateEvaluationSchema,
  payoffGeometryGate: PayoffGeometryGateEvaluationSchema,
})

export const FreePlanAlphaAdmissionDecisionSchema = Schema.Struct({
  ...FreePlanAlphaAdmissionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistentVerdict = decision.admitted
      ? decision.rejectionReasons.length === 0 &&
        decision.shortBidDepthGate.admitted &&
        decision.payoffGeometryGate.admitted
      : decision.rejectionReasons.length > 0 &&
        (!decision.shortBidDepthGate.admitted || !decision.payoffGeometryGate.admitted)
    return consistentVerdict && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'alpha admission verdict, rejection reasons, and decisionHash must agree' }]
  }),
)
export type FreePlanAlphaAdmissionDecision = typeof FreePlanAlphaAdmissionDecisionSchema.Type

export const decodeFreePlanAlphaGatePolicy = (
  input: unknown,
): Result.Result<FreePlanAlphaGatePolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    FreePlanAlphaGatePolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Free-plan alpha gate policy is invalid', cause })),
  )

export const decodeFreePlanAlphaGateCandidate = (
  input: unknown,
): Result.Result<FreePlanAlphaGateCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    FreePlanAlphaGateCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Free-plan alpha gate candidate is invalid', cause })),
  )

export const freePlanAlphaGatePolicyHash = (policy: FreePlanAlphaGatePolicy): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    const valid = yield* decodeFreePlanAlphaGatePolicy(policy)
    return yield* canonicalHashV1Result(valid).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash free-plan alpha gate policy', cause }),
      ),
    )
  })

const isValidPositiveBps = (value: number, max: number): boolean =>
  Number.isSafeInteger(value) && value > 0 && value <= max

/**
 * Exact BigInt evaluation of Gate 1: Short Displayed IEX Bid-Depth Coverage.
 * Fails closed on any non-positive target quantity, negative bid quantity, or out-of-range threshold.
 */
export const evaluateShortDisplayedBidDepthGate = (input: {
  readonly side: AlphaGateSide
  readonly plannedTargetQuantityAtoms: bigint
  readonly displayedBidQuantityAtoms: bigint
  readonly minimumShortBidDepthCoverageBps?: number
}): ShortBidDepthGateEvaluation => {
  const requiredCoverageBps =
    input.minimumShortBidDepthCoverageBps ?? defaultFreePlanAlphaGatePolicy.minimumShortBidDepthCoverageBps
  if (!isValidPositiveBps(requiredCoverageBps, MAX_POLICY_COVERAGE_BPS)) {
    return {
      applicable: input.side === AlphaGateSide.Short,
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidPolicy,
      requiredCoverageBps: defaultFreePlanAlphaGatePolicy.minimumShortBidDepthCoverageBps,
      coverageBpsFloor: null,
    }
  }
  if (input.plannedTargetQuantityAtoms <= 0n || input.displayedBidQuantityAtoms < 0n) {
    return {
      applicable: input.side === AlphaGateSide.Short,
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidCandidate,
      requiredCoverageBps,
      coverageBpsFloor: null,
    }
  }
  if (input.side === AlphaGateSide.Long) {
    return {
      applicable: false,
      admitted: true,
      rejectionReason: null,
      requiredCoverageBps,
      coverageBpsFloor: null,
    }
  }

  const coverageBpsFloor = (input.displayedBidQuantityAtoms * BPS_SCALE) / input.plannedTargetQuantityAtoms
  const admitted =
    input.displayedBidQuantityAtoms > 0n &&
    input.displayedBidQuantityAtoms * BPS_SCALE >= input.plannedTargetQuantityAtoms * BigInt(requiredCoverageBps)
  return {
    applicable: true,
    admitted,
    rejectionReason: admitted ? null : AlphaGateRejectionReason.ShortDisplayedBidDepthInsufficient,
    requiredCoverageBps,
    coverageBpsFloor: coverageBpsFloor.toString(),
  }
}

/**
 * Exact BigInt evaluation of Gate 2: Side-Specific Payoff Geometry (`plan_rr = targetDist / stopDist`).
 * Uses cross-multiplied integer-micros comparisons (zero floating-point rounding drift) and fails closed
 * on any non-positive price, unordered bracket prices, or invalid policy bounds.
 */
export const evaluateSideSpecificPayoffGeometryGate = (input: {
  readonly side: AlphaGateSide
  readonly entryLimitPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly longMaximumRewardRiskBps?: number
  readonly shortExcludedRewardRiskMinBps?: number
  readonly shortExcludedRewardRiskMaxBps?: number
}): PayoffGeometryGateEvaluation => {
  const longMaxBps = input.longMaximumRewardRiskBps ?? defaultFreePlanAlphaGatePolicy.longMaximumRewardRiskBps
  const shortMinBps =
    input.shortExcludedRewardRiskMinBps ?? defaultFreePlanAlphaGatePolicy.shortExcludedRewardRiskMinBps
  const shortMaxBps =
    input.shortExcludedRewardRiskMaxBps ?? defaultFreePlanAlphaGatePolicy.shortExcludedRewardRiskMaxBps

  if (
    !isValidPositiveBps(longMaxBps, MAX_POLICY_REWARD_RISK_BPS) ||
    !isValidPositiveBps(shortMinBps, MAX_POLICY_REWARD_RISK_BPS) ||
    !isValidPositiveBps(shortMaxBps, MAX_POLICY_REWARD_RISK_BPS) ||
    shortMinBps >= shortMaxBps
  ) {
    return {
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidPolicy,
      targetDistanceMicros: null,
      stopDistanceMicros: null,
      rewardRiskBpsFloor: null,
    }
  }

  if (input.entryLimitPriceMicros <= 0n || input.stopPriceMicros <= 0n || input.profitLimitPriceMicros <= 0n) {
    return {
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidCandidate,
      targetDistanceMicros: null,
      stopDistanceMicros: null,
      rewardRiskBpsFloor: null,
    }
  }

  const targetDistanceMicros =
    input.side === AlphaGateSide.Long
      ? input.profitLimitPriceMicros - input.entryLimitPriceMicros
      : input.entryLimitPriceMicros - input.profitLimitPriceMicros
  const stopDistanceMicros =
    input.side === AlphaGateSide.Long
      ? input.entryLimitPriceMicros - input.stopPriceMicros
      : input.stopPriceMicros - input.entryLimitPriceMicros

  if (targetDistanceMicros <= 0n || stopDistanceMicros <= 0n) {
    return {
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidCandidate,
      targetDistanceMicros: null,
      stopDistanceMicros: null,
      rewardRiskBpsFloor: null,
    }
  }

  const scaledTarget = targetDistanceMicros * BPS_SCALE
  const rewardRiskBpsFloor = scaledTarget / stopDistanceMicros

  if (input.side === AlphaGateSide.Long) {
    const admitted = scaledTarget < stopDistanceMicros * BigInt(longMaxBps)
    return {
      admitted,
      rejectionReason: admitted ? null : AlphaGateRejectionReason.LongRewardRiskExceedsMaximum,
      targetDistanceMicros: targetDistanceMicros.toString(),
      stopDistanceMicros: stopDistanceMicros.toString(),
      rewardRiskBpsFloor: rewardRiskBpsFloor.toString(),
    }
  }

  const inShortDeadZone =
    scaledTarget >= stopDistanceMicros * BigInt(shortMinBps) && scaledTarget < stopDistanceMicros * BigInt(shortMaxBps)
  const admitted = !inShortDeadZone
  return {
    admitted,
    rejectionReason: admitted ? null : AlphaGateRejectionReason.ShortRewardRiskInDeadZone,
    targetDistanceMicros: targetDistanceMicros.toString(),
    stopDistanceMicros: stopDistanceMicros.toString(),
    rewardRiskBpsFloor: rewardRiskBpsFloor.toString(),
  }
}

/**
 * Composed, fail-closed, schema-validated evaluator for the empirically verified free-plan alpha gates.
 * Produces a deterministic SHA-256 hash-bound decision artifact via `canonicalHashV1Result`.
 */
export const evaluateFreePlanAlphaAdmission = (
  candidateInput: unknown,
  policyInput: unknown = defaultFreePlanAlphaGatePolicy,
): Result.Result<FreePlanAlphaAdmissionDecision, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* decodeFreePlanAlphaGatePolicy(policyInput)
    const candidate = yield* decodeFreePlanAlphaGateCandidate(candidateInput)
    const policyHash = yield* freePlanAlphaGatePolicyHash(policy)

    const shortBidDepthGate = evaluateShortDisplayedBidDepthGate({
      side: candidate.side,
      plannedTargetQuantityAtoms: BigInt(candidate.plannedTargetQuantityAtoms),
      displayedBidQuantityAtoms: BigInt(candidate.displayedBidQuantityAtoms),
      minimumShortBidDepthCoverageBps: policy.minimumShortBidDepthCoverageBps,
    })

    const payoffGeometryGate = evaluateSideSpecificPayoffGeometryGate({
      side: candidate.side,
      entryLimitPriceMicros: BigInt(candidate.entryLimitPriceMicros),
      stopPriceMicros: BigInt(candidate.stopPriceMicros),
      profitLimitPriceMicros: BigInt(candidate.profitLimitPriceMicros),
      longMaximumRewardRiskBps: policy.longMaximumRewardRiskBps,
      shortExcludedRewardRiskMinBps: policy.shortExcludedRewardRiskMinBps,
      shortExcludedRewardRiskMaxBps: policy.shortExcludedRewardRiskMaxBps,
    })

    const rejectionReasons: AlphaGateRejectionReason[] = []
    if (shortBidDepthGate.rejectionReason !== null) {
      rejectionReasons.push(shortBidDepthGate.rejectionReason)
    }
    if (payoffGeometryGate.rejectionReason !== null) {
      rejectionReasons.push(payoffGeometryGate.rejectionReason)
    }

    const material = {
      schemaVersion: 'bayn.jev-free-plan-alpha-admission.v1' as const,
      policyHash,
      candidate,
      admitted: rejectionReasons.length === 0,
      rejectionReasons,
      shortBidDepthGate,
      payoffGeometryGate,
    }
    const decisionHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash alpha admission decision', cause })),
    )

    return {
      ...material,
      decisionHash,
    }
  })
