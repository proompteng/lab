import { expect, test } from 'bun:test'
import fc from 'fast-check'
import { checkProperty } from '../../testing/property-test-support'
import { trailingSleeveRisk } from '../intraday-alpha/portfolio-allocator'
import { intradaySleeveRisk } from './allocator/multi-sleeve-allocator'
import { bar, history, leaders, panel } from './core-test-support'
import { intradaySession, sleeves, type Panel } from './model'
import { replayIntradayCore } from './replay'

const length = fc.constantFrom(210 as const, 390 as const)
const side = fc.constantFrom(-1, 1)

test('broker calendar pins 09:30 ET and honors DST, early closes and invalid sessions', () => {
  const regular = {
    date: '2026-06-15',
    regularOpenAt: '2026-06-15T13:30:00.000Z',
    regularCloseAt: '2026-06-15T20:00:00.000Z',
    sessionOpenAt: '2026-06-15T12:00:00.000Z',
    sessionCloseAt: '2026-06-15T21:00:00.000Z',
  }
  expect(intradaySession(regular).minutes).toBe(390)
  expect(
    intradaySession({
      ...regular,
      date: '2026-11-27',
      regularOpenAt: '2026-11-27T14:30:00.000Z',
      regularCloseAt: '2026-11-27T18:00:00.000Z',
    }).minutes,
  ).toBe(210)
  expect(() => intradaySession({ ...regular, regularCloseAt: '2026-06-15T21:00:00.000Z' })).toThrow()
  expect(() => intradaySession({ ...regular, date: '2026-06-16' })).toThrow()
})

test('all four native sleeves, next-open quantities, risk tilt and paired short hedge', () => {
  const today = panel(390)
  const { attempts } = replayIntradayCore(today, history, 389)
  expect(
    attempts.map(({ candidate: c, entryFillMinute, exitFillMinute }) => [
      c.sleeve,
      c.symbol,
      c.decisionMinute,
      entryFillMinute,
      exitFillMinute,
    ]),
  ).toEqual([
    ['W9-1', 'AMD', 1, 2, 60],
    ['W8-2', 'AMD', 5, 6, 119],
    ['W81-01', 'AMD', 14, 15, 75],
    ['W81-01', 'TSLA', 14, 15, 75],
    ['W92-06', 'LRCX', 14, 15, 60],
    ['W92-06', 'SHOP', 14, 15, 60],
    ['W92-06', 'VRTX', 14, 15, 60],
  ])
  expect(attempts[0].candidate.qqqIntentShares).toBeCloseTo(-0.06 / 99.9, 14)
  expect(attempts[1].candidate.intent).toBeCloseTo(0.15 / 101.5, 14)
  for (const sleeve of sleeves.slice(0, 2)) {
    const entries = attempts.filter((o) => o.candidate.sleeve === sleeve)
    expect(entries.reduce((s, o) => s + o.candidate.intent, 0)).toBeCloseTo(1, 14)
    for (const { candidate: c } of entries) expect(c.expectedCatchupBps).toBeGreaterThanOrEqual(15)
  }
  expect(replayIntradayCore(today, history.slice(0, 13), 120).attempts).toEqual([])
  expect(replayIntradayCore(today, history.slice(0, 39), 120).attempts).toHaveLength(2)
})

test('a missed next open cancels, holds the 5m reservation and never consumes the next available print', () => {
  const today = panel(210)
  const amd = [...today.core['AMD']!]
  amd[3] = null
  const input = { ...today, core: { ...today.core, AMD: amd } }
  const atSignal = replayIntradayCore(input, history, 14)
  const attempt = replayIntradayCore(input, history, 209).attempts.find((o) => o.candidate.slot === 0)!
  expect(attempt.candidate).toEqual(atSignal.candidates.find((c) => c.slot === 0)!)
  expect(attempt.entryFillMinute).toBeNull()
  expect(attempt.reservedThrough).toBe(75)
  expect(attempt.exitFillMinute).toBeNull()
})

test('missing exits are reissued and unfillable deadlines fail instead of reporting a fictitious flat book', () => {
  const today = panel(210)
  const amd = [...today.core['AMD']!]
  const input = { ...today, core: { ...today.core, AMD: amd } }
  amd[15] = null
  expect(replayIntradayCore(input, history, 209).attempts.find((o) => o.candidate.slot === 0)).toMatchObject({
    exitDecisionMinute: 74,
    exitFillMinute: 80,
    reservedThrough: 80,
  })
  amd.fill(null, 15)
  expect(() => replayIntradayCore(input, history, 209)).toThrow('hard flat')
  const qqq = [...today.one['QQQ']!]
  qqq[60] = null
  expect(() => replayIntradayCore({ ...today, one: { ...today.one, QQQ: qqq } }, history, 209)).toThrow('hard flat')
})

test('runner scales at the next open, and never applies this bar’s newly armed trail to its own low', () => {
  const today = panel(390)
  const amd = [...today.one['AMD']!]
  amd[6] = { ...bar(101.3, 102.5), high: 103.1, low: 101 }
  amd[7] = bar(101.4, 101.2)
  const order = replayIntradayCore({ ...today, one: { ...today.one, AMD: amd } }, history, 119).attempts.find(
    (o) => o.candidate.sleeve === 'W8-2',
  )
  expect(order).toMatchObject({ entryFillMinute: 6, scaleOutMinute: 7, exitDecisionMinute: 7, exitFillMinute: 8 })
})

