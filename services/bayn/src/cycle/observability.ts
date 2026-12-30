import { Result } from 'effect'

import { Authority, KillState, ReconciliationStatus } from '../execution/contracts'

import { utcInstantFromEpochMillisResult, type UtcEpochMillisFailure } from '../time'
import { CycleState, CycleTerminalReason, type ExecutionCalendarObservation } from './model'
import { EntryAllocationReason } from './entry-allocation-observation'

export interface CycleOperationsThresholds {
  readonly cycleStallThresholdMs: number
  readonly reconciliationStaleThresholdMs: number
  readonly unknownMutationThresholdMs: number
}

export interface CycleOperationsSnapshot {
  readonly cycleId: string
  readonly accountId: string
  readonly signalSessionDate: string
  readonly executionSessionDate: string
  readonly executionCalendarSchemaVersion: ExecutionCalendarObservation['executionCalendarSchemaVersion']
  readonly phase: CycleState
  readonly snapshotId: string | null
  readonly decisionHash: string | null
  readonly terminalReason: CycleTerminalReason | null
  readonly publicationDeadlineAt: string | null
  readonly submissionOpenAt: string
  readonly submissionCutoffAt: string
  readonly executionOpenAt: string
  readonly executionCloseAt: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly terminalAt: string | null
  /** A read-only explanation; the immutable target-plan reason and trading policy are unchanged. */
  readonly entryAllocationReason?: EntryAllocationReason | null
}

export interface DurableAuthorityObservation {
  readonly generationHash: string
  readonly maximum: Authority
  readonly effective: Authority
  readonly kill: KillState
  readonly reason: string | null
  readonly updatedAt: string
}

export interface ReconciliationObservation {
  readonly accountId: string
  readonly reconciliationId: string
  readonly status: ReconciliationStatus
  readonly discrepancyCount: number
  readonly reconciledAt: string
  readonly coversLatestMutation: boolean
}

export interface MutationObservation {
  readonly eventCount: number
  readonly recoveryFoundCount: number
  readonly approvedIntentCount: number
  readonly acknowledgedIntentCount: number
  readonly unresolvedCount: number
  readonly oldestUnresolvedAt: string | null
  readonly latestOccurredAt: string | null
}

export type ObservedTargetPlanStatus = 'PLANNED' | 'NO_TRADE' | 'BLOCKED'

export interface CycleDecisionObservation {
  readonly createdAt: string
  readonly marketDataObservedAt: string | null
  readonly barCount: number
  readonly quoteCount: number
  readonly tradeCount: number
  readonly targetPlanStatus: ObservedTargetPlanStatus
  readonly targetPlanReason: string | null
  readonly candidateScreen: {
    readonly screenedCount: number
    readonly requestedSymbols: readonly string[]
    readonly excludedSymbols: Readonly<Record<string, string>>
    readonly receivedSymbols: readonly string[]
  } | null
  readonly targetCount: number
  readonly orderedIntentCount: number
  readonly dispatchable: boolean
  readonly riskBlockReason: string | null
  readonly riskBlockReasonCount: number
}

