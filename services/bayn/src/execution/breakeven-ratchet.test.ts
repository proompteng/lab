import { describe, expect, test } from 'bun:test'

import { Effect, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'

import { replaceOrder, ReplaceOrderError, ReplaceOrderErrorKind } from '../broker/alpaca/client'
import {
  AssetClass,
  OrderClass,
  OrderResponseSchema,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  type Order,
} from '../broker/alpaca/model'
import { normalizeOrderResult } from '../broker/alpaca/normalizers'
import { buildAtomicStopReplaceRequest } from '../broker/alpaca/replace-order'
import { BrokerProvider, alpacaSandboxBaseUrl, decodeBrokerConnection } from '../broker/connection'
import {
  v44IncumbentPolicy,
  v45CandidateHold45Breakeven30Policy,
  type JevProfitabilityPolicy,
} from '../jev/profitability-policy'
import { BrokerEnvironment } from './authority'
import {
  executeCausalBreakevenStopRatchet,
  executeProtectionGroupBreakevenRatchet,
  planCausalBreakevenStopRatchet,
  type BreakevenRatchetPlanInput,
} from './breakeven-ratchet'
import { defaultAdaptiveStopCollarPolicy } from './exit-pricing'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const assetId = 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415'
const bracketParentId = '11111111-1111-4111-8111-111111111111'
const priorStopId = '22222222-2222-4222-8222-222222222222'
const replacementStopId = '33333333-3333-4333-8333-333333333333'
const takeProfitId = '44444444-4444-4444-8444-444444444444'
const ocoParentId = '55555555-5555-4555-8555-555555555555'

const connection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: accountId,
    key: Redacted.make('paper-key'),
    secret: Redacted.make('paper-secret'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 1_000,
    retryAttempts: 0,
  }),
)

const makeRawOrder = (overrides: Record<string, unknown> = {}) => ({
  id: priorStopId,
  client_order_id: 'b1_prior_stop_leg',
  created_at: '2026-07-01T14:30:00.000Z',
  updated_at: '2026-07-01T14:31:00.000Z',
  submitted_at: '2026-07-01T14:30:00.000Z',
  filled_at: null,
  expired_at: null,
  canceled_at: null,
  failed_at: null,
  replaced_at: null,
  replaced_by: null,
  replaces: null,
  asset_id: assetId,
  symbol: 'AAPL',
  asset_class: AssetClass.UsEquity,
  notional: null,
  qty: '10',
  filled_qty: '0',
  filled_avg_price: null,
  order_class: OrderClass.Bracket,
  order_type: OrderType.StopLimit,
  type: OrderType.StopLimit,
  side: OrderSide.Sell,
  time_in_force: TimeInForce.Day,
  limit_price: '198.5',
  stop_price: '199',
  status: OrderStatus.New,
  extended_hours: false,
  legs: null,
  trail_percent: null,
  trail_price: null,
  hwm: null,
  ...overrides,
})

const jsonHttpResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-ratchet-test',
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '190',
        'x-ratelimit-reset': '1782917460',
        ...extraHeaders,
      },
    }),
  )

const longPlanInput: BreakevenRatchetPlanInput = {
  brokerOrderId: priorStopId,
  currentClientOrderId: 'b1_prior_stop_leg',
  symbol: 'AAPL',
  side: PositionSide.Long,
  entryPriceMicros: 200_000_000n, // $200.00
  initialStopPriceMicros: 199_000_000n, // $199.00 (-50 bps)
  currentStopPriceMicros: 199_000_000n,
  peakFavorablePriceMicros: 200_600_000n, // $200.60 (+30 bps -> activates breakeven)
  currentMarketPriceMicros: 200_550_000n, // $200.55 (> $200.00 target stop)
  takeProfitLimitPriceMicros: 204_000_000n, // $204.00
  limitSlippageBps: 25,
  policy: v45CandidateHold45Breakeven30Policy,
}

const shortPlanInput: BreakevenRatchetPlanInput = {
  brokerOrderId: priorStopId,
  currentClientOrderId: 'b1_prior_short_stop_leg',
  symbol: 'NVDA',
  side: PositionSide.Short,
  entryPriceMicros: 140_000_000n, // $140.00
  initialStopPriceMicros: 141_400_000n, // $141.40 (+100 bps)
  currentStopPriceMicros: 141_400_000n,
  peakFavorablePriceMicros: 139_580_000n, // $139.58 (+30 bps favorable short move)
  currentMarketPriceMicros: 139_650_000n, // $139.65 (< $140.00 target stop)
  takeProfitLimitPriceMicros: 137_200_000n, // $137.20
  limitSlippageBps: 25,
  policy: v45CandidateHold45Breakeven30Policy,
}

