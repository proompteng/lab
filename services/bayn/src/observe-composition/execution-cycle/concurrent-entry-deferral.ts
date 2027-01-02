import { Result } from 'effect'

import { unusedEntryExpiresAt } from '../../cycle/entry-admission'
import { CycleState, type AutonomousCycle } from '../../cycle/model'
import { DecisionReadinessReason, type DecisionReadiness } from '../../cycle/runner/readiness'
import { Authority, KillState, ReconciliationStatus } from '../../execution/contracts'
import { canonicalHashV1Result } from '../../hash'
import type { ReconciliationPassResult } from '../../reconciler'

export interface ReconciliationDeferralContext {
  readonly brokerStateHash: string
  readonly authorityGenerationHash: string
  readonly authorityVersion: number
  readonly authorityUpdatedAt: string
}

export interface ConcurrentEntryDeferral extends ReconciliationDeferralContext {
  readonly cycleId: string | undefined
  readonly cycleStateVersion: number | undefined
  readonly wakeAt: string
  readonly wakeAtMs: number
  readonly boundCycleKey: string
  readonly featureFlagsKey: string
}

export const boundCycleDeferralKey = (
  boundCycles: readonly Pick<AutonomousCycle, 'identity' | 'stateVersion'>[],
): string =>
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
    ...(brokerState.settledOrderTail === undefined
      ? {}
      : {
          settledOrderTailHash: brokerState.settledOrderTail.tailHash,
          settledOrderTailCount: brokerState.settledOrderTail.orderCount,
        }),
    accountingHash: brokerState.accountingHash,
    reconciliationStatus: reconciliation.report.reconciliation.status,
    accountingExact: reconciliation.report.metrics.accountingExact,
    unknownOrderCount: brokerState.unknownOrderCount,
    tradingDate: riskContext.tradingDate,
    unknownMutationCount: riskContext.unknownMutationCount,
    dailyTradedNotionalMicros: riskContext.dailyTradedNotionalMicros,
    dayStartEquityMicros: riskContext.dayStartEquityMicros,
    peakEquityMicros: riskContext.peakEquityMicros,
    sessionStoppedSides: reconciliation.sessionStoppedSides ?? [],
    sessionClosedRoundTrips: reconciliation.sessionClosedRoundTrips ?? [],
    sessionIncompleteSymbols: reconciliation.sessionIncompleteSymbols ?? [],
    sessionClosedRoundTripsErrorMessage: reconciliation.sessionClosedRoundTripsError?.message ?? null,
    sessionEquityFees: reconciliation.sessionEquityFees ?? [],
  })
  return Result.isSuccess(hash) ? hash.success : undefined
}

export const reconciliationDeferralContext = (
  reconciliation: ReconciliationPassResult | undefined,
  expectedAuthorityGenerationHash?: string,
): ReconciliationDeferralContext | undefined => {
  if (reconciliation === undefined) return undefined
  if (
    reconciliation.report.reconciliation.status !== ReconciliationStatus.Exact ||
    reconciliation.brokerState.reconciliation.status !== ReconciliationStatus.Exact ||
    reconciliation.report.metrics.accountingExact !== true ||
    reconciliation.riskContext.unknownMutationCount !== 0 ||
    reconciliation.brokerState.unknownOrderCount !== 0
  ) {
    return undefined
  }
  const authority = reconciliation.riskContext.authority
  if (
    authority === null ||
    authority.maximum !== Authority.Execution ||
    authority.effective !== Authority.Execution ||
    authority.kill !== KillState.Clear ||
    (expectedAuthorityGenerationHash !== undefined && authority.generationHash !== expectedAuthorityGenerationHash)
  ) {
    return undefined
  }
  const brokerStateHash = deferralBrokerStateHash(reconciliation)
  if (brokerStateHash === undefined) return undefined
  return {
    brokerStateHash,
    authorityGenerationHash: authority.generationHash,
    authorityVersion: authority.version,
    authorityUpdatedAt: authority.updatedAt,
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
  readonly cycle?: Pick<AutonomousCycle, 'identity' | 'state' | 'bindings' | 'stateVersion' | 'createdAt' | 'window'>
  readonly readiness: DecisionReadiness | undefined
  readonly awaitingDurableInferenceResult?: true
  readonly observedAt: string
  readonly boundCycles: readonly Pick<AutonomousCycle, 'identity' | 'stateVersion'>[]
  readonly reconciliation: ReconciliationPassResult | undefined
  readonly expectedAuthorityGenerationHash?: string
  readonly featureFlagsKey?: string
}): ConcurrentEntryDeferral | undefined => {
  const recon = reconciliationDeferralContext(input.reconciliation, input.expectedAuthorityGenerationHash)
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
      featureFlagsKey: input.featureFlagsKey ?? '',
      ...recon,
    }
  }

  if (
    input.cycle === undefined ||
    input.cycle.state !== CycleState.Active ||
    input.cycle.bindings.snapshotId !== undefined ||
    input.cycle.bindings.decisionHash !== undefined ||
    !isDeferrableEntryReadiness(input.readiness, input.awaitingDurableInferenceResult)
  ) {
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
    featureFlagsKey: input.featureFlagsKey ?? '',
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
    readonly featureFlagsKey?: string
  },
): deferral is ConcurrentEntryDeferral => {
  if (deferral === undefined || current.reconciliation === undefined) return false
  if (!Number.isSafeInteger(current.nowMs) || current.nowMs >= deferral.wakeAtMs) return false
  if (
    current.unboundExpiresAtMs !== undefined &&
    (!Number.isSafeInteger(current.unboundExpiresAtMs) || current.nowMs >= current.unboundExpiresAtMs)
  ) {
    return false
  }
  return (
    deferral.cycleId === current.cycleId &&
    deferral.cycleStateVersion === current.cycleStateVersion &&
    deferral.boundCycleKey === current.boundCycleKey &&
    deferral.featureFlagsKey === (current.featureFlagsKey ?? '') &&
    deferral.brokerStateHash === current.reconciliation.brokerStateHash &&
    deferral.authorityGenerationHash === current.reconciliation.authorityGenerationHash &&
    deferral.authorityVersion === current.reconciliation.authorityVersion &&
    deferral.authorityUpdatedAt === current.reconciliation.authorityUpdatedAt
  )
}
