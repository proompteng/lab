import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { v52CandidateSymbols } from '../../src/jev/v47-equity-policy'
import { v59SessionFixture } from '../../src/jev/v59-xenon-cutover.test-support'
import { streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import { OpeningSessionSchema } from './opening-chart-study'
import { planWindows, replayP2 } from './rolling-p2'

const { calendar, sessionDate } = streamingFixtureRequest()
const open = Date.parse('2026-09-04T13:30:00Z')
const at = (m: number) => open + m * 60_000
const { xenonHistory } = v59SessionFixture(v52CandidateSymbols, 'paper', new Date(open).toISOString(), open, true)
const session = Schema.decodeUnknownSync(OpeningSessionSchema)({
  calendar,
  sessionDate,
  observedAtMs: at(2),
  xenonHistory,
  equityMicros: '92905770000',
  spreads: {},
  prior: [],
  bars: v52CandidateSymbols.flatMap((symbol) =>
    Array.from({ length: 390 }, (_, minute) => {
      const price = 100 + minute / 100
      return {
        symbol,
        minute,
        eventAt: new Date(at(minute)).toISOString(),
        ingested: at(minute + 1),
        final: true,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: 50_000,
      }
    }),
  ),
})

test('rolling windows honor the flatten boundary and use available bars only', () => {
  const plan = planWindows(session)
  expect(plan.windows.filter((w) => w.minute < 329)).toHaveLength(19)
  expect(plan.windows[18]?.minute).toBe(315)
  expect(plan.windows[0]?.signals[0]).toMatchObject({ chartBars: 46, missing: 0 })
  expect(plan.windows[9]?.signals[0]?.chartBars).toBe(120)
  const changed = planWindows({
    ...session,
    bars: session.bars.map((b) =>
      b.minute === 13 ? { ...b, ingested: at(47) } : b.minute > 45 ? { ...b, final: false } : b,
    ),
  })
  expect(changed.windows[0]?.signals[0]).toMatchObject({ chartBars: 45, missing: 1 })
  expect(changed.windows[0]?.signals[0]?.symbol).toBe(plan.windows[0]?.signals[0]?.symbol)
  expect(changed.windows[1]?.signals).toEqual([])
  expect(replayP2(changed, 'fixed', 'bars').netUsd).toBeNull()
  const early = planWindows({
    ...session,
    calendar: {
      ...session.calendar,
      providerSessions: session.calendar.providerSessions.map((day) =>
        day.date === sessionDate ? { ...day, regularCloseAt: new Date(at(210)).toISOString() } : day,
      ),
    },
  })
  expect(early.windows.at(-1)?.minute).toBe(165)
})

test('a held P2 basket blocks new windows, with no invented model replies or quote fills', () => {
  const plan = planWindows(session)
  expect(replayP2(plan, 'off', 'bars').netUsd).toBe(0)
  const fixed = replayP2(plan, 'fixed', 'bars')
  expect(fixed.trades.map((t) => t.minute)).toEqual([180, 180, 180])
  expect(fixed.trades.every((t) => t.exitMinute === 329)).toBe(true)
  const rolling = replayP2(plan, 'rolling', 'bars')
  expect(rolling.trades[0]?.entryMinute).toBe(47)
  expect(rolling.skips['held']).toBeGreaterThan(0)
  expect(rolling.netUsd).toBeGreaterThan(0)
  expect(rolling.stressNetUsd).toBeLessThan(rolling.netUsd!)
  expect(rolling.trades.every((t) => t.exitMinute < 385)).toBe(true)
  expect(replayP2(plan, 'rolling', 'quotes').trades).toEqual([])
})

test('late entries face an immediate phase close, including spread and costs', () => {
  const minute = 330
  const signals = planWindows(session).windows.find((w) => w.minute === 315)!.signals
  const symbol = signals[0]!.symbol
  const end = at(minute + 1)
  const q = [end + 900, end + 950, 103.3, 103.31, 10, 5] as const
  const plan = {
    ...planWindows(session, [[sessionDate, minute, symbol, q, q]]),
    windows: [{ minute, present: 17, signals }],
  }
  const result = replayP2(plan, 'rolling', 'quotes')
  expect(result.trades).toHaveLength(1)
  expect(result.trades[0]).toMatchObject({ minute, entryMinute: 331, exitMinute: 331, shares: 5 })
  expect(result.netUsd).toBeLessThan(-0.05)
  expect(replayP2(plan, 'before-close', 'quotes').netUsd).toBe(0)
})

test('missing stop observations make strict net unknown', () => {
  const plan = planWindows({ ...session, bars: session.bars.filter((b) => b.minute !== 200) })
  const result = replayP2(plan, 'fixed', 'bars')
  expect(result.netUsd).toBeNull()
  expect(result.observedNetUsd).toBeGreaterThan(0)
})

test('the grace window rejects adverse drift and late quotes, then permits one partial fill', () => {
  const origin = 180
  const symbol = planWindows(session).windows.find((w) => w.minute === origin)!.signals[0]!.symbol
  const book = (minute: number, ask: number, delay: number) => {
    const end = at(minute + 1)
    const q = [end + 500, end + delay, ask - 0.01, ask, 10, 3] as const
    return [sessionDate, minute, symbol, q, q] as const
  }
  const plan = planWindows(session, [book(180, 101.8, 2500), book(181, 102.1, 1000), book(182, 101.83, 1000)])
  const result = replayP2(plan, 'fixed', 'quotes')
  expect(result.skips).toMatchObject({ 'late-quote': 1, 'adverse-grace': 1 })
  expect(result.trades).toHaveLength(1)
  expect(result.trades[0]).toMatchObject({ symbol, entryMinute: 183, shares: 3 })
})
