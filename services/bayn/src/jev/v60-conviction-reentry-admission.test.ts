import { describe, expect, test } from 'bun:test'
import { Clock, Effect, Layer, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import { BrokerRead } from '../broker/alpaca/model'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import {
  Authority,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  type Fill,
  type Order,
} from '../execution/contracts'
import { legacyFillSchemaVersion, legacyOrderV2SchemaVersion } from '../execution/legacy-wire'
import { makeV8PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import {
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlags,
} from '../feature-flags/catalog'
import { BaynFeatureFlagsService } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from '../observe-composition/decision-builder'
import {
  compileObserveStrategyDecision,
  prepareExecutionSessionBinding,
} from '../observe-composition/decision-builder/entry-observation'
import {
  accountId as harnessAccountId,
  reconciliationResultAt,
} from '../observe-composition/observe-composition-harness.test-support'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { strictParseOptions } from '../schemas'
import { makeJevStrategyRuntime } from '../strategy'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  makeJevBatchPlan,
  makeJevBatchResult,
} from './batch'
import { JevBatchStore } from './batch-evaluation'
import { JevClient } from './client'
import type { JevFailure } from './contract'
import { decideJevEntry, JevEntryTargetSchema, prepareJevDecisionEvidence } from './decision'
import { entryInferenceFixtureLayer } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { loadNativeEntryObservation } from './runtime'
import type { SessionStoppedSide } from './session-stop-cooldown'
import {
  prepareJevTradingSignalBatch,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatchEvidence,
  reproducePreparedJevTradingSignalBatchEvidence,
  type JevTradingSignalOptions,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import type { V59XenonJevRequest, V59XenonJevResponse } from './v59-xenon-jev-questions'
import { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const minuteIso = (minute: number, extraMs = 0) => new Date(openMs + minute * 60_000 + extraMs).toISOString()

const PAPER_ACCOUNT_EQUITY_MICROS = '93005280000'
const PAPER_ACCOUNT_BP_MICROS = '372021120000'

const tripleRiskFlags = resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true })

const weakConvictionOverrides = {
  catalyst: 0.4,
  excursion: 0.45,
  scoreProbs: { '0': 0.1, '1': 0.25, '2': 0.45, '3': 0.15, '4': 0.05 },
}

const makeFill = (overrides: {
  readonly fillId: string
  readonly brokerOrderId?: string
  readonly accountId?: string
  readonly symbol: string
  readonly side: OrderSide
  readonly shares: string
  readonly priceMicros: string
  readonly feeMicros?: string
  readonly occurredAt: string
}): Fill => ({
  schemaVersion: legacyFillSchemaVersion,
  accountId: overrides.accountId ?? harnessAccountId,
  fillId: overrides.fillId,
  brokerOrderId: overrides.brokerOrderId ?? `order-${overrides.fillId}`,
  clientOrderId: `client-${overrides.brokerOrderId ?? `order-${overrides.fillId}`}`,
  symbol: overrides.symbol,
  side: overrides.side,
  quantityAtoms: (BigInt(overrides.shares) * quantityScale).toString(),
  priceAtoms: (BigInt(overrides.priceMicros) * 1_000n).toString(),
  feeMicros: overrides.feeMicros ?? '0',
  occurredAt: overrides.occurredAt,
})

const makeOrder = (overrides: {
  readonly brokerOrderId: string
  readonly parentBrokerOrderId?: string
  readonly accountId?: string
  readonly symbol: string
  readonly side: OrderSide
  readonly orderType?: OrderType
  readonly shares?: string
  readonly filledShares?: string
  readonly status?: OrderStatus
  readonly observedAt: string
}): Order => {
  const shares = overrides.shares ?? '100'
  const filledShares = overrides.filledShares ?? shares
  const quantityAtoms = (BigInt(shares) * quantityScale).toString()
  const filledQuantityAtoms = (BigInt(filledShares) * quantityScale).toString()
  const orderType = overrides.orderType ?? OrderType.Limit
  return {
    schemaVersion: legacyOrderV2SchemaVersion,
    accountId: overrides.accountId ?? harnessAccountId,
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
    status:
      overrides.status ??
      (filledShares === shares
        ? OrderStatus.Filled
        : filledShares === '0'
          ? OrderStatus.Canceled
          : OrderStatus.PartiallyFilled),
    observedAt: overrides.observedAt,
  }
}

interface FixtureOptions {
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute?: number
  readonly shortAllowed?: boolean
  readonly trending?: boolean
  readonly decliningP2?: boolean
  readonly flatWithDrift?: 'up' | 'down'
  readonly barVolume?: number
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  readonly extraOrders?: readonly Order[]
  readonly heldSymbol?: string
  readonly heldQuantityAtoms?: string
  readonly heldPriceMicros?: string
  readonly xenonFilledSymbols?: readonly string[]
  readonly initialHalfSpreadUsd?: number
  readonly quoteSizeSymbols?: ReadonlySet<string>
}

const makeFixture = (options?: FixtureOptions) => {
  const minute = options?.minute ?? 90
  const document = options?.protocolDocument ?? candidateJevProtocolV60Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const shortAllowed = options?.shortAllowed ?? true
  const trending = options?.trending ?? true
  const decliningP2 = options?.decliningP2 ?? false
  const flatWithDrift = options?.flatWithDrift
  const quotePriceUsd = decliningP2 ? 100.0 : 100.2
  const observedAt = minuteIso(minute + 1, 1_000)
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS

  const positions =
    options?.heldSymbol === undefined
      ? []
      : (() => {
          const qty = BigInt(options.heldQuantityAtoms ?? (10n * quantityScale).toString())
          const price = BigInt(options.heldPriceMicros ?? '100200000')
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
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
    positionsObservedAt: observedAt,
    orders: [...basePortfolio.brokerState.orders, ...extraOrders],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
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
      ...(options?.sessionStoppedSides === undefined || options.sessionStoppedSides.length === 0
        ? {}
        : { sessionStoppedSides: [...options.sessionStoppedSides] }),
    }),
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
    let close = quotePriceUsd
    let openPx = bar.open
    if (decliningP2) {
      close = barMinute <= origin - 30 ? 100.4 : 100.0
      openPx = close
    } else if (flatWithDrift !== undefined) {
      const sign = flatWithDrift === 'up' ? 1 : -1
      const symIdx = query.candidateSymbols.indexOf(bar.symbol)
      const spread = (symIdx - 8) * 0.05
      openPx = 100.0
      close = Number((100.0 + sign * Math.max(0, barMinute) * 0.01 + (barMinute === 0 ? spread : 0)).toFixed(4))
      if (barMinute === minute) close = Number((100.0 + sign * 29 * 0.01).toFixed(4))
    } else {
      close = Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2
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
      volume: options?.barVolume ?? 50_000,
    }
  })
  const halfSpreadUsd = options?.initialHalfSpreadUsd ?? 0.02
  const rawQuotes = raw.quotes.map((quote) => {
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    const size = options?.quoteSizeSymbols?.has(quote.symbol) ? 10_000 : 5_000
    return {
      ...quote,
      bidPrice: Number((px - halfSpreadUsd).toFixed(2)),
      askPrice: Number((px + halfSpreadUsd).toFixed(2)),
      bidSize: size,
      askSize: size,
    }
  })
  const rawTrades = raw.trades.map((trade) => {
    const px =
      flatWithDrift !== undefined
        ? Number((100.0 + (flatWithDrift === 'up' ? 1 : -1) * 29 * 0.01).toFixed(2))
        : quotePriceUsd
    return { ...trade, price: px }
  })
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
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
      ...(options?.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { snapshot, observation, owned, portfolio, protocol, accountId, observedAt, draft }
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
  const calledSymbols: string[] = []
  const client = Layer.succeed(JevClient, {
    evaluate: (req) =>
      Effect.gen(function* () {
        const requestHash = Result.getOrThrow(canonicalHashV1Result(req))
        const stateSymbol = (req as { state?: Record<string, unknown> }).state?.['symbol']
        const symbol = typeof stateSymbol === 'string' ? stateSymbol : ''
        calledSymbols.push(symbol)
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
        if (evalRes._tag === 'Success') calledSymbols.push(candidate.symbol)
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
    calledSymbols,
    evidence: {
      observation: fixture.observation.payload,
      batchPlan: JSON.parse(JSON.stringify(plan)) as typeof plan,
      batchResult,
      decidedAt,
    },
  }
}

const requestedSymbols = (plan: {
  readonly candidates: readonly { readonly status: JevCandidatePlanStatus; readonly symbol: string }[]
}) => plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested).map((c) => c.symbol)

const makeGrossWinNetLossFills = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly accountId: string
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix?: string
}): readonly Fill[] => {
  const sfx = input.suffix ?? 'gwnl'
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  // 100 sh @ $100.000 -> $100.001: gross +$0.10 (+100_000 micros), modeled fees -$0.24 (-240_000), net -$0.14 (-140_000).
  return [
    makeFill({
      fillId: `${sfx}-open`,
      brokerOrderId: `${sfx}-open-order`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: openSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100000000' : '100001000',
      occurredAt: input.openedAt,
    }),
    makeFill({
      fillId: `${sfx}-close`,
      brokerOrderId: `${sfx}-close-order`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: closeSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100001000' : '100000000',
      occurredAt: input.closedAt,
    }),
  ]
}

