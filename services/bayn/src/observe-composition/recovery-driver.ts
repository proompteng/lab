import { Effect, Result } from 'effect'

import type { AutonomousCycleStartupInput } from '../app'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { CycleState } from '../cycle/model'
import type { CycleRunResult } from '../cycle/runner/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { validateCyclePassTimeout, validateReconciliationInterval } from '../cycle/runner/reconciliation-cadence'
import { OperationalError, operationalError } from '../errors'
import type { Policy } from '../risk'
import type {
  ExecutionCapability,
  ObserveAutonomousCycleInput,
  ObserveStartupPreparation,
  RecoveryFirstCycleAdvance,
  RecoveryFirstCycleDriver,
  RecoveryFirstRuntime,
} from './model'
import {
  computeExecutionAdvanceDeadline,
  ExecutionDeadlineReason,
  executionEvidenceContinuationDelayMs,
  maximumHoldContinuationDelayMs,
  recoveryFirstCycleNextDelayMs,
  runRestateAdvanceWithinTimeout,
  unusedEntryHandoffDelayMs,
  type ExecutionAdvanceDeadline,
} from './recovery-driver/deadlines'
import {
  checkAdvancedMarketProjection,
  makeRecoveryFirstCycleDriverEffect,
  mutationDecisionBuilder,
  observeDecisionBuilder,
} from './recovery-driver/driver'
import { reconciliationPreparationCacheMachine } from './recovery-driver/machines'
import {
  reconciliationForPreparation,
  sourceWaitReconciliationVersion,
  unchangedCutReconciliationVersion,
  type RecoveryFirstDecisionBuilder,
} from './recovery-driver/reconciliation-cache'

export {
  checkAdvancedMarketProjection,
  ExecutionDeadlineReason,
  executionEvidenceContinuationDelayMs,
  maximumHoldContinuationDelayMs,
  mutationDecisionBuilder,
  observeDecisionBuilder,
  reconciliationForPreparation,
  reconciliationPreparationCacheMachine,
  recoveryFirstCycleNextDelayMs,
  runRestateAdvanceWithinTimeout,
  sourceWaitReconciliationVersion,
  unchangedCutReconciliationVersion,
  unusedEntryHandoffDelayMs,
  type ExecutionAdvanceDeadline,
}

/** A known eligibility boundary is a timer; missing source evidence waits for its stream. */
export const decisionReadinessContinuationDelayMs = (
  result: CycleRunResult,
  normalDelayMs: number,
  observedAt: string,
): number | undefined => {
  if (result.outcome !== 'RECOVERED' || result.action !== 'WAITING' || result.readiness === undefined) return undefined
  if (
    result.readiness.reason === DecisionReadinessReason.InferenceExpired ||
    result.readiness.reason === DecisionReadinessReason.ExecutionRiskExpired
  ) {
    const now = Date.parse(observedAt)
    const cycle = result.cycle
    const expiresAt = unusedEntryExpiresAt(cycle)
    return cycle.state === CycleState.Active &&
      cycle.bindings.snapshotId === undefined &&
      cycle.bindings.decisionHash === undefined &&
      now >= Math.max(Date.parse(cycle.createdAt), Date.parse(cycle.window.submissionOpenAt)) &&
      now < expiresAt
      ? 1
      : undefined
  }
  const sourceWindow =
    result.readiness.reason === DecisionReadinessReason.SnapshotUnavailable ||
    result.readiness.reason === DecisionReadinessReason.SnapshotStale
  if (
    (result.readiness.reason !== DecisionReadinessReason.LookbackWarmup &&
      result.readiness.reason !== DecisionReadinessReason.SignalWindowObserved &&
      result.readiness.reason !== DecisionReadinessReason.DecisionPending &&
      result.readiness.reason !== DecisionReadinessReason.InferenceUnavailable &&
      !sourceWindow) ||
    result.readiness.availableAt === undefined
  )
    return undefined
  const availableAt = Date.parse(result.readiness.availableAt)
  const now = Date.parse(observedAt)
  const cycle = result.cycle
  if (
    sourceWindow &&
    (cycle.state !== CycleState.Active ||
      cycle.bindings.snapshotId !== undefined ||
      cycle.bindings.decisionHash !== undefined ||
      now < Math.max(Date.parse(cycle.createdAt), Date.parse(cycle.window.submissionOpenAt)) ||
      availableAt >= unusedEntryExpiresAt(cycle))
  )
    return undefined
  const remainingMs = availableAt - now
  return Number.isSafeInteger(remainingMs) &&
    remainingMs > 0 &&
    remainingMs < normalDelayMs &&
    availableAt < Date.parse(result.cycle.window.submissionCutoffAt)
    ? remainingMs
    : undefined
}

/** Stream events discover new work. Timers only discharge a previously established obligation. */
export const executionAdvanceDeadline = (
  advanced: RecoveryFirstCycleAdvance,
  observedAt: string,
  policy: {
    readonly recoveryDelayMs: number
    readonly financialFreshnessMs: number
    readonly sessionCloseStartLeadMs: number
  },
): ExecutionAdvanceDeadline | undefined =>
  computeExecutionAdvanceDeadline(advanced, observedAt, policy, decisionReadinessContinuationDelayMs)

export const makeRecoveryFirstCycleDriver = (
  input: ObserveAutonomousCycleInput,
  startup: AutonomousCycleStartupInput,
  preparation: ObserveStartupPreparation,
  policy: Policy,
  capability: ExecutionCapability,
  buildDecision: RecoveryFirstDecisionBuilder,
  operation: 'autonomous cycle loop' | 'mutation autonomous cycle loop',
): Result.Result<Effect.Effect<RecoveryFirstCycleDriver, never, RecoveryFirstRuntime>, OperationalError> => {
  const cyclePassTimeoutMs = Math.min(input.reconciliationPassTimeoutMs, input.reconciliationIntervalMs)
  return Result.mapError(
    validateReconciliationInterval(input.reconciliationIntervalMs).pipe(
      Result.flatMap(() => validateCyclePassTimeout(cyclePassTimeoutMs, input.reconciliationIntervalMs)),
      Result.map(() =>
        makeRecoveryFirstCycleDriverEffect(
          input,
          startup,
          preparation,
          policy,
          capability,
          buildDecision,
          decisionReadinessContinuationDelayMs,
        ),
      ),
    ),
    (cause) =>
      operationalError({
        component: 'strategy',
        operation: 'cycle-loop',
        message: `${operation} failed to start`,
        cause,
      }),
  )
}
