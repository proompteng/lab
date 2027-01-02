import { Effect, Option, Result } from 'effect'

import { withPassMarketCalendarRead } from '../../broker/alpaca/calendar-cache'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../../cycle/model'
import { unusedEntryExpiresAt } from '../../cycle/entry-admission'
import { CycleRunnerError, type CycleRunContext, type CycleRunResult } from '../../cycle/runner/model'
import { advanceCyclePass, startCyclePass } from '../../cycle/runner/pass-continuation'
import { runAutonomousCyclePass } from '../../cycle/runner/program'
import { cycleDecisionStoreEvidence } from '../../cycle/store/decision-contract'
import { CycleStore } from '../../cycle/store/model'
import { AuthorityRestrictionStore } from '../../db/execution-store/contract'
import { Authority, IntentState, TerminalOutcome } from '../../execution/contracts'
import type { BlockedCycleIntentStoreShape } from '../../execution/intents/blocked-cycle'
import { IntentStore } from '../../execution/intents/domain'
import { executionMandateFailureRestrictionPrefix } from '../../execution/mandate'
import { MutationEventType, MutationStore } from '../../execution/mutations/model'
import { WriterFence } from '../../execution/writer-fence'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import { isFlatExecutionTarget } from '../../strategy/runtime-decision'
import { TargetPlanStatus } from '../../target-planner/index'
import { readBaynFeatureFlagsSnapshot } from '../../feature-flags/service'
import { jevSignalDueAtMs, jevSignalWindowEndMs } from '../../jev/observation-query'
import { isXenonProtocol, usesXenonExecutionParityV2 } from '../../jev/protocol-features'
import { jevAbstentionFeatureFlagsKey } from '../../jev/runtime'
import { incumbentXenonServingPolicy } from '../../jev/setups/incumbent'
import { compileSetupSchedule } from '../../jev/setups/schedule'
import type { CompiledSessionSchedule } from '../../jev/setups/types'
import { isContinuousMarket, regularEquitySessions } from '../../market-hours'
import { maximumConcurrentCycles, strategyTradingProtocol, supportsConcurrentDisjointPositions } from '../../strategy'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { protectedAccountAdmission } from '../account-admission'
import {
  selectUnboundCycleCandidate,
  startMultiCycleScheduler,
  stepMultiCycleScheduler,
  waitingCandidateDescriptor,
} from '../cycle-scheduler-machines'
import type {
  BoundExecutionCycleOutcome,
  ExecutionCapability,
  ObserveAutonomousCycleInput,
  ObserveDecisionRuntime,
  RecoveryFirstCyclePassResult,
  RecoveryFirstRuntime,
  RecoveryFirstWaitingCycleResult,
} from '../model'
import { countOpenPositions, isPreTransmitExpiryDenial, type BoundMutationCycleOutcome } from '../mutation-decisions'
import { mutationRunnerError } from '../mutation-interpreter'
import {
  dispatchProtectionCancelBatch,
  makeProtectionCancelBatchCollector,
  withProtectionCancelBatchCollector,
} from '../position-protection-interpreter'
import { executeBoundExecutionCycle } from './bound-execution'
import {
  boundCycleDeferralKey,
  deriveConcurrentEntryDeferral,
  isConcurrentEntryDeferralValid,
  reconciliationDeferralContext,
  type ConcurrentEntryDeferral,
} from './concurrent-entry-deferral'
import {
  decideUnboundExecutionCycleTerminalization,
  isPostMutationReconciliation,
  mutationBound,
  readBoundMutationDocument,
  readFreshBoundMutationDocument,
  readUnfinishedMutationCycles,
  recoverBoundExecutionContext,
  withPassCycleDecisionDocumentRead,
  type ExecutionReconciliation,
} from './contracts'

const terminalizeUnboundMutationCycle = (
  cycle: AutonomousCycle,
  reason: CycleTerminalReason.Authority | CycleTerminalReason.UnusedEntryExpired,
  observedAt: string,
): Effect.Effect<CycleRunResult, CycleRunnerError, CycleStore> =>
  CycleStore.pipe(
    Effect.flatMap((store) => store.block(cycle.identity.cycleId, reason, observedAt)),
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'expired execution cycle finalization failed', cause, failure: 'store' }),
    ),
    Effect.map((receipt) => ({
      outcome: 'RECOVERED' as const,
      action: 'BLOCKED' as const,
      observedAt,
      cycle: receipt.cycle,
    })),
  )

