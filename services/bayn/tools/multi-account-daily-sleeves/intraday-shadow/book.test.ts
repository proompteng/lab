import { expect, test } from 'bun:test'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { bar, history, panel } from '@/src/strategy/deterministic-intraday-core/core-test-support'
import {
  auditPrices,
  comparePrices,
  decide,
  decisionGaps,
  quoteSymbols,
  score,
  screenEntries,
  settleCut,
  type Journal,
} from './book'
import { coverage, cutAt, dueAfter, extend, packDay, restoreDay } from './data'

import { measureChallenge, reviewAdmissions } from './paired-session'

const day = panel(210)
const session = { session: day.session, openMs: Date.parse('2026-11-27T14:30:00Z'), minutes: 210 as const }
const blank: Journal = {
  session: day.session,
  minutes: day.minutes,
  openMs: session.openMs,
  historyHash: 'a'.repeat(64),
  cuts: [],
  tickets: [],
}
const decision = (through: number, journal = blank, tape = day) => ({
  ...decide(tape, history, through, journal),
  through,
  at: session.openMs + (through + 1) * 60_000 + 5000,
  revision: 'b'.repeat(40),
  inputHash: 'c'.repeat(64),
  bars: coverage({ one: tape.one, five: tape.core }),
  late: false,
  skipped: 0,
  gaps: {},
  screen: null,
})
const q = (at: number, bid: number, ask: number) => ({
  at: new Date(at + 130).toISOString(),
  bid,
  ask,
  bidSize: 12,
  askSize: 16,
})

test('a hedged gap requires both quotes and settles at opposite sides with both legs charged', () => {
  const start = decision(1)
  expect(quoteSymbols(blank, start)).toEqual(['AMD', 'QQQ'])
  const amd = q(start.at, 100.98, 101)
  expect(settleCut(blank, start, { AMD: amd }).tickets[0]?.miss).toBe('missing_quote')
  const live = settleCut(blank, start, { AMD: amd, QQQ: q(start.at, 100, 100.03) })
  expect(live.tickets[0]?.entry?.map((x) => x.price)).toEqual([101, 100])
  const entryVolume = live.tickets[0]!.entry!.reduce((sum, leg) => sum + Math.abs(leg.shares * leg.price), 0)
  expect(entryVolume).toBeGreaterThan(0)
  expect(score(live)[2]?.turnover).toBeCloseTo(entryVolume, 10)
  expect(score(live)[2]?.feeBps).toBeCloseTo(entryVolume, 10)
  expect(score(live)[2]?.netBps).toBeNull()
  const end = decision(59, live)
  expect(end.exits).toEqual([24])
  const lost = settleCut(live, end, { QQQ: q(end.at, 99.97, 100) })
  expect(lost.tickets[0]?.exit).toBeNull()
  expect(score(lost)[2]?.turnover).toBeCloseTo(entryVolume, 10)
  expect(score(lost)[2]?.feeBps).toBeCloseTo(entryVolume, 10)
  const retry = decision(60, lost)
  const closed = settleCut(lost, retry, { AMD: q(retry.at, 103, 103.03), QQQ: q(retry.at, 98.96, 99) })
  const gap = start.entries[0]!
  const gross = (2 * gap.intent - gap.qqqShares) * 10000
  const volume = 204 * gap.intent - 199 * gap.qqqShares
  expect(score(closed)[2]?.netBps).toBeCloseTo(gross - volume, 9)
  expect(score(closed)[2]?.stress5Bps).toBeCloseTo(gross - 2.5 * volume, 9)
  const result = score(closed)[2]!
  expect(result.midMoveBps - result.spreadBps - result.feeBps).toBeCloseTo(result.netBps!, 10)
  expect(result.spreadBps).toBeGreaterThan(0)
  expect(closed.tickets[0]?.exitAttempts).toHaveLength(2)
  expect(settleCut(closed, retry, null)).toBe(closed)
})

