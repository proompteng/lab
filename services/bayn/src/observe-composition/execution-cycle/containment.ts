import { Effect, Option, Result } from 'effect'

import { BrokerEnvironment } from '../../broker/identity'
import type { AutonomousCycle } from '../../cycle/model'
import type { CycleRunnerError } from '../../cycle/runner/model'
import { makeExecutionCycleClosure, type ExecutionCycleClosure } from '../../db/execution-cycle-closure'
import { AuthorityGenerationStore } from '../../db/execution-store/contract'
import type { ProtectionReleaseReference } from '../../execution/events'
import { IntentStore } from '../../execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '../../execution/legacy-wire'
import { executionAuthorityDisposition } from '../../execution/mandate'
import { MutationStoreError } from '../../execution/mutations/model'
import { protectionReleaseCommitDeadlineAt } from '../../execution/protection-close-basis'
import { jevMaximumHoldDueAt } from '../../jev/exit'
import { JevPurpose } from '../../jev/portfolio'
import type { Policy } from '../../risk'
import { strategyTradingProtocol } from '../../strategy'
import { isBrokerManagedAlphaTarget } from '../../strategy/runtime-decision'
import { withObservedStage } from '../../telemetry'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { executionCloseMarketDataDiagnostics } from '../decision-builder/contracts'
import { prepareProtectionClosingExecutionCycleDecision } from '../decision-builder'
import type {
  ExecutionCapability,
  ObserveAutonomousCycleInput,
  RecoveryFirstCyclePassResult,
  RecoveryFirstRuntime,
} from '../model'
import { executionSubmitExpiresAt } from '../mutation-decisions'
import { prepareExpiredEntryCancellation, readPreparedExecutionIntents } from '../mutation-intent-interpreter'
import { isUnresolvedMutationRecovery, mutationRunnerError } from '../mutation-interpreter'
import { executePreparedMutationCycleStep } from './bound-execution'
import { decideExecutionCycleCloseDocument } from './closure'
import {
  closeWindowForCycle,
  mutationBound,
  readBoundMutationDocument,
  readExecutionCycleClosure,
  recoverBoundExecutionContext,
} from './contracts'

