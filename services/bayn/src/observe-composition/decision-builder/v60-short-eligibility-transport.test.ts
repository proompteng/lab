import { zstdDecompressSync } from 'node:zlib'
import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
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
  OrderType,
  RiskOutcome,
  TimeInForce,
  type Intent,
  type Order,
} from '../../execution/contracts'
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
import { JevBatchPlanVersion } from '../../jev/batch'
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
import { jevPricingQuery, loadNativeEntryObservation } from '../../jev/runtime'
import { makeV59Response, v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import type { V59XenonJevRequest, V59XenonJevResponse } from '../../jev/v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket } from '../../jev/xenon-signals'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../../market-data/intraday/model'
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
import { provenance } from '../../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'
import { TargetPlanStatus } from '../../target-planner/model'
import { CandidateObservationStore } from '../candidate-observation'
import { observeNativeEntry } from '../entry-observation'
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
  const accountId = basePortfolio.brokerState.account.accountId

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
      equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders: [...basePortfolio.brokerState.orders, ...extraOrders],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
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

  const buildSnapshot = (at: string, wideSymbols?: ReadonlySet<string>) => {
    const rawBars = raw.bars.map((bar) => {
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      let close = 100.0
      let openPx = 100.0
      if (decliningP2) {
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
      return {
        ...quote,
        eventAt: at,
        ingestedAt: at,
        bidPrice: wide ? 95.0 : 99.98,
        askPrice: wide ? 105.0 : 100.02,
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const rawTrades = raw.trades.map((trade) => ({ ...trade, eventAt: at, ingestedAt: at, price: 100.0 }))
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

  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const quote = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return {
        ...quote,
        eventAt,
        ingestedAt: eventAt,
        bidPrice: 99.98,
        askPrice: 100.02,
        bidSize: 5_000,
        askSize: 5_000,
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const trade = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const print = (offset: number, relativeMs: number, price: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...trade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
      }
      return [print(1, -2_000, 100.0), print(2, 100, 100.0)]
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
  readonly advanceBeforeConfirmMs?: number
  readonly overrideInitialSnapshot?: ReturnType<typeof makeShortTransportFixture>['snapshot']
  readonly overrideReloadedSnapshot?: ReturnType<typeof makeShortTransportFixture>['snapshot']
}) => {
  const { fixture, policy, brokerState } = input
  const storedBatches = new Map<string, JevBatchEvidence>()
  let snapshotLoadCount = 0
  let beforeConfirmCalled = false

  const brokerRead = makeDynamicBrokerRead(fixture, brokerState, input.onBrokerRead)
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
              return fixture.makePricingSnapshot(query.symbols ?? query.universe, new Date(nowMs).toISOString())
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
    }).pipe(Effect.result, Effect.provide(layers), Effect.provide(TestClock.layer())),
  )
}

const verifyColdReplay = (document: ExecutionDecisionDocument, protocol: JevProtocol) => {
  const wire = JSON.parse(JSON.stringify(document)) as unknown
  expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, protocol))).toBe(true)
  expect(Result.isSuccess(decodeExecutionDecisionDocument(wire))).toBe(true)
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
    const intent = {
      schemaVersion: 'bayn.intent.v1' as const,
      intentId: 'd'.repeat(64),
      clientOrderId: 'client-short-ok',
      cycleId: fixture.cycle.identity.cycleId,
      decisionHash: document.contentHash,
      authorityGenerationHash: 'b'.repeat(64),
      strategyName: 'jev',
      accountId: fixture.accountId,
      symbol: target.symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      extendedHours: false,
      quantityAtoms: target.quantityAtoms,
      notionalLimitMicros: document.deltaRisk[0]!.notionalLimitMicros,
      limitPriceMicros: document.deltaRisk[0]!.limitPriceMicros,
      createdAt: facts.evaluatedAt,
      expiresAt: new Date(Date.parse(facts.evaluatedAt) + 60_000).toISOString(),
      protection: {
        _tag: 'EquityShortBracket' as const,
        stopPriceMicros: '101000000',
        stopLimitPriceMicros: '101200000',
        profitLimitPriceMicros: '98000000',
      },
    } as unknown as Intent
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: policy.maxGrossExposureMicros,
      maxOrderNotionalMicros: policy.maxOrderNotionalMicros,
      maxPositionNotionalMicros: policy.maxSymbolExposureMicros,
      maxDailyLossMicros: policy.maxDailyLossMicros,
      maxOpenOrders: 10,
    }
    const grant = Result.getOrThrow(
      makeCapitalGrantRecord({
        schemaVersion: 'bayn.capital-grant.v2',
        authorityGenerationHash: 'b'.repeat(64),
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
        validFrom: facts.evaluatedAt,
        validUntil: new Date(Date.parse(facts.evaluatedAt) + 60_000).toISOString(),
        issuedAt: facts.evaluatedAt,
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
        facts.evaluatedAt,
      ),
    )
    const config = Result.getOrThrow(
      normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: false }, facts.evaluatedAt),
    )
    const submitResult = validateExecutionBrokerSubmitSnapshot(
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
          observedAt: facts.evaluatedAt,
        },
        positions: [],
        openOrders: [],
        accountObservedAt: facts.evaluatedAt,
        positionsObservedAt: facts.evaluatedAt,
        ordersObservedAt: facts.evaluatedAt,
        positionsConfirmedAt: facts.evaluatedAt,
        ordersConfirmedAt: facts.evaluatedAt,
      },
      facts.evaluatedAt,
      {
        closeOnly: false,
        maximumCryptoEntryTakerFeeBps: null,
        maxBrokerStateAgeMs: policy.maxBrokerStateAgeMs,
        regularEquityCloseAt: regularEquitySessions(fixture.calendar).find((s) => s.date === fixture.sessionDate)!
          .closeAt,
        riskPolicySchemaVersion: policy.schemaVersion,
        maxNetExposureMicros: policy.maxNetExposureMicros,
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: policy.maxDailyTradedNotionalMicros,
        dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        maxDrawdownMicros: policy.maxDrawdownMicros,
      },
    )
    expect(Result.isSuccess(submitResult)).toBe(true)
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
        Effect.sync(() => {
          snapshotCall += 1
          return snapshotCall === 1 ? initialSnapshot : reloadedSnapshot
        }),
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

    // Under #17856 scoped preflight + our 1-shot catch-up: pass 1 fetches topShort from initialSnapshot,
    // and pass 2 fetches recovered peers once reloadedSnapshot clears the transient wide quotes.
    expect(fetchedSymbols.length).toBe(2)
    expect(fetchedSymbols[0]).toContain(topShort)
    expect(fetchedSymbols[1]!.length).toBeGreaterThan(fetchedSymbols[0]!.length)
    expect(fetchedSymbols[1]).toContain(topShort)
    expect(fetchedSymbols[1]).toContain('MSFT')
    expect(fetchedSymbols[1]).toContain('QQQ')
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
    const target = document.targetPlan.intentTargets[0]!
    const regularCloseAt = regularEquitySessions(regularFixture.calendar).find(
      (s) => s.date === regularFixture.sessionDate,
    )!.closeAt
    const afterCloseAt = new Date(Date.parse(regularCloseAt) + 1_000).toISOString()
    const limits: ExecutionCapitalLimits = {
      maxGrossNotionalMicros: regularPolicy.maxGrossExposureMicros,
      maxOrderNotionalMicros: regularPolicy.maxOrderNotionalMicros,
      maxPositionNotionalMicros: regularPolicy.maxSymbolExposureMicros,
      maxDailyLossMicros: regularPolicy.maxDailyLossMicros,
      maxOpenOrders: 10,
    }
    const grant = Result.getOrThrow(
      makeCapitalGrantRecord({
        schemaVersion: 'bayn.capital-grant.v2',
        authorityGenerationHash: 'b'.repeat(64),
        brokerIdentity: Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId: regularFixture.accountId,
          }),
        ),
        strategy: {
          name: 'jev',
          behaviorHash: '2'.repeat(64),
          parameterHash: '3'.repeat(64),
          parameterSchemaVersion: regularFixture.protocol.schemaVersion,
        },
        limits,
        validFrom: afterCloseAt,
        validUntil: new Date(Date.parse(afterCloseAt) + 60_000).toISOString(),
        issuedAt: afterCloseAt,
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
    const intent = {
      schemaVersion: 'bayn.intent.v1' as const,
      intentId: 'e'.repeat(64),
      clientOrderId: 'client-short-post-close',
      cycleId: regularFixture.cycle.identity.cycleId,
      decisionHash: document.contentHash,
      authorityGenerationHash: 'b'.repeat(64),
      strategyName: 'jev',
      accountId: regularFixture.accountId,
      symbol: target.symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      extendedHours: false,
      quantityAtoms: target.quantityAtoms,
      notionalLimitMicros: document.deltaRisk[0]!.notionalLimitMicros,
      limitPriceMicros: document.deltaRisk[0]!.limitPriceMicros,
      createdAt: facts.evaluatedAt,
      expiresAt: new Date(Date.parse(afterCloseAt) + 60_000).toISOString(),
      protection: {
        _tag: 'EquityShortBracket' as const,
        stopPriceMicros: '101000000',
        stopLimitPriceMicros: '101200000',
        profitLimitPriceMicros: '98000000',
      },
    } as unknown as Intent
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
        afterCloseAt,
      ),
    )
    const config = Result.getOrThrow(
      normalizeAccountConfigurationResult({ fractional_trading: true, no_shorting: false }, afterCloseAt),
    )
    const submitAfterClose = validateExecutionBrokerSubmitSnapshot(
      authority,
      limits,
      intent,
      {
        asset,
        shortConfiguration: config,
        account: {
          id: regularFixture.accountId,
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
          observedAt: afterCloseAt,
        },
        positions: [],
        openOrders: [],
        accountObservedAt: afterCloseAt,
        positionsObservedAt: afterCloseAt,
        ordersObservedAt: afterCloseAt,
        positionsConfirmedAt: afterCloseAt,
        ordersConfirmedAt: afterCloseAt,
      },
      afterCloseAt,
      {
        closeOnly: false,
        maximumCryptoEntryTakerFeeBps: null,
        maxBrokerStateAgeMs: regularPolicy.maxBrokerStateAgeMs,
        regularEquityCloseAt: regularCloseAt,
        riskPolicySchemaVersion: regularPolicy.schemaVersion,
        maxNetExposureMicros: regularPolicy.maxNetExposureMicros,
        currentDailyTradedNotionalMicros: '0',
        maxDailyTradedNotionalMicros: regularPolicy.maxDailyTradedNotionalMicros,
        dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        maxDrawdownMicros: regularPolicy.maxDrawdownMicros,
      },
    )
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