export interface CycleExecutionFunnelObservation {
  /** Execution facts are scoped to the current cycle, or the latest terminal cycle when idle. */
  readonly decision: CycleDecisionObservation | null
  readonly intentCount: number
  readonly plannedIntentCount: number
  readonly approvedIntentCount: number
  readonly ioStartedIntentCount: number
  readonly acknowledgedIntentCount: number
  readonly unknownIntentCount: number
  readonly terminalIntentCount: number
  readonly recoveredIntentCount: number
  readonly filledIntentCount: number
  readonly canceledIntentCount: number
  readonly expiredIntentCount: number
  readonly rejectedIntentCount: number
  readonly blockedIntentCount: number
  readonly orderCount: number
  readonly openOrderCount: number
  readonly filledOrderCount: number
  /** Distinct broker orders with at least one durable fill, independent of latest order status. */
  readonly executedOrderCount: number
  readonly canceledOrderCount: number
  readonly expiredOrderCount: number
  readonly rejectedOrderCount: number
  readonly fillCount: number
  readonly buyFillCount: number
  readonly sellFillCount: number
  readonly latestIntentAt: string | null
  readonly latestOrderAt: string | null
  readonly latestFillAt: string | null
  readonly maximumIntentToSubmitLatencyMs: number | null
  readonly maximumOrderAcknowledgementLatencyMs: number | null
  readonly maximumOrderObservationLatencyMs: number | null
  readonly maximumIntentToBrokerFillLatencyMs: number | null
  readonly maximumFillIngestionLatencyMs: number | null
  readonly latencyClockRegressionCount: number
  readonly maximumFillLatencyMs: number | null
  /** Null means no complete broker position snapshot has been observed. */
  readonly positionSnapshotObservedAt: string | null
  readonly positionCount: number | null
  readonly grossExposureMicros: string | null
  readonly netExposureMicros: string | null
  readonly unrealizedPnlMicros: string | null
  readonly accountObservedAt: string | null
  readonly cashMicros: string | null
  readonly equityMicros: string | null
  readonly buyingPowerMicros: string | null
}

export interface AccountingEconomicsObservation {
  /** Cumulative retained account history across authority generations, not a session or runtime cohort. */
  readonly scope: 'ACCOUNT_HISTORY'
  readonly fillCount: number
  readonly transactionCount: number
  readonly receiptCount: number
  /** SELL accounting transactions, including partial fills; not completed position episodes. */
  readonly realizedCloseCount: number
  readonly unaccountedFillCount: number
  readonly unreceiptedTransactionCount: number
  readonly grossRealizedPnlMicros: string
  /** Fill fees and posted broker fee effects; unposted fees and operating expenses are excluded. */
  readonly executionFeesMicros: string
  readonly netRealizedPnlAfterExecutionFeesMicros: string
}

export interface ForwardPerformanceObservation {
  readonly createdAt: string
  readonly authorityGenerationHash: string
  /** The retained receipt's source binding, never the current runtime revision. */
  readonly sourceRevision: string | null
  readonly windowOpenedAt: string | null
  readonly windowClosedAt: string | null
  readonly evidenceStatus: 'SUFFICIENT' | 'INSUFFICIENT_EVIDENCE'
  readonly profitability: 'PROFITABLE' | 'NOT_PROFITABLE' | 'UNDETERMINED'
  readonly grossRealizedPnlMicros: string | null
  readonly brokerExecutionFeesMicros: string | null
  readonly otherChargedCostsMicros: string | null
  readonly netRealizedPnlAfterCostsMicros: string | null
  readonly netRealizedReturnDecimal: string | null
  readonly completedExecutionCount: number
  readonly realizedCloseCount: number
  readonly accountingReceiptsExact: boolean
  readonly ledgerExact: boolean
}

export enum ForwardPerformanceUnavailableReason {
  NoPersistedReceipt = 'NO_PERSISTED_RECEIPT',
}

export interface CycleEconomicsObservation {
  readonly accounting: AccountingEconomicsObservation
  readonly forwardPerformance: ForwardPerformanceObservation | null
  readonly forwardPerformanceUnavailableReason: ForwardPerformanceUnavailableReason | null
}

export interface CycleOperationsProjection {
  readonly current: CycleOperationsSnapshot | null
  readonly last: CycleOperationsSnapshot | null
  readonly unfinishedCycleCount: number
  readonly concurrentCyclesVerified?: true
  readonly releasedStopGap?: { readonly awaitingMs: number; readonly confirmedMs: number }
  readonly authority: DurableAuthorityObservation | null
  readonly reconciliation: ReconciliationObservation | null
  readonly mutations: MutationObservation
  readonly execution?: CycleExecutionFunnelObservation
  readonly economics?: CycleEconomicsObservation
}

