import { ClickhouseClient } from '@effect/sql-clickhouse'
import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from 'effect'

import { BrokerRead, type BrokerReadShape } from '../../broker/alpaca/model'
import { OperationalError, operationalError, retryableOperationalError } from '../../errors'
import { freezeEvidence } from '../../immutable-evidence'
import { v52EquityMarketProfile as market } from '../../jev/markets'
import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import {
  ClosingMinuteSchema,
  openingContextMinutes,
  XenonHistorySchema,
  type XenonHistory,
} from '../../jev/xenon-history'
import { marketHoursAreCanonical, regularEquitySessions } from '../../market-hours'
import { IsoDateSchema, PositiveFiniteSchema, SymbolSchema, strictParseOptions } from '../../schemas'
import { summarizePriorSessionExpectancy } from '../../strategy/xenon-intraday-core/observed-ranking'
import type { XenonCluster } from '../../strategy/xenon-intraday-core/signals'
import { withObservedStage } from '../../telemetry'
import { utcInstantFromEpochMillis } from '../../time'
import { pureEtfFullSessionMinimumBars } from './trailing-baseline'

const historyLookback = 20
const atrWarmupSessions = 10
const totalQuerySessions = historyLookback + atrWarmupSessions
const minimumSessionBoundarySymbols = Math.ceil(market.candidateSymbols.length / 2)
const maxSymbolOpenGapSeconds = 5 * 60
const candidateSymbolMetas: readonly {
  readonly symbol: (typeof market.candidateSymbols)[number]
  readonly cluster: XenonCluster
  readonly candidateSymbol: true
}[] = market.candidateSymbols.map((symbol) => ({
  symbol,
  cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  candidateSymbol: true,
}))

const CheckpointCloseSchema = Schema.Tuple([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(390)),
  PositiveFiniteSchema,
])

const rowSchema = Schema.Struct({
  session_date: IsoDateSchema,
  symbol: SymbolSchema,
  close: PositiveFiniteSchema,
  range_bps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  volume: PositiveFiniteSchema,
  first_bar_ts: Schema.Int.check(Schema.isGreaterThan(0)),
  last_bar_ts: Schema.Int.check(Schema.isGreaterThan(0)),
  bar_count: Schema.Int.check(Schema.isGreaterThan(0)),
  closing_bars: Schema.Array(ClosingMinuteSchema),
  checkpoint_closes: Schema.Array(CheckpointCloseSchema),
})

const medianFinite = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const hi = sorted[mid]
  if (hi === undefined) return null
  if (sorted.length % 2 === 1) return hi
  const lo = sorted[mid - 1]
  return lo === undefined ? hi : 0.5 * (lo + hi)
}

const unavailable = (message: string, cause?: unknown) =>
  retryableOperationalError({ component: 'market-data', operation: 'xenon-history', message, cause })

export interface XenonHistoryPrewarmOutcome {
  readonly sessionDate: string
  readonly status: 'already-warm' | 'warmed'
  readonly firstPriorSessionDate: string
  readonly lastPriorSessionDate: string
  readonly sessionCount: number
  readonly symbolCount: number
  readonly calendarMs: number
  readonly queryMs: number
  readonly decodeMs: number
  readonly totalMs: number
}

const alreadyWarmOutcome = (sessionDate: string, history: XenonHistory): XenonHistoryPrewarmOutcome => ({
  sessionDate,
  status: 'already-warm',
  firstPriorSessionDate: history[0]?.sessionDate ?? '',
  lastPriorSessionDate: history.at(-1)?.sessionDate ?? '',
  sessionCount: history.length,
  symbolCount: market.candidateSymbols.length,
  calendarMs: 0,
  queryMs: 0,
  decodeMs: 0,
  totalMs: 0,
})

export interface XenonHistoryPrewarmOptions {
  readonly forceRefresh?: boolean
}

export class XenonHistorySource extends Context.Service<
  XenonHistorySource,
  {
    readonly load: (
      sessionDate: string,
      marketCalendar: BrokerReadShape['marketCalendar'],
    ) => Effect.Effect<XenonHistory, OperationalError>
    readonly cachedSessionDate?: () => string | undefined
    readonly prewarm?: (
      sessionDate: string,
      marketCalendar: BrokerReadShape['marketCalendar'],
      options?: XenonHistoryPrewarmOptions,
    ) => Effect.Effect<XenonHistoryPrewarmOutcome, OperationalError>
  }
>()('@proompteng/bayn/market-data/XenonHistorySource') {}