test.each([1, -1])('two catch-up strategies have separate positions, direction %i', (sign) => {
  const tape = panel(210, sign)
  const start = decision(14, blank, tape)
  const fill = Object.fromEntries(quoteSymbols(blank, start).map((s) => [s, q(start.at, 99, 100)]))
  const book = settleCut(blank, start, fill)
  expect(score(book).map((x) => [x.sleeve, x.open])).toEqual([
    ['W92-06', 3],
    ['W81-01', 2],
    ['W9-1', 0],
  ])
  expect(
    book.tickets.every(
      (t) => Math.sign(t.entry![0]!.shares) === sign && t.entry![0]!.price === (sign === 1 ? 100 : 99),
    ),
  ).toBe(true)
  expect(decision(58, book, tape).exits).toHaveLength(0)
  const close = decision(59, book, tape)
  const marked = settleCut(
    book,
    close,
    Object.fromEntries(quoteSymbols(book, close).map((s) => [s, q(close.at, 101, 102)])),
  )
  expect(score(marked).map((x) => x.open)).toEqual([0, 2, 0])
  expect(score(marked)[0]?.realizedBps).toBeCloseTo(sign === 1 ? 100 : (-3 / 99) * 10000, 7)
  expect(decision(74, marked, tape).exits).toEqual([0, 2])
})

test('signals cannot be filled retrospectively after a late cut or missing market access', () => {
  const cut = decision(1)
  expect(quoteSymbols(blank, { ...cut, late: true })).toEqual([])
  expect(settleCut(blank, { ...cut, late: true }, {}).tickets[0]?.miss).toBe('late')
  expect(settleCut(blank, cut, null).tickets[0]?.miss).toBe('quote_failure')
  expect(decision(2).entries).toHaveLength(0)
  expect(() => decide(day, history.slice(1), 1, blank)).toThrow('previous 40')
  expect(() => decide(day, [...history.slice(1), day], 1, blank)).toThrow('previous 40')
})

test('half-day timing, immutable missing minutes and native five-minute boundaries', () => {
  const { openMs } = session
  expect(cutAt(session, openMs + 64_999)).toBe(-1)
  for (let m = -1; m < 208; ) {
    const next = dueAfter(session, m)
    expect(cutAt(session, next - 1)).toBe(m)
    const nextCut = cutAt(session, next)
    expect(nextCut).toBeGreaterThan(m)
    m = nextCut
  }
  expect(dueAfter(session, 208)).toBe(openMs + 210 * 60000)
  const first = { one: { AMD: [null, null, null, null] }, five: {} }
  const update = { one: { AMD: [null] }, five: { QQQ: [null] } }
  expect(coverage(update)).toEqual({ expected: 2, missing: 2, empty: true })
  expect(coverage({ one: {}, five: { QQQ: [] } })).toEqual({ expected: 0, missing: 0, empty: false })
  const data = extend(first, update, 3, 4)
  expect(data.one['AMD']).toHaveLength(5)
  expect(first.one.AMD).toHaveLength(4)
  expect(() => extend(data, update, 4, 5)).toThrow('Broken shadow series')
  const before = history[0]!
  const packed = packDay(
    { ...session, minutes: 390 },
    { one: { ...before.one, QQQ: before.one['AMD']! }, five: before.core },
    before.previousClose,
  )
  const built = restoreDay(packed)
  expect(built.core).toEqual(before.core)
  expect(built.sectors).toBe(built.core)
})

