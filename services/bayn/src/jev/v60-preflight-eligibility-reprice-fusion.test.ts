import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { NodeServices } from '@effect/platform-node'

import {
  AccountStatus as BrokerAccountStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  BrokerRead,
  MarketCalendarObservationSchema,
  type BrokerReadShape,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { normalizeAccountConfigurationResult, normalizeAssetResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import type { FeatureFlagsRuntimeConfig } from '../config/model'
import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { makeInitialCycle } from '../cycle/store/decisions'
import { DecisionConstruction } from '../decision-construction'
import { Authority, KillState, OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from '../feature-flags'
import type { FliptFetch } from '../feature-flags/client'
import { BaynFeatureFlagsLive } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from '../observe-composition/decision-builder/entry-observation'
import { buildCompiledCycleDecision } from '../observe-composition/decision-builder/planning'
import { observeNativeEntry } from '../observe-composition/entry-observation'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { legacyAuthorityStateSchemaVersion } from '../execution/legacy-wire'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import {
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
} from '../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchPlan,
  type JevBatchResult,
} from './batch'
import {
  JevBatchStore,
  retainJevBatchPreparation,
  retainedJevBatchPreparation,
  type JevBatchEvidence,
} from './batch-evaluation'
import { JevClient, JevClientLive } from './client'
import { entryInferenceFixtureLayer, entryProviderFixture } from './entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { JevInferenceWorkStore } from './inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { evaluateJevObservationFromSnapshot, jevPricingQuery, loadNativeEntryObservation } from './runtime'
import { prepareJevTradingSignalBatch, type PreparedJevBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest } from './v59-xenon-jev-questions'
import { xenonTestSession, type RawFixtureQuote } from './xenon-observed.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'
const OBSERVED_ON_FLAGS: BaynFeatureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
const MEGACAP_SYMBOLS = ['AAPL', 'AMZN', 'GOOGL', 'META', 'MSFT', 'NFLX', 'TSLA'] as const

const fliptConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: true,
  url: 'http://flipt.test:8013',
  timeoutMs: 250,
  namespaceKey: 'default',
  entityId: 'bayn',
  cacheTtlMs: 0,
})

