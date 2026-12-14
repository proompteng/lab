import { Schema } from 'effect'
import { SignalRowSymbolSchema } from '../../../schemas'
import { intradayLimits, type DeterministicIntradayCandidate, type NativeOrder } from '../model'
import { matchesCatchupSlot } from '../sleeves/cross-asset-catchup'
import { openingStocks } from '../sleeves/opening-hour-momentum'

const { benchmarks, extraLeaders, maxSymbols: limit } = intradayLimits
const isSymbol = Schema.is(SignalRowSymbolSchema)

export interface IexStreams {
  readonly feed: 'iex'
  readonly symbols: readonly string[]
  readonly channels: number
}

export const validIexStreams = ({ feed, symbols, channels }: IexStreams) =>
  feed === 'iex' &&
  symbols.length <= limit &&
  channels === intradayLimits.channels.length * symbols.length &&
  new Set(symbols).size === symbols.length &&
  symbols.every(isSymbol) &&
  benchmarks.every((symbol) => symbols.includes(symbol))

export const iexStreams = (reserved: Iterable<string>, watches: readonly string[] = []): IexStreams => {
  const symbols = new Set([...reserved, ...benchmarks])
  if (symbols.size > limit) throw new RangeError('Existing reservations exceed IEX capacity')
  for (const symbol of [...extraLeaders, ...watches]) {
    if (symbols.size === limit) break
    symbols.add(symbol)
  }
  const roster = [...symbols]
  if (!roster.every(isSymbol)) throw new RangeError('Expected US equity stream symbols')
  return { feed: 'iex', symbols: roster, channels: intradayLimits.channels.length * symbols.size }
}

export const matchesNativeSlot = (c: DeterministicIntradayCandidate) => {
  if (c.intentUnits === 'signed_notional') return matchesCatchupSlot(c)
  if (c.side !== 'LONG' || (c.sleeve !== 'W8-2' && c.sleeve !== 'W9-1')) return false
  const offset = c.sleeve === 'W8-2' ? 10 : 22
  if (openingStocks[c.slot - offset] !== c.symbol) return false
  if (c.sleeve === 'W8-2' ? c.qqqIntentShares !== 0 : !(Number.isFinite(c.qqqIntentShares) && c.qqqIntentShares <= 0))
    return false
  const expectedLeaders: readonly string[] = c.sleeve === 'W8-2' ? benchmarks : ['QQQ']
  return c.leaders.length === expectedLeaders.length && expectedLeaders.every((name, i) => name === c.leaders[i])
}

// A watch may be displaced. A pending or held name, including a paired hedge, may not.
export const canReserve = (
  reserved: ReadonlySet<string>,
  candidate: DeterministicIntradayCandidate,
  streams: readonly (IexStreams | null)[],
) => {
  if (!matchesNativeSlot(candidate)) return false
  const needs = new Set([...reserved, ...benchmarks, candidate.symbol])
  const five = candidate.intentUnits === 'signed_notional'
  if (five) for (const name of extraLeaders) needs.add(name)
  for (let m = five ? candidate.decisionMinute - 14 : 0; m <= candidate.decisionMinute; m++) {
    if (!candidate.leaders.every((name) => streams[m]?.symbols.includes(name))) return false
  }
  return needs.size <= limit
}

export interface ScheduledOrder extends NativeOrder {
  readonly admitted: boolean
}

export const intradayWatches = (minute: number, orbWatch: readonly string[], gapWatch: readonly string[]) =>
  minute <= 30
    ? openingStocks.filter(
        (name) => (minute >= 5 && orbWatch.includes(name)) || (minute >= 1 && minute <= 11 && gapWatch.includes(name)),
      )
    : []

export const scheduleStreams = (
  orders: readonly NativeOrder[],
  orbWatch: readonly string[],
  gapWatch: readonly string[],
  through: number,
) => {
  const streams: IexStreams[] = []
  const attempts: ScheduledOrder[] = []
  const priority = (slot: number) => (slot < 10 ? slot + 34 : slot)
  const queue = orders.toSorted(
    (a, b) =>
      a.candidate.decisionMinute - b.candidate.decisionMinute ||
      priority(a.candidate.slot) - priority(b.candidate.slot),
  )
  let next = 0
  let active: NativeOrder[] = []
  for (let m = 0; m <= through; m++) {
    const watches = intradayWatches(m, orbWatch, gapWatch)
    streams.push(
      iexStreams(
        active.map((o) => o.candidate.symbol),
        watches,
      ),
    )
    // Release only after the final open, then reserve at this close for the next open.
    active = active.filter((o) => o.reservedThrough > m)
    while (queue[next]?.candidate.decisionMinute === m) {
      const order = queue[next++]!
      const reserved = new Set(active.map((o) => o.candidate.symbol))
      const admitted = canReserve(reserved, order.candidate, streams)
      if (admitted) active.push(order)
      attempts.push({ ...order, admitted })
    }
  }
  return { streams, attempts }
}
