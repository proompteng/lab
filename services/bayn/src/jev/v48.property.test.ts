import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { replayIntradayEntries } from '../strategy/deterministic-intraday-core'
import type { IsoDate } from '../schemas'
import { leaders } from '../strategy/deterministic-intraday-core/core-test-support'
import { checkProperty } from '../testing/property-test-support'
import { JevFailure } from './contract'
import { v48DeterministicCoreProtocolDocument as protocol } from './protocol'
import { decodeV48Cut, prepareV48Cut, v48Quotes } from './v48-cut'
import { completeV48Decision, v48Budget, v48Rotation } from './v48-decision'
import { v48Acknowledged, v48Coverage, v48StreamChanges } from './v48-streams'
import {
  acknowledgment,
  corporateActionsFor,
  full,
  holdingCut,
  initialNames,
  openFor,
  prepare,
  priorDates,
  priorSource,
  shadowHistory,
  stamp,
  v48Cut,
} from './v48.test-support'
import { settleV48ShadowDay, v48Tape, type V48NativeSource, type V48ShadowDay } from './v48-source'

const outage = { inference: null, unavailable: JevFailure.Timeout, status: null } as const

test('property: v48 release-before-add keeps every observed reservation under one IEX limit', () => {
  checkProperty(
    'v48-iex-ack',

    fc.property(
      fc.uniqueArray(fc.constantFrom('TSLA', 'AMD', 'SHOP', 'VRTX', 'LRCX', 'COIN'), { maxLength: 5 }),
      fc.integer({ min: -10, max: 60010 }),
      (targets, delay) => {
        const since = Date.parse('2026-11-27T14:45:00.000Z')
        const active = new Set(initialNames)
        const changes = v48StreamChanges(initialNames, [...leaders, ...targets], 15, [], [])
        expect(changes.length).toBeLessThanOrEqual(2)
        if (changes.length === 2) expect(changes.map((c) => c.action)).toEqual(['unsubscribe', 'subscribe'])
        let previous = acknowledgment(initialNames, '2026-11-27T14:30:00.000Z')
        for (const change of changes) {
          expect(change.bars).toEqual(change.quotes)
          expect(change.bars).toEqual(change.trades)
          for (const name of change.bars) {
            if (change.action === 'subscribe') active.add(name)
            else expect(active.delete(name)).toBe(true)
          }
          expect(new Set(change.expected)).toEqual(active)
          expect(active.size).toBeLessThanOrEqual(10)
          expect(leaders.every((s) => active.has(s))).toBe(true)
          const ackAt = new Date(since + delay).toISOString()
          const ack = acknowledgment(change.expected, ackAt, {
            connectionId: previous.connectionId,
            sequence: previous.sequence + 1,
            requestedAt: ackAt,
          })
          expect(v48Acknowledged(change, ack, since, since + 60000, previous)).toBe(delay >= 0 && delay < 60000)
          expect(v48Acknowledged(change, { ...ack, trades: [] }, since, since + 60000, previous)).toBe(false)
          expect(
            v48Acknowledged(
              change,
              { ...ack, connectionId: 'iex-conn-2', sequence: 1 },
              since,
              since + 60000,
              previous,
            ),
          ).toBe(false)
          expect(
            v48Acknowledged(change, { ...ack, sequence: previous.sequence + 2 }, since, since + 60000, previous),
          ).toBe(false)
          expect(
            v48Acknowledged(
              change,
              { ...ack, requestedAt: new Date(since - 1).toISOString() },
              since,
              since + 60000,
              previous,
            ),
          ).toBe(false)
          previous = ack
        }
        expect(targets.every((name) => active.has(name))).toBe(true)
      },
    ),
  )
})

