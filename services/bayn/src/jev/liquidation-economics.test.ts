import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { instrumentMarket } from '../instruments'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { heldStopRisk } from './held-stop-risk'
import {
  jevBreakEvenExitBid,
  jevBreakEvenExitLimitPrice,
  jevExitLimitValue,
  jevLiquidationValue,
} from './liquidation-economics'
import { candidateJevProtocolV60Document, defaultJevProtocolDocument, retainedJevProtocolV41Document } from './protocol'
import { shortCoverCostMicros } from './short-entry'

test.each(['BTC/USD', 'ETH/USD', 'SOL/USD', 'NVDA'])(
  '%s take-profit break-even uses its actual limit and preserves exit fees',
  (symbol) => {
    const input = {
      feeAt: '2026-09-04T14:15:00.000Z',
      protocol: defaultJevProtocolDocument,
      symbol,
      quantityAtoms: 100_000_000_000n,
    }
    const acquisitionCostMicros = 10_000_000_000n
    const limit = Result.getOrThrow(
      jevBreakEvenExitLimitPrice({ ...input, acquisitionCostMicros, upperLimitPriceMicros: 200_000_000n }),
    )
    const value = Result.getOrThrow(jevExitLimitValue({ ...input, limitPriceMicros: limit }))
    const proceeds = (limit * input.quantityAtoms) / 1_000_000_000n
    const fees = Result.getOrThrow(
      calculateSessionFees(
        [{ symbol, side: 'sell', quantityAtoms: input.quantityAtoms, notionalMicros: proceeds }],
        input.protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        '2026-09-04T14:15:00.000Z',
      ),
    )
    expect(value.proceedsMicros).toBe(proceeds)
    expect(value.netMicros).toBe(proceeds - fees.cashMicros)
    expect(value.conservativeNetMicros).toBeLessThanOrEqual(value.netMicros)
    expect(value.conservativeNetMicros).toBeGreaterThanOrEqual(acquisitionCostMicros)
    expect(
      Result.getOrThrow(jevExitLimitValue({ ...input, limitPriceMicros: limit - 1n })).conservativeNetMicros,
    ).toBeLessThan(acquisitionCostMicros)
    expect(
      Result.getOrThrow(jevBreakEvenExitBid({ ...input, acquisitionCostMicros, upperBidMicros: 200_000_000n })),
    ).toBeGreaterThan(limit)
  },
)

test('an exit limit rejects a nonpositive price or quantity', () => {
  for (const [limitPriceMicros, quantityAtoms] of [
    [0n, 1n],
    [1n, 0n],
    [1n, -1n],
  ]) {
    expect(
      Result.isFailure(
        jevExitLimitValue({
          feeAt: '2026-09-04T14:15:00.000Z',
          protocol: defaultJevProtocolDocument,
          symbol: 'NVDA',
          limitPriceMicros,
          quantityAtoms,
        }),
      ),
    ).toBe(true)
  }
})

test.each(['BTC/USD', 'ETH/USD', 'SOL/USD', 'NVDA'])(
  '%s break-even is the conservative market bid funds a native bounded sell across fee rounding steps',
  (symbol) => {
    const protocol = defaultJevProtocolDocument
    const quantityAtoms = 100_000_000_000n
    const acquisitionCostMicros = 10_000_000_000n
    const input = { feeAt: '2026-09-04T14:15:00.000Z', protocol, symbol, quantityAtoms }
    const bid = Result.getOrThrow(
      jevBreakEvenExitBid({ ...input, acquisitionCostMicros, upperBidMicros: 200_000_000n }),
    )
    const nativeCash = (bidMicros: bigint) => {
      const pricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          symbol,
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
          quantityAtoms,
          referencePriceMicros: bidMicros,
          limitSlippageBps: BigInt(protocol.maximumEntryLimitSlippageBps),
        }),
      )
      const proceeds = (pricing.expectedExecutionPriceMicros * quantityAtoms) / 1_000_000_000n
      const fees = Result.getOrThrow(
        calculateSessionFees(
          [{ symbol, side: 'sell', quantityAtoms, notionalMicros: proceeds }],
          protocol.executionModel,
          1_000_000n,
          cryptoMaximumTakerFeeBps,
          '2026-09-04T14:15:00.000Z',
        ),
      )
      return proceeds - fees.cashMicros
    }
    expect(nativeCash(bid)).toBeGreaterThanOrEqual(acquisitionCostMicros)
    expect(
      Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: bid })).conservativeNetMicros,
    ).toBeGreaterThanOrEqual(acquisitionCostMicros)
    expect(
      Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: bid - 1n })).conservativeNetMicros,
    ).toBeLessThan(acquisitionCostMicros)
    expect(nativeCash(bid - 1n)).toBeLessThan(acquisitionCostMicros + 10_000n)
    for (const higher of [1n, 10n, 100n, 1_000n, 10_000n])
      expect(nativeCash(bid + higher)).toBeGreaterThanOrEqual(acquisitionCostMicros)
    expect(Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: bid })).netMicros).toBe(nativeCash(bid))
    expect(bid).toBeGreaterThan(100_000_000n)
  },
)

