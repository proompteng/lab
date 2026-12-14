import { Result, Schema } from 'effect'

import { OrderSide } from '../../execution/contracts'
import { IsoDateSchema, Sha256Schema, strictParseOptions, UnitIntervalSchema } from '../../schemas'
import { BPS, WEIGHT_SCALE } from '../execution-model/model'
import { EpochMs } from '../macro-etf-core/signals'
import {
  asset,
  AssetSchema,
  decodeMacroSwingGrowthPolicy,
  failure,
  parameters,
  positionCap,
  universe,
  validAllocation,
} from './policy'
import { OrderedUniverse, PriceVector } from './signals'

const Weights = Schema.Array(UnitIntervalSchema).check(Schema.makeFilter(validAllocation))
const RoundTripBps = Schema.Literals(parameters.roundTripBps)
const Replay = Schema.Struct({
  universe: OrderedUniverse,
  weights: Schema.NonEmptyArray(Weights),
  opens: Schema.NonEmptyArray(PriceVector),
  closes: Schema.NonEmptyArray(PriceVector),
  roundTripBps: RoundTripBps,
})

/** Frozen fractional account, independent of whole-share order restrictions. Call once per cash-to-cash partition. */
export const replayMacroSwingGrowthReturns = (input: unknown) =>
  Result.gen(function* () {
    const replay = Schema.decodeUnknownResult(Replay, strictParseOptions)(input)
    if (Result.isFailure(replay)) return yield* failure('Invalid macro swing account replay', replay.failure)
    const { weights, opens, closes, roundTripBps } = replay.success
    if (opens.length !== weights.length || closes.length !== weights.length)
      return yield* failure('Unaligned account replay')
    const rate = roundTripBps / 20_000
    let cash = 1
    let nav = 1
    let shares = Array<number>(universe.length).fill(0)
    const returns = []
    for (const [t, target] of weights.entries()) {
      const open = opens[t]
      const close = closes[t]
      if (open === undefined || close === undefined) return yield* failure('Missing account replay marks')
      const held: number[] = []
      for (const [i, weight] of target.entries()) {
        const q = shares[i]
        const price = open[i]
        if (q === undefined || ((q > 0 || weight > 0) && price == null) || (weight > 0 && close[i] == null))
          return yield* failure(`Unpriced macro swing exposure: ${universe[i]} at session ${t}`)
        held.push(q === 0 ? 0 : q * (price ?? NaN))
      }
      const before = held.reduce((total, value) => total + value, cash)
      const afterCosts = (capital: number) =>
        before - rate * target.reduce((sum, w, i) => sum + Math.abs(w * capital - (held[i] ?? NaN)), 0)
      let post = before
      for (let pass = 0; pass < 6; pass++) post = afterCosts(post)
      if (!Number.isFinite(post) || post <= 0 || Math.abs(afterCosts(post) - post) > 2e-15 * before)
        return yield* failure('Invalid self-financing balance')
      cash = post * (1 - target.reduce((sum, w) => sum + w, 0))
      shares = target.map((w, i) => (w === 0 ? 0 : (w * post) / (open[i] ?? NaN)))
      if (shares.some((q, i) => !Number.isFinite(q) || (q === 0 && target[i] !== 0)))
        return yield* failure('Unrepresentable macro swing holding')
      const gross = shares.reduce((sum, q, i) => (q === 0 ? sum : sum + q * (close[i] ?? NaN)), 0)
      const next = cash + gross * (t === weights.length - 1 ? 1 - rate : 1)
      const net = next / nav - 1
      if (!Number.isFinite(net) || net <= -1) return yield* failure('Invalid macro swing net return')
      returns.push(net)
      nav = next
    }
    return Object.freeze(returns)
  })