test('property: v48 never backdates a print or admits an expired or incompletely acknowledged cohort', () => {
  const cut = v48Cut()
  const prepared = prepare(cut)
  const dispatchAt = cut.source.observedAt
  const proposal = Result.getOrThrow(replayIntradayEntries(prepared.entries!, outage))
  const changes = v48Rotation(prepared, proposal)
  expect(changes).toHaveLength(2)
  const readback = openFor(cut)
  checkProperty(
    'v48-open-clock',
    fc.property(
      fc.integer({ min: 0, max: 61000 }),
      fc.integer({ min: -5000, max: 5000 }),
      fc.integer({ min: 0, max: 2 }),
      (elapsed, offset, count) => {
        const finishedAt = stamp(dispatchAt, 0, elapsed)
        const acknowledgments = changes
          .slice(0, count)
          .map((change, i) => acknowledgment(change.expected, dispatchAt, { sequence: i + 2 }))
        const printAt = stamp(dispatchAt, 0, offset)
        const firstPrints = readback.firstPrints.map((p) => ({ ...p, occurredAt: printAt, receivedAt: printAt }))
        const open = count === 2 ? { ...readback, firstPrints } : null
        const { decision } = Result.getOrThrow(
          completeV48Decision(
            prepared,
            {
              dispatchAt,
              assessedAt: dispatchAt,
              finishedAt,
              acknowledgments,
              open,
              jev: outage,
            },
            proposal,
          ),
        )
        const age = Date.parse(firstPrints[0]!.occurredAt) - Date.parse(readback.quotes[0]!.event_at)
        const valid =
          offset >= 0 &&
          offset <= elapsed &&
          age <= protocol.spread.maximumQuoteAgeMs &&
          Date.parse(finishedAt) - Date.parse(readback.quotes[0]!.event_at) <= protocol.spread.maximumQuoteAgeMs &&
          count === 2 &&
          finishedAt < prepared.document.deadline
        expect(decision.status === 'admitted').toBe(valid)
        expect(Object.keys(decision.targetWeights).length > 0).toBe(valid)
        expect(v48Budget(prepared, finishedAt) > 0).toBe(finishedAt < prepared.document.deadline)
      },
    ),
  )
})

test('property: v48 paired reservations never release working exposure or overfund a name, hedge or gross cap', () => {
  const prepared = prepare(v48Cut(1, 9)).entries!
  checkProperty(
    'v48-held-qqq',
    fc.property(
      fc.integer({ min: 0, max: 2000 }),
      fc.integer({ min: 0, max: 2000 }),
      fc.integer({ min: 0, max: 16000 }),
      fc.integer({ min: 0, max: 6 }),
      (working, hedge, remaining, availableSlots) => {
        const grossCapBps = working + hedge + remaining
        const exposure = [
          { symbol: 'QQQ', weightBps: hedge },
          { symbol: 'TSLA', weightBps: working },
        ]
        const account = { ...prepared.account, exposure, grossCapBps, availableSlots }
        const allocation = Result.getOrThrow(replayIntradayEntries({ ...prepared, account }, outage))
        const added = allocation.entries.reduce((sum, entry) => sum + entry.weightBps, 0)
        expect(allocation.entries.length).toBeLessThanOrEqual(availableSlots)
        expect(allocation.grossBps).toBe(working + hedge + added * 2)
        expect(allocation.grossBps).toBeLessThanOrEqual(grossCapBps)
        expect(hedge + added).toBeLessThanOrEqual(protocol.perNameBps)
        for (const { decision, weightBps, qqqWeightBps } of allocation.entries) {
          expect(qqqWeightBps).toBe(-weightBps)
          expect(weightBps + (decision.candidate.symbol === 'TSLA' ? working : 0)).toBeLessThanOrEqual(
            protocol.perNameBps,
          )
        }
      },
    ),
  )
})

