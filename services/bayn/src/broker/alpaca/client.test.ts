import { describe, expect, test } from 'bun:test'

import { Clock, Effect, Exit, Fiber, Redacted, Result } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import {
  BrokerAccess,
  BrokerEnvironment,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  noCapitalAuthority,
  type ExecutionStrategyIdentity,
} from '../../execution/authority'
import { canonicalHashV1Result } from '../../hash'
import { makeMutation } from '../alpaca-mutations/interpreter'
import { BrokerProvider, alpacaSandboxBaseUrl, decodeBrokerConnection } from '../connection'
import { unusedAssetBySymbol, unusedMarketCalendar } from '../alpaca-test-support'
import { ReplaceOrderErrorKind, makeAlpacaOrderReplaceClient, replaceOrder, type ReplaceStopOrderInput } from './client'
import {
  AccountStatus,
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  decodeOrder,
  type BrokerReadShape,
  type Order,
  type ReadPreflight,
} from './model'
import { normalizeOrderResult } from './normalizers'
import {
  StopReplaceHttpRecoveryAction,
  buildAtomicStopReplaceRequest,
  type StopLegReplaceRequestInput,
  type StopReplaceHttpFailureDetail,
} from './replace-order'
import type { BrokerSessionShape } from './session'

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
    key: Redacted.make('paper-key-secret-id'),
    secret: Redacted.make('paper-secret-value'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 1_000,
    retryAttempts: 0,
  }),
)

const strategyIdentity: ExecutionStrategyIdentity = {
  name: 'risk-balanced-trend',
  behaviorHash: '8'.repeat(64),
  parameterHash: '9'.repeat(64),
  parameterSchemaVersion: 'bayn.risk-balanced-trend.protocol.v4',
}

const mutationAuthority = Result.getOrThrow(
  makeExecutionAuthority({
    brokerIdentity: connection.identity,
    brokerAccess: BrokerAccess.Mutation,
    capitalAuthority: grantedCapitalAuthority('f'.repeat(64)),
    strategy: strategyIdentity,
    observedAt: '2026-07-28T08:00:00.000Z',
  }),
)

const readOnlyAuthority = Result.getOrThrow(
  makeExecutionAuthority({
    brokerIdentity: connection.identity,
    brokerAccess: BrokerAccess.ReadOnly,
    capitalAuthority: noCapitalAuthority,
    strategy: strategyIdentity,
    observedAt: '2026-07-28T08:00:00.000Z',
  }),
)

const preflight: ReadPreflight = {
  provider: BrokerProvider.Alpaca,
  environment: BrokerEnvironment.Sandbox,
  baseUrl: alpacaSandboxBaseUrl,
  accountId,
  accountStatus: AccountStatus.Active,
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  accountHash: '1'.repeat(64),
  fractionalTrading: true,
  accountConfigurationHash: '2'.repeat(64),
  positionCount: 0,
  positionsHash: '3'.repeat(64),
  openOrderCount: 0,
  recentOrderCount: 0,
  ordersHash: '4'.repeat(64),
  fillCount: 0,
  fillsHash: '5'.repeat(64),
  orderById: 'NOT_FOUND',
  orderByClientId: 'NOT_FOUND',
}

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
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'req-replace-test',
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '195',
        'x-ratelimit-reset': '1782917460',
        ...extraHeaders,
      },
    }),
  )

const readRequestBodyJson = (request: HttpClientRequest.HttpClientRequest): unknown => {
  const body = request.body
  if (body._tag !== 'Uint8Array') return undefined
  return JSON.parse(new TextDecoder().decode(body.body)) as unknown
}

const longReplaceRequest: StopLegReplaceRequestInput = {
  brokerOrderId: priorStopId,
  symbol: 'AAPL',
  side: PositionSide.Long,
  currentStopPriceMicros: 199_000_000n,
  stopPriceMicros: 200_000_000n,
  takeProfitLimitPriceMicros: 204_000_000n,
  limitSlippageBps: 25,
  currentClientOrderId: 'b1_prior_stop_leg',
}

