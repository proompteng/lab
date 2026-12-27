import { describe, expect, test } from 'bun:test'

import { Redacted, Result } from 'effect'

import { BrokerEnvironment } from '../../execution/authority'
import { BrokerProvider, alpacaLiveBaseUrl, decodeBrokerConnection } from '../connection'
import {
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  PositionSide,
  TimeInForce,
  type Order,
} from './model'
import {
  StopReplaceHttpRecoveryAction,
  buildAtomicStopReplaceRequest,
  classifyStopReplaceHttpFailure,
  decodeStopLegReplaceRequest,
  deriveStopReplaceClientOrderId,
  replaceOrderPath,
  replaceOrderUrl,
  verifyReplacedStopLineage,
  type StopLegReplaceRequestInput,
  type StopReplaceHttpFailureDetail,
  type StopReplaceLineageErrorReason,
} from './replace-order'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const assetId = 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415'
const bracketParentId = '11111111-1111-4111-8111-111111111111'
const priorStopId = '22222222-2222-4222-8222-222222222222'
const replacementStopId = '33333333-3333-4333-8333-333333333333'
const takeProfitId = '44444444-4444-4444-8444-444444444444'

const liveConnection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Live,
    baseUrl: alpacaLiveBaseUrl,
    expectedAccountId: accountId,
    key: Redacted.make('live-key'),
    secret: Redacted.make('live-secret'),
    proxyUrl: 'http://proxy.test:3128',
    operationTimeoutMs: 30_000,
    retryAttempts: 2,
  }),
)

type OrderOverrides = {
  readonly [K in keyof Order]?: Order[K] | undefined
}

const makeOrder = (overrides: OrderOverrides = {}): Order => {
  const base: Order = {
    accountId,
    brokerOrderId: priorStopId,
    clientOrderId: 'b1_prior_stop_leg',
    createdAt: '2026-07-01T14:30:00.000Z',
    assetId,
    symbol: 'AAPL',
    assetClass: AssetClass.UsEquity,
    quantityAtoms: '10000000000',
    filledQuantityAtoms: '0',
    parentBrokerOrderId: bracketParentId,
    orderClass: OrderClass.Bracket,
    orderType: OrderType.StopLimit,
    side: OrderSide.Sell,
    timeInForce: TimeInForce.Day,
    stopPriceMicros: '199000000',
    limitPriceMicros: '198500000',
    status: OrderStatus.New,
    extendedHours: false,
    observedAt: '2026-07-01T14:45:00.000Z',
  }
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return merged as unknown as Order
}

const withOrderOverrides = (order: Order, overrides: OrderOverrides): Order => {
  const merged: Record<string, unknown> = { ...order }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return merged as unknown as Order
}

const longBaseRequest: StopLegReplaceRequestInput = {
  brokerOrderId: priorStopId,
  symbol: 'AAPL',
  side: PositionSide.Long,
  currentStopPriceMicros: 199_000_000n,
  stopPriceMicros: 200_600_000n,
  takeProfitLimitPriceMicros: 204_000_000n,
  limitSlippageBps: 25,
  currentClientOrderId: 'b1_prior_stop_leg',
}

const shortBaseRequest: StopLegReplaceRequestInput = {
  brokerOrderId: priorStopId,
  symbol: 'NVDA',
  side: PositionSide.Short,
  currentStopPriceMicros: 141_400_000n,
  stopPriceMicros: 139_580_000n,
  takeProfitLimitPriceMicros: 137_200_000n,
  limitSlippageBps: 25,
  currentClientOrderId: 'b1_prior_short_stop_leg',
}

