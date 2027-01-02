import { Context, Duration, Effect, Semaphore } from 'effect'

import { mutationConsistencyDelayMs } from '../../broker/alpaca/model'
import { unusedEntryExpiresAt } from '../../cycle/entry-admission'
import { CycleState, CycleTerminalReason } from '../../cycle/model'
import { firstIntradayObservationAtMs, selectIntradayExecutionSession } from '../../cycle/runner/calendar-decisions'
import { CycleRunnerError, type CycleRunResult } from '../../cycle/runner/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { positionProtectionIntervalMs } from '../../jev/exit-policy'
import { continuousExecutionPolicy } from '../../market-hours'
import { operationCurrentTimeMillis, operationTimeoutOrElse } from '../../operation-timeout'
import { ActiveExecutionStages, type ActiveExecutionStage, withObservedStage } from '../../telemetry'
import { utcInstantFromEpochMillis } from '../../time'
import { mutationCyclePassTimeoutError } from '../decision-builder'
import type { RecoveryFirstCycleAdvance, RecoveryFirstWaitingCycleResult } from '../model'

export interface MutationRecoveryBackoffTracker {
  readonly recordDueAtMs: (dueAtMs: number) => void
  readonly readDueAtMs: () => number | undefined
}

export const makeMutationRecoveryBackoffTracker = (): MutationRecoveryBackoffTracker => {
  let earliestDueAtMs: number | undefined
  return {
    recordDueAtMs: (dueAtMs) => {
      if (!Number.isSafeInteger(dueAtMs)) return
      if (earliestDueAtMs === undefined || dueAtMs < earliestDueAtMs) {
        earliestDueAtMs = dueAtMs
      }
    },
    readDueAtMs: () => earliestDueAtMs,
  }
}

export const MutationRecoveryBackoffHints = Context.Reference<MutationRecoveryBackoffTracker | undefined>(
  '@proompteng/bayn/observe-composition/MutationRecoveryBackoffHints',
  { defaultValue: () => undefined },
)

export const minimumMutationRecoveryBackoffDelayMs = 50

export const mutationRecoveryBackoffDelayMs = (input: {
  readonly nowMs: number
  readonly dueAtMs?: number
  readonly observedAt?: string
  readonly explicitDelayMs?: number
  readonly recoveryDelayMs: number
}): number => {
  const upperBoundMs = Math.min(mutationConsistencyDelayMs, input.recoveryDelayMs)
  if (input.explicitDelayMs !== undefined && Number.isFinite(input.explicitDelayMs)) {
    return Math.max(1, Math.min(upperBoundMs, Math.ceil(input.explicitDelayMs)))
  }
  if (input.dueAtMs !== undefined && Number.isSafeInteger(input.dueAtMs) && Number.isSafeInteger(input.nowMs)) {
    return Math.min(upperBoundMs, Math.max(minimumMutationRecoveryBackoffDelayMs, input.dueAtMs - input.nowMs))
  }
  const observedMs = input.observedAt === undefined ? Number.NaN : Date.parse(input.observedAt)
  if (Number.isSafeInteger(observedMs) && Number.isSafeInteger(input.nowMs) && input.nowMs >= observedMs) {
    return Math.min(
      upperBoundMs,
      Math.max(minimumMutationRecoveryBackoffDelayMs, observedMs + mutationConsistencyDelayMs - input.nowMs),
    )
  }
  return upperBoundMs
}