export enum CycleOperationsCondition {
  Unknown = 'UNKNOWN',
  Waiting = 'WAITING',
  Running = 'RUNNING',
  Stalled = 'STALLED',
  Failed = 'FAILED',
}

export enum CycleOperationsReason {
  ObservationUnavailable = 'OBSERVATION_UNAVAILABLE',
  NoCycleRecorded = 'NO_CYCLE_RECORDED',
  AwaitingSignalPublication = 'AWAITING_SIGNAL_PUBLICATION',
  AwaitingSubmissionOpen = 'AWAITING_SUBMISSION_OPEN',
  AwaitingActivation = 'AWAITING_ACTIVATION',
  AwaitingDecision = 'AWAITING_DECISION',
  Active = 'ACTIVE',
  LastCycleCompleted = 'LAST_CYCLE_COMPLETED',
  LastCycleNoTrade = 'LAST_CYCLE_NO_TRADE',
  TurnoverBudgetExhausted = 'TURNOVER_BUDGET_EXHAUSTED',
  LastCycleBlocked = 'LAST_CYCLE_BLOCKED',
  UnusedEntryExpired = 'UNUSED_ENTRY_EXPIRED',
  MissedPublicationDeadline = 'MISSED_PUBLICATION_DEADLINE',
  MissedSubmissionCutoff = 'MISSED_SUBMISSION_CUTOFF',
  MissedExecutionClose = 'MISSED_EXECUTION_CLOSE',
  AttemptStale = 'ATTEMPT_STALE',
  MultipleUnfinishedCycles = 'MULTIPLE_UNFINISHED_CYCLES',
  AuthorityMissing = 'AUTHORITY_MISSING',
  AuthorityMaximumMismatch = 'AUTHORITY_MAXIMUM_MISMATCH',
  KillActive = 'KILL_ACTIVE',
  UnresolvedMutation = 'UNRESOLVED_MUTATION',
  ReconciliationMissing = 'RECONCILIATION_MISSING',
  ReconciliationDiscrepancy = 'RECONCILIATION_DISCREPANCY',
  ReconciliationPredatesMutation = 'RECONCILIATION_PREDATES_MUTATION',
  ReconciliationStale = 'RECONCILIATION_STALE',
  CashFeesPending = 'CASH_FEES_PENDING',
  ResearchCapitalBootstrapRecovered = 'RESEARCH_CAPITAL_BOOTSTRAP_RECOVERED',
}

export interface CycleOperationsAlerts {
  readonly cycleStalled: boolean
  readonly cycleFailed: boolean
  readonly unknownMutationStale: boolean
  readonly reconciliationBlocked: boolean
  readonly killActive: boolean
  readonly authorityIncoherent: boolean
}

export interface CycleOperationsStatus extends CycleOperationsProjection {
  readonly schemaVersion: 'bayn.cycle-operations-status.v1'
  readonly condition: CycleOperationsCondition
  readonly reason: CycleOperationsReason
  readonly checkedAt: string | null
  readonly attemptAgeMs: number | null
  readonly oldestUnresolvedMutationAgeMs: number | null
  readonly reconciliationAgeMs: number | null
  readonly reconciliationCoversLatestMutation: boolean | null
  readonly zeroMutation: boolean | null
  readonly alerts: CycleOperationsAlerts
  readonly error: string | null
}

export type CycleOperationsStatusFailure = {
  readonly _tag: 'CycleOperationsClockInvalid'
  readonly nowMs: number
  readonly cause: UtcEpochMillisFailure
}

export const renderCycleOperationsStatusFailure = (failure: CycleOperationsStatusFailure): string => {
  switch (failure.cause._tag) {
    case 'UtcEpochMillisNotSafeInteger':
      return `cycle operations clock must be a safe integer epoch millisecond: observed=${failure.nowMs}`
    case 'UtcEpochMillisOutOfRange':
      return `cycle operations clock is outside the supported UTC range: observed=${failure.nowMs}`
  }
}

