import { Context, Data, Duration, Effect, Result } from 'effect'

import type { AutonomousCycleStartupInput } from '../../app'
import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { BrokerRead, type MarketCalendarQuery } from '../../broker/alpaca/model'
import type { AutonomousCycle } from '../../cycle/model'
import { marketCalendarQueryFromSession } from '../../cycle/runner/calendar-decisions'
import { CycleDecisionBuildError, CycleRunnerError, type CyclePassObservation } from '../../cycle/runner/model'
import { retainAutonomousCyclePassObservation } from '../../cycle/runner/pass-decisions'
import { snapshotReadiness, type DecisionReadiness } from '../../cycle/runner/readiness'
import { reportCyclePassFailure } from '../../error-tracking'
import { OperationalError, operationalError, retryableOperationalError } from '../../errors'
import type { Authority, AuthorityState, ReconciliationStatus } from '../../execution/contracts'
import type { CycleExecutionModel } from '../../execution-model-contract'
import type { ExecutionSessionBindingFailure } from '../../execution-session'
import type { BaynFeatureFlags } from '../../feature-flags/catalog'
import { canonicalHashV1Result } from '../../hash'
import type { JevBatchStore } from '../../jev/batch-evaluation'
import type { JevClient } from '../../jev/client'
import type { JevEntryTarget } from '../../jev/decision'
import type { EntryInferenceJournal } from '../../jev/entry-inference'
import type { JevEvaluationStore } from '../../jev/evaluation'
import type { TradeAnchoredEntryDecision } from '../../jev/trade-anchored-entry'
import { IntradaySnapshotFailure, type IntradayBar } from '../../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../../market-data/intraday/pending'
import type { PersistedIntradaySnapshotRows } from '../../market-data/intraday/verification'
import type { MarketHours } from '../../market-hours'
import { operationCurrentTimeMillis, operationTimeoutOrElse } from '../../operation-timeout'
import { runOnce, type ReconciliationPassResult } from '../../reconciler'
import type { EntryQuoteFreshness, Policy } from '../../risk'
import type { AutonomousCyclePassObservation } from '../../runtime-state'
import type { ShadowDecisionError } from '../../shadow-decision'
import type { ExecutionMarketDataBinding } from '../../shadow-decision-contract'
import type { PersistedExecutionMarketDataRows } from '../../shadow-decision-contract/types'
import { isReconciliationPreparationContention } from '../../reconciliation/broker-containment'
import { strategyTradingProtocol, type StrategyRuntime } from '../../strategy'
import type { ProtectedEntryTarget, RuntimeStrategyDecision } from '../../strategy/runtime-decision'
import type { ReplayEntrySizingControl } from '../../target-planner/entry-sizing-control'
import type { ReplayFreshAnchorControl, ReplayFreshAnchorEvaluation } from '../../target-planner/fresh-anchor-control'
import type { TargetPlannerFailure, TargetPlannerInput } from '../../target-planner/index'
import type { IsoDate } from '../../types'
import type { CandidateObservationStore } from '../candidate-observation'
import { IntradayMarketDataFailure } from '../intraday-market-data'
import type { ReconciliationRuntime } from '../model'

export type ObserveStrategy = StrategyRuntime

export class ReconciliationPassTimeoutError extends Data.TaggedError('ReconciliationPassTimeoutError')<{
  readonly timeoutMs: number
  readonly message: string
}> {}

export type ReconciliationPassError = Effect.Error<typeof runOnce> | ReconciliationPassTimeoutError

export const boundedReconciliationPass = (
  timeoutMs: number,
): Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime> =>
  Effect.gen(function* () {
    const read = yield* BrokerRead
    const readBudgetMs = Math.max(1, Math.floor(timeoutMs / 3))
    const bounded = <A>(operation: BrokerReadError['operation'], request: Effect.Effect<A, BrokerReadError>) =>
      request.pipe(
        Effect.timeoutOrElse({
          duration: readBudgetMs,
          orElse: () =>
            Effect.fail(
              new BrokerReadError({
                operation,
                kind: BrokerReadErrorKind.Timeout,
                retryable: true,
                message: `Reconciliation ${operation} read exceeded its ${readBudgetMs}ms budget`,
              }),
            ),
        }),
      )
    return yield* runOnce.pipe(
      Effect.provideService(BrokerRead, {
        ...read,
        account: bounded('account', read.account),
        positions: bounded('positions', read.positions),
        orders: (query) => bounded('orders', read.orders(query)),
        fillActivities: (query) => bounded('fill-activities', read.fillActivities(query)),
        feeActivities: (query) => bounded('fee-activities', read.feeActivities(query)),
      }),
    )
  }).pipe(
    operationTimeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          new ReconciliationPassTimeoutError({
            timeoutMs,
            message: `same-pass broker reconciliation timed out after ${timeoutMs.toString()}ms`,
          }),
        ),
    }),
  )