export const canRearmZeroExposureExpiredBlockedCycle = (
  cycle: AutonomousCycle,
  document: CycleDecisionDocument,
  reconciliation: ReconciliationPassResult,
): Effect.Effect<boolean, CycleRunnerError, IntentStore | MutationStore> =>
  Effect.gen(function* () {
    if (
      cycle.state !== CycleState.Blocked ||
      cycle.terminalReason !== CycleTerminalReason.Risk ||
      cycle.bindings.decisionHash === undefined ||
      document.mode !== Authority.Execution ||
      document.contentHash !== cycle.bindings.decisionHash ||
      !document.dispatchable ||
      document.riskBlock !== undefined ||
      document.targetPlan.status !== TargetPlanStatus.Planned ||
      isFlatExecutionTarget(document.strategyDecision) ||
      document.orderedIntentIds.length === 0 ||
      document.deltaRisk.length !== document.orderedIntentIds.length ||
      document.deltaRisk.some((risk) => risk.facts?.state.closeOnly === true)
    ) {
      return false
    }
    const scopedSymbols = new Set(document.targetPlan.targets.map((target) => target.symbol))
    const scopedPositions =
      scopedSymbols.size > 0
        ? reconciliation.brokerState.positions.filter((position) => scopedSymbols.has(position.symbol))
        : reconciliation.brokerState.positions
    if (countOpenPositions(scopedPositions) > 0) return false

    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    let preTransmitExpiryDenials = 0
    for (const intentId of document.orderedIntentIds) {
      const stored = yield* intentStore.read(intentId).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            operation: 'read-authority-slot',
            message: 'blocked cycle intent readback failed before successor admission',
            cause,
            failure: 'store',
          }),
        ),
      )
      if (Option.isNone(stored)) return false
      const intent = stored.value.intent
      if (intent.state !== IntentState.Terminal) return false
      if (intent.terminalOutcome === TerminalOutcome.Filled) return false
      if (
        reconciliation.brokerState.orders.some(
          (order) => order.clientOrderId === intent.clientOrderId || order.intentId === intentId,
        )
      ) {
        return false
      }
      const latestCancel = yield* mutationStore.latest(intentId, MutationOperation.Cancel).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            operation: 'read-authority-slot',
            message: 'blocked cycle cancel readback failed before successor admission',
            cause,
            failure: 'store',
          }),
        ),
      )
      if (latestCancel !== undefined) return false
      const latestSubmit = yield* mutationStore.latest(intentId, MutationOperation.Submit).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            operation: 'read-authority-slot',
            message: 'blocked cycle submit readback failed before successor admission',
            cause,
            failure: 'store',
          }),
        ),
      )
      if (latestSubmit === undefined) {
        if (intent.terminalOutcome !== TerminalOutcome.Expired && intent.terminalOutcome !== TerminalOutcome.Blocked) {
          return false
        }
        continue
      }
      if (
        latestSubmit.eventType !== MutationEventType.SubmitDenied ||
        latestSubmit.brokerOrderId !== undefined ||
        !isPreTransmitExpiryDenial(latestSubmit.denialReason)
      ) {
        return false
      }
      preTransmitExpiryDenials += 1
    }
    return preTransmitExpiryDenials > 0
  })

export const terminalizeBlockedExecutionCycle = (
  cycle: AutonomousCycle,
  outcome: Extract<BoundMutationCycleOutcome, { readonly _tag: 'Block' }>,
  authorityGenerationHash: string,
  blockedIntents: BlockedCycleIntentStoreShape,
): Effect.Effect<CycleRunResult, CycleRunnerError, CycleStore | AuthorityRestrictionStore | WriterFence> =>
  Effect.gen(function* () {
    const store = yield* CycleStore
    const restrictionStore = yield* AuthorityRestrictionStore
    const fence = yield* WriterFence
    const restrictionReason = `bound cycle ${cycle.identity.cycleId} blocked: ${outcome.reason}`
    const { cycleReceipt, intentReceipt } = yield* fence.transaction(
      store.block(cycle.identity.cycleId, outcome.reason, outcome.observedAt).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'blocked execution cycle finalization failed', cause, failure: 'store' }),
        ),
        Effect.tap(() =>
          outcome.preserveAuthority === true
            ? Effect.void
            : restrictionStore
                .restrictAuthority(
                  `${executionMandateFailureRestrictionPrefix} ${restrictionReason}`,
                  outcome.observedAt,
                )
                .pipe(
                  Effect.mapError((cause) =>
                    mutationRunnerError({
                      message: 'authority restriction failed after a bound execution cycle failure',
                      cause: { subject: 'Bayn execution cycle loop', reason: restrictionReason, cause },
                      failure: 'store',
                    }),
                  ),
                ),
        ),
        Effect.bindTo('cycleReceipt'),
        Effect.bind('intentReceipt', () =>
          blockedIntents
            .terminalizeUntouchedApproved({
              authorityGenerationHash,
              cycleId: cycle.identity.cycleId,
              observedAt: outcome.observedAt,
            })
            .pipe(
              Effect.mapError((cause) =>
                mutationRunnerError({
                  message: 'untouched approved intents could not be terminalized with their blocked execution cycle',
                  cause,
                  failure: 'store',
                }),
              ),
            ),
        ),
      ),
    )
    yield* Effect.logWarning(
      outcome.preserveAuthority === true
        ? 'Bayn execution cycle terminalized without restricting mutation authority'
        : 'Bayn execution cycle terminalized with restricted mutation authority',
    ).pipe(
      Effect.annotateLogs({
        service: 'bayn',
        cycleId: cycle.identity.cycleId,
        terminalReason: outcome.reason,
        authorityPreserved: outcome.preserveAuthority === true,
        blockedIntentCount: intentReceipt.blockedIntentCount,
        expiredIntentCount: intentReceipt.expiredIntentCount,
        terminalIntentCount: intentReceipt.terminalIntentCount,
        observedAt: outcome.observedAt,
      }),
    )
    return {
      outcome: 'RECOVERED' as const,
      action: 'BLOCKED' as const,
      observedAt: outcome.observedAt,
      cycle: cycleReceipt.cycle,
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof CycleRunnerError
        ? cause
        : mutationRunnerError({ message: 'blocked execution cycle transaction failed', cause, failure: 'store' }),
    ),
  )

