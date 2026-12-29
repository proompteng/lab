import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { v52CandidateSymbols } from '../../src/jev/v47-equity-policy'
import { v59SessionFixture } from '../../src/jev/v59-xenon-cutover.test-support'
import { IsoDateSchema } from '../../src/schemas'
import { streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import { OpeningSessionSchema } from './opening-chart-study'
import {
  createRollingXenonStudy,
  estimateRollingXenonEdge,
  evaluateRollingXenonStudyCost,
  planWindows,
  replayRollingXenon,
} from './rolling-xenon'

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
  expect(replayRollingXenon(changed, 'fixed', 'bars').netUsd).toBeNull()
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

test('a held Rolling Xenon basket blocks new windows, with no invented model replies or quote fills', () => {
  const plan = planWindows(session)
  expect(replayRollingXenon(plan, 'off', 'bars').netUsd).toBe(0)
  const fixed = replayRollingXenon(plan, 'fixed', 'bars')
  expect(fixed.trades.map((t) => t.minute)).toEqual([180, 180, 180])
  expect(fixed.trades.every((t) => t.exitMinute === 329)).toBe(true)
  const rolling = replayRollingXenon(plan, 'rolling', 'bars')
  expect(rolling.trades[0]?.entryMinute).toBe(47)
  expect(rolling.skips['held']).toBeGreaterThan(0)
  expect(rolling.netUsd).toBeGreaterThan(0)
  expect(rolling.stressNetUsd).toBeLessThan(rolling.netUsd!)
  expect(rolling.trades.every((t) => t.exitMinute < 385)).toBe(true)
  expect(replayRollingXenon(plan, 'rolling', 'quotes')).toMatchObject({
    trades: [],
    netUsd: null,
    stressNetUsd: null,
    observedNetUsd: 0,
  })
  const missingOpen = planWindows({ ...session, bars: session.bars.filter((b) => b.minute !== 182) })
  expect(replayRollingXenon(missingOpen, 'fixed', 'bars')).toMatchObject({
    netUsd: null,
    stressNetUsd: null,
    observedNetUsd: 0,
  })
})

test('signal coverage requires timely final bars at both ends of the return', () => {
  const absent = planWindows({ ...session, bars: session.bars.filter((b) => b.minute !== 150) })
  expect(replayRollingXenon(absent, 'fixed', 'bars')).toMatchObject({
    netUsd: null,
    stressNetUsd: null,
    observedNetUsd: 0,
    skips: { 'missing-lookback': 1 },
  })
  for (const minute of [150, 180]) {
    const partial = planWindows({
      ...session,
      bars: session.bars.map((b) => (b.minute === minute && b.symbol === 'AAPL' ? { ...b, ingested: at(182) } : b)),
    })
    const result = replayRollingXenon(partial, 'fixed', 'bars')
    expect(result.netUsd).toBeNull()
    expect(result.observedNetUsd).toBeGreaterThan(0)
  }
})

test('first basket waits for a fill, morning and afternoon split at noon ET', () => {
  const plan = planWindows(session)
  const first = replayRollingXenon(plan, 'first', 'bars')
  expect(first.trades.map((t) => t.minute)).toEqual([45, 45, 45])
  const late = {
    ...plan,
    windows: plan.windows.filter((w) => w.minute >= 135),
  }
  expect(replayRollingXenon(late, 'morning', 'bars').trades.map((t) => t.minute)).toEqual([135, 135, 135])
  expect(replayRollingXenon(late, 'afternoon', 'bars').trades.map((t) => t.minute)).toEqual([
    150, 150, 150, 300, 300, 300,
  ])
  const missing = planWindows({
    ...session,
    bars: session.bars.filter((b) => b.minute !== 47),
  })
  const later = replayRollingXenon(missing, 'first', 'bars')
  expect(later.trades.map((t) => t.minute)).toEqual([60, 60, 60])
  expect(later.netUsd).toBeNull()
})

test('volatility filter keeps only legs clearing one tenth of their prior range', () => {
  const plan = planWindows(session)
  const window = plan.windows[0]!
  const signals = window.signals.map((signal, i) => ({
    ...signal,
    rqBps: -20,
    atr10Bps: [201, 200, 250][i]!,
  }))
  const result = replayRollingXenon({ ...plan, windows: [{ ...window, signals }] }, 'strong', 'bars')
  expect(result.trades.map((t) => t.symbol)).toEqual([signals[1]!.symbol])
  expect(result.skips['weak-signal']).toBe(2)
})

test('cost study forecasts only from earlier complete active sessions and rejects unordered dates', () => {
  const run = createRollingXenonStudy('bars')
  const plan = planWindows(session)
  const date = (day: number) => Schema.decodeUnknownSync(IsoDateSchema)('2026-10-' + String(day).padStart(2, '0'))
  const first = run({ ...plan, sessionDate: date(1), windows: [] })
  expect(first).toMatchObject({
    cost: { sampleSize: 0, status: 'INSUFFICIENT_EVIDENCE' },
    runs: { cost: null },
    jevFiltered: null,
  })
  run({
    ...plan,
    sessionDate: date(2),
    windows: plan.windows.map((w) => ({ ...w, present: 16 })),
  })
  for (let day = 3; day <= 22; day++) {
    const study = run({ ...plan, sessionDate: date(day) })
    expect(study.cost.sampleSize).toBe(day - 3)
    expect(study.runs.cost).toBeNull()
  }
  const priced = run({ ...plan, sessionDate: date(23) })
  expect(priced.cost).toMatchObject({ sampleSize: 20, status: 'ADMIT' })
  expect(priced.runs.cost?.netUsd).toEqual(priced.runs.rolling.netUsd)
  expect(() => run({ ...plan, sessionDate: date(22) })).toThrow()
})

test('the cost hurdle can reject trading even with a positive gross return', () => {
  const run = createRollingXenonStudy('bars')
  const plan = planWindows({
    ...session,
    bars: session.bars.map((b) => (b.minute < 48 ? b : { ...b, open: 100.5, high: 100.5, low: 100.5, close: 100.5 })),
  })
  const simulate = (day: number) =>
    run({
      ...plan,
      windows: plan.windows.slice(0, 1),
      sessionDate: Schema.decodeUnknownSync(IsoDateSchema)('2026-10-' + String(day).padStart(2, '0')),
    })
  for (let day = 1; day <= 20; day++) simulate(day)
  const study = simulate(21)
  expect(study.runs.rolling.gross).toBeGreaterThan(0)
  expect(study.runs.rolling.netUsd).toBeLessThan(0)
  expect(study.cost.status).toBe('REJECT')
  expect(study.runs.cost).toMatchObject({ trades: [], turnover: 0, netUsd: 0 })
})

test('grace requires every filled leg to remain open even if another leg is held', () => {
  const basket = planWindows(session).windows.find((w) => w.minute === 180)!.signals
  const quotes = basket.map(({ symbol }, index) => {
    const minute = 180 + index
    const end = at(minute + 1)
    return [
      sessionDate,
      minute,
      symbol,
      [end + 900, end + 950, 101.8, 101.81, 10, 10],
      [end + 2300, end + 2400, 101.8, 101.81, 10, 10],
    ] as const
  })
  expect(replayRollingXenon(planWindows(session, quotes), 'fixed', 'quotes').trades).toHaveLength(3)
  const stopped = planWindows(
    {
      ...session,
      bars: session.bars.map((b) => (b.minute === 182 && b.symbol === basket[0]!.symbol ? { ...b, low: 100 } : b)),
    },
    quotes,
  )
  const result = replayRollingXenon(stopped, 'fixed', 'quotes')
  expect(result.trades.map((t) => [t.entryMinute, t.exitMinute])).toEqual([
    [181, 182],
    [182, 329],
  ])
  expect(result.skips['grace-leg-exited']).toBe(1)
})

test('late entries face an immediate phase close, including spread and costs', () => {
  const minute = 330
  const signals = planWindows(session).windows.find((w) => w.minute === 315)!.signals
  const symbol = signals[0]!.symbol
  const end = at(minute + 1)
  const q = [end + 900, end + 950, 103.3, 103.31, 10, 5] as const
  const plan = {
    ...planWindows(session, [[sessionDate, minute, symbol, q, [end + 2100, end + 2200, 103.3, 103.31, 10, 5]]]),
    windows: [
      {
        minute,
        present: 17,
        lookbackPresent: 17,
        signals,
        benchmarkAtr10Bps: signals[0]?.atr10Bps ?? null,
        benchmarkRqBps: signals[0]?.rqBps ?? null,
      },
    ],
  }
  const result = replayRollingXenon(plan, 'rolling', 'quotes')
  expect(result.trades).toHaveLength(1)
  expect(result.trades[0]).toMatchObject({ minute, entryMinute: 331, exitMinute: 331, shares: 5 })
  expect(result.netUsd).toBeLessThan(-0.05)
})

test('missing stop observations make strict net unknown', () => {
  const plan = planWindows({ ...session, bars: session.bars.filter((b) => b.minute !== 200) })
  const result = replayRollingXenon(plan, 'fixed', 'bars')
  expect(result.netUsd).toBeNull()
  expect(result.observedNetUsd).toBeGreaterThan(0)
})

test('the grace window rejects adverse drift and late quotes, then permits one partial fill', () => {
  const origin = 180
  const symbol = planWindows(session).windows.find((w) => w.minute === origin)!.signals[0]!.symbol
  const book = (minute: number, ask: number, delay: number) => {
    const end = at(minute + 1)
    const q = [end + 500, end + delay, ask - 0.01, ask, 10, 3] as const
    return [sessionDate, minute, symbol, q, [end + 2300, end + 2400, ask - 0.01, ask, 10, 3]] as const
  }
  const plan = planWindows(session, [book(180, 101.8, 2500), book(181, 102.1, 1000), book(182, 101.83, 1000)])
  const result = replayRollingXenon(plan, 'fixed', 'quotes')
  expect(result.skips).toMatchObject({ 'late-quote': 1, 'adverse-grace': 1 })
  expect(result.trades).toHaveLength(1)
  expect(result.trades[0]).toMatchObject({ symbol, entryMinute: 183, shares: 3 })
  expect(result.netUsd).toBeNull()
  expect(result.observedNetUsd).not.toBeNull()
})

test('execution quotes must follow both the decision and the anchor snapshot', () => {
  const end = at(181)
  const symbol = planWindows(session).windows.find((w) => w.minute === 180)!.signals[0]!.symbol
  const quote = (event: number, arrival: number) => [end + event, end + arrival, 101.8, 101.81, 10, 5] as const
  for (const when of [900, 1700, 2000]) {
    const plan = planWindows(session, [[sessionDate, 180, symbol, quote(800, 1800), quote(when, 2500)]])
    expect(replayRollingXenon(plan, 'fixed', 'quotes')).toMatchObject({ trades: [], netUsd: null, observedNetUsd: 0 })
  }
})

test('quote fallback requires valid anchor and submitted limit before considering the fill', () => {
  const end = at(181)
  const symbol = planWindows(session).windows.find((w) => w.minute === 180)!.signals[0]!.symbol
  const simulate = (ask: number, execution: number) => {
    const plan = planWindows(session, [
      [
        sessionDate,
        180,
        symbol,
        [end + 500, end + 800, ask - 0.01, ask, 1000, 1000],
        [end + 2300, end + 2400, execution - 0.01, execution, 1000, 1000],
      ],
    ])
    return replayRollingXenon(plan, 'fixed', 'quotes')
  }
  expect(simulate(100.4, 100.45).skips['invalid-bracket']).toBe(1)
  expect(simulate(117.1, 117.1).skips['invalid-bracket']).toBe(1)
  expect(simulate(101.8, 101.901).skips['missed-limit']).toBe(1)
  expect(simulate(101.8, 101.8).trades[0]).toMatchObject({ limit: 101.9, price: 101.8, requested: 353 })
})

test('short limits round up to a tick and the safety buy covers a falling position', () => {
  const end = at(181)
  const falling = {
    ...session,
    bars: session.bars.map((b) => {
      const price = 200 - b.open
      return { ...b, open: price, high: price, low: b.minute === 183 ? 80 : price, close: price }
    }),
  }
  const symbol = planWindows(falling).windows.find((w) => w.minute === 180)!.signals[0]!.symbol
  const run = (bid: number) =>
    replayRollingXenon(
      planWindows(falling, [
        [
          sessionDate,
          180,
          symbol,
          [end + 500, end + 800, 98.2, 98.21, 1000, 1000],
          [end + 2300, end + 2400, bid, bid + 0.01, 1000, 1000],
        ],
      ]),
      'fixed',
      'quotes',
    )
  expect(run(98.105).skips['missed-limit']).toBe(1)
  expect(run(98.2).trades[0]).toMatchObject({
    side: 'SHORT',
    limit: 98.11,
    exitMinute: 183,
    exit: 83.39,
    stopped: false,
  })
})

test('the funded profit limit exits before a reversal, and simultaneous stop and target are unresolved', () => {
  const run = (low: number) =>
    replayRollingXenon(
      planWindows({
        ...session,
        bars: session.bars.map((b) =>
          b.minute === 183 ? { ...b, high: 119, low } : b.minute === 184 ? { ...b, low: 95 } : b,
        ),
      }),
      'fixed',
      'bars',
    )
  const winner = run(101)
  expect(winner.trades[0]).toMatchObject({ exitMinute: 183, exit: 117.19, stopped: false })
  expect(run(95)).toMatchObject({ netUsd: null, observedNetUsd: null, skips: { unpriced: 1 } })
})

test('one fill per window retains later windows and uses the first funded fill without resizing', () => {
  const plan = planWindows(session)
  const { runs } = createRollingXenonStudy('bars')(plan)
  expect(runs.onePerWindow.trades.map((t) => t.minute)).toEqual([45, 195])
  expect(runs.onePerWindow.trades[0]).toEqual(runs.rolling.trades[0])
  expect(runs.onePerWindow.turnover).toBeLessThan(runs.rolling.turnover)
  const first = plan.windows[0]!
  const unfunded = { ...first, signals: first.signals.map((s, i) => (i === 0 ? { ...s, notionalUsd: 0 } : s)) }
  const result = replayRollingXenon({ ...plan, windows: [unfunded] }, 'one-per-window', 'bars')
  expect(result.trades.map((t) => t.symbol)).toEqual([first.signals[1]!.symbol])
  expect(result.skips['funding']).toBe(1)
})

test('the first partial fill closes the entire grace window, without charging for unneeded quotes', () => {
  const plan = planWindows(session)
  const window = plan.windows[0]!
  const symbol = window.signals[0]!.symbol
  const end = at(window.minute + 1)
  const priced = planWindows(session, [
    [
      sessionDate,
      window.minute,
      symbol,
      [end + 900, end + 950, 100.45, 100.46, 100, 100],
      [end + 2300, end + 2400, 100.45, 100.46, 1, 1],
    ],
  ])
  const isolated = { ...priced, windows: [window] }
  const candidate = replayRollingXenon(isolated, 'one-per-window', 'quotes')
  expect(candidate.trades.map((t) => t.shares)).toEqual([1])
  expect(candidate.netUsd).not.toBeNull()
  expect(replayRollingXenon(isolated, 'rolling', 'quotes').netUsd).toBeNull()
  expect(replayRollingXenon({ ...isolated, book: new Map() }, 'one-per-window', 'quotes').netUsd).toBeNull()
})

test('an execution quote cannot choose a substitute at the same timestamp', () => {
  const plan = planWindows(session)
  const window = plan.windows[0]!
  const end = at(window.minute + 1)
  const simulate = (ask: number) => {
    const quotes = window.signals.map(
      ({ symbol }, i) =>
        [
          sessionDate,
          window.minute,
          symbol,
          [end + 900, end + 950, 100.45, 100.46, 100, 100],
          [end + 2300, end + 2400, 100.45, i === 0 ? ask : 100.46, 100, 100],
        ] as const,
    )
    const priced = planWindows(session, quotes)
    return replayRollingXenon({ ...priced, windows: [window] }, 'one-per-window', 'quotes')
  }
  expect(simulate(100.46).trades.map((t) => t.symbol)).toEqual([window.signals[0]!.symbol])
  expect(simulate(101)).toMatchObject({ trades: [], netUsd: 0, skips: { 'missed-limit': 1 } })
})

test('the future opening price cannot resize an order, choose another leg or release its reserved capital', () => {
  const plan = planWindows(session)
  const window = plan.windows[0]!
  const symbol = window.signals[0]!.symbol
  const atPrice = (price: number) => {
    const changed = planWindows({
      ...session,
      bars: session.bars.map((b) =>
        b.symbol === symbol && b.minute === 47
          ? { ...b, open: price, high: Math.max(b.high, price), low: Math.min(b.low, price) }
          : b,
      ),
    })
    return { ...changed, windows: [window] }
  }
  const run = (price: number) => replayRollingXenon(atPrice(price), 'one-per-window', 'bars')
  expect(run(100.01).trades[0]!.requested).toBe(run(100.51).trades[0]!.requested)
  expect(run(101)).toMatchObject({ trades: [], netUsd: 0, skips: { 'missed-limit': 1 } })
  const basket = (price: number) => replayRollingXenon({ ...atPrice(price), equity: 49000 }, 'rolling', 'bars').trades
  expect(basket(101)).toEqual(basket(100.45).slice(1))
})

test('short funding reserves the higher planned price and fails closed if actual collateral exceeds cash', () => {
  const replay = (improve: number) => {
    const plan = planWindows({
      ...session,
      equityMicros: '93005280000',
      bars: session.bars.map((b) => {
        const price = 200 - b.open + (b.minute === 47 ? improve : 0)
        return { ...b, open: price, high: price, low: price, close: price }
      }),
    })
    return replayRollingXenon({ ...plan, windows: [plan.windows[0]!] }, 'rolling', 'bars')
  }
  const result = replay(0)
  expect(result.trades.map((t) => t.requested)).toEqual([361, 261])
  expect(result.trades.reduce((sum, t) => sum + 1.5 * 99.55 * t.requested, 0)).toBeLessThanOrEqual(93005.28)
  expect(result.netUsd).not.toBeNull()
  expect(replay(0.25)).toMatchObject({ netUsd: null, observedNetUsd: null, skips: { 'insufficient-collateral': 1 } })
})

test('gated-rolling skips weak signals, waits for a fill before capping, and blocks later windows after filling', () => {
  const plan = planWindows(session)
  const weakWindow = {
    ...plan.windows[0]!,
    benchmarkAtr10Bps: 200,
    benchmarkRqBps: 5,
  }
  const strongWindow = {
    ...plan.windows[1]!,
    benchmarkAtr10Bps: 200,
    benchmarkRqBps: 20,
  }
  const cappedWindow = {
    ...plan.windows[13]!,
    benchmarkAtr10Bps: 200,
    benchmarkRqBps: 20,
  }
  const result = replayRollingXenon(
    { ...plan, windows: [weakWindow, strongWindow, cappedWindow] },
    'gated-rolling',
    'bars',
  )
  expect(result.trades.map((t) => t.minute)).toEqual([strongWindow.minute, strongWindow.minute, strongWindow.minute])
  expect(result.skips['gate-weak_vol_normalized_signal']).toBe(1)
  expect(result.skips['gate-p2_session_cap_reached']).toBe(1)

  // Missing entry bars on the first strong window do NOT consume the 1-basket session cap
  const missingOpen = planWindows({ ...session, bars: session.bars.filter((b) => b.minute !== 62) })
  const w1 = { ...missingOpen.windows[1]!, benchmarkAtr10Bps: 200, benchmarkRqBps: 20 }
  const w2 = { ...missingOpen.windows[2]!, benchmarkAtr10Bps: 200, benchmarkRqBps: 20 }
  const retried = replayRollingXenon({ ...missingOpen, windows: [w1, w2] }, 'gated-rolling', 'bars')
  expect(retried.trades.map((t) => t.minute)).toEqual([w2.minute, w2.minute, w2.minute])
  expect(retried.netUsd).toBeNull()

  // Study output includes gatedRolling alongside existing schedules
  const study = createRollingXenonStudy('bars')(plan)
  expect(study.runs.gatedRolling.schedule).toBe('gated-rolling')
  expect(study.runs.gatedRolling.trades.every((t) => t.minute === study.runs.gatedRolling.trades[0]?.minute)).toBe(true)

  // When no ETF leg is emitted (e.g. tight equity budget), planWindows uses QQQ median ATR10 (matching planner)
  const tightSemiOnly = planWindows({
    ...session,
    equityMicros: '20000000000',
    xenonHistory: xenonHistory.map((day, i) => ({
      ...day,
      symbols: Object.fromEntries(
        Object.entries(day.symbols).map(([symbol, stats]) => [
          symbol,
          { ...stats, rangeBps: symbol === 'QQQ' ? (i === 0 ? 1000 : 200) : 400 },
        ]),
      ),
    })),
    bars: session.bars.map((b) =>
      b.symbol === 'QQQ' && b.minute === 45 ? { ...b, open: 100.31, high: 100.31, low: 100.31, close: 100.31 } : b,
    ),
  })
  const firstTightWindow = tightSemiOnly.windows[0]!
  expect(firstTightWindow.signals.length).toBeGreaterThan(0)
  expect(firstTightWindow.signals.some((s) => s.tag === 'P2_MID_ETF')).toBe(false)
  expect(firstTightWindow.benchmarkAtr10Bps).toBe(200)

  // QQQ median <= 20 bps falls back to 240 bps, matching XenonIntradayCorePlanner.atr10Bps()
  const lowRangeSemiOnly = planWindows({
    ...session,
    equityMicros: '20000000000',
    xenonHistory: xenonHistory.map((day) => ({
      ...day,
      symbols: Object.fromEntries(
        Object.entries(day.symbols).map(([symbol, stats]) => [
          symbol,
          { ...stats, rangeBps: symbol === 'QQQ' ? 15 : 400 },
        ]),
      ),
    })),
    bars: session.bars.map((b) =>
      b.symbol === 'QQQ' && b.minute === 45 ? { ...b, open: 100.31, high: 100.31, low: 100.31, close: 100.31 } : b,
    ),
  })
  const firstLowWindow = lowRangeSemiOnly.windows[0]!
  expect(firstLowWindow.signals.some((s) => s.tag === 'P2_MID_ETF')).toBe(false)
  expect(firstLowWindow.benchmarkAtr10Bps).toBe(240)

  // When IWM leads historical dollar volume and tight equity omits the ETF leg, planWindows preserves IWM's ATR10 (400 bps)
  const iwmTopSemiOnly = planWindows({
    ...session,
    equityMicros: '20000000000',
    xenonHistory: xenonHistory.map((day) => ({
      ...day,
      symbols: Object.fromEntries(
        Object.entries(day.symbols).map(([symbol, stats]) => [
          symbol,
          {
            ...stats,
            rangeBps: symbol === 'QQQ' ? 200 : 400,
            volume: symbol === 'IWM' ? 50_000 : symbol === 'QQQ' ? 10_000 : 5_000,
          },
        ]),
      ),
    })),
    bars: session.bars.map((b) =>
      b.symbol === 'IWM' && b.minute === 45 ? { ...b, open: 100.31, high: 100.31, low: 100.31, close: 100.31 } : b,
    ),
  })
  const firstIwmWindow = iwmTopSemiOnly.windows[0]!
  expect(firstIwmWindow.signals.length).toBeGreaterThan(0)
  expect(firstIwmWindow.signals.some((s) => s.tag === 'P2_MID_ETF')).toBe(false)
  expect(firstIwmWindow.benchmarkAtr10Bps).toBe(400)
  expect(replayRollingXenon({ ...iwmTopSemiOnly, windows: [firstIwmWindow] }, 'gated-rolling', 'bars')).toMatchObject({
    trades: [],
    skips: { 'gate-weak_vol_normalized_signal': 1 },
  })
})

const studyCosts = { grossEdgeBps: 14, uncertaintyBps: 2, spreadBps: 3, delayCostBps: 1, feeBps: 2, slippageBps: 6 }

test('only admits a strictly positive margin after uncertainty and all round trip costs', () => {
  expect(evaluateRollingXenonStudyCost(studyCosts)).toMatchObject({ status: 'REJECT', hurdleBps: 14, netEdgeBps: 0 })
  expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 15 })).toMatchObject({
    status: 'ADMIT',
    netEdgeBps: 1,
  })
  expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: -15 }).status).toBe('REJECT')
})

