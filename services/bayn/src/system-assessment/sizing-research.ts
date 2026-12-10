import { Effect, Option, Result, Schema, Stream } from 'effect'

import { AccountingInventorySide, prepareAccounting } from '../accounting/domain'
import { MarketCalendarObservationSchema, OrderSide as AlpacaOrderSide } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment } from '../broker/identity'
import { fillObservation, orderObservation } from '../broker/observations'
import { decodeRegisteredJevExecutionCycleClosureResult } from '../db/execution-cycle-closure'
import {
  isBracketProtection,
  isOcoProtection,
  OrderSide,
  OrderType,
  ResearchCapitalGrantGenerationSchema,
  type Order,
} from '../execution/contracts'
import { clientOrderIdForIntentId } from '../execution/intents/domain'
import { makeEventResult, mutationIdResult } from '../execution/mutations/decisions'
import { MutationEventType } from '../execution/mutations/model'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { InferenceRateCardSchema } from '../inference-costs'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  BacktestBuildEvidenceSchema,
  BacktestInputV13Schema,
  backtestBrokerEvidenceConfig,
  backtestComparisonInput,
  equityStopEvidenceIssues,
  reproduceRegisteredJevBacktest,
} from '../intraday-replay/backtest'
import { simulatedReplayBrokerOrderId, type ReplayBrokerOrder } from '../intraday-replay/broker'
import { restoreReplayBrokerCheckpoint, type ReplayBrokerCheckpoint } from '../intraday-replay/broker-checkpoint'
import { type EquityExecutionTape, readEquityExecutionTape } from '../intraday-replay/equity-execution-tape'
import {
  ControlStudyOpeningSchema,
  ControlStudyPlanSchema,
  verifyControlStudyOpening,
} from '../intraday-replay/control-binding'
import { registeredStrategyReplayInferenceTariff } from '../intraday-replay/inference-costs'
import { ReplayInferenceCallSchema } from '../intraday-replay/inference-timing'
import { validateReplayBatchInferenceCalls, validateRetainedReplayCalls } from '../intraday-replay/recorded-inference'
import { makeReplayResearchMandate, verifyReplayAuthorityGenerations } from '../intraday-replay/runtime'
import { validateBacktestSourceReceipt } from '../intraday-replay/source'
import { JevResearchPolicy } from '../jev/acceptance'
import { decodeJevBatchPlan, decodeJevBatchResult, JevBatchPlanVersion } from '../jev/batch'
import { validateOperatingCostWindow } from '../operating-cost-window'
import { IsoDateSchema, NonNegativeIntegerSchema, Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import {
  decodeRegisteredJevExecutionDecisionDocument,
  isSnapshotExecutionMarketDataBinding,
  type ExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { ReplayEntrySizingControlSchema, resolveSessionRuleCutoffEpochMs } from '../target-planner/entry-sizing-control'
import { TargetPlanStatus } from '../target-planner/model'
import {
  evaluateReplayFreshAnchor,
  extractJevEntryDefiningBar,
  isReplayFreshAnchorGateActive,
  ReplayFreshAnchorControlSchema,
  resolveFreshAnchorStopWitnessFromFacts,
  type FreshAnchorWitnessClosureFact,
  type FreshAnchorWitnessFillFact,
  type FreshAnchorWitnessProtection,
} from '../target-planner/fresh-anchor-control'
import {
  ReplayFreshAnchorEvidenceSchema,
  toFreshAnchorReconciliationFact,
} from '../intraday-replay/fresh-anchor-witness'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { qualificationCalendar } from './calendar'
import {
  ConditionalStatisticalPlanSchema,
  ConditionalStatisticalSupportSchema,
  conditionalConfidence,
  validateConditionalStatisticalPlan,
} from './conditional-confidence'
import { CostAllocationPlanSchema, validateCostAllocationPlans } from './cost-allocation'
import { costAttributionRule } from './cost-attribution'
import { decisionAdmissionWitnesses, indexDecisionAdmissionMutations } from './decision-admissions'
import { SystemAssessmentError } from './economics'
import { resolveExecutionOrderTerms } from './execution-order-terms'
import {
  executionOrderPlans,
  executionPositionDirections,
  ProtectionIntentEvidenceSchema,
  type ExecutionOrderPlan,
} from './execution-plans'
import { ReplaySessionCostEvidenceSchema, reproduceScopedReplayEconomics } from './latency-economics'
import { PreparedAlphaSystemRegistrationSchema } from './policy'
import {
  ReplayExecutionReceiptSchema,
  sizingReplayImagePolicy,
  type SizingReplayObservationTarget,
} from './replay-execution'
import { RetainedSystemSourceCutSchema } from './source-cut'
import {
  ResearchStrategyBindingSchema,
  ResearchStrategyEngine,
  validateResearchStrategyBinding,
  type ResearchStrategyBinding,
} from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const { fields: replay } = BacktestInputV13Schema
const ScenarioSchema = Schema.Struct({
  marketSources: replay.source.fields.marketSources,
  usesEquityExecutionTape: Schema.Boolean,
  assumptions: replay.assumptions,
  cadence: replay.cadence,
  fractionalTrading: replay.fractionalTrading,
  inferenceMode: Schema.Literals(['measured-providers', 'retained-responses']),
  maximumCalls: replay.inference.members[0].fields.maximumCalls,
  jevInstructionsHash: Sha256Schema,
})
const ArmSchema = Schema.Struct({
  strategyBinding: ResearchStrategyBindingSchema,
  build: replay.build,
  accountBindingHash: Sha256Schema,
  inferenceRateCard: InferenceRateCardSchema,
})
const RegistrationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-sizing-research-registration.v1'),
  registeredAt: UtcInstantSchema,
  attemptIndex: PreparedAlphaSystemRegistrationSchema.fields.attemptIndex,
  calendar: MarketCalendarObservationSchema,
  scenario: ScenarioSchema,
  sizeOnlyEntrySizingControl: ReplayEntrySizingControlSchema,
  candidateFreshAnchorControl: Schema.optionalKey(ReplayFreshAnchorControlSchema),
  opening: Schema.Struct({ ...ControlStudyPlanSchema.fields.candidate.fields, build: replay.build }),
  policies: Schema.Struct({ [Candidate]: ArmSchema, [Incumbent]: ArmSchema, [SizeOnly]: ArmSchema }),
  costAllocationPlans: Schema.Array(CostAllocationPlanSchema),
  statisticalPlan: Schema.Struct({
    ...ConditionalStatisticalPlanSchema.fields,
    supports: Schema.Array(
      Schema.Struct({ ...ConditionalStatisticalSupportSchema.fields, policy: Schema.Literals(policies) }),
    ),
  }),
})
const ArmEvidenceSchema = Schema.Struct({ reportFileHash: Sha256Schema, costs: ReplaySessionCostEvidenceSchema })
const EvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-sizing-research-evidence.v1'),
  registration: RegistrationSchema,
  asOf: UtcInstantSchema,
  sourceReceiptHash: Sha256Schema,
  openingFileHash: Sha256Schema,
  evidence: Schema.Struct({
    [Candidate]: ArmEvidenceSchema,
    [Incumbent]: ArmEvidenceSchema,
    [SizeOnly]: ArmEvidenceSchema,
  }),
})

const { jevInstructionsHash: _instructions, replicate: _replica, ...comparisonFields } = replay
const Completion = Schema.Struct({
  completion: Schema.Literals(['COMPLETE', 'INCOMPLETE']),
  issues: Schema.Array(Schema.String),
})
const ComparisonInputSchema = Schema.Struct({
  ...comparisonFields,
  latencyStress: Schema.Null,
  alphaBaselinePreparations: Schema.Tuple([]),
  regularSessionReporting: Schema.Literal(true),
})
// Check the hash of the entire native report before projecting the fields used here.
const ReportPassLogSchema = Schema.Struct({
  file: Schema.Literal('passes.ndjson.gz'),
  encoding: Schema.Literal('gzip-members-json-lines-order-execution-deltas-v1'),
  sha256: Sha256Schema,
  records: NonNegativeIntegerSchema,
})
const ReportSchema = Schema.Struct({
  ...Completion.fields,
  schemaVersion: Schema.Literal('bayn.backtest-report.v11'),
  evidenceMode: Schema.Literal('simulated-production-execution'),
  comparisonInput: Schema.Unknown,
  comparisonInputHash: Sha256Schema,
  sourceReceiptHash: Sha256Schema,
  replayReplicate: replay.replicate,
  runId: Sha256Schema,
  build: BacktestBuildEvidenceSchema,
  brokerState: Schema.Unknown,
  brokerCheckpoint: Schema.Unknown,
  jevInstructions: Schema.Struct({ document: Schema.Unknown, contentHash: Sha256Schema }),
  batches: Schema.Array(Schema.Struct({ plan: Schema.Unknown, result: Schema.Unknown })),
  authorityGenerations: Schema.Array(ResearchCapitalGrantGenerationSchema).check(Schema.isMinLength(1)),
  decisions: Schema.Array(Schema.Unknown),
  closingDecisions: Schema.Array(Schema.Unknown),
  protectionIntents: Schema.Array(ProtectionIntentEvidenceSchema),
  mutations: RetainedSystemSourceCutSchema.fields.mutations,
  decisionAdmissions: RetainedSystemSourceCutSchema.fields.decisionAdmissions,
  freshAnchorEvidence: Schema.optionalKey(ReplayFreshAnchorEvidenceSchema),
  executableSha256: Schema.optionalKey(Sha256Schema),
  passLog: Schema.optionalKey(ReportPassLogSchema),
  inference: Schema.Struct({
    definition: replay.inference,
    calls: Schema.Array(ReplayInferenceCallSchema),
    providerDispatchCount: NonNegativeIntegerSchema,
    retainedCallCount: NonNegativeIntegerSchema,
  }),
  sessions: Schema.Array(Schema.Struct({ ...Completion.fields, sessionDate: IsoDateSchema })).check(
    Schema.isMinLength(1),
  ),
})

export type SizingPolicy = (typeof policies)[number]
type SizingReport = typeof ReportSchema.Type
type SizingComparisonInput = typeof ComparisonInputSchema.Type
type SizingArm = typeof ArmSchema.Type
type ReproducedSizingBacktest = Result.Result.Success<ReturnType<typeof reproduceRegisteredJevBacktest>>

