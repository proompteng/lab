import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, spyOn, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { make as makeAlpacaBrokerRead } from '../../broker/alpaca/http'
import {
  AccountStatus as BrokerAccountStatus,
  AssetClass,
  AssetExchange,
  AssetStatus,
  BrokerRead,
  MarketCalendarObservationSchema,
  type BrokerReadShape,
  type ReadEvidence,
} from '../../broker/alpaca/model'
import { normalizeAccountConfigurationResult, normalizeAssetResult } from '../../broker/alpaca/normalizers'
import { BrokerObservations } from '../../broker/alpaca/observed-snapshot'
import { makeProjectedBrokerRead } from '../../broker/alpaca/snapshot-cache'
import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../../broker/connection'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../broker/identity'
import type { FeatureFlagsRuntimeConfig } from '../../config/model'
import { CycleState } from '../../cycle/model'
import { DecisionReadinessReason } from '../../cycle/runner/readiness'
import { makeInitialCycle } from '../../cycle/store/decisions'
import { DecisionConstruction } from '../../decision-construction'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../../execution/authority'
import {
  Authority,
  KillState,
  OrderSide,
  RiskOutcome,
  intentPlanSchemaVersion,
  type Order,
} from '../../execution/contracts'
import { makeExecutionIntentFromDecodedPlan } from '../../execution/intents/domain'
import { readEquityShortEligibility } from '../../execution/equity-short'
import { legacyAuthorityStateSchemaVersion } from '../../execution/legacy-wire'
import { validateExecutionBrokerSubmitSnapshot } from '../../execution/mutation-authority'
import { strategyExecutionRiskPolicy } from '../../execution/risk-policy'
import {
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  type BaynFeatureFlags,
} from '../../feature-flags/catalog'
import { BaynFeatureFlagsLive } from '../../feature-flags/service'
import type { FliptFetch } from '../../feature-flags/client'
import { canonicalHashV1Result } from '../../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from '../../jev/batch'
import { resolveXenonV59LiveSignalOptions } from '../../jev/trading-signals'
import { prepareJevTradingSignalBatch } from '../../jev/trading-signals'
import {
  JevBatchStore,
  retainJevBatchPreparation,
  retainedJevBatchPreparation,
  type JevBatchEvidence,
} from '../../jev/batch-evaluation'
import { JevClientLive } from '../../jev/client'
import { entryInferenceFixtureLayer } from '../../jev/entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from '../../jev/evaluation'
import { JevInferenceWorkStore } from '../../jev/inference-work'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../../jev/observation'
import { decodeJevPortfolio, JevPurpose } from '../../jev/portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  type JevProtocol,
} from '../../jev/protocol'
import {
  defaultShortEligibilityMetadataCacheTtlMs,
  isExplicitShortReject,
  jevPricingQuery,
  loadNativeEntryObservation,
  makeShortEligibilityMetadataCache,
  ShortEligibilityMetadataCache,
  type ShortEligibilityMetadataCache as ShortEligibilityMetadataCacheService,
} from '../../jev/runtime'
import { makeV59Response, v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest, V59XenonJevResponse } from '../../jev/v59-xenon-jev-questions'
import { committedTripleRisk } from '../../jev/xenon-capital'
import { evaluateXenonPlanWithFullBasket } from '../../jev/xenon-signals'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../../market-data/intraday/model'
import * as intradayMarketData from '../intraday-market-data'
import { XenonHistorySource } from '../../market-data/intraday/xenon-history'
import { regularEquitySessions } from '../../market-hours'
import { quantityScale } from '../../quantity'
import type { Policy } from '../../risk'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { constructExecutionDecision, constructObserveShadowDecision } from '../../shadow-decision'
import {
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { makeJevStrategyRuntime } from '../../strategy'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { isProtectedEntryTarget } from '../../strategy/runtime-decision'
import { provenance } from '../../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'
import { TargetPlanStatus } from '../../target-planner/model'
import { CandidateObservationStore } from '../candidate-observation'
import { isXenonEntryEligibilityRequired, observeNativeEntry } from '../entry-observation'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from './entry-observation'
import { buildCompiledCycleDecision } from './planning'

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'
const FLIPT_BASE_URL = 'http://flipt.test:8013'

const fliptConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: true,
  url: FLIPT_BASE_URL,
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

interface ShortFixtureOptions {
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute?: number
  readonly trending?: boolean
  readonly decliningP2?: boolean
  readonly shortAllowed?: boolean
  readonly wideQuoteSymbols?: ReadonlySet<string>
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly defaultRet30Bps?: number
  readonly accountIdOverride?: string
  readonly heldSymbol?: string
  readonly heldQuantityAtoms?: string
  readonly heldPriceMicros?: string
  readonly extraOrders?: readonly Order[]
  readonly observedAtOffsetMs?: number
  readonly calendarOverride?: ReturnType<typeof streamingFixtureRequest>['calendar']
}

const makeShortTransportFixture = (options?: ShortFixtureOptions) => {
  const minute = options?.minute ?? 180
  const protocolDocument = options?.protocolDocument ?? candidateJevProtocolV60Document
  const trending = options?.trending ?? false
  const decliningP2 = options?.decliningP2 ?? false
  const shortAllowed = options?.shortAllowed ?? true
  const baseRequest = streamingFixtureRequest()
  const calendar = options?.calendarOverride ?? baseRequest.calendar
  const sessionDate = baseRequest.sessionDate
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + (options?.observedAtOffsetMs ?? 1_000)).toISOString()
  const observedAtMs = Date.parse(observedAt)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = options?.accountIdOverride ?? basePortfolio.brokerState.account.accountId

  const positions =
    options?.heldSymbol === undefined
      ? []
      : (() => {
          const qty = BigInt(options.heldQuantityAtoms ?? (10n * quantityScale).toString())
          const price = BigInt(options.heldPriceMicros ?? '100000000')
          const mv = (qty * price) / quantityScale
          return [
            {
              schemaVersion: 'bayn.position.v2' as const,
              accountId,
              symbol: options.heldSymbol,
              quantityAtoms: qty.toString(),
              averageEntryPriceMicros: price.toString(),
              costBasisMicros: mv.toString(),
              marketPriceMicros: price.toString(),
              marketValueMicros: mv.toString(),
              unrealizedPnlMicros: '0',
              observedAt,
            },
          ]
        })()

  const extraOrders = (options?.extraOrders ?? []).map((order) => ({ ...order, accountId }))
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
    orders: basePortfolio.brokerState.orders.map((order) => ({ ...order, accountId })).concat(extraOrders),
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

  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocolDocument)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )

  const rollingRetFor = (symbol: string): number => options?.ret30Bps?.[symbol] ?? options?.defaultRet30Bps ?? -15
  const rollingCloseAt = (symbol: string, barMinute: number): number => {
    const originEnd = minute >= 45 ? minute - (minute % 15) : minute
    const startMin = Math.max(0, originEnd - 30)
    if (barMinute <= startMin) return 100.0
    const span = Math.max(1, originEnd - startMin)
    const frac = Math.min(1, Math.max(0, (barMinute - startMin) / span))
    return Number((100.0 * (1 + (rollingRetFor(symbol) * frac) / 10_000)).toFixed(4))
  }
  const finalCloseFor = (symbol: string): number =>
    options?.ret30Bps !== undefined ? rollingCloseAt(symbol, minute) : 100.0

  const buildSnapshot = (at: string, wideSymbols?: ReadonlySet<string>) => {
    const rawBars = raw.bars.map((bar) => {
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      let close = 100.0
      let openPx = 100.0
      if (options?.ret30Bps !== undefined) {
        openPx = barMinute === 0 ? 100.0 : rollingCloseAt(bar.symbol, barMinute - 1)
        close = rollingCloseAt(bar.symbol, barMinute)
      } else if (decliningP2) {
        close = barMinute <= minute - 30 ? 100.4 : 100.0
        openPx = close
      } else if (minute === 1 && !trending) {
        openPx = barMinute === 0 ? 100.4 : 100.0
        close = 100.0
      } else if (minute === 1 && trending) {
        openPx = barMinute === 0 ? 99.6 : 100.0
        close = 100.0
      } else if (minute === 29 && !trending) {
        openPx = Number((100.0 + Math.max(0, barMinute) * 0.02).toFixed(4))
        close = Number((openPx + 0.02).toFixed(4))
      } else {
        close = barMinute <= minute - 30 ? 100.0 : 100.2
        openPx = close
      }
      const high = Math.max(openPx, close) + 0.05
      const low = Math.min(openPx, close) - 0.05
      return {
        ...bar,
        open: openPx,
        close,
        high,
        low,
        vwap: Number(((high + low) / 2).toFixed(4)),
        volume: 50_000,
      }
    })
    const rawQuotes = raw.quotes.map((quote) => {
      const wide = wideSymbols?.has(quote.symbol) === true
      const mid = finalCloseFor(quote.symbol)
      return {
        ...quote,
        eventAt: at,
        ingestedAt: at,
        bidPrice: wide ? Number((mid * 0.95).toFixed(4)) : Number((mid - 0.01).toFixed(4)),
        askPrice: wide ? Number((mid * 1.05).toFixed(4)) : Number((mid + 0.01).toFixed(4)),
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const rawTrades = raw.trades.map((trade) => ({
      ...trade,
      eventAt: at,
      ingestedAt: at,
      price: finalCloseFor(trade.symbol),
    }))
    return streamingFixtureFromRaw(
      { ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades },
      { ...query, observedAt: at },
    ).snapshot
  }

  const snapshot = buildSnapshot(observedAt, options?.wideQuoteSymbols)
  const baseSessionFixture = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
  )
  const xenonHistory =
    minute === 1
      ? baseSessionFixture.xenonHistory.map((day, idx) => {
          const close = trending
            ? Number((99.6 - (9 - idx) * 0.5).toFixed(4))
            : Number((100.4 + (9 - idx) * 0.5).toFixed(4))
          return {
            ...day,
            symbols: perSymbol((sym) => ({
              ...day.symbols[sym]!,
              close,
              ...(idx === 9
                ? {
                    closingBars: Array.from(
                      { length: 30 },
                      (_, j) => [30 - j, close, close + 1, close - 1, close, 1000] as const,
                    ),
                  }
                : {}),
            })),
          }
        })
      : baseSessionFixture.xenonHistory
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
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      const mid = finalCloseFor(symbol)
      const eventAt = new Date(endMs).toISOString()
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: quoteOverride?.bidPrice ?? Number((mid - 0.01).toFixed(4)),
        askPrice: quoteOverride?.askPrice ?? Number((mid + 0.01).toFixed(4)),
        bidSize: quoteOverride?.bidSize ?? 5_000,
        askSize: quoteOverride?.askSize ?? 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const mid = finalCloseFor(symbol)
      const print = (offset: number, relativeMs: number, price: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
      }
      return [print(1, -2_000, mid), print(2, 100, mid)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeReconciliation = (at: string): ReconciliationPassResult => {
    const updatedBrokerStateBase = {
      ...brokerState,
      account: { ...brokerState.account, observedAt: at },
      positions: positions.map((p) => ({ ...p, observedAt: at })),
      positionsObservedAt: at,
      orders: [...brokerState.orders],
      ordersObservedAt: at,
    }
    const updatedHash = Result.getOrThrow(reconciledStateHash(updatedBrokerStateBase))
    const updatedBrokerState = {
      ...updatedBrokerStateBase,
      reconciliation: {
        ...updatedBrokerStateBase.reconciliation,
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
        sessionDrawdown: {
          highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
          maxDrawdownBpsFloor: 0,
          priorDenial: false,
        },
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
    xenonHistory,
    equityShortEligibility: baseSessionFixture.equityShortEligibility,
    draft,
    cycle,
    strategy,
    makePricingSnapshot,
    makeReconciliation,
  }
}

interface DynamicBrokerState {
  shortingEnabled: boolean
  noShorting: boolean
  assetOverrides: Record<
    string,
    {
      readonly borrowStatus?: 'easy_to_borrow' | 'hard_to_borrow' | null
      readonly easyToBorrowLegacy?: boolean
      readonly shortable?: boolean
      readonly marginable?: boolean
    }
  >
  failAssetSymbols?: ReadonlySet<string>
}

const makeDynamicBrokerRead = (
  fixture: ReturnType<typeof makeShortTransportFixture>,
  state: DynamicBrokerState,
  onRead?: (op: string, symbol?: string, at?: string) => void,
): BrokerReadShape => {
  const evidence = (value: unknown, at: string): ReadEvidence => ({
    requestId: 'short-transport-fixture',
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
    observedAt: at,
  })
  const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString())
  const readAccount = nowIso.pipe(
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
        shortingEnabled: state.shortingEnabled,
        observedAt: at,
      }
      return { value, evidence: evidence(value, at) }
    }),
  )
  const readConfig = nowIso.pipe(
    Effect.map((at) => {
      onRead?.('accountConfiguration', undefined, at)
      const value = Result.getOrThrow(
        normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: state.noShorting }, at),
      )
      return { value, evidence: evidence(value, at) }
    }),
  )
  const readAsset = (symbol: string) =>
    nowIso.pipe(
      Effect.flatMap((at) => {
        onRead?.('assetBySymbol', symbol, at)
        if (state.failAssetSymbols?.has(symbol) === true) {
          return Effect.fail(
            new BrokerReadError({
              operation: 'asset-by-symbol',
              kind: BrokerReadErrorKind.Server,
              message: `synthetic failure for ${symbol}`,
              retryable: true,
            }),
          )
        }
        const override = state.assetOverrides[symbol]
        const borrowStatus = override?.borrowStatus === undefined ? 'easy_to_borrow' : override.borrowStatus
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
              marginable: override?.marginable ?? true,
              shortable: override?.shortable ?? true,
              ...(borrowStatus === null ? { borrow_status: null } : { borrow_status: borrowStatus }),
            },
            symbol,
            at,
          ),
        )
        return Effect.succeed({ value, evidence: evidence(value, at) })
      }),
    )
  const unused = Effect.die('unused broker read')
  return {
    account: readAccount,
    accountConfiguration: readConfig,
    assetBySymbol: (symbol) => readAsset(symbol),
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
          evidence: {
            requestId: 'cal-fixture',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: at,
          },
        })),
      ),
  }
}