export const mutationCyclePassTimeoutError = (timeoutMs: number): CycleRunnerError =>
  new CycleRunnerError({
    operation: 'run-cycle-pass',
    failure: 'operational',
    message: `mutation autonomous cycle pass did not complete or reconcile within ${timeoutMs.toString()}ms`,
  })

export const mutationPassBudget = Context.Reference<
  { readonly startedAt: number; readonly deadlineAt: number } | undefined
>('bayn/MutationPassBudget', { defaultValue: () => undefined })

export const runMutationPassWithinTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeoutMs: number,
): Effect.Effect<A, E | CycleRunnerError, R> =>
  Effect.gen(function* () {
    const startedAt = yield* operationCurrentTimeMillis
    const parentBudget = yield* mutationPassBudget
    return yield* effect.pipe(
      Effect.provideService(mutationPassBudget, {
        startedAt: parentBudget?.startedAt ?? startedAt,
        deadlineAt: Math.min(parentBudget?.deadlineAt ?? Infinity, startedAt + timeoutMs),
      }),
      operationTimeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () => Effect.fail(mutationCyclePassTimeoutError(timeoutMs)),
      }),
    )
  })

export type PricingReconciliationRead<R = never> = (
  minimumRemainingMs: number,
) => Effect.Effect<
  { readonly reconciliation: ReconciliationPassResult; readonly freshUntil: number | undefined },
  ReconciliationPassError,
  R
>

export type ObserveDecisionInput<R = never> = {
  readonly authorityGenerationHash: string
  readonly cycle: AutonomousCycle
  readonly executionModel: CycleExecutionModel
  readonly policy: Policy
  readonly reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>
  /** Refresh before pricing when the pass cache lacks quote headroom, preserving broker-risk freshness. */
  readonly reconcileForPricing?: PricingReconciliationRead<R>
  readonly strategy: ObserveStrategy
  readonly intradayMarketData?: import('../../market-data/intraday/model').IntradayMarketDataService
  /** Worst-case delay required to run and durably bind one final decision before the submission cutoff. */
  readonly decisionFinalizationHeadroomMs?: number
}

export class ObserveDecisionAwaitingSignal extends Data.TaggedError('ObserveDecisionAwaitingSignal')<{
  readonly message: string
  readonly readiness: DecisionReadiness
  readonly observedAt: string
  readonly submissionCutoffAt: string
  readonly entryAbstention?: ProtectedEntryTarget
  readonly awaitingDurableInferenceResult?: true
}> {}

export class ExecutionCloseAwaitingMarketData extends Data.TaggedError('ExecutionCloseAwaitingMarketData')<{
  readonly message: string
  readonly observedAt: string
  readonly readiness?: DecisionReadiness
  readonly cause?: unknown
  /** A verified snapshot exists, but its executable quote must be refreshed. */
  readonly quotePending?: boolean
}> {}

export class ExecutionCloseAwaitingReconciliation extends Data.TaggedError('ExecutionCloseAwaitingReconciliation')<{
  readonly observedAt: string
  readonly reconciliationId: string
  readonly status: ReconciliationStatus
  readonly unknownMutationCount: number
  readonly unknownOrderCount: number
}> {}

export const executionCloseMarketDataDiagnostics = (failure: ExecutionCloseAwaitingMarketData) => {
  const cause = failure.cause
  const snapshotFailure =
    cause instanceof OperationalError && cause.cause instanceof IntradaySnapshotFailure ? cause.cause : undefined
  return {
    reason: failure.message,
    observedAt: failure.observedAt,
    ...(cause instanceof OperationalError
      ? { component: cause.component, operation: cause.operation }
      : cause instanceof IntradayMarketDataFailure
        ? { component: 'market-data', operation: cause.operation }
        : {}),
    ...(snapshotFailure === undefined
      ? {}
      : {
          snapshotFailure: snapshotFailure.reason,
          ...(snapshotFailure.ingestionDelayDirection === undefined
            ? {}
            : { ingestionDelayDirection: snapshotFailure.ingestionDelayDirection }),
        }),
    ...(failure.readiness === undefined ? {} : { readiness: JSON.stringify(failure.readiness) }),
  }
}

