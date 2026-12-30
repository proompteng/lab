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
  exitRetryOffsetsMs: [] as number[],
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
  expect(mixed.allEntries).toBeNull()
  expect(mixed.unresolvedEntryMicros).toBe('9900990000')
  windows[1] = later
  const paired = replayRollingMarkouts({ ...tape(buy), sessions: [{ ...session, windows }] }).sessions[0]
  expect(paired.matchedOnly).toMatchObject({ feeMicros: '420000', netMicros: '7500000' })
  expect(paired.unresolvedEntryMicros).toBe('0')
  expect(paired.allEntries).toBeNull()
  const retry = {
    ...buy,
    quotes: [...buy.quotes.slice(0, 2), book('13', 100_050_000, 100_090_000)],
  }
  const completed = replayRollingMarkouts({
    ...tape(buy),
    sessions: [{ ...session, windows: [retry, later, ...session.windows.slice(2)] }],
    exitRetryOffsetsMs: [1000],
  }).sessions[0]
  expect(completed.matchedOnly).toEqual(report(buy).matchedOnly)
  expect(completed.allEntries).toEqual(paired.matchedOnly)
  expect(completed.unresolvedEntryMicros).toBe('0')
  expect(completed.unpricedExits).toHaveLength(1)
  expect(JSON.parse(JSON.stringify(completed))).toEqual(completed)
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

test('keeps the original exit failure and the first executable later quote separate', () => {
  const quotes = [book('02'), book('07'), book('12', 100_000_000, 100_010_000, 98)]
  const early = report({ ...buy, quotes })
  expect(early.matchedOnly).toBeNull()
  expect(early.unpricedExits).toMatchObject([
    {
      origin: 45,
      minute: 45,
      symbol: 'NVDA',
      side: 'LONG',
      shares: 99,
      reason: 'EXIT_DEPTH',
      entryMicros: '100010000',
      retry: null,
    },
  ])
  expect(early.unresolvedEntryMicros).toBe('9900990000')
  expect(early.allEntries).toBeNull()
  const late = replayRollingMarkouts({
    ...tape({ ...buy, quotes: [...quotes, book('13', 99_910_000), book('17', 101_000_000, 101_010_000)] }),
    exitRetryOffsetsMs: [1000, 5000],
  }).sessions[0]
  expect(late.counts).toEqual(early.counts)
  expect(late.matchedOnly).toBeNull()
  expect(late.marks).toEqual([])
  expect(late.unpricedExits[0].retry).toMatchObject({
    afterMs: 1000,
    eventAt: second('13'),
    exitMicros: '99910000',
    grossMicros: '-9900000',
  })
  expect(late.unresolvedEntryMicros).toBe('0')
  expect(late.allEntries).toEqual(
    report({ ...buy, quotes: [...quotes.slice(0, 2), book('12', 99_910_000)] }).matchedOnly,
  )
})

test('retrying a short uses a newer ask with sufficient size and respects the exchange cutoff', () => {
  const plan = {
    ...buy,
    side: 'SHORT',
    historicalSip: [
      sip('06.99'),
      { ...sip('12.01'), askShares: 99 },
      sip('13'),
      sip('16.999', 100_100_000, 100_200_000),
    ],
  }
  const run = (offsets: number[]) =>
    replayRollingMarkouts({
      ...tape(plan),
      execution: 'HISTORICAL_SIP',
      exitRetryOffsetsMs: offsets,
    }).sessions[0]
  const first = run([1000])
  expect(first.counts.EXIT_UNAVAILABLE).toBe(1)
  expect(first.unresolvedEntryMicros).toBe('9999000000')
  expect(first.allEntries).toBeNull()
  const retry = run([1000, 5000])
  expect(retry.unpricedExits[0].retry).toMatchObject({ afterMs: 5000, exitMicros: '100200000' })
  expect(retry.allEntries?.grossMicros).toBe('-21000000')
})

test('a retry cannot reuse a delayed pre-deadline quote or choose a withdrawn book', () => {
  const heldBack = { ...book('11.999'), ingestedAt: second('13') }
  const quotes = [book('02'), book('07'), heldBack, book('16.5'), book('16.9', 0, 0, 0)]
  const x = replayRollingMarkouts({
    ...tape({ ...buy, quotes }),
    maxAgeMs: 10000,
    exitRetryOffsetsMs: [1000, 5000],
  }).sessions[0]
  expect(x.unpricedExits[0].retry).toBeNull()
  expect(x.unresolvedEntryMicros).toBe('9900990000')
  expect(x.allEntries).toBeNull()
})

test('exit retry offsets are strictly increasing bounded integer milliseconds', () => {
  for (const exitRetryOffsetsMs of [[-1], [0], [1.5], [1, 1], [15, 4], [60_001], [1, 2, 3, 4, 5, 6]]) {
    expect(() => replayRollingMarkouts({ ...tape(buy), exitRetryOffsetsMs })).toThrow()
  }
})

test('a usable quote before the last failed attempt cannot be used again', () => {
  const late = { ...book('12.5'), ingestedAt: second('13.5') }
  const run = (offsets: number[]) =>
    replayRollingMarkouts({
      ...tape({ ...buy, quotes: [book('02'), book('07'), late] }),
      maxAgeMs: 10000,
      exitRetryOffsetsMs: offsets,
    }).sessions[0]
  expect(run([1000, 5000]).allEntries).toBeNull()
  expect(run([5000]).allEntries?.grossMicros).toBe('-1980000')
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
