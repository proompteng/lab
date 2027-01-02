import { Effect, Option, Result } from 'effect'

import { BrokerRead } from '../../broker/alpaca/model'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { CycleTerminalReason, type AutonomousCycle } from '../../cycle/model'
import type { CycleRunnerError } from '../../cycle/runner/model'
import {
  ExecutionCycleClosureStoreError,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from '../../db/execution-cycle-closure'
import { recover as recoverMutation, type PreparedProtectionClose } from '../../execution/coordinator'
import { IntentState, TerminalOutcome } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { IntentStore } from '../../execution/intents/domain'
import { decideExecutionMandateCycleTerminalization, executionCycleRestrictionSubject } from '../../execution/mandate'
import { MutationEventType, MutationStore } from '../../execution/mutations/model'
import { SubmissionDenialReason } from '../../execution/submission-denial'
import { WriterFence } from '../../execution/writer-fence'
import { canonicalHashV1Result } from '../../hash'
import {
  jevBrokerEvidenceFreshUntilMs,
  jevProfitTargetHoldingDeadlineAt,
  jevProfitTargetLimitCeilings,
  jevProfitTargetLimitFloors,
} from '../../jev/exit'
import { quantityScale } from '../../quantity'
import { regularEquitySessionCloseAt } from '../../market-hours'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import {
  executionDecisionLimitSlippageBpsForSymbol,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { strategyTradingProtocol } from '../../strategy'
import { protectedEntryBuyPriceCeilings, protectedEntrySellPriceFloors } from '../../strategy/runtime-decision'
import { TargetPlanReason, TargetPlanStatus } from '../../target-planner/index'
import { currentUtcInstant } from '../../time'
import { startBoundCyclePhase, stepBoundCyclePhase } from '../cycle-scheduler-machines'
import {
  reconciliationRunnerError,
  requireMutationAuthorityGeneration,
  type ReconciliationPassError,
} from '../decision-builder'
import { boundExecutionCycleCloseWindow, type ExecutionCycleCloseWindow } from '../execution-window'
import type {
  BoundExecutionCycleOutcome,
  ExecutionCapability,
  ExecutionMutationLogContext,
  ObserveAutonomousCycleInput,
  ObserveDecisionRuntime,
  ObserveStartupPreparation,
  ReconciliationRuntime,
  RecoveryFirstRuntime,
} from '../model'
import {
  documentWorkingCloseCancelDueAt,
  executionSubmitExpiresAt,
  expiredExecutionPlanTerminalReason,
  isPreTransmitExpiryDenial,
  mutationIntentReconciliationDelayMs,
  type PreparedMutationCycleStep,
} from '../mutation-decisions'
import {
  prepareMutationIntent,
  readPreparedExecutionIntents,
  validateBoundMutationDocument,
  type MutationPreparationFacts,
  type MutationPreparationFactsRequest,
} from '../mutation-intent-interpreter'
import {
  executeMutationIntent,
  executeMutationIntentWithExecutor,
  mutationRunnerError,
  restrictMutationAuthority,
} from '../mutation-interpreter'
import {
  advancePositionProtection,
  deferIfPendingProtectionCancelBatch,
  hasPendingProtectionCancelBatch,
} from '../position-protection-interpreter'
import {
  ensureExecutionCycleClosure,
  entryExecutionCycleIntentEvidence,
  isExecutionCycleReconciledFlat,
  ownedSymbolsForDocument,
} from './closure'
import {
  blockedEntryRequiresCloseOnlyContainment,
  closeWindowForCycle,
  executionMutationSubmissionAllowed,
  readExecutionCycleClosure,
  readLatestExecutionCycleCloseReplan,
  runtimeStrategyMatchesCycle,
  type ExecutionReconciliation,
} from './contracts'

const readMutationPreparationFacts = (
  request: MutationPreparationFactsRequest<
    ObserveDecisionRuntime,
    ReconciliationPassError,
    ObserveAutonomousCycleInput,
    ObserveStartupPreparation
  >,
): Effect.Effect<MutationPreparationFacts, CycleRunnerError, ObserveDecisionRuntime> =>
  Effect.gen(function* () {
    const reconciliation = yield* request.reconcile.pipe(Effect.mapError(reconciliationRunnerError))
    const evaluatedAt = yield* currentUtcInstant
    const authority = yield* Effect.fromResult(
      requireMutationAuthorityGeneration(reconciliation, request.policy, request.input.authorityGenerationHash),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    return {
      snapshot: {
        contentHash: request.document.bindings.snapshotContentHash,
        finalizedAt: request.document.bindings.snapshotFinalizedAt,
      },
      reconciliation,
      authority: authority.authority,
      evaluatedAt,
    }
  })

export interface PrepareNextMutationIntentInput {
  readonly input: ObserveAutonomousCycleInput
  readonly preparation: ObserveStartupPreparation
  readonly policy: Policy
  readonly cycle: AutonomousCycle
  readonly document: ExecutionDecisionDocument
  readonly reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>
  readonly allowSubmit?: boolean
  readonly allowCancel?: boolean
  readonly drainOpenOrders?: boolean
  readonly skipAuthorityRestriction?: boolean
  readonly confirmedReconciledTerminalIntentIds?: ReadonlyMap<string, string>
}

export const prepareNextMutationIntent = (
  request: PrepareNextMutationIntentInput,
): Effect.Effect<PreparedMutationCycleStep, CycleRunnerError, ObserveDecisionRuntime | IntentStore | MutationStore> =>
  prepareMutationIntent(
    request.input,
    request.preparation,
    request.policy,
    request.cycle,
    request.document,
    request.reconcile,
    request.allowSubmit ?? true,
    request.drainOpenOrders ?? false,
    {
      now: currentUtcInstant,
      readFacts: readMutationPreparationFacts,
      restrictAuthority: request.skipAuthorityRestriction === true ? () => Effect.void : restrictMutationAuthority,
    },
    request.allowCancel ?? true,
    request.confirmedReconciledTerminalIntentIds,
  )

export const executePreparedMutationCycleStep = (
  cycle: AutonomousCycle,
  step: Extract<PreparedMutationCycleStep, { readonly _tag: 'Execute' }>,
  capability: ExecutionCapability,
  closeOnly: boolean,
  protectionClose?: PreparedProtectionClose,
  regularEquityCloseAt?: string,
): Effect.Effect<BoundExecutionCycleOutcome, CycleRunnerError, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
    const logContext: ExecutionMutationLogContext = {
      cycleId: cycle.identity.cycleId,
      intentId: step.intentId,
      mutationAction: step.action,
      mutationPhase: closeOnly ? 'CLOSE' : 'ENTRY',
    }
    if (capability._tag === 'CloseOnly' && step.action === 'SUBMIT' && !closeOnly) {
      return yield* mutationRunnerError({
        message: 'close-only recovery cannot submit an entry',
        failure: 'contract',
      })
    }
    yield* Effect.logInfo('Execution mutation selected').pipe(Effect.annotateLogs(logContext))
    const preserveBrokerStateCache = step.action === 'RECOVER_SUBMIT' && step.reconciledFullFillAt !== undefined
    const execute =
      capability._tag !== 'RecoveryOnly'
        ? executeMutationIntent(
            capability.executionProgram,
            step.intentId,
            step.action,
            step.action === 'SUBMIT' ? step.submitExpiresAt : undefined,
            step.action === 'CANCEL' ? step.cancellationAdmission : undefined,
            protectionClose,
            regularEquityCloseAt,
            preserveBrokerStateCache,
          )
        : executeMutationIntentWithExecutor({
            executor: { recover: recoverMutation },
            intentId: step.intentId,
            action: step.action,
            submitExpiresAt: step.action === 'SUBMIT' ? step.submitExpiresAt : undefined,
            preserveBrokerStateCache,
          })
    const executed = yield* execute.pipe(
      Effect.tapError((error) =>
        Effect.logError('Execution mutation failed').pipe(
          Effect.annotateLogs({ ...logContext, failure: error.failure }),
        ),
      ),
    )
    yield* Effect.logInfo('Execution mutation settled').pipe(
      Effect.annotateLogs({
        ...logContext,
        mutationOperation: executed.operation,
        mutationAdvanced: executed.mutationAdvanced,
        settlement: executed.settlement.outcome,
        ...(executed.denialReason === undefined ? {} : { denialReason: executed.denialReason }),
      }),
    )
    const staleScopedClose =
      protectionClose !== undefined &&
      executed.settlement.outcome === 'denied' &&
      executed.denialReason === SubmissionDenialReason.BrokerStateStale
    const zeroExposurePreTransmitExpiry =
      !closeOnly &&
      step.action === 'SUBMIT' &&
      step.zeroExposureEntry === true &&
      executed.settlement.outcome === 'denied' &&
      isPreTransmitExpiryDenial(executed.denialReason)
    if (
      executed.operation === MutationOperation.Submit &&
      executed.settlement.outcome !== 'accepted' &&
      !staleScopedClose &&
      !zeroExposurePreTransmitExpiry
    ) {
      yield* restrictMutationAuthority(
        executionCycleRestrictionSubject,
        `bound cycle ${cycle.identity.cycleId}: intent ${step.intentId} submit settled ${executed.settlement.outcome}`,
      )
    }
    if (executed.mutationAdvanced) {
      const candidateWithoutRefresh =
        step.action === 'RECOVER_SUBMIT' &&
        step.reconciledTerminalObservation === true &&
        executed.operation === MutationOperation.Submit &&
        executed.settlement.outcome === 'accepted'
      const broker = candidateWithoutRefresh ? yield* BrokerRead : undefined
      const observationStillCurrent = !candidateWithoutRefresh
        ? false
        : broker?.projection === undefined
          ? true
          : broker.projection.healthSnapshot !== undefined &&
            Result.isSuccess(yield* Effect.result(broker.projection.healthSnapshot))
      const brokerRefreshRequired = !(candidateWithoutRefresh && observationStillCurrent)
      return {
        _tag: 'PostMutationReconciliation',
        cycle,
        delayMs: brokerRefreshRequired ? mutationIntentReconciliationDelayMs(executed) : 1,
        logContext,
        observedAt: step.observedAt,
        cancellationConfirmationIntentId: step.action === 'CANCEL' ? step.intentId : undefined,
        ...(brokerRefreshRequired ? {} : { brokerRefreshRequired: false as const }),
      }
    }
    return { _tag: 'Wait' as const, observedAt: step.observedAt, waitReason: 'MUTATION_NOT_ADVANCED' }
  })

type PendingMutationStep = Exclude<PreparedMutationCycleStep, { readonly _tag: 'Execute' }>

const withWorkingCloseDeadline = (
  step: PendingMutationStep,
  document: ExecutionDecisionDocument | undefined,
  allowSubmit: boolean,
  submitCutoffAt: string,
): PendingMutationStep => {
  if (!allowSubmit || document === undefined || step._tag !== 'Wait' || step.waitReason !== 'intent-nonterminal')
    return step
  const target =
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined
  const deadline = jevProfitTargetHoldingDeadlineAt(target)
  if (Result.isFailure(deadline)) return step
  const closeCancelDueAt = documentWorkingCloseCancelDueAt(document, submitCutoffAt, deadline.success)
  return closeCancelDueAt === undefined ? step : { ...step, closeCancelDueAt }
}

const withAtomicCloseIntentCommit = (
  input: ObserveAutonomousCycleInput,
  policy: Policy,
  cycle: AutonomousCycle,
  closeWindow: ExecutionCycleCloseWindow,
  capability: ExecutionCapability,
): Effect.Effect<ObserveAutonomousCycleInput, never, IntentStore | MutationStore | WriterFence> =>
  Effect.gen(function* () {
    const store = input.executionCycleClosureStore
    if (store === undefined || capability._tag === 'RecoveryOnly') return input
    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    const fence = yield* WriterFence
    const commitClosing = intentStore.commitClosing
    if (commitClosing === undefined || typeof fence.transaction !== 'function') return input
    const wrapBind =
      (
        operation: 'bind' | 'bind-replan',
        doBind: (
          closure: ExecutionCycleClosure,
        ) => Effect.Effect<ExecutionCycleClosure, ExecutionCycleClosureStoreError>,
      ) =>
      (closure: ExecutionCycleClosure): Effect.Effect<ExecutionCycleClosure, ExecutionCycleClosureStoreError> =>
        Effect.gen(function* () {
          const doc = closure.document
          const boundCloseWindow = boundExecutionCycleCloseWindow(closeWindow, doc)
          const observedAt = yield* currentUtcInstant
          const allowSubmit = executionMutationSubmissionAllowed({
            capability: capability._tag,
            phase: 'CLOSE',
            submissionCutoffAt: boundCloseWindow.submitCutoffAt,
            observedAt,
          })
          const policyHash = canonicalHashV1Result(policy)
          if (
            !allowSubmit ||
            input.authorityGenerationHash !== doc.bindings.authorityGenerationHash ||
            Result.isFailure(policyHash) ||
            policyHash.success !== doc.bindings.policyHash ||
            doc.riskBlock !== undefined ||
            doc.targetPlan.status !== TargetPlanStatus.Planned ||
            doc.submissionCutoffAt !== boundCloseWindow.expiresAt ||
            doc.expiresAt !== boundCloseWindow.expiresAt ||
            boundCloseWindow.submitCutoffAt > boundCloseWindow.expiresAt
          ) {
            return yield* doBind(closure)
          }
          const closeInput: ObserveAutonomousCycleInput = {
            ...input,
            mutationPhase: 'CLOSE',
            executionCycleCloseSubmitCutoffAt: boundCloseWindow.submitCutoffAt,
            executionCycleCloseExpiresAt: boundCloseWindow.expiresAt,
          }
          if (Result.isFailure(validateBoundMutationDocument(closeInput, cycle, doc))) {
            return yield* doBind(closure)
          }
          const preparedIntents = yield* readPreparedExecutionIntents(doc).pipe(
            Effect.provideService(IntentStore, intentStore),
            Effect.provideService(MutationStore, mutationStore),
            Effect.result,
          )
          if (
            Result.isFailure(preparedIntents) ||
            preparedIntents.success.length === 0 ||
            preparedIntents.success.some(
              (prepared) =>
                prepared.stored !== undefined ||
                prepared.latestSubmit !== undefined ||
                prepared.latestCancel !== undefined,
            )
          ) {
            return yield* doBind(closure)
          }
          const commitExpiresAt = preparedIntents.success.reduce(
            (expiresAt, prepared) =>
              executionSubmitExpiresAt(
                expiresAt,
                executionSubmitExpiresAt(
                  boundCloseWindow.submitCutoffAt,
                  prepared.riskBinding.evaluation.decision.expiresAt,
                ),
              ),
            executionSubmitExpiresAt(doc.expiresAt, boundCloseWindow.submitCutoffAt),
          )
          if (
            expiredExecutionPlanTerminalReason(observedAt, commitExpiresAt, boundCloseWindow.submitCutoffAt) !==
            undefined
          ) {
            return yield* doBind(closure)
          }
          const profitTarget =
            doc.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? doc.strategyDecision : undefined
          const coverCeilings = jevProfitTargetLimitCeilings(profitTarget, doc.createdAt, doc.targetPlan.targets)
          const profitFloors = jevProfitTargetLimitFloors(profitTarget, doc.createdAt, doc.targetPlan.targets)
          if (Result.isFailure(coverCeilings) || Result.isFailure(profitFloors)) {
            return yield* doBind(closure)
          }
          const buyCeilings = { ...protectedEntryBuyPriceCeilings(doc.strategyDecision), ...coverCeilings.success }
          const sellFloors = protectedEntrySellPriceFloors(doc.strategyDecision)
          for (const prepared of preparedIntents.success) {
            const minimumSellPriceMicros =
              profitFloors.success[prepared.targetIntent.symbol] ?? sellFloors[prepared.targetIntent.symbol]
            const maximumBuyPriceMicros = buyCeilings[prepared.targetIntent.symbol]
            const pricing = deriveExecutionIntentPricing({
              symbol: prepared.targetIntent.symbol,
              side: prepared.targetIntent.side,
              orderType: prepared.targetIntent.orderType,
              timeInForce: prepared.targetIntent.timeInForce,
              quantityAtoms: BigInt(prepared.targetIntent.quantityAtoms),
              referencePriceMicros: BigInt(prepared.target.referencePriceMicros),
              limitSlippageBps: BigInt(executionDecisionLimitSlippageBpsForSymbol(doc, prepared.targetIntent.symbol)),
              ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
              ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
            })
            if (
              Result.isFailure(pricing) ||
              pricing.success.notionalLimitMicros.toString() !== prepared.riskBinding.notionalLimitMicros ||
              pricing.success.expectedExecutionPriceMicros.toString() !== prepared.riskBinding.limitPriceMicros
            ) {
              return yield* doBind(closure)
            }
          }
          return yield* fence
            .transaction(
              Effect.gen(function* () {
                const stored = yield* doBind(closure)
                if (stored.contentHash === closure.contentHash) {
                  for (const prepared of preparedIntents.success) {
                    yield* commitClosing(prepared.intent, prepared.riskBinding.evaluation.decision)
                  }
                }
                return stored
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                cause instanceof ExecutionCycleClosureStoreError
                  ? cause
                  : new ExecutionCycleClosureStoreError({
                      operation,
                      failure: 'query',
                      message: 'atomic execution close bind and intent commit failed',
                      cause,
                    }),
              ),
            )
        })
    const wrappedStore: ExecutionCycleClosureStoreShape = {
      ...store,
      bind: wrapBind('bind', store.bind),
      bindReplan: wrapBind('bind-replan', store.bindReplan),
    }
    return { ...input, executionCycleClosureStore: wrappedStore }
  })

export const executeBoundExecutionCycle = (
  input: ObserveAutonomousCycleInput,
  preparation: ObserveStartupPreparation,
  policy: Policy,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
  reconciliation: ExecutionReconciliation,
  capability: ExecutionCapability,
): Effect.Effect<BoundExecutionCycleOutcome, CycleRunnerError, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
    const reconcile = reconciliation.read
    const observedAt = yield* currentUtcInstant
    const runtimeMatchesCycle = runtimeStrategyMatchesCycle(input, cycle)
    if (!runtimeMatchesCycle || preparation.executionModel.schemaVersion !== 'bayn.execution-model.v6') {
      return yield* mutationRunnerError({
        message: 'bound execution cycle does not match the active intraday runtime',
        failure: 'contract',
      })
    }
    const protocol = strategyTradingProtocol(input.strategy)
    const closeWindow = yield* closeWindowForCycle(cycle, document, protocol, observedAt)
    const closureInput = yield* withAtomicCloseIntentCommit(input, policy, cycle, closeWindow, capability)
    const entrySubmissionCutoffAt =
      cycle.window.submissionCutoffAt < closeWindow.startAt ? cycle.window.submissionCutoffAt : closeWindow.startAt
    const entryPhaseInput: ObserveAutonomousCycleInput = {
      ...input,
      mutationPhase: 'ENTRY',
    }
    const committedClosure =
      input.executionCycleClosureStore === undefined
        ? undefined
        : yield* readExecutionCycleClosure(cycle.identity.cycleId, input.executionCycleClosureStore)
    const isPerLegAlphaClosure =
      document.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v3' ||
      (document.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v4' &&
        document.strategyDecision.phase === 'NOISE_AREA_TREND')
    const closeDue = observedAt >= closeWindow.startAt || (!isPerLegAlphaClosure && committedClosure !== undefined)
    const closeOnlyContainmentReason =
      document.targetPlan.status === TargetPlanStatus.Blocked &&
      (document.targetPlan.reason === TargetPlanReason.ShortPositionNotAllowed ||
        document.targetPlan.reason === TargetPlanReason.InputMismatch ||
        document.targetPlan.reason === TargetPlanReason.IdentityMismatch ||
        document.targetPlan.reason === TargetPlanReason.InsufficientBuyLiquidity ||
        document.targetPlan.reason === TargetPlanReason.InsufficientSellLiquidity)
    const entryRequiresCloseOnlyContainment = closeOnlyContainmentReason
      ? yield* reconcile.pipe(
          Effect.mapError((cause) =>
            reconciliationRunnerError(cause, 'blocked entry containment reconciliation failed'),
          ),
          Effect.map(({ brokerState }) =>
            blockedEntryRequiresCloseOnlyContainment(document.targetPlan, brokerState.positions, protocol.universe),
          ),
        )
      : false
    let closeOnly = false
    let phaseInput = entryPhaseInput
    let step: PreparedMutationCycleStep | undefined
    let fullFillContinuationAllowed = false
    let activeDocument: ExecutionDecisionDocument = document
    let phaseReconcile: typeof reconcile = reconcile
    let activeCloseDocument: ExecutionDecisionDocument | undefined
    let activeSubmitCutoffAt = entrySubmissionCutoffAt
    const confirmedReconciledTerminalIntentIds = new Map<string, string>()
    const cancelBatchPending = yield* hasPendingProtectionCancelBatch
    const deferIfCancelBatchPending = Effect.gen(function* () {
      if (!(yield* deferIfPendingProtectionCancelBatch)) return undefined
      return {
        _tag: 'Wait' as const,
        observedAt: yield* currentUtcInstant,
        waitReason: 'PROTECTION_CANCEL_PENDING' as const,
      }
    })
    let phase = stepBoundCyclePhase(startBoundCyclePhase(), {
      type: 'START',
      closeDue,
      entryRequiresCloseOnlyContainment,
      hasPerLegClosure: !closeDue && committedClosure !== undefined && isPerLegAlphaClosure,
    })

    if (phase.matches('ReturnWait')) {
      return { _tag: 'Wait', observedAt: yield* currentUtcInstant, waitReason: 'CLOSE_ONLY_UNTIL_CLOSE' }
    }

    if (phase.matches('EntryDraining')) {
      const entryDrain = yield* prepareNextMutationIntent({
        input: entryPhaseInput,
        preparation,
        policy,
        cycle,
        document,
        reconcile,
        allowCancel: !cancelBatchPending && capability._tag !== 'RecoveryOnly',
        allowSubmit: false,
        drainOpenOrders: !cancelBatchPending && capability._tag !== 'RecoveryOnly',
        skipAuthorityRestriction: cancelBatchPending,
      })
      phase = stepBoundCyclePhase(phase, {
        type: 'ENTRY_DRAIN_RESULT',
        outcome:
          entryDrain._tag === 'Execute' ? 'Execute' : entryDrain._tag === 'Complete' ? 'Complete' : 'WaitOrBlock',
      })
      if (entryDrain._tag === 'Execute') {
        const deferred = yield* deferIfCancelBatchPending
        if (deferred !== undefined) return deferred
        step = entryDrain
      } else if (entryDrain._tag !== 'Complete') {
        if (entryDrain._tag === 'Block') {
          const deferred = yield* deferIfCancelBatchPending
          if (deferred !== undefined) return deferred
        }
        return entryDrain
      }
    }

    if (step === undefined) {
      let closeDocument: ExecutionDecisionDocument | undefined
      let closeReconciliation: ReconciliationPassResult | undefined
      if (phase.matches('ClosureReplanning')) {
        const deferred = yield* deferIfCancelBatchPending
        if (deferred !== undefined) return deferred
        const ongoing = yield* ensureExecutionCycleClosure({
          input: closureInput,
          preparation,
          policy,
          cycle,
          entryDocument: document,
          closeWindow,
          reconcile,
          refreshReconciliation: reconciliation.refresh,
          existing: committedClosure,
        })
        phase = stepBoundCyclePhase(phase, {
          type: 'CLOSURE_RESULT',
          outcome:
            ongoing._tag === 'Close'
              ? 'Close'
              : ongoing._tag === 'LegSettled'
                ? 'LegSettled'
                : ongoing._tag === 'Wait'
                  ? 'Wait'
                  : 'CompleteOrBlock',
        })
        if (ongoing._tag === 'Close') {
          closeDocument = ongoing.document
          closeReconciliation = ongoing.reconciliation
        } else if (ongoing._tag !== 'LegSettled') return ongoing
      }
      if (phase.matches('ProtectionChecking')) {
        const activeClosure =
          committedClosure === undefined || input.executionCycleClosureStore === undefined
            ? undefined
            : readLatestExecutionCycleCloseReplan(cycle.identity.cycleId, input.executionCycleClosureStore).pipe(
                Effect.map((latest) => latest ?? committedClosure),
              )
        const protectionFacts = yield* reconcile.pipe(Effect.mapError(reconciliationRunnerError))
        const protection = yield* advancePositionProtection({
          input,
          cycle,
          document,
          protocol,
          policy,
          reconciliation: protectionFacts,
          capability,
          closeDue: true,
          closeExpiresAt: closeWindow.expiresAt,
          closeSubmitCutoffAt: closeWindow.submitCutoffAt,
          ...(activeClosure === undefined ? {} : { committedClosure: activeClosure }),
        })
        phase = stepBoundCyclePhase(phase, {
          type: 'PROTECTION_RESULT',
          outcome:
            protection._tag === 'PostMutationReconciliation'
              ? 'WaitOrReconcile'
              : protection._tag === 'Ready'
                ? 'Ready'
                : protection.step._tag === 'Execute'
                  ? 'Execute'
                  : protection.step._tag === 'Complete'
                    ? 'Complete'
                    : 'WaitOrReconcile',
          hasCommittedClosure: committedClosure !== undefined,
        })
        if (protection._tag === 'PostMutationReconciliation') return protection
        if (protection._tag === 'Step') {
          if (protection.step._tag === 'Execute') {
            step = { ...protection.step, observedAt: yield* currentUtcInstant }
            closeOnly = true
          } else if (phase.matches('Terminalizing') || phase.matches('ReturnWait')) {
            return protection.step
          }
        }
        if (phase.matches('ClosurePlanning') || phase.matches('ClosureReplanning')) {
          const deferred = yield* deferIfCancelBatchPending
          if (deferred !== undefined) return deferred
          const closure = yield* ensureExecutionCycleClosure({
            input: closureInput,
            preparation,
            policy,
            cycle,
            entryDocument: document,
            closeWindow,
            reconcile,
            refreshReconciliation: reconciliation.refresh,
            existing: committedClosure,
            closeDue: true,
          })
          phase = stepBoundCyclePhase(phase, {
            type: 'CLOSURE_RESULT',
            outcome:
              closure._tag === 'Close'
                ? 'Close'
                : closure._tag === 'LegSettled'
                  ? 'LegSettled'
                  : closure._tag === 'Wait'
                    ? 'Wait'
                    : 'CompleteOrBlock',
          })
          if (closure._tag === 'LegSettled' || phase.matches('AwaitingReconciliation')) {
            return {
              _tag: 'Wait',
              observedAt: yield* currentUtcInstant,
              waitReason: 'CLOSE_RECONCILIATION_PENDING',
            }
          }
          if (closure._tag !== 'Close') return closure
          closeDocument = closure.document
          closeReconciliation = closure.reconciliation
        }
      }
      if (step === undefined) {
        const boundCloseWindow =
          closeDocument === undefined ? closeWindow : boundExecutionCycleCloseWindow(closeWindow, closeDocument)
        closeOnly = closeDocument !== undefined
        phaseInput = closeOnly
          ? {
              ...input,
              mutationPhase: 'CLOSE',
              executionCycleCloseSubmitCutoffAt: boundCloseWindow.submitCutoffAt,
              executionCycleCloseExpiresAt: boundCloseWindow.expiresAt,
            }
          : entryPhaseInput
        fullFillContinuationAllowed = true
        activeDocument = closeDocument ?? document
        phaseReconcile = closeReconciliation === undefined ? reconcile : Effect.succeed(closeReconciliation)
        activeCloseDocument = closeDocument
        activeSubmitCutoffAt = closeOnly ? boundCloseWindow.submitCutoffAt : entrySubmissionCutoffAt
        const submissionObservedAt = yield* currentUtcInstant
        const allowSubmit =
          !cancelBatchPending &&
          executionMutationSubmissionAllowed({
            capability: capability._tag,
            phase: closeOnly ? 'CLOSE' : 'ENTRY',
            submissionCutoffAt: activeSubmitCutoffAt,
            observedAt: submissionObservedAt,
          })
        const nextStep = yield* prepareNextMutationIntent({
          input: phaseInput,
          preparation,
          policy,
          cycle,
          document: activeDocument,
          reconcile: phaseReconcile,
          allowSubmit,
          allowCancel: !cancelBatchPending && capability._tag !== 'RecoveryOnly',
          skipAuthorityRestriction: cancelBatchPending,
          confirmedReconciledTerminalIntentIds,
        })
        step =
          nextStep._tag === 'Execute'
            ? nextStep
            : withWorkingCloseDeadline(nextStep, closeDocument, allowSubmit, boundCloseWindow.submitCutoffAt)
      }
    }
    const regularEquityCloseAt = regularEquitySessionCloseAt(
      document.executionSession?.calendar,
      cycle.identity.executionSessionDate,
    )
    const executeStep = (
      preparedStep: Extract<PreparedMutationCycleStep, { readonly _tag: 'Execute' }>,
      stepCloseOnly: boolean,
    ) =>
      executePreparedMutationCycleStep(cycle, preparedStep, capability, stepCloseOnly, undefined, regularEquityCloseAt)
    if (step._tag === 'Execute') {
      const deferred = yield* deferIfCancelBatchPending
      if (deferred !== undefined) return deferred
      if (!fullFillContinuationAllowed) {
        return yield* executeStep(step, closeOnly)
      }
      const intentStore = yield* IntentStore
      const mutationStore = yield* MutationStore
      for (let continuation = 0; continuation < activeDocument.orderedIntentIds.length; continuation += 1) {
        if (step._tag !== 'Execute') break
        if (confirmedReconciledTerminalIntentIds.has(step.intentId)) {
          return yield* mutationRunnerError({
            message: 'bound execution cycle exceeded its same-pass recovery continuation bound',
            failure: 'contract',
          })
        }
        const outcome = yield* executeStep(step, closeOnly)
        const reconciledFullFillAt = step.action === 'RECOVER_SUBMIT' ? step.reconciledFullFillAt : undefined
        const canContinueFullFill =
          reconciledFullFillAt !== undefined &&
          outcome._tag === 'PostMutationReconciliation' &&
          outcome.brokerRefreshRequired === false
        if (!canContinueFullFill) return outcome
        const nowMs = Date.parse(yield* currentUtcInstant)
        const reconciledAtMs = Date.parse(reconciledFullFillAt)
        if (
          !Number.isFinite(nowMs) ||
          !Number.isFinite(reconciledAtMs) ||
          nowMs >= reconciledAtMs + policy.maxBrokerStateAgeMs
        ) {
          if (capability._tag !== 'RecoveryOnly') {
            yield* capability.executionProgram.invalidateBrokerState
          }
          return outcome
        }
        const record = Option.getOrUndefined(
          yield* intentStore
            .read(step.intentId)
            .pipe(
              Effect.mapError((cause) =>
                mutationRunnerError({ message: 'recovered execution intent readback failed', cause, failure: 'store' }),
              ),
            ),
        )
        const latest = yield* mutationStore
          .latest(step.intentId, MutationOperation.Submit)
          .pipe(
            Effect.mapError((cause) =>
              mutationRunnerError({ message: 'recovered submit evidence readback failed', cause, failure: 'store' }),
            ),
          )
        if (
          record?.intent.state !== IntentState.Terminal ||
          record.intent.terminalOutcome !== TerminalOutcome.Filled ||
          latest?.operation !== MutationOperation.Submit ||
          latest.eventType !== MutationEventType.RecoveryFound ||
          latest.brokerOrderId === undefined
        ) {
          return outcome
        }
        confirmedReconciledTerminalIntentIds.set(step.intentId, latest.brokerOrderId)
        const nextObservedAt = yield* currentUtcInstant
        const allowSubmit = executionMutationSubmissionAllowed({
          capability: capability._tag,
          phase: closeOnly ? 'CLOSE' : 'ENTRY',
          submissionCutoffAt: activeSubmitCutoffAt,
          observedAt: nextObservedAt,
        })
        const nextStep = yield* prepareNextMutationIntent({
          input: phaseInput,
          preparation,
          policy,
          cycle,
          document: activeDocument,
          reconcile: phaseReconcile,
          allowCancel: capability._tag !== 'RecoveryOnly',
          allowSubmit,
          confirmedReconciledTerminalIntentIds,
        })
        step =
          nextStep._tag === 'Execute' || !closeOnly
            ? nextStep
            : withWorkingCloseDeadline(nextStep, activeCloseDocument, allowSubmit, activeSubmitCutoffAt)
      }
      if (step._tag === 'Execute') {
        return yield* mutationRunnerError({
          message: 'bound execution cycle exceeded its same-pass recovery continuation bound',
          failure: 'contract',
        })
      }
    }
    if (step._tag !== 'Complete') {
      if (step._tag === 'Block') {
        const deferred = yield* deferIfCancelBatchPending
        if (deferred !== undefined) return deferred
      }
      return step
    }
    const entryCutoffAt = closeWindow.startAt
    const terminalFacts = yield* reconcile.pipe(
      Effect.mapError((cause) => reconciliationRunnerError(cause, 'entry execution terminal reconciliation failed')),
    )
    if (closeOnly && !isExecutionCycleReconciledFlat(terminalFacts, ownedSymbolsForDocument(document))) {
      return {
        _tag: 'Wait',
        observedAt: yield* currentUtcInstant,
        waitReason: isPerLegAlphaClosure && !closeDue ? 'JEV_POSITION_HELD' : 'CLOSE_RECONCILIATION_PENDING',
      }
    }
    const entryIntentEvidence = yield* entryExecutionCycleIntentEvidence(document, terminalFacts.brokerState.orders)
    if (entryIntentEvidence === 'MISSING') {
      const deferred = yield* deferIfCancelBatchPending
      if (deferred !== undefined) return deferred
      return { _tag: 'Block', reason: CycleTerminalReason.MissedSubmission, observedAt: step.observedAt }
    }
    const terminalObservedAt = yield* currentUtcInstant
    const terminalization = decideExecutionMandateCycleTerminalization({
      closeOnly,
      observedAt: terminalObservedAt,
      entryCutoffAt,
      entryHasUnsuccessfulIntent: entryIntentEvidence === 'UNSUCCESSFUL',
      entrySettledWithoutFill: entryIntentEvidence === 'BENIGN_ZERO_FILL',
    })
    switch (terminalization._tag) {
      case 'WaitForClose': {
        phase = stepBoundCyclePhase(phase, { type: 'ENTRY_STEP_RESULT', outcome: 'WaitForClose' })
        if (input.intradayMarketData === undefined || document.executionSession === undefined)
          return yield* mutationRunnerError({
            message: 'Jev position management requires its market reader and bound session',
            failure: 'contract',
          })
        if (terminalFacts.riskContext.unknownMutationCount !== 0 || !terminalFacts.report.metrics.accountingExact)
          return { _tag: 'Wait', observedAt: step.observedAt, waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION' }
        let unconfirmedStopLimitGap = false
        const runWaitForCloseProtection = (facts: ReconciliationPassResult, allowGapRefresh: boolean) =>
          advancePositionProtection({
            input,
            cycle,
            document,
            protocol,
            policy,
            reconciliation: facts,
            capability,
            closeDue: false,
            closeExpiresAt: closeWindow.expiresAt,
            minimumProtectionQuantityAtoms: quantityScale,
            fractionalProtectionSupported: false,
            ...(allowGapRefresh
              ? {
                  onUnconfirmedStopLimitGap: () => {
                    unconfirmedStopLimitGap = true
                  },
                }
              : {}),
          })
        let protectionFacts = terminalFacts
        let refreshedForProtection = false
        if (Date.parse(terminalObservedAt) >= jevBrokerEvidenceFreshUntilMs(terminalFacts.brokerState)) {
          protectionFacts = yield* reconciliation.refresh.pipe(
            Effect.mapError((cause) =>
              reconciliationRunnerError(cause, 'position protection refresh reconciliation failed'),
            ),
          )
          refreshedForProtection = true
          if (protectionFacts.riskContext.unknownMutationCount !== 0 || !protectionFacts.report.metrics.accountingExact)
            return {
              _tag: 'Wait',
              observedAt: yield* currentUtcInstant,
              waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
            }
        }
        let protection = yield* runWaitForCloseProtection(protectionFacts, !refreshedForProtection)
        if (
          !refreshedForProtection &&
          protection._tag === 'Step' &&
          protection.step._tag === 'Wait' &&
          (protection.step.waitReason === 'JEV_POSITION_AWAITING_RECONCILIATION' ||
            (unconfirmedStopLimitGap && protection.step.waitReason === 'JEV_POSITION_HELD'))
        ) {
          const refreshed = yield* reconciliation.refresh.pipe(
            Effect.mapError((cause) =>
              reconciliationRunnerError(cause, 'position protection refresh reconciliation failed'),
            ),
          )
          const refreshedNow = yield* currentUtcInstant
          if (
            refreshed.riskContext.unknownMutationCount === 0 &&
            refreshed.report.metrics.accountingExact &&
            Date.parse(refreshedNow) < jevBrokerEvidenceFreshUntilMs(refreshed.brokerState)
          ) {
            protection = yield* runWaitForCloseProtection(refreshed, false)
          } else if (unconfirmedStopLimitGap) {
            protection = {
              _tag: 'Step',
              step: {
                _tag: 'Wait',
                observedAt: refreshedNow,
                waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
              },
            }
          }
        }
        const needsLiquidation =
          protection._tag === 'Ready'
            ? protection.exitTarget !== undefined || protection.liquidationRequired === true
            : undefined
        phase = stepBoundCyclePhase(phase, {
          type: 'PROTECTION_RESULT',
          outcome:
            protection._tag === 'PostMutationReconciliation'
              ? 'WaitOrReconcile'
              : protection._tag === 'Ready'
                ? 'Ready'
                : protection.step._tag === 'Execute'
                  ? 'Execute'
                  : protection.step._tag === 'Complete'
                    ? 'Complete'
                    : 'WaitOrReconcile',
          hasCommittedClosure: committedClosure !== undefined,
          ...(needsLiquidation === undefined ? {} : { needsLiquidation }),
        })
        if (protection._tag === 'PostMutationReconciliation') return protection
        if (protection._tag === 'Step') {
          if (protection.step._tag !== 'Execute') return protection.step
          const deferred = yield* deferIfCancelBatchPending
          if (deferred !== undefined) return deferred
          return yield* executeStep({ ...protection.step, observedAt: yield* currentUtcInstant }, true)
        }
        if (phase.matches('ReturnHeld'))
          return { _tag: 'Wait', observedAt: yield* currentUtcInstant, waitReason: 'JEV_POSITION_HELD' }
        const deferredBeforeClosure = yield* deferIfCancelBatchPending
        if (deferredBeforeClosure !== undefined) return deferredBeforeClosure
        const closure = yield* ensureExecutionCycleClosure({
          input: closureInput,
          preparation,
          policy,
          cycle,
          entryDocument: document,
          closeWindow,
          reconcile,
          refreshReconciliation: reconciliation.refresh,
          existing: committedClosure,
          ...(protection.exitTarget === undefined ? {} : { exitTarget: protection.exitTarget }),
          ...(protection.liquidationRequired === true ? { forceLiquidate: true } : {}),
        })
        phase = stepBoundCyclePhase(phase, {
          type: 'CLOSURE_RESULT',
          outcome:
            closure._tag === 'Close'
              ? 'Close'
              : closure._tag === 'LegSettled'
                ? 'LegSettled'
                : closure._tag === 'Wait'
                  ? 'Wait'
                  : 'CompleteOrBlock',
        })
        if (closure._tag === 'LegSettled') {
          return {
            _tag: 'Wait',
            observedAt: yield* currentUtcInstant,
            waitReason: phase.matches('AwaitingReconciliation') ? 'CLOSE_RECONCILIATION_PENDING' : 'JEV_POSITION_HELD',
          }
        }
        if (closure._tag !== 'Close') return closure
        const boundCloseWindow = boundExecutionCycleCloseWindow(closeWindow, closure.document)
        const allowSubmit = executionMutationSubmissionAllowed({
          capability: capability._tag,
          phase: 'CLOSE',
          submissionCutoffAt: boundCloseWindow.submitCutoffAt,
          observedAt: yield* currentUtcInstant,
        })
        const closeStep = yield* prepareNextMutationIntent({
          input: {
            ...input,
            mutationPhase: 'CLOSE',
            executionCycleCloseSubmitCutoffAt: boundCloseWindow.submitCutoffAt,
            executionCycleCloseExpiresAt: boundCloseWindow.expiresAt,
          },
          preparation,
          policy,
          cycle,
          document: closure.document,
          reconcile: closure.reconciliation === undefined ? reconcile : Effect.succeed(closure.reconciliation),
          allowCancel: capability._tag !== 'RecoveryOnly',
          allowSubmit,
        })
        if (closeStep._tag !== 'Execute')
          return withWorkingCloseDeadline(closeStep, closure.document, allowSubmit, boundCloseWindow.submitCutoffAt)
        return yield* executeStep({ ...closeStep, observedAt: yield* currentUtcInstant }, true)
      }
      case 'Block': {
        const deferred = yield* deferIfCancelBatchPending
        if (deferred !== undefined) return deferred
        return { _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt: step.observedAt }
      }
      case 'Complete': {
        const deferred = yield* deferIfCancelBatchPending
        if (deferred !== undefined) return deferred
        return step
      }
    }
  })
