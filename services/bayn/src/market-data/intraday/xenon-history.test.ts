import { expect, test } from 'bun:test'
import { ClickhouseClient } from '@effect/sql-clickhouse'
import { Effect, Layer, Option, Result } from 'effect'
import { Statement, type SqlConnection } from 'effect/sql'

import {
  BrokerRead,
  decodeMarketCalendar,
  decodeMarketCalendarQuery,
  type BrokerReadShape,
  type MarketCalendarSession,
} from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { canonicalHashV1Result } from '../../hash'
import { v52EquityMarketProfile } from '../../jev/markets'
import { valkeyFixture } from '../../testing/valkey-fixture'
import { ValkeyCache, ValkeyCacheError, ValkeyFailureCategory } from '../../valkey-cache'
import {
  ClickhouseXenonHistoryLive,
  loadXenonHistory,
  makeXenonHistorySource,
  xenonHistoryCacheKey,
  xenonHistoryValkeyTtlMs,
  XenonHistorySource,
  type XenonHistorySourceOptions,
} from './xenon-history'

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
const priorSessionWindows = (
  days = dates.slice(-10),
  overrides?: Record<string, { readonly openAt?: string; readonly closeAt?: string }>,
): readonly MarketCalendarSession[] =>
  days.map((date) => {
    const override = overrides?.[date]
    return {
      date,
      openAt: override?.openAt ?? `${date}T14:30:00.000Z`,
      closeAt: override?.closeAt ?? `${date}T${date === '2026-11-27' ? '18:00:00.000Z' : '21:00:00.000Z'}`,
    }
  })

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

const fixture = (options?: XenonHistorySourceOptions) => {
  const rows = dates.slice(-10).flatMap((session_date) => {
    const openSec = Date.parse(`${session_date}T14:30:00Z`) / 1000
    const closeSec = Date.parse(`${session_date}T${session_date === '2026-11-27' ? '18:00:00Z' : '21:00:00Z'}`) / 1000
    const bar_count = (closeSec - openSec) / 60
    return v52EquityMarketProfile.candidateSymbols.map((symbol) => ({
      session_date,
      symbol,
      close: 345.25,
      first_open: 345,
      range_bps: 154,
      volume: 345000,
      first_bar_ts: openSec,
      last_bar_ts: closeSec - 60,
      bar_count,
      closing_bars: [
        [2, 345, 346, 344, 345, 250],
        [1, 345, 346, 344, 345.25, 500],
      ] as readonly (readonly [number, number, number, number, number, number])[],
    }))
  })
  const executed: { readonly sql: string; readonly params: ReadonlyArray<unknown> }[] = []
  let reads = 0
  const compiler = ClickhouseClient.makeCompiler()
  const clickhouseParam = Statement.custom<Statement.Custom<'ClickhouseParam', string, unknown>>('ClickhouseParam')
  const connection: SqlConnection.Connection = {
    execute: (query, params) => {
      executed.push({ sql: query, params })
      reads++
      return Effect.succeed([...rows].reverse())
    },
    executeRaw: (query, params) => {
      executed.push({ sql: query, params })
      reads++
      return Effect.succeed([...rows].reverse())
    },
    executeStream: () => {
      throw new Error('Unexpected executeStream')
    },
    executeValues: () => {
      throw new Error('Unexpected executeValues')
    },
    executeValuesUnprepared: () => {
      throw new Error('Unexpected executeValuesUnprepared')
    },
    executeUnprepared: (query, params) => {
      executed.push({ sql: query, params })
      reads++
      return Effect.succeed([...rows].reverse())
    },
  }
  const sql = Object.assign(Statement.make(Effect.succeed(connection), compiler, [], undefined), {
    param: (type: string, value: unknown) => Statement.fragment([clickhouseParam(type, value, undefined)]),
  }) as unknown as ClickhouseClient.ClickhouseClient
  const source = makeXenonHistorySource(sql, options)
  return { source, sql, rows, executed, reads: () => reads }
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
  expect(first.at(-1)?.symbols['NVDA']?.open).toBe(345)
  expect(first.at(-1)?.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
  const compiled = f.executed[0]
  expect(compiled).toBeDefined()
  expect(compiled?.sql).toContain('AND symbol IN {p4: Array(String)}')
  expect(compiled?.sql).not.toContain('has(')
  expect(compiled?.sql).not.toContain('arrayExists(')
  expect(compiled?.sql).not.toContain('arrayZip(')
  expect(compiled?.sql).toContain('coalesce(event_ts_exact, event_ts) AS ts')
  expect(compiled?.sql).toContain(
    "AND coalesce(ingest_ts_exact, ingest_ts) <= fromUnixTimestamp64Milli({p5: Int64}, 'UTC')",
  )
  // Ten explicit RTH session windows OR'd directly on DateTime64(3) event_ts for ClickHouse KeyCondition pruning.
  const windowClauses = compiled?.sql.match(
    /event_ts >= fromUnixTimestamp64Milli\(\{p\d+: Int64\}, 'UTC'\) AND event_ts < fromUnixTimestamp64Milli\(\{p\d+: Int64\}, 'UTC'\)/g,
  )
  expect(windowClauses).toHaveLength(10)
  // Second session (index 1: 2026-11-27 early close 09:30-13:00 ET) has exact UTC millisecond bounds.
  // params: [feed, sourceTopic, universeId, candidateSymbols, startedAt, open0, close0, open1, close1, ...]
  expect(compiled?.params[7]).toBe(Date.parse('2026-11-27T14:30:00Z'))
  expect(compiled?.params[8]).toBe(Date.parse('2026-11-27T18:00:00Z'))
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
  expect(calendarCalls).toBe(2)

  // forceRefresh re-queries ClickHouse while reusing the dedicated per-sessionDate lookback calendar cache slot.
  const refreshed = await Effect.runPromise(f.source.prewarm!('2026-12-11', trackedCalendar, { forceRefresh: true }))
  expect(refreshed.status).toBe('warmed')
  expect(f.reads()).toBe(3)
  expect(calendarCalls).toBe(2)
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
  expect(calendarCalls).toBe(2)
  // Previously warmed snapshot remains intact when a forced refresh fails.
  const retained = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(retained).toBe(afterRefresh)
  f.rows.push(removed)
})