const ageAt = (instant: string | null, nowMs: number): number | null =>
  instant === null ? null : Math.max(0, nowMs - Date.parse(instant))

const initialProjection = (): CycleOperationsProjection => ({
  current: null,
  last: null,
  unfinishedCycleCount: 0,
  authority: null,
  reconciliation: null,
  mutations: {
    eventCount: 0,
    recoveryFoundCount: 0,
    approvedIntentCount: 0,
    acknowledgedIntentCount: 0,
    unresolvedCount: 0,
    oldestUnresolvedAt: null,
    latestOccurredAt: null,
  },
})

export const unknownCycleOperationsStatus = (error: string | null = null): CycleOperationsStatus => ({
  schemaVersion: 'bayn.cycle-operations-status.v1',
  ...initialProjection(),
  condition: CycleOperationsCondition.Unknown,
  reason: CycleOperationsReason.ObservationUnavailable,
  checkedAt: null,
  attemptAgeMs: null,
  oldestUnresolvedMutationAgeMs: null,
  reconciliationAgeMs: null,
  reconciliationCoversLatestMutation: null,
  zeroMutation: null,
  alerts: {
    cycleStalled: false,
    cycleFailed: false,
    unknownMutationStale: false,
    reconciliationBlocked: false,
    killActive: false,
    authorityIncoherent: false,
  },
  error,
})

const lifecycleCondition = (
  projection: CycleOperationsProjection,
  nowMs: number,
  cycleStallThresholdMs: number,
  maximumAuthority: Authority,
): readonly [CycleOperationsCondition, CycleOperationsReason] => {
  const current = projection.current
  if (current === null) {
    if (projection.last?.phase === CycleState.Blocked) {
      if (projection.last.terminalReason === CycleTerminalReason.UnusedEntryExpired)
        return [CycleOperationsCondition.Waiting, CycleOperationsReason.UnusedEntryExpired]
      return [
        maximumAuthority !== Authority.Execution ||
        (projection.last.terminalReason === CycleTerminalReason.Authority &&
          nowMs >= Date.parse(projection.last.executionCloseAt))
          ? CycleOperationsCondition.Waiting
          : CycleOperationsCondition.Failed,
        CycleOperationsReason.LastCycleBlocked,
      ]
    }
    if (projection.last?.phase === CycleState.Completed) {
      return [CycleOperationsCondition.Waiting, CycleOperationsReason.LastCycleCompleted]
    }
    if (projection.last?.phase === CycleState.NoTrade) {
      return [
        CycleOperationsCondition.Waiting,
        projection.last.entryAllocationReason === EntryAllocationReason.TurnoverBudgetExhausted
          ? CycleOperationsReason.TurnoverBudgetExhausted
          : CycleOperationsReason.LastCycleNoTrade,
      ]
    }
    return [CycleOperationsCondition.Waiting, CycleOperationsReason.NoCycleRecorded]
  }

  if (current.phase === CycleState.Pending) {
    if (nowMs >= Date.parse(current.submissionCutoffAt)) {
      return [CycleOperationsCondition.Stalled, CycleOperationsReason.MissedSubmissionCutoff]
    }
    if (current.snapshotId === null) {
      if (current.publicationDeadlineAt !== null)
        return nowMs >= Date.parse(current.publicationDeadlineAt)
          ? [CycleOperationsCondition.Stalled, CycleOperationsReason.MissedPublicationDeadline]
          : [CycleOperationsCondition.Waiting, CycleOperationsReason.AwaitingSignalPublication]
      const startedAt = Math.max(Date.parse(current.createdAt), Date.parse(current.submissionOpenAt))
      return nowMs - startedAt >= cycleStallThresholdMs
        ? [CycleOperationsCondition.Stalled, CycleOperationsReason.AttemptStale]
        : [CycleOperationsCondition.Waiting, CycleOperationsReason.AwaitingSignalPublication]
    }
    if (nowMs < Date.parse(current.submissionOpenAt)) {
      return [CycleOperationsCondition.Waiting, CycleOperationsReason.AwaitingSubmissionOpen]
    }
    const progressStartedAt = Math.max(Date.parse(current.updatedAt), Date.parse(current.submissionOpenAt))
    if (nowMs - progressStartedAt >= cycleStallThresholdMs) {
      return [CycleOperationsCondition.Stalled, CycleOperationsReason.AttemptStale]
    }
    return [CycleOperationsCondition.Running, CycleOperationsReason.AwaitingActivation]
  }

  if (current.phase === CycleState.Active) {
    if (current.decisionHash === null) {
      if (nowMs >= Date.parse(current.submissionCutoffAt)) {
        return [CycleOperationsCondition.Stalled, CycleOperationsReason.MissedSubmissionCutoff]
      }
      if (nowMs < Date.parse(current.submissionOpenAt)) {
        return [CycleOperationsCondition.Waiting, CycleOperationsReason.AwaitingSubmissionOpen]
      }
      return [CycleOperationsCondition.Running, CycleOperationsReason.AwaitingDecision]
    }
    if (nowMs >= Date.parse(current.executionCloseAt)) {
      return [CycleOperationsCondition.Stalled, CycleOperationsReason.MissedExecutionClose]
    }
    return [CycleOperationsCondition.Running, CycleOperationsReason.Active]
  }

  return [CycleOperationsCondition.Failed, CycleOperationsReason.MultipleUnfinishedCycles]
}

