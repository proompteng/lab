import { Schema } from 'effect'

import { SignalRowSymbolSchema, UtcInstantSchema } from '../schemas'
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

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((s) => b.includes(s))

// Coverage is an observation, not the simulated roster returned by replayIntradayCore.
export const v48Coverage = (
  observations: readonly (V48Acknowledgment | null)[],
  sessionOpenMs: number,
  openMs: number,
  decisionMinute: number,
) => {
  if (observations.length !== decisionMinute + 1) throw new RangeError('Incomplete subscription timeline')
  let last: V48Acknowledgment | null = null
  let lastEnd = sessionOpenMs
  const streams = observations.map((ack, minute): IexStreams | null => {
    if (ack === null) return null
    const roster = { feed: ack.feed, symbols: ack.bars, channels: market.channels.length * ack.bars.length }
    const start = openMs + minute * 60_000
    const received = Date.parse(ack.acknowledgedAt)
    if (
      !validIexStreams(roster) ||
      !sameSet(ack.bars, ack.quotes) ||
      !sameSet(ack.bars, ack.trades) ||
      received < sessionOpenMs ||
      received >= start + 60_000 ||
      (last !== null &&
        (ack.acknowledgedAt < last.acknowledgedAt || (received < lastEnd && !sameSet(ack.bars, last.bars))))
    )
      throw new RangeError('Unconfirmed IEX coverage')
    last = ack
    lastEnd = start + 60_000
    // A change mid-minute can establish the active union, but not a full minute of leader coverage.
    return received > start ? null : roster
  })
  return { streams, active: observations[decisionMinute] }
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
  const at = Date.parse(ack.acknowledgedAt)
  return at >= since && at < deadline && market.channels.every((channel) => sameSet(ack[channel], change.expected))
}
