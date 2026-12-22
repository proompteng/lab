import { isIntradayAlphaTarget } from '../strategy/runtime-decision'
import type { DecisionConstruction } from '../decision-construction'
import { advancePositionProtection } from './position-protection-interpreter'
import { executionCloseRecoveryExpiry } from '../market-hours'
import type { ReconciliationRuntime } from './model'
import { Effect, Option, Result } from 'effect'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../cycle/model'
import { runAutonomousCyclePass } from '../cycle/runner/program'
import { CycleRunnerError, type CycleRunContext, type CycleRunResult } from '../cycle/runner/model'
import { advanceCyclePass, startCyclePass } from '../cycle/runner/pass-continuation'
import { CycleStore } from '../cycle/store/model'
import { hasExpiredUnusedEntryAdmission } from '../cycle/entry-admission'
import { cycleDecisionStoreEvidence } from '../cycle/store/decision-contract'
import {
  makeExecutionCycleClosure,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from '../db/execution-cycle-closure'
import { AuthorityGenerationStore, AuthorityRestrictionStore } from '../db/execution-store/contract'
import { WriterFence } from '../execution/writer-fence'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { withPassMarketCalendarRead } from '../broker/alpaca/calendar-cache'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { recover as recoverMutation } from '../execution/coordinator'
import type { PreparedProtectionClose } from '../execution/coordinator'
import type { ProtectionReleaseReference } from '../execution/events'
import { BrokerEnvironment } from '../broker/identity'
import { BrokerAccess } from '../execution/authority'
import { IntentStore } from '../execution/intents/domain'
import { type BlockedCycleIntentStoreShape } from '../execution/intents/blocked-cycle'
import { MutationStore, MutationStoreError } from '../execution/mutations/model'
import { OperationalError, operationalError } from '../errors'
import {
  decideExecutionMandateCycleTerminalization,
  executionCycleRestrictionSubject,
  executionMandateFailureRestrictionPrefix,
  executionAuthorityDisposition,
} from '../execution/mandate'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { IntentState, OrderStatus, ReconciliationStatus } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { type ReconciliationPassResult } from '../reconciler'
import { type Policy } from '../risk'
import type { CycleDecisionDocument, ExecutionDecisionDocument } from '../shadow-decision-contract'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { TargetPlanReason, TargetPlanStatus } from '../target-planner/index'
import { isIntradayAlphaRuntime, strategyTradingProtocol, supportsConcurrentDisjointPositions } from '../strategy'
import { isBrokerManagedAlphaTarget } from '../strategy/runtime-decision'
import { defaultJevProtocolDocument } from '../jev/protocol'
import type { JevExitTarget } from '../jev/exit'
import { canonicalHashV1Result } from '../hash'
import { makeStrategyProtocolHashResult } from '../contracts'
import {
  countOpenPositions,
  decideExecutionIntentTerminalDisposition,
  executionSubmitExpiresAt,
  mutationIntentReconciliationDelayMs,
  type BoundMutationCycleOutcome,
  type PreparedMutationCycleStep,
} from './mutation-decisions'
import {
  executeMutationIntent,
  executeMutationIntentWithExecutor,
  isUnresolvedMutationRecovery,
  mutationRunnerError,
  restrictMutationAuthority,
} from './mutation-interpreter'
import {
  prepareMutationIntent,
  prepareExpiredEntryCancellation,
  readPreparedExecutionIntents,
  type MutationPreparationFacts,
  type MutationPreparationFactsRequest,
} from './mutation-intent-interpreter'
import type {
  BoundExecutionCycleOutcome,
  ExecutionCapability,
  ExecutionMutationLogContext,
  MutationAutonomousCycleInput,
  ObserveAutonomousCycleInput,
  ObserveDecisionRuntime,
  ObserveStartupPreparation,
  PostMutationReconciliation,
  RecoveryFirstCyclePassResult,
  RecoveryFirstRuntime,
  RecoveryFirstWaitingCycleResult,
} from './model'
import { executionDecisionFinalizationHeadroomMs } from './model'
import {
  prepareClosingExecutionCycleDecision,
  prepareProtectionClosingExecutionCycleDecision,
  executionCloseMarketDataDiagnostics,
  reconciliationRunnerError,
  requireMutationAuthorityGeneration,
  type ObserveDecisionInput,
  type ReconciliationPassError,
} from './decision-builder'
import {
  boundExecutionCycleCloseWindow,
  executionCycleCloseSchedule,
  resolveExecutionCycleCloseWindow,
  type ExecutionCycleCloseWindow,
} from './execution-window'
import { protectedAccountAdmission } from './account-admission'
import {
  selectUnboundCycleCandidate,
  startBoundCyclePhase,
  startMultiCycleScheduler,
  stepBoundCyclePhase,
  stepMultiCycleScheduler,
  waitingCandidateDescriptor,
} from './cycle-scheduler-machines'
import { withObservedStage } from '../telemetry'
import { SubmissionDenialReason } from '../execution/submission-denial'

type RecoveredExecutionContext = {
  readonly preparation: ObserveStartupPreparation
  readonly policy: Policy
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

const runtimeStrategyMatchesCycle = (input: ObserveAutonomousCycleInput, cycle: AutonomousCycle): boolean => {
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

const readBoundMutationDocument = (
  cycle: AutonomousCycle,
): Effect.Effect<CycleDecisionDocument, CycleRunnerError, CycleStore> =>
  CycleStore.pipe(
    Effect.flatMap((store) => store.readDecisionDocument(cycle.identity.cycleId)),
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

const readExecutionCycleClosure = (
  cycleId: string,
  store: ExecutionCycleClosureStoreShape,
): Effect.Effect<ExecutionCycleClosure | undefined, CycleRunnerError> =>
  store.read(cycleId).pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'durable execution close plan read failed', cause, failure: 'store' }),
    ),
    Effect.map(Option.getOrUndefined),
  )