const fail = (message: string) => Result.fail(new SystemAssessmentError({ message }))
const bindOpeningRisk = (
  expected: typeof RegistrationSchema.Type.opening,
  opening: typeof ControlStudyOpeningSchema.Type,
  evidenceSha256: string,
  openAt: string,
) =>
  Result.gen(function* () {
    const { inputs } = opening
    const { policyHash } = yield* verifyControlStudyOpening(opening, expected, openAt)
    if (
      opening.broker.environment !== BrokerEnvironment.Sandbox ||
      !canonicalJsonEqualV1(opening.build, expected.build) ||
      inputs.portfolio.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n) ||
      BigInt(inputs.dayStartEquityMicros) <= 0n ||
      BigInt(inputs.peakEquityMicros) < BigInt(inputs.dayStartEquityMicros)
    )
      return yield* fail('Sizing research requires the preregistered, reconciled physical opening and risk budgets')
    return {
      accountId: expected.broker.accountId,
      policyHash,
      evidenceSha256,
      observedAt: inputs.observedAt,
      dayStartEquityMicros: inputs.dayStartEquityMicros,
      peakEquityMicros: inputs.peakEquityMicros,
      dailyTradedNotionalMicros: '0',
    }
  })

const expectedPlanRequestHash = (plan: ExecutionOrderPlan, clientOrderId: string) =>
  Result.gen(function* () {
    const notionalLimitMicros =
      plan.protectionIntent !== null
        ? plan.protectionIntent.plan.notionalLimitMicros
        : plan.document.deltaRisk[plan.document.orderedIntentIds.indexOf(plan.intentId)]?.notionalLimitMicros
    if (notionalLimitMicros === undefined) return yield* fail('Native execution plan lacks sealed notional limit terms')
    const request = yield* Result.mapError(
      orderRequestBody({
        clientOrderId,
        symbol: plan.target.symbol,
        side: plan.target.side,
        orderType: plan.target.orderType,
        timeInForce: plan.target.timeInForce,
        quantityAtoms: plan.target.quantityAtoms,
        limitPriceMicros: plan.risk.limitPriceMicros,
        notionalLimitMicros,
        ...(plan.risk.protection === undefined ? {} : { protection: plan.risk.protection }),
      }),
      (cause) => new SystemAssessmentError({ message: 'Native execution plan violates order request contract', cause }),
    )
    return yield* Result.mapError(
      canonicalHashV1Result(request),
      (cause) => new SystemAssessmentError({ message: 'Native execution order request could not be hashed', cause }),
    )
  })

const replayOrderReceipt = (entry: ReplayBrokerOrder, plan: ExecutionOrderPlan) =>
  Result.gen(function* () {
    const contentHash = yield* Result.mapError(
      canonicalHashV1Result(entry.order),
      (cause) => new SystemAssessmentError({ message: 'Replay broker order could not be hashed', cause }),
    )
    const event = yield* Result.mapError(
      orderObservation(
        entry.order,
        { requestId: 'replay', status: 200, contentHash, observedAt: entry.order.observedAt },
        plan.intentId,
      ),
      (cause) => new SystemAssessmentError({ message: 'Replay broker order failed domain normalization', cause }),
    )
    if (event._tag !== 'Order') return yield* fail('Replay broker order normalization returned an unexpected event')
    return {
      intentId: plan.intentId,
      decisionId: plan.decisionId,
      authorityGenerationHash: plan.document.bindings.authorityGenerationHash,
      order: event.order,
    }
  })

