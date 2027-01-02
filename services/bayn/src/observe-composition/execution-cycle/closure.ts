import { Effect, Option, Result } from 'effect'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { compareCodePoint } from '../../compare'
import { CycleTerminalReason, type AutonomousCycle } from '../../cycle/model'
import type { CycleRunnerError } from '../../cycle/runner/model'
import { makeExecutionCycleClosure, type ExecutionCycleClosure } from '../../db/execution-cycle-closure'
import type { DecisionConstruction } from '../../decision-construction'
import { OperationalError } from '../../errors'
import { IntentState, OrderStatus, ReconciliationStatus, TerminalOutcome } from '../../execution/contracts'
import { IntentStore } from '../../execution/intents/domain'
import { legacyCycleClosureSchemaVersion } from '../../execution/legacy-wire'
import { MutationEventType, MutationStore } from '../../execution/mutations/model'
import type { JevExitTarget } from '../../jev/exit'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import type { ExecutionDecisionDocument } from '../../shadow-decision-contract'
import { isIntradayAlphaTarget } from '../../strategy/runtime-decision'
import { TargetPlanStatus } from '../../target-planner/index'
import { currentUtcInstant } from '../../time'
import {
  executionCloseMarketDataDiagnostics,
  prepareClosingExecutionCycleDecision,
  reconciliationRunnerError,
  type ReconciliationPassError,
} from '../decision-builder'
import type { ExecutionCycleCloseWindow } from '../execution-window'
import { boundExecutionCycleCloseWindow } from '../execution-window'
import type { ObserveAutonomousCycleInput, ObserveStartupPreparation } from '../model'
import {
  countOpenPositions,
  decideExecutionIntentTerminalDisposition,
  executionSubmitExpiresAt,
  type PreparedMutationCycleStep,
} from '../mutation-decisions'
import { mutationRunnerError } from '../mutation-interpreter'
import { readLatestExecutionCycleCloseReplan } from './contracts'

type TerminalCloseEvidence =
  | { readonly _tag: 'Unsettled' }
  | { readonly _tag: 'Unavailable'; readonly observationPending: boolean }
  | { readonly _tag: 'Settled'; readonly reconciliation: ReconciliationPassResult; readonly settledAt: string }

const terminalOrderStatuses = new Set<OrderStatus>([
  OrderStatus.Replaced,
  OrderStatus.Filled,
  OrderStatus.Canceled,
  OrderStatus.Expired,
  OrderStatus.Rejected,
])

export const ownedSymbolsForDocument = (document: ExecutionDecisionDocument): ReadonlySet<string> | undefined =>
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

const effectiveTerminalCloseSettledAt = (
  document: ExecutionDecisionDocument,
  entries: readonly {
    readonly record: Option.Option<{
      readonly intent: {
        readonly intentId: string
        readonly clientOrderId: string
        readonly state: IntentState
        readonly terminalOutcome?: TerminalOutcome
      }
      readonly updatedAt: string
    }>
  }[],
  facts: ReconciliationPassResult,
  rawSettledAt: string,
  ownedSymbols?: ReadonlySet<string>,
): Effect.Effect<string, CycleRunnerError, MutationStore> =>
  Effect.gen(function* () {
    if (!isExecutionCycleReconciled(facts, ownedSymbols)) return rawSettledAt
    const observationTimes = reconciliationObservationTimes(facts)
    if (observationTimes.every((at) => at >= rawSettledAt)) return rawSettledAt
    const minObservationTime = observationTimes.reduce((earliest, at) => (at < earliest ? at : earliest))
    const mutationStore = yield* MutationStore
    let settledAt = document.createdAt
    for (const { record } of entries) {
      if (Option.isNone(record)) continue
      const stored = record.value
      let entrySettledAt = stored.updatedAt
      if (stored.updatedAt > minObservationTime) {
        const { latestSubmit, latestCancel } = yield* Effect.all({
          latestSubmit: mutationStore.latest(stored.intent.intentId, MutationOperation.Submit),
          latestCancel: mutationStore.latest(stored.intent.intentId, MutationOperation.Cancel),
        }).pipe(
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'execution close intent recovery read failed', cause, failure: 'store' }),
          ),
        )
        const matchingOrders =
          latestSubmit?.brokerOrderId === undefined
            ? []
            : facts.brokerState.orders.filter(
                (order) =>
                  order.brokerOrderId === latestSubmit.brokerOrderId &&
                  order.clientOrderId === stored.intent.clientOrderId &&
                  order.intentId === stored.intent.intentId,
              )
        const matchedOrder = matchingOrders.length === 1 ? matchingOrders[0] : undefined
        const verifiedReadOnlyRecovery =
          stored.intent.state === IntentState.Terminal &&
          stored.intent.terminalOutcome === TerminalOutcome.Filled &&
          latestCancel === undefined &&
          latestSubmit !== undefined &&
          latestSubmit.operation === MutationOperation.Submit &&
          latestSubmit.eventType === MutationEventType.RecoveryFound &&
          latestSubmit.brokerOrderId !== undefined &&
          stored.updatedAt === latestSubmit.occurredAt &&
          matchedOrder !== undefined &&
          matchedOrder.status === OrderStatus.Filled &&
          matchedOrder.quantityAtoms !== undefined &&
          matchedOrder.filledQuantityAtoms === matchedOrder.quantityAtoms &&
          matchedOrder.observedAt <= facts.report.reconciliation.reconciledAt &&
          matchedOrder.observedAt <= facts.brokerState.ordersObservedAt &&
          matchedOrder.observedAt < latestSubmit.occurredAt
        if (verifiedReadOnlyRecovery && matchedOrder !== undefined) {
          entrySettledAt = matchedOrder.observedAt
        }
      }
      if (entrySettledAt > settledAt) settledAt = entrySettledAt
    }
    return settledAt
  })