const readLatestExecutionCycleCloseReplan = (
  cycleId: string,
  store: ExecutionCycleClosureStoreShape,
): Effect.Effect<ExecutionCycleClosure | undefined, CycleRunnerError> =>
  store.readLatestReplan(cycleId).pipe(
    Effect.mapError((cause) =>
      mutationRunnerError({ message: 'durable execution close replan read failed', cause, failure: 'store' }),
    ),
    Effect.map(Option.getOrUndefined),
  )

type TerminalCloseEvidence =
  | { readonly _tag: 'Unsettled' }
  | { readonly _tag: 'Unavailable'; readonly observationPending: boolean }
  | { readonly _tag: 'Settled'; readonly reconciliation: ReconciliationPassResult; readonly settledAt: string }

const readTerminalCloseReconciliation = <R>(
  document: ExecutionDecisionDocument,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>,
  refreshReconciliation: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>,
  ownedSymbols?: ReadonlySet<string>,
): Effect.Effect<TerminalCloseEvidence, CycleRunnerError, R | IntentStore> =>
  Effect.gen(function* () {
    const intentStore = yield* IntentStore
    const records = yield* Effect.forEach(
      document.orderedIntentIds,
      (intentId) =>
        intentStore
          .read(intentId)
          .pipe(
            Effect.mapError((cause) =>
              mutationRunnerError({ message: 'execution close intent recovery read failed', cause, failure: 'store' }),
            ),
          ),
      { concurrency: 1 },
    )
    if (
      records.length === 0 ||
      records.some(Option.isNone) ||
      records.some((record) => Option.isSome(record) && record.value.intent.state !== IntentState.Terminal)
    ) {
      return { _tag: 'Unsettled' } as const
    }
    const settledAt = records.reduce(
      (latest, record) => (Option.isSome(record) && record.value.updatedAt > latest ? record.value.updatedAt : latest),
      document.createdAt,
    )
    let refreshed = yield* Effect.result(reconcile)
    if (Result.isSuccess(refreshed) && !isTerminalCloseReconciliationReady(refreshed.success, settledAt, ownedSymbols))
      refreshed = yield* Effect.result(refreshReconciliation)
    if (Result.isFailure(refreshed)) {
      if (refreshed.failure._tag === 'BrokerReadError' && refreshed.failure.retryable)
        return {
          _tag: 'Unavailable',
          observationPending: refreshed.failure.kind === BrokerReadErrorKind.ObservationPending,
        } as const
      return yield* reconciliationRunnerError(refreshed.failure, 'execution terminal close reconciliation failed')
    }
    return { _tag: 'Settled', reconciliation: refreshed.success, settledAt } as const
  })

export type ExecutionCycleCloseDocumentDecision =
  | { readonly _tag: 'Bind'; readonly document: ExecutionDecisionDocument }
  | { readonly _tag: 'Complete' }
  | { readonly _tag: 'Block' }

export const decideExecutionCycleCloseDocument = (
  document: ExecutionDecisionDocument,
): ExecutionCycleCloseDocumentDecision => {
  if (document.targetPlan.status === TargetPlanStatus.NoTrade) return { _tag: 'Complete' }
  if (!document.dispatchable || document.targetPlan.status !== TargetPlanStatus.Planned) return { _tag: 'Block' }
  return { _tag: 'Bind', document }
}

const terminalOrderStatuses = new Set<OrderStatus>([
  OrderStatus.Replaced,
  OrderStatus.Filled,
  OrderStatus.Canceled,
  OrderStatus.Expired,
  OrderStatus.Rejected,
])

const ownedSymbolsForDocument = (document: ExecutionDecisionDocument): ReadonlySet<string> | undefined =>
  isIntradayAlphaTarget(document.strategyDecision) ||
  (document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7' &&
    document.strategyDecision.evidence?.observation?.protocol.maximumPositions !== undefined &&
    document.strategyDecision.evidence.observation.protocol.maximumPositions > 1)
    ? new Set(Object.keys(document.strategyDecision.exitPolicy.plans))
    : undefined

