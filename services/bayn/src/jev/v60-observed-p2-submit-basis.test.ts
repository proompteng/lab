import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import { compareCodePoint } from '../compare'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState } from '../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { BaynFeatureFlagsLive } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import {
  IntradaySnapshotPurpose,
  type IntradayQuote,
  type IntradaySnapshotQuery,
  type IntradayTrade,
} from '../market-data/intraday/model'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import {
  advanceHistoricalMarketCursor,
  createHistoricalMarketCursor,
  type HistoricalMarketCursor,
} from '../market-data/streaming/historical'
import type { KafkaProjectionCut } from '../market-data/streaming/kafka'
import { emptyStreamingProjection, incorporateRecordedMarketValue } from '../market-data/streaming/projection'
import { compactStreamingProjection } from '../market-data/streaming/query-cut'
import {
  constructSimulatedSnapshot,
  constructStreamingSnapshot,
  type StrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../observe-composition/decision-builder/entry-observation'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { decodeRegisteredJevExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { intradayMomentumFeatureTopic } from '../strategy/intraday-momentum/protocol'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { evaluateObservedP2LegEconomics } from '../strategy/xenon-intraday-core/observed-ranking'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { JevBatchStore } from './batch-evaluation'
import { JevClientLive } from './client'
import { JevContractError } from './contract'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevInferenceWorkStore } from './inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, JevAwaitingEvidence, jevObservedP2BasisQuery, jevPricingQuery } from './runtime'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { originatingXenonDecisionMinute } from './xenon-signals'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const BASE_QUALITY = {
  catalyst: 0.76,
  excursion: 0.75,
  exhaustionChase: 0.12,
  adverseReversal: 0.1,
  brokenTape: 0.08,
  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
} as const

interface QuoteOverride {
  readonly bidPrice?: number
  readonly askPrice?: number
  readonly bidSize?: number
  readonly askSize?: number
  readonly eventAt?: string
  readonly ingestedAt?: string
  readonly sourceOffset?: string
}

interface BasisTestFixtureOptions {
  readonly minute?: number
  readonly side?: 'LONG' | 'SHORT'
  readonly startClose?: number
  readonly endClose?: number
  readonly symbolCloseOverrides?: Readonly<Record<string, { readonly startClose?: number; readonly endClose?: number }>>
  readonly symbolQuoteOverrides?: Readonly<
    Record<
      string,
      { readonly bidPrice: number; readonly askPrice: number; readonly bidSize?: number; readonly askSize?: number }
    >
  >
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly accountIdOverride?: string
}

const makeBasisTestFixture = (options: BasisTestFixtureOptions = {}) => {
  const minute = options.minute ?? 60
  const side = options.side ?? 'LONG'
  const short = side === 'SHORT'
  const document = candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const startClose = options.startClose ?? (short ? 100.3 : 100.0)
  const endClose = options.endClose ?? (short ? 100.0 : 100.3)

  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = options.accountIdOverride ?? basePortfolio.brokerState.account.accountId

  const held = options.heldPositions ?? []
  const positions = held
    .map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const avgEntry = BigInt(p.averageEntryPriceMicros ?? p.marketPriceMicros)
      const mv = (qty * price) / quantityScale
      const costBasis = (qty * avgEntry) / quantityScale
      const unrealizedPnl = (qty * (price - avgEntry)) / quantityScale
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: costBasis.toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: mv.toString(),
        unrealizedPnlMicros: unrealizedPnl.toString(),
        observedAt,
      }
    })
    .toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      accountId,
      equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
    reconciliation: {
      ...basePortfolio.brokerState.reconciliation,
      accountId,
    },
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState, concurrentDisjointPositions: true }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const ov = options.symbolCloseOverrides?.[bar.symbol]
    const symStart = ov?.startClose ?? startClose
    const symEnd = ov?.endClose ?? endClose
    const span = Math.max(1, origin - (origin - 30))
    const frac = barMinute <= origin - 30 ? 0 : Math.min(1, Math.max(0, (barMinute - (origin - 30)) / span))
    const close = Number((symStart + (symEnd - symStart) * frac).toFixed(4))
    const high = Number((close + 0.05).toFixed(4))
    const low = Number((close - 0.05).toFixed(4))
    return { ...bar, open: close, close, high, low, vwap: close, volume: 50_000 }
  })
  const rawQuotes = raw.quotes.map((quote) => {
    const ov = options.symbolCloseOverrides?.[quote.symbol]
    const symEnd = ov?.endClose ?? endClose
    const qOv = options.symbolQuoteOverrides?.[quote.symbol]
    return {
      ...quote,
      bidPrice: qOv?.bidPrice ?? Number((symEnd - 0.01).toFixed(4)),
      askPrice: qOv?.askPrice ?? Number((symEnd + 0.01).toFixed(4)),
      bidSize: qOv?.bidSize ?? 5_000,
      askSize: qOv?.askSize ?? 5_000,
    }
  })
  const rawTrades = raw.trades.map((trade) => {
    const ov = options.symbolCloseOverrides?.[trade.symbol]
    const symEnd = ov?.endClose ?? endClose
    return { ...trade, price: symEnd }
  })
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    short,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))

  const buildQuotesAndTrades = (
    symbols: readonly string[],
    rangeEndAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string, base: IntradayQuote) => QuoteOverride | undefined
      readonly tradePriceFor?: (symbol: string) => number | undefined
      readonly omitSymbols?: ReadonlySet<string>
    },
  ) => {
    const endMs = Date.parse(rangeEndAt)
    const eventAtDefault = new Date(endMs).toISOString()
    const quotes: IntradayQuote[] = []
    for (const symbol of symbols) {
      if (overrides?.omitSymbols?.has(symbol) === true) continue
      const base = snapshot.latestQuotes[symbol]!
      const ov = overrides?.quoteFor?.(symbol, base)
      const eventAt = ov?.eventAt ?? eventAtDefault
      const ingestedAt = ov?.ingestedAt ?? eventAt
      quotes.push({
        ...base,
        eventAt,
        ingestedAt,
        bidPrice: ov?.bidPrice ?? base.bidPrice,
        askPrice: ov?.askPrice ?? base.askPrice,
        bidSize: ov?.bidSize ?? base.bidSize,
        askSize: ov?.askSize ?? base.askSize,
        ...(ov?.sourceOffset === undefined ? {} : { sourceOffset: ov.sourceOffset }),
      })
    }
    let tradeOffset = 1
    const trades: IntradayTrade[] = []
    for (const symbol of symbols) {
      if (overrides?.omitSymbols?.has(symbol) === true) continue
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = overrides?.tradePriceFor?.(symbol) ?? options.symbolCloseOverrides?.[symbol]?.endClose ?? endClose
      const print = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      trades.push(print(-2_000), print(100))
    }
    return { quotes, trades }
  }

  const makePricing = (
    symbols: readonly string[],
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string, base: IntradayQuote) => QuoteOverride | undefined
      readonly tradePriceFor?: (symbol: string) => number | undefined
    },
  ) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const { quotes, trades } = buildQuotesAndTrades(symbols, pricingQuery.rangeEndAt, overrides)
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeBasis = (
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string, base: IntradayQuote) => QuoteOverride | undefined
      readonly tradePriceFor?: (symbol: string) => number | undefined
      readonly omitSymbols?: ReadonlySet<string>
    },
  ) => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe
    const { quotes, trades } = buildQuotesAndTrades(basisSymbols, basisQuery.rangeEndAt, overrides)
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
  }

  const makePricingAndBasis = (
    symbols: readonly string[],
    pricingAt: string,
    overrides?: {
      readonly quoteFor?: (symbol: string, base: IntradayQuote) => QuoteOverride | undefined
      readonly tradePriceFor?: (symbol: string) => number | undefined
      readonly omitSymbols?: ReadonlySet<string>
    },
  ) => ({
    pricing: makePricing(symbols, pricingAt, overrides),
    basisSnapshot: makeBasis(pricingAt, overrides),
  })

  return {
    snapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    calendar,
    sessionDate,
    openMs,
    observedAt,
    protectionGroups: undefined,
    makePricing,
    makeBasis,
    makePricingAndBasis,
    buildQuotesAndTrades,
    endClose,
    rawQuotes,
    rawTrades,
  }
}