const shortReplaceRequest: StopLegReplaceRequestInput = {
  brokerOrderId: priorStopId,
  symbol: 'NVDA',
  side: PositionSide.Short,
  currentStopPriceMicros: 141_400_000n,
  stopPriceMicros: 140_000_000n,
  takeProfitLimitPriceMicros: 137_200_000n,
  limitSlippageBps: 25,
  currentClientOrderId: 'b1_prior_short_stop_leg',
}

const makePriorTakeProfitOrder = (overrides: Partial<Order> = {}): Order => ({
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
  ...overrides,
})

describe('Alpaca order normalization replaced_by / replaces canonical hash preservation', () => {
  test('omits null replaced_by/replaces to preserve canonical hash and decodes non-null lineage UUIDs', () => {
    const rawNull = makeRawOrder({ replaced_by: null, replaces: null })
    const decodedNull = Result.getOrThrow(decodeOrder(rawNull))
    const normalizedNull = Result.getOrThrow(normalizeOrderResult(decodedNull, accountId, '2026-07-01T14:45:00.000Z'))

    expect('replacedBy' in normalizedNull).toBe(false)
    expect('replaces' in normalizedNull).toBe(false)

    const hashWithNull = Result.getOrThrow(canonicalHashV1Result(normalizedNull))
    const manualWithoutLineage = { ...normalizedNull }
    expect(Result.getOrThrow(canonicalHashV1Result(manualWithoutLineage))).toBe(hashWithNull)

    const rawLinked = makeRawOrder({
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:44:00.000Z',
      replaced_by: replacementStopId,
      replaces: ocoParentId,
    })
    const normalizedLinked = Result.getOrThrow(
      normalizeOrderResult(Result.getOrThrow(decodeOrder(rawLinked)), accountId, '2026-07-01T14:45:00.000Z'),
    )
    expect(normalizedLinked.replacedBy).toBe(replacementStopId)
    expect(normalizedLinked.replaces).toBe(ocoParentId)
    expect(normalizedLinked.replacedAt).toBe('2026-07-01T14:44:00.000Z')
  })
})