test('property: v48 cut quotes enforce event_at <= ingested_at <= source.observedAt at nanosecond precision', () => {
  const cut = holdingCut(16, 100.3)
  const baseQuote = cut.quotes[0]!
  const observedAt = cut.source.observedAt
  const days = shadowHistory()
  checkProperty(
    'v48-quote-causality',
    fc.property(
      fc.integer({ min: -500, max: 500 }),
      fc.integer({ min: -500, max: 500 }),
      fc.constantFrom('', '000000', '000001'),
      (eventDeltaMs, ingestDeltaMs, nanos) => {
        const format = (ms: number) => {
          const iso = stamp(observedAt, 0, ms)
          return nanos === '' ? iso : iso.slice(0, -1) + nanos + 'Z'
        }
        const quote = { ...baseQuote, event_at: format(eventDeltaMs), ingested_at: format(ingestDeltaMs) }
        const eventAfterObserved = eventDeltaMs > 0 || (eventDeltaMs === 0 && nanos === '000001')
        const ingestAfterObserved = ingestDeltaMs > 0 || (ingestDeltaMs === 0 && nanos === '000001')
        const inverted = ingestDeltaMs < eventDeltaMs
        const valid = !inverted && !eventAfterObserved && !ingestAfterObserved
        if (valid) {
          expect(v48Quotes([quote], observedAt).get(quote.symbol)).toEqual(quote)
        } else {
          expect(() => v48Quotes([quote], observedAt)).toThrow()
        }
        if (inverted) {
          expect(() => v48Quotes([quote])).toThrow()
        }
      },
    ),
  )
  // A quote timestamped after source.observedAt must never leak into manageV48Positions even when <= preparedAt.
  const preparedAt = stamp(observedAt, 0, 5000)
  const futureQuote = {
    ...baseQuote,
    event_at: stamp(observedAt, 0, 4500),
    ingested_at: stamp(observedAt, 0, 4600),
  }
  const leaked = prepareV48Cut(Result.getOrThrow(decodeV48Cut({ ...cut, quotes: [futureQuote] })), days, [], preparedAt)
  expect(Result.isFailure(leaked)).toBe(true)

  // Quotes that are fresh at source.observedAt but stale (> 1s) by preparedAt must not enter a paid Jev batch.
  const entryCut = v48Cut(14)
  expect(prepare(entryCut, entryCut.source.observedAt).document.batch).not.toBeNull()
  expect(prepare(entryCut, stamp(entryCut.source.observedAt, 0, 5000)).document.batch).toBeNull()
})

test('v48 obstruction check requires in-session pre-open coverage within the 60-bar lookback', () => {
  const cut = v48Cut(14)
  const { TSLA: _omitted, ...withoutTsla } = cut.source.preOpen!
  const omittedTsla = prepare({ ...cut, source: { ...cut.source, preOpen: withoutTsla } })
  expect(omittedTsla.document.batch!.shortlist.map((c) => c.symbol)).not.toContain('TSLA')
  const omittedAll = prepare({ ...cut, source: { ...cut.source, preOpen: { SPY: cut.source.preOpen!['SPY']! } } })
  expect(omittedAll.document.batch).toBeNull()

  // With only 2 pre-open minutes inside the broker session, leading out-of-session nulls are outside the mask.
  const shortPreCalendar = {
    ...cut.source.calendar,
    sessionOpenAt: stamp(cut.source.calendar.regularOpenAt, -2),
  }
  const maskedPre = Object.fromEntries(
    Object.entries(cut.source.preOpen!).map(([sym, bars]) => [sym, bars.map((b, i) => (i < 3 ? null : b))]),
  )
  const shortPreCut = { ...cut, source: { ...cut.source, calendar: shortPreCalendar, preOpen: maskedPre } }
  expect(prepare(shortPreCut).document.batch!.shortlist.map((c) => c.symbol)).toContain('TSLA')

  // At decisionMinute = 59 (60 regular bars), preOpen falls completely outside the 60-bar lookback window.
  const cut59 = v48Cut(59)
  const leadMove59 = cut59.source.five['SMH']!.map((b, i) => ({
    ...b!,
    open: 100,
    close: i === 11 ? 100.32 : 100,
    high: i === 11 ? 100.37 : 100.05,
    low: 99.95,
    vwap: i === 11 ? 100.16 : 100,
  }))
  const five59 = { ...cut59.source.five, ...Object.fromEntries(leaders.map((s) => [s, leadMove59])) }
  const quotes59 = cut.quotes.map((q) => ({
    ...q,
    event_at: stamp(q.event_at as string, 45),
    ingested_at: stamp(q.ingested_at as string, 45),
  }))
  const { preOpen: _unused, ...source59NoPre } = { ...cut59.source, five: five59 }
  const prepared59 = prepare({ ...cut59, source: source59NoPre, quotes: quotes59 })
  expect(prepared59.document.batch!.shortlist.map((c) => c.symbol)).toContain('TSLA')
})

