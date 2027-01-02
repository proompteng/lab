import { describe, expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Layer, Logger, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../../broker/identity'
import { makeRuntimeProvenanceResult, makeStrategyProtocolHashResult } from '../../contracts'
import { CycleState } from '../../cycle/model'
import { makeInitialCycle } from '../../cycle/store/decisions'
import { DecisionConstruction } from '../../decision-construction'
import { Authority, KillState, OrderType, RiskOutcome, TimeInForce } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { makeV8PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import { canonicalHashV1Result } from '../../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from '../../jev/batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from '../../jev/batch-evaluation'
import { JevClientLive } from '../../jev/client'
import {
  decideJevEntry,
  jevPlanningTargetWeights,
  prepareJevDecisionEvidence,
  type JevEntryTarget,
} from '../../jev/decision'
import { entryInferenceFixtureLayer } from '../../jev/entry-inference.test-support'
import { jevEntryPriceAllowances } from '../../jev/entry-economics'
import { JevEvaluationStore, makeJevDispatch } from '../../jev/evaluation'
import { maximumFundedBuyQuantities, maximumFundedSellQuantities } from '../../jev/entry-sizing'
import { nativeJevCycleDraft } from '../../jev/native.test-support'
import { JevPurpose } from '../../jev/portfolio'
import {
  activeJevProtocolDocument,
  candidateJevProtocolV61Document,
  jevBehaviorHashForProtocol,
} from '../../jev/protocol'
import { isJevProtocolV52OrNewer, isJevProtocolV56OrNewer, usesTimedAlphaFilter } from '../../jev/protocol-features'
import { compileJevEntry, jevPricingQuery } from '../../jev/runtime'
import { incumbentXenonServingPolicy } from '../../jev/setups/incumbent'
import { jevModel } from '../../jev/contract'
import {
  compileResearchOpeningRangePolicy,
  createOpeningRangeBreakoutSetup,
} from '../../jev/setups/opening-range-breakout/registration'
import { prepareJevTradingSignalBatch, prior1mBarVolumeWholeShares } from '../../jev/trading-signals'
import { executionRiskParityMode } from '../../jev/v47-equity-policy'
import { makeV59Response } from '../../jev/v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from '../../jev/v59-xenon-jev-questions'
import { makeObservedEntryFixture, xenonTestSession } from '../../jev/xenon-observed.test-support'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS,
  TRIPLE_RISK_FLAGS,
} from '../../jev/xenon-risk.test-support'
import { committedTripleRisk } from '../../jev/xenon-capital'
import { IntradaySnapshotPurpose } from '../../market-data/intraday/model'
import { persistIntradayRecordRows } from '../../market-data/intraday/verification'
import { bindCycleExecutionSession } from '../../execution-session'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import {
  constructExecutionDecision,
  constructObserveShadowDecision,
  type ExecutionDecisionInput,
} from '../../shadow-decision'
import {
  decodeCycleDecisionDocument,
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
  executionDecisionLimitSlippageBpsForSymbol,
  makeExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { streamingPricingEvidenceIssues } from '../../shadow-decision-contract/streaming-pricing-verification'
import { makeJevStrategyRuntime } from '../../strategy'
import { priceNumberToMicros } from '../../strategy/execution-model/fixed-point'
import { isShortExitPlan } from '../../strategy/funded-exit-plan'
import { nativeAlphaDecisionFixture } from '../../strategy/intraday-alpha/alpha-decision.test-support'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import {
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  protectedEntryShortEligibility,
} from '../../strategy/runtime-decision'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion } from '../../target-planner/index'
import { streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { fixtureRuntime } from '../../testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../../time'
import { executionMarketDataBinding } from '../intraday-market-data'
import { buildCompiledCycleDecision } from './planning'
import { intradayReferencePrices } from './reference-prices'
import { executionRiskContext, reduceRiskInputs } from './risk-inputs'

const DORMANT_V62_SCHEMA_VERSION = 'bayn.jev.protocol.v62' as const
const PINNED_V61_PROTOCOL_HASH = '24e173bff0adce949b41a4603b266055395c6685fc8a60548d2aa53c538d366e'

const decodeXenonWire = Schema.decodeUnknownSync(V59XenonJevRequestSchema)

const decompressWireBody = (request: {
  readonly body: { readonly _tag: string; readonly body?: Uint8Array }
  readonly headers: Readonly<Record<string, string | undefined>>
}): string => {
  if (request.body._tag !== 'Uint8Array' || request.body.body === undefined) {
    throw new Error('Expected Uint8Array HTTP wire body')
  }
  const bytes =
    request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
  return Buffer.from(bytes).toString('utf8')
}

const makeOrbEntryWirePayload = (wireRequest: Record<string, unknown>, mode: 'APPROVE' | 'VETO') => {
  const questions = wireRequest['questions'] as Record<string, { criteria?: readonly unknown[] }>
  const scoreQuestion = questions['orb_directional_conviction']
  const legend = Object.fromEntries((scoreQuestion?.criteria ?? []).map((desc, idx) => [String(idx), desc]))
  const probs =
    mode === 'APPROVE'
      ? { '0': 0, '1': 0.05, '2': 0.1, '3': 0.35, '4': 0.5 }
      : { '0': 0.3, '1': 0.4, '2': 0.2, '3': 0.1, '4': 0 }
  const score = Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0)
  return {
    model: jevModel,
    answers: {
      orb_evidence_identifiable: { type: 'noul', noul: 0.9 },
      orb_breakout_structure: {
        type: 'choice',
        choice: mode === 'APPROVE' ? 'clean_expansion' : 'choppy_rejection',
        confidence: 0.85,
        probabilities:
          mode === 'APPROVE'
            ? { clean_expansion: 0.75, orderly_followthrough: 0.15, choppy_rejection: 0.05, exhausted_extension: 0.05 }
            : { clean_expansion: 0.1, orderly_followthrough: 0.1, choppy_rejection: 0.7, exhausted_extension: 0.1 },
      },
      orb_directional_conviction: {
        type: 'score',
        score,
        confidence: 0.85,
        probabilities: probs,
        legend,
      },
      orb_false_breakout_risk: { type: 'noul', noul: mode === 'VETO' ? 0.85 : 0.15 },
    },
    usage: { input_tokens: 320, output_tokens: 24 },
  }
}

const makeMockHttpClientLayer = (handler: (parsed: Record<string, unknown>) => Response) => {
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const parsed = JSON.parse(decompressWireBody(request as never)) as Record<string, unknown>
      return HttpClientResponse.fromWeb(request, handler(parsed))
    }),
  )
  return Layer.succeed(HttpClient.HttpClient, http)
}