test('Xenon caches validated 30-day lookback calendar per sessionDate across ClickHouse retries without caching invalid calendars', async () => {
  const f = fixture()
  let calendarCalls = 0
  const trackedCalendar: BrokerReadShape['marketCalendar'] = (query) => {
    calendarCalls++
    return calendar()(query)
  }

  // Invalid short calendar fails without populating the lookback calendar cache.
  const shortErr = await Effect.runPromise(Effect.flip(f.source.load('2026-12-10', calendar(dates.slice(-9)))))
  expect(shortErr.operation).toBe('xenon-history')
  expect(f.reads()).toBe(0)

  // First valid calendar fetch caches the 10 prior sessions even when ClickHouse fails; retry skips /v2/calendar.
  const removed = f.rows.pop()
  if (removed === undefined) throw new Error('No test rows')
  const chFail = await Effect.runPromise(Effect.flip(f.source.load('2026-12-10', trackedCalendar)))
  expect(chFail.operation).toBe('xenon-history')
  expect(calendarCalls).toBe(1)
  expect(f.reads()).toBe(1)

  f.rows.push(removed)
  const recovered = await Effect.runPromise(f.source.load('2026-12-10', trackedCalendar))
  expect(recovered).toHaveLength(10)
  expect(calendarCalls).toBe(1)
  expect(f.reads()).toBe(2)

  // Rolling over to a new sessionDate fetches a fresh lookback calendar.
  const nextDay = await Effect.runPromise(f.source.load('2026-12-11', trackedCalendar))
  expect(nextDay).toHaveLength(10)
  expect(calendarCalls).toBe(2)
  expect(f.reads()).toBe(3)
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
  expect(latest.symbols['COHR']?.open).toBeUndefined()
  expect(latest.symbols['NVDA']?.open).toBe(345)
  expect(latest.symbols['COHR']?.close).toBe(original.close)
  expect(latest.symbols['COHR']?.closingBars).toEqual(original.closing_bars)
  expect(latest.symbols['NVDA']?.closingBars).toEqual(f.rows.at(-1)?.closing_bars)
})

