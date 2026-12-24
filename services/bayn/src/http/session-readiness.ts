import { CycleState, CycleTerminalReason } from '../cycle/model'
import { CycleOperationsCondition } from '../cycle/observability'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { executionControllerStatusHasCompletion } from '../execution/controller-status'
import { Authority, KillState, ReconciliationStatus } from '../execution/contracts'
import { defaultJevProtocolDocument } from '../jev/protocol'
import { isReady, type RuntimeState } from '../runtime-state'
import { accountTradingDate } from '../time'

const executionPrerequisitesReady = (state: RuntimeState, runtimeReady: boolean): boolean => {
  const controller = state.executionController
  const status = controller?.status
  return (
    runtimeReady &&
    state.capitalActivation?._tag === 'Realized' &&
    state.cycle.authority?.maximum === Authority.Execution &&
    state.cycle.authority.effective === Authority.Execution &&
    state.cycle.authority.kill === KillState.Clear &&
    state.cycle.reconciliation?.status === ReconciliationStatus.Exact &&
    state.cycle.reconciliationCoversLatestMutation === true &&
    state.cycle.mutations.unresolvedCount === 0 &&
    state.broker?.readAvailable === true &&
    state.broker.accountBound === true &&
    controller?.readAvailable === true &&
    status !== null &&
    status !== undefined &&
    status.active &&
    status.controllerKey === controller.controllerKey &&
    status.planHash === controller.planHash &&
    executionControllerStatusHasCompletion(status)
  )
}

export const executionSessionPreflightReady = (state: RuntimeState, runtimeReady = isReady(state)): boolean =>
  state.cycle.current?.phase === CycleState.Active &&
  state.cycle.current.executionCalendarSchemaVersion !== 'bayn.continuous-market-hours.v1' &&
  executionPrerequisitesReady(state, runtimeReady)

export enum ExecutionSessionCondition {
  Unavailable = 'UNAVAILABLE',
  Blocked = 'BLOCKED',
  RecoveryOnly = 'RECOVERY_ONLY',
  Preopen = 'PREOPEN',
  Warmup = 'WARMUP',
  AwaitingDecision = 'AWAITING_DECISION',
  DecisionLagging = 'DECISION_LAGGING',
  InputUnavailable = 'INPUT_UNAVAILABLE',
  EvaluationUnavailable = 'EVALUATION_UNAVAILABLE',
  Executing = 'EXECUTING',
  Closing = 'CLOSING',
  Abstaining = 'ABSTAINING',
  Rearming = 'REARMING',
  Closed = 'CLOSED',
}

const readySessionConditions = new Set([
  ExecutionSessionCondition.Preopen,
  ExecutionSessionCondition.Warmup,
  ExecutionSessionCondition.AwaitingDecision,
  ExecutionSessionCondition.Executing,
  ExecutionSessionCondition.Closing,
  ExecutionSessionCondition.Abstaining,
  ExecutionSessionCondition.Rearming,
])

const hasCurrentAdmissionProtection = (state: RuntimeState, checkedAtMs: number): boolean => {
  const pass = state.autonomousCycleLoop.lastPass
  if (
    pass?.result !== 'SUCCESS' ||
    pass.outcome !== 'ADMISSION_WAITING' ||
    (pass.readiness?.reason !== DecisionReadinessReason.AccountProtection &&
      pass.readiness?.reason !== DecisionReadinessReason.TurnoverBudgetExhausted) ||
    pass.admissionProtection === undefined ||
    state.cycle.current !== null ||
    state.cycle.unfinishedCycleCount !== 0 ||
    !Number.isSafeInteger(checkedAtMs)
  )
    return false
  const proof = pass.admissionProtection
  return (
    proof.authorityGenerationHash === state.cycle.authority?.generationHash &&
    proof.authorityUpdatedAt === state.cycle.authority.updatedAt &&
    proof.reconciliationId === state.cycle.reconciliation?.reconciliationId &&
    proof.tradingDate === accountTradingDate(new Date(checkedAtMs).toISOString()) &&
    Date.parse(pass.observedAt) <= checkedAtMs &&
    checkedAtMs < Date.parse(proof.validUntil)
  )
}

export const expectedSessionWithoutCycle = (state: RuntimeState) => {
  const controller = state.executionController
  const status = controller?.status
  if (controller === undefined || status == null) return undefined
  const expected = status.expectedSession
  if (
    expected === undefined ||
    status.controllerKey !== controller.controllerKey ||
    status.planHash !== controller.planHash ||
    state.cycle.current !== null ||
    (state.cycle.last !== null && state.cycle.last.executionSessionDate >= expected.date)
  )
    return undefined
  return expected
}