const isExecutionCycleReconciled = (
  facts: {
    readonly report: {
      readonly reconciliation: { readonly status: ReconciliationStatus }
      readonly metrics: { readonly accountingExact: boolean }
    }
    readonly brokerState: {
      readonly positions: readonly { readonly symbol?: string; readonly quantityAtoms: string }[]
      readonly orders: readonly { readonly symbol?: string; readonly status: OrderStatus; readonly intentId?: string }[]
      readonly unknownOrderCount: number
    }
    readonly riskContext: { readonly unknownMutationCount: number }
  },
  ownedSymbols?: ReadonlySet<string>,
): boolean =>
  facts.report.reconciliation.status === ReconciliationStatus.Exact &&
  facts.report.metrics.accountingExact &&
  facts.riskContext.unknownMutationCount === 0 &&
  facts.brokerState.unknownOrderCount === 0 &&
  facts.brokerState.orders.every(
    (order) =>
      terminalOrderStatuses.has(order.status) ||
      (ownedSymbols !== undefined &&
        order.symbol !== undefined &&
        !ownedSymbols.has(order.symbol) &&
        order.intentId !== undefined),
  )

export const isExecutionCycleReconciledFlat = (
  facts: Parameters<typeof isExecutionCycleReconciled>[0],
  ownedSymbols?: ReadonlySet<string>,
): boolean =>
  isExecutionCycleReconciled(facts, ownedSymbols) &&
  countOpenPositions(
    ownedSymbols === undefined
      ? facts.brokerState.positions
      : facts.brokerState.positions.filter(
          (position) => position.symbol !== undefined && ownedSymbols.has(position.symbol),
        ),
  ) === 0

const reconciliationObservationTimes = (facts: ReconciliationPassResult): readonly string[] => [
  facts.report.reconciliation.reconciledAt,
  facts.brokerState.account.observedAt,
  facts.brokerState.positionsObservedAt,
  facts.brokerState.ordersObservedAt,
]

const isTerminalCloseReconciliationReady = (
  facts: ReconciliationPassResult,
  settledAt: string,
  ownedSymbols?: ReadonlySet<string>,
): boolean =>
  isExecutionCycleReconciled(facts, ownedSymbols) &&
  reconciliationObservationTimes(facts).every((at) => at >= settledAt)

export const decideReconciledExecutionCycleCompletion = (
  facts: ReconciliationPassResult,
  ownedSymbols?: ReadonlySet<string>,
): { readonly _tag: 'Complete'; readonly observedAt: string } | undefined =>
  isExecutionCycleReconciledFlat(facts, ownedSymbols)
    ? { _tag: 'Complete', observedAt: facts.report.reconciliation.reconciledAt }
    : undefined

export const decideReconciledExecutionCycleTerminalization = (
  facts: ReconciliationPassResult,
  entryIntentEvidence: EntryExecutionCycleIntentEvidence,
  ownedSymbols?: ReadonlySet<string>,
):
  | { readonly _tag: 'Complete'; readonly observedAt: string }
  | {
      readonly _tag: 'Block'
      readonly reason: CycleTerminalReason.MissedSubmission | CycleTerminalReason.Risk
      readonly observedAt: string
    }
  | undefined => {
  const completion = decideReconciledExecutionCycleCompletion(facts, ownedSymbols)
  if (completion === undefined || entryIntentEvidence === 'COMPLETE' || entryIntentEvidence === 'BENIGN_ZERO_FILL')
    return completion
  return {
    _tag: 'Block',
    reason: entryIntentEvidence === 'MISSING' ? CycleTerminalReason.MissedSubmission : CycleTerminalReason.Risk,
    observedAt: completion.observedAt,
  }
}

type EntryExecutionCycleIntentEvidence = 'BENIGN_ZERO_FILL' | 'COMPLETE' | 'MISSING' | 'UNSUCCESSFUL'

const entryExecutionCycleIntentEvidence = (
  document: ExecutionDecisionDocument,
  orders: ReconciliationPassResult['brokerState']['orders'],
): Effect.Effect<EntryExecutionCycleIntentEvidence, CycleRunnerError, IntentStore | MutationStore> =>
  Effect.gen(function* () {
    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    const records = yield* Effect.forEach(
      document.orderedIntentIds,
      (intentId) =>
        Effect.all({
          intent: intentStore.read(intentId),
          latestSubmit: mutationStore.latest(intentId, MutationOperation.Submit),
        }).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'entry execution terminal evidence read failed', cause, failure: 'store' }),
          ),
        ),
      { concurrency: 1 },
    )
    if (records.some(({ intent }) => Option.isNone(intent))) return 'MISSING'
    const dispositions = records.flatMap(({ intent: maybeIntent, latestSubmit }) => {
      const record = Option.getOrUndefined(maybeIntent)
      return record === undefined
        ? []
        : [
            decideExecutionIntentTerminalDisposition({
              phase: 'ENTRY',
              intent: record.intent,
              ...(latestSubmit?.brokerOrderId === undefined
                ? {}
                : { acceptedBrokerOrderId: latestSubmit.brokerOrderId }),
              orders,
            }),
          ]
    })
    if (dispositions.some((disposition) => disposition === 'UNSUCCESSFUL')) return 'UNSUCCESSFUL'
    return dispositions.length > 0 && dispositions.every((disposition) => disposition === 'BENIGN_ZERO_FILL_LIMIT')
      ? 'BENIGN_ZERO_FILL'
      : 'COMPLETE'
  })

type ExecutionCycleClosureResult =
  | { readonly _tag: 'LegSettled' }
  | {
      readonly _tag: 'Close'
      readonly document: ExecutionDecisionDocument
      readonly reconciliation?: ReconciliationPassResult
    }
  | Extract<PreparedMutationCycleStep, { readonly _tag: 'Block' | 'Complete' | 'Wait' }>

