import { Effect, Option, Result } from 'effect'

import { makeStrategyProtocolHashResult } from '../../contracts'
import { hasExpiredUnusedEntryAdmission } from '../../cycle/entry-admission'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../../cycle/model'
import type { CycleRunContext, CycleRunResult, CycleRunnerError } from '../../cycle/runner/model'
import { CycleStore, type CycleStoreError, type CycleStoreShape } from '../../cycle/store/model'
import type { ExecutionCycleClosure, ExecutionCycleClosureStoreShape } from '../../db/execution-cycle-closure'
import { OperationalError, operationalError } from '../../errors'
import { BrokerAccess } from '../../execution/authority'
import { canonicalHashV1Result } from '../../hash'
import { createInternalSlot } from '../../internal-brand'
import { defaultJevProtocolDocument } from '../../jev/protocol'
import { executionCloseRecoveryExpiry } from '../../market-hours'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import type { CycleDecisionDocument, ExecutionDecisionDocument } from '../../shadow-decision-contract'
import { strategyTradingProtocol } from '../../strategy'
import { TargetPlanReason, TargetPlanStatus } from '../../target-planner/index'
import type { ObserveDecisionInput, ReconciliationPassError } from '../decision-builder'
import { executionCycleCloseSchedule, resolveExecutionCycleCloseWindow } from '../execution-window'
import {
  executionDecisionFinalizationHeadroomMs,
  type ExecutionCapability,
  type MutationAutonomousCycleInput,
  type ObserveAutonomousCycleInput,
  type ObserveDecisionRuntime,
  type ObserveStartupPreparation,
  type PostMutationReconciliation,
  type ReconciliationRuntime,
  type RecoveryFirstCyclePassResult,
} from '../model'
import { mutationRunnerError } from '../mutation-interpreter'

export type RecoveredExecutionContext = {
  readonly preparation: ObserveStartupPreparation
  readonly policy: Policy
}

export interface ExecutionReconciliation {
  readonly read: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>
  readonly refresh: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>
}

/** Recover only the active intraday execution contract exactly bound to the persisted decision. */
export const recoverBoundExecutionContext = (
  currentPolicy: Policy,
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
  simulation?: ObserveAutonomousCycleInput['simulation'],
  executionModel: ObserveStartupPreparation['executionModel'] = defaultJevProtocolDocument.executionModel,
): Effect.Effect<RecoveredExecutionContext, CycleRunnerError> =>
  Effect.gen(function* () {
    if (simulation !== undefined && cycle.identity.accountId !== `replay-${simulation.runId}`)
      return yield* mutationRunnerError({
        message: 'Simulated execution requires its exact synthetic account',
        failure: 'contract',
      })
    const executionModelHash = canonicalHashV1Result(executionModel)
    if (
      cycle.identity.strategyName !== 'jev' ||
      cycle.identity.executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3' ||
      Result.isFailure(executionModelHash) ||
      cycle.identity.executionPolicy.strategyExecutionModelHash !== executionModelHash.success
    ) {
      return yield* mutationRunnerError({
        message: 'bound execution cycle does not match the active intraday execution contract',
        ...(Result.isFailure(executionModelHash) ? { cause: executionModelHash.failure } : {}),
        failure: 'contract',
      })
    }
    const policyHash = canonicalHashV1Result(currentPolicy)
    if (Result.isFailure(policyHash) || policyHash.success !== document.bindings.policyHash) {
      return yield* mutationRunnerError({
        message: 'bound execution cycle does not match the active risk policy',
        ...(Result.isFailure(policyHash) ? { cause: policyHash.failure } : {}),
        failure: 'contract',
      })
    }
    return {
      preparation: {
        executionModel,
        executionPolicy: cycle.identity.executionPolicy,
        strategyProtocolHash: cycle.identity.strategyProtocolHash,
      },
      policy: currentPolicy,
    }
  })

