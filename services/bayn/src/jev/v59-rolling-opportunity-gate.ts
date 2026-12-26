import { canonicalHashV1Result } from '../hash'

export const V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION = 'bayn.v59-rolling-opportunity-gate.v1' as const

export interface V59RollingOpportunityGatePolicy {
  readonly maxP2BasketsPerSession: number
  readonly minVolNormalizedSignalRatio: number
}

export const defaultV59RollingOpportunityGatePolicy: V59RollingOpportunityGatePolicy = Object.freeze({
  maxP2BasketsPerSession: 1,
  minVolNormalizedSignalRatio: 0.05,
})

export interface V59RollingOpportunityGateInput {
  readonly completedP2Baskets: number
  readonly rqBps: number | null
  readonly benchmarkAtr10Bps: number | null
}

export type V59RollingOpportunityGateRejectionReason =
  | 'INVALID_POLICY'
  | 'INVALID_COMPLETED_P2_BASKETS'
  | 'P2_SESSION_CAP_REACHED'
  | 'MISSING_BENCHMARK_SIGNAL'
  | 'MISSING_BENCHMARK_ATR10'
  | 'WEAK_VOL_NORMALIZED_SIGNAL'

export interface V59RollingOpportunityGateDecision {
  readonly schemaVersion: typeof V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION
  readonly mode: 'SHADOW_ONLY'
  readonly grantsLiveCapitalAuthority: false
  readonly admitted: boolean
  readonly reason: V59RollingOpportunityGateRejectionReason | null
  readonly completedP2Baskets: number
  readonly rqBps: number | null
  readonly benchmarkAtr10Bps: number | null
  readonly requiredAbsRqBps: number | null
  readonly policy: V59RollingOpportunityGatePolicy
}

const isValidPolicy = (policy: V59RollingOpportunityGatePolicy): boolean =>
  Number.isInteger(policy.maxP2BasketsPerSession) &&
  policy.maxP2BasketsPerSession >= 0 &&
  Number.isFinite(policy.minVolNormalizedSignalRatio) &&
  policy.minVolNormalizedSignalRatio >= 0

export const v59RollingOpportunityGatePolicyHash = (
  policy: V59RollingOpportunityGatePolicy = defaultV59RollingOpportunityGatePolicy,
): ReturnType<typeof canonicalHashV1Result> =>
  canonicalHashV1Result({
    schemaVersion: V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
    maxP2BasketsPerSession: policy.maxP2BasketsPerSession,
    minVolNormalizedSignalRatio: policy.minVolNormalizedSignalRatio,
  })

const rejectDecision = (
  input: V59RollingOpportunityGateInput,
  policy: V59RollingOpportunityGatePolicy,
  reason: V59RollingOpportunityGateRejectionReason,
  requiredAbsRqBps: number | null = null,
): V59RollingOpportunityGateDecision => ({
  schemaVersion: V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
  mode: 'SHADOW_ONLY',
  grantsLiveCapitalAuthority: false,
  admitted: false,
  reason,
  completedP2Baskets: input.completedP2Baskets,
  rqBps: input.rqBps,
  benchmarkAtr10Bps: input.benchmarkAtr10Bps,
  requiredAbsRqBps,
  policy,
})

/**
 * Pure, fail-closed pre-Jev opportunity and lifecycle gate for Rolling Xenon v59 (`P2_MID`).
 * Enforces (1) a per-session P2 basket cap and (2) volatility-normalized benchmark signal strength
 * before constructing Jev candidate requests. Does not grant live trading authority.
 */
export const evaluateV59RollingOpportunityGate = (
  input: V59RollingOpportunityGateInput,
  policy: V59RollingOpportunityGatePolicy = defaultV59RollingOpportunityGatePolicy,
): V59RollingOpportunityGateDecision => {
  if (!isValidPolicy(policy)) {
    return rejectDecision(input, policy, 'INVALID_POLICY')
  }
  if (!Number.isInteger(input.completedP2Baskets) || input.completedP2Baskets < 0) {
    return rejectDecision(input, policy, 'INVALID_COMPLETED_P2_BASKETS')
  }
  if (input.completedP2Baskets >= policy.maxP2BasketsPerSession) {
    return rejectDecision(input, policy, 'P2_SESSION_CAP_REACHED')
  }
  if (input.rqBps === null || !Number.isFinite(input.rqBps)) {
    return rejectDecision(input, policy, 'MISSING_BENCHMARK_SIGNAL')
  }
  if (input.benchmarkAtr10Bps === null || !Number.isFinite(input.benchmarkAtr10Bps) || input.benchmarkAtr10Bps <= 0) {
    return rejectDecision(input, policy, 'MISSING_BENCHMARK_ATR10')
  }
  const requiredAbsRqBps = policy.minVolNormalizedSignalRatio * input.benchmarkAtr10Bps
  if (Math.abs(input.rqBps) < requiredAbsRqBps) {
    return rejectDecision(input, policy, 'WEAK_VOL_NORMALIZED_SIGNAL', requiredAbsRqBps)
  }
  return {
    schemaVersion: V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
    mode: 'SHADOW_ONLY',
    grantsLiveCapitalAuthority: false,
    admitted: true,
    reason: null,
    completedP2Baskets: input.completedP2Baskets,
    rqBps: input.rqBps,
    benchmarkAtr10Bps: input.benchmarkAtr10Bps,
    requiredAbsRqBps,
    policy,
  }
}