const makeWinFills = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly accountId: string
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const openSide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const closeSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  return [
    makeFill({
      fillId: `${input.suffix}-open`,
      brokerOrderId: `${input.suffix}-open-order`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: openSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '100000000' : '101000000',
      occurredAt: input.openedAt,
    }),
    makeFill({
      fillId: `${input.suffix}-close`,
      brokerOrderId: `${input.suffix}-close-order`,
      accountId: input.accountId,
      symbol: input.symbol,
      side: closeSide,
      shares: '100',
      priceMicros: input.side === 'LONG' ? '101000000' : '100000000',
      occurredAt: input.closedAt,
    }),
  ]
}

describe('V60 upstream stopped and reentry suppression', () => {
  test('a retained opening batch cannot supply answers for different requests on the same four symbols', async () => {
    const fixture = makeFixture({
      minute: 1,
      shortAllowed: true,
      trending: true,
      initialHalfSpreadUsd: 0.01,
      quoteSizeSymbols: new Set(['AAPL', 'INTC', 'NVDA', 'QQQ']),
    })
    const observed = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true })
    const batch = await runBatch(fixture, (_symbol, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: observed,
    })
    const staticPlan = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, batch.plan.expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: tripleRiskFlags,
      }),
    ).plan
    expect(requestedSymbols(batch.plan)).toHaveLength(4)
    expect(requestedSymbols(batch.plan)).toEqual(requestedSymbols(staticPlan))
    expect(batch.plan.batchId).not.toBe(staticPlan.batchId)
    const retained = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
    for (const evidence of [retained, batch.evidence]) {
      expect(Result.getOrThrow(decideJevEntry(evidence, { featureFlags: observed })).selectedSymbols).toHaveLength(1)
      expect(Result.isFailure(decideJevEntry(evidence, { featureFlags: tripleRiskFlags }))).toBe(true)
    }
  })

  test('P2_MID LONG stopped candidate with shortAllowed=true is excluded before Jev across consecutive grace ticks and surviving legs fund at 3x', async () => {
    const probe = makeFixture({ minute: 90, shortAllowed: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    expect(planned.length).toBeGreaterThanOrEqual(3)
    const stoppedLeg = planned[0]!
    const weakPeer = planned[1]!
    const strongPeer = planned[2]!

    for (const tickMinute of [90, 91]) {
      const stoppedAt = minuteIso(50)
      const fixture = makeFixture({
        minute: tickMinute,
        shortAllowed: true,
        sessionStoppedSides: [{ symbol: stoppedLeg.order.symbol, side: 'LONG', stoppedAt }],
      })
      const batch = await runBatch(
        fixture,
        (sym, req) =>
          Effect.succeed(makeV59Response(req, sym === weakPeer.order.symbol ? weakConvictionOverrides : undefined)),
        { featureFlags: tripleRiskFlags },
      )
      expect(requestedSymbols(batch.plan)).not.toContain(stoppedLeg.order.symbol)
      expect(batch.calledSymbols).not.toContain(stoppedLeg.order.symbol)
      const excluded = batch.plan.candidates.find((c) => c.symbol === stoppedLeg.order.symbol)
      expect(excluded?.status).toBe(JevCandidatePlanStatus.Excluded)
      if (excluded?.status === JevCandidatePlanStatus.Excluded) {
        expect(excluded.reason).toBe(JevEntryExclusion.PostStopCooldown)
      }
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: tripleRiskFlags }))
      expect(target.selectedSymbols).toEqual([strongPeer.order.symbol])
      expect(target.targetWeights[strongPeer.order.symbol]!).toBeGreaterThan(0.5)
      expect(target.entryPlanRejections[stoppedLeg.order.symbol]).toBeUndefined()
      expect(target.entryPlanRejections[weakPeer.order.symbol]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    }
  })

  test('P2_MID SHORT stopped candidate is excluded before Jev and surviving SHORT legs fund', async () => {
    const probe = makeFixture({ minute: 180, shortAllowed: true, decliningP2: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    expect(planned.length).toBeGreaterThanOrEqual(2)
    expect(planned.every((c) => c.order.side === 'SHORT')).toBe(true)
    const stoppedLeg = planned[0]!
    const survivingLeg = planned[1]!

    const fixture = makeFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      sessionStoppedSides: [{ symbol: stoppedLeg.order.symbol, side: 'SHORT', stoppedAt: minuteIso(120) }],
    })
    const batch = await runBatch(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    expect(requestedSymbols(batch.plan)).not.toContain(stoppedLeg.order.symbol)
    expect(batch.calledSymbols).not.toContain(stoppedLeg.order.symbol)
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: tripleRiskFlags }))
    expect(target.selectedSymbols).toEqual([survivingLeg.order.symbol])
    expect(target.targetWeights[survivingLeg.order.symbol]!).toBeLessThan(0)
    expect(target.entryPlanRejections[stoppedLeg.order.symbol]).toBeUndefined()
  })

  test('F1_MEGA_HEDGE stopped on SHORT substitutes the next liquid mega hedge before Jev', async () => {
    const probe = makeFixture({ minute: 1, shortAllowed: true, trending: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const hedgeLeg = planned.find((c) => c.order.tag === 'F1_MEGA_HEDGE')
    expect(hedgeLeg).toBeDefined()

    const fixture = makeFixture({
      minute: 1,
      shortAllowed: true,
      trending: true,
      sessionStoppedSides: [
        { symbol: hedgeLeg!.order.symbol, side: hedgeLeg!.order.side, stoppedAt: minuteIso(0, 30_000) },
      ],
    })
    const batch = await runBatch(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    expect(requestedSymbols(batch.plan)).not.toContain(hedgeLeg!.order.symbol)
    expect(batch.calledSymbols).not.toContain(hedgeLeg!.order.symbol)
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: tripleRiskFlags }))
    expect(target.selectedSymbols).toHaveLength(1)
    expect(target.selectedSymbols[0]).not.toBe(hedgeLeg!.order.symbol)

    const options = { featureFlags: tripleRiskFlags }
    const original = Result.getOrThrow(
      prepareJevTradingSignalBatch(probe.owned, batch.plan.expiresAt, JevBatchPlanVersion.V8, options),
    )
    const stopped = original.plan.candidates.find((candidate) => candidate.symbol === hedgeLeg!.order.symbol)!
    if (stopped.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected an original hedge request')
    expect(
      Result.isFailure(reproduceJevRequestFromObservation(stopped.request, fixture.observation.payload, options)),
    ).toBe(true)

    // A correctly sealed pre-substitution V59-style plan must not replay as V60.
    const { batchId: _, ...material } = batch.plan
    const legacy = Result.getOrThrow(
      makeJevBatchPlan({
        ...material,
        candidates: material.candidates.map((candidate) => {
          if (candidate.symbol === stopped.symbol)
            return {
              symbol: candidate.symbol,
              status: JevCandidatePlanStatus.Excluded,
              reason: JevEntryExclusion.PostStopCooldown,
              message: 'Symbol is within its post-stop cooldown window for planned SHORT direction',
            }
          if (candidate.symbol === target.selectedSymbols[0])
            return {
              symbol: candidate.symbol,
              status: JevCandidatePlanStatus.Excluded,
              reason: JevEntryExclusion.DeterministicSignal,
              message: 'No Xenon v2d candidate leg for this window',
            }
          return candidate
        }),
      }),
    )
    expect(Result.isFailure(reproduceJevTradingSignalBatchEvidence(fixture.observation.payload, legacy, options))).toBe(
      true,
    )
  })

  test('F3_W1A stopped LONG leg with shortAllowed=true is excluded before Jev and runner-up pairs cleanly', async () => {
    const probe = makeFixture({ minute: 1, shortAllowed: true, trending: false })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const longs = planned.filter((c) => c.order.side === 'LONG')
    expect(longs).toHaveLength(2)
    const stoppedLong = longs[0]!
    const runnerUpLong = longs[1]!

    const fixture = makeFixture({
      minute: 1,
      shortAllowed: true,
      trending: false,
      sessionStoppedSides: [{ symbol: stoppedLong.order.symbol, side: 'LONG', stoppedAt: minuteIso(0, 30_000) }],
    })
    const batch = await runBatch(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    const excluded = batch.plan.candidates.find((c) => c.symbol === stoppedLong.order.symbol)
    expect(excluded?.status).toBe(JevCandidatePlanStatus.Excluded)
    if (excluded?.status === JevCandidatePlanStatus.Excluded) {
      expect(excluded.reason).toBe(JevEntryExclusion.PostStopCooldown)
    }
    expect(batch.calledSymbols).not.toContain(stoppedLong.order.symbol)
    expect(requestedSymbols(batch.plan)).toContain(runnerUpLong.order.symbol)
  })

  test('opposite valid SHORT direction remains unaffected after LONG stop when no losing round trip blocks it', async () => {
    const probe = makeFixture({ minute: 180, shortAllowed: true, decliningP2: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const targetSym = planned[0]!.order.symbol
    expect(planned[0]!.order.side).toBe('SHORT')

    const fixture = makeFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      sessionStoppedSides: [{ symbol: targetSym, side: 'LONG', stoppedAt: minuteIso(120) }],
    })
    const batch = await runBatch(fixture, (_sym, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    expect(requestedSymbols(batch.plan)).toContain(targetSym)
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: tripleRiskFlags }))
    expect(target.selectedSymbols).toEqual([targetSym])
    expect(target.targetWeights[targetSym]!).toBeLessThan(0)
  })

  const requestedShortPeers = async (
    fixture: ReturnType<typeof makeFixture>,
    featureFlags: BaynFeatureFlags,
    options?: JevTradingSignalOptions,
  ) => {
    const requestedEligibility: string[][] = []
    await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: fixture.draft.identity.cycleId,
          authorityGenerationHash: fixture.observation.payload.authorityGenerationHash,
          protocol: fixture.protocol,
          portfolio: fixture.portfolio,
          xenonHistory: fixture.observation.payload.xenonHistory!,
        },
        fixture.snapshot.manifest.rangeEndAt,
        Effect.succeed(fixture.snapshot),
        (symbols) => {
          requestedEligibility.push([...symbols])
          return Effect.succeed(fixture.observation.payload.equityShortEligibility!)
        },
        undefined,
        { ...options, featureFlags },
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
      ),
    )
    return requestedEligibility.flat()
  }

  test('P2 borrow preflight skips a losing short even when the replacement search expands the sector', async () => {
    const fixture = makeFixture({ minute: 180, shortAllowed: true, decliningP2: true })
    const [loser] = Result.getOrThrow(xenonEntryOrdersWithFeatures(fixture.owned.verified, { graceMinutes: 2 }))
    expect(loser!.order.side).toBe('SHORT')
    const sessionFills = makeGrossWinNetLossFills({
      symbol: loser!.order.symbol,
      side: 'SHORT',
      accountId: fixture.accountId,
      openedAt: minuteIso(120),
      closedAt: minuteIso(179),
    })
    for (const featureFlags of [
      tripleRiskFlags,
      resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true }),
    ]) {
      const peers = await requestedShortPeers(fixture, featureFlags, { sessionFills })
      expect(peers.length).toBeGreaterThan(0)
      expect(peers).not.toContain(loser!.order.symbol)
    }
  })

  test('observed P2 preflight can replace a blocked SHORT with any eligible peer, including megacaps', async () => {
    const fixture = makeFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      sessionStoppedSides: [{ symbol: 'AAPL', side: 'SHORT', stoppedAt: minuteIso(170) }],
    })
    const peers = await requestedShortPeers(
      fixture,
      resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true }),
    )
    expect(peers).toContain('MSFT')
    expect(peers).toContain('NVDA')
    expect(peers).toContain('QQQ')
    expect(peers).not.toContain('AAPL')
    expect(new Set(peers).size).toEqual(peers.length)
  })

  test('loadNativeEntryObservation on V60 skips short eligibility fetch for LONG-stopped candidate during LONG window', async () => {
    const probe = makeFixture({ minute: 90, shortAllowed: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    expect(planned.every((c) => c.order.side === 'LONG')).toBe(true)
    const stoppedSym = planned[0]!.order.symbol
    const fixture = makeFixture({
      minute: 90,
      shortAllowed: true,
      sessionStoppedSides: [{ symbol: stoppedSym, side: 'LONG', stoppedAt: minuteIso(50) }],
    })
    expect(await requestedShortPeers(fixture, tripleRiskFlags)).not.toContain(stoppedSym)
  })

  test('fee-adjusted timed loss blocks reentry before Jev on V60 with either risk budget, persists round trips, and cold replay rejects tampering', async () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    expect(planned.length).toBeGreaterThanOrEqual(3)
    const loser = planned[0]!
    const weakPeer = planned[1]!
    const strongPeer = planned[2]!
    const fills = makeGrossWinNetLossFills({
      symbol: loser.order.symbol,
      side: loser.order.side,
      accountId: probe.accountId,
      openedAt: minuteIso(20),
      closedAt: minuteIso(50),
    })

    for (const flags of [tripleRiskFlags, defaultBaynFeatureFlags]) {
      const fixture = makeFixture({ minute: 90, shortAllowed: false })
      const batch = await runBatch(
        fixture,
        (sym, req) =>
          Effect.succeed(makeV59Response(req, sym === weakPeer.order.symbol ? weakConvictionOverrides : undefined)),
        { featureFlags: flags, sessionFills: fills },
      )
      expect(requestedSymbols(batch.plan)).not.toContain(loser.order.symbol)
      expect(batch.calledSymbols).not.toContain(loser.order.symbol)
      const excluded = batch.plan.candidates.find((c) => c.symbol === loser.order.symbol)
      expect(excluded?.status).toBe(JevCandidatePlanStatus.Excluded)
      if (excluded?.status === JevCandidatePlanStatus.Excluded) {
        expect(excluded.reason).toBe(JevEntryExclusion.DeterministicSignal)
      }

      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags, sessionFills: fills }))
      const retained = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
      expect(Result.isFailure(decideJevEntry(retained, { featureFlags: flags }))).toBe(true)
      expect(Result.isFailure(decideJevEntry(batch.evidence, { featureFlags: flags }))).toBe(true)
      expect(
        Result.getOrThrow(
          decideJevEntry(retained, {
            featureFlags: flags,
            sessionClosedRoundTrips: target.sessionClosedRoundTrips!,
          }),
        ),
      ).toEqual(target)
      expect(target.selectedSymbols).toEqual([strongPeer.order.symbol])
      expect(target.entryPlanRejections[weakPeer.order.symbol]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
      expect(target.sessionClosedRoundTrips).toEqual([
        {
          symbol: loser.order.symbol,
          side: loser.order.side,
          netPnlMicros: '-140000',
          closedAt: minuteIso(50),
        },
      ])

      const coldTarget = JSON.parse(JSON.stringify(target)) as Record<string, unknown>
      expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(coldTarget))).toBe(
        true,
      )
      // Tampering to gross gain fails closed.
      const tamperedGross = {
        ...coldTarget,
        sessionClosedRoundTrips: [
          {
            symbol: loser.order.symbol,
            side: loser.order.side,
            netPnlMicros: '100000',
            closedAt: minuteIso(50),
          },
        ],
      }
      expect(
        Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tamperedGross)),
      ).toBe(true)
      // Dropping sessionClosedRoundTrips fails closed.
      const droppedTrips = { ...coldTarget }
      delete droppedTrips['sessionClosedRoundTrips']
      expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(droppedTrips))).toBe(
        true,
      )
      // Batch cold replay with matching sessionFills succeeds.
      expect(
        Result.isSuccess(
          reproduceJevTradingSignalBatchEvidence(
            JSON.parse(JSON.stringify(fixture.observation.payload)),
            JSON.parse(JSON.stringify(batch.plan)),
            { featureFlags: flags, sessionFills: fills },
          ),
        ),
      ).toBe(true)
    }
  })

  test('an unfinished close cannot look like a first entry, even when the final fill lands at the observation cut', async () => {
    const fixture = makeFixture({ minute: 90, shortAllowed: false })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(fixture.owned.verified, { graceMinutes: 2 }))
    const { symbol, side } = planned[0]!.order
    const [open, close] = makeGrossWinNetLossFills({
      symbol,
      side,
      accountId: fixture.accountId,
      openedAt: minuteIso(20),
      closedAt: minuteIso(90),
    })
    const partial = { ...close!, quantityAtoms: (99n * quantityScale).toString() }
    const last = { ...close!, fillId: 'last', quantityAtoms: quantityScale.toString(), occurredAt: fixture.observedAt }
    for (const sessionFills of [
      [open!, partial],
      [last, partial, open!],
    ]) {
      const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)), { sessionFills })
      expect(batch.calledSymbols).not.toContain(symbol)
      expect(batch.calledSymbols).toContain(planned[1]!.order.symbol)
      const admitted = batch.plan.sessionReentry
      expect(admitted).toEqual({ sessionClosedRoundTrips: [], sessionIncompleteSymbols: [symbol] })
      const resumed = Result.getOrThrow(reproducePreparedJevTradingSignalBatchEvidence(batch.prepared, admitted))
      expect(resumed.preparedPlan).toBe(batch.prepared.preparedPlan)
      expect(
        Result.isFailure(
          reproducePreparedJevTradingSignalBatchEvidence(batch.prepared, {
            ...admitted,
            sessionIncompleteSymbols: [],
          }),
        ),
      ).toBe(true)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { sessionFills }))
      expect(target.selectedSymbols).not.toContain(symbol)
      expect(target.selectedSymbols).toHaveLength(1)
      expect(
        Result.isSuccess(
          Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
        ),
      ).toBe(true)
    }
  })

  test('winning own side unaffected, opposite side blocked after win, 3rd entry blocked after 2 wins', async () => {
    const longProbe = makeFixture({ minute: 90, shortAllowed: false })
    const longPlanned = Result.getOrThrow(xenonEntryOrdersWithFeatures(longProbe.owned.verified, { graceMinutes: 2 }))
    const sym = longPlanned[0]!.order.symbol
    const oneWinFills = makeWinFills({
      symbol: sym,
      side: 'LONG',
      accountId: longProbe.accountId,
      openedAt: minuteIso(10),
      closedAt: minuteIso(30),
      suffix: 'win1',
    })

    // 1 winning LONG close -> same-side LONG P2_MID still requested and funded at V60 3x.
    const longFixture = makeFixture({ minute: 90, shortAllowed: false })
    const longBatch = await runBatch(longFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
      sessionFills: oneWinFills,
    })
    expect(requestedSymbols(longBatch.plan)).toContain(sym)
    const longTarget = Result.getOrThrow(
      decideJevEntry(longBatch.evidence, {
        featureFlags: tripleRiskFlags,
        sessionFills: oneWinFills,
      }),
    )
    expect(longTarget.selectedSymbols).toEqual([sym])
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(longTarget))),
      ),
    ).toBe(true)

    // 1 winning LONG close -> opposite-side SHORT P2_MID blocked BEFORE Jev!
    const shortFixture = makeFixture({ minute: 180, shortAllowed: true, decliningP2: true })
    const shortBatch = await runBatch(shortFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
      sessionFills: oneWinFills,
    })
    expect(requestedSymbols(shortBatch.plan)).not.toContain(sym)
    expect(shortBatch.calledSymbols).not.toContain(sym)
    const shortTarget = Result.getOrThrow(
      decideJevEntry(shortBatch.evidence, {
        featureFlags: tripleRiskFlags,
        sessionFills: oneWinFills,
      }),
    )
    expect(shortTarget.selectedSymbols[0]).not.toBe(sym)

    // 2 winning LONG closes -> 3rd LONG entry blocked BEFORE Jev!
    const twoWinFills = [
      ...oneWinFills,
      ...makeWinFills({
        symbol: sym,
        side: 'LONG',
        accountId: longProbe.accountId,
        openedAt: minuteIso(40),
        closedAt: minuteIso(60),
        suffix: 'win2',
      }),
    ]
    const thirdBatch = await runBatch(longFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
      sessionFills: twoWinFills,
    })
    expect(requestedSymbols(thirdBatch.plan)).not.toContain(sym)
    expect(thirdBatch.calledSymbols).not.toContain(sym)
    const thirdTarget = Result.getOrThrow(
      decideJevEntry(thirdBatch.evidence, {
        featureFlags: tripleRiskFlags,
        sessionFills: twoWinFills,
      }),
    )
    expect(thirdTarget.selectedSymbols[0]).not.toBe(sym)
  })

  test('canceled zero-fill orders invent no closed round trips and do not block candidate', async () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const sym = planned[0]!.order.symbol
    const canceledOrder = makeOrder({
      brokerOrderId: 'canceled-zero-fill-1',
      symbol: sym,
      side: OrderSide.Buy,
      shares: '100',
      filledShares: '0',
      status: OrderStatus.Canceled,
      observedAt: minuteIso(40),
    })
    const zeroQtyFill = makeFill({
      fillId: 'zero-qty-fill',
      brokerOrderId: 'canceled-zero-fill-1',
      accountId: probe.accountId,
      symbol: sym,
      side: OrderSide.Buy,
      shares: '0',
      priceMicros: '100000000',
      occurredAt: minuteIso(40),
    })
    const fixture = makeFixture({ minute: 90, shortAllowed: false, extraOrders: [canceledOrder] })
    const batch = await runBatch(fixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
      sessionFills: [zeroQtyFill],
    })
    expect(requestedSymbols(batch.plan)).toContain(sym)
    const target = Result.getOrThrow(
      decideJevEntry(batch.evidence, {
        featureFlags: tripleRiskFlags,
        sessionFills: [zeroQtyFill],
      }),
    )
    expect(target.selectedSymbols).toEqual([sym])
    expect(target.sessionClosedRoundTrips).toBeUndefined()
  })

  test('same-window continuation keeps loser excluded and same-window early stop-out suppresses re-request at minute 91', async () => {
    const probe = makeFixture({ minute: 90, shortAllowed: false })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    expect(planned.length).toBeGreaterThanOrEqual(3)
    const leg1 = planned[0]!
    const leg2 = planned[1]!
    const leg3 = planned[2]!

    // Continuation: leg1 held LONG from minute 90, leg3 had prior losing round trip -> leg3 excluded, leg2 funded.
    const leg3LossFills = makeGrossWinNetLossFills({
      symbol: leg3.order.symbol,
      side: leg3.order.side,
      accountId: probe.accountId,
      openedAt: minuteIso(10),
      closedAt: minuteIso(40),
      suffix: 'cont-loss',
    })
    const contFixture = makeFixture({
      minute: 91,
      shortAllowed: false,
      heldSymbol: leg1.order.symbol,
      heldQuantityAtoms: (10n * quantityScale).toString(),
      heldPriceMicros: '100200000',
      xenonFilledSymbols: [leg1.order.symbol],
      extraOrders: [
        {
          ...makeOrder({
            brokerOrderId: 'continuation-protective-stop',
            accountId: probe.accountId,
            symbol: leg1.order.symbol,
            side: OrderSide.Sell,
            orderType: OrderType.StopLimit,
            shares: '10',
            filledShares: '0',
            status: OrderStatus.New,
            observedAt: minuteIso(92, 1_000),
          }),
          intentId: 'c'.repeat(64),
        },
      ],
    })
    const contBatch = await runBatch(contFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
      sessionFills: leg3LossFills,
    })
    expect(requestedSymbols(contBatch.plan)).not.toContain(leg3.order.symbol)
    expect(contBatch.calledSymbols).not.toContain(leg3.order.symbol)
    expect(requestedSymbols(contBatch.plan)).toContain(leg2.order.symbol)
    const contTarget = Result.getOrThrow(
      decideJevEntry(contBatch.evidence, {
        featureFlags: tripleRiskFlags,
        sessionFills: leg3LossFills,
      }),
    )
    expect(contTarget.selectedSymbols).toEqual([leg2.order.symbol])
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(contTarget))),
      ),
    ).toBe(true)

    // Same-window early stop-out: leg1 filled at minute 90 and stopped at a loss at 90:40, now flat at minute 91.
    const earlyStopFixture = makeFixture({
      minute: 91,
      shortAllowed: false,
      sessionStoppedSides: [{ symbol: leg1.order.symbol, side: leg1.order.side, stoppedAt: minuteIso(90, 40_000) }],
    })
    const earlyStopBatch = await runBatch(earlyStopFixture, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    expect(requestedSymbols(earlyStopBatch.plan)).not.toContain(leg1.order.symbol)
    expect(earlyStopBatch.calledSymbols).not.toContain(leg1.order.symbol)
    const earlyStopTarget = Result.getOrThrow(
      decideJevEntry(earlyStopBatch.evidence, { featureFlags: tripleRiskFlags }),
    )
    expect(earlyStopTarget.selectedSymbols[0]).not.toBe(leg1.order.symbol)
  })

  test('compileObserveStrategyDecision enforces late fee-adjusted loss block and reentry error fail-closed on V60', async () => {
    const fx = makeFixture({ minute: 90, shortAllowed: false })
    const baselineBatch = await runBatch(fx, (_s, req) => Effect.succeed(makeV59Response(req)), {
      featureFlags: tripleRiskFlags,
    })
    const selectedTarget = Result.getOrThrow(decideJevEntry(baselineBatch.evidence, { featureFlags: tripleRiskFlags }))
    const selectedSymbol = selectedTarget.selectedSymbols[0]!
    const selectedPlan = selectedTarget.exitPolicy.plans[selectedSymbol]!
    const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
    const strategy = makeJevStrategyRuntime(fx.protocol, provenance)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const evaluatedAt = fx.observedAt
    const evaluatedAtMs = Date.parse(evaluatedAt)
    const refreshedAt = new Date(evaluatedAtMs + 250).toISOString()

    const runCompile = async (opts: {
      readonly flags: BaynFeatureFlags
      readonly initialError?: { readonly _tag: 'SessionReentryError'; readonly message: string }
      readonly refreshedError?: { readonly _tag: 'SessionReentryError'; readonly message: string }
      readonly refreshedFills?: readonly Fill[]
    }) => {
      const testCycle = Schema.decodeUnknownSync(
        AutonomousCycleSchema,
        strictParseOptions,
      )({
        ...nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, harnessAccountId, 'a'.repeat(64)),
        state: CycleState.Active,
        bindings: {},
        stateVersion: 1,
        createdAt: evaluatedAt,
        updatedAt: evaluatedAt,
      })
      const initialRecBase = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
      const initialRec = {
        ...initialRecBase,
        riskContext: {
          ...initialRecBase.riskContext,
          tradingDate: sessionDate,
          sessionDrawdown: {
            highWaterEquityMicros: initialRecBase.brokerState.account.equityMicros,
            maxDrawdownBpsFloor: 0,
            priorDenial: false,
          },
        },
        ...(opts.initialError === undefined ? {} : { sessionClosedRoundTripsError: opts.initialError }),
      }
      const refreshedRecBase = reconciliationResultAt(refreshedAt, 0, 0, [], [], Authority.Execution)
      const refreshedRec = {
        ...refreshedRecBase,
        riskContext: {
          ...refreshedRecBase.riskContext,
          tradingDate: sessionDate,
          sessionDrawdown: {
            highWaterEquityMicros: refreshedRecBase.brokerState.account.equityMicros,
            maxDrawdownBpsFloor: 0,
            priorDenial: false,
          },
        },
        ...(opts.refreshedError === undefined ? {} : { sessionClosedRoundTripsError: opts.refreshedError }),
        ...(opts.refreshedFills === undefined ? {} : { sessionFills: opts.refreshedFills }),
      }
      const input = {
        authorityGenerationHash: 'a'.repeat(64),
        cycle: testCycle,
        executionModel: candidateJevProtocolV60Document.executionModel,
        policy,
        strategy,
        reconcile: Effect.succeed(initialRec),
        reconcileForPricing: () => Effect.succeed({ reconciliation: refreshedRec, freshUntil: evaluatedAtMs + 30_000 }),
        intradayMarketData: {
          check: Effect.void,
          loadSnapshot: () => Effect.succeed(fx.snapshot),
          verifyReference: () => Effect.die('unused'),
        },
      }
      const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
      return Effect.runPromise(
        TestClock.setTime(evaluatedAtMs).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
              const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
              return yield* compileObserveStrategyDecision(
                input,
                read.facts,
                sessionBinding,
                Authority.Execution,
                read.portfolio,
                () => Effect.succeed({ snapshot: fx.snapshot, decision: selectedTarget }),
              )
            }),
          ),
          Effect.result,
          Effect.provideService(BrokerRead, {
            ...(shortEntryBrokerReads(
              fx.portfolio.brokerState.account,
              evaluatedAt,
            ) as unknown as BrokerRead['Service']),
            marketCalendar: (query) =>
              Effect.succeed({
                value: calendar,
                evidence: {
                  requestId: 'cal',
                  status: 200,
                  contentHash: 'f'.repeat(64),
                  observedAt: evaluatedAt,
                  query,
                },
              }),
          }),
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die('unexpected write'),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provideService(JevBatchStore, {
            read: () => Effect.succeed(null),
            pending: () => Effect.succeed([]),
            begin: () => Effect.die('unexpected'),
            finish: () => Effect.die('unexpected'),
            complete: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevEvaluationStore, {
            read: () => Effect.succeed(null),
            recordAll: () => Effect.die('unexpected'),
            abandon: () => Effect.die('unexpected'),
          }),
          Effect.provideService(JevClient, { evaluate: () => Effect.die('unexpected') }),
          Effect.provideService(BaynFeatureFlagsService, {
            evaluateBoolean: (flagKey) => Effect.succeed(featureFlagValueFromSnapshot(opts.flags, flagKey)),
            snapshot: Effect.succeed(opts.flags),
          }),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
    }

    const lateLossFills = makeGrossWinNetLossFills({
      symbol: selectedSymbol,
      side: selectedSide,
      accountId: harnessAccountId,
      openedAt: minuteIso(80),
      closedAt: new Date(evaluatedAtMs - 500).toISOString(),
      suffix: 'late-loss',
    })
    const lateWinFills = makeWinFills({
      symbol: selectedSymbol,
      side: selectedSide,
      accountId: harnessAccountId,
      openedAt: minuteIso(80),
      closedAt: new Date(evaluatedAtMs - 500).toISOString(),
      suffix: 'late-win',
    })

    for (const flags of [tripleRiskFlags, defaultBaynFeatureFlags]) {
      const preErr = await runCompile({
        flags,
        initialError: { _tag: 'SessionReentryError', message: 'pre-inference reentry error' },
      })
      expect(preErr).toMatchObject({ _tag: 'Failure', failure: { _tag: 'OperationalError' } })

      const postErr = await runCompile({
        flags,
        refreshedError: { _tag: 'SessionReentryError', message: 'post-inference reentry error' },
      })
      expect(postErr).toMatchObject({ _tag: 'Failure', failure: { _tag: 'OperationalError' } })

      const postLoss = await runCompile({ flags, refreshedFills: lateLossFills })
      expect(postLoss).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'ObserveDecisionAwaitingSignal',
          readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
        },
      })

      const postWin = await runCompile({ flags, refreshedFills: lateWinFills })
      expect(
        Result.isFailure(postWin) && postWin.failure.message.includes('blocked by same-session reentry gate'),
      ).toBe(false)
    }
    expect(policy.schemaVersion).toBe('bayn.execution-risk-policy.v8')
    expect(makeV8PaperExecutionRiskPolicy).toBeDefined()
  })

  test('V59 immutable replay parity guard: stopped LONG with shortAllowed=true remains Requested under the original policy', async () => {
    const probe = makeFixture({ protocolDocument: candidateJevProtocolV59Document, minute: 90, shortAllowed: true })
    const planned = Result.getOrThrow(xenonEntryOrdersWithFeatures(probe.owned.verified, { graceMinutes: 2 }))
    const sym = planned[0]!.order.symbol
    const v59Stopped = makeFixture({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 90,
      shortAllowed: true,
      sessionStoppedSides: [{ symbol: sym, side: 'LONG', stoppedAt: minuteIso(50) }],
    })
    const expiresAt = new Date(
      Date.parse(v59Stopped.observedAt) + v59Stopped.protocol.inferenceValidityMs,
    ).toISOString()
    const batchStopped = Result.getOrThrow(
      prepareJevTradingSignalBatch(v59Stopped.owned, expiresAt, JevBatchPlanVersion.V8),
    )
    expect(requestedSymbols(batchStopped.plan)).toContain(sym)

    const lossFills = makeGrossWinNetLossFills({
      symbol: sym,
      side: planned[0]!.order.side,
      accountId: probe.accountId,
      openedAt: minuteIso(20),
      closedAt: minuteIso(50),
      suffix: 'v59-loss',
    })
    const v59Plain = makeFixture({ protocolDocument: candidateJevProtocolV59Document, minute: 90, shortAllowed: true })
    const batchOff = Result.getOrThrow(
      prepareJevTradingSignalBatch(
        v59Plain.owned,
        new Date(Date.parse(v59Plain.observedAt) + v59Plain.protocol.inferenceValidityMs).toISOString(),
        JevBatchPlanVersion.V8,
        { featureFlags: defaultBaynFeatureFlags, sessionFills: lossFills },
      ),
    )
    expect(requestedSymbols(batchOff.plan)).toContain(sym)
  })
})
