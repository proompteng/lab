import { expect, test } from 'bun:test'
import type { ClickhouseClient } from '@effect/sql-clickhouse'
import { Effect, Layer, Result } from 'effect'

import {
  BrokerRead,
  decodeMarketCalendar,
  decodeMarketCalendarQuery,
  type BrokerReadShape,
} from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { v52EquityMarketProfile } from '../../jev/markets'
import { loadXenonHistory, makeXenonHistorySource, XenonHistorySource } from './xenon-history'

const makeTradingDates = (count: number, endDate = '2026-12-09'): string[] => {
  const out: string[] = []
  let ms = Date.parse(`${endDate}T12:00:00Z`)
  while (out.length < count) {
    const dt = new Date(ms)
    const dow = dt.getUTCDay()
    const iso = dt.toISOString().slice(0, 10)
    if (dow !== 0 && dow !== 6 && iso !== '2026-11-26') {
      out.push(iso)
    }
    ms -= 86_400_000
  }
  return out.reverse()
}

const dates = makeTradingDates(31, '2026-12-09')
const halfDayDate = '2026-11-27'

const makeCheckpointCloses = (
  durationMinutes: number,
  symbolIndex: number,
  sessionIndex: number,
): readonly (readonly [number, number])[] => {
  const out: [number, number][] = []
  const trendSign = sessionIndex % 2 === 0 ? 1 : 0.8
  for (let m = 15; m < durationMinutes; m++) {
    if (m % 15 === 0 || m % 15 === 14 || m === durationMinutes - 10) {
      const px = 300 + trendSign * (m * 0.08 + symbolIndex * 0.03)
      out.push([m, Number(px.toFixed(4))])
    }
  }
  return out
}

const calendar =
  (days = dates): BrokerReadShape['marketCalendar'] =>
  (query) => {
    const filtered = days.filter((date) => date >= query.start && date <= query.end)
    const sessions = Result.getOrThrow(
      decodeMarketCalendar(
        filtered.map((date) => ({
          date,
          open: '09:30',
          close: date === halfDayDate ? '13:00' : '16:00',
          session_open: '0400',
          session_close: '2000',
        })),
      ),
    )
    return Effect.succeed({
      value: Result.getOrThrow(
        normalizeMarketCalendarResult(sessions, Result.getOrThrow(decodeMarketCalendarQuery(query))),
      ),
      evidence: { requestId: 'test', status: 200, contentHash: '0'.repeat(64), observedAt: '2026-12-10T14:00:00.000Z' },
    })
  }

const sessionUtcBounds = (sessionDate: string): readonly [number, number] => {
  const isEdt = sessionDate >= '2026-03-08' && sessionDate < '2026-11-01'
  const openHour = isEdt ? '13' : '14'
  const closeHour = sessionDate === halfDayDate ? (isEdt ? '17' : '18') : isEdt ? '20' : '21'
  return [
    Date.parse(`${sessionDate}T${openHour}:30:00Z`) / 1000,
    Date.parse(`${sessionDate}T${closeHour}:00:00Z`) / 1000,
  ]
}

const fixture = () => {
  const rows = dates.slice(-30).flatMap((session_date, sessionIdx) => {
    const [openSec, closeSec] = sessionUtcBounds(session_date)
    const durationMin = Math.round((closeSec - openSec) / 60)
    return v52EquityMarketProfile.candidateSymbols.map((symbol, symIdx) => ({
      session_date,
      symbol,
      close: 345.25,
      range_bps: 154 + (sessionIdx % 5) * 10,
      volume: 345000 + (symbol === 'QQQ' ? 500_000 : 0),
      first_bar_ts: openSec,
      last_bar_ts: closeSec - 60,
      bar_count: durationMin,
      closing_bars: [
        [2, 345, 346, 344, 345, 250],
        [1, 345, 346, 344, 345.25, 500],
      ] as readonly (readonly [number, number, number, number, number, number])[],
      checkpoint_closes: sessionIdx >= 10 ? makeCheckpointCloses(durationMin, symIdx, sessionIdx) : [],
    }))
  })
  const windows: number[][] = []
  let reads = 0
  const sql = Object.assign(
    (strings: TemplateStringsArray) => {
      if (!strings.join('?').includes('FROM signal.intraday_bars_1m_v2')) return {}
      reads++
      return Effect.succeed([...rows].reverse())
    },
    {
      param: (type: string, value: unknown) => {
        if (type === 'Array(UInt32)' && Array.isArray(value)) windows.push(value)
        return { type, value }
      },
    },
  ) as unknown as ClickhouseClient.ClickhouseClient
  const source = makeXenonHistorySource(sql)
  return { source, rows, windows, reads: () => reads }
}

