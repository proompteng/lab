import { Clock, Duration, Effect, Result, Schema } from 'effect'

import { compareCodePoint } from '../../compare'
import { makeStrategyProtocolHashResult } from '../../contracts'
import type { AutonomousCycle } from '../../cycle/model'
import type { CycleRunnerError } from '../../cycle/runner/model'
import { DecisionReadinessReason, snapshotReadiness } from '../../cycle/runner/readiness'
import { buildExecutionDecision, type DecisionConstruction } from '../../decision-construction'
import { OrderSide, OrderType, ReconciliationStatus, type Position } from '../../execution/contracts'
import {
  GuardedExitPricingError,
  type ExitPositionSide,
  type GuardedExitPricingPolicy,
} from '../../execution/exit-pricing'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import type { ProtectionCloseBasis } from '../../execution/protection-close-basis'
import type { CycleExecutionModel } from '../../execution-model-contract'
import { bindCycleExecutionSession, type ExecutionSessionBinding } from '../../execution-session'
import { canonicalJsonEqualV1 } from '../../hash'
import { MarketKind, instrumentMarket } from '../../instruments'
import {
  JevExitReason,
  JevExitTargetSchema,
  jevMaximumHoldDueAt,
  jevProfitTargetLimitCeilings,
  jevProfitTargetLimitFloors,
  type JevExitTarget,
} from '../../jev/exit'
import { JevPurpose, type JevPortfolio } from '../../jev/portfolio'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from '../../jev/protocol-features'
import { JevAwaitingEvidence, jevPricingQuery } from '../../jev/runtime'
import { resolveV62ClosingPricingPlan, type V62ClosingPricingPlan } from '../../jev/v62-risk-policy'
import { IntradaySnapshotFailure, IntradaySnapshotPurpose } from '../../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../../market-data/intraday/pending'
import { persistIntradayRecordRows } from '../../market-data/intraday/verification'
import { executionCloseRecoveryExpiry } from '../../market-hours'
import { operationCurrentTimeMillis, operationTimeoutOrElse } from '../../operation-timeout'
import type { ReconciliationPassResult } from '../../reconciler'
import type { Policy } from '../../risk'
import { strictParseOptions } from '../../schemas'
import {
  isSnapshotExecutionMarketDataBinding,
  reconciledPositionLiquidationBindingSchemaVersion,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import {
  isIntradayAlphaTarget,
  isProtectedEntryTarget,
  type RuntimeStrategyDecision,
} from '../../strategy/runtime-decision'
import {
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type TargetPlannerInput,
} from '../../target-planner/index'
import { currentUtcInstant } from '../../time'
import type { IsoDate } from '../../types'
import { executionCycleCloseSchedule } from '../execution-window'
import {
  adverseClosingQuotePrices,
  executionMarketDataBinding,
  extractSnapshotClosingAnchors,
  loadIntradaySnapshot,
} from '../intraday-market-data'
import type { ObserveAutonomousCycleInput, ObserveStartupPreparation, ReconciliationRuntime } from '../model'
import { mutationRunnerError } from '../mutation-interpreter'
import {
  compositionFailure,
  decisionBuildError,
  ExecutionCloseAwaitingMarketData,
  ExecutionCloseAwaitingReconciliation,
  hashObserveMaterial,
  mutationPassBudget,
  nativeJevProtocol,
  reconciliationRunnerError,
  type ClosePlanningState,
  type ObserveDecisionCompositionFailure,
  type ReconciliationPassError,
} from './contracts'
import { requireMutationAuthorityGeneration } from './entry-observation'
import { executionRiskContext, reduceRiskInputs } from './risk-inputs'
import {
  intradayReferencePrices,
  reconciledPositionLiquidationBinding,
  reconciledPositionReferencePrices,
} from './reference-prices'

/**
 * Computes the archive-read timeout budget while reserving 2x elapsed prep time
 * for fallback reconciliation within the pass budget.
 */
export interface ClosingPricingResolution {
  readonly limitSlippageBps: number
  readonly guardedExitPolicy: GuardedExitPricingPolicy | undefined
  readonly v62Plan: V62ClosingPricingPlan | undefined
}

/**
 * Resolves closing slippage and guarded exit policy by protocol version.
 * - Under `v61` and earlier: preserves exact `policyMaxAdverseSlippageBps` and legacy behavior.
 * - Under `v62`: routes scheduled/profit closes outside the EOD flatten window through stepped
 *   `PASSIVE_TIMED` pricing while preserving 25 bp rescue collars for stop-gap rescues and EOD flattens.
 */
export const resolveClosingPricingForProtocol = (input: {
  readonly protocol: ProtocolVersionInput
  readonly policyMaxAdverseSlippageBps: number
  readonly exitTarget?: Pick<JevExitTarget, 'reason' | 'observedAt' | 'evidence'>
  readonly evaluatedAt: string
  readonly isEodFlatten: boolean
}): ClosingPricingResolution => {
  if (!isJevProtocolV62OrNewer(input.protocol)) {
    return {
      limitSlippageBps: input.policyMaxAdverseSlippageBps,
      guardedExitPolicy: undefined,
      v62Plan: undefined,
    }
  }
  const portfolio = input.exitTarget?.evidence?.portfolio
  const profitExitRequested =
    portfolio !== undefined && portfolio.purpose === JevPurpose.Manage && portfolio.profitExitRequested === true
  const evaluatedMs = Date.parse(input.evaluatedAt)
  const exitObservedMs = input.exitTarget === undefined ? Number.NaN : Date.parse(input.exitTarget.observedAt)
  const elapsedCloseMs =
    Number.isFinite(evaluatedMs) && Number.isFinite(exitObservedMs) ? Math.max(0, evaluatedMs - exitObservedMs) : 0
  const v62Plan = resolveV62ClosingPricingPlan({
    ...(input.exitTarget === undefined ? {} : { exitReason: input.exitTarget.reason }),
    profitExitRequested,
    isEodFlatten: input.isEodFlatten,
    elapsedCloseMs,
    policyMaxAdverseSlippageBps: input.policyMaxAdverseSlippageBps,
  })
  return {
    limitSlippageBps: v62Plan.limitSlippageBps,
    guardedExitPolicy: v62Plan.guardedExitPolicy,
    v62Plan,
  }
}

/**
 * Applies the guarded `PASSIVE_TIMED` midpoint limit into closing order bounds during the initial
 * `0 bp` passive window of a dormant `v62` scheduled or profit close so the order rests passively
 * inside the spread rather than crossing immediately. Preserves any stricter profit floor/ceiling
 * and leaves `v61`, rescue closes, EOD flattens, and stepped escalation windows untouched.
 */
export const applyV62PassiveClosingLimits = (input: {
  readonly closingPricing: ClosingPricingResolution
  readonly intentTargets: readonly { readonly symbol: string; readonly side: OrderSide }[]
  readonly guardedLimitPriceMicros?: Readonly<Record<string, string>>
  readonly minimumSellPriceMicros: Readonly<Record<string, bigint>>
  readonly maximumBuyPriceMicros: Readonly<Record<string, bigint>>
}): {
  readonly minimumSellPriceMicros: Readonly<Record<string, bigint>>
  readonly maximumBuyPriceMicros: Readonly<Record<string, bigint>>
} => {
  if (
    input.closingPricing.v62Plan?.urgency !== 'PASSIVE_TIMED' ||
    input.closingPricing.v62Plan.limitSlippageBps !== 0 ||
    input.guardedLimitPriceMicros === undefined
  ) {
    return {
      minimumSellPriceMicros: input.minimumSellPriceMicros,
      maximumBuyPriceMicros: input.maximumBuyPriceMicros,
    }
  }
  const nextSellFloors: Record<string, bigint> = { ...input.minimumSellPriceMicros }
  const nextBuyCeilings: Record<string, bigint> = { ...input.maximumBuyPriceMicros }
  for (const target of input.intentTargets) {
    const limitStr = input.guardedLimitPriceMicros[target.symbol]
    if (limitStr === undefined) continue
    const passiveLimit = BigInt(limitStr)
    if (passiveLimit <= 0n) continue
    if (target.side === OrderSide.Sell) {
      const existing = nextSellFloors[target.symbol]
      nextSellFloors[target.symbol] = existing === undefined || passiveLimit > existing ? passiveLimit : existing
    } else {
      const existing = nextBuyCeilings[target.symbol]
      nextBuyCeilings[target.symbol] = existing === undefined || passiveLimit < existing ? passiveLimit : existing
    }
  }
  return {
    minimumSellPriceMicros: nextSellFloors,
    maximumBuyPriceMicros: nextBuyCeilings,
  }
}

export const computeClosingArchiveTimeoutMs = (remainingMs: number, elapsedPrepMs: number | undefined): number => {
  if (!Number.isFinite(remainingMs) || remainingMs <= 1) return 1
  const halfRemaining = remainingMs / 2
  if (elapsedPrepMs === undefined) return Math.max(1, Math.floor(halfRemaining))
  const fallbackReserveMs = 2 * Math.max(0, elapsedPrepMs)
  return Math.max(1, Math.floor(Math.min(halfRemaining, remainingMs - fallbackReserveMs)))
}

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
    .toSorted((left, right) => compareCodePoint(left.symbol, right.symbol))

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

/**
 * Compute the hold deadline strictly from matching per-symbol entry fills so an unrelated sibling fill
 * can never authorize an early timed close or shift another symbol's CLOSE_QUOTE_PENDING wake deadline.
 */
export const managedExitHoldDueAt = (
  portfolio: JevPortfolio | undefined,
  symbols: readonly string[] | undefined,
): string | undefined => {
  if (portfolio?.purpose !== JevPurpose.Manage || symbols === undefined || symbols.length === 0) return undefined
  let latestDueAt: string | undefined
  for (const symbol of symbols) {
    let earliestFillAt: string | undefined
    for (const fill of portfolio.entryFills) {
      if (fill.symbol !== symbol) continue
      if (earliestFillAt === undefined || fill.occurredAt < earliestFillAt) earliestFillAt = fill.occurredAt
    }
    if (earliestFillAt === undefined) return undefined
    const dueAt = jevMaximumHoldDueAt(
      earliestFillAt,
      portfolio.exitPolicy.plans[symbol]?.levels.maximumHoldingMinutes ?? portfolio.exitPolicy.maximumHoldingMinutes,
    )
    if (latestDueAt === undefined || dueAt > latestDueAt) latestDueAt = dueAt
  }
  return latestDueAt
}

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
      (target.reason === JevExitReason.ProtectionReleased ||
        target.reason === JevExitReason.MaximumHold ||
        target.reason === JevExitReason.ProtectiveStop) &&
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
      const effectiveHoldDueAt = managedExitHoldDueAt(portfolio, mandatoryExit?.symbols)
      // The sealed first-fill deadline authorizes a timed exit independently of any price trigger.
      // Before it elapses, a mark may only resume an already committed non-profit exit.
      const resumeMandatoryExit =
        mandatoryExit !== undefined &&
        portfolio?.purpose === JevPurpose.Manage &&
        mandatoryExit.observedAt <= observedAt &&
        ((effectiveHoldDueAt !== undefined && observedAt >= effectiveHoldDueAt) ||
          mandatoryExit.reason === JevExitReason.ProtectiveStop ||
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
    const evaluatedAtMs = Date.parse(evaluatedAt)
    const isEodFlatten =
      sessionEnded || (Number.isFinite(evaluatedAtMs) && evaluatedAtMs >= regularCloseMs - flatLeadMs)
    const closingPricing = resolveClosingPricingForProtocol({
      protocol: intradayParameters,
      policyMaxAdverseSlippageBps: policy.maxAdverseSlippageBps,
      ...(request.exitTarget === undefined ? {} : { exitTarget: request.exitTarget }),
      evaluatedAt,
      isEodFlatten,
    })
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
          displayedSpreadBps: undefined,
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
      let quotePricesResult = adverseClosingQuotePrices(snapshot, symbols, {
        positionSides,
        ...(closingPricing.v62Plan === undefined ? {} : { urgency: closingPricing.v62Plan.urgency }),
        ...(closingPricing.guardedExitPolicy === undefined ? {} : { policy: closingPricing.guardedExitPolicy }),
      })
      if (
        Result.isFailure(quotePricesResult) &&
        protectionClose !== undefined &&
        quotePricesResult.failure.operation === 'close-quote-not-ready' &&
        quotePricesResult.failure.cause instanceof GuardedExitPricingError &&
        quotePricesResult.failure.cause.reason === 'MISSING_VERIFIED_ANCHOR'
      ) {
        const marketData = input.intradayMarketData
        const loadCorroboratingSnapshot = (corroborationSymbols: readonly string[], purpose: IntradaySnapshotPurpose) =>
          Effect.gen(function* () {
            const elapsedMs = (yield* operationCurrentTimeMillis) - archiveStartedAt
            const remainingBudgetMs = archiveTimeoutMs - elapsedMs
            if (remainingBudgetMs <= 0) return undefined
            const auxiliaryQuery = jevPricingQuery(
              cycle,
              intradayParameters,
              executionSession.calendar,
              evaluatedAt,
              corroborationSymbols,
              purpose,
            )
            if (Result.isFailure(auxiliaryQuery)) return undefined
            return yield* loadIntradaySnapshot(marketData, auxiliaryQuery.success).pipe(
              operationTimeoutOrElse({
                duration: Duration.millis(remainingBudgetMs),
                orElse: () => Effect.void,
              }),
              Effect.orElseSucceed(() => undefined),
            )
          })
        const entryPricingSnapshot = yield* loadCorroboratingSnapshot(symbols, IntradaySnapshotPurpose.EntryPricing)
        const entryAnchors =
          entryPricingSnapshot === undefined
            ? { trades: {}, priorBarCloseMicros: {} }
            : extractSnapshotClosingAnchors(entryPricingSnapshot, symbols)
        let priorBarCloseMicros: Readonly<Record<string, bigint>> = entryAnchors.priorBarCloseMicros
        const missingBarSymbols = symbols.filter(
          (symbol) =>
            instrumentMarket(symbol) === MarketKind.Equity &&
            entryAnchors.trades[symbol] === undefined &&
            priorBarCloseMicros[symbol] === undefined,
        )
        if (missingBarSymbols.length > 0) {
          const checkpointSnapshot = yield* loadCorroboratingSnapshot(
            missingBarSymbols,
            IntradaySnapshotPurpose.PositionCheckpoint,
          )
          if (checkpointSnapshot !== undefined) {
            priorBarCloseMicros = {
              ...priorBarCloseMicros,
              ...extractSnapshotClosingAnchors(checkpointSnapshot, missingBarSymbols).priorBarCloseMicros,
            }
          }
        }
        if (Object.keys(entryAnchors.trades).length > 0 || Object.keys(priorBarCloseMicros).length > 0) {
          quotePricesResult = adverseClosingQuotePrices(snapshot, symbols, {
            positionSides,
            ...(closingPricing.v62Plan === undefined ? {} : { urgency: closingPricing.v62Plan.urgency }),
            ...(closingPricing.guardedExitPolicy === undefined ? {} : { policy: closingPricing.guardedExitPolicy }),
            trades: entryAnchors.trades,
            priorBarCloseMicros,
          })
        }
      }
      const quotePrices = yield* Effect.fromResult(quotePricesResult).pipe(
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
    const closeLimitSlippageBps = closingPricing.limitSlippageBps
    const profitSellFloors = yield* Effect.fromResult(
      jevProfitTargetLimitFloors(request.exitTarget, evaluatedAt, targetPlan.targets),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const profitBuyCeilings = yield* Effect.fromResult(
      jevProfitTargetLimitCeilings(request.exitTarget, evaluatedAt, targetPlan.targets),
    ).pipe(Effect.mapError((cause) => mutationRunnerError({ message: cause.message, cause, failure: 'contract' })))
    const { minimumSellPriceMicros, maximumBuyPriceMicros } = applyV62PassiveClosingLimits({
      closingPricing,
      intentTargets: targetPlan.intentTargets,
      ...('guardedLimitPriceMicros' in closeExecutionMarketData &&
      closeExecutionMarketData.guardedLimitPriceMicros !== undefined
        ? { guardedLimitPriceMicros: closeExecutionMarketData.guardedLimitPriceMicros }
        : {}),
      minimumSellPriceMicros: profitSellFloors,
      maximumBuyPriceMicros: profitBuyCeilings,
    })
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
