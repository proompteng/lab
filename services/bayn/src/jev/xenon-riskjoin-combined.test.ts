import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill, type Order } from '../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { defaultBaynFeatureFlags, resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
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
import { candidateJevProtocolV58Document, candidateJevProtocolV59Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { compileJevEntry, JevAwaitingEvidence } from './runtime'
import { resolveCausalSessionClosedRoundTrips } from './session-reentry-policy'
import { prepareJevTradingSignalBatch, type JevTradingSignalOptions } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest, V59XenonJevResponse } from './v59-xenon-jev-questions'
import {
  countPriorRollingP2Baskets,
  evaluateXenonPlanWithFullBasket,
  originatingXenonDecisionMinute,
  xenonEntryOrdersWithFeatures,
} from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openAt = session.openAt
const openMs = Date.parse(openAt)
const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const makeFill = (overrides: {
  readonly fillId: string
  readonly brokerOrderId: string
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
  clientOrderId: `client-${overrides.brokerOrderId}`,
  symbol: overrides.symbol,
  side: overrides.side,
  quantityAtoms: overrides.quantityAtoms ?? '10000000000',
  priceAtoms: overrides.priceAtoms ?? '100000000000',
  feeMicros: '0',
  occurredAt: overrides.occurredAt,
})

const makeOrder = (overrides: {
  readonly brokerOrderId: string
  readonly parentBrokerOrderId?: string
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
    clientOrderId: `client-${overrides.brokerOrderId}`,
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

const makeFixture = (options?: {
  readonly protocolDocument?: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV58Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly lookbackDeltaBps?: number
  readonly barVolume?: number
  readonly extraOrders?: readonly Order[]
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const observedAt = minuteIso(minute + 1, 1_000)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  let portfolio = basePortfolio
  if (options?.extraOrders !== undefined && options.extraOrders.length > 0) {
    const normalizedOrders = options.extraOrders.map((order) => ({ ...order, accountId }))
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
      quotes: raw.quotes.map((quote) => ({
        ...quote,
        bidPrice: endClose * 0.9999,
        askPrice: endClose * 1.0001,
      })),
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : endClose,
        volume: options?.barVolume ?? bar.volume,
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
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, observation, owned, portfolio, protocol, accountId, observedAt }
}

const runBatch = async (
  fixture: ReturnType<typeof makeFixture>,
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

const weakConvictionOverrides = {
  catalyst: 0.4,
  excursion: 0.45,
  scoreProbs: { '0': 0.1, '1': 0.25, '2': 0.45, '3': 0.15, '4': 0.05 },
}

describe('riskjoin combined PAPER rolling + reentry + entry flags integration', () => {
  test('combined flags enforce no double counting, reentry block, single-leg cap, conviction mode, deduplicated evidence, cold replay, tight-quote and drift guard', async () => {
    const baseProbe = makeFixture({ minute: 90, shortAllowed: false, atr10RangeBpsBySymbol: { QQQ: 80 } })
    const p2Contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(baseProbe.owned.verified, { graceMinutes: 2 }))
    expect(p2Contexts.length).toBeGreaterThanOrEqual(3)
    const blockedSym = p2Contexts[0]!.order.symbol
    const blockedSide = p2Contexts[0]!.order.side
    const weakSym = p2Contexts[1]!.order.symbol
    const strongSym = p2Contexts[2]!.order.symbol

    const openSide = blockedSide === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = blockedSide === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    const openPrice = '100000000000'
    const lossClosePrice = blockedSide === 'LONG' ? '99000000000' : '101000000000'

    const morningOpenOrder = makeOrder({
      brokerOrderId: 'f1-open-1',
      accountId: baseProbe.accountId,
      symbol: blockedSym,
      side: openSide,
      observedAt: minuteIso(1),
    })
    const morningCloseOrder = makeOrder({
      brokerOrderId: 'f1-close-1',
      parentBrokerOrderId: 'f1-open-1',
      accountId: baseProbe.accountId,
      symbol: blockedSym,
      side: closeSide,
      observedAt: minuteIso(50),
    })
    const morningFills: readonly Fill[] = [
      makeFill({
        fillId: 'f-open-1',
        brokerOrderId: 'f1-open-1',
        accountId: baseProbe.accountId,
        symbol: blockedSym,
        side: openSide,
        priceAtoms: openPrice,
        occurredAt: minuteIso(1),
      }),
      makeFill({
        fillId: 'f-close-1',
        brokerOrderId: 'f1-close-1',
        accountId: baseProbe.accountId,
        symbol: blockedSym,
        side: closeSide,
        priceAtoms: lossClosePrice,
        occurredAt: minuteIso(50),
      }),
    ]

    const fixture = makeFixture({
      minute: 90,
      shortAllowed: false,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      lookbackDeltaBps: 50,
      extraOrders: [morningOpenOrder, morningCloseOrder],
    })
    expect(
      Result.getOrThrow(
        countPriorRollingP2Baskets({
          fills: morningFills,
          orders: fixture.portfolio.brokerState.orders,
          session: { date: sessionDate, openAt },
          currentOriginatingMinute: 90,
          asOf: fixture.snapshot.manifest.rangeEndAt,
        }),
      ),
    ).toBe(0)

    const combinedFlags = resolveBaynFeatureFlagsOverride({
      xenonTripleRisk: true,
      xenonTightQuoteUnclampedEntry: true,
      jevEntryEvidenceDriftGuard: true,
      xenonP2SingleLegPerWindow: true,
      xenonStrongRollingGate: true,
      xenonRollingConvictionMode: true,
      xenonSessionReentryGate: true,
    })

    const batch = await runBatch(
      fixture,
      (sym, req) => Effect.succeed(makeV59Response(req, sym === weakSym ? weakConvictionOverrides : undefined)),
      { featureFlags: combinedFlags, sessionFills: morningFills },
    )
    expect(
      batch.plan.candidates.some((c) => c.symbol === blockedSym && c.status === JevCandidatePlanStatus.Requested),
    ).toBe(false)

    const target = Result.getOrThrow(
      decideJevEntry(batch.evidence, { featureFlags: combinedFlags, sessionFills: morningFills }),
    )
    expect(target.selectedSymbols).toHaveLength(1)
    expect(target.selectedSymbols[0]).not.toBe(blockedSym)
    expect(target.selectedSymbols[0]).not.toBe(weakSym)
    expect(target.selectedSymbols[0]).toBe(strongSym)
    expect(target.entryPlanRejections[weakSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    // Evidence deduplication: sessionFills is persisted for strong rolling replay, sessionClosedRoundTrips omitted.
    expect(target.sessionFills).toEqual(morningFills)
    expect(target.sessionClosedRoundTrips).toBeUndefined()

    // Cold JSON round-trip succeeds.
    const targetJson = JSON.parse(JSON.stringify(target)) as Record<string, unknown>
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(targetJson))).toBe(
      true,
    )

    // Tamper rejections: adding sessionClosedRoundTrips alongside sessionFills, dropping sessionFills, or emptying it.
    const forgedRoundTrip = {
      symbol: blockedSym,
      side: blockedSide,
      netPnlMicros: '-10000000',
      closedAt: minuteIso(50),
    }
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(
          JevEntryTargetSchema,
          strictParseOptions,
        )({ ...targetJson, sessionClosedRoundTrips: [forgedRoundTrip] }),
      ),
    ).toBe(true)
    const missingFills = { ...targetJson }
    delete missingFills['sessionFills']
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(missingFills))).toBe(
      true,
    )
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)({ ...targetJson, sessionFills: [] }),
      ),
    ).toBe(true)

    // compileJevEntry preserves tight-quote unclamped limit & succeeds on +6bp drift, rejects +12bp chase.
    const selectedSym = target.selectedSymbols[0]!
    const obsQuote = fixture.snapshot.latestQuotes[selectedSym]!
    const okPricing = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [selectedSym]: {
          ...obsQuote,
          bidPrice: obsQuote.askPrice * 1.0004,
          askPrice: obsQuote.askPrice * 1.0006,
        },
      },
    }
    const compiledOk = compileJevEntry(target, fixture.snapshot, okPricing, { featureFlags: combinedFlags })
    expect(Result.isSuccess(compiledOk)).toBe(true)

    const chasePricing = {
      ...fixture.snapshot,
      latestQuotes: {
        ...fixture.snapshot.latestQuotes,
        [selectedSym]: {
          ...obsQuote,
          bidPrice: obsQuote.askPrice * 1.001,
          askPrice: obsQuote.askPrice * 1.0012,
        },
      },
    }
    const compiledChase = compileJevEntry(target, fixture.snapshot, chasePricing, { featureFlags: combinedFlags })
    expect(Result.isFailure(compiledChase)).toBe(true)
    if (Result.isFailure(compiledChase)) {
      expect(compiledChase.failure).toBeInstanceOf(JevAwaitingEvidence)
    }
  })

  test('prior rolling P2 win blocks minute 90 under strong gate even when reentry gate alone admits same-side reentry', async () => {
    const baseProbe = makeFixture({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 } })
    const p2Ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(baseProbe.owned.verified, { graceMinutes: 2 }))[0]!
    const sym = p2Ctx.order.symbol
    const side = p2Ctx.order.side
    const openSide = side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
    const closeSide = side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
    const winClosePrice = side === 'LONG' ? '102000000000' : '98000000000'

    const rollingOpenOrder = makeOrder({
      brokerOrderId: 'p2-open-1',
      accountId: baseProbe.accountId,
      symbol: sym,
      side: openSide,
      observedAt: minuteIso(60),
    })
    const rollingCloseOrder = makeOrder({
      brokerOrderId: 'p2-close-1',
      parentBrokerOrderId: 'p2-open-1',
      accountId: baseProbe.accountId,
      symbol: sym,
      side: closeSide,
      observedAt: minuteIso(75),
    })
    const rollingWinFills: readonly Fill[] = [
      makeFill({
        fillId: 'p2-f-open',
        brokerOrderId: 'p2-open-1',
        accountId: baseProbe.accountId,
        symbol: sym,
        side: openSide,
        priceAtoms: '100000000000',
        occurredAt: minuteIso(60),
      }),
      makeFill({
        fillId: 'p2-f-close',
        brokerOrderId: 'p2-close-1',
        accountId: baseProbe.accountId,
        symbol: sym,
        side: closeSide,
        priceAtoms: winClosePrice,
        occurredAt: minuteIso(75),
      }),
    ]

    const fixture = makeFixture({
      minute: 90,
      atr10RangeBpsBySymbol: { QQQ: 80 },
      extraOrders: [rollingOpenOrder, rollingCloseOrder],
    })

    // Reentry gate alone admits same-side reentry after winning round trip.
    const reentryOnlyFlags = resolveBaynFeatureFlagsOverride({ xenonSessionReentryGate: true })
    const reentryOnlyPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: reentryOnlyFlags,
        sessionFills: rollingWinFills,
      }),
    )
    expect(reentryOnlyPlan.orders.some((order) => order.action === 'ENTER' && order.symbol === sym)).toBe(true)

    // Combined with strong rolling gate: blocked (strongest behavior wins).
    const combinedFlags = resolveBaynFeatureFlagsOverride({
      xenonStrongRollingGate: true,
      xenonSessionReentryGate: true,
    })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: combinedFlags,
      sessionFills: rollingWinFills,
    })
    expect(batch.plan.candidates.every((c) => c.status !== JevCandidatePlanStatus.Requested)).toBe(true)
    const target = Result.getOrThrow(
      decideJevEntry(batch.evidence, { featureFlags: combinedFlags, sessionFills: rollingWinFills }),
    )
    expect(target.selectedSymbols).toEqual([])
    expect(target.sessionFills).toEqual(rollingWinFills)
    expect(target.sessionClosedRoundTrips).toBeUndefined()
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      ),
    ).toBe(true)
  })

  test('xenonRetireRollingEntries + strong gate + reentry omits sessionFills, keeps compact round trips, preserves opening entries', async () => {
    const flags = resolveBaynFeatureFlagsOverride({
      xenonRetireRollingEntries: true,
      xenonStrongRollingGate: true,
      xenonSessionReentryGate: true,
    })
    const rollingFixture = makeFixture({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 } })
    const priorFills: readonly Fill[] = [
      makeFill({
        fillId: 'r-open',
        brokerOrderId: 'r-ord-open',
        accountId: rollingFixture.accountId,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        priceAtoms: '100000000000',
        occurredAt: minuteIso(10),
      }),
      makeFill({
        fillId: 'r-close',
        brokerOrderId: 'r-ord-close',
        accountId: rollingFixture.accountId,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        priceAtoms: '99000000000',
        occurredAt: minuteIso(20),
      }),
    ]
    const batch = await runBatch(rollingFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: flags,
      sessionFills: priorFills,
    })
    expect(batch.plan.candidates.every((c) => c.status !== JevCandidatePlanStatus.Requested)).toBe(true)
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags, sessionFills: priorFills }))
    expect(target.selectedSymbols).toEqual([])
    expect(target.sessionFills).toBeUndefined()
    expect(target.sessionClosedRoundTrips).toHaveLength(1)
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
      ),
    ).toBe(true)

    // Opening minute 1 entry is preserved by retire flag, while reentry gate stays active.
    const opening = makeFixture({ minute: 1 })
    const openingOrders = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(opening.owned.verified, { graceMinutes: 2, featureFlags: flags }),
    )
    expect(openingOrders.orders.some((order) => order.action === 'ENTER')).toBe(true)
  })

  test('canceled zero-fill and child protective orders do not count toward rolling baskets or round trips', () => {
    const canceledOrder = makeOrder({
      brokerOrderId: 'canceled-p2',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      quantityAtoms: '10000000000',
      filledQuantityAtoms: '0',
      status: OrderStatus.Canceled,
      observedAt: minuteIso(60),
    })
    const parentOpen = makeOrder({
      brokerOrderId: 'open-1',
      symbol: 'MSFT',
      side: OrderSide.Buy,
      observedAt: minuteIso(1),
    })
    const childStop = makeOrder({
      brokerOrderId: 'stop-1',
      parentBrokerOrderId: 'open-1',
      symbol: 'MSFT',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      observedAt: minuteIso(65),
    })
    const fills: readonly Fill[] = [
      makeFill({
        fillId: 'open-f',
        brokerOrderId: 'open-1',
        symbol: 'MSFT',
        side: OrderSide.Buy,
        occurredAt: minuteIso(1),
      }),
      makeFill({
        fillId: 'stop-f',
        brokerOrderId: 'stop-1',
        symbol: 'MSFT',
        side: OrderSide.Sell,
        occurredAt: minuteIso(65),
      }),
    ]
    expect(
      Result.getOrThrow(
        countPriorRollingP2Baskets({
          fills,
          orders: [canceledOrder, parentOpen, childStop],
          session: { date: sessionDate, openAt },
          currentOriginatingMinute: 90,
          asOf: minuteIso(91),
        }),
      ),
    ).toBe(0)
    const trips = Result.getOrThrow(
      resolveCausalSessionClosedRoundTrips({
        sessionDate,
        cutoffAt: minuteIso(91),
        sessionFills: fills,
      }),
    )
    expect(trips).toHaveLength(1)
    expect(trips[0]?.symbol).toBe('MSFT')
  })

  test('all flags OFF matches omitted baseline and v58 ignores all 5 flags', async () => {
    const fixture = makeFixture({ minute: 45 })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)))
    const omitted = Result.getOrThrow(decideJevEntry(batch.evidence))
    const allOff = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: defaultBaynFeatureFlags }))
    expect(omitted.featureFlags).toBeUndefined()
    expect(omitted.sessionFills).toBeUndefined()
    expect(omitted.sessionClosedRoundTrips).toBeUndefined()
    expect(allOff.featureFlags).toBeUndefined()
    expect(allOff.sessionFills).toBeUndefined()
    expect(allOff.sessionClosedRoundTrips).toBeUndefined()
    expect(allOff.selectedSymbols).toEqual(omitted.selectedSymbols)

    const v58 = makeFixture({ protocolDocument: candidateJevProtocolV58Document, minute: 1 })
    const allFiveOn = resolveBaynFeatureFlagsOverride({
      xenonP2SingleLegPerWindow: true,
      xenonStrongRollingGate: true,
      xenonRetireRollingEntries: true,
      xenonRollingConvictionMode: true,
      xenonSessionReentryGate: true,
    })
    const v58Off = Result.getOrThrow(evaluateXenonPlanWithFullBasket(v58.owned.verified))
    const v58On = Result.getOrThrow(evaluateXenonPlanWithFullBasket(v58.owned.verified, { featureFlags: allFiveOn }))
    expect(v58On).toEqual(v58Off)
  })
})

