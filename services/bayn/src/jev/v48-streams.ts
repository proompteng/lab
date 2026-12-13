import { Schema } from 'effect'

import { isUtcInstant, SignalRowSymbolSchema, UtcInstantSchema } from '../schemas'
import { iexStreams, type IexStreams } from '../strategy/deterministic-intraday-core'
import { intradayWatches, validIexStreams } from '../strategy/deterministic-intraday-core/allocator/streams'
import { v48EquityMarketProfile as market } from './markets'

const names = Schema.Array(SignalRowSymbolSchema).check(Schema.isUnique(), Schema.isMaxLength(market.maxSymbols))
export const V48AcknowledgmentSchema = Schema.Struct({
  feed: Schema.Literal('iex'),
  acknowledgedAt: UtcInstantSchema,
  bars: names,
  quotes: names,
  trades: names,
})
export type V48Acknowledgment = typeof V48AcknowledgmentSchema.Type

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length && a.every((s) => b.includes(s))

// Coverage is an observation, not the simulated roster returned by replayIntradayCore.
export const v48Coverage = (
  observations: readonly (V48Acknowledgment | null)[],
  sessionOpenMs: number,
  openMs: number,
  decisionMinute: number,
) => {
  if (
    !Number.isFinite(sessionOpenMs) ||
    !Number.isFinite(openMs) ||
    !Number.isInteger(decisionMinute) ||
    decisionMinute < 0 ||
    observations.length !== decisionMinute + 1
  )
    throw new RangeError('Incomplete subscription timeline')
  let last: V48Acknowledgment | null = null
  let lastReceived = Number.NEGATIVE_INFINITY
  let lastEnd = sessionOpenMs
  // A null observation breaks coverage until a fresh acknowledgment arrives at or after that minute closes.
  let unconfirmedUntil = Number.NEGATIVE_INFINITY
  const streams = observations.map((ack, minute): IexStreams | null => {
    const start = openMs + minute * 60_000
    if (ack === null) {
      unconfirmedUntil = start + 60_000
      return null
    }
    const roster = { feed: ack.feed, symbols: ack.bars, channels: market.channels.length * ack.bars.length }
    const received = Date.parse(ack.acknowledgedAt)
    if (
      !isUtcInstant(ack.acknowledgedAt) ||
      !validIexStreams(roster) ||
      !sameSet(ack.bars, ack.quotes) ||
      !sameSet(ack.bars, ack.trades) ||
      !(received >= sessionOpenMs && received < start + 60_000) ||
      (last !== null && (received < lastReceived || (received < lastEnd && !sameSet(ack.bars, last.bars))))
    )
      throw new RangeError('Unconfirmed IEX coverage')
    last = ack
    lastReceived = received
    lastEnd = start + 60_000
    if (received < unconfirmedUntil) return null
    unconfirmedUntil = Number.NEGATIVE_INFINITY
    // A change mid-minute can establish the active union, but not a full minute of leader coverage.
    return received > start ? null : roster
  })
  const active = unconfirmedUntil === Number.NEGATIVE_INFINITY ? (observations[decisionMinute] ?? null) : null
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

export const v48Acknowledged = (change: V48StreamChange, ack: V48Acknowledgment, since: number, deadline: number) => {
  if (ack.feed !== market.feed || !isUtcInstant(ack.acknowledgedAt)) return false
  const at = Date.parse(ack.acknowledgedAt)
  return (
    Number.isFinite(since) &&
    Number.isFinite(deadline) &&
    at >= since &&
    at < deadline &&
    market.channels.every((channel) => sameSet(ack[channel], change.expected))
  )
}