const makeTwoLegAlphaExecutionInput = async (collars: { readonly QQQ: number; readonly SMH: number }) => {
  let captured: ExecutionDecisionInput | undefined
  const alpha = await nativeAlphaDecisionFixture({
    pureEtf: true,
    snapshot: {
      minutesFromOpen: 30,
      profiles: {
        QQQ: { basePrice: 500, endReturnBps: 200 },
        SMH: { basePrice: 250, endReturnBps: 180 },
        AAPL: { basePrice: 200, endReturnBps: 4000 },
      },
      quoteSpreadBps: 6,
      nanosecondOpeningBarTimestamp: true,
    },
    constructExecution: (input) => {
      captured = input
      return constructExecutionDecision(input)
    },
  })
  if (captured === undefined) throw new Error('Expected nativeAlphaDecisionFixture to invoke constructExecution')
  if (captured.compiledDecision.schemaVersion !== 'bayn.intraday-alpha-target.v3') {
    throw new Error('Expected bayn.intraday-alpha-target.v3 target')
  }
  const entryTarget = captured.compiledDecision
  expect(entryTarget.selectedSymbols).toEqual(['QQQ', 'SMH'])

  const evaluatedAt = captured.plannerInput.observedAt
  const authority = captured.riskContext.authority
  const reconciliation = {
    brokerState: captured.plannerInput.brokerState,
    riskContext: {
      tradingDate: captured.cycle.identity.executionSessionDate,
      authority,
      authorityObservedAt: captured.riskContext.authorityObservedAt,
      unknownMutationCount: captured.riskContext.unknownMutationCount,
      dailyTradedNotionalMicros: captured.riskContext.dailyTradedNotionalMicros,
      dayStartEquityMicros: captured.riskContext.dayStartEquityMicros,
      peakEquityMicros: captured.riskContext.peakEquityMicros,
    },
  }
  const entryQuotes = Object.fromEntries(captured.riskInputs.map((risk) => [risk.symbol, risk.state.entryQuote!]))
  const scalarMax = Math.max(collars.QQQ, collars.SMH)
  const riskInputs = Result.getOrThrow(
    reduceRiskInputs({
      limitSlippageBps: scalarMax,
      limitSlippageBpsBySymbol: collars,
      minimumSellPriceMicros: protectedEntrySellPriceFloors(entryTarget),
      maximumBuyPriceMicros: protectedEntryBuyPriceCeilings(entryTarget),
      entryQuotes,
      executionModel: alpha.policy.sharedProtocol.executionModel,
      reconciliation,
      authorityObservation: { authority, observedAt: captured.riskContext.authorityObservedAt },
      executionSession: captured.executionSession,
      targetPlan: captured.targetPlan,
      snapshotContentHash: captured.executionMarketData!.contentHash,
      executionMarketData: captured.executionMarketData!,
      evaluatedAt,
    }),
  )
  const executionInput: ExecutionDecisionInput = {
    ...captured,
    entryLimitSlippageBps: scalarMax,
    entryLimitSlippageBpsBySymbol: collars,
    riskInputs,
  }
  return { executionInput, captured, entryTarget }
}

const buildCombinedOrbIncumbentTarget = async () => {
  const baseOrb = createOpeningRangeBreakoutSetup({
    candidateSymbols: ['AMD', 'MSFT', 'AAPL'],
    protectiveStopBps: 120,
    profitTargetBps: 240,
  })
  const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true, setup: baseOrb })
  const orbOnlyPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: false, setup: baseOrb })
  const minute = 29
  const baseObservedAt = xenonTestSession.at(minute + 1, 1_000)
  const fixture = makeObservedEntryFixture({
    minute,
    protocolDocument: activeJevProtocolDocument as unknown as Exclude<
      NonNullable<Parameters<typeof makeObservedEntryFixture>[0]>['protocolDocument'],
      undefined
    >,
    shortAllowed: true,
    closeAtMinute: (symbol, t) => {
      if (t <= 14) return t % 2 === 0 ? 100.05 : 99.95
      if (symbol === 'AAPL' && t >= minute - 1) return 100.8 + (t - (minute - 1)) * 0.1
      return 100.0
    },
    transformBar: (bar, t) => {
      if (t <= 14) {
        const close = t % 2 === 0 ? 100.05 : 99.95
        return { ...bar, open: 100.0, high: 100.2, low: 99.8, close, volume: 10_000, vwap: 100.0 }
      }
      if (bar.symbol === 'AAPL' && t >= minute - 1) {
        const close = 100.8 + (t - (minute - 1)) * 0.1
        const open = close - 0.15
        return {
          ...bar,
          open,
          high: close + 0.05,
          low: open - 0.05,
          close,
          volume: 25_000,
          vwap: close,
        }
      }
      return { ...bar, open: 100.0, high: 100.1, low: 99.9, close: 100.0, volume: 8_000, vwap: 100.0 }
    },
    transformQuote: (quote, close) => ({
      ...quote,
      bidPrice: close - 0.01,
      askPrice: close + 0.01,
      bidSize: 500,
      askSize: 500,
      eventAt: utcInstantFromEpochMillis(Date.parse(baseObservedAt) - 200),
      ingestedAt: utcInstantFromEpochMillis(Date.parse(baseObservedAt) - 100),
    }),
  })
  const expiresAt = utcInstantFromEpochMillis(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs)
  const batch = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      servingPolicy: combinedPolicy,
      featureFlags: OBSERVED_ON_FLAGS,
    }),
  )
  const dispatches = batch.plan.candidates.flatMap((entry) =>
    entry.status === JevCandidatePlanStatus.Requested
      ? [
          Result.getOrThrow(
            makeJevDispatch({
              request: entry.request,
              claimedAt: batch.plan.observedAt,
              servingPolicy: combinedPolicy,
            }),
          ),
        ]
      : [],
  )
  const httpLayer = makeMockHttpClientLayer((parsed) => {
    const questions = parsed['questions'] as Record<string, unknown>
    if ('orb_evidence_identifiable' in questions) {
      return Response.json(makeOrbEntryWirePayload(parsed, 'APPROVE'))
    }
    return Response.json(makeV59Response(decodeXenonWire(parsed)))
  })
  const layer = Layer.mergeAll(
    Logger.layer([]),
    JevClientLive(Redacted.make('test-key'), 10_000).pipe(Layer.provide(httpLayer)),
    entryInferenceFixtureLayer,
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('Unexpected abandonment'),
      recordAll: () => Effect.succeed(new Map()),
    }),
    Layer.succeed(JevBatchStore, {
      read: () => Effect.succeed(null),
      pending: () => Effect.succeed([]),
      begin: () => Effect.die('Already admitted'),
      finish: () => Effect.die('Incomplete batch'),
      complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
    }),
  )
  const run = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(batch.plan.observedAt))
      return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, batch, {
        servingPolicy: combinedPolicy,
      })
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
  )
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch, run.result!, batch.plan.observedAt))
  const entryTarget = Result.getOrThrow(
    decideJevEntry(evidence, { servingPolicy: combinedPolicy, featureFlags: OBSERVED_ON_FLAGS }),
  )
  return { fixture, entryTarget, combinedPolicy, orbOnlyPolicy }
}