test('missing costs, non-finite inputs, and negative costs never admit a leg', () => {
  for (const v of [null, -1, NaN, Infinity]) {
    expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 100, feeBps: v })).toEqual({
      status: 'INSUFFICIENT_EVIDENCE',
      missing: ['feeBps'],
      hurdleBps: null,
      netEdgeBps: null,
    })
  }
})

test('excludes current and future returns and requires independent past sessions', () => {
  const history = Array.from({ length: 21 }, (_, i) => ({
    sessionDate: '2026-10-' + String(i + 1).padStart(2, '0'),
    grossBps: i,
    feeBps: 1,
  }))
  expect(estimateRollingXenonEdge(history, '2026-10-20')).toMatchObject({
    sampleSize: 19,
    grossEdgeBps: null,
    uncertaintyBps: null,
    feeBps: null,
    exitSpreadBps: null,
    exitSpreadSampleSize: 0,
  })
  const estimate = estimateRollingXenonEdge(history, '2026-10-21')
  expect(estimate).toMatchObject({
    sampleSize: 20,
    grossEdgeBps: 9.5,
    feeBps: 1,
    exitSpreadBps: null,
    exitSpreadSampleSize: 0,
  })
  expect(estimate.uncertaintyBps).toBeCloseTo(1.96 * Math.sqrt(35 / 20))
  expect(() => estimateRollingXenonEdge([...history, history[0]!], '2026-10-21')).toThrow()
})

