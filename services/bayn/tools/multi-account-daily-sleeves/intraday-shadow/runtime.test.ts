import { test, expect } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'
import { history, panel } from '@/src/strategy/deterministic-intraday-core/core-test-support'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import { closeTime, dueAfter, minuteMs, preOpenMs, type Market } from './data'
import { shadowHandlers } from './runtime'

test('one shared feed survives restart, ignores duplicate wakes and keeps the close audit out of intraday decisions', async () => {
  const today = panel(210)
  const openMs = Date.parse('2026-11-27T14:30:00Z')
  const day = { session: today.session, openMs, minutes: today.minutes }
  const dates = [{ ...history[0]!, session: '2026-08-31' }, ...history]
  let now = openMs - preOpenMs - minuteMs
  const state = new Map<string, unknown>()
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
    genericSend: (call: { parameter: number; method: string }) => {
      expect(call.method).toBe('tick')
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
    closes: async () => Object.fromEntries(dates.map((d) => [d.session, { AMD: 100 }])),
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
        one: subset(today.one, a + 1, b + 1),
        five: subset(today.core, Math.floor((a + 1) / 5), Math.floor((b + 1) / 5)),
      }
    },
    quotes: async (symbols, start, end) => {
      if (end <= now && end - start === 1000) {
        screens++
        expect(state.has('pending')).toBe(false)
        expect(symbols).toEqual(['AMD', 'QQQ'])
        return Object.fromEntries(
          symbols.map((s) => [
            s,
            { at: new Date(end - 80).toISOString(), bid: 101, ask: 101.01, bidSize: 5, askSize: 10 },
          ]),
        )
      }
      expect(state.has('pending')).toBe(true)
      expect(now).toBeGreaterThan(end)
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
  const fixed = (await worker.status(ctx)).challenge
  expect(fixed?.plan).toMatchObject({ session: day.session, sessions: 0, blocked: null, weights: {} })
  expect(fixed?.plan.now).toBeLessThan(day.openMs)
  expect(fixed?.close).toBeNull()
  await wake(sends.at(-1)!)
  expect(warmReads).toBe(36)
  expect((await worker.status(ctx)).fault?.stage).toBe('warmup')
  expect(await results()).toBeNull()
  worker = shadowHandlers(market)
  await wake(sends.at(-1)!)
  expect(warmReads).toBe(40)
  expect((await worker.status(ctx)).fault).toBeNull()
  await wake(sends.at(-1)!)
  const firstSignal = sends.at(-1)!
  await wake(firstSignal)
  expect((await results())?.scores[2]?.open).toBe(1)
  worker = shadowHandlers(market)
  await worker.tick(ctx, firstSignal)
  expect(marks).toBe(1)
  expect(screens).toBe(1)
  expect((await results())?.cuts.at(-1)?.screen?.slots).toEqual([24])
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
  expect(audits).toBe(2)
  expect((await worker.status(ctx)).day?.session).toBe('2026-11-30')
})
