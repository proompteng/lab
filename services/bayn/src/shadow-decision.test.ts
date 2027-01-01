import { equityRiskParityMode } from './jev/v47-equity-policy'
import { usesTimedAlphaFilter } from './jev/protocol-features'
import {
  cycleStoreFixture,
  noProtection,
  planFixtureIntents,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from './testing/execution-stores.test-support'
import { makePostgresFixture } from './testing/postgres-fixture.test-support'
import { isProtectedEntryTarget } from './strategy/runtime-decision'
import {
  decodeIntradayMomentumProtocol,
  defaultIntradayMomentumProtocolDocument,
} from './strategy/intraday-momentum/protocol'
import { maximumFundedBuyQuantities } from './jev/entry-sizing'
import {
  nativeJevCycleDraft,
  nativeJevMarketInputs,
  nativeJevDecisionEvidence,
  nativeJevBatchResult,
} from './jev/native.test-support'
import { makeJevObservation } from './jev/observation'
import { decodeJevPortfolio, JevPurpose } from './jev/portfolio'
import { decideJevEntry, jevPlanningTargetWeights } from './jev/decision'
import { equityMarketProfile } from './jev/markets'
import { intentPlanSchemaVersion } from './execution/contracts'
import { withProviderSessions } from './testing/market-calendar-fixture'
import { constructSimulatedSnapshot } from './market-data/streaming/snapshot'
import { reproduceRecordedStreamingDecision } from './market-data/streaming/recorded-decision.test-support'
import { streamingFixtureFromRaw } from './testing/streaming-market-fixture'
import { executionMarketDataBinding } from './observe-composition/intraday-market-data'
import { persistIntradayRecordRows } from './market-data/intraday/verification'
import { EquityCutFeed, SipDelayClass, sipTopics } from './market-data/sip/provenance'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { Cause, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Option, Redacted, Result, Schema } from 'effect'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Reactivity } from 'effect/reactivity'
import type { Statement } from 'effect/sql/Statement'
import { CycleStore } from './cycle/store/model'
import { CycleStoreLive, makeCycleStore, withWriterFenceCycleStore } from './cycle/store/postgres'
import {
  makeCycleQueries,
  maximumRetainedDecisionEntryBytes,
  maximumRetainedDecisionTotalBytes,
} from './cycle/store/queries'
import { makeCycleBindingPrograms } from './cycle/store/binding-program'
import { makeCycleMutationPrimitives, type CycleMutationPrimitives } from './cycle/store/mutations'
import { decodeDecisionInput } from './cycle/store/rows'
import { DecisionEvidenceMismatch, cycleStoreError, runCycleStore } from './cycle/store/model'
import { WriterFence, WriterFenceLive, type WriterFenceService } from './execution/writer-fence'
import { unusedEntryExpiresAt } from './cycle/entry-admission'
import { makeCycleReadPrograms } from './cycle/store/read-program'
import { cycleDecisionStoreEvidence } from './cycle/store/decision-contract'
import { PostgresClientLive } from './db/postgres-client'
import { postgresMigrations } from './db/postgres-migrations'
import { baynTestPostgresUrl } from './test-environment.test-support'
import { prepareClonedPostgres, type PostgresTestTemplate } from './testing/postgres-template.test-support'

import { CycleState, CycleTerminalReason, type AutonomousCycle } from './cycle/model'
import { makeCycleDraft } from './cycle/construction'
import {
  AccountStatus,
  Authority,
  IntentState,
  KillState,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  OrderSide as Side,
  TimeInForce,
  type AccountSnapshot,
  type Position,
  type Reconciliation,
} from './execution/contracts'
import { makeExecutionIntentFromDecodedPlan } from './execution/intents/domain'
import { IntentStoreError, type StoredIntent } from './execution/intents/domain'
import { MutationEventType, type MutationEvent } from './execution/mutations/model'
import { MutationOperation } from './broker/alpaca-mutations/model'
import { prepareMutationIntent } from './observe-composition/mutation-intent-interpreter'
import type { ReconciliationPassResult } from './reconciler'

import { bindCycleExecutionSession } from './execution-session'
import { canonicalHashV1Result, sha256 } from './hash'
import { CycleDecisionRow } from './forward-performance/postgres/model'
import { verifyPerformanceDecisions } from './forward-performance/postgres/projection'
import { IntradaySnapshotPurpose } from './market-data/intraday/model'
import { internVerifiedFrozenOrders, reconciledStateHash, type SettledOrderTail } from './reconciliation/broker-model'
import { BrokerMode, Gate, PolicySchema, Reason, evaluate, type Policy, StateSchema } from './risk'
import { strictParseOptions } from './schemas'
import {
  ActiveExecutionStages,
  ExecutionStageTimings,
  type ActiveExecutionStage,
  type ExecutionStageTiming,
} from './telemetry'
import {
  constructExecutionDecision as buildExecutionDecision,
  constructObserveShadowDecision as buildObserveShadowDecision,
  type ExecutionDecisionInput,
  type ObserveShadowDecisionInput,
  type ShadowDeltaRiskInput,
  type ShadowDecisionError,
} from './shadow-decision'
import {
  decodeExecutionDecisionDocument,
  executionDecisionPlannerInput,
  executionRiskState,
  decodeObserveShadowDecisionDocument,
  makeExecutionDecisionDocument,
  reconstructBoundIntradaySnapshot,
  type CycleDecisionDocument,
} from './shadow-decision-contract'
import { intradayMomentumExecutionModel } from './strategy/intraday-momentum/protocol'
import { makeJevMarketTestSnapshot as makeIntradayMomentumTestSnapshot } from './testing/jev-market-fixture'
import {
  intradaySnapshotReferencePricesSchemaVersion,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  TargetPlanStatus,
  type QuoteBoundTargetPlannerInput,
} from './target-planner/index'

const hash = (character: string): string => character.repeat(64)
const accountId = 'paper-account-1'
const sessionDate = '2026-08-18' as const
const observedAt = '2026-08-18T16:00:02.000Z'
const brokerObservedAt = '2026-08-18T16:00:00.000Z'
const accountingHash = hash('a')

const value = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const calendarMaterial = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: sessionDate, end: sessionDate },
  timeZone: 'UTC' as const,
  sessions: [
    {
      date: sessionDate,
      openAt: '2026-08-18T13:30:00.000Z',
      closeAt: '2026-08-18T20:00:00.000Z',
    },
  ],
})
const calendar = Object.freeze({
  ...calendarMaterial,
  normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)),
})

const protocol = value(decodeIntradayMomentumProtocol(defaultIntradayMomentumProtocolDocument))

const brokerState = (
  selectedAccountId = accountId,
  heldSymbol?: string,
  brokerObservedAt = '2026-08-18T16:00:00.000Z',
  reconciledAt = brokerObservedAt,
) => {
  const account: AccountSnapshot = {
    schemaVersion: 'bayn.paper-account-snapshot.v2',
    cryptoFeeTier: null,
    accountId: selectedAccountId,
    status: AccountStatus.Active,
    currency: 'USD',
    cashMicros: '100000000000',
    equityMicros: '100000000000',
    buyingPowerMicros: '100000000000',
    observedAt: brokerObservedAt,
  }
  const positions: Position[] =
    heldSymbol === undefined
      ? []
      : [
          {
            schemaVersion: 'bayn.position.v2',
            costBasisMicros: '100000000',
            accountId: selectedAccountId,
            symbol: heldSymbol,
            quantityAtoms: '1000000000',
            averageEntryPriceMicros: '100000000',
            marketPriceMicros: '100000000',
            marketValueMicros: '100000000',
            unrealizedPnlMicros: '0',
            observedAt: brokerObservedAt,
          },
        ]
  const orders = [] as const
  const stateHash = value(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: brokerObservedAt,
      orders,
      ordersObservedAt: brokerObservedAt,
      accountingHash,
    }),
  )
  const reconciliationMaterial = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: selectedAccountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.paper-reconciliation-id.v1',
      material: reconciliationMaterial,
    }),
  )
  const reconciliation: Reconciliation = {
    ...reconciliationMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...reconciliationMaterial, reconciliationId })),
  }
  return {
    account,
    positions,
    positionsObservedAt: brokerObservedAt,
    orders,
    ordersObservedAt: brokerObservedAt,
    reconciliation,
    stateHash,
  }
}

const policy = (account = accountId): Policy =>
  Schema.decodeUnknownSync(
    PolicySchema,
    strictParseOptions,
  )({
    schemaVersion: 'bayn.execution-risk-policy.v4',
    accountId: account,
    brokerMode: BrokerMode.Execution,
    allowedSymbols: protocol.candidateSymbols,
    allowedOrderTypes: [OrderType.Limit],
    allowedTimeInForce: [TimeInForce.Day],
    maxOrderNotionalMicros: '4000000000',
    maxSymbolExposureMicros: '4000000000',
    maxGrossExposureMicros: '4000000000',
    maxNetExposureMicros: '4000000000',
    maxDailyTradedNotionalMicros: '10000000000',
    maxDailyLossMicros: '100000000',
    maxDrawdownMicros: '100000000',
    maxIntentAgeMs: 120_000,
    maxBrokerStateAgeMs: 120_000,
    maxMarketDataAgeMs: 120_000,
    maxAdverseSlippageBps: 100,
    maxOpenOrders: 5,
    decisionTtlMs: 120_000,
  })

const makeFixture = (
  premiums: Readonly<Record<string, number>> = {},
  simulation = false,
  account = accountId,
  pricingStopOffsetMicros?: number,
): ObserveShadowDecisionInput => {
  const { protocol: jevProtocol, query: request } = nativeJevMarketInputs(
    JevPurpose.Entry,
    observedAt,
    undefined,
    calendar,
  )
  const simulatedFixture = ({ cut, query }: Pick<ReturnType<typeof streamingFixtureFromRaw>, 'cut' | 'query'>) => {
    const runId = hash('b')
    const source = {
      runId,
      sourceManifestHash: hash('c'),
      marketSources: [
        {
          universeId: query.universeId,
          universeSymbolHash: query.universeSymbolHash,
          symbols: query.universe,
          topics: { ...query.sourceTopics, features: equityMarketProfile.streamingInput.featureTopic },
        },
      ],
      deliveryModel: {
        schemaVersion: 'bayn.supplied-arrival-times.v1',
        description: 'Deterministic fixture arrivals',
        tieBreak: 'availability-topic-partition-offset',
      },
    } as const
    return value(
      constructSimulatedSnapshot(
        {
          runId,
          source,
          marketSources: source.marketSources,
          projection: { ...cut.projection, epoch: `historical-${runId}`, availabilityMode: 'simulated' },
          processedRecords: cut.projection.sequence,
          suppliedOffsets: cut.projection.offsets,
          lastArrival: null,
        },
        source,
        query,
      ),
    )
  }
  const source = streamingFixtureFromRaw(makeIntradayMomentumTestSnapshot(jevProtocol, request, premiums), request)
  const snapshot = simulation ? simulatedFixture(source) : source.snapshot
  const cycle: AutonomousCycle = {
    ...nativeJevCycleDraft(jevProtocol, source.snapshot.manifest.calendar, account, hash('1')),
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: observedAt,
    updatedAt: observedAt,
  }
  const decisionMarketData = value(executionMarketDataBinding(snapshot))
  const executionPolicy = policy(account)
  const broker = brokerState(account)
  const compiledDecision = (() => {
    const { stateHash: _stateHash, ...recordedBroker } = broker
    const portfolio = value(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: {
          ...recordedBroker,
          positionsObservedAt: brokerObservedAt,
          ordersObservedAt: brokerObservedAt,
          accountingHash,
          unknownOrderCount: 0,
        },
      }),
    )
    const observation = value(
      makeJevObservation({
        protocol: jevProtocol,
        cycleId: cycle.identity.cycleId,
        authorityGenerationHash: hash('6'),
        portfolio,
        snapshot,
      }),
    )
    const supportsEntry = Object.values(premiums).some((value) => value > 0)
    const evidence = nativeJevDecisionEvidence({ protocol: jevProtocol, observation }, supportsEntry)
    return value(
      decideJevEntry({
        ...evidence,
        decidedAt: observedAt,
        batchResult: nativeJevBatchResult(evidence.batchPlan, observedAt, () => supportsEntry),
      }),
    )
  })()
  const planningTargetWeights =
    compiledDecision.schemaVersion === 'bayn.jev-entry-target.v7'
      ? jevPlanningTargetWeights(compiledDecision)
      : compiledDecision.targetWeights
  const planningSymbols = Object.keys(planningTargetWeights)
  const hasEntryTargets =
    compiledDecision.schemaVersion === 'bayn.jev-entry-target.v7' && compiledDecision.selectedSymbols.length > 0
  const {
    candidateEvidencePolicy: _policy,
    benchmarkEvidencePolicy: _benchmark,
    candidateSymbols: _candidates,
    ...pricingBase
  } = request
  const pricingRequest = {
    ...pricingBase,
    symbols: planningSymbols,
    purpose: IntradaySnapshotPurpose.EntryPricing,
  }
  const pricing = (() => {
    if (!hasEntryTargets) return snapshot
    const original = makeIntradayMomentumTestSnapshot(jevProtocol, pricingRequest, premiums)
    const rawPricing = {
      ...original,
      quotes: original.quotes.map((quote) => {
        if (pricingStopOffsetMicros === undefined || compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7')
          return quote
        const plan = compiledDecision.exitPolicy.plans[quote.symbol]
        if (plan === undefined) return quote
        const bidPrice = (Number(plan.levels.stopPriceMicros) + pricingStopOffsetMicros) / 1_000_000
        return { ...quote, bidPrice, askPrice: bidPrice + 0.01 }
      }),
    }
    const capture = streamingFixtureFromRaw(rawPricing, pricingRequest)
    return simulation ? simulatedFixture(capture) : capture.snapshot
  })()
  const pricingMarketData = hasEntryTargets ? value(executionMarketDataBinding(pricing)) : decisionMarketData
  const marketData = pricingMarketData
  const priceMicros = Object.fromEntries(
    planningSymbols.map((symbol) => [
      symbol,
      String(Math.round((pricing.latestQuotes[symbol]?.askPrice ?? 0) * 1000000)),
    ]),
  )
  const bidPriceMicros = Object.fromEntries(
    planningSymbols.map((symbol) => [
      symbol,
      String(Math.round((pricing.latestQuotes[symbol]?.bidPrice ?? 0) * 1000000)),
    ]),
  )
  const askPriceMicros = Object.fromEntries(
    planningSymbols.map((symbol) => [
      symbol,
      String(Math.round((pricing.latestQuotes[symbol]?.askPrice ?? 0) * 1000000)),
    ]),
  )
  const priceMaterial = {
    schemaVersion: intradaySnapshotReferencePricesSchemaVersion,
    signalDate: sessionDate,
    observedAt,
    snapshotId: marketData.snapshotId,
    snapshotContentHash: marketData.contentHash,
    priceReference: 'verified-adverse-quote-boundary' as const,
    priceMicros,
    bidPriceMicros,
    askPriceMicros,
  }
  const plannerInput: QuoteBoundTargetPlannerInput = {
    schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
    strategyName: 'jev',
    cycleId: cycle.identity.cycleId,
    decisionHash: Result.getOrThrow(canonicalHashV1Result(compiledDecision)),
    policyHash: Result.getOrThrow(canonicalHashV1Result(executionPolicy)),
    accountId: account,
    signalDate: sessionDate,
    targetWeights: planningTargetWeights,
    referencePrices: { ...priceMaterial, contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)) },
    brokerState: {
      account: broker.account,
      positions: broker.positions,
      positionsObservedAt: brokerObservedAt,
      orders: broker.orders,
      ordersObservedAt: brokerObservedAt,
      accountingHash,
      reconciliation: broker.reconciliation,
      unknownOrderCount: 0,
    },
    precision: {
      ...intradayMomentumExecutionModel.precision,
      quantityIncrementAtoms: '1000000000',
    },
    allocationCapitalMicros: '10000000000',
    executionTerms: {
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      priceReference: 'verified-adverse-quote-boundary',
      snapshotId: marketData.snapshotId,
      snapshotContentHash: marketData.contentHash,
      maximumBuyQuantityAtoms:
        compiledDecision.schemaVersion === 'bayn.jev-entry-target.v7'
          ? value(
              maximumFundedBuyQuantities({
                plans: compiledDecision.exitPolicy.plans,
                askPriceMicros,
                targetWeights: jevPlanningTargetWeights(compiledDecision),
                capitalMicros: broker.account.equityMicros,
                precision: jevProtocol.executionModel.precision,
                ...(usesTimedAlphaFilter(jevProtocol) &&
                (pricingStopOffsetMicros === undefined || pricingStopOffsetMicros > 0)
                  ? { sizingMode: equityRiskParityMode(jevProtocol) }
                  : {}),
              }),
            )
          : {},
      maximumSellQuantityAtoms: Object.fromEntries(planningSymbols.map((symbol) => [symbol, '1000000000'])),
    },
    maximumInputAgeMs: 120_000,
    submissionCutoffAt: cycle.window.submissionCutoffAt,
    observedAt,
  }
  const targetPlan = value(planTargets(plannerInput))
  const boundExecutionSession = value(
    bindCycleExecutionSession({
      cycle,
      executionSessionDate: sessionDate,
      planningBrokerState: { observedAt: brokerObservedAt, contentHash: broker.stateHash },
      calendar,
      executionModel: intradayMomentumExecutionModel,
    }),
  )
  const riskInputs: ShadowDeltaRiskInput[] = targetPlan.intentTargets.map((target) => {
    const plannedTarget = targetPlan.targets.find(({ symbol }) => symbol === target.symbol)
    if (plannedTarget === undefined) throw new Error(`intraday fixture is missing ${target.symbol}`)
    return {
      symbol: target.symbol,
      limitPriceMicros: plannedTarget.referencePriceMicros,
      notionalLimitMicros: (
        (BigInt(target.quantityAtoms) * BigInt(plannedTarget.referencePriceMicros)) /
        1_000_000_000n
      ).toString(),
      state: Effect.runSync(
        Schema.decodeUnknownEffect(
          StateSchema,
          strictParseOptions,
        )({
          schemaVersion: 'bayn.paper-risk-state.v2',
          brokerMode: BrokerMode.Execution,
          account: broker.account,
          positions: broker.positions,
          positionsObservedAt: brokerObservedAt,
          orders: broker.orders,
          ordersObservedAt: brokerObservedAt,
          reconciliation: broker.reconciliation,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: hash('6'),
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: brokerObservedAt,
          },
          authorityObservedAt: brokerObservedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: broker.account.equityMicros,
          peakEquityMicros: broker.account.equityMicros,
          accountingHash,
          marketDataSymbol: target.symbol,
          marketDataHash: marketData.contentHash,
          executionMarketDataHash: marketData.contentHash,
          referencePriceMicros: plannedTarget.referencePriceMicros,
          expectedExecutionPriceMicros: plannedTarget.referencePriceMicros,
          marketDataObservedAt: marketData.observedAt,
          ...(hasEntryTargets && target.side === Side.Buy
            ? {
                entryQuote: {
                  eventAt: pricing.latestQuotes[target.symbol]?.eventAt,
                  maximumAgeMs: pricing.manifest.maximumQuoteAgeMs,
                },
              }
            : {}),
          executionSession: boundExecutionSession,
          reservedBuyingPowerMicros: '0',
          evaluatedAt: plannerInput.observedAt,
        }),
      ),
    }
  })
  return {
    cycle,
    snapshot: {
      snapshotId: decisionMarketData.snapshotId,
      contentHash: decisionMarketData.contentHash,
      finalizedAt: decisionMarketData.observedAt,
    },
    compiledDecision,
    decisionMarketDataRows: value(persistIntradayRecordRows(snapshot)),
    ...(hasEntryTargets ? { executionMarketDataRows: value(persistIntradayRecordRows(pricing)) } : {}),
    ...(hasEntryTargets ? { decisionMarketData } : {}),
    executionMarketData: marketData,
    plannerInput,
    targetPlan,
    policy: executionPolicy,
    riskInputs,
  }
}