const runShortPipeline = async (input: {
  readonly fixture: ReturnType<typeof makeShortTransportFixture>
  readonly policy: Policy
  readonly brokerState: DynamicBrokerState
  readonly flags?: Partial<Pick<BaynFeatureFlags, 'xenonTripleRisk' | 'xenonObservedRanking'>>
  readonly onJevRequest?: (symbol: string) => void
  readonly makeJevResponse?: (request: V59XenonJevRequest) => V59XenonJevResponse
  readonly onBeforeConfirm?: () => void
  readonly onBrokerRead?: (op: string, symbol?: string, at?: string) => void
  readonly brokerReadOverride?: BrokerReadShape
  readonly advanceBeforeConfirmMs?: number
  readonly pricingQuoteOverride?: {
    readonly bidPrice: number
    readonly askPrice: number
    readonly bidSize: number
    readonly askSize: number
  }
  readonly pricingSnapshotOverride?: (
    query: IntradaySnapshotQuery,
    nowMs: number,
  ) => ReturnType<typeof makeShortTransportFixture>['snapshot']
  readonly onPricingSnapshot?: () => void
  readonly overrideInitialSnapshot?: ReturnType<typeof makeShortTransportFixture>['snapshot']
  readonly overrideReloadedSnapshot?: ReturnType<typeof makeShortTransportFixture>['snapshot']
  readonly shortEligibilityMetadataCache?: ShortEligibilityMetadataCacheService
}) => {
  const { fixture, policy, brokerState } = input
  const storedBatches = new Map<string, JevBatchEvidence>()
  let snapshotLoadCount = 0
  let beforeConfirmCalled = false

  const brokerRead = input.brokerReadOverride ?? makeDynamicBrokerRead(fixture, brokerState, input.onBrokerRead)
  const jevHttpClient = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.body._tag !== 'Uint8Array') throw new Error('Expected Uint8Array body')
      const raw =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
      const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as V59XenonJevRequest
      input.onJevRequest?.(parsed.state.symbol)
      yield* TestClock.adjust('10 millis')
      const body = input.makeJevResponse ? input.makeJevResponse(parsed) : makeV59Response(parsed)
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200 }))
    }),
  )

  const batchStore: JevBatchStore['Service'] = {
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
  }

  const workStore: JevInferenceWorkStore['Service'] = {
    pending: () => Effect.succeed([]),
    settleExpired: () => Effect.succeed({ sealed: 0, failed: 0, remaining: false }),
    read: () => Effect.succeed(null),
    claim: () => Effect.die('unexpected claim'),
    resume: () => Effect.succeed(null),
  }

  const observeInput = {
    authorityGenerationHash: 'b'.repeat(64),
    cycle: fixture.cycle,
    executionModel: fixture.protocol.executionModel,
    policy,
    strategy: fixture.strategy,
    reconcile: Effect.succeed(fixture.makeReconciliation(fixture.observedAt)),
    reconcileForPricing: () =>
      Effect.gen(function* () {
        if (!beforeConfirmCalled) {
          beforeConfirmCalled = true
          input.onBeforeConfirm?.()
          if (input.advanceBeforeConfirmMs !== undefined) {
            yield* TestClock.adjust(`${input.advanceBeforeConfirmMs} millis`)
          }
        }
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
              input.onPricingSnapshot?.()
              if (input.pricingSnapshotOverride !== undefined) {
                return input.pricingSnapshotOverride(query, nowMs)
              }
              return fixture.makePricingSnapshot(
                query.symbols ?? query.universe,
                new Date(nowMs).toISOString(),
                input.pricingQuoteOverride,
              )
            }
            snapshotLoadCount += 1
            if (snapshotLoadCount === 1 && input.overrideInitialSnapshot !== undefined) {
              return input.overrideInitialSnapshot
            }
            if (snapshotLoadCount >= 2 && input.overrideReloadedSnapshot !== undefined) {
              return input.overrideReloadedSnapshot
            }
            return fixture.snapshot
          }),
        ),
      verifyReference: () => Effect.die('unused'),
    },
  }

  const layers = Layer.mergeAll(
    Logger.layer([]),
    entryInferenceFixtureLayer,
    makeFlagsLayer(input.flags ?? { xenonObservedRanking: true, xenonTripleRisk: false }),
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
    Layer.succeed(JevBatchStore, batchStore),
    Layer.succeed(JevInferenceWorkStore, workStore),
    JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, jevHttpClient)),
    ),
    Layer.succeed(DecisionConstruction, {
      observe: constructObserveShadowDecision,
      execution: constructExecutionDecision,
    }),
  )

  return Effect.runPromise(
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
      if (document.schemaVersion !== 'bayn.paper-cycle-decision.v2') {
        throw new Error(`Expected execution decision document, got ${document.schemaVersion}`)
      }
      return { compiled, facts, document }
    }).pipe(
      Effect.provideService(ShortEligibilityMetadataCache, input.shortEligibilityMetadataCache),
      Effect.result,
      Effect.provide(layers),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const verifyColdReplay = (document: ExecutionDecisionDocument, protocol: JevProtocol) => {
  const wire = JSON.parse(JSON.stringify(document)) as unknown
  expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, protocol))).toBe(true)
  expect(Result.isSuccess(decodeExecutionDecisionDocument(wire))).toBe(true)
}

