import { withShyCarry, wholeShareCost } from '@/src/strategy/macro-etf-core/planner'
import { asset, emptyWeights, universe } from '@/src/strategy/macro-etf-core/policy'
import {
  cashV3PriceAt,
  cashV3Rules,
  computeCashV3Targets,
  type CashV3Marks as Marks,
  type CashV3Weights as Weights,
} from '@/tools/multi-account-daily-sleeves/cash-v3-targets'
import { type Cost, start } from '@/tools/multi-account-daily-sleeves/walk-forward'
import { requireAlignedSessions } from '@/tools/research-lib/calendar'
import type { DailyFrame } from '@/tools/research/macro-etf-core/macro-etf-core-dual-horizon-data'
import type { DailySession } from '@/tools/research/sizing/three-account-capital-core'

export { cashV3Rules }

type Book = { cash: bigint; shares: bigint[]; pendingBuy: Weights | undefined }

const micro = 1_000_000
const bpsScale = 10_000n
const carry = asset[cashV3Rules.carry]
const allCarry = withShyCarry(emptyWeights())

const marks = (frame: DailyFrame, side: 'open' | 'close'): Marks => ({
  date: frame.date,
  prices: universe.map((symbol) => {
    const price = frame.bars.get(symbol)?.[side]
    if (price === undefined) return undefined
    const micros = Math.round(price * micro)
    if (!Number.isSafeInteger(micros) || micros <= 0) throw new Error(`Invalid ${side} price: ${symbol} ${frame.date}`)
    return BigInt(micros)
  }),
})

const priceAt = cashV3PriceAt

const value = (shares: readonly bigint[], marks: Marks) =>
  shares.reduce((total, qty, i) => total + (qty === 0n ? 0n : qty * priceAt(marks, i)), 0n)

const desiredShares = (weight: number, nav: bigint, marks: Marks, i: number) =>
  weight === 0 ? 0n : BigInt(Math.floor((weight * Number(nav)) / Number(priceAt(marks, i))))

const targetsAtClose = (frozen: Weights, closes: readonly Marks[], f4Share: number) => {
  const { f4, o1 } = computeCashV3Targets(frozen, closes, f4Share)
  return [f4, o1]
}

const outsideBand = (book: Book, target: Weights, prior: Marks, nav: bigint) => {
  let buys = 0
  let sells = 0
  for (const [i, weight] of target.entries()) {
    const qty = book.shares[i]
    const drift = weight - (qty === 0n ? 0 : Number(qty * priceAt(prior, i)) / Number(nav))
    buys += Math.max(0, drift)
    sells += Math.max(0, -drift)
  }
  return Math.max(buys, sells) >= cashV3Rules.driftBand
}

const sellOverweights = (book: Book, target: Weights, open: Marks, bps: Cost) => {
  const nav = book.cash + value(book.shares, open)
  let traded = 0n
  for (const [i, qty] of book.shares.entries()) {
    if (qty === 0n) continue
    const desired = desiredShares(target[i], nav, open, i)
    if (desired >= qty) continue
    const notional = (qty - desired) * priceAt(open, i)
    book.shares[i] = desired
    book.cash += notional - wholeShareCost(notional, 'sell', bps)
    traded += notional
  }
  book.pendingBuy = target
  return traded
}

const buyUnderweights = (book: Book, target: Weights, open: Marks, bps: Cost) => {
  const nav = book.cash + value(book.shares, open)
  const deficit = book.shares.map((qty, i) => {
    const wanted = desiredShares(target[i], nav, open, i) - qty
    return wanted > 0n ? wanted : 0n
  })
  const notional = value(deficit, open)
  // Reserve for per-order rounding when the settled cash cannot fill all deficits.
  const cost = notional + wholeShareCost(notional, 'buy', bps) + BigInt(deficit.length)
  const available = book.cash < cost ? book.cash : cost
  let traded = 0n
  const buy = (i: number, qty: bigint) => {
    if (qty === 0n) return
    const amount = qty * priceAt(open, i)
    book.shares[i] += qty
    book.cash -= amount + wholeShareCost(amount, 'buy', bps)
    traded += amount
  }
  for (const [i, qty] of deficit.entries()) buy(i, (qty * available) / cost)
  const parkingRoom = desiredShares(target[carry], nav, open, carry) - book.shares[carry]
  if (parkingRoom > 0n) {
    const affordable = (book.cash * bpsScale) / (priceAt(open, carry) * (bpsScale + BigInt(bps)))
    buy(carry, parkingRoom < affordable ? parkingRoom : affordable)
  }
  book.pendingBuy = undefined
  return traded
}

/** Research fills only. A review sells at the next open, then buys at the following open on modeled T+1 cash. */
export const replayCashV3 = (frames: readonly DailyFrame[], frozen: readonly DailySession[], bps: Cost) => {
  requireAlignedSessions(frames, frozen)
  const { firstO1OpenIndex, reviewSessions, covarianceSessions } = cashV3Rules
  const books: Book[] = [start.f4, start.o1].map((usd) => ({
    cash: BigInt(usd * micro),
    shares: universe.map(() => 0n),
    pendingBuy: undefined,
  }))
  const closes: Marks[] = []
  let f4: Weights | undefined
  return frames.map((frame, i) => {
    const prior = closes.at(-1)
    const reviewF4 = frozen[i].f4
    f4 = reviewF4 ?? f4
    const reviews = [
      i > covarianceSessions && reviewF4 !== undefined,
      i >= firstO1OpenIndex && (i - firstO1OpenIndex) % reviewSessions === 0,
    ]
    let targets: (Weights | undefined)[] = []
    if (prior !== undefined && reviews.some(Boolean)) {
      if (f4 === undefined) throw new Error(`Missing frozen F4 signal before cash v3 review: ${frame.date}`)
      const nav = books.map((book) => book.cash + value(book.shares, prior))
      const proposed = targetsAtClose(f4, closes, Number(nav[0]) / Number(nav[0] + nav[1]))
      targets = proposed.map((target, j) =>
        reviews[j] && outsideBand(books[j], target, prior, nav[j]) ? target : undefined,
      )
    }

    const open = marks(frame, 'open')
    let traded = 0n
    let openingGross = 0
    for (const [j, book] of books.entries()) {
      const target = targets[j]
      const purchase = i === 0 ? allCarry : book.pendingBuy
      if (purchase !== undefined) traded += buyUnderweights(book, purchase, open, bps)
      else if (target !== undefined) traded += sellOverweights(book, target, open, bps)
      const gross = value(book.shares, open)
      if (book.cash < 0n || book.cash + gross <= 0n) throw new Error(`Unfunded cash v3 open: ${frame.date}`)
      openingGross = Math.max(openingGross, Number(gross) / Number(book.cash + gross))
    }
    const close = marks(frame, 'close')
    closes.push(close)
    const nav = books.map((book) => Number(book.cash + value(book.shares, close)) / micro)
    return { date: frame.date, f4: nav[0], o1: nav[1], tradedUsd: Number(traded) / micro, openingGross }
  })
}
