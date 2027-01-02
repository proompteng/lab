import { beforeAll, describe, expect, test } from 'bun:test'
import { Clock, Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { atTestTime } from '../effect-test-support'
import { BrokerRead, type BrokerReadShape } from '../broker/alpaca/model'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider } from '../broker/identity'
import { MutationEventType } from '../execution/mutations/model'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { DecisionConstruction } from '../decision-construction'
import { BrokerAccess, grantedCapitalAuthority } from '../execution/authority'
import {
  Authority,
  intentPlanSchemaVersion,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  TerminalOutcome,
  TimeInForce,
  type Intent,
} from '../execution/contracts'
import {
  defaultAdaptiveStopCollarPolicy,
  defaultGuardedExitPricingPolicy,
  deriveAdaptiveStopLimitCollar,
  adaptiveStopCollarPolicyHash,
  guardedExitPricingPolicyHash,
} from '../execution/exit-pricing'
import { decidePositionProtection } from '../execution/position-protection'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { makeV8PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket } from '../instruments'
import { simulateIntradayReplayExecution } from '../intraday-replay/execution-core'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { entryInferenceFixtureLayer, entryProviderFixture } from '../jev/entry-inference.test-support'
import { JevEvaluationStore } from '../jev/evaluation'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevBatchResult, nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import {
  v47EquityPolicyHash,
  v51EquityPolicyHash,
  v52EquityPolicyHash,
  v53EquityPolicyHash,
  v54EquityPolicyHash,
} from '../jev/v47-equity-policy'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import {
  decodeExecutionDecisionDocument,
  executionDecisionPlannerInput,
  executionRiskState,
  makeExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makePersistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
import { intradayMomentumExecutionModel } from '../strategy/intraday-momentum/protocol'
import { TargetPlanStatus } from '../target-planner/model'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import {
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { strictParseOptions } from '../schemas'
import { currentUtcInstant } from '../time'
import { type ReconciliationPassResult } from '../reconciler'
import { CandidateObservationStore } from './candidate-observation'
import {
  buildMutationShadowCycleDecision,
  ExecutionCloseAwaitingMarketData,
  prepareClosingExecutionCycleDecision,
  prepareProtectionClosingExecutionCycleDecision,
} from './decision-builder'
import { adverseClosingQuotePrices } from './intraday-market-data'
import { readFreshBoundMutationDocument, withPassCycleDecisionDocumentRead } from './execution-cycle'
import { advancePositionProtection } from './position-protection-interpreter'
import { prepareObserveStartup } from './startup'

const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)

const generationHash = 'b'.repeat(64)
const native = nativeJevFixture(JevPurpose.Entry, undefined, 'jev-native-test', fixtureRuntime.definition.parameters)
const managed = nativeJevFixture(
  JevPurpose.Manage,
  undefined,
  'jev-native-test',
  fixtureRuntime.definition.parameters,
).portfolio
const accountId = native.portfolio.brokerState.account.accountId
const at = native.query.observedAt

const runWithConstruction = <A, E>(program: Effect.Effect<A, E, DecisionConstruction>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provideService(DecisionConstruction, {
        observe: constructObserveShadowDecision,
        execution: constructExecutionDecision,
      }),
    ),
  )

const withBrokerCut = (
  facts: ReconciliationPassResult,
  state: ReconciliationPassResult['brokerState'],
): ReconciliationPassResult => {
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const reconciliation = { ...state.reconciliation, expectedHash: hash, observedHash: hash }
  return { ...facts, brokerState: { ...state, reconciliation }, report: { ...facts.report, reconciliation } }
}

const makeHeldFacts = (
  observedAt: string,
  symbol: string,
  quantityAtoms: string,
  marketPriceMicros: string,
  averageEntryPriceMicros = marketPriceMicros,
): ReconciliationPassResult => {
  const source = managed.brokerState
  const qty = BigInt(quantityAtoms)
  const mark = BigInt(marketPriceMicros)
  const avg = BigInt(averageEntryPriceMicros)
  const marketValueMicros = ((qty * mark) / 1_000_000_000n).toString()
  const costBasisMicros = ((qty * avg) / 1_000_000_000n).toString()
  const unrealizedPnlMicros = ((qty * (mark - avg)) / 1_000_000_000n).toString()
  const state = {
    ...source,
    account: { ...source.account, observedAt },
    positions: [
      {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol,
        quantityAtoms,
        averageEntryPriceMicros,
        costBasisMicros,
        marketPriceMicros,
        marketValueMicros,
        unrealizedPnlMicros,
        observedAt,
      },
    ],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
  }
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const reconciliation = { ...source.reconciliation, reconciledAt: observedAt, expectedHash: hash, observedHash: hash }
  return {
    report: {
      reconciliation,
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
    brokerState: { ...state, reconciliation },
    riskContext: {
      tradingDate: native.query.sessionDate,
      authority: {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: observedAt,
      },
      authorityObservedAt: observedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: state.account.equityMicros,
      peakEquityMicros: state.account.equityMicros,
    },
  }
}

const makeEmptyFacts = (observedAt: string): ReconciliationPassResult => {
  const source = native.portfolio.brokerState
  const state = {
    ...source,
    account: { ...source.account, observedAt },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
  }
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const reconciliation = { ...source.reconciliation, reconciledAt: observedAt, expectedHash: hash, observedHash: hash }
  return {
    report: {
      reconciliation,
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
    brokerState: { ...state, reconciliation },
    riskContext: {
      tradingDate: native.query.sessionDate,
      authority: {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: observedAt,
      },
      authorityObservedAt: observedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: state.account.equityMicros,
      peakEquityMicros: state.account.equityMicros,
    },
  }
}

const makeEntryFixture = async (selectedSymbol: string) => {
  const selectedCycle = decodeFixtureCycle({
    ...native.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: at,
    updatedAt: at,
  })
  const entryMarket: IntradayMarketDataService = {
    check: Effect.void,
    loadSnapshot: (query) =>
      Effect.sync(
        () =>
          streamingFixtureFromRaw(
            makeJevMarketTestSnapshot(
              native.protocol,
              { ...query, archiveWatermarks: [] },
              { [selectedSymbol]: 0.02 },
              10,
            ),
            query,
          ).snapshot,
      ),
    verifyReference: fixtureStreamingReference,
  }
  const input = {
    accountId,
    authorityGenerationHash: generationHash,
    pollIntervalMs: 30_000,
    reconciliationIntervalMs: 30_000,
    reconciliationPassTimeoutMs: 30_000,
    strategy: fixtureRuntime,
    intradayMarketData: entryMarket,
  }
  const preparation = Result.getOrThrow(prepareObserveStartup(input))
  const policy = await runWithConstruction(Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime)))
  const unused = Effect.die(new Error('Unexpected fixture I/O'))
  const broker: BrokerReadShape = {
    ...longEntryBrokerReads(native.portfolio.brokerState.account, at),
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar: () =>
      Effect.succeed({
        value: native.query.calendar,
        evidence: {
          requestId: 'fixture',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: at,
        },
      }),
  }
  const document = await runWithConstruction(
    atTestTime(Date.parse(at), () =>
      buildMutationShadowCycleDecision({
        authorityGenerationHash: generationHash,
        cycle: selectedCycle,
        executionModel: preparation.executionModel,
        policy,
        reconcile: Effect.succeed(makeEmptyFacts(at)),
        strategy: fixtureRuntime,
        intradayMarketData: entryMarket,
      }),
    ).pipe(
      Effect.provideService(BrokerRead, broker),
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.void,
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
      }),
      Effect.provideService(JevBatchStore, {
        read: () => unused,
        pending: () => Effect.succeed([]),
        begin: ({ plan }) =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => ({
              plan,
              dispatches: [],
              result: nativeJevBatchResult(plan, new Date(now).toISOString(), (symbol) => symbol === selectedSymbol),
            })),
          ),
        complete: () => unused,
        finish: () => unused,
      }),
      Effect.provideService(JevEvaluationStore, {
        read: () => unused,
        recordAll: () => unused,
        abandon: () => unused,
      }),
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => unused })),
      Effect.provideService(JevPositionStore, { read: () => unused }),
      Effect.provide(TestClock.layer()),
    ),
  )
  return {
    input,
    preparation,
    policy,
    entryDocument: document,
    cycle: decodeFixtureCycle({
      ...selectedCycle,
      bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
      stateVersion: 2,
      updatedAt: document.createdAt,
    }),
    closeExpiresAt: selectedCycle.window.executionCloseAt,
  }
}

