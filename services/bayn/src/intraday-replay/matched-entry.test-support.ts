import { protectedEntryShortEligibility } from '../strategy/runtime-decision'
import { instrumentMarket } from '../instruments'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { Effect, Schema, Result } from 'effect'
import { CycleState } from '../cycle/model'
import { makeInitialCycle } from '../cycle/store/decisions'
import { Authority, KillState, OrderType, TimeInForce } from '../execution/contracts'
import { bindCycleExecutionSession } from '../execution-session'
import { canonicalHashV1Result } from '../hash'
import { decideJevEntry } from '../jev/decision'
import { type nativeJevDecisionEvidence, type nativeJevFixture } from '../jev/native.test-support'
import { compileJevEntry } from '../jev/runtime'
import { BrokerMode, PolicySchema, StateSchema } from '../risk'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { constructExecutionDecision as buildExecutionDecision } from '../shadow-decision'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type QuoteBoundTargetPlannerInput,
} from '../target-planner/index'

type NativeDecisionFixture = Pick<
  ReturnType<typeof nativeJevFixture>,
  'protocol' | 'portfolio' | 'observation' | 'draft'
> & {
  readonly snapshot: import('../market-data/streaming/snapshot').StreamingVerifiedMarketSnapshot
}

export const matchedCommittedDecisionFixture = (
  native: NativeDecisionFixture,
  evidence: ReturnType<typeof nativeJevDecisionEvidence>,
  allocationCapitalMicros = '1',
  pricingSnapshot = native.snapshot,
  maxOpenOrders = 2,
  authorityVersion = 1,
) =>
  Effect.gen(function* () {
    const decision = yield* Effect.fromResult(decideJevEntry(evidence))
    return yield* matchedCommittedTargetFixture(
      native,
      decision,
      allocationCapitalMicros,
      pricingSnapshot,
      maxOpenOrders,
      authorityVersion,
    )
  })