const executionSession = (input: ObserveShadowDecisionInput) => {
  return value(
    bindCycleExecutionSession({
      cycle: input.cycle,
      executionSessionDate: sessionDate,
      planningBrokerState: {
        observedAt: input.plannerInput.brokerState.reconciliation.reconciledAt,
        contentHash: input.plannerInput.brokerState.reconciliation.observedHash,
      },
      calendar,
      executionModel: intradayMomentumExecutionModel,
    }),
  )
}

const fixtureRiskContext = (
  input: ObserveShadowDecisionInput,
  riskInputs = input.riskInputs,
): ExecutionDecisionInput['riskContext'] => {
  const state = riskInputs[0]?.state
  return {
    authority: state?.authority ?? {
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash: hash('6'),
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: brokerObservedAt,
    },
    authorityObservedAt: state?.authorityObservedAt ?? brokerObservedAt,
    unknownMutationCount: state?.unknownMutationCount ?? 0,
    dailyTradedNotionalMicros: state?.dailyTradedNotionalMicros ?? '0',
    dayStartEquityMicros: state?.dayStartEquityMicros ?? input.plannerInput.brokerState.account.equityMicros,
    peakEquityMicros: state?.peakEquityMicros ?? input.plannerInput.brokerState.account.equityMicros,
  }
}

const fixtures = new Map<string, ObserveShadowDecisionInput>()
const fixture = (
  premiums: Readonly<Record<string, number>> = {},
  simulation = false,
  account = accountId,
  pricingStopOffsetMicros?: number,
): ObserveShadowDecisionInput => {
  // Only the ordinary inputs are shared. Tests own their copies; alternate accounts and stop offsets
  // (including the multi-megabyte retention threshold fixtures) do not populate the cache.
  if (simulation || account !== accountId || pricingStopOffsetMicros !== undefined)
    return makeFixture(premiums, simulation, account, pricingStopOffsetMicros)
  const key = JSON.stringify(premiums)
  let original = fixtures.get(key)
  if (original === undefined) {
    original = makeFixture(premiums)
    fixtures.set(key, original)
  }
  return structuredClone(original)
}

const executionFixtureInput = (input: ObserveShadowDecisionInput): ExecutionDecisionInput => ({
  ...input,
  authorityGenerationHash: hash('6'),
  riskContext: fixtureRiskContext(input),
  executionSession: executionSession(input),
})

const makeCommittedEntry = async () => {
  const input = fixture({ AAPL: 0.02 })
  const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
  return { document, input }
}
let committedEntry: ReturnType<typeof makeCommittedEntry> | undefined
// Mutation-preparation cases vary durable state and time, not construction. Clone the
// document so no case reuses another case's object or its in-process validation receipt.
const committedEntryFixture = async () => structuredClone(await (committedEntry ??= makeCommittedEntry()))

const buildRetainedObservation = () => Effect.runPromise(buildObserveShadowDecision(fixture()))
let retainedObservation: ReturnType<typeof buildRetainedObservation> | undefined
const retainedObservationFixture = async () =>
  structuredClone(await (retainedObservation ??= buildRetainedObservation()))