export type CycleCalendarQueryFailure = Result.Result.Failure<ReturnType<typeof marketCalendarQueryFromSession>>

export type ObserveDecisionCompositionFailure = {
  readonly _tag: 'ObserveDecisionCompositionFailure'
  readonly operation:
    | 'compiled-decision-hash'
    | 'cycle-binding'
    | 'observe-authority'
    | 'execution-mandate-allocation'
    | 'reconciled-state-hash'
    | 'reference-prices'
    | 'liquidation-binding'
    | 'risk-policy-hash'
    | 'shadow-risk-inputs'
    | 'strategy-execution-eligibility'
  readonly message: string
  readonly cause?: unknown
}

export type ObserveDecisionFailure =
  | CycleCalendarQueryFailure
  | ExecutionSessionBindingFailure
  | ObserveDecisionAwaitingSignal
  | ObserveDecisionCompositionFailure
  | OperationalError
  | ShadowDecisionError
  | TargetPlannerFailure

export type ObserveDecisionReadPreparation = {
  readonly schemaVersion: 'bayn.observe-decision-read-preparation.v2'
  readonly marketCalendarQuery: MarketCalendarQuery
}

export type ObserveDecisionCommonFacts = {
  readonly calendar: { readonly value: MarketHours }
  readonly reconciliation: ReconciliationPassResult
  readonly evaluatedAt: string
}

export type ObserveDecisionFacts = ObserveDecisionCommonFacts & {
  readonly schemaVersion: 'bayn.observe-decision-facts.v2'
  readonly requestedFeatureFlags?: BaynFeatureFlags
}

export type ObserveAuthorityObservation = {
  readonly authority: AuthorityState
  readonly observedAt: string
}

export type ObservePlannerPreparation = {
  readonly plannerInput: TargetPlannerInput
  readonly prices: TargetPlannerInput['referencePrices']
}

export type ObservePlannerOverrides = {
  readonly allocationCapitalMicros?: string
  readonly targetWeights?: RuntimeStrategyDecision['targetWeights']
  readonly maximumSymbolWeight?: number
  readonly maximumGrossWeight?: number
  readonly submissionCutoffAt?: string
  readonly entrySizingControl?: ReplayEntrySizingControl
  readonly freshAnchorControl?: ReplayFreshAnchorControl
  readonly freshAnchorEvaluation?: ReplayFreshAnchorEvaluation
}

export type FreshAnchorCandidateEvaluator = {
  readonly control: ReplayFreshAnchorControl
  readonly evaluate: (input: {
    readonly accountId: string
    readonly sessionDate: IsoDate
    readonly decision: JevEntryTarget
    readonly snapshotBars: readonly IntradayBar[]
  }) => Effect.Effect<ReplayFreshAnchorEvaluation, OperationalError>
}

export type DecisionAuthorityRequirement = Authority.Observe | Authority.Execution

export type ClosePlanningState = Pick<ReconciliationPassResult, 'brokerState' | 'riskContext'>

export type CompiledObserveStrategyDecision = {
  readonly entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>
  readonly featureFlags?: BaynFeatureFlags
  readonly decision: RuntimeStrategyDecision
  readonly decisionSnapshotBars?: readonly IntradayBar[]
  readonly decisionMarketDataRows?: PersistedIntradaySnapshotRows
  readonly executionMarketDataRows?: PersistedExecutionMarketDataRows
  /** Signal date remains bound separately to the execution date. */
  readonly signalDate: TargetPlannerInput['signalDate']
  readonly priceMicros: Readonly<Record<string, string>>
  readonly bidPriceMicros?: Readonly<Record<string, string>>
  readonly askPriceMicros?: Readonly<Record<string, string>>
  readonly maximumBuyQuantityAtoms?: Readonly<Record<string, string>>
  readonly maximumSellQuantityAtoms?: Readonly<Record<string, string>>
  readonly planningTargetWeights?: RuntimeStrategyDecision['targetWeights']
  readonly tradeAnchoredDecisions?: Readonly<Record<string, TradeAnchoredEntryDecision>>
  readonly decisionMarketData?: ExecutionMarketDataBinding
  readonly executionMarketData?: ExecutionMarketDataBinding
}

export type JevDecisionServices =
  | BrokerRead
  | CandidateObservationStore
  | JevBatchStore
  | JevEvaluationStore
  | JevClient
  | EntryInferenceJournal

export const compositionFailure = (
  operation: ObserveDecisionCompositionFailure['operation'],
  message: string,
  cause?: unknown,
): ObserveDecisionCompositionFailure => ({
  _tag: 'ObserveDecisionCompositionFailure',
  operation,
  message,
  cause,
})