test('Xenon falls back to last completed RTH bar when 15:59 ET or 12:59 ET print is missing', async () => {
  // 1. Missing 15:59 ET bar on latest prior session (COHR last bar at 15:58 ET) uses last completed RTH bar's close
  // and omits closingBars only for that symbol while keeping all other symbols' closingBars intact.
  const latestMissing = fixture()
  const latestIdx = latestMissing.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  const latestRow = latestMissing.rows[latestIdx]!
  latestMissing.rows[latestIdx] = {
    ...latestRow,
    close: 344.8,
    last_bar_ts: latestRow.last_bar_ts - 60,
    bar_count: latestRow.bar_count - 1,
    closing_bars: [
      [3, 344, 345, 343.5, 344.5, 180],
      [2, 344.5, 345.1, 344.2, 344.8, 250],
    ],
  }
  // 2. Missing 12:59 ET bar on early-close prior session (2026-11-27, last bar at 12:56 ET) and missing 15:59 ET
  // bar on an earlier full prior session (2026-12-08, last bar at 15:55 ET) both fall back cleanly to last RTH bar.
  const halfDayIdx = latestMissing.rows.findIndex((row) => row.session_date === '2026-11-27' && row.symbol === 'COHR')
  const halfDayRow = latestMissing.rows[halfDayIdx]!
  latestMissing.rows[halfDayIdx] = {
    ...halfDayRow,
    close: 341.15,
    last_bar_ts: halfDayRow.last_bar_ts - 3 * 60,
    bar_count: halfDayRow.bar_count - 3,
  }
  const priorIdx = latestMissing.rows.findIndex((row) => row.session_date === '2026-12-08' && row.symbol === 'COHR')
  const priorRow = latestMissing.rows[priorIdx]!
  latestMissing.rows[priorIdx] = {
    ...priorRow,
    close: 343.9,
    last_bar_ts: priorRow.last_bar_ts - 4 * 60,
    bar_count: priorRow.bar_count - 4,
  }

  const history = await Effect.runPromise(latestMissing.source.load('2026-12-10', calendar()))
  expect(history).toHaveLength(10)
  const latestDay = history.at(-1)!
  expect(latestDay.symbols['COHR']).toEqual({
    open: 345,
    close: 344.8,
    rangeBps: 154,
    volume: 345000,
  })
  expect(latestDay.symbols['COHR']?.closingBars).toBeUndefined()
  expect(latestDay.symbols['NVDA']?.closingBars).toEqual(latestMissing.rows.at(-1)?.closing_bars)
  expect(history.find((day) => day.sessionDate === '2026-11-27')?.symbols['COHR']?.close).toBe(341.15)
  expect(history.find((day) => day.sessionDate === '2026-12-08')?.symbols['COHR']?.close).toBe(343.9)

  // Corrupted closing proof on a fallback latest-session bar (finalBar close != row.close) still fails closed.
  const badFallbackProof = fixture()
  const badIdx = badFallbackProof.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  const badRow = badFallbackProof.rows[badIdx]!
  badFallbackProof.rows[badIdx] = {
    ...badRow,
    close: 344.8,
    last_bar_ts: badRow.last_bar_ts - 60,
    closing_bars: [[2, 344.5, 345.1, 344.2, 345.0, 250]],
  }
  const badProofErr = await Effect.runPromise(Effect.flip(badFallbackProof.source.load('2026-12-10', calendar())))
  expect(badProofErr.operation).toBe('xenon-history')
  expect(badProofErr.message).toContain('closing proof')
})