export const runtimeStrategyMatchesCycle = (input: ObserveAutonomousCycleInput, cycle: AutonomousCycle): boolean => {
  const runtimeProtocolHash = makeStrategyProtocolHashResult(input.strategy.provenance.strategy)
  return (
    Result.isSuccess(runtimeProtocolHash) &&
    runtimeProtocolHash.success === cycle.identity.strategyProtocolHash &&
    input.strategy.definition.name === cycle.identity.strategyName
  )
}

export const isPostMutationReconciliation = (
  result: RecoveryFirstCyclePassResult,
): result is PostMutationReconciliation => '_tag' in result && result._tag === 'PostMutationReconciliation'

export const executionMutationSubmissionAllowed = (input: {
  readonly capability: ExecutionCapability['_tag']
  readonly phase: 'ENTRY' | 'CLOSE'
  readonly submissionCutoffAt: string
  readonly observedAt: string
}): boolean =>
  (input.capability === 'Mutation' || (input.capability === 'CloseOnly' && input.phase === 'CLOSE')) &&
  input.observedAt < input.submissionCutoffAt

export const blockedEntryRequiresCloseOnlyContainment = (
  targetPlan: Pick<ExecutionDecisionDocument['targetPlan'], 'status' | 'reason'>,
  positions: readonly { readonly symbol: string; readonly quantityAtoms: string }[],
  universe: readonly string[],
): boolean => {
  if (targetPlan.status !== TargetPlanStatus.Blocked) return false
  const universeSet = new Set(universe)
  switch (targetPlan.reason) {
    case TargetPlanReason.ShortPositionNotAllowed:
      return positions.some(({ symbol, quantityAtoms }) => universeSet.has(symbol) && BigInt(quantityAtoms) < 0n)
    case TargetPlanReason.InputMismatch:
      return positions.some(
        ({ symbol, quantityAtoms }) => universeSet.has(symbol) && BigInt(quantityAtoms) % 1_000_000_000n !== 0n,
      )
    case TargetPlanReason.IdentityMismatch:
      return positions.some(({ symbol, quantityAtoms }) => !universeSet.has(symbol) && BigInt(quantityAtoms) !== 0n)
    case TargetPlanReason.InsufficientBuyLiquidity:
      return positions.some(({ symbol, quantityAtoms }) => universeSet.has(symbol) && BigInt(quantityAtoms) !== 0n)
    case TargetPlanReason.InsufficientSellLiquidity:
      return positions.some(({ symbol, quantityAtoms }) => universeSet.has(symbol) && BigInt(quantityAtoms) > 0n)
    default:
      return false
  }
}

const configuredMutationGeneration = (input: MutationAutonomousCycleInput): string | undefined => {
  return input.executionProgram.authority.capitalAuthority.authorityGenerationHash
}

export const validateMutationExecutionProgram = (
  input: MutationAutonomousCycleInput,
): Result.Result<void, OperationalError> => {
  const authority = input.executionProgram.authority
  const generationHash = configuredMutationGeneration(input)
  const strategy = input.strategy.provenance.strategy
  return authority.brokerAccess !== BrokerAccess.Mutation ||
    generationHash === undefined ||
    generationHash !== input.authorityGenerationHash ||
    authority.brokerIdentity.accountId !== input.accountId ||
    authority.strategy.name !== strategy.name ||
    authority.strategy.behaviorHash !== strategy.behaviorHash ||
    authority.strategy.parameterHash !== strategy.parameterHash ||
    authority.strategy.parameterSchemaVersion !== strategy.parameterSchemaVersion
    ? Result.fail(
        operationalError({
          component: 'config',
          operation: 'cycle-loop',
          message: 'mutation cycle execution program does not match its account, authority generation, and strategy',
        }),
      )
    : Result.succeed(undefined)
}

const rawReadDecisionDocumentSlot = createInternalSlot<CycleStoreShape['readDecisionDocument']>(
  'bayn.cycleStore.rawReadDecisionDocument',
)