const requireCommittedTripleRisk = (document: ExecutionDecisionDocument): boolean => {
  if (!isProtectedEntryTarget(document.strategyDecision)) {
    throw new Error(`Expected protected entry target, got ${document.strategyDecision?.schemaVersion}`)
  }
  return committedTripleRisk(document.strategyDecision)
}

const verifyShortSubmitGuard = (
  fixture: ReturnType<typeof makeShortTransportFixture>,
  policy: Policy,
  document: ExecutionDecisionDocument,
  evaluatedAt: string,
  overrides?: {
    readonly commitTripleRisk?: boolean | 'omit'
    readonly regularCloseAtOverride?: string
    readonly snapshotAtOverride?: string
    readonly peakEquityMicrosOverride?: string
  },
) => {
  const target = document.targetPlan.intentTargets[0]!
  const risk = document.deltaRisk[0]!
  expect(risk.protection).toBeDefined()
  expect(risk.protection?._tag).toBe('EquityShortBracket')
  if (risk.protection?._tag !== 'EquityShortBracket') {
    throw new Error(`Expected EquityShortBracket protection, got ${String(risk.protection?._tag)}`)
  }
  const plan = {
    schemaVersion: intentPlanSchemaVersion,
    ...target,
    notionalLimitMicros: risk.notionalLimitMicros,
    limitPriceMicros: risk.limitPriceMicros,
    protection: risk.protection,
    ...(document.replanGenerationHash === undefined ? {} : { replanGenerationHash: document.replanGenerationHash }),
  } as const
  const constructedIntent = Result.getOrThrow(
    makeExecutionIntentFromDecodedPlan(plan, document.bindings.authorityGenerationHash),
  )
  const snapshotAt = overrides?.snapshotAtOverride ?? evaluatedAt
  const intent =
    overrides?.snapshotAtOverride === undefined
      ? constructedIntent
      : { ...constructedIntent, expiresAt: new Date(Date.parse(snapshotAt) + 60_000).toISOString() }
  const limits: ExecutionCapitalLimits = {
    maxGrossNotionalMicros: policy.maxGrossExposureMicros,
    maxOrderNotionalMicros: policy.maxOrderNotionalMicros,
    maxPositionNotionalMicros: policy.maxSymbolExposureMicros,
    maxDailyLossMicros: policy.maxDailyLossMicros,
    maxOpenOrders: policy.maxOpenOrders,
  }
  const grant = Result.getOrThrow(
    makeCapitalGrantRecord({
      schemaVersion: 'bayn.capital-grant.v2',
      authorityGenerationHash: document.bindings.authorityGenerationHash,
      brokerIdentity: Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId: fixture.accountId,
        }),
      ),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: fixture.protocol.schemaVersion,
      },
      limits,
      validFrom: snapshotAt,
      validUntil: new Date(Date.parse(snapshotAt) + 60_000).toISOString(),
      issuedAt: snapshotAt,
      issuedBy: 'v60-short-eligibility-transport-test',
    }),
  )
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: grant.brokerIdentity,
      strategy: grant.strategy,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(grant),
      observedAt: grant.issuedAt,
    }),
  )
  if (authority.brokerAccess !== BrokerAccess.Mutation) {
    throw new Error('Expected mutation execution authority')
  }
  const asset = Result.getOrThrow(
    normalizeAssetResult(
      {
        id: '12345678-1234-4234-8234-123456789abc',
        symbol: target.symbol,
        class: AssetClass.UsEquity,
        exchange: AssetExchange.Nasdaq,
        status: AssetStatus.Active,
        tradable: true,
        fractionable: true,
        marginable: true,
        shortable: true,
        borrow_status: 'easy_to_borrow',
      },
      target.symbol,
      snapshotAt,
    ),
  )
  const config = Result.getOrThrow(
    normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: false }, snapshotAt),
  )
  const commitTripleRisk = overrides?.commitTripleRisk
  const tripleRiskContext =
    commitTripleRisk === 'omit'
      ? {}
      : {
          committedXenonTripleRisk:
            typeof commitTripleRisk === 'boolean' ? commitTripleRisk : requireCommittedTripleRisk(document),
        }
  return validateExecutionBrokerSubmitSnapshot(
    authority,
    limits,
    intent,
    {
      asset,
      shortConfiguration: config,
      account: {
        id: fixture.accountId,
        status: BrokerAccountStatus.Active,
        currency: 'USD',
        cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        cashReportingQuantumMicros: '1',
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
        observedAt: snapshotAt,
      },
      positions: [],
      openOrders: [],
      accountObservedAt: snapshotAt,
      positionsObservedAt: snapshotAt,
      ordersObservedAt: snapshotAt,
      positionsConfirmedAt: snapshotAt,
      ordersConfirmedAt: snapshotAt,
    },
    snapshotAt,
    {
      closeOnly: false,
      maximumCryptoEntryTakerFeeBps: null,
      maxBrokerStateAgeMs: policy.maxBrokerStateAgeMs,
      regularEquityCloseAt:
        overrides?.regularCloseAtOverride ??
        regularEquitySessions(fixture.calendar).find((s) => s.date === fixture.sessionDate)!.closeAt,
      riskPolicySchemaVersion: policy.schemaVersion,
      maxNetExposureMicros: policy.maxNetExposureMicros,
      currentDailyTradedNotionalMicros: '0',
      maxDailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros,
      dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      peakEquityMicros: overrides?.peakEquityMicrosOverride ?? PAPER_ACCOUNT_EQUITY_MICROS,
      maxDrawdownMicros: policy.maxDrawdownMicros,
      // The account peak can predate this session. Use the committed leg's bid, as the runtime does.
      sessionDrawdown: {
        highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        priorDenial: false,
        maxDrawdownBpsFloor: 0,
      },
      committedShortBidMicros: BigInt(risk.facts!.state.referencePriceMicros),
      ...tripleRiskContext,
    },
  )
}