const trailingPolicy: Pick<JevProfitabilityPolicy, 'breakevenRatchet' | 'trailingStop'> = {
  breakevenRatchet: { mode: 'entry_breakeven', activateFavorableBps: 30, offsetBps: 0 },
  trailingStop: { mode: 'peak_favorable', activateFavorableBps: 60, trailDistanceBps: 30 },
}

describe('planCausalBreakevenStopRatchet', () => {
  test('holds with existing stop intact when v44 incumbent policy disables ratcheting or move is below +30 bps', () => {
    const disabled = Result.getOrThrow(planCausalBreakevenStopRatchet({ ...longPlanInput, policy: v44IncumbentPolicy }))
    expect(disabled).toEqual({
      _tag: 'Hold',
      reason: 'POLICY_DISABLED',
      currentStopPriceMicros: 199_000_000n,
      targetStopPriceMicros: 199_000_000n,
      keepExistingStopActive: true,
    })

    const belowThreshold = Result.getOrThrow(
      planCausalBreakevenStopRatchet({ ...longPlanInput, peakFavorablePriceMicros: 200_580_000n }),
    )
    expect(belowThreshold).toEqual({
      _tag: 'Hold',
      reason: 'NO_TIGHTENING_REQUIRED',
      currentStopPriceMicros: 199_000_000n,
      targetStopPriceMicros: 199_000_000n,
      keepExistingStopActive: true,
    })

    // Already ratcheted to entry breakeven -> idempotent hold
    const alreadyRatcheted = Result.getOrThrow(
      planCausalBreakevenStopRatchet({ ...longPlanInput, currentStopPriceMicros: 200_000_000n }),
    )
    expect(alreadyRatcheted._tag).toBe('Hold')
  })

  test('plans atomic LONG sell stop-limit and SHORT (RESISTANCE_REJECTION) buy stop-limit breakeven ratchets', () => {
    const longPlan = Result.getOrThrow(planCausalBreakevenStopRatchet(longPlanInput))
    expect(longPlan._tag).toBe('Replace')
    if (longPlan._tag === 'Replace') {
      expect(longPlan.targetStopPriceMicros).toBe(200_000_000n)
      expect(longPlan.request.orderSide).toBe(OrderSide.Sell)
      expect(longPlan.request.stopPriceMicros).toBe(200_000_000n)
      expect(longPlan.request.stopLimitPriceMicros).toBe(199_500_000n)
      expect(longPlan.request.body).toEqual({
        stop_price: '200',
        limit_price: '199.5',
        client_order_id: longPlan.request.clientOrderId,
      })
    }

    const shortPlan = Result.getOrThrow(planCausalBreakevenStopRatchet(shortPlanInput))
    expect(shortPlan._tag).toBe('Replace')
    if (shortPlan._tag === 'Replace') {
      expect(shortPlan.targetStopPriceMicros).toBe(140_000_000n)
      expect(shortPlan.request.orderSide).toBe(OrderSide.Buy)
      expect(shortPlan.request.stopPriceMicros).toBe(140_000_000n)
      expect(shortPlan.request.stopLimitPriceMicros).toBe(140_350_000n)
      expect(shortPlan.request.body).toEqual({
        stop_price: '140',
        limit_price: '140.35',
        client_order_id: shortPlan.request.clientOrderId,
      })
    }
  })

  test('supports multi-step trailing stop tightening beyond entry breakeven', () => {
    const plan = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        currentStopPriceMicros: 200_000_000n,
        peakFavorablePriceMicros: 201_600_000n, // +80 bps -> trail 30 bps ($0.60) below peak = $201.00
        currentMarketPriceMicros: 201_400_000n,
        policy: trailingPolicy,
      }),
    )
    expect(plan._tag).toBe('Replace')
    if (plan._tag === 'Replace') {
      expect(plan.targetStopPriceMicros).toBe(201_000_000n)
      expect(plan.request.stopPriceMicros).toBe(201_000_000n)
    }
  })

  test('returns RetraceRequiresExitCheck without canceling stop when market already retraced through target stop', () => {
    const longRetrace = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        currentMarketPriceMicros: 199_950_000n, // below $200.00 breakeven target
      }),
    )
    expect(longRetrace).toEqual({
      _tag: 'RetraceRequiresExitCheck',
      reason: 'MARKET_ALREADY_THROUGH_TARGET_STOP',
      currentStopPriceMicros: 199_000_000n,
      targetStopPriceMicros: 200_000_000n,
      currentMarketPriceMicros: 199_950_000n,
      keepExistingStopActive: true,
      evaluateImmediateProtectiveExit: true,
    })

    const shortRetrace = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...shortPlanInput,
        currentMarketPriceMicros: 140_050_000n, // above $140.00 short breakeven target
      }),
    )
    expect(shortRetrace._tag).toBe('RetraceRequiresExitCheck')
    if (shortRetrace._tag === 'RetraceRequiresExitCheck') {
      expect(shortRetrace.keepExistingStopActive).toBe(true)
      expect(shortRetrace.evaluateImmediateProtectiveExit).toBe(true)
    }
  })

  test('fails closed on unsupported market, corrupted stop hierarchy, invalid prices, and TP crossing', () => {
    const cryptoFailure = planCausalBreakevenStopRatchet({ ...longPlanInput, symbol: 'BTC/USD' })
    expect(Result.isFailure(cryptoFailure)).toBe(true)
    if (Result.isFailure(cryptoFailure)) expect(cryptoFailure.failure.reason).toBe('UNSUPPORTED_MARKET')

    const looseCurrent = planCausalBreakevenStopRatchet({
      ...longPlanInput,
      currentStopPriceMicros: 198_500_000n,
    })
    expect(Result.isFailure(looseCurrent)).toBe(true)
    if (Result.isFailure(looseCurrent)) expect(looseCurrent.failure.reason).toBe('CURRENT_STOP_LOOSER_THAN_INITIAL')

    const badInitial = planCausalBreakevenStopRatchet({
      ...longPlanInput,
      initialStopPriceMicros: 200_500_000n,
      currentStopPriceMicros: 200_500_000n,
    })
    expect(Result.isFailure(badInitial)).toBe(true)
    if (Result.isFailure(badInitial)) expect(badInitial.failure.reason).toBe('INVALID_INITIAL_STOP')

    const crossesTp = planCausalBreakevenStopRatchet({
      ...longPlanInput,
      takeProfitLimitPriceMicros: 200_400_000n,
      peakFavorablePriceMicros: 201_200_000n,
      currentMarketPriceMicros: 201_100_000n,
      policy: trailingPolicy, // trail target = $200.60 >= $200.40 TP
    })
    expect(Result.isFailure(crossesTp)).toBe(true)
    if (Result.isFailure(crossesTp)) expect(crossesTp.failure.reason).toBe('TARGET_STOP_CROSSES_TAKE_PROFIT')
  })
})