const unwrapBoundDocument = (
  read: Effect.Effect<Option.Option<CycleDecisionDocument>, CycleStoreError>,
): Effect.Effect<CycleDecisionDocument, CycleRunnerError> =>
  read.pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'durable mutation-cycle shadow plan read failed', cause, failure: 'store' }),
    ),
    Effect.flatMap((document) =>
      Option.match(document, {
        onNone: () =>
          Effect.fail(
            mutationRunnerError({
              message: 'decision-bound mutation cycle is missing its durable shadow plan',
              cause: undefined,
              failure: 'store',
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  )

export const readBoundMutationDocument = (
  cycle: AutonomousCycle,
): Effect.Effect<CycleDecisionDocument, CycleRunnerError, CycleStore> =>
  CycleStore.pipe(
    Effect.flatMap((store) =>
      unwrapBoundDocument(store.readDecisionDocument(cycle.identity.cycleId, { includeStoreEvidence: false })),
    ),
  )

/** Bypass the per-pass cache when checking live database-derived completion evidence. */
export const readFreshBoundMutationDocument = (
  cycle: AutonomousCycle,
): Effect.Effect<CycleDecisionDocument, CycleRunnerError, CycleStore> =>
  CycleStore.pipe(
    Effect.flatMap((store) => {
      const read = rawReadDecisionDocumentSlot.get(store) ?? store.readDecisionDocument
      return unwrapBoundDocument(read(cycle.identity.cycleId, { includeStoreEvidence: 'completion-only' }))
    }),
  )

/** Share immutable decision-document reads within a single bounded recovery pass only. */
export const withPassCycleDecisionDocumentRead = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const store = yield* CycleStore
    if (rawReadDecisionDocumentSlot.get(store) !== undefined) {
      return yield* effect
    }
    const rawRead = store.readDecisionDocument
    const cachedDocumentOnly = new Map<string, CycleDecisionDocument>()
    const cachedWithEvidence = new Map<string, CycleDecisionDocument>()
    const cachedStore: typeof store = {
      ...store,
      readDecisionDocument: (cycleId, options) => {
        if (options?.includeStoreEvidence === true || options?.includeStoreEvidence === 'completion-only') {
          return rawRead(cycleId, options)
        }
        if (options?.includeStoreEvidence === false) {
          const hit = cachedDocumentOnly.get(cycleId) ?? cachedWithEvidence.get(cycleId)
          if (hit !== undefined) return Effect.succeed(Option.some(hit))
          return rawRead(cycleId, options).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (Option.isSome(result)) {
                  cachedDocumentOnly.set(cycleId, result.value)
                }
              }),
            ),
          )
        }
        const hit = cachedWithEvidence.get(cycleId)
        if (hit !== undefined) return Effect.succeed(Option.some(hit))
        return rawRead(cycleId).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (Option.isSome(result)) {
                cachedWithEvidence.set(cycleId, result.value)
              }
            }),
          ),
        )
      },
      bindDecision: (cycleId, document, observedAt, evidence) =>
        store.bindDecision(cycleId, document, observedAt, evidence).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              cachedDocumentOnly.delete(cycleId)
              cachedWithEvidence.delete(cycleId)
            }),
          ),
        ),
    }
    rawReadDecisionDocumentSlot.attach(cachedStore, rawRead)
    return yield* effect.pipe(Effect.provideService(CycleStore, cachedStore))
  })

export const readExecutionCycleClosure = (
  cycleId: string,
  store: ExecutionCycleClosureStoreShape,
): Effect.Effect<ExecutionCycleClosure | undefined, CycleRunnerError> =>
  store.read(cycleId).pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'durable execution close plan read failed', cause, failure: 'store' }),
    ),
    Effect.map(Option.getOrUndefined),
  )

export const readLatestExecutionCycleCloseReplan = (
  cycleId: string,
  store: ExecutionCycleClosureStoreShape,
): Effect.Effect<ExecutionCycleClosure | undefined, CycleRunnerError> =>
  store.readLatestReplan(cycleId).pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'durable execution close replan read failed', cause, failure: 'store' }),
    ),
    Effect.map(Option.getOrUndefined),
  )