const buildJevEntryExecutionInputWithCollars = (options: {
  readonly fixture: Awaited<ReturnType<typeof buildCombinedOrbIncumbentTarget>>['fixture']
  readonly entryTarget: JevEntryTarget
  readonly collarBps: number
}) => {
  const { fixture, entryTarget, collarBps } = options
  const { protocol, snapshot, portfolio } = fixture
  if (portfolio.purpose !== JevPurpose.Entry) throw new Error('Expected entry portfolio')
  const symbol = entryTarget.selectedSymbols[0]!
  const plan = entryTarget.exitPolicy.plans[symbol]!
  const short = isShortExitPlan(plan)
  const capMicros = BigInt(
    'minimumEntryPriceMicros' in plan.levels
      ? plan.levels.minimumEntryPriceMicros
      : plan.levels.maximumEntryPriceMicros,
  )
  // Pick a favorable tight native quote well inside the entry cap so 0..5 bp collars never bind the cap.
  const baseUsd = Number(capMicros) / 1_000_000
  const quoteBidUsd = Number((short ? baseUsd + 0.08 : baseUsd - 0.08).toFixed(2))
  const quoteAskUsd = Number((quoteBidUsd + 0.02).toFixed(2))

  const accountId = portfolio.brokerState.account.accountId
  const brokerState = portfolio.brokerState
  const evaluatedAt = utcInstantFromEpochMillis(Date.parse(entryTarget.decidedAt) + 50)
  const draft = nativeJevCycleDraft(protocol, snapshot.manifest.calendar, accountId, 'a'.repeat(64))
  const initialCycle = makeInitialCycle(draft, brokerState.account.observedAt)
  const cycle = {
    ...initialCycle,
    state: CycleState.Active,
    bindings: { ...initialCycle.bindings, snapshotId: snapshot.manifest.snapshotId },
  }
  const riskPolicy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, protocol.universe))
  const policyHash = Result.getOrThrow(canonicalHashV1Result(riskPolicy))
  const decisionHash = Result.getOrThrow(canonicalHashV1Result(entryTarget))
  const decisionBinding = Result.getOrThrow(executionMarketDataBinding(snapshot))
  const decisionRows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      cycle,
      protocol,
      xenonTestSession.calendar,
      evaluatedAt,
      entryTarget.selectedSymbols,
      IntradaySnapshotPurpose.EntryPricing,
    ),
  )
  const pricingRaw = makeIntradayMomentumTestSnapshot(
    protocol,
    { ...pricingQuery, archiveWatermarks: [] },
    Object.fromEntries(entryTarget.selectedSymbols.map((s) => [s, 0])),
  )
  const pricingQuotes = pricingRaw.quotes.map((q) => ({
    ...q,
    bidPrice: quoteBidUsd,
    askPrice: quoteAskUsd,
    bidSize: 5_000,
    askSize: 5_000,
    eventAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 200),
    ingestedAt: utcInstantFromEpochMillis(Date.parse(evaluatedAt) - 100),
  }))
  const pricingSnapshot = streamingFixtureFromRaw({ ...pricingRaw, quotes: pricingQuotes }, pricingQuery).snapshot
  const pricingBinding = Result.getOrThrow(executionMarketDataBinding(pricingSnapshot))
  const pricingRows = Result.getOrThrow(persistIntradayRecordRows(pricingSnapshot))
  const quote = pricingSnapshot.latestQuotes[symbol]!
  const bidStr = Result.getOrThrow(priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')).toString()
  const askStr = Result.getOrThrow(priceNumberToMicros(quote.askPrice, 'ask', 'UP')).toString()
  const bidPriceMicros = { [symbol]: bidStr }
  const askPriceMicros = { [symbol]: askStr }
  const priceMicros = { [symbol]: askStr }
  const entryQuotes = {
    [symbol]: {
      eventAt: quote.eventAt,
      maximumAgeMs:
        pricingBinding.schemaVersion === 'bayn.execution-market-data-binding.v3'
          ? pricingBinding.maximumQuoteAgeMs
          : protocol.maximumQuoteAgeMs,
    },
  }
  const referencePrices = Result.getOrThrow(
    intradayReferencePrices(cycle.identity.executionSessionDate, pricingBinding, {
      priceMicros,
      bidPriceMicros,
      askPriceMicros,
    }),
  )
  const targetWeights = jevPlanningTargetWeights(entryTarget)
  const useRiskParity = usesTimedAlphaFilter(protocol)
  const enforceTargetWeightCap = isJevProtocolV52OrNewer(protocol)
  const leveragedMaximumWeight =
    isJevProtocolV56OrNewer(protocol) && protocol.maximumSymbolWeight > 1 ? protocol.maximumSymbolWeight : undefined
  const maxBuy = Result.getOrThrow(
    maximumFundedBuyQuantities({
      plans: entryTarget.exitPolicy.plans,
      askPriceMicros,
      targetWeights,
      capitalMicros: brokerState.account.equityMicros,
      precision: protocol.executionModel.precision,
      ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
      ...(useRiskParity
        ? {
            sizingMode: executionRiskParityMode(protocol, committedTripleRisk(entryTarget)),
            ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
          }
        : {}),
    }),
  )
  const maxSell = short
    ? Result.getOrThrow(
        maximumFundedSellQuantities({
          plans: entryTarget.exitPolicy.plans,
          bidPriceMicros,
          bidSize: { [symbol]: quote.bidSize },
          targetWeights,
          capitalMicros: brokerState.account.equityMicros,
          precision: protocol.executionModel.precision,
          ...(leveragedMaximumWeight === undefined ? {} : { maximumWeight: leveragedMaximumWeight }),
          ...(isJevProtocolV56OrNewer(protocol)
            ? { collateralCapitalMicros: brokerState.account.buyingPowerMicros }
            : {}),
          ...(useRiskParity
            ? {
                sizingMode: executionRiskParityMode(protocol, committedTripleRisk(entryTarget)),
                ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
              }
            : {}),
        }),
      )
    : { [symbol]: '0' }
  const shortEntries = protectedEntryShortEligibility(entryTarget)
  const executionSession = Result.getOrThrow(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: cycle.identity.executionSessionDate,
      planningBrokerState: {
        observedAt: brokerState.positionsObservedAt,
        contentHash: Result.getOrThrow(reconciledStateHash(brokerState)),
      },
      calendar: xenonTestSession.calendar,
      executionModel: protocol.executionModel,
    }),
  )
  const plannerInput = {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: cycle.identity.strategyName,
    cycleId: cycle.identity.cycleId,
    decisionHash,
    policyHash,
    accountId,
    signalDate: cycle.identity.executionSessionDate,
    targetWeights,
    brokerState,
    referencePrices,
    precision: protocol.executionModel.precision,
    allocationCapitalMicros: brokerState.account.equityMicros,
    executionTerms: {
      executionPurpose: 'disjoint-entry' as const,
      orderType: OrderType.Limit as const,
      timeInForce: TimeInForce.Day as const,
      priceReference: 'verified-adverse-quote-boundary' as const,
      snapshotId: pricingBinding.snapshotId,
      snapshotContentHash: pricingBinding.contentHash,
      maximumBuyQuantityAtoms: maxBuy,
      maximumSellQuantityAtoms: maxSell,
      ...(Object.keys(shortEntries).length === 0 ? {} : { equityShortEntries: shortEntries }),
    },
    maximumInputAgeMs: riskPolicy.maxBrokerStateAgeMs,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
    observedAt: evaluatedAt,
  }
  const targetPlan = Result.getOrThrow(planTargets(plannerInput))
  const authorityGenerationHash = entryTarget.evidence.observation.authorityGenerationHash
  const authorityObservation = {
    authority: {
      schemaVersion: legacyAuthorityStateSchemaVersion,
      generationHash: authorityGenerationHash,
      effective: Authority.Execution,
      maximum: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: evaluatedAt,
    },
    observedAt: evaluatedAt,
  }
  const reconciliation = {
    brokerState,
    riskContext: {
      tradingDate: cycle.identity.executionSessionDate,
      authority: null,
      authorityObservedAt: null,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: brokerState.account.equityMicros,
      peakEquityMicros: brokerState.account.equityMicros,
    },
  }
  const collars = { [symbol]: collarBps }
  const riskInputs = Result.getOrThrow(
    reduceRiskInputs({
      limitSlippageBps: collarBps,
      limitSlippageBpsBySymbol: collars,
      minimumSellPriceMicros: protectedEntrySellPriceFloors(entryTarget),
      maximumBuyPriceMicros: protectedEntryBuyPriceCeilings(entryTarget),
      ...(Object.keys(shortEntries).length === 0 ? {} : { equityShortEntries: shortEntries }),
      entryQuotes,
      executionModel: protocol.executionModel,
      reconciliation,
      authorityObservation,
      executionSession,
      targetPlan,
      snapshotContentHash: pricingBinding.contentHash,
      executionMarketData: pricingBinding,
      evaluatedAt,
    }),
  )
  const input: ExecutionDecisionInput = {
    cycle,
    snapshot: {
      snapshotId: snapshot.manifest.snapshotId,
      contentHash: snapshot.manifest.contentHash,
      finalizedAt: snapshot.manifest.observedAt,
    },
    compiledDecision: entryTarget,
    decisionMarketData: decisionBinding,
    executionMarketData: pricingBinding,
    decisionMarketDataRows: decisionRows,
    executionMarketDataRows: pricingRows,
    plannerInput,
    targetPlan,
    policy: riskPolicy,
    entryLimitSlippageBps: collarBps,
    entryLimitSlippageBpsBySymbol: collars,
    riskInputs,
    authorityGenerationHash,
    riskContext: executionRiskContext(reconciliation, authorityObservation),
    executionSession,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
  }
  return { input, symbol, collars }
}

