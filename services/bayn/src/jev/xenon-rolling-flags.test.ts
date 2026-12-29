import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type Fill,
  type Order,
  type Valuation,
} from '../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { defaultBaynFeatureFlags } from '../feature-flags/catalog'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { persistStableSnapshot } from '../reconciliation/broker-persistence'
import type { StableBrokerSnapshot } from '../reconciliation/broker-reconciler-model'
import type { BrokerSnapshot, ReconciliationWriteResult } from '../db/reconciliation'
import type { ReconciliationPersistence } from '../db/execution-store/contract'
import {
  AssetClass,
  OrderClass,
  OrderSide as AlpacaOrderSide,
  OrderStatus as AlpacaOrderStatus,
  OrderType as AlpacaOrderType,
  TimeInForce as AlpacaTimeInForce,
  TradeActivityType,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { strictParseOptions } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { JevClient } from './client'
import type { JevFailure } from './contract'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { makeJevEvaluationReceipt, JevOutcome } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose, decodeJevPortfolio } from './portfolio'
import { candidateJevProtocolV58Document, candidateJevProtocolV59Document, decodeJevProtocol } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { canonicalHashV1Result } from '../hash'
import { prepareJevTradingSignalBatch, type JevTradingSignalOptions } from './trading-signals'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  resolveV59XenonAdmissionMode,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import {
  canonicalSessionFills,
  isPaperRollingXenonProtocol,
  verifySessionFillsForObservation,
  type XenonRollingFeatureFlags,
} from './xenon-rolling-flags'
import {
  countPriorRollingP2Baskets,
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'

const rollingFlags = (overrides?: Partial<XenonRollingFeatureFlags>): XenonRollingFeatureFlags => ({
  ...defaultBaynFeatureFlags,
  ...overrides,
})

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openAt = session.openAt
const openMs = Date.parse(openAt)
const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const makeFill = (overrides: {
  readonly fillId: string
  readonly brokerOrderId: string
  readonly clientOrderId?: string
  readonly intentId?: string
  readonly accountId?: string
  readonly symbol: string
  readonly side: OrderSide
  readonly quantityAtoms?: string
  readonly priceAtoms?: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: overrides.accountId ?? 'paper-account-1',
  fillId: overrides.fillId,
  brokerOrderId: overrides.brokerOrderId,
  clientOrderId: overrides.clientOrderId ?? `client-${overrides.brokerOrderId}`,
  ...(overrides.intentId === undefined ? {} : { intentId: overrides.intentId }),
  symbol: overrides.symbol,
  side: overrides.side,
  quantityAtoms: overrides.quantityAtoms ?? '10000000000',
  priceAtoms: overrides.priceAtoms ?? '100000000000',
  feeMicros: '0',
  occurredAt: overrides.occurredAt,
})

const makeOrder = (overrides: {
  readonly brokerOrderId: string
  readonly clientOrderId?: string
  readonly parentBrokerOrderId?: string
  readonly intentId?: string
  readonly accountId?: string
  readonly symbol: string
  readonly side: OrderSide
  readonly orderType?: OrderType
  readonly quantityAtoms?: string
  readonly filledQuantityAtoms?: string
  readonly status?: OrderStatus
  readonly observedAt: string
}): Order => {
  const quantityAtoms = overrides.quantityAtoms ?? '10000000000'
  const filledQuantityAtoms = overrides.filledQuantityAtoms ?? quantityAtoms
  const orderType = overrides.orderType ?? OrderType.Limit
  return {
    schemaVersion: legacyOrderV2SchemaVersion,
    accountId: overrides.accountId ?? 'paper-account-1',
    brokerOrderId: overrides.brokerOrderId,
    ...(overrides.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: overrides.parentBrokerOrderId }),
    clientOrderId: overrides.clientOrderId ?? `client-${overrides.brokerOrderId}`,
    ...(overrides.intentId === undefined ? {} : { intentId: overrides.intentId }),
    symbol: overrides.symbol,
    side: overrides.side,
    orderType,
    timeInForce: TimeInForce.Day,
    quantityAtoms,
    filledQuantityAtoms,
    ...(orderType === OrderType.StopLimit
      ? { stopPriceMicros: '98000000', limitPriceMicros: '97800000' }
      : orderType === OrderType.Limit
        ? { limitPriceMicros: '100000000' }
        : {}),
    status: overrides.status ?? (filledQuantityAtoms === quantityAtoms ? OrderStatus.Filled : OrderStatus.Canceled),
    observedAt: overrides.observedAt,
  }
}