const interpretBoundExecutionCycleOutcome = (
  input: ObserveAutonomousCycleInput,
  outcome: BoundExecutionCycleOutcome,
  cycle: AutonomousCycle,
  context: CycleRunContext<ObserveDecisionRuntime>,
): Effect.Effect<RecoveryFirstCyclePassResult, CycleRunnerError, CycleStore | ObserveDecisionRuntime> => {
  switch (outcome._tag) {
    case 'PostMutationReconciliation':
      return Effect.succeed(outcome)
    case 'RunCycle':
      return runAutonomousCyclePass(context, cycle)
    case 'Wait':
      return Effect.succeed({
        outcome: 'RECOVERED',
        action: 'WAITING',
        observedAt: outcome.observedAt,
        cycle,
        ...(outcome.readiness === undefined ? { waitReason: outcome.waitReason } : { readiness: outcome.readiness }),
        ...(outcome.entryExpiryDueAt === undefined ? {} : { entryExpiryDueAt: outcome.entryExpiryDueAt }),
        ...(outcome.closeCancelDueAt === undefined ? {} : { closeCancelDueAt: outcome.closeCancelDueAt }),
        ...(outcome.maximumHoldDueAt === undefined ? {} : { maximumHoldDueAt: outcome.maximumHoldDueAt }),
        ...(outcome.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: outcome.maximumHoldExitAt }),
        ...(outcome.positionHold === undefined ? {} : { positionHold: outcome.positionHold }),
        ...(outcome.maximumHoldEvaluatedAt === undefined
          ? {}
          : { maximumHoldEvaluatedAt: outcome.maximumHoldEvaluatedAt }),
      })
    case 'Block':
      return input.blockedCycleIntentStore === undefined
        ? Effect.fail(
            mutationRunnerError({
              message: 'blocked execution cycle terminalization store is unavailable',
              failure: 'contract',
            }),
          )
        : terminalizeBlockedExecutionCycle(cycle, outcome, input.authorityGenerationHash, input.blockedCycleIntentStore)
    case 'Complete':
      return Effect.gen(function* () {
        const document = yield* readFreshBoundMutationDocument(cycle)
        const evidence = cycleDecisionStoreEvidence(document)
        if (document.contentHash !== cycle.bindings.decisionHash || evidence === undefined)
          return yield* mutationRunnerError({
            message: 'cycle completion requires its exact durable decision evidence',
            failure: 'contract',
          })
        const observedAt = yield* currentUtcInstant
        if (!evidence.executionCompletionEvidenceMatches)
          return {
            outcome: 'RECOVERED' as const,
            action: 'WAITING' as const,
            observedAt,
            cycle,
            waitReason: 'COMPLETION_EVIDENCE_PENDING',
          }
        const store = yield* CycleStore
        const receipt = yield* store.finish(cycle.identity.cycleId, CycleState.Completed, observedAt).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({
              message: 'completed execution cycle finalization failed',
              cause,
              failure: 'store',
            }),
          ),
        )
        return {
          outcome: 'RECOVERED' as const,
          action: 'COMPLETED' as const,
          observedAt,
          cycle: receipt.cycle,
        }
      })
  }
}

const recoverBoundMutationCycle = (
  input: ObserveAutonomousCycleInput,
  policy: Policy,
  cycle: AutonomousCycle,
  context: CycleRunContext<ObserveDecisionRuntime>,
  reconciliation: ExecutionReconciliation,
  capability: ExecutionCapability,
): Effect.Effect<RecoveryFirstCyclePassResult, CycleRunnerError, RecoveryFirstRuntime> =>
  readBoundMutationDocument(cycle).pipe(
    Effect.flatMap((document) =>
      document.mode === 'OBSERVE'
        ? Effect.fail(
            mutationRunnerError({
              message: 'bound OBSERVE decisions are not executable after the intraday hard cutover',
              failure: 'contract',
            }),
          )
        : recoverBoundExecutionContext(
            policy,
            cycle,
            document,
            input.simulation,
            strategyTradingProtocol(input.strategy).executionModel,
          ).pipe(
            Effect.flatMap((recovered) =>
              executeBoundExecutionCycle(
                input,
                recovered.preparation,
                recovered.policy,
                cycle,
                document,
                reconciliation,
                capability,
              ),
            ),
            Effect.flatMap((outcome) => interpretBoundExecutionCycleOutcome(input, outcome, cycle, context)),
          ),
    ),
  )

const isPassiveHeldCycleResult = (
  result: RecoveryFirstCyclePassResult,
): result is RecoveryFirstWaitingCycleResult & { readonly waitReason: 'JEV_POSITION_HELD' } =>
  !isPostMutationReconciliation(result) &&
  result.outcome === 'RECOVERED' &&
  result.action === 'WAITING' &&
  result.waitReason === 'JEV_POSITION_HELD'

const maximumHoldWakeAt = (result: {
  readonly maximumHoldDueAt?: string
  readonly maximumHoldExitAt?: string
}): string | undefined => result.maximumHoldExitAt ?? result.maximumHoldDueAt