describe('rolling PAPER entry confirmation', () => {
  test.each([
    { minute: 46, direction: 'long', delta: 50, threshold: 100.03, below: 100.029999 },
    { minute: 47, direction: 'short', delta: -50, threshold: 99.97, below: 99.970001 },
  ])(
    'checks the $direction leg against its original lookback at minute $minute',
    async ({ minute, delta, threshold, below }) => {
      const fixture = makeFixture({ minute, lookbackDeltaBps: delta })
      const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)))
      const target = Result.getOrThrow(decideJevEntry(batch.evidence))
      const symbol = target.selectedSymbols[0]
      if (symbol === undefined) throw new Error('Expected a rolling entry')
      const { snapshot } = fixture
      const barAt = (m: number) => snapshot.bars.find((bar) => bar.symbol === symbol && bar.eventAt === minuteIso(m))!
      const start = barAt(15)
      const current = barAt(minute)
      const check = (...bars: (typeof current)[]) => rollingEntryRejection(target, { ...snapshot, bars })
      expect(rollingEntryRejection(target, snapshot)).toBeUndefined()
      expect(check(start, { ...current, close: threshold })).toBeUndefined()
      expect(check(start, { ...current, close: below })).toContain('3bp')
      expect(check(start, { ...current, close: 100 })).toContain('3bp')
      expect(check(start, { ...current, close: 100 }, { ...current, eventAt: minuteIso(minute + 1) })).toContain('3bp')
      expect(check(barAt(minute - 30), current)).toContain('lacks completed')
      expect(check(start, { ...current, final: false })).toContain('lacks completed')
      expect(check(start, current, current)).toContain('duplicate')
      expect(check({ ...start, close: 0 }, current)).toContain('invalid')
      expect(check(start, { ...current, close: Number.NaN })).toContain('invalid')
    },
  )

  test.each([1, 45])('leaves opening and on-time orders at minute %i alone', async (minute) => {
    const fixture = makeFixture({ minute, lookbackDeltaBps: 20, barVolume: 5_000 })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)))
    const target = Result.getOrThrow(decideJevEntry(batch.evidence))
    expect(target.selectedSymbols.length).toBeGreaterThan(0)
    expect(rollingEntryRejection(target, { ...fixture.snapshot, bars: [] })).toBeUndefined()
  })
})