const makeFlagsLayer = (flags: Partial<Pick<BaynFeatureFlags, 'xenonTripleRisk' | 'xenonObservedRanking'>>) => {
  const transport: FliptFetch = async (_input, init) => {
    const body = JSON.parse(String(init.body)) as { readonly flagKey: string }
    const enabled =
      body.flagKey === BAYN_XENON_TRIPLE_RISK_FLAG_KEY
        ? flags.xenonTripleRisk === true
        : body.flagKey === BAYN_XENON_OBSERVED_RANKING_FLAG_KEY
          ? flags.xenonObservedRanking === true
          : false
    return new Response(
      JSON.stringify({
        enabled,
        flagKey: body.flagKey,
        reason: 'DEFAULT_EVALUATION_REASON',
        requestId: 'flag-req',
        timestamp: '2026-12-29T14:32:01.000Z',
        segmentKeys: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return BaynFeatureFlagsLive(fliptConfig, transport)
}

const makeP2Fixture = () => {
  const minute = 180
  const baseRequest = streamingFixtureRequest()
  const calendar = baseRequest.calendar
  const sessionDate = baseRequest.sessionDate
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const observedAtMs = Date.parse(observedAt)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId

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
    positions: [],
    positionsObservedAt: observedAt,
    orders: basePortfolio.brokerState.orders.map((order) => ({ ...order, accountId })),
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState,
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const buildSnapshot = (at: string, wideSymbols?: ReadonlySet<string>) => {
    const rawBars = raw.bars.map((bar) => {
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      const close = barMinute <= minute - 30 ? 100.4 : 100.0
      return {
        ...bar,
        open: close,
        close,
        high: close + 0.05,
        low: close - 0.05,
        vwap: close,
        volume: 50_000,
      }
    })
    const rawQuotes = raw.quotes.map((quote) => {
      const wide = wideSymbols?.has(quote.symbol) === true
      return {
        ...quote,
        eventAt: at,
        ingestedAt: at,
        bidPrice: wide ? 95.0 : 99.99,
        askPrice: wide ? 105.0 : 100.01,
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const rawTrades = raw.trades.map((trade) => ({
      ...trade,
      eventAt: at,
      ingestedAt: at,
      price: 100.0,
    }))
    return streamingFixtureFromRaw(
      { ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades },
      { ...query, observedAt: at },
    ).snapshot
  }

  const snapshot = buildSnapshot(observedAt)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, false)
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'b'.repeat(64))
  const cycle = { ...makeInitialCycle(draft, observedAt), state: CycleState.Active }
  const strategy = makeJevStrategyRuntime(protocol, provenance)

  const makePricingSnapshot = (
    symbols: readonly string[],
    pricingAt: string,
    quoteOverride?: {
      readonly bidPrice: number
      readonly askPrice: number
      readonly bidSize: number
      readonly askSize: number
    },
  ) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const eventAt = new Date(endMs).toISOString()
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: quoteOverride?.bidPrice ?? 99.99,
        askPrice: quoteOverride?.askPrice ?? 100.01,
        bidSize: quoteOverride?.bidSize ?? 5_000,
        askSize: quoteOverride?.askSize ?? 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const print = (offset: number, relativeMs: number) => {
        const at = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt: at, ingestedAt: at, price: 100.0 }
      }
      return [print(1, -2_000), print(2, 100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeReconciliation = (at: string): ReconciliationPassResult => {
    const updatedBase = {
      ...brokerState,
      account: { ...brokerState.account, observedAt: at },
      positionsObservedAt: at,
      ordersObservedAt: at,
    }
    const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBase))
    const updatedBrokerState = {
      ...updatedBase,
      reconciliation: {
        ...updatedBase.reconciliation,
        expectedHash: updatedHash,
        observedHash: updatedHash,
        reconciledAt: at,
      },
    }
    return {
      brokerState: updatedBrokerState,
      report: {
        reconciliation: updatedBrokerState.reconciliation,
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
        tradingDate: sessionDate,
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
        dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      },
    }
  }

  return {
    calendar: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(calendar),
    sessionDate,
    openMs,
    observedAt,
    observedAtMs,
    accountId,
    protocol,
    query,
    snapshot,
    buildSnapshot,
    portfolio,
    xenonHistory: baseSession.xenonHistory,
    equityShortEligibility: baseSession.equityShortEligibility,
    draft,
    cycle,
    strategy,
    makePricingSnapshot,
    makeReconciliation,
  }
}

const makeDynamicBrokerRead = (
  fixture: ReturnType<typeof makeP2Fixture>,
  state: { borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' },
  onRead?: (op: string, symbol?: string, at?: string) => void,
): BrokerReadShape => {
  const evidence = (value: unknown, at: string): ReadEvidence => ({
    requestId: 'fusion-fixture',
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
    observedAt: at,
  })
  const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString())
  const unused = Effect.die('unused broker read')
  return {
    account: nowIso.pipe(
      Effect.map((at) => {
        onRead?.('account', undefined, at)
        const value = {
          id: fixture.accountId,
          status: BrokerAccountStatus.Active,
          currency: 'USD' as const,
          cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          cashReportingQuantumMicros: '1' as const,
          equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          lastEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          cryptoStatus: null,
          cryptoFeeTier: null,
          nonMarginableBuyingPowerMicros: null,
          buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          shortingEnabled: true,
          observedAt: at,
        }
        return { value, evidence: evidence(value, at) }
      }),
    ),
    accountConfiguration: nowIso.pipe(
      Effect.map((at) => {
        onRead?.('accountConfiguration', undefined, at)
        const value = Result.getOrThrow(
          normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: false }, at),
        )
        return { value, evidence: evidence(value, at) }
      }),
    ),
    assetBySymbol: (symbol) =>
      nowIso.pipe(
        Effect.map((at) => {
          onRead?.('assetBySymbol', symbol, at)
          const value = Result.getOrThrow(
            normalizeAssetResult(
              {
                id: '12345678-1234-4234-8234-123456789abc',
                symbol,
                class: AssetClass.UsEquity,
                exchange: AssetExchange.Nasdaq,
                status: AssetStatus.Active,
                tradable: true,
                fractionable: true,
                marginable: true,
                shortable: true,
                borrow_status: state.borrowStatus,
              },
              symbol,
              at,
            ),
          )
          return { value, evidence: evidence(value, at) }
        }),
      ),
    positions: unused,
    orders: () => unused,
    orderById: () => unused,
    orderByClientId: () => unused,
    feeActivities: () => unused,
    fillActivities: () => unused,
    marketCalendar: () =>
      nowIso.pipe(
        Effect.map((at) => ({
          value: fixture.calendar,
          evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: at },
        })),
      ),
  }
}

const makeOpeningScenario = (options?: {
  readonly minute?: number
  readonly offsetMs?: number
  readonly wideMegacaps?: boolean
  readonly tightenMega?: string
  readonly heldPositions?: readonly { readonly symbol: string; readonly side: 'LONG' | 'SHORT' }[]
  readonly mutateShortEligibility?: (
    base: NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>,
  ) => NonNullable<ReturnType<typeof v59SessionFixture>['equityShortEligibility']>
}) => {
  const minute = options?.minute ?? 1
  const offsetMs = options?.offsetMs ?? 1_000
  const observedAt = xenonTestSession.at(minute + 1, offsetMs)
  const retFor = (symbol: string) => {
    if (symbol === 'META') return 5
    if (portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH') return 20
    return 35
  }
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const held = options?.heldPositions ?? []
  const positions = held.map((pos) => {
    const qty = (pos.side === 'LONG' ? 10n : -10n) * quantityScale
    const price = 100_000_000n
    const mv = (qty * price) / quantityScale
    return {
      schemaVersion: 'bayn.position.v2' as const,
      accountId,
      symbol: pos.symbol,
      quantityAtoms: qty.toString(),
      averageEntryPriceMicros: price.toString(),
      costBasisMicros: mv.toString(),
      marketPriceMicros: price.toString(),
      marketValueMicros: mv.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    }
  })
  const orders = held.map((pos, index) => ({
    schemaVersion: 'bayn.order.v3' as const,
    accountId,
    brokerOrderId: `broker-prot-${index + 1}`,
    clientOrderId: `client-prot-${index + 1}`,
    intentId: (index + 1).toString(16).padStart(64, '0'),
    symbol: pos.symbol,
    side: pos.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    status: OrderStatus.New,
    quantityAtoms: (10n * quantityScale).toString(),
    filledQuantityAtoms: '0',
    limitPriceMicros: '98500000',
    stopPriceMicros: '98500000',
    observedAt,
  }))
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    positions,
    orders,
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      concurrentDisjointPositions: true,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV60Document)
  const draft = nativeJevCycleDraft(protocol, xenonTestSession.calendar, accountId, 'a'.repeat(64))
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const startMs = Date.parse(query.rangeStartAt)
  const closeAt = (symbol: string, t: number): number => {
    const ret = retFor(symbol)
    return t <= 0 ? 100 * (1 + (ret * 0.5) / 10_000) : 100 * (1 + ret / 10_000)
  }
  const bars = raw.bars.map((bar) => {
    const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
    const close = closeAt(bar.symbol, t)
    const openPrice = t === 0 ? 100 : t === 1 ? closeAt(bar.symbol, 0) : close * 0.9999
    return {
      ...bar,
      open: openPrice,
      high: Math.max(openPrice, close) * 1.0005,
      low: Math.min(openPrice, close) * 0.9995,
      close,
      volume: 2_000,
      vwap: close,
    }
  })
  const wideQuote = (close: number, q: RawFixtureQuote, halfSpreadBps: number): RawFixtureQuote => {
    const half = (close * halfSpreadBps) / 10_000
    return { ...q, bidPrice: Number((close - half).toFixed(4)), askPrice: Number((close + half).toFixed(4)) }
  }
  const quotes = raw.quotes.map((quote) => {
    const close = closeAt(quote.symbol, minute)
    const base: RawFixtureQuote = {
      ...quote,
      bidPrice: close - 0.01,
      askPrice: close + 0.01,
      bidSize: 500,
      askSize: 700,
    }
    if (options?.tightenMega === quote.symbol) return wideQuote(close, base, 1.0)
    if (options?.wideMegacaps && portfolioRiskClusterForSymbol(quote.symbol) === 'MEGACAP_TECH') {
      return wideQuote(close, base, 2.5)
    }
    return base
  })
  const trades = raw.trades.map((trade) => ({ ...trade, price: closeAt(trade.symbol, minute) }))
  const built = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    xenonTestSession.openMs,
    true,
    true,
  )
  const equityShortEligibility = options?.mutateShortEligibility
    ? options.mutateShortEligibility(baseSession.equityShortEligibility)
    : baseSession.equityShortEligibility
  return {
    snapshot: built.snapshot,
    protocol,
    query: built.query,
    portfolio,
    draft,
    observedAt,
    xenonHistory: baseSession.xenonHistory,
    equityShortEligibility,
  }
}