describe('buildAtomicStopReplaceRequest', () => {
  test('builds a deterministic LONG (sell stop-limit) +30 bps breakeven ratchet with quantized collar and minimal PATCH body', () => {
    const built = Result.getOrThrow(buildAtomicStopReplaceRequest(longBaseRequest))

    expect(built.method).toBe('PATCH')
    expect(built.path).toBe(`/v2/orders/${priorStopId}`)
    expect(built.positionSide).toBe(PositionSide.Long)
    expect(built.orderSide).toBe(OrderSide.Sell)
    expect(built.stopPriceMicros).toBe(200_600_000n)
    // 200.60 * (1 - 0.0025) = 200.0985 -> quantized UP to 200.10 (<= stop)
    expect(built.stopLimitPriceMicros).toBe(200_100_000n)
    expect(built.stopLimitPriceMicros <= built.stopPriceMicros).toBe(true)
    expect(built.body).toEqual({
      stop_price: '200.6',
      limit_price: '200.1',
      client_order_id: built.clientOrderId,
    })
    expect(Object.keys(built.body).sort()).toEqual(['client_order_id', 'limit_price', 'stop_price'])
    expect('qty' in built.body).toBe(false)
    expect('time_in_force' in built.body).toBe(false)
    expect(built.clientOrderId.startsWith('b1r_')).toBe(true)
    expect(built.clientOrderId.length).toBeLessThanOrEqual(48)
    expect(built.requestHash).toMatch(/^[a-f0-9]{64}$/)
  })

  test('builds a deterministic SHORT (buy stop-limit, RESISTANCE_REJECTION) ratchet with quantized upper collar', () => {
    const built = Result.getOrThrow(buildAtomicStopReplaceRequest(shortBaseRequest))

    expect(built.method).toBe('PATCH')
    expect(built.path).toBe(`/v2/orders/${priorStopId}`)
    expect(built.positionSide).toBe(PositionSide.Short)
    expect(built.orderSide).toBe(OrderSide.Buy)
    expect(built.stopPriceMicros).toBe(139_580_000n)
    // 139.58 * (1 + 0.0025) = 139.92895 -> quantized DOWN to 139.92 (>= stop)
    expect(built.stopLimitPriceMicros).toBe(139_920_000n)
    expect(built.stopLimitPriceMicros >= built.stopPriceMicros).toBe(true)
    expect(built.body).toEqual({
      stop_price: '139.58',
      limit_price: '139.92',
      client_order_id: built.clientOrderId,
    })
    expect(Object.keys(built.body).sort()).toEqual(['client_order_id', 'limit_price', 'stop_price'])
  })

  test('quantizes sub-tick stops in the protective direction for both LONG and SHORT', () => {
    const longSubTick = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        ...longBaseRequest,
        stopPriceMicros: 200_604_000n,
      }),
    )
    expect(longSubTick.stopPriceMicros).toBe(200_610_000n)
    expect(longSubTick.stopLimitPriceMicros <= longSubTick.stopPriceMicros).toBe(true)

    const shortSubTick = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        ...shortBaseRequest,
        stopPriceMicros: 139_586_000n,
      }),
    )
    expect(shortSubTick.stopPriceMicros).toBe(139_580_000n)
    expect(shortSubTick.stopLimitPriceMicros >= shortSubTick.stopPriceMicros).toBe(true)
  })

  test('allows equal stop price (non-loosening) and 0 bps slippage collar, and supports sub-$1 equities and crypto longs', () => {
    const equalStop = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        ...longBaseRequest,
        stopPriceMicros: longBaseRequest.currentStopPriceMicros,
        limitSlippageBps: 0,
      }),
    )
    expect(equalStop.stopPriceMicros).toBe(199_000_000n)
    expect(equalStop.stopLimitPriceMicros).toBe(199_000_000n)

    const subDollar = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: priorStopId,
        symbol: 'PENNY',
        side: PositionSide.Long,
        currentStopPriceMicros: 490_000n,
        stopPriceMicros: 500_050n,
        takeProfitLimitPriceMicros: 600_000n,
        limitSlippageBps: 50,
        currentClientOrderId: 'b1_penny_stop',
      }),
    )
    expect(subDollar.stopPriceMicros).toBe(500_100n)
    expect(subDollar.stopLimitPriceMicros).toBe(497_600n)
    expect(subDollar.body.stop_price).toBe('0.5001')
    expect(subDollar.body.limit_price).toBe('0.4976')

    const cryptoLong = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        brokerOrderId: priorStopId,
        symbol: 'BTC/USD',
        side: PositionSide.Long,
        currentStopPriceMicros: 84_000_000_000n,
        stopPriceMicros: 85_123_456_789n,
        limitSlippageBps: 20,
        currentClientOrderId: 'b1_btc_stop',
      }),
    )
    expect(cryptoLong.stopPriceMicros).toBe(85_123_456_789n)
    expect(cryptoLong.stopLimitPriceMicros <= cryptoLong.stopPriceMicros).toBe(true)
  })

  test('URL-encodes brokerOrderId in PATCH path and replaceOrderUrl', () => {
    const encoded = Result.getOrThrow(
      buildAtomicStopReplaceRequest({
        ...longBaseRequest,
        brokerOrderId: 'stop/leg?unsafe=1#frag',
      }),
    )
    expect(encoded.path).toBe('/v2/orders/stop%2Fleg%3Funsafe%3D1%23frag')
    expect(replaceOrderPath('stop/leg')).toBe('/v2/orders/stop%2Fleg')
    expect(replaceOrderUrl(liveConnection, 'stop/leg').toString()).toBe(`${alpacaLiveBaseUrl}/v2/orders/stop%2Fleg`)
  })

  test('generates identical deterministic canonical client_order_id across repeated calls and distinct IDs on input change', () => {
    const first = Result.getOrThrow(buildAtomicStopReplaceRequest(longBaseRequest))
    const second = Result.getOrThrow(buildAtomicStopReplaceRequest({ ...longBaseRequest }))
    const shifted = Result.getOrThrow(
      buildAtomicStopReplaceRequest({ ...longBaseRequest, stopPriceMicros: 200_610_000n }),
    )
    const rekeyed = Result.getOrThrow(buildAtomicStopReplaceRequest({ ...longBaseRequest, ratchetKey: 'step-2' }))

    expect(first.clientOrderId).toBe(second.clientOrderId)
    expect(first.requestHash).toBe(second.requestHash)
    expect(first.body).toEqual(second.body)
    expect(shifted.clientOrderId).not.toBe(first.clientOrderId)
    expect(rekeyed.clientOrderId).not.toBe(first.clientOrderId)
  })

  test('fails closed when loosening protection on LONG or SHORT (including sub-tick loosening)', () => {
    const longLoosen = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      stopPriceMicros: 198_990_000n,
    })
    expect(Result.isFailure(longLoosen)).toBe(true)
    if (Result.isFailure(longLoosen)) expect(longLoosen.failure.reason).toBe('STOP_LOOSENS_PROTECTION')

    // Sub-tick loosening on LONG (198.995 would round UP to 199.00 if not checked before quantization)
    const longSubTickLoosen = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      stopPriceMicros: 198_995_000n,
    })
    expect(Result.isFailure(longSubTickLoosen)).toBe(true)
    if (Result.isFailure(longSubTickLoosen)) expect(longSubTickLoosen.failure.reason).toBe('STOP_LOOSENS_PROTECTION')

    const shortLoosen = buildAtomicStopReplaceRequest({
      ...shortBaseRequest,
      stopPriceMicros: 141_410_000n,
    })
    expect(Result.isFailure(shortLoosen)).toBe(true)
    if (Result.isFailure(shortLoosen)) expect(shortLoosen.failure.reason).toBe('STOP_LOOSENS_PROTECTION')

    // Sub-tick loosening on SHORT (141.405 would round DOWN to 141.40 if not checked before quantization)
    const shortSubTickLoosen = buildAtomicStopReplaceRequest({
      ...shortBaseRequest,
      stopPriceMicros: 141_405_000n,
    })
    expect(Result.isFailure(shortSubTickLoosen)).toBe(true)
    if (Result.isFailure(shortSubTickLoosen)) expect(shortSubTickLoosen.failure.reason).toBe('STOP_LOOSENS_PROTECTION')

    expect(Result.isFailure(decodeStopLegReplaceRequest({ ...longBaseRequest, stopPriceMicros: 198_000_000n }))).toBe(
      true,
    )
  })

  test('fails closed when stop crosses or touches sealed take-profit target (raw or post-quantization)', () => {
    const longCross = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      stopPriceMicros: 204_000_000n,
    })
    expect(Result.isFailure(longCross)).toBe(true)
    if (Result.isFailure(longCross)) expect(longCross.failure.reason).toBe('STOP_CROSSES_TAKE_PROFIT')

    // Raw is below TP (203.995 < 204.00) but UP quantization hits 204.00
    const longQuantizedCross = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      stopPriceMicros: 203_995_000n,
    })
    expect(Result.isFailure(longQuantizedCross)).toBe(true)
    if (Result.isFailure(longQuantizedCross)) expect(longQuantizedCross.failure.reason).toBe('STOP_CROSSES_TAKE_PROFIT')

    const shortCross = buildAtomicStopReplaceRequest({
      ...shortBaseRequest,
      stopPriceMicros: 137_200_000n,
    })
    expect(Result.isFailure(shortCross)).toBe(true)
    if (Result.isFailure(shortCross)) expect(shortCross.failure.reason).toBe('STOP_CROSSES_TAKE_PROFIT')

    // Raw is above TP (137.205 > 137.20) but DOWN quantization hits 137.20
    const shortQuantizedCross = buildAtomicStopReplaceRequest({
      ...shortBaseRequest,
      stopPriceMicros: 137_205_000n,
    })
    expect(Result.isFailure(shortQuantizedCross)).toBe(true)
    if (Result.isFailure(shortQuantizedCross)) {
      expect(shortQuantizedCross.failure.reason).toBe('STOP_CROSSES_TAKE_PROFIT')
    }
  })

  test('fails closed on zero/negative micros, invalid bps, crypto short, and excess properties', () => {
    for (const bad of [
      { ...longBaseRequest, currentStopPriceMicros: 0n },
      { ...longBaseRequest, stopPriceMicros: 0n },
      { ...longBaseRequest, stopPriceMicros: -100_000_000n },
      { ...longBaseRequest, takeProfitLimitPriceMicros: -1n },
      { ...longBaseRequest, limitSlippageBps: -1 },
      { ...longBaseRequest, limitSlippageBps: 5_001 },
      { ...longBaseRequest, limitSlippageBps: 12.5 },
      { ...longBaseRequest, brokerOrderId: '   ' },
    ]) {
      const result = buildAtomicStopReplaceRequest(bad)
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) expect(result.failure.reason).toBe('INVALID_REQUEST')
    }

    const cryptoShort = buildAtomicStopReplaceRequest({
      ...shortBaseRequest,
      symbol: 'BTC/USD',
    })
    expect(Result.isFailure(cryptoShort)).toBe(true)
    if (Result.isFailure(cryptoShort)) expect(cryptoShort.failure.reason).toBe('UNSUPPORTED_MARKET_SIDE')

    const excess = decodeStopLegReplaceRequest({ ...longBaseRequest, qty: '10', time_in_force: 'gtc' })
    expect(Result.isFailure(excess)).toBe(true)
  })

  test('fails closed on client_order_id collision with currentClientOrderId or existingClientOrderIds', () => {
    const derived = Result.getOrThrow(
      deriveStopReplaceClientOrderId({
        brokerOrderId: longBaseRequest.brokerOrderId,
        symbol: longBaseRequest.symbol,
        side: longBaseRequest.side,
        stopPriceMicros: 200_600_000n,
        stopLimitPriceMicros: 200_100_000n,
      }),
    )

    const currentCollision = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      currentClientOrderId: derived,
    })
    expect(Result.isFailure(currentCollision)).toBe(true)
    if (Result.isFailure(currentCollision)) expect(currentCollision.failure.reason).toBe('CLIENT_ORDER_ID_COLLISION')

    const existingCollision = buildAtomicStopReplaceRequest({
      ...longBaseRequest,
      existingClientOrderIds: ['b1_take_profit_leg', derived],
    })
    expect(Result.isFailure(existingCollision)).toBe(true)
    if (Result.isFailure(existingCollision)) expect(existingCollision.failure.reason).toBe('CLIENT_ORDER_ID_COLLISION')
  })
})

