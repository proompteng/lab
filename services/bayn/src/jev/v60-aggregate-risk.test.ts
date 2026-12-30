import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { OrderSide, OrderStatus, OrderType, type Order } from '../execution/contracts'
import { heldBracketRisk } from '../execution/mutation-authority/bracket-risk'
import { reconciledProtectionActivity } from '../execution/reconciled-protection-orders'
import { quantityScale } from '../quantity'
import { entryCapacity } from './entry-capacity'
import { restoreJevObservation } from './observation'
import { decodeJevPortfolio } from './portfolio'
import { candidateJevProtocolV59Document } from './protocol'
import { fundV59Order, selectFundedXenonBasket } from './xenon-basket'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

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
  test('keeps accepted profit siblings distinct from inactive orders through cold replay and submission', () => {
    for (const [stopStatus, profitStatus, working] of [
      [BrokerOrderStatus.Held, BrokerOrderStatus.Accepted, true],
      [BrokerOrderStatus.Held, BrokerOrderStatus.PendingNew, false],
      [BrokerOrderStatus.PendingCancel, BrokerOrderStatus.New, false],
    ] as const) {
      const { observation, protectionGroups } = makeScaleFixture({
        equityMicros,
        heldPositions: [{ ...held(false), stopStatus, profitStatus }],
      })
      const restored = Result.getOrThrow(restoreJevObservation(JSON.parse(JSON.stringify(observation.payload))))
      const state = restored.observation.portfolio.brokerState
      const exits = protectionGroups![0]!.parent.value.legs!
      const brokerRisk = heldBracketRisk(state.positions, exits, state.account.observedAt)
      const capacity = entryCapacity(restored.observation, { featureFlags: TRIPLE_RISK_FLAGS })
      if (working) {
        expect(state.orders.filter(({ status }) => status === OrderStatus.Pending)).toHaveLength(2)
        expect(Result.getOrThrow(brokerRisk)).toBe(170_242_498n)
        expect(capacity?.heldOpenRiskMicros).toBe(170_242_498n)
        const { portfolio, protocol } = restored.observation
        expect(
          Result.isFailure(decodeJevPortfolio({ ...portfolio, protectionActivity: { unrelated: 'WORKING' } })),
        ).toBe(true)
        const unverified = { ...portfolio, ...reconciledProtectionActivity({ brokerState: state }) }
        expect(entryCapacity({ protocol, portfolio: unverified })).toBeNull()
      } else {
        expect(Result.isFailure(brokerRisk)).toBe(true)
        expect(capacity).toBeNull()
      }
    }
  })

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
      // Broker residuals can add up to whole shares while each exit settles separately.
      // The two rounded proceeds (or cover debits) cost one more micro than a single combined fill.
      const residuals = capacity([
        { ...stop, filledQuantityAtoms: '49999999000' },
        { ...stop, parentBrokerOrderId: 'second', brokerOrderId: 'second-stop', filledQuantityAtoms: '50000001000' },
      ])
      const marked = 10_000_000_000n
      const settled = short
        ? 5_085_500_102n + 5_085_499_899n + 20_000n - marked
        : marked - (4_915_000_098n - 131_249n) - (4_914_999_901n - 131_248n)
      expect(residuals?.heldOpenRiskMicros).toBe(settled)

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
    const capacity = entryCapacity({
      protocol,
      portfolio: { ...portfolio, brokerState: { ...portfolio.brokerState, orders: [] } },
    })
    expect(capacity?.heldOpenRiskMicros).toBe(1_545_548_594n)
    expect(capacity?.perOrderRiskBudgetMicros).toBe(647_834_740n)
  })
})

