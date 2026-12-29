import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'

export const V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION = 'bayn.v59-rolling-opportunity-gate.v1' as const

export interface V59RollingOpportunityGatePolicy {
  readonly maxP2BasketsPerSession: number
  readonly minVolNormalizedSignalRatio: number
  readonly minAbsRqBps?: number
  readonly maxSignalMinute?: number
}

export const defaultV59RollingOpportunityGatePolicy: V59RollingOpportunityGatePolicy = Object.freeze({
  maxP2BasketsPerSession: 1,
  minVolNormalizedSignalRatio: 0.05,
})

/**
 * Empirically backed strong-signal Rolling Xenon gate (`A4_ROLLING_STRONG_1X`):
 * at most 1 P2 basket per session, entered at or before minute 240, requiring
 * `|rqBps| >= max(30, 0.25 * benchmarkAtr10Bps)`.
 */
export const strongRollingV59OpportunityGatePolicy: V59RollingOpportunityGatePolicy = Object.freeze({
  maxP2BasketsPerSession: 1,
  minVolNormalizedSignalRatio: 0.25,
  minAbsRqBps: 30,
  maxSignalMinute: 240,
})

/**
 * Retire-rolling gate (`A0_RETIRE_OFF`): blocks all Rolling Xenon P2 baskets
 * while preserving opening F1/F3 sleeves.
 */
export const retireRollingV59OpportunityGatePolicy: V59RollingOpportunityGatePolicy = Object.freeze({
  maxP2BasketsPerSession: 0,
  minVolNormalizedSignalRatio: 0,
})

export interface V59RollingOpportunityGateInput {
  readonly completedP2Baskets: number
  readonly rqBps: number | null
  readonly benchmarkAtr10Bps: number | null
  readonly signalMinute?: number | null | undefined
}

export type V59RollingOpportunityGateRejectionReason =
  | 'INVALID_POLICY'
  | 'INVALID_COMPLETED_P2_BASKETS'
  | 'P2_SESSION_CAP_REACHED'
  | 'MISSING_SIGNAL_MINUTE'
  | 'LATE_ROLLING_WINDOW'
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
  policy.minVolNormalizedSignalRatio >= 0 &&
  (policy.minAbsRqBps === undefined || (Number.isFinite(policy.minAbsRqBps) && policy.minAbsRqBps >= 0)) &&
  (policy.maxSignalMinute === undefined ||
    (Number.isSafeInteger(policy.maxSignalMinute) && policy.maxSignalMinute >= 0))

export const v59RollingOpportunityGatePolicyHash = (
  policy: V59RollingOpportunityGatePolicy = defaultV59RollingOpportunityGatePolicy,
): ReturnType<typeof canonicalHashV1Result> =>
  canonicalHashV1Result({
    schemaVersion: V59_ROLLING_OPPORTUNITY_GATE_SCHEMA_VERSION,
    maxP2BasketsPerSession: policy.maxP2BasketsPerSession,
    minVolNormalizedSignalRatio: policy.minVolNormalizedSignalRatio,
    ...(policy.minAbsRqBps === undefined ? {} : { minAbsRqBps: policy.minAbsRqBps }),
    ...(policy.maxSignalMinute === undefined ? {} : { maxSignalMinute: policy.maxSignalMinute }),
  })

export const strongRollingV59OpportunityGatePolicyHash: string = Result.getOrThrow(
  v59RollingOpportunityGatePolicyHash(strongRollingV59OpportunityGatePolicy),
)

export const retireRollingV59OpportunityGatePolicyHash: string = Result.getOrThrow(
  v59RollingOpportunityGatePolicyHash(retireRollingV59OpportunityGatePolicy),
)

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
 * Enforces (1) a per-session P2 basket cap, (2) optional latest rolling entry minute, and
 * (3) minimum absolute / volatility-normalized benchmark signal strength before constructing
 * Jev candidate requests. Does not grant live trading authority.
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
  if (policy.maxSignalMinute !== undefined) {
    if (
      input.signalMinute === undefined ||
      input.signalMinute === null ||
      !Number.isSafeInteger(input.signalMinute) ||
      input.signalMinute < 0
    ) {
      return rejectDecision(input, policy, 'MISSING_SIGNAL_MINUTE')
    }
    if (input.signalMinute > policy.maxSignalMinute) {
      return rejectDecision(input, policy, 'LATE_ROLLING_WINDOW')
    }
  }
  if (input.rqBps === null || !Number.isFinite(input.rqBps)) {
    return rejectDecision(input, policy, 'MISSING_BENCHMARK_SIGNAL')
  }
  if (input.benchmarkAtr10Bps === null || !Number.isFinite(input.benchmarkAtr10Bps) || input.benchmarkAtr10Bps <= 0) {
    return rejectDecision(input, policy, 'MISSING_BENCHMARK_ATR10')
  }
  const requiredAbsRqBps = Math.max(
    policy.minAbsRqBps ?? 0,
    policy.minVolNormalizedSignalRatio * input.benchmarkAtr10Bps,
  )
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