describe('verifyReplacedStopLineage', () => {
  test('verifies valid LONG bracket sibling stop replacement with untouched take-profit leg', () => {
    const request = Result.getOrThrow(buildAtomicStopReplaceRequest(longBaseRequest))
    const priorStop = makeOrder({
      brokerOrderId: priorStopId,
      status: OrderStatus.Replaced,
      replacedBy: replacementStopId,
      replacedAt: '2026-07-01T14:45:01.000Z',
    })
    const replacementStop = makeOrder({
      brokerOrderId: replacementStopId,
      clientOrderId: request.clientOrderId,
      replaces: priorStopId,
      status: OrderStatus.New,
      stopPriceMicros: request.stopPriceMicros.toString(),
      limitPriceMicros: request.stopLimitPriceMicros.toString(),
    })
    const takeProfitLeg = makeOrder({
      brokerOrderId: takeProfitId,
      clientOrderId: 'b1_take_profit_leg',
      orderType: OrderType.Limit,
      stopPriceMicros: undefined,
      limitPriceMicros: '204000000',
      status: OrderStatus.Held,
    })

    const verified = Result.getOrThrow(
      verifyReplacedStopLineage({
        request,
        priorStop,
        replacementStop,
        expectedQuantityAtoms: '10000000000',
        takeProfitLeg,
        priorTakeProfitLeg: takeProfitLeg,
      }),
    )

    expect(verified).toEqual({
      priorBrokerOrderId: priorStopId,
      replacementBrokerOrderId: replacementStopId,
      replacementClientOrderId: request.clientOrderId,
      symbol: 'AAPL',
      positionSide: PositionSide.Long,
      orderSide: OrderSide.Sell,
      quantityAtoms: '10000000000',
      priorStopPriceMicros: 199_000_000n,
      stopPriceMicros: 200_600_000n,
      stopLimitPriceMicros: 200_100_000n,
      parentBrokerOrderId: bracketParentId,
      takeProfitBrokerOrderId: takeProfitId,
      takeProfitLimitPriceMicros: 204_000_000n,
    })
  })

  test('verifies valid SHORT OCO parent-child stop replacement (RESISTANCE_REJECTION)', () => {
    const request = Result.getOrThrow(buildAtomicStopReplaceRequest(shortBaseRequest))
    const takeProfitParent = makeOrder({
      brokerOrderId: takeProfitId,
      clientOrderId: 'b1_short_oco_tp_parent',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      orderClass: OrderClass.OneCancelsOther,
      orderType: OrderType.Limit,
      parentBrokerOrderId: undefined,
      stopPriceMicros: undefined,
      limitPriceMicros: '137200000',
      status: OrderStatus.New,
    })
    const priorStop = makeOrder({
      brokerOrderId: priorStopId,
      clientOrderId: 'b1_prior_short_stop_leg',
      symbol: 'NVDA',
      side: OrderSide.Buy,
      orderClass: OrderClass.OneCancelsOther,
      parentBrokerOrderId: takeProfitId,
      stopPriceMicros: '141400000',
      limitPriceMicros: '141750000',
      status: OrderStatus.Replaced,
      replacedBy: replacementStopId,
    })
    const replacementStop = makeOrder({
      brokerOrderId: replacementStopId,
      clientOrderId: request.clientOrderId,
      symbol: 'NVDA',
      side: OrderSide.Buy,
      orderClass: OrderClass.OneCancelsOther,
      parentBrokerOrderId: takeProfitId,
      replaces: priorStopId,
      stopPriceMicros: request.stopPriceMicros.toString(),
      limitPriceMicros: request.stopLimitPriceMicros.toString(),
      status: OrderStatus.Accepted,
    })

    const verified = Result.getOrThrow(
      verifyReplacedStopLineage({
        request,
        priorStop,
        replacementStop,
        takeProfitLeg: takeProfitParent,
      }),
    )

    expect(verified.positionSide).toBe(PositionSide.Short)
    expect(verified.orderSide).toBe(OrderSide.Buy)
    expect(verified.parentBrokerOrderId).toBe(takeProfitId)
    expect(verified.takeProfitBrokerOrderId).toBe(takeProfitId)
  })

  test('fails closed on broken replaced_by / replaces lineage or non-replaced prior status', () => {
    const request = Result.getOrThrow(buildAtomicStopReplaceRequest(longBaseRequest))
    const takeProfitLeg = makeOrder({
      brokerOrderId: takeProfitId,
      clientOrderId: 'b1_tp',
      orderType: OrderType.Limit,
      stopPriceMicros: undefined,
      limitPriceMicros: '204000000',
    })
    const validReplacement = makeOrder({
      brokerOrderId: replacementStopId,
      clientOrderId: request.clientOrderId,
      replaces: priorStopId,
      stopPriceMicros: request.stopPriceMicros.toString(),
      limitPriceMicros: request.stopLimitPriceMicros.toString(),
    })

    const notReplaced = verifyReplacedStopLineage({
      request,
      priorStop: makeOrder({ status: OrderStatus.New, replacedBy: replacementStopId }),
      replacementStop: validReplacement,
      takeProfitLeg,
    })
    expect(Result.isFailure(notReplaced)).toBe(true)
    if (Result.isFailure(notReplaced)) expect(notReplaced.failure.reason).toBe('PRIOR_ORDER_NOT_REPLACED')

    const brokenReplacedBy = verifyReplacedStopLineage({
      request,
      priorStop: makeOrder({
        status: OrderStatus.Replaced,
        replacedBy: '99999999-9999-4999-8999-999999999999',
      }),
      replacementStop: validReplacement,
      takeProfitLeg,
    })
    expect(Result.isFailure(brokenReplacedBy)).toBe(true)
    if (Result.isFailure(brokenReplacedBy)) expect(brokenReplacedBy.failure.reason).toBe('BROKEN_REPLACED_BY_LINEAGE')

    const brokenReplaces = verifyReplacedStopLineage({
      request,
      priorStop: makeOrder({ status: OrderStatus.Replaced, replacedBy: replacementStopId }),
      replacementStop: withOrderOverrides(validReplacement, { replaces: undefined }),
      takeProfitLeg,
    })
    expect(Result.isFailure(brokenReplaces)).toBe(true)
    if (Result.isFailure(brokenReplaces)) expect(brokenReplaces.failure.reason).toBe('BROKEN_REPLACES_LINEAGE')

    const inactiveReplacement = verifyReplacedStopLineage({
      request,
      priorStop: makeOrder({ status: OrderStatus.Replaced, replacedBy: replacementStopId }),
      replacementStop: { ...validReplacement, status: OrderStatus.Canceled },
      takeProfitLeg,
    })
    expect(Result.isFailure(inactiveReplacement)).toBe(true)
    if (Result.isFailure(inactiveReplacement)) {
      expect(inactiveReplacement.failure.reason).toBe('REPLACEMENT_NOT_ACTIVE')
    }
  })

  test('fails closed on mismatched quantity, symbol, side, orderType, price, clientOrderId, or broken OCO linkage', () => {
    const request = Result.getOrThrow(buildAtomicStopReplaceRequest(longBaseRequest))
    const priorStop = makeOrder({ status: OrderStatus.Replaced, replacedBy: replacementStopId })
    const validReplacement = makeOrder({
      brokerOrderId: replacementStopId,
      clientOrderId: request.clientOrderId,
      replaces: priorStopId,
      stopPriceMicros: request.stopPriceMicros.toString(),
      limitPriceMicros: request.stopLimitPriceMicros.toString(),
    })
    const takeProfitLeg = makeOrder({
      brokerOrderId: takeProfitId,
      clientOrderId: 'b1_tp',
      orderType: OrderType.Limit,
      stopPriceMicros: undefined,
      limitPriceMicros: '204000000',
    })

    const cases: readonly {
      readonly name: string
      readonly replacement?: OrderOverrides
      readonly takeProfit?: Order | undefined
      readonly expectedQty?: string
      readonly expectedReason: StopReplaceLineageErrorReason
    }[] = [
      { name: 'mismatched qty', replacement: { quantityAtoms: '9000000000' }, expectedReason: 'QUANTITY_MISMATCH' },
      { name: 'unexpected qty', expectedQty: '11000000000', expectedReason: 'QUANTITY_MISMATCH' },
      { name: 'mismatched symbol', replacement: { symbol: 'MSFT' }, expectedReason: 'SYMBOL_MISMATCH' },
      { name: 'mismatched side', replacement: { side: OrderSide.Buy }, expectedReason: 'SIDE_MISMATCH' },
      { name: 'mismatched type', replacement: { orderType: OrderType.Limit }, expectedReason: 'ORDER_TYPE_MISMATCH' },
      {
        name: 'mutated tif',
        replacement: { timeInForce: TimeInForce.GoodUntilCanceled },
        expectedReason: 'EXECUTION_TERMS_MUTATED',
      },
      {
        name: 'mismatched stop price',
        replacement: { stopPriceMicros: '200590000' },
        expectedReason: 'PRICE_MISMATCH',
      },
      {
        name: 'mismatched limit price',
        replacement: { limitPriceMicros: '200000000' },
        expectedReason: 'PRICE_MISMATCH',
      },
      {
        name: 'mismatched clientOrderId',
        replacement: { clientOrderId: 'b1_other_client' },
        expectedReason: 'CLIENT_ORDER_ID_MISMATCH',
      },
      {
        name: 'detached parentBrokerOrderId',
        replacement: { parentBrokerOrderId: undefined },
        expectedReason: 'BROKEN_OCO_LINKAGE',
      },
      {
        name: 'missing takeProfitLeg for sealed OCO',
        takeProfit: undefined,
        expectedReason: 'MISSING_TAKE_PROFIT_LEG',
      },
      {
        name: 'canceled takeProfitLeg',
        takeProfit: { ...takeProfitLeg, status: OrderStatus.Canceled, canceledAt: '2026-07-01T14:45:01.000Z' },
        expectedReason: 'TAKE_PROFIT_LEG_MUTATED',
      },
      {
        name: 'mutated takeProfitLeg price',
        takeProfit: { ...takeProfitLeg, limitPriceMicros: '205000000' },
        expectedReason: 'TAKE_PROFIT_LEG_MUTATED',
      },
      {
        name: 'unlinked takeProfitLeg',
        takeProfit: { ...takeProfitLeg, parentBrokerOrderId: '55555555-5555-4555-8555-555555555555' },
        expectedReason: 'BROKEN_OCO_LINKAGE',
      },
    ]

    for (const testCase of cases) {
      const replacementStop =
        testCase.replacement === undefined
          ? validReplacement
          : withOrderOverrides(validReplacement, testCase.replacement)
      const result = verifyReplacedStopLineage({
        request,
        priorStop,
        replacementStop,
        ...(testCase.expectedQty === undefined ? {} : { expectedQuantityAtoms: testCase.expectedQty }),
        ...('takeProfit' in testCase
          ? testCase.takeProfit === undefined
            ? {}
            : { takeProfitLeg: testCase.takeProfit }
          : { takeProfitLeg }),
      })
      expect(Result.isFailure(result), testCase.name).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure.reason, testCase.name).toBe(testCase.expectedReason)
      }
    }
  })
})