const makeOpeningHarness = () => {
  let beginCalls = 0
  let providerCalls = 0
  let committedPlan: JevBatchPlan | undefined
  let committedResult: JevBatchResult | undefined
  const batches = new Map<string, JevBatchEvidence>()
  const run = async (
    scenario: ReturnType<typeof makeOpeningScenario>,
    extra?: {
      readonly sessionClosedRoundTrips?: readonly {
        readonly symbol: string
        readonly side: 'LONG' | 'SHORT'
        readonly netPnlMicros: string
        readonly closedAt: string
      }[]
      readonly sessionIncompleteSymbols?: readonly string[]
      readonly xenonFilledSymbols?: readonly string[]
      readonly xenonWindowFills?: readonly {
        readonly cycleId: string
        readonly symbol: string
        readonly authorityGenerationHash: string
        readonly protectionIntentIds: readonly string[]
      }[]
    },
  ) => {
    const batchStore: JevBatchStore['Service'] = {
      read: (batchId) => Effect.succeed(batches.get(batchId) ?? null),
      pending: () => Effect.succeed([]),
      finish: (batchId) => Effect.succeed(batches.get(batchId)!),
      begin: (batch: PreparedJevBatch) =>
        Effect.sync(() => {
          beginCalls += 1
          const { plan } = batch
          committedPlan = plan
          const requested = plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
          if (requested.length === 0) {
            const result = Result.getOrThrow(
              makeJevBatchResult(plan, {
                schemaVersion: 'bayn.jev-batch-result.v1',
                batchId: plan.batchId,
                completedAt: plan.observedAt,
                candidates: plan.candidates.map((c) => ({
                  symbol: c.symbol,
                  status: JevCandidateResultStatus.Excluded,
                })),
              }),
            )
            committedResult = result
            const saved = { plan, result }
            batches.set(plan.batchId, saved)
            return { ...saved, dispatches: [] }
          }
          const result = Result.getOrThrow(
            makeJevBatchResult(plan, {
              schemaVersion: 'bayn.jev-batch-result.v1',
              batchId: plan.batchId,
              completedAt: plan.observedAt,
              candidates: plan.candidates.map((c) => {
                if (c.status === JevCandidatePlanStatus.Excluded) {
                  return { symbol: c.symbol, status: JevCandidateResultStatus.Excluded }
                }
                providerCalls += 1
                const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(c.request.request))
                const v59Req = built.jevRequest
                const response = makeV59Response(v59Req)
                const handoffMaterial = {
                  schemaVersion: 'bayn.entry-handoff.v6' as const,
                  requestId: c.request.requestId,
                  inputHash: c.request.requestHash,
                  visualRequestHash: built.chartHash,
                  recordedAt: plan.observedAt,
                  disposition: {
                    status: 'READY' as const,
                    jevRequest: v59Req,
                    jevRequestHash: built.jevRequestHash,
                  },
                }
                const handoff = {
                  ...handoffMaterial,
                  handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
                }
                const jev = {
                  status: 'RECEIVED' as const,
                  inference: {
                    requestHash: built.jevRequestHash,
                    responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
                    startedAt: plan.observedAt,
                    completedAt: plan.observedAt,
                    response,
                  },
                }
                const receipt = Result.getOrThrow(
                  makeJevEvaluationReceipt(c.request, {
                    schemaVersion: 'bayn.jev-evaluation-receipt.v3',
                    requestId: c.request.requestId,
                    startedAt: plan.observedAt,
                    completedAt: plan.observedAt,
                    outcome: {
                      status: JevOutcome.Completed,
                      completion: { handoff, completedAt: plan.observedAt, jev },
                    },
                  }),
                )
                return {
                  symbol: c.symbol,
                  status: JevCandidateResultStatus.Resolved,
                  requestId: c.request.requestId,
                  receipt,
                  resolution: Result.getOrThrow(
                    makeJevResolution(c.request, receipt, {
                      schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                      requestId: c.request.requestId,
                      status: JevResolutionStatus.Recorded,
                      receiptHash: receipt.receiptHash,
                    }),
                  ),
                }
              }),
            }),
          )
          committedResult = result
          const saved = { plan, result }
          batches.set(plan.batchId, saved)
          return { ...saved, dispatches: [] }
        }),
      complete: (plan, _obs, result) =>
        Effect.sync(() => {
          committedResult = result
          const saved = { plan, result }
          batches.set(plan.batchId, saved)
          return saved
        }),
    }
    const layers = Layer.mergeAll(
      Logger.layer([]),
      entryInferenceFixtureLayer,
      NodeServices.layer,
      Layer.succeed(CandidateObservationStore, {
        record: () => Effect.die('unexpected write'),
        latestJevWindowEnd: () => Effect.succeed(Option.none()),
        readXenonWindow: () => Effect.succeed(extra?.xenonWindowFills ?? null),
      }),
      Layer.succeed(JevBatchStore, batchStore),
      Layer.succeed(JevClient, entryProviderFixture({ evaluate: () => Effect.die('No raw provider call') })),
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('unused'),
        recordAll: () => Effect.succeed(new Map()),
      }),
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(scenario.observedAt))
        return yield* evaluateJevObservationFromSnapshot(
          {
            cycleId: scenario.draft.identity.cycleId,
            authorityGenerationHash: 'a'.repeat(64),
            protocol: scenario.protocol,
            portfolio: scenario.portfolio,
            xenonHistory: scenario.xenonHistory,
            ...(extra?.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: extra.xenonFilledSymbols }),
          },
          scenario.query.rangeEndAt,
          Effect.succeed(scenario.snapshot),
          JevBatchPlanVersion.V8,
          {
            sessionContext: {
              calendar: scenario.snapshot.manifest.calendar,
              sessionDate: scenario.snapshot.manifest.sessionDate,
            },
            admissionDeadlineAt: Date.parse(scenario.observedAt) + 25_000,
            featureFlags: OBSERVED_ON_FLAGS,
            ...(extra?.sessionClosedRoundTrips === undefined
              ? {}
              : { sessionClosedRoundTrips: extra.sessionClosedRoundTrips }),
            ...(extra?.sessionIncompleteSymbols === undefined
              ? {}
              : { sessionIncompleteSymbols: extra.sessionIncompleteSymbols }),
          },
          (symbols) =>
            Effect.sync(() =>
              Object.fromEntries(
                Object.entries(scenario.equityShortEligibility).filter(([sym]) => symbols.includes(sym)),
              ),
            ),
        )
      }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
    )
    return result
  }
  return {
    run,
    get beginCalls() {
      return beginCalls
    },
    get providerCalls() {
      return providerCalls
    },
    get committedPlan() {
      return committedPlan
    },
    get committedResult() {
      return committedResult
    },
  }
}

