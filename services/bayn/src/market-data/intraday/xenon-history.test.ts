import { expect, test } from 'bun:test'
import type { ClickhouseClient } from '@effect/sql-clickhouse'
import { Effect, Result } from 'effect'

import { decodeMarketCalendar, decodeMarketCalendarQuery, type BrokerReadShape } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { v52EquityMarketProfile } from '../../jev/markets'
import { makeXenonHistorySource } from './xenon-history'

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

const fixture = () => {
  const rows = dates.slice(-10).flatMap((session_date) =>
    v52EquityMarketProfile.candidateSymbols.map((symbol) => ({
      session_date,
      symbol,
      close: 345.25,
      range_bps: 154,
      volume: 345000,
    })),
  )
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
  expect(Object.keys(first[0]?.symbols ?? {})).toHaveLength(17)
  expect(first[0]?.symbols['NVDA']).toEqual({ close: 345.25, rangeBps: 154, volume: 345000 })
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