const readTerminalCloseReconciliation = <R>(
  document: ExecutionDecisionDocument,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>,
  refreshReconciliation: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>,
  ownedSymbols: ReadonlySet<string> | undefined,
  observedAt: string,
  submitCutoffAt: string,
): Effect.Effect<TerminalCloseEvidence, CycleRunnerError, R | IntentStore | MutationStore> =>
  Effect.gen(function* () {
    const intentStore = yield* IntentStore
    const mutationStore = yield* MutationStore
    const entries = yield* Effect.forEach(
      document.orderedIntentIds,
      (intentId, index) =>
        intentStore.read(intentId).pipe(
          Effect.flatMap((record) => {
            const riskBinding = document.deltaRisk?.[index]
            const needsMutationCheck =
              observedAt < submitCutoffAt &&
              riskBinding !== undefined &&
              (Option.isNone(record) || record.value.intent.state === IntentState.Approved) &&
              observedAt >= executionSubmitExpiresAt(submitCutoffAt, riskBinding.evaluation.decision.expiresAt)
            if (!needsMutationCheck) {
              return Effect.succeed({ record, riskBinding, unsubmittedExpired: false })
            }
            return Effect.all({
              latestSubmit: mutationStore.latest(intentId, MutationOperation.Submit),
              latestCancel: mutationStore.latest(intentId, MutationOperation.Cancel),
            }).pipe(
              Effect.map(({ latestSubmit, latestCancel }) => ({
                record,
                riskBinding,
                unsubmittedExpired: latestSubmit === undefined && latestCancel === undefined,
              })),
            )
          }),
          Effect.mapError((cause) =>
            mutationRunnerError({ message: 'execution close intent recovery read failed', cause, failure: 'store' }),
          ),
        ),
      { concurrency: 1 },
    )
    if (entries.length === 0) return { _tag: 'Unsettled' } as const
    if (
      entries.some(
        (entry) =>
          !(
            (Option.isSome(entry.record) && entry.record.value.intent.state === IntentState.Terminal) ||
            entry.unsubmittedExpired
          ),
      )
    ) {
      return { _tag: 'Unsettled' } as const
    }
    const rawSettledAt = entries.reduce(
      (latest, { record }) =>
        Option.isSome(record) && record.value.updatedAt > latest ? record.value.updatedAt : latest,
      document.createdAt,
    )
    let settledAt = rawSettledAt
    let refreshed = yield* Effect.result(reconcile)
    if (Result.isSuccess(refreshed)) {
      const initialReconciliation = refreshed.success
      settledAt = yield* effectiveTerminalCloseSettledAt(
        document,
        entries,
        initialReconciliation,
        rawSettledAt,
        ownedSymbols,
      )
      if (!isTerminalCloseReconciliationReady(initialReconciliation, settledAt, ownedSymbols)) {
        refreshed = yield* Effect.result(refreshReconciliation)
        if (Result.isSuccess(refreshed) && refreshed.success !== initialReconciliation) {
          settledAt = yield* effectiveTerminalCloseSettledAt(
            document,
            entries,
            refreshed.success,
            rawSettledAt,
            ownedSymbols,
          )
        }
      }
    }
    if (Result.isFailure(refreshed)) {
      if (refreshed.failure._tag === 'BrokerReadError' && refreshed.failure.retryable)
        return {
          _tag: 'Unavailable',
          observationPending:
            refreshed.failure.kind === BrokerReadErrorKind.ObservationPending &&
            refreshed.failure.observationFailure !== 'CASH_FEES_PENDING',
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

export const decideReconciledExecutionCycleCompletion = (
  facts: ReconciliationPassResult,
  ownedSymbols?: ReadonlySet<string>,
): { readonly _tag: 'Complete'; readonly observedAt: string } | undefined =>
  isExecutionCycleReconciledFlat(facts, ownedSymbols)
    ? { _tag: 'Complete', observedAt: facts.report.reconciliation.reconciledAt }
    : undefined

export type EntryExecutionCycleIntentEvidence = 'BENIGN_ZERO_FILL' | 'COMPLETE' | 'MISSING' | 'UNSUCCESSFUL'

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

export const entryExecutionCycleIntentEvidence = (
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

export type ExecutionCycleClosureResult =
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
      existing === undefined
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
    const activeCloseWindow = boundExecutionCycleCloseWindow(closeWindow, active.document)
    const terminal = yield* readTerminalCloseReconciliation(
      active.document,
      reconcile,
      refreshReconciliation,
      reconciliationSymbols,
      observedAt,
      activeCloseWindow.submitCutoffAt,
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
      .toSorted((left, right) => compareCodePoint(left, right))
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