export const makeXenonHistorySource = (sql: ClickhouseClient.ClickhouseClient): XenonHistorySource['Service'] => {
  const lock = Semaphore.makeUnsafe(1)
  let cached: { readonly sessionDate: string; readonly history: XenonHistory } | undefined

  const loadWithMetrics = (
    sessionDate: string,
    marketCalendar: BrokerReadShape['marketCalendar'],
    forceRefresh = false,
  ): Effect.Effect<
    { readonly history: XenonHistory; readonly outcome: XenonHistoryPrewarmOutcome },
    OperationalError
  > =>
    Effect.suspend(() => {
      // Lock-free fast path: cached history is deeply frozen and immutable per sessionDate.
      if (!forceRefresh && cached?.sessionDate === sessionDate) {
        return Effect.succeed({
          history: cached.history,
          outcome: alreadyWarmOutcome(sessionDate, cached.history),
        })
      }
      return lock.withPermits(1)(
        Effect.gen(function* () {
          if (!forceRefresh && cached?.sessionDate === sessionDate) {
            return {
              history: cached.history,
              outcome: alreadyWarmOutcome(sessionDate, cached.history),
            }
          }
          return yield* Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis
            const date = yield* Schema.decodeUnknownEffect(IsoDateSchema)(sessionDate)
            const recentQuery = {
              start: utcInstantFromEpochMillis(Date.parse(date) - 30 * 86_400_000).slice(0, 10),
              end: utcInstantFromEpochMillis(Date.parse(date) - 86_400_000).slice(0, 10),
            }
            const earlierQuery = {
              start: utcInstantFromEpochMillis(Date.parse(date) - 60 * 86_400_000).slice(0, 10),
              end: utcInstantFromEpochMillis(Date.parse(date) - 31 * 86_400_000).slice(0, 10),
            }
            const [earlierCalendar, recentCalendar] = yield* Effect.all([
              marketCalendar(earlierQuery),
              marketCalendar(recentQuery),
            ])
            const earlierValue = earlierCalendar.value
            const recentValue = recentCalendar.value
            if (
              !marketHoursAreCanonical(earlierValue) ||
              !marketHoursAreCanonical(recentValue) ||
              earlierValue.requestedRange.start !== earlierQuery.start ||
              earlierValue.requestedRange.end !== earlierQuery.end ||
              recentValue.requestedRange.start !== recentQuery.start ||
              recentValue.requestedRange.end !== recentQuery.end
            )
              return yield* unavailable('Xenon requires canonical broker calendar windows for thirty prior sessions')
            const sessionByDate = new Map(
              [...regularEquitySessions(earlierValue), ...regularEquitySessions(recentValue)].map((s) => [s.date, s]),
            )
            const sessions = [...sessionByDate.values()]
              .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
              .slice(-totalQuerySessions)
            if (
              sessions.length !== totalQuerySessions ||
              sessions.some((s) => s.date < earlierQuery.start || s.date >= date)
            )
              return yield* unavailable('Xenon requires thirty prior regular sessions from the broker calendar')
            const calendarDoneAt = yield* Clock.currentTimeMillis

            const opens = sessions.map((s) => Date.parse(s.openAt) / 1000)
            const closes = sessions.map((s) => Date.parse(s.closeAt) / 1000)
            const firstHistoryOpen = opens[atrWarmupSessions]!
            const lastClose = Math.max(...closes)
            const windows = sql`arrayZip(${sql.param('Array(UInt32)', opens)}, ${sql.param('Array(UInt32)', closes)})`
            const raw = yield* sql`
              WITH minutes AS (
                SELECT symbol, coalesce(event_ts_exact, event_ts) AS ts,
                  argMax(tuple(open, high, low, close, volume),
                    tuple(coalesce(ingest_ts_exact, ingest_ts), source_partition, source_offset)) AS bar
                FROM signal.intraday_bars_1m_v2
                WHERE provider = 'alpaca' AND feed = ${sql.param('String', market.feed)}
                  AND source_topic = ${sql.param('String', market.sourceTopics.bars)}
                  AND universe_id = ${sql.param('String', market.universeId)} AND is_final = 1
                  AND has(${sql.param('Array(String)', [...market.candidateSymbols])}, symbol)
                  AND event_ts >= toDateTime(${sql.param('UInt32', Math.min(...opens))})
                  AND event_ts < toDateTime(${sql.param('UInt32', Math.max(...closes))})
                  AND arrayExists(w -> toUnixTimestamp(ts) >= w.1 AND toUnixTimestamp(ts) < w.2, ${windows})
                GROUP BY symbol, ts
              ),
              indexed AS (
                SELECT symbol, ts, bar,
                  arrayFirst(w -> toUnixTimestamp(ts) >= w.1 AND toUnixTimestamp(ts) < w.2, ${windows}) AS win
                FROM minutes
              )
              SELECT symbol, toString(toDate(ts, 'America/New_York')) AS session_date,
                toFloat64(argMax(bar.4, ts)) AS close,
                10000 * (toFloat64(max(bar.2)) - toFloat64(min(bar.3))) / toFloat64(argMin(bar.1, ts)) AS range_bps,
                toFloat64(sum(bar.5)) AS volume,
                toUInt32(toUnixTimestamp(min(ts))) AS first_bar_ts,
                toUInt32(toUnixTimestamp(max(ts))) AS last_bar_ts,
                toUInt32(count()) AS bar_count,
                arrayReverseSort(b -> b.1, groupArrayIf(tuple(
                  toInt32((${sql.param('UInt32', lastClose)} - toUnixTimestamp(ts)) / 60),
                  toFloat64(bar.1), toFloat64(bar.2), toFloat64(bar.3), toFloat64(bar.4), toFloat64(bar.5)),
                  ts >= toDateTime(${sql.param('UInt32', lastClose - openingContextMinutes * 60)}))) AS closing_bars,
                arraySort(p -> p.1, groupArrayIf(
                  tuple(toInt32((toUnixTimestamp(ts) - win.1) / 60), toFloat64(bar.4)),
                  ts >= toDateTime(${sql.param('UInt32', firstHistoryOpen)})
                    AND toInt32((toUnixTimestamp(ts) - win.1) / 60) >= 15
                    AND (
                      toInt32((toUnixTimestamp(ts) - win.1) / 60) % 15 = 0
                      OR toInt32((toUnixTimestamp(ts) - win.1) / 60) % 15 = 14
                      OR toInt32((toUnixTimestamp(ts) - win.1) / 60) = toInt32((win.2 - win.1) / 60) - 10
                    )
                )) AS checkpoint_closes
              FROM indexed GROUP BY symbol, session_date
              HAVING count() > 0
            `
            const queryDoneAt = yield* Clock.currentTimeMillis
            const rows = yield* Schema.decodeUnknownEffect(Schema.Array(rowSchema), strictParseOptions)(raw)
            const daily = new Map(rows.map((r) => [`${r.session_date}/${r.symbol}`, r]))
            if (daily.size !== rows.length || rows.length !== totalQuerySessions * market.candidateSymbols.length)
              return yield* unavailable('Incomplete or duplicated Xenon symbol-day history')
            const days = []
            for (let sessionIndex = 0; sessionIndex < sessions.length; sessionIndex++) {
              const session = sessions[sessionIndex]!
              const openSec = Date.parse(session.openAt) / 1000
              const closeSec = Date.parse(session.closeAt) / 1000
              const durationSec = closeSec - openSec
              const totalMinutes = Math.round(durationSec / 60)
              const isHistorySession = sessionIndex >= atrWarmupSessions
              const isLatestSession = sessionIndex === sessions.length - 1
              let openBoundaryHits = 0
              const symbols: Record<string, XenonHistory[number]['symbols'][string]> = {}
              const checkpointClosesBySymbol: Record<string, ReadonlyMap<number, number>> = {}
              for (const symbol of market.candidateSymbols) {
                const row = daily.get(`${session.date}/${symbol}`)
                if (row === undefined)
                  return yield* unavailable(`Missing Xenon history for ${symbol} on ${session.date}`)
                if (row.first_bar_ts < openSec || row.last_bar_ts + 60 > closeSec || row.first_bar_ts > row.last_bar_ts)
                  return yield* unavailable(`Out-of-session Xenon history for ${symbol} on ${session.date}`)
                if (row.bar_count * 390 * 60 < pureEtfFullSessionMinimumBars * durationSec)
                  return yield* unavailable(`Insufficient Xenon bar density for ${symbol} on ${session.date}`)
                if (row.last_bar_ts + 60 !== closeSec)
                  return yield* unavailable(`Incomplete Xenon closing boundary for ${symbol} on ${session.date}`)
                if (row.first_bar_ts - openSec > maxSymbolOpenGapSeconds)
                  return yield* unavailable(`Incomplete Xenon opening boundary for ${symbol} on ${session.date}`)
                if (row.first_bar_ts === openSec) openBoundaryHits += 1
                if (isHistorySession) {
                  const closesMap = new Map<number, number>()
                  let prevMinute = -1
                  for (const [minuteIdx, closePx] of row.checkpoint_closes) {
                    if (minuteIdx <= prevMinute || minuteIdx >= totalMinutes)
                      return yield* unavailable(`Invalid Xenon checkpoint closes for ${symbol} on ${session.date}`)
                    prevMinute = minuteIdx
                    closesMap.set(minuteIdx, closePx)
                  }
                  checkpointClosesBySymbol[symbol] = closesMap
                  symbols[symbol] = {
                    close: row.close,
                    rangeBps: row.range_bps,
                    volume: row.volume,
                    ...(isLatestSession ? { closingBars: row.closing_bars } : {}),
                  }
                }
              }
              if (openBoundaryHits < minimumSessionBoundarySymbols)
                return yield* unavailable(`Incomplete archive opening boundary coverage on ${session.date}`)
              if (isHistorySession) {
                const priorWindow = sessions.slice(sessionIndex - atrWarmupSessions, sessionIndex)
                const minValidRanges = Math.ceil(atrWarmupSessions / 2)
                const priorAtr10BpsBySymbol: Record<string, number | null> = {}
                const priorDvol10UsdBySymbol: Record<string, number | null> = {}
                for (const symbol of market.candidateSymbols) {
                  const ranges: number[] = []
                  const dvols: number[] = []
                  for (const priorSession of priorWindow) {
                    const priorRow = daily.get(`${priorSession.date}/${symbol}`)
                    if (priorRow === undefined) continue
                    if (Number.isFinite(priorRow.range_bps) && priorRow.range_bps > 20) ranges.push(priorRow.range_bps)
                    const dv = priorRow.volume * priorRow.close
                    if (Number.isFinite(dv) && dv > 0) dvols.push(dv)
                  }
                  priorAtr10BpsBySymbol[symbol] = ranges.length >= minValidRanges ? medianFinite(ranges) : null
                  priorDvol10UsdBySymbol[symbol] = medianFinite(dvols)
                }
                const p2Expectancy = summarizePriorSessionExpectancy({
                  totalMinutes,
                  symbols: candidateSymbolMetas,
                  checkpointClosesBySymbol,
                  priorAtr10BpsBySymbol,
                  priorDvol10UsdBySymbol,
                })
                days.push({
                  sessionDate: session.date,
                  symbols,
                  ...(p2Expectancy === null ? {} : { p2Expectancy }),
                })
              }
            }
            const history = freezeEvidence(
              yield* Schema.decodeUnknownEffect(XenonHistorySchema, strictParseOptions)(days),
            )
            const decodeDoneAt = yield* Clock.currentTimeMillis
            cached = { sessionDate, history }
            const outcome: XenonHistoryPrewarmOutcome = {
              sessionDate,
              status: 'warmed',
              firstPriorSessionDate: history[0]?.sessionDate ?? '',
              lastPriorSessionDate: history.at(-1)?.sessionDate ?? '',
              sessionCount: history.length,
              symbolCount: market.candidateSymbols.length,
              calendarMs: Math.max(0, calendarDoneAt - startedAt),
              queryMs: Math.max(0, queryDoneAt - calendarDoneAt),
              decodeMs: Math.max(0, decodeDoneAt - queryDoneAt),
              totalMs: Math.max(0, decodeDoneAt - startedAt),
            }
            yield* Effect.logInfo('Xenon history loaded').pipe(
              Effect.annotateLogs({
                service: 'bayn',
                ...outcome,
              }),
            )
            return { history, outcome }
          }).pipe(
            withObservedStage('bayn.market-data.xenon-history', {
              dependency: 'clickhouse',
              operation: 'xenon-history',
            }),
          )
        }).pipe(
          Effect.mapError((cause) =>
            cause instanceof OperationalError ? cause : unavailable('Cannot load prior Xenon sessions', cause),
          ),
        ),
      )
    })

  return {
    load: (sessionDate, marketCalendar) =>
      loadWithMetrics(sessionDate, marketCalendar).pipe(Effect.map(({ history }) => history)),
    cachedSessionDate: () => cached?.sessionDate,
    prewarm: (sessionDate, marketCalendar, options) =>
      loadWithMetrics(sessionDate, marketCalendar, options?.forceRefresh === true).pipe(
        Effect.map(({ outcome }) => outcome),
      ),
  }
}

export const ClickhouseXenonHistoryLive = Layer.effect(
  XenonHistorySource,
  Effect.map(ClickhouseClient.ClickhouseClient, makeXenonHistorySource),
)

export const loadXenonHistory = (sessionDate: string) =>
  Effect.gen(function* () {
    const source = yield* Effect.serviceOption(XenonHistorySource)
    if (Option.isNone(source))
      return yield* operationalError({
        component: 'market-data',
        operation: 'xenon-history',
        message: 'Xenon history source is unavailable',
      })
    const brokerRead = yield* BrokerRead
    // Bypass makeSessionMarketCalendarRead's single-slot forward session cache so lookback queries never evict it.
    const marketCalendar = brokerRead.projection?.fresh.marketCalendar ?? brokerRead.marketCalendar
    return yield* source.value.load(sessionDate, marketCalendar)
  })
