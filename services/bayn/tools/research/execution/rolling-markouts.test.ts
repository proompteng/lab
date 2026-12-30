import { expect, test } from 'bun:test'
import { replayRollingMarkouts } from './rolling-markouts'

const second = (s: string) => '2026-12-29T15:16:' + s + 'Z'
const book = (s: string, bid = 99_990_000, ask = 100_010_000, size = 100) => ({
  symbol: 'NVDA',
  eventAt: second(s),
  ingestedAt: second(s),
  bidMicros: bid,
  askMicros: ask,
  bidShares: size,
  askShares: size,
})
const buy = {
  symbol: 'NVDA',
  side: 'LONG',
  minute: 45,
  observedAt: second('02.500'),
  originCloseMicros: 100_000_000,
  targetMicros: 20_000_000_000,
  quotes: [book('02'), book('07'), book('12', 100_050_000, 100_090_000)],
}
const day = (proposal: typeof buy | null) => ({
  openAt: '2026-12-29T14:30:00.000Z',
  closeAt: '2026-12-29T21:00:00.000Z',
  windows: [proposal, ...Array.from({ length: 18 }, () => null)],
})
const tape = (proposal: typeof buy | null) => ({
  feed: 'iex',
  execution: 'OBSERVED',
  capMicros: 10_000_000_000,
  delayMs: 7000,
  holdMs: 5000,
  maxAgeMs: 1000,
  sessions: [day(proposal)],
})
const report = (plan: typeof buy) => replayRollingMarkouts(tape(plan)).sessions[0]
const priced = (quotes: typeof buy.quotes) => report({ ...buy, quotes })

const sip = (time: string, bid = 99_990_000, ask = 100_010_000, size = 100) => {
  const { ingestedAt: _, ...exchange } = book(time, bid, ask, size)
  return exchange
}
const historical = (historicalSip: ReturnType<typeof sip>[], proposal = buy) => {
  const plan = { ...proposal, historicalSip }
  return replayRollingMarkouts({ ...tape(plan), execution: 'HISTORICAL_SIP' })
}

test('keeps the locally observed limit and size when pricing against prior consolidated quotes', () => {
  const start = sip('06.999999999', 99_970_000, 99_990_000)
  const finish = sip('11.999999999', 100_040_000, 100_060_000)
  const output = historical([finish, start, sip('07', 0, 0, 0), sip('12', 0, 0, 0)])
  expect(output).toMatchObject({ feed: 'iex', execution: 'HISTORICAL_SIP' })
  expect(output.sessions[0].marks).toEqual([
    expect.objectContaining({ shares: 99, entryMicros: '99990000', exitMicros: '100040000', grossMicros: '4950000' }),
  ])
  const misses = historical([sip('06.9', 100_010_000, 100_010_001), finish])
  expect(misses.sessions[0].counts.LIMIT_MISSED).toBe(1)
  const sell = historical([start, finish], { ...buy, side: 'SHORT' })
  expect(sell.sessions[0].counts.LIMIT_MISSED).toBe(1)
  const noAnchor = historical([sip('02'), start, finish], { ...buy, quotes: buy.quotes.slice(1) })
  expect(noAnchor.sessions[0].counts.ANCHOR_UNAVAILABLE).toBe(1)
})

test('missing, stale, withdrawn or shallow SIP samples cannot use observed quotes for either side', () => {
  const entry = sip('06')
  const exit = sip('11')
  expect(historical([]).sessions[0].counts.ENTRY_UNAVAILABLE).toBe(1)
  expect(historical([entry, sip('06.5', 0, 0, 0), exit]).sessions[0].counts.ENTRY_UNAVAILABLE).toBe(1)
  expect(historical([entry, sip('10.999999999')]).sessions[0].counts.EXIT_UNAVAILABLE).toBe(1)
  expect(historical([entry, { ...exit, bidShares: 98 }]).sessions[0].counts.EXIT_DEPTH).toBe(1)
  expect(historical([{ ...entry, askShares: 98 }, exit]).sessions[0].counts.ENTRY_DEPTH).toBe(1)
  expect(historical([entry, exit]).sessions[0].counts.MARKED).toBe(1)
  expect(historical([entry]).sessions[0].matchedOnly).toBeNull()
})

