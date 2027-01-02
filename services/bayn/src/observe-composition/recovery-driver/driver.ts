import { Cause, Effect, Exit, Ref, Result, Semaphore } from 'effect'

import type { AutonomousCycleStartupInput } from '../../app'
import { BrokerRead, mutationConsistencyDelayMs } from '../../broker/alpaca/model'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../../cycle/model'
import {
  CycleDecisionBuildError,
  CycleRunnerError,
  type CycleRunContext,
  type CycleRunResult,
} from '../../cycle/runner/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { AuthorityGenerationStore } from '../../db/execution-store/contract'
import { recover as recoverMutation } from '../../execution/coordinator'
import { ExecutionProtectionRelease } from '../../execution/events'
import type { IntradayMarketDataService } from '../../market-data/intraday/model'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import { isIntradayAlphaRuntime, strategyTradingProtocol } from '../../strategy'
import {
  ConsumedJevAbstentions,
  isExplicitShortReject,
  makeConsumedJevAbstentionTracker,
  makeShortEligibilityMetadataCache,
  ShortEligibilityMetadataCache,
} from '../../jev/runtime'
import { withObservedStage } from '../../telemetry'
import { currentUtcInstant } from '../../time'
import {
  boundedReconciliationPass,
  buildMutationShadowCycleDecision,
  buildObserveCycleDecision,
  decisionBuildError,
  ReconciliationPassTimeoutError,
  reconciliationRunnerError,
  runMutationPassWithinTimeout,
} from '../decision-builder'
import { nextEntryWindowReadiness } from '../entry-window'
import {
  deferPostMutationReconciliation,
  executeProtectionReleaseClose,
  isPostMutationReconciliation,
  mutationBound,
  mutationDecisionInput,
  readUnfinishedMutationCycles,
  recoverExpiredEntryBeforeReconciliation,
  runRecoveryFirstCyclePass,
  withPassCycleDecisionDocumentRead,
} from '../execution-cycle'
import type { ConcurrentEntryDeferral } from '../execution-cycle/concurrent-entry-deferral'
import {
  executionDecisionFinalizationHeadroomMs,
  type ExecutionCapability,
  type ObserveAutonomousCycleInput,
  type ObserveDecisionRuntime,
  type ObserveStartupPreparation,
  type PostMutationReconciliation,
  type RecoveryFirstCycleAdvance,
  type RecoveryFirstCycleDriver,
  type RecoveryFirstCyclePassResult,
  type RecoveryFirstRuntime,
  type RecoveryFirstWaitingCycleResult,
} from '../model'
import {
  confirmAcceptedCancellation,
  restrictMutationLoopFailure,
  shouldRestrictMutationLoopFailure,
} from '../mutation-interpreter'
import { makePartialFillObservationTracker, PartialFillObservationAnchors } from '../mutation-intent-interpreter'
import {
  computeExecutionAdvanceDeadline,
  earliestProtectionWakeAt,
  makeMutationRecoveryBackoffTracker,
  MutationRecoveryBackoffHints,
  mutationRecoveryBackoffDelayMs,
  recoveryFirstCycleNextDelayMs,
  runRestateAdvanceWithinTimeout,
  type DecisionReadinessContinuationDelayFn,
} from './deadlines'
import {
  isBusyReconciliationPreparation,
  isMissingBrokerObservation,
  markMutationReconciliationCompleted,
  observeMutationCycleResult,
  observeMutationPass,
  pendingBrokerReconciliation,
  reconcileMutationBeforeExternallyDrivenAdvance,
  reconciliationForPreparation,
  reconciliationMissReason,
  routeDecisionReconciliationFailure,
  verifyDecisionBindingEvidence,
  type MutationReconciliationCadenceState,
  type RecoveryFirstDecisionBuilder,
} from './reconciliation-cache'
import { retainPositionMarks } from './position-marks'
import { makeTimedExitTracker } from './timed-exit-tracker'