test('fails closed on partial displayed depth and rejects when L1 net edge is already non-positive', () => {
  expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 20, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'INSUFFICIENT_EVIDENCE',
    hurdleBps: 14,
    netEdgeBps: 6,
    missing: ['displayedDepth'],
  })
  expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 14, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'REJECT',
    hurdleBps: 14,
    netEdgeBps: 0,
    missing: ['displayedDepth'],
  })
  expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 10, depthCoverageRatio: 0.5 })).toMatchObject({
    status: 'REJECT',
    hurdleBps: 14,
    netEdgeBps: -4,
    missing: ['displayedDepth'],
  })
  for (const ratio of [1, 1.5]) {
    expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 15, depthCoverageRatio: ratio })).toMatchObject(
      {
        status: 'ADMIT',
        hurdleBps: 14,
        netEdgeBps: 1,
        missing: [],
      },
    )
  }
  for (const bad of [null, 0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(evaluateRollingXenonStudyCost({ ...studyCosts, grossEdgeBps: 20, depthCoverageRatio: bad })).toEqual({
      status: 'INSUFFICIENT_EVIDENCE',
      hurdleBps: null,
      netEdgeBps: null,
      missing: ['depthCoverageRatio'],
    })
  }
})

test('averages causal exit spread across prior sessions and rejects invalid exit spreads', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    sessionDate: '2026-10-' + String(i + 1).padStart(2, '0'),
    grossBps: 20,
    feeBps: 1,
    exitSpreadBps: i < 10 ? 4 : i < 18 ? 10 : null,
  }))
  const estimate = estimateRollingXenonEdge(history, '2026-10-21')
  expect(estimate.exitSpreadSampleSize).toBe(18)
  expect(estimate.exitSpreadBps).toBeCloseTo((10 * 4 + 8 * 10) / 18)
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() =>
      estimateRollingXenonEdge([...history.slice(0, 19), { ...history[19]!, exitSpreadBps: bad }], '2026-10-21'),
    ).toThrow()
  }
})