export const matchedCommittedTargetFixture = (
  native: NativeDecisionFixture,
  decision: import('../strategy/runtime-decision').ProtectedEntryTarget,
  allocationCapitalMicros = '1',
  pricingSnapshot = native.snapshot,
  maxOpenOrders = 2,
  authorityVersion = 1,
) =>
  Effect.gen(function* () {
    const compiled = yield* Effect.fromResult(compileJevEntry(decision, native.snapshot, pricingSnapshot))
    const broker = native.portfolio.brokerState
    const shortEntries = protectedEntryShortEligibility(decision)
    const at = decision.decidedAt
    const cycle = { ...makeInitialCycle(native.draft, native.observation.payload.observedAt), state: CycleState.Active }
    const policy = yield* Schema.decodeUnknownEffect(PolicySchema)({
      schemaVersion: 'bayn.execution-risk-policy.v4',
      accountId: broker.account.accountId,
      brokerMode: BrokerMode.Execution,
      allowedSymbols: native.protocol.candidateSymbols,
      allowedOrderTypes: [OrderType.Limit],
      allowedTimeInForce: [TimeInForce.Day, TimeInForce.ImmediateOrCancel],
      maxOrderNotionalMicros: '100000000000',
      maxSymbolExposureMicros: '100000000000',
      maxGrossExposureMicros: '100000000000',
      maxNetExposureMicros: '100000000000',
      maxDailyTradedNotionalMicros: '200000000000',
      maxDailyLossMicros: '1000000000',
      maxDrawdownMicros: '1000000000',
      maxIntentAgeMs: 120_000,
      maxBrokerStateAgeMs: 120_000,
      maxMarketDataAgeMs: 120_000,
      maxAdverseSlippageBps: 100,
      maxOpenOrders,
      decisionTtlMs: 120_000,
    })
    const market = compiled.executionMarketData
    const prices = {
      schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
      signalDate: native.snapshot.manifest.sessionDate,
      observedAt: market.observedAt,
      snapshotId: market.snapshotId,
      snapshotContentHash: market.contentHash,
      priceReference: 'verified-adverse-quote-boundary' as const,
      priceMicros: compiled.priceMicros,
      bidPriceMicros: compiled.bidPriceMicros,
      askPriceMicros: compiled.askPriceMicros,
    }
    const hasCoHeldPositions =
      native.portfolio.concurrentDisjointPositions === true &&
      broker.positions.some((position) => BigInt(position.quantityAtoms) !== 0n)
    const plannerInput: QuoteBoundTargetPlannerInput = {
      schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
      strategyName: 'jev',
      cycleId: cycle.identity.cycleId,
      decisionHash: Result.getOrThrow(canonicalHashV1Result(decision)),
      policyHash: Result.getOrThrow(canonicalHashV1Result(policy)),
      accountId: broker.account.accountId,
      signalDate: native.snapshot.manifest.sessionDate,
      targetWeights: compiled.planningTargetWeights,
      referencePrices: { ...prices, contentHash: Result.getOrThrow(canonicalHashV1Result(prices)) },
      brokerState: broker,
      precision: { ...native.protocol.executionModel.precision, quantityIncrementAtoms: '1' },
      allocationCapitalMicros,
      executionTerms: {
        ...(hasCoHeldPositions ? { executionPurpose: 'disjoint-entry' as const } : {}),
        orderType: OrderType.Limit,
        timeInForce: cashSpotLimitTimeInForce(instrumentMarket(decision.selectedSymbols[0] ?? 'AAPL')),
        priceReference: 'verified-adverse-quote-boundary' as const,
        snapshotId: market.snapshotId,
        snapshotContentHash: market.contentHash,
        maximumBuyQuantityAtoms: compiled.maximumBuyQuantityAtoms,
        maximumSellQuantityAtoms: compiled.maximumSellQuantityAtoms,
        ...(Object.keys(shortEntries).length === 0 ? {} : { equityShortEntries: shortEntries }),
      },
      maximumInputAgeMs: 120_000,
      submissionCutoffAt: cycle.window.submissionCutoffAt,
      observedAt: at,
    }
    const targetPlan = yield* Effect.fromResult(planTargets(plannerInput))
    const executionSession = yield* Effect.fromResult(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: native.snapshot.manifest.sessionDate,
        planningBrokerState: { observedAt: broker.account.observedAt, contentHash: broker.reconciliation.observedHash },
        calendar: native.snapshot.manifest.calendar,
        executionModel: native.protocol.executionModel,
      }),
    )
    const authorityGenerationHash = native.observation.payload.authorityGenerationHash
    const riskContext = {
      authority: {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash: authorityGenerationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: authorityVersion,
        updatedAt: at,
      },
      authorityObservedAt: at,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: broker.account.equityMicros,
      peakEquityMicros: broker.account.equityMicros,
    }
    const riskInputs = yield* Effect.forEach(targetPlan.intentTargets, (target) =>
      Effect.gen(function* () {
        const planned = targetPlan.targets.find((t) => t.symbol === target.symbol)
        const quote = pricingSnapshot.latestQuotes[target.symbol]
        if (planned === undefined || quote === undefined) return yield* Effect.die('Missing target quote')
        const pricing = yield* Effect.fromResult(
          deriveExecutionIntentPricing({
            ...target,
            quantityAtoms: BigInt(target.quantityAtoms),
            referencePriceMicros: BigInt(planned.referencePriceMicros),
            limitSlippageBps: 0n,
          }),
        )
        return {
          symbol: target.symbol,
          notionalLimitMicros: pricing.notionalLimitMicros.toString(),
          limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          state: yield* Schema.decodeUnknownEffect(StateSchema)({
            schemaVersion: 'bayn.paper-risk-state.v2',
            brokerMode: BrokerMode.Execution,
            ...broker,
            ...riskContext,
            marketDataSymbol: target.symbol,
            marketDataHash: market.contentHash,
            executionMarketDataHash: market.contentHash,
            referencePriceMicros: planned.referencePriceMicros,
            expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
            marketDataObservedAt: market.observedAt,
            entryQuote: compiled.entryQuotes[target.symbol],
            ...(shortEntries[target.symbol] === undefined
              ? {}
              : { equityShortEligibility: shortEntries[target.symbol] }),
            executionSession,
            reservedBuyingPowerMicros: '0',
            evaluatedAt: at,
          }),
        }
      }),
    )
    return yield* buildExecutionDecision({
      cycle,
      snapshot: {
        snapshotId: native.snapshot.manifest.snapshotId,
        contentHash: native.snapshot.manifest.contentHash,
        finalizedAt: native.snapshot.manifest.observedAt,
      },
      compiledDecision: decision,
      ...(compiled.decisionMarketData === undefined ? {} : { decisionMarketData: compiled.decisionMarketData }),
      ...(compiled.executionMarketDataRows === undefined
        ? {}
        : { executionMarketDataRows: compiled.executionMarketDataRows }),
      executionMarketData: market,
      plannerInput,
      targetPlan,
      policy,
      riskInputs,
      authorityGenerationHash,
      executionSession,
      riskContext,
    })
  })