describe('V60 aggregate executable funding', () => {
  const options = { featureFlags: TRIPLE_RISK_FLAGS }

  test('reserves the higher bid, not the discounted short limit, against remaining gross and net room', () => {
    const fixture = makeScaleFixture({
      minute: 180,
      equityMicros,
      shortAllowed: true,
      decliningP2: true,
      quotePriceUsd: 100.02,
      initialHalfSpreadUsd: 0.02,
      barVolume: 200_000,
    })
    const observation = fixture.owned.verified
    const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2, ...options }))
    const ctx = plan.featureContexts.find(({ order }) => order.symbol === 'NVDA')!
    const { snapshot } = fixture
    const withoutPrint = {
      ...observation,
      snapshot: { ...snapshot, trades: snapshot.trades.filter((trade) => trade.symbol !== ctx.order.symbol) },
    }
    for (const room of [99_950_000_000n, 100_000_000_000n]) {
      // Two protected shorts already occupy all but the tested room under both 300% caps.
      const { portfolio } = makeScaleFixture({
        minute: 180,
        equityMicros,
        heldPositions: [
          { ...held(true), symbol: 'QQQ', quantityAtoms: '-1000000000000' },
          {
            ...held(true),
            symbol: 'INTC',
            quantityAtoms: '-1000000000000',
            averageEntryPriceMicros: '78000000',
            marketPriceMicros: ((177_643_460_000n - room) / 1000n).toString(),
            stopPriceMicros: '79500000',
            stopLimitPriceMicros: '79700000',
            profitLimitPriceMicros: '65000000',
          },
        ],
      })
      const constrained = entryCapacity({ protocol: fixture.protocol, portfolio }, options)!
      expect(constrained.remainingGrossMicros).toBe(room)
      expect(constrained.maxPortfolioNetMicros + constrained.heldNetMicros).toBe(room)
      const funded = Result.getOrThrow(
        fundV59Order({ ...withoutPrint, portfolio }, constrained, ctx.order, ctx, options),
      )
      const shares = room / 100_000_000n
      expect(funded?.conservativeEconomics).toMatchObject({
        side: 'SHORT',
        quantityAtoms: shares * quantityScale,
        notionalMicros: shares * 99_900_000n,
        exposureNotionalMicros: shares * 100_000_000n,
      })
      expect(funded?.exitPlan.maximumQuantityAtoms).toBe((shares * quantityScale).toString())
    }

    // At 996 shares the $100 bid crosses a cent of sell fees that the $99.90 limit does not.
    // Reserve collateral and fees together at the bid, but keep the lower proceeds for stop loss.
    const power = 149_402_270_000n
    const size = (buyingPowerMicros: bigint) => {
      const capacity = { ...entryCapacity(withoutPrint, options)!, buyingPowerMicros }
      return Result.getOrThrow(fundV59Order(withoutPrint, capacity, ctx.order, ctx, options))?.conservativeEconomics
    }
    expect(size(power)).toMatchObject({
      quantityAtoms: 996n * quantityScale,
      requiredBuyingPowerMicros: power,
      entryFeeMicros: 2_260_000n,
      saleNetProceedsMicros: 99_498_140_000n,
    })
    expect(size(power - 1n)?.quantityAtoms).toBe(995n * quantityScale)
  })

  test('a mixed F3 basket funds whole shares at the exact gross, collateral and stop-loss boundaries', async () => {
    const fixture = makeScaleFixture({
      minute: 1,
      equityMicros,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'up',
      barVolume: 50_000,
    })
    const observation = fixture.owned.verified
    const plan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2, ...options }))
    const capacity = entryCapacity(observation, options)!
    const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
    const lookup = (symbol: string) => ({
      request: batch.requestsBySymbol.get(symbol)!,
      rawResponse: batch.responsesBySymbol.get(symbol),
    })
    const firstShares = (gross: bigint, power: bigint, risk: bigint) => {
      const constrained = {
        ...capacity,
        remainingGrossMicros: gross,
        heldGrossMicros: capacity.maxPortfolioGrossMicros - gross,
        buyingPowerMicros: power,
        remainingOpenRiskMicros: risk,
        heldOpenRiskMicros: 10_411_629_750n - risk,
      }
      const basket = Result.getOrThrow(selectFundedXenonBasket(observation, constrained, plan, lookup, options))
      expect(basket.entryPlanRejections).toEqual({})
      expect(basket.selected).toHaveLength(1)
      return BigInt(basket.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    }
    // Two 601-share buys at $100.31 and two 599-share shorts at $100.27, all individually capped at 210bp.
    // Raw $63k targets would overstate the cost by $11,303.92 before fee and collateral reserves.
    const gross = 2n * (60_286_310_000n + 60_061_730_000n)
    const power = 2n * (60_286_320_000n + 90_093_965_000n)
    const risk = 2n * (1_942_581_908n + 1_942_140_000n)
    expect(firstShares(gross, power, risk)).toBe(601n)
    expect(firstShares(gross - 1n, power, risk)).toBe(600n)
    expect(firstShares(gross, power - 1n, risk)).toBe(600n)
    expect(firstShares(gross, power, risk - 1n)).toBe(600n)
  })
})