export const earliestHeldResult = (
  heldResults: readonly RecoveryFirstWaitingCycleResult[],
): RecoveryFirstWaitingCycleResult | undefined =>
  heldResults.reduce<RecoveryFirstWaitingCycleResult | undefined>((earliest, candidate) => {
    if (earliest === undefined) return candidate
    const candidateWakeAt = maximumHoldWakeAt(candidate)
    if (candidateWakeAt === undefined) return earliest
    const earliestWakeAt = maximumHoldWakeAt(earliest)
    if (earliestWakeAt === undefined || candidateWakeAt < earliestWakeAt) {
      return candidate
    }
    return earliest
  }, undefined)

export const mergeEarliestHeldTiming = (
  result: RecoveryFirstWaitingCycleResult,
  earliestHeld: RecoveryFirstWaitingCycleResult,
): RecoveryFirstWaitingCycleResult => {
  const earliestWakeAt = maximumHoldWakeAt(earliestHeld)
  const resultWakeAt = maximumHoldWakeAt(result)
  if (earliestWakeAt !== undefined && (resultWakeAt === undefined || earliestWakeAt < resultWakeAt)) {
    const { maximumHoldExitAt: _previousExitAt, ...waitingResult } = result
    return {
      ...waitingResult,
      maximumHoldCycleId: earliestHeld.maximumHoldCycleId ?? earliestHeld.cycle.identity.cycleId,
      ...(earliestHeld.maximumHoldDueAt === undefined ? {} : { maximumHoldDueAt: earliestHeld.maximumHoldDueAt }),
      ...(earliestHeld.maximumHoldExitAt === undefined ? {} : { maximumHoldExitAt: earliestHeld.maximumHoldExitAt }),
      ...(earliestHeld.maximumHoldEvaluatedAt === undefined
        ? {}
        : { maximumHoldEvaluatedAt: earliestHeld.maximumHoldEvaluatedAt }),
    }
  }
  return result
}

interface ConcurrentXenonAdmission {
  readonly admitted: boolean
  readonly nextWakeAt?: string
}

const boundCycleAllowsXenonWindow = (input: {
  readonly session: ReturnType<typeof regularEquitySessions>[number]
  readonly protocol: ReturnType<typeof strategyTradingProtocol>
  readonly window: NonNullable<ReturnType<CompiledSessionSchedule['entryWindowFor']>>
  readonly entryRangeEndAt: string
  readonly schedule: CompiledSessionSchedule
}): boolean => {
  const { session, protocol, window, entryRangeEndAt, schedule } = input
  const grace = usesXenonExecutionParityV2(protocol) ? 2 : 0
  return schedule.allowsConcurrentWindow(session, window, entryRangeEndAt, grace)
}

const nextConcurrentXenonAdmissionWakeAt = (input: {
  readonly session: ReturnType<typeof regularEquitySessions>[number]
  readonly protocol: ReturnType<typeof strategyTradingProtocol>
  readonly entryRangeEnds: readonly string[]
  readonly observedAtMs: number
  readonly schedule?: CompiledSessionSchedule
}): string | undefined => {
  const { session, protocol, entryRangeEnds, observedAtMs } = input
  if (
    !isXenonProtocol(protocol) ||
    !('decisionDelaySeconds' in protocol) ||
    !('entryCutoffMinutesBeforeClose' in protocol)
  ) {
    return undefined
  }
  const openMs = Date.parse(session.openAt)
  const closeMs = Date.parse(session.closeAt)
  const totalMinutes = (closeMs - openMs) / 60_000
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return undefined
  const schedule = input.schedule ?? compileSetupSchedule(incumbentXenonServingPolicy, protocol)
  const closeCutoffMs = closeMs - protocol.entryCutoffMinutesBeforeClose * 60_000
  const grace = usesXenonExecutionParityV2(protocol) ? 2 : 0
  const completedEndMs = jevSignalWindowEndMs(observedAtMs, protocol)
  const startMinute = Math.max(0, Math.floor((completedEndMs - openMs) / 60_000) - 1)
  for (let minute = startMinute; minute < totalMinutes; minute += 1) {
    if (schedule.originatingMinuteFor(minute, totalMinutes, grace) === null) continue
    const rangeEndMs = openMs + (minute + 1) * 60_000
    const dueMs = jevSignalDueAtMs(rangeEndMs, protocol)
    if (dueMs <= observedAtMs) continue
    if (dueMs >= closeCutoffMs) return undefined
    const window = schedule.entryWindowFor(session, utcInstantFromEpochMillis(rangeEndMs), grace)
    if (window === null) continue
    if (
      entryRangeEnds.every((entryRangeEndAt) =>
        boundCycleAllowsXenonWindow({ session, protocol, window, entryRangeEndAt, schedule }),
      )
    ) {
      return utcInstantFromEpochMillis(dueMs)
    }
  }
  return undefined
}

