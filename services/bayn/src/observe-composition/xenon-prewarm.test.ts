import { expect, test } from 'bun:test'
import type { ClickhouseClient } from '@effect/sql-clickhouse'
import { Effect, Exit, Fiber, Layer, Result, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { makeSessionMarketCalendarRead } from '../broker/alpaca/calendar-cache'
import {
  BrokerRead,
  decodeMarketCalendar,
  decodeMarketCalendarQuery,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { makeRuntimeProvenanceResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { v52EquityMarketProfile } from '../jev/markets'
import { candidateJevProtocolV58Document, candidateJevProtocolV59Document, jevBehaviorHash } from '../jev/protocol'
import { loadXenonHistory, makeXenonHistorySource, XenonHistorySource } from '../market-data/intraday/xenon-history'
import {
  activeStrategyName,
  loadActiveStrategyProtocol,
  makeJevStrategyRuntime,
  type StrategyRuntime,
} from '../strategy'
import { makeIntradayAlphaDefinition } from '../strategy/intraday-alpha/decision'
import { loadPureEtfPolicy } from '../strategy'
import { fixtureRuntime, provenance } from '../testing/runtime-fixtures'
import {
  classifyXenonPrewarmState,
  isXenonPrewarmStrategy,
  nextXenonPrewarmDelayMs,
  runXenonHistoryPrewarmOnce,
  startXenonHistoryPrewarm,
} from './xenon-prewarm'

const tradingDates = (() => {
  const out: string[] = []
  let ms = Date.parse('2026-12-23T12:00:00Z')
  while (out.length < 34) {
    const dt = new Date(ms)
    const dow = dt.getUTCDay()
    const iso = dt.toISOString().slice(0, 10)
    if (dow !== 0 && dow !== 6 && iso !== '2026-11-26') out.push(iso)
    ms -= 86_400_000
  }
  return out.reverse()
})()

const makeCalendarReader = (onQuery?: (query: { readonly start: string; readonly end: string }) => void) =>
  ((query) => {
    onQuery?.(query)
    const filtered = tradingDates.filter((d) => d >= query.start && d <= query.end)
    const sessions = Result.getOrThrow(
      decodeMarketCalendar(
        filtered.map((date) => ({
          date,
          open: '09:30',
          close: '16:00',
          session_open: '0400',
          session_close: '2000',
        })),
      ),
    )
    return Effect.succeed({
      value: Result.getOrThrow(
        normalizeMarketCalendarResult(sessions, Result.getOrThrow(decodeMarketCalendarQuery(query))),
      ),
      evidence: { requestId: 'test', status: 200, contentHash: '0'.repeat(64), observedAt: '2026-12-21T14:00:00.000Z' },
    })
  }) as BrokerReadShape['marketCalendar']

const makeXenonV58Runtime = (): StrategyRuntime => {
  const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
  const v58Provenance = Result.getOrThrow(
    makeRuntimeProvenanceResult({
      ...provenance,
      strategy: {
        name: activeStrategyName,
        behaviorHash: jevBehaviorHash,
        parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
        parameterSchemaVersion: protocol.schemaVersion,
      },
    }),
  )
  return makeJevStrategyRuntime(protocol, v58Provenance)
}

const makeSqlFixture = (options?: {
  readonly delayMs?: (call: number) => number
  readonly failUntilCall?: number
  readonly incompleteUntilCall?: number
}) => {
  let reads = 0
  const makeRows = (sessionDate: string) => {
    const prior = tradingDates.filter((d) => d < sessionDate).slice(-30)
    return prior.flatMap((session_date, sessionIndex) => {
      const openSec = Date.parse(`${session_date}T14:30:00Z`) / 1000
      const closeSec = Date.parse(`${session_date}T21:00:00Z`) / 1000
      return v52EquityMarketProfile.candidateSymbols.map((symbol) => ({
        session_date,
        symbol,
        close: 200.5,
        range_bps: 120,
        volume: 500_000,
        first_bar_ts: openSec,
        last_bar_ts: closeSec - 60,
        bar_count: 390,
        closing_bars: session_date === prior.at(-1) ? [[1, 200, 201, 199, 200.5, 500]] : [],
        checkpoint_closes: sessionIndex >= 10 ? [[15, 200], [45, 200.5], [194, 201]] : [],
      }))
    })
  }
  let lastRangeMax = Date.parse('2026-12-18T21:00:00Z') / 1000
  const sql = Object.assign(
    (strings: TemplateStringsArray) => {
      if (!strings.join('?').includes('FROM signal.intraday_bars_1m_v2')) return {}
      reads++
      const call = reads
      const sessionDate = lastRangeMax >= Date.parse('2026-12-21T21:00:00Z') / 1000 ? '2026-12-22' : '2026-12-21'
      const delay = options?.delayMs?.(call) ?? 0
      const work = Effect.gen(function* () {
        if (delay > 0) yield* Effect.sleep(delay)
        if (options?.failUntilCall !== undefined && call <= options.failUntilCall) {
          return yield* Effect.fail(new Error('ClickHouse transient failure'))
        }
        const rows = makeRows(sessionDate)
        if (options?.incompleteUntilCall !== undefined && call <= options.incompleteUntilCall) {
          rows.pop()
        }
        return rows
      })
      return work
    },
    {
      param: (type: string, value: unknown) => {
        if (type === 'Array(UInt32)' && Array.isArray(value)) {
          lastRangeMax = Math.max(...value)
        }
        return { type, value }
      },
    },
  ) as unknown as ClickhouseClient.ClickhouseClient
  return { source: makeXenonHistorySource(sql), reads: () => reads }
}

test('isXenonPrewarmStrategy matches live Jev v58 and v59 (Xenon v2d)', () => {
  expect(isXenonPrewarmStrategy(makeXenonV58Runtime())).toBe(true)
  const v58Runtime = makeJevStrategyRuntime(
    candidateJevProtocolV58Document,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV58Document)),
          parameterSchemaVersion: candidateJevProtocolV58Document.schemaVersion,
        },
      }),
    ),
  )
  const v59Runtime = makeJevStrategyRuntime(
    candidateJevProtocolV59Document,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV59Document)),
          parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
        },
      }),
    ),
  )
  expect(isXenonPrewarmStrategy(v58Runtime)).toBe(true)
  expect(isXenonPrewarmStrategy(v59Runtime)).toBe(true)
  expect(isXenonPrewarmStrategy(fixtureRuntime)).toBe(false)
  const alphaPolicy = Result.getOrThrow(loadPureEtfPolicy())
  const alphaRuntime: StrategyRuntime = {
    definition: makeIntradayAlphaDefinition(alphaPolicy),
    provenance,
  }
  expect(isXenonPrewarmStrategy(alphaRuntime)).toBe(false)
})