interface CycleOperationsDecisionFacts {
  readonly authorityMissing: boolean
  readonly authorityMaximumMismatch: boolean
  readonly killActive: boolean
  readonly reconciliationMissing: boolean
  readonly reconciliationDiscrepancy: boolean
  readonly reconciliationPredatesMutation: boolean
  readonly reconciliationStale: boolean
  readonly awaitingCashFees: boolean
}

const decideCycleOperationsCondition = (
  projection: CycleOperationsProjection,
  nowMs: number,
  cycleStallThresholdMs: number,
  maximumAuthority: Authority,
  facts: CycleOperationsDecisionFacts,
): readonly [CycleOperationsCondition, CycleOperationsReason] => {
  if (projection.unfinishedCycleCount > 1 && projection.concurrentCyclesVerified !== true) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.MultipleUnfinishedCycles]
  }
  if (
    projection.current?.phase === CycleState.Active &&
    projection.current.decisionHash === null &&
    nowMs >= Date.parse(projection.current.submissionCutoffAt)
  ) {
    return [CycleOperationsCondition.Stalled, CycleOperationsReason.MissedSubmissionCutoff]
  }
  if (facts.authorityMissing) return [CycleOperationsCondition.Failed, CycleOperationsReason.AuthorityMissing]
  if (facts.authorityMaximumMismatch) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.AuthorityMaximumMismatch]
  }
  if (facts.killActive) return [CycleOperationsCondition.Failed, CycleOperationsReason.KillActive]
  if (projection.mutations.unresolvedCount > 0) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.UnresolvedMutation]
  }
  if (facts.reconciliationMissing) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.ReconciliationMissing]
  }
  if (facts.reconciliationDiscrepancy) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.ReconciliationDiscrepancy]
  }
  if (facts.reconciliationPredatesMutation) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.ReconciliationPredatesMutation]
  }
  const lifecycle = lifecycleCondition(projection, nowMs, cycleStallThresholdMs, maximumAuthority)
  if (facts.awaitingCashFees) {
    return lifecycle[0] === CycleOperationsCondition.Stalled || lifecycle[0] === CycleOperationsCondition.Failed
      ? lifecycle
      : [CycleOperationsCondition.Waiting, CycleOperationsReason.CashFeesPending]
  }
  if (facts.reconciliationStale) {
    return [CycleOperationsCondition.Failed, CycleOperationsReason.ReconciliationStale]
  }
  return lifecycle
}

