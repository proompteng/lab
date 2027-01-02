import { cappedMicros, committedTripleRisk, xenonPaperEntryLimits } from '../../jev/xenon-capital'
import { isPaperXenonV60OrNewerProtocol } from '../../jev/xenon-rolling-flags'
import { Effect, Result } from 'effect'

import type { BrokerRead } from '../../broker/alpaca/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import {
  buildExecutionDecision,
  buildObserveShadowDecision,
  type DecisionConstruction,
} from '../../decision-construction'
import { Authority, OrderType } from '../../execution/contracts'
import {
  constrainExecutionTargetAllocationCapitalMicros,
  executionMandateAllocationCapitalMicros,
  executionMandateExposureEnvelope,
  type ExecutionMandateAllocationFacts,
  type ExecutionMandateExposureEnvelope,
} from '../../execution/mandate'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import { isQuoteBoundExecutionModel } from '../../execution-model-contract'
import { MarketKind } from '../../instruments'
import { jevEntryPriceAllowances } from '../../jev/entry-economics'
import { isJevProtocolV60OrNewer, isJevProtocolV62OrNewer } from '../../jev/protocol-features'
import { incumbentLegByTag } from '../../jev/setups/incumbent-metadata'
import { computeV62AdaptiveEntryCollarBps, displayedSpreadBpsFromQuoteMicros } from '../../jev/v62-risk-policy'
import { verifiedJevEntryTargetHash } from '../../jev/decision'
import { quantityScale } from '../../quantity'
import { internVerifiedFrozenOrders } from '../../reconciliation/broker-model'
import { isShortExitPlan } from '../../strategy/funded-exit-plan'
import { evaluateFundedF1Pair } from '../../strategy/xenon-intraday-core/opening-pair-economics'
import { defaultXenonIntradayCorePolicy } from '../../strategy/xenon-intraday-core/policy'
import { usdToNotionalMicros } from '../../strategy/xenon-intraday-core/signals'
import type {
  CycleDecisionDocument,
  ExecutionDecisionDocument,
  ObserveShadowDecisionDocument,
} from '../../shadow-decision-contract'
import { strategyTradingProtocol, supportsConcurrentDisjointPositions } from '../../strategy'
import { withObservedStage } from '../../telemetry'
import { isBalancedMiddayBasket } from '../../strategy/intraday-alpha/decision'
import {
  isIntradayAlphaTarget,
  isMiddayAlphaTarget,
  isProtectedEntryTarget,
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  protectedEntryShortEligibility,
} from '../../strategy/runtime-decision'
import { constrainAllocationCapitalByBracketRisk } from './bracket-risk-sizing'
import { constrainAllocationCapitalByBuyingPower } from './funding-capacity-sizing'
import type { ReplayEntrySizingControl } from '../../target-planner/entry-sizing-control'
import type { ReplayFreshAnchorControl, ReplayFreshAnchorEvaluation } from '../../target-planner/fresh-anchor-control'
import {
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type TargetPlannerInput,
} from '../../target-planner/index'
import { observeNativeEntry, type EntryObservation } from '../entry-observation'
import {
  compositionFailure,
  hashObserveMaterial,
  ObserveDecisionAwaitingSignal,
  type CompiledObserveStrategyDecision,
  type FreshAnchorCandidateEvaluator,
  type JevDecisionServices,
  type ObserveDecisionCompositionFailure,
  type ObserveDecisionFacts,
  type ObserveDecisionFailure,
  type ObserveDecisionInput,
  type ObservePlannerOverrides,
  type ObservePlannerPreparation,
} from './contracts'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
  requireDecisionAuthority,
} from './entry-observation'
import { intradayReferencePrices } from './reference-prices'
import { executionRiskContext, reduceObserveRiskInputs } from './risk-inputs'