const evaluateConcurrentXenonAdmission = (
  input: ObserveAutonomousCycleInput,
  boundCycles: readonly AutonomousCycle[],
  observedAt: string,
  scheduleNextWake: boolean,
): Effect.Effect<ConcurrentXenonAdmission, CycleRunnerError, CycleStore> =>
  Effect.gen(function* () {
    const protocol = strategyTradingProtocol(input.strategy)
    if (!isXenonProtocol(protocol)) return { admitted: true }
    const observedAtMs = Date.parse(observedAt)
    const currentRangeEndAt = utcInstantFromEpochMillis(jevSignalWindowEndMs(observedAtMs, protocol))
    const boundEntries: {
      readonly session: ReturnType<typeof regularEquitySessions>[number]
      readonly entryRangeEndAt: string
    }[] = []
    for (const boundCycle of boundCycles) {
      const document = yield* readBoundMutationDocument(boundCycle)
      if (
        !('executionSession' in document) ||
        document.executionSession === undefined ||
        !('decisionMarketData' in document.bindings) ||
        document.bindings.decisionMarketData === undefined ||
        !('rangeEndAt' in document.bindings.decisionMarketData) ||
        typeof document.bindings.decisionMarketData.rangeEndAt !== 'string'
      ) {
        return { admitted: true }
      }
      const calendar = document.executionSession.calendar
      if (isContinuousMarket(calendar)) return { admitted: true }
      const session = regularEquitySessions(calendar).find(
        (entry) => entry.date === boundCycle.identity.executionSessionDate,
      )
      if (session === undefined) return { admitted: true }
      boundEntries.push({ session, entryRangeEndAt: document.bindings.decisionMarketData.rangeEndAt })
    }
    if (boundEntries.length === 0) return { admitted: true }
    let admitted = true
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)
    const grace = usesXenonExecutionParityV2(protocol) ? 2 : 0
    for (const { session, entryRangeEndAt } of boundEntries) {
      const currentWindow = schedule.entryWindowFor(session, currentRangeEndAt, grace)
      if (currentWindow === null) {
        admitted = false
        break
      }
      if (
        !boundCycleAllowsXenonWindow({
          session,
          protocol,
          window: currentWindow,
          entryRangeEndAt,
          schedule,
        })
      ) {
        admitted = false
        break
      }
    }
    if (admitted) return { admitted: true }
    if (!scheduleNextWake) return { admitted: false }
    const firstSession = boundEntries[0]!.session
    if (boundEntries.some((entry) => entry.session.date !== firstSession.date)) {
      return { admitted: false }
    }
    const nextWakeAt = nextConcurrentXenonAdmissionWakeAt({
      session: firstSession,
      protocol,
      entryRangeEnds: boundEntries.map((entry) => entry.entryRangeEndAt),
      observedAtMs,
    })
    return nextWakeAt === undefined ? { admitted: false } : { admitted: false, nextWakeAt }
  })