const deriveCycleOperationsStatusWithCheckedAt = (
  projection: CycleOperationsProjection,
  nowMs: number,
  maximumAuthority: Authority,
  thresholds: CycleOperationsThresholds,
  checkedAt: string,
  awaitingCashFees: boolean,
): CycleOperationsStatus => {
  const attemptAgeMs = ageAt(projection.current?.updatedAt ?? null, nowMs)
  const oldestUnresolvedMutationAgeMs = ageAt(projection.mutations.oldestUnresolvedAt, nowMs)
  const reconciliationAgeMs = ageAt(projection.reconciliation?.reconciledAt ?? null, nowMs)
  const authorityMissing = maximumAuthority === Authority.Execution && projection.authority === null
  const authorityMaximumMismatch = projection.authority !== null && projection.authority.maximum !== maximumAuthority
  const authorityIncoherent = authorityMissing || authorityMaximumMismatch
  const killActive = projection.authority?.kill === KillState.Active
  const reconciliationMissing = maximumAuthority === Authority.Execution && projection.reconciliation === null
  const reconciliationDiscrepancy = projection.reconciliation?.status === ReconciliationStatus.Discrepancy
  const reconciliationCoversLatestMutation = projection.reconciliation?.coversLatestMutation ?? null
  const reconciliationPredatesMutation =
    maximumAuthority === Authority.Execution && reconciliationCoversLatestMutation === false
  const reconciliationStale =
    maximumAuthority === Authority.Execution &&
    reconciliationAgeMs !== null &&
    reconciliationAgeMs >= thresholds.reconciliationStaleThresholdMs
  const reconciliationBlocked =
    awaitingCashFees ||
    reconciliationMissing ||
    reconciliationDiscrepancy ||
    reconciliationPredatesMutation ||
    reconciliationStale
  const unknownMutationStale =
    projection.mutations.unresolvedCount > 0 &&
    oldestUnresolvedMutationAgeMs !== null &&
    oldestUnresolvedMutationAgeMs >= thresholds.unknownMutationThresholdMs
  const [condition, reason] = decideCycleOperationsCondition(
    projection,
    nowMs,
    thresholds.cycleStallThresholdMs,
    maximumAuthority,
    {
      authorityMissing,
      authorityMaximumMismatch,
      killActive,
      reconciliationMissing,
      reconciliationDiscrepancy,
      reconciliationPredatesMutation,
      reconciliationStale,
      awaitingCashFees,
    },
  )

  return {
    schemaVersion: 'bayn.cycle-operations-status.v1',
    ...projection,
    condition,
    reason,
    checkedAt,
    attemptAgeMs,
    oldestUnresolvedMutationAgeMs,
    reconciliationAgeMs,
    reconciliationCoversLatestMutation,
    zeroMutation: projection.mutations.eventCount === 0,
    alerts: {
      cycleStalled: condition === CycleOperationsCondition.Stalled,
      cycleFailed: condition === CycleOperationsCondition.Failed,
      unknownMutationStale,
      reconciliationBlocked,
      killActive,
      authorityIncoherent,
    },
    error: null,
  }
}

export const deriveCycleOperationsStatusResult = (
  projection: CycleOperationsProjection,
  nowMs: number,
  maximumAuthority: Authority,
  thresholds: CycleOperationsThresholds,
  awaitingCashFees = false,
): Result.Result<CycleOperationsStatus, CycleOperationsStatusFailure> =>
  Result.map(
    Result.mapError(
      utcInstantFromEpochMillisResult(nowMs),
      (cause): CycleOperationsStatusFailure => ({ _tag: 'CycleOperationsClockInvalid', nowMs, cause }),
    ),
    (checkedAt) =>
      deriveCycleOperationsStatusWithCheckedAt(
        projection,
        nowMs,
        maximumAuthority,
        thresholds,
        checkedAt,
        awaitingCashFees,
      ),
  )