const bindFixtureCycle = (input: ObserveShadowDecisionInput, document: CycleDecisionDocument): AutonomousCycle => ({
  ...input.cycle,
  bindings: { ...input.cycle.bindings, snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
})

const mockDecisionSql = makePostgresFixture({
  acquirer: Effect.die('Synthetic decision SQL must not connect to PostgreSQL'),
  compiler: PgClient.makeCompiler(undefined, false),
  spanAttributes: [],
})

const postgresLayer = (url: string) =>
  PostgresClientLive({
    operationTimeoutMs: 30_000,
    postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
  }).pipe(Layer.provideMerge(NodeServices.layer))

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test
let migratedTemplate: PostgresTestTemplate | undefined
beforeAll(async () => {
  if (baynTestPostgresUrl === undefined) return
  migratedTemplate = await prepareClonedPostgres(baynTestPostgresUrl, async (url) => {
    const runtime = ManagedRuntime.make(postgresLayer(url))
    try {
      await runtime.runPromise(postgresMigrations)
    } finally {
      await runtime.dispose()
    }
  })
})
afterAll(async () => migratedTemplate?.dispose())

const withDecisionDatabase = async <A, E>(
  program: Effect.Effect<A, E, PgClient.PgClient | CycleStore | WriterFence>,
) => {
  if (migratedTemplate === undefined) throw new Error('Missing disposable test database')
  const database = await migratedTemplate.clone()
  const runtime = ManagedRuntime.make(
    Layer.merge(CycleStoreLive, WriterFenceLive).pipe(Layer.provideMerge(postgresLayer(database.url))),
  )
  try {
    return await runtime.runPromise(program)
  } finally {
    try {
      await runtime.dispose()
    } finally {
      await database.dispose()
    }
  }
}

describe('intraday shadow decision', () => {
  test.each(['success', 'commit-failure', 'interruption'] as const)(
    'bound decision retention preserves the stored-row boundary after %s',
    async (outcome) => {
      const input = fixture()
      const original = await retainedObservationFixture()
      const persisted = JSON.parse(JSON.stringify(original))
      const digest = sha256(JSON.stringify(persisted))
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* mockDecisionSql
            let stored: unknown = persisted
            let missing = false
            let completion = false
            let superseded = false
            const matchedReads: boolean[] = []
            const sql = new Proxy(client, {
              get(target, key, receiver) {
                if (key === 'withTransaction')
                  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                    outcome === 'success'
                      ? effect
                      : effect.pipe(
                          Effect.andThen(
                            Effect.suspend(() => {
                              missing = true
                              return outcome === 'commit-failure'
                                ? Effect.fail(new Error('commit failed'))
                                : Effect.interrupt
                            }),
                          ),
                        )
                if (key === 'json') return (value: unknown) => client`${JSON.stringify(value)}`
                return Reflect.get(target, key, receiver)
              },
              apply(target, receiver, args) {
                const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
                const [query, parameters] = statement.compile()
                if (query === 'clock_timestamp()') return statement
                if (query.includes('INSERT INTO autonomous_cycle_shadow_decisions'))
                  return Effect.succeed([
                    {
                      decision_hash: persisted.contentHash,
                      tuple_version: '1:1:(0,1):1:0',
                      document_digest: digest,
                      document_bytes: Buffer.byteLength(JSON.stringify(stored), 'utf8'),
                    },
                  ])
                if (query.includes('UPDATE autonomous_cycles')) {
                  const c = input.cycle
                  return Effect.succeed([
                    {
                      cycle_id: c.identity.cycleId,
                      schema_version: c.schemaVersion,
                      identity_schema_version: c.identity.schemaVersion,
                      strategy_name: c.identity.strategyName,
                      qualification_run_id: c.identity.qualificationRunId,
                      strategy_protocol_hash: c.identity.strategyProtocolHash,
                      account_id: c.identity.accountId,
                      entry_attempt_ordinal: c.identity.entryAttemptOrdinal,
                      signal_session_date: null,
                      signal_calendar_version: null,
                      execution_policy_schema_version: c.identity.executionPolicy.schemaVersion,
                      execution_policy_hash: c.identity.executionPolicy.executionPolicyHash,
                      strategy_execution_model_hash: c.identity.executionPolicy.strategyExecutionModelHash,
                      submission_window_ms:
                        Date.parse(c.window.submissionCutoffAt) - Date.parse(c.window.submissionOpenAt),
                      submission_cutoff_before_open_ms: null,
                      submission_cutoff_after_open_ms: null,
                      warmup_after_open_ms: c.identity.executionPolicy.warmupAfterOpenMs,
                      submission_cutoff_before_close_ms: c.identity.executionPolicy.submissionCutoffBeforeCloseMs,
                      window_schema_version: c.window.schemaVersion,
                      execution_calendar_schema_version: c.window.executionCalendarSchemaVersion,
                      execution_calendar_source: c.window.executionCalendarSource,
                      execution_calendar_hash: c.window.executionCalendarHash,
                      execution_session_date: c.window.executionSessionDate,
                      signal_close_at: null,
                      publication_deadline_at: null,
                      submission_open_at: new Date(c.window.submissionOpenAt),
                      execution_open_at: new Date(c.window.executionOpenAt),
                      execution_close_at: new Date(c.window.executionCloseAt),
                      submission_cutoff_at: new Date(c.window.submissionCutoffAt),
                      state: c.state,
                      snapshot_id: persisted.bindings.snapshotId,
                      decision_hash: persisted.contentHash,
                      terminal_reason: c.terminalReason ?? null,
                      state_version: c.stateVersion + 1,
                      created_at: new Date(c.createdAt),
                      updated_at: new Date(persisted.createdAt),
                      terminal_at: c.terminalAt === undefined ? null : new Date(c.terminalAt),
                    },
                  ])
                }
                if (missing) return Effect.succeed([])
                const currentDigest = sha256(JSON.stringify(stored))
                const matches = parameters.at(-1) === currentDigest
                matchedReads.push(matches)
                return Effect.succeed([
                  {
                    document: matches ? null : JSON.parse(JSON.stringify(stored)),
                    matches_retained_document: matches,
                    document_digest: currentDigest,
                    decision_hash: persisted.contentHash,
                    tuple_version: '1:1:(0,1):1:0',
                    execution_completion_evidence_matches: completion,
                    execution_generation_is_superseded: superseded,
                  },
                ])
              },
            })
            const queries = makeCycleQueries(sql)
            const binding = makeCycleBindingPrograms(
              sql,
              {
                ...queries,
                decisionEvidenceMismatch: () => Effect.succeed(null),
              },
              {
                readLocked: () => Effect.succeed(input.cycle),
                requireApplied: () => Effect.void,
              } as unknown as CycleMutationPrimitives,
            )
            const bound = yield* binding
              .bindDecision(input.cycle.identity.cycleId, original, original.createdAt)
              .pipe(Effect.exit)
            const read = () => queries.selectDecisionDocuments(input.cycle.identity.cycleId)
            if (outcome !== 'success') {
              expect(Exit.isFailure(bound)).toBe(true)
              expect(yield* read()).toEqual([])
              expect(matchedReads).toEqual([])
              return
            }
            expect(Exit.isSuccess(bound)).toBe(true)
            Object.defineProperty(original.bindings, 'accountId', { value: 'caller-poison' })
            const first = (yield* read())[0]
            expect(first).toEqual(persisted)
            expect(matchedReads).toEqual([true])
            if (first === undefined) throw new Error('Expected the bound document')
            expect(() => Object.defineProperty(first.bindings, 'accountId', { value: 'poison' })).toThrow()
            completion = true
            superseded = true
            const second = (yield* read())[0]
            if (second === undefined) throw new Error('Expected the repeated document')
            expect(cycleDecisionStoreEvidence(second)).toEqual({
              executionCompletionEvidenceMatches: true,
              executionGenerationIsSuperseded: true,
            })
            // A rolled-back/missing row cannot be resurrected by the retained input.
            missing = true
            expect(yield* read()).toEqual([])
            missing = false
            // A rewritten row with the same claimed hash must cross full validation.
            stored = { ...persisted, bindings: { ...persisted.bindings, accountId: 'corrupt-same-hash' } }
            expect(Result.isFailure(yield* Effect.result(read()))).toBe(true)
            expect(matchedReads).toEqual([true, true, false])
          }),
        ).pipe(Effect.provide(Reactivity.layer)),
      )
    },
  )

  test.each([{}, { AAPL: 0.02 }])(
    'a new reconciliation of the same Jev observation preserves the exact planner and risk inputs: %j',
    async (premiums) => {
      const input = fixture(premiums)
      const { reconciliation } = brokerState(accountId, undefined, brokerObservedAt, '2026-08-18T16:00:00.001Z')
      const plannerInput = {
        ...input.plannerInput,
        brokerState: { ...input.plannerInput.brokerState, reconciliation },
      }
      const session = executionSession({ ...input, plannerInput })
      const document = await Effect.runPromise(
        buildExecutionDecision({
          ...executionFixtureInput(input),
          plannerInput,
          executionSession: session,
          targetPlan: value(planTargets(plannerInput)),
          riskInputs: input.riskInputs.map((risk) => ({
            ...risk,
            state: { ...risk.state, reconciliation, executionSession: session },
          })),
        }),
      )
      expect(Object.hasOwn(document.plannerInput ?? {}, 'brokerState')).toBe(false)
      expect(document.plannerInput?.refreshedReconciliation).toEqual(reconciliation)
      const decoded = value(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(document))))
      expect(executionDecisionPlannerInput(decoded)).toEqual(plannerInput)
      const { contentHash: _hash, ...material } = document
      if (document.orderedIntentIds.length > 0) {
        const risk = decoded.deltaRisk[0]
        if (risk?.facts === undefined) throw new Error('Missing execution risk facts')
        expect(risk.facts.state.orders).toBe('PLANNER')
        const state = { ...risk.facts.state, orders: plannerInput.brokerState.orders }
        const expanded = value(
          makeExecutionDecisionDocument({ ...material, deltaRisk: [{ ...risk, facts: { ...risk.facts, state } }] }),
        )
        expect(expanded.deltaRisk[0]?.evaluation).toEqual(risk.evaluation)
        expect(expanded.orderedIntentIds).toEqual(document.orderedIntentIds)
        expect(expanded.contentHash).not.toBe(document.contentHash)
        const inconsistent = { ...risk.facts.state, ordersObservedAt: '2026-08-18T16:00:00.002Z' }
        expect(
          Result.isFailure(
            makeExecutionDecisionDocument({
              ...material,
              deltaRisk: [{ ...risk, facts: { ...risk.facts, state: inconsistent } }],
            }),
          ),
        ).toBe(true)
      }
      const full = value(makeExecutionDecisionDocument({ ...material, plannerInput }))
      expect(document.targetPlan).toEqual(full.targetPlan)
      expect(document.deltaRisk).toEqual(full.deltaRisk)
      expect(value(reproduceRecordedStreamingDecision(decoded)).snapshots).toEqual(
        value(reproduceRecordedStreamingDecision(full)).snapshots,
      )
      const { brokerState: state, ...facts } = plannerInput
      for (const invalid of [
        facts,
        { ...facts, refreshedReconciliation: input.plannerInput.brokerState.reconciliation },
        { ...facts, refreshedReconciliation: { ...reconciliation, contentHash: hash('f') } },
        { ...document.plannerInput, brokerState: state },
      ]) {
        expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, plannerInput: invalid }))).toBe(true)
      }
    },
  )

  test('a refreshed planning cut keeps its own state and cannot substitute the earlier observation', async () => {
    const input = fixture()
    const refreshed = brokerState(accountId, undefined, '2026-08-18T16:00:00.001Z')
    const plannerInput = {
      ...input.plannerInput,
      brokerState: {
        ...input.plannerInput.brokerState,
        account: refreshed.account,
        positionsObservedAt: refreshed.positionsObservedAt,
        ordersObservedAt: refreshed.ordersObservedAt,
        reconciliation: refreshed.reconciliation,
      },
    }
    const document = await Effect.runPromise(
      buildExecutionDecision({
        ...executionFixtureInput(input),
        plannerInput,
        targetPlan: value(planTargets(plannerInput)),
      }),
    )
    expect(Object.hasOwn(document.plannerInput ?? {}, 'brokerState')).toBe(true)
    expect(executionDecisionPlannerInput(document)?.brokerState).toEqual(plannerInput.brokerState)
    const { contentHash: _hash, ...material } = document
    const { brokerState: _state, ...plannerFacts } = plannerInput
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, plannerInput: plannerFacts }))).toBe(true)
  })

  test.each([{}, { AAPL: 0.02 }])(
    'Jev decisions reuse identical broker state and verified observation rows: %j',
    async (premiums) => {
      const input = fixture(premiums)
      const complete = executionFixtureInput(input)
      const target = input.compiledDecision
      if (!isProtectedEntryTarget(target)) throw new Error('Expected a protected entry fixture')
      expect(value(canonicalHashV1Result(input.plannerInput.brokerState))).toBe(
        value(canonicalHashV1Result(target.evidence.observation.portfolio.brokerState)),
      )
      const legacy = await Effect.runPromise(buildExecutionDecision(complete))
      expect(Object.hasOwn(legacy.plannerInput ?? {}, 'brokerState')).toBe(false)
      const { contentHash: _hashWithRows, ...withRows } = legacy
      const uncompressed = value(makeExecutionDecisionDocument({ ...withRows, plannerInput: input.plannerInput }))
      expect(Result.isSuccess(decodeExecutionDecisionDocument(uncompressed))).toBe(true)
      expect(legacy.targetPlan).toEqual(uncompressed.targetPlan)
      expect(legacy.deltaRisk).toEqual(uncompressed.deltaRisk)
      expect(Buffer.byteLength(JSON.stringify(legacy))).toBeLessThan(Buffer.byteLength(JSON.stringify(uncompressed)))
      const { decisionMarketDataRows: rows, ...compact } = complete
      const document = await Effect.runPromise(buildExecutionDecision(compact))
      const baseline = {
        documentBytes: Buffer.byteLength(JSON.stringify(legacy)),
        duplicatedRowBytes: Buffer.byteLength(JSON.stringify(rows)),
      }
      expect(document.decisionMarketDataRows).toBeUndefined()
      const { contentHash: _legacyHash, decisionMarketDataRows: _legacyRows, ...legacyMaterial } = legacy
      const { contentHash: _compactHash, ...compactMaterial } = document
      expect(compactMaterial).toEqual(legacyMaterial)
      expect(Result.isSuccess(decodeExecutionDecisionDocument(legacy))).toBe(true)
      expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
      expect(value(reproduceRecordedStreamingDecision(document)).snapshots).toHaveLength(
        value(reproduceRecordedStreamingDecision(legacy)).snapshots.length,
      )
      expect(baseline.documentBytes - Buffer.byteLength(JSON.stringify(document))).toBeGreaterThanOrEqual(
        baseline.duplicatedRowBytes,
      )
      const { contentHash: _hash, ...material } = document
      expect(
        Result.isFailure(
          makeExecutionDecisionDocument({
            ...material,
            decisionMarketDataRows: { bars: [], quotes: [], trades: [] },
          }),
        ),
      ).toBe(true)
    },
  )

  test.each([0, -10000])('durable Jev entry rejects a verified quote %s micros from its stop', async (offset) => {
    const input = fixture({ AAPL: 0.02 }, false, accountId, offset)
    expect(input.targetPlan.intentTargets.length).toBeGreaterThan(0)
    const result = await Effect.runPromise(Effect.result(buildExecutionDecision(executionFixtureInput(input))))
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) expect(result.failure.failure).toBe('contract')
  })

  test('durable Jev entry accepts a verified quote above its v46 effective stop floor', async () => {
    const input = fixture({ AAPL: 0.02 }, false, accountId, 200_000)
    expect(input.targetPlan.intentTargets.length).toBeGreaterThan(0)
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
    const bound = await Effect.runPromise(
      decodeDecisionInput({
        cycleId: document.bindings.cycleId,
        document,
        observedAt: document.createdAt,
      }),
    )
    expect(bound.document).toBe(document)
    expect(Object.isFrozen(document)).toBe(true)
    expect(Object.isFrozen(document.bindings)).toBe(true)
    expect(Object.isFrozen(executionDecisionPlannerInput(document)?.brokerState.account)).toBe(true)
    expect(Object.isFrozen(input.plannerInput.brokerState.account)).toBe(false)
    expect(executionDecisionPlannerInput(document)?.brokerState.account).not.toBe(
      input.plannerInput.brokerState.account,
    )
    expect(() => Object.assign(document.bindings, { accountId: 'mutated' })).toThrow()
    const copy = structuredClone(document)
    Object.assign(copy.bindings, { accountId: 'mutated' })
    expect(
      Result.isFailure(
        await Effect.runPromise(
          Effect.result(
            decodeDecisionInput({
              cycleId: document.bindings.cycleId,
              document: copy,
              observedAt: document.createdAt,
            }),
          ),
        ),
      ),
    ).toBe(true)
    expect(Result.isFailure(makeExecutionDecisionDocument(document))).toBe(true)
  })

  test.each(['bayn.paper-target-planner-input.v1', 'bayn.paper-target-planner-input.v2'])(
    'retains historical %s decision identities in financial reads without making them executable',
    async (schemaVersion) => {
      const { input, document } = await committedEntryFixture()
      const row = Schema.decodeUnknownSync(CycleDecisionRow)({
        cycle_id: document.bindings.cycleId,
        decision_hash: document.contentHash,
        document,
        created_at: new Date(document.createdAt),
      })
      expect(verifyPerformanceDecisions([row]).verifiedRows).toHaveLength(1)
      const { executionTerms: _terms, allocationCapitalMicros, ...currentInput } = input.plannerInput
      const referenceMaterial = {
        schemaVersion: 'bayn.signal-session-reference-prices.v1',
        signalDate: currentInput.signalDate,
        observedAt: currentInput.referencePrices.observedAt,
        priceMicros: currentInput.referencePrices.priceMicros,
      }
      const retiredInput = {
        ...currentInput,
        schemaVersion,
        ...(schemaVersion.endsWith('.v2') ? { allocationCapitalMicros } : {}),
        referencePrices: {
          ...referenceMaterial,
          contentHash: value(canonicalHashV1Result(referenceMaterial)),
        },
      }
      const { contentHash: _contentHash, ...currentMaterial } = document
      const retainedMaterial = { ...currentMaterial, plannerInput: retiredInput }
      const retainedDocument = {
        ...retainedMaterial,
        contentHash: value(canonicalHashV1Result(retainedMaterial)),
      }
      const retainedRow = { ...row, decision_hash: retainedDocument.contentHash, document: retainedDocument }
      const originalBytes = JSON.stringify(retainedRow)
      expect(Result.isFailure(decodeExecutionDecisionDocument(retainedDocument))).toBe(true)
      const projected = verifyPerformanceDecisions([retainedRow, row, retainedRow])
      expect(projected.verifiedRows.map(({ decision_hash }) => decision_hash)).toEqual([document.contentHash])
      expect(projected.unverifiedDecisionHashes).toEqual([retainedDocument.contentHash])
      expect(JSON.stringify(retainedRow)).toBe(originalBytes)
    },
  )

  test('decision rereads reuse only the actual stored digest and retain current database evidence', async () => {
    const original = await Effect.runPromise(buildObserveShadowDecision(fixture()))
    const alternate = await Effect.runPromise(buildObserveShadowDecision(fixture({}, false, 'another-account')))
    const persisted = structuredClone(original)
    let stored: unknown = persisted
    let completion = false
    let superseded = false
    let missing = false
    let queries = 0
    const suppliedDocuments: unknown[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          const released = yield* Deferred.make<void>()
          let pauseNext = false
          const client = yield* mockDecisionSql
          const sql = new Proxy(client, {
            get(target, property, receiver) {
              if (property === 'json') return (value: unknown) => JSON.stringify(value)
              return Reflect.get(target, property, receiver)
            },
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query, parameters] = statement.compile()
              if (query === 'clock_timestamp()') return statement
              expect(query).toContain("sha256(convert_to(document::text, 'UTF8'))")
              expect(query).toContain('paper_cycle_completion_evidence_matches')
              expect(query).toContain('paper_cycle_generation_is_superseded')
              const supplied = parameters.at(-1)
              suppliedDocuments.push(supplied)
              const digest = sha256(JSON.stringify(stored))
              const matches = supplied === digest
              queries += 1
              const result = Effect.succeed(
                missing
                  ? []
                  : [
                      {
                        // A matching SQL witness alone selects the retained body;
                        // mismatch must decode the complete newly read document.
                        document: matches ? null : stored,
                        matches_retained_document: matches,
                        document_digest: digest,
                        decision_hash: persisted.contentHash,
                        tuple_version: '1:1:(0,1):1:0',
                        execution_completion_evidence_matches: completion,
                        execution_generation_is_superseded: superseded,
                      },
                    ],
              )
              if (!pauseNext) return result
              pauseNext = false
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(released)),
                Effect.andThen(result),
              )
            },
          })
          const store = makeCycleQueries(sql)
          const read = () => store.selectDecisionDocuments(original.bindings.cycleId)
          const cold = (yield* read())[0]
          expect(cold).toEqual(original)
          if (cold === undefined) throw new Error('Expected cold document')
          expect(suppliedDocuments).toEqual([null])
          expect(() => Object.defineProperty(cold.bindings, 'accountId', { value: 'caller-poison' })).toThrow()
          const first = (yield* read())[0]
          expect(suppliedDocuments[1]).toEqual(sha256(JSON.stringify(persisted)))
          expect(first).toEqual(persisted)
          if (first === undefined) throw new Error('Expected retained document')
          expect(cycleDecisionStoreEvidence(first)).toEqual({
            executionCompletionEvidenceMatches: false,
            executionGenerationIsSuperseded: false,
          })
          expect(first.bindings).toBe(cold.bindings)
          expect(() => Object.defineProperty(first.bindings, 'accountId', { value: 'return-poison' })).toThrow()
          completion = true
          superseded = true
          const second = (yield* read())[0]
          expect(second).toEqual(persisted)
          if (second === undefined) throw new Error('Expected reread document')
          expect(cycleDecisionStoreEvidence(second)).toEqual({
            executionCompletionEvidenceMatches: true,
            executionGenerationIsSuperseded: true,
          })
          stored = { ...persisted, bindings: { ...persisted.bindings, accountId: 'corrupt-same-hash' } }
          expect(Result.isFailure(yield* Effect.result(read()))).toBe(true)
          stored = alternate
          expect(yield* read()).toEqual([alternate])
          // A retained read cannot create a missing row.
          missing = true
          expect(yield* read()).toEqual([])
          expect(suppliedDocuments[5]).toEqual(sha256(JSON.stringify(alternate)))
          expect(queries).toBe(6)
          missing = false
          stored = persisted
          expect(yield* read()).toEqual([persisted])
          pauseNext = true
          const pending = yield* Effect.forkChild(read())
          yield* Deferred.await(started)
          stored = alternate
          expect(yield* read()).toEqual([alternate])
          yield* Deferred.succeed(released, undefined)
          expect(yield* Fiber.join(pending)).toEqual([persisted])
          expect(queries).toBe(9)
          const exotic = structuredClone(persisted)
          const alteredJson = new Proxy(exotic.bindings, {
            get(target, key, receiver) {
              if (key === 'toJSON') return () => ({ ...target, accountId: 'serialized-poison' })
              return Reflect.get(target, key, receiver)
            },
          })
          Object.defineProperty(exotic, 'bindings', { value: alteredJson })
          stored = JSON.parse(JSON.stringify(exotic))
          expect(Result.isFailure(yield* Effect.result(read()))).toBe(true)
        }),
      ).pipe(Effect.provide(Reactivity.layer)),
    )
  })

  test.each([true, false])(
    'decision retention is byte bounded (within budget: %s)',
    async (retained) => {
      const base = await Effect.runPromise(buildObserveShadowDecision(fixture()))
      const baseJson = JSON.stringify(base)
      const accountCopies = baseJson.split(accountId).length - 1
      expect(accountCopies).toBeGreaterThan(0)
      const targetBytes = maximumRetainedDecisionEntryBytes + (retained ? -512 : 512)
      const accountLength = Math.floor((targetBytes - Buffer.byteLength(baseJson)) / accountCopies) + accountId.length
      const document = await Effect.runPromise(
        buildObserveShadowDecision(fixture({}, false, 'a'.repeat(accountLength))),
      )
      expect(Buffer.byteLength(JSON.stringify(document)) <= maximumRetainedDecisionEntryBytes).toBe(retained)
      const digest = sha256(JSON.stringify(document))
      for (const seeded of [false, true]) {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* mockDecisionSql
              const hasRetainedBody: boolean[] = []
              const sql = new Proxy(client, {
                apply(target, receiver, args) {
                  const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
                  const [query, parameters] = statement.compile()
                  if (query === 'clock_timestamp()') return statement
                  const supplied = parameters.at(-1)
                  hasRetainedBody.push(supplied !== null)
                  return Effect.succeed([
                    {
                      document: supplied === null ? document : null,
                      matches_retained_document: supplied !== null,
                      document_digest: digest,
                      decision_hash: document.contentHash,
                      tuple_version: '1:1:(0,1):1:0',
                      execution_completion_evidence_matches: false,
                      execution_generation_is_superseded: false,
                    },
                  ])
                },
              })
              const queries = makeCycleQueries(sql)
              if (seeded) yield* queries.retainDecisionInput(document, digest)
              for (let read = 0; read < 2; read += 1) {
                const result = yield* queries.selectDecisionDocuments(document.bindings.cycleId)
                expect(result[0]?.contentHash).toBe(document.contentHash)
              }
              expect(hasRetainedBody).toEqual([seeded && retained, retained])
            }),
          ).pipe(Effect.provide(Reactivity.layer)),
        )
      }
    },
    30_000,
  )

  test('decision retention keeps concurrent cycles warm and enforces the total byte ceiling via LRU eviction', async () => {
    const docA = await Effect.runPromise(buildObserveShadowDecision(fixture({}, false, 'a'.repeat(64))))
    const docB = await Effect.runPromise(buildObserveShadowDecision(fixture({}, false, 'b'.repeat(64))))
    const docByCycle = new Map([
      [docA.bindings.cycleId, docA],
      [docB.bindings.cycleId, docB],
    ])
    const digestByCycle = new Map([
      [docA.bindings.cycleId, sha256(JSON.stringify(docA))],
      [docB.bindings.cycleId, sha256(JSON.stringify(docB))],
    ])
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* mockDecisionSql
          const tupleMatchesSent: boolean[] = []
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query, parameters] = statement.compile()
              if (query === 'clock_timestamp()') return statement
              const cycleId = String(parameters.at(-3))
              const tupleEnabled = parameters[1] === true
              tupleMatchesSent.push(tupleEnabled)
              const doc = docByCycle.get(cycleId)!
              return Effect.succeed([
                {
                  document: tupleEnabled ? null : doc,
                  matches_retained_document: tupleEnabled,
                  document_digest: digestByCycle.get(cycleId)!,
                  decision_hash: doc.contentHash,
                  tuple_version: `1:1:(0,1):${cycleId === docA.bindings.cycleId ? 1 : 2}:0`,
                  execution_completion_evidence_matches: false,
                  execution_generation_is_superseded: false,
                },
              ])
            },
          })
          const queries = makeCycleQueries(sql)
          // Seed both concurrent cycles, then alternate reads: every repeat must hit the tuple guard.
          yield* queries.selectDecisionDocuments(docA.bindings.cycleId)
          yield* queries.selectDecisionDocuments(docB.bindings.cycleId)
          yield* queries.selectDecisionDocuments(docA.bindings.cycleId)
          yield* queries.selectDecisionDocuments(docB.bindings.cycleId)
          expect(tupleMatchesSent).toEqual([false, false, true, true])
        }),
      ).pipe(Effect.provide(Reactivity.layer)),
    )

    // Verify total-byte LRU eviction: three ~12 MiB entries exceed the 32 MiB budget and evict the oldest.
    const makeLargeDoc = async (tag: string) => {
      const base = await Effect.runPromise(buildObserveShadowDecision(fixture({}, false, tag)))
      const baseJson = JSON.stringify(base)
      const copies = baseJson.split(tag).length - 1
      const targetBytes = 12 * 1024 * 1024
      const accountLength = Math.floor((targetBytes - Buffer.byteLength(baseJson)) / copies) + tag.length
      return Effect.runPromise(
        buildObserveShadowDecision(
          fixture({}, false, tag.repeat(Math.ceil(accountLength / tag.length)).slice(0, accountLength)),
        ),
      )
    }
    const large1 = await makeLargeDoc('x'.repeat(16))
    const large2 = await makeLargeDoc('y'.repeat(16))
    const large3 = await makeLargeDoc('z'.repeat(16))
    expect(
      Buffer.byteLength(JSON.stringify(large1)) +
        Buffer.byteLength(JSON.stringify(large2)) +
        Buffer.byteLength(JSON.stringify(large3)),
    ).toBeGreaterThan(maximumRetainedDecisionTotalBytes)
    const largeDocs = new Map([
      [large1.bindings.cycleId, large1],
      [large2.bindings.cycleId, large2],
      [large3.bindings.cycleId, large3],
    ])
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* mockDecisionSql
          const tupleMatchesSent: boolean[] = []
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query, parameters] = statement.compile()
              if (query === 'clock_timestamp()') return statement
              const cycleId = String(parameters.at(-3))
              const tupleEnabled = parameters[1] === true
              tupleMatchesSent.push(tupleEnabled)
              const doc = largeDocs.get(cycleId)!
              return Effect.succeed([
                {
                  document: tupleEnabled ? null : doc,
                  matches_retained_document: tupleEnabled,
                  document_digest: sha256(cycleId),
                  decision_hash: doc.contentHash,
                  tuple_version: '1:1:(0,1):1:0',
                  execution_completion_evidence_matches: false,
                  execution_generation_is_superseded: false,
                },
              ])
            },
          })
          const queries = makeCycleQueries(sql)
          yield* queries.selectDecisionDocuments(large1.bindings.cycleId)
          yield* queries.selectDecisionDocuments(large2.bindings.cycleId)
          // Refresh large1, then insert large3 -> large2 (LRU) must be evicted while large1 stays retained.
          yield* queries.selectDecisionDocuments(large1.bindings.cycleId)
          yield* queries.selectDecisionDocuments(large3.bindings.cycleId)
          yield* queries.selectDecisionDocuments(large1.bindings.cycleId)
          yield* queries.selectDecisionDocuments(large2.bindings.cycleId)
          expect(tupleMatchesSent).toEqual([false, false, true, false, true, false])
        }),
      ).pipe(Effect.provide(Reactivity.layer)),
    )
  }, 60_000)

  test('decision receipt preserves query failures, defects, cancellation and duplicate guards', async () => {
    const document = await retainedObservationFixture()
    const activeStages = new Map<symbol, ActiveExecutionStage>()
    const stageTimings = new Map<string, ExecutionStageTiming>()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          const failure = cycleStoreError({
            operation: 'read-decision-document',
            failure: 'query',
            message: 'test query failure',
          })
          const defect = new Error('test query defect')
          let mode: 'success' | 'failure' | 'defect' | 'wait' | 'duplicate' = 'success'
          const client = yield* mockDecisionSql
          const sql = new Proxy(client, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              const [query, parameters] = statement.compile()
              if (query === 'clock_timestamp()') return statement
              if (mode === 'failure') return Effect.fail(failure)
              if (mode === 'defect') return Effect.die(defect)
              if (mode === 'wait') return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              const supplied = parameters.at(-1)
              const row = {
                document: supplied === null ? document : null,
                matches_retained_document: supplied !== null,
                document_digest: sha256(JSON.stringify(document)),
                decision_hash: document.contentHash,
                tuple_version: '1:1:(0,1):1:0',
                execution_completion_evidence_matches: false,
                execution_generation_is_superseded: false,
              }
              return Effect.succeed(mode === 'duplicate' ? [row, row] : [row])
            },
          })
          const queries = makeCycleQueries(sql)
          const read = () => queries.selectDecisionDocuments(document.bindings.cycleId)
          expect(yield* read()).toEqual([document])
          mode = 'failure'
          const failed = yield* read().pipe(Effect.result)
          expect(Result.isFailure(failed) && failed.failure === failure).toBe(true)
          mode = 'defect'
          const died = yield* read().pipe(Effect.exit)
          expect(Exit.isFailure(died) && Cause.squash(died.cause) === defect).toBe(true)
          mode = 'wait'
          const pending = yield* Effect.forkChild(read())
          yield* Deferred.await(started)
          expect(activeStages.size).toBe(1)
          yield* Fiber.interrupt(pending)
          const interrupted = yield* Fiber.await(pending)
          expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true)
          mode = 'duplicate'
          const duplicate = yield* makeCycleReadPrograms(queries)
            .readDecisionDocument(document.bindings.cycleId)
            .pipe(Effect.result)
          expect(Result.isFailure(duplicate) && duplicate.failure.failure === 'invariant').toBe(true)
          expect(activeStages.size).toBe(0)
          expect(stageTimings.get('bayn.cycle.decision-read:read-decision-document')).toMatchObject({
            count: 5,
            failures: 2,
            interruptions: 1,
          })
        }),
      ).pipe(
        Effect.provide(Reactivity.layer),
        Effect.provideService(ActiveExecutionStages, activeStages),
        Effect.provideService(ExecutionStageTimings, stageTimings),
      ),
    )
  })

  postgresTest.each(['statement', 'commit'] as const)(
    'migrated cycle guard rolls back entry lease rejection at %s and permits normal expiry',
    async (rejectedAt) => {
      const original = fixture({ AAPL: 0.02 }, false, `replay-${hash('e')}`)
      const input = {
        ...original,
        cycle: { ...original.cycle, createdAt: brokerObservedAt, updatedAt: brokerObservedAt },
      }
      const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
      const expiredAt = new Date(unusedEntryExpiresAt(input.cycle)).toISOString()
      await withDecisionDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const fence = yield* WriterFence
          yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
            VALUES (${input.cycle.identity.accountId}, ${hash('e')}, ${document.createdAt})`
          const cycles = yield* makeCycleStore()
          yield* cycles.acquire(value(makeCycleDraft(input.cycle.identity, input.cycle.window)), input.cycle.createdAt)
          yield* cycles.activate(input.cycle.identity.cycleId, input.cycle.updatedAt)
          const expire = sql`UPDATE simulated_execution_clocks SET observed_at = ${expiredAt}
            WHERE account_id = ${input.cycle.identity.accountId}`
          // Exercise the migrated row and deferred guards with a complete decoded document,
          // independently of external source and capital-activation fixture setup.
          const binding = runCycleStore(
            'bind-decision',
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO autonomous_cycle_shadow_decisions (cycle_id, schema_version, document, created_at)
              VALUES (${input.cycle.identity.cycleId}, ${document.schemaVersion}, ${sql.json(document)}, ${document.createdAt})`
                if (rejectedAt === 'statement') yield* expire
                yield* sql`UPDATE autonomous_cycles SET snapshot_id = ${document.bindings.snapshotId},
              decision_hash = ${document.contentHash}, state_version = state_version + 1,
              updated_at = ${document.createdAt} WHERE cycle_id = ${input.cycle.identity.cycleId}`
                if (rejectedAt === 'commit') yield* expire
                return { cycle: input.cycle, changed: true }
              }),
            ),
          )
          const fenced = withWriterFenceCycleStore({ ...cycles, bindDecision: () => binding }, fence, {
            commit: (intent, decision) =>
              Effect.succeed({
                record: { intent, decision, stateVersion: 2, updatedAt: document.createdAt },
                deduplicated: false,
              }),
          })
          const result = yield* fenced
            .bindDecision(input.cycle.identity.cycleId, document, document.createdAt)
            .pipe(Effect.result)
          expect(result).toMatchObject({
            _tag: 'Failure',
            failure: { failure: 'entry-expired', persistenceFailure: 'constraint' },
          })
          expect(Option.getOrThrow(yield* cycles.read(input.cycle.identity.cycleId))).toMatchObject({
            state: CycleState.Active,
            bindings: {},
          })
          expect(Option.isNone(yield* cycles.readDecisionDocument(input.cycle.identity.cycleId))).toBe(true)
          const [counts] = yield* sql`SELECT (SELECT count(*)::integer FROM intents) AS intents,
            (SELECT count(*)::integer FROM mutation_events) AS mutations, (SELECT count(*)::integer FROM orders) AS orders`
          expect(counts).toEqual({ intents: 0, mutations: 0, orders: 0 })
          const blocked = yield* fenced.block(
            input.cycle.identity.cycleId,
            CycleTerminalReason.UnusedEntryExpired,
            expiredAt,
          )
          expect(blocked.cycle).toMatchObject({
            state: CycleState.Blocked,
            terminalReason: CycleTerminalReason.UnusedEntryExpired,
            bindings: {},
          })
        }),
      )
    },
    30_000,
  )
  postgresTest(
    'migrated cycle guard validates constructed no-trade plans against durable risk facts',
    async () => {
      const input = fixture()
      const riskContext = {
        ...fixtureRiskContext(input),
        authority: { ...fixtureRiskContext(input).authority, version: 2 },
      }
      const document = await Effect.runPromise(
        buildExecutionDecision({
          ...input,
          authorityGenerationHash: hash('6'),
          riskContext,
          executionSession: executionSession(input),
        }),
      )
      expect(input.riskInputs).toEqual([])
      expect(document.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
      expect(document.deltaRisk).toEqual([])
      expect(document.bindings.riskContext).toEqual(riskContext)
      expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
      await withDecisionDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const reconciliation = input.plannerInput.brokerState.reconciliation
          yield* sql`INSERT INTO reconciliations (reconciliation_id, schema_version, account_id,
          expected_hash, observed_hash, content_hash, status, discrepancies, reconciled_at)
          VALUES (${reconciliation.reconciliationId}, ${reconciliation.schemaVersion}, ${accountId},
          ${reconciliation.expectedHash}, ${reconciliation.observedHash}, ${reconciliation.contentHash},
          ${reconciliation.status}, '[]'::jsonb, ${reconciliation.reconciledAt})`
          const initialAt = new Date(Date.parse(brokerObservedAt) - 1000).toISOString()
          yield* sql`INSERT INTO authority_generations (generation_hash, schema_version, maximum, authority_version, activated_at)
          VALUES (${hash('1')}, 'bayn.authority-generation-history.v1', ${Authority.Observe}, 1, ${initialAt})`
          yield* sql`INSERT INTO authority_generations (
          generation_hash, schema_version, activation_schema_version, previous_generation_hash,
          maximum, authority_version, activation_source_revision, activation_image_repository,
          activation_image_digest, strategy_name, strategy_behavior_hash, strategy_parameter_hash,
          strategy_parameter_schema_version, strategy_protocol_hash, account_id,
          broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
          risk_policy_hash, proof_plan_hash, reconciliation_id, reconciliation_content_hash,
          research_plan_hash, activated_at
        ) VALUES (${hash('6')}, 'bayn.authority-generation-history.v1', 'bayn.paper-authority-generation.v3',
          ${hash('1')}, ${Authority.Execution}, 2, ${'3'.repeat(40)}, 'registry.example.test/lab/bayn',
          ${`sha256:${hash('4')}`}, 'jev', ${hash('5')}, ${hash('7')},
          'bayn.jev.protocol.v37', ${input.cycle.identity.strategyProtocolHash}, ${accountId},
          'bayn.broker-identity.v2', ${hash('8')}, 'alpaca', 'sandbox', ${document.bindings.policyHash},
          ${hash('9')}, ${reconciliation.reconciliationId}, ${reconciliation.contentHash}, ${hash('b')}, ${brokerObservedAt})`
          yield* sql`INSERT INTO authority_state (schema_version, generation_hash, maximum, effective, kill_state, version, updated_at)
          VALUES ('bayn.paper-authority.v1', ${hash('1')}, ${Authority.Observe}, ${Authority.Observe}, ${KillState.Clear}, 1, ${initialAt})`
          yield* sql`UPDATE authority_state SET generation_hash = ${hash('6')}, maximum = ${Authority.Execution},
          effective = ${Authority.Execution}, version = 2, updated_at = ${brokerObservedAt} WHERE singleton`
          yield* sql`INSERT INTO valuations (valuation_id, schema_version, account_id, source_hash,
          cash_micros, long_market_value_micros, short_market_value_micros, equity_micros, as_of)
          VALUES (${hash('a')}, 'bayn.paper-valuation.v1', ${accountId}, ${hash('b')},
          ${riskContext.dayStartEquityMicros}, 0, 0, ${riskContext.dayStartEquityMicros}, ${reconciliation.reconciledAt})`
          const marketData = document.bindings.executionMarketData
          if (marketData?.schemaVersion !== 'bayn.execution-market-data-binding.v3')
            throw new Error('missing streaming fixture binding')
          yield* sql`INSERT INTO streaming_snapshot_references (snapshot_id, schema_version, content_hash, observed_at, manifest)
          VALUES (${marketData.snapshotId}, 'bayn.streaming-snapshot-reference.v1', ${marketData.contentHash},
          ${marketData.observedAt}, ${sql.json({
            schemaVersion: 'bayn.streaming-market-snapshot.v1',
            streaming: { schemaVersion: 'bayn.streaming-input-cut.v1' },
            snapshotId: marketData.snapshotId,
            contentHash: marketData.contentHash,
            observedAt: marketData.observedAt,
          })})`
          const store = yield* makeCycleStore()
          yield* store.acquire(value(makeCycleDraft(input.cycle.identity, input.cycle.window)), input.cycle.createdAt)
          if (document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7')
            throw new Error('missing Jev evidence')
          const { observation, batchPlan, batchResult } = document.strategyDecision.evidence
          yield* sql`INSERT INTO intraday_candidate_observations (content_hash, cycle_id, observed_at, payload)
            VALUES (${batchPlan.observationHash}, ${batchPlan.cycleId}, ${observation.observedAt}, ${sql.json(observation)})`
          yield* sql`INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
            VALUES (${batchPlan.batchId}, ${batchPlan.cycleId}, ${batchPlan.authorityGenerationHash}, ${batchPlan.observationHash}, ${sql.json(batchPlan)})`
          yield* sql`INSERT INTO jev_batch_results (batch_id, result_hash, payload)
            VALUES (${batchPlan.batchId}, ${batchResult.resultHash}, ${sql.json(batchResult)})`
          const queries = makeCycleQueries(sql)
          expect(yield* queries.decisionEvidenceMismatch(document)).toBeNull()
          const { contentHash: _contentHash, ...material } = document
          const { riskContext: _riskContext, ...historicalBindings } = material.bindings
          const historical = value(makeExecutionDecisionDocument({ ...material, bindings: historicalBindings }))
          expect(Result.isSuccess(decodeExecutionDecisionDocument(historical))).toBe(true)
          expect(yield* queries.decisionEvidenceMismatch(historical)).toBe(DecisionEvidenceMismatch.RiskContext)
          for (const forgedContext of [
            { ...riskContext, authority: { ...riskContext.authority, version: 3 } },
            { ...riskContext, dayStartEquityMicros: (BigInt(riskContext.dayStartEquityMicros) + 1n).toString() },
            { ...riskContext, peakEquityMicros: (BigInt(riskContext.peakEquityMicros) + 1n).toString() },
            { ...riskContext, dailyTradedNotionalMicros: '1' },
            { ...riskContext, unknownMutationCount: 1 },
          ]) {
            const forged = value(
              makeExecutionDecisionDocument({
                ...material,
                bindings: { ...material.bindings, riskContext: forgedContext },
              }),
            )
            expect(Result.isSuccess(decodeExecutionDecisionDocument(forged))).toBe(true)
            expect(yield* queries.decisionEvidenceMismatch(forged)).toBe(DecisionEvidenceMismatch.RiskContext)
          }
        }),
      )
    },
    30_000,
  )
  postgresTest(
    'migrated cycle guard refuses early terminalization and admits expiration of an unused Jev entry',
    async () => {
      const original = fixture({ AAPL: 0.02 }, false, `replay-${hash('e')}`)
      const input = {
        ...original,
        cycle: { ...original.cycle, createdAt: brokerObservedAt, updatedAt: brokerObservedAt },
      }
      const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
      expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
      expect(document.riskBlock).toBeUndefined()
      const buy = document.deltaRisk[0]
      if (buy === undefined)
        throw new Error(
          JSON.stringify({
            targetPlan: document.targetPlan,
            selected:
              document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
                ? document.strategyDecision.selectedSymbols
                : [],
          }),
        )
      await withDecisionDatabase(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const cycles = yield* CycleStore
          yield* sql`INSERT INTO simulated_execution_clocks (account_id, source_manifest_hash, observed_at)
              VALUES (${input.cycle.identity.accountId}, ${hash('e')}, ${document.createdAt})`
          yield* cycles.acquire(value(makeCycleDraft(input.cycle.identity, input.cycle.window)), input.cycle.createdAt)
          yield* cycles.activate(input.cycle.identity.cycleId, input.cycle.updatedAt)
          const boundReads: ReadonlyArray<Record<string, unknown>>[] = []
          const bindingSql = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              return statement.compile()[0].includes('WITH decision_read')
                ? statement.pipe(Effect.tap((rows) => Effect.sync(() => boundReads.push(rows))))
                : statement
            },
          })
          const boundQueries = makeCycleQueries(bindingSql)
          // Exercise the real binding SQL, migrated tables and triggers. As in
          // the previous direct insertion, external source/capital facts are fixtures.
          const binding = makeCycleBindingPrograms(
            bindingSql,
            {
              ...boundQueries,
              decisionEvidenceMismatch: () => Effect.succeed(null),
            },
            makeCycleMutationPrimitives(bindingSql, boundQueries),
          )
          const bind = () => binding.bindDecision(input.cycle.identity.cycleId, document, document.createdAt)
          const rolledBack = yield* sql
            .withTransaction(bind().pipe(Effect.andThen(Effect.fail(new Error('test rollback after binding')))))
            .pipe(Effect.result)
          expect(Result.isFailure(rolledBack)).toBe(true)
          expect(yield* boundQueries.selectDecisionDocuments(input.cycle.identity.cycleId)).toEqual([])
          expect(Option.getOrThrow(yield* cycles.read(input.cycle.identity.cycleId)).bindings).toEqual({})
          yield* bind()
          expect(yield* boundQueries.selectDecisionDocuments(input.cycle.identity.cycleId)).toEqual([document])
          expect(boundReads.at(-1)?.[0]?.['document']).toBeNull()
          expect(boundReads.at(-1)?.[0]?.['matches_retained_document']).toBe(true)
          const projectedRows: ReadonlyArray<Record<string, unknown>>[] = []
          const readStatements: Statement<Record<string, unknown>>[] = []
          const observedSql = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
              if (statement.compile()[0] === 'clock_timestamp()') return statement
              if (statement.compile()[0].includes('WITH decision_read')) readStatements.push(statement)
              return statement.pipe(Effect.tap((rows) => Effect.sync(() => projectedRows.push(rows))))
            },
          })
          const queries = makeCycleQueries(observedSql)
          const cold = yield* queries.selectDecisionDocuments(input.cycle.identity.cycleId)
          expect(cold).toEqual([document])
          const warm = yield* queries.selectDecisionDocuments(input.cycle.identity.cycleId)
          expect(warm).toEqual(cold)
          expect(warm[0]).not.toBe(cold[0])
          expect(projectedRows[0]?.[0]?.['document']).toEqual(document)
          expect(projectedRows[0]?.[0]?.['matches_retained_document']).toBe(false)
          expect(projectedRows[1]?.[0]?.['document']).toBeNull()
          expect(projectedRows[1]?.[0]?.['matches_retained_document']).toBe(true)
          const warmStatement = readStatements[1]
          expect(warmStatement).toBeDefined()
          if (warmStatement !== undefined) {
            const [warmQuery, warmParams] = warmStatement.compile()
            expect(warmParams[1]).toBe(true)
            expect(warmQuery).toContain('pg_relation_filenode')
          }
          expect(yield* queries.selectDecisionDocuments(hash('0'))).toEqual([])
          yield* sql.withTransaction(
            Effect.gen(function* () {
              // Isolate read corruption from immutable write-admission triggers.
              // The query and fresh evidence functions still execute in PostgreSQL.
              yield* sql`CREATE TEMP TABLE autonomous_cycle_shadow_decisions (
                  cycle_id text PRIMARY KEY, decision_hash text, document jsonb NOT NULL
                ) ON COMMIT DROP`
              yield* sql`INSERT INTO autonomous_cycle_shadow_decisions
                  SELECT cycle_id, decision_hash, document FROM public.autonomous_cycle_shadow_decisions
                  WHERE cycle_id = ${input.cycle.identity.cycleId}`
              expect(yield* queries.selectDecisionDocuments(input.cycle.identity.cycleId)).toEqual(cold)
              expect(projectedRows.at(-1)?.[0]?.['document']).toBeNull()
              yield* sql`UPDATE autonomous_cycle_shadow_decisions
                  SET document = jsonb_set(document, '{bindings,accountId}', '"corrupt-same-hash"'::jsonb)
                  WHERE cycle_id = ${input.cycle.identity.cycleId}`
              const corrupted = yield* queries.selectDecisionDocuments(input.cycle.identity.cycleId).pipe(Effect.result)
              expect(Result.isFailure(corrupted)).toBe(true)
              expect(projectedRows.at(-1)?.[0]?.['matches_retained_document']).toBe(false)
              expect(
                Result.isFailure(
                  yield* boundQueries.selectDecisionDocuments(input.cycle.identity.cycleId).pipe(Effect.result),
                ),
              ).toBe(true)
              yield* sql`DELETE FROM autonomous_cycle_shadow_decisions WHERE cycle_id = ${input.cycle.identity.cycleId}`
              expect(yield* queries.selectDecisionDocuments(input.cycle.identity.cycleId)).toEqual([])
            }),
          )
          const blocked = yield* cycles
            .block(
              input.cycle.identity.cycleId,
              CycleTerminalReason.Risk,
              new Date(Date.parse(buy.evaluation.decision.expiresAt) - 1).toISOString(),
            )
            .pipe(Effect.result)
          expect(Result.isFailure(blocked)).toBe(true)
          const [retained] = yield* sql<{ state: string; decision_hash: string; terminal_reason: string | null }>`
          SELECT state, decision_hash, terminal_reason FROM autonomous_cycles WHERE cycle_id = ${input.cycle.identity.cycleId}`
          expect(retained).toEqual({ state: 'ACTIVE', decision_hash: document.contentHash, terminal_reason: null })
          const [counts] = yield* sql<{ intents: number; mutations: number; orders: number }>`SELECT
          (SELECT count(*)::integer FROM intents) AS intents, (SELECT count(*)::integer FROM mutation_events) AS mutations,
          (SELECT count(*)::integer FROM orders) AS orders`
          expect(counts).toEqual({ intents: 0, mutations: 0, orders: 0 })
          const expired = yield* cycles.block(
            input.cycle.identity.cycleId,
            CycleTerminalReason.Risk,
            buy.evaluation.decision.expiresAt,
          )
          expect(expired.cycle.state).toBe(CycleState.Blocked)
        }),
      )
    },
    30_000,
  )

  test.each(
    [false, true].flatMap((allowSubmit) =>
      ['complete', 'partial'].flatMap((commitState) =>
        ['risk-expired', 'submission-cutoff'].map((expiry) => ({ allowSubmit, commitState, expiry })),
      ),
    ),
  )(
    'never submits or commits an expired Jev entry ($expiry, $commitState, allowed=$allowSubmit)',
    async ({ allowSubmit, commitState, expiry }) => {
      const { document, input } = await committedEntryFixture()
      expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
      expect(document.riskBlock).toBeUndefined()
      expect(document.targetPlan.intentTargets.map(({ side }) => side)).toEqual([Side.Buy])
      const buyRisk = document.deltaRisk[0]
      if (buyRisk === undefined) throw new Error('missing Jev entry risk')
      expect(buyRisk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
      const evaluatedAt =
        expiry === 'risk-expired' ? buyRisk.evaluation.decision.expiresAt : document.submissionCutoffAt
      const authority = {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash: hash('6'),
        maximum: Authority.Execution,
        effective: allowSubmit ? Authority.Execution : Authority.Observe,
        kill: allowSubmit ? KillState.Clear : KillState.Active,
        version: 1,
        updatedAt: evaluatedAt,
      }
      const records = new Map<string, StoredIntent>()
      const planned = await Effect.runPromise(
        planFixtureIntents(document, {
          ...authority,
          effective: Authority.Execution,
          kill: KillState.Clear,
        }),
      )
      if (commitState === 'complete') {
        for (const { intent, decision } of planned) {
          records.set(intent.intentId, {
            intent: { ...intent, state: IntentState.Approved, riskDecisionId: decision.decisionId },
            decision,
            stateVersion: 2,
            updatedAt: document.createdAt,
          })
        }
      }
      const broker = brokerState(accountId, undefined, evaluatedAt)
      const reconciliation = {
        riskContext: { authority, unknownMutationCount: 0 },
        brokerState: broker,
        report: { metrics: { accountingExact: true }, reconciliation: broker.reconciliation },
      } as unknown as ReconciliationPassResult
      const cycle = bindFixtureCycle(input, document)
      let commits = 0
      let restrictions = 0
      const step = await Effect.runPromise(
        prepareMutationIntent(
          { accountId, authorityGenerationHash: hash('6'), mutationPhase: 'ENTRY' },
          { executionModel: intradayMomentumExecutionModel },
          input.policy,
          cycle,
          document,
          Effect.succeed(reconciliation),
          allowSubmit,
          false,
          {
            now: Effect.succeed(evaluatedAt),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: document.bindings.snapshotContentHash,
                  finalizedAt: document.bindings.snapshotFinalizedAt,
                },
                reconciliation,
                authority,
                evaluatedAt,
              }),
            restrictAuthority: () =>
              Effect.sync(() => {
                restrictions += 1
              }),
          },
        ).pipe(
          withFixtureIntentStore({
            ...noProtection,
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
            commit: () =>
              Effect.sync(() => {
                commits += 1
                throw new Error('expired set must not commit')
              }),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        ),
      )
      expect(step).toMatchObject({
        _tag: 'Block',
        reason: expiry === 'submission-cutoff' ? CycleTerminalReason.MissedSubmission : CycleTerminalReason.Risk,
        observedAt: evaluatedAt,
      })
      expect(commits).toBe(0)
      expect(restrictions).toBe(0)
      expect(cycle.state).toBe(CycleState.Active)
    },
  )

  test.each([false, true])(
    'unknown Jev entry submission recovers before risk and reconciliation reads (persisted risk=%s)',
    async (withRisk) => {
      const { document, input } = await committedEntryFixture()
      expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
      expect(document.riskBlock).toBeUndefined()
      const records = new Map<string, StoredIntent>()
      const evaluatedAt = document.deltaRisk[0]?.evaluation.decision.expiresAt
      if (evaluatedAt === undefined) throw new Error('missing Jev entry risk expiry')
      const authority = {
        schemaVersion: 'bayn.paper-authority.v1' as const,
        generationHash: hash('6'),
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: document.createdAt,
      }
      for (const { intent, decision } of await Effect.runPromise(planFixtureIntents(document, authority))) {
        records.set(intent.intentId, {
          intent: {
            ...intent,
            state: IntentState.Unknown,
            ...(withRisk ? { riskDecisionId: decision.decisionId } : {}),
          },
          ...(withRisk ? { decision } : {}),
          stateVersion: 2,
          updatedAt: document.createdAt,
        })
      }
      const firstId = document.orderedIntentIds[0]
      if (firstId === undefined) throw new Error('missing accepted predecessor')
      const event: MutationEvent = {
        schemaVersion: 'bayn.paper-mutation-event.v1',
        eventId: hash('7'),
        mutationId: hash('8'),
        intentId: firstId,
        sequence: 2,
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitUnknown,
        requestHash: hash('9'),
        consistencyDelayMs: 1_000,
        brokerOrderId: 'accepted-owned-close',
        occurredAt: document.createdAt,
      }
      const step = await Effect.runPromise(
        prepareMutationIntent(
          { accountId, authorityGenerationHash: hash('6'), mutationPhase: 'ENTRY' },
          { executionModel: intradayMomentumExecutionModel },
          input.policy,
          bindFixtureCycle(input, document),
          document,
          Effect.die(new Error('lookup selection must not reconcile')),
          false,
          false,
          {
            now: Effect.succeed(evaluatedAt),
            readFacts: () => Effect.die(new Error('lookup recovery must precede facts')),
            restrictAuthority: () => Effect.die(new Error('lookup selection must not restrict authority')),
          },
        ).pipe(
          withFixtureIntentStore({
            ...noProtection,
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
            commit: () => Effect.die(new Error('malformed set cannot commit')),
          }),
          withFixtureMutationStore({
            latest: (id: string, operation: MutationOperation) =>
              Effect.succeed(id === firstId && operation === MutationOperation.Submit ? event : undefined),
          }),
        ),
      )
      expect(step).toEqual({ _tag: 'Execute', action: 'RECOVER_SUBMIT', intentId: firstId, observedAt: evaluatedAt })
    },
  )

  test('simulated decision and pricing cuts execute the same planner and risk checks only for their replay account', async () => {
    const build = (input: ObserveShadowDecisionInput) => buildExecutionDecision(executionFixtureInput(input))
    const input = fixture({ AAPL: 0.02 }, true, `replay-${hash('b')}`)
    const document = await Effect.runPromise(build(input))
    expect(document.bindings.executionMarketData?.schemaVersion).toBe('bayn.execution-market-data-binding.v4')
    expect(document.targetPlan.intentTargets.length).toBeGreaterThan(0)
    expect(value(reproduceRecordedStreamingDecision(document)).evidenceMode).toBe('recorded-simulated-decision')
    expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
    const rejected = await Effect.runPromise(Effect.result(build(fixture({ AAPL: 0.02 }, true))))
    expect(Result.isFailure(rejected)).toBe(true)
    const pricing = document.bindings.executionMarketData
    if (pricing?.schemaVersion !== 'bayn.execution-market-data-binding.v4') throw new Error('wrong simulation binding')
    const wrongRun = { ...pricing, streaming: { ...pricing.streaming, runId: hash('d') } }
    expect(
      Result.isFailure(
        decodeExecutionDecisionDocument({
          ...document,
          bindings: { ...document.bindings, executionMarketData: wrongRun },
        }),
      ),
    ).toBe(true)
  }, 30_000)

  test('persists reproducible streaming decision and pricing cuts and rejects altered or missing execution rows', async () => {
    const input = fixture({ AAPL: 0.02 })
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    expect(value(reproduceRecordedStreamingDecision(document)).snapshots).toHaveLength(2)
    expect(document.bindings.executionMarketData?.schemaVersion).toBe('bayn.execution-market-data-binding.v3')
    expect(document.decisionMarketDataRows).toEqual(input.decisionMarketDataRows)
    expect(document.executionMarketDataRows?.quotes.length).toBeGreaterThan(0)
    expect(Result.isSuccess(decodeExecutionDecisionDocument(document))).toBe(true)
    const { executionMarketDataRows: _rows, ...missing } = document
    expect(Result.isFailure(decodeExecutionDecisionDocument(missing))).toBe(true)
    expect(
      Result.isFailure(
        decodeExecutionDecisionDocument({ ...document, executionMarketDataRows: { bars: [], quotes: [], trades: [] } }),
      ),
    ).toBe(true)
  })

  test('rejects a reproducible SIP pricing cut bound to a retained IEX signal', async () => {
    const { document } = await committedEntryFixture()
    const binding = document.bindings.executionMarketData
    const rows = document.executionMarketDataRows
    if (binding?.schemaVersion !== 'bayn.execution-market-data-binding.v3' || rows === undefined)
      throw new Error('Expected retained streaming execution prices')
    const pricing = reconstructBoundIntradaySnapshot(binding, rows)
    if (pricing === undefined) throw new Error('Expected original quotes to reproduce')
    const query = {
      ...pricing.manifest,
      feed: EquityCutFeed.Sip,
      delayClass: SipDelayClass.RealTimeConsolidated,
      sourceTopics: sipTopics,
    }
    const sip = streamingFixtureFromRaw(
      {
        bars: [],
        trades: [],
        quotes: pricing.quotes.map((quote) => ({
          ...quote,
          feed: query.feed,
          delayClass: query.delayClass,
          sourceTopic: sipTopics.quotes,
        })),
      },
      query,
    )
    const { contentHash: _contentHash, ...material } = document
    const mixed = makeExecutionDecisionDocument({
      ...material,
      bindings: { ...document.bindings, executionMarketData: value(executionMarketDataBinding(sip.snapshot)) },
      executionMarketDataRows: sip.rows,
    })
    if (Result.isSuccess(mixed)) throw new Error('Accepted pricing from the wrong feed')
    expect(String(mixed.failure.cause)).toContain('same verified market source and session')
  })

  test.each([Authority.Observe, Authority.Execution])(
    '%s constructs deterministic no-trade evidence inside the observed Effect',
    async (authority) => {
      const input = fixture()
      const cycle = input.cycle
      let cycleReads = 0
      const executionInput = executionFixtureInput(input)
      const build = (): Effect.Effect<CycleDecisionDocument, ShadowDecisionError> =>
        authority === Authority.Execution ? buildExecutionDecision(executionInput) : buildObserveShadowDecision(input)
      const expected = await Effect.runPromise(build())
      Object.defineProperty(authority === Authority.Execution ? executionInput : input, 'cycle', {
        enumerable: true,
        get: () => {
          cycleReads += 1
          return cycle
        },
      })
      const program = build()
      expect(cycleReads).toBe(0)
      const timings = new Map<string, ExecutionStageTiming>()
      const active = new Map<symbol, ActiveExecutionStage>()
      const actual = await Effect.runPromise(
        program.pipe(
          Effect.provideService(ExecutionStageTimings, timings),
          Effect.provideService(ActiveExecutionStages, active),
        ),
      )
      expect(cycleReads).toBeGreaterThan(0)
      expect(actual).toEqual(expected)
      expect(actual).toMatchObject({
        schemaVersion:
          authority === Authority.Observe ? 'bayn.observe-shadow-decision.v2' : 'bayn.paper-cycle-decision.v2',
        targetPlan: { status: TargetPlanStatus.NoTrade },
        mode: authority === Authority.Observe ? 'OBSERVE' : 'PAPER',
        dispatchable: authority === Authority.Execution,
        bindings: {
          strategyName: 'jev',
          snapshotId: input.snapshot.snapshotId,
          snapshotContentHash: input.snapshot.contentHash,
        },
        deltaRisk: [],
      })
      if (actual.schemaVersion === 'bayn.paper-cycle-decision.v2') {
        expect(actual.orderedIntentIds).toEqual([])
        expect(actual.strategyDecision).toEqual(input.compiledDecision)
        expect(actual.bindings.riskContext).toEqual(executionInput.riskContext)
        expect(Result.isSuccess(decodeExecutionDecisionDocument(actual))).toBe(true)
      }
      expect([...timings.values()]).toMatchObject([
        {
          stage: 'bayn.execution.decision-build',
          operation: authority,
          count: 1,
          failures: 0,
          interruptions: 0,
        },
      ])
      expect(active.size).toBe(0)
    },
  )

  test('retains a decision validation failure in its construction stage', async () => {
    const input = fixture()
    const timings = new Map<string, ExecutionStageTiming>()
    const active = new Map<symbol, ActiveExecutionStage>()
    const exit = await Effect.runPromiseExit(
      buildObserveShadowDecision({ ...input, snapshot: { ...input.snapshot, contentHash: hash('0') } }).pipe(
        Effect.provideService(ExecutionStageTimings, timings),
        Effect.provideService(ActiveExecutionStages, active),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect([...timings.values()]).toMatchObject([
      { stage: 'bayn.execution.decision-build', operation: Authority.Observe, count: 1, failures: 1 },
    ])
    expect(active.size).toBe(0)
  })

  test('retains an execution construction defect inside its observed Effect', async () => {
    const input = fixture()
    const executionInput = executionFixtureInput(input)
    const defect = new Error('test construction defect')
    Object.defineProperty(executionInput, 'cycle', {
      enumerable: true,
      get: () => {
        throw defect
      },
    })
    const timings = new Map<string, ExecutionStageTiming>()
    const active = new Map<symbol, ActiveExecutionStage>()
    const program = buildExecutionDecision(executionInput)
    const exit = await Effect.runPromiseExit(
      program.pipe(
        Effect.provideService(ExecutionStageTimings, timings),
        Effect.provideService(ActiveExecutionStages, active),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
    expect([...timings.values()]).toMatchObject([
      { stage: 'bayn.execution.decision-build', operation: Authority.Execution, count: 1, failures: 1 },
    ])
    expect(active.size).toBe(0)
  })

  test('rejects retired intraday-v1 and v2 contracts at every execution boundary', async () => {
    const input = fixture()
    const current = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    const currentPlanner = executionDecisionPlannerInput(current)
    if (currentPlanner === undefined) throw new Error('missing Jev planner evidence')
    const { contentHash: _contentHash, ...material } = current
    for (const schemaVersion of ['bayn.intraday-momentum.target.v1', 'bayn.intraday-momentum.target.v2']) {
      const strategyDecision = { ...current.strategyDecision, schemaVersion, strategy: 'intraday-momentum' }
      const strategyDecisionHash = Result.getOrThrow(canonicalHashV1Result(strategyDecision))
      const plannerInput = { ...currentPlanner, decisionHash: strategyDecisionHash }
      const retired = {
        ...material,
        bindings: { ...material.bindings, strategyDecisionHash },
        strategyDecision,
        plannerInput,
        targetPlan: value(planTargets(plannerInput)),
      }
      expect(
        Result.isFailure(
          decodeExecutionDecisionDocument({
            ...retired,
            contentHash: Result.getOrThrow(canonicalHashV1Result(retired)),
          }),
        ),
      ).toBe(true)
      expect(Result.isFailure(makeExecutionDecisionDocument(retired))).toBe(true)
      expect(
        Result.isFailure(
          await Effect.runPromise(
            buildExecutionDecision({
              ...executionFixtureInput(input),
              compiledDecision: strategyDecision as unknown as typeof input.compiledDecision,
            }).pipe(Effect.result),
          ),
        ),
      ).toBe(true)
    }
  })

  test('explicit-price decisions use a new document version and reject a rehashed retired version', async () => {
    const input = fixture()
    const observation = await Effect.runPromise(buildObserveShadowDecision(input))
    const { contentHash: _observeHash, ...observeMaterial } = observation
    const retiredObservation = { ...observeMaterial, schemaVersion: 'bayn.observe-shadow-decision.v1' }
    expect(observation.schemaVersion).toBe('bayn.observe-shadow-decision.v2')
    expect(
      Result.isFailure(
        decodeObserveShadowDecisionDocument({
          ...retiredObservation,
          contentHash: Result.getOrThrow(canonicalHashV1Result(retiredObservation)),
        }),
      ),
    ).toBe(true)
    const current = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    expect(current.schemaVersion).toBe('bayn.paper-cycle-decision.v2')
    const { contentHash: _, ...material } = current
    const retired = { ...material, schemaVersion: 'bayn.paper-cycle-decision.v1' }
    expect(
      Result.isFailure(
        decodeExecutionDecisionDocument({ ...retired, contentHash: Result.getOrThrow(canonicalHashV1Result(retired)) }),
      ),
    ).toBe(true)
  })

  test('binds durable execution material to the exact snapshot and complete target universe', async () => {
    const selectedSymbol = protocol.candidateSymbols[0]
    if (selectedSymbol === undefined) throw new Error('intraday fixture requires one candidate symbol')
    const input = fixture({ [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 })
    if (input.compiledDecision.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Jev fixture requires one entry decision')
    }
    expect(input.compiledDecision.selectedSymbols).toEqual([selectedSymbol])
    expect(input.targetPlan.status).toBe(TargetPlanStatus.Planned)
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    const { contentHash: _contentHash, ...material } = document
    expect(material.strategyDecision).toEqual(input.compiledDecision)
    expect(executionDecisionPlannerInput(document)).toEqual(input.plannerInput)
    const { plannerInput: _plannerInput, ...withoutPlannerInput } = material
    const missingPlannerInput = makeExecutionDecisionDocument(withoutPlannerInput)
    expect(Result.isFailure(missingPlannerInput)).toBe(true)
    if (Result.isFailure(missingPlannerInput)) {
      expect(String(missingPlannerInput.failure.cause)).toContain(
        'Jev entry requires its complete inference evidence and planner input',
      )
    }
    const forgedSelectedSymbol = input.compiledDecision.evidence.observation.protocol.candidateSymbols.find(
      (symbol) => symbol !== selectedSymbol,
    )
    if (forgedSelectedSymbol === undefined) throw new Error('Jev fixture requires another candidate')
    const forgeries = [
      { ...input.compiledDecision, selectedSymbols: [forgedSelectedSymbol] },
      { ...input.compiledDecision, targetWeights: { ...input.compiledDecision.targetWeights, [selectedSymbol]: 0 } },
      {
        ...input.compiledDecision,
        evidence: { ...input.compiledDecision.evidence, decidedAt: '2026-08-18T20:00:00.000Z' },
      },
    ]
    for (const strategyDecision of forgeries) {
      const forged = makeExecutionDecisionDocument({
        ...material,
        bindings: {
          ...material.bindings,
          strategyDecisionHash: Result.getOrThrow(canonicalHashV1Result(strategyDecision)),
        },
        strategyDecision,
      })
      expect(Result.isFailure(forged)).toBe(true)
    }

    const strategyBindingForgeries = [
      { snapshotId: hash('d') },
      { sessionDate: '2026-08-19' as const },
      { observedAt: '2026-08-18T16:00:03.000Z' },
      { calendarHash: hash('e') },
    ]
    for (const overrides of strategyBindingForgeries) {
      const strategyDecision = { ...input.compiledDecision, ...overrides }
      const forged = makeExecutionDecisionDocument({
        ...material,
        bindings: {
          ...material.bindings,
          strategyDecisionHash: Result.getOrThrow(canonicalHashV1Result(strategyDecision)),
        },
        strategyDecision,
      })
      expect(Result.isFailure(forged)).toBeTrue()
      if (Result.isFailure(forged)) {
        expect(String(forged.failure.cause)).toContain('complete recorded candidate evidence')
      }
    }

    const omittedSymbol = selectedSymbol
    const { outputHash: _outputHash, ...targetPlanMaterial } = material.targetPlan
    const rehashTargetPlan = (targets: typeof targetPlanMaterial.targets) => {
      const forgedTargetPlanMaterial = { ...targetPlanMaterial, targets }
      return {
        ...forgedTargetPlanMaterial,
        outputHash: Result.getOrThrow(canonicalHashV1Result(forgedTargetPlanMaterial)),
      }
    }
    const targetForForgery = targetPlanMaterial.targets.find(({ symbol }) => symbol === selectedSymbol)
    if (targetForForgery === undefined) throw new Error('intraday fixture requires its selected target')
    const quantityShift = 1_000_000n
    const forgedQuantities = makeExecutionDecisionDocument({
      ...material,
      targetPlan: rehashTargetPlan(
        targetPlanMaterial.targets.map((target) =>
          target.symbol === targetForForgery.symbol
            ? {
                ...target,
                currentQuantityAtoms: (BigInt(target.currentQuantityAtoms) + quantityShift).toString(),
                targetQuantityAtoms: (BigInt(target.targetQuantityAtoms) + quantityShift).toString(),
              }
            : target,
        ),
      ),
    })
    expect(Result.isFailure(forgedQuantities)).toBe(true)
    if (Result.isFailure(forgedQuantities)) {
      expect(String(forgedQuantities.failure.cause)).toContain('persisted target-planner evidence')
    }

    const forgedReferencePrice = makeExecutionDecisionDocument({
      ...material,
      targetPlan: rehashTargetPlan(
        targetPlanMaterial.targets.map((target) =>
          target.symbol === omittedSymbol
            ? { ...target, referencePriceMicros: (BigInt(target.referencePriceMicros) + 1n).toString() }
            : target,
        ),
      ),
    })
    expect(Result.isFailure(forgedReferencePrice)).toBe(true)
    if (Result.isFailure(forgedReferencePrice)) {
      expect(String(forgedReferencePrice.failure.cause)).toContain('exact aggregate reference notional')
    }

    const reducedTargetPlanMaterial = {
      ...targetPlanMaterial,
      targets: targetPlanMaterial.targets.filter(({ symbol }) => symbol !== omittedSymbol),
    }
    const forged = makeExecutionDecisionDocument({
      ...material,
      targetPlan: {
        ...reducedTargetPlanMaterial,
        outputHash: Result.getOrThrow(canonicalHashV1Result(reducedTargetPlanMaterial)),
      },
    })

    expect(Result.isFailure(forged)).toBeTrue()
    if (Result.isFailure(forged)) {
      expect(String(forged.failure.cause)).toContain('must contain at most one delta for each persisted target')
    }
  }, 30_000)

  test('reproduces complete durable risk facts before admitting a rehashed execution approval', async () => {
    const selectedSymbol = protocol.candidateSymbols[0]
    if (selectedSymbol === undefined) throw new Error('intraday fixture requires one candidate symbol')
    const input = fixture({ [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 })
    const riskInputs = input.riskInputs.map((riskInput) => ({
      ...riskInput,
      state: {
        ...riskInput.state,
        dayStartEquityMicros: (BigInt(riskInput.state.account.equityMicros) + 200_000_000n).toString(),
        peakEquityMicros: riskInput.state.account.equityMicros,
      },
    }))
    const document = await Effect.runPromise(
      buildExecutionDecision({
        ...input,
        riskInputs,
        authorityGenerationHash: hash('6'),
        riskContext: fixtureRiskContext(input, riskInputs),
        executionSession: executionSession(input),
      }),
    )

    expect(document.riskPolicy).toEqual(input.policy)
    expect(document.deltaRisk.every(({ facts }) => facts !== undefined)).toBeTrue()
    expect(document.riskBlock?.reasonCodes).toEqual([Reason.DailyLossExceeded])
    expect(document.dispatchable).toBeFalse()

    const forgedDeltaRisk = document.deltaRisk.map((risk) => {
      const { decisionId: _decisionId, ...decisionMaterial } = risk.evaluation.decision
      const approvedDecisionMaterial = {
        ...decisionMaterial,
        outcome: RiskOutcome.Approved,
        reasonCodes: [],
      }
      return {
        ...risk,
        evaluation: {
          ...risk.evaluation,
          gates: risk.evaluation.gates.map((gate) => ({ ...gate, passed: true })),
          decision: {
            ...approvedDecisionMaterial,
            decisionId: Result.getOrThrow(canonicalHashV1Result(approvedDecisionMaterial)),
          },
        },
      }
    })
    const { contentHash: _contentHash, riskBlock: _riskBlock, ...material } = document
    const forged = makeExecutionDecisionDocument({
      ...material,
      dispatchable: true,
      deltaRisk: forgedDeltaRisk,
    })

    expect(Result.isFailure(forged)).toBeTrue()
    if (Result.isFailure(forged)) {
      expect(String(forged.failure.cause)).toContain('must reproduce the exact persisted risk gates')
    }
    expect(
      document.deltaRisk.some(({ evaluation }) => evaluation.gates.some(({ name }) => name === Gate.DailyLoss)),
    ).toBeTrue()
  })

  test.each([
    [
      'daily-start equity',
      (state: ShadowDeltaRiskInput['state']) => ({
        ...state,
        dayStartEquityMicros: (BigInt(state.dayStartEquityMicros) + 1n).toString(),
      }),
    ],
    [
      'authority version',
      (state: ShadowDeltaRiskInput['state']) => ({
        ...state,
        authority: { ...state.authority, version: state.authority.version + 1 },
      }),
    ],
  ] as const)('rejects a fully rehashed evaluation with a different %s', async (_field, rewrite) => {
    const selectedSymbol = protocol.candidateSymbols[0]
    if (selectedSymbol === undefined) throw new Error('intraday fixture requires one candidate symbol')
    const input = fixture({ [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 })
    const authorityGenerationHash = hash('6')
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    const target = document.targetPlan.intentTargets[0]
    const risk = document.deltaRisk[0]
    if (target === undefined || risk?.facts === undefined) {
      throw new Error('risk-context fixture requires one persisted execution risk input')
    }
    const intent = value(
      makeExecutionIntentFromDecodedPlan(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...target,
          notionalLimitMicros: risk.notionalLimitMicros,
          limitPriceMicros: risk.limitPriceMicros,
          ...(risk.protection === undefined ? {} : { protection: risk.protection }),
        },
        authorityGenerationHash,
      ),
    )
    const state = executionRiskState(risk.facts.state, executionDecisionPlannerInput(document))
    if (state === undefined) throw new Error('Missing risk orders')
    const forgedState = rewrite(state)
    const forgedEvaluation = value(
      evaluate({
        intent,
        state: forgedState,
        policy: input.policy,
        proposedPositions: risk.facts.proposedPositions,
      }),
    )
    const { contentHash: _contentHash, ...material } = document
    const forged = makeExecutionDecisionDocument({
      ...material,
      deltaRisk: [{ ...risk, facts: { ...risk.facts, state: forgedState }, evaluation: forgedEvaluation }],
    })

    expect(Result.isFailure(forged)).toBeTrue()
    if (Result.isFailure(forged)) {
      expect(String(forged.failure.cause)).toContain('must match the exact planner, authority, market-data')
    }
  })

  test('recomputes quote-bound execution pricing before admitting a rehashed evaluation', async () => {
    const selectedSymbol = protocol.candidateSymbols[0]
    if (selectedSymbol === undefined) throw new Error('intraday fixture requires one candidate symbol')
    const input = fixture({ [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 })
    const authorityGenerationHash = hash('6')
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    const target = document.targetPlan.intentTargets[0]
    const risk = document.deltaRisk[0]
    if (target === undefined || risk?.facts === undefined) {
      throw new Error('pricing fixture requires one persisted execution risk input')
    }
    const forgedLimitPriceMicros = (BigInt(risk.limitPriceMicros) + 10000n).toString()
    const forgedNotionalLimitMicros = (
      (BigInt(target.quantityAtoms) * BigInt(forgedLimitPriceMicros) + (target.side === Side.Buy ? 999999999n : 0n)) /
      1000000000n
    ).toString()
    const intent = value(
      makeExecutionIntentFromDecodedPlan(
        {
          schemaVersion: intentPlanSchemaVersion,
          ...target,
          notionalLimitMicros: forgedNotionalLimitMicros,
          limitPriceMicros: forgedLimitPriceMicros,
        },
        authorityGenerationHash,
      ),
    )
    const state = executionRiskState(risk.facts.state, executionDecisionPlannerInput(document))
    if (state === undefined) throw new Error('Missing risk orders')
    const forgedState = {
      ...state,
      expectedExecutionPriceMicros: forgedLimitPriceMicros,
    }
    const forgedEvaluation = value(
      evaluate({
        intent,
        state: forgedState,
        policy: input.policy,
        proposedPositions: risk.facts.proposedPositions,
      }),
    )
    const { contentHash: _contentHash, ...material } = document
    const forged = makeExecutionDecisionDocument({
      ...material,
      orderedIntentIds: [intent.intentId],
      deltaRisk: [
        {
          ...risk,
          notionalLimitMicros: forgedNotionalLimitMicros,
          limitPriceMicros: forgedLimitPriceMicros,
          facts: { ...risk.facts, state: forgedState },
          evaluation: forgedEvaluation,
        },
      ],
    })

    expect(Result.isFailure(forged)).toBeTrue()
    if (Result.isFailure(forged)) {
      expect(String(forged.failure.cause)).toContain('must reproduce the exact persisted risk gates')
    }
  })

  test('fails closed when market data is absent, incomplete, or bound to another calendar', async () => {
    const input = fixture()
    const binding = input.executionMarketData
    if (binding?.schemaVersion !== 'bayn.execution-market-data-binding.v3') {
      throw new Error('intraday fixture requires market-data binding v3')
    }
    const subset = { ...binding, symbols: binding.symbols.slice(0, 1) }
    const variants = [
      { ...input, executionMarketData: undefined },
      { ...input, executionMarketData: subset },
      {
        ...input,
        compiledDecision: { ...input.compiledDecision, calendarHash: hash('f') },
      },
    ]

    for (const variant of variants) {
      const exit = await Effect.runPromiseExit(buildObserveShadowDecision(variant))
      expect(Exit.isFailure(exit)).toBeTrue()
    }
  })

  test('fails closed when the planner result or immutable snapshot binding drifts', async () => {
    const input = fixture()
    const variants = [
      { ...input, snapshot: { ...input.snapshot, snapshotId: hash('f') } },
      { ...input, targetPlan: { ...input.targetPlan, outputHash: hash('e') } },
      { ...input, plannerInput: { ...input.plannerInput, policyHash: hash('d') } },
    ]

    for (const variant of variants) {
      const exit = await Effect.runPromiseExit(buildObserveShadowDecision(variant))
      expect(Exit.isFailure(exit)).toBeTrue()
    }
  })

  test('durable decoding rejects content rewrites and coordinator-only fields', async () => {
    const document = await retainedObservationFixture()

    expect(
      Result.isFailure(
        decodeObserveShadowDecisionDocument({
          ...document,
          targetPlan: { ...document.targetPlan, outputHash: hash('f') },
        }),
      ),
    ).toBeTrue()
    expect(
      Result.isFailure(
        decodeObserveShadowDecisionDocument({
          ...document,
          coordinatorApproval: true,
        }),
      ),
    ).toBeTrue()
  })
})

test.each(['committed', 'intent-failed', 'caller-mutated'] as const)(
  'entry decision binding and approval share the writer transaction when %s',
  async (scenario) => {
    const input = fixture({ AAPL: 0.02 })
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    expect(document.orderedIntentIds).toHaveLength(1)
    const expectedIds = [...document.orderedIntentIds]
    const expectedRisk = structuredClone(document.deltaRisk[0])
    const events: string[] = []
    let transactionActive = false
    const commitFailure = new IntentStoreError({
      operation: 'commit',
      failure: 'conflict',
      message: 'approval rejected by durable risk guard',
    })
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) =>
        Effect.gen(function* () {
          expect(transactionActive).toBe(false)
          transactionActive = true
          events.push('BEGIN')
          const exit = yield* Effect.exit(effect)
          events.push(Exit.isSuccess(exit) ? 'COMMIT' : 'ROLLBACK')
          transactionActive = false
          return yield* exit
        }),
    }
    const store = withWriterFenceCycleStore(
      cycleStoreFixture({
        bindDecision: (_cycleId, retained) =>
          Effect.sync(() => {
            expect(transactionActive).toBe(true)
            events.push('BIND')
            if (scenario === 'caller-mutated') Reflect.set(document, 'orderedIntentIds', [])
            return {
              changed: true,
              cycle: { ...input.cycle, bindings: { decisionHash: retained.contentHash } },
            }
          }),
      }),
      fence,
      {
        commit: (intent, decision) =>
          Effect.gen(function* () {
            expect(transactionActive).toBe(true)
            expect(intent.intentId).toBe(expectedIds[0])
            expect(intent.protection).toEqual(expectedRisk?.protection)
            expect(decision).toEqual(expectedRisk?.evaluation.decision)
            events.push('INTENT')
            if (scenario === 'intent-failed') return yield* commitFailure
            return {
              record: { intent, decision, stateVersion: 2, updatedAt: document.createdAt },
              deduplicated: false,
            }
          }),
      },
    )
    const result = await Effect.runPromise(
      store.bindDecision(input.cycle.identity.cycleId, document, document.createdAt).pipe(Effect.result),
    )
    expect(events).toEqual(['BEGIN', 'BIND', 'INTENT', scenario === 'intent-failed' ? 'ROLLBACK' : 'COMMIT'])
    expect(transactionActive).toBe(false)
    if (scenario === 'intent-failed') {
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isSuccess(result)) throw new Error('rejected approval must reject the decision binding')
      expect(result.failure.cause).toBe(commitFailure)
    } else {
      expect(Result.isSuccess(result)).toBe(true)
    }
  },
)

postgresTest.each([false, true])(
  'PostgreSQL entry binding and nested intent approval are atomic with rejection=%s',
  async (rejectIntent) => {
    const input = fixture({ AAPL: 0.02 })
    const document = await Effect.runPromise(buildExecutionDecision(executionFixtureInput(input)))
    await withDecisionDatabase(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fence = yield* WriterFence
        yield* sql`CREATE TABLE test_atomic_entry_binding (kind text PRIMARY KEY, transaction_id xid8 NOT NULL)`
        const store = withWriterFenceCycleStore(
          cycleStoreFixture({
            bindDecision: (_cycleId, retained) =>
              runCycleStore(
                'bind-decision',
                sql.withTransaction(
                  sql`INSERT INTO test_atomic_entry_binding VALUES ('BIND', pg_current_xact_id())`.pipe(
                    Effect.as({
                      changed: true,
                      cycle: { ...input.cycle, bindings: { decisionHash: retained.contentHash } },
                    }),
                  ),
                ),
              ),
          }),
          fence,
          {
            commit: (intent, decision) =>
              fence.transaction(
                Effect.gen(function* () {
                  yield* sql`INSERT INTO test_atomic_entry_binding VALUES ('INTENT', pg_current_xact_id())`.pipe(
                    Effect.mapError(
                      (cause) =>
                        new IntentStoreError({
                          operation: 'commit',
                          failure: 'query',
                          message: 'test approval write failed',
                          cause,
                        }),
                    ),
                  )
                  if (rejectIntent)
                    return yield* new IntentStoreError({
                      operation: 'commit',
                      failure: 'conflict',
                      message: 'reject nested approval',
                    })
                  return {
                    record: { intent, decision, stateVersion: 2, updatedAt: document.createdAt },
                    deduplicated: false,
                  }
                }),
              ),
          },
        )
        const result = yield* store
          .bindDecision(input.cycle.identity.cycleId, document, document.createdAt)
          .pipe(Effect.result)
        expect(Result.isFailure(result)).toBe(rejectIntent)
        const rows = yield* sql`SELECT kind, transaction_id::text FROM test_atomic_entry_binding ORDER BY kind`
        expect(rows.map((row) => row['kind'])).toEqual(rejectIntent ? [] : ['BIND', 'INTENT'])
        expect(new Set(rows.map((row) => row['transaction_id'])).size).toBe(rejectIntent ? 0 : 1)
      }),
    )
  },
)