export const runRecoveryFirstCyclePass = (
  input: ObserveAutonomousCycleInput,
  policy: Policy,
  context: CycleRunContext<ObserveDecisionRuntime>,
  reconciliation: ExecutionReconciliation,
  capability: ExecutionCapability,
  preflight?: ReconciliationPassResult,
  unfinished?: {
    readonly cycle?: AutonomousCycle | undefined
    readonly cycles?: readonly AutonomousCycle[]
  },
  observeTimedWait?: (wait: RecoveryFirstWaitingCycleResult) => void,
  concurrentEntryDeferral?: {
    readonly read: Effect.Effect<ConcurrentEntryDeferral | undefined>
    readonly write: (next: ConcurrentEntryDeferral | undefined) => Effect.Effect<void>
  },
): Effect.Effect<RecoveryFirstCyclePassResult, CycleRunnerError, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
    const clearDeferral = concurrentEntryDeferral?.write(undefined) ?? Effect.void
    const initialCycles =
      unfinished === undefined
        ? yield* readUnfinishedMutationCycles(context)
        : unfinished.cycles !== undefined
          ? unfinished.cycles
          : unfinished.cycle === undefined
            ? []
            : [unfinished.cycle]
    const boundCycles = initialCycles.filter(mutationBound)
    const unboundCycles = initialCycles.filter((candidate) => !mutationBound(candidate))

    const concurrentRecovery = supportsConcurrentDisjointPositions(input.strategy) && boundCycles.length > 1
    const protectionCancelBatch =
      concurrentRecovery && capability._tag !== 'RecoveryOnly' ? makeProtectionCancelBatchCollector() : undefined
    let scheduler = startMultiCycleScheduler()
    const waitingById = new Map<string, RecoveryFirstWaitingCycleResult>()
    // A selected wait can borrow another cycle's wake. Record each deadline using its own broker evidence.
    const trackWait = (wait: RecoveryFirstWaitingCycleResult) => {
      if (wait.maximumHoldDueAt !== undefined || wait.waitReason === 'BROKER_OBSERVATION_PENDING')
        observeTimedWait?.(wait)
    }

    let boundActionableResult: RecoveryFirstCyclePassResult | undefined
    let boundEarlyWaitingResult: RecoveryFirstWaitingCycleResult | undefined
    let boundRecoveryFailure: { readonly cycle: AutonomousCycle; readonly error: CycleRunnerError } | undefined

    for (const [index, boundCycle] of boundCycles.entries()) {
      const resultId = `bound:${index}:${boundCycle.identity.cycleId}`
      const priorDeferredCancelCount = protectionCancelBatch?.collector.count() ?? 0
      const boundRecovery = recoverBoundMutationCycle(input, policy, boundCycle, context, reconciliation, capability)
      let boundResult: RecoveryFirstCyclePassResult
      if (protectionCancelBatch === undefined) {
        boundResult = yield* boundRecovery
      } else {
        const boundOutcome = yield* Effect.result(
          withProtectionCancelBatchCollector(protectionCancelBatch.collector, boundRecovery),
        )
        if (Result.isFailure(boundOutcome)) {
          if (!protectionCancelBatch.collector.hasPending()) {
            return yield* boundOutcome.failure
          }
          boundRecoveryFailure = { cycle: boundCycle, error: boundOutcome.failure }
          break
        }
        boundResult = boundOutcome.success
      }
      if (
        protectionCancelBatch !== undefined &&
        protectionCancelBatch.collector.count() > priorDeferredCancelCount &&
        !isPostMutationReconciliation(boundResult) &&
        boundResult.outcome === 'RECOVERED' &&
        boundResult.action === 'WAITING' &&
        boundResult.waitReason === 'PROTECTION_CANCEL_PENDING'
      ) {
        continue
      }
      if (!isPassiveHeldCycleResult(boundResult)) {
        if (
          isPostMutationReconciliation(boundResult) ||
          boundResult.outcome === 'ALREADY_TERMINAL' ||
          (boundResult.outcome === 'RECOVERED' && boundResult.action !== 'WAITING')
        ) {
          scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_ACTIONABLE', id: resultId })
          const actionable =
            boundCycles.length > 1 && !isPostMutationReconciliation(boundResult) && boundResult.outcome === 'RECOVERED'
              ? { ...boundResult, hasRemainingActiveCycles: true as const }
              : boundResult
          if (protectionCancelBatch?.collector.hasPending() === true) {
            boundActionableResult = actionable
            break
          }
          yield* clearDeferral
          return actionable
        }
        if (boundResult.outcome === 'RECOVERED' && boundResult.action === 'WAITING') {
          trackWait(boundResult)
          waitingById.set(resultId, boundResult)
          scheduler = stepMultiCycleScheduler(scheduler, {
            type: 'BOUND_WAITING',
            concurrentRecovery,
            candidate: waitingCandidateDescriptor(boundResult, resultId),
          })
          if (scheduler.matches('DispatchBoundWaiting')) {
            if (protectionCancelBatch?.collector.hasPending() === true) {
              boundEarlyWaitingResult = boundResult
              break
            }
            yield* clearDeferral
            return boundResult
          }
          continue
        }
        scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_ACTIONABLE', id: resultId })
        if (protectionCancelBatch?.collector.hasPending() === true) {
          boundActionableResult = boundResult
          break
        }
        yield* clearDeferral
        return boundResult
      }
      trackWait(boundResult)
      waitingById.set(resultId, boundResult)
      const holdWakeAt = maximumHoldWakeAt(boundResult)
      scheduler = stepMultiCycleScheduler(scheduler, {
        type: 'BOUND_HELD',
        candidate: { id: resultId, ...(holdWakeAt === undefined ? {} : { holdWakeAt }) },
      })
    }

    if (
      boundRecoveryFailure === undefined &&
      boundActionableResult === undefined &&
      boundEarlyWaitingResult === undefined
    ) {
      scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_SCAN_DONE' })
    }
    const earliestWakeResult =
      scheduler.context.earliestWake === undefined ? undefined : waitingById.get(scheduler.context.earliestWake.id)
    const deferredCancels = protectionCancelBatch?.entries() ?? []
    if (deferredCancels.length > 0) {
      yield* clearDeferral
      const batchOutcome = yield* Effect.result(dispatchProtectionCancelBatch(deferredCancels))
      if (Result.isFailure(batchOutcome)) {
        if (boundRecoveryFailure !== undefined) {
          yield* Effect.logWarning(
            'Later bound cycle recovery failed while flushing queued protection cancellations',
          ).pipe(
            Effect.annotateLogs({
              cycleId: boundRecoveryFailure.cycle.identity.cycleId,
              operation: boundRecoveryFailure.error.operation,
              failure: boundRecoveryFailure.error.failure,
              message: boundRecoveryFailure.error.message,
            }),
          )
          return yield* batchOutcome.failure
        }
        if (boundActionableResult !== undefined && isPostMutationReconciliation(boundActionableResult)) {
          yield* Effect.logWarning(
            'Queued protection cancellation dispatch failed after a later bound cycle mutated; reconciling the later mutation first',
          ).pipe(
            Effect.annotateLogs({
              cycleId: boundActionableResult.cycle.identity.cycleId,
              operation: batchOutcome.failure.operation,
              failure: batchOutcome.failure.failure,
              message: batchOutcome.failure.message,
            }),
          )
          return boundActionableResult
        }
        return yield* batchOutcome.failure
      }
      const batchResult = batchOutcome.success
      if (batchResult._tag === 'PostMutationReconciliation') {
        if (boundRecoveryFailure !== undefined) {
          yield* Effect.logWarning(
            'Later bound cycle recovery failed after earlier protection releases were queued; reconciling fresh releases first',
          ).pipe(
            Effect.annotateLogs({
              cycleId: boundRecoveryFailure.cycle.identity.cycleId,
              operation: boundRecoveryFailure.error.operation,
              failure: boundRecoveryFailure.error.failure,
              message: boundRecoveryFailure.error.message,
            }),
          )
          return batchResult
        }
        if (boundActionableResult !== undefined && isPostMutationReconciliation(boundActionableResult)) {
          const {
            cancellationConfirmationIntentId: _cancelConfirm,
            protectionReleaseCycleId: _releaseCycleId,
            protectionExitOrigin: _exitOrigin,
            brokerRefreshRequired: _refreshRequired,
            ...sharedReconciliation
          } = batchResult
          return {
            ...sharedReconciliation,
            delayMs: Math.max(boundActionableResult.delayMs, batchResult.delayMs),
          }
        }
        return batchResult
      }
      if (boundRecoveryFailure !== undefined) {
        return yield* boundRecoveryFailure.error
      }
      if (boundActionableResult !== undefined) {
        return boundActionableResult
      }
      if (batchResult.step._tag === 'Wait') {
        const waitResult: RecoveryFirstWaitingCycleResult = {
          outcome: 'RECOVERED',
          action: 'WAITING',
          observedAt: batchResult.step.observedAt,
          cycle: deferredCancels[0]!.cycle,
          ...(batchResult.step.readiness === undefined
            ? { waitReason: batchResult.step.waitReason }
            : { readiness: batchResult.step.readiness }),
        }
        return earliestWakeResult === undefined ? waitResult : mergeEarliestHeldTiming(waitResult, earliestWakeResult)
      }
      if (boundEarlyWaitingResult !== undefined) {
        return earliestWakeResult === undefined
          ? boundEarlyWaitingResult
          : mergeEarliestHeldTiming(boundEarlyWaitingResult, earliestWakeResult)
      }
    }
    const earliestHeld =
      scheduler.context.earliestHeld === undefined ? undefined : waitingById.get(scheduler.context.earliestHeld.id)
    if (scheduler.matches('DispatchBoundWaiting')) {
      const selected =
        scheduler.context.selectedWaiting === undefined
          ? undefined
          : waitingById.get(scheduler.context.selectedWaiting.id)
      if (selected !== undefined) {
        yield* clearDeferral
        return earliestWakeResult === undefined ? selected : mergeEarliestHeldTiming(selected, earliestWakeResult)
      }
    }
    const rawConcurrentMode = boundCycles.length > 0 && boundCycles.length < maximumConcurrentCycles(input.strategy)
    const selectionObservedAt = yield* currentUtcInstant
    const featureFlagsKey = jevAbstentionFeatureFlagsKey(yield* readBaynFeatureFlagsSnapshot)
    const unboundSelection = selectUnboundCycleCandidate({
      unboundCycles,
      capability: capability._tag,
      observedAt: selectionObservedAt,
      decideTerminalization: decideUnboundExecutionCycleTerminalization,
    })
    if (
      unboundSelection._tag !== 'Expired' &&
      earliestHeld !== undefined &&
      capability._tag === 'Mutation' &&
      concurrentEntryDeferral !== undefined &&
      (unboundSelection._tag === 'Active' || (unboundSelection._tag === 'None' && rawConcurrentMode)) &&
      protectedAccountAdmission(
        preflight,
        policy,
        input.authorityGenerationHash,
        selectionObservedAt,
        rawConcurrentMode,
      ) === undefined
    ) {
      const savedDeferral = yield* concurrentEntryDeferral.read
      const reconContext = reconciliationDeferralContext(preflight, input.authorityGenerationHash)
      const activeCycle = unboundSelection._tag === 'Active' ? unboundSelection.cycle : undefined
      const nowMs = Date.parse(selectionObservedAt)
      if (
        (activeCycle === undefined ||
          (activeCycle.state === CycleState.Active &&
            activeCycle.bindings.snapshotId === undefined &&
            activeCycle.bindings.decisionHash === undefined)) &&
        isConcurrentEntryDeferralValid(savedDeferral, {
          nowMs,
          cycleId: activeCycle?.identity.cycleId,
          cycleStateVersion: activeCycle?.stateVersion,
          unboundExpiresAtMs: activeCycle === undefined ? undefined : unusedEntryExpiresAt(activeCycle),
          boundCycleKey: boundCycleDeferralKey(boundCycles),
          reconciliation: reconContext,
          featureFlagsKey,
        })
      ) {
        return {
          ...earliestHeld,
          concurrentAdmissionWakeAt: savedDeferral.wakeAt,
          ...(activeCycle === undefined
            ? {}
            : { entryExpiryDueAt: utcInstantFromEpochMillis(unusedEntryExpiresAt(activeCycle)) }),
        }
      }
    }
    const concurrentAdmission: ConcurrentXenonAdmission =
      rawConcurrentMode && earliestHeld !== undefined && unboundSelection._tag === 'None'
        ? yield* evaluateConcurrentXenonAdmission(
            input,
            boundCycles,
            selectionObservedAt,
            capability._tag === 'Mutation',
          )
        : { admitted: rawConcurrentMode }
    const concurrentMode = concurrentAdmission.admitted
    scheduler = stepMultiCycleScheduler(scheduler, {
      type: 'SELECT_UNBOUND',
      hasExpiredUnbound: unboundSelection._tag === 'Expired',
      hasActiveUnbound: unboundSelection._tag === 'Active',
      concurrentMode,
      mutationCapable: capability._tag === 'Mutation',
    })
    if (scheduler.matches('TerminalizeExpiredUnbound') && unboundSelection._tag === 'Expired') {
      yield* clearDeferral
      return yield* terminalizeUnboundMutationCycle(
        unboundSelection.cycle,
        unboundSelection.reason,
        selectionObservedAt,
      )
    }
    if (scheduler.matches('HoldBound') && earliestHeld !== undefined) {
      yield* clearDeferral
      return concurrentAdmission.nextWakeAt === undefined
        ? earliestHeld
        : { ...earliestHeld, concurrentAdmissionWakeAt: concurrentAdmission.nextWakeAt }
    }
    if (scheduler.matches('WindowClosed')) {
      yield* clearDeferral
      return earliestHeld ?? { outcome: 'WINDOW_CLOSED' as const, observedAt: selectionObservedAt }
    }

    const passContext: CycleRunContext<ObserveDecisionRuntime | IntentStore | MutationStore> = {
      ...context,
      canRearmSameGenerationBlockedCycle: (blockedCycle, priorDocument) =>
        Effect.gen(function* () {
          const latestReconciliation =
            preflight ??
            (yield* reconciliation.read.pipe(
              Effect.mapError((cause) =>
                mutationRunnerError({
                  operation: 'read-authority-slot',
                  message: 'blocked cycle reconciliation read failed before successor admission',
                  cause,
                  failure: 'store',
                }),
              ),
            ))
          return yield* canRearmZeroExposureExpiredBlockedCycle(blockedCycle, priorDocument, latestReconciliation)
        }),
    }
    let cycle = unboundSelection._tag === 'Active' ? unboundSelection.cycle : undefined
    let pass = startCyclePass()
    while (true) {
      if (cycle !== undefined && mutationBound(cycle)) {
        yield* clearDeferral
        return yield* recoverBoundMutationCycle(input, policy, cycle, context, reconciliation, capability)
      }
      const observedAt = yield* currentUtcInstant
      if (cycle !== undefined) {
        const terminalReason = decideUnboundExecutionCycleTerminalization({
          capability: capability._tag,
          observedAt,
          cycle,
        })
        if (terminalReason !== undefined) {
          yield* clearDeferral
          return yield* terminalizeUnboundMutationCycle(cycle, terminalReason, observedAt)
        }
      }
      if (capability._tag !== 'Mutation') {
        yield* clearDeferral
        return earliestHeld ?? { outcome: 'WINDOW_CLOSED' as const, observedAt }
      }
      if (cycle === undefined) {
        const protectedAdmission = protectedAccountAdmission(
          preflight,
          policy,
          input.authorityGenerationHash,
          observedAt,
          concurrentMode,
        )
        if (protectedAdmission !== undefined) {
          yield* clearDeferral
          return earliestHeld ?? protectedAdmission
        }
      }
      const result = yield* runAutonomousCyclePass(
        passContext,
        cycle,
        concurrentMode ? { allowConcurrentAdmission: true } : undefined,
      )
      const continuation = advanceCyclePass(pass, result)
      if (continuation._tag === 'RETURN') {
        if (earliestHeld === undefined) {
          yield* clearDeferral
          return result
        }
        if (
          result.outcome === 'WINDOW_CLOSED' ||
          result.outcome === 'ALREADY_TERMINAL' ||
          result.outcome === 'ALREADY_ACQUIRED'
        ) {
          const wakeAt =
            result.outcome === 'ALREADY_TERMINAL' || result.outcome === 'WINDOW_CLOSED'
              ? result.readiness?.availableAt
              : undefined
          const nextDeferral =
            concurrentEntryDeferral === undefined ||
            (result.outcome !== 'ALREADY_TERMINAL' && result.outcome !== 'WINDOW_CLOSED')
              ? undefined
              : deriveConcurrentEntryDeferral({
                  kind: 'discovery',
                  readiness: result.readiness,
                  observedAt: result.observedAt,
                  boundCycles,
                  reconciliation: preflight,
                  expectedAuthorityGenerationHash: input.authorityGenerationHash,
                  featureFlagsKey,
                })
          yield* concurrentEntryDeferral?.write(nextDeferral) ?? Effect.void
          return wakeAt === undefined ? earliestHeld : { ...earliestHeld, concurrentAdmissionWakeAt: wakeAt }
        }
        if (result.outcome === 'RECOVERED' && result.action === 'WAITING') {
          const nextDeferral =
            concurrentEntryDeferral === undefined ||
            result.cycle.state !== CycleState.Active ||
            result.cycle.bindings.snapshotId !== undefined ||
            result.cycle.bindings.decisionHash !== undefined
              ? undefined
              : deriveConcurrentEntryDeferral({
                  kind: 'active-unbound',
                  cycle: result.cycle,
                  readiness: result.readiness,
                  ...(result.awaitingDurableInferenceResult === undefined
                    ? {}
                    : { awaitingDurableInferenceResult: result.awaitingDurableInferenceResult }),
                  observedAt: result.observedAt,
                  boundCycles,
                  reconciliation: preflight,
                  expectedAuthorityGenerationHash: input.authorityGenerationHash,
                  featureFlagsKey,
                })
          yield* concurrentEntryDeferral?.write(nextDeferral) ?? Effect.void
          trackWait(result)
          return mergeEarliestHeldTiming(result, earliestHeld)
        }
        yield* clearDeferral
        return result
      }
      if (continuation._tag === 'INVALID_PROGRESS')
        return yield* mutationRunnerError({
          operation: 'recover-cycle',
          message: `autonomous cycle pass reported ${continuation.progress} without advancing to execution`,
          failure: 'contract',
        })
      pass = continuation.snapshot
      cycle = continuation.cycle
    }
  }).pipe(withPassMarketCalendarRead, withPassCycleDecisionDocumentRead)