test('consolidated pricing compares the same shares and excludes both sides of an incomplete trade', async () => {
  const start = decision(14)
  const entered = settleCut(
    blank,
    start,
    Object.fromEntries(quoteSymbols(blank, start).map((s) => [s, q(start.at, 98, 100)])),
  )
  const end = decision(59, entered)
  const marked = settleCut(
    entered,
    end,
    Object.fromEntries(quoteSymbols(entered, end).map((s) => [s, q(end.at, 103, 105)])),
  )
  const audit = await auditPrices(marked, async (at, names) =>
    Object.fromEntries(
      names.map((s) => [
        s,
        s === 'VRTX' && at === end.at ? null : at === start.at ? q(at, 98.9, 99) : q(at, 104, 104.1),
      ]),
    ),
  )
  const comparison = comparePrices(marked, audit)
  expect(comparison.eligible).toBe(3)
  expect(comparison.matched).toBe(2)
  expect(comparison.iex[0]?.closed).toBe(2)
  expect(comparison.sip[0]?.realizedBps).toBeCloseTo((comparison.iex[0]!.realizedBps * 5) / 3, 9)
  expect(comparison.missing).toEqual([
    expect.objectContaining({ symbol: 'VRTX', phase: 'exit', reason: 'missing_quote' }),
  ])
  expect(comparison.legs).toHaveLength(4)
  const sum = (key: 'midMoveBps' | 'spreadSavingsBps' | 'feeSavingsBps' | 'netDeltaBps') =>
    comparison.legs.reduce((total, leg) => total + leg[key], 0)
  expect(sum('midMoveBps')).toBeCloseTo(comparison.sip[0]!.midMoveBps - comparison.iex[0]!.midMoveBps, 9)
  expect(sum('spreadSavingsBps')).toBeCloseTo(comparison.iex[0]!.spreadBps - comparison.sip[0]!.spreadBps, 9)
  expect(sum('feeSavingsBps')).toBeCloseTo(comparison.iex[0]!.feeBps - comparison.sip[0]!.feeBps, 9)
  expect(sum('netDeltaBps')).toBeCloseTo(comparison.sip[0]!.netBps! - comparison.iex[0]!.netBps!, 9)
  const absent = comparePrices(marked, { ...audit, [start.at]: null })
  expect(absent.matched).toBe(0)
  expect(absent.legs).toEqual([])
  expect(absent.missing.filter(({ reason }) => reason === 'quote_failure')).toHaveLength(3)
  expect(score(marked)[0]?.closed).toBe(3)
})

test('a missing reference breakout cannot free capacity for the shadow books', () => {
  const base = panel(210)
  const close = Object.fromEntries(openingStocks.map((s) => [s, 100]))
  const priors = history.map((d) => ({ ...d, previousClose: close }))
  const breakout = Array.from({ length: 120 }, (_, i) =>
    i === 5 ? bar(100.3, 100.5, 200000) : i < 5 ? bar(100, i === 0 ? 100 : 100.2, 200000) : bar(100.1, 100.1, 200000),
  )
  const names = ['AMD', 'MU', 'AVGO', 'PLTR', 'NFLX', 'HOOD']
  const core = Object.fromEntries(
    catchupGroups.flatMap((g) => [...g.leaders, ...g.followers]).map((s) => [s, base.core[s] ?? base.core['AMD']!]),
  )
  const one = {
    ...base.one,
    ...Object.fromEntries(openingStocks.map((s) => [s, names.includes(s) ? breakout : base.one['QQQ']!])),
  }
  const full = { ...base, core, sectors: core, one, previousClose: close }
  expect(decide(full, priors, 14, blank).entries.filter((s) => s.admitted)).toHaveLength(0)
  const holes = { ...full, one: { ...one, TLT: base.one['TLT']!.map((b, i) => (i === 5 ? null : b)) } }
  const decisions = decide(holes, priors, 14, blank)
  expect(decisions.entries.filter((s) => s.admitted)).toHaveLength(5)
  expect(decisions.gaps['W81-01']).toContain('TLT')
  expect(decisions.gaps['W92-06']).toContain('TLT')
  expect(quoteSymbols(blank, { ...decision(14), ...decisions })).toEqual([])
  const badHistory = priors.map((d, i) => (i === 26 ? { ...d, previousClose: { ...close, AMD: Number.NaN } } : d))
  expect(decide(full, badHistory, 1, blank).gaps['W9-1']).toEqual(['AMD'])
  expect(
    decide(full, [{ ...badHistory[26]!, session: priors[0]!.session }, ...priors.slice(1)], 1, blank).gaps,
  ).toEqual({})
})

test('a held gap uses the stock alone and needs no new bar to exit at deadline', () => {
  const cut = decision(1)
  const live = settleCut(blank, cut, { AMD: q(cut.at, 100.98, 101), QQQ: q(cut.at, 100, 100.03) })
  for (const [symbol, through, blocks] of [
    ['QQQ', 25, false],
    ['AMD', 25, true],
    ['AMD', 59, false],
  ] as const) {
    const tape = { ...day, one: { ...day.one, [symbol]: day.one[symbol]!.map((b, i) => (i === through ? null : b)) } }
    const outcome = decide(tape, history, through, live)
    expect(outcome.gaps['W9-1']).toEqual(blocks ? ['AMD'] : undefined)
    if (through === 59) expect(outcome.exits).toEqual([24])
  }
})