/** Projection health is checked after the pass; a later failure owns its continuation timing. */
export const checkAdvancedMarketProjection = <R>(
  advanced: RecoveryFirstCycleAdvance,
  check: IntradayMarketDataService['check'],
  observeFailure: (cause: CycleRunnerError) => Effect.Effect<RecoveryFirstCycleAdvance, CycleRunnerError, R>,
): Effect.Effect<RecoveryFirstCycleAdvance, CycleRunnerError, R> =>
  check.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        observeFailure(
          new CycleRunnerError({
            operation: 'build-decision',
            failure: 'market-data',
            message: 'Execution worker market projection is unavailable',
            cause,
          }),
        ).pipe(
          Effect.map((failed) => {
            const { nextDelayMs: _nextDelayMs, nextWakeAt: _nextWakeAt, ...completed } = advanced
            return { ...completed, ...failed }
          }),
        ),
      onSuccess: () => Effect.succeed(advanced),
    }),
  )

export const makeRecoveryFirstCycleDriverEffect = (
  input: ObserveAutonomousCycleInput,
  startup: AutonomousCycleStartupInput,
  preparation: ObserveStartupPreparation,
  policy: Policy,
  capability: ExecutionCapability,
  buildDecision: RecoveryFirstDecisionBuilder,
  decisionReadinessDelayMs: DecisionReadinessContinuationDelayFn,
): Effect.Effect<RecoveryFirstCycleDriver, never, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
    const cadence = yield* Ref.make<MutationReconciliationCadenceState>({})
    // A local continuation hint, not evidence or mutation authority. Restarting loses only acceleration.
    const postExitCloseAt = yield* Ref.make<string | undefined>(undefined)
    // This hint only accelerates lookup-only confirmation. A restart retains normal durable recovery.
    const cancellationContinuation = yield* Ref.make<PostMutationReconciliation | undefined>(undefined)
    // Remember confirmed terminal expired entry orders (orderKey -> cycleId) to avoid repeated isolated lookups while pending.
    const confirmedTerminalExpiredEntries = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
    const concurrentEntryDeferral = yield* Ref.make<ConcurrentEntryDeferral | undefined>(undefined)
    const consumedAbstentions = makeConsumedJevAbstentionTracker()
    const shortEligibilityMetadataCache = makeShortEligibilityMetadataCache()
    const partialFillObservationAnchors = makePartialFillObservationTracker()
    const clearEntrySchedulingCaches = Ref.set(concurrentEntryDeferral, undefined).pipe(
      Effect.tap(() => Effect.sync(() => consumedAbstentions.clear())),
    )
    const timedExitTracker = yield* makeTimedExitTracker
    // Track whether the current pass was interrupted specifically inside reconciliation preflight.
    const preflightInterrupt = yield* Ref.make<'Idle' | 'Preflight' | 'InterruptedInPreflight'>('Idle')
    const operationPermit = yield* Semaphore.make(1)
    const cyclePassTimeoutMs = Math.min(input.reconciliationPassTimeoutMs, input.reconciliationIntervalMs)
    const nextDelayMs = recoveryFirstCycleNextDelayMs(input)
    const reconcile = boundedReconciliationPass(input.reconciliationPassTimeoutMs).pipe(
      Effect.tap((result) =>
        capability._tag === 'RecoveryOnly' ? Effect.void : capability.executionProgram.recordReconciliation(result),
      ),
      Effect.tap((result) => markMutationReconciliationCompleted(cadence, result)),
      Effect.tap(() => Ref.set(postExitCloseAt, undefined)),
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && capability._tag !== 'RecoveryOnly'
          ? capability.executionProgram.invalidateBrokerState
          : Effect.void,
      ),
    )
    const latestBoundCloseAt = (unfinished?: { readonly cycles: readonly AutonomousCycle[] }): string | undefined =>
      unfinished?.cycles
        .filter(mutationBound)
        .reduce<string | undefined>(
          (latest, candidate) =>
            latest === undefined || candidate.window.executionCloseAt > latest
              ? candidate.window.executionCloseAt
              : latest,
          undefined,
        )
    const observeReconciliationFailure = (error: CycleRunnerError, activeBoundCloseAt?: string) => {
      const pending = pendingBrokerReconciliation(error)
      if (pending !== undefined)
        return clearEntrySchedulingCaches.pipe(
          Effect.andThen(currentUtcInstant),
          Effect.flatMap((observedAt) =>
            timedExitTracker.logObservationMiss(observedAt, 'BROKER_OBSERVATION_PENDING').pipe(
              Effect.andThen(
                observeMutationPass(startup, {
                  outcome: 'WAITING',
                  observedAt,
                  waitReason: 'BROKER_OBSERVATION_PENDING',
                }),
              ),
            ),
          ),
          Effect.map((observation) => ({
            observation,
            nextDelayMs:
              pending.observationFailure === 'CASH_FEES_PENDING'
                ? nextDelayMs
                : Math.min(mutationConsistencyDelayMs, nextDelayMs),
          })),
        )
      return Effect.gen(function* () {
        yield* clearEntrySchedulingCaches
        const observedAt = yield* currentUtcInstant
        yield* timedExitTracker.logObservationMiss(observedAt, reconciliationMissReason(error))
        const closeAt = yield* Ref.get(postExitCloseAt)
        const postExitRemaining = closeAt === undefined ? 0 : Date.parse(closeAt) - Date.parse(observedAt)
        if (closeAt !== undefined && postExitRemaining <= 0) yield* Ref.set(postExitCloseAt, undefined)
        const boundRemaining =
          activeBoundCloseAt === undefined ? 0 : Date.parse(activeBoundCloseAt) - Date.parse(observedAt)
        const remaining = Math.max(postExitRemaining, boundRemaining)
        const missingActiveCut = remaining > 0 && isMissingBrokerObservation(error)
        if (missingActiveCut) yield* Ref.set(cadence, {})
        const observation = yield* observeMutationPass(startup, { outcome: 'FAILED', observedAt, error })
        if (missingActiveCut)
          return { observation, nextDelayMs: Math.min(mutationConsistencyDelayMs, nextDelayMs, remaining) }
        // A busy lease failed before preparation began. Wake off the broker's polling cadence
        // and run the full preflight again, preserving the failure until that pass succeeds.
        if (isBusyReconciliationPreparation(error))
          return { observation, nextDelayMs: Math.min(mutationConsistencyDelayMs, nextDelayMs) }
        return { observation }
      })
    }
    const observeCycleFailure = (failure: CycleRunnerError, activeBoundCloseAt?: string) => {
      const error = routeDecisionReconciliationFailure(failure)
      if (isExplicitShortReject(error)) {
        shortEligibilityMetadataCache.invalidateAccount(input.accountId)
      }
      return clearEntrySchedulingCaches.pipe(
        Effect.andThen(
          capability._tag !== 'RecoveryOnly' && shouldRestrictMutationLoopFailure(error)
            ? restrictMutationLoopFailure(error).pipe(
                withObservedStage('bayn.execution.restriction-persistence', {
                  dependency: 'postgresql',
                  slowAfterMs: 1_000,
                  recordCompletion: true,
                }),
              )
            : Effect.void,
        ),
        Effect.catch((restrictionError: CycleRunnerError) =>
          currentUtcInstant.pipe(
            Effect.flatMap((observedAt) =>
              observeMutationPass(startup, { outcome: 'FAILED', observedAt, error: restrictionError }),
            ),
            Effect.andThen(Effect.fail(restrictionError)),
          ),
        ),
        Effect.andThen(observeReconciliationFailure(error, activeBoundCloseAt)),
      )
    }
    const selectDeadline = (advanced: RecoveryFirstCycleAdvance) =>
      currentUtcInstant.pipe(
        Effect.map((observedAt) => {
          const deadline = computeExecutionAdvanceDeadline(
            advanced,
            observedAt,
            {
              recoveryDelayMs: input.reconciliationIntervalMs,
              financialFreshnessMs: input.reconciliationIntervalMs,
              sessionCloseStartLeadMs: strategyTradingProtocol(input.strategy).flattenBeforeCloseMinutes * 60_000,
            },
            decisionReadinessDelayMs,
          )
          if (deadline === undefined) return advanced
          return {
            ...advanced,
            nextDelayMs: Math.max(1, Date.parse(deadline.at) - Date.parse(observedAt)),
            nextWakeAt: deadline.at,
          }
        }),
      )
    const consumePreflightInterrupt = Ref.modify(
      preflightInterrupt,
      (phase) => [phase === 'InterruptedInPreflight', 'Idle'] as const,
    )
    const observeTimeout = (error: CycleRunnerError) =>
      consumePreflightInterrupt.pipe(
        Effect.flatMap((preflight) =>
          preflight
            ? Ref.set(cadence, {}).pipe(
                Effect.andThen(
                  observeReconciliationFailure(
                    reconciliationRunnerError(
                      new ReconciliationPassTimeoutError({
                        timeoutMs: cyclePassTimeoutMs,
                        message: `broker reconciliation preflight interrupted: ${error.message}`,
                      }),
                    ),
                  ),
                ),
              )
            : observeCycleFailure(error),
        ),
        Effect.flatMap(selectDeadline),
      )
    const completeCycleAdvance = (
      result: RecoveryFirstCyclePassResult,
      timedWaits: readonly RecoveryFirstWaitingCycleResult[] = [],
      extraNextWakeAt?: string,
      backoffDueAtMs?: number,
    ) =>
      Effect.gen(function* () {
        const observedAt = yield* currentUtcInstant
        if (
          !isPostMutationReconciliation(result) &&
          result.outcome === 'RECOVERED' &&
          result.action === 'WAITING' &&
          (result.waitReason === 'intent-unsuccessful' ||
            (result.readiness !== undefined && isExplicitShortReject(result.readiness.message)))
        ) {
          shortEligibilityMetadataCache.invalidateAccount(input.accountId)
        }
        // Report raw waits once, outside the timed pass. A borrowed wake is not an observation of the lending cycle.
        for (const wait of timedWaits) yield* timedExitTracker.observePassResult(wait, observedAt)
        const observed = timedWaits.some(
          (wait) =>
            wait === result ||
            ('maximumHoldCycleId' in result && result.maximumHoldCycleId === wait.cycle.identity.cycleId),
        )
        if (!observed) yield* timedExitTracker.observePassResult(result, observedAt)
        if (isPostMutationReconciliation(result)) {
          yield* clearEntrySchedulingCaches
          yield* Ref.set(
            cancellationContinuation,
            result.cancellationConfirmationIntentId !== undefined ? result : undefined,
          )
          // The broker mutation is already durably journaled. Do not hold this Restate command open while waiting for
          // broker consistency. Reset the in-process cadence so the next command performs a reconciliation preflight;
          // after a process restart cadence also starts empty and therefore reconciles. Restate persists the shorter
          // one-shot due time in controller state, so the continuation survives worker replacement without duplicating I/O.
          yield* Ref.set(cadence, {})
          yield* Ref.set(
            postExitCloseAt,
            result.logContext.mutationPhase === 'CLOSE' ? result.cycle.window.executionCloseAt : undefined,
          )
          return {
            result: deferPostMutationReconciliation(result),
            origin: result.protectionExitOrigin,
            nextDelayMs:
              result.brokerRefreshRequired === false
                ? Math.max(1, Math.min(input.reconciliationIntervalMs, result.delayMs))
                : recoveryFirstCycleNextDelayMs({ ...input, postMutationDelayMs: result.delayMs }),
            nextWakeAt: undefined,
          }
        }
        const protectionWakeAt = earliestProtectionWakeAt(timedWaits, observedAt)
        const nextWakeAt =
          protectionWakeAt === undefined
            ? extraNextWakeAt
            : extraNextWakeAt === undefined || protectionWakeAt <= extraNextWakeAt
              ? protectionWakeAt
              : extraNextWakeAt
        const pendingDelayMs =
          result.outcome === 'RECOVERED' && result.action === 'WAITING'
            ? result.waitReason === 'BROKER_OBSERVATION_PENDING'
              ? Math.min(mutationConsistencyDelayMs, nextDelayMs)
              : result.waitReason === 'MUTATION_RECOVERY_BACKOFF' && backoffDueAtMs !== undefined
                ? mutationRecoveryBackoffDelayMs({
                    nowMs: Date.parse(observedAt),
                    dueAtMs: backoffDueAtMs,
                    observedAt: result.observedAt,
                    recoveryDelayMs: nextDelayMs,
                  })
                : undefined
            : undefined
        return {
          result,
          origin: undefined,
          ...(pendingDelayMs === undefined ? {} : { nextDelayMs: pendingDelayMs }),
          nextWakeAt,
        }
      }).pipe(
        Effect.flatMap(({ result, nextDelayMs, nextWakeAt, origin }) =>
          observeMutationCycleResult(startup, result).pipe(
            Effect.map((observation) => {
              const retainedObservation = retainPositionMarks(
                origin !== undefined &&
                  observation.result === 'SUCCESS' &&
                  observation.protectionReleaseCycleId !== undefined &&
                  origin.acceptedAt <= observation.observedAt
                  ? { ...observation, protectionExitOrigin: origin }
                  : observation,
                timedWaits,
              )
              const mergedHeldAdmissionWait =
                result.outcome === 'RECOVERED' &&
                result.action === 'WAITING' &&
                'maximumHoldCycleId' in result &&
                result.maximumHoldCycleId !== undefined &&
                retainedObservation.result === 'SUCCESS' &&
                retainedObservation.positionMarks === undefined &&
                retainedObservation.readiness?.availableAt !== undefined
              const finalObservation = mergedHeldAdmissionWait
                ? (() => {
                    const { availableAt: _entryAvailableAt, ...readiness } = retainedObservation.readiness!
                    return { ...retainedObservation, readiness }
                  })()
                : retainedObservation
              return {
                observation: finalObservation,
                result,
                ...(nextDelayMs === undefined ? {} : { nextDelayMs }),
                ...(nextWakeAt === undefined || finalObservation.result === 'FAILURE' ? {} : { nextWakeAt }),
              }
            }),
          ),
        ),
      )
    const advanceCycle = (
      preflight: ReconciliationPassResult | undefined,
      unfinished?: { readonly cycles: readonly AutonomousCycle[] },
      activeBoundCloseAt?: string,
    ) =>
      Effect.gen(function* () {
        const authorityStore = yield* AuthorityGenerationStore
        const {
          read: reconcileForAdvance,
          refresh: refreshForAdvance,
          readForPricing,
        } = yield* reconciliationForPreparation(
          preflight,
          reconcile,
          authorityStore.readAuthorityState,
          policy.maxBrokerStateAgeMs,
        )
        const context: CycleRunContext<ObserveDecisionRuntime> = {
          cycleBindingId: startup.cycleBindingId,
          strategyName: 'jev',
          strategyProtocolHash: preparation.strategyProtocolHash,
          accountId: input.accountId,
          authorityGenerationHash: input.authorityGenerationHash,
          executionPolicy: preparation.executionPolicy,
          nextEntryWindowReadiness: (cycleId, context) =>
            nextEntryWindowReadiness(
              cycleId,
              strategyTradingProtocol(input.strategy),
              context,
              isIntradayAlphaRuntime(input.strategy) ? input.strategy.definition.parameters : undefined,
            ).pipe(
              Effect.mapError((cause) =>
                cause._tag === 'JevContractError'
                  ? new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause })
                  : decisionBuildError(cause),
              ),
            ),
          buildDecision: (cycle) => buildDecision(cycle, reconcileForAdvance, readForPricing),
          buildDecisionEvidence: (document) => verifyDecisionBindingEvidence(input.intradayMarketData, document),
        }
        const timedWaits: RecoveryFirstWaitingCycleResult[] = []
        const backoffHints = makeMutationRecoveryBackoffTracker()
        const result = yield* runMutationPassWithinTimeout(
          runRecoveryFirstCyclePass(
            input,
            policy,
            context,
            { read: reconcileForAdvance, refresh: refreshForAdvance },
            capability,
            preflight,
            unfinished,
            (wait) => timedWaits.push(wait),
            {
              read: Ref.get(concurrentEntryDeferral),
              write: (next) => Ref.set(concurrentEntryDeferral, next),
            },
          ).pipe(Effect.provideService(MutationRecoveryBackoffHints, backoffHints)),
          cyclePassTimeoutMs,
        )
        return { result, timedWaits, backoffDueAtMs: backoffHints.readDueAtMs() }
      }).pipe(
        Effect.provideService(ConsumedJevAbstentions, consumedAbstentions),
        Effect.provideService(ShortEligibilityMetadataCache, shortEligibilityMetadataCache),
        Effect.provideService(PartialFillObservationAnchors, partialFillObservationAnchors),
        Effect.matchEffect({
          onFailure: (failure) => observeCycleFailure(failure, activeBoundCloseAt),
          onSuccess: ({ result, timedWaits, backoffDueAtMs }) =>
            completeCycleAdvance(result, timedWaits, undefined, backoffDueAtMs),
        }),
      )
    const reconciliationPreflight = (requirePreflight: boolean) =>
      reconcileMutationBeforeExternallyDrivenAdvance(
        input,
        policy.maxBrokerStateAgeMs,
        cadence,
        reconcile,
        requirePreflight,
      )
    const tryRecoverExpiredEntries = (cycles: readonly AutonomousCycle[], boundCloseAt: string | undefined) =>
      Effect.gen(function* () {
        const skipOrderIds = new Set((yield* Ref.get(confirmedTerminalExpiredEntries)).keys())
        const newlyConfirmed = new Map<string, string>()
        for (const candidate of cycles) {
          const containment = yield* recoverExpiredEntryBeforeReconciliation(input, candidate, policy, capability, {
            skipOrderIds,
            onConfirmedTerminal: (orderKey) => {
              newlyConfirmed.set(orderKey, candidate.identity.cycleId)
            },
          }).pipe(Effect.result)
          if (newlyConfirmed.size > 0) {
            yield* Ref.update(confirmedTerminalExpiredEntries, (current) => {
              const next = new Map(current)
              for (const [orderKey, cycleId] of newlyConfirmed) next.set(orderKey, cycleId)
              return next
            })
            newlyConfirmed.clear()
          }
          if (Result.isFailure(containment)) return yield* observeCycleFailure(containment.failure, boundCloseAt)
          if (containment.success !== undefined) return yield* completeCycleAdvance(containment.success)
        }
        return undefined
      })
    const reconcileAndAdvance = (unfinished?: { readonly cycles: readonly AutonomousCycle[] }) => {
      const boundCloseAt = latestBoundCloseAt(unfinished)
      const boundUnfinishedCycles = (unfinished?.cycles ?? []).filter(mutationBound)
      return Ref.set(preflightInterrupt, 'Preflight').pipe(
        Effect.andThen(reconciliationPreflight(boundUnfinishedCycles.length > 0)),
        Effect.matchEffect({
          onFailure: (error) =>
            Ref.set(preflightInterrupt, 'Idle').pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  if (boundUnfinishedCycles.length > 0) {
                    const broker = yield* BrokerRead
                    if (broker.projection?.healthSnapshot !== undefined) {
                      const projectionReady = Result.isSuccess(yield* Effect.result(broker.projection.healthSnapshot))
                      if (!projectionReady) {
                        const recovered = yield* tryRecoverExpiredEntries(boundUnfinishedCycles, boundCloseAt)
                        if (recovered !== undefined) return recovered
                      }
                    }
                  }
                  return yield* observeReconciliationFailure(error, boundCloseAt)
                }),
              ),
            ),
          onSuccess: (preflight) =>
            Ref.set(preflightInterrupt, 'Idle').pipe(
              Effect.andThen(advanceCycle(preflight, unfinished, boundCloseAt)),
              Effect.flatMap((advanced) =>
                capability._tag !== 'Mutation' ||
                input.intradayMarketData === undefined ||
                advanced.observation.result === 'FAILURE'
                  ? Effect.succeed(advanced)
                  : checkAdvancedMarketProjection(advanced, input.intradayMarketData.check, (cause) =>
                      observeCycleFailure(cause, boundCloseAt),
                    ),
              ),
            ),
        }),
      )
    }
    const runCycleAdvance = Effect.gen(function* () {
      yield* Ref.set(preflightInterrupt, 'Idle')
      // Preserve cancellationContinuation until confirmation succeeds so failures/timeouts retain lookup confirmation.
      const pending = yield* Ref.get(cancellationContinuation)
      if (pending !== undefined && pending.cancellationConfirmationIntentId === undefined) {
        yield* Ref.set(cancellationContinuation, undefined)
      }
      if (pending?.cancellationConfirmationIntentId !== undefined) {
        yield* clearEntrySchedulingCaches
        const confirmation = yield* confirmAcceptedCancellation(pending.cancellationConfirmationIntentId, {
          recover: capability._tag === 'RecoveryOnly' ? recoverMutation : capability.executionProgram.recover,
        }).pipe(Effect.result)
        if (Result.isFailure(confirmation)) return yield* observeCycleFailure(confirmation.failure)
        if (confirmation.success.delayMs > 0) {
          const result: CycleRunResult = {
            outcome: 'RECOVERED',
            action: 'WAITING',
            waitReason: 'MUTATION_RECOVERY_BACKOFF',
            observedAt: pending.observedAt,
            cycle: pending.cycle,
          }
          const observation = yield* observeMutationPass(startup, {
            outcome: 'SUCCEEDED',
            observedAt: yield* currentUtcInstant,
            result,
          })
          return {
            observation,
            result,
            nextDelayMs: Math.max(1, Math.min(nextDelayMs, mutationConsistencyDelayMs, confirmation.success.delayMs)),
          }
        }
        yield* Ref.set(cancellationContinuation, undefined)
        // Confirmation never replaces fresh, post-recovery reconciliation or grants submission authority.
        yield* Ref.set(cadence, {})
      }
      const lookup =
        capability._tag === 'RecoveryOnly'
          ? Result.succeed<readonly AutonomousCycle[]>([])
          : yield* readUnfinishedMutationCycles({
              cycleBindingId: startup.cycleBindingId,
              accountId: input.accountId,
            }).pipe(Effect.result)
      if (Result.isFailure(lookup)) return yield* observeCycleFailure(lookup.failure)
      const unfinished = capability._tag === 'RecoveryOnly' ? undefined : { cycles: lookup.success }
      const boundCloseAt = latestBoundCloseAt(unfinished)
      if (unfinished !== undefined) {
        yield* timedExitTracker.pruneToCycles(unfinished.cycles)
        const activeCycleIds = new Set(unfinished.cycles.map((candidate) => candidate.identity.cycleId))
        yield* Ref.update(confirmedTerminalExpiredEntries, (current) => {
          let changed = false
          const next = new Map<string, string>()
          for (const [orderKey, cycleId] of current) {
            if (activeCycleIds.has(cycleId)) {
              next.set(orderKey, cycleId)
            } else {
              changed = true
            }
          }
          return changed ? next : current
        })
      }
      const release = yield* ExecutionProtectionRelease
      if (release !== undefined) {
        yield* clearEntrySchedulingCaches
        const releaseCycle = unfinished?.cycles.find((candidate) => candidate.identity.cycleId === release.cycleId)
        const accelerated = yield* runMutationPassWithinTimeout(
          executeProtectionReleaseClose(input, releaseCycle, policy, capability, release),
          cyclePassTimeoutMs,
        ).pipe(Effect.result)
        if (Result.isFailure(accelerated)) return yield* observeCycleFailure(accelerated.failure, boundCloseAt)
        if (accelerated.success?._tag === 'PostMutationReconciliation')
          return yield* completeCycleAdvance(accelerated.success)
        if (
          accelerated.success?._tag === 'Wait' &&
          accelerated.success.waitReason === 'CLOSE_QUOTE_PENDING' &&
          releaseCycle !== undefined
        ) {
          yield* Ref.set(cadence, {})
          const waitResult: CycleRunResult = {
            outcome: 'RECOVERED',
            action: 'WAITING',
            waitReason: 'CLOSE_QUOTE_PENDING',
            observedAt: accelerated.success.observedAt,
            cycle: releaseCycle,
          }
          const advanced = yield* completeCycleAdvance(
            waitResult,
            [],
            'nextWakeAt' in accelerated.success ? accelerated.success.nextWakeAt : undefined,
          )
          return capability._tag !== 'Mutation' ||
            input.intradayMarketData === undefined ||
            advanced.observation.result === 'FAILURE'
            ? advanced
            : yield* checkAdvancedMarketProjection(advanced, input.intradayMarketData.check, (cause) =>
                observeCycleFailure(cause, boundCloseAt),
              )
        }
      }
      const boundUnfinishedCycles = (unfinished?.cycles ?? []).filter(mutationBound)
      if (boundUnfinishedCycles.length > 0) {
        const broker = yield* BrokerRead
        // Direct broker reads check expired-entry containment before full-history reconciliation.
        // Projected broker reads defer healthSnapshot + containment until preflight fails so
        // steady-state passes avoid a redundant upfront broker observation fence query.
        if (broker.projection?.healthSnapshot === undefined) {
          const recovered = yield* tryRecoverExpiredEntries(boundUnfinishedCycles, boundCloseAt)
          if (recovered !== undefined) return recovered
        }
      }
      return yield* reconcileAndAdvance(unfinished)
    }).pipe(
      Effect.map((advanced): RecoveryFirstCycleAdvance => advanced),
      Effect.tap((advanced) => {
        const result = 'result' in advanced ? advanced.result : undefined
        // Only an unbound source wait, an unbound unused-entry expiry handoff, or a passive held
        // position wait may retain an exact preflight for unchanged-cut revalidation on the next wake.
        // Every mutation, active recovery wait, authority block, failure, or other recovery path discards it.
        const retainUnboundSourceWait =
          result?.outcome === 'RECOVERED' &&
          result.action === 'WAITING' &&
          result.readiness !== undefined &&
          ([
            DecisionReadinessReason.SnapshotUnavailable,
            DecisionReadinessReason.SnapshotCoverage,
            DecisionReadinessReason.SnapshotStale,
            DecisionReadinessReason.ArchiveWatermark,
            DecisionReadinessReason.LookbackWarmup,
            DecisionReadinessReason.SignalWindowObserved,
            DecisionReadinessReason.DecisionPending,
          ].includes(result.readiness.reason) ||
            (result.readiness.reason === DecisionReadinessReason.NoEligibleCandidate &&
              result.entryAbstention === undefined)) &&
          result.cycle.state === CycleState.Active &&
          result.cycle.bindings.snapshotId === undefined &&
          result.cycle.bindings.decisionHash === undefined
        const retainUnboundExpiredHandoff =
          result?.outcome === 'RECOVERED' &&
          result.action === 'BLOCKED' &&
          result.cycle.state === CycleState.Blocked &&
          result.cycle.terminalReason === CycleTerminalReason.UnusedEntryExpired &&
          result.cycle.bindings.snapshotId === undefined &&
          result.cycle.bindings.decisionHash === undefined
        const retainPassiveHeldWait =
          result?.outcome === 'RECOVERED' &&
          result.action === 'WAITING' &&
          result.waitReason === 'JEV_POSITION_HELD' &&
          result.cycle.state === CycleState.Active
        if (
          advanced.observation.result !== 'FAILURE' &&
          (retainUnboundSourceWait || retainUnboundExpiredHandoff || retainPassiveHeldWait)
        )
          return Effect.void
        return Ref.update(cadence, ({ lastResult: _lastResult, ...state }) => state)
      }),
      Effect.flatMap((advanced) => Ref.set(preflightInterrupt, 'Idle').pipe(Effect.andThen(selectDeadline(advanced)))),
      Effect.onExit((exit) =>
        Ref.update(preflightInterrupt, (phase) =>
          Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) && phase === 'Preflight'
            ? 'InterruptedInPreflight'
            : 'Idle',
        ).pipe(
          Effect.andThen(
            Exit.isFailure(exit) ? Ref.set(cadence, {}).pipe(Effect.andThen(clearEntrySchedulingCaches)) : Effect.void,
          ),
        ),
      ),
      withPassCycleDecisionDocumentRead,
      withObservedStage('bayn.execution.cycle-pass'),
    )
    const advance = runRestateAdvanceWithinTimeout(operationPermit, runCycleAdvance, cyclePassTimeoutMs, observeTimeout)
    return {
      advance,
      timeoutMs: cyclePassTimeoutMs,
      onTimeout: observeTimeout,
      nextDelayMs,
    }
  })