describe('classifyStopReplaceHttpFailure', () => {
  test('classifies HTTP 422 stop-crossed-market retrace as RETRACE_OR_UNREPLACEABLE / STOP_CROSSED_MARKET', () => {
    const longRetrace = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 42210000, message: 'stop_price must be less than current price' }),
    )
    expect(longRetrace.action).toBe(StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable)
    expect(longRetrace.detail).toBe('STOP_CROSSED_MARKET')
    expect(longRetrace.retryable).toBe(false)
    expect(longRetrace.brokerCode).toBe('42210000')

    const shortRetrace = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 42210000, message: 'stop_price must be greater than current market price' }),
    )
    expect(shortRetrace.action).toBe(StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable)
    expect(shortRetrace.detail).toBe('STOP_CROSSED_MARKET')
    expect(shortRetrace.retryable).toBe(false)
  })

  test('classifies HTTP 422 already-filled and already-canceled/unreplaceable orders distinctly under RETRACE_OR_UNREPLACEABLE', () => {
    const alreadyFilled = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 42210000, message: 'unable to replace order, order is already filled' }),
    )
    expect(alreadyFilled.action).toBe(StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable)
    expect(alreadyFilled.detail).toBe('ORDER_ALREADY_FILLED')
    expect(alreadyFilled.retryable).toBe(false)

    const alreadyCanceled = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 42210000, message: 'order is already canceled' }),
    )
    expect(alreadyCanceled.action).toBe(StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable)
    expect(alreadyCanceled.detail).toBe('ORDER_UNREPLACEABLE')
    expect(alreadyCanceled.retryable).toBe(false)

    const pendingReplace = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 42210000, message: 'order is in pending_replace state and cannot be replaced' }),
    )
    expect(pendingReplace.action).toBe(StopReplaceHttpRecoveryAction.RetraceOrUnreplaceable)
    expect(pendingReplace.detail).toBe('ORDER_UNREPLACEABLE')
    expect(pendingReplace.retryable).toBe(false)
  })

  test('classifies non-retrace HTTP 422 contract rejections as FATAL_CONTRACT', () => {
    const duplicateClientId = classifyStopReplaceHttpFailure(
      422,
      JSON.stringify({ code: 40010001, message: 'client_order_id must be unique' }),
    )
    expect(duplicateClientId.action).toBe(StopReplaceHttpRecoveryAction.FatalContract)
    expect(duplicateClientId.detail).toBe('CONTRACT_VALIDATION_REJECTED')
    expect(duplicateClientId.retryable).toBe(false)
  })

  test('classifies HTTP 429 and 5xx as RETRYABLE_TRANSPORT', () => {
    const rateLimited = classifyStopReplaceHttpFailure(
      429,
      JSON.stringify({ code: 42910000, message: 'too many requests' }),
    )
    expect(rateLimited.action).toBe(StopReplaceHttpRecoveryAction.RetryableTransport)
    expect(rateLimited.detail).toBe('RATE_LIMITED')
    expect(rateLimited.retryable).toBe(true)

    for (const status of [500, 502, 503, 504]) {
      const serverErr = classifyStopReplaceHttpFailure(status, 'upstream unavailable')
      expect(serverErr.action).toBe(StopReplaceHttpRecoveryAction.RetryableTransport)
      expect(serverErr.detail).toBe('BROKER_SERVER_ERROR')
      expect(serverErr.retryable).toBe(true)
      expect(serverErr.status).toBe(status)
    }
  })

  test('classifies HTTP 400 / 401 / 403 / 404 and unexpected statuses as FATAL_CONTRACT', () => {
    const cases: readonly { readonly status: number; readonly detail: StopReplaceHttpFailureDetail }[] = [
      { status: 400, detail: 'BAD_REQUEST' },
      { status: 401, detail: 'AUTHENTICATION_FAILED' },
      { status: 403, detail: 'FORBIDDEN' },
      { status: 404, detail: 'ORDER_NOT_FOUND' },
      { status: 409, detail: 'UNEXPECTED_HTTP_STATUS' },
    ]

    for (const testCase of cases) {
      const classified = classifyStopReplaceHttpFailure(
        testCase.status,
        JSON.stringify({ code: testCase.status * 10000, message: 'request failed' }),
      )
      expect(classified.action).toBe(StopReplaceHttpRecoveryAction.FatalContract)
      expect(classified.detail).toBe(testCase.detail)
      expect(classified.retryable).toBe(false)
    }
  })
})