test('v48 cut invalidates stale pre-gap acknowledgments and rejects duplicate replacement slots', () => {
  const cut14 = v48Cut(14)
  const cut19 = v48Cut(19)
  const leadMove19 = cut19.source.five['SMH']!.map((b, i) => ({
    ...b!,
    open: 100,
    close: i === 3 ? 100.32 : 100,
    high: i === 3 ? 100.37 : 100.05,
    low: 99.95,
    vwap: i === 3 ? 100.16 : 100,
  }))
  const five19 = { ...cut19.source.five, ...Object.fromEntries(leaders.map((s) => [s, leadMove19])) }
  const quotes19 = cut14.quotes.map((q) => ({
    ...q,
    event_at: stamp(q.event_at as string, 5),
    ingested_at: stamp(q.ingested_at as string, 5),
  }))
  const base19 = { ...cut19, quotes: quotes19, source: { ...cut19.source, five: five19 } }

  // Dropping coverage at minute 3 without a fresh post-gap ack must not admit entries at minute 19.
  const stale = prepare({
    ...base19,
    subscriptions: base19.subscriptions.map((ack, i) => (i === 3 ? null : ack)),
  })
  expect(stale.document.status).toBe('unacknowledged')
  expect(stale.document.batch).toBeNull()

  // Re-acknowledging at or after minute 4 restores coverage for minutes 4..19.
  const reackedAt = stamp(base19.source.calendar.regularOpenAt, 4)
  const recovered = prepare({
    ...base19,
    subscriptions: base19.subscriptions.map((entry, i) =>
      i === 3
        ? null
        : i >= 4
          ? [acknowledgment(entry![0]!.bars, reackedAt, { connectionId: 'iex-conn-2', sequence: 1 })]
          : entry,
    ),
  })
  expect(recovered.document.status).toBe('ready')
  expect(recovered.document.batch!.shortlist.length).toBeGreaterThan(0)

  // Duplicate replacement slots fail closed independent of database unique constraints.
  const hold = holdingCut(16, 100.3)
  const dup = prepareV48Cut(
    Result.getOrThrow(decodeV48Cut(hold)),
    shadowHistory(),
    [
      { slot: 2, brokerOrderId: 'stop-1', clientOrderId: 'c1', stopPriceMicros: '100000000' },
      { slot: 2, brokerOrderId: 'stop-2', clientOrderId: 'c2', stopPriceMicros: '100000000' },
    ],
    hold.source.observedAt,
  )
  expect(Result.isFailure(dup)).toBe(true)

  // Direct v48Coverage / v48Acknowledged / v48StreamChanges enforce post-gap freshness, uniqueness, and canonical clocks.
  const sessionOpen = Date.parse(base19.source.calendar.sessionOpenAt)
  const regularOpen = Date.parse(base19.source.calendar.regularOpenAt)
  const directStale = v48Coverage(
    base19.subscriptions.map((ack, i) => (i === 3 ? null : ack)),
    sessionOpen,
    regularOpen,
    19,
  )
  expect(directStale.active).toBeNull()
  expect(directStale.streams.slice(3)).toEqual(Array(17).fill(null))
  expect(() => v48Coverage([[acknowledgment(initialNames, 'not-a-timestamp')]], sessionOpen, regularOpen, 0)).toThrow()
  const changes = v48StreamChanges(initialNames, [...leaders, 'AMD'], 15, [], [])
  const firstChange = changes[0]!
  const prevAck = acknowledgment(initialNames, base19.source.calendar.regularOpenAt)
  const validAck = acknowledgment(firstChange.expected, base19.source.observedAt, { sequence: 2 })
  const since = Date.parse(base19.source.observedAt)
  expect(v48Acknowledged(firstChange, validAck, since, since + 60_000, prevAck)).toBe(true)
  expect(
    v48Acknowledged(
      firstChange,
      { ...validAck, bars: [firstChange.expected[0]!, firstChange.expected[0]!, ...firstChange.expected.slice(2)] },
      since,
      since + 60_000,
      prevAck,
    ),
  ).toBe(false)
  expect(v48Acknowledged(firstChange, { ...validAck, feed: 'sip' as 'iex' }, since, since + 60_000, prevAck)).toBe(
    false,
  )
  expect(() => v48StreamChanges([...initialNames.slice(0, 9), initialNames[0]!], leaders, 15, [], [])).toThrow()
})