test('rejects mixed, ambiguous or mislabeled historical evidence', () => {
  const entry = sip('06')
  const plan = { ...buy, historicalSip: [entry] }
  expect(() => replayRollingMarkouts(tape(plan))).toThrow()
  expect(() => replayRollingMarkouts({ ...tape(buy), execution: 'HISTORICAL_SIP' })).toThrow()
  expect(() => historical([{ ...entry, symbol: 'QQQ' }])).toThrow('Invalid quote')
  expect(() => historical([entry, sip('06.0', 0, 0, 0)])).toThrow('Ambiguous quote')
  expect(() => historical([book('06')])).toThrow()
})

test('uses whole shares, both sides of the spread, and one session fee calculation', () => {
  const session = report(buy)
  expect(session.counts).toMatchObject({ NO_SIGNAL: 18, MARKED: 1 })
  expect(session.matchedOnly).toMatchObject({
    midpointMicros: '6930000',
    grossMicros: '3960000',
    turnoverMicros: '19805940000',
  })
  expect(session.matchedOnly).toMatchObject({ feeMicros: '220000', netMicros: '3740000' })
  expect(session.marks[0]).toMatchObject({ shares: 99, side: 'LONG', origin: 45 })
  const short = report({ ...buy, side: 'SHORT' })
  expect(short.matchedOnly).toMatchObject({ midpointMicros: '-7000000', grossMicros: '-10000000' })
  expect(short.marks[0].shares).toBe(100)
})

test('both event and ingest times must be observable down to the nanosecond', () => {
  const stale = book('05.999999999')
  for (const late of [{ ...book('07'), ingestedAt: second('07.000000001') }, book('07.000000001')]) {
    expect(priced([book('02'), stale, late, book('12')]).counts.ENTRY_UNAVAILABLE).toBe(1)
  }
  expect(priced([book('12'), book('06'), book('02')]).counts.MARKED).toBe(1)
  expect(priced([book('07'), book('12')]).counts.ANCHOR_UNAVAILABLE).toBe(1)
  expect(() => priced([{ ...book('07'), symbol: 'QQQ' }])).toThrow('Invalid quote')
  expect(() => priced([{ ...book('07'), ingestedAt: second('06.999999999') }])).toThrow('Invalid quote')
})

test('keeps the denominator when a session has priced, unpriced and missing windows', () => {
  const later = {
    ...buy,
    minute: 60,
    observedAt: buy.observedAt.replace('15:16', '15:31'),
    quotes: buy.quotes.map((q) => ({
      ...q,
      eventAt: q.eventAt.replace('15:16', '15:31'),
      ingestedAt: q.ingestedAt.replace('15:16', '15:31'),
    })),
  }
  const session = day(buy)
  const windows = [buy, { ...later, quotes: later.quotes.slice(0, 2) }, 'MISSING', ...session.windows.slice(3)]
  const mixed = replayRollingMarkouts({ ...tape(buy), sessions: [{ ...session, windows }] }).sessions[0]
  expect(mixed.counts).toMatchObject({ MARKED: 1, EXIT_UNAVAILABLE: 1, MISSING_WINDOW: 1, NO_SIGNAL: 16 })
  expect(mixed.matchedOnly).toEqual(report(buy).matchedOnly)
  windows[1] = later
  const paired = replayRollingMarkouts({ ...tape(buy), sessions: [{ ...session, windows }] }).sessions[0]
  expect(paired.matchedOnly).toMatchObject({ feeMicros: '420000', netMicros: '7500000' })
  expect(priced([book('02'), book('07'), book('12', 99_989_999)]).matchedOnly?.midpointMicros).toBe('-49.5')
})

