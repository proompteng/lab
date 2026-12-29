import { expect, test } from 'bun:test'
import { currentEquityMarketProfile as market } from '@/src/jev/markets'
import { pressurePlan, pricePressure, learnPressure, choosePressure, type PressureTrack } from './pressure'

const open = '2026-12-14T14:30:00.000Z'
const calendar = { openAt: open, closeAt: '2026-12-14T21:00:00.000Z' }
const at = (ms: number) => new Date(Date.parse(open) + ms).toISOString()
const cut = {
  slot: 0,
  at: at(62000),
  hash: 'a'.repeat(64),
  quotes: market.candidateSymbols.map((symbol, i) => ({
    symbol,
    feed: 'iex',
    market_session: 'regular',
    universe_symbol_hash: market.universeSymbolHash,
    delay_class: 'real_time_exchange_only',
    event_at: at(61500),
    ingested_at: at(61999),
    bid_price: 99.99,
    ask_price: 100,
    bid_size: i < 2 ? 90 : 10,
    ask_size: 10,
  })),
}
const plan = pressurePlan([cut], calendar)!
const first = plan.signals[0]!
const sip = {
  symbol: 'AAPL',
  feed: 'sip' as const,
  at: at(63999),
  bidMicros: '99990000',
  askMicros: '100000000',
  askShares: 100,
  bidShares: 100,
}
const end = { ...sip, at: at(363999), bidMicros: '101000000', askMicros: '101010000' }
const mark = pricePressure(plan, [sip, end])
test('the first eligible cut fixes a single long name and both timestamps before the SIP comparison', () => {
  expect(plan).toMatchObject({
    captured: 1,
    slots: 39,
    signals: [{ slot: 0, symbol: 'AAPL', bucket: 'bid', enter: at(64000), exit: at(364000), clip: 100 }],
  })
  expect(pressurePlan([{ ...cut, quotes: cut.quotes.toReversed() }], calendar)?.signals).toEqual([first])
  const change = (fields: object) =>
    pressurePlan([{ ...cut, quotes: cut.quotes.map((q, i) => (i === 0 ? { ...q, ...fields } : q)) }], calendar)
  expect(change({ bid_size: 10, ask_size: 100 })?.signals[0]).toMatchObject({ symbol: 'AAPL', bucket: 'ask' })
  for (const bad of [
    { ingested_at: cut.at },
    { event_at: cut.at },
    { event_at: at(59999) },
    { bid_price: 99 },
    { ask_price: 99.99 },
    { bid_size: 0 },
  ]) {
    expect(change(bad)?.signals[0]?.symbol).toBe('AMZN')
  }
  for (const bad of [{ feed: 'sip' }, { symbol: 'AMZN' }, { symbol: 'BTC/USD' }, { market_session: 'postmarket' }])
    expect(change(bad)).toBeNull()
  expect(pressurePlan([], calendar)).toBeNull()
  expect(pressurePlan([cut, cut], calendar)).toBeNull()
  expect(pressurePlan([{ ...cut, at: at(240000) }], calendar)).toBeNull()
  expect(
    pressurePlan([{ ...cut, slot: 21, at: at(210 * 60000 + 62000) }], { ...calendar, closeAt: at(210 * 60000) }),
  ).toBeNull()
})
test('cross both spreads, charge both sides, keep larger size separate and block incomplete prices', () => {
  expect(mark.buckets[0]).toEqual({
    bucket: 'bid',
    signals: 1,
    missing: 0,
    depthCovered: 1,
    turnoverMicros: '201000000',
    touchMicros: '1000000',
    stress1Micros: '979900',
    stress5Micros: '899500',
  })
  expect(pricePressure(plan, [sip, { ...end, bidShares: 1 }]).buckets[0]).toMatchObject({
    depthCovered: 0,
    stress5Micros: '899500',
  })
  for (const rows of [
    [],
    [sip],
    [{ ...sip, at: first.enter }, end],
    [{ ...sip, at: at(61999) }, end],
    [sip, { ...end, at: first.exit }],
    [sip, end, { ...end, bidShares: 5 }],
    [sip, end, { ...end, at: at(363999).replace('999Z', '999999999Z'), askMicros: null }],
    [sip, { ...end, feed: 'iex' as const }],
    [sip, { ...end, bidMicros: end.askMicros }],
  ]) {
    expect(pricePressure(plan, rows).buckets[0]).toMatchObject({
      signals: 1,
      missing: 1,
      touchMicros: null,
      stress1Micros: null,
      stress5Micros: null,
    })
  }
})
const stamp = (n: number) => at(n * 86400000)
const day = (n: number, priced = mark) => ({
  ...priced,
  open: stamp(n),
  nextOpen: stamp(n + 1),
  accountHash: 'b'.repeat(64),
})
const settle = (state: PressureTrack | null, n: number, priced = mark) =>
  learnPressure(state, day(n, priced), at(n * 86400000 + 40000000), 'c'.repeat(40))
test('exclude the best day, penalize missing prices, freeze before the open, and keep unpaired days out', () => {
  const loss = pricePressure(plan, [sip, { ...end, bidMicros: '99990000' }])
  const missing = pricePressure(plan, [sip])
  expect(choosePressure([day(0), ...[1, 2, 3, 4].map((i) => day(i, loss))])).toBeNull()
  expect(choosePressure([day(0, missing), ...[1, 2, 3, 4, 5].map((i) => day(i))])).toBeNull()
  let track: PressureTrack | null = null
  for (let i = 0; i < 5; i++) {
    const result: NonNullable<ReturnType<typeof learnPressure>> = settle(track, i)!
    expect(result.report.next.bucket).toBe(i === 4 ? 'bid' : null)
    expect(result.report.rolling.pairedSessions).toBe(i)
    track = result.track
  }
  const forward = settle(track, 5, loss)!
  expect(forward.report.applied?.bucket).toBe('bid')
  expect(forward.report.rolling).toMatchObject({
    pairedSessions: 5,
    selectedSessions: 1,
    stress5Micros: loss.buckets[0]!.stress5Micros,
  })
  expect(settle(track, 5, missing)?.report.rolling.stress1Micros).toBeNull()
  expect(settle(track, 4)).toBeNull()
  expect(settle({ ...track!, next: { ...track!.next, bucket: 'ask' } }, 5)).toBeNull()
  expect(settle({ ...track!, observations: track!.observations.slice(1) }, 5)).toBeNull()
  expect(learnPressure(track, day(5), stamp(6), 'wrong')).toBeNull()
  expect(settle(track, 6)?.report).toMatchObject({
    missedOpen: stamp(5),
    applied: null,
    rolling: { pairedSessions: 0, stress1Micros: null },
  })
})