export const ensureExecutionCycleClosure = <R>({
  input,
  preparation,
  policy,
  cycle,
  entryDocument,
  closeWindow,
  reconcile,
  refreshReconciliation,
  existing,
  exitTarget,
  forceLiquidate,
  closeDue,
}: {
  readonly input: ObserveAutonomousCycleInput
  readonly preparation: ObserveStartupPreparation
  readonly policy: Policy
  readonly cycle: AutonomousCycle
  readonly entryDocument: ExecutionDecisionDocument
  readonly closeWindow: ExecutionCycleCloseWindow
  readonly reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>
  readonly refreshReconciliation: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>
  readonly existing: ExecutionCycleClosure | undefined
  readonly exitTarget?: JevExitTarget
  readonly forceLiquidate?: boolean
  readonly closeDue?: boolean
}): Effect.Effect<
  ExecutionCycleClosureResult,
  CycleRunnerError,
  R | DecisionConstruction | IntentStore | MutationStore
> =>
  Effect.gen(function* () {
    const store = input.executionCycleClosureStore
    const observedAt = yield* currentUtcInstant
    if (store === undefined) {
      return {
        _tag: 'Wait',
        observedAt,
        waitReason: 'CLOSE_STORE_UNAVAILABLE',
      } as const
    }
    if (
      observedAt < closeWindow.startAt &&
      exitTarget === undefined &&
      forceLiquidate !== true &&
      closeDue !== true &&
      existing?.document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5'
    )
      return { _tag: 'Wait', observedAt, waitReason: 'AWAITING_CLOSE_WINDOW' } as const
    const entryDecisionHash = cycle.bindings.decisionHash
    if (entryDecisionHash === undefined) {
      return yield* mutationRunnerError({
        message: 'active execution cycle has no immutable entry decision hash for its close plan',
        cause: undefined,
        failure: 'contract',
      })
    }
    const ownedSymbols = ownedSymbolsForDocument(entryDocument)
    if (existing === undefined) {
      const closeReconciliation = yield* reconcile.pipe(
        Effect.mapError((cause) => reconciliationRunnerError(cause, 'execution close reconciliation failed')),
      )
      const completion = decideReconciledExecutionCycleCompletion(closeReconciliation, ownedSymbols)
      if (completion !== undefined) {
        const terminalization = decideReconciledExecutionCycleTerminalization(
          closeReconciliation,
          yield* entryExecutionCycleIntentEvidence(entryDocument, closeReconciliation.brokerState.orders),
          ownedSymbols,
        )
        if (terminalization !== undefined) return terminalization
      }
      const reconciledAt = closeReconciliation.report.reconciliation.reconciledAt
      const prepared = yield* prepareClosingExecutionCycleDecision({
        input,
        preparation,
        policy,
        cycle,
        entryDocument,
        reconcile,
        initialReconciliation: closeReconciliation,
        closeExpiresAt: closeWindow.expiresAt,
        ...(exitTarget === undefined ? {} : { exitTarget }),
      })
      const document = prepared.document
      const decision = decideExecutionCycleCloseDocument(document)
      if (decision._tag === 'Complete') return { _tag: 'Complete', observedAt: reconciledAt } as const
      if (decision._tag === 'Block') {
        return { _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt: reconciledAt } as const
      }
      const closure = yield* Effect.fromResult(
        makeExecutionCycleClosure({
          schemaVersion: legacyCycleClosureSchemaVersion,
          cycleId: cycle.identity.cycleId,
          entryDecisionHash,
          document,
          createdAt: document.createdAt,
          expiresAt: closeWindow.expiresAt,
        }),
      ).pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'execution close plan canonical binding failed', cause, failure: 'contract' }),
        ),
      )
      const stored = yield* store
        .bind(closure)
        .pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'execution close plan durable bind failed', cause, failure: 'store' }),
          ),
        )
      return { _tag: 'Close', document: stored.document, reconciliation: prepared.reconciliation } as const
    }

    const latestReplan = yield* readLatestExecutionCycleCloseReplan(cycle.identity.cycleId, store)
    const active = latestReplan ?? existing
    const activeTarget = active.document.strategyDecision
    const scopedTarget =
      (entryDocument.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v3' ||
        (entryDocument.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v4' &&
          entryDocument.strategyDecision.phase === 'NOISE_AREA_TREND')) &&
      closeDue !== true &&
      observedAt < closeWindow.startAt &&
      activeTarget?.schemaVersion === 'bayn.jev-exit-target.v5'
        ? activeTarget
        : undefined
    const reconciliationSymbols = scopedTarget === undefined ? ownedSymbols : new Set(scopedTarget.symbols)
    const terminal = yield* readTerminalCloseReconciliation(
      active.document,
      reconcile,
      refreshReconciliation,
      reconciliationSymbols,
    )
    if (terminal._tag === 'Unsettled') {
      return { _tag: 'Close', document: active.document } as const
    }
    if (terminal._tag === 'Unavailable')
      return {
        _tag: 'Wait',
        observedAt: yield* currentUtcInstant,
        waitReason: terminal.observationPending ? 'BROKER_OBSERVATION_PENDING' : 'COMPLETION_EVIDENCE_PENDING',
      } as const
    const residualReconciliation = terminal.reconciliation
    if (!isTerminalCloseReconciliationReady(residualReconciliation, terminal.settledAt, reconciliationSymbols))
      return {
        _tag: 'Wait',
        observedAt: yield* currentUtcInstant,
        waitReason: isExecutionCycleReconciled(residualReconciliation, reconciliationSymbols)
          ? 'BROKER_OBSERVATION_PENDING'
          : 'COMPLETION_EVIDENCE_PENDING',
      } as const
    if (isExecutionCycleReconciledFlat(residualReconciliation, ownedSymbols)) {
      const terminalization = decideReconciledExecutionCycleTerminalization(
        residualReconciliation,
        yield* entryExecutionCycleIntentEvidence(entryDocument, residualReconciliation.brokerState.orders),
        ownedSymbols,
      )
      if (terminalization !== undefined) return terminalization
    }

    const scopedFlat =
      scopedTarget !== undefined &&
      !residualReconciliation.brokerState.positions.some(
        (position) => scopedTarget.symbols.includes(position.symbol) && BigInt(position.quantityAtoms) !== 0n,
      )
    if (scopedFlat && exitTarget === undefined) return { _tag: 'LegSettled' } as const
    const remainingOpenSymbols = residualReconciliation.brokerState.positions
      .filter(
        (position) =>
          BigInt(position.quantityAtoms) !== 0n && (ownedSymbols === undefined || ownedSymbols.has(position.symbol)),
      )
      .map((position) => position.symbol)
      .toSorted((left, right) => left.localeCompare(right))
    const reusableExitTarget =
      scopedTarget !== undefined
        ? scopedFlat
          ? exitTarget
          : scopedTarget
        : activeTarget?.schemaVersion === 'bayn.jev-exit-target.v5' &&
            activeTarget.symbols.length === remainingOpenSymbols.length &&
            activeTarget.symbols.every((symbol, index) => symbol === remainingOpenSymbols[index])
          ? activeTarget
          : undefined
    const prepared = yield* prepareClosingExecutionCycleDecision({
      input,
      preparation,
      policy,
      cycle,
      entryDocument,
      reconcile: refreshReconciliation.pipe(
        Effect.flatMap((facts) =>
          isTerminalCloseReconciliationReady(facts, terminal.settledAt, reconciliationSymbols) &&
          countOpenPositions(
            ownedSymbols === undefined
              ? facts.brokerState.positions
              : facts.brokerState.positions.filter((position) => ownedSymbols.has(position.symbol)),
          ) > 0 &&
          reconciliationObservationTimes(facts).every(
            (at, index) => at >= (reconciliationObservationTimes(residualReconciliation)[index] ?? terminal.settledAt),
          )
            ? Effect.succeed(facts)
            : Effect.fail(
                new BrokerReadError({
                  operation: 'preflight',
                  kind: BrokerReadErrorKind.ObservationPending,
                  message: 'terminal close reconciliation evidence is not ready',
                  retryable: true,
                }),
              ),
        ),
      ),
      initialReconciliation: residualReconciliation,
      closeExpiresAt: closeWindow.expiresAt,
      replanGenerationHash: active.contentHash,
      ...(reusableExitTarget === undefined ? {} : { exitTarget: reusableExitTarget }),
    }).pipe(
      Effect.catchTag('CycleRunnerError', (failure) =>
        failure.operation === 'reconcile' &&
        failure.cause instanceof OperationalError &&
        failure.cause.operation === 'reconciliation' &&
        failure.cause.retryable
          ? Effect.void
          : Effect.fail(failure),
      ),
    )
    if (prepared === undefined)
      return { _tag: 'Wait', observedAt: yield* currentUtcInstant, waitReason: 'COMPLETION_EVIDENCE_PENDING' } as const
    const document = prepared.document
    const decision = decideExecutionCycleCloseDocument(document)
    if (decision._tag !== 'Bind') {
      return { _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt } as const
    }
    const closure = yield* Effect.fromResult(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: cycle.identity.cycleId,
        entryDecisionHash,
        document: decision.document,
        createdAt: decision.document.createdAt,
        expiresAt: closeWindow.expiresAt,
      }),
    ).pipe(
      Effect.mapError((cause) =>
        mutationRunnerError({
          message: 'execution residual close plan canonical binding failed',
          cause,
          failure: 'contract',
        }),
      ),
    )
    const stored = yield* store.bindReplan(closure).pipe(
      Effect.mapError((cause) =>
        mutationRunnerError({
          message: 'execution residual close plan durable bind failed',
          cause,
          failure: 'store',
        }),
      ),
    )
    return { _tag: 'Close', document: stored.document, reconciliation: prepared.reconciliation } as const
  }).pipe(
    Effect.catchTags({
      ExecutionCloseAwaitingReconciliation: (failure) =>
        Effect.logInfo('Execution close awaits exact reconciliation').pipe(
          Effect.annotateLogs({
            cycleId: cycle.identity.cycleId,
            reconciliationId: failure.reconciliationId,
            reconciliationStatus: failure.status,
            unknownMutationCount: failure.unknownMutationCount,
            unknownOrderCount: failure.unknownOrderCount,
            observedAt: failure.observedAt,
          }),
          Effect.as<ExecutionCycleClosureResult>({
            _tag: 'Wait',
            observedAt: failure.observedAt,
            waitReason: 'CLOSE_RECONCILIATION_PENDING',
          }),
        ),
      ExecutionCloseAwaitingMarketData: (failure) =>
        Effect.gen(function* () {
          const observedAt = yield* currentUtcInstant
          if (observedAt >= closeWindow.expiresAt) {
            yield* Effect.logError('Execution close window expired with exposure unresolved').pipe(
              Effect.annotateLogs({ cycleId: cycle.identity.cycleId, observedAt }),
            )
            return { _tag: 'Wait', observedAt, waitReason: 'CLOSE_WINDOW_EXPIRED' } as const
          }
          yield* Effect.logInfo('Execution close awaits market data').pipe(
            Effect.annotateLogs({ cycleId: cycle.identity.cycleId, ...executionCloseMarketDataDiagnostics(failure) }),
          )
          return {
            _tag: 'Wait',
            observedAt: failure.observedAt,
            waitReason: failure.quotePending === true ? 'CLOSE_QUOTE_PENDING' : 'CLOSE_MARKET_DATA_UNAVAILABLE',
          } as const
        }),
    }),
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
  readonly drainOpenOrders?: boolean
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
      restrictAuthority: restrictMutationAuthority,
    },
  )

