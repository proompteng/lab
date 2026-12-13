import { Schema } from 'effect'

import {
  isStrictNonEmptyString,
  isUtcInstant,
  PositiveIntegerSchema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
} from '../schemas'
import { iexStreams, type IexStreams } from '../strategy/deterministic-intraday-core'
import { intradayWatches, validIexStreams } from '../strategy/deterministic-intraday-core/allocator/streams'
import { v48EquityMarketProfile as market } from './markets'

const isSymbol = Schema.is(SignalRowSymbolSchema)
const names = Schema.Array(SignalRowSymbolSchema).check(Schema.isUnique(), Schema.isMaxLength(market.maxSymbols))
export const V48AcknowledgmentSchema = Schema.Struct({
  feed: Schema.Literal('iex'),
  connectionId: StrictNonEmptyStringSchema,
  sequence: PositiveIntegerSchema,
  requestedAt: UtcInstantSchema,
  acknowledgedAt: UtcInstantSchema,
  bars: names,
  quotes: names,
  trades: names,
})
export type V48Acknowledgment = typeof V48AcknowledgmentSchema.Type

export const V48SubscriptionPathSchema = Schema.Array(V48AcknowledgmentSchema).check(Schema.isMinLength(1))
export type V48SubscriptionPath = typeof V48SubscriptionPathSchema.Type

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every((s) => b.includes(s))

const isSingleActionDelta = (before: readonly string[], after: readonly string[]) => {
  const removed = before.some((symbol) => !after.includes(symbol))
  const added = after.some((symbol) => !before.includes(symbol))
  return !(removed && added)
}

const sameAck = (a: V48Acknowledgment, b: V48Acknowledgment) =>
  a.feed === b.feed &&
  a.connectionId === b.connectionId &&
  a.sequence === b.sequence &&
  a.requestedAt === b.requestedAt &&
  a.acknowledgedAt === b.acknowledgedAt &&
  sameSet(a.bars, b.bars) &&
  sameSet(a.quotes, b.quotes) &&
  sameSet(a.trades, b.trades)

const validAck = (ack: V48Acknowledgment) =>
  ack.feed === market.feed &&
  isStrictNonEmptyString(ack.connectionId) &&
  Number.isSafeInteger(ack.sequence) &&
  ack.sequence > 0 &&
  isUtcInstant(ack.requestedAt) &&
  isUtcInstant(ack.acknowledgedAt) &&
  ack.bars.length <= market.maxSymbols &&
  new Set(ack.bars).size === ack.bars.length &&
  ack.bars.every(isSymbol) &&
  sameSet(ack.bars, ack.quotes) &&
  sameSet(ack.bars, ack.trades)

const toStreams = (symbols: readonly string[]): IexStreams => ({
  feed: market.feed,
  symbols,
  channels: market.channels.length * symbols.length,
})

export const v48ActiveAcknowledgment = (entry: readonly V48Acknowledgment[] | null | undefined) =>
  entry == null || entry.length === 0 ? null : entry[entry.length - 1]!

