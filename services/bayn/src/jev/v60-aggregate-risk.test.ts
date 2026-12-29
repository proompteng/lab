import { describe, expect, test } from 'bun:test'

import { OrderSide, OrderStatus, OrderType, type Order } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { entryCapacity } from './entry-capacity'
import { candidateJevProtocolV59Document } from './protocol'
import { makeScaleFixture, TRIPLE_RISK_FLAGS, type HeldPositionSpec } from './xenon-risk.test-support'

const equityMicros = '92547820000'
const held = (short: boolean): HeldPositionSpec => ({
  symbol: 'NVDA',
  quantityAtoms: ((short ? -100n : 100n) * quantityScale).toString(),
  averageEntryPriceMicros: short ? '101000000' : '99000000',
  marketPriceMicros: '100000000',
  stopPriceMicros: short ? '101500000' : '98500000',
  stopLimitPriceMicros: short ? '101710000' : '98300000',
  profitLimitPriceMicros: short ? '85000000' : '115000000',
})

describe('V60 held and reserved orders', () => {
  for (const short of [false, true]) {
    test(`requires exact residual protection and consumes only ${short ? 'short' : 'long'} exits`, () => {
      const { protocol, portfolio } = makeScaleFixture({ equityMicros, heldPositions: [held(short)] })
      const { brokerState } = portfolio
      const capacity = (orders: readonly Order[]) =>
        entryCapacity(
          { protocol, portfolio: { ...portfolio, brokerState: { ...brokerState, orders } } },
          { featureFlags: TRIPLE_RISK_FLAGS },
        )
      const stop = {
        ...brokerState.orders.find((order) => order.orderType === OrderType.StopLimit)!,
        status: OrderStatus.New,
      }
      const profit = brokerState.orders.find(
        (order) => order.orderType === OrderType.Limit && order.parentBrokerOrderId !== undefined,
      )!
      const pending = { ...stop, status: OrderStatus.Pending }
      const half = { ...stop, quantityAtoms: (50n * quantityScale).toString() }
      const reserved = { ...profit, symbol: 'QQQ', side: OrderSide.Buy, brokerOrderId: 'reserved' }
      for (const orders of [
        [],
        [{ ...stop, quantityAtoms: (60n * quantityScale).toString() }],
        [{ ...stop, quantityAtoms: (120n * quantityScale).toString() }],
        [half, { ...half, brokerOrderId: 'duplicate-group' }],
        [pending],
        [pending, { ...profit, quantityAtoms: half.quantityAtoms }],
        [pending, { ...profit, status: OrderStatus.Pending }],
        [stop, profit, reserved],
        [stop, profit, { ...reserved, status: OrderStatus.Pending }],
        [stop, profit, { ...reserved, symbol: stop.symbol }],
        [stop, profit, stop],
      ])
        expect(capacity(orders)).toBeNull()

      const split = capacity([half, { ...half, parentBrokerOrderId: 'second', brokerOrderId: 'second-stop' }])
      // Each separately executable stop reserves its own rounded exit fees.
      expect(split?.heldOpenRiskMicros).toBe(short ? 171_020_000n : 170_262_498n)

      const { parentBrokerOrderId: _parent, ...ocoRoot } = profit
      for (const orders of [
        [stop, profit],
        [pending, profit],
        [{ ...pending, parentBrokerOrderId: ocoRoot.brokerOrderId }, ocoRoot],
        [stop, profit, { ...reserved, status: OrderStatus.Canceled }],
        [
          {
            ...stop,
            status: OrderStatus.PartiallyFilled,
            quantityAtoms: (150n * quantityScale).toString(),
            filledQuantityAtoms: half.quantityAtoms,
          },
        ],
      ]) {
        const cap = capacity(orders)
        const risk = short ? 171_010_000n : 170_242_498n
        expect(cap?.heldOpenRiskMicros).toBe(risk)
        expect(cap?.remainingOpenRiskMicros).toBe(10_411_629_750n - risk)
        expect(cap?.heldClusterDirectionCounts.get(`SEMICONDUCTORS:${short ? 'SHORT' : 'LONG'}`)).toBe(1)
      }
    })
  }

  test('keeps V59 uncovered-position replay unchanged', () => {
    const { protocol, portfolio } = makeScaleFixture({
      equityMicros,
      protocolDocument: candidateJevProtocolV59Document,
      heldPositions: [held(false)],
    })
    expect(
      entryCapacity({
        protocol,
        portfolio: { ...portfolio, brokerState: { ...portfolio.brokerState, orders: [] } },
      })?.heldOpenRiskMicros,
    ).toBe(1_545_548_594n)
  })
})