interface ExecutionReconciliation {
  readonly read: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>
  readonly refresh: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>
}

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

const executeBoundExecutionCycle = (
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
    const closeDue =
      observedAt >= closeWindow.startAt ||
      (!isPerLegAlphaClosure &&
        committedClosure?.document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5')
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
        allowSubmit: false,
        drainOpenOrders: capability._tag !== 'RecoveryOnly',
      })
      phase = stepBoundCyclePhase(phase, {
        type: 'ENTRY_DRAIN_RESULT',
        outcome:
          entryDrain._tag === 'Execute' ? 'Execute' : entryDrain._tag === 'Complete' ? 'Complete' : 'WaitOrBlock',
      })
      if (entryDrain._tag === 'Execute') {
        step = entryDrain
      } else if (entryDrain._tag !== 'Complete') {
        return entryDrain
      }
    }

    if (step === undefined) {
      let closeDocument: ExecutionDecisionDocument | undefined
      let closeReconciliation: ReconciliationPassResult | undefined
      if (phase.matches('ClosureReplanning')) {
        const ongoing = yield* ensureExecutionCycleClosure({
          input,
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
          const closure = yield* ensureExecutionCycleClosure({
            input,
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
        const submissionObservedAt = yield* currentUtcInstant
        step = yield* prepareNextMutationIntent({
          input: phaseInput,
          preparation,
          policy,
          cycle,
          document: closeDocument ?? document,
          reconcile: closeReconciliation === undefined ? reconcile : Effect.succeed(closeReconciliation),
          allowSubmit: executionMutationSubmissionAllowed({
            capability: capability._tag,
            phase: closeOnly ? 'CLOSE' : 'ENTRY',
            submissionCutoffAt: closeOnly ? boundCloseWindow.submitCutoffAt : entrySubmissionCutoffAt,
            observedAt: submissionObservedAt,
          }),
        })
      }
    }
    if (step._tag !== 'Execute') {
      if (step._tag !== 'Complete') return step
      const entryCutoffAt = closeWindow.startAt
      const terminalFacts = yield* reconcile.pipe(
        Effect.mapError((cause) => reconciliationRunnerError(cause, 'entry execution terminal reconciliation failed')),
      )
      const entryIntentEvidence = yield* entryExecutionCycleIntentEvidence(document, terminalFacts.brokerState.orders)
      if (entryIntentEvidence === 'MISSING') {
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
          const protection = yield* advancePositionProtection({
            input,
            cycle,
            document,
            protocol,
            policy,
            reconciliation: terminalFacts,
            capability,
            closeDue: false,
            closeExpiresAt: closeWindow.expiresAt,
            minimumProtectionQuantityAtoms: quantityScale,
            fractionalProtectionSupported: false,
          })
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
            step = { ...protection.step, observedAt: yield* currentUtcInstant }
            closeOnly = true
            break
          }
          if (phase.matches('ReturnHeld'))
            return { _tag: 'Wait', observedAt: yield* currentUtcInstant, waitReason: 'JEV_POSITION_HELD' }
          const closure = yield* ensureExecutionCycleClosure({
            input,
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
              waitReason: phase.matches('AwaitingReconciliation')
                ? 'CLOSE_RECONCILIATION_PENDING'
                : 'JEV_POSITION_HELD',
            }
          }
          if (closure._tag !== 'Close') return closure
          const boundCloseWindow = boundExecutionCycleCloseWindow(closeWindow, closure.document)
          closeOnly = true
          phaseInput = {
            ...input,
            mutationPhase: 'CLOSE',
            executionCycleCloseSubmitCutoffAt: boundCloseWindow.submitCutoffAt,
            executionCycleCloseExpiresAt: boundCloseWindow.expiresAt,
          }
          step = yield* prepareNextMutationIntent({
            input: phaseInput,
            preparation,
            policy,
            cycle,
            document: closure.document,
            reconcile: closure.reconciliation === undefined ? reconcile : Effect.succeed(closure.reconciliation),
            allowSubmit: executionMutationSubmissionAllowed({
              capability: capability._tag,
              phase: 'CLOSE',
              submissionCutoffAt: boundCloseWindow.submitCutoffAt,
              observedAt: yield* currentUtcInstant,
            }),
          })
          if (step._tag !== 'Execute') return step
          step = { ...step, observedAt: yield* currentUtcInstant }
          break
        }
        case 'Block':
          return { _tag: 'Block', reason: CycleTerminalReason.Risk, observedAt: step.observedAt }
        case 'Complete':
          return step
      }
    }
    return yield* executePreparedMutationCycleStep(cycle, step, capability, closeOnly)
  })