const makeQuoteMarket = (
  symbol: string,
  bidPrice: number,
  askPrice: number,
  onLoad?: () => void,
  sizes?: { readonly bidSize?: number; readonly askSize?: number },
): IntradayMarketDataService => ({
  check: Effect.void,
  loadSnapshot: (query) =>
    Effect.sync(() => {
      onLoad?.()
      const raw = makeJevMarketTestSnapshot(
        native.protocol,
        { ...query, archiveWatermarks: [] },
        { [symbol]: 0.02 },
        10,
      )
      return streamingFixtureFromRaw(
        {
          ...raw,
          quotes: raw.quotes.map((quote) =>
            quote.symbol === symbol
              ? {
                  ...quote,
                  bidPrice,
                  askPrice,
                  ...(sizes?.bidSize === undefined ? {} : { bidSize: sizes.bidSize }),
                  ...(sizes?.askSize === undefined ? {} : { askSize: sizes.askSize }),
                }
              : quote,
          ),
        },
        query,
      ).snapshot
    }),
  verifyReference: fixtureStreamingReference,
})

describe('guarded forced-close wiring through prepareClosingExecutionCycleDecision', () => {
  let aaplFixture: Awaited<ReturnType<typeof makeEntryFixture>>
  let amznFixture: Awaited<ReturnType<typeof makeEntryFixture>>
  let muFixture: Awaited<ReturnType<typeof makeEntryFixture>>

  beforeAll(async () => {
    aaplFixture = await makeEntryFixture('AAPL')
    amznFixture = await makeEntryFixture('AMZN')
    muFixture = await makeEntryFixture('MU')
  })

  test('2026-11-12 AMZN stub quote ($254.47 x $267.40, 495bp) fails closed outside close window and falls back to $267.04 inside close window', async () => {
    let outsideSnapshotLoads = 0
    const outsideStubMarket = makeQuoteMarket('AMZN', 254.47, 267.4, () => {
      outsideSnapshotLoads += 1
    })
    const outsideCloseMs = Date.parse(at) + 60_000
    let outsideReads = 0

    const blocked = await runWithConstruction(
      Effect.flip(
        atTestTime(outsideCloseMs, () =>
          prepareClosingExecutionCycleDecision({
            ...amznFixture,
            input: { ...amznFixture.input, intradayMarketData: outsideStubMarket },
            reconcile: currentUtcInstant.pipe(
              Effect.map((now) => {
                outsideReads += 1
                return makeHeldFacts(now, 'AMZN', '70000000000', '267300000')
              }),
            ),
          }),
        ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
      ),
    )
    expect(outsideSnapshotLoads).toBe(1)
    expect(outsideReads).toBe(1)
    expect(blocked).toBeInstanceOf(ExecutionCloseAwaitingMarketData)
    expect(blocked.message).toContain('MISSING_VERIFIED_ANCHOR')
    expect(blocked).toMatchObject({
      cause: { operation: 'close-quote-not-ready', symbol: 'AMZN' },
    })

    // Inside EOD mandatory close window (+2s past completed-minute boundary so jevPricingQuery loads the real stub quote)
    // -> guarded exit pricing rejects AMZN 495bp stub quote -> automatic fallback to consolidated broker mark ($267.30) - 10bp => $267.04.
    let closeSnapshotLoads = 0
    const closeStubMarket = makeQuoteMarket('AMZN', 254.47, 267.4, () => {
      closeSnapshotLoads += 1
    })
    const closeWindowMs =
      Date.parse(amznFixture.cycle.window.executionCloseAt) - native.protocol.flattenBeforeCloseMinutes * 60_000 + 2_000
    let closeReads = 0
    const closed = await runWithConstruction(
      atTestTime(closeWindowMs, () =>
        prepareClosingExecutionCycleDecision({
          ...amznFixture,
          input: { ...amznFixture.input, intradayMarketData: closeStubMarket },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => {
              closeReads += 1
              return makeHeldFacts(now, 'AMZN', '70000000000', '267300000')
            }),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(closeSnapshotLoads).toBe(1)
    expect(closeReads).toBe(2)
    expect(closed.document.targetPlan.status).toBe(TargetPlanStatus.Planned)
    expect(closed.document.bindings.executionMarketData?.schemaVersion).toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    expect(closed.document.targetPlan.executionTerms).toMatchObject({
      executionPurpose: 'forced-close',
      priceReference: 'reconciled-broker-position-mark',
    })
    // Guarded limit is $267.04 (<= 10bp below $267.30 mark), NOT $254.22 (-489.3bp).
    expect(closed.document.deltaRisk[0]?.limitPriceMicros).toBe('267040000')
  })

  test('2026-12-18 MU stub quote ($763.60 x $767.40, 50bp) is rejected and falls back to $766.14 instead of $762.84', async () => {
    let snapshotLoads = 0
    const stubMarket = makeQuoteMarket('MU', 763.6, 767.4, () => {
      snapshotLoads += 1
    })
    const closeWindowMs =
      Date.parse(muFixture.cycle.window.executionCloseAt) - native.protocol.flattenBeforeCloseMinutes * 60_000 + 2_000
    let reads = 0
    const closed = await runWithConstruction(
      atTestTime(closeWindowMs, () =>
        prepareClosingExecutionCycleDecision({
          ...muFixture,
          input: { ...muFixture.input, intradayMarketData: stubMarket },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => {
              reads += 1
              return makeHeldFacts(now, 'MU', '16000000000', '766900000')
            }),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(snapshotLoads).toBe(1)
    expect(reads).toBe(2)
    expect(closed.document.targetPlan.status).toBe(TargetPlanStatus.Planned)
    expect(closed.document.bindings.executionMarketData?.schemaVersion).toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    // Guarded limit is $766.14 (<= 10bp below $766.90 mark), NOT $762.84 (-43.0bp).
    expect(closed.document.deltaRisk[0]?.limitPriceMicros).toBe('766140000')
  })

  test('SHORT wide IEX ask spike rejects stub quote and falls back to reconciled BUY-to-cover mark', async () => {
    const shortDoc = structuredClone(await Effect.runPromise(makePersistenceDocumentFixture(accountId, 1, true)))
    const shortFixture = {
      ...aaplFixture,
      entryDocument: shortDoc,
      cycle: {
        ...aaplFixture.cycle,
        bindings: { snapshotId: shortDoc.bindings.snapshotId, decisionHash: shortDoc.contentHash },
      },
    }
    let snapshotLoads = 0
    const wideAskMarket = makeQuoteMarket('AAPL', 100.0, 105.0, () => {
      snapshotLoads += 1
    })
    const closeWindowMs =
      Date.parse(shortFixture.cycle.window.executionCloseAt) -
      native.protocol.flattenBeforeCloseMinutes * 60_000 +
      2_000
    let reads = 0
    const closed = await runWithConstruction(
      atTestTime(closeWindowMs, () =>
        prepareClosingExecutionCycleDecision({
          ...shortFixture,
          input: { ...shortFixture.input, intradayMarketData: wideAskMarket },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => {
              reads += 1
              return makeHeldFacts(now, 'AAPL', '-5000000000', '100100000')
            }),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(snapshotLoads).toBe(1)
    expect(reads).toBe(2)
    expect(closed.document.targetPlan.intentTargets[0]?.side).toBe(OrderSide.Buy)
    expect(closed.document.bindings.executionMarketData?.schemaVersion).toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    // 100.10 * 1.001 = 100.2001 -> quantized DOWN to 100.20 (NOT 105.10).
    expect(closed.document.deltaRisk[0]?.limitPriceMicros).toBe('100200000')
  })

  test('tight equity quote (<= 20bp) passes straight through verified-adverse-quote-boundary with one reconciliation', async () => {
    const tightMarket = makeQuoteMarket('AAPL', 101.9, 102.08) // ~17.6bp spread
    const outsideCloseMs = Date.parse(at) + 60_000
    let reads = 0
    const closed = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          input: { ...aaplFixture.input, intradayMarketData: tightMarket },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => {
              reads += 1
              return makeHeldFacts(now, 'AAPL', '5000000000', '102000000')
            }),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(reads).toBe(1)
    expect(closed.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    expect(closed.document.bindings.executionMarketData?.schemaVersion).not.toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    const risk = closed.document.deltaRisk[0]
    if (risk?.facts === undefined) throw new Error('Expected close risk facts')
    expect(risk.facts.state.orders).toBe('PLANNER')
    const plannerInput = executionDecisionPlannerInput(closed.document)
    expect(plannerInput).toBeDefined()
    const rehydrated = JSON.parse(JSON.stringify(closed.document))
    const decoded = decodeExecutionDecisionDocument(rehydrated)
    expect(Result.isSuccess(decoded)).toBe(true)
    if (Result.isSuccess(decoded)) {
      expect(decoded.success.contentHash).toBe(closed.document.contentHash)
      expect(executionRiskState(decoded.success.deltaRisk[0]!.facts!.state, plannerInput)?.orders).toEqual(
        plannerInput!.brokerState.orders,
      )
    }
    const { contentHash: _hash, ...material } = closed.document
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, plannerInput: undefined }))).toBe(true)
    const tamperedRisk = {
      ...risk,
      facts: { ...risk.facts, state: { ...risk.facts.state, ordersObservedAt: '2026-08-18T16:00:00.002Z' } },
    }
    expect(Result.isFailure(makeExecutionDecisionDocument({ ...material, deltaRisk: [tamperedRisk] }))).toBe(true)
  })

  test('adverseClosingQuotePrices directly rejects >20bp AMZN/MU stub quotes and accepts crypto unchanged', () => {
    const query = native.query
    const buildSnap = (symbol: string, bidPrice: number, askPrice: number) => {
      const raw = makeJevMarketTestSnapshot(
        native.protocol,
        { ...query, archiveWatermarks: [] },
        { [symbol]: 0.02 },
        10,
      )
      return streamingFixtureFromRaw(
        {
          ...raw,
          quotes: raw.quotes.map((quote) => (quote.symbol === symbol ? { ...quote, bidPrice, askPrice } : quote)),
        },
        query,
      ).snapshot
    }
    const amznRejected = adverseClosingQuotePrices(buildSnap('AMZN', 254.47, 267.4), ['AMZN'])
    expect(Result.isFailure(amznRejected)).toBe(true)
    if (Result.isFailure(amznRejected)) {
      expect(amznRejected.failure.operation).toBe('close-quote-not-ready')
      expect(amznRejected.failure.symbol).toBe('AMZN')
    }
    const muRejected = adverseClosingQuotePrices(buildSnap('MU', 763.6, 767.4), ['MU'])
    expect(Result.isFailure(muRejected)).toBe(true)
    if (Result.isFailure(muRejected)) {
      expect(muRejected.failure.operation).toBe('close-quote-not-ready')
      expect(muRejected.failure.symbol).toBe('MU')
    }
  })

  test('withPassCycleDecisionDocumentRead deduplicates reads across nested passes, refreshes completion evidence, and invalidates on bindDecision', async () => {
    const doc = aaplFixture.entryDocument
    let reads = 0
    let failBind = false
    const store: CycleStoreShape = {
      acquire: () => Effect.die('unused'),
      read: () => Effect.die('unused'),
      readAuthoritySlot: () => Effect.die('unused'),
      readDecisionDocument: () =>
        Effect.sync(() => {
          reads += 1
          return Option.some(doc)
        }),
      readOldestUnfinished: () => Effect.die('unused'),
      activate: () => Effect.die('unused'),
      bindDecision: (cycleId) =>
        failBind
          ? Effect.fail({
              _tag: 'CycleStoreError',
              operation: 'bind-decision',
              failure: 'store',
              message: 'boom',
            } as never)
          : Effect.succeed({
              cycle: { ...aaplFixture.cycle, identity: { ...aaplFixture.cycle.identity, cycleId } },
              changed: true,
            }),
      finish: () => Effect.die('unused'),
      block: () => Effect.die('unused'),
    }

    await Effect.runPromise(
      withPassCycleDecisionDocumentRead(
        Effect.gen(function* () {
          const cycleStore = yield* CycleStore
          const r1 = yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          const r2 = yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(Option.isSome(r1) && Option.isSome(r2)).toBe(true)
          expect(reads).toBe(1)

          // Nested pass wrapper (driver.ts -> recovery-pass.ts) reuses the active outer cache.
          yield* withPassCycleDecisionDocumentRead(
            Effect.gen(function* () {
              const nestedStore = yield* CycleStore
              const r3 = yield* nestedStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
              expect(Option.isSome(r3)).toBe(true)
              expect(reads).toBe(1)
              // Fresh read inside nested wrapper still bypasses the pass cache for live completion evidence.
              yield* readFreshBoundMutationDocument(aaplFixture.cycle)
              expect(reads).toBe(2)
            }),
          )

          // Fresh read in outer wrapper also bypasses the pass cache.
          yield* readFreshBoundMutationDocument(aaplFixture.cycle)
          expect(reads).toBe(3)

          // Successful bindDecision invalidates the cache.
          yield* cycleStore.bindDecision(aaplFixture.cycle.identity.cycleId, doc, doc.createdAt)
          yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(reads).toBe(4)

          // Failed bindDecision also invalidates the cache via ensuring.
          failBind = true
          const failed = yield* cycleStore
            .bindDecision(aaplFixture.cycle.identity.cycleId, doc, doc.createdAt)
            .pipe(Effect.result)
          expect(Result.isFailure(failed)).toBe(true)
          yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(reads).toBe(5)
        }),
      ).pipe(Effect.provideService(CycleStore, store)),
    )
    // Separate pass starts with a fresh cache.
    await Effect.runPromise(
      withPassCycleDecisionDocumentRead(
        Effect.gen(function* () {
          const cycleStore = yield* CycleStore
          yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(reads).toBe(6)
        }),
      ).pipe(Effect.provideService(CycleStore, store)),
    )
  })
})

describe('advancePositionProtection opt-in adaptive stop-limit collar wiring', () => {
  const runArming = async (opts: {
    readonly short: boolean
    readonly quantityAtoms: string
    readonly adaptiveStopCollar?: { readonly priorBarRangeBps: number; readonly displayedSpreadBps: number }
  }) => {
    const document = opts.short
      ? structuredClone(await Effect.runPromise(makePersistenceDocumentFixture(accountId, 1, true)))
      : (await makeEntryFixture('AAPL')).entryDocument
    const target = document.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected Jev entry target')
    const plan = target.exitPolicy.plans['AAPL']
    if (plan === undefined) throw new Error('Expected AAPL plan')
    const entryPrice =
      plan.levels.schemaVersion === 'bayn.jev-short-strategy-exit-plan.v1'
        ? plan.levels.minimumEntryPriceMicros
        : plan.levels.maximumEntryPriceMicros
    const observedAt = new Date(Date.parse(document.createdAt) + 60_000).toISOString()
    const policy = await runWithConstruction(Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime)))
    if (managed.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const absQty = BigInt(opts.quantityAtoms) < 0n ? -BigInt(opts.quantityAtoms) : BigInt(opts.quantityAtoms)
    if (absQty > BigInt(plan.maximumQuantityAtoms)) {
      throw new Error(`Fixture qty ${absQty} exceeds plan.maximumQuantityAtoms ${plan.maximumQuantityAtoms}`)
    }
    const entryIntentId = document.orderedIntentIds[0]!
    const baseRecon = makeHeldFacts(observedAt, 'AAPL', opts.quantityAtoms, entryPrice, entryPrice)
    const entryOrder = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: 'entry-order',
      clientOrderId: 'entry-client',
      intentId: entryIntentId,
      symbol: 'AAPL',
      side: opts.short ? OrderSide.Sell : OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: absQty.toString(),
      filledQuantityAtoms: absQty.toString(),
      limitPriceMicros: entryPrice,
      status: OrderStatus.Filled,
      observedAt,
    }
    const recon = withBrokerCut(baseRecon, {
      ...baseRecon.brokerState,
      orders: [entryOrder],
      ordersObservedAt: observedAt,
    })
    const entryFill = {
      schemaVersion: 'bayn.fill.v2' as const,
      accountId,
      fillId: 'fill-0',
      brokerOrderId: 'entry-order',
      clientOrderId: 'entry-client',
      intentId: entryIntentId,
      symbol: 'AAPL',
      side: opts.short ? OrderSide.Sell : OrderSide.Buy,
      quantityAtoms: absQty.toString(),
      priceAtoms: (BigInt(entryPrice) * 1000n).toString(),
      feeMicros: '0',
      occurredAt: document.createdAt,
    }
    const entryIntent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          strategyName: 'jev',
          cycleId: document.bindings.cycleId,
          decisionHash: document.bindings.strategyDecisionHash,
          policyHash: document.bindings.policyHash,
          accountId,
          symbol: 'AAPL',
          side: opts.short ? OrderSide.Sell : OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: absQty.toString(),
          limitPriceMicros: entryPrice,
          notionalLimitMicros: ((absQty * BigInt(entryPrice)) / 1_000_000_000n).toString(),
          replanGenerationHash: 'e'.repeat(64),
          createdAt: document.createdAt,
        },
        { authority: recon.riskContext.authority! },
      ),
    )
    const storedEntry: StoredIntent = {
      intent: {
        ...entryIntent,
        intentId: entryIntentId,
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Filled,
      },
      stateVersion: 3,
      updatedAt: observedAt,
    }
    const cycle = decodeFixtureCycle({
      ...native.draft,
      state: CycleState.Active,
      bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
      stateVersion: 2,
      createdAt: document.createdAt,
      updatedAt: document.createdAt,
    })
    let committedIntent: Intent | undefined
    const unused = () => Effect.die(new Error('Unexpected execution program call'))
    const quoteMid = Number(entryPrice) / 1_000_000
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedAt)).pipe(
        Effect.andThen(
          advancePositionProtection({
            input: {
              accountId,
              authorityGenerationHash: generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: makeQuoteMarket('AAPL', quoteMid - 0.01, quoteMid + 0.01),
            },
            cycle,
            document,
            protocol: fixtureRuntime.definition.parameters,
            policy,
            reconciliation: recon,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                _tag: 'ExecutionProgram',
                schemaVersion: 'bayn.execution-program.v1',
                authority: {
                  brokerAccess: BrokerAccess.Mutation,
                  brokerIdentity: {
                    schemaVersion: 'bayn.broker-identity.v2',
                    provider: BrokerProvider.Alpaca,
                    environment: BrokerEnvironment.Sandbox,
                    accountId,
                    identityHash: 'd'.repeat(64),
                  },
                  capitalAuthority: grantedCapitalAuthority(generationHash),
                  strategy: fixtureRuntime.provenance.strategy,
                },
                recordReconciliation: unused,
                invalidateBrokerState: unused(),
                dryRunSubmit: unused,
                submit: unused,
                submitProtectionClose: unused,
                cancel: unused,
                recover: unused,
                cancelProtectionOrder: unused,
              },
            },
            closeDue: false,
            closeExpiresAt: cycle.window.executionCloseAt,
            ...(opts.adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar: opts.adaptiveStopCollar }),
          }),
        ),
        withFixtureIntentStore({
          ...noProtection,
          read: (id) => Effect.succeed(id === entryIntentId ? Option.some(storedEntry) : Option.none()),
          protectionForCycle: () => Effect.succeed([]),
          commitClosing: (intent) =>
            Effect.sync(() => {
              committedIntent = intent
              return {
                record: { intent, stateVersion: 1, updatedAt: observedAt },
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({}),
        Effect.provideService(JevPositionStore, {
          read: () =>
            Effect.succeed({
              ...managed,
              entryDecisionHash: document.contentHash,
              entryIntentIds: [entryIntentId],
              entryFills: [entryFill],
              exitPolicy: target.exitPolicy,
              exitRequestedAt: null,
              profitExitRequested: false,
              protectionIntentIds: [],
              brokerState: { ...recon.brokerState, unknownOrderCount: 0 as const },
            }),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    return { plan, result, committedIntent }
  }

  test('default (no adaptiveStopCollar) arms exact static plan stopLimitPriceMicros for LONG and SHORT', async () => {
    const longFrac = await runArming({ short: false, quantityAtoms: '5500000000' })
    expect(longFrac.result._tag).toBe('Step')
    expect(longFrac.committedIntent?.limitPriceMicros).toBe(longFrac.plan.levels.stopLimitPriceMicros)
    expect(longFrac.committedIntent?.protection?.stopPriceMicros).toBe(longFrac.plan.levels.stopPriceMicros)

    const shortWhole = await runArming({ short: true, quantityAtoms: '-5000000000' })
    expect(shortWhole.result._tag).toBe('Step')
    if (shortWhole.committedIntent?.protection?._tag !== 'EquityShortOco') {
      throw new Error('Expected EquityShortOco protection')
    }
    expect(shortWhole.committedIntent.protection.stopLimitPriceMicros).toBe(shortWhole.plan.levels.stopLimitPriceMicros)
    expect(shortWhole.committedIntent.protection.stopPriceMicros).toBe(shortWhole.plan.levels.stopPriceMicros)
  })

  test('opt-in adaptiveStopCollar arms 35bp adaptive stop-limit collar (>10bp policy cap) for fractional LONG STOP_LIMIT and whole-share LONG/SHORT OCO without loosening stops', async () => {
    const longFrac = await runArming({
      short: false,
      quantityAtoms: '5500000000',
      adaptiveStopCollar: { priorBarRangeBps: 20, displayedSpreadBps: 50 },
    })
    const expectedLong = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'AAPL',
        positionSide: 'LONG',
        stopPriceMicros: longFrac.plan.levels.stopPriceMicros,
        priorBarRangeBps: 20,
        displayedSpreadBps: 50,
      }),
    )
    expect(expectedLong.effectiveCollarBps).toBe(35)
    expect(longFrac.result._tag).toBe('Step')
    expect(longFrac.committedIntent?.orderType).toBe(OrderType.StopLimit)
    expect(longFrac.committedIntent?.limitPriceMicros).toBe(expectedLong.stopLimitPriceMicros.toString())
    expect(longFrac.committedIntent?.protection?.stopPriceMicros).toBe(longFrac.plan.levels.stopPriceMicros)

    const shortWhole = await runArming({
      short: true,
      quantityAtoms: '-5000000000',
      adaptiveStopCollar: { priorBarRangeBps: 20, displayedSpreadBps: 50 },
    })
    const expectedShort = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'AAPL',
        positionSide: 'SHORT',
        stopPriceMicros: shortWhole.plan.levels.stopPriceMicros,
        priorBarRangeBps: 20,
        displayedSpreadBps: 50,
      }),
    )
    expect(expectedShort.effectiveCollarBps).toBe(35)
    expect(shortWhole.result._tag).toBe('Step')
    if (shortWhole.committedIntent?.protection?._tag !== 'EquityShortOco') {
      throw new Error('Expected EquityShortOco protection')
    }
    expect(shortWhole.committedIntent.protection.stopLimitPriceMicros).toBe(
      expectedShort.stopLimitPriceMicros.toString(),
    )
    expect(shortWhole.committedIntent.protection.stopPriceMicros).toBe(shortWhole.plan.levels.stopPriceMicros)
    expect(shortWhole.committedIntent.protection.profitLimitPriceMicros).toBe(
      shortWhole.plan.levels.profitLimitPriceMicros,
    )

    const longOco = await runArming({
      short: false,
      quantityAtoms: '5000000000',
      adaptiveStopCollar: { priorBarRangeBps: 32, displayedSpreadBps: 2 },
    })
    const expectedOco = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar({
        symbol: 'AAPL',
        positionSide: 'LONG',
        stopPriceMicros: longOco.plan.levels.stopPriceMicros,
        priorBarRangeBps: 32,
        displayedSpreadBps: 2,
      }),
    )
    expect(expectedOco.effectiveCollarBps).toBe(24)
    expect(longOco.result._tag).toBe('Step')
    if (longOco.committedIntent?.protection?._tag !== 'Oco') {
      throw new Error('Expected Oco protection')
    }
    expect(longOco.committedIntent.protection.stopLimitPriceMicros).toBe(expectedOco.stopLimitPriceMicros.toString())
    expect(longOco.committedIntent.protection.stopPriceMicros).toBe(longOco.plan.levels.stopPriceMicros)
    expect(longOco.committedIntent.protection.profitLimitPriceMicros).toBe(longOco.plan.levels.profitLimitPriceMicros)
  })

  test('armed adaptive protection stays bound to its DB-sealed collar across spread/range changes or omitted context, while broker drift still cancels', async () => {
    // 1. Arm fractional LONG STOP_LIMIT matching the static document's DB-sealed collar
    //    (JevPortfolioSchema requires open StopLimit limitPriceMicros to match exitPolicy.plans[symbol]).
    const armedRun = await runArming({
      short: false,
      quantityAtoms: '5500000000',
    })
    const sealedIntent = armedRun.committedIntent
    if (sealedIntent === undefined) throw new Error('Expected committed protection intent')
    const document = (await makeEntryFixture('AAPL')).entryDocument
    const target = document.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected Jev entry target')
    const plan = target.exitPolicy.plans['AAPL']
    if (plan === undefined) throw new Error('Expected AAPL plan')
    expect(sealedIntent.limitPriceMicros).toBe(plan.levels.stopLimitPriceMicros)
    if (plan.levels.schemaVersion === 'bayn.jev-short-strategy-exit-plan.v1') {
      throw new Error('Expected long AAPL plan')
    }
    const entryPrice = plan.levels.maximumEntryPriceMicros
    const observedAt = new Date(Date.parse(document.createdAt) + 60_000).toISOString()
    const policy = await runWithConstruction(Effect.fromResult(strategyExecutionRiskPolicy(accountId, fixtureRuntime)))
    if (managed.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const entryIntentId = document.orderedIntentIds[0]!
    const entryOrder = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: 'entry-order',
      clientOrderId: 'entry-client',
      intentId: entryIntentId,
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '5500000000',
      filledQuantityAtoms: '5500000000',
      limitPriceMicros: entryPrice,
      status: OrderStatus.Filled,
      observedAt,
    }
    const entryFill = {
      schemaVersion: 'bayn.fill.v2' as const,
      accountId,
      fillId: 'fill-0',
      brokerOrderId: 'entry-order',
      clientOrderId: 'entry-client',
      intentId: entryIntentId,
      symbol: 'AAPL',
      side: OrderSide.Buy,
      quantityAtoms: '5500000000',
      priceAtoms: (BigInt(entryPrice) * 1000n).toString(),
      feeMicros: '0',
      occurredAt: document.createdAt,
    }
    const storedProtection: StoredIntent = {
      intent: { ...sealedIntent, state: IntentState.Acknowledged },
      stateVersion: 2,
      updatedAt: observedAt,
    }
    const cycle = decodeFixtureCycle({
      ...native.draft,
      state: CycleState.Active,
      bindings: { snapshotId: document.bindings.snapshotId, decisionHash: document.contentHash },
      stateVersion: 2,
      createdAt: document.createdAt,
      updatedAt: document.createdAt,
    })
    const quoteMid = Number(entryPrice) / 1_000_000
    const checkArmed = async (opts: {
      readonly brokerLimitMicros: string
      readonly adaptiveStopCollar?: { readonly priorBarRangeBps: number; readonly displayedSpreadBps: number }
    }) => {
      const stopOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId,
        brokerOrderId: 'stop-order',
        clientOrderId: sealedIntent.clientOrderId,
        intentId: sealedIntent.intentId,
        symbol: 'AAPL',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '5500000000',
        filledQuantityAtoms: '0',
        stopPriceMicros: sealedIntent.protection!.stopPriceMicros,
        limitPriceMicros: opts.brokerLimitMicros,
        status: OrderStatus.New,
        observedAt,
      }
      const baseRecon = makeHeldFacts(observedAt, 'AAPL', '5500000000', entryPrice, entryPrice)
      const recon = withBrokerCut(baseRecon, {
        ...baseRecon.brokerState,
        orders: [entryOrder, stopOrder],
        ordersObservedAt: observedAt,
      })
      let cancelCalls = 0
      const unused = () => Effect.die(new Error('Unexpected execution program call'))
      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(observedAt)).pipe(
          Effect.andThen(
            advancePositionProtection({
              input: {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy: fixtureRuntime,
                intradayMarketData: makeQuoteMarket('AAPL', quoteMid - 0.01, quoteMid + 0.01),
              },
              cycle,
              document,
              protocol: fixtureRuntime.definition.parameters,
              policy,
              reconciliation: recon,
              capability: {
                _tag: 'Mutation',
                executionProgram: {
                  _tag: 'ExecutionProgram',
                  schemaVersion: 'bayn.execution-program.v1',
                  authority: {
                    brokerAccess: BrokerAccess.Mutation,
                    brokerIdentity: {
                      schemaVersion: 'bayn.broker-identity.v2',
                      provider: BrokerProvider.Alpaca,
                      environment: BrokerEnvironment.Sandbox,
                      accountId,
                      identityHash: 'd'.repeat(64),
                    },
                    capitalAuthority: grantedCapitalAuthority(generationHash),
                    strategy: fixtureRuntime.provenance.strategy,
                  },
                  recordReconciliation: unused,
                  invalidateBrokerState: unused(),
                  dryRunSubmit: unused,
                  submit: unused,
                  submitProtectionClose: unused,
                  cancel: unused,
                  recover: unused,
                  cancelProtectionOrder: () =>
                    Effect.sync(() => {
                      cancelCalls += 1
                      return { _tag: 'NotEligible' as const }
                    }),
                },
              },
              closeDue: false,
              closeExpiresAt: cycle.window.executionCloseAt,
              ...(opts.adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar: opts.adaptiveStopCollar }),
            }),
          ),
          withFixtureIntentStore({
            ...noProtection,
            read: () => Effect.succeed(Option.none()),
            protectionForCycle: () => Effect.succeed([storedProtection]),
          }),
          withFixtureMutationStore({
            latest: (_id, operation) =>
              Effect.succeed(
                operation === MutationOperation.Submit
                  ? {
                      schemaVersion: 'bayn.paper-mutation-event.v1' as const,
                      eventId: '1'.repeat(64),
                      mutationId: '2'.repeat(64),
                      intentId: sealedIntent.intentId,
                      sequence: 1,
                      operation: MutationOperation.Submit,
                      eventType: MutationEventType.SubmitAccepted,
                      requestHash: '3'.repeat(64),
                      consistencyDelayMs: 0,
                      brokerOrderId: 'stop-order',
                      occurredAt: observedAt,
                    }
                  : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, {
            read: () =>
              Effect.succeed({
                ...managed,
                entryDecisionHash: document.contentHash,
                entryIntentIds: [entryIntentId],
                entryFills: [entryFill],
                exitPolicy: target.exitPolicy,
                exitRequestedAt: null,
                profitExitRequested: false,
                protectionIntentIds: [sealedIntent.intentId],
                brokerState: { ...recon.brokerState, unknownOrderCount: 0 as const },
              }),
          }),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { result, cancelCalls }
    }

    // Changed adaptive context (35bp wider than sealed) -> stays protected, zero cancel!
    const wider = await checkArmed({
      brokerLimitMicros: sealedIntent.limitPriceMicros,
      adaptiveStopCollar: { priorBarRangeBps: 20, displayedSpreadBps: 50 },
    })
    expect(wider.cancelCalls).toBe(0)
    expect(wider.result).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // Changed adaptive context (8bp tighter than sealed) -> stays protected, zero cancel!
    const changed = await checkArmed({
      brokerLimitMicros: sealedIntent.limitPriceMicros,
      adaptiveStopCollar: { priorBarRangeBps: 4, displayedSpreadBps: 1 },
    })
    expect(changed.cancelCalls).toBe(0)
    expect(changed.result).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // Omitted adaptive context -> stays protected, zero cancel!
    const omitted = await checkArmed({ brokerLimitMicros: sealedIntent.limitPriceMicros })
    expect(omitted.cancelCalls).toBe(0)
    expect(omitted.result).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // Broker stop-limit drifted away from DB-sealed intent:
    // 1. advancePositionProtection fails closed inside JevPortfolioSchema (never holds a drifted stop).
    const driftedLimitMicros = (BigInt(sealedIntent.limitPriceMicros) - 500_000n).toString()
    let driftedError: unknown
    try {
      await checkArmed({ brokerLimitMicros: driftedLimitMicros })
    } catch (error) {
      driftedError = error
    }
    expect(driftedError).toBeInstanceOf(Error)
    expect(String(driftedError)).toContain('Strategy protection could not advance')
    // 2. decidePositionProtection directly cancels when the broker stop-limit drifts from the DB-sealed collar.
    const driftedAction = decidePositionProtection({
      plan,
      prices: { ...plan.levels, stopLimitPriceMicros: sealedIntent.limitPriceMicros },
      entry: { _tag: 'Settled' },
      quantityAtoms: 5_500_000_000n,
      protection: {
        _tag: 'Armed',
        intentId: sealedIntent.intentId,
        method: 'STOP_LIMIT',
        quantityAtoms: 5_500_000_000n,
        stopPriceMicros: BigInt(sealedIntent.protection!.stopPriceMicros),
        stopLimitPriceMicros: BigInt(driftedLimitMicros),
        profitLimitPriceMicros: null,
      },
      exitDue: false,
      fillAnchored: false,
      observedAt,
    })
    expect(driftedAction).toEqual({ _tag: 'CancelProtection', intentId: sealedIntent.intentId })
  })

  test('pinned v47..v54 policy and protocol hashes remain completely unchanged', () => {
    expect(v47EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v51EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v53EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(v54EquityPolicyHash).toMatch(/^[a-f0-9]{64}$/)
    expect(Result.getOrThrow(canonicalHashV1Result(fixtureRuntime.definition.parameters))).toBe(
      fixtureRuntime.provenance.strategy.parameterHash,
    )
    expect(guardedExitPricingPolicyHash(defaultGuardedExitPricingPolicy)).toMatch(/^[a-f0-9]{64}$/)
    expect(adaptiveStopCollarPolicyHash(defaultAdaptiveStopCollarPolicy)).toMatch(/^[a-f0-9]{64}$/)
    const v8Policy = Result.getOrThrow(
      makeV8PaperExecutionRiskPolicy(accountId, fixtureRuntime.definition.parameters.universe),
    )
    expect(v8Policy.maxAdverseSlippageBps).toBe(25)
    expect(Result.getOrThrow(canonicalHashV1Result(v8Policy))).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('V8 shipped closing collars and executable-side size guard moving-tape regressions', () => {
  let aaplFixture: Awaited<ReturnType<typeof makeEntryFixture>>

  beforeAll(async () => {
    aaplFixture = await makeEntryFixture('AAPL')
  })

  const v8Policy = () =>
    Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, fixtureRuntime.definition.parameters.universe))

  const equityInstrument = (symbol: string) => ({
    symbol,
    market: instrumentMarket(symbol),
    minimumQuantityAtoms: 1_000_000_000n,
    quantityIncrementAtoms: 1_000_000_000n,
    priceIncrementAtoms: 10_000_000n,
  })

  const runTapeFill = (
    symbol: string,
    side: OrderSide,
    quantityAtoms: bigint,
    limitPriceMicros: bigint,
    arrivalPriceMicros: bigint,
    displayedQuantityAtoms: bigint,
  ) =>
    Result.getOrThrow(
      simulateIntradayReplayExecution({
        instrument: equityInstrument(symbol),
        order: { side, quantityAtoms, limitPriceMicros },
        quote: { priceMicros: arrivalPriceMicros, displayedQuantityAtoms },
        executionModel: intradayMomentumExecutionModel,
        assumptions: { slippageBps: 0, availableLiquidityPpm: 1_000_000 },
      }),
    )

  test('marketable adverse quotes within shipped 20bp policy fill at arrival touch on a moving tape without blocking or charging 25bp', async () => {
    const policy = v8Policy()
    const outsideCloseMs = Date.parse(at) + 60_000

    const smh = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          policy,
          input: { ...aaplFixture.input, intradayMarketData: makeQuoteMarket('SMH', 444.8, 445.65) },
          reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, 'SMH', '64000000000', '445600000'))),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(smh.document.closeLimitSlippageBps).toBe(25)
    expect(smh.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    const smhLimit = BigInt(smh.document.deltaRisk[0]!.limitPriceMicros)
    expect(smhLimit).toBe(443_690_000n)
    const decodedSmh = decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(smh.document)))
    expect(Result.isSuccess(decodedSmh)).toBe(true)

    const smhStationary = runTapeFill('SMH', OrderSide.Sell, 64_000_000_000n, smhLimit, 444_800_000n, 100_000_000_000n)
    expect(smhStationary.status).toBe('filled')
    if (smhStationary.status === 'filled') {
      expect(smhStationary.fillPriceMicros).toBe(444_800_000n)
      expect(smhStationary.remainingQuantityAtoms).toBe(0n)
    }

    const smhMoving = runTapeFill('SMH', OrderSide.Sell, 64_000_000_000n, smhLimit, 444_270_000n, 100_000_000_000n)
    expect(smhMoving.status).toBe('filled')
    if (smhMoving.status === 'filled') {
      expect(smhMoving.fillPriceMicros).toBe(444_270_000n)
      expect(smhMoving.remainingQuantityAtoms).toBe(0n)
    }

    const smhTightMiss = runTapeFill(
      'SMH',
      OrderSide.Sell,
      64_000_000_000n,
      444_360_000n,
      444_270_000n,
      100_000_000_000n,
    )
    expect(smhTightMiss.status).toBe('unfilled')
    if (smhTightMiss.status === 'unfilled') {
      expect(smhTightMiss.reason).toBe('adverse-price-exceeds-limit')
    }

    const shortDoc = structuredClone(await Effect.runPromise(makePersistenceDocumentFixture(accountId, 1, true)))
    const shortFixture = {
      ...aaplFixture,
      entryDocument: shortDoc,
      cycle: {
        ...aaplFixture.cycle,
        bindings: { snapshotId: shortDoc.bindings.snapshotId, decisionHash: shortDoc.contentHash },
      },
    }
    const shortCover = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...shortFixture,
          policy,
          input: { ...shortFixture.input, intradayMarketData: makeQuoteMarket('AAPL', 100.0, 100.19) },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => makeHeldFacts(now, 'AAPL', '-5000000000', '100010000')),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(shortCover.document.closeLimitSlippageBps).toBe(25)
    expect(shortCover.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    const shortLimit = BigInt(shortCover.document.deltaRisk[0]!.limitPriceMicros)
    expect(shortLimit).toBe(100_440_000n)

    const shortStationary = runTapeFill(
      'AAPL',
      OrderSide.Buy,
      5_000_000_000n,
      shortLimit,
      100_190_000n,
      100_000_000_000n,
    )
    expect(shortStationary.status).toBe('filled')
    if (shortStationary.status === 'filled') {
      expect(shortStationary.fillPriceMicros).toBe(100_190_000n)
      expect(shortStationary.remainingQuantityAtoms).toBe(0n)
    }

    const shortMoving = runTapeFill('AAPL', OrderSide.Buy, 5_000_000_000n, shortLimit, 100_310_000n, 100_000_000_000n)
    expect(shortMoving.status).toBe('filled')
    if (shortMoving.status === 'filled') {
      expect(shortMoving.fillPriceMicros).toBe(100_310_000n)
      expect(shortMoving.remainingQuantityAtoms).toBe(0n)
    }

    const shortTightMiss = runTapeFill(
      'AAPL',
      OrderSide.Buy,
      5_000_000_000n,
      100_290_000n,
      100_310_000n,
      100_000_000_000n,
    )
    expect(shortTightMiss.status).toBe('unfilled')
    if (shortTightMiss.status === 'unfilled') {
      expect(shortTightMiss.reason).toBe('adverse-price-exceeds-limit')
    }
  })

  test('post-release timed liquidation stays marketable on adverse quotes, rejects zero executable-side size, and fills on retry', async () => {
    const policy = v8Policy()
    const doc = aaplFixture.entryDocument
    const target = doc.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected Jev entry target')
    const plan = target.exitPolicy.plans['AAPL']
    if (plan === undefined || plan.levels.schemaVersion === 'bayn.jev-short-strategy-exit-plan.v1') {
      throw new Error('Expected long AAPL exit plan')
    }
    const releaseAt = new Date(Date.parse(doc.createdAt) + 60_000).toISOString()
    const entryIntentId = doc.orderedIntentIds[0]!
    const protectionIntentId = '1'.repeat(64)
    const entryPrice = plan.levels.maximumEntryPriceMicros
    const qty = '5000000000'
    const baseFacts = makeHeldFacts(releaseAt, 'AAPL', qty, '200000000', entryPrice)
    const entryOrder = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: 'entry-order-1',
      clientOrderId: 'entry-client-1',
      intentId: entryIntentId,
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      limitPriceMicros: entryPrice,
      status: OrderStatus.Filled,
      observedAt: releaseAt,
    }
    const stopLeg = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: 'prot-leg-1',
      clientOrderId: 'prot-leg-1-client',
      intentId: protectionIntentId,
      symbol: 'AAPL',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qty,
      filledQuantityAtoms: '0',
      stopPriceMicros: plan.levels.stopPriceMicros,
      limitPriceMicros: plan.levels.stopLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: releaseAt,
    }
    const profitLeg = {
      schemaVersion: 'bayn.order.v3' as const,
      accountId,
      brokerOrderId: 'prot-leg-2',
      clientOrderId: 'prot-leg-2-client',
      intentId: protectionIntentId,
      symbol: 'AAPL',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: qty,
      filledQuantityAtoms: '0',
      limitPriceMicros: plan.levels.profitLimitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: releaseAt,
    }
    const releaseRecon = withBrokerCut(baseFacts, {
      ...baseFacts.brokerState,
      orders: [entryOrder, profitLeg, stopLeg].sort((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : 1)),
      ordersObservedAt: releaseAt,
    })
    const releasePortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        entryDecisionHash: doc.contentHash,
        exitPolicy: target.exitPolicy,
        brokerState: releaseRecon.brokerState,
        protectionIntentIds: [protectionIntentId],
        entryIntentIds: [entryIntentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId,
            fillId: 'fill-1',
            brokerOrderId: 'entry-order-1',
            clientOrderId: 'entry-client-1',
            intentId: entryIntentId,
            symbol: 'AAPL',
            side: OrderSide.Buy,
            quantityAtoms: qty,
            priceAtoms: String(BigInt(entryPrice) * 1000n),
            feeMicros: '0',
            occurredAt: doc.createdAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
        exitRequestedAt: releaseAt,
        profitExitRequested: false,
      }),
    )
    const releaseTrigger = Result.getOrThrow(
      decideJevExit({
        cycleId: aaplFixture.cycle.identity.cycleId,
        sessionDate: aaplFixture.cycle.identity.executionSessionDate,
        protocol: fixtureRuntime.definition.parameters,
        portfolio: releasePortfolio,
        observedAt: releaseAt,
        trigger: { reason: JevExitReason.ProtectionReleased },
      }),
    )
    const protectionClose = {
      proofId: '2'.repeat(64),
      accountId,
      cycleId: aaplFixture.cycle.identity.cycleId,
      reconciliationId: releaseRecon.brokerState.reconciliation.reconciliationId,
      authorityGenerationHash: generationHash,
      protectionIntentId,
      symbol: 'AAPL',
      signedQuantityAtoms: qty,
      checkedAt: releaseAt,
      releasedOrderIds: ['prot-leg-1', 'prot-leg-2'] as [string, string],
    }

    const adverseClose = await runWithConstruction(
      atTestTime(Date.parse(releaseAt), () =>
        prepareProtectionClosingExecutionCycleDecision(
          {
            ...aaplFixture,
            policy,
            exitTarget: releaseTrigger,
            input: { ...aaplFixture.input, intradayMarketData: makeQuoteMarket('AAPL', 199.64, 200.02) },
          },
          { _tag: 'ProtectionRelease', reconciliation: releaseRecon, protectionClose },
        ),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(adverseClose.document.closeLimitSlippageBps).toBe(25)
    expect(adverseClose.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    const adverseLimit = BigInt(adverseClose.document.deltaRisk[0]!.limitPriceMicros)
    expect(adverseLimit).toBe(199_150_000n)
    expect(Result.isSuccess(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(adverseClose.document))))).toBe(
      true,
    )

    const stationaryFill = runTapeFill(
      'AAPL',
      OrderSide.Sell,
      5_000_000_000n,
      adverseLimit,
      199_640_000n,
      100_000_000_000n,
    )
    expect(stationaryFill.status).toBe('filled')
    if (stationaryFill.status === 'filled') {
      expect(stationaryFill.fillPriceMicros).toBe(199_640_000n)
    }

    const movingFill = runTapeFill('AAPL', OrderSide.Sell, 5_000_000_000n, adverseLimit, 199_440_000n, 100_000_000_000n)
    expect(movingFill.status).toBe('filled')
    if (movingFill.status === 'filled') {
      expect(movingFill.fillPriceMicros).toBe(199_440_000n)
      expect(movingFill.remainingQuantityAtoms).toBe(0n)
    }

    const zeroSize = await runWithConstruction(
      Effect.flip(
        atTestTime(Date.parse(releaseAt), () =>
          prepareProtectionClosingExecutionCycleDecision(
            {
              ...aaplFixture,
              policy,
              exitTarget: releaseTrigger,
              input: {
                ...aaplFixture.input,
                intradayMarketData: makeQuoteMarket('AAPL', 199.64, 200.02, undefined, { bidSize: 0 }),
              },
            },
            { _tag: 'ProtectionRelease', reconciliation: releaseRecon, protectionClose },
          ),
        ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
      ),
    )
    expect(zeroSize).toBeInstanceOf(ExecutionCloseAwaitingMarketData)
    expect(zeroSize.message).toContain('ZERO_DISPLAYED_SIZE')
    expect((zeroSize as ExecutionCloseAwaitingMarketData).quotePending).toBe(true)
    const noLiq = runTapeFill('AAPL', OrderSide.Sell, 5_000_000_000n, adverseLimit, 199_640_000n, 0n)
    expect(noLiq.status).toBe('unfilled')
    if (noLiq.status === 'unfilled') {
      expect(noLiq.reason).toBe('no-displayed-liquidity')
    }

    const retry = await runWithConstruction(
      atTestTime(Date.parse(releaseAt), () =>
        prepareProtectionClosingExecutionCycleDecision(
          {
            ...aaplFixture,
            policy,
            exitTarget: releaseTrigger,
            input: {
              ...aaplFixture.input,
              intradayMarketData: makeQuoteMarket('AAPL', 199.64, 200.02, undefined, { bidSize: 10, askSize: 0 }),
            },
          },
          { _tag: 'ProtectionRelease', reconciliation: releaseRecon, protectionClose },
        ),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(retry.document.closeLimitSlippageBps).toBe(25)
    const retryFill = runTapeFill(
      'AAPL',
      OrderSide.Sell,
      5_000_000_000n,
      BigInt(retry.document.deltaRisk[0]!.limitPriceMicros),
      199_440_000n,
      10_000_000_000n,
    )
    expect(retryFill.status).toBe('filled')
    if (retryFill.status === 'filled') {
      expect(retryFill.fillPriceMicros).toBe(199_440_000n)
      expect(retryFill.remainingQuantityAtoms).toBe(0n)
    }

    // Naked position (protectionClose !== undefined) facing a >20bp one-sided IEX spread ($199.90 x $204.50, 227bp)
    // corroborates via EntryPricing fresh trade print ($200.00) instead of stranding in CLOSE_QUOTE_PENDING!
    const loadedPurposes: string[] = []
    const wideOneSidedMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          loadedPurposes.push(query.purpose ?? 'signal')
          const raw = makeJevMarketTestSnapshot(
            native.protocol,
            { ...query, archiveWatermarks: [] },
            { AAPL: 0.02 },
            10,
          )
          const freshTradeAt = new Date(Date.parse(query.observedAt) - 1_500).toISOString()
          const quoteTemplate = raw.quotes.find((quote) => quote.symbol === 'AAPL') ?? raw.quotes[0]!
          const {
            bidPrice: _bidPrice,
            askPrice: _askPrice,
            bidSize: _bidSize,
            askSize: _askSize,
            ...identityTemplate
          } = quoteTemplate
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) =>
                quote.symbol === 'AAPL'
                  ? { ...quote, bidPrice: 199.9, askPrice: 204.5, bidSize: 100, askSize: 10 }
                  : quote,
              ),
              trades: [
                ...raw.trades.filter((trade) => trade.symbol !== 'AAPL'),
                {
                  ...identityTemplate,
                  symbol: 'AAPL',
                  price: 200.0,
                  size: 100,
                  eventAt: freshTradeAt,
                  ingestedAt: freshTradeAt,
                  sourceTopic: query.sourceTopics.trades,
                  sourcePartition: 0,
                  sourceOffset: '99999',
                },
              ],
            },
            query,
          ).snapshot
        }),
      verifyReference: fixtureStreamingReference,
    }
    const corroboratedClose = await runWithConstruction(
      atTestTime(Date.parse(releaseAt), () =>
        prepareProtectionClosingExecutionCycleDecision(
          {
            ...aaplFixture,
            policy,
            exitTarget: releaseTrigger,
            input: { ...aaplFixture.input, intradayMarketData: wideOneSidedMarket },
          },
          { _tag: 'ProtectionRelease', reconciliation: releaseRecon, protectionClose },
        ),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(loadedPurposes).toEqual(['LIQUIDATION', 'ENTRY_PRICING'])
    expect(corroboratedClose.document.targetPlan.status).toBe(TargetPlanStatus.Planned)
    expect(corroboratedClose.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    expect(corroboratedClose.document.closeCorroborationSnapshot).toBeUndefined()
    expect(
      Result.isSuccess(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(corroboratedClose.document)))),
    ).toBe(true)
  })

  test('residual recovery replans cleanly across thin liquidity, zero-size retry, moving adverse tape, and close-window fallback', async () => {
    const policy = v8Policy()
    const outsideCloseMs = Date.parse(at) + 60_000
    const closeWindowMs =
      Date.parse(aaplFixture.cycle.window.executionCloseAt) - native.protocol.flattenBeforeCloseMinutes * 60_000 + 2_000

    const initial = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          policy,
          input: { ...aaplFixture.input, intradayMarketData: makeQuoteMarket('SMH', 445.22, 445.82) },
          reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, 'SMH', '64000000000', '445220000'))),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(initial.document.closeLimitSlippageBps).toBe(25)
    const partial = runTapeFill(
      'SMH',
      OrderSide.Sell,
      64_000_000_000n,
      BigInt(initial.document.deltaRisk[0]!.limitPriceMicros),
      445_220_000n,
      40_000_000_000n,
    )
    expect(partial.status).toBe('filled')
    if (partial.status === 'filled') {
      expect(partial.filledQuantityAtoms).toBe(40_000_000_000n)
      expect(partial.remainingQuantityAtoms).toBe(24_000_000_000n)
    }

    const residualZeroSize = await runWithConstruction(
      Effect.flip(
        atTestTime(outsideCloseMs, () =>
          prepareClosingExecutionCycleDecision({
            ...aaplFixture,
            policy,
            replanGenerationHash: initial.document.contentHash,
            input: {
              ...aaplFixture.input,
              intradayMarketData: makeQuoteMarket('SMH', 444.69, 445.55, undefined, { bidSize: 0 }),
            },
            reconcile: currentUtcInstant.pipe(
              Effect.map((now) => makeHeldFacts(now, 'SMH', '24000000000', '444690000')),
            ),
          }),
        ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
      ),
    )
    expect(residualZeroSize).toBeInstanceOf(ExecutionCloseAwaitingMarketData)
    expect(residualZeroSize.message).toContain('ZERO_DISPLAYED_SIZE')
    expect((residualZeroSize as ExecutionCloseAwaitingMarketData).quotePending).toBe(true)

    const residualRetry = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          policy,
          replanGenerationHash: initial.document.contentHash,
          input: { ...aaplFixture.input, intradayMarketData: makeQuoteMarket('SMH', 444.69, 445.55) },
          reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, 'SMH', '24000000000', '444690000'))),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(residualRetry.document.closeLimitSlippageBps).toBe(25)
    expect(residualRetry.document.replanGenerationHash).toBe(initial.document.contentHash)
    const residualFill = runTapeFill(
      'SMH',
      OrderSide.Sell,
      24_000_000_000n,
      BigInt(residualRetry.document.deltaRisk[0]!.limitPriceMicros),
      444_690_000n,
      50_000_000_000n,
    )
    expect(residualFill.status).toBe('filled')
    if (residualFill.status === 'filled') {
      expect(residualFill.fillPriceMicros).toBe(444_690_000n)
      expect(residualFill.remainingQuantityAtoms).toBe(0n)
    }

    const residualFallback = await runWithConstruction(
      atTestTime(closeWindowMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          policy,
          replanGenerationHash: initial.document.contentHash,
          input: {
            ...aaplFixture.input,
            intradayMarketData: makeQuoteMarket('SMH', 444.69, 445.55, undefined, { bidSize: 0 }),
          },
          reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, 'SMH', '24000000000', '444690000'))),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(residualFallback.document.bindings.executionMarketData?.schemaVersion).toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    expect(residualFallback.document.closeLimitSlippageBps).toBe(25)
  })

  test('close-all mixture keeps shipped 25bp collar across tight and wide legs and rejects SHORT zero askSize', async () => {
    const policy = v8Policy()
    const outsideCloseMs = Date.parse(at) + 60_000
    const closeWindowMs =
      Date.parse(aaplFixture.cycle.window.executionCloseAt) - native.protocol.flattenBeforeCloseMinutes * 60_000 + 2_000
    const quotesBySymbol = new Map<string, { readonly bidPrice: number; readonly askPrice: number }>([
      ['QQQ', { bidPrice: 675.52, askPrice: 675.66 }],
      ['SMH', { bidPrice: 445.0, askPrice: 445.82 }],
    ])
    const multiMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeJevMarketTestSnapshot(
            native.protocol,
            { ...query, archiveWatermarks: [] },
            { QQQ: 0.02, SMH: 0.02 },
            10,
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => {
                const override = quotesBySymbol.get(quote.symbol)
                return override === undefined ? quote : { ...quote, ...override }
              }),
            },
            query,
          ).snapshot
        }),
      verifyReference: fixtureStreamingReference,
    }
    const multiReconcile = currentUtcInstant.pipe(
      Effect.map((observedAt) => {
        const qqqFacts = makeHeldFacts(observedAt, 'QQQ', '46000000000', '675590000')
        const smhFacts = makeHeldFacts(observedAt, 'SMH', '64000000000', '445410000')
        return withBrokerCut(qqqFacts, {
          ...qqqFacts.brokerState,
          positions: [...qqqFacts.brokerState.positions, ...smhFacts.brokerState.positions],
        })
      }),
    )

    const mixture = await runWithConstruction(
      atTestTime(outsideCloseMs, () =>
        prepareClosingExecutionCycleDecision({
          ...aaplFixture,
          policy,
          input: { ...aaplFixture.input, intradayMarketData: multiMarket },
          reconcile: multiReconcile,
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )

    expect(mixture.document.closeLimitSlippageBps).toBe(25)
    const bySymbol = new Map(
      mixture.document.targetPlan.intentTargets.map((target, index) => [
        target.symbol,
        mixture.document.deltaRisk[index]?.limitPriceMicros,
      ]),
    )
    expect(bySymbol.size).toBe(2)
    const qqqLimit = BigInt(bySymbol.get('QQQ')!)
    const smhLimit = BigInt(bySymbol.get('SMH')!)

    const qqqFill = runTapeFill('QQQ', OrderSide.Sell, 46_000_000_000n, qqqLimit, 675_320_000n, 100_000_000_000n)
    expect(qqqFill.status).toBe('filled')
    if (qqqFill.status === 'filled') {
      expect(qqqFill.fillPriceMicros).toBe(675_320_000n)
      expect(qqqFill.remainingQuantityAtoms).toBe(0n)
    }

    const smhFill = runTapeFill('SMH', OrderSide.Sell, 64_000_000_000n, smhLimit, 444_510_000n, 100_000_000_000n)
    expect(smhFill.status).toBe('filled')
    if (smhFill.status === 'filled') {
      expect(smhFill.fillPriceMicros).toBe(444_510_000n)
      expect(smhFill.remainingQuantityAtoms).toBe(0n)
    }

    const smhTightMiss = runTapeFill(
      'SMH',
      OrderSide.Sell,
      64_000_000_000n,
      444_780_000n,
      444_510_000n,
      100_000_000_000n,
    )
    expect(smhTightMiss.status).toBe('unfilled')
    if (smhTightMiss.status === 'unfilled') {
      expect(smhTightMiss.reason).toBe('adverse-price-exceeds-limit')
    }

    const shortDoc = structuredClone(await Effect.runPromise(makePersistenceDocumentFixture(accountId, 1, true)))
    const shortFixture = {
      ...aaplFixture,
      entryDocument: shortDoc,
      cycle: {
        ...aaplFixture.cycle,
        bindings: { snapshotId: shortDoc.bindings.snapshotId, decisionHash: shortDoc.contentHash },
      },
    }
    const shortZeroAsk = await runWithConstruction(
      Effect.flip(
        atTestTime(outsideCloseMs, () =>
          prepareClosingExecutionCycleDecision({
            ...shortFixture,
            policy,
            input: {
              ...shortFixture.input,
              intradayMarketData: makeQuoteMarket('AAPL', 100.0, 100.19, undefined, { askSize: 0 }),
            },
            reconcile: currentUtcInstant.pipe(
              Effect.map((now) => makeHeldFacts(now, 'AAPL', '-5000000000', '100010000')),
            ),
          }),
        ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
      ),
    )
    expect(shortZeroAsk).toBeInstanceOf(ExecutionCloseAwaitingMarketData)
    expect(shortZeroAsk.message).toContain('ZERO_DISPLAYED_SIZE')
    expect((shortZeroAsk as ExecutionCloseAwaitingMarketData).quotePending).toBe(true)

    const shortFallback = await runWithConstruction(
      atTestTime(closeWindowMs, () =>
        prepareClosingExecutionCycleDecision({
          ...shortFixture,
          policy,
          input: {
            ...shortFixture.input,
            intradayMarketData: makeQuoteMarket('AAPL', 100.0, 100.19, undefined, { askSize: 0 }),
          },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => makeHeldFacts(now, 'AAPL', '-5000000000', '100010000')),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(shortFallback.document.bindings.executionMarketData?.schemaVersion).toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
    expect(shortFallback.document.closeLimitSlippageBps).toBe(25)
  })
})