test('Xenon fails closed on >30m stale close, archive-wide truncated close, archive-wide late open, low density, or >5m opening gap', async () => {
  // 1a. Single symbol missing >30m before close (last bar at 15:29 ET) must fail closed.
  const staleClose = fixture()
  const closeIdx = staleClose.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  const closeRow = staleClose.rows[closeIdx]!
  staleClose.rows[closeIdx] = {
    ...closeRow,
    last_bar_ts: closeRow.last_bar_ts - 30 * 60,
    closing_bars: [],
  }
  const closeErr = await Effect.runPromise(Effect.flip(staleClose.source.load('2026-12-10', calendar())))
  expect(closeErr.operation).toBe('xenon-history')
  expect(closeErr.message).toContain('closing boundary')

  // 1b. Archive-wide truncated close (9 of 17 symbols missing exact 15:59 ET boundary) must fail closed.
  const truncatedArchive = fixture()
  let truncated = 0
  for (let i = 0; i < truncatedArchive.rows.length && truncated < 9; i++) {
    const row = truncatedArchive.rows[i]!
    if (row.session_date === '2026-12-08') {
      truncatedArchive.rows[i] = { ...row, last_bar_ts: row.last_bar_ts - 60 }
      truncated++
    }
  }
  const truncatedErr = await Effect.runPromise(Effect.flip(truncatedArchive.source.load('2026-12-10', calendar())))
  expect(truncatedErr.operation).toBe('xenon-history')
  expect(truncatedErr.message).toContain('closing boundary coverage')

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

test('Xenon validates early-close latest session proof, over-dense bar counts, valid low ranges, and calendar order', async () => {
  const earlyDates = [
    '2026-11-13',
    '2026-11-16',
    '2026-11-17',
    '2026-11-18',
    '2026-11-19',
    '2026-11-20',
    '2026-11-23',
    '2026-11-24',
    '2026-11-25',
    '2026-11-27',
  ]
  const makeEarlyFixture = () => {
    const rows = earlyDates.flatMap((session_date) => {
      const openSec = Date.parse(`${session_date}T14:30:00Z`) / 1000
      const closeSec = Date.parse(`${session_date}T${session_date === '2026-11-27' ? '18:00:00Z' : '21:00:00Z'}`) / 1000
      const bar_count = (closeSec - openSec) / 60
      return v52EquityMarketProfile.candidateSymbols.map((symbol) => ({
        session_date,
        symbol,
        close: 345.25,
        first_open: 100,
        range_bps: 15,
        volume: 345000,
        first_bar_ts: openSec,
        last_bar_ts: closeSec - 60,
        bar_count,
        closing_bars:
          session_date === '2026-11-27'
            ? ([
                [2, 345, 346, 344, 345, 250],
                [1, 345, 346, 344, 345.25, 500],
              ] as readonly (readonly [number, number, number, number, number, number])[])
            : ([] as readonly (readonly [number, number, number, number, number, number])[]),
      }))
    })
    const sql = Object.assign(
      (strings: TemplateStringsArray) => {
        if (!strings.join('?').includes('FROM signal.intraday_bars_1m_v2')) return {}
        return Effect.succeed(rows)
      },
      { param: (type: string, value: unknown) => ({ type, value }) },
    ) as unknown as ClickhouseClient.ClickhouseClient
    return { source: makeXenonHistorySource(sql), rows }
  }

  // Healthy early-close latest session with valid low range (15 bps) succeeds.
  const ok = makeEarlyFixture()
  const history = await Effect.runPromise(ok.source.load('2026-11-30', calendar(earlyDates)))
  expect(history).toHaveLength(10)
  expect(history.at(-1)?.sessionDate).toBe('2026-11-27')
  expect(history.at(-1)?.symbols['NVDA']?.rangeBps).toBe(15)
  expect(history.at(-1)?.symbols['NVDA']?.closingBars?.at(-1)).toEqual([1, 345, 346, 344, 345.25, 500])

  // 1. Over-dense bar count (211 bars in a 210m early-close window) fails closed.
  const overDense = makeEarlyFixture()
  const overIdx = overDense.rows.findIndex((row) => row.session_date === '2026-11-27' && row.symbol === 'NVDA')
  overDense.rows[overIdx] = { ...overDense.rows[overIdx]!, bar_count: 211 }
  const overErr = await Effect.runPromise(Effect.flip(overDense.source.load('2026-11-30', calendar(earlyDates))))
  expect(overErr.operation).toBe('xenon-history')
  expect(overErr.message).toContain('bar count')

  // 2. Closing proof bar close disagrees with row.close.
  const badCloseProof = makeEarlyFixture()
  const proofIdx = badCloseProof.rows.findIndex((row) => row.session_date === '2026-11-27' && row.symbol === 'NVDA')
  badCloseProof.rows[proofIdx] = {
    ...badCloseProof.rows[proofIdx]!,
    closing_bars: [
      [2, 345, 346, 344, 345, 250],
      [1, 345, 346, 344, 345.99, 500],
    ],
  }
  const proofErr = await Effect.runPromise(Effect.flip(badCloseProof.source.load('2026-11-30', calendar(earlyDates))))
  expect(proofErr.operation).toBe('xenon-history')
  expect(proofErr.message).toContain('closing proof')

  // 3. Closing proof final bar is not minute 1.
  const badMinProof = makeEarlyFixture()
  const minIdx = badMinProof.rows.findIndex((row) => row.session_date === '2026-11-27' && row.symbol === 'NVDA')
  badMinProof.rows[minIdx] = {
    ...badMinProof.rows[minIdx]!,
    closing_bars: [[2, 345, 346, 344, 345.25, 250]],
  }
  const minErr = await Effect.runPromise(Effect.flip(badMinProof.source.load('2026-11-30', calendar(earlyDates))))
  expect(minErr.operation).toBe('xenon-history')

  // 4. Duplicate/unsorted calendar sessions are rejected even if caller bypasses normalizer.
  const unsorted = makeEarlyFixture()
  const unsortedCal: BrokerReadShape['marketCalendar'] = (query) =>
    calendar(earlyDates)(query).pipe(
      Effect.map((res) => ({
        ...res,
        value: {
          ...res.value,
          providerSessions: [...res.value.providerSessions].reverse(),
        },
      })),
    )
  const orderErr = await Effect.runPromise(Effect.flip(unsorted.source.load('2026-11-30', unsortedCal)))
  expect(orderErr.operation).toBe('xenon-history')

  // 5. Canonical calendar with an out-of-order session strictly before the last-10 slice must fail closed before ClickHouse.
  const preSliceDates = ['2026-11-11', '2026-11-12', ...earlyDates]
  let preSliceReads = 0
  const preSliceSql = Object.assign(
    (strings: TemplateStringsArray) => {
      if (!strings.join('?').includes('FROM signal.intraday_bars_1m_v2')) return {}
      preSliceReads++
      return Effect.succeed(makeEarlyFixture().rows)
    },
    { param: (type: string, value: unknown) => ({ type, value }) },
  ) as unknown as ClickhouseClient.ClickhouseClient
  const preSliceSource = makeXenonHistorySource(preSliceSql)
  const preSliceCal: BrokerReadShape['marketCalendar'] = (query) =>
    calendar(preSliceDates)(query).pipe(
      Effect.map((res) => {
        const providerSessions = [
          res.value.providerSessions[1]!,
          res.value.providerSessions[0]!,
          ...res.value.providerSessions.slice(2),
        ]
        const sessions = [res.value.sessions[1]!, res.value.sessions[0]!, ...res.value.sessions.slice(2)]
        const { normalizedResponseHash: _oldHash, ...rest } = res.value
        const material = {
          ...rest,
          providerSessions,
          sessions,
        }
        return {
          ...res,
          value: {
            ...material,
            normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(material)),
          },
        }
      }),
    )
  const preSliceErr = await Effect.runPromise(Effect.flip(preSliceSource.load('2026-11-30', preSliceCal)))
  expect(preSliceErr.operation).toBe('xenon-history')
  expect(preSliceReads).toBe(0)
})

test('Xenon shares completed prior-session history across replicas via Valkey with identical canonical hash and 24h TTL', async () => {
  const shared = valkeyFixture()
  const recordedPuts: Array<{ readonly key: string; readonly ttlMs: number; readonly bytes: number }> = []
  const trackedCache: ValkeyCache['Service'] = {
    ...shared.cache,
    put: (input) => {
      recordedPuts.push({ key: input.key, ttlMs: input.ttlMs, bytes: input.value.length })
      return shared.cache.put(input)
    },
  }

  const replicaA = fixture({ valkeyCache: trackedCache })
  const replicaB = fixture({ valkeyCache: trackedCache })
  const baseline = fixture()

  // Valkey miss on replica A queries ClickHouse, populates Valkey with deterministic key & 24h TTL, and matches baseline.
  const fromA = await Effect.runPromise(replicaA.source.load('2026-12-10', calendar()))
  const fromBaseline = await Effect.runPromise(baseline.source.load('2026-12-10', calendar()))
  expect(replicaA.reads()).toBe(1)
  expect(recordedPuts).toHaveLength(1)
  const expectedKey = xenonHistoryCacheKey('2026-12-10', priorSessionWindows())
  expect(recordedPuts[0]?.key).toBe(expectedKey)
  expect(recordedPuts[0]?.ttlMs).toBe(xenonHistoryValkeyTtlMs)
  expect(fromA).toEqual(fromBaseline)
  expect(Result.getOrThrow(canonicalHashV1Result(fromA))).toBe(Result.getOrThrow(canonicalHashV1Result(fromBaseline)))

  // Valkey hit on cold replica B avoids ClickHouse completely and returns byte-identical frozen history.
  const fromB = await Effect.runPromise(replicaB.source.load('2026-12-10', calendar()))
  expect(replicaB.reads()).toBe(0)
  expect(fromB).toEqual(fromA)
  expect(Object.isFrozen(fromB)).toBe(true)
  expect(Result.getOrThrow(canonicalHashV1Result(fromB))).toBe(Result.getOrThrow(canonicalHashV1Result(fromA)))

  // Subsequent load on replica B hits local RAM cache without even reading Valkey again.
  const fromBRepeat = await Effect.runPromise(replicaB.source.load('2026-12-10', calendar()))
  expect(fromBRepeat).toBe(fromB)
  expect(replicaB.reads()).toBe(0)

  // forceRefresh bypasses Valkey read, re-queries ClickHouse, and updates Valkey for other replicas.
  const nvdaIdx = replicaA.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'NVDA')
  const nvdaRow = replicaA.rows[nvdaIdx]!
  replicaA.rows[nvdaIdx] = {
    ...nvdaRow,
    close: 346.5,
    closing_bars: [
      [2, 345, 346, 344, 345, 250],
      [1, 345, 347, 344, 346.5, 500],
    ],
  }
  const refreshed = await Effect.runPromise(replicaA.source.prewarm!('2026-12-10', calendar(), { forceRefresh: true }))
  expect(refreshed.status).toBe('warmed')
  expect(replicaA.reads()).toBe(2)
  expect(recordedPuts).toHaveLength(2)

  const replicaC = fixture({ valkeyCache: trackedCache })
  const fromC = await Effect.runPromise(replicaC.source.load('2026-12-10', calendar()))
  expect(replicaC.reads()).toBe(0)
  expect(fromC.at(-1)?.symbols['NVDA']?.close).toBe(346.5)
})