const executePreparedMutationCycleStep = (
  cycle: AutonomousCycle,
  step: Extract<PreparedMutationCycleStep, { readonly _tag: 'Execute' }>,
  capability: ExecutionCapability,
  closeOnly: boolean,
  protectionClose?: PreparedProtectionClose,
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
    const execute =
      capability._tag !== 'RecoveryOnly'
        ? executeMutationIntent(
            capability.executionProgram,
            step.intentId,
            step.action,
            step.action === 'SUBMIT' ? step.submitExpiresAt : undefined,
            step.action === 'CANCEL' ? step.cancellationAdmission : undefined,
            protectionClose,
          )
        : executeMutationIntentWithExecutor({
            executor: { recover: recoverMutation },
            intentId: step.intentId,
            action: step.action,
            submitExpiresAt: step.action === 'SUBMIT' ? step.submitExpiresAt : undefined,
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
    if (
      executed.operation === MutationOperation.Submit &&
      executed.settlement.outcome !== 'accepted' &&
      !staleScopedClose
    ) {
      yield* restrictMutationAuthority(
        executionCycleRestrictionSubject,
        `bound cycle ${cycle.identity.cycleId}: intent ${step.intentId} submit settled ${executed.settlement.outcome}`,
      )
    }
    if (executed.mutationAdvanced)
      return {
        _tag: 'PostMutationReconciliation',
        cycle,
        delayMs: mutationIntentReconciliationDelayMs(executed),
        logContext,
        observedAt: step.observedAt,
        cancellationConfirmationIntentId: step.action === 'CANCEL' ? step.intentId : undefined,
      }
    return { _tag: 'Wait' as const, observedAt: step.observedAt, waitReason: 'MUTATION_NOT_ADVANCED' }
  })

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
    const cutoff = executionSubmitExpiresAt(window.submitCutoffAt, evidence.trigger.commitDeadlineAt)
    if (observedAt >= cutoff) return undefined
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
        ExecutionCloseAwaitingMarketData: () => Effect.void,
        ExecutionCloseAwaitingReconciliation: () => Effect.void,
      }),
    )
    if (prepared === undefined || decideExecutionCycleCloseDocument(prepared.document)._tag !== 'Bind') return undefined
    const [target] = yield* readPreparedExecutionIntents(prepared.document)
    if (target === undefined || target.stored !== undefined) return undefined
    const approval = target.riskBinding.evaluation.decision
    const submitExpiresAt = executionSubmitExpiresAt(cutoff, approval.expiresAt)
    if ((yield* currentUtcInstant) >= submitExpiresAt) return undefined
    const commitClosing = (yield* IntentStore).commitClosing
    if (commitClosing === undefined) return undefined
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
    return yield* executePreparedMutationCycleStep(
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
  }).pipe(withObservedStage('bayn.execution.protection-close'))

