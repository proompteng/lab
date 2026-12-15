import { test, expect } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { history, panel } from '@/src/strategy/deterministic-intraday-core/core-test-support'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { closeTime, dueAfter, minuteMs, preOpenMs, type Market } from './data'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { shadowHandlers, shadowKey, shadowService } from './runtime'

const replay = async (full: boolean, changeOnRetry = false) => {
  const today = panel(210)
  const openMs = Date.parse('2026-11-27T14:30:00Z')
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
    console: { error: () => {} },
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
    run: async (_name: string, step: () => unknown) => structuredClone(await step()),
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
    closes: async () => Object.fromEntries([...dates, day].map((d) => [d.session, { AMD: 100 }])),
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
    quotes: async (symbols, start, end, _signal, use) => {
      if (end <= now && end - start === 1000) {
        expect(use).toBe('indication')
        screens++
        expect(state.has('pending')).toBe(false)
        if (screens === 1) expect(symbols).toEqual(['AMD', 'QQQ'])
        return Object.fromEntries(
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
      }
      expect(state.has('pending')).toBe(true)
      expect(now).toBeGreaterThan(end)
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
  expect((await worker.status(ctx)).challenge).toBeNull()
  // An overnight build changes between calendar scheduling and the first warmup read.
  const currentMarket = { ...market, revision: 'b'.repeat(40) }
  worker = shadowHandlers(currentMarket)
  await worker.ensureScheduled(ctx)
  expect((await worker.status(ctx)).challenge).toBeNull()
  expect(sends).toHaveLength(2)
  await wake(sends.at(-1)!)
  const fixed = (await worker.status(ctx)).challenge
  expect(fixed?.plan).toMatchObject({ session: day.session, sessions: 0, blocked: null, weights: {} })
  expect(fixed?.plan.revision).toBe(currentMarket.revision)
  expect(fixed?.plan.now).toBe(openMs - preOpenMs)
  expect(fixed?.close).toBeNull()
  expect(warmReads).toBe(36)
  expect((await worker.status(ctx)).fault?.stage).toBe('warmup')
  expect(await results()).toBeNull()
  if (changeOnRetry) currentMarket.revision = 'c'.repeat(40)
  worker = shadowHandlers(currentMarket)
  await wake(sends.at(-1)!)
  expect(warmReads).toBe(40)
  expect((await worker.status(ctx)).fault).toBeNull()
  await wake(sends.at(-1)!)
  const firstSignal = sends.at(-1)!
  await wake(firstSignal)
  expect((await results())?.scores[2]?.open).toBe(1)
  worker = shadowHandlers(currentMarket)
  await worker.tick(ctx, firstSignal)
  expect(marks).toBe(1)
  expect(screens).toBe(1)
  expect((await results())?.cuts.at(-1)?.screen?.slots).toEqual([24])
  if (full) {
    // A clean, full clock with three real signal families. Restrict the market
    // object to four reads plus the delayed audit, including after a restart.
    expect(Object.keys(worker).sort()).toEqual(['ensureScheduled', 'results', 'status', 'tick'])
    await expect(worker.ensureScheduled({ ...ctx, key: 'main' } as restate.ObjectContext)).rejects.toThrow(
      'Unknown shadow feed',
    )
    const guarded = new Proxy(currentMarket, {
      get(target, key, receiver) {
        if (!['revision', 'calendar', 'closes', 'bars', 'quotes', 'audit'].includes(String(key)))
          throw new Error('Unexpected capability')
        return Reflect.get(target, key, receiver)
      },
    })
    worker = shadowHandlers(guarded)
    for (let step = 0; step < 220 && sends.at(-1)! <= closeTime(day); step++) await wake(sends.at(-1)!)
    expect(sends.at(-1)).toBe(closeTime(day) + 20 * minuteMs)
    const before = (await results())!
    expect(before.complete).toBe(true)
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
    if (changeOnRetry) {
      expect(evidence.every((v) => v.reason === 'revision')).toBe(true)
      expect(Object.values(close.marks).every((mark) => mark === null)).toBe(true)
      return
    }
    expect(evidence.every((v) => v.reason === null)).toBe(true)
    expect(close.marks['W81-01-tight']!.trades).toBe(close.marks['W81-01']!.trades - 1)
    expect(close.marks['W92-06-tight']!.trades).toBe(close.marks['W92-06']!.trades - 1)
    expect(close.marks['W9-1-tight']).toEqual(close.marks['W9-1'])
    expect(close.evidence!['W9-1-tight']!.delta).toEqual({ iexBps: 0, sipBps: 0 })
    const snapshot = structuredClone(end)
    close.evidence!['W81-01-tight']!.slots.length = 0
    expect(await results()).toEqual(snapshot)
    expect((await worker.status(ctx)).challenge).toBeNull()
    await wake(sends.at(-1)!)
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
  expect((await worker.status(ctx)).challenge).toBeNull()
  await wake(sends.at(-1)!)
  const next = (await worker.status(ctx)).challenge!
  expect(next.plan.sessions).toBe(1)
  expect(next.plan.members.every((m) => m.missing === 1)).toBe(true)
  await worker.ensureScheduled(ctx)
  expect((await worker.status(ctx)).challenge).toEqual(next)
  expect(marks).toBe(2)
  expect(screens).toBe(1)
  expect(audits).toBe(2)
  expect((await worker.status(ctx)).day?.session).toBe('2026-11-30')
}

test('one shared feed survives restart, ignores duplicate wakes and keeps the close audit out of intraday decisions', () =>
  replay(false))
test(
  'a different worker revision after the first warmup read invalidates all six marks',
  () => replay(true, true),
  20_000,
)
test('six isolated shadow decisions share the same day without access to an order client', () => replay(true), 20_000)