export const runRestateAdvanceWithinTimeout = <A, E, R>(
  operationPermit: Semaphore.Semaphore,
  lifecycleAdvance: Effect.Effect<A, E, R>,
  timeoutMs: number,
  onTimeout: (error: CycleRunnerError) => Effect.Effect<A, E, R>,
  stage: 'bayn.execution.bounded-pass' | 'bayn.execution.generation-pass' = 'bayn.execution.bounded-pass',
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const startedAt = yield* operationCurrentTimeMillis
    const activeStages = (yield* ActiveExecutionStages) ?? new Map<symbol, ActiveExecutionStage>()
    let interruptionRequestedAt = startedAt
    return yield* operationPermit.withPermit(lifecycleAdvance).pipe(
      withObservedStage(stage, { slowAfterMs: null }),
      Effect.provideService(ActiveExecutionStages, activeStages),
      operationTimeoutOrElse({
        duration: Duration.millis(timeoutMs),
        onDeadline: operationCurrentTimeMillis.pipe(
          Effect.flatMap((requestedAt) => {
            interruptionRequestedAt = requestedAt
            return Effect.logWarning('Bayn execution pass interruption requested').pipe(
              Effect.annotateLogs({
                service: 'bayn',
                stage,
                timeoutMs,
                executionElapsedMs: Math.max(0, requestedAt - startedAt),
                activeStages: [...activeStages.values()].map(({ startedAt: stageStartedAt, ...stage }) => ({
                  ...stage,
                  elapsedMs: Math.max(0, requestedAt - stageStartedAt),
                })),
              }),
            )
          }),
        ),
        orElse: () =>
          operationCurrentTimeMillis.pipe(
            Effect.flatMap((finishedAt) =>
              Effect.logError('Bayn execution pass deadline exceeded').pipe(
                Effect.annotateLogs({
                  service: 'bayn',
                  stage,
                  timeoutMs,
                  elapsedMs: Math.max(0, finishedAt - startedAt),
                  deadlineOverrunMs: Math.max(0, finishedAt - startedAt - timeoutMs),
                  executionElapsedMs: Math.max(0, interruptionRequestedAt - startedAt),
                  cancellationElapsedMs: Math.max(0, finishedAt - interruptionRequestedAt),
                }),
                Effect.andThen(
                  onTimeout(mutationCyclePassTimeoutError(timeoutMs)).pipe(
                    withObservedStage('bayn.execution.timeout-recovery', {
                      slowAfterMs: 1_000,
                      recordCompletion: true,
                    }),
                  ),
                ),
              ),
            ),
          ),
      }),
    )
  })

export const recoveryFirstCycleNextDelayMs = (input: {
  readonly reconciliationIntervalMs: number
  readonly postMutationDelayMs?: number
}): number => {
  const cadence = input.reconciliationIntervalMs
  return input.postMutationDelayMs === undefined
    ? cadence
    : Math.min(cadence, Math.max(mutationConsistencyDelayMs, input.postMutationDelayMs))
}

/** Pending protective-order cancellations block liquidation until the broker confirms cancellation. */
const protectionCancelConfirmationIntervalMs = 500

/** Protection reconciliation remains bounded even when its source stops publishing. */
export const executionEvidenceContinuationDelayMs = (
  result: CycleRunResult,
  normalDelayMs: number,
  observedAt: string,
): number | undefined => {
  if (
    result.outcome !== 'RECOVERED' ||
    result.action !== 'WAITING' ||
    (result.waitReason !== 'CLOSE_QUOTE_PENDING' &&
      result.waitReason !== 'JEV_POSITION_AWAITING_RECONCILIATION' &&
      result.waitReason !== 'PROTECTION_CANCEL_PENDING' &&
      result.waitReason !== 'PROTECTION_PUBLICATION_PENDING')
  )
    return undefined
  const remainingMs = Date.parse(result.cycle.window.executionCloseAt) - Date.parse(observedAt)
  const cadenceMs =
    result.waitReason === 'PROTECTION_CANCEL_PENDING'
      ? protectionCancelConfirmationIntervalMs
      : positionProtectionIntervalMs
  return remainingMs > 0 ? Math.min(cadenceMs, normalDelayMs, remainingMs) : undefined
}

/** The expired attempt has ended; the next pass must revalidate a distinct attempt before the unchanged cutoff. */
export const unusedEntryHandoffDelayMs = (
  result: CycleRunResult,
  normalDelayMs: number,
  observedAt: string,
): number | undefined => {
  if (
    result.outcome !== 'RECOVERED' ||
    result.action !== 'BLOCKED' ||
    result.cycle.state !== CycleState.Blocked ||
    result.cycle.terminalReason !== CycleTerminalReason.UnusedEntryExpired ||
    result.cycle.bindings.snapshotId !== undefined ||
    result.cycle.bindings.decisionHash !== undefined
  )
    return undefined
  const now = Date.parse(observedAt)
  return now >= unusedEntryExpiresAt(result.cycle) && now < Date.parse(result.cycle.window.submissionCutoffAt)
    ? Math.min(1, normalDelayMs)
    : undefined
}