describe('V60 short eligibility transport, freshness, and consistency', () => {
  test('fresh affirmative availability admits V60 observed P2 SHORT and passes cold replay and final submit guard', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const jevCalled: string[] = []
    const brokerState: DynamicBrokerState = {
      shortingEnabled: true,
      noShorting: false,
      assetOverrides: {},
    }
    const result = await runShortPipeline({
      fixture,
      policy,
      brokerState,
      flags: { xenonObservedRanking: true, xenonTripleRisk: false },
      onJevRequest: (sym) => jevCalled.push(sym),
    })
    expect(Result.isSuccess(result)).toBe(true)
    const { document, facts } = Result.getOrThrow(result)
    expect(document.dispatchable).toBe(true)
    expect(document.deltaRisk.every((entry) => entry.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(true)
    const target = document.targetPlan.intentTargets[0]!
    expect(target.side).toBe(OrderSide.Sell)
    expect(jevCalled).toContain(target.symbol)
    verifyColdReplay(document, fixture.protocol)

    // Verify the final submit guard also approves with fresh affirmative short eligibility.
    expect(requireCommittedTripleRisk(document)).toBe(true)
    expect(Result.isSuccess(verifyShortSubmitGuard(fixture, policy, document, facts.evaluatedAt))).toBe(true)
  })

  test('V60 missing equityShortEligibility (undefined) fails closed with zero SHORT Jev requests and zero admitted shorts', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const obsWithoutEligibility = Result.getOrThrow(
      makeJevObservation({
        cycleId: fixture.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: fixture.portfolio,
        protocol: fixture.protocol,
        snapshot: fixture.snapshot,
        xenonHistory: fixture.xenonHistory,
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obsWithoutEligibility.payload))
    const expiresAt = new Date(fixture.observedAtMs + fixture.protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: {
          xenonTripleRisk: false,
          xenonObservedRanking: true,
        },
      }),
    )
    const requested = prepared.plan.candidates.filter((candidate) => candidate.status === 'REQUESTED')
    expect(requested).toEqual([])

    // Non-P2 V60 F1 SHORT also fails closed when equityShortEligibility is undefined.
    const f1Fixture = makeShortTransportFixture({ minute: 1, trending: true, shortAllowed: true })
    const f1WithoutEligibility = Result.getOrThrow(
      makeJevObservation({
        cycleId: f1Fixture.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: f1Fixture.portfolio,
        protocol: f1Fixture.protocol,
        snapshot: f1Fixture.snapshot,
        xenonHistory: f1Fixture.xenonHistory,
      }),
    )
    const f1Owned = Result.getOrThrow(ownJevObservation(f1WithoutEligibility.payload))
    const f1ExpiresAt = new Date(f1Fixture.observedAtMs + f1Fixture.protocol.inferenceValidityMs).toISOString()
    const f1Prepared = prepareJevTradingSignalBatch(f1Owned, f1ExpiresAt, JevBatchPlanVersion.V8, {
      featureFlags: {
        xenonTripleRisk: false,
        xenonObservedRanking: false,
      },
    })
    const shortCandidatesIn = (batch: ReturnType<typeof prepareJevTradingSignalBatch>) =>
      Result.getOrThrow(batch).plan.candidates.filter((candidate) => {
        if (candidate.status !== 'REQUESTED') return false
        const inner = candidate.request.request
        if (!('numericalState' in inner)) return false
        const xenon = inner.numericalState['xenonCandidate']
        if (typeof xenon !== 'object' || xenon === null || Array.isArray(xenon)) return false
        return (xenon as Readonly<Record<string, unknown>>)['side'] === 'SHORT'
      })
    expect(shortCandidatesIn(f1Prepared)).toEqual([])
    const f1WithEligibility = Result.getOrThrow(
      makeJevObservation({
        cycleId: f1Fixture.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio: f1Fixture.portfolio,
        protocol: f1Fixture.protocol,
        snapshot: f1Fixture.snapshot,
        xenonHistory: f1Fixture.xenonHistory,
        equityShortEligibility: f1Fixture.equityShortEligibility,
      }),
    )
    const f1EligibleBatch = prepareJevTradingSignalBatch(
      Result.getOrThrow(ownJevObservation(f1WithEligibility.payload)),
      f1ExpiresAt,
      JevBatchPlanVersion.V8,
      { featureFlags: { xenonTripleRisk: false, xenonObservedRanking: false } },
    )
    expect(shortCandidatesIn(f1EligibleBatch).length).toBeGreaterThan(0)
  })

  test('V60 broker normalization rejects missing/null borrow_status even with legacy easy_to_borrow=true', () => {
    const at = '2026-12-29T17:31:01.000Z'
    const normalized = Result.getOrThrow(
      normalizeAssetResult(
        {
          id: '12345678-1234-4234-8234-123456789abc',
          symbol: 'NVDA',
          class: AssetClass.UsEquity,
          exchange: AssetExchange.Nasdaq,
          status: AssetStatus.Active,
          tradable: true,
          fractionable: true,
          marginable: true,
          shortable: true,
          borrow_status: null,
          easy_to_borrow: true,
        } as Parameters<typeof normalizeAssetResult>[0],
        'NVDA',
        at,
      ),
    )
    expect(normalized.equityShort).toBeUndefined()
  })

  test('V60 denied availability substitutes lawful peer and account-wide denial emits zero SHORT requests', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    // First discover the #1 planned short symbol under full availability.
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
    const probeOwned = Result.getOrThrow(ownJevObservation(probeObs.payload))
    const probePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(probeOwned.verified, {
        graceMinutes: 2,
        featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false },
      }),
    )
    const topShort = probePlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.side === 'SHORT')!.symbol

    // Deny #1 short via hard_to_borrow -> lawful peer substitutes and executes.
    const subJev: string[] = []
    const subResult = await runShortPipeline({
      fixture,
      policy,
      brokerState: {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: { [topShort]: { borrowStatus: 'hard_to_borrow' } },
      },
      onJevRequest: (sym) => subJev.push(sym),
    })
    expect(Result.isSuccess(subResult)).toBe(true)
    const subDoc = Result.getOrThrow(subResult).document
    expect(subDoc.dispatchable).toBe(true)
    expect(subJev).not.toContain(topShort)
    expect(subDoc.targetPlan.intentTargets[0]!.symbol).not.toBe(topShort)
    expect(subDoc.targetPlan.intentTargets[0]!.side).toBe(OrderSide.Sell)

    // Account-wide no_shorting=true -> zero Jev calls and clean NoEligibleCandidate abstention.
    const deniedJev: string[] = []
    const deniedResult = await runShortPipeline({
      fixture,
      policy,
      brokerState: {
        shortingEnabled: true,
        noShorting: true,
        assetOverrides: {},
      },
      onJevRequest: (sym) => deniedJev.push(sym),
    })
    expect(deniedJev).toEqual([])
    if (Result.isFailure(deniedResult)) {
      expect(deniedResult.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    } else {
      expect(deniedResult.success.document.targetPlan.intentTargets).toEqual([])
      expect(deniedResult.success.document.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
    }
  })

  test('V60 preflight fetches peers with transient wide quotes in initialSnapshot so recovered peers execute after reload', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const initialObs = Result.getOrThrow(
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
    const probeOwned = Result.getOrThrow(ownJevObservation(initialObs.payload))
    const probePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(probeOwned.verified, {
        graceMinutes: 2,
        featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false },
      }),
    )
    const topShort = probePlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.side === 'SHORT')!.symbol
    // Mark every peer EXCEPT topShort as transiently wide in initialSnapshot.
    const wideInInitial = new Set(fixture.query.candidateSymbols.filter((sym) => sym !== topShort))
    const initialSnapshot = fixture.buildSnapshot(fixture.observedAt, wideInInitial)
    const reloadedSnapshot = fixture.buildSnapshot(fixture.observedAt, new Set())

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
          return Effect.succeed(
            Object.fromEntries(symbols.map((symbol) => [symbol, fixture.equityShortEligibility[symbol]!])),
          )
        },
        undefined,
        { featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false } },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )

    // Under #17856 scoped preflight + delta-only 1-shot catch-up: pass 1 fetches topShort from initialSnapshot,
    // and pass 2 fetches only the newly recovered peers once reloadedSnapshot clears transient wide quotes,
    // merging them with pass 1 eligibility.
    expect(fetchedSymbols.length).toBe(2)
    expect(fetchedSymbols[0]).toContain(topShort)
    expect(fetchedSymbols[1]!.length).toBeGreaterThan(0)
    expect(fetchedSymbols[1]).not.toContain(topShort)
    expect(fetchedSymbols[1]).toContain('MSFT')
    expect(fetchedSymbols[1]).toContain('QQQ')
    expect(loaded.source.verified.equityShortEligibility?.[topShort]?.easyToBorrow).toBe(true)
    expect(loaded.source.verified.equityShortEligibility?.['MSFT']?.easyToBorrow).toBe(true)
    expect(loaded.source.verified.equityShortEligibility?.['QQQ']?.easyToBorrow).toBe(true)
  })

  test('V60 short eligibility catch-up excludes incomplete-history and losing-close peers while admitting lawful recovered peer', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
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
        featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false },
      }),
    )
    const topShort = probePlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.side === 'SHORT')!.symbol
    const otherShorts = fixture.query.candidateSymbols.filter((sym) => sym !== topShort && sym !== 'QQQ')
    const incompleteSymbol = otherShorts.includes('MSFT') ? 'MSFT' : otherShorts[0]!
    const losingSymbol = otherShorts.find((sym) => sym !== incompleteSymbol && sym !== 'NVDA')!
    const lawfulRecovered = otherShorts.find((sym) => sym !== incompleteSymbol && sym !== losingSymbol)!

    const wideInInitial = new Set(fixture.query.candidateSymbols.filter((sym) => sym !== topShort))
    const initialSnapshot = fixture.buildSnapshot(fixture.observedAt, wideInInitial)
    const reloadedSnapshot = fixture.buildSnapshot(fixture.observedAt, new Set())

    const signalOptions = {
      featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false },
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

  test('V60 rejects actionable SHORT decision when borrow or account shorting is revoked during Jev inference', async () => {
    for (const revocation of ['hard_to_borrow', 'no_shorting', 'shorting_disabled'] as const) {
      const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: DynamicBrokerState = {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
      }
      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        onBeforeConfirm: () => {
          if (revocation === 'hard_to_borrow') {
            for (const sym of fixture.query.candidateSymbols) {
              brokerState.assetOverrides[sym] = { borrowStatus: 'hard_to_borrow' }
            }
          } else if (revocation === 'no_shorting') {
            brokerState.noShorting = true
          } else {
            brokerState.shortingEnabled = false
          }
        },
      })
      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toMatchObject({
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        })
      }
    }
  })

  test('V60 submit economics rejects deteriorated quotes before live borrow confirmation, then confirms live borrow and cold replays when healthy', async () => {
    const runCase = async (options: {
      readonly pricingQuote?: {
        readonly bidPrice: number
        readonly askPrice: number
        readonly bidSize: number
        readonly askSize: number
      }
      readonly revokeBorrowBeforeConfirm?: boolean
    }) => {
      const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: DynamicBrokerState = {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
      }
      let pricingEntered = false
      const postPricingAssetReads: string[] = []
      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        ...(options.pricingQuote === undefined ? {} : { pricingQuoteOverride: options.pricingQuote }),
        onPricingSnapshot: () => {
          pricingEntered = true
        },
        onBrokerRead: (op, symbol) => {
          if (pricingEntered && op === 'assetBySymbol' && symbol !== undefined) {
            postPricingAssetReads.push(symbol)
          }
        },
        onBeforeConfirm: () => {
          if (options.revokeBorrowBeforeConfirm) {
            for (const sym of fixture.query.candidateSymbols) {
              brokerState.assetOverrides[sym] = { borrowStatus: 'hard_to_borrow' }
            }
          }
        },
      })
      return { outcome, postPricingAssetReads, protocol: fixture.protocol }
    }

    const collapsedTob = await runCase({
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

    const wideSpread = await runCase({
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

    const revoked = await runCase({ revokeBorrowBeforeConfirm: true })
    expect(Result.isFailure(revoked.outcome)).toBe(true)
    if (Result.isFailure(revoked.outcome)) {
      expect(revoked.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
    expect(revoked.postPricingAssetReads.length).toBeGreaterThanOrEqual(1)

    const healthy = await runCase({})
    expect(Result.isSuccess(healthy.outcome)).toBe(true)
    expect(healthy.postPricingAssetReads.length).toBeGreaterThanOrEqual(1)
    if (Result.isSuccess(healthy.outcome)) {
      verifyColdReplay(healthy.outcome.success.document, healthy.protocol)
    }
  })

  test('V60 blocks SHORT entries outside regular equity session and inside pre-close cutoff', async () => {
    // (a) Inside V60 5-minute pre-close cutoff (4 minutes before close): clean NoEligibleCandidate, zero Jev calls.
    const cutoffFixture = makeShortTransportFixture({ minute: 385, decliningP2: true, shortAllowed: true })
    const cutoffPolicy = Result.getOrThrow(
      strategyExecutionRiskPolicy(cutoffFixture.accountId, cutoffFixture.strategy, BrokerEnvironment.Sandbox),
    )
    const cutoffJev: string[] = []
    const cutoffOutcome = await runShortPipeline({
      fixture: cutoffFixture,
      policy: cutoffPolicy,
      brokerState: { shortingEnabled: true, noShorting: false, assetOverrides: {} },
      onJevRequest: (sym) => cutoffJev.push(sym),
    })
    expect(cutoffJev).toEqual([])
    expect(Result.isFailure(cutoffOutcome)).toBe(true)
    if (Result.isFailure(cutoffOutcome)) {
      expect(cutoffOutcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }

    // (b) Final broker submit guard rejects a short intent 1 second past regularEquityCloseAt.
    const regularFixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const regularPolicy = Result.getOrThrow(
      strategyExecutionRiskPolicy(regularFixture.accountId, regularFixture.strategy, BrokerEnvironment.Sandbox),
    )
    const regularResult = await runShortPipeline({
      fixture: regularFixture,
      policy: regularPolicy,
      brokerState: { shortingEnabled: true, noShorting: false, assetOverrides: {} },
    })
    expect(Result.isSuccess(regularResult)).toBe(true)
    const { document, facts } = Result.getOrThrow(regularResult)
    const regularCloseAt = regularEquitySessions(regularFixture.calendar).find(
      (s) => s.date === regularFixture.sessionDate,
    )!.closeAt
    const afterCloseAt = new Date(Date.parse(regularCloseAt) + 1_000).toISOString()
    const submitAfterClose = verifyShortSubmitGuard(regularFixture, regularPolicy, document, facts.evaluatedAt, {
      snapshotAtOverride: afterCloseAt,
      regularCloseAtOverride: regularCloseAt,
    })
    expect(Result.isFailure(submitAfterClose)).toBe(true)
  })

  test('V60 partial per-symbol broker failure omits failed short fail-closed while lawful peer executes', async () => {
    const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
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
    const probeOwned = Result.getOrThrow(ownJevObservation(probeObs.payload))
    const probePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(probeOwned.verified, {
        graceMinutes: 2,
        featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false },
      }),
    )
    const topShort = probePlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.side === 'SHORT')!.symbol

    const jevCalled: string[] = []
    const result = await runShortPipeline({
      fixture,
      policy,
      brokerState: {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
        failAssetSymbols: new Set([topShort]),
      },
      onJevRequest: (sym) => jevCalled.push(sym),
    })
    expect(Result.isSuccess(result)).toBe(true)
    const doc = Result.getOrThrow(result).document
    expect(doc.dispatchable).toBe(true)
    expect(jevCalled).not.toContain(topShort)
    expect(doc.targetPlan.intentTargets[0]!.symbol).not.toBe(topShort)
    expect(doc.targetPlan.intentTargets[0]!.side).toBe(OrderSide.Sell)
  })

  test('V60 affirmative F1 SHORT executes with cold replay', async () => {
    // Bullish open + macro triggers F1_MEGA_HEDGE as the primary SHORT leg.
    const fixture = makeShortTransportFixture({ minute: 1, trending: true, shortAllowed: true })
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const jevCalled: string[] = []
    const result = await runShortPipeline({
      fixture,
      policy,
      brokerState: {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
      },
      flags: { xenonObservedRanking: false, xenonTripleRisk: false },
      onJevRequest: (sym) => jevCalled.push(sym),
    })
    expect(Result.isFailure(result) ? result.failure : 'OK').toBe('OK')
    const { document } = Result.getOrThrow(result)
    expect(document.dispatchable).toBe(true)
    expect(document.deltaRisk.every((entry) => entry.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(true)
    expect(
      document.targetPlan.intentTargets.length,
      JSON.stringify({ status: document.targetPlan.status, jevCalled }),
    ).toBeGreaterThan(0)
    const shortLeg = document.targetPlan.intentTargets.find((entry) => entry.side === OrderSide.Sell)
    expect(shortLeg).toBeDefined()
    expect(jevCalled).toContain(shortLeg!.symbol)
    verifyColdReplay(document, fixture.protocol)
  })

  test('V60 preflight skips already-held symbol while fetching unheld short peers on F3_W1B_ETF', async () => {
    const fixture = makeShortTransportFixture({
      minute: 29,
      trending: false,
      shortAllowed: true,
      heldSymbol: 'NVDA',
      heldQuantityAtoms: (10n * quantityScale).toString(),
      heldPriceMicros: '100000000',
    })
    const fetchedSymbols: string[][] = []
    await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.xenonHistory,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(fixture.snapshot),
        (symbols) => {
          fetchedSymbols.push([...symbols])
          return Effect.succeed(fixture.equityShortEligibility)
        },
        undefined,
        { featureFlags: { xenonObservedRanking: true, xenonTripleRisk: false } },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    const requested = fetchedSymbols.flat()
    expect(requested).not.toContain('NVDA')
    expect(requested.length).toBeGreaterThan(0)
  })

  test('V59 and V60 policy and protocol hashes remain invariant', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
  })
})

const BOTH_V60_FLAGS = { xenonObservedRanking: true, xenonTripleRisk: true } as const
const TUESDAY_PAPER_ACCOUNT_ID = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'

const TUESDAY_1016_RET: Readonly<Record<string, number>> = {
  QQQ: -30,
  IWM: -25,
  AMZN: -120,
  GOOGL: -95,
  NFLX: -85,
  MU: -70,
  AMD: -60,
}

const TUESDAY_1017_RET: Readonly<Record<string, number>> = {
  QQQ: -30,
  IWM: -25,
  GOOGL: -125,
  MU: -120,
  AMZN: -85,
  NFLX: -80,
  AMD: -75,
}

const TUESDAY_1018_RET: Readonly<Record<string, number>> = {
  QQQ: -30,
  IWM: -25,
  NFLX: -125,
  MU: -120,
  AMZN: -85,
  GOOGL: -80,
  AMD: -75,
}

const makeAlpacaJsonResponse = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-tuesday-short',
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '180',
      },
    }),
  )

