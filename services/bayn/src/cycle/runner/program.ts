import { isChartEntryTarget } from '../../strategy/runtime-decision'
import type { MarketHours } from '../../market-hours'
import { canonicalHashV1Result } from '../../hash'
import { Cause, Effect, Option, pipe, Schema } from 'effect'

import { BrokerRead } from '../../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { Authority } from '../../execution/contracts'
import { ExpiredIntentRiskDecision } from '../../execution/risk-clock'
import { currentUtcInstant, parseUtcMillis } from '../../time'
import { withObservedStage } from '../../telemetry'
import { IsoDateSchema } from '../../schemas'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../model'
import { selectCycleRecovery } from './recovery-selection'
import { type CycleRecoverySelection, type CycleRecoveryState } from './recovery-model'
import { CycleStore, CycleStoreError } from '../store/model'
import { unusedEntryExpiresAt } from '../entry-admission'
import { isTerminalCycleState } from '../transitions'
import { canRearmUnusedCycle } from './calendar-decisions'
import { calendarQueryFailureError } from './errors'
import { finishRecoveryResult } from './pass-decisions'
import {
  makeIntradayCycleDraft,
  matchesIntradayEntryWindowLineage,
  marketCalendarQueryFromSession,
  nextIntradayEntryAttemptOrdinal,
  selectIntradayExecutionSession,
  firstIntradayObservationAtMs,
} from './calendar-decisions'
import { runnerError, type CycleRunContext, type CycleRunnerError, type CycleRunResult } from './model'
import { DecisionReadinessReason } from './readiness'
import { ClosedEntryWindowSchema } from './pass-observation'

const hashCalendar = (hours: MarketHours) =>
  Effect.fromResult(canonicalHashV1Result(hours)).pipe(
    Effect.mapError((cause) =>
      runnerError({
        operation: 'build-cycle',
        failure: 'contract',
        message: 'market calendar cannot be canonicalized',
        cause,
      }),
    ),
  )