test('Xenon uses thirty prior sessions to emit twenty history days with causal p2Expectancy and early closes', async () => {
  const f = fixture()
  const read = f.source.load('2026-12-10', calendar())
  const [first, second] = await Effect.runPromise(Effect.all([read, read] as const, { concurrency: 2 }))
  expect(f.reads()).toBe(1)
  expect(first).toBe(second)
  expect(first.map((row) => String(row.sessionDate))).toEqual(dates.slice(-20))
  expect(Object.keys(first[0]?.symbols ?? {})).toHaveLength(17)
  expect(first[0]?.symbols['NVDA']).toEqual({ close: 345.25, rangeBps: 154, volume: 345000 })
  expect(first.at(-1)?.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
  expect(first.every((day) => day.p2Expectancy !== undefined && day.p2Expectancy.observationCount >= 16)).toBe(true)
  expect(first[0]?.p2Expectancy?.benchSlope).not.toBeNull()
  expect(first[0]?.p2Expectancy?.benchSlope!).toBeGreaterThan(0)
  const halfDayIdx = dates.slice(-30).indexOf(halfDayDate)
  expect(f.windows[0]?.[halfDayIdx]).toBe(Date.parse(`${halfDayDate}T14:30:00Z`) / 1000)
  expect(f.windows[1]?.[halfDayIdx]).toBe(Date.parse(`${halfDayDate}T18:00:00Z`) / 1000)
  await Effect.runPromise(f.source.load('2026-12-11', calendar()))
  expect(f.reads()).toBe(2)
})

test('Xenon normalizes p2Expectancy strictly from earlier sessions and never leaks own-day range_bps', async () => {
  const base = fixture()
  const baseHistory = await Effect.runPromise(base.source.load('2026-12-10', calendar()))
  const targetDate = dates.at(-1)!
  const mutated = fixture()
  for (let i = 0; i < mutated.rows.length; i++) {
    const row = mutated.rows[i]!
    if (row.session_date === targetDate) {
      mutated.rows[i] = { ...row, range_bps: row.range_bps * 5 }
    }
  }
  const mutatedHistory = await Effect.runPromise(mutated.source.load('2026-12-10', calendar()))
  expect(mutatedHistory.at(-1)?.p2Expectancy).toEqual(baseHistory.at(-1)?.p2Expectancy)
})

test('Xenon omits p2Expectancy without fabricating zeros when checkpoint closes are absent', async () => {
  const f = fixture()
  const targetDate = dates.at(-1)!
  for (let i = 0; i < f.rows.length; i++) {
    const row = f.rows[i]!
    if (row.session_date === targetDate) {
      f.rows[i] = { ...row, checkpoint_closes: [] }
    }
  }
  const history = await Effect.runPromise(f.source.load('2026-12-10', calendar()))
  expect(history).toHaveLength(20)
  expect(history.at(-1)?.p2Expectancy).toBeUndefined()
  expect(history.at(-2)?.p2Expectancy).toBeDefined()
})

test('Xenon refuses a short calendar, missing or repeated symbol-days, invalid checkpoints, and out-of-session data without caching failures', async () => {
  const f = fixture()
  const fail = async (days = dates) => {
    const error = await Effect.runPromise(Effect.flip(f.source.load('2026-12-10', calendar(days))))
    expect(error.operation).toBe('xenon-history')
  }
  await fail(dates.slice(-29))
  expect(f.reads()).toBe(0)
  const removed = f.rows.pop()
  if (removed === undefined) throw new Error('No test rows')
  await fail()
  f.rows.push({ ...removed, symbol: 'AAPL' })
  await fail()
  f.rows.pop()
  f.rows.push({ ...removed, session_date: '2026-12-10' })
  await fail()
  f.rows.pop()
  f.rows.push({
    ...removed,
    checkpoint_closes: [
      [30, 300],
      [30, 301],
    ],
  })
  await fail()
  f.rows.pop()
  f.rows.push(removed)
  expect(await Effect.runPromise(f.source.load('2026-12-10', calendar()))).toHaveLength(20)
  expect(f.reads()).toBe(5)
})

test('Xenon prewarm exposes cache lifecycle, lock-free repeat hits, coalescing, and fail-closed recovery', async () => {
  const f = fixture()
  expect(f.source.cachedSessionDate?.()).toBeUndefined()

  let calendarCalls = 0
  const trackedCalendar: BrokerReadShape['marketCalendar'] = (query) => {
    calendarCalls++
    return calendar()(query)
  }

  const [prewarmed, concurrentLoad] = await Effect.runPromise(
    Effect.all(
      [f.source.prewarm!('2026-12-10', trackedCalendar), f.source.load('2026-12-10', trackedCalendar)] as const,
      {
        concurrency: 2,
      },
    ),
  )
  expect(f.reads()).toBe(1)
  expect(calendarCalls).toBe(2)
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-10')
  expect(prewarmed.status).toBe('warmed')
  expect(prewarmed.sessionDate).toBe('2026-12-10')
  expect(prewarmed.firstPriorSessionDate).toBe(dates[11]!)
  expect(prewarmed.lastPriorSessionDate).toBe(dates[30]!)
  expect(prewarmed.sessionCount).toBe(20)
  expect(prewarmed.symbolCount).toBe(17)
  expect(prewarmed.calendarMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.queryMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.decodeMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.totalMs).toBeGreaterThanOrEqual(0)
  expect(concurrentLoad).toHaveLength(20)

  const repeat = await Effect.runPromise(f.source.prewarm!('2026-12-10', trackedCalendar))
  expect(repeat).toEqual({
    sessionDate: '2026-12-10',
    status: 'already-warm',
    firstPriorSessionDate: dates[11]!,
    lastPriorSessionDate: dates[30]!,
    sessionCount: 20,
    symbolCount: 17,
    calendarMs: 0,
    queryMs: 0,
    decodeMs: 0,
    totalMs: 0,
  })
  expect(f.reads()).toBe(1)
  expect(calendarCalls).toBe(2)

  const hit = await Effect.runPromise(f.source.load('2026-12-10', trackedCalendar))
  expect(hit).toBe(concurrentLoad)
  expect(f.reads()).toBe(1)
  expect(calendarCalls).toBe(2)

  const failed = await Effect.runPromise(Effect.flip(f.source.prewarm!('2026-12-11', calendar(dates.slice(-29)))))
  expect(failed.operation).toBe('xenon-history')
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-10')
  expect(f.reads()).toBe(1)

  const rolled = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(rolled).toHaveLength(20)
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-11')
  expect(f.reads()).toBe(2)

  const refreshed = await Effect.runPromise(f.source.prewarm!('2026-12-11', trackedCalendar, { forceRefresh: true }))
  expect(refreshed.status).toBe('warmed')
  expect(f.reads()).toBe(3)
  const afterRefresh = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(afterRefresh).not.toBe(rolled)
  expect(afterRefresh).toHaveLength(20)

  const removed = f.rows.pop()
  if (removed === undefined) throw new Error('No test rows')
  const failedRefresh = await Effect.runPromise(
    Effect.flip(f.source.prewarm!('2026-12-11', trackedCalendar, { forceRefresh: true })),
  )
  expect(failedRefresh.operation).toBe('xenon-history')
  expect(f.reads()).toBe(4)
  const retained = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(retained).toBe(afterRefresh)
  f.rows.push(removed)
})

test('loadXenonHistory prefers brokerRead.projection.fresh.marketCalendar to avoid evicting the forward cache', async () => {
  const f = fixture()
  let cachedSlotCalls = 0
  let freshCalls = 0
  const freshCalendar: BrokerReadShape['marketCalendar'] = (query) => {
    freshCalls++
    return calendar()(query)
  }
  const brokerRead = {
    marketCalendar: (query: Parameters<BrokerReadShape['marketCalendar']>[0]) => {
      cachedSlotCalls++
      return calendar()(query)
    },
    projection: {
      fresh: {
        marketCalendar: freshCalendar,
      },
    },
  } as unknown as BrokerReadShape

  const history = await Effect.runPromise(
    loadXenonHistory('2026-12-10').pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(XenonHistorySource, f.source), Layer.succeed(BrokerRead, brokerRead)),
      ),
    ),
  )
  expect(history).toHaveLength(20)
  expect(freshCalls).toBe(2)
  expect(cachedSlotCalls).toBe(0)
})

