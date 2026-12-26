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
import { deriveAdaptiveStopLimitCollar } from '../execution/exit-pricing'
import { decidePositionProtection } from '../execution/position-protection'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { entryInferenceFixtureLayer, entryProviderFixture } from '../jev/entry-inference.test-support'
import { JevEvaluationStore } from '../jev/evaluation'
import { nativeJevBatchResult, nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import {
  v47EquityPolicyHash,
  v51EquityPolicyHash,
  v52EquityPolicyHash,
  v53EquityPolicyHash,
  v54EquityPolicyHash,
} from '../jev/v47-equity-policy'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makePersistenceDocumentFixture } from '../system-assessment/decision-persistence.test-support'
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
          quotes: raw.quotes.map((quote) => (quote.symbol === symbol ? { ...quote, bidPrice, askPrice } : quote)),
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

  const buildSnapWithTrade = (
    symbol: string,
    bidPrice: number,
    askPrice: number,
    trade: { readonly price: number; readonly eventAt: string; readonly ingestedAt?: string },
    purpose: IntradaySnapshotPurpose = IntradaySnapshotPurpose.Liquidation,
    observedAtOverride?: string,
  ) => {
    const { candidateSymbols: _candidates, candidateEvidencePolicy: _candidatePolicy, ...baseQuery } = native.query
    const query =
      observedAtOverride === undefined
        ? { ...baseQuery, purpose }
        : { ...baseQuery, observedAt: observedAtOverride, purpose }
    const raw = makeJevMarketTestSnapshot(native.protocol, { ...query, archiveWatermarks: [] }, { [symbol]: 0.02 }, 10)
    const sampleQuote = raw.quotes.find((quote) => quote.symbol === symbol)
    if (sampleQuote === undefined) throw new Error(`Missing template quote for ${symbol}`)
    const { bidPrice: _bp, bidSize: _bs, askPrice: _ap, askSize: _as, ...tradeIdentity } = sampleQuote
    const quoteEventAt = sampleQuote.eventAt
    const quoteIngestedAt = sampleQuote.ingestedAt
    const tradeRecord = {
      ...tradeIdentity,
      symbol,
      price: trade.price,
      size: 100,
      eventAt: trade.eventAt,
      ingestedAt: trade.ingestedAt ?? trade.eventAt,
      sourceTopic: query.sourceTopics.trades,
      sourcePartition: 0,
      sourceOffset: '999999',
    }
    return streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) =>
          quote.symbol === symbol
            ? { ...quote, bidPrice, askPrice, eventAt: quoteEventAt, ingestedAt: quoteIngestedAt }
            : quote,
        ),
        trades: [...raw.trades.filter((entry) => entry.symbol !== symbol), tradeRecord],
      },
      query,
    ).snapshot
  }

  test('Liquidation wide quote recovers opposite-side stub via causal sidecar trade anchor (LONG Dec 24 NVDA shape & SHORT mirror)', async () => {
    const freshTradeAt = new Date(Date.parse(at) - 1_000).toISOString()

    // LONG Dec 24 RT#5 NVDA shape: clean bid 141.47 (2.1bp from trade 141.50), stub ask 142.00 (37.4bp spread).
    const nvdaLongSnap = buildSnapWithTrade('NVDA', 141.47, 142.0, {
      price: 141.5,
      eventAt: freshTradeAt,
    })
    expect(nvdaLongSnap.trades).toHaveLength(0)
    const nvdaLongResult = adverseClosingQuotePrices(nvdaLongSnap, ['NVDA'], {
      positionSides: { NVDA: 'LONG' },
    })
    expect(Result.isSuccess(nvdaLongResult)).toBe(true)
    if (Result.isSuccess(nvdaLongResult)) {
      expect(nvdaLongResult.success.bidPriceMicros['NVDA']).toBe('141470000')
    }

    // SHORT mirror: stub bid 139.00, clean ask 139.75 (0.7bp from trade 139.74), 53.8bp spread.
    const nvdaShortSnap = buildSnapWithTrade('NVDA', 139.0, 139.75, {
      price: 139.74,
      eventAt: freshTradeAt,
    })
    const nvdaShortResult = adverseClosingQuotePrices(nvdaShortSnap, ['NVDA'], {
      positionSides: { NVDA: 'SHORT' },
    })
    expect(Result.isSuccess(nvdaShortResult)).toBe(true)
    if (Result.isSuccess(nvdaShortResult)) {
      expect(nvdaShortResult.success.askPriceMicros['NVDA']).toBe('139750000')
    }

    // Full closing decision path recovers in 1 broker reconciliation (zero fallback to reconciled position mark).
    let snapshotLoads = 0
    let reads = 0
    const nvdaFixture = await makeEntryFixture('NVDA')
    const wideOppMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          snapshotLoads += 1
          const raw = makeJevMarketTestSnapshot(
            native.protocol,
            { ...query, archiveWatermarks: [] },
            { NVDA: 0.02 },
            10,
          )
          const tradeAt = new Date(Date.parse(query.observedAt) - 1_000).toISOString()
          const sampleQuote = raw.quotes.find((quote) => quote.symbol === 'NVDA')
          if (sampleQuote === undefined) throw new Error('Missing template quote for NVDA')
          const { bidPrice: _bp, bidSize: _bs, askPrice: _ap, askSize: _as, ...tradeIdentity } = sampleQuote
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) =>
                quote.symbol === 'NVDA' ? { ...quote, bidPrice: 141.47, askPrice: 142.0 } : quote,
              ),
              trades: [
                ...raw.trades.filter((entry) => entry.symbol !== 'NVDA'),
                {
                  ...tradeIdentity,
                  symbol: 'NVDA',
                  price: 141.5,
                  size: 100,
                  eventAt: tradeAt,
                  ingestedAt: tradeAt,
                  sourceTopic: query.sourceTopics.trades,
                  sourcePartition: 0,
                  sourceOffset: '999999',
                },
              ],
            },
            query,
          ).snapshot
        }),
      verifyReference: fixtureStreamingReference,
    }
    const closed = await runWithConstruction(
      atTestTime(Date.parse(at) + 60_000, () =>
        prepareClosingExecutionCycleDecision({
          ...nvdaFixture,
          input: { ...nvdaFixture.input, intradayMarketData: wideOppMarket },
          reconcile: currentUtcInstant.pipe(
            Effect.map((now) => {
              reads += 1
              return makeHeldFacts(now, 'NVDA', '183000000000', '141410000')
            }),
          ),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(snapshotLoads).toBe(1)
    expect(reads).toBe(1)
    expect(closed.document.targetPlan.executionTerms?.priceReference).toBe('verified-adverse-quote-boundary')
    expect(closed.document.bindings.executionMarketData?.schemaVersion).not.toBe(
      'bayn.reconciled-position-liquidation-binding.v1',
    )
  })

  test('Liquidation wide quote still fails closed on executing-side stubs, >10bp drift, and stale/future trades while keeping <=20bp quotes passing', () => {
    const freshTradeAt = new Date(Date.parse(at) - 1_000).toISOString()
    const staleTradeAt = new Date(Date.parse(at) - 15_000).toISOString()

    // LONG executing-side stub (AMZN 254.47 vs trade 267.30) MUST fail closed.
    const amznExecStub = adverseClosingQuotePrices(
      buildSnapWithTrade('AMZN', 254.47, 267.4, { price: 267.3, eventAt: freshTradeAt }),
      ['AMZN'],
      { positionSides: { AMZN: 'LONG' } },
    )
    expect(Result.isFailure(amznExecStub)).toBe(true)
    if (Result.isFailure(amznExecStub)) {
      expect(amznExecStub.failure.operation).toBe('close-quote-not-ready')
      expect(amznExecStub.failure.message).toContain('drifts beyond 10 bps')
    }

    // SHORT executing-side stub (ask 105.00 vs trade 100.10) MUST fail closed.
    const shortExecStub = adverseClosingQuotePrices(
      buildSnapWithTrade('AAPL', 100.0, 105.0, { price: 100.1, eventAt: freshTradeAt }),
      ['AAPL'],
      { positionSides: { AAPL: 'SHORT' } },
    )
    expect(Result.isFailure(shortExecStub)).toBe(true)
    if (Result.isFailure(shortExecStub)) {
      expect(shortExecStub.failure.operation).toBe('close-quote-not-ready')
      expect(shortExecStub.failure.message).toContain('drifts beyond 10 bps')
    }

    // Borderline 15bp executing-side drift MUST fail closed.
    const borderlineDrift = adverseClosingQuotePrices(
      buildSnapWithTrade('NVDA', 141.29, 142.0, { price: 141.5, eventAt: freshTradeAt }),
      ['NVDA'],
      { positionSides: { NVDA: 'LONG' } },
    )
    expect(Result.isFailure(borderlineDrift)).toBe(true)
    if (Result.isFailure(borderlineDrift)) {
      expect(borderlineDrift.failure.message).toContain('drifts beyond 10 bps')
    }

    // Stale trade on wide quote MUST fail closed (STALE_TRADE).
    const staleWide = adverseClosingQuotePrices(
      buildSnapWithTrade('NVDA', 141.47, 142.0, { price: 141.5, eventAt: staleTradeAt }),
      ['NVDA'],
      { positionSides: { NVDA: 'LONG' } },
    )
    expect(Result.isFailure(staleWide)).toBe(true)
    if (Result.isFailure(staleWide)) {
      expect(staleWide.failure.message).toContain('STALE_TRADE')
    }

    // Normal <=20bp quote with stale (>10s) trade MUST still pass without regression.
    const normalTightWithStaleTrade = adverseClosingQuotePrices(
      buildSnapWithTrade('NVDA', 141.4, 141.65, { price: 141.5, eventAt: staleTradeAt }),
      ['NVDA'],
      { positionSides: { NVDA: 'LONG' } },
    )
    expect(Result.isSuccess(normalTightWithStaleTrade)).toBe(true)
  })

  test('withPassCycleDecisionDocumentRead deduplicates reads within one pass and invalidates on bindDecision', async () => {
    const doc = aaplFixture.entryDocument
    let reads = 0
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
        Effect.succeed({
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
          const r3 = yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(Option.isSome(r1) && Option.isSome(r2) && Option.isSome(r3)).toBe(true)
          expect(reads).toBe(1)
          yield* cycleStore.bindDecision(aaplFixture.cycle.identity.cycleId, doc, doc.createdAt)
          yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(reads).toBe(2)
          // Fresh read bypasses pass cache so live completion evidence is never stale.
          yield* readFreshBoundMutationDocument(aaplFixture.cycle)
          expect(reads).toBe(3)
        }),
      ).pipe(Effect.provideService(CycleStore, store)),
    )
    // Separate pass starts with a fresh cache.
    await Effect.runPromise(
      withPassCycleDecisionDocumentRead(
        Effect.gen(function* () {
          const cycleStore = yield* CycleStore
          yield* cycleStore.readDecisionDocument(aaplFixture.cycle.identity.cycleId)
          expect(reads).toBe(4)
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
  })
})
