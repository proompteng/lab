import { createHash } from 'node:crypto'

import { ClickhouseClient } from '@effect/sql-clickhouse'
import { Clock, Context, Effect, Layer, Option, Result, Schema, Semaphore } from 'effect'

import { BrokerRead, type BrokerReadShape, type MarketCalendarSession } from '../../broker/alpaca/model'
import { compareCodePoint } from '../../compare'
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
import { IsoDateSchema, PositiveFiniteSchema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../../schemas'
import { withObservedStage } from '../../telemetry'
import { utcInstantFromEpochMillis } from '../../time'
import { ValkeyCache } from '../../valkey-cache'
import { pureEtfFullSessionMinimumBars } from './trailing-baseline'

const lookback = 10
const minimumSessionBoundarySymbols = Math.ceil(market.candidateSymbols.length / 2)
// Measured IEX quiet opens (e.g. COHR 2026-08-03 at 09:31, 2026-08-27 at 09:32) start 1-2m after 09:30 ET.
// Sparse IEX closes can similarly omit the final 15:59 ET minute on an individual symbol while the broader
// session archive reaches the exact close boundary; fall back cleanly to that symbol's last completed RTH bar
// inside the closing context window while requiring at least half of symbols to reach the exact close boundary.
const maxSymbolOpenGapSeconds = 5 * 60
const maxSymbolCloseWindowSeconds = openingContextMinutes * 60
export const xenonHistoryValkeySchemaVersion = 'v1' as const
export const xenonHistoryValkeyEnvelopeSchemaVersion = 'bayn.xenon-history-cache.v1' as const
export const xenonHistoryValkeyTtlMs = 24 * 60 * 60 * 1000
const sortedCandidateSymbols = [...market.candidateSymbols].toSorted(compareCodePoint)
const xenonHistorySymbolsHash = createHash('sha256')
  .update(
    JSON.stringify({
      feed: market.feed,
      sourceTopic: market.sourceTopics.bars,
      universeId: market.universeId,
      lookback,
      symbols: sortedCandidateSymbols,
    }),
  )
  .digest('hex')

export const xenonHistoryCacheKey = (sessionDate: string, priorSessions: readonly MarketCalendarSession[]): string => {
  const firstPriorDate = priorSessions[0]?.date ?? ''
  const lastPriorDate = priorSessions.at(-1)?.date ?? ''
  const identityHash = createHash('sha256')
    .update(
      JSON.stringify({
        symbolsHash: xenonHistorySymbolsHash,
        priorSessions: priorSessions.map(({ date, openAt, closeAt }) => ({ date, openAt, closeAt })),
      }),
    )
    .digest('hex')
  return `bayn:xenon-history:${xenonHistoryValkeySchemaVersion}:${sessionDate}:${firstPriorDate}:${lastPriorDate}:${identityHash}`
}

const PriorSessionBoundarySchema = Schema.Struct({
  date: IsoDateSchema,
  openAt: UtcInstantSchema,
  closeAt: UtcInstantSchema,
})

const XenonHistoryCacheEnvelopeSchema = Schema.Struct({
  schemaVersion: Schema.Literal(xenonHistoryValkeyEnvelopeSchemaVersion),
  sessionDate: IsoDateSchema,
  priorSessions: Schema.Array(PriorSessionBoundarySchema).check(Schema.isBetweenLength(lookback, lookback)),
  symbolsHash: Schema.Literal(xenonHistorySymbolsHash),
  history: XenonHistorySchema,
})

const isValidCachedXenonHistory = (history: XenonHistory, sessions: readonly MarketCalendarSession[]): boolean => {
  if (history.length !== sessions.length) return false
  const expectedSymbolCount = market.candidateSymbols.length
  const latestIndex = sessions.length - 1
  for (let index = 0; index < sessions.length; index++) {
    const day = history[index]
    const session = sessions[index]
    if (day === undefined || session === undefined || day.sessionDate !== session.date) return false
    if (Object.keys(day.symbols).length !== expectedSymbolCount) return false
    const isLatestSession = index === latestIndex
    let latestClosingBarSymbols = 0
    for (const symbol of market.candidateSymbols) {
      if (!Object.hasOwn(day.symbols, symbol)) return false
      const entry = day.symbols[symbol]
      if (entry === undefined || entry.volume <= 0) return false
      if (!isLatestSession) {
        if (entry.open !== undefined || entry.closingBars !== undefined) return false
        continue
      }
      if (entry.closingBars !== undefined) {
        const finalBar = entry.closingBars.at(-1)
        if (finalBar === undefined || finalBar[0] !== 1 || finalBar[4] !== entry.close) return false
        latestClosingBarSymbols += 1
      }
    }
    if (isLatestSession && latestClosingBarSymbols < minimumSessionBoundarySymbols) return false
  }
  return true
}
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

export interface XenonHistorySourceOptions {
  readonly valkeyCache?: ValkeyCache['Service']
}

export const makeXenonHistorySource = (
  sql: ClickhouseClient.ClickhouseClient,
  options?: XenonHistorySourceOptions,
): XenonHistorySource['Service'] => {
  const valkeyCache = options?.valkeyCache
  const lock = Semaphore.makeUnsafe(1)
  let cached: { readonly sessionDate: string; readonly history: XenonHistory } | undefined
  let cachedLookbackCalendar:
    | { readonly sessionDate: string; readonly sessions: ReturnType<typeof regularEquitySessions> }
    | undefined

  const readFromValkey = (
    cacheKey: string,
    date: string,
    sessions: ReturnType<typeof regularEquitySessions>,
  ): Effect.Effect<Option.Option<XenonHistory>> => {
    if (valkeyCache === undefined) return Effect.succeed(Option.none())
    return Effect.gen(function* () {
      const lookup = yield* valkeyCache.get(cacheKey).pipe(Effect.result)
      if (Result.isFailure(lookup)) {
        yield* Effect.logWarning('Xenon history Valkey read failed; falling back to ClickHouse').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            sessionDate: date,
            cacheKey,
            cause: String(lookup.failure),
          }),
        )
        return Option.none()
      }
      if (Option.isNone(lookup.success)) return Option.none()
      const rawValue = lookup.success.value
      const parsed = yield* Effect.try(() => JSON.parse(rawValue) as unknown).pipe(Effect.result)
      if (Result.isFailure(parsed)) {
        yield* Effect.logWarning('Xenon history Valkey payload was not valid JSON; falling back to ClickHouse').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            sessionDate: date,
            cacheKey,
            cause: String(parsed.failure),
          }),
        )
        return Option.none()
      }
      const decoded = yield* Schema.decodeUnknownEffect(
        XenonHistoryCacheEnvelopeSchema,
        strictParseOptions,
      )(parsed.success).pipe(Effect.result)
      if (Result.isFailure(decoded)) {
        yield* Effect.logWarning('Xenon history Valkey payload failed validation; falling back to ClickHouse').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            sessionDate: date,
            cacheKey,
            cause: String(decoded.failure),
          }),
        )
        return Option.none()
      }
      const envelope = decoded.success
      const expectedSessionsMatch =
        envelope.sessionDate === date &&
        envelope.priorSessions.length === sessions.length &&
        envelope.priorSessions.every(
          (prior, index) =>
            prior.date === sessions[index]?.date &&
            prior.openAt === sessions[index]?.openAt &&
            prior.closeAt === sessions[index]?.closeAt,
        )
      if (!expectedSessionsMatch || !isValidCachedXenonHistory(envelope.history, sessions)) {
        yield* Effect.logWarning(
          'Xenon history Valkey payload failed cached history invariants; falling back to ClickHouse',
        ).pipe(
          Effect.annotateLogs({
            service: 'bayn',
            sessionDate: date,
            cacheKey,
          }),
        )
        return Option.none()
      }
      return Option.some(freezeEvidence(envelope.history))
    })
  }

  const writeToValkey = (
    cacheKey: string,
    date: string,
    sessions: ReturnType<typeof regularEquitySessions>,
    history: XenonHistory,
  ): Effect.Effect<void> => {
    if (valkeyCache === undefined) return Effect.void
    const payload = JSON.stringify({
      schemaVersion: xenonHistoryValkeyEnvelopeSchemaVersion,
      sessionDate: date,
      priorSessions: sessions.map(({ date: priorDate, openAt, closeAt }) => ({
        date: priorDate,
        openAt,
        closeAt,
      })),
      symbolsHash: xenonHistorySymbolsHash,
      history,
    })
    return valkeyCache
      .put({
        key: cacheKey,
        value: payload,
        ttlMs: xenonHistoryValkeyTtlMs,
      })
      .pipe(
        Effect.result,
        Effect.flatMap((result) =>
          Result.isFailure(result)
            ? Effect.logWarning('Xenon history Valkey write failed; continuing with ClickHouse result').pipe(
                Effect.annotateLogs({
                  service: 'bayn',
                  sessionDate: date,
                  cacheKey,
                  cause: String(result.failure),
                }),
              )
            : Effect.void,
        ),
      )
  }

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
            const cacheKey = xenonHistoryCacheKey(date, sessions)

            if (!forceRefresh) {
              const cachedInValkey = yield* readFromValkey(cacheKey, date, sessions)
              if (Option.isSome(cachedInValkey)) {
                const decodeDoneAt = yield* Clock.currentTimeMillis
                const history = cachedInValkey.value
                cached = { sessionDate, history }
                const outcome: XenonHistoryPrewarmOutcome = {
                  sessionDate,
                  status: 'warmed',
                  firstPriorSessionDate: history[0]?.sessionDate ?? '',
                  lastPriorSessionDate: history.at(-1)?.sessionDate ?? '',
                  sessionCount: history.length,
                  symbolCount: market.candidateSymbols.length,
                  calendarMs: Math.max(0, calendarDoneAt - startedAt),
                  queryMs: 0,
                  decodeMs: Math.max(0, decodeDoneAt - calendarDoneAt),
                  totalMs: Math.max(0, decodeDoneAt - startedAt),
                }
                yield* Effect.logInfo('Xenon history loaded from Valkey').pipe(
                  Effect.annotateLogs({
                    service: 'bayn',
                    cacheKey,
                    ...outcome,
                  }),
                )
                return { history, outcome }
              }
            }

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
              let closeBoundaryHits = 0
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
                if (closeSec - row.last_bar_ts > maxSymbolCloseWindowSeconds)
                  return yield* unavailable(`Incomplete Xenon closing boundary for ${symbol} on ${session.date}`)
                if (row.first_bar_ts - openSec > maxSymbolOpenGapSeconds)
                  return yield* unavailable(`Incomplete Xenon opening boundary for ${symbol} on ${session.date}`)
                const hasExactCloseBar = row.last_bar_ts + 60 === closeSec
                if (isLatestSession) {
                  const expectedFinalMinute = (closeSec - row.last_bar_ts) / 60
                  const finalBar = row.closing_bars.at(-1)
                  if (finalBar === undefined || finalBar[0] !== expectedFinalMinute || finalBar[4] !== row.close) {
                    return yield* unavailable(`Inconsistent Xenon closing proof for ${symbol} on ${session.date}`)
                  }
                }
                if (row.first_bar_ts === openSec) openBoundaryHits += 1
                if (hasExactCloseBar) closeBoundaryHits += 1
                symbols[symbol] = {
                  ...(isLatestSession && row.first_bar_ts === openSec && row.first_open !== null
                    ? { open: row.first_open }
                    : {}),
                  close: row.close,
                  rangeBps: row.range_bps,
                  volume: row.volume,
                  ...(isLatestSession && hasExactCloseBar ? { closingBars: row.closing_bars } : {}),
                }
              }
              if (openBoundaryHits < minimumSessionBoundarySymbols)
                return yield* unavailable(`Incomplete archive opening boundary coverage on ${session.date}`)
              if (closeBoundaryHits < minimumSessionBoundarySymbols)
                return yield* unavailable(`Incomplete archive closing boundary coverage on ${session.date}`)
              days.push({ sessionDate: session.date, symbols })
            }
            const history = freezeEvidence(
              yield* Schema.decodeUnknownEffect(XenonHistorySchema, strictParseOptions)(days),
            )
            const decodeDoneAt = yield* Clock.currentTimeMillis
            cached = { sessionDate, history }
            yield* writeToValkey(cacheKey, date, sessions, history)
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
  Effect.gen(function* () {
    const sql = yield* ClickhouseClient.ClickhouseClient
    const valkeyCache = Option.getOrUndefined(yield* Effect.serviceOption(ValkeyCache))
    return makeXenonHistorySource(sql, valkeyCache === undefined ? undefined : { valkeyCache })
  }),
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
