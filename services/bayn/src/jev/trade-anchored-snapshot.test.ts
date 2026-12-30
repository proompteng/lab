import { expect, test } from 'bun:test'
import { Result } from 'effect'
import { freezeEvidence } from '../immutable-evidence'
import { replayWithTrailing5sTradeBuckets } from '../market-data/streaming/snapshot'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import { jevSignalFor } from './trading-signals'

const { snapshot } = streamingFixture()
const trade = (at: string, price: number) => ({
  ...snapshot.trades.find((t) => t.symbol === 'AAPL')!,
  eventAt: '2026-09-04T14:' + at + 'Z',
  ingestedAt: '2026-09-04T14:' + at + 'Z',
  price,
})
const mixed = [trade('30:01', 101), trade('30:01.100', 102), trade('30:01.100000001', 103)]
const latest = (trades: typeof mixed) => Result.getOrThrow(jevSignalFor({ ...snapshot, trades }, 'AAPL'))
const bucket = (trades: typeof mixed) =>
  Result.getOrThrow(trailing5sTradeBucketForSymbol({ ...snapshot, trades }, 'AAPL'))

test('Jev chooses the latest print at mixed UTC precision, independent of input order', () => {
  for (const trades of [mixed, mixed.toReversed()]) {
    const state = latest(trades)
    expect(state.prices.trade).toBe(103_000_000n)
    expect(state.state.latestTrade?.price).toBe(103)
    expect(state.state.latestTrade?.ageMs).toBe(899.999999)
  }
})

test('the five-second close preserves nanoseconds and excludes the current open bucket', () => {
  const earlier = trade('29:59.999999998', 99)
  const final = trade('29:59.999999999', 103)
  const trades = [trade('29:54.999999999', 1000), trade('29:55', 101), final, earlier, trade('30:00', 200)]
  const expected = {
    highPriceMicros: '103000000',
    lowPriceMicros: '99000000',
    closePriceMicros: '103000000',
    tradeCount: 3,
  }
  expect(bucket(trades)).toEqual(expected)
  expect(bucket(trades.toReversed())).toEqual(expected)
  expect(bucket(mixed)).toBeUndefined()
})

test('exact time ties retain the final source row and other symbols cannot change the close', () => {
  const trades = [trade('29:59.110', 101), trade('29:59.11', 99), { ...trade('29:59.9', 104), symbol: 'MSFT' }]
  expect(bucket(trades)?.closePriceMicros).toBe('99000000')
  expect(latest(trades).state.latestTrade?.price).toBe(99)
})

test('a reordered raw bucket and the signal use the same source offset for simultaneous prints', () => {
  const earlier = { ...trade('29:59.110', 102), sourceOffset: '99' }
  const later = { ...trade('29:59.11', 104), sourceOffset: '100' }
  for (const rows of [
    [earlier, later],
    [later, earlier],
  ]) {
    expect(latest(rows).state.latestTrade?.price).toBe(104)
    expect(bucket(rows)?.closePriceMicros).toBe('104000000')
  }
})

test('mutating a working tape cannot poison a frozen decision or a replay attachment', () => {
  const trades = mixed.slice(0, 1)
  const working = { ...snapshot, trades }
  const read = () => Result.getOrThrow(jevSignalFor(working, 'AAPL')).state.latestTrade?.price
  expect(read()).toBe(101)
  trades[0] = mixed[2]
  expect(read()).toBe(103)
  const fixed = freezeEvidence({ ...snapshot, trades: [...mixed] })
  const compact = {
    highPriceMicros: '105000000',
    lowPriceMicros: '98000000',
    closePriceMicros: '103000000',
    tradeCount: 25,
  }
  const replay = replayWithTrailing5sTradeBuckets(fixed, { AAPL: compact })
  expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(replay, 'AAPL'))).toEqual(compact)
  expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(fixed, 'AAPL'))).toBeUndefined()
  expect(Result.getOrThrow(jevSignalFor(fixed, 'AAPL')).state.latestTrade?.price).toBe(103)
})