test('buildExecutionDecision and decodeExecutionDecisionDocument roundtrip broker-state.v2 across empty and paginated inline orders', async () => {
  const selectedSymbol = protocol.candidateSymbols[0]
  if (selectedSymbol === undefined) throw new Error('intraday fixture requires one candidate symbol')
  const earlierOrderAt = '2026-08-18T15:59:59.000Z'
  const baseTail: SettledOrderTail = {
    tailHash: hash('e'),
    orderCount: 3_460,
    latestObservedAt: brokerObservedAt,
  }
  const makeSettledOrder = (id: string, at: string) => ({
    schemaVersion: 'bayn.order.v3' as const,
    accountId,
    brokerOrderId: id,
    clientOrderId: `client-${id}`,
    intentId: Result.getOrThrow(canonicalHashV1Result({ intent: id })),
    symbol: selectedSymbol,
    side: Side.Buy,
    orderType: OrderType.Limit,
    limitPriceMicros: '100000000',
    timeInForce: TimeInForce.Day,
    quantityAtoms: '1000000000',
    filledQuantityAtoms: '1000000000',
    status: OrderStatus.Filled,
    observedAt: at,
  })

  const scenarios = [
    { name: 'empty-inline-with-tail', orders: [] as const, settledOrderTail: baseTail },
    {
      name: 'inline-older-than-tail',
      orders: internVerifiedFrozenOrders([makeSettledOrder('ord-inline-old', earlierOrderAt)]),
      settledOrderTail: baseTail,
    },
    {
      name: 'tail-older-than-inline',
      orders: internVerifiedFrozenOrders([makeSettledOrder('ord-inline-fresh', brokerObservedAt)]),
      settledOrderTail: { ...baseTail, latestObservedAt: earlierOrderAt },
    },
  ] as const

  for (const scenario of scenarios) {
    const baseInput = fixture({ [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 })
    const baseObs = baseInput.compiledDecision
    if (baseObs.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('expected Jev entry target')
    const baseBroker = baseInput.plannerInput.brokerState
    const nextStateHash = value(
      reconciledStateHash({
        account: baseBroker.account,
        positions: baseBroker.positions,
        positionsObservedAt: baseBroker.positionsObservedAt,
        orders: scenario.orders,
        ordersObservedAt: baseBroker.ordersObservedAt,
        settledOrderTail: scenario.settledOrderTail,
        accountingHash: baseBroker.accountingHash,
      }),
    )
    const nextReconciliationMaterial = {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      accountId: baseBroker.account.accountId,
      expectedHash: nextStateHash,
      observedHash: nextStateHash,
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: baseBroker.reconciliation.reconciledAt,
    }
    const nextReconciliationId = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.paper-reconciliation-id.v1',
        material: nextReconciliationMaterial,
      }),
    )
    const nextReconciliation: Reconciliation = {
      ...nextReconciliationMaterial,
      reconciliationId: nextReconciliationId,
      contentHash: Result.getOrThrow(
        canonicalHashV1Result({ ...nextReconciliationMaterial, reconciliationId: nextReconciliationId }),
      ),
    }
    const nextBrokerState = {
      ...baseBroker,
      orders: scenario.orders,
      settledOrderTail: scenario.settledOrderTail,
      reconciliation: nextReconciliation,
    }

    const portfolio = value(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: nextBrokerState,
      }),
    )
    const sourceObs = baseObs.evidence.observation
    const { jevProtocol, snapshot } = (() => {
      const { protocol: jp, query: req } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, undefined, calendar)
      const cap = streamingFixtureFromRaw(
        makeIntradayMomentumTestSnapshot(jp, req, { [protocol.benchmarkSymbol]: 0.005, [selectedSymbol]: 0.02 }),
        req,
      )
      return { jevProtocol: jp, snapshot: cap.snapshot }
    })()
    const nextObservation = value(
      makeJevObservation({
        protocol: jevProtocol,
        cycleId: baseInput.cycle.identity.cycleId,
        authorityGenerationHash: hash('6'),
        portfolio,
        snapshot,
      }),
    )
    const nextEvidence = nativeJevDecisionEvidence({ protocol: jevProtocol, observation: nextObservation }, true)
    const nextCompiledDecision = value(
      decideJevEntry({
        ...nextEvidence,
        decidedAt: observedAt,
        batchResult: nativeJevBatchResult(nextEvidence.batchPlan, observedAt, () => true),
      }),
    )
    expect(sourceObs.cycleId).toBe(nextObservation.payload.cycleId)
    const nextPlannerInput: QuoteBoundTargetPlannerInput = {
      ...baseInput.plannerInput,
      decisionHash: Result.getOrThrow(canonicalHashV1Result(nextCompiledDecision)),
      brokerState: nextBrokerState,
    }
    const nextTargetPlan = value(planTargets(nextPlannerInput))
    const nextExecutionSession = value(
      bindCycleExecutionSession({
        cycle: baseInput.cycle,
        executionSessionDate: sessionDate,
        planningBrokerState: { observedAt: baseBroker.reconciliation.reconciledAt, contentHash: nextStateHash },
        calendar,
        executionModel: intradayMomentumExecutionModel,
      }),
    )
    const nextRiskInputs = baseInput.riskInputs.map((riskInput) => ({
      ...riskInput,
      state: Effect.runSync(
        Schema.decodeUnknownEffect(
          StateSchema,
          strictParseOptions,
        )({
          ...riskInput.state,
          orders: scenario.orders,
          settledOrderTail: scenario.settledOrderTail,
          reconciliation: nextReconciliation,
          executionSession: nextExecutionSession,
        }),
      ),
    }))
    const v2ExecutionInput = executionFixtureInput({
      ...baseInput,
      compiledDecision: nextCompiledDecision,
      plannerInput: nextPlannerInput,
      targetPlan: nextTargetPlan,
      riskInputs: nextRiskInputs,
    })

    const built = await Effect.runPromise(buildExecutionDecision(v2ExecutionInput))
    expect(built.dispatchable).toBe(true)
    expect(built.bindings.planningBrokerStateHash).toBe(nextStateHash)

    // Full JSON roundtrip through decodeExecutionDecisionDocument preserves and verifies settledOrderTail.
    const roundtripped = value(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(built))))
    expect(roundtripped.contentHash).toBe(built.contentHash)
    const rehydratedPlanner = executionDecisionPlannerInput(roundtripped)
    expect(rehydratedPlanner?.brokerState.settledOrderTail).toEqual(scenario.settledOrderTail)
    expect(roundtripped.deltaRisk[0]?.facts?.state.settledOrderTail).toEqual(scenario.settledOrderTail)

    // Tampering with settledOrderTail fails closed on durable decode.
    const { contentHash: _c, ...rawMaterial } = JSON.parse(JSON.stringify(built)) as Record<string, unknown>
    const strategyDec = rawMaterial['strategyDecision'] as {
      evidence: { observation: { portfolio: { brokerState: { settledOrderTail: SettledOrderTail } } } }
    }
    strategyDec.evidence.observation.portfolio.brokerState.settledOrderTail = {
      ...scenario.settledOrderTail,
      orderCount: scenario.settledOrderTail.orderCount + 1,
    }
    expect(Result.isFailure(makeExecutionDecisionDocument(rawMaterial))).toBe(true)
  }
})