describe('Alpaca atomic replaceOrder HTTP transport', () => {
  test('executes atomic PATCH /v2/orders/{id} for LONG bracket stop-limit and verifies prior + parent OCO lineage', async () => {
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(longReplaceRequest))
    const seen: Array<{ method: string; url: string; body: unknown; key: string | undefined }> = []

    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.Accepted,
    })
    const rawPriorReplaced = makeRawOrder({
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

    const mockClient = HttpClient.make((request, url) => {
      const fullUrl = url.toString()
      seen.push({
        method: request.method,
        url: fullUrl,
        body: readRequestBodyJson(request),
        key: request.headers['apca-api-key-id'],
      })
      if (request.method === 'PATCH' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement, { 'x-request-id': 'req-patch-long' }))
      }
      if (request.method === 'GET' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawPriorReplaced, { 'x-request-id': 'req-prior-long' }))
      }
      if (request.method === 'GET' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${bracketParentId}?nested=true`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawBracketParent, { 'x-request-id': 'req-parent-long' }))
      }
      return Effect.die(new Error(`unexpected request ${request.method} ${fullUrl}`))
    })

    const receipt = await Effect.runPromise(
      makeAlpacaOrderReplaceClient(connection).pipe(
        Effect.provideService(HttpClient.HttpClient, mockClient),
        Effect.flatMap((alpacaClient) =>
          alpacaClient.replaceOrder({
            request: longReplaceRequest,
            expectedQuantityAtoms: '10000000000',
            parentBrokerOrderId: bracketParentId,
            priorTakeProfitLeg: makePriorTakeProfitOrder(),
          }),
        ),
      ),
    )

    expect(seen).toHaveLength(3)
    expect(seen[0]).toEqual({
      method: 'PATCH',
      url: `${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`,
      body: {
        stop_price: '200',
        limit_price: '199.5',
        client_order_id: prepared.clientOrderId,
      },
      key: 'paper-key-secret-id',
    })
    expect(seen[1]?.method).toBe('GET')
    expect(seen[1]?.url).toBe(`${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`)
    expect(seen[2]?.method).toBe('GET')
    expect(seen[2]?.url).toBe(`${alpacaSandboxBaseUrl}/v2/orders/${bracketParentId}?nested=true`)

    expect(receipt.lineage.priorBrokerOrderId).toBe(priorStopId)
    expect(receipt.lineage.replacementBrokerOrderId).toBe(replacementStopId)
    expect(receipt.lineage.positionSide).toBe(PositionSide.Long)
    expect(receipt.lineage.orderSide).toBe(OrderSide.Sell)
    expect(receipt.lineage.stopPriceMicros).toBe(200_000_000n)
    expect(receipt.lineage.stopLimitPriceMicros).toBe(199_500_000n)
    expect(receipt.lineage.takeProfitBrokerOrderId).toBe(takeProfitId)
    expect(receipt.lineage.takeProfitLimitPriceMicros).toBe(204_000_000n)
    expect(receipt.patchEvidence.requestId).toBe('req-patch-long')
    expect(receipt.patchEvidence.rateLimit?.remaining).toBe('195')
    expect(receipt.priorReadbackEvidence.requestId).toBe('req-prior-long')
    expect(receipt.parentReadbackEvidence?.requestId).toBe('req-parent-long')
  })

  test('executes atomic PATCH /v2/orders/{id} for SHORT (RESISTANCE_REJECTION) OCO buy stop-limit ratchet', async () => {
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(shortReplaceRequest))
    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      symbol: 'NVDA',
      order_class: OrderClass.OneCancelsOther,
      order_type: OrderType.StopLimit,
      type: OrderType.StopLimit,
      side: OrderSide.Buy,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.New,
    })
    const rawPriorReplaced = makeRawOrder({
      id: priorStopId,
      client_order_id: 'b1_prior_short_stop_leg',
      symbol: 'NVDA',
      order_class: OrderClass.OneCancelsOther,
      order_type: OrderType.StopLimit,
      type: OrderType.StopLimit,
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

    const mockClient = HttpClient.make((request, url) => {
      const fullUrl = url.toString()
      if (request.method === 'PATCH' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement, { 'x-request-id': 'req-patch-short' }))
      }
      if (request.method === 'GET' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${priorStopId}`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawPriorReplaced, { 'x-request-id': 'req-prior-short' }))
      }
      if (request.method === 'GET' && fullUrl === `${alpacaSandboxBaseUrl}/v2/orders/${ocoParentId}?nested=true`) {
        return Effect.succeed(jsonHttpResponse(request, 200, rawOcoParent, { 'x-request-id': 'req-parent-short' }))
      }
      return Effect.die(new Error(`unexpected request ${request.method} ${fullUrl}`))
    })

    const priorOcoTp: Order = {
      accountId,
      brokerOrderId: ocoParentId,
      clientOrderId: 'b1_short_oco_tp',
      createdAt: '2026-07-01T14:30:00.000Z',
      assetId,
      symbol: 'NVDA',
      assetClass: AssetClass.UsEquity,
      quantityAtoms: '10000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.OneCancelsOther,
      orderType: OrderType.Limit,
      side: OrderSide.Buy,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '137200000',
      status: OrderStatus.New,
      extendedHours: false,
      observedAt: '2026-07-01T14:40:00.000Z',
    }

    const receipt = await Effect.runPromise(
      replaceOrder(connection, mockClient, {
        request: shortReplaceRequest,
        expectedQuantityAtoms: '10000000000',
        priorTakeProfitLeg: priorOcoTp,
      }),
    )

    expect(receipt.lineage.positionSide).toBe(PositionSide.Short)
    expect(receipt.lineage.orderSide).toBe(OrderSide.Buy)
    expect(receipt.lineage.stopPriceMicros).toBe(140_000_000n)
    // 140.00 * 1.0025 = 140.35
    expect(receipt.lineage.stopLimitPriceMicros).toBe(140_350_000n)
    expect(receipt.lineage.parentBrokerOrderId).toBe(ocoParentId)
    expect(receipt.lineage.takeProfitBrokerOrderId).toBe(ocoParentId)
    expect(receipt.lineage.takeProfitLimitPriceMicros).toBe(137_200_000n)
  })

  test('fails closed on HTTP 422 market retrace, 422 already filled, 429 rate-limit, 503 server error, and 403 auth', async () => {
    const cases: ReadonlyArray<{
      readonly name: string
      readonly status: number
      readonly body: unknown
      readonly headers?: Record<string, string>
      readonly expectedKind: ReplaceOrderErrorKind
      readonly expectedAction: StopReplaceHttpRecoveryAction
      readonly expectedDetail: StopReplaceHttpFailureDetail
      readonly retryable: boolean
      readonly expectRetryNotBefore?: boolean
    }> = [
      {
        name: '422 market retrace',
        status: 422,
        body: { code: 42210000, message: 'stop_price must be less than current price' },
        expectedKind: ReplaceOrderErrorKind.RetraceOrUnreplaceable,
        expectedAction: StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable,
        expectedDetail: 'STOP_CROSSED_MARKET',
        retryable: false,
      },
      {
        name: '422 already filled',
        status: 422,
        body: { code: 42210000, message: 'unable to replace order: order is already filled' },
        expectedKind: ReplaceOrderErrorKind.RetraceOrUnreplaceable,
        expectedAction: StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable,
        expectedDetail: 'ORDER_ALREADY_FILLED',
        retryable: false,
      },
      {
        name: '429 rate limited',
        status: 429,
        body: { code: 42910000, message: 'too many requests' },
        headers: { 'retry-after': '15', 'x-ratelimit-remaining': '0' },
        expectedKind: ReplaceOrderErrorKind.RetryableTransport,
        expectedAction: StopReplaceHttpRecoveryAction.RetryableTransport,
        expectedDetail: 'RATE_LIMITED',
        retryable: true,
        expectRetryNotBefore: true,
      },
      {
        name: '503 broker unavailable',
        status: 503,
        body: { code: 50300000, message: 'service temporarily unavailable' },
        expectedKind: ReplaceOrderErrorKind.RetryableTransport,
        expectedAction: StopReplaceHttpRecoveryAction.RetryableTransport,
        expectedDetail: 'BROKER_SERVER_ERROR',
        retryable: true,
      },
      {
        name: '403 forbidden auth',
        status: 403,
        body: { code: 40310000, message: 'forbidden' },
        expectedKind: ReplaceOrderErrorKind.FatalContract,
        expectedAction: StopReplaceHttpRecoveryAction.FatalContract,
        expectedDetail: 'FORBIDDEN',
        retryable: false,
      },
    ]

    for (const testCase of cases) {
      let calls = 0
      const mockClient = HttpClient.make((request) => {
        calls += 1
        return Effect.succeed(jsonHttpResponse(request, testCase.status, testCase.body, testCase.headers ?? {}))
      })

      const error = await Effect.runPromise(
        Effect.flip(replaceOrder(connection, mockClient, { request: longReplaceRequest })),
      )

      expect(calls, testCase.name).toBe(1)
      expect(error.kind, testCase.name).toBe(testCase.expectedKind)
      expect(error.recoveryAction, testCase.name).toBe(testCase.expectedAction)
      expect(error.httpFailure?.detail, testCase.name).toBe(testCase.expectedDetail)
      expect(error.retryable, testCase.name).toBe(testCase.retryable)
      expect(error.sentToBroker, testCase.name).toBe(true)
      expect(error.status, testCase.name).toBe(testCase.status)
      if (testCase.expectRetryNotBefore === true) {
        expect(error.retryNotBefore, testCase.name).toBeDefined()
        expect(error.rateLimit?.retryAfter, testCase.name).toBe('15')
      }
    }
  })

  test('fails closed on broken replaced_by readback lineage and broken OCO parent linkage', async () => {
    const standaloneRequest: StopLegReplaceRequestInput = {
      brokerOrderId: priorStopId,
      symbol: 'AAPL',
      side: PositionSide.Long,
      currentStopPriceMicros: 199_000_000n,
      stopPriceMicros: 200_000_000n,
      limitSlippageBps: 25,
      currentClientOrderId: 'b1_prior_stop_leg',
    }
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(standaloneRequest))
    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      order_class: OrderClass.Simple,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.New,
    })
    const rawPriorBrokenLineage = makeRawOrder({
      id: priorStopId,
      order_class: OrderClass.Simple,
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:45:00.000Z',
      replaced_by: '99999999-9999-4999-8999-999999999999',
    })

    const brokenLineageClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement))
      return Effect.succeed(jsonHttpResponse(request, 200, rawPriorBrokenLineage))
    })

    const lineageError = await Effect.runPromise(
      Effect.flip(replaceOrder(connection, brokenLineageClient, { request: standaloneRequest })),
    )
    expect(lineageError.kind).toBe(ReplaceOrderErrorKind.LineageVerificationFailed)
    expect(lineageError.lineageReason).toBe('BROKEN_REPLACED_BY_LINEAGE')
    expect(lineageError.retryable).toBe(false)

    // Detached replacement leg from bracket parent legs -> BROKEN_OCO_LINKAGE
    const preparedBracket = Result.getOrThrow(buildAtomicStopReplaceRequest(longReplaceRequest))
    const rawBracketReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: preparedBracket.clientOrderId,
      replaces: priorStopId,
      stop_price: preparedBracket.body.stop_price,
      limit_price: preparedBracket.body.limit_price,
      status: OrderStatus.New,
    })
    const rawPriorGood = makeRawOrder({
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
    const rawParentWithoutReplacementLeg = makeRawOrder({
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
      legs: [rawTakeProfit],
    })

    const brokenOcoClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') return Effect.succeed(jsonHttpResponse(request, 200, rawBracketReplacement))
      if (request.url.includes(bracketParentId))
        return Effect.succeed(jsonHttpResponse(request, 200, rawParentWithoutReplacementLeg))
      return Effect.succeed(jsonHttpResponse(request, 200, rawPriorGood))
    })

    const ocoError = await Effect.runPromise(
      Effect.flip(
        replaceOrder(connection, brokenOcoClient, {
          request: longReplaceRequest,
          parentBrokerOrderId: bracketParentId,
          priorTakeProfitLeg: makePriorTakeProfitOrder(),
        }),
      ),
    )
    expect(ocoError.kind).toBe(ReplaceOrderErrorKind.LineageVerificationFailed)
    expect(ocoError.lineageReason).toBe('BROKEN_OCO_LINKAGE')
  })

  test('fails closed on invalid request without sending HTTP traffic and on timeout with redacted diagnostics', async () => {
    let calls = 0
    const mockClient = HttpClient.make(() => {
      calls += 1
      return Effect.die(new Error('should not execute'))
    })

    const invalidInput: ReplaceStopOrderInput = {
      request: { ...longReplaceRequest, stopPriceMicros: 198_000_000n },
    }
    const invalidError = await Effect.runPromise(Effect.flip(replaceOrder(connection, mockClient, invalidInput)))
    expect(calls).toBe(0)
    expect(invalidError.kind).toBe(ReplaceOrderErrorKind.InvalidRequest)
    expect(invalidError.sentToBroker).toBe(false)

    const hangingClient = HttpClient.make(() => Effect.never)
    const timeoutExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          replaceOrder(connection, hangingClient, { request: longReplaceRequest, timeoutMs: 250 }),
        )
        yield* TestClock.adjust('300 millis')
        return yield* Fiber.await(fiber)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(Exit.isSuccess(timeoutExit)).toBe(true)
    if (Exit.isSuccess(timeoutExit)) {
      expect(Exit.isFailure(timeoutExit.value)).toBe(true)
      const failure = Exit.isFailure(timeoutExit.value) ? timeoutExit.value.cause : undefined
      expect(String(failure)).toContain('ReplaceOrderError')
      expect(String(failure)).not.toContain('paper-key-secret-id')
      expect(String(failure)).not.toContain('paper-secret-value')
    }
  })

  test('wires replaceStopOrder through makeMutation with mutation-authority gate and projection withMutation guard', async () => {
    const phases: string[] = []
    const standaloneRequest: StopLegReplaceRequestInput = {
      brokerOrderId: priorStopId,
      symbol: 'AAPL',
      side: PositionSide.Long,
      currentStopPriceMicros: 199_000_000n,
      stopPriceMicros: 200_000_000n,
      limitSlippageBps: 25,
      currentClientOrderId: 'b1_prior_stop_leg',
    }
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(standaloneRequest))
    const mockClient = HttpClient.make((request) => {
      phases.push(`${request.method}:${new URL(request.url).pathname}`)
      if (request.method === 'PATCH') {
        return Effect.succeed(
          jsonHttpResponse(
            request,
            200,
            makeRawOrder({
              id: replacementStopId,
              client_order_id: prepared.clientOrderId,
              replaces: priorStopId,
              order_class: OrderClass.Simple,
              stop_price: prepared.body.stop_price,
              limit_price: prepared.body.limit_price,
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
            replaced_by: replacementStopId,
          }),
        ),
      )
    })

    const unexpected = <A>(label: string): Effect.Effect<A> => Effect.die(new Error(`unexpected ${label}`))
    const baseRead: BrokerReadShape = {
      account: unexpected('account'),
      accountConfiguration: unexpected('accountConfiguration'),
      assetBySymbol: unusedAssetBySymbol,
      positions: unexpected('positions'),
      orders: () => unexpected('orders'),
      orderById: () => unexpected('orderById'),
      orderByClientId: () => unexpected('orderByClientId'),
      feeActivities: () => unexpected('feeActivities'),
      fillActivities: () => unexpected('fillActivities'),
      marketCalendar: unusedMarketCalendar,
    }
    const session: BrokerSessionShape = {
      connection,
      preflight,
      read: {
        ...baseRead,
        projection: {
          fresh: baseRead,
          reconciliationSnapshot: unexpected('reconciliationSnapshot'),
          submissionSnapshot: () => unexpected('submissionSnapshot'),
          invalidate: unexpected('invalidate'),
          withMutation: (effect) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                phases.push('mutation:begin')
              }),
              () => effect,
              () =>
                Effect.sync(() => {
                  phases.push('mutation:end')
                }),
            ),
        },
      },
    }

    // Read-only authority is rejected before replaceStopOrder can be acquired.
    const denied = await Effect.runPromise(Effect.flip(makeMutation(session, readOnlyAuthority, mockClient)))
    expect(denied.message).toContain('explicit mutation broker access')

    const receipt = await Effect.runPromise(
      makeMutation(session, mutationAuthority, mockClient).pipe(
        Effect.flatMap((mutation) => {
          expect(mutation.replaceStopOrder).toBeDefined()
          return mutation.replaceStopOrder!({ request: standaloneRequest })
        }),
      ),
    )
    expect(receipt.lineage.replacementBrokerOrderId).toBe(replacementStopId)
    expect(phases).toEqual([
      'mutation:begin',
      `PATCH:/v2/orders/${priorStopId}`,
      `GET:/v2/orders/${priorStopId}`,
      'mutation:end',
    ])
  })

  test('overlaps prior-stop and parent-group readbacks after PATCH in one 120ms RTT', async () => {
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(longReplaceRequest))
    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.Accepted,
    })
    const rawPriorReplaced = makeRawOrder({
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
    let inFlightGets = 0
    let maxInFlightGets = 0
    const mockClient = HttpClient.make((request, url) => {
      if (request.method === 'PATCH') {
        return Effect.succeed(jsonHttpResponse(request, 200, rawReplacement, { 'x-request-id': 'req-patch' }))
      }
      inFlightGets += 1
      maxInFlightGets = Math.max(maxInFlightGets, inFlightGets)
      return Effect.sleep(120).pipe(
        Effect.andThen(
          Effect.sync(() => {
            inFlightGets -= 1
            if (url.pathname === `/v2/orders/${priorStopId}`) {
              return jsonHttpResponse(request, 200, rawPriorReplaced, { 'x-request-id': 'req-prior' })
            }
            return jsonHttpResponse(request, 200, rawBracketParent, { 'x-request-id': 'req-parent' })
          }),
        ),
      )
    })
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* replaceOrder(connection, mockClient, {
          request: longReplaceRequest,
          expectedQuantityAtoms: '10000000000',
          parentBrokerOrderId: bracketParentId,
          priorTakeProfitLeg: makePriorTakeProfitOrder(),
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(120)
        const receipt = yield* Fiber.join(fiber)
        expect(maxInFlightGets).toBe(2)
        expect(receipt.priorReadbackEvidence.requestId).toBe('req-prior')
        expect(receipt.parentReadbackEvidence?.requestId).toBe('req-parent')
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test('shares one bounded total timeoutMs deadline across PATCH and readbacks', async () => {
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(longReplaceRequest))
    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.Accepted,
    })
    const rawPriorReplaced = makeRawOrder({
      id: priorStopId,
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:45:00.000Z',
      replaced_by: replacementStopId,
    })
    let getCalls = 0
    const mockClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') {
        return Effect.sleep('180 millis').pipe(
          Effect.as(jsonHttpResponse(request, 200, rawReplacement, { 'x-request-id': 'req-patch' })),
        )
      }
      getCalls += 1
      return Effect.sleep('100 millis').pipe(
        Effect.as(jsonHttpResponse(request, 200, rawPriorReplaced, { 'x-request-id': 'req-prior' })),
      )
    })
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.flip(
          replaceOrder(connection, mockClient, {
            request: longReplaceRequest,
            expectedQuantityAtoms: '10000000000',
            timeoutMs: 250,
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(180)
        yield* TestClock.adjust(70)
        return yield* Fiber.join(fiber)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(getCalls).toBe(1)
    expect(error.kind).toBe(ReplaceOrderErrorKind.ReadbackFailed)
    expect(error.retryable).toBe(true)
    expect(error.sentToBroker).toBe(true)
    expect(error.message).toContain('250ms')
  })

  test('skips readback HTTP requests immediately when PATCH consumes the full timeoutMs budget', async () => {
    const prepared = Result.getOrThrow(buildAtomicStopReplaceRequest(longReplaceRequest))
    const rawReplacement = makeRawOrder({
      id: replacementStopId,
      client_order_id: prepared.clientOrderId,
      replaces: priorStopId,
      stop_price: prepared.body.stop_price,
      limit_price: prepared.body.limit_price,
      status: OrderStatus.Accepted,
    })
    const rawPriorReplaced = makeRawOrder({
      id: priorStopId,
      status: OrderStatus.Replaced,
      replaced_at: '2026-07-01T14:45:00.000Z',
      replaced_by: replacementStopId,
    })
    let getCalls = 0
    let nowMs = 1_000
    const manualClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => nowMs,
      currentTimeMillis: Effect.sync(() => nowMs),
      monotonicTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
      monotonicTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
      currentTimeNanosUnsafe: () => BigInt(nowMs) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(nowMs) * 1_000_000n),
      sleep: () => Effect.never,
    }
    const mockClient = HttpClient.make((request) => {
      if (request.method === 'PATCH') {
        return Effect.sync(() => {
          nowMs += 250
          return jsonHttpResponse(request, 200, rawReplacement, { 'x-request-id': 'req-patch' })
        })
      }
      getCalls += 1
      return Effect.succeed(jsonHttpResponse(request, 200, rawPriorReplaced, { 'x-request-id': 'req-prior' }))
    })
    const error = await Effect.runPromise(
      Effect.flip(
        replaceOrder(connection, mockClient, {
          request: longReplaceRequest,
          expectedQuantityAtoms: '10000000000',
          timeoutMs: 250,
        }),
      ).pipe(Effect.provideService(Clock.Clock, manualClock)),
    )
    expect(getCalls).toBe(0)
    expect(error.kind).toBe(ReplaceOrderErrorKind.ReadbackFailed)
    expect(error.retryable).toBe(true)
    expect(error.sentToBroker).toBe(true)
  })
})