describe('V60 preflight, reentry, opening grace, short eligibility, and reprice fusion', () => {
  test('reentry + shortedge (#17858 + #17869): catch-up pass excludes incomplete-history and losing-close peers while admitting lawful recovered peer', async () => {
    const fixture = makeP2Fixture()
    const probeObs = Result.getOrThrow(
      makeJevObservation({
        cycleId: fixture.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: fixture.portfolio,
        protocol: fixture.protocol,
        snapshot: fixture.snapshot,
        xenonHistory: fixture.xenonHistory,
        equityShortEligibility: fixture.equityShortEligibility,
      }),
    )
    const probePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(Result.getOrThrow(ownJevObservation(probeObs.payload)).verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const topShort = probePlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.side === 'SHORT')!.symbol
    const otherShorts = fixture.query.candidateSymbols.filter((sym) => sym !== topShort && sym !== 'QQQ')
    const incompleteSymbol = otherShorts.includes('MSFT') ? 'MSFT' : otherShorts[0]!
    const losingSymbol = otherShorts.find((sym) => sym !== incompleteSymbol && sym !== 'NVDA')!
    const lawfulRecovered = otherShorts.find((sym) => sym !== incompleteSymbol && sym !== losingSymbol)!

    // Only topShort is tight in initialSnapshot; reloadedSnapshot tightens the whole universe.
    const wideInInitial = new Set(fixture.query.candidateSymbols.filter((sym) => sym !== topShort))
    const initialSnapshot = fixture.buildSnapshot(fixture.observedAt, wideInInitial)
    const reloadedSnapshot = fixture.buildSnapshot(fixture.observedAt, new Set())

    const signalOptions = {
      featureFlags: OBSERVED_ON_FLAGS,
      sessionIncompleteSymbols: [incompleteSymbol],
      sessionClosedRoundTrips: [
        {
          symbol: losingSymbol,
          side: 'SHORT' as const,
          netPnlMicros: '-500000',
          closedAt: new Date(fixture.openMs + 90 * 60_000).toISOString(),
        },
      ],
    }

    let snapshotCall = 0
    const fetchedSymbols: string[][] = []
    const loaded = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.xenonHistory,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.sync(() => {
          snapshotCall += 1
          return snapshotCall === 1 ? initialSnapshot : reloadedSnapshot
        }),
        (symbols) => {
          fetchedSymbols.push([...symbols])
          return Effect.succeed(fixture.equityShortEligibility)
        },
        undefined,
        signalOptions,
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )

    // Pass 1 saw only topShort; catch-up pass 2 recovered lawful peers without ever admitting
    // the incomplete-history symbol or the prior-loss symbol into the short eligibility lookup.
    expect(fetchedSymbols.length).toBe(2)
    expect(fetchedSymbols[0]).toContain(topShort)
    expect(fetchedSymbols[0]).not.toContain(incompleteSymbol)
    expect(fetchedSymbols[0]).not.toContain(losingSymbol)
    expect(fetchedSymbols[1]).toContain(lawfulRecovered)
    expect(fetchedSymbols[1]).not.toContain(incompleteSymbol)
    expect(fetchedSymbols[1]).not.toContain(losingSymbol)

    const expiresAt = new Date(fixture.observedAtMs + fixture.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(loaded.source, expiresAt, JevBatchPlanVersion.V8, signalOptions),
    )
    const requested = batch.plan.candidates
      .filter((c) => c.status === JevCandidatePlanStatus.Requested)
      .map((c) => c.symbol)
    expect(requested.length).toBeGreaterThan(0)
    expect(requested).not.toContain(incompleteSymbol)
    expect(requested).not.toContain(losingSymbol)
    expect(batch.plan.sessionReentry?.sessionIncompleteSymbols).toEqual([incompleteSymbol])
  })

  test('reentry + openfresh + shortedge + openpair-pinfix (#17858 + #17877 + #17869 + #17892): opening grace, partial eligibility, and real pinned F1 basket', async () => {
    // 2A: All megacaps with incomplete reentry history -> never infer allowed short, commit timely no-trade.
    const hIncomplete = makeOpeningHarness()
    const rIncomplete = await hIncomplete.run(makeOpeningScenario({ minute: 1, wideMegacaps: true }), {
      sessionIncompleteSymbols: [...MEGACAP_SYMBOLS].sort(),
    })
    expect(rIncomplete._tag).toBe('Success')
    expect(hIncomplete.beginCalls).toBe(1)
    expect(hIncomplete.providerCalls).toBe(0)
    expect(hIncomplete.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )

    // 2B: Transient partial omission (MSFT omitted, others broker-denied) waits uncommitted fail-closed;
    // confirmed all-denied commits timely zero-candidate abstention.
    const hPartial = makeOpeningHarness()
    const rPartial = await hPartial.run(
      makeOpeningScenario({
        minute: 1,
        mutateShortEligibility: (base) =>
          Object.fromEntries(
            Object.entries(base)
              .filter(([sym]) => sym !== 'MSFT')
              .map(([sym, rec]) =>
                portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
                  ? [sym, { ...rec, shortable: false, easyToBorrow: false }]
                  : [sym, rec],
              ),
          ),
      }),
    )
    expect(rPartial._tag).toBe('Failure')
    if (rPartial._tag === 'Failure') {
      expect(rPartial.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPartial.beginCalls).toBe(0)
    expect(hPartial.providerCalls).toBe(0)

    const hAllDenied = makeOpeningHarness()
    const rAllDenied = await hAllDenied.run(
      makeOpeningScenario({
        minute: 1,
        mutateShortEligibility: (base) =>
          Object.fromEntries(
            Object.entries(base).map(([sym, rec]) =>
              portfolioRiskClusterForSymbol(sym) === 'MEGACAP_TECH'
                ? [sym, { ...rec, shortable: false, easyToBorrow: false }]
                : [sym, rec],
            ),
          ),
      }),
    )
    expect(rAllDenied._tag).toBe('Success')
    expect(hAllDenied.beginCalls).toBe(1)
    expect(hAllDenied.providerCalls).toBe(0)
    expect(hAllDenied.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )

    // 2C: Real pinned F1 directional fill (NVDA LONG held/filled) on grace minute 2.
    const windowFills = [
      {
        cycleId: 'other-cycle-id',
        symbol: 'NVDA',
        authorityGenerationHash: 'a'.repeat(64),
        protectionIntentIds: ['1'.padStart(64, '0')],
      },
    ]
    const hPinWide = makeOpeningHarness()
    const rPinWide = await hPinWide.run(
      makeOpeningScenario({ minute: 2, wideMegacaps: true, heldPositions: [{ symbol: 'NVDA', side: 'LONG' }] }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinWide._tag).toBe('Failure')
    if (rPinWide._tag === 'Failure') {
      expect(rPinWide.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPinWide.beginCalls).toBe(0)
    expect(hPinWide.providerCalls).toBe(0)

    // Tight MSFT with missing eligibility fails closed and waits uncommitted.
    const hPinMissingBorrow = makeOpeningHarness()
    const rPinMissingBorrow = await hPinMissingBorrow.run(
      makeOpeningScenario({
        minute: 2,
        wideMegacaps: true,
        tightenMega: 'MSFT',
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
        mutateShortEligibility: (base) => {
          const copy = { ...base }
          delete copy['MSFT']
          return copy
        },
      }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinMissingBorrow._tag).toBe('Failure')
    if (rPinMissingBorrow._tag === 'Failure') {
      expect(rPinMissingBorrow.failure).toMatchObject({
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    }
    expect(hPinMissingBorrow.beginCalls).toBe(0)
    expect(hPinMissingBorrow.providerCalls).toBe(0)

    // Tight MSFT with confirmed borrow & clean reentry completes the real pinned basket.
    const hPinOk = makeOpeningHarness()
    const rPinOk = await hPinOk.run(
      makeOpeningScenario({
        minute: 2,
        wideMegacaps: true,
        tightenMega: 'MSFT',
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
      }),
      { xenonFilledSymbols: ['NVDA'], xenonWindowFills: windowFills },
    )
    expect(rPinOk._tag).toBe('Success')
    expect(hPinOk.beginCalls).toBe(1)
    expect(
      hPinOk
        .committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
        .map((c) => c.symbol),
    ).toEqual(['MSFT'])

    // All megacaps blocked by incomplete reentry history commits timely no-trade without orphan directional legs.
    const hPinBlocked = makeOpeningHarness()
    const rPinBlocked = await hPinBlocked.run(
      makeOpeningScenario({
        minute: 2,
        wideMegacaps: true,
        tightenMega: 'MSFT',
        heldPositions: [{ symbol: 'NVDA', side: 'LONG' }],
      }),
      {
        xenonFilledSymbols: ['NVDA'],
        xenonWindowFills: windowFills,
        sessionIncompleteSymbols: [...MEGACAP_SYMBOLS].sort(),
      },
    )
    expect(rPinBlocked._tag).toBe('Success')
    expect(hPinBlocked.beginCalls).toBe(1)
    expect(hPinBlocked.providerCalls).toBe(0)
    expect(hPinBlocked.committedPlan!.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)).toEqual(
      [],
    )
  })

  test('shortedge + reprice (#17869 + #17888): submit economics rejects deteriorated quotes before uncached borrow check, then confirms live borrow and cold replays when healthy', async () => {
    const runPipeline = async (options: {
      readonly pricingQuote?: {
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
      }
      readonly revokeBorrowBeforeConfirm?: boolean
    }) => {
      const fixture = makeP2Fixture()
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: { borrowStatus: 'easy_to_borrow' | 'hard_to_borrow' } = {
        borrowStatus: 'easy_to_borrow',
      }
      const storedBatches = new Map<string, JevBatchEvidence>()
      let pricingEntered = false
      const postPricingAssetReads: string[] = []
      const brokerRead = makeDynamicBrokerRead(fixture, brokerState, (op, symbol) => {
        if (pricingEntered && op === 'assetBySymbol' && symbol !== undefined) {
          postPricingAssetReads.push(symbol)
        }
      })
      const jevHttpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array body')
          const raw =
            request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
          const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as V59XenonJevRequest
          yield* TestClock.adjust('10 millis')
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }),
          )
        }),
      )
      const layers = Layer.mergeAll(
        Logger.layer([]),
        entryInferenceFixtureLayer,
        makeFlagsLayer({ xenonObservedRanking: true, xenonTripleRisk: false }),
        Layer.succeed(BrokerRead, brokerRead),
        Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(fixture.xenonHistory) }),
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
          read: (batchId) => Effect.succeed(storedBatches.get(batchId) ?? null),
          pending: () => Effect.succeed([]),
          begin: (batch) =>
            Effect.gen(function* () {
              const claimedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
              const dispatches = batch.plan.candidates
                .filter((candidate) => candidate.status === 'REQUESTED')
                .map((candidate) => Result.getOrThrow(makeJevDispatch({ request: candidate.request, claimedAt })))
              const evidence = retainJevBatchPreparation({ plan: batch.plan, result: null }, batch)
              storedBatches.set(batch.plan.batchId, evidence)
              return { ...evidence, dispatches, admissionKind: 'ClaimedForLocalEvaluation' as const }
            }),
          finish: () => Effect.die('unexpected finish'),
          complete: (plan, _obs, result) =>
            Effect.sync(() => {
              const started = storedBatches.get(plan.batchId)
              const prepared = started && retainedJevBatchPreparation(started)
              if (!prepared) throw new Error('Expected admitted batch')
              const evidence = retainJevBatchPreparation({ plan, result }, prepared)
              storedBatches.set(plan.batchId, evidence)
              return evidence
            }),
        }),
        Layer.succeed(JevInferenceWorkStore, {
          pending: () => Effect.succeed([]),
          settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
          read: () => Effect.succeed(null),
          claim: () => Effect.die('unexpected claim'),
          resume: () => Effect.succeed(null),
        }),
        JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
        ),
        Layer.succeed(DecisionConstruction, {
          observe: constructObserveShadowDecision,
          execution: constructExecutionDecision,
        }),
      )
      const observeInput = {
        authorityGenerationHash: 'b'.repeat(64),
        cycle: fixture.cycle,
        executionModel: fixture.protocol.executionModel,
        policy,
        strategy: fixture.strategy,
        reconcile: Effect.succeed(fixture.makeReconciliation(fixture.observedAt)),
        reconcileForPricing: () =>
          Effect.gen(function* () {
            if (options.revokeBorrowBeforeConfirm) brokerState.borrowStatus = 'hard_to_borrow'
            yield* TestClock.adjust('10 millis')
            const nowMs = yield* Clock.currentTimeMillis
            return {
              reconciliation: fixture.makeReconciliation(new Date(nowMs).toISOString()),
              freshUntil: nowMs + 30_000,
            }
          }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: (query: IntradaySnapshotQuery) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((nowMs) => {
                if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
                  pricingEntered = true
                  return fixture.makePricingSnapshot(
                    query.symbols ?? query.universe,
                    new Date(nowMs).toISOString(),
                    options.pricingQuote,
                  )
                }
                return fixture.snapshot
              }),
            ),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(fixture.observedAtMs)
          const prep = yield* Effect.fromResult(prepareObserveDecisionReads(observeInput))
          const read = yield* readObserveDecisionFacts(observeInput, prep, Authority.Execution)
          const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(observeInput, read.facts))
          const { compiled, facts } = yield* compileObserveStrategyDecision(
            observeInput,
            read.facts,
            sessionBinding,
            Authority.Execution,
            read.portfolio,
            observeNativeEntry,
          )
          const document = yield* buildCompiledCycleDecision(
            observeInput,
            { authorityRequirement: Authority.Execution, documentMode: Authority.Execution },
            compiled,
            facts,
          )
          return { document, protocol: fixture.protocol }
        }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
      )
      return { outcome, postPricingAssetReads }
    }

    // Bid TOB collapse (< $5,000) stops at compileJevEntry before live uncached borrow confirmation.
    const collapsedTob = await runPipeline({
      pricingQuote: { bidPrice: 99.99, askPrice: 100.01, bidSize: 10, askSize: 5_000 },
    })
    expect(Result.isFailure(collapsedTob.outcome)).toBe(true)
    if (Result.isFailure(collapsedTob.outcome)) {
      expect(collapsedTob.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
    expect(collapsedTob.postPricingAssetReads).toEqual([])

    // Spread blowout (> 25bp) stops at compileJevEntry before live uncached borrow confirmation.
    const wideSpread = await runPipeline({
      pricingQuote: { bidPrice: 99.85, askPrice: 100.15, bidSize: 5_000, askSize: 5_000 },
    })
    expect(Result.isFailure(wideSpread.outcome)).toBe(true)
    if (Result.isFailure(wideSpread.outcome)) {
      expect(wideSpread.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
    expect(wideSpread.postPricingAssetReads).toEqual([])

    // Healthy submit quote proceeds to live uncached borrow check, which catches mid-inference revocation.
    const revoked = await runPipeline({ revokeBorrowBeforeConfirm: true })
    expect(Result.isFailure(revoked.outcome)).toBe(true)
    if (Result.isFailure(revoked.outcome)) {
      expect(revoked.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
    expect(revoked.postPricingAssetReads.length).toBeGreaterThanOrEqual(1)

    // Healthy submit quote + confirmed live borrow commits cleanly and passes cold replay.
    const healthy = await runPipeline({})
    expect(Result.isSuccess(healthy.outcome)).toBe(true)
    expect(healthy.postPricingAssetReads.length).toBeGreaterThanOrEqual(1)
    if (Result.isSuccess(healthy.outcome)) {
      const wire = JSON.parse(JSON.stringify(healthy.outcome.success.document)) as unknown
      expect(
        Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, healthy.outcome.success.protocol)),
      ).toBe(true)
      expect(Result.isSuccess(decodeExecutionDecisionDocument(wire))).toBe(true)
    }
  })
})