const makeAlpacaProjectedBrokerRead = (
  fixture: ReturnType<typeof makeShortTransportFixture>,
  state: DynamicBrokerState,
  httpAssetReads: string[],
  httpMetaReads: string[],
) => {
  const connection = Result.getOrThrow(
    decodeBrokerConnection({
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      baseUrl: alpacaSandboxBaseUrl,
      expectedAccountId: fixture.accountId,
      key: Redacted.make('paper-key-tuesday-test'),
      secret: Redacted.make('paper-secret-tuesday-test'),
      proxyUrl: 'http://bayn-egress-proxy:3128',
      operationTimeoutMs: 5_000,
      retryAttempts: 0,
    }),
  )
  const alpacaHttpClient = HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      httpMetaReads.push('account')
      return Effect.succeed(
        makeAlpacaJsonResponse(request, {
          id: fixture.accountId,
          account_number: '010203ABCD',
          status: 'ACTIVE',
          currency: 'USD',
          cash: '93005.28',
          equity: '93005.28',
          last_equity: '93005.28',
          buying_power: '372021.12',
          account_blocked: false,
          trading_blocked: false,
          trade_suspended_by_user: false,
          shorting_enabled: state.shortingEnabled,
        }),
      )
    }
    if (url.pathname === '/v2/account/configurations') {
      httpMetaReads.push('config')
      return Effect.succeed(
        makeAlpacaJsonResponse(request, {
          fractional_trading: true,
          no_shorting: state.noShorting,
        }),
      )
    }
    if (url.pathname === '/v2/calendar') {
      httpMetaReads.push('calendar')
      return Effect.succeed(
        makeAlpacaJsonResponse(
          request,
          fixture.calendar.providerSessions.map((session) => ({
            date: session.date,
            open: '09:30',
            close: '16:00',
            session_open: '0930',
            session_close: '1600',
          })),
        ),
      )
    }
    const symbol = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    httpAssetReads.push(symbol)
    if (state.failAssetSymbols?.has(symbol) === true) {
      return Effect.succeed(makeAlpacaJsonResponse(request, { message: `synthetic 500 for ${symbol}` }, 500))
    }
    const override = state.assetOverrides[symbol]
    const borrowStatus = override?.borrowStatus === undefined ? 'easy_to_borrow' : override.borrowStatus
    return Effect.succeed(
      makeAlpacaJsonResponse(request, {
        id: '12345678-1234-4234-8234-123456789abc',
        class: 'us_equity',
        exchange: 'NASDAQ',
        symbol,
        status: 'active',
        tradable: true,
        fractionable: true,
        marginable: override?.marginable ?? true,
        shortable: override?.shortable ?? true,
        ...(borrowStatus === null ? { borrow_status: null } : { borrow_status: borrowStatus }),
        ...(override?.easyToBorrowLegacy === true ? { easy_to_borrow: true } : {}),
      }),
    )
  })
  const unused = Effect.die('unused observation read')
  const observationsLayer = Layer.succeed(BrokerObservations, {
    read: unused,
    readState: unused,
    readForReconciliation: unused,
    readForSubmit: () => unused,
    invalidate: Effect.void,
  })
  return Effect.gen(function* () {
    const fresh = yield* makeAlpacaBrokerRead(connection)
    const projected = yield* makeProjectedBrokerRead(fresh)
    return {
      ...projected,
      marketCalendar: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((ms) => ({
            value: fixture.calendar,
            evidence: {
              requestId: 'cal-fixture',
              status: 200,
              contentHash: 'f'.repeat(64),
              observedAt: new Date(ms).toISOString(),
            },
          })),
        ),
    }
  }).pipe(Effect.provideService(HttpClient.HttpClient, alpacaHttpClient), Effect.provide(observationsLayer))
}

