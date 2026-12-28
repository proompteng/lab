import { test, expect } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { history, panel } from '@/src/strategy/deterministic-intraday-core/core-test-support'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { closeTime, dueAfter, minuteMs, preOpenMs, type Market } from './data'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { ShadowQuoteError } from './quotes'
import { shadowHandlers, shadowKey, shadowService } from './runtime'

const replay = async (
  full: boolean,
  scenario:
    | 'clean'
    | 'missed'
    | 'mixed'
    | 'no-close'
    | 'unbound'
    | 'no-proof'
    | 'revision'
    | 'offline'
    | 'empty-latest' = 'clean',
  minutes: 210 | 390 = 210,
) => {
  const counts = new Map<string, number>()
  const calls: string[][] = []
  let proofs = 0
  let frozen: Awaited<ReturnType<Market['indications']>> = {}
  const closes = Object.fromEntries(openingStocks.map((symbol) => [symbol, 100]))
  const today = { ...panel(minutes), session: minutes === 390 ? '2026-11-25' : '2026-11-27' }
  const openMs = Date.parse(today.session + 'T14:30:00Z')
  const day = { session: today.session, openMs, minutes: today.minutes }
  const dates = [{ ...history[0]!, session: '2026-08-31' }, ...history]
  let now = openMs - preOpenMs - minuteMs
  const state = new Map<string, unknown>()
  const todayFive = {
    ...Object.fromEntries(catchupGroups.flatMap((g) => g.followers).map((s) => [s, today.core['AMD']!])),
    ...today.core,
  }
  const sends: number[] = []
  let warmReads = 0,
    marks = 0,
    screens = 0,
    audits = 0,
    failed = false
  const ctx = {
    key: 'iex',
    date: { now: async () => now },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    console: { error: () => {}, warn: () => {} },
    get: async (name: string) => structuredClone(state.get(name) ?? null),
    set: (name: string, value: unknown) => state.set(name, structuredClone(value)),
    clear: (name: string) => state.delete(name),
    genericSend: (call: { parameter: number; method: string; service: string; key: string }) => {
      expect(call).toMatchObject({ service: shadowService, key: shadowKey, method: 'tick' })
      sends.push(call.parameter)
    },
    sleep: async (ms: number) => {
      now += ms
    },
    run: async (_name: string, step: () => unknown, options: { maxRetryAttempts: number }) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return structuredClone(await step())
        } catch (error) {
          if (error instanceof restate.TerminalError || attempt >= options.maxRetryAttempts) throw error
        }
      }
    },
  } as unknown as restate.ObjectContext
  const subset = (p: Panel, a: number, b: number) =>
    Object.fromEntries(Object.entries(p).map(([s, v]) => [s, v!.slice(a, b)]))
  const market: Market = {
    revision: 'a'.repeat(40),
    calendar: async () => [
      ...dates.map((d, i) => ({ session: d.session, minutes: d.minutes, openMs: openMs - (41 - i) * 86400000 })),
      day,
      { session: '2026-11-30', openMs: openMs + 3 * 86400000, minutes: 390 },
    ],
    closes: async () =>
      Object.fromEntries(
        dates.map((d, i) => [
          d.session,
          scenario === 'no-close' && i === dates.length - 1 ? { ...closes, AMD: 0 } : closes,
        ]),
      ),
    bars: async (d, a, b) => {
      if (d.session !== today.session) {
        if (warmReads === 36 && !failed) {
          failed = true
          throw new restate.TerminalError('request failed')
        }
        const past = dates.find((s) => s.session === d.session)!
        warmReads++
        return { one: { ...past.one, QQQ: past.one['AMD']! }, five: past.core }
      }
      return {
        one: subset(
          { ...Object.fromEntries(openingStocks.map((s) => [s, today.one['QQQ']!])), ...today.one },
          a + 1,
          b + 1,
        ),
        five: subset(todayFive, Math.floor((a + 1) / 5), Math.floor((b + 1) / 5)),
      }
    },
    indications: async (symbols) => {
      const end = now
      screens++
      calls.push([...symbols])
      expect(state.has('pending')).toBe(false)
      if (screens === 1) expect(symbols).toEqual(['AMD', 'QQQ'])
      if (scenario === 'empty-latest') return {}
      frozen = Object.fromEntries(
        symbols.map((s) => [
          s,
          {
            at: new Date(end - 80).toISOString(),
            bid: 101,
            ask: s === 'TSLA' || s === 'SHOP' ? 101.5 : 101.01,
            bidSize: 5,
            askSize: 10,
          },
        ]),
      )
      return frozen
    },
    quotes: async (symbols, start, end, _signal, use) => {
      expect(state.has('pending')).toBe(true)
      expect(now).toBeGreaterThan(end)
      if (use !== 'forward') {
        proofs++
        expect(end - start).toBe(1000)
        for (const s of symbols) expect(use[s]).toBe(frozen[s]!.at)
        if (scenario === 'offline') throw new Error('archive unavailable')
        if (scenario === 'no-proof') return { ...frozen, QQQ: null }
        if (scenario === 'revision') return { ...frozen, AMD: { ...frozen['AMD']!, ask: 104 } }
        return frozen
      }
      expect(use).toBe('forward')
      marks++
      return Object.fromEntries(
        symbols.map((s) => [
          s,
          { at: new Date(start + 10).toISOString(), bid: 101, ask: 101.1, bidSize: 1, askSize: 2 },
        ]),
      )
    },
    audit: async (symbols, start) => {
      expect(now).toBeGreaterThanOrEqual(closeTime(day) + 20 * minuteMs)
      audits++
      if (scenario === 'mixed') {
        expect(symbols.length).toBe(1)
        const symbol = symbols[0]!,
          id = symbol + ':' + start
        const count = (counts.get(id) ?? 0) + 1
        counts.set(id, count)
        const status = symbol === 'VRTX' ? 400 : symbol === 'AMD' ? 429 : symbol === 'QQQ' ? 408 : 0
        if (status !== 0 && count === 1) throw new ShadowQuoteError({ reason: 'status', status, message: 'injected' })
      }
      return Object.fromEntries(
        symbols.map((s) => [
          s,
          { at: new Date(start + 15).toISOString(), bid: 101, ask: 101.01, bidSize: 4, askSize: 1 },
        ]),
      )
    },
  }
  let worker = shadowHandlers(market)
  const wake = async (at: number) => {
    const scheduled = sends.at(-1)!
    now = at
    await worker.tick(ctx, scheduled)
  }
  const results = () => worker.results(ctx, { session: day.session })
  await worker.ensureScheduled(ctx)
  await worker.ensureScheduled(ctx)
  expect(sends).toHaveLength(1)
  await wake(now)
  expect(sends.at(-1)).toBe(openMs - preOpenMs)
  const original = (await worker.status(ctx)).challenge!
  market.revision = 'b'.repeat(40)
  await worker.ensureScheduled(ctx)
  const fixed = (await worker.status(ctx)).challenge
  expect(fixed?.plan).toEqual({ ...original.plan, revision: market.revision })
  expect([...state.keys()].filter((k) => k.includes(':superseded:'))).toHaveLength(1)
  now = day.openMs - preOpenMs
  await shadowHandlers({ ...market, revision: 'c'.repeat(40) }).ensureScheduled(ctx)
  expect((await worker.status(ctx)).challenge).toEqual(fixed)
  expect(fixed?.plan).toMatchObject({ session: day.session, sessions: 0, blocked: null, weights: {} })
  expect(fixed?.plan.now).toBeLessThan(day.openMs)
  expect(fixed?.close).toBeNull()
  await worker.tick(ctx, sends.at(-1)! - 1)
  expect(warmReads).toBe(0)
  await wake(sends.at(-1)! - 1)
  expect(warmReads).toBe(36)
  expect((await worker.status(ctx)).fault?.stage).toBe('warmup')
  expect(await results()).toBeNull()
  if (scenario === 'missed') {
    await wake(closeTime(day) + 20 * minuteMs)
    const missed = (await worker.status(ctx)).lastMissedWarmup
    expect(missed?.plan.session).toBe(day.session)
    expect(missed?.close?.evidence).toBeNull()
    expect(Object.values(missed!.close!.marks)).toEqual(Array(6).fill(null))
    expect((await worker.status(ctx)).challenge?.plan.sessions).toBe(1)
    expect(await results()).toBeNull()
    return
  }
  worker = shadowHandlers(market)
  await wake(sends.at(-1)!)
  expect(warmReads).toBe(40)
  expect((await worker.status(ctx)).fault).toBeNull()
  if (scenario === 'unbound') {
    const before = await results()
    state.set('warm', { ...(state.get('warm') as object), key: 'another-protocol' })
    await wake(sends.at(-1)!)
    expect((await worker.status(ctx)).fault?.stage).toBe('history')
    expect(sends.at(-1)).toBe(closeTime(day))
    expect(await results()).toEqual(before)
    expect(warmReads).toBe(40)
    await wake(closeTime(day) + 20 * minuteMs)
    expect((await worker.status(ctx)).fault).toBeNull()
    expect((await worker.status(ctx)).day?.session).toBe('2026-11-30')
    expect(marks + screens + audits).toBe(0)
    return
  }
  await wake(sends.at(-1)!)
  const firstSignal = sends.at(-1)!
  await wake(firstSignal)
  if (scenario === 'no-close') {
    const first = await results()
    expect(first?.cuts.at(-1)?.gaps['W9-1']).toContain('AMD')
    expect(first?.scores[2]?.open).toBe(0)
    expect(calls).toEqual([])
    expect(marks).toBe(0)
    return
  }
  expect((await results())?.scores[2]?.open).toBe(1)
  worker = shadowHandlers(market)
  await worker.tick(ctx, firstSignal)
  expect(marks).toBe(1)
  expect(screens).toBe(1)
  const closed = await results()
  if (scenario === 'empty-latest' || scenario === 'revision' || scenario === 'offline' || scenario === 'no-proof') {
    expect(proofs).toBe(scenario === 'empty-latest' ? 0 : 1)
    expect(closed?.tickets).toHaveLength(1)
    expect(closed?.admissionReview?.[0]).toMatchObject({ action: null, reason: 'indication' })
    expect(closed?.scores[2]?.open).toBe(1)
    return
  }
  expect(proofs).toBe(1)
  expect(closed?.cuts.at(-1)?.screen?.slots).toEqual([24])
  if (full) {
    // A clean, full clock with three real signal families. Restrict the market
    // object to read-only feeds and the delayed audit, including after a restart.
    expect(Object.keys(worker).sort()).toEqual(['ensureScheduled', 'results', 'status', 'tick'])
    await expect(worker.ensureScheduled({ ...ctx, key: 'main' } as restate.ObjectContext)).rejects.toThrow(
      'Unknown shadow feed',
    )
    const guarded = new Proxy(market, {
      get(target, key, receiver) {
        if (!['revision', 'calendar', 'closes', 'bars', 'quotes', 'indications', 'audit'].includes(String(key)))
          throw new Error('Unexpected capability')
        return Reflect.get(target, key, receiver)
      },
    })
    worker = shadowHandlers(guarded)
    for (let step = 0; step < 220 && sends.at(-1)! <= closeTime(day); step++) await wake(sends.at(-1)!)
    expect(sends.at(-1)).toBe(closeTime(day) + 20 * minuteMs)
    const before = (await results())!
    expect(before.complete).toBe(true)
    if (minutes === 390) expect(before.cuts).toHaveLength(177)
    expect(before.admissionReview?.length).toBeGreaterThan(0)
    expect(before.admissionReview?.every((r) => r.reason === 'pending' && r.comparison === null)).toBe(true)
    expect(before.challenge?.close).toBeNull()
    expect(before.scores.every((s) => s.closed > 0)).toBe(true)
    expect(audits).toBe(0)
    await wake(sends.at(-1)!)
    const end = (await results())!
    const close = end.challenge!.close!
    expect(end.tickets).toEqual(before.tickets)
    expect(end.challenge!.plan).toEqual(fixed!.plan)
    expect(Object.keys(close.marks)).toHaveLength(6)
    const evidence = Object.values(close.evidence!)
    expect(new Set(evidence.map((v) => v.inputHash)).size).toBe(1)
    expect(new Set(evidence.map((v) => v.decisionHash)).size).toBe(6)
    if (scenario === 'mixed') {
      expect(close.evidence!['W92-06']?.reason).toBe('audit')
      expect(close.evidence!['W81-01']?.reason).toBeNull()
      expect(close.evidence!['W9-1']?.reason).toBeNull()
      expect(end.comparison?.missing.every((m) => m.symbol === 'VRTX' && m.reason === 'quote_failure')).toBe(true)
      expect(end.comparison!.missing.length).toBeGreaterThan(0)
      for (const [id, count] of counts) expect(count).toBe(/^(AMD|QQQ):/.test(id) ? 2 : 1)
      return
    }
    expect(evidence.every((v) => v.reason === null)).toBe(true)
    expect(close.marks['W81-01-tight']!.trades).toBe(close.marks['W81-01']!.trades - 1)
    expect(close.marks['W92-06-tight']!.trades).toBe(close.marks['W92-06']!.trades - 1)
    expect(close.marks['W9-1-tight']).toEqual(close.marks['W9-1'])
    expect(close.evidence!['W9-1-tight']!.delta).toEqual({ iexBps: 0, sipBps: 0 })
    const pairs = end.admissionReview!
    expect(pairs.map((r) => r.decisionHash)).toEqual(before.admissionReview!.map((r) => r.decisionHash))
    expect(pairs.filter((r) => r.action === 'skip')).toHaveLength(2)
    expect(pairs.every((r) => r.reason === null && r.comparison !== null)).toBe(true)
    expect(new Set(pairs.map((r) => r.challenger)).size).toBe(3)
    const snapshot = structuredClone(end)
    close.evidence!['W81-01-tight']!.slots.length = 0
    expect(await results()).toEqual(snapshot)
    expect((await worker.status(ctx)).challenge?.plan.sessions).toBe(1)
    return
  }
  await wake(dueAfter(day, 58))
  const live = await results()
  expect(live?.scores[2]?.closed).toBe(1)
  expect(live?.missedCuts).toBe(57)
  expect(live?.expectedBars).toBeGreaterThan(0)
  expect(live?.emptyCuts).toBe(0)
  expect(live?.comparison).toBeNull()
  expect(live?.challenge).toEqual(fixed)
  expect(warmReads).toBe(40)
  await wake(closeTime(day))
  expect(audits).toBe(0)
  await wake(sends.at(-1)!)
  const saved = await results()
  expect(saved?.complete).toBe(false)
  expect(saved?.tickets).toEqual(live?.tickets)
  expect(saved?.comparison).toMatchObject({ eligible: 1, matched: 1 })
  expect(saved?.challenge?.plan).toEqual(fixed!.plan)
  expect(saved?.challenge?.close?.marks['W9-1']).toBeNull()
  const next = (await worker.status(ctx)).challenge!
  expect(next.plan.sessions).toBe(1)
  expect(next.plan.members.every((m) => m.missing === 1)).toBe(true)
  await worker.ensureScheduled(ctx)
  expect((await worker.status(ctx)).challenge).toEqual(next)
  expect(marks).toBe(2)
  expect(screens).toBe(1)
  expect(audits).toBe(4)
  expect((await worker.status(ctx)).day?.session).toBe('2026-11-30')
}