test('pre-open warming populates Xenon history and preserves makeSessionMarketCalendarRead forward cache slot', async () => {
  const f = makeSqlFixture()
  const queriedRanges: { readonly start: string; readonly end: string }[] = []
  const rawCalendar = makeCalendarReader((query) => queriedRanges.push(query))

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-21T14:15:00.000Z'))
      const cachedForward = yield* makeSessionMarketCalendarRead(rawCalendar)
      const brokerRead = {
        marketCalendar: cachedForward.read,
        projection: { fresh: { marketCalendar: rawCalendar } },
      } as unknown as BrokerReadShape

      const env = Layer.mergeAll(Layer.succeed(XenonHistorySource, f.source), Layer.succeed(BrokerRead, brokerRead))

      const first = yield* runXenonHistoryPrewarmOnce().pipe(Effect.provide(env))
      expect(first._tag).toBe('Warmed')
      if (first._tag !== 'Warmed') throw new Error('Expected Warmed')
      expect(first.sessionDate).toBe('2026-12-21')
      expect(first.outcome.sessionCount).toBe(20)
      expect(first.outcome.symbolCount).toBe(17)
      expect(f.reads()).toBe(1)

      // Forward calendar query must still be a cache hit (lookback used projection.fresh).
      const beforeForwardCheck = queriedRanges.length
      yield* brokerRead.marketCalendar({ start: '2026-12-21', end: '2027-01-20' })
      expect(queriedRanges.length).toBe(beforeForwardCheck)

      // Hot-path load at 09:31:02 ET (14:31:02Z) performs zero ClickHouse and zero calendar reads.
      yield* TestClock.setTime(Date.parse('2026-12-21T14:31:02.000Z'))
      const beforeHotPath = queriedRanges.length
      const loaded = yield* loadXenonHistory('2026-12-21').pipe(Effect.provide(env))
      expect(loaded).toHaveLength(20)
      expect(loaded.at(-1)?.symbols['AAPL']?.closingBars).toEqual([[1, 200, 201, 199, 200.5, 500]])
      expect(f.reads()).toBe(1)
      expect(queriedRanges.length).toBe(beforeHotPath)

      return first
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.sessionOpenAt).toBe('2026-12-21T14:30:00.000Z')
})