export const prepareObservePlanner = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
  compiled: CompiledObserveStrategyDecision,
  overrides: ObservePlannerOverrides = {},
): Result.Result<ObservePlannerPreparation, ObserveDecisionCompositionFailure> =>
  Result.flatMap(
    hashObserveMaterial('risk-policy-hash', 'OBSERVE risk policy is not canonicalizable', input.policy),
    (policyHash) => {
      const knownDecisionHash = verifiedJevEntryTargetHash(compiled.decision)
      return Result.flatMap(
        knownDecisionHash !== undefined
          ? Result.succeed(knownDecisionHash)
          : hashObserveMaterial(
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
          const rawOrders = facts.reconciliation.brokerState.orders
          const frozenOrders = internVerifiedFrozenOrders(rawOrders)
          const plannerBrokerState =
            frozenOrders === rawOrders
              ? facts.reconciliation.brokerState
              : { ...facts.reconciliation.brokerState, orders: frozenOrders }
          const commonPlannerInput = {
            strategyName: input.cycle.identity.strategyName,
            cycleId: input.cycle.identity.cycleId,
            decisionHash,
            policyHash,
            accountId: input.cycle.identity.accountId,
            signalDate: compiled.signalDate,
            targetWeights: overrides.targetWeights ?? compiled.planningTargetWeights ?? compiled.decision.targetWeights,
            brokerState: plannerBrokerState,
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
      )
    },
  )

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

const symbolDisplayedSpreadBps = (
  symbol: string,
  bidPriceMicros: Readonly<Record<string, string>> | undefined,
  askPriceMicros: Readonly<Record<string, string>> | undefined,
): number | undefined => displayedSpreadBpsFromQuoteMicros(bidPriceMicros?.[symbol], askPriceMicros?.[symbol])

/**
 * Resolves per-symbol execution entry limit slippage in basis points.
 * Under dormant `v62`, each leg is priced independently:
 * - Trade-anchored legs (`tradeAnchoredDecisions[symbol] !== undefined`) ALWAYS receive `0 bp`
 *   additional slippage so they are never double-slipped.
 * - Non-trade-anchored legs receive `2–5 bp` calibrated strictly from that leg's own tight quote
 *   spread (never polluted by a sibling trade-anchored leg's wide quote) and capped by protocol/policy.
 */
export const resolveExecutionEntryLimitSlippageBpsBySymbol = (input: {
  readonly documentMode: Authority
  readonly maxAdverseSlippageBps: number
  readonly entryDecision: CompiledObserveStrategyDecision['decision']
  readonly tradeAnchoredDecisions?: CompiledObserveStrategyDecision['tradeAnchoredDecisions']
  readonly bidPriceMicros?: Readonly<Record<string, string>>
  readonly askPriceMicros?: Readonly<Record<string, string>>
}): Readonly<Record<string, number>> => {
  const { entryDecision } = input
  if (!isProtectedEntryTarget(entryDecision)) return {}
  if (input.documentMode !== Authority.Execution) {
    return Object.fromEntries(entryDecision.selectedSymbols.map((symbol) => [symbol, 0]))
  }
  const protocol = entryDecision.evidence.observation.protocol
  if (isJevProtocolV62OrNewer(protocol)) {
    return Object.fromEntries(
      entryDecision.selectedSymbols.map((symbol) => {
        if (input.tradeAnchoredDecisions?.[symbol] !== undefined) return [symbol, 0]
        const displayedSpreadBps = symbolDisplayedSpreadBps(symbol, input.bidPriceMicros, input.askPriceMicros)
        const collarBps = computeV62AdaptiveEntryCollarBps({
          allTradeAnchored: false,
          maximumEntryLimitSlippageBps: jevEntryPriceAllowances(protocol, symbol).limitSlippageBps,
          maxAdverseSlippageBps: input.maxAdverseSlippageBps,
          ...(displayedSpreadBps === undefined ? {} : { displayedSpreadBps }),
        })
        return [symbol, collarBps]
      }),
    )
  }
  const uniform = resolveExecutionEntryLimitSlippageBps(input)
  return Object.fromEntries(entryDecision.selectedSymbols.map((symbol) => [symbol, uniform]))
}

export const resolveExecutionEntryLimitSlippageBps = (input: {
  readonly documentMode: Authority
  readonly maxAdverseSlippageBps: number
  readonly entryDecision: CompiledObserveStrategyDecision['decision']
  readonly tradeAnchoredDecisions?: CompiledObserveStrategyDecision['tradeAnchoredDecisions']
  readonly bidPriceMicros?: Readonly<Record<string, string>>
  readonly askPriceMicros?: Readonly<Record<string, string>>
}): number => {
  if (input.documentMode !== Authority.Execution) return 0
  const { entryDecision } = input
  if (isIntradayAlphaTarget(entryDecision)) {
    return Math.min(input.maxAdverseSlippageBps, entryDecision.policy.entryLimitSlippageBps)
  }
  const allTradeAnchored =
    isProtectedEntryTarget(entryDecision) &&
    entryDecision.selectedSymbols.length > 0 &&
    entryDecision.selectedSymbols.every((symbol) => input.tradeAnchoredDecisions?.[symbol] !== undefined)
  if (allTradeAnchored) return 0
  const isV62XenonEntry =
    isProtectedEntryTarget(entryDecision) && isJevProtocolV62OrNewer(entryDecision.evidence.observation.protocol)
  if (isV62XenonEntry) {
    const bySymbol = resolveExecutionEntryLimitSlippageBpsBySymbol(input)
    const values = Object.values(bySymbol)
    if (values.length === 0) {
      return computeV62AdaptiveEntryCollarBps({
        allTradeAnchored: false,
        maximumEntryLimitSlippageBps: entryDecision.evidence.observation.protocol.maximumEntryLimitSlippageBps,
        maxAdverseSlippageBps: input.maxAdverseSlippageBps,
      })
    }
    return Math.max(0, ...values)
  }
  const isV60XenonEntry =
    isProtectedEntryTarget(entryDecision) && isPaperXenonV60OrNewerProtocol(entryDecision.evidence.observation.protocol)
  if (isV60XenonEntry) return 0
  if (isProtectedEntryTarget(entryDecision)) {
    return Math.min(
      input.maxAdverseSlippageBps,
      ...entryDecision.selectedSymbols.map(
        (symbol) => jevEntryPriceAllowances(entryDecision.evidence.observation.protocol, symbol).limitSlippageBps,
      ),
    )
  }
  return input.maxAdverseSlippageBps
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
    const entryDecision = compiled.decision
    const entryLimits =
      requirements.authorityRequirement === Authority.Execution &&
      input.policy.schemaVersion === 'bayn.execution-risk-policy.v8' &&
      isProtectedEntryTarget(entryDecision)
        ? xenonPaperEntryLimits(
            BigInt(facts.reconciliation.brokerState.account.equityMicros),
            committedTripleRisk(entryDecision),
            entryDecision.evidence.observation.protocol,
          )
        : undefined
    const entryLimit = (
      key: 'maxOrderNotionalMicros' | 'maxSymbolExposureMicros' | 'maxGrossExposureMicros' | 'maxNetExposureMicros',
    ) =>
      entryLimits === undefined ? BigInt(input.policy[key]) : cappedMicros(BigInt(input.policy[key]), entryLimits[key])
    const entrySlippageInput = {
      documentMode: requirements.documentMode,
      maxAdverseSlippageBps: input.policy.maxAdverseSlippageBps,
      entryDecision,
      ...(compiled.tradeAnchoredDecisions === undefined
        ? {}
        : { tradeAnchoredDecisions: compiled.tradeAnchoredDecisions }),
      ...(compiled.bidPriceMicros === undefined ? {} : { bidPriceMicros: compiled.bidPriceMicros }),
      ...(compiled.askPriceMicros === undefined ? {} : { askPriceMicros: compiled.askPriceMicros }),
    }
    const entryLimitSlippageBps = resolveExecutionEntryLimitSlippageBps(entrySlippageInput)
    const isV62Entry =
      isProtectedEntryTarget(entryDecision) && isJevProtocolV62OrNewer(entryDecision.evidence.observation.protocol)
    const entryLimitSlippageBpsBySymbol = isV62Entry
      ? resolveExecutionEntryLimitSlippageBpsBySymbol(entrySlippageInput)
      : undefined
    const v62ProtocolSchemaVersion = isV62Entry ? entryDecision.evidence.observation.protocol.schemaVersion : undefined
    let allocationCapitalMicros: bigint | undefined
    let exposureEnvelope: ExecutionMandateExposureEnvelope | undefined
    if (requirements.authorityRequirement === Authority.Execution) {
      const disjointEntry = supportsConcurrentDisjointPositions(input.strategy)
      const mandateFacts: ExecutionMandateAllocationFacts = {
        accountEquityMicros: BigInt(facts.reconciliation.brokerState.account.equityMicros),
        dailyTradedNotionalMicros: BigInt(facts.reconciliation.riskContext.dailyTradedNotionalMicros),
        maxGrossExposureMicros: entryLimit('maxGrossExposureMicros'),
        maxNetExposureMicros: entryLimit('maxNetExposureMicros'),
        maxDailyTradedNotionalMicros:
          input.policy.maxDailyTradedNotionalMicros === null ? null : BigInt(input.policy.maxDailyTradedNotionalMicros),
        maxAdverseSlippageBps: BigInt(entryLimitSlippageBps),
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
      }
      allocationCapitalMicros = hasExternalPosition
        ? 0n
        : yield* Effect.fromResult(
            Result.flatMap(executionMandateAllocationCapitalMicros(mandateFacts), (capitalMicros) =>
              Result.flatMap(
                capitalMicros > 0n &&
                  (disjointEntry ||
                    facts.reconciliation.brokerState.positions.every(
                      (position) => BigInt(position.quantityAtoms) === 0n,
                    ))
                  ? executionMandateExposureEnvelope(mandateFacts)
                  : Result.succeed(undefined),
                (envelope) => {
                  exposureEnvelope = envelope
                  return isQuoteBoundExecutionModel(input.executionModel)
                    ? constrainExecutionTargetAllocationCapitalMicros({
                        allocationCapitalMicros: capitalMicros,
                        maxOrderNotionalMicros: entryLimit('maxOrderNotionalMicros'),
                        maxSymbolExposureMicros: entryLimit('maxSymbolExposureMicros'),
                        maxAdverseSlippageBps: BigInt(entryLimitSlippageBps),
                        targetWeights: allocationTargetWeights,
                      })
                    : Result.succeed(capitalMicros)
                },
              ),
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
    if (
      requirements.authorityRequirement === Authority.Execution &&
      !hasExternalPosition &&
      allocationCapitalMicros !== undefined &&
      allocationCapitalMicros > 0n &&
      isQuoteBoundExecutionModel(input.executionModel) &&
      compiled.bidPriceMicros !== undefined &&
      compiled.askPriceMicros !== undefined &&
      compiled.maximumBuyQuantityAtoms !== undefined &&
      compiled.maximumSellQuantityAtoms !== undefined
    ) {
      const buyingPowerSizedCapital = constrainAllocationCapitalByBuyingPower({
        allocationCapitalMicros,
        availableBuyingPowerMicros: BigInt(facts.reconciliation.brokerState.account.buyingPowerMicros),
        positions: facts.reconciliation.brokerState.positions,
        planningTargetWeights,
        bidPriceMicros: compiled.bidPriceMicros,
        askPriceMicros: compiled.askPriceMicros,
        maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
        maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
        entryLimitSlippageBps,
        ...(entryLimitSlippageBpsBySymbol === undefined ? {} : { entryLimitSlippageBpsBySymbol }),
        ...(isProtectedEntryTarget(entryDecision)
          ? {
              buyCeilings: protectedEntryBuyPriceCeilings(entryDecision),
              sellFloors: protectedEntrySellPriceFloors(entryDecision),
            }
          : {}),
        ...(exposureEnvelope === undefined
          ? {}
          : {
              capitalLimits: {
                maxOrderNotionalMicros: entryLimit('maxOrderNotionalMicros'),
                maxSymbolExposureMicros: entryLimit('maxSymbolExposureMicros'),
                grossHeadroomMicros: exposureEnvelope.grossHeadroomMicros,
                longNetHeadroomMicros: exposureEnvelope.longNetHeadroomMicros,
                shortNetHeadroomMicros: exposureEnvelope.shortNetHeadroomMicros,
                remainingDailyTradedNotionalMicros: exposureEnvelope.remainingDailyTradedNotionalMicros,
              },
            }),
        precision: {
          quantityIncrementAtoms: input.executionModel.precision.quantityIncrementAtoms,
          priceIncrementMicros: input.executionModel.precision.priceIncrementMicros,
          minimumBuyNotionalMicros: input.executionModel.precision.minimumBuyNotionalMicros,
        },
        ...(leveragedBounds.maximumSymbolWeight === undefined
          ? {}
          : { maximumSymbolWeight: leveragedBounds.maximumSymbolWeight }),
      })
      if (Result.isFailure(buyingPowerSizedCapital)) {
        return yield* new ObserveDecisionAwaitingSignal({
          message: buyingPowerSizedCapital.failure,
          observedAt: facts.evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
          readiness: {
            reason: DecisionReadinessReason.AccountProtection,
            message: buyingPowerSizedCapital.failure,
          },
        })
      }
      allocationCapitalMicros = buyingPowerSizedCapital.success
    }
    if (
      requirements.authorityRequirement === Authority.Execution &&
      !hasExternalPosition &&
      input.strategy.definition.name === 'jev' &&
      isProtectedEntryTarget(entryDecision) &&
      entryDecision.selectedSymbols.length > 0 &&
      allocationCapitalMicros !== undefined &&
      allocationCapitalMicros > 0n &&
      isQuoteBoundExecutionModel(input.executionModel) &&
      compiled.bidPriceMicros !== undefined &&
      compiled.askPriceMicros !== undefined &&
      compiled.maximumBuyQuantityAtoms !== undefined &&
      compiled.maximumSellQuantityAtoms !== undefined
    ) {
      const bracketSizedCapital = constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros,
        equityMicros: BigInt(facts.reconciliation.brokerState.account.equityMicros),
        protocolSchemaVersion: input.strategy.definition.parameters.schemaVersion,
        riskPolicySchemaVersion: input.policy.schemaVersion,
        maxDailyLossMicros: input.policy.maxDailyLossMicros,
        maxDrawdownMicros: input.policy.maxDrawdownMicros,
        reconciliation: facts.reconciliation,
        entryDecision,
        planningTargetWeights,
        bidPriceMicros: compiled.bidPriceMicros,
        askPriceMicros: compiled.askPriceMicros,
        maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
        maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
        entryLimitSlippageBps,
        ...(entryLimitSlippageBpsBySymbol === undefined ? {} : { entryLimitSlippageBpsBySymbol }),
        precision: {
          quantityIncrementAtoms: input.executionModel.precision.quantityIncrementAtoms,
          priceIncrementMicros: input.executionModel.precision.priceIncrementMicros,
          minimumBuyNotionalMicros: input.executionModel.precision.minimumBuyNotionalMicros,
        },
        ...(leveragedBounds.maximumSymbolWeight === undefined
          ? {}
          : { maximumSymbolWeight: leveragedBounds.maximumSymbolWeight }),
      })
      if (Result.isFailure(bracketSizedCapital)) {
        return yield* new ObserveDecisionAwaitingSignal({
          message: bracketSizedCapital.failure,
          observedAt: facts.evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
          readiness: {
            reason: DecisionReadinessReason.AccountProtection,
            message: bracketSizedCapital.failure,
          },
        })
      }
      allocationCapitalMicros = bracketSizedCapital.success
    }
    const prepared = yield* Effect.gen(function* () {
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
      if (isMiddayAlphaTarget(entryDecision) && !isBalancedMiddayBasket(targetPlan, entryDecision.selectedSymbols)) {
        const message = 'Executable midday basket exceeds whole-share notional imbalance'
        return yield* new ObserveDecisionAwaitingSignal({
          message,
          observedAt: facts.evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate, message },
        })
      }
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
          entryLimitSlippageBpsBySymbol,
          v62ProtocolSchemaVersion,
        ),
      )
      return { plannerPreparation, targetPlan, riskInputs }
    }).pipe(withObservedStage('bayn.execution.decision-prepare', { operation: requirements.documentMode }))
    const { plannerPreparation, targetPlan, riskInputs } = prepared
    if (
      requirements.authorityRequirement === Authority.Execution &&
      entryDecision.schemaVersion === 'bayn.jev-entry-target.v7' &&
      (isJevProtocolV60OrNewer(entryDecision.evidence.observation.protocol) ||
        isJevProtocolV62OrNewer(entryDecision.evidence.observation.protocol)) &&
      entryDecision.selectedSymbols.length === 1 &&
      riskInputs.length === 1 &&
      targetPlan.intentTargets.length === 1
    ) {
      const selectedSymbol = entryDecision.selectedSymbols[0]!
      const selectedPlan = entryDecision.exitPolicy.plans[selectedSymbol]
      const filledDirSymbols = entryDecision.evidence.observation.xenonFilledSymbols
      if (
        selectedPlan !== undefined &&
        'tag' in selectedPlan.levels.source &&
        typeof selectedPlan.levels.source.tag === 'string' &&
        incumbentLegByTag.get(selectedPlan.levels.source.tag)?.isHedgeLeg === true &&
        filledDirSymbols !== undefined &&
        filledDirSymbols.length > 0
      ) {
        const riskInput = riskInputs[0]!
        const intentTarget = targetPlan.intentTargets[0]!
        const hedgeSide = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
        const dirSide = hedgeSide === 'SHORT' ? 'LONG' : 'SHORT'
        const heldDirSet = new Set(filledDirSymbols)
        let heldDirExposureMicros = 0n
        let wrongSide = false
        for (const position of facts.reconciliation.brokerState.positions) {
          if (position.symbol === selectedSymbol || !heldDirSet.has(position.symbol)) continue
          const qty = BigInt(position.quantityAtoms)
          if (qty === 0n) continue
          if (hedgeSide === 'LONG' ? qty > 0n : qty < 0n) {
            wrongSide = true
            break
          }
          const mv = BigInt(position.marketValueMicros)
          heldDirExposureMicros += mv < 0n ? -mv : mv
        }
        const hedgeNotionalMicros = BigInt(riskInput.notionalLimitMicros)
        const refNotionalMicros =
          (BigInt(intentTarget.quantityAtoms) * BigInt(riskInput.state.referencePriceMicros) + quantityScale - 1n) /
          quantityScale
        const hedgeExposureNotionalMicros =
          hedgeSide === 'SHORT' && refNotionalMicros > hedgeNotionalMicros ? refNotionalMicros : hedgeNotionalMicros
        const pair = wrongSide
          ? { admitted: false as const, reason: 'WRONG_RELATIVE_DIRECTION' as const }
          : evaluateFundedF1Pair({
              hedgeSide,
              dirSide,
              hedgeNotionalMicros,
              dirNotionalMicros: heldDirExposureMicros,
              hedgeExposureNotionalMicros,
              dirExposureNotionalMicros: heldDirExposureMicros,
              unfilledHedgeNotionalMicros: hedgeNotionalMicros,
              minOrderNotionalMicros: usdToNotionalMicros(defaultXenonIntradayCorePolicy.minOrderNotionalUsd),
            })
        if (!pair.admitted) {
          const message = `Opening F1 hedge ${selectedSymbol} failed live pair non-reversal (${pair.reason ?? 'REJECTED'})`
          return yield* new ObserveDecisionAwaitingSignal({
            message,
            observedAt: facts.evaluatedAt,
            submissionCutoffAt: input.cycle.window.submissionCutoffAt,
            readiness: { reason: DecisionReadinessReason.NoEligibleCandidate, message },
          })
        }
      }
    }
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
    const persistedEntryLimitSlippageBpsBySymbol =
      entryLimitSlippageBpsBySymbol === undefined || targetPlan.intentTargets.length === 0
        ? undefined
        : Object.fromEntries(
            targetPlan.intentTargets
              .map((target) => target.symbol)
              .toSorted()
              .map((symbol) => [symbol, entryLimitSlippageBpsBySymbol[symbol] ?? entryLimitSlippageBps]),
          )
    const persistedEntryLimitSlippageBps =
      persistedEntryLimitSlippageBpsBySymbol === undefined
        ? entryLimitSlippageBps
        : Math.max(0, ...Object.values(persistedEntryLimitSlippageBpsBySymbol))
    return requirements.documentMode === Authority.Observe
      ? yield* buildObserveShadowDecision(decisionInput)
      : yield* buildExecutionDecision({
          ...decisionInput,
          riskContext: executionRiskContext(facts.reconciliation, executionAuthority),
          entryLimitSlippageBps: persistedEntryLimitSlippageBps,
          ...(persistedEntryLimitSlippageBpsBySymbol === undefined
            ? {}
            : { entryLimitSlippageBpsBySymbol: persistedEntryLimitSlippageBpsBySymbol }),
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
