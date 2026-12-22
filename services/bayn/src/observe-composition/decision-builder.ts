import { isIntradayAlphaTarget } from '../strategy/runtime-decision'
import { buildExecutionDecision, buildObserveShadowDecision, type DecisionConstruction } from '../decision-construction'
import { observeNativeEntry, type EntryObservation } from './entry-observation'
import {
  isMiddayAlphaTarget,
  isProtectedEntryTarget,
  protectedEntryExpiresAtMs,
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  protectedEntryShortEligibility,
  type ProtectedEntryTarget,
} from '../strategy/runtime-decision'
import { isBalancedMiddayBasket } from '../strategy/intraday-alpha/decision'
import { jevEntryPriceAllowances } from '../jev/entry-economics'
import type { TradeAnchoredEntryDecision } from '../jev/trade-anchored-entry'
import type { EquityShortEligibility } from '../execution/equity-short'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { accountTradingDate } from '../time'
import { MarketKind, instrumentMarket } from '../instruments'
import type { ProtectionCloseBasis } from '../execution/protection-close-basis'
import type { ReplayEntrySizingControl } from '../target-planner/entry-sizing-control'
import type { ReplayFreshAnchorControl, ReplayFreshAnchorEvaluation } from '../target-planner/fresh-anchor-control'
import { isP2ShadowEntry, type JevEntryTarget } from '../jev/decision'
import { continuousMarketHours, executionCloseRecoveryExpiry, type MarketHours } from '../market-hours'
import type { ReconciliationRuntime } from './model'
import { CandidateObservationStore } from './candidate-observation'
import { computeClosingArchiveTimeoutMs } from './closing-decision-source-machine'
import { executionCycleCloseSchedule } from './execution-window'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevEvaluationStore } from '../jev/evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import {
  JevExitReason,
  JevExitTargetSchema,
  jevMaximumHoldDueAt,
  jevProfitTargetLimitFloors,
  jevProfitTargetLimitCeilings,
  type JevExitTarget,
} from '../jev/exit'
import { decodeJevPortfolio, JevPurpose, type JevPortfolio } from '../jev/portfolio'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import {
  compileJevEntry,
  JevAwaitingEvidence,
  JevAwaitingFreshWindow,
  jevObservationQuery,
  jevPricingQuery,
} from '../jev/runtime'
import { operationCurrentTimeMillis, operationTimeoutOrElse } from '../operation-timeout'
import { isSnapshotExecutionMarketDataBinding } from '../shadow-decision-contract'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { Clock, Context, Data, Duration, Effect, Option, Result, Schema } from 'effect'
import type { AutonomousCycleStartupInput } from '../app'
import { BrokerRead, type MarketCalendarQuery } from '../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { type AutonomousCycle } from '../cycle/model'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { reportCyclePassFailure } from '../error-tracking'
import { makeStrategyProtocolHashResult } from '../contracts'
import { CycleDecisionBuildError, CycleRunnerError, type CyclePassObservation } from '../cycle/runner/model'
import { marketCalendarQueryFromSession } from '../cycle/runner/calendar-decisions'
import { retainAutonomousCyclePassObservation } from '../cycle/runner/pass-decisions'
import { DecisionReadinessReason, snapshotReadiness, type DecisionReadiness } from '../cycle/runner/readiness'
import {
  bindCycleExecutionSession,
  type ExecutionSessionBinding,
  type ExecutionSessionBindingFailure,
} from '../execution-session'
import { OperationalError, operationalError, retryableOperationalError } from '../errors'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { IntradaySnapshotPurpose, type IntradayBar, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { type PersistedIntradaySnapshotRows } from '../market-data/intraday/verification'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { IntradaySnapshotFailure } from '../market-data/intraday/model'
import {
  constrainExecutionTargetAllocationCapitalMicros,
  executionMandateAllocationCapitalMicros,
} from '../execution/mandate'
import { Authority, OrderType, ReconciliationStatus, type AuthorityState, type Position } from '../execution/contracts'
import type { ExitPositionSide } from '../execution/exit-pricing'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { isQuoteBoundExecutionModel, type CycleExecutionModel } from '../execution-model-contract'
import { legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { runOnce, type ReconciliationPassResult } from '../reconciler'
import { isReconciliationPreparationContention } from '../simulation-reconciliation/broker-containment'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { accountEntryProtectionReasons, BrokerMode, type Policy, type State, type EntryQuoteFreshness } from '../risk'
import { type ExecutionDecisionInput, type ShadowDecisionError, type ShadowDeltaRiskInput } from '../shadow-decision'
import {
  ExecutionMarketDataBindingSchema,
  reconciledPositionLiquidationBindingSchemaVersion,
  type ExecutionMarketDataBinding,
  type CycleDecisionDocument,
  type ObserveShadowDecisionDocument,
  type ExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { strictParseOptions } from '../schemas'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import type { AutonomousCyclePassObservation } from '../runtime-state'
import {
  planTargets,
  ExecutionReferencePricesSchema,
  intradaySnapshotReferencePricesSchemaVersion,
  quoteBoundTargetPlannerInputSchemaVersion,
  reconciledPositionReferencePricesSchemaVersion,
  type ExecutionReferencePrices,
  type IntradaySnapshotReferencePrices,
  type TargetPlannerInput,
  type TargetPlannerFailure,
  type TargetPlanResult,
} from '../target-planner/index'
import {
  isIntradayAlphaRuntime,
  strategyTradingProtocol,
  supportsConcurrentDisjointPositions,
  type StrategyRuntime,
} from '../strategy'
import type { RuntimeStrategyDecision } from '../strategy/runtime-decision'
import type { IsoDate } from '../types'
import { mutationRunnerError } from './mutation-interpreter'
import {
  adverseClosingQuotePrices,
  executionMarketDataBinding,
  loadIntradaySnapshot,
  IntradayMarketDataFailure,
} from './intraday-market-data'

import type { ObserveAutonomousCycleInput, ObserveStartupPreparation } from './model'

type ObserveStrategy = StrategyRuntime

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

const mutationPassBudget = Context.Reference<{ readonly startedAt: number; readonly deadlineAt: number } | undefined>(
  'bayn/MutationPassBudget',
  { defaultValue: () => undefined },
)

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
  readonly intradayMarketData?: import('../market-data/intraday/model').IntradayMarketDataService
  /** Worst-case delay required to run and durably bind one final decision before the submission cutoff. */
  readonly decisionFinalizationHeadroomMs?: number
}

export class ObserveDecisionAwaitingSignal extends Data.TaggedError('ObserveDecisionAwaitingSignal')<{
  readonly message: string
  readonly readiness: DecisionReadiness
  readonly observedAt: string
  readonly submissionCutoffAt: string
  readonly entryAbstention?: ProtectedEntryTarget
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

type CycleCalendarQueryFailure = Result.Result.Failure<ReturnType<typeof marketCalendarQueryFromSession>>

type ObserveDecisionCompositionFailure = {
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

type ObserveDecisionReadPreparation = {
  readonly schemaVersion: 'bayn.observe-decision-read-preparation.v2'
  readonly marketCalendarQuery: MarketCalendarQuery
}

type ObserveDecisionCommonFacts = {
  readonly calendar: { readonly value: MarketHours }
  readonly reconciliation: ReconciliationPassResult
  readonly evaluatedAt: string
}

type ObserveDecisionFacts = ObserveDecisionCommonFacts & {
  readonly schemaVersion: 'bayn.observe-decision-facts.v2'
}

type ObserveAuthorityObservation = {
  readonly authority: AuthorityState
  readonly observedAt: string
}

type ObservePlannerPreparation = {
  readonly plannerInput: TargetPlannerInput
  readonly prices: TargetPlannerInput['referencePrices']
}

type ObservePlannerOverrides = {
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

const compositionFailure = (
  operation: ObserveDecisionCompositionFailure['operation'],
  message: string,
  cause?: unknown,
): ObserveDecisionCompositionFailure => ({
  _tag: 'ObserveDecisionCompositionFailure',
  operation,
  message,
  cause,
})

const reconciliationOperationalError = (cause: ReconciliationPassError): OperationalError => {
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

const hashObserveMaterial = (
  operation: Extract<
    ObserveDecisionCompositionFailure['operation'],
    'compiled-decision-hash' | 'reference-prices' | 'risk-policy-hash' | 'liquidation-binding'
  >,
  message: string,
  value: unknown,
): Result.Result<string, ObserveDecisionCompositionFailure> =>
  Result.mapError(canonicalHashV1Result(value), (cause) => compositionFailure(operation, message, cause))

interface IntradayQuotePriceMaps {
  readonly priceMicros: Readonly<Record<string, string>>
  readonly bidPriceMicros: Readonly<Record<string, string>>
  readonly askPriceMicros: Readonly<Record<string, string>>
}

const intradayReferencePrices = (
  signalDate: TargetPlannerInput['signalDate'],
  binding: NonNullable<CompiledObserveStrategyDecision['executionMarketData']>,
  prices: IntradayQuotePriceMaps,
): Result.Result<IntradaySnapshotReferencePrices, ObserveDecisionCompositionFailure> => {
  const material = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate,
    observedAt: binding.observedAt,
    snapshotId: binding.snapshotId,
    snapshotContentHash: binding.contentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros: prices.priceMicros,
    bidPriceMicros: prices.bidPriceMicros,
    askPriceMicros: prices.askPriceMicros,
  }
  return Result.map(
    hashObserveMaterial('reference-prices', 'Intraday snapshot reference prices are not canonicalizable', material),
    (contentHash) => ({ ...material, contentHash }),
  )
}

const decodeExecutionMarketDataBinding = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingSchema,
  strictParseOptions,
)
const decodeExecutionReferencePrices = Schema.decodeUnknownResult(ExecutionReferencePricesSchema, strictParseOptions)

const reconciledPositionLiquidationBinding = (
  cycle: AutonomousCycle,
  calendar: MarketHours,
  brokerState: ReconciliationPassResult['brokerState'],
  symbols: readonly string[],
): Result.Result<ExecutionMarketDataBinding, ObserveDecisionCompositionFailure> => {
  const selectedSymbols = new Set(symbols)
  const positions = brokerState.positions
    .filter(({ symbol, quantityAtoms }) => selectedSymbols.has(symbol) && BigInt(quantityAtoms) !== 0n)
    .toSorted((left, right) => left.symbol.localeCompare(right.symbol))
    .map(({ symbol, quantityAtoms, marketPriceMicros, observedAt }) => ({
      symbol,
      quantityAtoms,
      marketPriceMicros,
      observedAt,
    }))
  const material = {
    schemaVersion: reconciledPositionLiquidationBindingSchemaVersion,
    purpose: IntradaySnapshotPurpose.Liquidation,
    source: 'alpaca-v2-positions' as const,
    sessionDate: cycle.identity.executionSessionDate,
    calendar,
    observedAt: brokerState.positionsObservedAt,
    symbols: positions.map(({ symbol }) => symbol),
    positionsObservedAt: brokerState.positionsObservedAt,
    reconciliationId: brokerState.reconciliation.reconciliationId,
    reconciliationHash: brokerState.reconciliation.contentHash,
    positions,
  }
  return Result.flatMap(
    hashObserveMaterial(
      'liquidation-binding',
      'Reconciled broker positions are not canonicalizable as liquidation evidence',
      material,
    ),
    (contentHash) =>
      Result.flatMap(
        hashObserveMaterial(
          'liquidation-binding',
          'Reconciled broker position liquidation identity is not canonicalizable',
          { ...material, contentHash },
        ),
        (snapshotId) =>
          Result.mapError(decodeExecutionMarketDataBinding({ ...material, contentHash, snapshotId }), (cause) =>
            compositionFailure(
              'liquidation-binding',
              'Reconciled broker positions cannot form a liquidation binding',
              cause,
            ),
          ),
      ),
  )
}

const reconciledPositionReferencePrices = (
  signalDate: TargetPlannerInput['signalDate'],
  binding: ExecutionMarketDataBinding,
): Result.Result<ExecutionReferencePrices, ObserveDecisionCompositionFailure> => {
  if (binding.schemaVersion !== reconciledPositionLiquidationBindingSchemaVersion) {
    return Result.fail(
      compositionFailure('reference-prices', 'Liquidation reference prices require reconciled broker positions'),
    )
  }
  const priceMicros = Object.fromEntries(
    binding.positions.map(({ symbol, quantityAtoms, marketPriceMicros }) => [
      symbol,
      quantizeInstrumentPriceMicros(
        symbol,
        BigInt(marketPriceMicros),
        BigInt(quantityAtoms) < 0n ? 'UP' : 'DOWN',
      ).toString(),
    ]),
  )
  const material = {
    schemaVersion: reconciledPositionReferencePricesSchemaVersion,
    signalDate,
    observedAt: binding.observedAt,
    snapshotId: binding.snapshotId,
    snapshotContentHash: binding.contentHash,
    priceReference: 'reconciled-broker-position-mark' as const,
    priceMicros,
    bidPriceMicros: priceMicros,
    askPriceMicros: priceMicros,
  }
  return Result.flatMap(
    hashObserveMaterial('reference-prices', 'Reconciled position reference prices are not canonicalizable', material),
    (contentHash) =>
      Result.mapError(decodeExecutionReferencePrices({ ...material, contentHash }), (cause) =>
        compositionFailure('reference-prices', 'Reconciled position reference prices are invalid', cause),
      ),
  )
}

export const prepareObserveDecisionReads = <R>(
  input: ObserveDecisionInput<R>,
): Result.Result<ObserveDecisionReadPreparation, CycleCalendarQueryFailure | ObserveDecisionCompositionFailure> => {
  return Result.map(
    marketCalendarQueryFromSession(input.cycle.identity.executionSessionDate),
    (marketCalendarQuery) => ({
      schemaVersion: 'bayn.observe-decision-read-preparation.v2' as const,
      marketCalendarQuery,
    }),
  )
}

type DecisionAuthorityRequirement = Authority.Observe | Authority.Execution

const validateEntryDecisionContext = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
): Result.Result<void, ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal> => {
  if (
    facts.reconciliation.riskContext.tradingDate !==
    (input.cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
      ? accountTradingDate(facts.evaluatedAt)
      : input.cycle.identity.executionSessionDate)
  ) {
    return Result.fail(
      compositionFailure(
        'cycle-binding',
        'same-pass reconciliation risk context is not from the execution session date',
      ),
    )
  }
  if (Date.parse(facts.evaluatedAt) >= unusedEntryExpiresAt(input.cycle)) {
    return Result.fail(
      new ObserveDecisionAwaitingSignal({
        message: 'Entry admission expired during reconciliation',
        readiness: {
          reason: DecisionReadinessReason.NoEligibleCandidate,
          message: 'The unused entry lease has expired',
        },
        observedAt: facts.evaluatedAt,
        submissionCutoffAt: input.cycle.window.submissionCutoffAt,
      }),
    )
  }
  return Result.succeed(undefined)
}

const requireEntryTurnoverCapacity = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
  requiredAuthority: DecisionAuthorityRequirement,
): Result.Result<void, ObserveDecisionAwaitingSignal> =>
  requiredAuthority === Authority.Execution &&
  input.policy.maxDailyTradedNotionalMicros !== null &&
  BigInt(facts.reconciliation.riskContext.dailyTradedNotionalMicros) >=
    BigInt(input.policy.maxDailyTradedNotionalMicros)
    ? Result.fail(
        new ObserveDecisionAwaitingSignal({
          message: 'The daily turnover budget is exhausted; new entries await fresh session capacity',
          readiness: {
            reason: DecisionReadinessReason.TurnoverBudgetExhausted,
            message: 'The daily turnover budget is exhausted; new entries await fresh session capacity',
          },
          observedAt: facts.evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
        }),
      )
    : Result.succeed(undefined)

export const readObserveDecisionFacts = <R>(
  input: ObserveDecisionInput<R>,
  preparation: ObserveDecisionReadPreparation,
  requiredAuthority: DecisionAuthorityRequirement,
): Effect.Effect<
  { readonly facts: ObserveDecisionFacts; readonly portfolio: JevPortfolio },
  OperationalError | ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal,
  BrokerRead | R
> =>
  Effect.gen(function* () {
    const checkedAt = yield* currentUtcInstant
    const admissionExpiresAt = unusedEntryExpiresAt(input.cycle)
    if (Date.parse(checkedAt) >= admissionExpiresAt) {
      yield* Effect.logInfo('Entry admission expired before broker reconciliation; skipping pre-inference reads').pipe(
        Effect.annotateLogs({
          cycleId: input.cycle.identity.cycleId,
          checkedAt,
          admissionExpiresAt: utcInstantFromEpochMillis(admissionExpiresAt),
        }),
      )
      return yield* new ObserveDecisionAwaitingSignal({
        message: 'Entry admission expired before reconciliation',
        readiness: {
          reason: DecisionReadinessReason.NoEligibleCandidate,
          message: 'The unused entry lease has expired',
        },
        observedAt: checkedAt,
        submissionCutoffAt: input.cycle.window.submissionCutoffAt,
      })
    }
    const reconciliation = yield* input.reconcile.pipe(Effect.mapError(reconciliationOperationalError))
    const evaluatedAt = yield* currentUtcInstant
    yield* Effect.fromResult(
      requireDecisionAuthority(reconciliation, input.policy, input.authorityGenerationHash, requiredAuthority),
    )
    yield* Effect.fromResult(validateEntryDecisionContext(input, { reconciliation, evaluatedAt }))
    if (reconciliation.riskContext.unknownMutationCount !== 0)
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Unresolved broker mutations prevent Jev entry',
      })
    const concurrentEntry = supportsConcurrentDisjointPositions(input.strategy)
    const stoppedSides = reconciliation.sessionStoppedSides ?? []
    const portfolio = yield* Effect.fromResult(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: reconciliation.brokerState,
        ...(concurrentEntry ? { concurrentDisjointPositions: true as const } : {}),
        ...(stoppedSides.length > 0 ? { sessionStoppedSides: stoppedSides } : {}),
      }),
    ).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'current-decision',
          message: 'Native Jev decision could not be constructed',
          cause,
        }),
      ),
    )
    if (requiredAuthority === Authority.Execution) {
      const reasons = accountEntryProtectionReasons(
        {
          accountEquityMicros: BigInt(portfolio.brokerState.account.equityMicros),
          dayStartEquityMicros: BigInt(reconciliation.riskContext.dayStartEquityMicros),
          peakEquityMicros: BigInt(reconciliation.riskContext.peakEquityMicros),
        },
        input.policy,
      )
      if (reasons.length > 0) {
        const message = `Existing account limits block new entries: ${reasons.join(', ')}`
        return yield* new ObserveDecisionAwaitingSignal({
          message,
          readiness: { reason: DecisionReadinessReason.AccountProtection, message },
          observedAt: evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
        })
      }
    }
    yield* Effect.fromResult(requireEntryTurnoverCapacity(input, { reconciliation, evaluatedAt }, requiredAuthority))
    const brokerRead = yield* BrokerRead
    const readCalendar: Effect.Effect<{ readonly value: MarketHours }, OperationalError> =
      input.cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
        ? Effect.succeed({ value: continuousMarketHours })
        : brokerRead.marketCalendar(preparation.marketCalendarQuery).pipe(
            Effect.mapError((cause) =>
              operationalError({
                component: 'market-data',
                operation: 'market-calendar',
                message: 'execution-session calendar read failed',
                cause,
              }),
            ),
          )
    const calendar = yield* readCalendar
    return {
      facts: {
        schemaVersion: 'bayn.observe-decision-facts.v2' as const,
        calendar,
        reconciliation,
        evaluatedAt: yield* currentUtcInstant,
      },
      portfolio,
    }
  })

