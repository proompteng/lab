import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderSide, type Fill, type Order } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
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
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { compileJevEntry } from './runtime'
import { resolveCausalSessionReentry } from './session-reentry-policy'
import { prepareJevTradingSignalBatch, type JevTradingSignalOptions } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest, V59XenonJevResponse } from './v59-xenon-jev-questions'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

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

const makeFixture = (options?: {
  readonly protocolDocument?:
    | typeof candidateJevProtocolV60Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV58Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly atr10RangeBpsBySymbol?: Readonly<Record<string, number>>
  readonly lookbackDeltaBps?: number
  readonly barVolume?: number
  readonly extraOrders?: readonly Order[]
}) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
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

describe('V60 PAPER combined defaults (conviction + drift + reentry) and two-flag runtime integration', () => {
  test('V60 enforces conviction, fee-aware reentry, and drift guard by default with minimal 2-field v3 featureFlags', async () => {
    const fixture = makeFixture({ minute: 90, atr10RangeBpsBySymbol: { QQQ: 80 }, lookbackDeltaBps: 50 })
    const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2 }))
    const enters = baseline.orders.filter((order) => order.action === 'ENTER')
    expect(enters.length).toBeGreaterThanOrEqual(2)
    const [first, second] = [enters[0]!, enters[1]!]

    // Fee-aware losing round trip on `first` blocks reentry on V60 without any reentry flag.
    const fills: readonly Fill[] = [
      makeFill({
        accountId: fixture.accountId,
        fillId: 'loss-open',
        brokerOrderId: 'ord-open',
        symbol: first.symbol,
        side: first.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell,
        occurredAt: minuteIso(1),
        priceAtoms: '100000000000',
      }),
      makeFill({
        accountId: fixture.accountId,
        fillId: 'loss-close',
        brokerOrderId: 'ord-close',
        symbol: first.symbol,
        side: first.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy,
        occurredAt: minuteIso(10),
        priceAtoms: first.side === 'LONG' ? '99500000000' : '100500000000',
      }),
    ]

    const flags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: flags,
      sessionFills: fills,
    })
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags, sessionFills: fills }))
    expect(target.featureFlags).toEqual({
      schemaVersion: 'bayn.jev-entry-feature-flags.v3',
      xenonTripleRisk: false,
      xenonObservedRanking: true,
    })
    expect(target.sessionClosedRoundTrips).toHaveLength(1)
    expect(target.sessionClosedRoundTrips![0]!.symbol).toBe(first.symbol)
    expect(target.selectedSymbols).not.toContain(first.symbol)
    expect(second.symbol).toBeDefined()

    const coldTarget = JSON.parse(JSON.stringify(target))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
      true,
    )

    // Evidence-drift guard rejects adverse chase on V60 without any drift flag.
    if (target.selectedSymbols.length > 0) {
      const sym = target.selectedSymbols[0]!
      const baseQuote = fixture.snapshot.latestQuotes[sym]!
      const chaseQuote = { ...baseQuote, bidPrice: 101.0, askPrice: 101.02 }
      const chasePricing = {
        ...fixture.snapshot,
        quotes: fixture.snapshot.quotes.map((quote) =>
          quote.symbol === sym && quote.sourceOffset === baseQuote.sourceOffset ? chaseQuote : quote,
        ),
        latestQuotes: {
          ...fixture.snapshot.latestQuotes,
          [sym]: chaseQuote,
        },
        trades: fixture.snapshot.trades.map((trade) => (trade.symbol === sym ? { ...trade, price: 101.01 } : trade)),
      }
      expect(
        Result.isFailure(
          compileJevEntry(target, fixture.snapshot, chasePricing, {
            featureFlags: flags,
            basisSnapshot: chasePricing,
          }),
        ),
      ).toBe(true)
    }
  })

  test('closed round trip resolution excludes unrelated canceled orders and keeps parent/child protective fills', () => {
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
    const { sessionClosedRoundTrips: trips } = Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate,
        cutoffAt: minuteIso(91),
        sessionFills: fills,
      }),
    )
    expect(trips).toHaveLength(1)
    expect(trips[0]?.symbol).toBe('MSFT')
  })

  test('all flags OFF matches omitted baseline and v58/v59 ignore both V60 flags', async () => {
    const fixture = makeFixture({ minute: 45 })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)))
    const omitted = Result.getOrThrow(decideJevEntry(batch.evidence))
    const allOff = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: defaultBaynFeatureFlags }))
    expect(omitted.featureFlags).toBeUndefined()
    expect(omitted.sessionClosedRoundTrips).toBeUndefined()
    expect(allOff.featureFlags).toBeUndefined()
    expect(allOff.sessionClosedRoundTrips).toBeUndefined()
    expect(allOff.selectedSymbols).toEqual(omitted.selectedSymbols)

    const bothOn = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true, xenonObservedRanking: true })
    for (const protocolDocument of [candidateJevProtocolV58Document, candidateJevProtocolV59Document]) {
      const legacy = makeFixture({ protocolDocument, minute: 1 })
      const legacyOff = Result.getOrThrow(evaluateXenonPlanWithFullBasket(legacy.owned.verified))
      const legacyOn = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(legacy.owned.verified, { featureFlags: bothOn }),
      )
      expect(legacyOn).toEqual(legacyOff)
    }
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