export const executeProtectionReleaseClose = (
  input: ObserveAutonomousCycleInput,
  cycle: AutonomousCycle | undefined,
  policy: Policy,
  capability: ExecutionCapability,
  reference: ProtectionReleaseReference,
) =>
  Effect.gen(function* () {
    const store = input.executionCycleClosureStore
    if (
      input.brokerEnvironment !== BrokerEnvironment.Sandbox ||
      capability._tag === 'RecoveryOnly' ||
      cycle === undefined ||
      cycle.identity.cycleId !== reference.cycleId ||
      !mutationBound(cycle) ||
      store?.stageProtectionClose === undefined ||
      input.readProtectionClose === undefined
    )
      return undefined
    if ((yield* readExecutionCycleClosure(cycle.identity.cycleId, store)) !== undefined) return undefined
    const entryDocument = yield* readBoundMutationDocument(cycle)
    if (
      entryDocument.mode === 'OBSERVE' ||
      isBrokerManagedAlphaTarget(entryDocument.strategyDecision) ||
      entryDocument.bindings.authorityGenerationHash !== input.authorityGenerationHash
    )
      return undefined
    const evidence = yield* input
      .readProtectionClose(reference, policy.maxBrokerStateAgeMs)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning('Protection release read failed; continuing normal recovery', cause).pipe(
            Effect.as(undefined),
          ),
        ),
      )
    if (evidence === undefined || evidence.trigger.entryDecisionHash !== entryDocument.contentHash) return undefined
    const context = yield* recoverBoundExecutionContext(
      policy,
      cycle,
      entryDocument,
      input.simulation,
      strategyTradingProtocol(input.strategy).executionModel,
    )
    const observedAt = yield* currentUtcInstant
    const window = yield* closeWindowForCycle(cycle, entryDocument, strategyTradingProtocol(input.strategy), observedAt)
    const commitDeadlineAt = protectionReleaseCommitDeadlineAt(evidence.trigger, evidence.protectionClose.checkedAt)
    if (commitDeadlineAt === undefined) return undefined
    const cutoff = executionSubmitExpiresAt(window.submitCutoffAt, commitDeadlineAt)
    if (observedAt >= cutoff) return undefined
    const commitClosing = (yield* IntentStore).commitClosing
    if (commitClosing === undefined) return undefined
    const submitPreparedClose = (
      closure: ExecutionCycleClosure,
      target: { readonly intent: Parameters<typeof commitClosing>[0] },
      approval: Parameters<typeof commitClosing>[1],
      submitExpiresAt: string,
    ) =>
      executePreparedMutationCycleStep(
        cycle,
        { _tag: 'Execute', action: 'SUBMIT', intentId: target.intent.intentId, observedAt, submitExpiresAt },
        capability,
        true,
        {
          proofId: reference.proofId,
          submitExpiresAt,
          intent: target.intent,
          riskDecisionId: approval.decisionId,
          approvedAt:
            approval.decidedAt === target.intent.createdAt
              ? utcInstantFromEpochMillis(Date.parse(approval.decidedAt) + 1)
              : approval.decidedAt,
          bind: store.bind(closure).pipe(
            Effect.andThen(commitClosing(target.intent, approval)),
            Effect.asVoid,
            Effect.mapError(
              (cause) =>
                new MutationStoreError({
                  operation: 'begin-submit',
                  failure: 'authority',
                  message: 'could not bind the protected close and its approved intent',
                  cause,
                }),
            ),
          ),
        },
      ).pipe(
        Effect.catchIf(
          ({ cause }) =>
            cause instanceof MutationStoreError && cause.operation === 'begin-submit' && cause.failure === 'authority',
          () => Effect.void,
        ),
      )
    if (store.readStagedProtectionClose !== undefined) {
      const stagedExisting = yield* store
        .readStagedProtectionClose(reference.proofId, cycle.identity.cycleId)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning('Staged protection close plan read failed; rebuilding', cause).pipe(
              Effect.as(Option.none<ExecutionCycleClosure>()),
            ),
          ),
        )
      if (
        Option.isSome(stagedExisting) &&
        stagedExisting.value.cycleId === reference.cycleId &&
        stagedExisting.value.entryDecisionHash === entryDocument.contentHash &&
        stagedExisting.value.document.plannerInput?.protectionClose?.proofId === reference.proofId &&
        decideExecutionCycleCloseDocument(stagedExisting.value.document)._tag === 'Bind'
      ) {
        const [stagedTarget] = yield* readPreparedExecutionIntents(stagedExisting.value.document)
        if (stagedTarget !== undefined && stagedTarget.stored === undefined) {
          const stagedApproval = stagedTarget.riskBinding.evaluation.decision
          const stagedSubmitExpiresAt = executionSubmitExpiresAt(
            executionSubmitExpiresAt(cutoff, stagedExisting.value.expiresAt),
            stagedApproval.expiresAt,
          )
          if ((yield* currentUtcInstant) < stagedSubmitExpiresAt) {
            return yield* submitPreparedClose(stagedExisting.value, stagedTarget, stagedApproval, stagedSubmitExpiresAt)
          }
        }
      }
    }
    const prepared = yield* prepareProtectionClosingExecutionCycleDecision(
      {
        input,
        cycle,
        entryDocument,
        policy: context.policy,
        preparation: context.preparation,
        closeExpiresAt: window.expiresAt,
        exitTarget: evidence.trigger,
      },
      evidence,
    ).pipe(
      Effect.catchTags({
        ExecutionCloseAwaitingMarketData: (failure) =>
          Effect.gen(function* () {
            const now = yield* currentUtcInstant
            if (failure.quotePending !== true || now >= cutoff) return undefined
            let nextWakeAt = cutoff
            const portfolio = evidence.trigger.evidence.portfolio
            if (portfolio.purpose === JevPurpose.Manage) {
              const targetSymbol = evidence.protectionClose.symbol
              const firstFill =
                portfolio.entryFills.find((fill) => fill.symbol === targetSymbol) ?? portfolio.entryFills[0]
              const managedPlan = portfolio.exitPolicy.plans[targetSymbol]
              const holdDueAt =
                firstFill === undefined
                  ? undefined
                  : jevMaximumHoldDueAt(
                      firstFill.occurredAt,
                      managedPlan?.levels.maximumHoldingMinutes ?? portfolio.exitPolicy.maximumHoldingMinutes,
                    )
              if (holdDueAt !== undefined && holdDueAt > now && holdDueAt < nextWakeAt) {
                nextWakeAt = holdDueAt
              }
            }
            yield* Effect.logInfo('Execution close awaits market data').pipe(
              Effect.annotateLogs({
                cycleId: reference.cycleId,
                ...executionCloseMarketDataDiagnostics(failure),
              }),
            )
            return {
              _tag: 'Wait' as const,
              observedAt: failure.observedAt,
              waitReason: 'CLOSE_QUOTE_PENDING' as const,
              nextWakeAt,
            }
          }),
        ExecutionCloseAwaitingReconciliation: () => Effect.void,
      }),
    )
    if (prepared === undefined) return undefined
    if ('_tag' in prepared) return prepared
    if (decideExecutionCycleCloseDocument(prepared.document)._tag !== 'Bind') return undefined
    const [target] = yield* readPreparedExecutionIntents(prepared.document)
    if (target === undefined || target.stored !== undefined) return undefined
    const approval = target.riskBinding.evaluation.decision
    const submitExpiresAt = executionSubmitExpiresAt(cutoff, approval.expiresAt)
    if ((yield* currentUtcInstant) >= submitExpiresAt) return undefined
    const closure = yield* Effect.fromResult(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: reference.cycleId,
        entryDecisionHash: entryDocument.contentHash,
        document: prepared.document,
        createdAt: prepared.document.createdAt,
        expiresAt: window.expiresAt,
      }),
    ).pipe(
      Effect.mapError((cause) =>
        mutationRunnerError({
          message: 'execution close plan canonical binding failed',
          cause,
          failure: 'contract',
        }),
      ),
    )
    const staged = yield* store.stageProtectionClose(closure).pipe(Effect.result)
    if (Result.isFailure(staged)) {
      yield* Effect.logInfo('Protected close plan could not stage before admission').pipe(
        Effect.annotateLogs({ cycleId: reference.cycleId, failure: staged.failure.failure }),
      )
      return undefined
    }
    if (!staged.success) return undefined
    return yield* submitPreparedClose(closure, target, approval, submitExpiresAt)
  }).pipe(withObservedStage('bayn.execution.protection-close'))

