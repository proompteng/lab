import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide } from '../../execution/contracts'
import { evidence, fixture } from './fixtures.test-support'
import { planMacroSwingGrowthRebalance, replayMacroSwingGrowthReturns } from './planner'
import { type Asset, asset, decodeMacroSwingGrowthPolicy, growthPolicy, universe } from './policy'
import { computeMacroSwingGrowthSignal } from './signals'

const executionOpenAt = Date.parse('2026-12-11T14:30:00Z')
const dollar = 1_000_000n
const mark = (symbol: Asset, openAt = executionOpenAt) => ({
  symbol,
  openAt,
  availableAt: openAt,
  priceMicros: 100n * dollar,
  tickMicros: 10_000n,
})
const book = {
  asOf: executionOpenAt,
  adjustment: 'raw',
  ordersClear: true,
  corporateActionsReconciled: true,
  cashMicros: 100_000n * dollar,
  settledCashMicros: 100_000n * dollar,
  grossCapMicros: 100_000n * dollar,
  roundTripBps: 5,
  minDriftBps: 0,
  limitCollarBps: 15,
  positions: [],
  protectedSymbols: [],
  marks: universe.map((symbol) => mark(symbol)),
}
const vector = (weights: Partial<Record<Asset, number>>) => universe.map((symbol) => weights[symbol] ?? 0)
const target = (weights: Partial<Record<Asset, number>>) => ({
  policyHash: Result.getOrThrow(decodeMacroSwingGrowthPolicy(growthPolicy)).hash,
  signalDate: '2026-12-10',
  signalCloseAt: Date.parse('2026-12-10T21:00:00Z'),
  executionDate: '2026-12-11',
  executionOpenAt,
  weights: vector(weights),
})
const plan = (signal: unknown, changes: object = {}) =>
  planMacroSwingGrowthRebalance(growthPolicy, signal, { ...book, ...changes })

test('plans a bound production signal in whole shares at raw, inward tick-rounded prices', () => {
  const compiled = Result.getOrThrow(computeMacroSwingGrowthSignal(growthPolicy, evidence(fixture())))
  const marks = universe.map((s) => ({ ...mark(s, compiled.executionOpenAt), tickMicros: 40_000n }))
  const input = { asOf: compiled.executionOpenAt, marks }
  const result = Result.getOrThrow(plan(compiled, input))
  expect(result.phase).toBe('increase')
  expect(result.orders.length).toBeGreaterThan(1)
  let reserve = 0n
  for (const order of result.orders) {
    expect(order.side).toBe(OrderSide.Buy)
    expect(order.shares).toBeGreaterThan(0n)
    expect(order.limitPriceMicros).toBe(100_120_000n)
    const notional = order.shares * order.limitPriceMicros
    reserve += notional + (notional * 5n + 19_999n) / 20_000n
  }
  expect(result.reservedCashMicros).toBe(reserve)
  expect(reserve).toBeLessThanOrEqual(book.settledCashMicros)
  expect(Result.getOrThrow(plan(compiled, { ...input, marks: [...marks].reverse() }))).toEqual(result)
})

test('applies the deadband strictly below threshold and exits a vetoed name before any buys', () => {
  const minDriftBps = 100
  expect(Result.getOrThrow(plan(target({ SPY: 0.00999 }), { minDriftBps })).phase).toBe('hold')
  expect(Result.getOrThrow(plan(target({ SPY: 0.01 }), { minDriftBps })).phase).toBe('increase')
  const reduction = Result.getOrThrow(
    plan(target({ SPY: 0.4 }), {
      minDriftBps,
      positions: [{ symbol: 'AMD', shares: 1n }],
      settledCashMicros: 0n,
      marks: [mark('SPY'), { ...mark('AMD'), tickMicros: 40_000n }],
    }),
  )
  expect(reduction).toMatchObject({
    phase: 'reduce',
    reservedCashMicros: 0n,
    orders: [{ symbol: 'AMD', side: OrderSide.Sell, shares: 1n, limitPriceMicros: 99_880_000n }],
  })
})

test('reserves charges against settled cash, sizes within a residual gross cap and breaks ties in panel order', () => {
  const signal = target({ SPY: 0.2, EFA: 0.2 })
  const one = 100_150_000n + 25_038n
  expect(Result.getOrThrow(plan(signal, { settledCashMicros: one - 1n })).phase).toBe('hold')
  const funded = Result.getOrThrow(plan(signal, { settledCashMicros: one }))
  expect(funded.orders).toEqual([{ symbol: 'SPY', side: OrderSide.Buy, shares: 1n, limitPriceMicros: 100_150_000n }])
  expect(funded.reservedCashMicros).toBe(one)
  const capped = Result.getOrThrow(plan(signal, { grossCapMicros: 1_000n * dollar }))
  expect(capped.orders.map((o) => o.shares)).toEqual([4n, 4n])
})

test('a binding weight cap is funded after charges even with a zero collar', () => {
  const result = Result.getOrThrow(plan(target({ SPY: 0.45 }), { limitCollarBps: 0 }))
  const notional = result.orders[0].shares * result.orders[0].limitPriceMicros
  const post = book.cashMicros - (result.reservedCashMicros - notional)
  expect(notional * 100n).toBeLessThanOrEqual(post * 45n)
  expect(result.orders[0].shares).toBe(449n)
})