const makePricingSnapshotForSymbols = (
  fixture: ReturnType<typeof makeScaleFixture>,
  symbols: readonly string[],
  quoteFor: (symbol: string) => {
    readonly bidPrice: number
    readonly askPrice: number
    readonly tradePrice?: number
  },
  pricingAt: string,
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      fixture.draft,
      fixture.protocol,
      fixture.calendar,
      pricingAt,
      symbols,
      IntradaySnapshotPurpose.EntryPricing,
    ),
  )
  const endMs = Date.parse(pricingQuery.rangeEndAt)
  const eventAt = new Date(endMs).toISOString()
  const quotes = symbols.map((symbol) => {
    const base = fixture.snapshot.latestQuotes[symbol]!
    const override = quoteFor(symbol)
    return {
      ...base,
      eventAt,
      ingestedAt: eventAt,
      bidPrice: override.bidPrice,
      askPrice: override.askPrice,
      bidSize: 5_000,
      askSize: 5_000,
    }
  })
  const trades = symbols.flatMap((symbol, symIndex) => {
    const trade = fixture.snapshot.trades.find((entry) => entry.symbol === symbol)!
    const override = quoteFor(symbol)
    const price = override.tradePrice ?? Number(((override.bidPrice + override.askPrice) / 2).toFixed(4))
    return [-2_000, 100].map((relativeMs, index) => {
      const ts = new Date(endMs + relativeMs).toISOString()
      return { ...trade, sourceOffset: String(symIndex * 10 + index + 1), eventAt: ts, ingestedAt: ts, price }
    })
  })
  return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
}