test('Xenon fails open to ClickHouse on Valkey read error, corrupt payload, mismatched dates, or write error', async () => {
  // 1. Valkey read + write errors fail open cleanly to ClickHouse.
  const failingCache: ValkeyCache['Service'] = {
    get: () =>
      Effect.fail(
        new ValkeyCacheError({
          operation: 'get',
          category: ValkeyFailureCategory.Transport,
          message: 'Valkey unavailable',
        }),
      ),
    getVersioned: () => Effect.succeed({ _tag: 'Missing' }),
    existsAll: () => Effect.succeed(false),
    put: () =>
      Effect.fail(
        new ValkeyCacheError({
          operation: 'put',
          category: ValkeyFailureCategory.ReplicaAcknowledgement,
          message: 'Valkey write unavailable',
        }),
      ),
    putAll: () => Effect.void,
    remove: () => Effect.void,
  }
  const outage = fixture({ valkeyCache: failingCache })
  const loadedOnOutage = await Effect.runPromise(outage.source.load('2026-12-10', calendar()))
  expect(loadedOnOutage).toHaveLength(10)
  expect(outage.reads()).toBe(1)

  // 2. Corrupt JSON in Valkey fails open to ClickHouse and repairs the key.
  const shared = valkeyFixture()
  const key = xenonHistoryCacheKey('2026-12-10', priorSessionWindows())
  await Effect.runPromise(shared.cache.put({ key, value: '{not-valid-json', ttlMs: 60_000 }))
  const corrupt = fixture({ valkeyCache: shared.cache })
  const repaired = await Effect.runPromise(corrupt.source.load('2026-12-10', calendar()))
  expect(repaired).toHaveLength(10)
  expect(corrupt.reads()).toBe(1)

  // 3. Schema-invalid or mismatched envelope in Valkey fails open to ClickHouse.
  await Effect.runPromise(
    shared.cache.put({
      key,
      value: JSON.stringify({
        schemaVersion: 'bayn.xenon-history-cache.v1',
        sessionDate: '2026-12-11',
        priorSessions: priorSessionWindows(),
        symbolsHash: 'wrong-hash',
        history: repaired,
      }),
      ttlMs: 60_000,
    }),
  )
  const mismatched = fixture({ valkeyCache: shared.cache })
  const fromCh = await Effect.runPromise(mismatched.source.load('2026-12-10', calendar()))
  expect(fromCh).toEqual(repaired)
  expect(mismatched.reads()).toBe(1)

  // 4. Subsequent cold replica now hits the repaired Valkey entry.
  const afterRepair = fixture({ valkeyCache: shared.cache })
  const fromValkey = await Effect.runPromise(afterRepair.source.load('2026-12-10', calendar()))
  expect(afterRepair.reads()).toBe(0)
  expect(fromValkey).toEqual(repaired)
})