test('property: sparse null masks fail closed and short vs full calendars enforce exact cut bounds', () => {
  const cut = v48Cut(14)
  checkProperty(
    'v48-sparse-null-mask',
    fc.property(fc.integer({ min: 0, max: 14 }), (missingMinute) => {
      const sparseTsla = cut.source.one['TSLA']!.map((bar, i) => (i === missingMinute ? null : bar))
      const res = prepare({ ...cut, source: { ...cut.source, one: { ...cut.source.one, TSLA: sparseTsla } } })
      expect(res.document.status).toBe('ready')
      expect(res.document.batch!.shortlist.map((c) => c.symbol)).not.toContain('TSLA')
    }),
    15,
  )

  // Early-close (210m) rejects minute 210 and hard-flats at 12:55 ET (minute 204), while full (390m) stays open.
  const halfOpen = cut.source.calendar.regularOpenAt
  const fullOpen = full.regularOpenAt
  const emptyAt = (calendar: typeof full, minute: number) => {
    const observedAt = stamp(calendar.regularOpenAt, minute + 1, 2)
    return {
      ...cut,
      decisionMinute: minute,
      source: {
        ...cut.source,
        calendar,
        observedAt,
        corporateActions: corporateActionsFor(calendar.date, observedAt),
        one: {},
        five: {},
        preOpen: {},
      },
      quotes: [],
      subscriptions: Array.from({ length: minute + 1 }, () => [acknowledgment(initialNames, calendar.regularOpenAt)]),
      book: { ...cut.book, asOf: observedAt },
    }
  }
  expect(prepare(emptyAt(cut.source.calendar, 204)).document.status).toBe('hard_flat')
  expect(prepare(emptyAt(full, 204)).document.status).toBe('ready')
  expect(prepare(emptyAt(full, 384)).document.status).toBe('hard_flat')
  expect(() => v48Tape(emptyAt(cut.source.calendar, 210).source, 210)).toThrow()
  expect(v48Tape(emptyAt(full, 210).source, 210).minutes).toBe(390)
  expect(Date.parse(halfOpen) % 60_000).toBe(0)
  expect(Date.parse(fullOpen) % 60_000).toBe(0)
})