const requireDecisionAuthority = (
  result: ReconciliationPassResult,
  policy: Policy,
  authorityGenerationHash: string,
  required: DecisionAuthorityRequirement,
): Result.Result<ObserveAuthorityObservation, ObserveDecisionCompositionFailure> => {
  const authority = result.riskContext.authority
  if (
    authority === null ||
    result.riskContext.authorityObservedAt === null ||
    authority.generationHash !== authorityGenerationHash ||
    authority.maximum !== required ||
    authority.effective !== required ||
    result.brokerState.account.accountId !== policy.accountId
  ) {
    return Result.fail(
      compositionFailure(
        'observe-authority',
        `same-pass reconciliation did not return the configured ${required} authority`,
      ),
    )
  }
  return Result.succeed({ authority, observedAt: result.riskContext.authorityObservedAt })
}

type ClosePlanningState = Pick<ReconciliationPassResult, 'brokerState' | 'riskContext'>

export const requireMutationAuthorityGeneration = (
  result: ClosePlanningState,
  policy: Policy,
  authorityGenerationHash: string,
): Result.Result<ObserveAuthorityObservation, ObserveDecisionCompositionFailure> => {
  const authority = result.riskContext.authority
  if (
    authority === null ||
    result.riskContext.authorityObservedAt === null ||
    authority.generationHash !== authorityGenerationHash ||
    authority.maximum !== Authority.Execution ||
    result.brokerState.account.accountId !== policy.accountId
  ) {
    return Result.fail(
      compositionFailure(
        'observe-authority',
        'same-pass reconciliation did not return the configured execution authority generation',
      ),
    )
  }
  return Result.succeed({ authority, observedAt: result.riskContext.authorityObservedAt })
}

const prepareExecutionSessionBinding = <R>(
  input: ObserveDecisionInput<R>,
  facts: ObserveDecisionFacts,
): Result.Result<
  ExecutionSessionBinding,
  ExecutionSessionBindingFailure | ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal
> => {
  const context = validateEntryDecisionContext(input, facts)
  if (Result.isFailure(context)) return Result.fail(context.failure)
  const stateHash = reconciledStateHash(facts.reconciliation.brokerState)
  if (Result.isFailure(stateHash)) {
    return Result.fail(
      compositionFailure(
        'reconciled-state-hash',
        'same-pass reconciled broker state is not canonicalizable',
        stateHash.failure,
      ),
    )
  }
  const common = {
    cycle: input.cycle,
    planningBrokerState: {
      observedAt: facts.reconciliation.brokerState.reconciliation.reconciledAt,
      contentHash: stateHash.success,
    },
    calendar: facts.calendar.value,
    executionModel: input.executionModel,
  }
  return bindCycleExecutionSession({
    ...common,
    executionSessionDate: input.cycle.identity.executionSessionDate,
  })
}

type CompiledObserveStrategyDecision = {
  readonly entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>
  readonly decision: RuntimeStrategyDecision
  readonly decisionSnapshotBars?: readonly IntradayBar[]
  readonly decisionMarketDataRows?: PersistedIntradaySnapshotRows
  readonly executionMarketDataRows?: PersistedIntradaySnapshotRows
  /** Signal date remains bound separately to the execution date. */
  readonly signalDate: TargetPlannerInput['signalDate']
  readonly priceMicros: Readonly<Record<string, string>>
  readonly bidPriceMicros?: Readonly<Record<string, string>>
  readonly askPriceMicros?: Readonly<Record<string, string>>
  readonly maximumBuyQuantityAtoms?: Readonly<Record<string, string>>
  readonly maximumSellQuantityAtoms?: Readonly<Record<string, string>>
  readonly planningTargetWeights?: RuntimeStrategyDecision['targetWeights']
  readonly tradeAnchoredDecisions?: Readonly<Record<string, TradeAnchoredEntryDecision>>
  readonly decisionMarketData?: import('../shadow-decision-contract').ExecutionMarketDataBinding
  readonly executionMarketData?: import('../shadow-decision-contract').ExecutionMarketDataBinding
}

const nativeJevProtocol = (strategy: StrategyRuntime) => {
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

type JevDecisionServices =
  | BrokerRead
  | CandidateObservationStore
  | JevBatchStore
  | JevEvaluationStore
  | JevClient
  | EntryInferenceJournal

const snapshotQueryReadiness = (query: IntradaySnapshotQuery) => ({
  rangeStartAt: query.rangeStartAt,
  rangeEndAt: query.rangeEndAt,
  symbols: query.symbols ?? query.universe,
})

const classifyIntradayEntrySnapshotFailure = (
  cause: OperationalError,
  observedAt: string,
  submissionCutoffAt: string,
  query: IntradaySnapshotQuery,
  cycleId: string,
) =>
  Effect.gen(function* () {
    const snapshotFailure = cause.cause
    if (!isIntradaySnapshotPending(snapshotFailure)) return cause
    const previous = yield* (yield* CandidateObservationStore).latestJevWindowEnd({
      cycleId,
      purpose: JevPurpose.Entry,
    })
    return new ObserveDecisionAwaitingSignal({
      message: snapshotFailure.message,
      readiness: {
        ...snapshotReadiness(snapshotFailure),
        snapshotQuery: {
          ...snapshotQueryReadiness(query),
          ...(Option.isSome(previous) ? { previousWindowEndAt: previous.value } : {}),
        },
      },
      observedAt,
      submissionCutoffAt,
    })
  })

const compileObserveStrategyDecision = <R>(
  input: ObserveDecisionInput<R>,
  initialFacts: ObserveDecisionFacts,
  executionSession: ExecutionSessionBinding,
  requiredAuthority: DecisionAuthorityRequirement,
  portfolio: JevPortfolio,
  observeEntry: EntryObservation,
): Effect.Effect<
  { readonly compiled: CompiledObserveStrategyDecision; readonly facts: ObserveDecisionFacts },
  OperationalError | ObserveDecisionAwaitingSignal | ObserveDecisionCompositionFailure,
  JevDecisionServices | R
> =>
  Effect.gen(function* () {
    const marketData = input.intradayMarketData
    if (marketData === undefined)
      return yield* operationalError({
        component: 'market-data',
        operation: 'current-decision',
        message: 'Jev requires the native market-data reader',
      })
    const protocol = yield* Effect.fromResult(nativeJevProtocol(input.strategy))
    const candidateQuery = yield* Effect.fromResult(
      jevObservationQuery(
        input.cycle,
        protocol,
        executionSession.calendar,
        initialFacts.evaluatedAt,
        JevPurpose.Entry,
        undefined,
        !isIntradayAlphaRuntime(input.strategy),
      ),
    )
    const query = candidateQuery
    const admissionExpiresAt = unusedEntryExpiresAt(input.cycle)
    const observationInput = {
      cycleId: input.cycle.identity.cycleId,
      authorityGenerationHash: input.authorityGenerationHash,
      protocol,
      portfolio,
    }
    const loadSnapshot = (query: IntradaySnapshotQuery) =>
      Effect.suspend(() => loadIntradaySnapshot(marketData, query)).pipe(
        Effect.catch((cause) =>
          classifyIntradayEntrySnapshotFailure(
            cause,
            initialFacts.evaluatedAt,
            input.cycle.window.submissionCutoffAt,
            query,
            input.cycle.identity.cycleId,
          ).pipe(Effect.flatMap(Effect.fail)),
        ),
      )
    const { snapshot, decision } = yield* observeEntry({
      strategy: input.strategy,
      query,
      observation: observationInput,
      calendar: executionSession.calendar,
      sessionDate: input.cycle.identity.executionSessionDate,
      observedAt: initialFacts.evaluatedAt,
      admissionExpiresAt,
      ...(marketData.hasEntryFeature === undefined ? {} : { hasEntryFeature: marketData.hasEntryFeature }),
      loadSnapshot,
    })
    const hasCoHeldPositions =
      supportsConcurrentDisjointPositions(input.strategy) &&
      portfolio.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n)
    // The observation is durable. An empty concurrent attempt can expire without settling another cycle's protection.
    if (
      decision.selectedSymbols.length === 0 &&
      (hasCoHeldPositions ||
        admissionExpiresAt - Date.parse(decision.decidedAt) > (input.decisionFinalizationHeadroomMs ?? 0))
    ) {
      const nextWindowDueMs = isIntradayAlphaRuntime(input.strategy)
        ? undefined
        : jevSignalDueAtMs(Date.parse(query.rangeEndAt) + jevSignalIntervalMs, protocol)
      // Only gate market wakes on NoEligibleCandidate when this lease cannot cover the next
      // signal window's inference interval; executionAdvanceDeadline already schedules the
      // Expiry timer at admissionExpiresAt, so no eligible signal can be missed.
      const availableAt =
        nextWindowDueMs !== undefined &&
        nextWindowDueMs + protocol.inferenceValidityMs > admissionExpiresAt &&
        admissionExpiresAt > Date.parse(decision.decidedAt)
          ? utcInstantFromEpochMillis(admissionExpiresAt)
          : undefined
      return yield* new JevAwaitingEvidence({
        message: 'Jev entry remains armed for a qualifying fresh signal',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        ...(availableAt === undefined ? {} : { availableAt }),
        entryAbstention: decision,
      })
    }
    const pricingReconciliation =
      decision.selectedSymbols.length === 0 || input.reconcileForPricing === undefined
        ? undefined
        : yield* input
            .reconcileForPricing(protocol.maximumQuoteAgeMs)
            .pipe(Effect.mapError(reconciliationOperationalError))
    const reconciliation =
      pricingReconciliation?.reconciliation ??
      (yield* input.reconcile.pipe(Effect.mapError(reconciliationOperationalError)))
    const concurrentEntry = supportsConcurrentDisjointPositions(input.strategy)
    const refreshedStoppedSides = reconciliation.sessionStoppedSides ?? []
    yield* Effect.fromResult(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: reconciliation.brokerState,
        ...(concurrentEntry ? { concurrentDisjointPositions: true as const } : {}),
        ...(refreshedStoppedSides.length > 0 ? { sessionStoppedSides: refreshedStoppedSides } : {}),
      }),
    )
    if (reconciliation.riskContext.unknownMutationCount !== 0)
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Broker mutations changed during Jev inference',
      })
    if (
      concurrentEntry &&
      decision.selectedSymbols.some((symbol) =>
        reconciliation.brokerState.positions.some(
          (position) => position.symbol === symbol && BigInt(position.quantityAtoms) !== 0n,
        ),
      )
    )
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Selected symbol position opened during Jev inference',
      })
    yield* Effect.fromResult(
      requireDecisionAuthority(reconciliation, input.policy, input.authorityGenerationHash, requiredAuthority),
    )
    if (pricingReconciliation !== undefined && pricingReconciliation.freshUntil === undefined)
      return yield* new JevAwaitingEvidence({
        message: 'Jev entry awaits reconciliation covering the execution quote lifetime',
        readiness: DecisionReadinessReason.InferenceUnavailable,
      })
    const pricingAt = yield* currentUtcInstant
    yield* Effect.fromResult(
      requireEntryTurnoverCapacity(input, { reconciliation, evaluatedAt: pricingAt }, requiredAuthority),
    )
    const sourceExpiresAt = protectedEntryExpiresAtMs(decision)
    const brokerHeadroomExhaustedAt = (at: number) =>
      pricingReconciliation?.freshUntil !== undefined &&
      at + protocol.maximumQuoteAgeMs >= pricingReconciliation.freshUntil
    if (
      Date.parse(pricingAt) >= Math.min(sourceExpiresAt, admissionExpiresAt) ||
      brokerHeadroomExhaustedAt(Date.parse(pricingAt))
    )
      return yield* new JevAwaitingEvidence({
        message: 'Jev evidence or entry admission expired before fresh reconciliation and pricing completed',
        readiness:
          Date.parse(pricingAt) >= sourceExpiresAt &&
          Date.parse(pricingAt) < admissionExpiresAt &&
          !brokerHeadroomExhaustedAt(Date.parse(pricingAt))
            ? DecisionReadinessReason.InferenceExpired
            : DecisionReadinessReason.InferenceUnavailable,
      })
    const pricingQuery =
      decision.selectedSymbols.length === 0
        ? undefined
        : yield* Effect.fromResult(
            jevPricingQuery(input.cycle, protocol, executionSession.calendar, pricingAt, decision.selectedSymbols),
          )
    const pricingSnapshot =
      pricingQuery === undefined
        ? snapshot
        : yield* loadIntradaySnapshot(marketData, pricingQuery).pipe(
            Effect.catch((cause) =>
              classifyIntradayEntrySnapshotFailure(
                cause,
                pricingAt,
                input.cycle.window.submissionCutoffAt,
                pricingQuery,
                input.cycle.identity.cycleId,
              ).pipe(Effect.flatMap(Effect.fail)),
            ),
          )
    const evaluatedAt = yield* currentUtcInstant
    if (Date.parse(evaluatedAt) >= Math.min(sourceExpiresAt, admissionExpiresAt))
      return yield* new JevAwaitingEvidence({
        message: 'Jev evidence or entry admission expired before fresh reconciliation and pricing completed',
        readiness:
          Date.parse(evaluatedAt) >= sourceExpiresAt &&
          Date.parse(evaluatedAt) < admissionExpiresAt &&
          !brokerHeadroomExhaustedAt(Date.parse(evaluatedAt))
            ? DecisionReadinessReason.InferenceExpired
            : DecisionReadinessReason.InferenceUnavailable,
      })
    const compiled = yield* Effect.fromResult(compileJevEntry(decision, snapshot, pricingSnapshot))
    return {
      compiled: {
        ...compiled,
        decisionSnapshotBars: snapshot.bars,
        signalDate: input.cycle.identity.executionSessionDate,
      },
      facts: { ...initialFacts, reconciliation, evaluatedAt },
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof JevAwaitingFreshWindow
        ? new ObserveDecisionAwaitingSignal({
            message: cause.message,
            observedAt: initialFacts.evaluatedAt,
            submissionCutoffAt: input.cycle.window.submissionCutoffAt,
            readiness: {
              reason: DecisionReadinessReason.SignalWindowObserved,
              message: cause.message,
              availableAt: cause.availableAt,
            },
          })
        : cause instanceof JevAwaitingEvidence
          ? new ObserveDecisionAwaitingSignal({
              message: cause.message,
              ...(cause.entryAbstention === undefined ? {} : { entryAbstention: cause.entryAbstention }),
              observedAt: initialFacts.evaluatedAt,
              submissionCutoffAt: input.cycle.window.submissionCutoffAt,
              readiness: {
                reason: cause.readiness,
                message: cause.message,
                ...(cause.availableAt === undefined ? {} : { availableAt: cause.availableAt }),
              },
            })
          : cause instanceof OperationalError ||
              cause instanceof ObserveDecisionAwaitingSignal ||
              cause._tag === 'ObserveDecisionCompositionFailure'
            ? cause
            : operationalError({
                component: 'strategy',
                operation: 'current-decision',
                message: 'Native Jev decision could not be constructed',
                cause,
              }),
    ),
  )