export const discoverAutonomousCyclePass = <R>(
  context: CycleRunContext<R>,
  options?: { readonly allowConcurrentAdmission?: boolean },
): Effect.Effect<CycleRunResult, CycleRunnerError, BrokerRead | CycleStore | R> => {
  const candidate = {
    cycleBindingId: context.cycleBindingId,
    strategyName: context.strategyName,
    strategyProtocolHash: context.strategyProtocolHash,
    accountId: context.accountId,
    executionPolicy: context.executionPolicy,
  }
  return Effect.gen(function* () {
    const observedAt = yield* currentUtcInstant
    const query = yield* Effect.fromResult(marketCalendarQueryFromSession(observedAt.slice(0, 10))).pipe(
      Effect.mapError(calendarQueryFailureError),
    )
    const sessionDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(query.start).pipe(
      Effect.mapError((cause) =>
        runnerError({
          operation: 'build-cycle',
          failure: 'contract',
          message: 'current admission date is invalid',
          cause,
        }),
      ),
    )
    const store = yield* CycleStore
    const broker = yield* BrokerRead
    const { existing, calendar } = yield* Effect.all(
      {
        existing: store
          .readAuthoritySlot({
            qualificationRunId: context.cycleBindingId,
            accountId: context.accountId,
            executionSessionDate: sessionDate,
          })
          .pipe(
            Effect.mapError((cause) =>
              runnerError({
                operation: 'read-authority-slot',
                failure: 'store',
                message: 'durable intraday cycle authority-slot read failed',
                cause,
              }),
            ),
          ),
        calendar: broker.marketCalendar(query).pipe(
          Effect.timeoutOrElse({
            duration: 5_000,
            orElse: () =>
              Effect.fail(
                new BrokerReadError({
                  operation: 'market-calendar',
                  kind: BrokerReadErrorKind.Timeout,
                  retryable: true,
                  message: 'Equity calendar discovery exceeded its five-second read budget',
                }),
              ),
          }),
          Effect.mapError((cause) =>
            runnerError({
              operation: 'market-calendar',
              failure: 'calendar-read',
              message: 'authoritative equity calendar read failed',
              cause,
            }),
          ),
        ),
      },
      { concurrency: 2 },
    )
    const hours = calendar.value
    const hoursReadHash = calendar.evidence.contentHash
    const executionSession = selectIntradayExecutionSession(hours, candidate.executionPolicy, observedAt)
    const observedAtMs = parseUtcMillis(observedAt)
    if (
      executionSession === undefined ||
      observedAtMs === undefined ||
      firstIntradayObservationAtMs(executionSession, candidate.executionPolicy) > observedAtMs
    ) {
      const { requestId, status, contentHash, observedAt: availableAt } = calendar.evidence
      return {
        outcome: 'WINDOW_CLOSED',
        observedAt,
        closedEntryWindow: yield* Schema.decodeUnknownEffect(ClosedEntryWindowSchema)({
          schemaVersion: 'bayn.closed-entry-window.v1',
          accountId: context.accountId,
          authorityGenerationHash: context.authorityGenerationHash ?? null,
          strategyProtocolHash: context.strategyProtocolHash,
          evaluatedAt: observedAt,
          decidedAt: yield* currentUtcInstant,
          executionPolicy: context.executionPolicy,
          calendar: hours,
          calendarRead: { requestId, status, contentHash, observedAt: availableAt },
        }).pipe(
          Effect.mapError((cause) =>
            runnerError({
              operation: 'build-cycle',
              failure: 'contract',
              message: 'closed equity window evidence is malformed',
              cause,
            }),
          ),
        ),
      } as const
    }
    const executionSessionDate = yield* Schema.decodeUnknownEffect(IsoDateSchema)(executionSession.date).pipe(
      Effect.mapError((cause) =>
        runnerError({
          operation: 'build-cycle',
          failure: 'contract',
          message: 'selected execution session date is invalid',
          cause,
        }),
      ),
    )
    const effectiveExisting =
      executionSessionDate === sessionDate
        ? existing
        : yield* store
            .readAuthoritySlot({
              qualificationRunId: context.cycleBindingId,
              accountId: context.accountId,
              executionSessionDate,
            })
            .pipe(
              Effect.mapError((cause) =>
                runnerError({
                  operation: 'read-authority-slot',
                  failure: 'store',
                  message: 'durable intraday cycle authority-slot read failed',
                  cause,
                }),
              ),
            )
    if (Option.isNone(effectiveExisting)) {
      const nextWindow = yield* context
        .nextEntryWindowReadiness(undefined, {
          calendar: hours,
          sessionDate: executionSessionDate,
          observedAt,
        })
        .pipe(
          Effect.mapError((cause) =>
            runnerError({
              operation: 'build-decision',
              failure: cause.failure === 'not-ready' ? 'contract' : cause.failure,
              message: 'entry-window checkpoint readiness could not be evaluated before initial admission',
              cause,
            }),
          ),
        )
      if (Option.isSome(nextWindow)) {
        const nextAvailableMs = parseUtcMillis(nextWindow.value.availableAt)
        if (nextAvailableMs === undefined || nextAvailableMs > observedAtMs)
          return {
            outcome: 'WINDOW_CLOSED',
            observedAt,
            readiness: nextWindow.value,
          } as const
      }
    }
    const firstAttemptDraft = yield* Effect.fromResult(
      makeIntradayCycleDraft(candidate, hours, executionSession, 1),
    ).pipe(
      Effect.mapError((cause) =>
        runnerError({
          operation: 'build-cycle',
          failure: 'contract',
          message: 'intraday autonomous cycle draft construction failed',
          cause,
        }),
      ),
    )
    let recoveredBlockedCycle = false
    if (
      Option.isSome(effectiveExisting) &&
      effectiveExisting.value.state === CycleState.Blocked &&
      context.authorityGenerationHash !== undefined
    ) {
      const prior = yield* store
        .readDecisionDocument(effectiveExisting.value.identity.cycleId, { includeStoreEvidence: false })
        .pipe(
          Effect.mapError((cause) =>
            runnerError({
              operation: 'read-authority-slot',
              failure: 'store',
              message: 'blocked cycle authority binding read failed',
              cause,
            }),
          ),
        )
      if (Option.isNone(prior)) {
        recoveredBlockedCycle = canRearmUnusedCycle(
          effectiveExisting.value,
          candidate,
          hours,
          executionSession,
          observedAt,
        )
      } else if (
        prior.value.mode === Authority.Execution &&
        prior.value.contentHash === effectiveExisting.value.bindings.decisionHash
      ) {
        recoveredBlockedCycle =
          prior.value.bindings.authorityGenerationHash !== context.authorityGenerationHash ||
          (context.canRearmSameGenerationBlockedCycle !== undefined &&
            (yield* context.canRearmSameGenerationBlockedCycle(effectiveExisting.value, prior.value)))
      }
    }
    const entryAttemptOrdinal = Option.isSome(effectiveExisting)
      ? nextIntradayEntryAttemptOrdinal(
          effectiveExisting.value,
          observedAt,
          firstAttemptDraft.window.submissionCutoffAt,
          recoveredBlockedCycle,
          options?.allowConcurrentAdmission === true,
        )
      : 1
    if (Option.isSome(effectiveExisting) && entryAttemptOrdinal === undefined) {
      return isTerminalCycleState(effectiveExisting.value.state)
        ? ({ outcome: 'ALREADY_TERMINAL', observedAt, cycle: effectiveExisting.value } as const)
        : ({ outcome: 'ALREADY_ACQUIRED', observedAt, cycle: effectiveExisting.value } as const)
    }
    if (Option.isSome(effectiveExisting)) {
      if (matchesIntradayEntryWindowLineage(effectiveExisting.value, candidate, hours, executionSession)) {
        const nextWindow = yield* context
          .nextEntryWindowReadiness(effectiveExisting.value.identity.cycleId, {
            calendar: hours,
            sessionDate: executionSessionDate,
            observedAt,
          })
          .pipe(
            Effect.mapError((cause) =>
              runnerError({
                operation: 'build-decision',
                failure: cause.failure === 'not-ready' ? 'contract' : cause.failure,
                message: 'durable entry-window consumption could not be read before successor admission',
                cause,
              }),
            ),
          )
        if (Option.isSome(nextWindow)) {
          const nextAvailableMs = parseUtcMillis(nextWindow.value.availableAt)
          const nowMs = parseUtcMillis(observedAt)
          if (nextAvailableMs === undefined || nowMs === undefined || nextAvailableMs > nowMs)
            return {
              outcome: 'ALREADY_TERMINAL',
              observedAt,
              cycle: effectiveExisting.value,
              readiness: nextWindow.value,
            } as const
        }
      } else {
        const nextWindow = yield* context
          .nextEntryWindowReadiness(undefined, {
            calendar: hours,
            sessionDate: executionSessionDate,
            observedAt,
          })
          .pipe(
            Effect.mapError((cause) =>
              runnerError({
                operation: 'build-decision',
                failure: cause.failure === 'not-ready' ? 'contract' : cause.failure,
                message: 'entry-window checkpoint readiness could not be evaluated before successor admission',
                cause,
              }),
            ),
          )
        if (Option.isSome(nextWindow)) {
          const nextAvailableMs = parseUtcMillis(nextWindow.value.availableAt)
          if (nextAvailableMs === undefined || nextAvailableMs > observedAtMs)
            return {
              outcome: 'WINDOW_CLOSED',
              observedAt,
              readiness: nextWindow.value,
            } as const
        }
      }
    }
    const draft =
      entryAttemptOrdinal === 1
        ? firstAttemptDraft
        : yield* Effect.fromResult(
            makeIntradayCycleDraft(candidate, hours, executionSession, entryAttemptOrdinal),
          ).pipe(
            Effect.mapError((cause) =>
              runnerError({
                operation: 'build-cycle',
                failure: 'contract',
                message: 'intraday autonomous cycle rearm construction failed',
                cause,
              }),
            ),
          )
    const receipt = yield* store.acquire(draft, observedAt).pipe(
      Effect.mapError((cause) =>
        runnerError({
          operation: 'acquire-cycle',
          failure: 'store',
          message: 'durable intraday autonomous cycle acquisition failed',
          cause,
        }),
      ),
    )
    return {
      outcome: receipt.created ? 'ACQUIRED' : 'REACQUIRED',
      executionSessionDate: executionSession.date,
      observedAt,
      calendarResponseHash: yield* hashCalendar(hours),
      calendarReadContentHash: hoursReadHash,
      receipt,
    } as const
  })
}