test('a missing dependency blocks only the affected sleeve and flat marks cannot hide a gap', () => {
  const start = decision(14)
  const quotes = Object.fromEntries(quoteSymbols(blank, start).map((s) => [s, q(start.at, 100, 101)]))
  const cut = { ...start, gaps: { 'W92-06': ['REGN'] } }
  const book = settleCut(blank, cut, quotes)
  expect(quoteSymbols(blank, cut)).toEqual(['AMD', 'TSLA'])
  expect(score(book).map((s) => s.open)).toEqual([0, 2, 0])
  expect(book.tickets.filter((t) => t.sleeve === 'W92-06').every((t) => t.miss === 'data_gap')).toBe(true)
  expect(decisionGaps(day, 14, blank)['W92-06']).toContain('REGN')
  expect(decisionGaps(day, 1, blank)['W9-1']).toContain('PLTR')
  for (const broken of [
    { ...start, skipped: 1 },
    { ...start, bars: { ...start.bars, empty: true } },
  ]) {
    expect(quoteSymbols(blank, broken)).toEqual([])
    expect(settleCut(blank, broken, quotes).tickets.every((t) => t.entry === null)).toBe(true)
  }
})

test('neither side can book stale, same-cut, crossed, sizeless or out-of-window forward quotes', () => {
  const start = decision(1)
  const hit = q(start.at, 100, 101)
  const live = settleCut(blank, start, { AMD: hit, QQQ: { ...hit, at: hit.at.replace('130Z', '130123456Z') } })
  expect(live.tickets[0]?.entry).toHaveLength(2)
  const end = decision(59, live)
  const exit = q(end.at, 100, 101)
  for (const invalid of [
    q(start.at - 130, 100, 101),
    q(start.at - 131, 100, 101),
    q(start.at + 10_000, 100, 101),
    { ...hit, bidSize: 0 },
    { ...hit, ask: 99 },
    { ...hit, at: 'invalid' },
  ]) {
    expect(settleCut(blank, start, { AMD: invalid, QQQ: hit }).tickets[0]?.entry).toBeNull()
    const held = settleCut(live, end, { AMD: invalid, QQQ: exit })
    expect(held.tickets[0]?.exit).toBeNull()
    expect(held.tickets[0]?.exitAttempts[0]?.status).toBe('quote_failure')
    const closed = settleCut(live, end, { AMD: exit, QQQ: exit })
    expect(
      comparePrices(closed, { [start.at]: { AMD: invalid, QQQ: hit }, [end.at]: { AMD: exit, QQQ: exit } }).matched,
    ).toBe(0)
  }
})