const makeReconciliationForFixture = (
  fixture: ReturnType<typeof makeBasisTestFixture>,
  at: string,
): ReconciliationPassResult => {
  const base = {
    ...fixture.portfolio.brokerState,
    account: { ...fixture.portfolio.brokerState.account, observedAt: at },
    positionsObservedAt: at,
    ordersObservedAt: at,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(base))
  const brokerState = {
    ...base,
    reconciliation: {
      ...base.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: at,
    },
  }
  return {
    brokerState,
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
      authority: {
        schemaVersion: legacyAuthorityStateSchemaVersion,
        generationHash: 'b'.repeat(64),
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: at,
      },
      authorityObservedAt: at,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: brokerState.account.equityMicros,
      peakEquityMicros: brokerState.account.equityMicros,
    },
  }
}

const makeFliptLayer = (flags: { readonly xenonObservedRanking?: boolean }) =>
  BaynFeatureFlagsLive(
    {
      enabled: true,
      url: 'http://flipt.test:8013',
      timeoutMs: 250,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 0,
    },
    async (_input, init) => {
      const body = JSON.parse(String(init.body)) as { readonly flagKey: string }
      const enabled =
        body.flagKey === 'bayn_xenon_observed_ranking_enabled' ? Boolean(flags.xenonObservedRanking) : false
      return new Response(
        JSON.stringify({
          enabled,
          flagKey: body.flagKey,
          reason: 'DEFAULT_EVALUATION_REASON',
          requestId: 'req-fixture',
          timestamp: '2026-12-29T14:32:01.000Z',
          segmentKeys: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  )

const expectNoEligible = (result: ReturnType<typeof compileJevEntry>, substring?: string) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevAwaitingEvidence)
    if (result.failure instanceof JevAwaitingEvidence) {
      expect(result.failure.readiness).toBe(DecisionReadinessReason.NoEligibleCandidate)
      if (substring !== undefined) expect(result.failure.message.toLowerCase()).toContain(substring.toLowerCase())
    }
  }
}

const expectContractError = (result: ReturnType<typeof compileJevEntry>, substring?: string) => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(JevContractError)
    if (substring !== undefined) expect(result.failure.message.toLowerCase()).toContain(substring.toLowerCase())
  }
}

const buildStreamingCut = (
  query: IntradaySnapshotQuery,
  quotes: readonly IntradayQuote[],
  trades: readonly IntradayTrade[],
  observedAtMs: number,
  extraTicks: readonly {
    readonly availableAtMs: number
    readonly quote?: IntradayQuote
    readonly trade?: IntradayTrade
  }[] = [],
) => {
  const universe = {
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    symbols: query.universe,
    topics: { ...query.sourceTopics, features: intradayMomentumFeatureTopic },
  }
  let projection = emptyStreamingProjection('live-basis-epoch')
  const baseRecords = [...quotes, ...trades].toSorted(
    (a, b) => compareCodePoint(a.sourceTopic, b.sourceTopic) || Number(BigInt(a.sourceOffset) - BigInt(b.sourceOffset)),
  )
  for (const record of baseRecords) {
    projection = incorporateRecordedMarketValue(projection, record, universe, observedAtMs)
  }
  for (const extra of extraTicks) {
    const rec = extra.quote ?? extra.trade
    if (rec !== undefined) {
      projection = incorporateRecordedMarketValue(projection, rec, universe, extra.availableAtMs)
    }
  }
  const positions = Object.values(universe.topics)
    .toSorted()
    .map((topic) => ({
      topic,
      partition: 0,
      offset: String(BigInt(projection.offsets.get(`${topic}:0`) ?? '-1') + 1n),
    }))
  const cut: KafkaProjectionCut = {
    projection,
    consumerSequence: baseRecords.length + extraTicks.length,
    positions,
    deliveredPositions: positions,
    bootstrap: {
      schemaVersion: 'bayn.kafka-bootstrap.v1',
      epoch: projection.epoch,
      observedAtMs,
      lowerTimestampMs: Date.parse(query.rangeStartAt) - 5_000,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
      partitions: positions.map((position) => ({
        topic: position.topic,
        partition: position.partition,
        logStartOffset: '0',
        startOffset: '0',
        endOffset: position.offset,
      })),
    },
  }
  return cut
}