const verifyReplayOrderAuthority = (input: {
  readonly policy: SizingPolicy
  readonly arm: SizingArm
  readonly binding: ResearchStrategyBinding
  readonly report: SizingReport
  readonly prepared: ReproducedSizingBacktest
  readonly source: SizingComparisonInput['source']
  readonly checkpoint: ReplayBrokerCheckpoint
  readonly entrySizingControl: SizingComparisonInput['entrySizingControl']
  readonly freshAnchorControl: SizingComparisonInput['freshAnchorControl']
  readonly admissionObservedAsOf: string
}) =>
  Result.gen(function* () {
    const {
      policy,
      arm,
      binding,
      report,
      prepared,
      source,
      checkpoint,
      entrySizingControl,
      freshAnchorControl,
      admissionObservedAsOf,
    } = input
    if (prepared.openingRisk === undefined)
      return yield* fail(`${policy} replay lacks retained opening risk policy identity`)
    const sourceManifestHash = yield* Result.mapError(
      canonicalHashV1Result(source),
      (cause) => new SystemAssessmentError({ message: `${policy} source manifest could not be hashed`, cause }),
    )
    const mandate = yield* Result.mapError(
      makeReplayResearchMandate({
        runId: prepared.runId,
        activation: arm.build,
        strategy: {
          ...prepared.policyIdentity.strategy,
          protocolHash: binding.protocolHash,
        },
        broker: {
          accountId: prepared.identity.accountId,
          identityHash: prepared.identity.identityHash,
        },
        riskPolicyHash: prepared.openingRisk.riskPolicyHash,
      }),
      (cause) => new SystemAssessmentError({ message: `${policy} replay mandate could not be reproduced`, cause }),
    )
    const { generations, authorizedGenerationHashes } = yield* Result.mapError(
      verifyReplayAuthorityGenerations(mandate, report.authorityGenerations),
      (cause) =>
        new SystemAssessmentError({
          message: `${policy} replay authority generations do not descend from the registered arm and run`,
          cause,
        }),
    )

    const batchProtocolHash = yield* Result.mapError(
      canonicalHashV1Result(prepared.protocol),
      (cause) => new SystemAssessmentError({ message: `${policy} protocol hash failed`, cause }),
    )
    const batchesById = new Map<
      string,
      {
        readonly plan: Result.Result.Success<ReturnType<typeof decodeJevBatchPlan>>
        readonly result: Result.Result.Success<ReturnType<typeof decodeJevBatchResult>> | null
      }
    >()
    const batchResults: (Result.Result.Success<ReturnType<typeof decodeJevBatchResult>> | null)[] = []
    for (const { plan: rawPlan, result: rawResult } of report.batches) {
      const plan = yield* Result.mapError(
        decodeJevBatchPlan(rawPlan),
        (cause) => new SystemAssessmentError({ message: `${policy} batch plan failed contract decoding`, cause }),
      )
      if (
        batchesById.has(plan.batchId) ||
        plan.schemaVersion !== JevBatchPlanVersion.V8 ||
        plan.protocolHash !== batchProtocolHash ||
        !authorizedGenerationHashes.has(plan.authorityGenerationHash) ||
        plan.observedAt < checkpoint.state.createdAt ||
        plan.observedAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} batch differs from the registered Jev protocol, authority generation or window`)
      const result =
        rawResult === null
          ? null
          : yield* Result.mapError(
              decodeJevBatchResult(plan, rawResult),
              (cause) =>
                new SystemAssessmentError({ message: `${policy} batch result failed contract decoding`, cause }),
            )
      if (result !== null && (result.completedAt < plan.observedAt || result.completedAt > checkpoint.observedAt))
        return yield* fail(`${policy} batch completion falls outside the replay window`)
      batchesById.set(plan.batchId, { plan, result })
      batchResults.push(result)
    }
    yield* Result.mapError(
      validateReplayBatchInferenceCalls(batchResults, report.inference.calls),
      (cause) =>
        new SystemAssessmentError({ message: `${policy} batch inference calls differ from recorded calls`, cause }),
    )

    const decisions = yield* Result.all(
      report.decisions.map((raw) =>
        Result.mapError(
          decodeRegisteredJevExecutionDecisionDocument(raw, prepared.protocol),
          (cause) =>
            new SystemAssessmentError({
              message: `${policy} decision failed registered Jev contract verification`,
              cause,
            }),
        ),
      ),
    )
    const closingDecisions = yield* Result.all(
      report.closingDecisions.map((raw) =>
        Result.mapError(
          decodeRegisteredJevExecutionCycleClosureResult(raw, prepared.protocol),
          (cause) =>
            new SystemAssessmentError({
              message: `${policy} closing decision failed registered Jev contract verification`,
              cause,
            }),
        ),
      ),
    )

    const seenDecisionIds = new Set<string>()
    const validateDecisionBindings = (document: ExecutionDecisionDocument) =>
      Result.gen(function* () {
        if (seenDecisionIds.has(document.contentHash))
          return yield* fail(`${policy} contains duplicate native decision content hashes`)
        seenDecisionIds.add(document.contentHash)
        if (
          document.bindings.accountId !== prepared.identity.accountId ||
          !authorizedGenerationHashes.has(document.bindings.authorityGenerationHash) ||
          document.bindings.strategyName !== 'jev' ||
          document.bindings.strategyProtocolHash !== binding.protocolHash ||
          document.bindings.policyHash !== prepared.openingRisk?.riskPolicyHash ||
          document.createdAt < checkpoint.state.createdAt ||
          document.createdAt > checkpoint.observedAt ||
          (document.bindings.riskContext !== undefined &&
            BigInt(document.bindings.riskContext.peakEquityMicros) <
              BigInt(prepared.openingRisk?.peakEquityMicros ?? '0'))
        )
          return yield* fail(`${policy} decision differs from its registered arm, run, authority or opening risk`)
        for (const marketBinding of [document.bindings.decisionMarketData, document.bindings.executionMarketData]) {
          if (marketBinding === undefined || !isSnapshotExecutionMarketDataBinding(marketBinding)) continue
          if (
            marketBinding.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
            marketBinding.streaming.runId !== prepared.runId ||
            marketBinding.streaming.sourceManifestHash !== sourceManifestHash ||
            !canonicalJsonEqualV1(marketBinding.streaming.deliveryModel, source.deliveryModel) ||
            !canonicalJsonEqualV1(marketBinding.streaming.marketSources, source.marketSources)
          )
            return yield* fail(`${policy} decision market data does not bind this replay run and source capture`)
        }
      })

    const entryDecisionsById = new Map<string, ExecutionDecisionDocument>()
    const pendingExitDocuments: ExecutionDecisionDocument[] = []
    for (const document of decisions) {
      yield* validateDecisionBindings(document)
      const strategy = document.strategyDecision
      if (strategy === undefined) {
        if (document.orderedIntentIds.length > 0)
          return yield* fail(`${policy} executable decision lacks a native Jev strategy decision`)
        continue
      }
      if (strategy.schemaVersion === 'bayn.jev-entry-target.v7') {
        const decisionControl = document.plannerInput?.entrySizingControl
        if (
          entrySizingControl === undefined
            ? decisionControl !== undefined
            : (decisionControl !== undefined && !canonicalJsonEqualV1(decisionControl, entrySizingControl)) ||
              (decisionControl === undefined && document.orderedIntentIds.length > 0)
        )
          return yield* fail(`${policy} entry decision does not bind its registered timing control`)
        const decisionFreshAnchorControl = document.plannerInput?.freshAnchorControl
        if (
          freshAnchorControl === undefined
            ? decisionFreshAnchorControl !== undefined || document.plannerInput?.freshAnchorEvaluation !== undefined
            : decisionFreshAnchorControl === undefined ||
              !canonicalJsonEqualV1(decisionFreshAnchorControl, freshAnchorControl)
        )
          return yield* fail(`${policy} entry decision does not bind its registered fresh-anchor control`)
        const batch = batchesById.get(strategy.evidence.batchPlan.batchId)
        if (
          batch === undefined ||
          batch.result === null ||
          !canonicalJsonEqualV1(strategy.evidence.batchPlan, batch.plan) ||
          !canonicalJsonEqualV1(strategy.evidence.batchResult, batch.result) ||
          strategy.evidence.observation.authorityGenerationHash !== document.bindings.authorityGenerationHash ||
          strategy.evidence.observation.portfolio.brokerState.account.accountId !== prepared.identity.accountId ||
          strategy.evidence.decidedAt < batch.result.completedAt ||
          strategy.evidence.decidedAt > document.createdAt
        )
          return yield* fail(`${policy} Jev entry decision differs from its recorded native batch or clocks`)
        entryDecisionsById.set(document.contentHash, document)
      } else if (strategy.schemaVersion === 'bayn.jev-exit-target.v5') {
        pendingExitDocuments.push(document)
      } else if (strategy.schemaVersion === 'bayn.execution-flat-target.v1') {
        if (strategy.strategyName !== 'jev' || document.orderedIntentIds.length > 0)
          return yield* fail(`${policy} flat close execution must be bound through a native cycle closure`)
      } else {
        return yield* fail(`${policy} decision carries a non-Jev strategy target`)
      }
    }
    for (const document of pendingExitDocuments) {
      const strategy = document.strategyDecision
      if (strategy?.schemaVersion !== 'bayn.jev-exit-target.v5') continue
      const entry = entryDecisionsById.get(strategy.entryDecisionHash)
      if (
        entry === undefined ||
        entry.bindings.cycleId !== document.bindings.cycleId ||
        document.createdAt < entry.createdAt
      )
        return yield* fail(`${policy} Jev exit decision lacks its verified owning entry decision`)
    }

    const closureEntryByDecisionId = new Map<string, string>()
    for (const closure of closingDecisions) {
      yield* validateDecisionBindings(closure.document)
      const entry = entryDecisionsById.get(closure.entryDecisionHash)
      const strategy = closure.document.strategyDecision
      const validCloseStrategy =
        strategy?.schemaVersion === 'bayn.jev-exit-target.v5' ||
        (strategy?.schemaVersion === 'bayn.execution-flat-target.v1' && strategy.strategyName === 'jev')
      if (
        !closure.document.dispatchable ||
        !validCloseStrategy ||
        entry === undefined ||
        entry.bindings.cycleId !== closure.cycleId ||
        closure.createdAt < entry.createdAt ||
        closure.createdAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} closing decision lacks its verified owning Jev entry decision`)
      closureEntryByDecisionId.set(closure.document.contentHash, closure.entryDecisionHash)
    }

    for (const protection of report.protectionIntents) {
      if (
        !authorizedGenerationHashes.has(protection.authorityGenerationHash) ||
        protection.plan.accountId !== prepared.identity.accountId ||
        protection.plan.policyHash !== prepared.openingRisk.riskPolicyHash ||
        protection.plan.strategyName !== 'jev' ||
        protection.plan.createdAt < checkpoint.state.createdAt ||
        protection.plan.createdAt > checkpoint.observedAt ||
        protection.riskDecision.decidedAt > checkpoint.observedAt ||
        protection.reconciliation.reconciledAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} protection intent differs from its registered arm, authority or replay window`)
    }

    const allDecisions = [...decisions, ...closingDecisions.map((closure) => closure.document)]
    const plans = yield* executionOrderPlans(
      allDecisions.map((document) => ({ document })),
      report.protectionIntents,
    )
    const plansByClientOrderId = new Map<
      string,
      {
        readonly plan: ExecutionOrderPlan
        readonly expectedRequestHash: string
        readonly expectedBrokerOrderId: string
      }
    >()
    const requestHashByIntentId = new Map<string, string>()
    const brokerOrderIdByIntentId = new Map<string, string>()
    for (const plan of plans.values()) {
      const clientOrderId = clientOrderIdForIntentId(plan.intentId)
      if (plansByClientOrderId.has(clientOrderId))
        return yield* fail(`${policy} execution plans collide on client order identity`)
      if (!plan.document.dispatchable) continue
      const expectedRequestHash = yield* expectedPlanRequestHash(plan, clientOrderId)
      const expectedBrokerOrderId = yield* Result.mapError(
        simulatedReplayBrokerOrderId(prepared.runId, clientOrderId),
        (cause) => new SystemAssessmentError({ message: `${policy} replay broker order identity failed`, cause }),
      )
      plansByClientOrderId.set(clientOrderId, { plan, expectedRequestHash, expectedBrokerOrderId })
      requestHashByIntentId.set(plan.intentId, expectedRequestHash)
      brokerOrderIdByIntentId.set(plan.intentId, expectedBrokerOrderId)
    }

    const seenMutationEvents = new Set<string>()
    for (const row of report.mutations) {
      const { event } = row
      const plan = plans.get(event.intentId)
      if (
        seenMutationEvents.has(event.eventId) ||
        !authorizedGenerationHashes.has(row.authorityGenerationHash) ||
        plan === undefined ||
        !plan.document.dispatchable ||
        row.authorityGenerationHash !== plan.document.bindings.authorityGenerationHash ||
        row.strategyDecisionHash !== plan.document.bindings.strategyDecisionHash ||
        event.occurredAt < checkpoint.state.createdAt ||
        event.occurredAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} mutation evidence differs from its verified native Jev plan or authority`)
      seenMutationEvents.add(event.eventId)
      const expectedMutationId = yield* Result.mapError(
        mutationIdResult(event.intentId, event.operation),
        (cause) => new SystemAssessmentError({ message: `${policy} mutation identity failed`, cause }),
      )
      const { eventId: actualEventId, schemaVersion: _schemaVersion, ...eventBody } = event
      const reconstructed = yield* Result.mapError(
        makeEventResult('read', eventBody),
        (cause) => new SystemAssessmentError({ message: `${policy} mutation event identity failed`, cause }),
      )
      if (event.mutationId !== expectedMutationId || actualEventId !== reconstructed.eventId)
        return yield* fail(`${policy} mutation event identity differs from its canonical material`)
      if (event.operation === MutationOperation.Submit) {
        const expectedRequestHash = requestHashByIntentId.get(event.intentId)
        const expectedBrokerOrderId = brokerOrderIdByIntentId.get(event.intentId)
        if (
          expectedRequestHash === undefined ||
          expectedBrokerOrderId === undefined ||
          event.requestHash !== expectedRequestHash ||
          (event.brokerOrderId !== undefined && event.brokerOrderId !== expectedBrokerOrderId) ||
          (event.eventType === MutationEventType.SubmitStarted &&
            (event.sequence !== 1 || event.occurredAt < plan.createdAt || event.occurredAt > plan.submissionDeadlineAt))
        )
          return yield* fail(`${policy} submit mutation differs from its sealed request, broker order or deadline`)
      }
      if (event.routing !== undefined) {
        const { startedAt, requestDispatchedAt, completedAt } = event.routing
        if (
          startedAt < checkpoint.state.createdAt ||
          startedAt > completedAt ||
          completedAt > checkpoint.observedAt ||
          (requestDispatchedAt !== null && (requestDispatchedAt < startedAt || requestDispatchedAt > completedAt))
        )
          return yield* fail(`${policy} mutation routing clock violates replay monotonicity`)
      }
    }

    const indexedMutations = indexDecisionAdmissionMutations(report.mutations)
    const admissionsByGeneration = new Map<string, (typeof report.decisionAdmissions)[number][]>()
    for (const receipt of report.decisionAdmissions) {
      const admitted = indexedMutations.events.get(receipt.eventId)
      if (admitted === undefined || !authorizedGenerationHashes.has(admitted.authorityGenerationHash))
        return yield* fail(`${policy} decision admission lacks a verified authorized mutation event`)
      const group = admissionsByGeneration.get(admitted.authorityGenerationHash)
      if (group === undefined) admissionsByGeneration.set(admitted.authorityGenerationHash, [receipt])
      else group.push(receipt)
    }
    const fallbackSessionDate = report.sessions[0]?.sessionDate
    if (fallbackSessionDate === undefined) return yield* fail(`${policy} replay report lacks a registered session date`)
    for (const generation of generations) {
      const generationHash = generation.generationHash
      yield* decisionAdmissionWitnesses(
        {
          decisions: allDecisions
            .filter((document) => document.bindings.authorityGenerationHash === generationHash)
            .map((document) => ({
              sessionDate: document.executionSession?.executionSession.date ?? fallbackSessionDate,
              document,
            })),
          protectionIntents: report.protectionIntents.filter((item) => item.authorityGenerationHash === generationHash),
          decisionAdmissions: admissionsByGeneration.get(generationHash) ?? [],
          asOf: checkpoint.observedAt,
        },
        generationHash,
        indexedMutations,
        admissionObservedAsOf,
      )
    }
    const admissionsByEventId = new Map(report.decisionAdmissions.map((receipt) => [receipt.eventId, receipt]))

    const roots: ReplayBrokerOrder[] = []
    const rootByBrokerOrderId = new Map<string, ReplayBrokerOrder>()
    const childrenByParentId = new Map<string, ReplayBrokerOrder[]>()
    const seenBrokerOrderIds = new Set<string>()
    const seenClientOrderIds = new Set<string>()
    for (const entry of checkpoint.state.orders) {
      if (
        seenBrokerOrderIds.has(entry.order.brokerOrderId) ||
        seenClientOrderIds.has(entry.order.clientOrderId) ||
        entry.order.accountId !== prepared.identity.accountId
      )
        return yield* fail(`${policy} replay broker order duplicates identity or escapes account scope`)
      seenBrokerOrderIds.add(entry.order.brokerOrderId)
      seenClientOrderIds.add(entry.order.clientOrderId)
      const parentId = entry.order.parentBrokerOrderId
      if (parentId === undefined) {
        roots.push(entry)
        rootByBrokerOrderId.set(entry.order.brokerOrderId, entry)
      } else {
        const group = childrenByParentId.get(parentId)
        if (group === undefined) childrenByParentId.set(parentId, [entry])
        else group.push(entry)
      }
    }
    for (const parentId of childrenByParentId.keys()) {
      if (!rootByBrokerOrderId.has(parentId))
        return yield* fail(`${policy} protective child order lacks a verified parent broker order`)
    }

    const verifiedOrdersById = new Map<
      string,
      {
        readonly entry: ReplayBrokerOrder
        readonly order: Order
        readonly side: OrderSide
        readonly plan: ExecutionOrderPlan
        readonly ownerDecisionId: string
      }
    >()
    for (const rootEntry of roots) {
      const bound = plansByClientOrderId.get(rootEntry.order.clientOrderId)
      if (bound === undefined)
        return yield* fail(`${policy} broker order lacks a verified native Jev decision or protection intent`)
      const { plan, expectedRequestHash, expectedBrokerOrderId } = bound
      if (
        rootEntry.order.brokerOrderId !== expectedBrokerOrderId ||
        rootEntry.requestHash !== expectedRequestHash ||
        rootEntry.order.createdAt !== rootEntry.order.submittedAt ||
        rootEntry.order.submittedAt < plan.createdAt ||
        rootEntry.order.submittedAt >= plan.submissionDeadlineAt ||
        rootEntry.order.submittedAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} broker order differs from its sealed native Jev request or submission clock`)
      const startedMatches = report.mutations.filter(
        (row) =>
          row.event.intentId === plan.intentId &&
          row.event.operation === MutationOperation.Submit &&
          row.event.eventType === MutationEventType.SubmitStarted,
      )
      const started = startedMatches[0]
      if (
        startedMatches.length !== 1 ||
        started === undefined ||
        started.event.occurredAt > rootEntry.order.submittedAt
      )
        return yield* fail(`${policy} broker order lacks its committed pre-submit mutation`)
      const admission = admissionsByEventId.get(started.event.eventId)
      if (admission === undefined || admission.decisionId !== plan.document.contentHash)
        return yield* fail(`${policy} broker order lacks its committed PostgreSQL decision admission receipt`)
      const routed = report.mutations
        .filter(
          (row) =>
            row.event.mutationId === started.event.mutationId &&
            row.event.sequence > started.event.sequence &&
            row.event.routing !== undefined &&
            row.event.routing.requestDispatchedAt !== null,
        )
        .toSorted((left, right) => left.event.sequence - right.event.sequence)[0]
      if (
        routed === undefined ||
        routed.event.routing === undefined ||
        routed.event.requestHash !== rootEntry.requestHash ||
        routed.event.eventType === MutationEventType.SubmitRejected ||
        routed.event.eventType === MutationEventType.SubmitDenied ||
        routed.event.routing.startedAt < started.event.occurredAt ||
        routed.event.routing.requestDispatchedAt !== rootEntry.order.submittedAt ||
        routed.event.routing.completedAt > checkpoint.observedAt ||
        ((routed.event.eventType === MutationEventType.SubmitAccepted || routed.event.brokerOrderId !== undefined) &&
          routed.event.brokerOrderId !== rootEntry.order.brokerOrderId)
      )
        return yield* fail(`${policy} broker order lacks matching routed submission provenance`)

      const childEntries = childrenByParentId.get(rootEntry.order.brokerOrderId) ?? []
      const rootReceipt = yield* replayOrderReceipt(rootEntry, plan)
      const childReceipts: Result.Result.Success<ReturnType<typeof replayOrderReceipt>>[] = []
      for (const childEntry of childEntries) {
        const expectedChildClientOrderIds = [
          `${rootEntry.order.clientOrderId}-profit`,
          `${rootEntry.order.clientOrderId}-stop`,
        ]
        if (
          childEntry.requestHash !== rootEntry.requestHash ||
          childEntry.order.createdAt !== rootEntry.order.createdAt ||
          childEntry.order.submittedAt !== rootEntry.order.submittedAt ||
          !expectedChildClientOrderIds.includes(childEntry.order.clientOrderId)
        )
          return yield* fail(`${policy} protective child order differs from its parent request, clock or naming`)
        const expectedChildBrokerOrderId = yield* Result.mapError(
          simulatedReplayBrokerOrderId(prepared.runId, childEntry.order.clientOrderId),
          (cause) => new SystemAssessmentError({ message: `${policy} protective child order identity failed`, cause }),
        )
        if (childEntry.order.brokerOrderId !== expectedChildBrokerOrderId)
          return yield* fail(`${policy} protective child broker order identity does not reproduce`)
        childReceipts.push(yield* replayOrderReceipt(childEntry, plan))
      }
      const ownerDecisionId = closureEntryByDecisionId.get(plan.document.contentHash) ?? plan.positionOwnerDecisionId
      for (const [entry, receipt] of [
        [rootEntry, rootReceipt] as const,
        ...childEntries.map((entry, index) => [entry, childReceipts[index]!] as const),
      ]) {
        const terms = yield* resolveExecutionOrderTerms(entry.order.brokerOrderId, rootReceipt, childReceipts, plan)
        if (terms._tag !== 'Bound')
          return yield* fail(`${policy} broker order group is missing required native protection legs: ${terms.reason}`)
        verifiedOrdersById.set(entry.order.brokerOrderId, {
          entry,
          order: receipt.order,
          side: receipt.order.side,
          plan,
          ownerDecisionId,
        })
      }
    }
    if (verifiedOrdersById.size !== checkpoint.state.orders.length)
      return yield* fail(`${policy} broker state contains unverified orders`)

    const directions = executionPositionDirections(plans)
    const ownedInventory = new Map<string, bigint>()
    const fills = checkpoint.state.ledger.fills
    // The validated ledger preserves execution order within a shared timestamp.
    for (const fill of fills) {
      const verified = verifiedOrdersById.get(fill.brokerOrderId)
      const fillSide = fill.side === AlpacaOrderSide.Buy ? OrderSide.Buy : OrderSide.Sell
      if (
        verified === undefined ||
        fill.clientOrderId !== verified.entry.order.clientOrderId ||
        fill.symbol !== verified.plan.target.symbol ||
        fillSide !== verified.side ||
        fill.observedAt < verified.entry.order.submittedAt ||
        fill.observedAt > checkpoint.observedAt
      )
        return yield* fail(`${policy} replay fill lacks a verified native Jev broker order or valid chronology`)
      const direction = directions.get(verified.ownerDecisionId) ?? 1n
      const delta = direction * (fillSide === OrderSide.Buy ? 1n : -1n) * BigInt(fill.quantityAtoms)
      const balance = (ownedInventory.get(verified.ownerDecisionId) ?? 0n) + delta
      if (balance < 0n)
        return yield* fail(`${policy} replay fills exceed the chronological inventory owned by its native Jev decision`)
      ownedInventory.set(verified.ownerDecisionId, balance)
    }

    if (freshAnchorControl === undefined) {
      if (report.freshAnchorEvidence !== undefined)
        return yield* fail(`${policy} unexpectedly carried fresh-anchor evidence without a registered control`)
    } else {
      const evidence = report.freshAnchorEvidence
      if (evidence === undefined || evidence.accountId !== prepared.identity.accountId)
        return yield* fail(`${policy} requires account-bound replay fresh-anchor witness evidence`)
      const checkpointObservedNanos = intradayInstantNanos(checkpoint.observedAt)
      const projectPlanProtection = (
        protection: ExecutionOrderPlan['risk']['protection'],
      ): FreshAnchorWitnessProtection | null =>
        protection === undefined
          ? null
          : {
              _tag: protection._tag,
              stopPriceMicros: protection.stopPriceMicros,
              ...('stopLimitPriceMicros' in protection
                ? { stopLimitPriceMicros: protection.stopLimitPriceMicros }
                : {}),
              ...('profitLimitPriceMicros' in protection
                ? { profitLimitPriceMicros: protection.profitLimitPriceMicros }
                : {}),
            }

      // Reconstruct each protection-group stop leg's causal quantity timeline matching reconcileProtectionGroups.
      const stopQuantityTimelines = new Map<
        string,
        readonly { readonly atNanos: bigint; readonly quantityAtoms: bigint }[]
      >()
      for (const [brokerOrderId, verified] of verifiedOrdersById) {
        const parentId = verified.order.parentBrokerOrderId
        const protection = verified.plan.risk.protection
        if (
          parentId === undefined ||
          verified.order.orderType !== OrderType.StopLimit ||
          (!isBracketProtection(protection) && !isOcoProtection(protection))
        )
          continue
        const parent = rootByBrokerOrderId.get(parentId)
        if (parent === undefined) return yield* fail(`${policy} protective stop leg lacks its verified parent order`)
        const profitOrderId = isOcoProtection(protection)
          ? parent.order.brokerOrderId
          : childrenByParentId
              .get(parentId)
              ?.find((child) => verifiedOrdersById.get(child.order.brokerOrderId)?.order.orderType === OrderType.Limit)
              ?.order.brokerOrderId
        if (profitOrderId === undefined)
          return yield* fail(`${policy} protective stop leg lacks its sibling profit leg`)
        const original = BigInt(parent.order.quantityAtoms)
        const transitions: { readonly atNanos: bigint; readonly quantityAtoms: bigint }[] = [
          { atNanos: intradayInstantNanos(parent.order.submittedAt), quantityAtoms: original },
        ]
        let profitFilled = 0n
        let stopFilled = 0n
        let currentQty = original
        for (const fill of fills) {
          if (fill.brokerOrderId === brokerOrderId) {
            stopFilled += BigInt(fill.quantityAtoms)
          } else if (fill.brokerOrderId === profitOrderId) {
            profitFilled += BigInt(fill.quantityAtoms)
            if (original - profitFilled - stopFilled > 0n) {
              const nextQty = original - profitFilled
              if (nextQty < currentQty) {
                currentQty = nextQty
                transitions.push({ atNanos: intradayInstantNanos(fill.observedAt), quantityAtoms: currentQty })
              }
            }
          }
        }
        if (BigInt(verified.order.quantityAtoms ?? '0') !== currentQty)
          return yield* fail(`${policy} verified stop leg terminal quantity disagrees with sibling profit fills`)
        stopQuantityTimelines.set(brokerOrderId, transitions)
      }

      const seenOrderEvents = new Set<string>()
      for (const order of evidence.orders) {
        const orderOccurredNanos = intradayInstantNanos(order.occurredAt)
        const orderObservedNanos = intradayInstantNanos(order.observedAt)
        if (
          seenOrderEvents.has(order.eventId) ||
          order.accountId !== prepared.identity.accountId ||
          orderOccurredNanos > orderObservedNanos ||
          orderOccurredNanos > checkpointObservedNanos ||
          orderObservedNanos > checkpointObservedNanos
        )
          return yield* fail(`${policy} fresh-anchor order evidence duplicates identity or escapes replay scope`)
        seenOrderEvents.add(order.eventId)
        const verified = verifiedOrdersById.get(order.brokerOrderId)
        const stopTimeline = stopQuantityTimelines.get(order.brokerOrderId)
        const orderQuantityAtoms = BigInt(order.quantityAtoms)
        const quantityMatches =
          verified !== undefined &&
          (stopTimeline === undefined
            ? order.quantityAtoms === verified.order.quantityAtoms
            : stopTimeline.some((entry, index) => {
                const next = stopTimeline[index + 1]
                return (
                  entry.quantityAtoms === orderQuantityAtoms &&
                  entry.atNanos <= orderOccurredNanos &&
                  (next === undefined || orderObservedNanos <= next.atNanos)
                )
              }))
        if (
          verified === undefined ||
          order.clientOrderId !== verified.order.clientOrderId ||
          (order.parentBrokerOrderId ?? undefined) !== verified.order.parentBrokerOrderId ||
          order.intentId !== verified.plan.intentId ||
          order.symbol !== verified.order.symbol ||
          order.side !== verified.order.side ||
          order.orderType !== verified.order.orderType ||
          order.timeInForce !== verified.order.timeInForce ||
          !quantityMatches ||
          (order.limitPriceMicros ?? undefined) !== verified.order.limitPriceMicros ||
          (order.stopPriceMicros ?? undefined) !== verified.order.stopPriceMicros ||
          BigInt(order.filledQuantityAtoms) > BigInt(verified.order.filledQuantityAtoms) ||
          BigInt(order.filledQuantityAtoms) > orderQuantityAtoms
        )
          return yield* fail(`${policy} fresh-anchor order evidence differs from verified broker orders`)
      }

      for (const cancel of evidence.protectionCancels) {
        const plan = plans.get(cancel.intentId)
        if (
          cancel.accountId !== prepared.identity.accountId ||
          intradayInstantNanos(cancel.requestedAt) > checkpointObservedNanos ||
          plan === undefined ||
          plan.document.bindings.cycleId !== cancel.cycleId ||
          plan.target.symbol !== cancel.symbol
        )
          return yield* fail(`${policy} fresh-anchor protection cancel evidence differs from verified intents`)
      }

      if (evidence.fills.length !== fills.length || checkpoint.state.fills.length !== fills.length)
        return yield* fail(`${policy} fresh-anchor fill evidence count differs from verified ledger fills`)
      const evidenceFillQueues = new Map<string, FreshAnchorWitnessFillFact[]>()
      const seenFillEvents = new Set<string>()
      for (const evidenceFill of evidence.fills) {
        if (
          seenFillEvents.has(evidenceFill.eventId) ||
          evidenceFill.accountId !== prepared.identity.accountId ||
          intradayInstantNanos(evidenceFill.observedAt) > checkpointObservedNanos
        )
          return yield* fail(`${policy} fresh-anchor fill evidence duplicates identity or escapes replay scope`)
        seenFillEvents.add(evidenceFill.eventId)
        const key = [
          evidenceFill.brokerOrderId,
          evidenceFill.clientOrderId,
          evidenceFill.symbol,
          evidenceFill.side,
          evidenceFill.quantityAtoms,
          evidenceFill.priceAtoms,
          intradayInstantNanos(evidenceFill.sourceTimestamp).toString(),
        ].join('|')
        const queue = evidenceFillQueues.get(key)
        if (queue === undefined) evidenceFillQueues.set(key, [evidenceFill])
        else queue.push(evidenceFill)
      }

      const accountingStateBySymbol = new Map<string, { qty: bigint; cost: bigint }>()
      const unaccountedSymbols = new Set<string>()
      for (const [fillIndex, ledgerFill] of fills.entries()) {
        const verified = verifiedOrdersById.get(ledgerFill.brokerOrderId)
        const activity = checkpoint.state.fills[fillIndex]
        if (verified === undefined || activity === undefined)
          return yield* fail(`${policy} ledger fill lacks verified order during fresh-anchor verification`)
        const activityContentHash = yield* Result.mapError(
          canonicalHashV1Result(activity),
          (cause) =>
            new SystemAssessmentError({ message: `${policy} replay fill activity could not be hashed`, cause }),
        )
        // Reproduce native replay normalization (normalizeFills calls fillObservation without a fee override).
        const normalizedFillEvent = yield* Result.mapError(
          fillObservation(
            activity,
            verified.entry.order,
            {
              requestId: 'replay',
              status: 200,
              contentHash: activityContentHash,
              observedAt: verified.entry.order.observedAt,
            },
            { intentId: verified.plan.intentId },
          ),
          (cause) =>
            new SystemAssessmentError({
              message: `${policy} replay fill failed native normalization during fresh-anchor verification`,
              cause,
            }),
        )
        const normalizedFill = normalizedFillEvent.fill
        const fillSide = ledgerFill.side === AlpacaOrderSide.Buy ? 'BUY' : 'SELL'
        const priceAtoms = (BigInt(ledgerFill.priceMicros) * 1000n).toString()
        if (
          normalizedFill.accountId !== prepared.identity.accountId ||
          normalizedFill.brokerOrderId !== ledgerFill.brokerOrderId ||
          normalizedFill.clientOrderId !== ledgerFill.clientOrderId ||
          normalizedFill.symbol !== ledgerFill.symbol ||
          normalizedFill.side !== fillSide ||
          normalizedFill.quantityAtoms !== ledgerFill.quantityAtoms ||
          normalizedFill.priceAtoms !== priceAtoms ||
          intradayInstantNanos(normalizedFillEvent.sourceTimestamp) !== intradayInstantNanos(ledgerFill.observedAt)
        )
          return yield* fail(`${policy} replay fill activity differs from its verified ledger fill`)
        const key = [
          normalizedFill.brokerOrderId,
          normalizedFill.clientOrderId,
          normalizedFill.symbol,
          normalizedFill.side,
          normalizedFill.quantityAtoms,
          normalizedFill.priceAtoms,
          intradayInstantNanos(normalizedFillEvent.sourceTimestamp).toString(),
        ].join('|')
        const queue = evidenceFillQueues.get(key)
        if (queue === undefined || queue.length === 0)
          return yield* fail(`${policy} fresh-anchor fill evidence does not match verified ledger fills`)
        const firstQueued = queue[0]
        if (firstQueued === undefined)
          return yield* fail(`${policy} fresh-anchor fill evidence does not match verified ledger fills`)
        const prior = accountingStateBySymbol.get(ledgerFill.symbol) ?? { qty: 0n, cost: 0n }
        const inventorySide =
          ledgerFill.inventorySide === 'SHORT' ? AccountingInventorySide.Short : AccountingInventorySide.Long
        let evidenceFill: FreshAnchorWitnessFillFact | undefined
        if (queue.length === 1) {
          evidenceFill = queue.shift()
        } else {
          // Disambiguate same-timestamp identical-key multi-fills by their exact native accounting amounts.
          const probe = unaccountedSymbols.has(ledgerFill.symbol)
            ? undefined
            : prepareAccounting(
                firstQueued.eventId,
                normalizedFill,
                { quantityAtoms: prior.qty.toString(), costMicros: prior.cost.toString() },
                1,
                inventorySide,
              )
          const matchIndex =
            probe !== undefined && Result.isSuccess(probe)
              ? queue.findIndex(
                  (candidate) =>
                    candidate.accountingTransaction !== null &&
                    candidate.accountingTransaction.schemaVersion === probe.success.transaction.schemaVersion &&
                    candidate.accountingTransaction.feeMicros === probe.success.transaction.feeMicros &&
                    candidate.accountingTransaction.quantityDeltaAtoms ===
                      probe.success.transaction.quantityDeltaAtoms &&
                    candidate.accountingTransaction.realizedPnlMicros === probe.success.transaction.realizedPnlMicros,
                )
              : -1
          evidenceFill = queue.splice(matchIndex >= 0 ? matchIndex : 0, 1)[0]
        }
        if (evidenceFill === undefined)
          return yield* fail(`${policy} fresh-anchor fill evidence does not match verified ledger fills`)
        const expectedSessionDate =
          verified.plan.document.executionSession?.executionSession.date ?? fallbackSessionDate
        if (
          evidenceFill.intentId !== verified.plan.intentId ||
          evidenceFill.cycleId !== verified.plan.document.bindings.cycleId ||
          evidenceFill.cycleSessionDate !== expectedSessionDate ||
          evidenceFill.intentQuantityAtoms !== verified.plan.target.quantityAtoms ||
          evidenceFill.intentSide !== verified.plan.target.side ||
          evidenceFill.intentClientOrderId !== clientOrderIdForIntentId(verified.plan.intentId) ||
          evidenceFill.intentLimitPriceMicros !== verified.plan.risk.limitPriceMicros ||
          !canonicalJsonEqualV1(evidenceFill.intentProtection, projectPlanProtection(verified.plan.risk.protection))
        )
          return yield* fail(`${policy} fresh-anchor fill metadata differs from its verified native order plan`)
        if (evidenceFill.feeMicros !== normalizedFill.feeMicros)
          return yield* fail(`${policy} fresh-anchor fill fee differs from native replay fill normalization`)
        if (intradayInstantNanos(evidenceFill.occurredAt) !== intradayInstantNanos(normalizedFill.occurredAt))
          return yield* fail(`${policy} fresh-anchor fill occurredAt differs from native replay fill normalization`)
        const tx = evidenceFill.accountingTransaction
        const receipt = evidenceFill.accountingReceipt
        if (tx === null) {
          if (receipt !== null)
            return yield* fail(`${policy} fresh-anchor accounting receipt lacks its accounting transaction`)
          unaccountedSymbols.add(ledgerFill.symbol)
        } else {
          if (unaccountedSymbols.has(ledgerFill.symbol))
            return yield* fail(`${policy} fresh-anchor accounted fill follows an unaccounted predecessor fill`)
          const preparedAccounting = yield* Result.mapError(
            prepareAccounting(
              evidenceFill.eventId,
              normalizedFill,
              { quantityAtoms: prior.qty.toString(), costMicros: prior.cost.toString() },
              1,
              inventorySide,
            ),
            (cause) =>
              new SystemAssessmentError({
                message: `${policy} fresh-anchor fill accounting reproduction failed`,
                cause,
              }),
          )
          const expectedTx = preparedAccounting.transaction
          const expectedPostedMicros = preparedAccounting.ledger.transfers
            .reduce((sum, transfer) => sum + transfer.amount, 0n)
            .toString()
          if (tx.schemaVersion !== expectedTx.schemaVersion)
            return yield* fail(
              `${policy} fresh-anchor ${inventorySide === AccountingInventorySide.Short ? 'short' : 'long'} fill uses non-${inventorySide === AccountingInventorySide.Short ? 'short' : 'long'} accounting schema`,
            )
          if (tx.feeMicros !== expectedTx.feeMicros)
            return yield* fail(`${policy} fresh-anchor accounting fee fails exact native reproduction`)
          if (
            tx.transactionId !== expectedTx.transactionId ||
            tx.brokerEventId !== expectedTx.brokerEventId ||
            tx.intentId !== (expectedTx.intentId ?? null) ||
            tx.accountId !== expectedTx.accountId ||
            tx.symbol !== expectedTx.symbol ||
            tx.side !== expectedTx.side ||
            tx.quantityAtoms !== expectedTx.quantityAtoms ||
            tx.priceAtoms !== expectedTx.priceAtoms ||
            intradayInstantNanos(tx.occurredAt) !== intradayInstantNanos(expectedTx.occurredAt)
          )
            return yield* fail(`${policy} fresh-anchor accounting transaction metadata differs from verified fill`)
          if (
            BigInt(tx.quantityDeltaAtoms) !== BigInt(expectedTx.quantityDeltaAtoms) ||
            BigInt(tx.realizedPnlMicros) !== BigInt(expectedTx.realizedPnlMicros)
          )
            return yield* fail(`${policy} fresh-anchor accounting PnL or inventory delta fails exact reproduction`)
          accountingStateBySymbol.set(ledgerFill.symbol, {
            qty: prior.qty + BigInt(expectedTx.quantityDeltaAtoms),
            cost: prior.cost + BigInt(expectedTx.costBasisDeltaMicros),
          })
          if (receipt === null) {
            unaccountedSymbols.add(ledgerFill.symbol)
          } else if (
            receipt.brokerEventId !== evidenceFill.eventId ||
            receipt.intentId !== (expectedTx.intentId ?? null) ||
            receipt.debitMicros !== expectedPostedMicros ||
            receipt.creditMicros !== expectedPostedMicros ||
            intradayInstantNanos(receipt.recordedAt) > checkpointObservedNanos
          ) {
            return yield* fail(`${policy} fresh-anchor accounting receipt fails exact native reproduction`)
          }
        }
      }

      const reconciliationsById = new Map<string, (typeof evidence.reconciliations)[number]>()
      for (const rec of evidence.reconciliations) {
        if (
          reconciliationsById.has(rec.reconciliationId) ||
          rec.accountId !== prepared.identity.accountId ||
          intradayInstantNanos(rec.reconciledAt) > checkpointObservedNanos
        )
          return yield* fail(
            `${policy} fresh-anchor reconciliation evidence duplicates identity or escapes replay scope`,
          )
        reconciliationsById.set(rec.reconciliationId, rec)
      }

      const closures: FreshAnchorWitnessClosureFact[] = closingDecisions.map((closure) => {
        const strategy = closure.document.strategyDecision
        return {
          cycleId: closure.cycleId,
          decisionHash: closure.document.contentHash,
          orderedIntentIds: [...closure.document.orderedIntentIds],
          strategySchemaVersion: strategy?.schemaVersion ?? null,
          exitReason: strategy?.schemaVersion === 'bayn.jev-exit-target.v5' ? strategy.reason : null,
        }
      })

      for (const document of entryDecisionsById.values()) {
        const strategy = document.strategyDecision
        if (strategy?.schemaVersion !== 'bayn.jev-entry-target.v7') continue
        const obsBroker = strategy.evidence.observation.portfolio.brokerState
        const observedRec = reconciliationsById.get(obsBroker.reconciliation.reconciliationId)
        const expectedPositions = obsBroker.positions
          .filter((position) => BigInt(position.quantityAtoms) !== 0n)
          .map((position) => ({ symbol: position.symbol, quantityAtoms: position.quantityAtoms }))
          .toSorted((left, right) => left.symbol.localeCompare(right.symbol))
        const observedPositions =
          observedRec === undefined
            ? []
            : observedRec.positions
                .filter((position) => BigInt(position.quantityAtoms) !== 0n)
                .toSorted((left, right) => left.symbol.localeCompare(right.symbol))
        if (
          observedRec === undefined ||
          observedRec.contentHash !== obsBroker.reconciliation.contentHash ||
          observedRec.status !== obsBroker.reconciliation.status ||
          intradayInstantNanos(observedRec.reconciledAt) !==
            intradayInstantNanos(obsBroker.reconciliation.reconciledAt) ||
          observedRec.discrepancyCount !== obsBroker.reconciliation.discrepancies.length ||
          observedRec.positionSnapshotObservedAt === null ||
          intradayInstantNanos(observedRec.positionSnapshotObservedAt) !==
            intradayInstantNanos(obsBroker.positionsObservedAt) ||
          !canonicalJsonEqualV1(observedPositions, expectedPositions)
        )
          return yield* fail(
            `${policy} fresh-anchor reconciliation evidence omits or alters a sealed entry observation reconciliation`,
          )

        if (strategy.selectedSymbols.length === 0) {
          if (document.plannerInput?.freshAnchorEvaluation !== undefined)
            return yield* fail(`${policy} unselected entry decision must not carry a fresh-anchor evaluation`)
          continue
        }
        const sessionDate = document.plannerInput?.signalDate
        if (sessionDate === undefined)
          return yield* fail(`${policy} selected entry decision lacks target planner input`)
        const definingBar = yield* Result.mapError(
          extractJevEntryDefiningBar(strategy),
          (message) => new SystemAssessmentError({ message: `${policy} fresh-anchor defining bar failed: ${message}` }),
        )
        const gate = isReplayFreshAnchorGateActive(freshAnchorControl, sessionDate, strategy.decidedAt)
        const expectedWitness = !gate.active
          ? null
          : yield* Result.mapError(
              resolveFreshAnchorStopWitnessFromFacts({
                accountId: prepared.identity.accountId,
                symbol: definingBar.symbol,
                sessionDate,
                selectionAt: strategy.decidedAt,
                fills: evidence.fills,
                orders: evidence.orders,
                closures,
                protectionCancels: evidence.protectionCancels,
                reconciliations: evidence.reconciliations.map((rec) =>
                  toFreshAnchorReconciliationFact(rec, definingBar.symbol),
                ),
              }),
              (message) =>
                new SystemAssessmentError({ message: `${policy} fresh-anchor stop witness failed: ${message}` }),
            )
        const expectedEvaluation = yield* Result.mapError(
          evaluateReplayFreshAnchor({
            control: freshAnchorControl,
            sessionDate,
            selectionAt: strategy.decidedAt,
            definingBar,
            stopWitness: expectedWitness,
          }),
          (message) =>
            new SystemAssessmentError({ message: `${policy} fresh-anchor evaluation reproduction failed: ${message}` }),
        )
        if (
          document.plannerInput?.freshAnchorEvaluation === undefined ||
          !canonicalJsonEqualV1(document.plannerInput.freshAnchorEvaluation, expectedEvaluation)
        )
          return yield* fail(`${policy} entry decision fresh-anchor evaluation does not reproduce causal evidence`)
        if (
          expectedEvaluation.outcome === 'STALE_ANCHOR_SKIPPED' &&
          ((document.targetPlan.status !== TargetPlanStatus.NoTrade &&
            document.targetPlan.status !== TargetPlanStatus.Blocked) ||
            document.targetPlan.intentTargets.length !== 0 ||
            document.orderedIntentIds.length !== 0 ||
            document.deltaRisk.length !== 0 ||
            document.riskBlock !== undefined)
        )
          return yield* fail(
            `${policy} stale-anchor skipped entry decision must produce a zero-order NO_TRADE or BLOCKED plan`,
          )
      }
    }

    return {
      authorityGenerationCount: generations.length,
      decisionCount: decisions.length,
      closingDecisionCount: closingDecisions.length,
      protectionIntentCount: report.protectionIntents.length,
      verifiedOrderCount: verifiedOrdersById.size,
      verifiedFillCount: fills.length,
    }
  })

const verifyAttestedExecution = (input: {
  readonly policy: SizingPolicy
  readonly arm: SizingArm
  readonly binding: ResearchStrategyBinding
  readonly registrationHash: string
  readonly sourceReceiptHash: string
  readonly reportFileHash: string
  readonly reportHash: string
  readonly report: SizingReport
  readonly cut: Omit<
    SizingComparisonInput,
    'build' | 'policy' | 'strategyBinding' | 'inference' | 'entrySizingControl' | 'freshAnchorControl'
  >
  readonly rawReceipt: typeof ReplayExecutionReceiptSchema.Type
}) =>
  Result.gen(function* () {
    const {
      policy,
      arm,
      binding,
      registrationHash,
      sourceReceiptHash,
      reportFileHash,
      reportHash,
      report,
      cut,
      rawReceipt,
    } = input
    const receipt = yield* Result.mapError(
      Schema.decodeUnknownResult(ReplayExecutionReceiptSchema, strictParseOptions)(rawReceipt),
      (cause) => new SystemAssessmentError({ message: `${policy} execution attestation receipt is malformed`, cause }),
    )
    const expectedPolicyDefinitionHash = yield* Result.mapError(
      canonicalHashV1Result(sizingReplayImagePolicy(policy, { strategyBinding: binding, build: arm.build })),
      (cause) => new SystemAssessmentError({ message: `${policy} image policy definition could not be hashed`, cause }),
    )
    if (
      receipt.registrationHash !== registrationHash ||
      receipt.sourceCutHash !== sourceReceiptHash ||
      receipt.policyDefinitionHash !== expectedPolicyDefinitionHash ||
      receipt.runId !== report.runId ||
      receipt.captureFileHash !== sourceReceiptHash ||
      receipt.arrivalsFileHash !== cut.source.dataSha256 ||
      receipt.equityExecutionTapeFileHash !== cut.equityExecutionTape?.sha256 ||
      receipt.reportFileHash !== reportFileHash ||
      receipt.reportHash !== reportHash ||
      report.build.sourceAndStrategyVerification !== 'embedded' ||
      report.executableSha256 === undefined ||
      receipt.image.executableSha256 !== report.executableSha256 ||
      report.passLog === undefined ||
      receipt.passLogFileHash !== report.passLog.sha256 ||
      receipt.image.repository !== arm.build.imageRepository ||
      receipt.image.imageDigest !== arm.build.imageDigest ||
      receipt.image.sourceRevision !== arm.build.sourceRevision ||
      receipt.image.policyDefinitionHash !== expectedPolicyDefinitionHash
    )
      return yield* fail(`${policy} execution attestation differs from the registered arm, image or native report`)
    const receiptHash = yield* Result.mapError(
      canonicalHashV1Result(receipt),
      (cause) => new SystemAssessmentError({ message: `${policy} execution receipt could not be hashed`, cause }),
    )
    return { status: 'TRUSTED_CONTAINER_DAEMON_OBSERVATION' as const, receiptHash }
  })

/** Assess independently authenticated native replay artifacts without admitting a PAPER registration. */
export type SizingReplayObserver<Dependencies = never> = (
  target: SizingReplayObservationTarget,
) => Effect.Effect<typeof ReplayExecutionReceiptSchema.Type, SystemAssessmentError, Dependencies>

export const assessSizingResearch = <ObserverDependencies = never>(
  input: unknown,
  expectedRegistrationHash: string,
  artifacts: ReadonlyMap<string, Uint8Array>,
  observeExecution?: SizingReplayObserver<ObserverDependencies>,
) =>
  Effect.gen(function* () {
    const data = yield* Schema.decodeUnknownEffect(EvidenceSchema, strictParseOptions)(input)
    const { registration } = data
    const registrationHash = yield* Effect.fromResult(canonicalHashV1Result(registration))
    if (registrationHash !== expectedRegistrationHash)
      return yield* new SystemAssessmentError({
        message: 'Sizing research differs from its independently pinned preregistration',
      })
    const read = (hash: string) =>
      Effect.suspend(() => {
        const bytes = artifacts.get(hash)
        return bytes === undefined
          ? Effect.fail(new SystemAssessmentError({ message: `Missing verified sizing research artifact ${hash}` }))
          : Effect.succeed(bytes)
      })
    const readText = (hash: string) => read(hash).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)))
    const { sessions, requestedRange } = yield* Effect.fromResult(qualificationCalendar(registration.calendar))
    const native = yield* Effect.fromResult(qualificationCalendar(registration.calendar, 'NATIVE'))
    const nativeOpen = native.sessions[0]?.openAt
    const first = sessions[0]
    const last = sessions.at(-1)
    const recoveryClose = registration.calendar.providerSessions.at(-1)?.sessionCloseAt
    if (
      first === undefined ||
      last === undefined ||
      nativeOpen === undefined ||
      recoveryClose === undefined ||
      first.sessionDate !== requestedRange.start ||
      last.sessionDate !== requestedRange.end ||
      registration.registeredAt >= nativeOpen ||
      data.asOf < recoveryClose
    )
      return yield* new SystemAssessmentError({
        message: 'Sizing research requires a closed native calendar sealed before its first open',
      })
    const interval = { startAt: first.openAt, endAt: last.closeAt }
    const reportingWindows = sessions.map(({ sessionDate: date, openAt, closeAt }) => ({ date, openAt, closeAt }))
    const incumbent = registration.policies[Incumbent]
    const sizing = registration.policies[SizeOnly]
    const candidateArm = registration.policies[Candidate]
    const control = registration.sizeOnlyEntrySizingControl
    const candidateFreshAnchorControl = registration.candidateFreshAnchorControl
    if (
      incumbent.strategyBinding.engine !== ResearchStrategyEngine.Jev ||
      sizing.strategyBinding.engine !== ResearchStrategyEngine.Jev ||
      !canonicalJsonEqualV1(incumbent.strategyBinding, sizing.strategyBinding) ||
      !canonicalJsonEqualV1(incumbent.build, sizing.build) ||
      !canonicalJsonEqualV1(incumbent.inferenceRateCard, sizing.inferenceRateCard)
    )
      return yield* new SystemAssessmentError({
        message: 'The timed size-only arm must reuse the exact incumbent Jev build, protocol and tariff',
      })
    const coversRegisteredSessionsWithInteriorCutoff = (
      rules: readonly { readonly sessionDate: string; readonly effectiveFromLocalTime: string }[],
      timeZone: string,
    ) =>
      rules.length === sessions.length &&
      rules.every((rule, index) => {
        const session = sessions[index]
        const cutoff = resolveSessionRuleCutoffEpochMs(rule.sessionDate, rule.effectiveFromLocalTime, timeZone)
        return (
          session?.sessionDate === rule.sessionDate &&
          Option.isSome(cutoff) &&
          cutoff.value > Date.parse(session.openAt) &&
          cutoff.value < Date.parse(session.closeAt)
        )
      })
    if (!coversRegisteredSessionsWithInteriorCutoff(control.sessions, control.timeZone))
      return yield* new SystemAssessmentError({
        message: 'The timed size-only schedule must cover every registered regular session with an interior cutoff',
      })
    if (candidateFreshAnchorControl !== undefined) {
      if (
        candidateArm.strategyBinding.engine !== ResearchStrategyEngine.Jev ||
        !canonicalJsonEqualV1(incumbent.strategyBinding, candidateArm.strategyBinding) ||
        !canonicalJsonEqualV1(incumbent.build, candidateArm.build) ||
        !canonicalJsonEqualV1(incumbent.inferenceRateCard, candidateArm.inferenceRateCard)
      )
        return yield* new SystemAssessmentError({
          message: 'The fresh-anchor candidate arm must reuse the exact incumbent Jev build, protocol and tariff',
        })
      if (
        !coversRegisteredSessionsWithInteriorCutoff(
          candidateFreshAnchorControl.sessions.map((sessionDate) => ({
            sessionDate,
            effectiveFromLocalTime: candidateFreshAnchorControl.effectiveFromLocalTime,
          })),
          candidateFreshAnchorControl.timeZone,
        )
      )
        return yield* new SystemAssessmentError({
          message: 'The fresh-anchor schedule must cover every registered regular session with an interior cutoff',
        })
    }
    if (!canonicalJsonEqualV1(registration.opening.build, incumbent.build))
      return yield* new SystemAssessmentError({
        message: 'Physical opening must retain the registered incumbent Jev build',
      })
    const accountScopes = new Set(policies.map((policy) => registration.policies[policy].accountBindingHash))
    if (
      accountScopes.size !== policies.length ||
      (candidateFreshAnchorControl === undefined &&
        (candidateArm.strategyBinding.protocolHash === incumbent.strategyBinding.protocolHash ||
          candidateArm.build.imageDigest === incumbent.build.imageDigest))
    )
      return yield* new SystemAssessmentError({
        message:
          candidateFreshAnchorControl === undefined
            ? 'Sizing research requires distinct cost scopes and a distinct candidate build and protocol'
            : 'Sizing research requires distinct cost scopes across all three arms',
      })
    yield* Effect.fromResult(
      validateCostAllocationPlans(
        registration.costAllocationPlans,
        accountScopes,
        new Set(sessions.map((s) => s.sessionDate)),
      ),
    )
    yield* Effect.fromResult(validateConditionalStatisticalPlan(registration.statisticalPlan, policies))
    for (const support of registration.statisticalPlan.supports)
      if (!artifacts.has(support.sourceHash))
        return yield* new SystemAssessmentError({ message: 'The registered statistical support artifact is missing' })
    yield* Effect.fromResult(
      validateOperatingCostWindow(policies.flatMap((policy) => data.evidence[policy].costs.sessions)),
    )

    const capture = yield* Effect.fromResult(
      validateBacktestSourceReceipt(yield* readText(data.sourceReceiptHash), data.sourceReceiptHash),
    )
    const physical = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ControlStudyOpeningSchema),
      strictParseOptions,
    )(yield* readText(data.openingFileHash))
    const opening = yield* Effect.fromResult(
      bindOpeningRisk(registration.opening, physical, data.openingFileHash, first.openAt),
    )
    const allocationRuleHash = yield* Effect.fromResult(canonicalHashV1Result(costAttributionRule))
    const verifiedSources = new Set([...artifacts.keys(), allocationRuleHash])
    const rows = []
    const runs = new Set<string>()
    const observedContainers = new Set<string>()
    let observedDaemon: string | undefined
    let commonCutHash: string | undefined
    let equityExecutionTape: EquityExecutionTape | undefined
    for (const policy of policies) {
      const arm = registration.policies[policy]
      const binding = yield* Effect.fromResult(validateResearchStrategyBinding(arm.strategyBinding))
      if (
        binding.engine !== ResearchStrategyEngine.Jev ||
        arm.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
        arm.build.strategyParameterHash !== binding.strategy.parameterHash
      )
        return yield* new SystemAssessmentError({
          message: `${policy} does not bind an exact Jev configuration and build`,
        })
      const { reportFileHash, costs } = data.evidence[policy]
      const raw = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      )(yield* readText(reportFileHash))
      const { reportHash, ...reportBody } = raw
      const expectedReportHash = yield* Effect.fromResult(canonicalHashV1Result(reportBody))
      if (typeof reportHash !== 'string' || reportHash !== expectedReportHash)
        return yield* new SystemAssessmentError({ message: `${policy} report hash differs from its native contents` })
      const report = yield* Schema.decodeUnknownEffect(ReportSchema)(reportBody)
      const comparisonInput = yield* Schema.decodeUnknownEffect(
        ComparisonInputSchema,
        strictParseOptions,
      )(report.comparisonInput)
      const {
        build,
        policy: replayRole,
        strategyBinding,
        inference,
        entrySizingControl,
        freshAnchorControl,
        ...cut
      } = comparisonInput
      const cutHash = yield* Effect.fromResult(canonicalHashV1Result(cut))
      if (
        report.comparisonInputHash !== (yield* Effect.fromResult(canonicalHashV1Result(comparisonInput))) ||
        report.sourceReceiptHash !== data.sourceReceiptHash ||
        runs.has(report.runId) ||
        replayRole !== (policy === Candidate ? Candidate : Incumbent) ||
        !canonicalJsonEqualV1(strategyBinding, binding) ||
        !canonicalJsonEqualV1(build, arm.build)
      )
        return yield* new SystemAssessmentError({
          message: `${policy} evidence changed or reused a registered replay identity`,
        })
      if (
        policy === SizeOnly
          ? entrySizingControl === undefined || !canonicalJsonEqualV1(entrySizingControl, control)
          : entrySizingControl !== undefined
      )
        return yield* new SystemAssessmentError({
          message: 'Only the size-only arm may execute the exact preregistered timed sizing schedule',
        })
      if (
        policy === Candidate && candidateFreshAnchorControl !== undefined
          ? freshAnchorControl === undefined || !canonicalJsonEqualV1(freshAnchorControl, candidateFreshAnchorControl)
          : freshAnchorControl !== undefined
      )
        return yield* new SystemAssessmentError({
          message:
            'Only a registered fresh-anchor candidate arm may execute the exact preregistered fresh-anchor control',
        })
      if (
        (commonCutHash !== undefined && commonCutHash !== cutHash) ||
        cut.source.transport !== 'original-capture' ||
        !canonicalJsonEqualV1(cut.source.marketSources, registration.scenario.marketSources) ||
        cut.source.coverageStartMs > Date.parse(first.openAt) ||
        cut.source.coverageEndMs < Date.parse(last.closeAt) ||
        !canonicalJsonEqualV1(cut.interval, interval) ||
        !canonicalJsonEqualV1(cut.retainedOpeningRisk, opening) ||
        cut.openingCashMicros !== opening.dayStartEquityMicros ||
        (cut.equityExecutionTape !== undefined) !== registration.scenario.usesEquityExecutionTape ||
        !canonicalJsonEqualV1(cut.assumptions, registration.scenario.assumptions) ||
        !canonicalJsonEqualV1(cut.cadence, registration.scenario.cadence) ||
        cut.fractionalTrading !== registration.scenario.fractionalTrading ||
        inference.mode !== registration.scenario.inferenceMode ||
        inference.maximumCalls !== registration.scenario.maximumCalls ||
        report.jevInstructions.contentHash !== registration.scenario.jevInstructionsHash ||
        report.jevInstructions.contentHash !==
          (yield* Effect.fromResult(canonicalHashV1Result(report.jevInstructions.document)))
      )
        return yield* new SystemAssessmentError({
          message:
            'Sizing research arms must use the same registered cuts, execution settings and physical opening risk',
        })
      runs.add(report.runId)
      commonCutHash = cutHash
      const replayCalendar = yield* Effect.fromResult(
        normalizeMarketCalendarResult(
          cut.calendar.filter(({ date }) => requestedRange.start <= date && date <= requestedRange.end),
          requestedRange,
        ),
      )
      if (!canonicalJsonEqualV1(replayCalendar, registration.calendar))
        return yield* new SystemAssessmentError({
          message: 'Sizing research cannot substitute a registered market session',
        })

      const prepared = yield* Effect.fromResult(
        reproduceRegisteredJevBacktest(
          {
            ...comparisonInput,
            replicate: report.replayReplicate,
            jevInstructionsHash: report.jevInstructions.contentHash,
          },
          capture,
          binding.parameters,
        ),
      )
      if (
        report.runId !== prepared.runId ||
        !canonicalJsonEqualV1(backtestComparisonInput(prepared.input), comparisonInput) ||
        report.build.sourceRevision !== build.sourceRevision ||
        report.build.imageRepository !== build.imageRepository ||
        report.build.declaredImageDigest !== build.imageDigest ||
        report.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
        report.build.strategyParameterHash !== binding.strategy.parameterHash ||
        !canonicalJsonEqualV1(prepared.reportingWindows, reportingWindows) ||
        !canonicalJsonEqualV1(
          report.sessions.map((session) => session.sessionDate),
          sessions.map((session) => session.sessionDate),
        )
      )
        return yield* new SystemAssessmentError({
          message: `${policy} report differs from the native run, build or session windows`,
        })

      if (cut.equityExecutionTape !== undefined && equityExecutionTape === undefined)
        equityExecutionTape = yield* readEquityExecutionTape(
          Stream.make(yield* read(cut.equityExecutionTape.sha256)),
          cut.equityExecutionTape,
          prepared.equityExecutionTapeScope,
        )
      const brokerConfig = {
        ...(yield* Effect.fromResult(backtestBrokerEvidenceConfig(prepared))),
        ...(equityExecutionTape === undefined ? {} : { equityExecutionTape }),
      }
      const checkpoint = yield* Effect.fromResult(restoreReplayBrokerCheckpoint(report.brokerCheckpoint, brokerConfig))
      if (
        checkpoint.state.ledger.fills.some(
          (fill) => equityExecutionTape === undefined || instrumentMarket(fill.symbol) !== MarketKind.Equity,
        )
      )
        return yield* new SystemAssessmentError({
          message: `${policy} replay fills require a verified equity execution tape for quote provenance`,
        })
      if (!canonicalJsonEqualV1(report.brokerState, checkpoint.state))
        return yield* new SystemAssessmentError({
          message: `${policy} report broker state differs from its validated checkpoint`,
        })
      const tariff = yield* Effect.fromResult(
        registeredStrategyReplayInferenceTariff(arm.inferenceRateCard, interval, binding),
      )
      const retainedResponses = inference.mode === 'retained-responses'
      const callCount = report.inference.calls.length
      if (
        costs.asOf !== data.asOf ||
        !canonicalJsonEqualV1(costs.inferenceCalls, report.inference.calls) ||
        !canonicalJsonEqualV1(report.inference.definition, inference) ||
        !canonicalJsonEqualV1(inference.costs, tariff) ||
        callCount > inference.maximumCalls ||
        report.inference.providerDispatchCount !== (retainedResponses ? 0 : callCount) ||
        report.inference.retainedCallCount !== (retainedResponses ? callCount : 0)
      )
        return yield* new SystemAssessmentError({
          message: `${policy} costs differ from the retained inference, registered tariff or evidence cut`,
        })
      if (retainedResponses)
        yield* Effect.fromResult(validateRetainedReplayCalls(inference.recording, report.inference.calls))
      const orderAuthority = yield* Effect.fromResult(
        verifyReplayOrderAuthority({
          policy,
          arm,
          binding,
          report,
          prepared,
          source: cut.source,
          checkpoint,
          entrySizingControl,
          freshAnchorControl,
          admissionObservedAsOf: data.asOf,
        }),
      )
      const executionAttestation =
        observeExecution === undefined
          ? { status: 'UNATTESTED_OFFLINE_REPORT' as const, receiptHash: null }
          : yield* Effect.gen(function* () {
              const target = {
                registrationHash,
                sourceReceiptHash: data.sourceReceiptHash,
                usesEquityExecutionTape: registration.scenario.usesEquityExecutionTape,
                strategyBinding: binding,
                build: arm.build,
              }
              const rawReceipt = yield* observeExecution(
                policy === SizeOnly
                  ? { ...target, policy, entrySizingControl: control }
                  : policy === Candidate && candidateFreshAnchorControl !== undefined
                    ? { ...target, policy, freshAnchorControl: candidateFreshAnchorControl }
                    : { ...target, policy },
              )
              const attestation = yield* Effect.fromResult(
                verifyAttestedExecution({
                  policy,
                  arm,
                  binding,
                  registrationHash,
                  sourceReceiptHash: data.sourceReceiptHash,
                  reportFileHash,
                  reportHash,
                  report,
                  cut,
                  rawReceipt,
                }),
              )
              if (
                observedContainers.has(rawReceipt.containerId) ||
                (observedDaemon !== undefined && rawReceipt.daemonIdentityHash !== observedDaemon)
              )
                return yield* new SystemAssessmentError({
                  message: 'Sizing replay observations require distinct containers from one trusted daemon',
                })
              observedContainers.add(rawReceipt.containerId)
              observedDaemon = rawReceipt.daemonIdentityHash
              return attestation
            })
      const economics = yield* Effect.fromResult(
        reproduceScopedReplayEconomics(
          {
            sessions,
            costAllocationPlans: registration.costAllocationPlans,
            allocationMicros: opening.dayStartEquityMicros,
            accountBindingHash: arm.accountBindingHash,
            allocationRuleHash,
            tariff,
          },
          {
            openingCashMicros: brokerConfig.openingCashMicros,
            feeModel: brokerConfig.protocol.executionModel,
            feeMultiplierPpm: brokerConfig.assumptions.feeMultiplierPpm,
          },
          checkpoint,
          costs,
          verifiedSources,
        ),
      )
      const complete =
        [report, ...report.sessions].every((row) => row.completion === 'COMPLETE' && row.issues.length === 0) &&
        equityStopEvidenceIssues(checkpoint.state.orders, equityExecutionTape !== undefined).length === 0 &&
        economics.every((session) => session.complete)
      rows.push({
        policy,
        protocolHash: binding.protocolHash,
        reportFileHash,
        complete,
        orderAuthority,
        executionAttestation,
        sessions: economics,
      })
    }
    const series = rows.map((row) => {
      const netProfitMicros = row.sessions.map((session) => session.netEconomicPnlMicros)
      return row.complete && netProfitMicros.every((amount) => amount !== null)
        ? { policy: row.policy, netProfitMicros }
        : null
    })
    const [candidate, ...controls] = series
    const confidence =
      candidate !== undefined && candidate !== null && controls.every((control) => control !== null)
        ? yield* Effect.fromResult(
            conditionalConfidence(registration.statisticalPlan, candidate, controls, registration.attemptIndex),
          )
        : null
    return {
      schemaVersion: 'bayn.jev-sizing-research-report.v1',
      scope: 'RESEARCH_ONLY',
      qualification: 'NOT_ASSESSED',
      registrationHash,
      commonCutHash,
      openingRiskHash: data.openingFileHash,
      asOf: data.asOf,
      policies: rows,
      confidence,
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({
            message: cause instanceof Error ? cause.message : 'Sizing research assessment failed',
            cause,
          }),
    ),
  )