const makeV59RollingFixture = (options?: {
  readonly protocolDocument?: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV58Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly missingQuote?: string
  readonly filledSymbol?: string
  readonly filledSide?: 'LONG' | 'SHORT'
  readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly lookbackDeltaBps?: number
  readonly extraOrders?: readonly Order[]
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const observedAt = minuteIso(minute + 1, 1_000)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt, {
    ...(options?.filledSymbol === undefined ? {} : { filledSymbol: options.filledSymbol }),
    ...(options?.filledSide === undefined ? {} : { filledSide: options.filledSide }),
  })
  const accountId = basePortfolio.brokerState.account.accountId
  let portfolio = basePortfolio
  if (options?.extraOrders !== undefined && options.extraOrders.length > 0) {
    const normalizedOrders = options.extraOrders.map((o) => ({ ...o, accountId }))
    const state = {
      ...basePortfolio.brokerState,
      orders: [...basePortfolio.brokerState.orders, ...normalizedOrders],
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        ...(basePortfolio.concurrentDisjointPositions === true ? { concurrentDisjointPositions: true as const } : {}),
        brokerState: { ...state, reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash } },
      }),
    )
  }
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const deltaBps = options?.lookbackDeltaBps ?? 50
  const endClose = 100 * (1 + deltaBps / 10_000)
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      trades: [
        ...raw.trades.map((trade) => ({
          ...trade,
          price: endClose,
          eventAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
          ingestedAt: new Date(Date.parse(observedAt) - 3_000).toISOString(),
        })),
        ...raw.trades.map((trade) => ({
          ...trade,
          price: endClose,
          sourceOffset: String(Number(trade.sourceOffset) + raw.trades.length),
        })),
      ],
      quotes: raw.quotes
        .filter((q) => q.symbol !== options?.missingQuote)
        .map((quote) => ({
          ...quote,
          bidPrice: endClose * 0.9999,
          askPrice: endClose * 1.0001,
        })),
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    options?.shortAllowed ?? true,
    true,
  )
  if (options?.atr10RangeBpsBySymbol !== undefined) {
    for (const day of xenonHistory) {
      for (const [sym, rangeBps] of Object.entries(options.atr10RangeBpsBySymbol)) {
        const stats = day.symbols[sym]
        if (stats !== undefined) day.symbols[sym] = { ...stats, rangeBps }
      }
    }
  }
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
      ...(options?.filledSymbol === undefined ? {} : { xenonFilledSymbols: [options.filledSymbol] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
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
        bidPrice: 100.18,
        askPrice: 100.22,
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
      return [print(1, -2_000, 100.2), print(2, 100, 100.2)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }
  return { snapshot, makePricingSnapshot, observation, owned, portfolio, protocol, accountId, observedAt }
}

const runBatch = async (
  fixture: ReturnType<typeof makeV59RollingFixture>,
  respond: (
    symbol: string,
    request: V59XenonJevRequest,
  ) => Effect.Effect<V59XenonJevResponse, { readonly failure: JevFailure; readonly requestHash: string }>,
  options?: JevTradingSignalOptions,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, options),
  )
  const { plan } = prepared
  const client = Layer.succeed(JevClient, {
    evaluate: (req) =>
      Effect.gen(function* () {
        const requestHash = Result.getOrThrow(canonicalHashV1Result(req))
        const stateSymbol = (req as { state?: Record<string, unknown> }).state?.['symbol']
        const symbol = typeof stateSymbol === 'string' ? stateSymbol : ''
        const response = yield* respond(symbol, req as V59XenonJevRequest)
        const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
        const now = yield* Clock.currentTimeMillis
        return {
          requestHash,
          responseHash,
          startedAt: new Date(now).toISOString(),
          completedAt: new Date(now + 100).toISOString(),
          response,
        }
      }) as ReturnType<JevClient['Service']['evaluate']>,
  })
  const env = Layer.mergeAll(entryInferenceFixtureLayer, client)
  const startedMs = Date.parse(fixture.observedAt)
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedMs)
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const startedAt = new Date(startedMs + 10).toISOString()
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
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
        const evalRes = yield* respond(candidate.symbol, v59Req).pipe(Effect.result)
        const completedAt = new Date(startedMs + 150).toISOString()
        const jev =
          evalRes._tag === 'Success'
            ? {
                status: 'RECEIVED' as const,
                inference: {
                  requestHash: built.jevRequestHash,
                  responseHash: Result.getOrThrow(canonicalHashV1Result(evalRes.success)),
                  startedAt: new Date(startedMs + 30).toISOString(),
                  completedAt: new Date(startedMs + 130).toISOString(),
                  response: evalRes.success,
                },
              }
            : {
                status: 'FAILED' as const,
                failure: evalRes.failure.failure,
                httpStatus: 503,
                responseHash: null,
                usage: null,
              }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
            outcome: {
              status: JevOutcome.Completed,
              completion: { handoff, completedAt: new Date(startedMs + 140).toISOString(), jev },
            },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(env), Effect.provide(TestClock.layer())),
  )
  const decidedAt = new Date(startedMs + 200).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt: decidedAt,
      candidates,
    }),
  )
  return {
    prepared,
    plan,
    batchResult,
    decidedAt,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(plan)) as typeof plan,
      batchResult,
      decidedAt,
    },
  }
}