const buildSimulatedCursorAndSource = (
  query: IntradaySnapshotQuery,
  quotes: readonly IntradayQuote[],
  trades: readonly IntradayTrade[],
  availableAtMs: number,
  sharedSource?: {
    readonly runId: string
    readonly sourceManifestHash: string
    readonly deliveryModel: {
      readonly schemaVersion: 'bayn.supplied-arrival-times.v1'
      readonly description: string
      readonly tieBreak: 'availability-topic-partition-offset'
    }
    readonly marketSources: readonly {
      readonly universeId: string
      readonly universeSymbolHash: string
      readonly symbols: readonly string[]
      readonly topics: Readonly<Record<string, string>>
    }[]
  },
) => {
  const universe = {
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    symbols: query.universe,
    topics: { ...query.sourceTopics, features: intradayMomentumFeatureTopic },
  }
  const arrivals = historicalRawArrivals({ bars: [], quotes, trades }, availableAtMs).toSorted(
    (a, b) =>
      compareCodePoint(a.record.topic, b.record.topic) ||
      a.record.partition - b.record.partition ||
      Number(BigInt(a.record.offset) - BigInt(b.record.offset)),
  )
  const source = sharedSource ?? {
    runId: 'c'.repeat(64),
    sourceManifestHash: Result.getOrThrow(canonicalHashV1Result({ universe, arrivals })),
    deliveryModel: {
      schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
      description: 'Simulated submit basis arrivals',
      tieBreak: 'availability-topic-partition-offset' as const,
    },
    marketSources: [universe] as const,
  }
  let cursor: HistoricalMarketCursor = Result.getOrThrow(
    createHistoricalMarketCursor(source.runId, source.marketSources, undefined, source),
  )
  for (const arrival of arrivals) {
    cursor = Result.getOrThrow(advanceHistoricalMarketCursor(cursor, arrival))
  }
  return { cursor, source }
}

const runObserveCompile = async (
  fixture: ReturnType<typeof makeBasisTestFixture>,
  target: Result.Result.Success<ReturnType<typeof decideJevEntry>>,
  loadSnapshot: (query: IntradaySnapshotQuery) => Effect.Effect<StrategyMarketSnapshot>,
) => {
  const strategy = makeJevStrategyRuntime(fixture.protocol, provenance)
  const accountId = fixture.portfolio.brokerState.account.accountId
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
  const cycle = { ...makeInitialCycle(fixture.draft, fixture.observedAt), state: CycleState.Active }
  const startAt = target.decidedAt
  const startMs = Date.parse(startAt)
  const reconciliation = makeReconciliationForFixture(fixture, startAt)
  const input = {
    authorityGenerationHash: 'b'.repeat(64),
    cycle,
    executionModel: fixture.protocol.executionModel,
    policy,
    strategy,
    reconcile: Effect.succeed(reconciliation),
    reconcileForPricing: () => Effect.succeed({ reconciliation, freshUntil: startMs + 30_000 }),
    intradayMarketData: {
      check: Effect.void,
      loadSnapshot,
      verifyReference: () => Effect.die('unused'),
    },
  }
  const calendarObs = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fixture.calendar)
  const baseBrokerReads = shortEntryBrokerReads(reconciliation.brokerState.account, startAt)
  const brokerReadService = {
    ...baseBrokerReads,
    marketCalendar: (query: Parameters<BrokerRead['Service']['marketCalendar']>[0]) =>
      Effect.succeed({
        value: calendarObs,
        evidence: {
          requestId: 'cal-fixture',
          status: 200,
          contentHash: 'f'.repeat(64),
          observedAt: startAt,
          query,
        },
      }),
  } as unknown as BrokerRead['Service']

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs)
      const prep = yield* Effect.fromResult(prepareObserveDecisionReads(input))
      const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
      const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
      const compiledResult = yield* compileObserveStrategyDecision(
        input,
        read.facts,
        sessionBinding,
        Authority.Execution,
        read.portfolio,
        () => Effect.succeed({ snapshot: fixture.snapshot, decision: target }),
      )
      const decision = yield* buildCompiledCycleDecision(
        input,
        { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
        compiledResult.compiled,
        compiledResult.facts,
      )
      return decision
    }).pipe(
      Effect.result,
      Effect.provide(
        Layer.mergeAll(
          Logger.layer([]),
          entryInferenceFixtureLayer,
          makeFliptLayer({ xenonObservedRanking: true }),
          Layer.succeed(BrokerRead, brokerReadService),
          Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.observation.payload.xenonHistory!) }),
          Layer.succeed(CandidateObservationStore, {
            record: () => Effect.void,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Layer.succeed(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            abandon: () => Effect.die('unused'),
            recordAll: () => Effect.succeed(new Map()),
          }),
          Layer.succeed(JevBatchStore, {
            read: () => Effect.succeed(null),
            pending: () => Effect.succeed([]),
            begin: () => Effect.die('unused'),
            finish: () => Effect.die('unused'),
            complete: () => Effect.die('unused'),
          }),
          Layer.succeed(JevInferenceWorkStore, {
            pending: () => Effect.succeed([]),
            settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
            read: () => Effect.succeed(null),
            claim: () => Effect.die('unused'),
            resume: () => Effect.die('unused'),
          }),
          Layer.succeed(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
          JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die('unused')),
              ),
            ),
          ),
        ),
      ),
      Effect.provide(TestClock.layer()),
    ),
  )
}