test('one shared feed survives restart, ignores duplicate wakes and keeps the close audit out of intraday decisions', () =>
  replay(false))
test('an incompatible frozen history parks until close and the next day starts clean', () => replay(false, 'unbound'))
test('a warmup failure stays attributable after the next session is scheduled', () => replay(false, 'missed'))
test('a missing prior close blocks the affected entry before requesting indications', () => replay(false, 'no-close'))
test('429 and 408 are retried while a bad symbol cannot discard another audit', () => replay(true, 'mixed'), 20_000)
test.each([210, 390] as const)(
  'six isolated shadow decisions share a %i minute session without access to an order client',
  (minutes) => replay(true, 'clean', minutes),
  20_000,
)

test.each(['empty-latest', 'revision', 'offline', 'no-proof'] as const)(
  'shadow screen %s cannot alter the control or create an admission',
  (s) => replay(false, s),
)

test('session rollover clears stale pending cut and strictly advances alarm keys', async () => {
  const today = { ...panel(210), session: '2026-11-27' }
  const openMs = Date.parse(today.session + 'T14:30:00Z')
  const day = { session: today.session, openMs, minutes: today.minutes }
  const nextDay = { session: '2026-11-30', openMs: openMs + 3 * 86_400_000, minutes: 390 as const }
  const dates = [{ ...history[0]!, session: '2026-08-31' }, ...history]
  const state = new Map<string, unknown>([
    ['window', { day, previous: dates }],
    ['next', closeTime(day) + 20 * minuteMs],
    ['warm', { key: 'another-protocol', hash: 'h'.repeat(64), previousClose: {} }],
    [
      'pending',
      {
        through: 10,
        at: openMs + 11 * minuteMs,
        entries: [],
        exits: [],
        screen: null,
        gaps: {},
        bars: { expected: 0, missing: 0, empty: false },
        skipped: 0,
        revision: 'a'.repeat(40),
        inputHash: 'x'.repeat(64),
        late: false,
      },
    ],
  ])
  const sends: { readonly parameter: number; readonly idempotencyKey?: string }[] = []
  let now = closeTime(day) + 20 * minuteMs
  const ctx = {
    key: shadowKey,
    date: { now: async () => now },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    console: { error: () => {}, warn: () => {} },
    get: async (name: string) => structuredClone(state.get(name) ?? null),
    set: (name: string, value: unknown) => state.set(name, structuredClone(value)),
    clear: (name: string) => state.delete(name),
    genericSend: (call: { readonly parameter: number; readonly idempotencyKey?: string }) => {
      sends.push(call)
    },
    sleep: async (ms: number) => {
      now += ms
    },
    run: async (_name: string, step: () => unknown) => structuredClone(await step()),
  } as unknown as restate.ObjectContext
  const market: Market = {
    revision: 'a'.repeat(40),
    calendar: async () => [
      ...dates.map((d, i) => ({ session: d.session, minutes: d.minutes, openMs: openMs - (41 - i) * 86_400_000 })),
      day,
      nextDay,
    ],
    closes: async () => ({}),
    bars: async () => ({ one: {}, five: {} }),
    indications: async () => ({}),
    quotes: async () => ({}),
    audit: async () => ({}),
  }
  const worker = shadowHandlers(market)
  await worker.tick(ctx, closeTime(day) + 20 * minuteMs)
  expect(state.has('pending')).toBe(false)
  expect((await worker.status(ctx)).day?.session).toBe('2026-11-30')
  expect(sends.at(-1)?.parameter).toBe(nextDay.openMs - preOpenMs)

  // When due <= current next, arm() strictly increments next to avoid idempotencyKey collision.
  const currentNext = state.get('next') as number
  now = currentNext - 5_000
  state.set('next', currentNext)
  await worker.tick(ctx, currentNext)
  expect(sends.at(-1)!.parameter).toBeGreaterThan(currentNext)
  expect(sends.at(-1)!.idempotencyKey).toBe('shadow-' + sends.at(-1)!.parameter)
})