test('ClickhouseXenonHistoryLive automatically consumes ValkeyCache when layered via Layer.provideMerge', async () => {
  const shared = valkeyFixture()
  const writer = fixture({ valkeyCache: shared.cache })
  const expected = await Effect.runPromise(writer.source.load('2026-12-10', calendar()))
  expect(writer.reads()).toBe(1)

  const reader = fixture()
  const layer = ClickhouseXenonHistoryLive.pipe(
    Layer.provide(
      Layer.succeed(
        ClickhouseClient.ClickhouseClient,
        reader.sql as unknown as typeof ClickhouseClient.ClickhouseClient.Service,
      ),
    ),
    Layer.provideMerge(Layer.succeed(ValkeyCache, shared.cache)),
  )
  const actual = await Effect.runPromise(
    XenonHistorySource.pipe(
      Effect.flatMap((source) => source.load('2026-12-10', calendar())),
      Effect.provide(layer),
    ),
  )
  expect(reader.reads()).toBe(0)
  expect(actual).toEqual(expected)
  const key = xenonHistoryCacheKey('2026-12-10', priorSessionWindows())
  expect(Option.isSome(await Effect.runPromise(shared.cache.get(key)))).toBe(true)
})

test('Xenon repairs mutated cached Valkey envelopes from ClickHouse and subsequent healthy replicas reuse', async () => {
  const shared = valkeyFixture()
  const writer = fixture({ valkeyCache: shared.cache })
  const expected = await Effect.runPromise(writer.source.load('2026-12-10', calendar()))
  expect(writer.reads()).toBe(1)
  const expectedHash = Result.getOrThrow(canonicalHashV1Result(expected))
  const key = xenonHistoryCacheKey('2026-12-10', priorSessionWindows())
  const rawOption = await Effect.runPromise(shared.cache.get(key))
  expect(Option.isSome(rawOption)).toBe(true)
  const raw = Option.getOrThrow(rawOption)

  type CachedEnvelope = {
    history: Array<{
      sessionDate: string
      symbols: Record<string, { open?: number; close: number; rangeBps: number; volume: number; closingBars?: unknown }>
    }>
    priorSessions: Array<{ date: string; openAt: string; closeAt: string }>
  }

  const mutations: Array<{ readonly name: string; readonly mutate: (envelope: CachedEnvelope) => void }> = [
    {
      name: 'delete NVDA',
      mutate: (envelope) => {
        delete envelope.history.at(-1)!.symbols['NVDA']
      },
    },
    {
      name: 'add extra symbol XYZ',
      mutate: (envelope) => {
        const latestSymbols = envelope.history.at(-1)!.symbols
        latestSymbols['XYZ'] = { ...latestSymbols['NVDA']! }
      },
    },
    {
      name: 'add 100 to NVDA.close with closingBars unchanged',
      mutate: (envelope) => {
        envelope.history.at(-1)!.symbols['NVDA']!.close += 100
      },
    },
    {
      name: 'remove every latest closingBars',
      mutate: (envelope) => {
        const latestSymbols = envelope.history.at(-1)!.symbols
        for (const entry of Object.values(latestSymbols)) {
          delete entry.closingBars
        }
      },
    },
  ]

  for (const { name, mutate } of mutations) {
    const mutated = JSON.parse(raw) as CachedEnvelope
    mutate(mutated)
    await Effect.runPromise(shared.cache.put({ key, value: JSON.stringify(mutated), ttlMs: xenonHistoryValkeyTtlMs }))

    const coldReplica = fixture({ valkeyCache: shared.cache })
    const recovered = await Effect.runPromise(coldReplica.source.load('2026-12-10', calendar()))
    expect(coldReplica.reads(), name).toBe(1)
    expect(Result.getOrThrow(canonicalHashV1Result(recovered)), name).toBe(expectedHash)
    expect(recovered, name).toEqual(expected)

    const nextReplica = fixture({ valkeyCache: shared.cache })
    const reused = await Effect.runPromise(nextReplica.source.load('2026-12-10', calendar()))
    expect(nextReplica.reads(), name).toBe(0)
    expect(Result.getOrThrow(canonicalHashV1Result(reused)), name).toBe(expectedHash)
    expect(reused, name).toEqual(expected)
  }
})