test('property: perturbing any future 1m or 5m suffix cannot change a completed decision', () => {
  checkProperty(
    'intraday-core-prefix',
    fc.property(
      length,
      side,
      fc.integer({ min: 0, max: 200 }),
      fc.integer({ min: 2, max: 900 }),
      (minutes, sign, cut, price) => {
        const today = panel(minutes, sign)
        const perturb = (bars: Panel, width: number): Panel =>
          Object.fromEntries(
            Object.entries(bars).map(([symbol, series]) => [
              symbol,
              series!.map((b, i) => (i * width > cut ? bar(price) : b)),
            ]),
          )
        const future = {
          ...today,
          one: perturb(today.one, 1),
          core: perturb(today.core, 5),
          sectors: perturb(today.sectors, 5),
        }
        const prefix = replayIntradayCore(today, history, cut)
        expect(replayIntradayCore(future, [...history, today, { ...future, session: '2026-12-01' }], cut)).toEqual(
          prefix,
        )
        const later = replayIntradayCore(future, history, minutes - 1)
        expect(later.attempts.filter((o) => o.candidate.decisionMinute <= cut).map((o) => o.candidate)).toEqual(
          prefix.attempts.map((o) => o.candidate),
        )
        expect(later.streams.slice(0, cut + 1)).toEqual(prefix.streams)
      },
    ),
  )
}, 150000)

test('property: admissions keep the entire union covered at every minute and leave no positions at close', () => {
  checkProperty(
    'intraday-core-reservations',
    fc.property(length, side, fc.integer({ min: 1, max: 9 }), fc.boolean(), (minutes, sign, names, late) => {
      const today = panel(minutes, sign, names)
      const shock = late ? minutes / 5 - 5 : 2
      const move = (p: Panel) => ({
        ...p,
        ...Object.fromEntries(
          leaders.map((symbol) => [
            symbol,
            p[symbol]!.map((_, i) => bar(100, i === shock ? 100 + sign * 0.32 : 100, 250_000)),
          ]),
        ),
      })
      const { streams, attempts } = replayIntradayCore(
        { ...today, core: move(today.core), sectors: move(today.sectors) },
        history,
        minutes - 1,
      )
      expect(streams).toHaveLength(minutes)
      const admitted = attempts.filter((o) => o.admitted)
      expect(admitted.length).toBeGreaterThan(0)
      if (late) expect(admitted.some((o) => o.exitFillMinute === minutes - 5)).toBe(true)
      for (const [m, ws] of streams.entries()) {
        const symbols = new Set(ws.symbols)
        if (
          symbols.size > 10 ||
          symbols.size !== ws.symbols.length ||
          ws.channels !== 3 * symbols.size ||
          ws.feed !== 'iex'
        )
          return false
        for (const order of admitted) {
          const { candidate: c } = order
          if (m > c.decisionMinute && m <= order.reservedThrough && (!symbols.has(c.symbol) || !symbols.has('QQQ')))
            return false
        }
      }
      for (const { candidate: c, entryFillMinute, exitFillMinute } of admitted) {
        expect(entryFillMinute).toBe(c.decisionMinute + 1)
        expect(exitFillMinute).not.toBeNull()
        expect(exitFillMinute!).toBeLessThanOrEqual(c.sessionFlatMinute)
        expect(c.sessionFlatMinute).toBe(minutes === 210 ? 205 : 385)
        const direction = c.side === 'LONG' ? 1n : -1n
        expect((c.targetPriceMicros - c.entryPriceMicros) * direction).toBeGreaterThan(0n)
        expect((c.entryPriceMicros - c.stopPriceMicros) * direction).toBeGreaterThan(0n)
      }
      return true
    }),
  )
}, 150000)

test('property: allocator excludes present and future returns and retains native 14-day covariance', () => {
  checkProperty(
    'intraday-core-prior-only',
    fc.property(fc.integer({ min: 1, max: 5000 }), fc.constantFrom(14 as const, 40 as const), (magnitude, window) => {
      const prior = history.map((day, i) => ({
        session: day.session,
        returns: sleeves.map((_, j) => (Math.sin(i + j) * magnitude) / 100_000),
      }))
      const risk = intradaySleeveRisk(prior, '2026-11-27', window)
      expect(
        intradaySleeveRisk(
          [
            ...prior,
            { session: '2026-11-27', returns: [5, 5, 5, 5] },
            { session: '2026-11-30', returns: [5, 6, 7, 8] },
          ].reverse(),
          '2026-11-27',
          window,
        ),
      ).toEqual(risk)
      if (window === 14) expect(trailingSleeveRisk(prior, '2026-11-27', 4).covariance).toEqual(risk.covariance)
      expect(risk.scale).toBeGreaterThanOrEqual(0.5)
      expect(risk.scale).toBeLessThanOrEqual(1.5)
      expect(risk.weights.reduce((sum, w) => sum + w, 0)).toBeCloseTo(risk.scale, 14)
    }),
  )
})