export const prepareObservePlanner = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
  compiled: CompiledObserveStrategyDecision,
  overrides: ObservePlannerOverrides = {},
): Result.Result<ObservePlannerPreparation, ObserveDecisionCompositionFailure> =>
  Result.flatMap(
    hashObserveMaterial('risk-policy-hash', 'OBSERVE risk policy is not canonicalizable', input.policy),
    (policyHash) =>
      Result.flatMap(
        hashObserveMaterial(
          'compiled-decision-hash',
          'current strategy decision is not canonicalizable',
          compiled.decision,
        ),
        (decisionHash): Result.Result<ObservePlannerPreparation, ObserveDecisionCompositionFailure> => {
          if (!isQuoteBoundExecutionModel(input.executionModel)) {
            return Result.fail(compositionFailure('cycle-binding', 'intraday runtime requires quote-bound execution'))
          }
          if (
            compiled.executionMarketData === undefined ||
            compiled.bidPriceMicros === undefined ||
            compiled.askPriceMicros === undefined ||
            compiled.maximumBuyQuantityAtoms === undefined ||
            compiled.maximumSellQuantityAtoms === undefined ||
            overrides.allocationCapitalMicros === undefined
          ) {
            return Result.fail(
              compositionFailure(
                'cycle-binding',
                'quote-bound intraday planning requires exact market-data and allocation bindings',
              ),
            )
          }
          const commonPlannerInput = {
            strategyName: input.cycle.identity.strategyName,
            cycleId: input.cycle.identity.cycleId,
            decisionHash,
            policyHash,
            accountId: input.cycle.identity.accountId,
            signalDate: compiled.signalDate,
            targetWeights: overrides.targetWeights ?? compiled.planningTargetWeights ?? compiled.decision.targetWeights,
            brokerState: facts.reconciliation.brokerState,
            precision: input.executionModel.precision,
            maximumInputAgeMs: Math.min(input.policy.maxBrokerStateAgeMs, input.policy.maxMarketDataAgeMs),
            submissionCutoffAt: overrides.submissionCutoffAt ?? input.cycle.window.submissionCutoffAt,
            observedAt: facts.evaluatedAt,
          }
          const boundPrices = intradayReferencePrices(compiled.signalDate, compiled.executionMarketData, {
            priceMicros: compiled.priceMicros,
            bidPriceMicros: compiled.bidPriceMicros,
            askPriceMicros: compiled.askPriceMicros,
          })
          if (Result.isFailure(boundPrices)) return Result.fail(boundPrices.failure)
          const hasCoHeldPositions =
            supportsConcurrentDisjointPositions(input.strategy) &&
            facts.reconciliation.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n)
          const plannerInput: TargetPlannerInput = {
            schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
            ...commonPlannerInput,
            ...(compiled.decision.schemaVersion === 'bayn.jev-entry-target.v7' && isP2ShadowEntry(compiled.decision)
              ? { entryRestriction: 'P2_SHADOW_ONLY' as const }
              : {}),
            ...(overrides.maximumSymbolWeight === undefined
              ? {}
              : { maximumSymbolWeight: overrides.maximumSymbolWeight }),
            ...(overrides.maximumGrossWeight === undefined ? {} : { maximumGrossWeight: overrides.maximumGrossWeight }),
            referencePrices: boundPrices.success,
            precision: {
              quantityIncrementAtoms: input.executionModel.precision.quantityIncrementAtoms,
              priceIncrementMicros: input.executionModel.precision.priceIncrementMicros,
              minimumBuyNotionalMicros: input.executionModel.precision.minimumBuyNotionalMicros,
            },
            allocationCapitalMicros: overrides.allocationCapitalMicros,
            ...(overrides.entrySizingControl === undefined ? {} : { entrySizingControl: overrides.entrySizingControl }),
            ...(overrides.freshAnchorControl === undefined ? {} : { freshAnchorControl: overrides.freshAnchorControl }),
            ...(overrides.freshAnchorEvaluation === undefined
              ? {}
              : { freshAnchorEvaluation: overrides.freshAnchorEvaluation }),
            executionTerms: {
              ...(hasCoHeldPositions ? { executionPurpose: 'disjoint-entry' as const } : {}),
              orderType: OrderType.Limit,
              timeInForce: cashSpotLimitTimeInForce(
                input.cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
                  ? MarketKind.Crypto
                  : MarketKind.Equity,
              ),
              priceReference: 'verified-adverse-quote-boundary' as const,
              snapshotId: compiled.executionMarketData.snapshotId,
              snapshotContentHash: compiled.executionMarketData.contentHash,
              maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
              maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
              ...(Object.keys(protectedEntryShortEligibility(compiled.decision)).length === 0
                ? {}
                : { equityShortEntries: protectedEntryShortEligibility(compiled.decision) }),
            },
          }
          return Result.succeed({
            prices: boundPrices.success,
            plannerInput,
          })
        },
      ),
  )

const executionRiskContext = (
  reconciliation: ClosePlanningState,
  authorityObservation: ObserveAuthorityObservation,
): ExecutionDecisionInput['riskContext'] => ({
  authority: authorityObservation.authority,
  authorityObservedAt: authorityObservation.observedAt,
  unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
  dailyTradedNotionalMicros: reconciliation.riskContext.dailyTradedNotionalMicros,
  dayStartEquityMicros: reconciliation.riskContext.dayStartEquityMicros,
  peakEquityMicros: reconciliation.riskContext.peakEquityMicros,
})

type RiskInputPreparation = {
  readonly equityShortEntries?: Readonly<Record<string, EquityShortEligibility>>
  readonly limitSlippageBps: number
  readonly maximumBuyPriceMicros?: Readonly<Record<string, bigint>>
  readonly minimumSellPriceMicros?: Readonly<Record<string, bigint>>
  readonly entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>
  readonly executionModel: CycleExecutionModel
  readonly reconciliation: ClosePlanningState
  readonly authorityObservation: ObserveAuthorityObservation
  readonly executionSession: ExecutionSessionBinding
  readonly targetPlan: TargetPlanResult
  readonly snapshotContentHash: string
  readonly executionMarketData?: Pick<
    import('../shadow-decision-contract').ExecutionMarketDataBinding,
    'contentHash' | 'observedAt'
  >
  readonly evaluatedAt: string
  readonly closeOnlyExpiresAt?: string
  readonly protectionClose?: ProtectionCloseBasis
}

const reduceRiskInputs = (
  input: RiskInputPreparation,
): Result.Result<readonly ShadowDeltaRiskInput[], ObserveDecisionCompositionFailure> =>
  Result.mapError(
    Result.all(
      input.targetPlan.intentTargets.map((target) => {
        const entryQuote = input.closeOnlyExpiresAt === undefined ? input.entryQuotes?.[target.symbol] : undefined
        if (input.closeOnlyExpiresAt === undefined && entryQuote === undefined) {
          return Result.fail(
            compositionFailure(
              'shadow-risk-inputs',
              `entry target ${target.symbol} has no bound pricing quote event time`,
            ),
          )
        }
        const referencePriceMicros = input.targetPlan.targets.find(
          (planned) => planned.symbol === target.symbol,
        )?.referencePriceMicros
        if (referencePriceMicros === undefined) {
          return Result.fail(
            compositionFailure(
              'shadow-risk-inputs',
              `target ${target.symbol} has no bound signal-session reference price`,
            ),
          )
        }
        const referencePrice = BigInt(referencePriceMicros)
        const minimumSellPriceMicros = input.minimumSellPriceMicros?.[target.symbol]
        const maximumBuyPriceMicros = input.maximumBuyPriceMicros?.[target.symbol]
        return Result.map(
          deriveExecutionIntentPricing({
            symbol: target.symbol,
            side: target.side,
            orderType: target.orderType,
            timeInForce: target.timeInForce,
            quantityAtoms: BigInt(target.quantityAtoms),
            referencePriceMicros: referencePrice,
            limitSlippageBps: BigInt(input.limitSlippageBps),
            ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
            ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
          }),
          (pricing): ShadowDeltaRiskInput => {
            const state: State = {
              schemaVersion: legacyRiskStateSchemaVersion,
              brokerMode: BrokerMode.Execution,
              account: input.reconciliation.brokerState.account,
              positions: input.reconciliation.brokerState.positions,
              positionsObservedAt: input.reconciliation.brokerState.positionsObservedAt,
              orders: input.reconciliation.brokerState.orders,
              ordersObservedAt: input.reconciliation.brokerState.ordersObservedAt,
              reconciliation: input.reconciliation.brokerState.reconciliation,
              authority: input.authorityObservation.authority,
              authorityObservedAt: input.authorityObservation.observedAt,
              unknownMutationCount: input.reconciliation.riskContext.unknownMutationCount,
              dailyTradedNotionalMicros: input.reconciliation.riskContext.dailyTradedNotionalMicros,
              dayStartEquityMicros: input.reconciliation.riskContext.dayStartEquityMicros,
              peakEquityMicros: input.reconciliation.riskContext.peakEquityMicros,
              accountingHash: input.reconciliation.brokerState.accountingHash,
              marketDataSymbol: target.symbol,
              marketDataHash: input.executionMarketData?.contentHash ?? input.snapshotContentHash,
              ...(input.executionMarketData === undefined
                ? {}
                : { executionMarketDataHash: input.executionMarketData.contentHash }),
              referencePriceMicros: referencePrice.toString(),
              expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
              marketDataObservedAt: input.executionMarketData?.observedAt ?? input.evaluatedAt,
              ...(entryQuote === undefined ? {} : { entryQuote }),
              ...(input.equityShortEntries?.[target.symbol] === undefined
                ? {}
                : { equityShortEligibility: input.equityShortEntries[target.symbol] }),
              executionSession: input.executionSession,
              reservedBuyingPowerMicros: '0',
              evaluatedAt: input.evaluatedAt,
              ...(input.protectionClose === undefined ? {} : { protectionClose: input.protectionClose }),
              ...(input.closeOnlyExpiresAt === undefined
                ? {}
                : { closeOnly: true as const, closeOnlyExpiresAt: input.closeOnlyExpiresAt }),
            }
            return {
              symbol: target.symbol,
              notionalLimitMicros: pricing.notionalLimitMicros.toString(),
              limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
              state,
            }
          },
        )
      }),
    ),
    (cause) => compositionFailure('shadow-risk-inputs', 'shadow risk input construction failed', cause),
  )