test('Xenon accepts sparse single-symbol opening prints while keeping closing boundary exact', async () => {
  const f = fixture()
  const idx = f.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  if (idx < 0) throw new Error('Expected COHR row on latest session')
  const original = f.rows[idx]!
  f.rows[idx] = {
    ...original,
    first_bar_ts: original.first_bar_ts + 120,
    bar_count: 349,
  }
  const history = await Effect.runPromise(f.source.load('2026-12-10', calendar()))
  expect(history).toHaveLength(20)
  const latest = history.at(-1)!
  expect(latest.symbols['COHR']?.close).toBe(original.close)
  expect(latest.symbols['COHR']?.closingBars).toEqual(original.closing_bars)
  expect(latest.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
})

test('Xenon fails closed on stale close, archive-wide late open, low density, or >5m opening gap', async () => {
  const staleClose = fixture()
  const closeIdx = staleClose.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  const closeRow = staleClose.rows[closeIdx]!
  staleClose.rows[closeIdx] = {
    ...closeRow,
    last_bar_ts: closeRow.last_bar_ts - 60,
    closing_bars: [[2, 345, 346, 344, 345, 250]],
  }
  const closeErr = await Effect.runPromise(Effect.flip(staleClose.source.load('2026-12-10', calendar())))
  expect(closeErr.operation).toBe('xenon-history')
  expect(closeErr.message).toContain('closing boundary')

  const archive = fixture()
  let shifted = 0
  for (let i = 0; i < archive.rows.length && shifted < 9; i++) {
    const row = archive.rows[i]!
    if (row.session_date === '2026-12-08') {
      archive.rows[i] = { ...row, first_bar_ts: row.first_bar_ts + 60 }
      shifted++
    }
  }
  const archiveErr = await Effect.runPromise(Effect.flip(archive.source.load('2026-12-10', calendar())))
  expect(archiveErr.operation).toBe('xenon-history')
  expect(archiveErr.message).toContain('opening boundary coverage')

  const sparse = fixture()
  const halfDayIdx = sparse.rows.findIndex((row) => row.session_date === halfDayDate && row.symbol === 'COHR')
  sparse.rows[halfDayIdx] = { ...sparse.rows[halfDayIdx]!, bar_count: 107 }
  const sparseErr = await Effect.runPromise(Effect.flip(sparse.source.load('2026-12-10', calendar())))
  expect(sparseErr.operation).toBe('xenon-history')
  expect(sparseErr.message).toContain('bar density')

  const gapped = fixture()
  const gapIdx = gapped.rows.findIndex((row) => row.session_date === '2026-12-08' && row.symbol === 'COHR')
  gapped.rows[gapIdx] = { ...gapped.rows[gapIdx]!, first_bar_ts: gapped.rows[gapIdx]!.first_bar_ts + 360 }
  const gapErr = await Effect.runPromise(Effect.flip(gapped.source.load('2026-12-10', calendar())))
  expect(gapErr.operation).toBe('xenon-history')
  expect(gapErr.message).toContain('opening boundary')
})