test('an inadequate price bound cannot produce a break-even estimate', () => {
  const result = jevBreakEvenExitBid({
    feeAt: '2026-09-04T14:15:00.000Z',
    protocol: defaultJevProtocolDocument,
    symbol: 'BTC/USD',
    quantityAtoms: 1_000_000_000n,
    acquisitionCostMicros: 100_000_000n,
    upperBidMicros: 100_000_000n,
  })
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure.message).toBe('Liquidation has no bounded break-even bid')
})

test('invalid native sell terms retain the pricing failure', () => {
  const result = jevLiquidationValue({
    feeAt: '2026-09-04T14:15:00.000Z',
    protocol: defaultJevProtocolDocument,
    symbol: 'NVDA',
    quantityAtoms: 0n,
    bidMicros: 100_000_000n,
  })
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure.cause).toMatchObject({ _tag: 'InvalidQuoteBoundIntent' })
})

test('a cent-rounded fee jump above the break-even bid remains funded', () => {
  const protocol = retainedJevProtocolV41Document
  const quantityAtoms = 59_468_593_953n
  const acquisitionCostMicros = 128_059_041_016n
  const input = { feeAt: '2026-09-04T14:15:00.000Z', protocol, symbol: 'BTC/USD', quantityAtoms }
  expect(Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: 2_160_947_485n })).netMicros).toBe(
    acquisitionCostMicros - 957n,
  )
  const bid = Result.getOrThrow(
    jevBreakEvenExitBid({ ...input, acquisitionCostMicros, upperBidMicros: 4_300_000_000n }),
  )
  for (let higher = 0n; higher <= 400n; higher++)
    expect(
      Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: bid + higher })).netMicros,
    ).toBeGreaterThanOrEqual(acquisitionCostMicros)
})

test('the conservative cash floor remains monotone across an actual cent fee jump', () => {
  const input = {
    feeAt: '2026-09-04T14:15:00.000Z',
    protocol: retainedJevProtocolV41Document,
    symbol: 'BTC/USD',
    quantityAtoms: 1_000_000_000n,
  }
  const before = Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: 92_092_092n }))
  const after = Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: 92_092_093n }))
  expect(before.netMicros).toBeGreaterThanOrEqual(91_770_000n)
  expect(after.netMicros).toBeLessThan(91_770_000n)
  expect(after.conservativeNetMicros).toBeGreaterThanOrEqual(before.conservativeNetMicros)
  expect(before.conservativeNetMicros).toBeLessThanOrEqual(before.netMicros)
  expect(after.conservativeNetMicros).toBeLessThanOrEqual(after.netMicros)
})

test('fractional equity liquidation uses the same explicit LIMIT/DAY pricing', () => {
  const protocol = defaultJevProtocolDocument
  const input = {
    feeAt: '2026-09-04T14:15:00.000Z',
    protocol,
    symbol: 'NVDA',
    quantityAtoms: 250_000_000n,
    bidMicros: 100_000_000n,
  }
  const pricing = Result.getOrThrow(
    deriveExecutionIntentPricing({
      symbol: input.symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: input.quantityAtoms,
      referencePriceMicros: input.bidMicros,
      limitSlippageBps: BigInt(protocol.maximumEntryLimitSlippageBps),
    }),
  )
  expect(Result.getOrThrow(jevLiquidationValue(input)).proceedsMicros).toBe(pricing.notionalLimitMicros)
  const bid = Result.getOrThrow(
    jevBreakEvenExitBid({ ...input, acquisitionCostMicros: 25_000_000n, upperBidMicros: 200_000_000n }),
  )
  expect(Result.getOrThrow(jevLiquidationValue({ ...input, bidMicros: bid })).netMicros).toBeGreaterThanOrEqual(
    25_000_000n,
  )
})

test('exit-limit conservative fees follow date-effective SEC and TAF schedules across transitions', () => {
  const base = {
    protocol: defaultJevProtocolDocument,
    symbol: 'NVDA',
    quantityAtoms: 1_000_000_000_000n,
    limitPriceMicros: 100_000_000n,
  }
  // 2023-02-26: effective secSellBps = 0.229 (> static 0.206), taf = 145, cat = 0 => 2_290_000 + 150_000 = 2_440_000.
  const highSec = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2023-02-26T15:00:00.000Z' }))
  expect(highSec.feesMicros).toBe(2_440_000n)
  expect(highSec.conservativeNetMicros).toBeLessThanOrEqual(highSec.netMicros)
  expect(highSec.proceedsMicros - highSec.conservativeNetMicros).toBe(2_450_000n)

  // 2023-02-27: effective secSellBps = 0.08 (< static 0.206), taf = 145, cat = 0 => 800_000 + 150_000 = 950_000.
  const lowSec = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2023-02-27T15:00:00.000Z' }))
  expect(lowSec.feesMicros).toBe(950_000n)
  expect(lowSec.conservativeNetMicros).toBeLessThanOrEqual(lowSec.netMicros)
  expect(lowSec.proceedsMicros - lowSec.conservativeNetMicros).toBe(960_000n)

  // 2026-09-30 (taf=195) vs 2026-10-01 (taf=0)
  const beforeHoliday = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2026-09-30T20:00:00.000Z' }))
  const holidayStart = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2026-10-01T14:00:00.000Z' }))
  expect(beforeHoliday.feesMicros - holidayStart.feesMicros).toBe(200_000n)
  expect(holidayStart.conservativeNetMicros - beforeHoliday.conservativeNetMicros).toBe(200_000n)

  // ET midnight transition: 2027-01-01T04:59:59.999Z (2026-12-31 ET, taf=0) vs 05:00:00.000Z (2027-01-01 ET, taf=195)
  const beforeEtMidnight = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2027-01-01T04:59:59.999Z' }))
  const atEtMidnight = Result.getOrThrow(jevExitLimitValue({ ...base, feeAt: '2027-01-01T05:00:00.000Z' }))
  expect(atEtMidnight.feesMicros - beforeEtMidnight.feesMicros).toBe(200_000n)
  expect(beforeEtMidnight.conservativeNetMicros - atEtMidnight.conservativeNetMicros).toBe(200_000n)
})