describe('PAPER Rolling Xenon 4 feature flags', () => {
  test('baseline parity: all flags false/undefined omit featureFlags and sessionFills from JevEntryTarget', async () => {
    const fixture = makeV59RollingFixture({ minute: 45 })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)))
    const omitted = Result.getOrThrow(decideJevEntry(batch.evidence))
    const allFalse = Result.getOrThrow(
      decideJevEntry(batch.evidence, {
        featureFlags: rollingFlags({
          xenonP2SingleLegPerWindow: false,
          xenonStrongRollingGate: false,
          xenonRetireRollingEntries: false,
          xenonRollingConvictionMode: false,
        }),
      }),
    )
    expect(omitted.featureFlags).toBeUndefined()
    expect(omitted.sessionFills).toBeUndefined()
    expect(allFalse.featureFlags).toBeUndefined()
    expect(allFalse.sessionFills).toBeUndefined()
    expect(allFalse.selectedSymbols).toEqual(omitted.selectedSymbols)
    expect(allFalse.entryPlanRejections).toEqual(omitted.entryPlanRejections)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(omitted))),
      ),
    ).toBe(true)
  })

  test('xenonP2SingleLegPerWindow enforces 1 leg, deterministic veto/funding fallback, blocks stacking, and cold-decodes', async () => {
    const flat = makeV59RollingFixture({ minute: 45 })
    const flatBatch = await runBatch(flat, (_s, req) => Effect.succeed(makeV59Response(req)))
    const singleFlags = rollingFlags({ xenonP2SingleLegPerWindow: true })
    const flatTarget = Result.getOrThrow(decideJevEntry(flatBatch.evidence, { featureFlags: singleFlags }))
    expect(flatTarget.selectedSymbols).toHaveLength(1)
    const firstSym = flatTarget.selectedSymbols[0]!
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(flatTarget))),
      ),
    ).toBe(true)

    // Direct basket hedge policy drops extra P2_MID legs with VETO_UNHEDGED_P2_CONCENTRATION
    const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(flat.owned.verified, { graceMinutes: 2 }))
    const enters = plan.fullOriginatingOrders.filter((o) => o.action === 'ENTER')
    expect(enters.length).toBeGreaterThan(1)
    const basket = applyV59BasketHedgePolicy({
      orders: plan.fullOriginatingOrders,
      decisionsBySymbol: Object.fromEntries(
        enters.map((o) => [o.symbol, { admitted: true, rejectionReason: null, compositeQualityMicros: 700_000n }]),
      ),
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    })
    expect(basket.admittedOrders).toHaveLength(1)
    for (const extra of enters.slice(1)) {
      expect(basket.droppedReasons[extra.symbol]).toBe('VETO_UNHEDGED_P2_CONCENTRATION')
    }

    // Veto fallback promotes next leg deterministically
    const vetoBatch = await runBatch(flat, (sym, req) =>
      Effect.succeed(makeV59Response(req, sym === firstSym ? { chartIdentifiable: 0.05 } : undefined)),
    )
    const vetoTarget = Result.getOrThrow(decideJevEntry(vetoBatch.evidence, { featureFlags: singleFlags }))
    expect(vetoTarget.selectedSymbols).toHaveLength(1)
    expect(vetoTarget.selectedSymbols[0]).not.toBe(firstSym)
    expect(vetoTarget.entryPlanRejections[firstSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')

    // Funding failure (missing quote) promotes next funded leg
    const unfunded = makeV59RollingFixture({ minute: 45, missingQuote: firstSym })
    const unfundedBatch = await runBatch(unfunded, (_s, req) => Effect.succeed(makeV59Response(req)))
    const unfundedTarget = Result.getOrThrow(decideJevEntry(unfundedBatch.evidence, { featureFlags: singleFlags }))
    expect(unfundedTarget.selectedSymbols).toHaveLength(1)
    expect(unfundedTarget.selectedSymbols[0]).not.toBe(firstSym)

    // Grace tick with reconciled fill blocks stacking when enabled
    const stacked = makeV59RollingFixture({ minute: 46, filledSymbol: firstSym, filledSide: 'LONG' })
    const stackedBatch = await runBatch(stacked, (_s, req) => Effect.succeed(makeV59Response(req)))
    const stackedBase = Result.getOrThrow(decideJevEntry(stackedBatch.evidence))
    const stackedSingle = Result.getOrThrow(decideJevEntry(stackedBatch.evidence, { featureFlags: singleFlags }))
    expect(stackedBase.selectedSymbols).toHaveLength(1)
    expect(stackedBase.selectedSymbols[0]).not.toBe(firstSym)
    expect(stackedSingle.selectedSymbols).toEqual([])
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(stackedSingle))),
      ),
    ).toBe(true)

    // Opening F1 window unaffected by xenonP2SingleLegPerWindow
    const open = makeV59RollingFixture({ minute: 1 })
    const openBase = Result.getOrThrow(evaluateXenonPlanWithFullBasket(open.owned.verified, { graceMinutes: 2 }))
    const openSingle = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(open.owned.verified, { graceMinutes: 2, featureFlags: singleFlags }),
    )
    expect(openSingle.orders).toEqual(openBase.orders)
  })

  describe('countPriorRollingP2Baskets causal session ENTRY counting', () => {
    test('collapses multi-leg and partial entry fills in same 15m bucket strictly before asOf', () => {
      const orders = [
        makeOrder({
          brokerOrderId: 'o1',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: '20000000000',
          observedAt: minuteIso(80),
        }),
        makeOrder({
          brokerOrderId: 'o2',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          quantityAtoms: '10000000000',
          observedAt: minuteIso(80),
        }),
      ]
      const fills = [
        makeFill({
          fillId: 'f1',
          brokerOrderId: 'o1',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: '10000000000',
          occurredAt: minuteIso(46),
        }),
        makeFill({
          fillId: 'f2',
          brokerOrderId: 'o1',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: '10000000000',
          occurredAt: minuteIso(47),
        }),
        makeFill({
          fillId: 'f3',
          brokerOrderId: 'o2',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          quantityAtoms: '10000000000',
          occurredAt: minuteIso(48),
        }),
      ]
      const count = Result.getOrThrow(
        countPriorRollingP2Baskets({
          fills,
          orders,
          session: { date: sessionDate, openAt },
          currentOriginatingMinute: 90,
          asOf: minuteIso(91),
        }),
      )
      expect(count).toBe(1)
    })

    test('counts same-window instant stop-out filled at minute 46 and closed before minute 47 as 1 basket at grace tick 47', () => {
      const orders = [
        makeOrder({ brokerOrderId: 'o-fast-in', symbol: 'NVDA', side: OrderSide.Buy, observedAt: minuteIso(47, 500) }),
        makeOrder({
          brokerOrderId: 'o-fast-stop',
          parentBrokerOrderId: 'o-fast-in',
          symbol: 'NVDA',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          observedAt: minuteIso(47, 500),
        }),
      ]
      const fills = [
        makeFill({
          fillId: 'ff-in',
          brokerOrderId: 'o-fast-in',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          occurredAt: minuteIso(46, 5_000),
        }),
        makeFill({
          fillId: 'ff-stop',
          brokerOrderId: 'o-fast-stop',
          symbol: 'NVDA',
          side: OrderSide.Sell,
          occurredAt: minuteIso(46, 45_000),
        }),
      ]
      const count = Result.getOrThrow(
        countPriorRollingP2Baskets({
          fills,
          orders,
          session: { date: sessionDate, openAt },
          currentOriginatingMinute: 45,
          asOf: minuteIso(48),
        }),
      )
      expect(count).toBe(1)
    })

    test('excludes opening entries, closing exits during rolling minutes, child stops, zero-fill cancels, prior-day fills, and >= asOf', () => {
      const orders = [
        // Opening entry (minute 2) and its closing exit during rolling minutes (minute 50)
        makeOrder({ brokerOrderId: 'open-1', symbol: 'NVDA', side: OrderSide.Buy, observedAt: minuteIso(85) }),
        makeOrder({ brokerOrderId: 'exit-1', symbol: 'NVDA', side: OrderSide.Sell, observedAt: minuteIso(85) }),
        // Child protective stop exit during rolling minutes
        makeOrder({
          brokerOrderId: 'child-1',
          parentBrokerOrderId: 'open-1',
          symbol: 'AAPL',
          side: OrderSide.Sell,
          orderType: OrderType.StopLimit,
          observedAt: minuteIso(85),
        }),
        // Zero-fill canceled order with refreshed observedAt
        makeOrder({
          brokerOrderId: 'cancel-1',
          symbol: 'SMH',
          side: OrderSide.Buy,
          filledQuantityAtoms: '0',
          status: OrderStatus.Canceled,
          observedAt: minuteIso(55),
        }),
        // Prior-day order whose observedAt was refreshed to today
        makeOrder({ brokerOrderId: 'prev-1', symbol: 'MSFT', side: OrderSide.Buy, observedAt: minuteIso(50) }),
        // Fill at cutoff (>= asOf)
        makeOrder({ brokerOrderId: 'cut-1', symbol: 'INTC', side: OrderSide.Buy, observedAt: minuteIso(91) }),
      ]
      const fills = [
        makeFill({
          fillId: 'fo1',
          brokerOrderId: 'open-1',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          occurredAt: minuteIso(2),
        }),
        makeFill({
          fillId: 'fe1',
          brokerOrderId: 'exit-1',
          symbol: 'NVDA',
          side: OrderSide.Sell,
          occurredAt: minuteIso(50),
        }),
        makeFill({
          fillId: 'fc1',
          brokerOrderId: 'child-1',
          symbol: 'AAPL',
          side: OrderSide.Sell,
          occurredAt: minuteIso(52),
        }),
        makeFill({
          fillId: 'fp1',
          brokerOrderId: 'prev-1',
          symbol: 'MSFT',
          side: OrderSide.Buy,
          occurredAt: '2026-09-03T15:00:00.000Z',
        }),
        makeFill({
          fillId: 'fcut1',
          brokerOrderId: 'cut-1',
          symbol: 'INTC',
          side: OrderSide.Buy,
          occurredAt: minuteIso(91),
        }),
      ]
      const count = Result.getOrThrow(
        countPriorRollingP2Baskets({
          fills,
          orders,
          session: { date: sessionDate, openAt },
          currentOriginatingMinute: 90,
          asOf: minuteIso(91),
        }),
      )
      expect(count).toBe(0)
    })

    test('fails closed on duplicate fillId or mismatched order identity', () => {
      const dupFill = makeFill({
        fillId: 'dup',
        brokerOrderId: 'o1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        occurredAt: minuteIso(46),
      })
      expect(
        Result.isFailure(
          countPriorRollingP2Baskets({
            fills: [dupFill, dupFill],
            session: { date: sessionDate, openAt },
            currentOriginatingMinute: 90,
            asOf: minuteIso(91),
          }),
        ),
      ).toBe(true)

      const mismatched = makeOrder({
        brokerOrderId: 'o1',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        observedAt: minuteIso(60),
      })
      expect(
        Result.isFailure(
          countPriorRollingP2Baskets({
            fills: [dupFill],
            orders: [mismatched],
            session: { date: sessionDate, openAt },
            currentOriginatingMinute: 90,
            asOf: minuteIso(91),
          }),
        ),
      ).toBe(true)
    })
  })

  test('xenonStrongRollingGate enforces minute<=240, signal strength, session cap, and fails closed without sessionFills when orders have fills', () => {
    const strongFlags = rollingFlags({ xenonStrongRollingGate: true })

    // Late window 255 rejected
    const late = makeV59RollingFixture({ minute: 255, atr10RangeBpsBySymbol: { QQQ: 80 } })
    expect(
      Result.getOrThrow(evaluateXenonPlanWithFullBasket(late.owned.verified, { graceMinutes: 2 })).orders.length,
    ).toBeGreaterThan(0)
    expect(
      Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(late.owned.verified, { graceMinutes: 2, featureFlags: strongFlags }),
      ).orders,
    ).toEqual([])

    // Early strong window 90 admitted with 0 prior P2 baskets
    const early = makeV59RollingFixture({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 }, lookbackDeltaBps: 50 })
    expect(
      Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(early.owned.verified, {
          graceMinutes: 2,
          featureFlags: strongFlags,
          sessionFills: [],
        }),
      ).orders.length,
    ).toBeGreaterThan(0)

    // Weak signal below max(30, 0.25 * benchmarkAtr10Bps) rejected
    const weak = makeV59RollingFixture({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 }, lookbackDeltaBps: 15 })
    expect(
      Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(weak.owned.verified, {
          graceMinutes: 2,
          featureFlags: strongFlags,
          sessionFills: [],
        }),
      ).orders,
    ).toEqual([])

    // Explicit completedP2Baskets=1 rejects
    expect(
      Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(early.owned.verified, {
          graceMinutes: 2,
          featureFlags: strongFlags,
          completedP2Baskets: 1,
        }),
      ).orders,
    ).toEqual([])

    // Missing sessionFills and completedP2Baskets when brokerState.orders has filled orders MUST fail closed
    const withFilledOrder = makeV59RollingFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      extraOrders: [
        makeOrder({ brokerOrderId: 'hist-1', symbol: 'NVDA', side: OrderSide.Buy, observedAt: minuteIso(50) }),
      ],
    })
    expect(
      Result.isFailure(
        evaluateXenonPlanWithFullBasket(withFilledOrder.owned.verified, { graceMinutes: 2, featureFlags: strongFlags }),
      ),
    ).toBe(true)
  })

  test('PR #17802 P2 review exact replay: CX2a (prior rolling entry fill with late order.observedAt) and CX2b (prior-day order refreshed to today)', async () => {
    const strongFlags = rollingFlags({ xenonStrongRollingGate: true })

    // CX2a: Prior rolling P2 entry fill at minute 46 whose order.observedAt is refreshed to minute 91 (after cutoff)
    const cx2aOrder = makeOrder({
      brokerOrderId: 'p2-prior-1',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      observedAt: minuteIso(91, 500),
    })
    const cx2aFixture = makeV59RollingFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      lookbackDeltaBps: 50,
      extraOrders: [cx2aOrder],
    })
    const cx2aFills = [
      makeFill({
        fillId: 'p2-fill-1',
        brokerOrderId: 'p2-prior-1',
        accountId: cx2aFixture.accountId,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        occurredAt: minuteIso(46),
      }),
    ]
    const cx2aBatch = await runBatch(cx2aFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: strongFlags,
      sessionFills: cx2aFills,
    })
    expect(cx2aBatch.plan.candidates.every((c) => c.status === JevCandidatePlanStatus.Excluded)).toBe(true)
    const cx2aTarget = Result.getOrThrow(
      decideJevEntry(cx2aBatch.evidence, { featureFlags: strongFlags, sessionFills: cx2aFills }),
    )
    expect(cx2aTarget.selectedSymbols).toEqual([])
    expect(cx2aTarget.sessionFills).toEqual(cx2aFills)
    const cx2aJson = JSON.parse(JSON.stringify(cx2aTarget))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(cx2aJson))).toBe(true)

    // Tamper checks on CX2a cold replay
    const forgedFill = makeFill({
      fillId: 'forged-1',
      brokerOrderId: 'does-not-exist',
      accountId: cx2aFixture.accountId,
      symbol: 'NVDA',
      side: OrderSide.Buy,
      occurredAt: minuteIso(46),
    })
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          JevEntryTargetSchema,
          strictParseOptions,
        )({ ...cx2aJson, sessionFills: [forgedFill] }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)({ ...cx2aJson, sessionFills: [] }),
      ),
    ).toBe(true)
    const withoutSessionFills = { ...cx2aJson }
    delete withoutSessionFills.sessionFills
    expect(
      Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(withoutSessionFills)),
    ).toBe(true)

    // CX2b: Prior-day filled order whose order.observedAt is refreshed to minute 50 today while sessionFills is []
    const cx2bOrder = makeOrder({
      brokerOrderId: 'prior-day-1',
      symbol: 'MSFT',
      side: OrderSide.Buy,
      observedAt: minuteIso(50),
    })
    const cx2bFixture = makeV59RollingFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      lookbackDeltaBps: 50,
      extraOrders: [cx2bOrder],
    })
    const cx2bBatch = await runBatch(cx2bFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: strongFlags,
      sessionFills: [],
    })
    expect(cx2bBatch.plan.candidates.some((c) => c.status === JevCandidatePlanStatus.Requested)).toBe(true)
    const cx2bTarget = Result.getOrThrow(
      decideJevEntry(cx2bBatch.evidence, { featureFlags: strongFlags, sessionFills: [] }),
    )
    expect(cx2bTarget.selectedSymbols).toHaveLength(1)
    expect(cx2bTarget.sessionFills).toEqual([])
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(cx2bTarget))),
      ),
    ).toBe(true)

    // Tamper: prior-day fill injected or unsorted sessionFills fail closed on verifySessionFillsForObservation
    const priorDayFill = makeFill({
      fillId: 'prior-day-fill',
      brokerOrderId: 'prior-day-1',
      accountId: cx2bFixture.accountId,
      symbol: 'MSFT',
      side: OrderSide.Buy,
      occurredAt: '2026-09-03T15:00:00.000Z',
    })
    expect(canonicalSessionFills([priorDayFill], sessionDate)).toEqual([])
    const orderTwo = makeOrder({ brokerOrderId: 'o2', symbol: 'AMD', side: OrderSide.Buy, observedAt: minuteIso(60) })
    const multiFixture = makeV59RollingFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      extraOrders: [cx2bOrder, orderTwo],
    })
    const fLate = makeFill({
      fillId: 'f2',
      brokerOrderId: 'o2',
      accountId: multiFixture.accountId,
      symbol: 'AMD',
      side: OrderSide.Buy,
      occurredAt: minuteIso(48),
    })
    const fEarly = makeFill({
      fillId: 'f1',
      brokerOrderId: 'prior-day-1',
      accountId: multiFixture.accountId,
      symbol: 'MSFT',
      side: OrderSide.Buy,
      occurredAt: minuteIso(46),
    })
    expect(
      Result.getOrThrow(verifySessionFillsForObservation([fLate, fEarly], multiFixture.owned.verified)).map(
        (f) => f.fillId,
      ),
    ).toEqual(['f1', 'f2'])
  })

  test('xenonRetireRollingEntries acts as kill switch over strong gate, ignores missing sessionFills, preserves openings, and cold-decodes', async () => {
    const retireFlags = rollingFlags({ xenonRetireRollingEntries: true, xenonStrongRollingGate: true })
    const early = makeV59RollingFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      extraOrders: [
        makeOrder({ brokerOrderId: 'hist-r', symbol: 'NVDA', side: OrderSide.Buy, observedAt: minuteIso(50) }),
      ],
    })
    const retiredPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(early.owned.verified, {
        graceMinutes: 2,
        completedP2Baskets: 0,
        featureFlags: retireFlags,
      }),
    )
    expect(retiredPlan.orders).toEqual([])

    const batch = await runBatch(early, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: retireFlags,
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: retireFlags }))
    expect(target.selectedSymbols).toEqual([])
    expect(target.sessionFills).toBeUndefined()
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      ),
    ).toBe(true)

    // Opening minutes 1 and 29 untouched
    for (const openingMinute of [1, 29]) {
      const opening = makeV59RollingFixture({ minute: openingMinute })
      const base = Result.getOrThrow(evaluateXenonPlanWithFullBasket(opening.owned.verified, { graceMinutes: 2 }))
      const retired = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(opening.owned.verified, { graceMinutes: 2, featureFlags: retireFlags }),
      )
      expect(retired.orders).toEqual(base.orders)
    }
  })

  test('xenonRollingConvictionMode switches only P2_MID to CONVICTION and stays orthogonal with xenonP2SingleLegPerWindow', async () => {
    const convFlags = rollingFlags({ xenonRollingConvictionMode: true })
    expect(
      resolveV59XenonAdmissionMode({ baseAdmission: 'VETO_ONLY', tag: 'P2_MID_SEMI', featureFlags: convFlags }),
    ).toBe('CONVICTION')
    expect(
      resolveV59XenonAdmissionMode({ baseAdmission: 'VETO_ONLY', tag: 'F1_DIR_SEMI', featureFlags: convFlags }),
    ).toBe('VETO_ONLY')
    expect(
      resolveV59XenonAdmissionMode({ baseAdmission: 'VETO_ONLY', tag: 'F3_W1B_ETF', featureFlags: convFlags }),
    ).toBe('VETO_ONLY')

    const rolling = makeV59RollingFixture({ minute: 90 })
    const ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(rolling.owned.verified, { graceMinutes: 2 }))[0]!
    const weakOverrides = {
      catalyst: 0.4,
      excursion: 0.45,
      scoreProbs: { '0': 0.1, '1': 0.25, '2': 0.45, '3': 0.15, '4': 0.05 },
    }
    const batch = await runBatch(rolling, (sym, req) =>
      Effect.succeed(makeV59Response(req, sym === ctx.order.symbol ? weakOverrides : undefined)),
    )
    const reqCandidate = batch.plan.candidates.find(
      (
        c,
      ): c is Extract<(typeof batch.plan.candidates)[number], { readonly status: JevCandidatePlanStatus.Requested }> =>
        c.symbol === ctx.order.symbol && c.status === JevCandidatePlanStatus.Requested,
    )!
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(reqCandidate.request.request))
    const weakResp = makeV59Response(built.jevRequest as V59XenonJevRequest, weakOverrides)
    expect(
      evaluateV59XenonJevFilter({
        admission: 'VETO_ONLY',
        request: built.jevRequest as V59XenonJevRequest,
        rawResponse: weakResp,
        symbol: ctx.order.symbol,
        tag: ctx.order.tag,
        side: ctx.order.side,
        featureFlags: defaultBaynFeatureFlags,
      }).admitted,
    ).toBe(true)
    expect(
      evaluateV59XenonJevFilter({
        admission: 'VETO_ONLY',
        request: built.jevRequest as V59XenonJevRequest,
        rawResponse: weakResp,
        symbol: ctx.order.symbol,
        tag: ctx.order.tag,
        side: ctx.order.side,
        featureFlags: convFlags,
      }).admitted,
    ).toBe(false)

    // Orthogonality with P2_SINGLE: weak leg 1 rejected -> falls back to strong leg 2
    const combined = rollingFlags({ xenonRollingConvictionMode: true, xenonP2SingleLegPerWindow: true })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: combined }))
    expect(target.selectedSymbols).toHaveLength(1)
    expect(target.selectedSymbols[0]).not.toBe(ctx.order.symbol)
    expect(target.entryPlanRejections[ctx.order.symbol]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      ),
    ).toBe(true)
  })

  test('protocol scope guard: v58 unaffected and isPaperRollingXenonProtocol restricts to sandbox xenonJevSystemOneFilter', () => {
    const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
    const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    expect(isPaperRollingXenonProtocol(v58)).toBe(false)
    expect(isPaperRollingXenonProtocol(v59)).toBe(true)

    const allOn = rollingFlags({
      xenonP2SingleLegPerWindow: true,
      xenonStrongRollingGate: true,
      xenonRetireRollingEntries: true,
      xenonRollingConvictionMode: true,
    })
    const v58Fix = makeV59RollingFixture({ protocolDocument: candidateJevProtocolV58Document, minute: 180 })
    const base = Result.getOrThrow(evaluateXenonPlanWithFullBasket(v58Fix.owned.verified))
    const withFlags = Result.getOrThrow(evaluateXenonPlanWithFullBasket(v58Fix.owned.verified, { featureFlags: allOn }))
    expect(withFlags.orders).toEqual(base.orders)
  })

  test('persistStableSnapshot returns canonical same-session sessionFills (excluding prior-day fills and returning [] when flat)', async () => {
    const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
    const observedAt = '2026-07-30T15:00:00.000Z'
    const readEv = (identity: string): ReadEvidence => ({
      requestId: `request-${identity}`,
      status: 200,
      contentHash: Result.getOrThrow(canonicalHashV1Result(identity)),
      observedAt,
    })
    const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-07-30T14:59:59.000000Z')
    const valuation: Valuation = {
      schemaVersion: 'bayn.paper-valuation.v1',
      valuationId: Result.getOrThrow(canonicalHashV1Result('valuation-rolling-flags')),
      accountId,
      sourceHash: Result.getOrThrow(canonicalHashV1Result('valuation-rolling-flags-source')),
      cashMicros: cut.account.value.cashMicros,
      longMarketValueMicros: '0',
      shortMarketValueMicros: '0',
      equityMicros: cut.account.value.equityMicros,
      asOf: observedAt,
    }
    const writeResult = (bound: BrokerSnapshot): ReconciliationWriteResult => ({
      reconciliation: {
        schemaVersion: 'bayn.paper-reconciliation.v1',
        reconciliationId: Result.getOrThrow(canonicalHashV1Result('reconciliation-rolling-flags')),
        accountId: bound.account.accountId,
        expectedHash: Result.getOrThrow(canonicalHashV1Result('expected-rolling-flags')),
        observedHash: Result.getOrThrow(canonicalHashV1Result('expected-rolling-flags')),
        contentHash: Result.getOrThrow(canonicalHashV1Result('content-rolling-flags')),
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: bound.reconciledAt,
      },
      metrics: {
        discrepancyCount: 0,
        brokerPollAgeMs: 0,
        oldestUnknownMutationAgeMs: 0,
        cashDifferenceMicros: '0',
        positionDifferenceMicros: '0',
        equityDifferenceMicros: '0',
        accountingExact: true,
      },
      accountingHash: Result.getOrThrow(canonicalHashV1Result('accounting-rolling-flags')),
      riskContext: {
        tradingDate: '2026-07-30',
        dayStartEquityMicros: cut.account.value.equityMicros,
        peakEquityMicros: cut.account.value.equityMicros,
        dailyTradedNotionalMicros: '0',
        unknownMutationCount: 0,
        authority: null,
        authorityObservedAt: null,
      },
    })
    const makeStore = (): ReconciliationPersistence => ({
      events: {
        ingest: (input) =>
          Effect.succeed({
            eventId: Result.getOrThrow(canonicalHashV1Result(input.sourceEventId)),
            sourceSequence: '1',
            deduplicated: false,
          }),
        ingestPositions: (input) =>
          Effect.succeed({
            snapshotId: Result.getOrThrow(canonicalHashV1Result(input.sourceHash)),
            eventIds: [],
            deduplicated: false,
          }),
        completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
      },
      accounting: { account: () => Effect.die(new Error('unexpected account call')) },
      valuation: {
        hasAccountBaseline: () => Effect.succeed(true),
        value: () => Effect.succeed(valuation),
      },
      reconciliation: {
        retainCashReporting: () => Effect.void,
        bindings: () => Effect.succeed([]),
        reconcile: (_accountId, nextSnapshot) =>
          nextSnapshot.pipe(Effect.map((bound) => ({ snapshot: bound, persisted: writeResult(bound) }))),
      },
      authorityRestriction: {
        restrictAuthority: () => Effect.die(new Error('unexpected restrictAuthority')),
      },
    })

    const emptyCut: StableBrokerSnapshot = {
      ...cut,
      history: { orders: { observedAt, rows: [] }, fills: [], fees: [] },
    }
    const emptyRes = await Effect.runPromise(persistStableSnapshot(makeStore(), emptyCut, Effect.succeed(observedAt)))
    expect(emptyRes.sessionFills).toEqual([])

    const mixedCut: StableBrokerSnapshot = {
      ...cut,
      history: {
        orders: {
          observedAt,
          rows: [
            {
              value: {
                accountId,
                brokerOrderId: 'ord-today',
                clientOrderId: 'cli-today',
                assetId: 'asset-nvda',
                symbol: 'NVDA',
                assetClass: AssetClass.UsEquity,
                createdAt: '2026-07-30T14:40:00.000Z',
                updatedAt: '2026-07-30T14:40:00.000Z',
                submittedAt: '2026-07-30T14:40:00.000Z',
                filledAt: '2026-07-30T14:40:00.000Z',
                quantityAtoms: '10000000000',
                filledQuantityAtoms: '10000000000',
                filledAveragePriceMicros: '140000000',
                orderClass: OrderClass.Simple,
                orderType: AlpacaOrderType.Limit,
                side: AlpacaOrderSide.Buy,
                timeInForce: AlpacaTimeInForce.Day,
                limitPriceMicros: '140000000',
                status: AlpacaOrderStatus.Filled,
                extendedHours: false,
                observedAt,
              },
              evidence: readEv('ord-today'),
            },
          ],
        },
        fills: [
          {
            value: {
              accountId,
              activityId: 'fill-prior',
              cumulativeQuantityAtoms: '10000000000',
              leavesQuantityAtoms: '0',
              priceAtoms: '140000000000',
              quantityAtoms: '10000000000',
              side: AlpacaOrderSide.Buy,
              symbol: 'NVDA',
              transactionTime: '2026-07-29T18:00:00.000Z',
              brokerOrderId: 'ord-today',
              type: TradeActivityType.Fill,
              orderStatus: AlpacaOrderStatus.Filled,
            },
            evidence: readEv('fill-prior'),
          },
          {
            value: {
              accountId,
              activityId: 'fill-today',
              cumulativeQuantityAtoms: '10000000000',
              leavesQuantityAtoms: '0',
              priceAtoms: '140000000000',
              quantityAtoms: '10000000000',
              side: AlpacaOrderSide.Buy,
              symbol: 'NVDA',
              transactionTime: '2026-07-30T14:40:00.000Z',
              brokerOrderId: 'ord-today',
              type: TradeActivityType.Fill,
              orderStatus: AlpacaOrderStatus.Filled,
            },
            evidence: readEv('fill-today'),
          },
        ],
        fees: [],
      },
    }
    const mixedRes = await Effect.runPromise(persistStableSnapshot(makeStore(), mixedCut, Effect.succeed(observedAt)))
    expect(mixedRes.sessionFills?.map((f) => f.fillId)).toEqual(['fill-today'])
  })

  test('compileJevEntry rejects mismatched rolling flags and accepts matching committed flags', async () => {
    const flat = makeV59RollingFixture({ minute: 45 })
    const flatBatch = await runBatch(flat, (_s, req) => Effect.succeed(makeV59Response(req)))
    const committedFlags = rollingFlags({ xenonP2SingleLegPerWindow: true })
    const target = Result.getOrThrow(decideJevEntry(flatBatch.evidence, { featureFlags: committedFlags }))
    expect(target.selectedSymbols).toHaveLength(1)

    const pricing = flat.makePricingSnapshot(
      target.selectedSymbols,
      new Date(Date.parse(flatBatch.decidedAt) + 10).toISOString(),
    )

    const matched = compileJevEntry(target, flat.snapshot, pricing, { featureFlags: committedFlags })
    expect(Result.isSuccess(matched)).toBe(true)

    const mismatchChecks: ReadonlyArray<XenonRollingFeatureFlags> = [
      rollingFlags(),
      rollingFlags({ xenonP2SingleLegPerWindow: true, xenonStrongRollingGate: true }),
      rollingFlags({ xenonP2SingleLegPerWindow: true, xenonRetireRollingEntries: true }),
      rollingFlags({ xenonP2SingleLegPerWindow: true, xenonRollingConvictionMode: true }),
    ]
    for (const currentFlags of mismatchChecks) {
      const mismatched = compileJevEntry(target, flat.snapshot, pricing, { featureFlags: currentFlags })
      expect(Result.isFailure(mismatched)).toBe(true)
      if (Result.isFailure(mismatched) && mismatched.failure._tag === 'JevContractError') {
        expect(mismatched.failure.message).toBe('Jev entry feature flag state differs from the committed decision')
      } else {
        throw new Error('Expected JevContractError for mismatched rolling feature flags')
      }
    }
  })
})