export const reconciliationOperationalError = (cause: ReconciliationPassError): OperationalError => {
  switch (cause._tag) {
    case 'BrokerReadError':
      return (cause.retryable ? retryableOperationalError : operationalError)({
        component: 'market-data',
        operation: 'reconciliation',
        message: 'same-pass broker reconciliation read failed',
        cause,
      })
    case 'ExecutionStoreError':
      return (isReconciliationPreparationContention(cause) ? retryableOperationalError : operationalError)({
        component: 'database',
        operation: 'reconciliation',
        message: 'same-pass reconciliation store operation failed',
        cause,
      })
    case 'ReconciliationError':
      return operationalError({
        component: 'strategy',
        operation: 'reconciliation',
        message: 'same-pass reconciliation failed',
        cause,
      })
    case 'WriterFenceError':
      return operationalError({
        component: 'database',
        operation: 'reconciliation',
        message: 'same-pass reconciliation fence operation failed',
        cause,
      })
    case 'ReconciliationPassTimeoutError':
      return new OperationalError({
        component: 'market-data',
        operation: 'reconciliation',
        message: cause.message,
        retryable: true,
        cause,
      })
  }
}

const operationalDecisionFailure = (
  component: OperationalError['component'],
): 'database' | 'market-data' | 'operational' => {
  switch (component) {
    case 'database':
      return 'database'
    case 'market-data':
      return 'market-data'
    case 'config':
    case 'http':
    case 'journal':
    case 'strategy':
      return 'operational'
  }
}

export const decisionBuildError = (cause: ObserveDecisionFailure): CycleDecisionBuildError => {
  switch (cause._tag) {
    case 'OperationalError':
      if (isIntradaySnapshotPending(cause.cause)) {
        return new CycleDecisionBuildError({
          failure: 'not-ready',
          message: cause.message,
          readiness: snapshotReadiness(cause.cause),
          cause,
        })
      }
      return new CycleDecisionBuildError({
        failure: operationalDecisionFailure(cause.component),
        message: cause.message,
        cause,
      })
    case 'CycleCalendarQueryRangeOutOfRange':
      return new CycleDecisionBuildError({
        failure: 'contract',
        message: 'cycle decision calendar query construction failed',
        cause,
      })
    case 'ExecutionSessionBindingFailure':
      return new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause })
    case 'ObserveDecisionAwaitingSignal':
      return new CycleDecisionBuildError({
        failure: 'not-ready',
        message: cause.message,
        readiness: cause.readiness,
        ...(cause.entryAbstention === undefined ? {} : { entryAbstention: cause.entryAbstention }),
        ...(cause.awaitingDurableInferenceResult === undefined
          ? {}
          : { awaitingDurableInferenceResult: cause.awaitingDurableInferenceResult }),
        cause,
      })
    case 'ObserveDecisionCompositionFailure':
    case 'ShadowDecisionError':
    case 'TargetPlannerFailure':
      return new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause })
  }
}

export const reconciliationRunnerError = (cause: ReconciliationPassError, message?: string): CycleRunnerError => {
  const operational = reconciliationOperationalError(cause)
  return new CycleRunnerError({
    operation: 'reconcile',
    failure: operationalDecisionFailure(operational.component),
    message: message ?? operational.message,
    cause: operational,
  })
}

export const hashObserveMaterial = (
  operation: Extract<
    ObserveDecisionCompositionFailure['operation'],
    'compiled-decision-hash' | 'reference-prices' | 'risk-policy-hash' | 'liquidation-binding'
  >,
  message: string,
  value: unknown,
): Result.Result<string, ObserveDecisionCompositionFailure> =>
  Result.mapError(canonicalHashV1Result(value), (cause) => compositionFailure(operation, message, cause))

export const nativeJevProtocol = (strategy: StrategyRuntime) => {
  const definition = strategy.definition
  if (definition.name !== 'jev' || definition.holdingPeriod !== 'INTRADAY')
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Native execution requires the Jev intraday strategy',
      }),
    )
  return Result.succeed(strategyTradingProtocol(strategy))
}

export const observePass = (
  recordPass: AutonomousCycleStartupInput['recordPass'],
  observation: CyclePassObservation,
): Effect.Effect<AutonomousCyclePassObservation> => {
  const retained = retainAutonomousCyclePassObservation(observation)
  return (observation.outcome === 'FAILED' ? reportCyclePassFailure(observation.error) : Effect.void).pipe(
    Effect.andThen(recordPass(retained)),
    Effect.as(retained),
  )
}