test('draining a pending cut across closeTime arms post-close audit without emitting a post-close cut', async () => {
  const today = { ...panel(210), session: '2026-11-27' }
  const openMs = Date.parse(today.session + 'T14:30:00Z')
  const day = { session: today.session, openMs, minutes: today.minutes }
  const hash = 'f'.repeat(64)
  const key = 'challenge:' + (await import('./challenge')).challenge.protocol + ':' + day.session + ':result'
  const state = new Map<string, unknown>([
    ['window', { day, previous: history }],
    ['warm', { key, hash, previousClose: {} }],
    [
      key,
      {
        session: day.session,
        minutes: day.minutes,
        openMs: day.openMs,
        historyHash: hash,
        cuts: [],
        tickets: [],
      },
    ],
    [
      'pending',
      {
        through: day.minutes - 2,
        at: closeTime(day) - 5_000,
        entries: [
          {
            slot: 1,
            sleeve: 'W9-1',
            symbol: 'AMD',
            minute: day.minutes - 2,
            exitBy: day.minutes - 1,
            units: 'shares',
            intent: 1,
            qqqShares: 0,
            admitted: true,
          },
        ],
        exits: [],
        screen: null,
        gaps: {},
        bars: { expected: 0, missing: 0, empty: false },
        skipped: 0,
        revision: 'a'.repeat(40),
        inputHash: 'x'.repeat(64),
        late: false,
      },
    ],
  ])
  const scheduled = closeTime(day) - 3_000
  state.set('next', scheduled)
  let now = scheduled
  let barCalls = 0
  const sends: number[] = []
  const ctx = {
    key: shadowKey,
    date: { now: async () => now },
    request: () => ({ attemptCompletedSignal: new AbortController().signal }),
    console: { error: () => {}, warn: () => {} },
    get: async (name: string) => structuredClone(state.get(name) ?? null),
    set: (name: string, value: unknown) => state.set(name, structuredClone(value)),
    clear: (name: string) => state.delete(name),
    genericSend: (call: { readonly parameter: number }) => sends.push(call.parameter),
    sleep: async (ms: number) => {
      now += ms
    },
    run: async (_name: string, step: () => unknown) => structuredClone(await step()),
  } as unknown as restate.ObjectContext
  const market: Market = {
    revision: 'a'.repeat(40),
    calendar: async () => [],
    closes: async () => ({}),
    bars: async () => {
      barCalls++
      return { one: {}, five: {} }
    },
    indications: async () => ({}),
    quotes: async () => {
      now = closeTime(day) + 1_000
      return {}
    },
    audit: async () => ({}),
  }
  const worker = shadowHandlers(market)
  await worker.tick(ctx, scheduled)
  expect(barCalls).toBe(0)
  expect(sends.at(-1)).toBe(closeTime(day) + 20 * minuteMs)
})