export const observeDecisionBuilder =
  (
    input: ObserveAutonomousCycleInput,
    preparation: ObserveStartupPreparation,
    policy: Policy,
  ): RecoveryFirstDecisionBuilder =>
  (cycle, reconcile, reconcileForPricing) =>
    buildObserveCycleDecision({
      authorityGenerationHash: input.authorityGenerationHash,
      cycle,
      executionModel: preparation.executionModel,
      policy,
      reconcile,
      ...(reconcileForPricing === undefined ? {} : { reconcileForPricing }),
      strategy: input.strategy,
      decisionFinalizationHeadroomMs: executionDecisionFinalizationHeadroomMs(input),
      ...(input.intradayMarketData === undefined ? {} : { intradayMarketData: input.intradayMarketData }),
    }).pipe(Effect.mapError(decisionBuildError))

export const mutationDecisionBuilder =
  (
    input: ObserveAutonomousCycleInput,
    preparation: ObserveStartupPreparation,
    policy: Policy,
    buildDecision: typeof buildMutationShadowCycleDecision,
  ): RecoveryFirstDecisionBuilder =>
  (cycle, reconcile, reconcileForPricing) =>
    buildDecision({
      ...mutationDecisionInput(input, preparation, policy, cycle, reconcile),
      ...(reconcileForPricing === undefined ? {} : { reconcileForPricing }),
    }).pipe(Effect.mapError(decisionBuildError))
