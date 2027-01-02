import { ClickhouseClient } from '@effect/sql-clickhouse'
import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from 'effect'

import { BrokerRead, type BrokerReadShape } from '../../broker/alpaca/model'
import { OperationalError, operationalError, retryableOperationalError } from '../../errors'
import { freezeEvidence } from '../../immutable-evidence'
import { v52EquityMarketProfile as market } from '../../jev/markets'
import {
  ClosingMinuteSchema,
  openingContextMinutes,
  XenonHistorySchema,
  type XenonHistory,
} from '../../jev/xenon-history'
import { marketHoursAreCanonical, regularEquitySessions } from '../../market-hours'
import { IsoDateSchema, PositiveFiniteSchema, SymbolSchema, strictParseOptions } from '../../schemas'
import { withObservedStage } from '../../telemetry'
import { utcInstantFromEpochMillis } from '../../time'
import { pureEtfFullSessionMinimumBars } from './trailing-baseline'

const lookback = 10
const minimumSessionBoundarySymbols = Math.ceil(market.candidateSymbols.length / 2)
// Measured IEX quiet opens (e.g. COHR 2026-08-03 at 09:31, 2026-08-27 at 09:32) start 1-2m after 09:30 ET.
// Keep the session close strictly exact per symbol so a stale close never feeds histCloses or prevDay.close.
const maxSymbolOpenGapSeconds = 5 * 60
const rowSchema = Schema.Struct({
  session_date: IsoDateSchema,
  symbol: SymbolSchema,
  close: PositiveFiniteSchema,
  range_bps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  volume: PositiveFiniteSchema,
  first_open: Schema.NullOr(PositiveFiniteSchema),
  first_bar_ts: Schema.Int.check(Schema.isGreaterThan(0)),
  last_bar_ts: Schema.Int.check(Schema.isGreaterThan(0)),
  bar_count: Schema.Int.check(Schema.isGreaterThan(0)),
  closing_bars: Schema.Array(ClosingMinuteSchema),
})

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
  let cachedLookbackCalendar:
    | { readonly sessionDate: string; readonly sessions: ReturnType<typeof regularEquitySessions> }
    | undefined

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
            let sessions: ReturnType<typeof regularEquitySessions>
            if (cachedLookbackCalendar?.sessionDate === date) {
              sessions = cachedLookbackCalendar.sessions
            } else {
              const query = {
                start: utcInstantFromEpochMillis(Date.parse(date) - 30 * 86_400_000).slice(0, 10),
                end: utcInstantFromEpochMillis(Date.parse(date) - 86_400_000).slice(0, 10),
              }
              const { value } = yield* marketCalendar(query)
              const allSessions = regularEquitySessions(value)
              const priorSessions = allSessions.slice(-lookback)
              if (
                !marketHoursAreCanonical(value) ||
                value.requestedRange.start !== query.start ||
                value.requestedRange.end !== query.end ||
                priorSessions.length !== lookback ||
                allSessions.some(
                  (s, i) => s.date < query.start || s.date >= date || (i > 0 && allSessions[i - 1]!.date >= s.date),
                )
              )
                return yield* unavailable('Xenon requires ten prior regular sessions from the broker calendar')
              sessions = freezeEvidence(priorSessions)
              cachedLookbackCalendar = { sessionDate: date, sessions }
            }
            const calendarDoneAt = yield* Clock.currentTimeMillis

            const sessionWindows = sessions.map((s) => ({
              openMs: Date.parse(s.openAt),
              closeMs: Date.parse(s.closeAt),
            }))
            const lastClose = Math.max(...sessionWindows.map((w) => w.closeMs)) / 1000
            const windowPredicates = sessionWindows.map(
              ({ openMs, closeMs }) =>
                sql`(event_ts >= fromUnixTimestamp64Milli(${sql.param('Int64', openMs)}, 'UTC') AND event_ts < fromUnixTimestamp64Milli(${sql.param('Int64', closeMs)}, 'UTC'))`,
            )
            const [firstWindow, ...restWindows] = windowPredicates
            if (firstWindow === undefined)
              return yield* unavailable('Xenon requires ten prior regular sessions from the broker calendar')
            const eventWindowFilter = restWindows.reduce((acc, next) => sql`${acc} OR ${next}`, firstWindow)
            const raw = yield* sql`
              WITH minutes AS (
                SELECT symbol, coalesce(event_ts_exact, event_ts) AS ts,
                  argMax(tuple(open, high, low, close, volume),
                    tuple(coalesce(ingest_ts_exact, ingest_ts), source_partition, source_offset)) AS bar
                FROM signal.intraday_bars_1m_v2
                WHERE provider = 'alpaca' AND feed = ${sql.param('String', market.feed)}
                  AND source_topic = ${sql.param('String', market.sourceTopics.bars)}
                  AND universe_id = ${sql.param('String', market.universeId)} AND is_final = 1
                  AND symbol IN ${sql.param('Array(String)', [...market.candidateSymbols])}
                  AND coalesce(ingest_ts_exact, ingest_ts) <= fromUnixTimestamp64Milli(${sql.param('Int64', startedAt)}, 'UTC')
                  AND (${eventWindowFilter})
                GROUP BY symbol, ts
              )
              SELECT symbol, toString(toDate(ts, 'America/New_York')) AS session_date,
                if(min(ts) = toStartOfMinute(min(ts)) AND argMin(bar.5, ts) > 0,
                  toFloat64(argMin(bar.1, ts)), NULL) AS first_open,
                toFloat64(argMax(bar.4, ts)) AS close,
                10000 * (toFloat64(max(bar.2)) - toFloat64(min(bar.3))) / toFloat64(argMin(bar.1, ts)) AS range_bps,
                toFloat64(sum(bar.5)) AS volume,
                toUInt32(toUnixTimestamp(min(ts))) AS first_bar_ts,
                toUInt32(toUnixTimestamp(max(ts))) AS last_bar_ts,
                toUInt32(count()) AS bar_count,
                arrayReverseSort(b -> b.1, groupArrayIf(tuple(
                  toInt32((${sql.param('UInt32', lastClose)} - toUnixTimestamp(ts)) / 60),
                  toFloat64(bar.1), toFloat64(bar.2), toFloat64(bar.3), toFloat64(bar.4), toFloat64(bar.5)),
                  ts >= toDateTime(${sql.param('UInt32', lastClose - openingContextMinutes * 60)}))) AS closing_bars
              FROM minutes GROUP BY symbol, session_date
              HAVING count() > 0
            `
            const queryDoneAt = yield* Clock.currentTimeMillis
            const rows = yield* Schema.decodeUnknownEffect(Schema.Array(rowSchema), strictParseOptions)(raw)
            const daily = new Map(rows.map((r) => [`${r.session_date}/${r.symbol}`, r]))
            if (daily.size !== rows.length || rows.length !== lookback * market.candidateSymbols.length)
              return yield* unavailable('Incomplete or duplicated Xenon symbol-day history')
            const days = []
            for (const session of sessions) {
              const openSec = Date.parse(session.openAt) / 1000
              const closeSec = Date.parse(session.closeAt) / 1000
              const durationSec = closeSec - openSec
              const isLatestSession = session === sessions.at(-1)
              let openBoundaryHits = 0
              const symbols: Record<string, XenonHistory[number]['symbols'][string]> = {}
              for (const symbol of market.candidateSymbols) {
                const row = daily.get(`${session.date}/${symbol}`)
                if (row === undefined)
                  return yield* unavailable(`Missing Xenon history for ${symbol} on ${session.date}`)
                if (row.first_bar_ts < openSec || row.last_bar_ts + 60 > closeSec || row.first_bar_ts > row.last_bar_ts)
                  return yield* unavailable(`Out-of-session Xenon history for ${symbol} on ${session.date}`)
                if (row.bar_count * 60 > durationSec)
                  return yield* unavailable(`Unexpected Xenon bar count for ${symbol} on ${session.date}`)
                if (row.bar_count * 390 * 60 < pureEtfFullSessionMinimumBars * durationSec)
                  return yield* unavailable(`Insufficient Xenon bar density for ${symbol} on ${session.date}`)
                if (row.last_bar_ts + 60 !== closeSec)
                  return yield* unavailable(`Incomplete Xenon closing boundary for ${symbol} on ${session.date}`)
                if (row.first_bar_ts - openSec > maxSymbolOpenGapSeconds)
                  return yield* unavailable(`Incomplete Xenon opening boundary for ${symbol} on ${session.date}`)
                if (isLatestSession) {
                  const finalBar = row.closing_bars.at(-1)
                  if (finalBar === undefined || finalBar[0] !== 1 || finalBar[4] !== row.close) {
                    return yield* unavailable(`Inconsistent Xenon closing proof for ${symbol} on ${session.date}`)
                  }
                }
                if (row.first_bar_ts === openSec) openBoundaryHits += 1
                symbols[symbol] = {
                  ...(isLatestSession && row.first_bar_ts === openSec && row.first_open !== null
                    ? { open: row.first_open }
                    : {}),
                  close: row.close,
                  rangeBps: row.range_bps,
                  volume: row.volume,
                  ...(isLatestSession ? { closingBars: row.closing_bars } : {}),
                }
              }
              if (openBoundaryHits < minimumSessionBoundarySymbols)
                return yield* unavailable(`Incomplete archive opening boundary coverage on ${session.date}`)
              days.push({ sessionDate: session.date, symbols })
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