export const recoverExpiredEntryBeforeReconciliation = (
  input: ObserveAutonomousCycleInput,
  cycle: AutonomousCycle | undefined,
  policy: Policy,
  capability: ExecutionCapability,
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

export const deferPostMutationReconciliation = (pending: PostMutationReconciliation): CycleRunResult => ({
  outcome: 'RECOVERED' as const,
  action: 'WAITING' as const,
  waitReason: 'POST_MUTATION_RECONCILIATION',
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
          restrictionStore
            .restrictAuthority(`${executionMandateFailureRestrictionPrefix} ${restrictionReason}`, outcome.observedAt)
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
    yield* Effect.logWarning('Bayn execution cycle terminalized with restricted mutation authority').pipe(
      Effect.annotateLogs({
        service: 'bayn',
        cycleId: cycle.identity.cycleId,
        terminalReason: outcome.reason,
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
        const document = yield* readBoundMutationDocument(cycle)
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
): Effect.Effect<RecoveryFirstCyclePassResult, CycleRunnerError, RecoveryFirstRuntime> =>
  Effect.gen(function* () {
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
    let scheduler = startMultiCycleScheduler()
    const waitingById = new Map<string, RecoveryFirstWaitingCycleResult>()

    for (const [index, boundCycle] of boundCycles.entries()) {
      const resultId = `bound:${index}:${boundCycle.identity.cycleId}`
      const boundResult = yield* recoverBoundMutationCycle(
        input,
        policy,
        boundCycle,
        context,
        reconciliation,
        capability,
      )
      if (!isPassiveHeldCycleResult(boundResult)) {
        if (
          isPostMutationReconciliation(boundResult) ||
          boundResult.outcome === 'ALREADY_TERMINAL' ||
          (boundResult.outcome === 'RECOVERED' && boundResult.action !== 'WAITING')
        ) {
          scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_ACTIONABLE', id: resultId })
          return boundResult
        }
        if (boundResult.outcome === 'RECOVERED' && boundResult.action === 'WAITING') {
          waitingById.set(resultId, boundResult)
          scheduler = stepMultiCycleScheduler(scheduler, {
            type: 'BOUND_WAITING',
            concurrentRecovery,
            candidate: waitingCandidateDescriptor(boundResult, resultId),
          })
          if (scheduler.matches('DispatchBoundWaiting')) return boundResult
          continue
        }
        scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_ACTIONABLE', id: resultId })
        return boundResult
      }
      waitingById.set(resultId, boundResult)
      const holdWakeAt = maximumHoldWakeAt(boundResult)
      scheduler = stepMultiCycleScheduler(scheduler, {
        type: 'BOUND_HELD',
        candidate: { id: resultId, ...(holdWakeAt === undefined ? {} : { holdWakeAt }) },
      })
    }

    scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_SCAN_DONE' })
    const earliestWakeResult =
      scheduler.context.earliestWake === undefined ? undefined : waitingById.get(scheduler.context.earliestWake.id)
    const earliestHeld =
      scheduler.context.earliestHeld === undefined ? undefined : waitingById.get(scheduler.context.earliestHeld.id)
    if (scheduler.matches('DispatchBoundWaiting')) {
      const selected =
        scheduler.context.selectedWaiting === undefined
          ? undefined
          : waitingById.get(scheduler.context.selectedWaiting.id)
      if (selected !== undefined) {
        return earliestWakeResult === undefined ? selected : mergeEarliestHeldTiming(selected, earliestWakeResult)
      }
    }
    const maxConcurrentBound = isIntradayAlphaRuntime(input.strategy)
      ? Number.POSITIVE_INFINITY
      : strategyTradingProtocol(input.strategy).maximumPositions
    const concurrentMode =
      boundCycles.length > 0 &&
      supportsConcurrentDisjointPositions(input.strategy) &&
      boundCycles.length < maxConcurrentBound
    const selectionObservedAt = yield* currentUtcInstant
    const unboundSelection = selectUnboundCycleCandidate({
      unboundCycles,
      capability: capability._tag,
      observedAt: selectionObservedAt,
      decideTerminalization: decideUnboundExecutionCycleTerminalization,
    })
    scheduler = stepMultiCycleScheduler(scheduler, {
      type: 'SELECT_UNBOUND',
      hasExpiredUnbound: unboundSelection._tag === 'Expired',
      hasActiveUnbound: unboundSelection._tag === 'Active',
      concurrentMode,
      mutationCapable: capability._tag === 'Mutation',
    })
    if (scheduler.matches('TerminalizeExpiredUnbound') && unboundSelection._tag === 'Expired') {
      return yield* terminalizeUnboundMutationCycle(
        unboundSelection.cycle,
        unboundSelection.reason,
        selectionObservedAt,
      )
    }
    if (scheduler.matches('HoldBound') && earliestHeld !== undefined) {
      return earliestHeld
    }
    if (scheduler.matches('WindowClosed')) {
      return earliestHeld ?? { outcome: 'WINDOW_CLOSED' as const, observedAt: selectionObservedAt }
    }

    let cycle = unboundSelection._tag === 'Active' ? unboundSelection.cycle : undefined
    let pass = startCyclePass()
    while (true) {
      if (cycle !== undefined && mutationBound(cycle)) {
        return yield* recoverBoundMutationCycle(input, policy, cycle, context, reconciliation, capability)
      }
      const observedAt = yield* currentUtcInstant
      if (cycle !== undefined) {
        const terminalReason = decideUnboundExecutionCycleTerminalization({
          capability: capability._tag,
          observedAt,
          cycle,
        })
        if (terminalReason !== undefined)
          return yield* terminalizeUnboundMutationCycle(cycle, terminalReason, observedAt)
      }
      if (capability._tag !== 'Mutation') return earliestHeld ?? { outcome: 'WINDOW_CLOSED' as const, observedAt }
      if (cycle === undefined) {
        const protectedAdmission = protectedAccountAdmission(
          preflight,
          policy,
          input.authorityGenerationHash,
          observedAt,
          concurrentMode,
        )
        if (protectedAdmission !== undefined) return earliestHeld ?? protectedAdmission
      }
      const result = yield* runAutonomousCyclePass(
        context,
        cycle,
        concurrentMode ? { allowConcurrentAdmission: true } : undefined,
      )
      const continuation = advanceCyclePass(pass, result)
      if (continuation._tag === 'RETURN') {
        if (earliestHeld === undefined) return result
        if (
          result.outcome === 'WINDOW_CLOSED' ||
          result.outcome === 'ALREADY_TERMINAL' ||
          result.outcome === 'ALREADY_ACQUIRED'
        ) {
          return earliestHeld
        }
        if (result.outcome === 'RECOVERED' && result.action === 'WAITING') {
          return mergeEarliestHeldTiming(result, earliestHeld)
        }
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
  }).pipe(withPassMarketCalendarRead)