test('checks all legs before the decision and never uses a future IEX quote to qualify a faster SIP mark', () => {
  const start = decision(1)
  const endAt = decision(59).at
  const terminal = decision(day.minutes - 2)
  const run = (hedgeAsk: number, ms = -700) => {
    const screen = screenEntries(start.entries, start.at, {
      AMD: q(start.at - 500, 100.98, 101),
      QQQ: q(start.at + ms, 100, hedgeAsk),
    })
    const live = settleCut(
      blank,
      { ...start, screen },
      { AMD: q(start.at + 2000, 100.98, 101), QQQ: q(start.at + 2000, 100, 102) },
    )
    const end = decision(59, live)
    const closed = settleCut(live, end, { AMD: q(end.at, 101, 115), QQQ: q(end.at, 85, 105) })
    const journal = settleCut(closed, { ...terminal, entries: [], exits: [] }, {})
    // Include every scheduled decision, even those with no eligible entry.
    const cuts = []
    for (let after = -1; after < session.minutes - 2; ) {
      const at = dueAfter(session, after)
      after = cutAt(session, at)
      const actual = journal.cuts.find((c) => c.through === after)
      cuts.push(actual ?? { ...terminal, through: after, at, screen: null, admissions: [] })
    }
    return { ...journal, cuts }
  }
  const audit = {
    [start.at]: { AMD: q(start.at, 93, 121), QQQ: q(start.at, 100, 104) },
    [endAt]: { AMD: q(endAt, 99, 100), QQQ: q(endAt, 101, 102) },
  }
  const normal = run(100.01)
  const paired = comparePrices(normal, audit)
  const marks = measureChallenge(normal, audit).marks
  const filteredMark = marks['W9-1-tight']
  expect(filteredMark?.trades).toBe(1)
  expect(filteredMark?.iexBps).toBe(paired.iex[2]!.stress5Bps!)
  expect(filteredMark?.sipBps).toBe(paired.sip[2]!.stress5Bps!)
  expect(marks['W9-1']).toEqual(marks['W9-1-tight'])
  expect(normal.cuts[1]!.screen?.slots).toEqual([24])
  expect(run(100.01, -130).cuts[1]!.screen?.slots).toEqual([])
  expect(run(100.01, -1140).cuts[1]!.screen?.slots).toEqual([])
  expect(screenEntries(start.entries, start.at, null)).toBeNull()
  expect(screenEntries(start.entries, start.at, { AMD: q(start.at - 140, 100.98, 101) })?.slots).toEqual([])
  expect(
    measureChallenge({ ...normal, cuts: normal.cuts.map((c) => ({ ...c, screen: null })) }, audit).marks['W9-1-tight'],
  ).toBeNull()
  const wide = run(100.1)
  const filtered = measureChallenge(wide, audit)
  expect(filtered.marks['W9-1-tight']).toEqual({ trades: 0, iexBps: 0, sipBps: 0 })
  expect(filtered.marks['W9-1']?.trades).toBe(1)
  expect(measureChallenge(normal, {}).marks['W9-1-tight']).toBeNull()
  expect(measureChallenge(wide, {}).marks['W9-1']).toBeNull()
  expect(measureChallenge(wide, {}).marks['W9-1-tight']?.trades).toBe(0)
  expect(measureChallenge({ ...normal, cuts: normal.cuts.slice(0, -1) }, audit).marks['W9-1']).toBeNull()
  expect(
    measureChallenge({ ...normal, cuts: normal.cuts.map((c) => ({ ...c, late: true })) }, audit).marks['W9-1'],
  ).toBeNull()
  expect(measureChallenge(normal, audit)).toMatchObject({ session: day.session, marks })
  expect(measureChallenge(run(100.01, -1140), audit).marks['W9-1-tight']).toBeNull()
  expect(measureChallenge(run(100.01, 0), audit).marks['W9-1-tight']).toBeNull()
  const broken = (at: number, patch: Partial<Journal['cuts'][number]>) => ({
    ...normal,
    cuts: normal.cuts.map((cut, i) => (i === at ? { ...cut, ...patch } : cut)),
  })
  const dropped = measureChallenge({ ...normal, tickets: [] }, audit)
  expect(dropped.marks['W9-1']).toBeNull()
  expect(dropped.marks['W9-1-tight']).toBeNull()
  expect(dropped.marks['W81-01']).toEqual(marks['W81-01'])
  expect(
    measureChallenge({ ...normal, tickets: normal.tickets.map((t) => ({ ...t, intent: -t.intent })) }, audit).marks[
      'W9-1'
    ],
  ).toBeNull()
  for (const damage of ['stale', 'unhedged', 'changed', 'lost-exit'] as const) {
    const bad = structuredClone(normal)
    const trade = bad.tickets[0]!
    if (damage === 'stale') trade.entry![0]!.quote = q(start.at - 2000, 100.98, 101)
    if (damage === 'unhedged') trade.exit!.pop()
    if (damage === 'changed') trade.exit![0]!.shares *= 2
    if (damage === 'lost-exit') trade.exitAttempts = []
    expect(measureChallenge(bad, audit).marks['W9-1']).toBeNull()
  }
  const missing = measureChallenge(broken(20, { gaps: { 'W92-06': ['REGN'] } }), audit)
  expect(missing.marks['W92-06']).toBeNull()
  expect(missing.marks['W92-06-tight']).toBeNull()
  expect(missing.marks['W9-1']).toEqual(marks['W9-1'])
  for (const invalid of [
    broken(12, { revision: 'e'.repeat(40) }),
    broken(10, { at: start.at }),
    { ...normal, cuts: normal.cuts.filter((_, i) => i !== 13) },
  ])
    expect(measureChallenge(invalid, audit).marks['W9-1']).toBeNull()
  const forged = broken(1, { screen: { ...wide.cuts[1]!.screen!, slots: [24] } })
  expect(measureChallenge(forged, audit).marks['W9-1-tight']).toBeNull()
  const at = { session: normal.session, openMs: normal.openMs, revision: start.revision }
  const before = reviewAdmissions(normal, at, null)
  expect(before[0]).toMatchObject({
    control: 'W9-1',
    challenger: 'W9-1-tight',
    slot: 24,
    action: 'keep',
    reason: 'pending',
    comparison: null,
  })
  const original = structuredClone(normal)
  const reviewed = reviewAdmissions(normal, at, audit)[0]!
  expect(reviewed.decisionHash).toEqual(before[0]!.decisionHash)
  expect(reviewed.comparison?.control).toEqual(marks['W9-1']!)
  expect(reviewed.comparison?.delta).toEqual({ iexBps: 0, sipBps: 0 })
  expect(normal).toEqual(original)
  const skip = reviewAdmissions(wide, at, audit)[0]!
  expect(skip.decisionHash).not.toBe(reviewed.decisionHash)
  expect(skip.action).toBe('skip')
  expect(skip.comparison?.delta.iexBps).toBe(-skip.comparison!.control.iexBps)
  expect(skip.comparison?.delta.sipBps).toBe(-skip.comparison!.control.sipBps)
  const changed = { revision: 'e'.repeat(40) }
  for (const [journal, reason] of [
    [broken(9, changed), 'revision'],
    [broken(15, { skipped: 1 }), 'clock'],
    [broken(9, { bars: { ...normal.cuts[9]!.bars, empty: true } }), 'bars'],
    [{ ...normal, cuts: normal.cuts.slice(0, -1) }, 'clock'],
  ] satisfies [Journal, 'revision' | 'clock' | 'bars'][]) {
    expect(reviewAdmissions(journal, at, audit)).toEqual([{ ...reviewed, reason, comparison: null }])
    expect(Object.values(measureChallenge(journal, audit).marks).every((m) => m === null)).toBe(true)
  }
  for (const journal of [broken(0, changed), broken(1, changed)]) {
    expect(reviewAdmissions(journal, at, null)[0]).toMatchObject({ action: null, reason: 'revision', comparison: null })
  }
  expect(reviewAdmissions(normal, { ...at, openMs: at.openMs + 1 }, null)[0]).toMatchObject({
    action: null,
    reason: 'clock',
    comparison: null,
  })
  for (const original of [wide, run(100.01, -1140)]) {
    const interrupted = structuredClone(original)
    Object.assign(interrupted.cuts[9]!, changed)
    const decision = reviewAdmissions(original, at, null)[0]!
    expect(reviewAdmissions(interrupted, at, null)).toEqual([
      { ...decision, reason: decision.action === null ? 'indication' : 'revision', comparison: null },
    ])
  }
  // A later unrelated gap cannot erase this comparison or create a qualifying session.
  const later = broken(61, { gaps: { 'W9-1': ['COIN'] } })
  expect(measureChallenge(later, audit).marks['W9-1']).toBeNull()
  expect(reviewAdmissions(later, at, audit)).toEqual([reviewed])
  expect(reviewAdmissions(broken(20, { gaps: { 'W92-06': ['REGN'] } }), at, audit)).toEqual([reviewed])
  for (const [journal, reason] of [
    [broken(20, { gaps: { 'W9-1': ['AMD'] } }), 'bars'],
    [broken(1, { gaps: { 'W9-1': ['COIN'] } }), 'bars'],
    [forged, 'indication'],
    [run(100.01, -1140), 'indication'],
    [run(100.01, 0), 'indication'],
    [broken(1, { screen: { ...normal.cuts[1]!.screen!, unavailable: [24] } }), 'indication'],
    [{ ...normal, tickets: [] }, 'execution'],
    [{ ...normal, tickets: normal.tickets.concat(normal.tickets) }, 'execution'],
    [{ ...normal, tickets: normal.tickets.map((t) => ({ ...t, intent: -t.intent })) }, 'execution'],
    [broken(59, { exits: [] }), 'execution'],
  ] satisfies [Journal, string][]) {
    expect(reviewAdmissions(journal, at, audit)[0]).toMatchObject({ reason, comparison: null })
  }
  const outside = structuredClone(wide)
  Object.assign(outside.tickets[0]!, { miss: 'missing_quote', entry: null, exit: null, exitAttempts: [] })
  outside.cuts[59]!.exits = []
  const missed = measureChallenge(outside, {})
  expect(missed.marks['W9-1']).toBeNull()
  expect(missed.marks['W9-1-tight']).toEqual({ trades: 0, iexBps: 0, sipBps: 0 })
  expect(missed.evidence['W9-1-tight']?.delta).toBeNull()
  expect(reviewAdmissions(outside, at, audit)[0]).toMatchObject({
    action: 'skip',
    reason: 'execution',
    comparison: null,
  })
  const lostBar = structuredClone(wide)
  lostBar.cuts[20]!.gaps = { 'W9-1': ['AMD'] }
  expect(measureChallenge(lostBar, audit).marks['W9-1']).toBeNull()
  expect(measureChallenge(lostBar, audit).marks['W9-1-tight']?.trades).toBe(0)
  lostBar.cuts[1]!.gaps = { 'W9-1': ['AMD'] }
  expect(measureChallenge(lostBar, audit).marks['W9-1-tight']).toBeNull()
  const duplicate: Journal = structuredClone(wide)
  duplicate.tickets.push({ ...duplicate.tickets[0]! })
  duplicate.cuts[1]!.admissions.push({ ...duplicate.cuts[1]!.admissions[0]! })
  expect(measureChallenge(duplicate, audit).marks['W9-1-tight']).toBeNull()

  const retry = structuredClone(normal)
  const retried = retry.tickets[0]!
  const first = retry.cuts[58]!
  first.exits = [retried.slot]
  retried.exitAttempts.unshift({ at: first.at, status: 'missing_quote' })
  expect(measureChallenge(retry, audit).marks).toEqual(marks)
  expect(reviewAdmissions(retry, at, audit)[0]?.comparison).toEqual(reviewed.comparison)
  for (const damage of [
    'transport',
    'earlier-price',
    'out-of-order',
    'not-recorded',
    'skipped-retry',
    'duplicate',
  ] as const) {
    const bad = structuredClone(retry)
    const attempt = bad.tickets[0]!.exitAttempts[0]!
    if (damage === 'transport') attempt.status = 'quote_failure'
    if (damage === 'earlier-price') attempt.status = 'priced'
    if (damage === 'out-of-order') attempt.at = endAt
    if (damage === 'not-recorded') bad.cuts[58]!.exits = []
    if (damage === 'duplicate') bad.cuts[58]!.exits.push(retried.slot)
    if (damage === 'skipped-retry') {
      attempt.at = bad.cuts[57]!.at
      bad.cuts[57]!.exits = [retried.slot]
      bad.cuts[58]!.exits = []
    }
    expect(measureChallenge(bad, audit).marks['W9-1']).toBeNull()
    expect(reviewAdmissions(bad, at, audit)[0]?.comparison).toBeNull()
  }
  // A skipped position needs evidence of the matched control too.
  expect(reviewAdmissions(wide, at, {})[0]).toMatchObject({ reason: 'audit', comparison: null })
  expect(reviewAdmissions(normal, at, { ...audit, [start.at]: { AMD: q(start.at - 2000, 93, 121) } })[0]).toMatchObject(
    { reason: 'audit', comparison: null },
  )
  expect(filtered.evidence['W9-1-tight']).toMatchObject({ control: 'W9-1', slots: [], excluded: [24], reason: null })
  expect(filtered.evidence['W9-1-tight']?.inputHash).toBe(filtered.evidence['W9-1']?.inputHash)
  expect(filtered.evidence['W9-1-tight']?.decisionHash).not.toBe(filtered.evidence['W9-1']?.decisionHash)
  expect(filtered.evidence['W9-1-tight']?.delta?.iexBps).toBeCloseTo(-filtered.marks['W9-1']!.iexBps, 10)
})