const reduceObserveRiskInputs = <R>(
  input: ObserveDecisionInput<R>,
  entryLimitSlippageBps: number,
  facts: ObserveDecisionFacts,
  authorityObservation: ObserveAuthorityObservation,
  executionSession: ExecutionSessionBinding,
  targetPlan: TargetPlanResult,
  snapshotContentHash: string,
  executionMarketData?: Pick<
    import('../shadow-decision-contract').ExecutionMarketDataBinding,
    'contentHash' | 'observedAt'
  >,
  closeOnlyExpiresAt?: string,
  entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>,
  maximumBuyPriceMicros?: Readonly<Record<string, bigint>>,
  minimumSellPriceMicros?: Readonly<Record<string, bigint>>,
  equityShortEntries?: Readonly<Record<string, EquityShortEligibility>>,
): Result.Result<readonly ShadowDeltaRiskInput[], ObserveDecisionCompositionFailure> =>
  reduceRiskInputs({
    limitSlippageBps: entryLimitSlippageBps,
    ...(entryQuotes === undefined ? {} : { entryQuotes }),
    ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
    ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
    ...(equityShortEntries === undefined ? {} : { equityShortEntries }),
    executionModel: input.executionModel,
    reconciliation: facts.reconciliation,
    authorityObservation,
    executionSession,
    targetPlan,
    snapshotContentHash,
    ...(executionMarketData === undefined ? {} : { executionMarketData }),
    evaluatedAt: facts.evaluatedAt,
    ...(closeOnlyExpiresAt === undefined ? {} : { closeOnlyExpiresAt }),
  })

export const buildObserveCycleDecision = <R>(
  input: ObserveDecisionInput<R>,
): Effect.Effect<
  ObserveShadowDecisionDocument,
  ObserveDecisionFailure,
  BrokerRead | DecisionConstruction | JevDecisionServices | R
> =>
  buildStrategyCycleDecision(input, {
    authorityRequirement: Authority.Observe,
    documentMode: Authority.Observe,
    observeEntry: observeNativeEntry,
  })

type PlanningRequirements =
  | { readonly authorityRequirement: Authority.Observe; readonly documentMode: Authority.Observe }
  | {
      readonly authorityRequirement: Authority.Execution
      readonly documentMode: Authority.Execution
      readonly entrySizingControl?: ReplayEntrySizingControl
      readonly freshAnchorCandidate?: FreshAnchorCandidateEvaluator
    }

type CycleDecisionRequirements = PlanningRequirements & { readonly observeEntry: EntryObservation }

export function buildStrategyCycleDecision<R>(
  input: ObserveDecisionInput<R>,
  requirements: {
    readonly observeEntry: EntryObservation
    readonly authorityRequirement: Authority.Observe
    readonly documentMode: Authority.Observe
  },
): Effect.Effect<
  ObserveShadowDecisionDocument,
  ObserveDecisionFailure,
  BrokerRead | DecisionConstruction | JevDecisionServices | R
>
export function buildStrategyCycleDecision<R>(
  input: ObserveDecisionInput<R>,
  requirements: {
    readonly observeEntry: EntryObservation
    readonly authorityRequirement: Authority.Execution
    readonly documentMode: Authority.Execution
    readonly entrySizingControl?: ReplayEntrySizingControl
    readonly freshAnchorCandidate?: FreshAnchorCandidateEvaluator
  },
): Effect.Effect<
  ExecutionDecisionDocument,
  ObserveDecisionFailure,
  BrokerRead | DecisionConstruction | JevDecisionServices | R
>
export function buildStrategyCycleDecision<R>(
  input: ObserveDecisionInput<R>,
  requirements: CycleDecisionRequirements,
): Effect.Effect<
  CycleDecisionDocument,
  ObserveDecisionFailure,
  BrokerRead | DecisionConstruction | JevDecisionServices | R
> {
  return Effect.gen(function* () {
    const readPreparation = yield* Effect.fromResult(prepareObserveDecisionReads(input))
    const { facts: initialFacts, portfolio } = yield* readObserveDecisionFacts(
      input,
      readPreparation,
      requirements.authorityRequirement,
    )
    const initialSession = yield* Effect.fromResult(prepareExecutionSessionBinding(input, initialFacts))
    const { compiled, facts } = yield* compileObserveStrategyDecision(
      input,
      initialFacts,
      initialSession,
      requirements.authorityRequirement,
      portfolio,
      requirements.observeEntry,
    )
    return yield* buildCompiledCycleDecision(input, requirements, compiled, facts)
  })
}

