import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { sha256 } from '../../hash'
import type { SleeveReturn } from '../intraday-alpha/portfolio-allocator'
import { intradaySleeveRisk } from './allocator/multi-sleeve-allocator'
import type { IntradayTape, Panel } from './model'
import { replayIntradayCore, settleIntradaySession } from './replay'

const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(1e-12)
const vector = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((x, i) => close(x, expected[i]))
}

test('W10-01 2017-03-03: 40 prior shadow rows, including cash warmup, reproduce the non-neutral CUDA weights', () => {
  // YYYY-MM-DD, W8-2, W9-1, W81-01, W92-06. Trailing omissions are zeros.
  const rows: [string, number?, number?, number?, number?][] = [
    ['2017-01-04'],
    ['2017-01-05'],
    ['2017-01-06'],
    ['2017-01-09'],
    ['2017-01-10'],
    ['2017-01-11'],
    ['2017-01-12'],
    ['2017-01-13'],
    ['2017-01-17'],
    ['2017-01-18'],
    ['2017-01-19'],
    ['2017-01-20'],
    ['2017-01-23'],
    ['2017-01-24', 0.00042382701228599643, 0.0008161120384250563],
    ['2017-01-25', -0.0003551115099911035, -0.0019509117998483662],
    ['2017-01-26', -0.0006679627274228248, -0.0003002607540318927],
    ['2017-01-27', 0, -0.00026178354322989967],
    ['2017-01-30'],
    ['2017-01-31'],
    ['2017-02-01', -0.0002899330025011295, -0.0001423440954218264],
    ['2017-02-02', -0.0019005522964238369],
    ['2017-02-03', -0.00018999186721239017, -0.0006117600097129871],
    ['2017-02-06', 0.002871962942603919, 0.002002370043737279],
    ['2017-02-07', 0, -0.0001514472575200437],
    ['2017-02-08', 0, -0.00011218031814136088],
    ['2017-02-09', -0.0005296041491217512, -0.00017019895587481348],
    ['2017-02-10', 0, -0.0008018880819135865],
    ['2017-02-13', 0.0009114015695353636, 0.000635560623782944],
    ['2017-02-14', -0.0006634704208476821],
    ['2017-02-15'],
    ['2017-02-16'],
    ['2017-02-17', -0.000625714399195058],
    ['2017-02-21', 0.00012938201913377268, 0.00042178491155695527],
    ['2017-02-22', -0.0008945680734170839, -0.0003274592101625049],
    ['2017-02-23'],
    ['2017-02-24', 0.0013052139019324685],
    ['2017-02-27', 0.002660720833810077, 0.0024864849785155053],
    ['2017-02-28', 0.0011965181231380294, -0.0004636231958214356],
    ['2017-03-01', 0, -0.00047610929077295737],
    ['2017-03-02', 0, -0.0002346725837628765, -0.002214131045295687, 0.0007258731906352532],
  ]
  const risk = intradaySleeveRisk(
    rows.map(([session, orb = 0, gap = 0, core = 0, sectors = 0]) => ({ session, returns: [core, sectors, orb, gap] })),
    '2017-03-03',
  )
  vector(risk.weights, [0.29925165790915836, 0.9128073535172283, 0.12976181576463686, 0.1581791728089763])
  close(risk.annualForecast, 0.0021270808524925296)
  expect(risk.neutral).toBe(false)
  expect(risk.scale).toBe(1.5)
})

interface Fixture {
  readonly date: string
  readonly minutes: 210 | 390
  readonly prior: SleeveReturn[]
  readonly weights: number[]
  readonly scale: number
  readonly annual_forecast: number
  readonly neutral: boolean
  readonly covariance: number[][]
  readonly current_2bp_shadow: number[]
  readonly gross: number
  readonly turnover: number
  readonly broker_round_trips: number
  readonly net_returns: Record<string, number>
  readonly ws_transitions: [number, string[]][]
  readonly watches: { orbwatch: string[]; gapwatch: string[] }
  readonly orders: {
    slot: number
    symbol: string
    lane: string
    sent: number
    admitted: boolean
    reserved_through: number
    native_fill_minutes: number[]
    exit_decision: number
    intent_units: string
    intent: number
    qqq_intent_shares: number
    execution_opens: number[]
    qqq_execution_opens: number[]
    executed_quantity: number
    executed_qqq_quantity: number
  }[]
}