export const executionSessionReadiness = (
  state: RuntimeState,
  runtimeReady: boolean,
  expected = expectedSessionWithoutCycle(state),
) => {
  const session = expected === undefined ? (state.cycle.current ?? state.cycle.last) : null
  const checkedAtMs = Date.parse(state.health.checkedAt ?? '')
  const firstObservationMs =
    expected !== undefined
      ? Date.parse(expected.firstObservationAt)
      : session === null
        ? Number.NaN
        : session.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
          ? Date.parse(session.submissionOpenAt)
          : Math.max(
              Date.parse(session.submissionOpenAt),
              Date.parse(session.executionOpenAt) + 60_000 + defaultJevProtocolDocument.decisionDelaySeconds * 1_000,
            )
  const deadlineMs =
    session === null
      ? firstObservationMs + defaultJevProtocolDocument.maximumDecisionLagMs
      : Math.max(firstObservationMs, Date.parse(session.createdAt)) + defaultJevProtocolDocument.maximumDecisionLagMs
  const result = (condition: ExecutionSessionCondition) => ({
    schemaVersion: 'bayn.execution-session-readiness.v1',
    condition,
    ready: readySessionConditions.has(condition),
    executionSessionDate: expected?.date ?? session?.executionSessionDate ?? null,
    cycleId: session?.cycleId ?? null,
    controllerPlanHash: state.executionController?.planHash ?? null,
    checkedAt: state.health.checkedAt,
    firstObservationAt: Number.isFinite(firstObservationMs) ? new Date(firstObservationMs).toISOString() : null,
    decisionDeadlineAt: Number.isFinite(deadlineMs) ? new Date(deadlineMs).toISOString() : null,
  })
  if (state.capitalActivation?._tag === 'Realized' && state.cycle.authority?.kill === KillState.Active) {
    return result(ExecutionSessionCondition.RecoveryOnly)
  }
  if (
    state.cycle.condition === CycleOperationsCondition.Failed ||
    state.cycle.condition === CycleOperationsCondition.Stalled
  ) {
    return result(ExecutionSessionCondition.Blocked)
  }
  if (
    state.broker?.accountBound === true &&
    state.broker.readAvailable === false &&
    state.broker.observationFailure === 'CASH_FEES_PENDING' &&
    state.cycle.condition !== CycleOperationsCondition.Unknown &&
    Object.values(state.health.dependencies).every(({ status }) => status === 'AVAILABLE')
  ) {
    return result(ExecutionSessionCondition.Blocked)
  }
  if (!Number.isFinite(checkedAtMs) || !executionPrerequisitesReady(state, runtimeReady)) {
    return result(ExecutionSessionCondition.Unavailable)
  }
  if (hasCurrentAdmissionProtection(state, checkedAtMs)) return result(ExecutionSessionCondition.Blocked)
  if (expected !== undefined) {
    if (checkedAtMs >= Date.parse(expected.submissionCutoffAt)) return result(ExecutionSessionCondition.Closed)
    if (checkedAtMs < Date.parse(expected.submissionOpenAt)) return result(ExecutionSessionCondition.Preopen)
    if (checkedAtMs < firstObservationMs) return result(ExecutionSessionCondition.Warmup)
    return result(
      checkedAtMs < deadlineMs ? ExecutionSessionCondition.AwaitingDecision : ExecutionSessionCondition.Unavailable,
    )
  }
  if (session === null) return result(ExecutionSessionCondition.Unavailable)
  if (session.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1')
    return result(
      state.cycle.current === null ? ExecutionSessionCondition.Closed : ExecutionSessionCondition.RecoveryOnly,
    )
  if (checkedAtMs >= Date.parse(session.executionCloseAt)) return result(ExecutionSessionCondition.Closed)
  if (state.cycle.current?.decisionHash !== null && state.cycle.current?.decisionHash !== undefined) {
    return result(
      checkedAtMs >= Date.parse(session.submissionCutoffAt)
        ? ExecutionSessionCondition.Closing
        : ExecutionSessionCondition.Executing,
    )
  }
  if (checkedAtMs >= Date.parse(session.submissionCutoffAt)) return result(ExecutionSessionCondition.Closed)
  if (state.cycle.current === null) {
    return result(
      session.phase === CycleState.NoTrade
        ? ExecutionSessionCondition.Abstaining
        : session.phase === CycleState.Completed || session.terminalReason === CycleTerminalReason.UnusedEntryExpired
          ? ExecutionSessionCondition.Rearming
          : ExecutionSessionCondition.Blocked,
    )
  }
  if (state.cycle.current.phase !== CycleState.Active) return result(ExecutionSessionCondition.Unavailable)
  if (checkedAtMs < Date.parse(session.submissionOpenAt)) return result(ExecutionSessionCondition.Preopen)
  const pass = state.autonomousCycleLoop.lastPass
  const readiness =
    pass?.result === 'SUCCESS' &&
    pass.outcome !== 'ADMISSION_WAITING' &&
    pass.readiness !== undefined &&
    Date.parse(pass.observedAt) >= Date.parse(session.updatedAt)
      ? pass.readiness
      : undefined
  if (
    readiness?.reason === DecisionReadinessReason.AccountProtection ||
    readiness?.reason === DecisionReadinessReason.TurnoverBudgetExhausted
  )
    return result(ExecutionSessionCondition.Blocked)
  if (checkedAtMs < firstObservationMs) return result(ExecutionSessionCondition.Warmup)
  if (readiness !== undefined) {
    if (readiness.reason === DecisionReadinessReason.NoEligibleCandidate)
      return result(ExecutionSessionCondition.Abstaining)
    if (
      readiness.reason === DecisionReadinessReason.InferenceUnavailable ||
      readiness.reason === DecisionReadinessReason.InferenceExpired
    )
      return result(ExecutionSessionCondition.EvaluationUnavailable)
    if (
      readiness.reason !== DecisionReadinessReason.DecisionPending &&
      readiness.reason !== DecisionReadinessReason.SignalWindowObserved
    ) {
      return result(ExecutionSessionCondition.InputUnavailable)
    }
  }
  return result(
    checkedAtMs >= deadlineMs ? ExecutionSessionCondition.DecisionLagging : ExecutionSessionCondition.AwaitingDecision,
  )
}