const chooseRecovery = (state: CycleRecoveryState): Effect.Effect<CycleRecoverySelection, CycleRunnerError> =>
  Effect.fromResult(selectCycleRecovery(state)).pipe(
    Effect.mapError((cause) =>
      runnerError({
        operation: 'recover-cycle',
        failure: 'contract',
        message: 'autonomous cycle recovery state is invalid',
        cause,
      }),
    ),
  )

const recoverCycle = <R>(
  selection: CycleRecoverySelection,
  context: CycleRunContext<R>,
  options?: { readonly allowConcurrentAdmission?: boolean },
): Effect.Effect<CycleRunResult, CycleRunnerError, BrokerRead | CycleStore | R> => {
  switch (selection.action) {
    case 'DISCOVER':
      return discoverAutonomousCyclePass(context, options)
    case 'BLOCK':
      return pipe(
        CycleStore,
        Effect.flatMap((store) => store.block(selection.cycleId, selection.reason, selection.observedAt)),
        Effect.mapError((cause) =>
          runnerError({
            operation: 'recover-cycle',
            failure: 'store',
            message: 'unfinished autonomous cycle blocking failed',
            cause,
          }),
        ),
        Effect.map(
          (blocked): CycleRunResult => ({
            outcome: 'RECOVERED',
            action: 'BLOCKED',
            observedAt: selection.observedAt,
            cycle: blocked.cycle,
          }),
        ),
      )
    case 'ACTIVATE':
      return pipe(
        CycleStore,
        Effect.flatMap((store) => store.activate(selection.cycleId, selection.observedAt)),
        Effect.mapError((cause) =>
          runnerError({
            operation: 'recover-cycle',
            failure: 'store',
            message: 'durable cycle activation failed',
            cause,
          }),
        ),
        Effect.map(
          (activation): CycleRunResult => ({
            outcome: 'RECOVERED',
            action: activation.cycle.state === CycleState.Blocked ? 'BLOCKED' : 'ACTIVATED',
            observedAt: selection.observedAt,
            cycle: activation.cycle,
          }),
        ),
      )
    case 'WAIT':
      return Effect.succeed({
        outcome: 'RECOVERED',
        action: 'WAITING',
        waitReason: 'AWAITING_SUBMISSION_OPEN',
        observedAt: selection.observedAt,
        cycle: selection.cycle,
      })
    case 'BUILD_DECISION':
      return context.buildDecision(selection.cycle).pipe(
        Effect.matchEffect({
          onFailure: (cause) =>
            cause.failure === 'not-ready'
              ? currentUtcInstant.pipe(
                  Effect.map((observedAt) => ({
                    outcome: 'RECOVERED' as const,
                    action: 'WAITING' as const,
                    readiness: cause.readiness ?? {
                      reason: DecisionReadinessReason.DecisionPending,
                      message: cause.message,
                    },
                    ...(cause.entryAbstention === undefined ? {} : { entryAbstention: cause.entryAbstention }),
                    ...(cause.awaitingDurableInferenceResult === undefined
                      ? {}
                      : { awaitingDurableInferenceResult: cause.awaitingDurableInferenceResult }),
                    observedAt,
                    cycle: selection.cycle,
                  })),
                )
              : Effect.fail(
                  runnerError({
                    operation: 'build-decision',
                    failure: cause.failure,
                    message: cause.message,
                    cause,
                  }),
                ),
          onSuccess: (document) =>
            context.buildDecisionEvidence(document).pipe(
              Effect.mapError((cause) =>
                runnerError({
                  operation: 'build-decision',
                  failure: cause.failure === 'not-ready' ? 'contract' : cause.failure,
                  message: cause.message,
                  cause,
                }),
              ),
              Effect.flatMap((evidence) =>
                pipe(
                  currentUtcInstant,
                  Effect.flatMap((bindObservedAt) =>
                    pipe(
                      CycleStore,
                      Effect.flatMap((store) => {
                        const binding = store
                          .bindDecision(selection.cycle.identity.cycleId, document, bindObservedAt, evidence)
                          .pipe(
                            Effect.catchCause((cause) => {
                              const reason = cause.reasons.length === 1 ? cause.reasons[0] : undefined
                              return reason !== undefined &&
                                Cause.isFailReason(reason) &&
                                reason.error.failure === 'entry-expired'
                                ? currentUtcInstant.pipe(
                                    Effect.flatMap((expiredAt) =>
                                      store.block(
                                        selection.cycle.identity.cycleId,
                                        CycleTerminalReason.UnusedEntryExpired,
                                        expiredAt,
                                      ),
                                    ),
                                  )
                                : Effect.failCause(cause)
                            }),
                          )
                        const target = 'strategyDecision' in document ? document.strategyDecision : undefined
                        if (!isChartEntryTarget(target)) return binding
                        const timingAttributes = {
                          'bayn.entry_timing.decision_hash': document.contentHash,
                          'bayn.entry_timing.batch_id': target.evidence.batchPlan.batchId,
                          'bayn.entry_timing.batch_completed_at': target.evidence.batchResult.completedAt,
                        }
                        return binding.pipe(
                          Effect.tap((receipt) =>
                            Effect.annotateCurrentSpan({
                              'bayn.entry_timing.binding_changed': receipt.changed,
                              'bayn.entry_timing.binding_accepted':
                                receipt.cycle.bindings.decisionHash === document.contentHash,
                            }),
                          ),
                          Effect.annotateSpans(timingAttributes),
                          withObservedStage('bayn.jev.entry-decision-binding', { attributes: timingAttributes }),
                        )
                      }),
                      Effect.map(
                        (binding): CycleRunResult => ({
                          outcome: 'RECOVERED',
                          action: binding.cycle.state === CycleState.Blocked ? 'BLOCKED' : 'BOUND_DECISION',
                          observedAt: binding.cycle.updatedAt,
                          cycle: binding.cycle,
                        }),
                      ),
                      Effect.catchCause((failure) => {
                        const reason = failure.reasons.length === 1 ? failure.reasons[0] : undefined
                        const rejected = reason !== undefined && Cause.isFailReason(reason) ? reason.error : undefined
                        if (
                          rejected instanceof CycleStoreError &&
                          rejected.failure === 'risk-expired' &&
                          rejected.cause instanceof ExpiredIntentRiskDecision
                        ) {
                          const evidence = rejected.cause.evidence
                          return currentUtcInstant.pipe(
                            Effect.flatMap((observedAt) => {
                              const observedMs = parseUtcMillis(observedAt)
                              const expiresMs = unusedEntryExpiresAt(selection.cycle)
                              if (observedMs === undefined || !Number.isFinite(expiresMs) || observedMs >= expiresMs)
                                return CycleStore.pipe(
                                  Effect.flatMap((store) =>
                                    store.block(
                                      selection.cycle.identity.cycleId,
                                      CycleTerminalReason.UnusedEntryExpired,
                                      observedAt,
                                    ),
                                  ),
                                  Effect.map(
                                    (receipt): CycleRunResult => ({
                                      outcome: 'RECOVERED',
                                      action: 'BLOCKED',
                                      observedAt,
                                      cycle: receipt.cycle,
                                    }),
                                  ),
                                  Effect.mapError((cause) =>
                                    runnerError({
                                      operation: 'recover-cycle',
                                      failure: 'store',
                                      message: 'expired entry risk blocking failed',
                                      cause,
                                    }),
                                  ),
                                )
                              return Effect.succeed<CycleRunResult>({
                                outcome: 'RECOVERED',
                                action: 'WAITING',
                                observedAt,
                                cycle: selection.cycle,
                                readiness: {
                                  reason: DecisionReadinessReason.ExecutionRiskExpired,
                                  message:
                                    'Execution risk approval expired before durable binding; awaiting fresh evidence',
                                  riskClockRejection: evidence,
                                },
                              })
                            }),
                          )
                        }
                        return Effect.failCause(
                          Cause.map(failure, (cause) =>
                            runnerError({
                              operation: 'recover-cycle',
                              failure: 'store',
                              message: 'durable shadow decision binding failed',
                              cause,
                            }),
                          ),
                        )
                      }),
                    ),
                  ),
                ),
              ),
            ),
        }),
      )
    case 'READ_DECISION':
      return pipe(
        CycleStore,
        Effect.flatMap((store) =>
          store.readDecisionDocument(selection.cycle.identity.cycleId, { includeStoreEvidence: false }),
        ),
        Effect.mapError((cause) =>
          runnerError({
            operation: 'recover-cycle',
            failure: 'store',
            message: 'durable shadow decision read failed',
            cause,
          }),
        ),
        Effect.flatMap((document) =>
          pipe(
            currentUtcInstant,
            Effect.flatMap((decisionObservedAt) =>
              pipe(
                chooseRecovery({
                  cycleBindingId: context.cycleBindingId,
                  accountId: context.accountId,
                  strategyProtocolHash: context.strategyProtocolHash,
                  observedAt: decisionObservedAt,
                  cycle: selection.cycle,
                  decisionDocument: Option.getOrNull(document),
                }),
                Effect.flatMap((next) => recoverCycle(next, context)),
              ),
            ),
          ),
        ),
      )
    case 'FINISH':
      return pipe(
        CycleStore,
        Effect.flatMap((store) => store.finish(selection.cycleId, selection.state, selection.observedAt)),
        Effect.mapError((cause) =>
          runnerError({
            operation: 'recover-cycle',
            failure: 'store',
            message: 'shadow cycle terminal transition failed',
            cause,
          }),
        ),
        Effect.flatMap((finished) => Effect.fromResult(finishRecoveryResult(selection, finished.cycle))),
      )
  }
}

export const runAutonomousCyclePass = <R>(
  context: CycleRunContext<R>,
  cycle: AutonomousCycle | undefined,
  options?: { readonly allowConcurrentAdmission?: boolean },
): Effect.Effect<CycleRunResult, CycleRunnerError, BrokerRead | CycleStore | R> =>
  currentUtcInstant.pipe(
    Effect.flatMap((observedAt) =>
      chooseRecovery({
        cycleBindingId: context.cycleBindingId,
        accountId: context.accountId,
        strategyProtocolHash: context.strategyProtocolHash,
        observedAt,
        cycle,
      }),
    ),
    Effect.flatMap((selection) => recoverCycle(selection, context, options)),
  )