const directory = process.env['BAYN_W10_PARITY_DIR']
if (directory !== undefined) {
  test('rebuilds all 83 native tickets and 4,920 minute rosters from raw panels, not fixture intents', () => {
    const golden = readFileSync(join(directory, 'golden_parity_fixtures.json'))
    const source = readFileSync(join(directory, 'w10-panels.ndjson.gz'))
    expect(sha256(golden)).toBe('c06fbd379e17eccd1b158a809ab448ee151683a0ef0741f954396cf3669f7543')
    expect(sha256(source)).toBe('65090865b0270b8761ac6a1e7c458c955b1bef2188a15bf9600c7df2d5c65c1a')
    const { fixtures }: { fixtures: Fixture[] } = JSON.parse(golden.toString())
    const history: IntradayTape[] = []
    let days = 0,
      orders = 0,
      minutes = 0
    for (const row of gunzipSync(source).toString().trimEnd().split('\n')) {
      const today: IntradayTape = JSON.parse(row)
      if (today.session === '2019-01-02') history.length = 0
      const f = fixtures.find((day) => day.date === today.session)
      if (f !== undefined) {
        expect(today.minutes).toBe(f.minutes)
        expect(history.map((day) => day.session)).toEqual(f.prior.map((day) => day.session))
        const result = settleIntradaySession(today, history, f.prior)
        const { attempts, streams, risk } = result
        expect(f.watches.orbwatch.sort()).toEqual(result.orbWatch.sort())
        expect(f.watches.gapwatch.sort()).toEqual(result.gapWatch.sort())
        expect(attempts).toHaveLength(f.orders.length)
        // Rebuild the entry API at each cut with all later native bar starts removed.
        for (const cut of new Set(f.orders.map((o) => o.sent))) {
          const prefix = (panel: Panel, width: number): Panel =>
            Object.fromEntries(
              Object.entries(panel).map(([name, bars]) => [name, bars?.slice(0, Math.floor(cut / width) + 1)]),
            )
          const live = replayIntradayCore(
            { ...today, one: prefix(today.one, 1), core: prefix(today.core, 5), sectors: prefix(today.sectors, 5) },
            history,
            cut,
          )
          const slots = (candidates: typeof live.candidates) => candidates.toSorted((a, b) => a.slot - b.slot)
          const expected = attempts
            .map(({ candidate }) => candidate)
            .filter((c) => c.decisionMinute === cut && c.nativeWeight > 0)
          expect(slots(live.candidates)).toEqual(slots(expected))
          expect(live.streams).toEqual(streams.slice(0, cut + 1))
        }
        for (const o of f.orders) {
          const trade = attempts.find((a) => a.candidate.slot === o.slot)!
          const c = trade.candidate
          expect([c.symbol, c.sleeve, c.side, c.decisionMinute, trade.admitted, trade.reservedThrough]).toEqual([
            o.symbol,
            o.lane,
            o.intent > 0 ? 'LONG' : 'SHORT',
            o.sent,
            o.admitted,
            o.reserved_through,
          ])
          expect([trade.entryFillMinute ?? -1, trade.scaleOutMinute ?? -1, trade.exitFillMinute ?? -1]).toEqual(
            o.native_fill_minutes,
          )
          expect(trade.exitDecisionMinute ?? -1).toBe(o.exit_decision)
          expect(o.intent_units).toBe(c.intentUnits)
          close(c.intent, o.intent)
          close(c.qqqIntentShares, o.qqq_intent_shares)
          const fills = result.fills.filter((fill) => fill.slot === o.slot)
          for (const symbol of [c.symbol, 'QQQ']) {
            const hedge = symbol === 'QQQ'
            const leg = fills.filter((fill) => fill.symbol === symbol)
            const opens = hedge ? o.qqq_execution_opens : o.execution_opens
            close(leg[0]?.shares ?? 0, hedge ? o.executed_qqq_quantity : o.executed_quantity)
            expect(leg).toHaveLength(opens.filter((price) => price > 0).length)
            for (const [i, minute] of o.native_fill_minutes.entries())
              close(leg.find((fill) => fill.minute === minute)?.price ?? 0, opens[i] ?? 0)
            close(
              leg.reduce((sum, fill) => sum + fill.shares, 0),
              0,
            )
          }
          orders++
        }
        for (const [minute, stream] of streams.entries()) {
          const transition = f.ws_transitions.findLast(([start]) => start <= minute)!
          expect(stream.symbols.toSorted()).toEqual(transition[1].toSorted())
          expect(stream.channels).toBeLessThanOrEqual(30)
          minutes++
        }
        vector(risk.weights, f.weights)
        vector(risk.covariance.flat(), f.covariance.flat())
        expect(risk.neutral).toBe(f.neutral)
        close(risk.scale, f.scale)
        close(risk.annualForecast, f.annual_forecast)
        vector(result.shadow.returns, f.current_2bp_shadow)
        close(result.gross, f.gross)
        close(result.turnover, f.turnover)
        expect(result.roundTrips).toBe(f.broker_round_trips)
        for (const [bps, net] of Object.entries(f.net_returns))
          close(result.gross - (result.turnover * Number(bps)) / 20_000, net)
        days++
      }
      history.push(today)
      if (history.length > 40) history.shift()
    }
    expect([days, orders, minutes]).toEqual([14, 83, 4920])
  }, 60_000)
}
