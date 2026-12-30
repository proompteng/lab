import { Result } from 'effect'

import { unusedEntryExpiresAt } from '../../cycle/entry-admission'
import type { AutonomousCycle } from '../../cycle/model'
import { DecisionReadinessReason, type DecisionReadiness } from '../../cycle/runner/readiness'
import { canonicalHashV1Result } from '../../hash'
import type { ReconciliationPassResult } from '../../reconciler'

export interface ReconciliationDeferralContext {
  readonly brokerStateHash: string
  readonly authorityGenerationHash: string
  readonly authorityVersion: number
}

export interface ConcurrentEntryDeferral extends ReconciliationDeferralContext {
  readonly cycleId: string | undefined
  readonly cycleStateVersion: number | undefined
  readonly wakeAt: string
  readonly wakeAtMs: number
  readonly boundCycleKey: string
}

export const boundCycleDeferralKey = (boundCycles: readonly Pick<AutonomousCycle, 'identity' | 'stateVersion'>[]): string =>
  boundCycles
    .map((cycle) => `${cycle.identity.cycleId}:${cycle.stateVersion}`)
    .sort()
    .join(',')

const stripObservedAt = <T extends { readonly observedAt: string }>({ observedAt: _observedAt, ...rest }: T) => rest

const deferralBrokerStateHash = (reconciliation: ReconciliationPassResult): string | undefined => {
  const { brokerState, riskContext } = reconciliation
  const hash = canonicalHashV1Result({
    account: stripObservedAt(brokerState.account),
    positions: brokerState.positions.map(stripObservedAt),
    orders: brokerState.orders.map(stripObservedAt),
    accountingHash: brokerState.accountingHash,
    unknownOrderCount: brokerState.unknownOrderCount,
    tradingDate: riskContext.tradingDate,
    unknownMutationCount: riskContext.unknownMutationCount,
    dailyTradedNotionalMicros: riskContext.dailyTradedNotionalMicros,
  })
  return Result.isSuccess(hash) ? hash.success : undefined
}

export const reconciliationDeferralContext = (
  reconciliation: ReconciliationPassResult | undefined,
): ReconciliationDeferralContext | undefined => {
  if (reconciliation === undefined) return undefined
  const authority = reconciliation.riskContext.authority
  if (authority === null) return undefined
  const brokerStateHash = deferralBrokerStateHash(reconciliation)
  if (brokerStateHash === undefined) return undefined
  return {
    brokerStateHash,
    authorityGenerationHash: authority.generationHash,
    authorityVersion: authority.version,
  }
}

export const isDeferrableEntryReadiness = (
  readiness: DecisionReadiness | undefined,
  awaitingDurableInferenceResult?: true,
): boolean => {
  if (awaitingDurableInferenceResult === true || readiness === undefined || readiness.availableAt === undefined) {
    return false
  }
  switch (readiness.reason) {
    case DecisionReadinessReason.SignalWindowObserved:
    case DecisionReadinessReason.NoEligibleCandidate:
    case DecisionReadinessReason.EntryWindowClosed:
    case DecisionReadinessReason.LookbackWarmup:
    case DecisionReadinessReason.InferenceUnavailable:
    case DecisionReadinessReason.DecisionPending:
      return true
    case DecisionReadinessReason.SnapshotUnavailable:
    case DecisionReadinessReason.SnapshotStale:
    case DecisionReadinessReason.SnapshotCoverage:
    case DecisionReadinessReason.ArchiveWatermark:
    case DecisionReadinessReason.InferenceExpired:
    case DecisionReadinessReason.ExecutionRiskExpired:
    case DecisionReadinessReason.AccountProtection:
    case DecisionReadinessReason.TurnoverBudgetExhausted:
      return false
  }
}

export const deriveConcurrentEntryDeferral = (input: {
  readonly kind: 'active-unbound' | 'discovery'
  readonly cycle?: Pick<AutonomousCycle, 'identity' | 'stateVersion' | 'createdAt' | 'window'>
  readonly readiness: DecisionReadiness | undefined
  readonly awaitingDurableInferenceResult?: true
  readonly observedAt: string
  readonly boundCycles: readonly Pick<AutonomousCycle, 'identity' | 'stateVersion'>[]
  readonly reconciliation: ReconciliationPassResult | undefined
}): ConcurrentEntryDeferral | undefined => {
  const recon = reconciliationDeferralContext(input.reconciliation)
  if (recon === undefined || input.readiness === undefined || input.readiness.availableAt === undefined) {
    return undefined
  }
  const nowMs = Date.parse(input.observedAt)
  const availableAtMs = Date.parse(input.readiness.availableAt)
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(availableAtMs)) return undefined

  if (input.kind === 'discovery') {
    if (
      input.readiness.reason !== DecisionReadinessReason.SignalWindowObserved &&
      input.readiness.reason !== DecisionReadinessReason.NoEligibleCandidate &&
      input.readiness.reason !== DecisionReadinessReason.EntryWindowClosed
    ) {
      return undefined
    }
    if (availableAtMs <= nowMs) return undefined
    return {
      cycleId: undefined,
      cycleStateVersion: undefined,
      wakeAt: input.readiness.availableAt,
      wakeAtMs: availableAtMs,
      boundCycleKey: boundCycleDeferralKey(input.boundCycles),
      ...recon,
    }
  }

  if (input.cycle === undefined || !isDeferrableEntryReadiness(input.readiness, input.awaitingDurableInferenceResult)) {
    return undefined
  }
  const expiresAtMs = unusedEntryExpiresAt(input.cycle)
  const wakeAtMs = Number.isFinite(expiresAtMs) ? Math.min(availableAtMs, expiresAtMs) : availableAtMs
  if (!Number.isSafeInteger(wakeAtMs) || wakeAtMs <= nowMs) return undefined
  return {
    cycleId: input.cycle.identity.cycleId,
    cycleStateVersion: input.cycle.stateVersion,
    wakeAt: new Date(wakeAtMs).toISOString(),
    wakeAtMs,
    boundCycleKey: boundCycleDeferralKey(input.boundCycles),
    ...recon,
  }
}

export const isConcurrentEntryDeferralValid = (
  deferral: ConcurrentEntryDeferral | undefined,
  current: {
    readonly nowMs: number
    readonly cycleId: string | undefined
    readonly cycleStateVersion: number | undefined
    readonly unboundExpiresAtMs: number | undefined
    readonly boundCycleKey: string
    readonly reconciliation: ReconciliationDeferralContext | undefined
  },
): deferral is ConcurrentEntryDeferral => {
  if (deferral === undefined || current.reconciliation === undefined) return false
  if (!Number.isSafeInteger(current.nowMs) || current.nowMs >= deferral.wakeAtMs) return false
  if (current.unboundExpiresAtMs !== undefined && current.nowMs >= current.unboundExpiresAtMs) return false
  return (
    deferral.cycleId === current.cycleId &&
    deferral.cycleStateVersion === current.cycleStateVersion &&
    deferral.boundCycleKey === current.boundCycleKey &&
    deferral.brokerStateHash === current.reconciliation.brokerStateHash &&
    deferral.authorityGenerationHash === current.reconciliation.authorityGenerationHash &&
    deferral.authorityVersion === current.reconciliation.authorityVersion
  )
}