export const recoverExpiredEntryBeforeReconciliation = (
  input: ObserveAutonomousCycleInput,
  cycle: AutonomousCycle | undefined,
  policy: Policy,
  capability: ExecutionCapability,
  options?: {
    readonly skipOrderIds?: ReadonlySet<string>
    readonly onConfirmedTerminal?: (orderKey: string) => void
  },
): Effect.Effect<RecoveryFirstCyclePassResult | undefined, CycleRunnerError, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
    if (capability._tag === 'RecoveryOnly') return undefined
    if (cycle === undefined || !mutationBound(cycle)) return undefined
    const authorityStore = yield* AuthorityGenerationStore
    const authority = yield* authorityStore.readAuthorityState.pipe(
      Effect.mapError((cause) =>
        mutationRunnerError({
          message: 'expired entry cancellation authority read failed',
          cause,
          failure: 'store',
        }),
      ),
    )
    const disposition = executionAuthorityDisposition(authority)
    if (
      authority.generationHash !== input.authorityGenerationHash ||
      (disposition !== 'ExecutionClear' && disposition !== 'ExecutionRecovery')
    )
      return undefined
    const document = yield* readBoundMutationDocument(cycle)
    if (document.mode === 'OBSERVE' || document.bindings.authorityGenerationHash !== input.authorityGenerationHash)
      return undefined
    // Older policy/context bindings still belong to ordinary reconciliation and its existing diagnosis.
    // They cannot use the optional cancellation path to skip that reconciliation.
    const context = yield* recoverBoundExecutionContext(
      policy,
      cycle,
      document,
      input.simulation,
      strategyTradingProtocol(input.strategy).executionModel,
    ).pipe(Effect.result)
    if (Result.isFailure(context)) return undefined
    const step = yield* prepareExpiredEntryCancellation(
      { ...input, mutationPhase: 'ENTRY' },
      cycle,
      document,
      yield* currentUtcInstant,
      policy.maxBrokerStateAgeMs,
      authority.version,
      options,
    )
    // Optional containment cannot replace ordinary reconciliation while a lookup is backed off.
    if (step === undefined || step._tag === 'Wait') return undefined
    const attempted = yield* executePreparedMutationCycleStep(cycle, step, capability, false).pipe(Effect.result)
    if (Result.isFailure(attempted)) {
      if (
        (step.action === 'RECOVER_SUBMIT' || step.action === 'RECOVER_CANCEL') &&
        isUnresolvedMutationRecovery(attempted.failure, step.intentId, step.action)
      )
        return undefined
      return yield* attempted.failure
    }
    const outcome = attempted.success
    if (outcome._tag === 'PostMutationReconciliation') return outcome
    // An unchanged recovery event makes no durable progress. Full account/order/fill reconciliation
    // must remain reachable on its normal cadence, including while isolated lookup is unavailable.
    if (outcome._tag === 'Wait') return undefined
    return yield* mutationRunnerError({
      message: 'expired entry containment selected an action outside cancellation recovery',
      failure: 'contract',
    })
  })