/** Price protection wakes independently of signal windows; the first-fill deadline still caps each wait. */
export const maximumHoldContinuationDelayMs = (
  result: CycleRunResult,
  normalDelayMs: number,
  observedAt: string,
): number | undefined => {
  if (result.outcome !== 'RECOVERED' || result.action !== 'WAITING' || result.maximumHoldDueAt === undefined)
    return undefined
  const dueAt = Date.parse(result.maximumHoldExitAt ?? result.maximumHoldDueAt)
  const remainingMs = dueAt - Date.parse(observedAt)
  const closeRemainingMs = Date.parse(result.cycle.window.executionCloseAt) - Date.parse(observedAt)
  if (!Number.isSafeInteger(remainingMs) || !Number.isSafeInteger(closeRemainingMs) || closeRemainingMs <= 0)
    return undefined
  if (remainingMs > 0) return Math.min(remainingMs, closeRemainingMs, normalDelayMs, positionProtectionIntervalMs)
  // Slow management work may cross a deadline that was still future when evaluated. Recheck once; the next
  // fresh management pass takes the maximum-hold exit path and cannot emit this pre-eligibility wait again.
  const evaluatedAt = Date.parse(result.maximumHoldEvaluatedAt ?? '')
  return evaluatedAt < dueAt && evaluatedAt <= Date.parse(observedAt) ? 1 : undefined
}

const protectionContinuationDelayMs = (
  wait: RecoveryFirstWaitingCycleResult,
  observedAt: string,
): number | undefined => {
  const evidence = executionEvidenceContinuationDelayMs(wait, positionProtectionIntervalMs, observedAt)
  return maximumHoldContinuationDelayMs(wait, evidence ?? positionProtectionIntervalMs, observedAt) ?? evidence
}

export const earliestProtectionWakeAt = (
  waits: readonly RecoveryFirstWaitingCycleResult[],
  observedAt: string,
): string | undefined => {
  let earliestMs: number | undefined
  for (const wait of waits) {
    const delayMs = protectionContinuationDelayMs(wait, observedAt)
    if (delayMs !== undefined && (earliestMs === undefined || delayMs < earliestMs)) earliestMs = delayMs
  }
  return earliestMs === undefined ? undefined : utcInstantFromEpochMillis(Date.parse(observedAt) + earliestMs)
}

export enum ExecutionDeadlineReason {
  Eligibility = 'Eligibility',
  Expiry = 'Expiry',
  Protection = 'Protection',
  Close = 'Close',
  FinancialFreshness = 'FinancialFreshness',
  Recovery = 'Recovery',
  UnknownMutation = 'UnknownMutation',
  StateTransition = 'StateTransition',
}

export interface ExecutionAdvanceDeadline {
  readonly at: string
  readonly reason: ExecutionDeadlineReason
}

export type DecisionReadinessContinuationDelayFn = (
  result: CycleRunResult,
  normalDelayMs: number,
  observedAt: string,
) => number | undefined