test('a short sale cannot exceed the displayed bid or cover past the displayed ask', () => {
  const short = { ...buy, side: 'SHORT' }
  const [anchor, entry, exit] = buy.quotes
  expect(report({ ...short, quotes: [anchor, { ...entry, bidShares: 99 }, exit] }).counts.ENTRY_DEPTH).toBe(1)
  expect(report({ ...short, quotes: [anchor, entry, { ...exit, askShares: 99 }] }).counts.EXIT_DEPTH).toBe(1)
  expect(
    report({ ...short, quotes: [anchor, { ...entry, bidMicros: entry.bidMicros - 1 }, exit] }).counts.LIMIT_MISSED,
  ).toBe(1)
})

test('the latest quote can withdraw liquidity, move past the limit or show insufficient depth', () => {
  for (const invalid of [book('07', 0, 0, 0), book('07', 100_100_000, 100_000_000)]) {
    expect(priced([book('02'), book('06.9'), invalid, book('12')]).counts.ENTRY_UNAVAILABLE).toBe(1)
  }
  expect(priced([book('02'), book('07', 100_000_000, 100_010_001), book('12')]).counts.LIMIT_MISSED).toBe(1)
  expect(replayRollingMarkouts({ ...tape(buy), capMicros: null }).sessions[0].counts.ENTRY_DEPTH).toBe(1)
  expect(priced([book('02'), book('07'), book('12', 99_990_000, 100_010_000, 98)]).counts.EXIT_DEPTH).toBe(1)
  expect(report({ ...buy, targetMicros: 90_000_000 }).counts.BELOW_ONE_SHARE).toBe(1)
})

test('unobserved exits, stale marks and no activity produce no cash or break-even claims', () => {
  const session = replayRollingMarkouts({ ...tape({ ...buy, quotes: buy.quotes.slice(0, 2) }), maxAgeMs: 10000 })
    .sessions[0]
  expect(session.counts.EXIT_UNAVAILABLE).toBe(1)
  expect(session.matchedOnly).toBeNull()
  expect(priced([book('02'), book('07'), book('10.999999999')]).matchedOnly).toBeNull()
  expect(replayRollingMarkouts(tape(null)).sessions[0].matchedOnly).toBeNull()
  const gap = replayRollingMarkouts({ ...tape(null), sessions: [{ ...day(null), windows: null }] })
  expect(gap.sessions[0].counts.MISSING_WINDOW).toBe(19)
  expect(gap.sessions[0].matchedOnly).toBeNull()
})

test('a late proposal is evaluated at its own close and kept subject to the grace price guard', () => {
  const next = (s: string) => second(s).replace('15:16', '15:17')
  const later = {
    ...buy,
    minute: 46,
    observedAt: next('02'),
    quotes: buy.quotes.map((q) => ({
      ...q,
      eventAt: q.eventAt.replace('15:16', '15:17'),
      ingestedAt: q.ingestedAt.replace('15:16', '15:17'),
    })),
  }
  expect(report(later).counts.MARKED).toBe(1)
  expect(report({ ...later, originCloseMicros: 98_000_000 }).counts.GRACE_DRIFT).toBe(1)
  expect(report({ ...later, observedAt: next('07.000000001') }).counts.LATE_DECISION).toBe(1)
})

test('rejects missing, ambiguous or impossible evidence and respects shortened sessions', () => {
  const early = {
    openAt: '2026-12-24T14:30:00.000Z',
    closeAt: '2026-12-24T18:00:00.000Z',
    windows: Array.from({ length: 9 }, () => null),
  }
  expect(replayRollingMarkouts({ ...tape(null), sessions: [early] }).sessions[0].counts.NO_SIGNAL).toBe(9)
  for (const input of [
    { ...tape(buy), sessions: [day(buy), day(buy)] },
    { ...tape(buy), sessions: [{ ...day(buy), windows: [buy] }] },
    tape({ ...buy, observedAt: second('02').replace('15:16', '15:15') }),
    tape({ ...buy, minute: 48 }),
    tape({ ...buy, symbol: 'BTC/USD' }),
    tape({ ...buy, quotes: [...buy.quotes, book('07', 0, 0, 0)] }),
    { ...tape(buy), holdMs: 60 * 60 * 1000 },
    { ...tape(buy), capMicros: 1.1 },
  ])
    expect(() => replayRollingMarkouts(input)).toThrow()
})
