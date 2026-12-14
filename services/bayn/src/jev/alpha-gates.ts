import { Schema } from 'effect'

import { PositiveIntegerSchema, UnsignedMicrosSchema } from '../schemas'

const BPS_SCALE = 10_000n
const MAX_POLICY_COVERAGE_BPS = 10_000

/** Empirically verified free-plan (`feed=iex`) short displayed bid-depth coverage minimum (90.00%). */
export const defaultMinimumShortBidDepthCoverageBps = 9_000

export enum AlphaGateSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum AlphaGateRejectionReason {
  InvalidPolicy = 'INVALID_ALPHA_GATE_POLICY',
  InvalidCandidate = 'INVALID_ALPHA_GATE_CANDIDATE',
  ShortDisplayedBidDepthInsufficient = 'SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT',
}

const CoverageBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_POLICY_COVERAGE_BPS))

export const ShortBidDepthGateEvaluationSchema = Schema.Struct({
  applicable: Schema.Boolean,
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(AlphaGateRejectionReason)),
  requiredCoverageBps: CoverageBpsSchema,
  coverageBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
})
export type ShortBidDepthGateEvaluation = typeof ShortBidDepthGateEvaluationSchema.Type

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
  const requiredCoverageBps = input.minimumShortBidDepthCoverageBps ?? defaultMinimumShortBidDepthCoverageBps
  if (!isValidPositiveBps(requiredCoverageBps, MAX_POLICY_COVERAGE_BPS)) {
    return {
      applicable: input.side === AlphaGateSide.Short,
      admitted: false,
      rejectionReason: AlphaGateRejectionReason.InvalidPolicy,
      requiredCoverageBps: defaultMinimumShortBidDepthCoverageBps,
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