export function buildCompiledCycleDecision<R>(
  input: ObserveDecisionInput<R>,
  requirements: PlanningRequirements,
  compiled: CompiledObserveStrategyDecision,
  facts: ObserveDecisionFacts,
): Effect.Effect<CycleDecisionDocument, ObserveDecisionFailure, DecisionConstruction> {
  return Effect.gen(function* () {
    const executionAuthority = yield* Effect.fromResult(
      requireDecisionAuthority(
        facts.reconciliation,
        input.policy,
        input.authorityGenerationHash,
        requirements.authorityRequirement,
      ),
    )
    const executionSession = yield* Effect.fromResult(prepareExecutionSessionBinding(input, facts))
    const planningTargetWeights = compiled.planningTargetWeights ?? compiled.decision.targetWeights
    // Capital and turnover caps bound absolute notionals. Direction and short eligibility remain
    // bound to the signed native target in the planner and independent final broker checks.
    const allocationTargetWeights = Object.fromEntries(
      Object.entries(planningTargetWeights).map(([symbol, weight]) => [symbol, Math.abs(weight)]),
    )
    const allowedSymbols = new Set(input.policy.allowedSymbols)
    const hasExternalPosition = facts.reconciliation.brokerState.positions.some(
      ({ symbol, quantityAtoms }) => BigInt(quantityAtoms) !== 0n && !allowedSymbols.has(symbol),
    )
    let allocationCapitalMicros: bigint | undefined
    if (requirements.authorityRequirement === Authority.Execution) {
      const disjointEntry = supportsConcurrentDisjointPositions(input.strategy)
      allocationCapitalMicros = hasExternalPosition
        ? 0n
        : yield* Effect.fromResult(
            Result.flatMap(
              executionMandateAllocationCapitalMicros({
                accountEquityMicros: BigInt(facts.reconciliation.brokerState.account.equityMicros),
                dailyTradedNotionalMicros: BigInt(facts.reconciliation.riskContext.dailyTradedNotionalMicros),
                maxGrossExposureMicros: BigInt(input.policy.maxGrossExposureMicros),
                maxNetExposureMicros: BigInt(input.policy.maxNetExposureMicros),
                maxDailyTradedNotionalMicros:
                  input.policy.maxDailyTradedNotionalMicros === null
                    ? null
                    : BigInt(input.policy.maxDailyTradedNotionalMicros),
                maxAdverseSlippageBps: BigInt(input.policy.maxAdverseSlippageBps),
                targetWeights: allocationTargetWeights,
                ...(disjointEntry
                  ? {
                      disjointEntry: true,
                      signedTargetWeights: planningTargetWeights,
                      openOrders: facts.reconciliation.brokerState.orders,
                    }
                  : {}),
                positions: facts.reconciliation.brokerState.positions,
                referencePriceMicros: compiled.priceMicros,
              }),
              (capitalMicros) =>
                isQuoteBoundExecutionModel(input.executionModel)
                  ? constrainExecutionTargetAllocationCapitalMicros({
                      allocationCapitalMicros: capitalMicros,
                      maxOrderNotionalMicros: BigInt(input.policy.maxOrderNotionalMicros),
                      maxSymbolExposureMicros: BigInt(input.policy.maxSymbolExposureMicros),
                      maxAdverseSlippageBps: BigInt(input.policy.maxAdverseSlippageBps),
                      targetWeights: allocationTargetWeights,
                    })
                  : Result.succeed(capitalMicros),
            ),
          ).pipe(
            Effect.mapError((cause) =>
              compositionFailure(
                'execution-mandate-allocation',
                'execution entry cannot fit its complete sell-plus-buy plan inside the remaining turnover budget',
                cause,
              ),
            ),
          )
    } else if (isQuoteBoundExecutionModel(input.executionModel)) {
      allocationCapitalMicros = BigInt(facts.reconciliation.brokerState.account.equityMicros)
    }
    let freshAnchorControl: ReplayFreshAnchorControl | undefined
    let freshAnchorEvaluation: ReplayFreshAnchorEvaluation | undefined
    if (requirements.authorityRequirement === Authority.Execution && requirements.freshAnchorCandidate !== undefined) {
      if (requirements.entrySizingControl !== undefined) {
        return yield* Effect.fail(
          compositionFailure(
            'cycle-binding',
            'Replay fresh-anchor candidate cannot be combined with replay entry sizing control',
          ),
        )
      }
      if (!input.cycle.identity.accountId.startsWith('replay-')) {
        return yield* Effect.fail(
          compositionFailure(
            'cycle-binding',
            'Replay fresh-anchor candidate applies only to synthetic replay accounts',
          ),
        )
      }
      if (compiled.decision.schemaVersion !== 'bayn.jev-entry-target.v7') {
        return yield* Effect.fail(
          compositionFailure('cycle-binding', 'Replay fresh-anchor candidate requires a native Jev entry decision'),
        )
      }
      freshAnchorControl = requirements.freshAnchorCandidate.control
      if (compiled.decision.selectedSymbols.length > 0) {
        if (compiled.decisionSnapshotBars === undefined) {
          return yield* Effect.fail(
            compositionFailure(
              'cycle-binding',
              'Replay fresh-anchor candidate requires snapshot bars from the compiled Jev entry observation',
            ),
          )
        }
        freshAnchorEvaluation = yield* requirements.freshAnchorCandidate.evaluate({
          accountId: input.cycle.identity.accountId,
          sessionDate: input.cycle.identity.executionSessionDate,
          decision: compiled.decision,
          snapshotBars: compiled.decisionSnapshotBars,
        })
      }
    }
    const weightValues = Object.values(planningTargetWeights)
    const maxAbsPlanningWeight = weightValues.reduce((max, weight) => Math.max(max, Math.abs(weight)), 0)
    const grossPlanningWeight = weightValues.reduce((sum, weight) => sum + Math.abs(weight), 0)
    const leveragedBounds =
      (maxAbsPlanningWeight > 1 || grossPlanningWeight > 1 + 1e-12) &&
      input.strategy.definition.name === 'jev' &&
      input.strategy.definition.holdingPeriod === 'INTRADAY'
        ? (() => {
            const protocol = strategyTradingProtocol(input.strategy)
            return {
              ...(protocol.maximumSymbolWeight > 1 ? { maximumSymbolWeight: protocol.maximumSymbolWeight } : {}),
              ...(protocol.maximumGrossWeight > 1 ? { maximumGrossWeight: protocol.maximumGrossWeight } : {}),
            }
          })()
        : {}
    const plannerPreparation = yield* Effect.fromResult(
      prepareObservePlanner(input, facts, compiled, {
        targetWeights: planningTargetWeights,
        ...leveragedBounds,
        ...(allocationCapitalMicros === undefined
          ? {}
          : { allocationCapitalMicros: allocationCapitalMicros.toString() }),
        ...(requirements.authorityRequirement === Authority.Execution && requirements.entrySizingControl !== undefined
          ? { entrySizingControl: requirements.entrySizingControl }
          : {}),
        ...(freshAnchorControl === undefined ? {} : { freshAnchorControl }),
        ...(freshAnchorEvaluation === undefined ? {} : { freshAnchorEvaluation }),
      }),
    )
    const targetPlan = yield* Effect.fromResult(planTargets(plannerPreparation.plannerInput))
    const snapshotContentHash = compiled.executionMarketData?.contentHash
    if (snapshotContentHash === undefined) {
      return yield* Effect.fail(
        compositionFailure('cycle-binding', 'decision has no immutable market-data snapshot binding'),
      )
    }
    const entryDecision = compiled.decision
    if (isMiddayAlphaTarget(entryDecision) && !isBalancedMiddayBasket(targetPlan, entryDecision.selectedSymbols)) {
      const message = 'Executable midday basket exceeds whole-share notional imbalance'
      return yield* new ObserveDecisionAwaitingSignal({
        message,
        observedAt: facts.evaluatedAt,
        submissionCutoffAt: input.cycle.window.submissionCutoffAt,
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate, message },
      })
    }
    const allTradeAnchored =
      isProtectedEntryTarget(entryDecision) &&
      entryDecision.selectedSymbols.length > 0 &&
      entryDecision.selectedSymbols.every((symbol) => compiled.tradeAnchoredDecisions?.[symbol] !== undefined)
    const entryLimitSlippageBps =
      requirements.documentMode === Authority.Execution
        ? isIntradayAlphaTarget(entryDecision)
          ? Math.min(input.policy.maxAdverseSlippageBps, entryDecision.policy.entryLimitSlippageBps)
          : allTradeAnchored
            ? 0
            : isProtectedEntryTarget(entryDecision)
              ? Math.min(
                  input.policy.maxAdverseSlippageBps,
                  ...entryDecision.selectedSymbols.map(
                    (symbol) =>
                      jevEntryPriceAllowances(entryDecision.evidence.observation.protocol, symbol).limitSlippageBps,
                  ),
                )
              : input.policy.maxAdverseSlippageBps
        : 0
    const riskInputs = yield* Effect.fromResult(
      reduceObserveRiskInputs(
        input,
        entryLimitSlippageBps,
        facts,
        executionAuthority,
        executionSession,
        targetPlan,
        snapshotContentHash,
        compiled.executionMarketData,
        undefined,
        compiled.entryQuotes,
        protectedEntryBuyPriceCeilings(entryDecision),
        protectedEntrySellPriceFloors(entryDecision),
        protectedEntryShortEligibility(entryDecision),
      ),
    )
    const decisionMarketData = compiled.decisionMarketData ?? compiled.executionMarketData
    const decisionSnapshot =
      decisionMarketData === undefined
        ? undefined
        : {
            snapshotId: decisionMarketData.snapshotId,
            contentHash: decisionMarketData.contentHash,
            finalizedAt: decisionMarketData.observedAt,
          }
    if (decisionSnapshot === undefined) {
      return yield* Effect.fail(
        compositionFailure('cycle-binding', 'decision has no immutable market-data snapshot binding'),
      )
    }
    const decisionInput = {
      cycle: input.cycle,
      snapshot: {
        snapshotId: decisionSnapshot.snapshotId,
        contentHash: decisionSnapshot.contentHash,
        finalizedAt: decisionSnapshot.finalizedAt,
      },
      compiledDecision: compiled.decision,
      ...(compiled.executionMarketDataRows === undefined
        ? {}
        : { executionMarketDataRows: compiled.executionMarketDataRows }),
      ...(compiled.decisionMarketDataRows === undefined
        ? {}
        : { decisionMarketDataRows: compiled.decisionMarketDataRows }),
      ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
      ...(compiled.executionMarketData === undefined ? {} : { executionMarketData: compiled.executionMarketData }),
      plannerInput: plannerPreparation.plannerInput,
      targetPlan,
      policy: input.policy,
      riskInputs,
    }
    return requirements.documentMode === Authority.Observe
      ? yield* buildObserveShadowDecision(decisionInput)
      : yield* buildExecutionDecision({
          ...decisionInput,
          riskContext: executionRiskContext(facts.reconciliation, executionAuthority),
          entryLimitSlippageBps,
          authorityGenerationHash: input.authorityGenerationHash,
          executionSession,
        })
  })
}

export const buildMutationShadowCycleDecision = <R>(
  input: ObserveDecisionInput<R>,
): Effect.Effect<
  ExecutionDecisionDocument,
  ObserveDecisionFailure,
  BrokerRead | DecisionConstruction | JevDecisionServices | R
> =>
  buildStrategyCycleDecision(input, {
    authorityRequirement: Authority.Execution,
    documentMode: Authority.Execution,
    observeEntry: observeNativeEntry,
  })

export const makeClosingDecisionPlan = (
  identity: {
    readonly strategyName: string
    readonly executionSessionDate: IsoDate
  },
  symbols: readonly string[],
): Result.Result<RuntimeStrategyDecision, ObserveDecisionCompositionFailure> => {
  const orderedSymbols = [...new Set(symbols)].sort()
  if (identity.strategyName !== 'jev') {
    return Result.fail(
      compositionFailure('cycle-binding', 'only the active intraday strategy can build close decisions'),
    )
  }
  return Result.succeed({
    schemaVersion: 'bayn.execution-flat-target.v1',
    strategyName: identity.strategyName,
    sessionDate: identity.executionSessionDate,
    targetWeights: Object.fromEntries(orderedSymbols.map((symbol) => [symbol, 0])),
    symbols: orderedSymbols,
    reason: 'mandate-close',
  })
}

const recoverExecutionSession = (
  executionModel: CycleExecutionModel,
  cycle: AutonomousCycle,
  entryDocument: ExecutionDecisionDocument,
): Result.Result<ExecutionSessionBinding, ObserveDecisionCompositionFailure> => {
  const bindRecoveredSession = (input: Parameters<typeof bindCycleExecutionSession>[0]) =>
    Result.mapError(bindCycleExecutionSession(input), (cause) =>
      compositionFailure('cycle-binding', 'execution-session binding does not match its cycle', cause),
    )
  const persistedSession = entryDocument.executionSession
  if (persistedSession === undefined || persistedSession.schemaVersion !== 'bayn.execution-session-binding.v3') {
    return Result.fail(
      compositionFailure('cycle-binding', 'intraday close requires its persisted v3 execution-session binding'),
    )
  }
  return bindRecoveredSession({
    cycle,
    executionSessionDate: persistedSession.executionSession.date,
    planningBrokerState: persistedSession.planningBrokerState,
    calendar: persistedSession.calendar,
    executionModel,
  })
}

export type ClosingSymbolPass = {
  readonly kind: 'broker-position' | 'quote-bound'
  readonly symbols: readonly string[]
}

export const selectClosingSymbolPass = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms'>[],
  universe: readonly string[],
  ownedSymbols?: readonly string[],
): ClosingSymbolPass => {
  const activePositions = positions
    .filter(({ quantityAtoms }) => BigInt(quantityAtoms) !== 0n)
    .toSorted((left, right) => left.symbol.localeCompare(right.symbol))

  const allowedSymbols = new Set(universe)
  const externalSymbols = activePositions
    .filter(({ symbol }) => !allowedSymbols.has(symbol))
    .map(({ symbol }) => symbol)
  const ownedSet = ownedSymbols === undefined ? undefined : new Set(ownedSymbols)
  const scopedPositions =
    ownedSet === undefined ? activePositions : activePositions.filter(({ symbol }) => ownedSet.has(symbol))
  const symbols = externalSymbols.length > 0 ? externalSymbols : scopedPositions.map(({ symbol }) => symbol)
  const first = symbols[0]
  return {
    kind: externalSymbols.length > 0 ? 'broker-position' : 'quote-bound',
    symbols:
      first === undefined ? [] : symbols.filter((symbol) => instrumentMarket(symbol) === instrumentMarket(first)),
  }
}

export interface BuildClosingExecutionCycleDecisionInput<R = ReconciliationRuntime> {
  readonly input: ObserveAutonomousCycleInput
  readonly preparation: ObserveStartupPreparation
  readonly policy: Policy
  readonly cycle: AutonomousCycle
  readonly entryDocument: ExecutionDecisionDocument
  readonly reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>
  readonly initialReconciliation?: ReconciliationPassResult
  readonly closeExpiresAt: string
  readonly replanGenerationHash?: string
  readonly exitTarget?: JevExitTarget
}

type ClosePlanningEvidence =
  | { readonly _tag: 'Reconciled'; readonly reconciliation: ReconciliationPassResult }
  | {
      readonly _tag: 'ProtectionRelease'
      readonly reconciliation: ClosePlanningState
      readonly protectionClose: ProtectionCloseBasis
    }
type ClosePlanningRequest = Omit<BuildClosingExecutionCycleDecisionInput, 'reconcile' | 'initialReconciliation'>