test('Xenon preserves valid sparse IEX latest-session history across Valkey cache', async () => {
  const shared = valkeyFixture()
  const writer = fixture({ valkeyCache: shared.cache })
  const idx = writer.rows.findIndex((row) => row.session_date === '2026-12-09' && row.symbol === 'COHR')
  if (idx < 0) throw new Error('Expected COHR row on latest session')
  const original = writer.rows[idx]!
  writer.rows[idx] = {
    ...original,
    close: 344.8,
    first_bar_ts: original.first_bar_ts + 120,
    last_bar_ts: original.last_bar_ts - 60,
    bar_count: original.bar_count - 3,
    closing_bars: [
      [3, 344, 345, 343.5, 344.5, 180],
      [2, 344.5, 345.1, 344.2, 344.8, 250],
    ],
  }

  const expected = await Effect.runPromise(writer.source.load('2026-12-10', calendar()))
  expect(writer.reads()).toBe(1)
  expect(expected.at(-1)?.symbols['COHR']?.open).toBeUndefined()
  expect(expected.at(-1)?.symbols['COHR']?.closingBars).toBeUndefined()
  expect(expected.at(-1)?.symbols['NVDA']?.closingBars).toEqual(writer.rows.at(-1)?.closing_bars)

  const reader = fixture({ valkeyCache: shared.cache })
  const fromValkey = await Effect.runPromise(reader.source.load('2026-12-10', calendar()))
  expect(reader.reads()).toBe(0)
  expect(Result.getOrThrow(canonicalHashV1Result(fromValkey))).toBe(Result.getOrThrow(canonicalHashV1Result(expected)))
  expect(fromValkey.at(-1)?.symbols['COHR']?.open).toBeUndefined()
  expect(fromValkey.at(-1)?.symbols['COHR']?.closingBars).toBeUndefined()
  expect(fromValkey.at(-1)?.symbols['NVDA']?.closingBars).toEqual(writer.rows.at(-1)?.closing_bars)
})