describe('executeCausalBreakevenStopRatchet end-to-end with Alpaca HTTP transport', () => {
  test('executes end-to-end LONG bracket breakeven ratchet over atomic PATCH + lineage readback', async () => {
    const expected = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: priorStopId,
        symbol: 'AAPL',
        side: PositionSide.Long,
        currentStopPriceMicros: 199_000_000n,
        stopPriceMicros: 200_000_000n,
        takeProfitLimitPriceMicros: 204_000_000n,
        limitSlippageBps: 25,
        currentClientOrderId: 'b1_prior_stop_leg',
      }),
    )

    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: expected.clientOrderId,
      replaces: priorStopId,
      stop_price: '200',
      limit_price: '199.5',
      status: OrderStatus.New,
    })
    const rawPrior = makeRawOrder({
      id: priorStopId,
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:45:00.000Z',
      replaced_by: replacementStopId,
    })
    const rawTakeProfit = makeRawOrder({
      id: takeProfitId,
      client_order_id: 'b1_take_profit_leg',
      order_type: OrderType.Limit,
      type: OrderType.Limit,
      limit_price: '204',
      stop_price: null,
      status: OrderStatus.Held,
    })
    const rawBracketParent = makeRawOrder({
      id: bracketParentId,
      client_order_id: 'b1_entry_parent',
      order_class: OrderClass.Bracket,
      order_type: OrderType.Limit,
      type: OrderType.Limit,
      side: OrderSide.Buy,
      limit_price: '200',
      stop_price: null,
      filled_qty: '10',
      filled_avg_price: '200',
      filled_at: '2026-07-01T14:30:05.000Z',
      status: OrderStatus.Filled,
      legs: [rawTakeProfit, rawReplacement],
    })

    const mockClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement))
      if (request.url.includes(bracketParentId)) return Effect.succeed(jsonHttpResponse(request, 200, rawBracketParent))
      return Effect.succeed(jsonHttpResponse(request, 200, rawPrior))
    })

    const priorTp: Order = {
      accountId,
      brokerOrderId: takeProfitId,
      clientOrderId: 'b1_take_profit_leg',
      createdAt: '2026-07-01T14:30:00.000Z',
      assetId,
      symbol: 'AAPL',
      assetClass: AssetClass.UsEquity,
      quantityAtoms: '10000000000',
      filledQuantityAtoms: '0',
      parentBrokerOrderId: bracketParentId,
      orderClass: OrderClass.Bracket,
      orderType: OrderType.Limit,
      side: OrderSide.Sell,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '204000000',
      status: OrderStatus.Held,
      extendedHours: false,
      observedAt: '2026-07-01T14:40:00.000Z',
    }

    const outcome = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(
        {
          ...longPlanInput,
          expectedQuantityAtoms: '10000000000',
          parentBrokerOrderId: bracketParentId,
          priorTakeProfitLeg: priorTp,
        },
        (input) => replaceOrder(connection, mockClient, input),
      ),
    )

    expect(outcome._tag).toBe('Replaced')
    if (outcome._tag === 'Replaced') {
      expect(outcome.priorStopPriceMicros).toBe(199_000_000n)
      expect(outcome.newStopPriceMicros).toBe(200_000_000n)
      expect(outcome.newStopLimitPriceMicros).toBe(199_500_000n)
      expect(outcome.receipt.lineage.replacementBrokerOrderId).toBe(replacementStopId)
      expect(outcome.receipt.lineage.takeProfitBrokerOrderId).toBe(takeProfitId)
    }
  })

  test('executes end-to-end SHORT (RESISTANCE_REJECTION) OCO breakeven ratchet over atomic PATCH', async () => {
    const expected = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: priorStopId,
        symbol: 'NVDA',
        side: PositionSide.Short,
        currentStopPriceMicros: 141_400_000n,
        stopPriceMicros: 140_000_000n,
        takeProfitLimitPriceMicros: 137_200_000n,
        limitSlippageBps: 25,
        currentClientOrderId: 'b1_prior_short_stop_leg',
      }),
    )

    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: expected.clientOrderId,
      replaces: priorStopId,
      symbol: 'NVDA',
      order_class: OrderClass.OneCancelsOther,
      side: OrderSide.Buy,
      stop_price: '140',
      limit_price: '140.35',
      status: OrderStatus.Accepted,
    })
    const rawPrior = makeRawOrder({
      id: priorStopId,
      client_order_id: 'b1_prior_short_stop_leg',
      symbol: 'NVDA',
      order_class: OrderClass.OneCancelsOther,
      side: OrderSide.Buy,
      stop_price: '141.4',
      limit_price: '141.75',
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:45:00.000Z',
      replaced_by: replacementStopId,
    })
    const rawOcoParent = makeRawOrder({
      id: ocoParentId,
      client_order_id: 'b1_short_oco_tp',
      symbol: 'NVDA',
      order_class: OrderClass.OneCancelsOther,
      order_type: OrderType.Limit,
      type: OrderType.Limit,
      side: OrderSide.Buy,
      limit_price: '137.2',
      stop_price: null,
      status: OrderStatus.New,
      legs: [rawReplacement],
    })

    const mockClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement))
      if (request.url.includes(ocoParentId)) return Effect.succeed(jsonHttpResponse(request, 200, rawOcoParent))
      return Effect.succeed(jsonHttpResponse(request, 200, rawPrior))
    })

    const outcome = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(
        {
          ...shortPlanInput,
          expectedQuantityAtoms: '10000000000',
          parentBrokerOrderId: ocoParentId,
        },
        (input) => replaceOrder(connection, mockClient, input),
      ),
    )

    expect(outcome._tag).toBe('Replaced')
    if (outcome._tag === 'Replaced') {
      expect(outcome.newStopPriceMicros).toBe(140_000_000n)
      expect(outcome.newStopLimitPriceMicros).toBe(140_350_000n)
      expect(outcome.receipt.lineage.orderSide).toBe(OrderSide.Buy)
      expect(outcome.receipt.lineage.positionSide).toBe(PositionSide.Short)
    }
  })

  test('handles 422 market retrace, 422 already filled, 429 rate-limit, and 503 retryable transport with ZERO unprotected window', async () => {
    // 1. Pre-flight retrace avoids HTTP call entirely and keeps existing stop active
    let preflightCalls = 0
    const neverCalled = HttpClient.make(() => {
      preflightCalls += 1
      return Effect.die(new Error('unexpected HTTP call'))
    })
    const preflightRetrace = await Effect.runPromise(
      executeCausalBreakevenStopRatchet({ ...longPlanInput, currentMarketPriceMicros: 199_990_000n }, (input) =>
        replaceOrder(connection, neverCalled, input),
      ),
    )
    expect(preflightCalls).toBe(0)
    expect(preflightRetrace._tag).toBe('RetraceExitCheckRequired')
    if (preflightRetrace._tag === 'RetraceExitCheckRequired') {
      expect(preflightRetrace.source).toBe('PREFLIGHT_MARKET_CHECK')
      expect(preflightRetrace.existingStopPreserved).toBe(true)
      expect(preflightRetrace.evaluateImmediateProtectiveExit).toBe(true)
    }

    // 2. Broker HTTP 422 stop crossed market
    const retrace422Client = HttpClient.make((request) =>
      Effect.succeed(
        jsonHttpResponse(request, 422, { code: 42210000, message: 'stop_price must be less than current price' }),
      ),
    )
    const retrace422 = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(longPlanInput, (input) => replaceOrder(connection, retrace422Client, input)),
    )
    expect(retrace422._tag).toBe('RetraceExitCheckRequired')
    if (retrace422._tag === 'RetraceExitCheckRequired') {
      expect(retrace422.source).toBe('BROKER_422_STOP_CROSSED_MARKET')
      expect(retrace422.existingStopPreserved).toBe(true)
      expect(retrace422.evaluateImmediateProtectiveExit).toBe(true)
      expect(retrace422.brokerError?.httpFailure?.detail).toBe('STOP_CROSSED_MARKET')
    }

    // 3. Broker HTTP 422 already filled
    const filled422Client = HttpClient.make((request) =>
      Effect.succeed(jsonHttpResponse(request, 422, { code: 42210000, message: 'order is already filled' })),
    )
    const filled422 = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(longPlanInput, (input) => replaceOrder(connection, filled422Client, input)),
    )
    expect(filled422._tag).toBe('ReconcileRequired')
    if (filled422._tag === 'ReconcileRequired') {
      expect(filled422.reason).toBe('ORDER_ALREADY_FILLED')
      expect(filled422.requiresBrokerReconciliation).toBe(true)
    }

    // 4. Broker HTTP 429 rate limited
    const rateLimitClient = HttpClient.make((request) =>
      Effect.succeed(
        jsonHttpResponse(request, 429, { code: 42910000, message: 'rate limit exceeded' }, { 'retry-after': '10' }),
      ),
    )
    const rateLimited = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(longPlanInput, (input) => replaceOrder(connection, rateLimitClient, input)),
    )
    expect(rateLimited._tag).toBe('DeferredRetryable')
    if (rateLimited._tag === 'DeferredRetryable') {
      expect(rateLimited.reason).toBe('RATE_LIMITED')
      expect(rateLimited.existingStopPreserved).toBe(true)
      expect(rateLimited.requiresStateReadback).toBe(false)
      expect(rateLimited.retryNotBefore).toBeDefined()
    }

    // 5. Broker HTTP 503 server error
    const server503Client = HttpClient.make((request) =>
      Effect.succeed(jsonHttpResponse(request, 503, { code: 50300000, message: 'upstream unavailable' })),
    )
    const server503 = await Effect.runPromise(
      executeCausalBreakevenStopRatchet(longPlanInput, (input) => replaceOrder(connection, server503Client, input)),
    )
    expect(server503._tag).toBe('DeferredRetryable')
    if (server503._tag === 'DeferredRetryable') {
      expect(server503.reason).toBe('BROKER_SERVER_ERROR')
      expect(server503.requiresStateReadback).toBe(true)
    }
  })

  test('fails closed on 403 fatal auth and broken replaced_by readback lineage', async () => {
    const forbiddenClient = HttpClient.make((request) =>
      Effect.succeed(jsonHttpResponse(request, 403, { code: 40310000, message: 'forbidden' })),
    )
    const authFailure = await Effect.runPromise(
      Effect.flip(
        executeCausalBreakevenStopRatchet(longPlanInput, (input) => replaceOrder(connection, forbiddenClient, input)),
      ),
    )
    expect(authFailure).toBeInstanceOf(ReplaceOrderError)
    if (authFailure instanceof ReplaceOrderError) {
      expect(authFailure.kind).toBe(ReplaceOrderErrorKind.FatalContract)
      expect(authFailure.httpFailure?.detail).toBe('FORBIDDEN')
    }

    const { takeProfitLimitPriceMicros: _omittedTp, ...standaloneLong } = longPlanInput
    const expected = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: priorStopId,
        symbol: 'AAPL',
        side: PositionSide.Long,
        currentStopPriceMicros: 199_000_000n,
        stopPriceMicros: 200_000_000n,
        limitSlippageBps: 25,
        currentClientOrderId: 'b1_prior_stop_leg',
      }),
    )
    const brokenReadbackClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') {
        return Effect.succeed(
          jsonHttpResponse(
            request,
            200,
            makeRawOrder({
              id: replacementStopId,
              client_order_id: expected.clientOrderId,
              replaces: priorStopId,
              order_class: OrderClass.Simple,
              stop_price: '200',
              limit_price: '199.5',
              status: OrderStatus.New,
            }),
          ),
        )
      }
      return Effect.succeed(
        jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: priorStopId,
            order_class: OrderClass.Simple,
            status: OrderStatus.Replaced,
            replaced_at: '2026-07-01T14:45:00.000Z',
            replaced_by: null, // broken lineage!
          }),
        ),
      )
    })

    const lineageFailure = await Effect.runPromise(
      Effect.flip(
        executeCausalBreakevenStopRatchet(standaloneLong, (input) =>
          replaceOrder(connection, brokenReadbackClient, input),
        ),
      ),
    )
    expect(lineageFailure).toBeInstanceOf(ReplaceOrderError)
    if (lineageFailure instanceof ReplaceOrderError) {
      expect(lineageFailure.kind).toBe(ReplaceOrderErrorKind.LineageVerificationFailed)
      expect(lineageFailure.lineageReason).toBe('BROKEN_REPLACED_BY_LINEAGE')
    }
  })

  test('adaptive stop-limit collar is opt-in and scales LONG/SHORT collars without loosening stops', () => {
    const staticLong = Result.getOrThrow(planCausalBreakevenStopRatchet(longPlanInput))
    expect(staticLong._tag).toBe('Replace')
    if (staticLong._tag !== 'Replace') return
    expect(staticLong.replaceInput.limitSlippageBps).toBe(longPlanInput.limitSlippageBps)

    const adaptiveLong = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        adaptiveStopCollar: {
          policy: defaultAdaptiveStopCollarPolicy,
          priorBarRangeBps: 40, // 0.75 * 40 = 30 bps
          displayedSpreadBps: 2,
        },
      }),
    )
    expect(adaptiveLong._tag).toBe('Replace')
    if (adaptiveLong._tag !== 'Replace') return
    expect(adaptiveLong.targetStopPriceMicros).toBe(staticLong.targetStopPriceMicros)
    expect(adaptiveLong.replaceInput.limitSlippageBps).toBe(30)
    expect(adaptiveLong.request.stopPriceMicros).toBe(staticLong.request.stopPriceMicros)
    expect(adaptiveLong.request.stopLimitPriceMicros).toBeLessThanOrEqual(adaptiveLong.request.stopPriceMicros)

    const shortAdaptive = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        side: PositionSide.Short,
        entryPriceMicros: 200_000_000n,
        initialStopPriceMicros: 201_000_000n,
        currentStopPriceMicros: 201_000_000n,
        peakFavorablePriceMicros: 199_400_000n,
        currentMarketPriceMicros: 199_450_000n,
        takeProfitLimitPriceMicros: 196_000_000n,
        adaptiveStopCollar: {
          priorBarRangeBps: 12,
          displayedSpreadBps: 50, // 1.5 * 50 = 75 -> capped at 35 bps
        },
      }),
    )
    expect(shortAdaptive._tag).toBe('Replace')
    if (shortAdaptive._tag !== 'Replace') return
    expect(shortAdaptive.replaceInput.limitSlippageBps).toBe(35)
    expect(shortAdaptive.request.stopLimitPriceMicros).toBeGreaterThanOrEqual(shortAdaptive.request.stopPriceMicros)
    expect(shortAdaptive.targetStopPriceMicros).toBeLessThan(201_000_000n)

    // Adverse quantization preservation: a $10.00 stop with default 8bp collar MUST produce
    // $9.99 (LONG) and $10.01 (SHORT), never collapse to $10.00 via static inward rounding.
    const tenDollarLong = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        entryPriceMicros: 10_000_000n,
        initialStopPriceMicros: 9_900_000n,
        currentStopPriceMicros: 9_900_000n,
        peakFavorablePriceMicros: 10_040_000n,
        currentMarketPriceMicros: 10_030_000n,
        takeProfitLimitPriceMicros: 10_300_000n,
        adaptiveStopCollar: { priorBarRangeBps: 4, displayedSpreadBps: 1 },
      }),
    )
    expect(tenDollarLong._tag).toBe('Replace')
    if (tenDollarLong._tag === 'Replace') {
      expect(tenDollarLong.request.stopPriceMicros).toBe(10_000_000n)
      expect(tenDollarLong.request.stopLimitPriceMicros).toBe(9_990_000n)
      expect(tenDollarLong.request.body.limit_price).toBe('9.99')
    }

    const tenDollarShort = Result.getOrThrow(
      planCausalBreakevenStopRatchet({
        ...longPlanInput,
        side: PositionSide.Short,
        entryPriceMicros: 10_000_000n,
        initialStopPriceMicros: 10_100_000n,
        currentStopPriceMicros: 10_100_000n,
        peakFavorablePriceMicros: 9_960_000n,
        currentMarketPriceMicros: 9_970_000n,
        takeProfitLimitPriceMicros: 9_700_000n,
        adaptiveStopCollar: { priorBarRangeBps: 4, displayedSpreadBps: 1 },
      }),
    )
    expect(tenDollarShort._tag).toBe('Replace')
    if (tenDollarShort._tag === 'Replace') {
      expect(tenDollarShort.request.stopPriceMicros).toBe(10_000_000n)
      expect(tenDollarShort.request.stopLimitPriceMicros).toBe(10_010_000n)
      expect(tenDollarShort.request.body.limit_price).toBe('10.01')
    }

    const invalidAdaptive = planCausalBreakevenStopRatchet({
      ...longPlanInput,
      adaptiveStopCollar: {
        policy: { ...defaultAdaptiveStopCollarPolicy, minCollarBps: 20, baseCollarBps: 8 },
        priorBarRangeBps: 20,
        displayedSpreadBps: 2,
      },
    })
    expect(Result.isFailure(invalidAdaptive)).toBe(true)
    if (Result.isFailure(invalidAdaptive)) {
      expect(invalidAdaptive.failure.reason).toBe('REPLACE_REQUEST_BUILD_FAILED')
      expect(invalidAdaptive.failure.field).toBe('adaptiveStopCollar')
    }
  })

  test('executeProtectionGroupBreakevenRatchet computes displayed spread when adaptive policy and priorBarRangeBps are provided', async () => {
    const parentRaw = makeRawOrder({
      id: bracketParentId,
      client_order_id: 'b1_entry_parent',
      order_type: OrderType.Limit,
      type: OrderType.Limit,
      side: OrderSide.Buy,
      stop_price: null,
      limit_price: '200',
      filled_qty: '10',
      filled_avg_price: '200',
      status: OrderStatus.Filled,
      legs: [
        makeRawOrder({
          id: takeProfitId,
          client_order_id: 'b1_tp_leg',
          order_type: OrderType.Limit,
          type: OrderType.Limit,
          stop_price: null,
          limit_price: '204',
        }),
        makeRawOrder({
          id: priorStopId,
          client_order_id: 'b1_prior_stop_leg',
          order_type: OrderType.StopLimit,
          type: OrderType.StopLimit,
          stop_price: '199',
          limit_price: '198.5',
        }),
      ],
    })
    const decodedParentRaw = Schema.decodeUnknownSync(OrderResponseSchema)(parentRaw)
    const parentOrder = Result.getOrThrow(normalizeOrderResult(decodedParentRaw, accountId, '2026-07-01T14:44:59.000Z'))

    // Wide displayed spread: bid = 200.40, ask = 201.40 -> spread ~50 bps -> 1.5 * 50 = 75 -> capped at 35 bps.
    let capturedBody: { stop_price: string; limit_price: string; client_order_id: string } | undefined
    const replaceClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') {
        const body = request.body
        const rawText =
          body._tag === 'Uint8Array'
            ? new TextDecoder().decode(body.body)
            : body._tag === 'Raw' && typeof body.body === 'string'
              ? body.body
              : ''
        capturedBody = JSON.parse(rawText) as { stop_price: string; limit_price: string; client_order_id: string }
        return Effect.succeed(
          jsonHttpResponse(
            request,
            200,
            makeRawOrder({
              id: replacementStopId,
              client_order_id: capturedBody.client_order_id,
              replaces: priorStopId,
              order_class: OrderClass.Bracket,
              stop_price: capturedBody.stop_price,
              limit_price: capturedBody.limit_price,
              status: OrderStatus.New,
            }),
          ),
        )
      }
      if (request.url.includes(bracketParentId)) {
        return Effect.succeed(
          jsonHttpResponse(request, 200, {
            ...parentRaw,
            legs: [
              makeRawOrder({
                id: takeProfitId,
                client_order_id: 'b1_tp_leg',
                order_type: OrderType.Limit,
                type: OrderType.Limit,
                stop_price: null,
                limit_price: '204',
              }),
              makeRawOrder({
                id: replacementStopId,
                client_order_id: capturedBody?.client_order_id ?? 'missing',
                replaces: priorStopId,
                order_class: OrderClass.Bracket,
                stop_price: capturedBody?.stop_price ?? '200',
                limit_price: capturedBody?.limit_price ?? '199.3',
                status: OrderStatus.New,
              }),
            ],
          }),
        )
      }
      if (request.url.includes(priorStopId)) {
        return Effect.succeed(
          jsonHttpResponse(
            request,
            200,
            makeRawOrder({
              id: priorStopId,
              status: OrderStatus.Replaced,
              replaced_at: '2026-07-01T14:45:00.000Z',
              replaced_by: replacementStopId,
            }),
          ),
        )
      }
      return Effect.succeed(
        jsonHttpResponse(
          request,
          200,
          makeRawOrder({
            id: replacementStopId,
            client_order_id: capturedBody?.client_order_id ?? 'missing',
            replaces: priorStopId,
            order_class: OrderClass.Bracket,
            stop_price: capturedBody?.stop_price ?? '200',
            limit_price: capturedBody?.limit_price ?? '199.3',
            status: OrderStatus.New,
          }),
        ),
      )
    })

    const outcome = await Effect.runPromise(
      executeProtectionGroupBreakevenRatchet(
        {
          config: {
            enabled: true,
            policy: {
              breakevenRatchet: { mode: 'entry_breakeven', activateFavorableBps: 30, offsetBps: 0 },
              trailingStop: { mode: 'disabled' },
            },
            limitSlippageBps: 5,
            maxQuoteAgeMs: 10_000,
            adaptiveStopCollarPolicy: defaultAdaptiveStopCollarPolicy,
          },
          parent: parentOrder,
          expectedGroup: {
            symbol: 'AAPL',
            quantityAtoms: '10000000000',
            protection: {
              _tag: 'Bracket',
              stopPriceMicros: '199000000',
              stopLimitPriceMicros: '198500000',
              profitLimitPriceMicros: '204000000',
            },
          },
          positionQuantityAtoms: 10_000_000_000n,
          entryPriceMicros: 200_000_000n,
          peakFavorablePriceMicros: 200_600_000n,
          priorBarRangeBps: 10,
          marketQuote: {
            bidPriceMicros: 200_400_000n,
            askPriceMicros: 201_400_000n,
            eventAt: '2026-07-01T14:44:59.000Z',
            ingestedAt: '2026-07-01T14:44:59.000Z',
          },
          observedAt: '2026-07-01T14:45:00.000Z',
          openSymbolStopOrderCount: 1,
        },
        (input) => replaceOrder(connection, replaceClient, input),
      ),
    )

    expect(outcome._tag).toBe('Replaced')
    if (outcome._tag === 'Replaced') {
      // Target stop = $200.00, adaptive collar capped at 35 bps -> $200 * (1 - 0.0035) = $199.30 (vs 5 bps = $199.90)
      expect(outcome.newStopPriceMicros).toBe(200_000_000n)
      expect(outcome.newStopLimitPriceMicros).toBe(199_300_000n)
      expect(capturedBody?.stop_price).toBe('200')
      expect(capturedBody?.limit_price).toBe('199.3')
    }
  })
})