/** Stream events discover new work. Timers only discharge a previously established obligation. */
export const computeExecutionAdvanceDeadline = (
  advanced: RecoveryFirstCycleAdvance,
  observedAt: string,
  policy: {
    readonly recoveryDelayMs: number
    readonly financialFreshnessMs: number
    readonly sessionCloseStartLeadMs: number
  },
  decisionReadinessDelayMs: DecisionReadinessContinuationDelayFn,
): ExecutionAdvanceDeadline | undefined => {
  const now = Date.parse(observedAt)
  const deadlines: { readonly at: number; readonly reason: ExecutionDeadlineReason }[] = []
  const add = (at: number, reason: ExecutionDeadlineReason) => {
    if (Number.isSafeInteger(at)) deadlines.push({ at: Math.max(now + 1, at), reason })
  }
  const after = (delay: number, reason: ExecutionDeadlineReason) => add(now + Math.max(1, delay), reason)
  // A post-mutation preflight can request its existing shorter continuation; the ordinary
  // financial freshness cadence remains the upper bound when no earlier evidence arrives.
  const brokerObservationDelayMs = Math.min(
    advanced.nextDelayMs ?? policy.financialFreshnessMs,
    policy.financialFreshnessMs,
  )
  if (!Number.isSafeInteger(now)) return undefined
  if (advanced.nextWakeAt !== undefined) add(Date.parse(advanced.nextWakeAt), ExecutionDeadlineReason.Recovery)
  if (advanced.observation.result === 'FAILURE') {
    after(advanced.nextDelayMs ?? policy.recoveryDelayMs, ExecutionDeadlineReason.Recovery)
  } else if (advanced.result === undefined) {
    if (advanced.observation.waitReason === 'BROKER_OBSERVATION_PENDING')
      after(brokerObservationDelayMs, ExecutionDeadlineReason.FinancialFreshness)
  } else {
    const result = advanced.result
    if (result.outcome === 'WINDOW_CLOSED') {
      if (result.closedEntryWindow !== undefined) {
        const evidence = result.closedEntryWindow
        const session = selectIntradayExecutionSession(evidence.calendar, evidence.executionPolicy, observedAt)
        if (session !== undefined) {
          add(firstIntradayObservationAtMs(session, evidence.executionPolicy), ExecutionDeadlineReason.Eligibility)
        }
      } else if (result.readiness !== undefined) {
        add(Date.parse(result.readiness.availableAt), ExecutionDeadlineReason.Eligibility)
      }
    } else if (result.outcome === 'ALREADY_TERMINAL' && result.readiness !== undefined) {
      add(Date.parse(result.readiness.availableAt), ExecutionDeadlineReason.Eligibility)
    } else if (result.outcome === 'ADMISSION_WAITING') {
      const validUntil = Date.parse(result.admissionProtection.validUntil)
      add(validUntil > now ? validUntil : now + policy.financialFreshnessMs, ExecutionDeadlineReason.FinancialFreshness)
    } else if (result.outcome === 'ACQUIRED' || result.outcome === 'REACQUIRED') {
      after(1, ExecutionDeadlineReason.StateTransition)
    } else if (result.outcome === 'RECOVERED') {
      const handoff = unusedEntryHandoffDelayMs(result, Number.MAX_SAFE_INTEGER, observedAt)
      if (handoff !== undefined) after(handoff, ExecutionDeadlineReason.StateTransition)
      if (
        result.action === 'ACTIVATED' ||
        result.action === 'BOUND_DECISION' ||
        ('hasRemainingActiveCycles' in result && result.hasRemainingActiveCycles === true)
      )
        after(1, ExecutionDeadlineReason.StateTransition)
      if (result.action === 'WAITING') {
        const cycle = result.cycle
        const closeAt = Date.parse(cycle.window.executionCloseAt)
        const bound = cycle.bindings.snapshotId !== undefined || cycle.bindings.decisionHash !== undefined
        if (!bound && cycle.state === CycleState.Active)
          add(unusedEntryExpiresAt(cycle), ExecutionDeadlineReason.Expiry)
        const eligibility = decisionReadinessDelayMs(result, Number.MAX_SAFE_INTEGER, observedAt)
        if (eligibility !== undefined) after(eligibility, ExecutionDeadlineReason.Eligibility)
        if (
          !bound &&
          cycle.state === CycleState.Active &&
          eligibility === undefined &&
          result.readiness?.reason === DecisionReadinessReason.NoEligibleCandidate &&
          result.readiness.availableAt !== undefined
        ) {
          const availableAtMs = Date.parse(result.readiness.availableAt)
          if (
            Number.isSafeInteger(availableAtMs) &&
            availableAtMs > now &&
            availableAtMs < unusedEntryExpiresAt(cycle) &&
            availableAtMs < Date.parse(cycle.window.submissionCutoffAt)
          ) {
            add(availableAtMs, ExecutionDeadlineReason.Eligibility)
          }
        }
        if (result.entryExpiryDueAt !== undefined) {
          const entryExpiryMs = Date.parse(result.entryExpiryDueAt)
          const resultObservedMs = Date.parse(result.observedAt)
          if (Number.isFinite(entryExpiryMs)) {
            if (entryExpiryMs > now) {
              add(entryExpiryMs, ExecutionDeadlineReason.Expiry)
            } else if (Number.isFinite(resultObservedMs) && resultObservedMs < entryExpiryMs) {
              add(now + 1, ExecutionDeadlineReason.Expiry)
            }
          }
        }
        const protection = protectionContinuationDelayMs(result, observedAt)
        if (protection !== undefined) after(protection, ExecutionDeadlineReason.Protection)
        if ('concurrentAdmissionWakeAt' in result && typeof result.concurrentAdmissionWakeAt === 'string') {
          const wakeAtMs = Date.parse(result.concurrentAdmissionWakeAt)
          // A held pass can cross a checkpoint before deadline selection. Catch up within one protection tick.
          // A fresh pass observed at or after that boundary cannot rearm it. Protection wins ties above.
          const justCrossed =
            result.waitReason === 'JEV_POSITION_HELD' &&
            Date.parse(result.observedAt) < wakeAtMs &&
            now - wakeAtMs < positionProtectionIntervalMs
          if (
            Number.isSafeInteger(wakeAtMs) &&
            (wakeAtMs > now || justCrossed) &&
            Math.max(wakeAtMs, now + 1) < Date.parse(cycle.window.submissionCutoffAt)
          ) {
            add(wakeAtMs, ExecutionDeadlineReason.Eligibility)
          }
        }
        if (bound) {
          const closeStartAt =
            closeAt -
            (cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
              ? continuousExecutionPolicy.closeRecoveryMs
              : policy.sessionCloseStartLeadMs)
          if (closeStartAt > now) add(closeStartAt, ExecutionDeadlineReason.Close)
          if (closeAt > now) add(closeAt, ExecutionDeadlineReason.Close)
        }
        const reason = result.waitReason
        if (reason === 'AWAITING_SUBMISSION_OPEN')
          add(Date.parse(cycle.window.submissionOpenAt), ExecutionDeadlineReason.Eligibility)
        if (reason === 'BROKER_OBSERVATION_PENDING')
          after(brokerObservationDelayMs, ExecutionDeadlineReason.FinancialFreshness)
        if (
          reason === 'JEV_POSITION_HELD' ||
          reason === 'JEV_POSITION_AWAITING_RECONCILIATION' ||
          reason === 'open-position' ||
          reason === 'CLOSE_QUOTE_PENDING' ||
          reason === 'CLOSE_MARKET_DATA_UNAVAILABLE' ||
          (reason !== undefined && reason.startsWith('PROTECTION_'))
        )
          // The session-bounded protection wake above may be earlier. Keep ordinary recovery after close.
          after(positionProtectionIntervalMs, ExecutionDeadlineReason.Protection)
        if (reason === 'POST_MUTATION_RECONCILIATION')
          after(advanced.nextDelayMs ?? mutationConsistencyDelayMs, ExecutionDeadlineReason.FinancialFreshness)
        if (reason === 'intent-nonterminal' && result.closeCancelDueAt !== undefined) {
          const cancelDueMs = Date.parse(result.closeCancelDueAt)
          if (Number.isSafeInteger(cancelDueMs)) {
            if (cancelDueMs > now) add(cancelDueMs, ExecutionDeadlineReason.Close)
            else after(1, ExecutionDeadlineReason.Close)
          }
        }
        if (reason === 'MUTATION_RECOVERY_BACKOFF')
          after(
            mutationRecoveryBackoffDelayMs({
              nowMs: now,
              observedAt: result.observedAt,
              ...(advanced.nextDelayMs === undefined ? {} : { explicitDelayMs: advanced.nextDelayMs }),
              recoveryDelayMs: policy.recoveryDelayMs,
            }),
            ExecutionDeadlineReason.UnknownMutation,
          )
        if (
          reason === 'MUTATION_EVIDENCE_PENDING' ||
          reason === 'COMPLETION_EVIDENCE_PENDING' ||
          reason === 'unknown-mutation' ||
          reason === 'unknown-order' ||
          reason === 'intent-unsuccessful' ||
          reason === 'intent-nonterminal'
        )
          after(advanced.nextDelayMs ?? policy.recoveryDelayMs, ExecutionDeadlineReason.UnknownMutation)
        if (
          reason === 'CLOSE_STORE_UNAVAILABLE' ||
          reason === 'CLOSE_RECONCILIATION_PENDING' ||
          reason === 'MUTATION_NOT_ADVANCED' ||
          reason === 'accounting-inexact' ||
          reason === 'reconciliation-not-later' ||
          reason === 'reconciliation-not-exact'
        )
          after(advanced.nextDelayMs ?? policy.recoveryDelayMs, ExecutionDeadlineReason.Recovery)
      }
    }
  }
  const selected = deadlines.reduce<(typeof deadlines)[number] | undefined>(
    (earliest, candidate) => (earliest === undefined || candidate.at < earliest.at ? candidate : earliest),
    undefined,
  )
  return selected === undefined ? undefined : { at: new Date(selected.at).toISOString(), reason: selected.reason }
}