test('Xenon binds prior session open/close boundaries in Valkey cache key and envelope validation', async () => {
  const regularKey = xenonHistoryCacheKey('2026-12-10', priorSessionWindows())
  const earlyCloseKey = xenonHistoryCacheKey(
    '2026-12-10',
    priorSessionWindows(dates.slice(-10), { '2026-12-09': { closeAt: '2026-12-09T18:00:00.000Z' } }),
  )
  const lateOpenKey = xenonHistoryCacheKey(
    '2026-12-10',
    priorSessionWindows(dates.slice(-10), { '2026-12-08': { openAt: '2026-12-08T15:00:00.000Z' } }),
  )
  const shiftedMidSessionKey = xenonHistoryCacheKey(
    '2026-12-10',
    priorSessionWindows(dates.slice(-10), { '2026-11-27': { closeAt: '2026-11-27T21:00:00.000Z' } }),
  )
  expect(earlyCloseKey).not.toBe(regularKey)
  expect(lateOpenKey).not.toBe(regularKey)
  expect(shiftedMidSessionKey).not.toBe(regularKey)

  // End-to-end: writer caches regular close (16:00 ET on 2026-12-09); a replica whose calendar
  // reports early close (13:00 ET on 2026-12-09) must miss Valkey and load from ClickHouse.
  const shared = valkeyFixture()
  const regularWriter = fixture({ valkeyCache: shared.cache })
  const regularHistory = await Effect.runPromise(regularWriter.source.load('2026-12-10', calendar()))
  expect(regularWriter.reads()).toBe(1)

  const earlyCloseCalendar: BrokerReadShape['marketCalendar'] = (query) => {
    const sessions = Result.getOrThrow(
      decodeMarketCalendar(
        dates.map((date) => ({
          date,
          open: '09:30',
          close: date === '2026-11-27' || date === '2026-12-09' ? '13:00' : '16:00',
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
  const earlyCloseReplica = fixture({ valkeyCache: shared.cache })
  const earlyCloseSec = Date.parse('2026-12-09T18:00:00Z') / 1000
  const openSec = Date.parse('2026-12-09T14:30:00Z') / 1000
  for (let i = 0; i < earlyCloseReplica.rows.length; i++) {
    const row = earlyCloseReplica.rows[i]!
    if (row.session_date === '2026-12-09') {
      earlyCloseReplica.rows[i] = {
        ...row,
        close: 340.5,
        last_bar_ts: earlyCloseSec - 60,
        bar_count: (earlyCloseSec - openSec) / 60,
        closing_bars: [
          [2, 340, 341, 339.5, 340.25, 250],
          [1, 340.25, 341, 340, 340.5, 500],
        ],
      }
    }
  }
  const earlyHistory = await Effect.runPromise(earlyCloseReplica.source.load('2026-12-10', earlyCloseCalendar))
  expect(earlyCloseReplica.reads()).toBe(1)
  expect(earlyHistory.at(-1)?.symbols['NVDA']?.close).toBe(340.5)
  expect(Result.getOrThrow(canonicalHashV1Result(earlyHistory))).not.toBe(
    Result.getOrThrow(canonicalHashV1Result(regularHistory)),
  )

  // Envelope mismatch: mutating priorSessions[1].closeAt inside a valid-key envelope triggers
  // ClickHouse refresh and repairs Valkey for the next healthy replica.
  const rawRegular = Option.getOrThrow(await Effect.runPromise(shared.cache.get(regularKey)))
  const mutatedBoundary = JSON.parse(rawRegular) as {
    priorSessions: Array<{ date: string; openAt: string; closeAt: string }>
  }
  mutatedBoundary.priorSessions[1]!.closeAt = '2026-11-27T21:00:00.000Z'
  await Effect.runPromise(
    shared.cache.put({ key: regularKey, value: JSON.stringify(mutatedBoundary), ttlMs: xenonHistoryValkeyTtlMs }),
  )
  const expectedHash = Result.getOrThrow(canonicalHashV1Result(regularHistory))
  const boundaryRepair = fixture({ valkeyCache: shared.cache })
  const repaired = await Effect.runPromise(boundaryRepair.source.load('2026-12-10', calendar()))
  expect(boundaryRepair.reads()).toBe(1)
  expect(Result.getOrThrow(canonicalHashV1Result(repaired))).toBe(expectedHash)

  const afterRepair = fixture({ valkeyCache: shared.cache })
  const reused = await Effect.runPromise(afterRepair.source.load('2026-12-10', calendar()))
  expect(afterRepair.reads()).toBe(0)
  expect(Result.getOrThrow(canonicalHashV1Result(reused))).toBe(expectedHash)
})