test('heldStopRisk reserves date-effective exit and cover fees across LONG and SHORT partial stop slices', () => {
  const longPositions = [{ symbol: 'NVDA', quantityAtoms: '1000000000000', marketPriceMicros: '101000000' }]
  const longStops = [
    {
      brokerOrderId: 'ls-1',
      parentBrokerOrderId: 'lp-1',
      symbol: 'NVDA',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      group: 'lp-1',
      activity: 'WORKING' as const,
      quantityAtoms: '600000000000',
      filledQuantityAtoms: '200000000000',
      stopPriceMicros: '100000000',
      limitPriceMicros: '100000000',
    },
    {
      brokerOrderId: 'ls-2',
      parentBrokerOrderId: 'lp-2',
      symbol: 'NVDA',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      group: 'lp-2',
      activity: 'WORKING' as const,
      quantityAtoms: '600000000000',
      filledQuantityAtoms: '0',
      stopPriceMicros: '100000000',
      limitPriceMicros: '100000000',
    },
  ]
  for (const feeAt of ['2023-02-26T15:00:00.000Z', '2027-01-04T15:00:00.000Z']) {
    const reserved = Result.getOrThrow(
      heldStopRisk(longPositions, longStops, { protocol: candidateJevProtocolV60Document, feeAt }),
    )
    const slice1 = Result.getOrThrow(
      jevExitLimitValue({
        protocol: candidateJevProtocolV60Document,
        feeAt,
        symbol: 'NVDA',
        quantityAtoms: 400_000_000_000n,
        limitPriceMicros: 100_000_000n,
      }),
    )
    const slice2 = Result.getOrThrow(
      jevExitLimitValue({
        protocol: candidateJevProtocolV60Document,
        feeAt,
        symbol: 'NVDA',
        quantityAtoms: 600_000_000_000n,
        limitPriceMicros: 100_000_000n,
      }),
    )
    const actualLoss = 1_000_000_000n - slice1.netMicros - slice2.netMicros + 100_000_000_000n
    expect(reserved).toBeGreaterThanOrEqual(actualLoss)
  }

  const shortPositions = [{ symbol: 'AAPL', quantityAtoms: '-1000000000000', marketPriceMicros: '99000000' }]
  const shortStops = [
    {
      brokerOrderId: 'ss-1',
      parentBrokerOrderId: 'sp-1',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.StopLimit,
      group: 'sp-1',
      activity: 'WORKING' as const,
      quantityAtoms: '400000000000',
      filledQuantityAtoms: '0',
      stopPriceMicros: '100000000',
      limitPriceMicros: '100000000',
    },
    {
      brokerOrderId: 'ss-2',
      parentBrokerOrderId: 'sp-2',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.StopLimit,
      group: 'sp-2',
      activity: 'WORKING' as const,
      quantityAtoms: '800000000000',
      filledQuantityAtoms: '200000000000',
      stopPriceMicros: '100000000',
      limitPriceMicros: '100000000',
    },
  ]
  for (const feeAt of ['2023-02-26T15:00:00.000Z', '2027-01-04T15:00:00.000Z']) {
    const reserved = Result.getOrThrow(
      heldStopRisk(shortPositions, shortStops, { protocol: candidateJevProtocolV60Document, feeAt }),
    )
    const cover1 = Result.getOrThrow(
      shortCoverCostMicros({
        protocol: candidateJevProtocolV60Document,
        feeAt,
        symbol: 'AAPL',
        quantityAtoms: 400_000_000_000n,
        priceMicros: 100_000_000n,
      }),
    )
    const cover2 = Result.getOrThrow(
      shortCoverCostMicros({
        protocol: candidateJevProtocolV60Document,
        feeAt,
        symbol: 'AAPL',
        quantityAtoms: 600_000_000_000n,
        priceMicros: 100_000_000n,
      }),
    )
    expect(reserved).toBe(cover1 + cover2 - 99_000_000_000n)
  }
})