const buildClosingExecutionCycleDecisionWithSource = <R, Evidence extends ClosePlanningEvidence>(
  request: ClosePlanningRequest,
  source: 'archive' | 'reconciled-position',
  read: Effect.Effect<Evidence, ReconciliationPassError, R>,
): Effect.Effect<
  { readonly document: ExecutionDecisionDocument; readonly reconciliation: Evidence['reconciliation'] },
  CycleRunnerError | ExecutionCloseAwaitingMarketData | ExecutionCloseAwaitingReconciliation,
  R | DecisionConstruction
> => {
  const { input, preparation, policy, cycle, entryDocument, closeExpiresAt, replanGenerationHash } = request
  return Effect.gen(function* () {
    const executionModel = preparation.executionModel
    if (executionModel.schemaVersion !== 'bayn.execution-model.v6') {
      return yield* mutationRunnerError({
        message: 'execution close requires the active intraday execution contract',
        failure: 'contract',
      })
    }
    const intradayParameters = yield* Effect.fromResult(nativeJevProtocol(input.strategy)).pipe(
      Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
    )
    const schedule = executionCycleCloseSchedule(cycle, entryDocument, intradayParameters)
    const regularCloseMs = Date.parse(schedule.executionCloseAt)
    const flatLeadMs =
      schedule.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
        ? intradayParameters.flattenBeforeCloseMinutes * 60_000
        : schedule.sessionCloseStartLeadMs
    const target = request.exitTarget
    const mandatoryExit =
      source === 'reconciled-position' &&
      target !== undefined &&
      (target.reason === JevExitReason.ProtectionReleased || target.reason === JevExitReason.MaximumHold) &&
      Result.isSuccess(Schema.decodeUnknownResult(JevExitTargetSchema, strictParseOptions)(target)) &&
      target.evidence.portfolio.purpose === JevPurpose.Manage &&
      target.cycleId === cycle.identity.cycleId &&
      target.entryDecisionHash === entryDocument.contentHash &&
      target.sessionDate === cycle.identity.executionSessionDate &&
      target.evidence.portfolio.brokerState.account.accountId === cycle.identity.accountId &&
      isProtectedEntryTarget(entryDocument.strategyDecision) &&
      canonicalJsonEqualV1(target.evidence.portfolio.exitPolicy, entryDocument.strategyDecision.exitPolicy)
        ? target
        : undefined
    const requireFallbackWindow = (observedAt: string) => {
      const observed = Date.parse(observedAt)
      const portfolio = mandatoryExit?.evidence.portfolio
      const targetSymbol = mandatoryExit?.symbols[0]
      const firstFill =
        portfolio?.purpose === JevPurpose.Manage
          ? (portfolio.entryFills.find((fill) => targetSymbol === undefined || fill.symbol === targetSymbol) ??
            portfolio.entryFills[0])
          : undefined
      const managedPlan =
        portfolio?.purpose === JevPurpose.Manage && targetSymbol !== undefined
          ? portfolio.exitPolicy.plans[targetSymbol]
          : undefined
      // The sealed first-fill deadline authorizes a timed exit independently of any price trigger.
      // Before it elapses, a mark may only resume an already committed non-profit exit.
      const resumeMandatoryExit =
        mandatoryExit !== undefined &&
        portfolio?.purpose === JevPurpose.Manage &&
        mandatoryExit.observedAt <= observedAt &&
        ((firstFill !== undefined &&
          observedAt >=
            jevMaximumHoldDueAt(
              firstFill.occurredAt,
              managedPlan?.levels.maximumHoldingMinutes ?? portfolio.exitPolicy.maximumHoldingMinutes,
            )) ||
          (mandatoryExit.reason === JevExitReason.ProtectionReleased &&
            portfolio.exitRequestedAt !== null &&
            !portfolio.profitExitRequested))
      return (observed >= regularCloseMs - flatLeadMs || resumeMandatoryExit) &&
        (cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1' ||
          observed < regularCloseMs - schedule.sessionCloseSubmitLeadMs) &&
        observedAt < closeExpiresAt
        ? Effect.void
        : Effect.fail(
            new ExecutionCloseAwaitingMarketData({
              message: 'reconciled-position fallback is outside the authorized close window',
              observedAt,
            }),
          )
    }
    // Sample after the archive attempt. A due holding deadline or committed non-profit exit can also
    // authorize a fresh position-mark close; none can authorize a new entry or price trigger.
    if (source === 'reconciled-position') yield* requireFallbackWindow(yield* currentUtcInstant)
    const evidence = yield* read.pipe(
      Effect.mapError((cause) => reconciliationRunnerError(cause, 'execution close reconciliation failed')),
    )
    const reconciliation: Evidence['reconciliation'] = evidence.reconciliation
    const protectionClose = evidence._tag === 'ProtectionRelease' ? evidence.protectionClose : undefined
    const evaluatedAt = yield* currentUtcInstant
    const executionAuthority = yield* Effect.fromResult(
      requireMutationAuthorityGeneration(reconciliation, policy, input.authorityGenerationHash),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const executionSession = yield* Effect.fromResult(
      recoverExecutionSession(executionModel, cycle, entryDocument),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const runtimeProtocolHash = makeStrategyProtocolHashResult(input.strategy.provenance.strategy)
    const runtimeMatchesCycle =
      Result.isSuccess(runtimeProtocolHash) &&
      runtimeProtocolHash.success === cycle.identity.strategyProtocolHash &&
      input.strategy.definition.name === cycle.identity.strategyName
    if (!runtimeMatchesCycle) {
      return yield* mutationRunnerError({
        message: 'execution close does not match the active intraday strategy identity',
        failure: 'contract',
      })
    }
    // A preflight block has no executable targets. Keep the bound position recoverable rather than
    // trying to bind liquidation evidence to that empty plan or terminalizing an unfinished close.
    // Check the actual cut here as the fallback can acquire a newer, no-longer-exact reconciliation.
    if (
      (evidence._tag === 'Reconciled' &&
        (evidence.reconciliation.report.reconciliation.status !== ReconciliationStatus.Exact ||
          !evidence.reconciliation.report.metrics.accountingExact)) ||
      reconciliation.brokerState.reconciliation.status !== ReconciliationStatus.Exact ||
      reconciliation.brokerState.reconciliation.discrepancies.length !== 0 ||
      reconciliation.riskContext.unknownMutationCount !== 0 ||
      reconciliation.brokerState.unknownOrderCount !== 0
    ) {
      return yield* new ExecutionCloseAwaitingReconciliation({
        observedAt: evaluatedAt,
        reconciliationId: reconciliation.brokerState.reconciliation.reconciliationId,
        status: reconciliation.brokerState.reconciliation.status,
        unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
        unknownOrderCount: reconciliation.brokerState.unknownOrderCount,
      })
    }
    // Reconciliation can cross the deadline; the early guard never replaces this final check.
    const sessionEnded = evaluatedAt >= schedule.executionCloseAt
    const recoveryExpiresAt = sessionEnded ? executionCloseRecoveryExpiry(executionSession.calendar, evaluatedAt) : null
    if (
      evaluatedAt >= closeExpiresAt ||
      (sessionEnded && (recoveryExpiresAt === null || closeExpiresAt > recoveryExpiresAt))
    )
      return yield* new ExecutionCloseAwaitingMarketData({
        message: 'execution close lease expired before construction',
        observedAt: evaluatedAt,
      })
    if (source === 'reconciled-position') yield* requireFallbackWindow(evaluatedAt)
    const entryMarketData = entryDocument.bindings.executionMarketData
    const persistedUniverse = isSnapshotExecutionMarketDataBinding(entryMarketData)
      ? entryMarketData.universe
      : undefined
    const ownedSymbols =
      isIntradayAlphaTarget(entryDocument.strategyDecision) ||
      (entryDocument.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7' &&
        entryDocument.strategyDecision.evidence.observation.protocol.maximumPositions > 1)
        ? Object.keys(entryDocument.strategyDecision.exitPolicy.plans).sort()
        : undefined
    const requestedLeg =
      entryDocument.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v3' ||
      (entryDocument.strategyDecision?.schemaVersion === 'bayn.intraday-alpha-target.v4' &&
        entryDocument.strategyDecision.phase === 'NOISE_AREA_TREND')
        ? request.exitTarget?.symbols
        : undefined
    const closingPass = selectClosingSymbolPass(
      reconciliation.brokerState.positions,
      persistedUniverse ?? intradayParameters.universe,
      requestedLeg === undefined ? ownedSymbols : ownedSymbols?.filter((symbol) => requestedLeg.includes(symbol)),
    )
    const symbols = closingPass.symbols
    const closingSymbol = symbols[0]
    const closeDecision = yield* Effect.fromResult(
      request.exitTarget === undefined
        ? makeClosingDecisionPlan(cycle.identity, symbols)
        : request.exitTarget.cycleId === cycle.identity.cycleId &&
            request.exitTarget.entryDecisionHash === entryDocument.contentHash &&
            request.exitTarget.sessionDate === cycle.identity.executionSessionDate &&
            canonicalJsonEqualV1(request.exitTarget.symbols, symbols)
          ? Result.succeed(request.exitTarget)
          : Result.fail(
              compositionFailure('cycle-binding', 'Jev exit target does not match this entry and remaining position'),
            ),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const closeDecisionHash = yield* Effect.fromResult(
      hashObserveMaterial('compiled-decision-hash', 'close decision is not canonicalizable', closeDecision),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const positionQuantities = new Map(
      reconciliation.brokerState.positions.map((position) => [position.symbol, BigInt(position.quantityAtoms)]),
    )
    const maximumCloseBuyQuantityAtoms = Object.fromEntries(
      Object.keys(closeDecision.targetWeights)
        .sort()
        .map((symbol) => {
          const currentQuantity = positionQuantities.get(symbol) ?? 0n
          return [symbol, currentQuantity < 0n ? String(-currentQuantity) : '0']
        }),
    )
    const maximumCloseSellQuantityAtoms = Object.fromEntries(
      Object.keys(closeDecision.targetWeights)
        .sort()
        .map((symbol) => {
          const currentQuantity = positionQuantities.get(symbol) ?? 0n
          return [symbol, currentQuantity > 0n ? String(currentQuantity) : '0']
        }),
    )
    const closeExecutionMarketData = yield* Effect.gen(function* () {
      if (closingPass.kind === 'broker-position' || source === 'reconciled-position' || sessionEnded) {
        if (protectionClose !== undefined)
          return yield* new ExecutionCloseAwaitingMarketData({
            message: 'a protection release requires a current executable close quote',
            observedAt: evaluatedAt,
          })
        const binding = yield* Effect.fromResult(
          reconciledPositionLiquidationBinding(cycle, executionSession.calendar, reconciliation.brokerState, symbols),
        ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
        const referencePrices = yield* Effect.fromResult(
          reconciledPositionReferencePrices(cycle.identity.executionSessionDate, binding),
        ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
        return {
          binding,
          bidPriceMicros: referencePrices.bidPriceMicros,
          askPriceMicros: referencePrices.askPriceMicros,
          decisionMarketDataRows: undefined,
        }
      }
      if (symbols.some((symbol) => !intradayParameters.universe.includes(symbol))) {
        return yield* mutationRunnerError({
          message: 'intraday close contains a position outside the active strategy universe',
          failure: 'contract',
        })
      }
      if (input.intradayMarketData === undefined) {
        return yield* mutationRunnerError({
          message: 'intraday close has no injected intraday archive reader',
          failure: 'operational',
        })
      }
      const query = yield* Effect.fromResult(
        jevPricingQuery(
          cycle,
          intradayParameters,
          executionSession.calendar,
          evaluatedAt,
          symbols,
          IntradaySnapshotPurpose.Liquidation,
        ),
      ).pipe(
        Effect.mapError((cause) =>
          cause instanceof JevAwaitingEvidence
            ? new ExecutionCloseAwaitingMarketData({ message: cause.message, observedAt: evaluatedAt, cause })
            : mutationRunnerError({ message: cause.message, cause, failure: 'contract' }),
        ),
      )
      const archiveMarketAt = yield* Clock.currentTimeMillis
      const archiveStartedAt = yield* operationCurrentTimeMillis
      const passBudget = yield* mutationPassBudget
      const remainingMs = Math.min(
        input.reconciliationPassTimeoutMs,
        input.reconciliationIntervalMs,
        Date.parse(closeExpiresAt) - archiveMarketAt,
        (passBudget?.deadlineAt ?? Infinity) - archiveStartedAt,
      )
      // Reserve room for fallback reconciliation while preventing a 1ms archive timeout cliff.
      const archiveTimeoutMs = computeClosingArchiveTimeoutMs(
        remainingMs,
        passBudget === undefined ? undefined : archiveStartedAt - passBudget.startedAt,
      )
      const snapshot = yield* loadIntradaySnapshot(input.intradayMarketData, query).pipe(
        operationTimeoutOrElse({
          duration: Duration.millis(archiveTimeoutMs),
          orElse: () =>
            Effect.fail(
              new ExecutionCloseAwaitingMarketData({
                message: 'closing archive read exhausted its share of the remaining execution pass',
                observedAt: evaluatedAt,
              }),
            ),
        }),
        Effect.mapError((cause) =>
          cause instanceof ExecutionCloseAwaitingMarketData
            ? cause
            : isIntradaySnapshotPending(cause.cause) ||
                (cause.component === 'market-data' &&
                  cause.retryable &&
                  !(cause.cause instanceof IntradaySnapshotFailure))
              ? new ExecutionCloseAwaitingMarketData({
                  message: cause.message,
                  observedAt: evaluatedAt,
                  cause,
                  ...(isIntradaySnapshotPending(cause.cause) ? { readiness: snapshotReadiness(cause.cause) } : {}),
                })
              : mutationRunnerError({ message: 'execution close market-data read failed', cause }),
        ),
      )
      const positionSides: Readonly<Record<string, ExitPositionSide>> = Object.fromEntries(
        symbols.map((symbol) => [symbol, (positionQuantities.get(symbol) ?? 0n) < 0n ? 'SHORT' : 'LONG']),
      )
      const quotePrices = yield* Effect.fromResult(
        adverseClosingQuotePrices(snapshot, symbols, { positionSides }),
      ).pipe(
        Effect.mapError((cause) =>
          cause.operation === 'close-quote-not-ready'
            ? new ExecutionCloseAwaitingMarketData({
                message: cause.message,
                observedAt: evaluatedAt,
                cause,
                quotePending: cause.eventAt !== undefined,
                readiness: {
                  reason:
                    cause.eventAt === undefined
                      ? DecisionReadinessReason.SnapshotUnavailable
                      : DecisionReadinessReason.SnapshotStale,
                  message: cause.message,
                  ...(cause.symbol === undefined ? {} : { symbol: cause.symbol }),
                  ...(cause.eventAt === undefined ? {} : { eventAt: cause.eventAt }),
                },
              })
            : mutationRunnerError({ message: cause.message, cause, failure: 'contract' }),
        ),
      )
      const binding = yield* Effect.fromResult(executionMarketDataBinding(snapshot)).pipe(
        Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
      )
      const decisionMarketDataRows = yield* Effect.fromResult(persistIntradayRecordRows(snapshot)).pipe(
        Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
      )
      return { binding, ...quotePrices, decisionMarketDataRows }
    })
    const policyHash = yield* Effect.fromResult(
      hashObserveMaterial('risk-policy-hash', 'execution close risk policy is not canonicalizable', policy),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const plannerSessionDate = cycle.identity.executionSessionDate
    const commonPlannerInput = {
      strategyName: cycle.identity.strategyName,
      cycleId: cycle.identity.cycleId,
      decisionHash: closeDecisionHash,
      policyHash,
      accountId: cycle.identity.accountId,
      signalDate: plannerSessionDate,
      targetWeights: closeDecision.targetWeights,
      brokerState: reconciliation.brokerState,
      precision: executionModel.precision,
      maximumInputAgeMs: Math.min(policy.maxBrokerStateAgeMs, policy.maxMarketDataAgeMs),
      submissionCutoffAt: closeExpiresAt,
      observedAt: evaluatedAt,
    }
    const reconciledPositionClose =
      closeExecutionMarketData.binding.schemaVersion === reconciledPositionLiquidationBindingSchemaVersion
    const prices = yield* Effect.fromResult(
      reconciledPositionClose
        ? reconciledPositionReferencePrices(plannerSessionDate, closeExecutionMarketData.binding)
        : intradayReferencePrices(plannerSessionDate, closeExecutionMarketData.binding, {
            priceMicros: closeExecutionMarketData.askPriceMicros,
            bidPriceMicros: closeExecutionMarketData.bidPriceMicros,
            askPriceMicros: closeExecutionMarketData.askPriceMicros,
          }),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const plannerInput: TargetPlannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      ...(protectionClose === undefined ? {} : { protectionClose }),
      ...commonPlannerInput,
      referencePrices: prices,
      precision: {
        quantityIncrementAtoms: '1',
        priceIncrementMicros: executionModel.precision.priceIncrementMicros,
        minimumBuyNotionalMicros: executionModel.precision.minimumBuyNotionalMicros,
      },
      allocationCapitalMicros: '0',
      executionTerms: {
        executionPurpose: 'forced-close',
        orderType: OrderType.Limit,
        timeInForce: cashSpotLimitTimeInForce(
          closingSymbol === undefined ? MarketKind.Equity : instrumentMarket(closingSymbol),
        ),
        priceReference: reconciledPositionClose ? 'reconciled-broker-position-mark' : 'verified-adverse-quote-boundary',
        snapshotId: closeExecutionMarketData.binding.snapshotId,
        snapshotContentHash: closeExecutionMarketData.binding.contentHash,
        maximumBuyQuantityAtoms: maximumCloseBuyQuantityAtoms,
        maximumSellQuantityAtoms: maximumCloseSellQuantityAtoms,
      },
    }
    const targetPlan = yield* Effect.fromResult(planTargets(plannerInput)).pipe(
      Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })),
    )
    const closeLimitSlippageBps = policy.maxAdverseSlippageBps
    const minimumSellPriceMicros = yield* Effect.fromResult(
      jevProfitTargetLimitFloors(request.exitTarget, evaluatedAt, targetPlan.targets),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const maximumBuyPriceMicros = yield* Effect.fromResult(
      jevProfitTargetLimitCeilings(request.exitTarget, evaluatedAt, targetPlan.targets),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const riskInputs = yield* Effect.fromResult(
      reduceRiskInputs({
        limitSlippageBps: closeLimitSlippageBps,
        minimumSellPriceMicros,
        maximumBuyPriceMicros,
        executionModel,
        reconciliation,
        authorityObservation: executionAuthority,
        executionSession,
        targetPlan,
        snapshotContentHash: closeExecutionMarketData.binding.contentHash,
        executionMarketData: closeExecutionMarketData.binding,
        evaluatedAt,
        closeOnlyExpiresAt: closeExpiresAt,
        ...(protectionClose === undefined ? {} : { protectionClose }),
      }),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const document = yield* buildExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: entryDocument.bindings.snapshotId,
        contentHash: entryDocument.bindings.snapshotContentHash,
        finalizedAt: entryDocument.bindings.snapshotFinalizedAt,
      },
      compiledDecision: closeDecision,
      ...(closeExecutionMarketData.decisionMarketDataRows === undefined
        ? {}
        : { decisionMarketDataRows: closeExecutionMarketData.decisionMarketDataRows }),
      executionMarketData: closeExecutionMarketData.binding,
      plannerInput,
      targetPlan,
      policy,
      ...(closeLimitSlippageBps === undefined ? {} : { closeLimitSlippageBps }),
      riskInputs,
      authorityGenerationHash: input.authorityGenerationHash,
      riskContext: executionRiskContext(reconciliation, executionAuthority),
      executionSession,
      submissionCutoffAt: closeExpiresAt,
      ...(replanGenerationHash === undefined ? {} : { replanGenerationHash }),
    }).pipe(
      Effect.mapError((cause) => {
        const converted = decisionBuildError(cause)
        return mutationRunnerError({
          message: 'deterministic execution close plan construction failed',
          cause: converted,
          failure: converted.failure === 'not-ready' ? 'contract' : converted.failure,
        })
      }),
    )
    return { document, reconciliation }
  })
}

export const prepareClosingExecutionCycleDecision = <R>(request: BuildClosingExecutionCycleDecisionInput<R>) => {
  const exact = Effect.map((reconciliation: ReconciliationPassResult) => ({
    _tag: 'Reconciled' as const,
    reconciliation,
  }))
  const initial =
    request.initialReconciliation === undefined ? request.reconcile : Effect.succeed(request.initialReconciliation)
  return buildClosingExecutionCycleDecisionWithSource(request, 'archive', initial.pipe(exact)).pipe(
    Effect.catchTag('ExecutionCloseAwaitingMarketData', (failure) =>
      buildClosingExecutionCycleDecisionWithSource(request, 'reconciled-position', request.reconcile.pipe(exact)).pipe(
        // An unavailable fallback must not erase the archive/quote failure that caused this wait.
        Effect.catchTag('ExecutionCloseAwaitingMarketData', () => Effect.fail(failure)),
        Effect.tap(() =>
          Effect.logWarning('Execution close used reconciled positions after archive evidence was unavailable').pipe(
            Effect.annotateLogs({ cycleId: request.cycle.identity.cycleId, reason: failure.message }),
          ),
        ),
      ),
    ),
  )
}

export const prepareProtectionClosingExecutionCycleDecision = (
  request: ClosePlanningRequest,
  evidence: Extract<ClosePlanningEvidence, { readonly _tag: 'ProtectionRelease' }>,
) => buildClosingExecutionCycleDecisionWithSource(request, 'archive', Effect.succeed(evidence))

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
