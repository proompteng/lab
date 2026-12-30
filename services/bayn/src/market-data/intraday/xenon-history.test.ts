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

const dates = [
  '2026-11-24',
  '2026-11-25',
  '2026-11-27',
  '2026-11-30',
  '2026-12-01',
  '2026-12-02',
  '2026-12-03',
  '2026-12-04',
  '2026-12-07',
  '2026-12-08',
  '2026-12-09',
]
const calendar =
  (days = dates): BrokerReadShape['marketCalendar'] =>
  (query) => {
    const sessions = Result.getOrThrow(
      decodeMarketCalendar(
        days.map((date) => ({
          date,
          open: '09:30',
          close: date === '2026-11-27' ? '13:00' : '16:00',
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

const makeSessionBars = (barCount: number, close: number): readonly (readonly [number, number, number])[] =>
  Array.from({ length: barCount }, (_, minute) => [minute, close - 0.5, minute === barCount - 1 ? close : close - 0.25])

const fixture = () => {
  const rows = dates.slice(-10).flatMap((session_date) => {
    const openSec = Date.parse(`${session_date}T14:30:00Z`) / 1000
    const closeSec = Date.parse(`${session_date}T${session_date === '2026-11-27' ? '18:00:00Z' : '21:00:00Z'}`) / 1000
    const bar_count = (closeSec - openSec) / 60
    return v52EquityMarketProfile.candidateSymbols.map((symbol) => ({
      session_date,
      symbol,
      close: 345.25,
      range_bps: 154,
      volume: 345000,
      first_bar_ts: openSec,
      last_bar_ts: closeSec - 60,
      bar_count,
      closing_bars: [
        [2, 345, 346, 344, 345, 250],
        [1, 345, 346, 344, 345.25, 500],
      ] as readonly (readonly [number, number, number, number, number, number])[],
      session_bars: makeSessionBars(bar_count, 345.25),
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

test('Xenon uses the last ten regular sessions, including early closes, and reuses only the same day', async () => {
  const f = fixture()
  const read = f.source.load('2026-12-10', calendar())
  const [first, second] = await Effect.runPromise(Effect.all([read, read] as const, { concurrency: 2 }))
  expect(f.reads()).toBe(1)
  expect(first).toBe(second)
  expect(first.map((row) => String(row.sessionDate))).toEqual(dates.slice(-10))
  expect(first[0]?.sessionMinutes).toBe(390)
  const earlyClose = first.find((row) => row.sessionDate === '2026-11-27')
  expect(earlyClose?.sessionMinutes).toBe(210)
  expect(earlyClose?.symbols['NVDA']?.recurringWindowPrices?.every(([m]) => m < 210)).toBe(true)
  expect(earlyClose?.symbols['NVDA']?.recurringWindowPrices?.some(([m]) => m === 200)).toBe(true)
  expect(Object.keys(first[0]?.symbols ?? {})).toHaveLength(17)
  expect(first[0]?.symbols['NVDA']?.close).toBe(345.25)
  expect(first[0]?.symbols['NVDA']?.rangeBps).toBe(154)
  expect(first[0]?.symbols['NVDA']?.volume).toBe(345000)
  expect(first[0]?.symbols['NVDA']?.recurringWindowPrices?.length).toBeGreaterThan(0)
  expect(first.at(-1)?.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
  expect(f.windows[0]?.[1]).toBe(Date.parse('2026-11-27T14:30:00Z') / 1000)
  expect(f.windows[1]?.[1]).toBe(Date.parse('2026-11-27T18:00:00Z') / 1000)
  await Effect.runPromise(f.source.load('2026-12-11', calendar()))
  expect(f.reads()).toBe(2)
})

test('Xenon refuses a short calendar, missing or repeated symbol-days and out-of-session data without caching failures', async () => {
  const f = fixture()
  const fail = async (days = dates) => {
    const error = await Effect.runPromise(Effect.flip(f.source.load('2026-12-10', calendar(days))))
    expect(error.operation).toBe('xenon-history')
  }
  await fail(dates.slice(-9))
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
  f.rows.push(removed)
  expect(await Effect.runPromise(f.source.load('2026-12-10', calendar()))).toHaveLength(10)
  expect(f.reads()).toBe(4)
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
  expect(calendarCalls).toBe(1)
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-10')
  expect(prewarmed.status).toBe('warmed')
  expect(prewarmed.sessionDate).toBe('2026-12-10')
  expect(prewarmed.firstPriorSessionDate).toBe(dates[1]!)
  expect(prewarmed.lastPriorSessionDate).toBe(dates[10]!)
  expect(prewarmed.sessionCount).toBe(10)
  expect(prewarmed.symbolCount).toBe(17)
  expect(prewarmed.calendarMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.queryMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.decodeMs).toBeGreaterThanOrEqual(0)
  expect(prewarmed.totalMs).toBeGreaterThanOrEqual(0)
  expect(concurrentLoad).toHaveLength(10)

  const repeat = await Effect.runPromise(f.source.prewarm!('2026-12-10', trackedCalendar))
  expect(repeat).toEqual({
    sessionDate: '2026-12-10',
    status: 'already-warm',
    firstPriorSessionDate: dates[1]!,
    lastPriorSessionDate: dates[10]!,
    sessionCount: 10,
    symbolCount: 17,
    calendarMs: 0,
    queryMs: 0,
    decodeMs: 0,
    totalMs: 0,
  })
  expect(f.reads()).toBe(1)
  expect(calendarCalls).toBe(1)

  const hit = await Effect.runPromise(f.source.load('2026-12-10', trackedCalendar))
  expect(hit).toBe(concurrentLoad)
  expect(f.reads()).toBe(1)
  expect(calendarCalls).toBe(1)

  // Fail-closed prewarm on next session date does not poison cache or prevent on-demand fallback.
  const failed = await Effect.runPromise(Effect.flip(f.source.prewarm!('2026-12-11', calendar(dates.slice(-9)))))
  expect(failed.operation).toBe('xenon-history')
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-10')
  expect(f.reads()).toBe(1)

  const rolled = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(rolled).toHaveLength(10)
  expect(f.source.cachedSessionDate?.()).toBe('2026-12-11')
  expect(f.reads()).toBe(2)

  // forceRefresh re-queries and replaces cache only on complete success (fail-closed retention on error).
  const refreshed = await Effect.runPromise(f.source.prewarm!('2026-12-11', trackedCalendar, { forceRefresh: true }))
  expect(refreshed.status).toBe('warmed')
  expect(f.reads()).toBe(3)
  const afterRefresh = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(afterRefresh).not.toBe(rolled)
  expect(afterRefresh).toHaveLength(10)

  const removed = f.rows.pop()
  if (removed === undefined) throw new Error('No test rows')
  const failedRefresh = await Effect.runPromise(
    Effect.flip(f.source.prewarm!('2026-12-11', trackedCalendar, { forceRefresh: true })),
  )
  expect(failedRefresh.operation).toBe('xenon-history')
  expect(f.reads()).toBe(4)
  // Previously warmed snapshot remains intact when a forced refresh fails.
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
  expect(history).toHaveLength(10)
  expect(freshCalls).toBe(1)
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
  expect(history).toHaveLength(10)
  const latest = history.at(-1)!
  expect(latest.symbols['COHR']?.close).toBe(original.close)
  expect(latest.symbols['COHR']?.closingBars).toEqual(original.closing_bars)
  expect(latest.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
})

test('Xenon fails closed on stale close, archive-wide late open, low density, or >5m opening gap', async () => {
  // 1. Even a single symbol missing its final bar (stale close) must fail closed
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

  // 2. Archive-wide late start (9 of 17 symbols missing exact open boundary)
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

  // 3. Single-symbol low bar density (< 200/390 full-day or < 108/210 half-day)
  const sparse = fixture()
  const halfDayIdx = sparse.rows.findIndex((row) => row.session_date === '2026-11-27' && row.symbol === 'COHR')
  sparse.rows[halfDayIdx] = { ...sparse.rows[halfDayIdx]!, bar_count: 107 }
  const sparseErr = await Effect.runPromise(Effect.flip(sparse.source.load('2026-12-10', calendar())))
  expect(sparseErr.operation).toBe('xenon-history')
  expect(sparseErr.message).toContain('bar density')

  // 4. Single-symbol opening gap > 5m
  const gapped = fixture()
  const gapIdx = gapped.rows.findIndex((row) => row.session_date === '2026-12-08' && row.symbol === 'COHR')
  gapped.rows[gapIdx] = { ...gapped.rows[gapIdx]!, first_bar_ts: gapped.rows[gapIdx]!.first_bar_ts + 360 }
  const gapErr = await Effect.runPromise(Effect.flip(gapped.source.load('2026-12-10', calendar())))
  expect(gapErr.operation).toBe('xenon-history')
  expect(gapErr.message).toContain('opening boundary')
})