test('runXenonHistoryPrewarmOnce defers rollover until post-close settle and refreshes once pre-open', async () => {
  const f = makeSqlFixture()
  const rawCalendar = makeCalendarReader()
  const brokerRead = {
    marketCalendar: rawCalendar,
    projection: { fresh: { marketCalendar: rawCalendar } },
  } as unknown as BrokerReadShape
  const env = Layer.mergeAll(Layer.succeed(XenonHistorySource, f.source), Layer.succeed(BrokerRead, brokerRead))

  await Effect.runPromise(
    Effect.gen(function* () {
      const verifiedPreOpenSessions = new Set<string>()
      const opts = {
        postCloseSettleMs: 5 * 60_000,
        preOpenVerifyLeadMs: 10 * 60_000,
        verifiedPreOpenSessions,
      }

      // Initial prewarm at 14:15:00Z (09:15 ET) — before the 10m pre-open verify window (14:20Z).
      yield* TestClock.setTime(Date.parse('2026-12-21T14:15:00.000Z'))
      const earlyMorning = yield* runXenonHistoryPrewarmOnce(opts).pipe(Effect.provide(env))
      expect(earlyMorning._tag).toBe('Warmed')
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-21')
      expect(verifiedPreOpenSessions.has('2026-12-21')).toBe(false)
      expect(f.reads()).toBe(1)

      // 5s after 16:00 ET close (21:00:05Z), updatedBars publication is still settling -> defer rollover.
      yield* TestClock.setTime(Date.parse('2026-12-21T21:00:05.000Z'))
      const deferred = yield* runXenonHistoryPrewarmOnce(opts).pipe(Effect.provide(env))
      expect(deferred._tag).toBe('Deferred')
      if (deferred._tag === 'Deferred') {
        expect(deferred.sessionDate).toBe('2026-12-22')
        expect(deferred.readyAtMs).toBe(Date.parse('2026-12-21T21:05:00.000Z'))
      }
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-21')
      expect(f.reads()).toBe(1)

      // Once the 5m post-close settle window elapses, rollover warms 2026-12-22 (not yet pre-open verified).
      yield* TestClock.setTime(Date.parse('2026-12-21T21:05:05.000Z'))
      const eveningWarm = yield* runXenonHistoryPrewarmOnce(opts).pipe(Effect.provide(env))
      expect(eveningWarm._tag).toBe('Warmed')
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-22')
      expect(verifiedPreOpenSessions.has('2026-12-22')).toBe(false)
      expect(f.reads()).toBe(2)

      // Next morning inside the 10m pre-open verify window (14:20Z): forces ONE refresh for overnight corrections.
      yield* TestClock.setTime(Date.parse('2026-12-22T14:20:00.000Z'))
      const preOpenRefresh = yield* runXenonHistoryPrewarmOnce(opts).pipe(Effect.provide(env))
      expect(preOpenRefresh._tag).toBe('Warmed')
      expect(verifiedPreOpenSessions.has('2026-12-22')).toBe(true)
      expect(f.reads()).toBe(3)

      // Subsequent check in the same pre-open window returns AlreadyWarm with zero extra queries.
      yield* TestClock.setTime(Date.parse('2026-12-22T14:25:00.000Z'))
      const steadyWarm = yield* runXenonHistoryPrewarmOnce(opts).pipe(Effect.provide(env))
      expect(steadyWarm._tag).toBe('AlreadyWarm')
      expect(f.reads()).toBe(3)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test('startXenonHistoryPrewarm runs scoped, rolls over after post-close settle, and stops on scope close', async () => {
  const f = makeSqlFixture()
  const rawCalendar = makeCalendarReader()
  const brokerRead = {
    marketCalendar: rawCalendar,
    projection: { fresh: { marketCalendar: rawCalendar } },
  } as unknown as BrokerReadShape
  const env = Layer.mergeAll(Layer.succeed(XenonHistorySource, f.source), Layer.succeed(BrokerRead, brokerRead))

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-21T14:15:00.000Z'))
      const scope = yield* Scope.make()
      yield* startXenonHistoryPrewarm(makeXenonV58Runtime(), {
        pollIntervalMs: 5 * 60_000,
        retryDelayMs: 60_000,
        preOpenVerifyLeadMs: 10 * 60_000,
        postCloseSettleMs: 5 * 60_000,
      }).pipe(Effect.provide(env), Scope.provide(scope))

      yield* TestClock.adjust('1 second')
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-21')
      expect(f.reads()).toBe(1)

      // Advance past 16:00 ET close + 5m settle window:
      // 1) 14:15Z initial warm (2026-12-21)
      // 2) 14:20Z forced pre-open refresh (2026-12-21)
      // 3) 21:00Z deferred until 21:05Z settle -> rollover warm (2026-12-22)
      yield* TestClock.setTime(Date.parse('2026-12-21T21:05:05.000Z'))
      yield* TestClock.adjust('5 minutes')
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-22')
      expect(f.reads()).toBe(3)

      // Closing scope halts the loop cleanly.
      yield* Scope.close(scope, Exit.void)
      const afterCloseReads = f.reads()
      yield* TestClock.adjust('15 minutes')
      expect(f.reads()).toBe(afterCloseReads)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test('runXenonHistoryPrewarmOnce bounds hanging queries with timeout, avoids cache poisoning, and allows fallback', async () => {
  const f = makeSqlFixture({
    delayMs: (call) => (call === 1 ? 30_000 : 0),
    incompleteUntilCall: 2,
  })
  const rawCalendar = makeCalendarReader()
  const brokerRead = {
    marketCalendar: rawCalendar,
    projection: { fresh: { marketCalendar: rawCalendar } },
  } as unknown as BrokerReadShape
  const env = Layer.mergeAll(Layer.succeed(XenonHistorySource, f.source), Layer.succeed(BrokerRead, brokerRead))

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-21T14:10:00.000Z'))

      // Attempt 1 hangs beyond timeout: bounded timeout result, cache remains empty.
      const fiber = yield* runXenonHistoryPrewarmOnce({ attemptTimeoutMs: 5_000 }).pipe(
        Effect.provide(env),
        Effect.forkChild,
      )
      yield* TestClock.adjust('5 seconds')
      const timedOut = yield* Fiber.await(fiber)
      expect(timedOut._tag).toBe('Success')
      if (timedOut._tag === 'Success') {
        expect(timedOut.value._tag).toBe('Failed')
        if (timedOut.value._tag === 'Failed') {
          expect(timedOut.value.reason).toBe('timeout')
          expect(timedOut.value.sessionDate).toBe('2026-12-21')
        }
      }
      expect(f.source.cachedSessionDate?.()).toBeUndefined()

      // Attempt 2 returns incomplete rows: fail-closed, cache stays empty.
      const incomplete = yield* runXenonHistoryPrewarmOnce({ attemptTimeoutMs: 5_000 }).pipe(Effect.provide(env))
      expect(incomplete._tag).toBe('Failed')
      if (incomplete._tag === 'Failed') expect(incomplete.reason).toBe('load-failed')
      expect(f.source.cachedSessionDate?.()).toBeUndefined()

      // Attempt 3 succeeds via on-demand fallback loadXenonHistory.
      const recovered = yield* loadXenonHistory('2026-12-21').pipe(Effect.provide(env))
      expect(recovered).toHaveLength(20)
      expect(f.source.cachedSessionDate?.()).toBe('2026-12-21')

      // Repeat prewarm confirms AlreadyWarm without issuing another query.
      const warm = yield* runXenonHistoryPrewarmOnce({ attemptTimeoutMs: 5_000 }).pipe(Effect.provide(env))
      expect(warm._tag).toBe('AlreadyWarm')
      expect(f.reads()).toBe(3)
    }).pipe(Effect.provide(TestClock.layer())),
  )
})

test('nextXenonPrewarmDelayMs schedules pre-open readiness check, post-close rollover, and retry cadence', () => {
  const session = {
    _tag: 'Warmed' as const,
    sessionDate: '2026-12-21',
    sessionOpenAt: '2026-12-21T14:30:00.000Z',
    sessionCloseAt: '2026-12-21T21:00:00.000Z',
    outcome: {
      sessionDate: '2026-12-21',
      status: 'warmed' as const,
      firstPriorSessionDate: '2026-12-07',
      lastPriorSessionDate: '2026-12-18',
      sessionCount: 10,
      symbolCount: 17,
      calendarMs: 1,
      queryMs: 2,
      decodeMs: 1,
      totalMs: 4,
    },
  }
  expect(nextXenonPrewarmDelayMs({ _tag: 'Skipped', reason: 'strategy-not-xenon' }, 0)).toBeUndefined()
  expect(nextXenonPrewarmDelayMs({ _tag: 'Failed', reason: 'load-failed', message: 'boom' }, 0)).toBe(60_000)
  // Deferred waits until prior session bar publication settle timestamp.
  expect(
    nextXenonPrewarmDelayMs(
      {
        _tag: 'Deferred',
        sessionDate: '2026-12-22',
        sessionOpenAt: '2026-12-22T14:30:00.000Z',
        sessionCloseAt: '2026-12-22T21:00:00.000Z',
        readyAtMs: Date.parse('2026-12-21T21:05:00.000Z'),
        reason: 'prior-session-settling',
      },
      Date.parse('2026-12-21T21:01:00.000Z'),
    ),
  ).toBe(240_000)
  // 2 minutes before pre-open verify mark (14:20Z) -> wake at 14:20Z.
  expect(nextXenonPrewarmDelayMs(session, Date.parse('2026-12-21T14:18:00.000Z'))).toBe(120_000)
  // Well before open -> capped by 5m poll interval.
  expect(nextXenonPrewarmDelayMs(session, Date.parse('2026-12-21T13:00:00.000Z'))).toBe(300_000)
  // 30s before close -> wait until 5m post-close settle (330s), capped by 5m poll interval (300s).
  expect(nextXenonPrewarmDelayMs(session, Date.parse('2026-12-21T20:59:30.000Z'))).toBe(300_000)
  // Past session close -> wait retryDelayMs (60s) to roll over.
  expect(
    nextXenonPrewarmDelayMs(session, Date.parse('2026-12-21T21:04:30.000Z'), { pollIntervalMs: 10 * 60_000 }),
  ).toBe(60_000)
})

test('classifyXenonPrewarmState surfaces DegradedStaleAtOpen instead of silent AlreadyWarm', () => {
  expect(
    classifyXenonPrewarmState({
      alreadyCached: true,
      inPreOpenVerifyWindow: false,
      openReached: true,
      verifiedForSession: false,
    }),
  ).toBe('DegradedStaleAtOpen')
  expect(
    classifyXenonPrewarmState({
      alreadyCached: true,
      inPreOpenVerifyWindow: false,
      openReached: true,
      verifiedForSession: true,
    }),
  ).toBe('VerifiedForSession')
  expect(
    classifyXenonPrewarmState({
      alreadyCached: true,
      inPreOpenVerifyWindow: true,
      openReached: false,
      verifiedForSession: false,
    }),
  ).toBe('VerifyingPreOpen')
  expect(
    classifyXenonPrewarmState({
      alreadyCached: false,
      inPreOpenVerifyWindow: false,
      openReached: true,
      verifiedForSession: false,
    }),
  ).toBe('Idle')
  expect(
    classifyXenonPrewarmState({
      alreadyCached: true,
      inPreOpenVerifyWindow: false,
      openReached: false,
      verifiedForSession: false,
    }),
  ).toBe('WarmedUnverified')
})