const Signal = Schema.Struct({
  policyHash: Sha256Schema,
  signalDate: IsoDateSchema,
  signalCloseAt: EpochMs,
  executionDate: IsoDateSchema,
  executionOpenAt: EpochMs,
  weights: Weights,
})
const Positive = Schema.BigInt.check(Schema.isGreaterThanBigInt(0n))
const Nonnegative = Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(0n))
const Book = Schema.Struct({
  asOf: EpochMs,
  adjustment: Schema.Literal('raw'),
  ordersClear: Schema.Literal(true),
  corporateActionsReconciled: Schema.Literal(true),
  cashMicros: Nonnegative,
  settledCashMicros: Nonnegative,
  grossCapMicros: Nonnegative,
  roundTripBps: RoundTripBps,
  minDriftBps: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000 })),
  limitCollarBps: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
  positions: Schema.Array(Schema.Struct({ symbol: AssetSchema, shares: Positive })),
  protectedSymbols: Schema.Array(AssetSchema),
  marks: Schema.Array(
    Schema.Struct({
      symbol: AssetSchema,
      openAt: EpochMs,
      availableAt: EpochMs,
      priceMicros: Positive,
      tickMicros: Positive,
    }),
  ),
})

const min = (a: bigint, b: bigint) => (a < b ? a : b)
const abs = (a: bigint) => (a < 0n ? -a : a)
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const fixed = (w: number) => BigInt(Math.floor(w * Number(WEIGHT_SCALE)))