describe('per-symbol entry collar contract verification (PRRT_kwDOLkRLus7LUzuW)', () => {
  test('preserves two distinct native-quote leg collars (2 bp and 5 bp) through public construction and cold verification', async () => {
    const { executionInput, entryTarget } = await makeTwoLegAlphaExecutionInput({ QQQ: 2, SMH: 5 })
    const doc = await Effect.runPromise(constructExecutionDecision(executionInput))
    expect(doc.dispatchable).toBe(true)
    expect(doc.entryLimitSlippageBps).toBe(5)
    expect(doc.entryLimitSlippageBpsBySymbol).toEqual({ QQQ: 2, SMH: 5 })
    expect(executionDecisionLimitSlippageBpsForSymbol(doc, 'QQQ')).toBe(2)
    expect(executionDecisionLimitSlippageBpsForSymbol(doc, 'SMH')).toBe(5)
    expect(executionDecisionLimitSlippageBpsForSymbol({ entryLimitSlippageBps: 5 }, 'QQQ')).toBe(5)
    expect(executionDecisionLimitSlippageBpsForSymbol({ closeLimitSlippageBps: 3 }, 'QQQ')).toBe(3)
    expect(executionDecisionLimitSlippageBpsForSymbol({}, 'QQQ')).toBe(0)

    const qqqIndex = doc.targetPlan.intentTargets.findIndex((t) => t.symbol === 'QQQ')
    const smhIndex = doc.targetPlan.intentTargets.findIndex((t) => t.symbol === 'SMH')
    const qqqIntent = doc.targetPlan.intentTargets[qqqIndex]!
    const smhIntent = doc.targetPlan.intentTargets[smhIndex]!
    const qqqPlanned = doc.targetPlan.targets.find((t) => t.symbol === 'QQQ')!
    const smhPlanned = doc.targetPlan.targets.find((t) => t.symbol === 'SMH')!
    const buyCeilings = protectedEntryBuyPriceCeilings(entryTarget)
    const sellFloors = protectedEntrySellPriceFloors(entryTarget)

    const qqqAt2 = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'QQQ',
        side: qqqIntent.side,
        orderType: qqqIntent.orderType,
        timeInForce: qqqIntent.timeInForce,
        quantityAtoms: BigInt(qqqIntent.quantityAtoms),
        referencePriceMicros: BigInt(qqqPlanned.referencePriceMicros),
        limitSlippageBps: 2n,
        ...(sellFloors['QQQ'] === undefined ? {} : { minimumSellPriceMicros: sellFloors['QQQ'] }),
        ...(buyCeilings['QQQ'] === undefined ? {} : { maximumBuyPriceMicros: buyCeilings['QQQ'] }),
      }),
    )
    const qqqAt5 = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'QQQ',
        side: qqqIntent.side,
        orderType: qqqIntent.orderType,
        timeInForce: qqqIntent.timeInForce,
        quantityAtoms: BigInt(qqqIntent.quantityAtoms),
        referencePriceMicros: BigInt(qqqPlanned.referencePriceMicros),
        limitSlippageBps: 5n,
        ...(sellFloors['QQQ'] === undefined ? {} : { minimumSellPriceMicros: sellFloors['QQQ'] }),
        ...(buyCeilings['QQQ'] === undefined ? {} : { maximumBuyPriceMicros: buyCeilings['QQQ'] }),
      }),
    )
    const smhAt5 = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'SMH',
        side: smhIntent.side,
        orderType: smhIntent.orderType,
        timeInForce: smhIntent.timeInForce,
        quantityAtoms: BigInt(smhIntent.quantityAtoms),
        referencePriceMicros: BigInt(smhPlanned.referencePriceMicros),
        limitSlippageBps: 5n,
        ...(sellFloors['SMH'] === undefined ? {} : { minimumSellPriceMicros: sellFloors['SMH'] }),
        ...(buyCeilings['SMH'] === undefined ? {} : { maximumBuyPriceMicros: buyCeilings['SMH'] }),
      }),
    )
    // Entry caps must NOT bind so 2 bp and 5 bp produce strictly distinct prices and notionals.
    expect(qqqAt2.expectedExecutionPriceMicros).not.toBe(qqqAt5.expectedExecutionPriceMicros)
    expect(qqqAt2.notionalLimitMicros).not.toBe(qqqAt5.notionalLimitMicros)

    expect(doc.deltaRisk[qqqIndex]!.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(doc.deltaRisk[qqqIndex]!.limitPriceMicros).toBe(qqqAt2.expectedExecutionPriceMicros.toString())
    expect(doc.deltaRisk[qqqIndex]!.notionalLimitMicros).toBe(qqqAt2.notionalLimitMicros.toString())
    expect(doc.deltaRisk[smhIndex]!.limitPriceMicros).toBe(smhAt5.expectedExecutionPriceMicros.toString())
    expect(doc.deltaRisk[smhIndex]!.notionalLimitMicros).toBe(smhAt5.notionalLimitMicros.toString())

    // Cold JSON round-trip through public decoders preserves exact contentHash and collars.
    const wire = JSON.parse(JSON.stringify(doc)) as unknown
    const decodedExec = Result.getOrThrow(decodeExecutionDecisionDocument(wire))
    expect(decodedExec.contentHash).toBe(doc.contentHash)
    expect(decodedExec.entryLimitSlippageBpsBySymbol).toEqual({ QQQ: 2, SMH: 5 })
    const decodedCycle = Result.getOrThrow(decodeCycleDecisionDocument(wire))
    expect(decodedCycle.contentHash).toBe(doc.contentHash)
    const { contentHash: _hash, ...material } = doc
    const rebuilt = Result.getOrThrow(makeExecutionDecisionDocument(material))
    expect(rebuilt.contentHash).toBe(doc.contentHash)

    // Reordered JSONB / sell-before-buy key order ({ SMH: 5, QQQ: 2 }) decodes cleanly with identical contentHash.
    const reorderedCollars = { SMH: 5, QQQ: 2 }
    const decodedReordered = Result.getOrThrow(
      decodeExecutionDecisionDocument({
        ...(wire as Record<string, unknown>),
        entryLimitSlippageBpsBySymbol: reorderedCollars,
      }),
    )
    expect(decodedReordered.contentHash).toBe(doc.contentHash)
    expect(decodedReordered.entryLimitSlippageBpsBySymbol).toEqual({ QQQ: 2, SMH: 5 })
    const rebuiltReordered = Result.getOrThrow(
      makeExecutionDecisionDocument({ ...material, entryLimitSlippageBpsBySymbol: reorderedCollars }),
    )
    expect(rebuiltReordered.contentHash).toBe(doc.contentHash)

    // -0 inside entryLimitSlippageBpsBySymbol normalizes canonically to 0 without mutating caller.
    const { executionInput: zeroInput } = await makeTwoLegAlphaExecutionInput({ QQQ: 0, SMH: 5 })
    const zeroDoc = await Effect.runPromise(constructExecutionDecision(zeroInput))
    const { contentHash: _zeroHash, ...zeroMaterial } = zeroDoc
    const negZeroMap = Object.freeze({ QQQ: -0, SMH: 5 })
    const normalized = Result.getOrThrow(
      makeExecutionDecisionDocument({ ...zeroMaterial, entryLimitSlippageBpsBySymbol: negZeroMap }),
    )
    expect(Object.is(normalized.entryLimitSlippageBpsBySymbol?.['QQQ'], 0)).toBe(true)
    expect(Object.is(negZeroMap.QQQ, -0)).toBe(true)
    expect(normalized.contentHash).toBe(zeroDoc.contentHash)
  })

  test('rejects every altered per-symbol collar, scalar max, symbol set, bound, or derived price mutation', async () => {
    const { executionInput, captured } = await makeTwoLegAlphaExecutionInput({ QQQ: 2, SMH: 5 })
    const doc = await Effect.runPromise(constructExecutionDecision(executionInput))
    const { contentHash: _hash, ...material } = doc
    const resign = (override: Record<string, unknown>) =>
      makeExecutionDecisionDocument({ ...structuredClone(material), ...override })

    // Scalar-only construction against per-symbol risk inputs (2 bp + 5 bp) must fail.
    const { entryLimitSlippageBpsBySymbol: _dropCollars, ...executionInputWithoutMap } = executionInput
    const withoutMapResult = await Effect.runPromise(
      Effect.result(
        constructExecutionDecision({
          ...executionInputWithoutMap,
          entryLimitSlippageBps: 5,
        }),
      ),
    )
    expect(Result.isFailure(withoutMapResult)).toBe(true)

    const cases: readonly [string, Record<string, unknown>][] = [
      ['omitted map', { entryLimitSlippageBpsBySymbol: undefined }],
      ['altered QQQ 2->3', { entryLimitSlippageBpsBySymbol: { QQQ: 3, SMH: 5 } }],
      ['altered QQQ 2->5', { entryLimitSlippageBpsBySymbol: { QQQ: 5, SMH: 5 } }],
      ['altered SMH 5->4', { entryLimitSlippageBpsBySymbol: { QQQ: 2, SMH: 4 } }],
      ['lower scalar max 5->4', { entryLimitSlippageBps: 4 }],
      ['higher scalar max 5->6', { entryLimitSlippageBps: 6 }],
      ['omitted scalar max', { entryLimitSlippageBps: undefined }],
      ['dropped symbol', { entryLimitSlippageBpsBySymbol: { SMH: 5 } }],
      ['extra symbol', { entryLimitSlippageBpsBySymbol: { QQQ: 2, SMH: 5, AAPL: 2 } }],
      ['empty map', { entryLimitSlippageBpsBySymbol: {} }],
      [
        'exceeds policy maxAdverseSlippageBps',
        { entryLimitSlippageBps: 26, entryLimitSlippageBpsBySymbol: { QQQ: 2, SMH: 26 } },
      ],
      [
        'exceeds protocol/target limitSlippageBps',
        { entryLimitSlippageBps: 26, entryLimitSlippageBpsBySymbol: { QQQ: 26, SMH: 5 } },
      ],
      ['negative bps', { entryLimitSlippageBpsBySymbol: { QQQ: -1, SMH: 5 } }],
      ['non-integer bps', { entryLimitSlippageBpsBySymbol: { QQQ: 2.5, SMH: 5 } }],
      ['out-of-range bps', { entryLimitSlippageBps: 10_000, entryLimitSlippageBpsBySymbol: { QQQ: 2, SMH: 10_000 } }],
    ]
    for (const [label, override] of cases) {
      const next = { ...structuredClone(material) } as Record<string, unknown>
      for (const [key, value] of Object.entries(override)) {
        if (value === undefined) delete next[key]
        else next[key] = value
      }
      expect(Result.isFailure(makeExecutionDecisionDocument(next)), label).toBe(true)
    }

    // Altered derived leg price, notional, and expectedExecutionPriceMicros must fail.
    const qqqIndex = doc.targetPlan.intentTargets.findIndex((t) => t.symbol === 'QQQ')
    const deltaPriceTampered = structuredClone(material.deltaRisk) as ExecutionDecisionDocument['deltaRisk'][number][]
    deltaPriceTampered[qqqIndex] = {
      ...deltaPriceTampered[qqqIndex]!,
      limitPriceMicros: (BigInt(deltaPriceTampered[qqqIndex]!.limitPriceMicros) + 10_000n).toString(),
    }
    expect(Result.isFailure(resign({ deltaRisk: deltaPriceTampered })), 'altered limitPriceMicros').toBe(true)

    const deltaNotionalTampered = structuredClone(
      material.deltaRisk,
    ) as ExecutionDecisionDocument['deltaRisk'][number][]
    deltaNotionalTampered[qqqIndex] = {
      ...deltaNotionalTampered[qqqIndex]!,
      notionalLimitMicros: (BigInt(deltaNotionalTampered[qqqIndex]!.notionalLimitMicros) + 10_000n).toString(),
    }
    expect(Result.isFailure(resign({ deltaRisk: deltaNotionalTampered })), 'altered notionalLimitMicros').toBe(true)

    const statePriceTampered = structuredClone(material.deltaRisk) as ExecutionDecisionDocument['deltaRisk'][number][]
    statePriceTampered[qqqIndex] = {
      ...statePriceTampered[qqqIndex]!,
      facts: {
        ...statePriceTampered[qqqIndex]!.facts!,
        state: {
          ...statePriceTampered[qqqIndex]!.facts!.state,
          expectedExecutionPriceMicros: (
            BigInt(statePriceTampered[qqqIndex]!.facts!.state.expectedExecutionPriceMicros) + 10_000n
          ).toString(),
        },
      },
    }
    expect(Result.isFailure(resign({ deltaRisk: statePriceTampered })), 'altered expectedExecutionPriceMicros').toBe(
      true,
    )

    // Close plans must reject entryLimitSlippageBpsBySymbol.
    const closeLike = {
      ...structuredClone(material),
      strategyDecision: {
        schemaVersion: 'bayn.execution-flat-target.v1',
        strategyName: captured.cycle.identity.strategyName,
        sessionDate: captured.cycle.identity.executionSessionDate,
        targetWeights: { QQQ: 0, SMH: 0 },
        symbols: ['QQQ', 'SMH'],
        reason: 'mandate-close',
      },
      entryLimitSlippageBps: 5,
      entryLimitSlippageBpsBySymbol: { QQQ: 2, SMH: 5 },
    }
    expect(Result.isFailure(makeExecutionDecisionDocument(closeLike)), 'close plan with entry collars').toBe(true)
  })

  test('forwards #18063 servingPolicy validation options alongside entryLimitSlippageBpsBySymbol', async () => {
    const { fixture, entryTarget, combinedPolicy, orbOnlyPolicy } = await buildCombinedOrbIncumbentTarget()
    const { input, symbol } = buildJevEntryExecutionInputWithCollars({
      fixture,
      entryTarget,
      collarBps: 2,
    })
    const coldTarget = JSON.parse(JSON.stringify(entryTarget)) as JevEntryTarget

    const warmResult = await Effect.runPromise(
      Effect.result(constructExecutionDecision(input, { servingPolicy: combinedPolicy })),
    )
    if (Result.isFailure(warmResult)) {
      throw new Error(`warm construction failed: ${JSON.stringify(warmResult.failure, null, 2)}`)
    }
    const warmDoc = warmResult.success
    const coldInputDoc = await Effect.runPromise(
      constructExecutionDecision({ ...input, compiledDecision: coldTarget }, { servingPolicy: combinedPolicy }),
    )
    expect(warmDoc.dispatchable).toBe(true)
    expect(warmDoc.entryLimitSlippageBps).toBe(2)
    expect(warmDoc.entryLimitSlippageBpsBySymbol).toEqual({ [symbol]: 2 })
    expect(coldInputDoc.contentHash).toBe(warmDoc.contentHash)

    // Verify 2 bp pricing strictly differs from 5 bp pricing (cap is non-binding).
    const intent = warmDoc.targetPlan.intentTargets[0]!
    const planned = warmDoc.targetPlan.targets.find((t) => t.symbol === symbol)!
    const buyCeilings = protectedEntryBuyPriceCeilings(entryTarget)
    const sellFloors = protectedEntrySellPriceFloors(entryTarget)
    const at5 = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol,
        side: intent.side,
        orderType: intent.orderType,
        timeInForce: intent.timeInForce,
        quantityAtoms: BigInt(intent.quantityAtoms),
        referencePriceMicros: BigInt(planned.referencePriceMicros),
        limitSlippageBps: 5n,
        ...(sellFloors[symbol] === undefined ? {} : { minimumSellPriceMicros: sellFloors[symbol] }),
        ...(buyCeilings[symbol] === undefined ? {} : { maximumBuyPriceMicros: buyCeilings[symbol] }),
      }),
    )
    expect(warmDoc.deltaRisk[0]!.limitPriceMicros).not.toBe(at5.expectedExecutionPriceMicros.toString())

    // Cold decoders accept only the authorized combined servingPolicy.
    const coldWire = JSON.parse(JSON.stringify(warmDoc)) as unknown
    expect(Result.isSuccess(decodeExecutionDecisionDocument(coldWire, { servingPolicy: combinedPolicy }))).toBe(true)
    expect(Result.isSuccess(decodeCycleDecisionDocument(coldWire, { servingPolicy: combinedPolicy }))).toBe(true)
    expect(
      Result.isSuccess(
        decodeRegisteredJevExecutionDecisionDocument(coldWire, fixture.protocol, { servingPolicy: combinedPolicy }),
      ),
    ).toBe(true)
    const { contentHash: _hash, ...material } = warmDoc
    expect(Result.isSuccess(makeExecutionDecisionDocument(material, { servingPolicy: combinedPolicy }))).toBe(true)

    for (const wrongOpts of [
      undefined,
      { servingPolicy: incumbentXenonServingPolicy },
      { servingPolicy: orbOnlyPolicy },
    ]) {
      expect(
        Result.isFailure(await Effect.runPromise(Effect.result(constructExecutionDecision(input, wrongOpts)))),
      ).toBe(true)
      expect(Result.isFailure(decodeExecutionDecisionDocument(coldWire, wrongOpts))).toBe(true)
      expect(Result.isFailure(decodeCycleDecisionDocument(coldWire, wrongOpts))).toBe(true)
      expect(
        Result.isFailure(decodeRegisteredJevExecutionDecisionDocument(coldWire, fixture.protocol, wrongOpts)),
      ).toBe(true)
    }

    // Altered collar evidence fails closed under the authorized servingPolicy too.
    const maxAllowed = jevEntryPriceAllowances(fixture.protocol, symbol).limitSlippageBps
    expect(
      Result.isFailure(
        makeExecutionDecisionDocument(
          {
            ...structuredClone(material),
            entryLimitSlippageBps: maxAllowed + 1,
            entryLimitSlippageBpsBySymbol: { [symbol]: maxAllowed + 1 },
          },
          { servingPolicy: combinedPolicy },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        makeExecutionDecisionDocument(
          {
            ...structuredClone(material),
            entryLimitSlippageBps: 5,
            entryLimitSlippageBpsBySymbol: { [symbol]: 5 },
          },
          { servingPolicy: combinedPolicy },
        ),
      ),
    ).toBe(true)
  })

  test('dormant v62 planning forwards per-symbol collars and streamingPricingEvidenceIssues verifies exact 2-leg and mixed collars', async () => {
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      decliningP2: false,
      quotePriceUsd: 100.2,
      barVolume: 500_000,
    })
    const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
    const v61Target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    const symA = v61Target.selectedSymbols[0]!
    const origPlan = v61Target.exitPolicy.plans[symA]!
    const capMicros = BigInt(
      'minimumEntryPriceMicros' in origPlan.levels
        ? origPlan.levels.minimumEntryPriceMicros
        : origPlan.levels.maximumEntryPriceMicros,
    )
    const capUsd = Number(capMicros) / 1_000_000
    // ~1 bp spread -> 2 bp collar, above bar close (no reversal) and below entry cap (non-binding).
    const bidA = Number((capUsd - 0.08).toFixed(2))
    const askA = Number((bidA + 0.01).toFixed(2))
    const pricingAt = new Date(Date.parse(batch.decidedAt) + 10).toISOString()
    const pricingSnapshot = makePricingSnapshotForSymbols(
      fixture,
      [symA],
      () => ({ bidPrice: bidA, askPrice: askA }),
      pricingAt,
    )
    const compiled = Result.getOrThrow(
      compileJevEntry(v61Target, fixture.snapshot, pricingSnapshot, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(compiled.tradeAnchoredDecisions).toBeUndefined()

    // 1) v61 non-regression: omits entryLimitSlippageBpsBySymbol and preserves pinned v61 protocol hash.
    expect(
      Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHashForProtocol(candidateJevProtocolV61Document),
          parameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV61Document)),
          parameterSchemaVersion: candidateJevProtocolV61Document.schemaVersion,
        }),
      ),
    ).toBe(PINNED_V61_PROTOCOL_HASH)
    const captureV61OrV62 = async (isV62: boolean) => {
      const protocol = isV62
        ? ({ ...fixture.protocol, schemaVersion: DORMANT_V62_SCHEMA_VERSION } as unknown as typeof fixture.protocol)
        : fixture.protocol
      const strategy = makeJevStrategyRuntime(
        protocol,
        Result.getOrThrow(
          makeRuntimeProvenanceResult({
            sourceRevision: fixtureRuntime.provenance.sourceRevision,
            image: fixtureRuntime.provenance.image,
            strategy: {
              name: 'jev',
              behaviorHash: jevBehaviorHashForProtocol(fixture.protocol),
              parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
              parameterSchemaVersion: protocol.schemaVersion,
            },
          }),
        ),
      )
      const { brokerState } = fixture.portfolio
      const { account } = brokerState
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(account.accountId, strategy, BrokerEnvironment.Sandbox),
      )
      const evaluatedAt = new Date(Date.parse(v61Target.decidedAt) + 50).toISOString()
      const authority = {
        schemaVersion: legacyAuthorityStateSchemaVersion,
        generationHash: v61Target.evidence.observation.authorityGenerationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: evaluatedAt,
      }
      const reconciliation = {
        brokerState,
        ...(fixture.protectionGroups === undefined ? {} : { protectionGroups: fixture.protectionGroups }),
        report: {
          reconciliation: brokerState.reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        riskContext: {
          tradingDate: fixture.sessionDate,
          authority,
          authorityObservedAt: evaluatedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: account.equityMicros,
          peakEquityMicros: account.equityMicros,
          sessionDrawdown: {
            highWaterEquityMicros: account.equityMicros,
            maxDrawdownBpsFloor: 0,
            priorDenial: false,
          },
        },
      }
      const targetForRun = isV62
        ? ({
            ...v61Target,
            evidence: {
              ...v61Target.evidence,
              observation: {
                ...v61Target.evidence.observation,
                protocol,
              },
            },
          } as unknown as JevEntryTarget)
        : v61Target
      let capturedInput: ExecutionDecisionInput | undefined
      await Effect.runPromise(
        buildCompiledCycleDecision(
          {
            authorityGenerationHash: authority.generationHash,
            cycle: { ...makeInitialCycle(fixture.draft, account.observedAt), state: CycleState.Active },
            executionModel: protocol.executionModel,
            policy,
            reconcile: Effect.succeed(reconciliation),
            strategy,
          },
          { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
          { ...compiled, decision: targetForRun, signalDate: fixture.sessionDate },
          {
            schemaVersion: 'bayn.observe-decision-facts.v2',
            calendar: { value: fixture.calendar },
            reconciliation,
            evaluatedAt,
          },
        ).pipe(
          Effect.provideService(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: (execInput) => {
              capturedInput = execInput
              return Effect.succeed({} as ExecutionDecisionDocument)
            },
          }),
        ),
      )
      if (capturedInput === undefined) throw new Error('Expected buildCompiledCycleDecision to invoke execution')
      return capturedInput
    }

    const v61Input = await captureV61OrV62(false)
    expect(v61Input.entryLimitSlippageBps).toBe(0)
    expect(v61Input.entryLimitSlippageBpsBySymbol).toBeUndefined()

    const v62Input = await captureV61OrV62(true)
    expect(v62Input.entryLimitSlippageBps).toBe(2)
    expect(v62Input.entryLimitSlippageBpsBySymbol).toEqual({ [symA]: 2 })

    // 2) Verify streamingPricingEvidenceIssues on a 2-leg dormant v62 native-quote material (2 bp & 5 bp)
    //    AND reject altered collar evidence.
    const symB = fixture.snapshot.manifest.symbols.find((s) => s !== symA)!
    const twoLegPricing = makePricingSnapshotForSymbols(
      fixture,
      [symA, symB],
      (s) =>
        s === symA
          ? { bidPrice: bidA, askPrice: askA } // 1 bp spread -> 2 bp collar
          : { bidPrice: 100.0, askPrice: 100.05 }, // 5 bp spread -> 5 bp collar
      pricingAt,
    )
    const twoLegBinding = Result.getOrThrow(executionMarketDataBinding(twoLegPricing))
    const twoLegRows = Result.getOrThrow(persistIntradayRecordRows(twoLegPricing))
    const qA = twoLegPricing.latestQuotes[symA]!
    const qB = twoLegPricing.latestQuotes[symB]!
    const bidAM = Result.getOrThrow(priceNumberToMicros(qA.bidPrice, 'bid', 'DOWN')).toString()
    const askAM = Result.getOrThrow(priceNumberToMicros(qA.askPrice, 'ask', 'UP')).toString()
    const bidBM = Result.getOrThrow(priceNumberToMicros(qB.bidPrice, 'bid', 'DOWN')).toString()
    const askBM = Result.getOrThrow(priceNumberToMicros(qB.askPrice, 'ask', 'UP')).toString()
    const v62Protocol = { ...fixture.protocol, schemaVersion: DORMANT_V62_SCHEMA_VERSION }
    const v62TwoLegMaterial = {
      ...v62Input,
      createdAt: pricingAt,
      bindings: {
        strategyName: 'jev',
        executionMarketData: twoLegBinding,
      },
      executionMarketDataRows: twoLegRows,
      riskPolicy: v62Input.policy,
      deltaRisk: [],
      strategyDecision: {
        ...v62Input.compiledDecision,
        selectedSymbols: [symA, symB],
        exitPolicy: {
          ...(v62Input.compiledDecision as JevEntryTarget).exitPolicy,
          plans: {
            [symA]: origPlan,
            [symB]: {
              ...origPlan,
              symbol: symB,
              levels: {
                ...origPlan.levels,
                stopPriceMicros: '95000000',
                profitLimitPriceMicros: '110000000',
              },
            },
          },
        },
        evidence: {
          ...(v62Input.compiledDecision as JevEntryTarget).evidence,
          observation: {
            ...(v62Input.compiledDecision as JevEntryTarget).evidence.observation,
            protocol: v62Protocol,
          },
        },
      },
      plannerInput: {
        ...v62Input.plannerInput,
        referencePrices: {
          schemaVersion: 'bayn.intraday-snapshot-reference-prices.v1',
          bidPriceMicros: { [symA]: bidAM, [symB]: bidBM },
          askPriceMicros: { [symA]: askAM, [symB]: askBM },
          priceMicros: { [symA]: askAM, [symB]: askBM },
        },
      },
      targetPlan: {
        ...v62Input.targetPlan,
        intentTargets: [
          { ...v62Input.targetPlan.intentTargets[0]!, symbol: symA },
          { ...v62Input.targetPlan.intentTargets[0]!, symbol: symB },
        ],
      },
      entryLimitSlippageBps: 5,
      entryLimitSlippageBpsBySymbol: { [symA]: 2, [symB]: 5 },
    }
    expect(streamingPricingEvidenceIssues(v62TwoLegMaterial as never)).toEqual([])
    expect(
      streamingPricingEvidenceIssues({
        ...v62TwoLegMaterial,
        entryLimitSlippageBpsBySymbol: { [symA]: 5, [symB]: 5 },
      } as never),
    ).toMatchObject([{ path: ['entryLimitSlippageBpsBySymbol', symA] }])
    expect(
      streamingPricingEvidenceIssues({
        ...v62TwoLegMaterial,
        entryLimitSlippageBps: 4,
      } as never),
    ).toMatchObject([{ path: ['entryLimitSlippageBps'] }])
    expect(
      streamingPricingEvidenceIssues({
        ...v62TwoLegMaterial,
        entryLimitSlippageBpsBySymbol: undefined,
      } as never),
    ).toMatchObject([
      { path: ['entryLimitSlippageBpsBySymbol', symA] },
      { path: ['entryLimitSlippageBpsBySymbol', symB] },
    ])

    // 3) Mixed trade-anchored (0 bp) + tight-quoted (3 bp) v62 basket in streamingPricingEvidenceIssues.
    const wideBid = 99.6
    const wideAsk = 100.4 // 80 bp wide quote triggers trade-anchored entry
    const tightBid = 99.99
    const tightAsk = 100.02 // whole-cent 3 bp tight spread -> 3 bp collar
    const mixedPricing = makePricingSnapshotForSymbols(
      fixture,
      [symA, symB],
      (s) =>
        s === symA
          ? { bidPrice: wideBid, askPrice: wideAsk, tradePrice: 100.0 }
          : { bidPrice: tightBid, askPrice: tightAsk },
      pricingAt,
    )
    const mixedBinding = Result.getOrThrow(executionMarketDataBinding(mixedPricing))
    const mixedRows = Result.getOrThrow(persistIntradayRecordRows(mixedPricing))
    const anchoredQuoteA = mixedPricing.latestQuotes[symA]!
    const tradeA = mixedPricing.trades.filter((t) => t.symbol === symA).at(-1)!
    const anchoredPriceA = Result.getOrThrow(priceNumberToMicros(tradeA.price, 'trade', 'NEAREST'))
    const anchoredPlanA = {
      ...origPlan,
      levels: {
        ...origPlan.levels,
        stopPriceMicros: '95000000',
        profitLimitPriceMicros: '110000000',
      },
    }
    const tightQuoteB = mixedPricing.latestQuotes[symB]!
    const bidTightBM = Result.getOrThrow(priceNumberToMicros(tightQuoteB.bidPrice, 'bid', 'DOWN')).toString()
    const askTightBM = Result.getOrThrow(priceNumberToMicros(tightQuoteB.askPrice, 'ask', 'UP')).toString()
    const bidWideAM = Result.getOrThrow(priceNumberToMicros(anchoredQuoteA.bidPrice, 'bid', 'DOWN'))
    // Trade-anchored LONG entry caps ask at anchored limit (trade + offset, computed by evaluateTradeAnchoredEntryPrice).
    const { evaluateTradeAnchoredEntryPrice, TradeAnchoredEntrySide } = await import('../../jev/trade-anchored-entry')
    const { v59XenonTradeAnchoredEntryPolicy } = await import('../../jev/v47-equity-policy')
    const decisionBarA = fixture.snapshot.bars
      .filter((b) => b.symbol === symA)
      .find(
        (b) =>
          Date.parse(b.eventAt) ===
          Date.parse(v61Target.evidence.observation.manifest['rangeEndAt'] as string) - 60_000,
      )!
    const anchoredEval = evaluateTradeAnchoredEntryPrice({
      policy: v59XenonTradeAnchoredEntryPolicy,
      observation: {
        symbol: symA,
        side: TradeAnchoredEntrySide.Long,
        feed: mixedPricing.manifest.feed,
        observedAt: mixedPricing.manifest.observedAt,
        quote: {
          bidPriceMicros: bidWideAM.toString(),
          askPriceMicros: Result.getOrThrow(priceNumberToMicros(anchoredQuoteA.askPrice, 'ask', 'UP')).toString(),
          eventAt: anchoredQuoteA.eventAt,
          ...(anchoredQuoteA.ingestedAt === undefined ? {} : { ingestedAt: anchoredQuoteA.ingestedAt }),
        },
        freshTrade: {
          priceMicros: anchoredPriceA.toString(),
          eventAt: tradeA.eventAt,
          ...(tradeA.ingestedAt === undefined ? {} : { ingestedAt: tradeA.ingestedAt }),
        },
        completedBarClosePriceMicros: Result.getOrThrow(
          priceNumberToMicros(decisionBarA.close, 'close', 'NEAREST'),
        ).toString(),
        prior1mVolumeShares: prior1mBarVolumeWholeShares(decisionBarA.volume),
        stopPriceMicros: anchoredPlanA.levels.stopPriceMicros,
        takeProfitPriceMicros: anchoredPlanA.levels.profitLimitPriceMicros,
      },
    })
    expect(anchoredEval.admitted).toBe(true)
    const anchoredAskMicros = anchoredEval.entryLimitPriceMicros!
    const v62MixedMaterial = {
      ...v62TwoLegMaterial,
      bindings: {
        ...v62TwoLegMaterial.bindings,
        executionMarketData: mixedBinding,
      },
      executionMarketDataRows: {
        ...mixedRows,
        trailing5sTradeBuckets: { [symA]: null },
      },
      strategyDecision: {
        ...v62TwoLegMaterial.strategyDecision,
        exitPolicy: {
          ...v62TwoLegMaterial.strategyDecision.exitPolicy,
          plans: {
            ...v62TwoLegMaterial.strategyDecision.exitPolicy.plans,
            [symA]: anchoredPlanA,
          },
        },
      },
      plannerInput: {
        ...v62TwoLegMaterial.plannerInput,
        referencePrices: {
          schemaVersion: 'bayn.intraday-snapshot-reference-prices.v1',
          bidPriceMicros: {
            [symA]: (bidWideAM > BigInt(anchoredAskMicros) ? BigInt(anchoredAskMicros) : bidWideAM).toString(),
            [symB]: bidTightBM,
          },
          askPriceMicros: { [symA]: anchoredAskMicros, [symB]: askTightBM },
          priceMicros: { [symA]: anchoredAskMicros, [symB]: askTightBM },
        },
      },
      entryLimitSlippageBps: 3,
      entryLimitSlippageBpsBySymbol: { [symA]: 0, [symB]: 3 },
    }
    expect(streamingPricingEvidenceIssues(v62MixedMaterial as never)).toEqual([])
    expect(
      streamingPricingEvidenceIssues({
        ...v62MixedMaterial,
        entryLimitSlippageBpsBySymbol: { [symA]: 2, [symB]: 3 },
      } as never),
    ).toMatchObject([{ path: ['entryLimitSlippageBpsBySymbol', symA] }])
    expect(
      streamingPricingEvidenceIssues({
        ...v62MixedMaterial,
        entryLimitSlippageBpsBySymbol: { [symA]: 0, [symB]: 5 },
      } as never),
    ).toMatchObject([{ path: ['entryLimitSlippageBpsBySymbol', symB] }])
  })
})
