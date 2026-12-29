import { Effect, Exit, Result } from 'effect'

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
import { verifiedJevEntryTargetHash } from '../../jev/decision'
import { isXenonTripleRiskRequested, type XenonRiskScaleInput } from '../../jev/protocol-features'
import { effectiveProtocolExposureWeights } from '../../jev/v47-equity-policy'
import { internVerifiedFrozenOrders } from '../../reconciliation/broker-model'
import type {
  CycleDecisionDocument,
  ExecutionDecisionDocument,
  ObserveShadowDecisionDocument,
} from '../../shadow-decision-contract'
import { strategyTradingProtocol, supportsConcurrentDisjointPositions } from '../../strategy'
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
      readonly xenonRiskScale?: XenonRiskScaleInput
      readonly readXenonRiskScale?: () => Effect.Effect<XenonRiskScaleInput, Error>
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
    readonly xenonRiskScale?: XenonRiskScaleInput
    readonly readXenonRiskScale?: () => Effect.Effect<XenonRiskScaleInput, Error>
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
    const entryDecision = compiled.decision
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
    let allocationCapitalMicros: bigint | undefined
    let exposureEnvelope: ExecutionMandateExposureEnvelope | undefined
    if (requirements.authorityRequirement === Authority.Execution) {
      const disjointEntry = supportsConcurrentDisjointPositions(input.strategy)
      const mandateFacts: ExecutionMandateAllocationFacts = {
        accountEquityMicros: BigInt(facts.reconciliation.brokerState.account.equityMicros),
        dailyTradedNotionalMicros: BigInt(facts.reconciliation.riskContext.dailyTradedNotionalMicros),
        maxGrossExposureMicros: BigInt(input.policy.maxGrossExposureMicros),
        maxNetExposureMicros: BigInt(input.policy.maxNetExposureMicros),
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
                        maxOrderNotionalMicros: BigInt(input.policy.maxOrderNotionalMicros),
                        maxSymbolExposureMicros: BigInt(input.policy.maxSymbolExposureMicros),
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
    const effectiveXenonRiskScale: boolean =
      requirements.authorityRequirement === Authority.Execution
        ? requirements.readXenonRiskScale !== undefined
          ? Exit.match(yield* Effect.exit(requirements.readXenonRiskScale()), {
              onFailure: () => false,
              onSuccess: (value) => isXenonTripleRiskRequested(value),
            })
          : isXenonTripleRiskRequested(requirements.xenonRiskScale)
        : false
    const weightValues = Object.values(planningTargetWeights)
    const maxAbsPlanningWeight = weightValues.reduce((max, weight) => Math.max(max, Math.abs(weight)), 0)
    const grossPlanningWeight = weightValues.reduce((sum, weight) => sum + Math.abs(weight), 0)
    const leveragedBounds =
      (maxAbsPlanningWeight > 1 || grossPlanningWeight > 1 + 1e-12) &&
      input.strategy.definition.name === 'jev' &&
      input.strategy.definition.holdingPeriod === 'INTRADAY'
        ? (() => {
            const protocol = strategyTradingProtocol(input.strategy)
            const weights = effectiveProtocolExposureWeights(protocol, effectiveXenonRiskScale)
            return {
              ...(weights.maximumSymbolWeight > 1 ? { maximumSymbolWeight: weights.maximumSymbolWeight } : {}),
              ...(weights.maximumGrossWeight > 1 ? { maximumGrossWeight: weights.maximumGrossWeight } : {}),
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
                maxOrderNotionalMicros: BigInt(input.policy.maxOrderNotionalMicros),
                maxSymbolExposureMicros: BigInt(input.policy.maxSymbolExposureMicros),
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
        precision: {
          quantityIncrementAtoms: input.executionModel.precision.quantityIncrementAtoms,
          priceIncrementMicros: input.executionModel.precision.priceIncrementMicros,
          minimumBuyNotionalMicros: input.executionModel.precision.minimumBuyNotionalMicros,
        },
        ...(leveragedBounds.maximumSymbolWeight === undefined
          ? {}
          : { maximumSymbolWeight: leveragedBounds.maximumSymbolWeight }),
        xenonRiskScale: effectiveXenonRiskScale,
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