test('reserves sell-side losses independently of settled cash before sizing retained holdings', () => {
  const result = Result.getOrThrow(
    plan(target({ NVDA: 0.05 }), {
      cashMicros: 0n,
      settledCashMicros: 0n,
      limitCollarBps: 0,
      roundTripBps: 10,
      positions: [{ symbol: 'NVDA', shares: 1_000n }],
    }),
  )
  expect(result.phase).toBe('reduce')
  expect(result.orders).toEqual([
    { symbol: 'NVDA', side: OrderSide.Sell, shares: 951n, limitPriceMicros: 100n * dollar },
  ])
  const soldNotional = result.orders[0].shares * result.orders[0].limitPriceMicros
  const sellCharge = (soldNotional * 10n + 19_999n) / 20_000n
  const retainedValue = (1_000n - result.orders[0].shares) * (100n * dollar)
  const postEquity = 1_000n * (100n * dollar) - sellCharge
  expect(retainedValue * 100n).toBeLessThanOrEqual(postEquity * 5n)
})

test('prior drift cannot hide a hard stock or aggregate growth cap violation inside the band', () => {
  const stocks = { NVDA: 0.05, AVGO: 0.05, AMD: 0.05, MU: 0.05, MRVL: 0.04 }
  const result = Result.getOrThrow(
    plan(target(stocks), {
      minDriftBps: 1_000,
      positions: Object.keys(stocks).map((symbol) => ({ symbol, shares: 50n })),
      cashMicros: 75_000n * dollar,
      settledCashMicros: 0n,
    }),
  )
  expect(result.phase).toBe('reduce')
  expect(result.orders.every((order) => order.side === OrderSide.Sell)).toBe(true)
  expect(result.orders.reduce((sum, o) => sum + o.shares, 0n)).toBeGreaterThanOrEqual(11n)
})

test('validates time, policy identity, roster, all allocation caps and finite long-only targets', () => {
  const signal = target({ SPY: 0.2 })
  for (const patch of [
    { policyHash: '0'.repeat(64) },
    { signalDate: signal.executionDate },
    { signalCloseAt: executionOpenAt },
    { executionDate: '2026-12-14' },
    { executionOpenAt: executionOpenAt + 1 },
    { weights: [0] },
    ...[NaN, Infinity, -0.1, 0.451].map((SPY) => target({ SPY })),
    target({ IEF: 0.351 }),
    target({ CRDO: 0.051 }),
    target({ NVDA: 0.05, AVGO: 0.05, AMD: 0.05, MU: 0.05, MRVL: 0.05 }),
    target({ SPY: 0.45, EFA: 0.35, GLD: 0.2 }),
  ])
    expect(Result.isFailure(plan({ ...signal, ...patch }))).toBe(true)
})

test('fails the entire plan on bad evidence, even inside a deadband', () => {
  const spy = mark('SPY')
  const held = { symbol: 'NVDA', shares: 1n }
  for (const invalid of [
    { limitCollarBps: -1 },
    { limitCollarBps: 16 },
    { minDriftBps: 1_001 },
    { minDriftBps: 0.1 },
    { roundTripBps: 0 },
    { adjustment: 'all' },
    { ordersClear: false },
    { corporateActionsReconciled: false },
    { settledCashMicros: book.cashMicros + 1n },
    { cashMicros: 0n, settledCashMicros: 0n },
    { protectedSymbols: ['SPY'] },
    { positions: [held, held] },
    { positions: [{ ...held, shares: -1n }] },
    { positions: [held], marks: [spy] },
    { marks: [] },
    { marks: [spy, spy] },
    { marks: [{ ...spy, symbol: 'QQQ' }] },
    { marks: [{ ...spy, openAt: spy.openAt - 1 }] },
    { marks: [{ ...spy, availableAt: spy.openAt + 1 }] },
    { marks: [{ ...spy, priceMicros: 0n }] },
    { marks: [{ ...spy, tickMicros: 0n }] },
    { marks: [{ ...spy, tickMicros: 3n * dollar }] },
  ])
    expect(Result.isFailure(plan(target({ SPY: 0.01 }), { minDriftBps: 1_000, ...invalid }))).toBe(true)
})

test('fractional replay pays for the initial position, earns the overnight gap, then charges the terminal sale', () => {
  const account = {
    universe,
    roundTripBps: 10,
    weights: [vector({ SPY: 0.4 }), vector({ SPY: 0.4 })],
    opens: [universe.map(() => 100), universe.map(() => 120)],
    closes: [universe.map(() => 110), universe.map(() => 120)],
  }
  const [day1, day2] = Result.getOrThrow(replayMacroSwingGrowthReturns(account))
  const fee = 10 / 20_000
  const first = 1 / (1 + 0.4 * fee)
  const second = (first * (1.08 - 0.48 * fee)) / (1 - 0.4 * fee)
  expect(day1).toBeCloseTo(first * 1.04 - 1, 14)
  expect(day2).toBeCloseTo((second * (1 - 0.4 * fee)) / (first * 1.04) - 1, 14)
})

test('a missing traded or held price fails replay; a null price for zero exposure is never filled', () => {
  const prices: (number | null)[] = universe.map(() => null)
  prices[asset.NVDA] = 100
  const absent = universe.map(() => null)
  const account = {
    universe,
    roundTripBps: 1,
    weights: [vector({ NVDA: 0.05 }), vector({})],
    opens: [prices, prices],
    closes: [prices, absent],
  }
  expect(Result.getOrThrow(replayMacroSwingGrowthReturns(account))).toHaveLength(2)
  for (const patch of [
    { opens: [prices] },
    { opens: [absent, prices] },
    { opens: [prices, absent] },
    { closes: [absent, absent] },
  ])
    expect(Result.isFailure(replayMacroSwingGrowthReturns({ ...account, ...patch }))).toBe(true)
})