/** Plan one reconciled phase only. Unfilled sales never fund purchases. No broker or capital authority. */
export const planMacroSwingGrowthRebalance = (policy: unknown, signalInput: unknown, bookInput: unknown) =>
  Result.gen(function* () {
    const { hash } = yield* decodeMacroSwingGrowthPolicy(policy)
    const target = Schema.decodeUnknownResult(Signal, strictParseOptions)(signalInput)
    if (Result.isFailure(target)) return yield* failure('Invalid macro swing target', target.failure)
    const book = Schema.decodeUnknownResult(Book, strictParseOptions)(bookInput)
    if (Result.isFailure(book)) return yield* failure('Invalid macro swing opening book', book.failure)
    const signal = target.success
    const { asOf, cashMicros, settledCashMicros, grossCapMicros, roundTripBps, minDriftBps, limitCollarBps } =
      book.success
    if (
      signal.policyHash !== hash ||
      signal.signalDate >= signal.executionDate ||
      asOf !== signal.executionOpenAt ||
      new Date(signal.signalCloseAt).toISOString().slice(0, 10) !== signal.signalDate ||
      new Date(asOf).toISOString().slice(0, 10) !== signal.executionDate ||
      settledCashMicros > cashMicros
    )
      return yield* failure('Policy, next-open or cash binding mismatch')

    const positions = new Map(book.success.positions.map(({ symbol, shares }) => [symbol, shares]))
    const marks = new Map(book.success.marks.map((mark) => [mark.symbol, mark]))
    const protectedSymbols = new Set(book.success.protectedSymbols)
    if (
      positions.size !== book.success.positions.length ||
      marks.size !== book.success.marks.length ||
      protectedSymbols.size !== book.success.protectedSymbols.length ||
      book.success.marks.some(({ openAt, availableAt }) => openAt !== asOf || availableAt !== asOf)
    )
      return yield* failure('Duplicate or unbound macro swing opening evidence')

    const collar = BigInt(limitCollarBps)
    let equity = cashMicros
    let gross = 0n
    let stocks = 0n
    const rows = []
    for (const [i, symbol] of universe.entries()) {
      const weight = signal.weights[i]
      if (weight === undefined) return yield* failure('Incomplete target')
      const held = positions.get(symbol) ?? 0n
      if (weight === 0 && held === 0n) continue
      if (protectedSymbols.has(symbol)) return yield* failure(`Protected symbol: ${symbol}`)
      const mark = marks.get(symbol)
      if (mark === undefined) return yield* failure(`Missing opening mark: ${symbol}`)
      const { priceMicros: price, tickMicros: tick } = mark
      const high = ceilDiv(price * (BPS + collar), BPS)
      const buy = ((price * (BPS + collar)) / (BPS * tick)) * tick
      const sell = ceilDiv(price * (BPS - collar), BPS * tick) * tick
      if (buy < sell) return yield* failure(`No tick inside collar: ${symbol}`)
      const stock = i >= asset.NVDA
      equity += held * price
      gross += held * high
      if (stock) stocks += held * high
      rows.push({ i, symbol, held, weight, stock, price, high, buy, sell })
    }
    if (equity <= 0n) return yield* failure('Unfunded macro swing account')
    const max = (a: bigint, b: bigint) => (a > b ? a : b)
    // Reserve worst-case charges and adverse collar fills for whichever single phase (buy or sell) executes.
    const spend = min(settledCashMicros, grossCapMicros)
    const buyReserve =
      spend === 0n
        ? 0n
        : min(spend, ceilDiv(spend * (2n * collar + BigInt(roundTripBps)), 20_000n) + BigInt(rows.length))
    const sellReserve = rows.reduce((sum, { held, price, sell }) => {
      if (held === 0n) return sum
      const adverse = price > sell ? held * (price - sell) : 0n
      const feeBase = max(price, sell)
      return sum + adverse + ceilDiv(held * feeBase * BigInt(roundTripBps), 20_000n)
    }, 0n)
    const reserve = max(buyReserve, sellReserve)
    const capital = equity > reserve ? equity - reserve : 0n
    const cap = (weight: number) => (capital * fixed(weight)) / WEIGHT_SCALE
    const grossLimit = min(grossCapMicros, cap(parameters.grossCap))
    const stockLimit = cap(parameters.growthCap)
    const targetGross = signal.weights.reduce((sum, w) => sum + fixed(w), 0n)
    const budget = targetGross === 0n ? capital : min(capital, (grossLimit * WEIGHT_SCALE) / targetGross)
    const candidates = []
    for (const row of rows) {
      const { i, held, weight, price, high, stock } = row
      const drift = abs(equity * fixed(weight) - held * price * WEIGHT_SCALE)
      const force =
        weight === 0 || held * high > cap(positionCap(i)) || gross > grossLimit || (stock && stocks > stockLimit)
      if (!force && drift * BPS < BigInt(minDriftBps) * equity * WEIGHT_SCALE) continue
      const desired = (budget * fixed(weight)) / (WEIGHT_SCALE * high)
      if (desired !== held) candidates.push({ ...row, delta: desired - held, drift })
    }
    const reduce = candidates.some(({ delta }) => delta < 0n)
    candidates.sort((a, b) => (a.drift === b.drift ? a.i - b.i : a.drift > b.drift ? -1 : 1))
    const orders = []
    let reservedCashMicros = 0n
    for (const { symbol, delta, high, buy, sell, stock } of candidates) {
      if (reduce ? delta >= 0n : delta <= 0n) continue
      let shares = abs(delta)
      if (!reduce) {
        const available = settledCashMicros - reservedCashMicros
        const affordable = (available * 20_000n) / (buy * (20_000n + BigInt(roundTripBps)))
        shares = min(shares, min(affordable, (grossLimit - gross) / high))
        if (stock) shares = min(shares, (stockLimit - stocks) / high)
        if (shares <= 0n) continue
        gross += shares * high
        if (stock) stocks += shares * high
        reservedCashMicros += shares * buy + ceilDiv(shares * buy * BigInt(roundTripBps), 20_000n)
      }
      orders.push(
        Object.freeze({
          symbol,
          side: reduce ? OrderSide.Sell : OrderSide.Buy,
          shares,
          limitPriceMicros: reduce ? sell : buy,
        }),
      )
    }
    const phase = orders.length === 0 ? 'hold' : reduce ? 'reduce' : 'increase'
    return Object.freeze({
      phase,
      policyHash: hash,
      executionDate: signal.executionDate,
      orders: Object.freeze(orders),
      reservedCashMicros,
    })
  })