describe('Tuesday 10:16–10:18 ET V60 P2 short eligibility (both flags, real transport/cache)', () => {
  test('historical V59 absence control: m=45/46/47 preflight finds benchmarks, alternatives, and strongest shorts while missing records produce zero Jev requests', () => {
    const cases = [
      { minute: 45, ret30Bps: TUESDAY_1016_RET, strongest: ['AMZN'], alternatives: ['GOOGL', 'NFLX', 'MU'] },
      { minute: 46, ret30Bps: TUESDAY_1017_RET, strongest: ['GOOGL', 'MU'], alternatives: ['AMZN', 'NFLX', 'AMD'] },
      { minute: 47, ret30Bps: TUESDAY_1018_RET, strongest: ['NFLX', 'MU'], alternatives: ['AMZN', 'GOOGL', 'AMD'] },
    ] as const
    for (const entry of cases) {
      const fixture = makeShortTransportFixture({
        minute: entry.minute,
        ret30Bps: entry.ret30Bps,
        shortAllowed: true,
        accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
      })
      expect(
        isXenonEntryEligibilityRequired({
          calendar: fixture.calendar,
          sessionDate: fixture.sessionDate,
          query: fixture.query,
          observation: {
            protocol: fixture.protocol,
            cycleId: fixture.draft.identity.cycleId,
            authorityGenerationHash: 'b'.repeat(64),
            portfolio: fixture.portfolio,
          },
        }),
      ).toBe(true)

      const withoutEligibility = Result.getOrThrow(
        makeJevObservation({
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: 'b'.repeat(64),
          portfolio: fixture.portfolio,
          protocol: fixture.protocol,
          snapshot: fixture.snapshot,
          xenonHistory: fixture.xenonHistory,
        }),
      )
      const owned = Result.getOrThrow(ownJevObservation(withoutEligibility.payload))
      const preOpts = Result.getOrThrow(
        resolveXenonV59LiveSignalOptions(owned.verified, undefined, { featureFlags: BOTH_V60_FLAGS }, 'preflight'),
      )
      const prePlan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(owned.verified, { ...preOpts, featureFlags: BOTH_V60_FLAGS }),
      )
      const peers = prePlan.observedP2ShortPeers ?? []
      expect(peers).toContain('QQQ')
      expect(peers).toContain('IWM')
      for (const sym of entry.strongest) expect(peers).toContain(sym)
      for (const sym of entry.alternatives) expect(peers).toContain(sym)

      const expiresAt = new Date(fixture.observedAtMs + fixture.protocol.inferenceValidityMs).toISOString()
      const verifiedBatch = Result.getOrThrow(
        prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags: BOTH_V60_FLAGS }),
      )
      expect(verifiedBatch.plan.candidates.filter((candidate) => candidate.status === 'REQUESTED')).toEqual([])
    }
  })

  test('live runtime allowed control across 10:16, 10:17, and 10:18 ET fetches fresh HTTP eligibility through real Alpaca transport and EntryEligibilityCache', async () => {
    const cases = [
      { minute: 45, ret30Bps: TUESDAY_1016_RET, strongest: ['AMZN'], alternatives: ['GOOGL', 'NFLX', 'MU'] },
      { minute: 46, ret30Bps: TUESDAY_1017_RET, strongest: ['GOOGL', 'MU'], alternatives: ['AMZN', 'NFLX', 'AMD'] },
      { minute: 47, ret30Bps: TUESDAY_1018_RET, strongest: ['NFLX', 'MU'], alternatives: ['AMZN', 'GOOGL', 'AMD'] },
    ] as const
    const baseFixture = makeShortTransportFixture({
      minute: 45,
      ret30Bps: TUESDAY_1016_RET,
      shortAllowed: true,
      accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
    })
    const brokerState: DynamicBrokerState = { shortingEnabled: true, noShorting: false, assetOverrides: {} }
    const httpAssetReads: string[] = []
    const httpMetaReads: string[] = []
    const projected = await Effect.runPromise(
      makeAlpacaProjectedBrokerRead(baseFixture, brokerState, httpAssetReads, httpMetaReads).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )

    for (const entry of cases) {
      const fixture = makeShortTransportFixture({
        minute: entry.minute,
        ret30Bps: entry.ret30Bps,
        shortAllowed: true,
        accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
      })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const assetStart = httpAssetReads.length
      const metaStart = httpMetaReads.length
      const jevCalled: string[] = []
      const result = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        brokerReadOverride: projected,
        flags: BOTH_V60_FLAGS,
        onJevRequest: (sym) => jevCalled.push(sym),
      })
      if (Result.isFailure(result)) throw result.failure
      const { document, facts } = result.success
      const minuteAssets = httpAssetReads.slice(assetStart)
      const minuteMeta = httpMetaReads.slice(metaStart)
      expect(minuteMeta).toContain('account')
      expect(minuteMeta).toContain('config')
      expect(minuteAssets).toContain('QQQ')
      expect(minuteAssets).toContain('IWM')
      for (const sym of entry.strongest) expect(minuteAssets).toContain(sym)
      for (const sym of entry.alternatives) expect(minuteAssets).toContain(sym)

      expect(document.dispatchable).toBe(true)
      expect(document.deltaRisk.every((risk) => risk.evaluation.decision.outcome === RiskOutcome.Approved)).toBe(true)
      const target = document.targetPlan.intentTargets[0]!
      expect(target.side).toBe(OrderSide.Sell)
      expect(jevCalled).toContain(target.symbol)
      // At least 2 HTTP reads for the selected short within the same minute: preflight + bypassCache live commit confirmation.
      expect(minuteAssets.filter((sym) => sym === target.symbol).length).toBeGreaterThanOrEqual(2)
      verifyColdReplay(document, fixture.protocol)
      expect(requireCommittedTripleRisk(document)).toBe(true)
      expect(Result.isSuccess(verifyShortSubmitGuard(fixture, policy, document, facts.evaluatedAt))).toBe(true)
      // Under a $9,500 drawdown, V8 ($16,867.37 limit) leaves $7,367.37 while V7 ($10,000 limit) leaves $500,
      // proving missing or false committedXenonTripleRisk fails closed on both origin/main and P7.
      const elevatedPeakEquityMicros = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) + 9_500_000_000n).toString()
      expect(
        Result.isSuccess(
          verifyShortSubmitGuard(fixture, policy, document, facts.evaluatedAt, {
            peakEquityMicrosOverride: elevatedPeakEquityMicros,
          }),
        ),
      ).toBe(true)
      for (const commitTripleRisk of ['omit', false] as const) {
        const blocked = verifyShortSubmitGuard(fixture, policy, document, facts.evaluatedAt, {
          commitTripleRisk,
          peakEquityMicrosOverride: elevatedPeakEquityMicros,
        })
        expect(Result.isFailure(blocked)).toBe(true)
        if (Result.isFailure(blocked)) {
          expect(blocked.failure._tag).toBe('ProjectedEntryRiskExceeded')
        }
      }
    }
  })

  test.each([false, true])(
    'a weak QQQ veto precedes every asset lookup and Jev call even when borrow would be denied (%s)',
    async (denied) => {
      const fixture = makeShortTransportFixture({
        minute: 45,
        ret30Bps: { ...TUESDAY_1016_RET, QQQ: -5 },
        shortAllowed: true,
        accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
      })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const assets: string[] = []
      const meta: string[] = []
      const jev: string[] = []
      const brokerState: DynamicBrokerState = {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: denied ? { QQQ: { borrowStatus: 'hard_to_borrow' } } : {},
      }
      const brokerReadOverride = await Effect.runPromise(
        makeAlpacaProjectedBrokerRead(fixture, brokerState, assets, meta).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        brokerReadOverride,
        flags: BOTH_V60_FLAGS,
        onJevRequest: (sym) => jev.push(sym),
      })
      expect(assets).toEqual([])
      expect(jev).toEqual([])
      if (Result.isFailure(outcome)) throw outcome.failure
      expect(outcome.success.document.targetPlan.status).toBe(TargetPlanStatus.NoTrade)
      expect(outcome.success.document.targetPlan.intentTargets).toEqual([])
      verifyColdReplay(outcome.success.document, fixture.protocol)
    },
  )

  test('a strong market can still fund a short when QQQ borrow is denied', async () => {
    const strongFixture = makeShortTransportFixture({
      minute: 45,
      ret30Bps: TUESDAY_1016_RET,
      shortAllowed: true,
      accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
    })
    const strongPolicy = Result.getOrThrow(
      strategyExecutionRiskPolicy(strongFixture.accountId, strongFixture.strategy, BrokerEnvironment.Sandbox),
    )
    const subBenchAssets: string[] = []
    const subBenchMeta: string[] = []
    const subBenchJev: string[] = []
    const subBenchState: DynamicBrokerState = {
      shortingEnabled: true,
      noShorting: false,
      assetOverrides: { QQQ: { borrowStatus: 'hard_to_borrow' } },
    }
    const subBenchProjected = await Effect.runPromise(
      makeAlpacaProjectedBrokerRead(strongFixture, subBenchState, subBenchAssets, subBenchMeta).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    const subBenchResult = await runShortPipeline({
      fixture: strongFixture,
      policy: strongPolicy,
      brokerState: subBenchState,
      brokerReadOverride: subBenchProjected,
      flags: BOTH_V60_FLAGS,
      onJevRequest: (sym) => subBenchJev.push(sym),
    })
    if (Result.isFailure(subBenchResult)) throw subBenchResult.failure
    expect(subBenchAssets).toContain('QQQ')
    expect(subBenchAssets).toContain('IWM')
    expect(subBenchAssets).toContain('AMZN')
    expect(subBenchJev).not.toContain('QQQ')
    expect(subBenchResult.success.document.targetPlan.intentTargets[0]!.side).toBe(OrderSide.Sell)
    verifyColdReplay(subBenchResult.success.document, strongFixture.protocol)
  })

  test('denied or unavailable borrow excludes the strongest leg at each short opportunity', async () => {
    const denialCases = [
      {
        minute: 45,
        ret30Bps: TUESDAY_1016_RET,
        blocked: 'AMZN',
        state: {
          shortingEnabled: true,
          noShorting: false,
          assetOverrides: { AMZN: { borrowStatus: 'hard_to_borrow' as const } },
        },
      },
      {
        minute: 46,
        ret30Bps: TUESDAY_1017_RET,
        blocked: 'GOOGL',
        state: {
          shortingEnabled: true,
          noShorting: false,
          assetOverrides: { GOOGL: { borrowStatus: null, easyToBorrowLegacy: true } },
        },
      },
      {
        minute: 47,
        ret30Bps: TUESDAY_1018_RET,
        blocked: 'NFLX',
        state: {
          shortingEnabled: true,
          noShorting: false,
          assetOverrides: {},
          failAssetSymbols: new Set(['NFLX']),
        },
      },
    ] as const
    for (const c of denialCases) {
      const fixture = makeShortTransportFixture({
        minute: c.minute,
        ret30Bps: c.ret30Bps,
        shortAllowed: true,
        accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
      })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const assets: string[] = []
      const meta: string[] = []
      const jevCalled: string[] = []
      const projected = await Effect.runPromise(
        makeAlpacaProjectedBrokerRead(fixture, c.state, assets, meta).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState: c.state,
        brokerReadOverride: projected,
        flags: BOTH_V60_FLAGS,
        onJevRequest: (sym) => jevCalled.push(sym),
      })
      if (Result.isFailure(outcome)) throw outcome.failure
      expect(assets).toContain(c.blocked)
      expect(jevCalled).not.toContain(c.blocked)
      const target = outcome.success.document.targetPlan.intentTargets[0]!
      expect(target.symbol).not.toBe(c.blocked)
      expect(target.side).toBe(OrderSide.Sell)
      verifyColdReplay(outcome.success.document, fixture.protocol)
    }
  })

  test('transport and cache freshness controls: mid-inference revocation inside 2s TTL, withMutation invalidation, and 1-shot catch-up cache reuse', async () => {
    // (1) Mid-inference revocation strictly inside 2s EntryEligibilityCache TTL (advance only 200ms).
    for (const revocation of ['hard_to_borrow', 'no_shorting'] as const) {
      const fixture = makeShortTransportFixture({
        minute: 45,
        ret30Bps: TUESDAY_1016_RET,
        shortAllowed: true,
        accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
      })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: DynamicBrokerState = { shortingEnabled: true, noShorting: false, assetOverrides: {} }
      const assets: string[] = []
      const meta: string[] = []
      const projected = await Effect.runPromise(
        makeAlpacaProjectedBrokerRead(fixture, brokerState, assets, meta).pipe(
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        brokerReadOverride: projected,
        flags: BOTH_V60_FLAGS,
        advanceBeforeConfirmMs: 200,
        onBeforeConfirm: () => {
          if (revocation === 'hard_to_borrow') {
            for (const sym of fixture.query.candidateSymbols) {
              brokerState.assetOverrides[sym] = { borrowStatus: 'hard_to_borrow' }
            }
          } else {
            brokerState.noShorting = true
          }
        },
      })
      expect(Result.isFailure(outcome)).toBe(true)
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toMatchObject({
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        })
      }
      expect(assets.filter((sym) => sym === 'AMZN').length).toBeGreaterThanOrEqual(2)
    }

    // (2) projection.withMutation invalidates warm EntryEligibilityCache immediately inside 2s TTL.
    const m46Fixture = makeShortTransportFixture({
      minute: 46,
      ret30Bps: TUESDAY_1017_RET,
      shortAllowed: true,
      accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
    })
    const mutState: DynamicBrokerState = { shortingEnabled: true, noShorting: false, assetOverrides: {} }
    const mutAssets: string[] = []
    const mutMeta: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(m46Fixture.observedAtMs)
        const projected = yield* makeAlpacaProjectedBrokerRead(m46Fixture, mutState, mutAssets, mutMeta)
        const primed = yield* readEquityShortEligibility(['MU']).pipe(Effect.provideService(BrokerRead, projected))
        expect(primed['MU']?.easyToBorrow).toBe(true)
        expect(mutAssets).toEqual(['MU'])
        yield* TestClock.adjust('200 millis')
        mutState.assetOverrides['MU'] = { borrowStatus: 'hard_to_borrow' }
        yield* projected.projection!.withMutation(Effect.void)
        const invalidated = yield* readEquityShortEligibility(['MU']).pipe(Effect.provideService(BrokerRead, projected))
        expect(invalidated['MU']?.easyToBorrow).toBe(false)
        expect(mutAssets).toEqual(['MU', 'MU'])
      }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
    )

    // (3) 1-shot post-reload catch-up reuses warm 2s cache for fresh symbols while fetching newly recovered MU.
    const initialSnapshot = m46Fixture.buildSnapshot(m46Fixture.observedAt, new Set(['MU']))
    const reloadedSnapshot = m46Fixture.buildSnapshot(m46Fixture.observedAt, new Set())
    const catchUpState: DynamicBrokerState = { shortingEnabled: true, noShorting: false, assetOverrides: {} }
    const catchUpAssets: string[] = []
    const catchUpMeta: string[] = []
    let snapshotCall = 0
    const loaderCalls: string[][] = []
    const loaded = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(m46Fixture.observedAtMs)
        const projected = yield* makeAlpacaProjectedBrokerRead(m46Fixture, catchUpState, catchUpAssets, catchUpMeta)
        return yield* loadNativeEntryObservation(
          {
            cycleId: m46Fixture.draft.identity.cycleId,
            authorityGenerationHash: 'b'.repeat(64),
            protocol: m46Fixture.protocol,
            portfolio: m46Fixture.portfolio,
            xenonHistory: m46Fixture.xenonHistory,
          },
          m46Fixture.snapshot.manifest.rangeEndAt,
          Effect.sync(() => {
            snapshotCall += 1
            return snapshotCall === 1 ? initialSnapshot : reloadedSnapshot
          }),
          (symbols) => {
            loaderCalls.push([...symbols])
            return readEquityShortEligibility(symbols).pipe(Effect.provideService(BrokerRead, projected))
          },
          undefined,
          { featureFlags: BOTH_V60_FLAGS },
        )
      }).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(loaderCalls.length).toBe(2)
    expect(loaderCalls[0]).not.toContain('MU')
    expect(loaderCalls[1]).toContain('MU')
    expect(loaderCalls[1]).toEqual(['MU'])
    expect(catchUpAssets.filter((sym) => sym === 'GOOGL').length).toBe(1)
    expect(catchUpAssets.filter((sym) => sym === 'QQQ').length).toBe(1)
    expect(catchUpAssets.filter((sym) => sym === 'IWM').length).toBe(1)
    expect(catchUpAssets.filter((sym) => sym === 'MU').length).toBe(1)
    expect(loaded.source.verified.equityShortEligibility?.['MU']?.easyToBorrow).toBe(true)
  })

  test('refreshes EntryPricing quote after slow bypassCache live short confirmation to preserve quote TTL and fails closed if refreshed quote deteriorated', async () => {
    const runWithSlowConfirm = async (options: { readonly deteriorateAfterConfirm: boolean }) => {
      const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: DynamicBrokerState = {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
      }
      let pricingCalls = 0
      let confirmClockAdvanced = false
      let initialQuoteEventAt = ''
      let refreshedQuoteEventAt = ''
      const baseBroker = makeDynamicBrokerRead(fixture, brokerState)
      const slowBroker: BrokerReadShape = {
        ...baseBroker,
        assetBySymbol: (symbol, purpose) =>
          Effect.gen(function* () {
            if (pricingCalls === 1 && !confirmClockAdvanced) {
              confirmClockAdvanced = true
              // Simulate 3s Alpaca egress proxy RTT during live uncached short confirmation.
              yield* TestClock.adjust('3000 millis')
            }
            return yield* baseBroker.assetBySymbol(symbol, purpose)
          }),
      }

      const outcome = await runShortPipeline({
        fixture,
        policy,
        brokerState,
        brokerReadOverride: slowBroker,
        flags: BOTH_V60_FLAGS,
        pricingSnapshotOverride: (query, nowMs) => {
          pricingCalls += 1
          const symbols = query.symbols ?? query.universe
          if (pricingCalls === 1) {
            // Pre-confirmation quote is already 7.5s old (2.5s TTL left): passes initial 2s check,
            // but after 3s bypassCache HTTP confirmation it would have -0.5s TTL left without refresh.
            const agedAt = new Date(nowMs - 7_500).toISOString()
            initialQuoteEventAt = agedAt
            const base = fixture.makePricingSnapshot(symbols, new Date(nowMs).toISOString())
            return streamingFixtureFromRaw(
              {
                bars: [],
                quotes: base.quotes.map((q) => ({ ...q, eventAt: agedAt, ingestedAt: agedAt })),
                trades: base.trades,
              },
              query,
            ).snapshot
          }
          const freshAt = new Date(nowMs - 100).toISOString()
          refreshedQuoteEventAt = freshAt
          const override = options.deteriorateAfterConfirm
            ? { bidPrice: 99.85, askPrice: 100.15, bidSize: 5_000, askSize: 5_000 }
            : undefined
          const fresh = fixture.makePricingSnapshot(symbols, new Date(nowMs).toISOString(), override)
          return streamingFixtureFromRaw(
            {
              bars: [],
              quotes: fresh.quotes.map((q) => ({ ...q, eventAt: freshAt, ingestedAt: freshAt })),
              trades: fresh.trades,
            },
            query,
          ).snapshot
        },
      })
      return { outcome, pricingCalls, initialQuoteEventAt, refreshedQuoteEventAt, protocol: fixture.protocol }
    }

    // Healthy refreshed quote after 3s confirmation recovers full TTL headroom (~9.9s) and passes cold replay.
    const recovered = await runWithSlowConfirm({ deteriorateAfterConfirm: false })
    expect(recovered.pricingCalls).toBe(2)
    expect(Result.isSuccess(recovered.outcome)).toBe(true)
    if (Result.isSuccess(recovered.outcome)) {
      const { document, facts } = recovered.outcome.success
      const committedQuote = document.deltaRisk[0]?.facts?.state.entryQuote
      expect(committedQuote?.eventAt).toBe(recovered.refreshedQuoteEventAt)
      expect(committedQuote?.eventAt).not.toBe(recovered.initialQuoteEventAt)
      expect(Date.parse(committedQuote!.eventAt) + committedQuote!.maximumAgeMs - Date.parse(facts.evaluatedAt)).toBe(
        9_900,
      )
      verifyColdReplay(document, recovered.protocol)
    }

    // If the refreshed quote widened during confirmation, Bayn fails closed instead of using the stale quote.
    const deteriorated = await runWithSlowConfirm({ deteriorateAfterConfirm: true })
    expect(deteriorated.pricingCalls).toBe(2)
    expect(Result.isFailure(deteriorated.outcome)).toBe(true)
    if (Result.isFailure(deteriorated.outcome)) {
      expect(deteriorated.outcome.failure).toMatchObject({
        _tag: 'ObserveDecisionAwaitingSignal',
        readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
      })
    }
  })

  test('defers EntryPricing market-data row materialization until post-confirmation on both refreshed and kept pricing paths', async () => {
    const runPath = async (confirmDelayMs: number) => {
      const fixture = makeShortTransportFixture({ minute: 180, decliningP2: true, shortAllowed: true })
      const policy = Result.getOrThrow(
        strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
      )
      const brokerState: DynamicBrokerState = {
        shortingEnabled: true,
        noShorting: false,
        assetOverrides: {},
      }
      let pricingCalls = 0
      let confirmClockAdvanced = false
      const baseBroker = makeDynamicBrokerRead(fixture, brokerState)
      const pacedBroker: BrokerReadShape = {
        ...baseBroker,
        assetBySymbol: (symbol, purpose) =>
          Effect.gen(function* () {
            if (pricingCalls === 1 && !confirmClockAdvanced && confirmDelayMs > 0) {
              confirmClockAdvanced = true
              yield* TestClock.adjust(`${confirmDelayMs} millis`)
            }
            return yield* baseBroker.assetBySymbol(symbol, purpose)
          }),
      }
      const observedPricingSnapshots: ReturnType<typeof makeShortTransportFixture>['snapshot'][] = []
      const bindingSpy = spyOn(intradayMarketData, 'executionMarketDataBinding')
      try {
        const outcome = await runShortPipeline({
          fixture,
          policy,
          brokerState,
          brokerReadOverride: pacedBroker,
          flags: BOTH_V60_FLAGS,
          pricingSnapshotOverride: (query, nowMs) => {
            pricingCalls += 1
            const snap = fixture.makePricingSnapshot(query.symbols ?? query.universe, new Date(nowMs).toISOString())
            observedPricingSnapshots.push(snap)
            return snap
          },
        })
        const boundEntryPricingSnapshots = bindingSpy.mock.calls
          .map(([snap]) => snap)
          .filter((snap) => snap.manifest.purpose === IntradaySnapshotPurpose.EntryPricing)
        return {
          outcome,
          pricingCalls,
          observedPricingSnapshots,
          boundEntryPricingSnapshots,
          protocol: fixture.protocol,
        }
      } finally {
        bindingSpy.mockRestore()
      }
    }

    // Slow confirmation (>= 250ms) refreshes pricingSnapshot: bindings materialize ONCE on the refreshed snapshot,
    // never on the discarded pre-confirmation snapshot.
    const refreshed = await runPath(500)
    expect(refreshed.pricingCalls).toBe(2)
    expect(refreshed.boundEntryPricingSnapshots).toHaveLength(1)
    expect(refreshed.boundEntryPricingSnapshots[0]).toBe(refreshed.observedPricingSnapshots[1])
    expect(Result.isSuccess(refreshed.outcome)).toBe(true)
    if (Result.isSuccess(refreshed.outcome)) {
      verifyColdReplay(refreshed.outcome.success.document, refreshed.protocol)
    }

    // Fast confirmation (< 250ms) keeps initial pricingSnapshot: bindings still materialize ONCE and pass cold replay.
    const kept = await runPath(0)
    expect(kept.pricingCalls).toBe(1)
    expect(kept.boundEntryPricingSnapshots).toHaveLength(1)
    expect(kept.boundEntryPricingSnapshots[0]).toBe(kept.observedPricingSnapshots[0])
    expect(Result.isSuccess(kept.outcome)).toBe(true)
    if (Result.isSuccess(kept.outcome)) {
      verifyColdReplay(kept.outcome.success.document, kept.protocol)
    }
  })

  test('bounded 10-minute ShortEligibilityMetadataCache skips redundant Wave 2 confirmation, survives unrelated mutations, and invalidates immediately on explicit short-reject', async () => {
    const fixture = makeShortTransportFixture({
      minute: 45,
      ret30Bps: TUESDAY_1016_RET,
      shortAllowed: true,
      accountIdOverride: TUESDAY_PAPER_ACCOUNT_ID,
    })
    const policy = Result.getOrThrow(
      strategyExecutionRiskPolicy(fixture.accountId, fixture.strategy, BrokerEnvironment.Sandbox),
    )
    const brokerState: DynamicBrokerState = { shortingEnabled: true, noShorting: false, assetOverrides: {} }
    const httpAssets: string[] = []
    const httpMeta: string[] = []
    const projected = await Effect.runPromise(
      makeAlpacaProjectedBrokerRead(fixture, brokerState, httpAssets, httpMeta).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )

    const metadataCache = makeShortEligibilityMetadataCache()
    expect(metadataCache.ttlMs).toBe(defaultShortEligibilityMetadataCacheTtlMs)
    expect(metadataCache.ttlMs).toBe(10 * 60_000)

    const first = await runShortPipeline({
      fixture,
      policy,
      brokerState,
      brokerReadOverride: projected,
      flags: BOTH_V60_FLAGS,
      shortEligibilityMetadataCache: metadataCache,
    })
    if (Result.isFailure(first)) throw first.failure
    const selectedSymbol = first.success.document.targetPlan.intentTargets[0]!.symbol
    expect(first.success.document.targetPlan.intentTargets[0]!.side).toBe(OrderSide.Sell)
    // Wave 1 fetched selectedSymbol once; Wave 2 reused the 10-minute metadata cache instead of making a 2nd uncached HTTP read.
    expect(httpAssets.filter((sym) => sym === selectedSymbol)).toHaveLength(1)
    verifyColdReplay(first.success.document, fixture.protocol)

    // Unrelated broker mutation (projection.withMutation) does NOT wipe ShortEligibilityMetadataCache.
    await Effect.runPromise(projected.projection!.withMutation(Effect.void).pipe(Effect.provide(TestClock.layer())))
    expect(metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 1_000)).toBe(
      true,
    )
    expect(
      metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 9 * 60_000),
    ).toBe(true)
    // Expires cleanly at the 10-minute TTL boundary.
    expect(
      metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 10 * 60_000),
    ).toBe(false)

    // Explicit broker short-reject classification and immediate per-symbol / per-account invalidation.
    metadataCache.record(
      fixture.accountId,
      { [selectedSymbol]: fixture.equityShortEligibility[selectedSymbol]! },
      fixture.observedAtMs,
    )
    expect(isExplicitShortReject(new Error('asset AMZN is not shortable'))).toBe(true)
    expect(isExplicitShortReject({ denialReason: 'INSTRUMENT_NOT_ELIGIBLE' })).toBe(true)
    expect(isExplicitShortReject(new Error('ordinary timeout'))).toBe(false)

    metadataCache.invalidateSymbol(fixture.accountId, selectedSymbol)
    expect(metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 1_000)).toBe(
      false,
    )

    // Recording hard_to_borrow or account no_shorting invalidates immediately.
    metadataCache.record(
      fixture.accountId,
      { [selectedSymbol]: fixture.equityShortEligibility[selectedSymbol]! },
      fixture.observedAtMs,
    )
    metadataCache.record(
      fixture.accountId,
      { [selectedSymbol]: { ...fixture.equityShortEligibility[selectedSymbol]!, easyToBorrow: false } },
      fixture.observedAtMs + 500,
    )
    expect(metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 600)).toBe(false)

    metadataCache.record(
      fixture.accountId,
      { [selectedSymbol]: fixture.equityShortEligibility[selectedSymbol]! },
      fixture.observedAtMs,
    )
    metadataCache.record(
      fixture.accountId,
      { [selectedSymbol]: { ...fixture.equityShortEligibility[selectedSymbol]!, noShorting: true } },
      fixture.observedAtMs + 500,
    )
    expect(metadataCache.getMetadataEligible(fixture.accountId, selectedSymbol, fixture.observedAtMs + 600)).toBe(false)
  })
})