test('property: v48 split continuity preserves dimensionless signal invariance and raw execution pricing across random forward, reverse, and composed splits', () => {
  const baseDays = shadowHistory()
  const baseCut = v48Cut(5, 1)
  const refPrepared = prepare(baseCut, baseCut.source.observedAt, baseDays)
  const refCand = refPrepared.document.batch!.shortlist[0]!
  const ratios = [
    [1, 2],
    [1, 4],
    [2, 1],
    [4, 1],
    [5, 1],
    [1, 5],
    [2, 3],
    [3, 2],
  ] as const
  const scaleSource = (
    src: V48NativeSource,
    events: readonly { readonly session: IsoDate; readonly fromShares: number; readonly toShares: number }[],
  ): V48NativeSource => {
    const date = src.calendar.date
    const ratioFor = (inclusive: boolean) => {
      let price = 1
      let volume = 1
      for (const s of events) {
        if (inclusive ? s.session >= date : s.session > date) {
          price *= s.toShares / s.fromShares
          volume *= s.fromShares / s.toShares
        }
      }
      return { price, volume }
    }
    const barScale = ratioFor(false)
    const prevScale = ratioFor(true)
    const scaleSeries = (series: V48NativeSource['one'][string]) =>
      series.map((b) =>
        b === null
          ? null
          : {
              ...b,
              open: b.open * barScale.price,
              high: b.high * barScale.price,
              low: b.low * barScale.price,
              close: b.close * barScale.price,
              vwap: b.vwap * barScale.price,
              volume: b.volume * barScale.volume,
            },
      )
    return {
      ...src,
      corporateActions: corporateActionsFor(
        date,
        src.observedAt,
        events
          .filter((e) => e.session <= date)
          .map((e) => ({
            symbol: 'AMD',
            session: e.session,
            knownAt: `${e.session}T12:00:00.000Z`,
            kind: 'split' as const,
            split: { fromShares: e.fromShares, toShares: e.toShares },
          })),
      ),
      previousClose: {
        ...src.previousClose,
        AMD: src.previousClose['AMD'] == null ? null : src.previousClose['AMD']! * prevScale.price,
      },
      ...(src.preOpen?.['AMD'] === undefined
        ? {}
        : { preOpen: { ...src.preOpen, AMD: scaleSeries(src.preOpen['AMD']!) } }),
      one: { ...src.one, AMD: scaleSeries(src.one['AMD']!) },
      five: src.five['AMD'] === undefined ? src.five : { ...src.five, AMD: scaleSeries(src.five['AMD']!) },
    }
  }
  const splitDates = [priorDates[26]!, priorDates[30]!, priorDates[35]!, '2026-11-27'] as const
  checkProperty(
    'v48-split-invariance',
    fc.property(
      fc.uniqueArray(fc.constantFrom(...splitDates), { minLength: 1, maxLength: 2 }),
      fc.array(fc.constantFrom(...ratios), { minLength: 2, maxLength: 2 }),
      (dates, chosenRatios) => {
        const events = dates
          .toSorted()
          .map((session, i) => ({ session, fromShares: chosenRatios[i]![0], toShares: chosenRatios[i]![1] }))
        const days: V48ShadowDay[] = []
        for (let i = 26; i < 40; i++) {
          days.push(Result.getOrThrow(settleV48ShadowDay(scaleSource(priorSource(i), events), days)))
        }
        const cut = { ...baseCut, source: scaleSource(baseCut.source, events) }
        const prepared = prepare(cut, cut.source.observedAt, days)
        expect(prepared.document.corporateActions.status).toBe('verified')
        expect(prepared.document.batch!.requestHash).toBe(refPrepared.document.batch!.requestHash)
        const cand = prepared.document.batch!.shortlist[0]!
        expect(cand.entryPriceMicros).toBe(refCand.entryPriceMicros)
        expect(cand.stopPriceMicros).toBe(refCand.stopPriceMicros)
        expect(cand.targetPriceMicros).toBe(refCand.targetPriceMicros)
        expect(Math.abs(cand.deterministicEdgeBps - refCand.deterministicEdgeBps)).toBeLessThan(1e-10)
        expect(Math.abs(cand.nativeWeight - refCand.nativeWeight)).toBeLessThan(1e-12)
        expect(Math.abs(cand.relativeVolume - refCand.relativeVolume)).toBeLessThan(1e-12)
      },
    ),
    20,
  )
})