// Coverage is an observation, not the simulated roster returned by replayIntradayCore.
export const v48Coverage = (
  observations: readonly (readonly V48Acknowledgment[] | null)[],
  sessionOpenMs: number,
  openMs: number,
  decisionMinute: number,
) => {
  if (
    !Number.isFinite(sessionOpenMs) ||
    !Number.isFinite(openMs) ||
    sessionOpenMs > openMs ||
    !Number.isInteger(decisionMinute) ||
    decisionMinute < 0 ||
    observations.length !== decisionMinute + 1
  )
    throw new RangeError('Incomplete subscription timeline')
  let last: V48Acknowledgment | null = null
  let lastEnd = sessionOpenMs
  let gapBroken = false
  // A null observation breaks coverage until a fresh acknowledgment arrives at or after that minute closes.
  let unconfirmedUntil = Number.NEGATIVE_INFINITY
  const retiredConnections = new Set<string>()
  const streams: (IexStreams | null)[] = []
  for (let minute = 0; minute < observations.length; minute++) {
    const acks = observations[minute]!
    const start = openMs + minute * 60_000
    const end = start + 60_000
    if (acks === null) {
      unconfirmedUntil = end
      gapBroken = true
      streams.push(null)
      continue
    }
    if (acks.length === 0) throw new RangeError('Unconfirmed IEX coverage')
    // Unchanged minute reusing the immediately preceding acknowledgment.
    if (acks.length === 1 && last !== null && sameAck(acks[0]!, last)) {
      const ack = acks[0]!
      if (!validAck(ack) || !validIexStreams(toStreams(ack.bars))) throw new RangeError('Unconfirmed IEX coverage')
      const received = Date.parse(ack.acknowledgedAt)
      lastEnd = end
      if (received < unconfirmedUntil) {
        streams.push(null)
        continue
      }
      unconfirmedUntil = Number.NEGATIVE_INFINITY
      gapBroken = false
      streams.push(received > start ? null : toStreams(ack.bars))
      continue
    }
    let cursor = last
    let covered: Set<string> | null =
      !gapBroken && last !== null && unconfirmedUntil === Number.NEGATIVE_INFINITY ? new Set(last.bars) : null
    let coveredConn: string | null = covered === null ? null : last!.connectionId
    let coveredSeq = covered === null ? 0 : last!.sequence
    for (let i = 0; i < acks.length; i++) {
      const ack = acks[i]!
      if (!validAck(ack)) throw new RangeError('Unconfirmed IEX coverage')
      const requested = Date.parse(ack.requestedAt)
      const received = Date.parse(ack.acknowledgedAt)
      if (
        !(requested >= sessionOpenMs && received >= requested && received < end) ||
        retiredConnections.has(ack.connectionId)
      )
        throw new RangeError('Unconfirmed IEX coverage')
      if (i === 0 && last !== null && requested < lastEnd) throw new RangeError('Unconfirmed IEX coverage')
      if (cursor !== null) {
        const cursorAckAt = Date.parse(cursor.acknowledgedAt)
        if (sameAck(ack, cursor) || requested < cursorAckAt || received < cursorAckAt)
          throw new RangeError('Unconfirmed IEX coverage')
        if (ack.connectionId === cursor.connectionId) {
          const validSeq = i === 0 && gapBroken ? ack.sequence > cursor.sequence : ack.sequence === cursor.sequence + 1
          if (!validSeq) throw new RangeError('Unconfirmed IEX coverage')
          if (ack.sequence === cursor.sequence + 1 && !isSingleActionDelta(cursor.bars, ack.bars))
            throw new RangeError('Unconfirmed IEX coverage')
        } else {
          retiredConnections.add(cursor.connectionId)
        }
      }
      if (received < unconfirmedUntil) {
        covered = null
        coveredConn = null
        coveredSeq = 0
      } else {
        unconfirmedUntil = Number.NEGATIVE_INFINITY
        if (received <= start) {
          covered = new Set(ack.bars)
          coveredConn = ack.connectionId
          coveredSeq = ack.sequence
        } else if (covered !== null && ack.connectionId === coveredConn && ack.sequence === coveredSeq + 1) {
          covered = new Set([...covered].filter((symbol) => ack.bars.includes(symbol)))
          coveredSeq = ack.sequence
        } else {
          covered = null
          coveredConn = null
          coveredSeq = 0
        }
      }
      cursor = ack
    }
    const finalAck = acks[acks.length - 1]!
    if (!validIexStreams(toStreams(finalAck.bars))) throw new RangeError('Unconfirmed IEX coverage')
    last = finalAck
    lastEnd = end
    gapBroken = false
    if (unconfirmedUntil !== Number.NEGATIVE_INFINITY || covered === null) {
      streams.push(null)
      continue
    }
    const continuous = toStreams([...covered])
    streams.push(validIexStreams(continuous) ? continuous : null)
  }
  const active = unconfirmedUntil === Number.NEGATIVE_INFINITY ? last : null
  return { streams, active }
}

export interface V48StreamChange {
  readonly action: 'unsubscribe' | 'subscribe'
  readonly bars: readonly string[]
  readonly quotes: readonly string[]
  readonly trades: readonly string[]
  readonly expected: readonly string[]
}

export const v48StreamChanges = (
  current: readonly string[],
  reserved: readonly string[],
  nextMinute: number,
  orbWatch: readonly string[],
  gapWatch: readonly string[],
) => {
  if (current.length > market.maxSymbols || new Set(current).size !== current.length)
    throw new RangeError('Invalid current IEX streams')
  const desired = iexStreams(reserved, intradayWatches(nextMinute, orbWatch, gapWatch)).symbols
  const changes: V48StreamChange[] = []
  const release = current.filter((name) => !desired.includes(name))
  const add = desired.filter((name) => !current.includes(name))
  if (release.length > 0)
    changes.push({
      action: 'unsubscribe',
      bars: release,
      quotes: release,
      trades: release,
      expected: current.filter((name) => desired.includes(name)),
    })
  if (add.length > 0) changes.push({ action: 'subscribe', bars: add, quotes: add, trades: add, expected: desired })
  return changes
}

export const v48Acknowledged = (
  change: V48StreamChange,
  ack: V48Acknowledgment,
  since: number,
  deadline: number,
  previous: V48Acknowledgment,
) => {
  if (
    !validAck(ack) ||
    !validAck(previous) ||
    !validIexStreams(toStreams(ack.bars)) ||
    ack.connectionId !== previous.connectionId ||
    ack.sequence !== previous.sequence + 1 ||
    !isSingleActionDelta(previous.bars, ack.bars)
  )
    return false
  const expectedFromAction =
    change.bars.length > 0 &&
    sameSet(change.bars, change.quotes) &&
    sameSet(change.bars, change.trades) &&
    (change.action === 'unsubscribe'
      ? change.bars.every((symbol) => previous.bars.includes(symbol)) &&
        sameSet(
          previous.bars.filter((symbol) => !change.bars.includes(symbol)),
          ack.bars,
        )
      : change.bars.every((symbol) => !previous.bars.includes(symbol)) &&
        sameSet([...previous.bars, ...change.bars], ack.bars))
  if (!expectedFromAction) return false
  const requested = Date.parse(ack.requestedAt)
  const at = Date.parse(ack.acknowledgedAt)
  const prevAt = Date.parse(previous.acknowledgedAt)
  return (
    Number.isFinite(since) &&
    Number.isFinite(deadline) &&
    Number.isFinite(prevAt) &&
    requested >= since &&
    requested >= prevAt &&
    at >= requested &&
    at < deadline &&
    market.channels.every((channel) => sameSet(ack[channel], change.expected))
  )
}