describe('V60 observed P2 submit basis preservation', () => {
  test('rejects stale chosen leg when benchmark ETFs overturn the side to NONE at submit (LONG and SHORT)', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fixture = makeBasisTestFixture({
        side,
        symbolCloseOverrides: {
          // Real BROAD_INDEX candidates: QQQ (+-30bp tight at obs) is benchmark; IWM/SMH (+-8bp wide at obs).
          // At submit QQQ blows out and IWM tightens to 2bp -> benchmark return is 8bp < 10bp, side = null.
          QQQ: { startClose: short ? 100.3 : 100.0, endClose: short ? 100.0 : 100.3 },
          IWM: { startClose: short ? 100.08 : 100.0, endClose: short ? 100.0 : 100.08 },
          SMH: { startClose: short ? 100.08 : 100.0, endClose: short ? 100.0 : 100.08 },
        },
        symbolQuoteOverrides: {
          QQQ: {
            bidPrice: (short ? 100.0 : 100.3) - 0.01,
            askPrice: (short ? 100.0 : 100.3) + 0.01,
            bidSize: 5_000,
            askSize: 5_000,
          },
          IWM: {
            bidPrice: (short ? 100.0 : 100.08) - 0.1,
            askPrice: (short ? 100.0 : 100.08) + 0.1,
            bidSize: 5_000,
            askSize: 5_000,
          },
          SMH: {
            bidPrice: (short ? 100.0 : 100.08) - 0.1,
            askPrice: (short ? 100.0 : 100.08) + 0.1,
            bidSize: 5_000,
            askSize: 5_000,
          },
        },
      })
      const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
        responseFor: (_s, req: V59XenonJevRequest) => makeV59Response(req, HIGH_QUALITY),
      })
      const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
      const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols.length).toBeGreaterThan(0)
      const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
        quoteFor: (symbol, base) =>
          symbol === 'QQQ'
            ? { bidPrice: base.bidPrice - 0.5, askPrice: base.askPrice + 0.5 }
            : symbol === 'IWM'
              ? { bidPrice: (short ? 100.0 : 100.08) - 0.01, askPrice: (short ? 100.0 : 100.08) + 0.01 }
              : undefined,
      })
      expectNoEligible(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
        'benchmark side overturned',
      )
    }
  })

  test('rejects stale chosen leg when benchmark flips to opposite side at submit (LONG and SHORT)', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const driftAwaySymbols = new Set(['AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA', 'AAPL'])
      const fixture = makeBasisTestFixture({
        side,
        symbolCloseOverrides: {
          // Chosen-side benchmark QQQ (+-30bp tight at obs) + 9 symbols at +-25bp (median agrees with side).
          // Opposite-side ETFs IWM/SMH (-+15bp wide at obs) + 5 symbols at -+12bp.
          // At submit QQQ blows out, IWM tightens to 2bp, and 7 non-selected chosen-side names drift >35bp
          // (leaving validReturns dominated by opposite side -> selection.side === -expectedSide).
          QQQ: { startClose: short ? 100.3 : 100.0, endClose: short ? 100.0 : 100.3 },
          IWM: { startClose: short ? 100.0 : 100.15, endClose: short ? 100.15 : 100.0 },
          SMH: { startClose: short ? 100.0 : 100.15, endClose: short ? 100.15 : 100.0 },
          AMD: { startClose: short ? 100.35 : 100.0, endClose: short ? 100.0 : 100.35 },
          MSFT: { startClose: short ? 100.0 : 100.12, endClose: short ? 100.12 : 100.0 },
          GOOGL: { startClose: short ? 100.0 : 100.12, endClose: short ? 100.12 : 100.0 },
          META: { startClose: short ? 100.0 : 100.12, endClose: short ? 100.12 : 100.0 },
          NFLX: { startClose: short ? 100.0 : 100.12, endClose: short ? 100.12 : 100.0 },
          AMZN: { startClose: short ? 100.0 : 100.12, endClose: short ? 100.12 : 100.0 },
        },
        symbolQuoteOverrides: {
          QQQ: {
            bidPrice: (short ? 100.0 : 100.3) - 0.01,
            askPrice: (short ? 100.0 : 100.3) + 0.01,
            bidSize: 5_000,
            askSize: 5_000,
          },
          IWM: {
            bidPrice: (short ? 100.15 : 100.0) - 0.1,
            askPrice: (short ? 100.15 : 100.0) + 0.1,
            bidSize: 5_000,
            askSize: 5_000,
          },
          SMH: {
            bidPrice: (short ? 100.15 : 100.0) - 0.1,
            askPrice: (short ? 100.15 : 100.0) + 0.1,
            bidSize: 5_000,
            askSize: 5_000,
          },
        },
      })
      const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
        responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
      })
      const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
      const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols).toEqual(['AMD'])
      const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
        quoteFor: (symbol, base) => {
          if (symbol === 'QQQ') return { bidPrice: base.bidPrice - 0.5, askPrice: base.askPrice + 0.5 }
          if (symbol === 'IWM') {
            return { bidPrice: (short ? 100.15 : 100.0) - 0.01, askPrice: (short ? 100.15 : 100.0) + 0.01 }
          }
          if (driftAwaySymbols.has(symbol)) {
            return { bidPrice: base.bidPrice + (short ? -0.5 : 0.5), askPrice: base.askPrice + (short ? -0.5 : 0.5) }
          }
          return undefined
        },
      })
      expectNoEligible(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
        'benchmark side overturned',
      )
    }
  })

  test('rejects stale chosen leg when peer spread tightening evicts it from the priced basket at submit', async () => {
    const fixture = makeBasisTestFixture({
      symbolCloseOverrides: {
        // AMD +30bp (2bp obs spread -> net 26bp), MRVL +34bp (10bp obs spread -> net 14bp).
        // At submit MRVL tightens to 2bp -> net 30bp > AMD 26bp, evicting AMD from the semi cluster slot!
        AMD: { startClose: 100.0, endClose: 100.3 },
        MRVL: { startClose: 100.0, endClose: 100.34 },
      },
      symbolQuoteOverrides: {
        MRVL: { bidPrice: 100.29, askPrice: 100.39, bidSize: 5_000, askSize: 5_000 },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toContain('AMD')
    const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      quoteFor: (symbol) =>
        symbol === 'MRVL' ? { bidPrice: 100.33, askPrice: 100.35, bidSize: 5_000, askSize: 5_000 } : undefined,
    })
    expectNoEligible(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      'no longer belongs to the priced observed p2 basket',
    )
  })

  test('rejects stale chosen leg when relative strength flips negative or another ETF overtakes chosen ETF', async () => {
    // 1. Relative strength < 0 eviction:
    // At obs, 10 low-return names (+12bp) keep median around +12bp so AMD (+25bp) has positive relative strength.
    // At submit, 6 low-return names drift >35bp out of validReturns while 8 high-return names (+40bp) remain,
    // lifting universeMedianRetBps above +25bp while QQQ (+35bp) stays LONG and AMD's own quote stays healthy.
    const rsFixture = makeBasisTestFixture({
      startClose: 100.0,
      endClose: 100.12,
      symbolCloseOverrides: {
        QQQ: { startClose: 100.0, endClose: 100.35 },
        AMD: { startClose: 100.0, endClose: 100.25 },
        AAPL: { startClose: 100.0, endClose: 100.4 },
        MSFT: { startClose: 100.0, endClose: 100.4 },
        GOOGL: { startClose: 100.0, endClose: 100.4 },
        META: { startClose: 100.0, endClose: 100.4 },
        NFLX: { startClose: 100.0, endClose: 100.4 },
        AMZN: { startClose: 100.0, endClose: 100.4 },
        TSLA: { startClose: 100.0, endClose: 100.4 },
      },
    })
    const rsBatch = await buildBatchResultForFixture(rsFixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const rsEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(rsBatch.prepared, rsBatch.batchResult, rsBatch.decidedAt),
    )
    const rsTarget = Result.getOrThrow(decideJevEntry(rsEvidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(rsTarget.selectedSymbols).toContain('AMD')

    const driftOut = new Set(['AVGO', 'COHR', 'INTC', 'MRVL', 'MU', 'NVDA'])
    const rsEvicted = rsFixture.makePricingAndBasis(rsTarget.selectedSymbols, rsTarget.decidedAt, {
      quoteFor: (symbol, base) =>
        driftOut.has(symbol) ? { bidPrice: base.bidPrice + 0.5, askPrice: base.askPrice + 0.5 } : undefined,
    })
    expectNoEligible(
      compileJevEntry(rsTarget, rsFixture.snapshot, rsEvicted.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: rsEvicted.basisSnapshot,
      }),
      'no longer belongs to the priced observed p2 basket',
    )

    // 2. ETF overtake check: pick QQQ (BROAD_INDEX) when IWM is wide, then tighten IWM at submit so IWM overtakes QQQ.
    const etfFixture = makeBasisTestFixture({
      symbolCloseOverrides: {
        QQQ: { startClose: 100.0, endClose: 100.3 },
        IWM: { startClose: 100.0, endClose: 100.4 },
      },
      symbolQuoteOverrides: {
        IWM: { bidPrice: 100.33, askPrice: 100.47, bidSize: 5_000, askSize: 5_000 }, // 14bp -> net 12bp < QQQ 26bp
      },
    })
    const etfBatch = await buildBatchResultForFixture(etfFixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'QQQ' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const etfEvidence = Result.getOrThrow(
      prepareJevDecisionEvidence(etfBatch.prepared, etfBatch.batchResult, etfBatch.decidedAt),
    )
    const etfTarget = Result.getOrThrow(decideJevEntry(etfEvidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(etfTarget.selectedSymbols).toEqual(['QQQ'])
    const evictedEtf = etfFixture.makePricingAndBasis(etfTarget.selectedSymbols, etfTarget.decidedAt, {
      quoteFor: (symbol) =>
        symbol === 'IWM' ? { bidPrice: 100.39, askPrice: 100.41, bidSize: 5_000, askSize: 5_000 } : undefined,
    })
    expectNoEligible(
      compileJevEntry(etfTarget, etfFixture.snapshot, evictedEtf.pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: evictedEtf.basisSnapshot,
      }),
      'no longer belongs to the priced observed p2 basket',
    )
  })

  test('admits weaker rank within coreLegs (Core #1 -> Core #2) without rejecting in-basket legs', async () => {
    const fixture = makeBasisTestFixture({
      symbolCloseOverrides: {
        AMD: { startClose: 100.0, endClose: 100.36 },
        AAPL: { startClose: 100.0, endClose: 100.4 },
      },
      symbolQuoteOverrides: {
        AAPL: { bidPrice: 100.33, askPrice: 100.47, bidSize: 5_000, askSize: 5_000 }, // wide at obs: net 12bp < AMD 32bp
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AMD'])

    // At submit AAPL tightens to 2bp and becomes Core #1, while AMD stays Core #2 inside coreLegs!
    const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt, {
      quoteFor: (symbol) =>
        symbol === 'AAPL' ? { bidPrice: 100.39, askPrice: 100.41, bidSize: 5_000, askSize: 5_000 } : undefined,
    })
    const compiled = compileJevEntry(target, fixture.snapshot, pricing, {
      featureFlags: OBSERVED_ON_FLAGS,
      basisSnapshot,
    })
    expect(Result.isSuccess(compiled)).toBe(true)
  })

  test('preserves held pin even when pinned leg quote degrades and cold-replays surviving leg 2', async () => {
    const fixture = makeScaleFixture({
      minute: 62,
      shortAllowed: false,
      initialHalfSpreadUsd: 0.01,
      heldPositions: [
        {
          symbol: 'AAPL',
          quantityAtoms: (10n * quantityScale).toString(),
          marketPriceMicros: '100200000',
          stopPriceMicros: '98700000',
          stopLimitPriceMicros: '98200000',
          profitLimitPriceMicros: '104000000',
        },
      ],
      xenonFilledSymbols: ['AAPL'],
      buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (_s, req: V59XenonJevRequest) => makeV59Response(req, HIGH_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AMD'])

    // Held AAPL quote degrades catastrophically (wide spread, thin depth) -> pin is NEVER dropped; AMD still dispatches!
    const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
    const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt, {
      quoteFor: (symbol) => (symbol === 'AAPL' ? { bidPrice: 99.0, askPrice: 101.0, bidSize: 1, askSize: 1 } : {}),
    })
    const compiled = Result.getOrThrow(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
    )
    const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
    expect(doc.dispatchable).toBe(true)
    expect(
      Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(JSON.parse(JSON.stringify(doc)), fixture.protocol)),
    ).toBe(true)

    // If AMD's submit quote degrades while AAPL is held, leg 2 (AMD) is rejected without dropping held pin.
    const degradedQuery = Result.getOrThrow(
      jevPricingQuery(
        fixture.draft,
        fixture.protocol,
        fixture.calendar,
        target.decidedAt,
        target.selectedSymbols,
        IntradaySnapshotPurpose.EntryPricing,
      ),
    )
    const degradedEndMs = Date.parse(degradedQuery.rangeEndAt)
    const degradedEventAt = new Date(degradedEndMs).toISOString()
    const degradedAmdPricing = streamingFixtureFromRaw(
      {
        bars: [],
        quotes: [
          {
            ...fixture.snapshot.latestQuotes.AMD!,
            eventAt: degradedEventAt,
            ingestedAt: degradedEventAt,
            bidPrice: 100.16,
            askPrice: 100.24,
            bidSize: 5_000,
            askSize: 5_000,
          },
        ],
        trades: [
          {
            ...fixture.snapshot.trades.find((entry) => entry.symbol === 'AMD')!,
            sourceOffset: '1',
            eventAt: new Date(degradedEndMs - 2_000).toISOString(),
            ingestedAt: new Date(degradedEndMs - 2_000).toISOString(),
            price: 100.2,
          },
          {
            ...fixture.snapshot.trades.find((entry) => entry.symbol === 'AMD')!,
            sourceOffset: '2',
            eventAt: new Date(degradedEndMs + 100).toISOString(),
            ingestedAt: new Date(degradedEndMs + 100).toISOString(),
            price: 100.2,
          },
        ],
      },
      degradedQuery,
    ).snapshot
    const degradedAmdBasis = fixture.makeBasisSnapshot(target.decidedAt, {
      quoteFor: (symbol) =>
        symbol === 'AMD' ? { bidPrice: 100.16, askPrice: 100.24, bidSize: 5_000, askSize: 5_000 } : {},
    })
    expectNoEligible(
      compileJevEntry(target, fixture.snapshot, degradedAmdPricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: degradedAmdBasis,
      }),
    )
  })

  test('fails closed on missing, incomplete, mutated, or mismatched pricing/basis snapshots with zero fallback', async () => {
    const fixture = makeBasisTestFixture({
      symbolCloseOverrides: { AMD: { startClose: 100.0, endClose: 100.38 } },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    const sym = target.selectedSymbols[0]!
    const { pricing, basisSnapshot } = fixture.makePricingAndBasis(target.selectedSymbols, target.decidedAt)

    // 1. Missing basisSnapshot on narrow EntryPricing -> MISSING_BASIS_SNAPSHOT
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS }),
      'requires a full-universe submit basis snapshot',
    )

    // 2. Wrong purpose (EntryPricing passed as basisSnapshot) -> INCOMPLETE_BASIS_SNAPSHOT
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot: pricing }),
      'unsupported purpose',
    )

    // 3. Basis snapshot missing a candidate symbol -> INCOMPLETE_BASIS_SNAPSHOT
    const incompleteBasis = {
      ...basisSnapshot,
      manifest: {
        ...basisSnapshot.manifest,
        symbols: basisSnapshot.manifest.symbols.filter((s) => s !== 'COHR'),
      },
    } as StrategyMarketSnapshot
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: incompleteBasis,
      }),
      'omits candidate cohr',
    )

    // 4. Mutated latestQuotes diverging from quotes on pricingSnapshot -> MUTATED_SNAPSHOT
    const mutatedPricing = {
      ...pricing,
      latestQuotes: {
        ...pricing.latestQuotes,
        [sym]: { ...pricing.latestQuotes[sym]!, askPrice: pricing.latestQuotes[sym]!.askPrice + 0.01 },
      },
    } as StrategyMarketSnapshot
    expectContractError(
      compileJevEntry(target, fixture.snapshot, mutatedPricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      'diverges from recorded quotes',
    )

    // 5. Mutated latestQuotes diverging from quotes on basisSnapshot -> MUTATED_SNAPSHOT
    const mutatedBasis = {
      ...basisSnapshot,
      latestQuotes: {
        ...basisSnapshot.latestQuotes,
        NVDA: { ...basisSnapshot.latestQuotes.NVDA!, askPrice: basisSnapshot.latestQuotes.NVDA!.askPrice + 0.01 },
      },
    } as StrategyMarketSnapshot
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: mutatedBasis,
      }),
      'diverges from recorded quotes',
    )

    // 6. Pricing-vs-basis cut skew -> MISMATCHED_PRICING_BASIS
    const skewedCutBasis = {
      ...basisSnapshot,
      manifest: {
        ...basisSnapshot.manifest,
        observedAt: new Date(Date.parse(basisSnapshot.manifest.observedAt) + 1).toISOString(),
      },
    } as StrategyMarketSnapshot
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: skewedCutBasis,
      }),
      'cut differs',
    )

    // 7. Pricing-vs-basis quote mismatch (different sourceOffset) -> MISMATCHED_PRICING_BASIS
    const skewedQuoteBasis = fixture.makeBasis(target.decidedAt, {
      quoteFor: (symbol, base) => (symbol === sym ? { sourceOffset: `${BigInt(base.sourceOffset) + 99n}` } : undefined),
    })
    expectContractError(
      compileJevEntry(target, fixture.snapshot, pricing, {
        featureFlags: OBSERVED_ON_FLAGS,
        basisSnapshot: skewedQuoteBasis,
      }),
      'pricing quote differs',
    )
  })

  test('admits valid selected leg when unrelated peer is excluded in EntryBasis', async () => {
    const fixture = makeBasisTestFixture({
      symbolCloseOverrides: { AMD: { startClose: 100.0, endClose: 100.38 } },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toEqual(['AMD'])

    const pricing = fixture.makePricing(target.selectedSymbols, target.decidedAt)
    const basisSnapshot = fixture.makeBasis(target.decidedAt, { omitSymbols: new Set(['COHR']) })
    expect(basisSnapshot.manifest.candidateExclusions?.some((entry) => entry.symbol === 'COHR')).toBe(true)
    expect(
      Result.isSuccess(
        compileJevEntry(target, fixture.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS, basisSnapshot }),
      ),
    ).toBe(true)
  })

  test('exact cost/spread precision admits exact 10.0bp net boundaries and rejects 1 tick worse', () => {
    const makeQuote = (bidPrice: number, askPrice: number) => {
      const midPrice = 0.5 * (bidPrice + askPrice)
      return {
        bidPrice,
        askPrice,
        midPrice,
        spreadBps: ((askPrice - bidPrice) / midPrice) * 1e4,
        bidNotionalUsd: 10_000,
        askNotionalUsd: 10_000,
      }
    }
    // Exact 2.000000bp spread centered at endClose=100.14 (drift 0bp): 14 - 4 = 10.0bp net.
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100.0,
        endClose: 100.14,
        quote: makeQuote(100.129986, 100.150014),
        atrBps: 180,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 100.0,
        endClose: 100.1399,
        quote: makeQuote(100.129986, 100.150014),
        atrBps: 180,
      }).admitted,
    ).toBe(false)

    // Exact 25.000000bp spread centered at endClose=24.144 (drift 0bp): 60 - 50 = 10.0bp net.
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 24.0,
        endClose: 24.144,
        quote: makeQuote(24.11382, 24.17418),
        atrBps: 180,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 24.0,
        endClose: 24.1439,
        quote: makeQuote(24.11382, 24.17418),
        atrBps: 180,
      }).admitted,
    ).toBe(false)

    // Exact 25.000000bp spread cap on cent-aligned quote 23.97/24.03 with zero drift.
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 23.8,
        endClose: 24.0,
        quote: makeQuote(23.97, 24.03),
        atrBps: 180,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateObservedP2LegEconomics({
        symbol: 'AMD',
        side: 'LONG',
        startClose: 23.8,
        endClose: 24.0,
        quote: makeQuote(23.9699, 24.0301),
        atrBps: 180,
      }).admitted,
    ).toBe(false)
  })

  test('end-to-end live streaming loader (compactStreamingProjection + constructStreamingSnapshot): healthy admit, post-cut isolation, and overturn reject', async () => {
    const fixture = makeBasisTestFixture({
      symbolCloseOverrides: {
        AMD: { startClose: 100.0, endClose: 100.3 },
        MRVL: { startClose: 100.0, endClose: 100.34 },
      },
      symbolQuoteOverrides: {
        MRVL: { bidPrice: 100.29, askPrice: 100.39, bidSize: 5_000, askSize: 5_000 },
      },
    })
    const batch = await buildBatchResultForFixture(fixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toContain('AMD')

    const observedAtMs = Date.parse(target.decidedAt)
    const basisQuery = Result.getOrThrow(
      jevObservedP2BasisQuery(fixture.draft, fixture.protocol, fixture.calendar, target.decidedAt),
    )
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe

    // Healthy live cut WITH a post-pricingAt MRVL tightening tick appended to the mutable projection.
    // The post-cut tick MUST NOT leak into the pricingAt snapshot!
    const healthyData = fixture.buildQuotesAndTrades(basisSymbols, basisQuery.rangeEndAt)
    const baseMrvlQuote = healthyData.quotes.find((q) => q.symbol === 'MRVL')!
    const postCutAt = new Date(observedAtMs + 50).toISOString()
    const postCutTick: IntradayQuote = {
      ...baseMrvlQuote,
      sourceOffset: String(BigInt(baseMrvlQuote.sourceOffset) + 10_000n),
      eventAt: postCutAt,
      ingestedAt: postCutAt,
      bidPrice: 100.33,
      askPrice: 100.35,
      bidSize: 5_000,
      askSize: 5_000,
    }
    const healthyCut = buildStreamingCut(basisQuery, healthyData.quotes, healthyData.trades, observedAtMs, [
      { availableAtMs: observedAtMs + 50, quote: postCutTick },
    ])
    const seenPurposes: (IntradaySnapshotPurpose | undefined)[] = []
    const seenObservedAt: string[] = []
    const okResult = await runObserveCompile(fixture, target, (query) =>
      Effect.sync(() => {
        seenPurposes.push(query.purpose)
        seenObservedAt.push(query.observedAt)
        const compact = Result.getOrThrow(compactStreamingProjection(healthyCut, query))
        return Result.getOrThrow(constructStreamingSnapshot({ ...healthyCut, projection: compact }, query))
      }),
    )
    expect(seenPurposes).toEqual([IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.EntryBasis])
    expect(seenObservedAt[0]).toBe(seenObservedAt[1])
    expect(
      Result.isSuccess(okResult),
      Result.isFailure(okResult)
        ? JSON.stringify(okResult.failure, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
        : 'ok',
    ).toBe(true)
    if (Result.isSuccess(okResult)) {
      const wire = JSON.parse(JSON.stringify(okResult.success))
      expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, fixture.protocol))).toBe(true)
    }

    // Overturned live cut: MRVL tightens at pricingAt -> real loader exposes peer quote and rejects AMD!
    const overturnedData = fixture.buildQuotesAndTrades(basisSymbols, basisQuery.rangeEndAt, {
      quoteFor: (symbol) =>
        symbol === 'MRVL' ? { bidPrice: 100.33, askPrice: 100.35, bidSize: 5_000, askSize: 5_000 } : undefined,
    })
    const overturnedCut = buildStreamingCut(basisQuery, overturnedData.quotes, overturnedData.trades, observedAtMs)
    const badResult = await runObserveCompile(fixture, target, (query) =>
      Effect.sync(() => {
        const compact = Result.getOrThrow(compactStreamingProjection(overturnedCut, query))
        return Result.getOrThrow(constructStreamingSnapshot({ ...overturnedCut, projection: compact }, query))
      }),
    )
    expect(Result.isFailure(badResult)).toBe(true)
    if (Result.isFailure(badResult)) {
      expect(badResult.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
  })

  test('end-to-end historical simulation loader (constructSimulatedSnapshot): healthy admit and overturn reject', async () => {
    const runId = 'd'.repeat(64)
    const fixture = makeBasisTestFixture({
      accountIdOverride: `replay-${runId}`,
      symbolCloseOverrides: {
        AMD: { startClose: 100.0, endClose: 100.3 },
        MRVL: { startClose: 100.0, endClose: 100.34 },
      },
      symbolQuoteOverrides: {
        MRVL: { bidPrice: 100.29, askPrice: 100.39, bidSize: 5_000, askSize: 5_000 },
      },
    })
    // Build a real bayn.simulated-market-snapshot.v2 decision snapshot from the same bars/quotes/trades/features.
    const obsQuery = nativeJevMarketInputs(JevPurpose.Entry, fixture.observedAt, fixture.protocol).query
    const obsUniverse = {
      universeId: obsQuery.universeId,
      universeSymbolHash: obsQuery.universeSymbolHash,
      symbols: obsQuery.universe,
      topics: { ...obsQuery.sourceTopics, features: intradayMomentumFeatureTopic },
    }
    const obsMs = Date.parse(fixture.observedAt)
    const obsRawArrivals = historicalRawArrivals(fixture.snapshot, obsMs)
    const obsFeatureArrivals = fixture.snapshot.manifest.streaming.features.map((receipt) => ({
      availableAtMs: obsMs,
      record: {
        topic: receipt.topic,
        partition: receipt.partition,
        offset: receipt.offset,
        value: JSON.stringify(receipt.value),
      },
    }))
    const obsEvents = [...obsRawArrivals, ...obsFeatureArrivals].toSorted(
      (a, b) =>
        compareCodePoint(a.record.topic, b.record.topic) ||
        a.record.partition - b.record.partition ||
        Number(BigInt(a.record.offset) - BigInt(b.record.offset)),
    )
    const obsSource = {
      runId,
      sourceManifestHash: Result.getOrThrow(canonicalHashV1Result({ obsUniverse, obsEvents })),
      deliveryModel: {
        schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
        description: 'Simulated observation arrivals',
        tieBreak: 'availability-topic-partition-offset' as const,
      },
      marketSources: [obsUniverse] as const,
    }
    let obsCursor: HistoricalMarketCursor = Result.getOrThrow(
      createHistoricalMarketCursor(obsSource.runId, obsSource.marketSources, undefined, obsSource),
    )
    for (const arrival of obsEvents) {
      obsCursor = Result.getOrThrow(advanceHistoricalMarketCursor(obsCursor, arrival))
    }
    const simDecisionSnapshot = Result.getOrThrow(constructSimulatedSnapshot(obsCursor, obsSource, obsQuery))
    expect(simDecisionSnapshot.manifest.schemaVersion).toBe('bayn.simulated-market-snapshot.v2')

    const simObservation = Result.getOrThrow(
      makeJevObservation({
        cycleId: fixture.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: fixture.portfolio,
        protocol: fixture.protocol,
        snapshot: simDecisionSnapshot,
        xenonHistory: fixture.observation.payload.xenonHistory!,
        equityShortEligibility: fixture.observation.payload.equityShortEligibility!,
      }),
    )
    const simFixture = {
      ...fixture,
      snapshot: simDecisionSnapshot,
      observation: simObservation,
      owned: Result.getOrThrow(ownJevObservation(simObservation.payload)),
    }

    const batch = await buildBatchResultForFixture(simFixture, OBSERVED_ON_FLAGS, {
      responseFor: (s, req: V59XenonJevRequest) => makeV59Response(req, s === 'AMD' ? HIGH_QUALITY : BASE_QUALITY),
    })
    const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(target.selectedSymbols).toContain('AMD')

    const observedAtMs = Date.parse(target.decidedAt)
    const basisQuery = Result.getOrThrow(
      jevObservedP2BasisQuery(fixture.draft, fixture.protocol, fixture.calendar, target.decidedAt),
    )
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe

    // Healthy simulated cut -> dispatches and cold-replays
    const healthyData = fixture.buildQuotesAndTrades(basisSymbols, basisQuery.rangeEndAt)
    const healthySim = buildSimulatedCursorAndSource(
      basisQuery,
      healthyData.quotes,
      healthyData.trades,
      observedAtMs,
      obsSource,
    )
    const okResult = await runObserveCompile(simFixture, target, (query) =>
      Effect.sync(() => Result.getOrThrow(constructSimulatedSnapshot(healthySim.cursor, healthySim.source, query))),
    )
    expect(
      Result.isSuccess(okResult),
      Result.isFailure(okResult)
        ? JSON.stringify(okResult.failure, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
        : 'ok',
    ).toBe(true)
    if (Result.isSuccess(okResult)) {
      const wire = JSON.parse(JSON.stringify(okResult.success))
      expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, fixture.protocol))).toBe(true)
    }

    // Overturned simulated cut -> MRVL tightens at pricingAt and rejects AMD
    const overturnedData = fixture.buildQuotesAndTrades(basisSymbols, basisQuery.rangeEndAt, {
      quoteFor: (symbol) =>
        symbol === 'MRVL' ? { bidPrice: 100.33, askPrice: 100.35, bidSize: 5_000, askSize: 5_000 } : undefined,
    })
    const overturnedSim = buildSimulatedCursorAndSource(
      basisQuery,
      overturnedData.quotes,
      overturnedData.trades,
      observedAtMs,
      obsSource,
    )
    const badResult = await runObserveCompile(simFixture, target, (query) =>
      Effect.sync(() =>
        Result.getOrThrow(constructSimulatedSnapshot(overturnedSim.cursor, overturnedSim.source, query)),
      ),
    )
    expect(Result.isFailure(badResult)).toBe(true)
    if (Result.isFailure(badResult)) {
      expect(badResult.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
  })
})