export const mutationDecisionInput = (
  input: ObserveAutonomousCycleInput,
  preparation: ObserveStartupPreparation,
  policy: Policy,
  cycle: AutonomousCycle,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>,
): ObserveDecisionInput<ObserveDecisionRuntime> => ({
  authorityGenerationHash: input.authorityGenerationHash,
  cycle,
  executionModel: preparation.executionModel,
  policy,
  reconcile,
  strategy: input.strategy,
  decisionFinalizationHeadroomMs: executionDecisionFinalizationHeadroomMs(input),
  ...(input.intradayMarketData === undefined ? {} : { intradayMarketData: input.intradayMarketData }),
})

export const closeWindowForCycle = (
  cycle: AutonomousCycle,
  document: ExecutionDecisionDocument,
  protocol: ReturnType<typeof strategyTradingProtocol>,
  observedAt: string,
) =>
  Effect.fromResult(
    resolveExecutionCycleCloseWindow({
      ...executionCycleCloseSchedule(cycle, document, protocol),
      observedAt,
      recoveryExpiresAt:
        document.executionSession === undefined
          ? null
          : executionCloseRecoveryExpiry(document.executionSession.calendar, observedAt),
    }),
  ).pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({
        message: 'execution cycle close window is invalid',
        cause,
        failure: 'contract',
      }),
    ),
  )

export const deferPostMutationReconciliation = (pending: PostMutationReconciliation): CycleRunResult => ({
  outcome: 'RECOVERED' as const,
  action: 'WAITING' as const,
  waitReason:
    pending.brokerRefreshRequired === false && pending.protectionReleaseCycleId === undefined
      ? 'MUTATION_RECOVERY_BACKOFF'
      : 'POST_MUTATION_RECONCILIATION',
  observedAt: pending.observedAt,
  cycle: pending.cycle,
  ...(pending.protectionReleaseCycleId === undefined
    ? {}
    : { protectionReleaseCycleId: pending.protectionReleaseCycleId }),
})

export const readUnfinishedMutationCycles = (
  context: Pick<CycleRunContext<ObserveDecisionRuntime>, 'cycleBindingId' | 'accountId'>,
): Effect.Effect<readonly AutonomousCycle[], CycleRunnerError, CycleStore> =>
  CycleStore.pipe(
    Effect.flatMap((store) =>
      store.readUnfinished !== undefined
        ? store.readUnfinished({
            qualificationRunId: context.cycleBindingId,
            accountId: context.accountId,
          })
        : store
            .readOldestUnfinished({
              qualificationRunId: context.cycleBindingId,
              accountId: context.accountId,
            })
            .pipe(Effect.map((maybe) => Option.toArray(maybe))),
    ),
    Effect.mapError((cause) =>
      mutationRunnerError({
        operation: 'read-oldest-unfinished',
        message: 'oldest unfinished mutation cycle read failed',
        cause,
        failure: 'store',
      }),
    ),
  )

export const mutationBound = (cycle: AutonomousCycle): boolean =>
  cycle.state === CycleState.Active && cycle.bindings.decisionHash !== undefined

export const decideUnboundExecutionCycleTerminalization = (input: {
  readonly capability: ExecutionCapability['_tag']
  readonly observedAt: string
  readonly cycle: AutonomousCycle
}): CycleTerminalReason.Authority | CycleTerminalReason.UnusedEntryExpired | undefined => {
  if (hasExpiredUnusedEntryAdmission(input.cycle, input.observedAt)) return CycleTerminalReason.UnusedEntryExpired
  const deadline =
    input.cycle.bindings.snapshotId === undefined
      ? input.cycle.window.submissionCutoffAt
      : input.cycle.window.submissionOpenAt
  return input.capability !== 'Mutation' && input.observedAt >= deadline ? CycleTerminalReason.Authority : undefined
}
