import { Clock, Data, DateTime, Effect, Result, Schedule, type Schema } from 'effect'
import type { HttpClient } from 'effect/http'

import { canonicalHashV1Result } from '@/src/hash'
import { jevExitEconomicsCandidates } from '@/src/jev/exit-economics'
import { candidateJevProtocolV53Document } from '@/src/jev/protocol'
import { v52CandidateSymbols } from '@/src/jev/v47-equity-policy'
import {
  AlpacaDailyBarsPageSchema,
  AlpacaIntradayBarsPageSchema,
  AlpacaRestError,
  alpacaSipEmbargoMs,
  fetchAlpacaAsset,
  fetchAlpacaBarsPages,
  fetchAlpacaCalendar,
  fetchAlpacaCalendarDays,
  loadAlpacaRestCredentials,
  type AlpacaBarsAdjustment,
  type AlpacaBarsPageOf,
  type AlpacaRestCredentials,
} from '@/src/market-data/alpaca-rest'
import {
  pureEtfCheckpointMinutes,
  pureEtfFullSessionMinimumBars,
  type PriorSessionCheckpointSummary,
  type PriorSessionDailySummary,
} from '@/src/market-data/intraday/trailing-baseline'
import { isIsoDate, type IsoDate } from '@/src/schemas'
import {
  intradayLimits,
  type IntradayBar,
  type Panel,
  type Series,
} from '@/src/strategy/deterministic-intraday-core/model'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { priceNumberToMicros } from '@/src/strategy/execution-model/fixed-point'
import { intradayAlphaNoiseAreaSymbols } from '@/src/strategy/intraday-alpha/constants'
import type { XenonHistorySnapshot } from '@/src/strategy/xenon-intraday-core/signals'
import { accountTradingDate, utcDateFromEpochMillis, utcInstantFromEpochMillis } from '@/src/time'
import { v4AllowedSymbols } from './quotes'

const nyTime = (date: string, time: string) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(`${date}T${time}:00Z`, { timeZone: 'America/New_York', adjustForTimeZone: true }),
  )

const minuteMs = 60_000
const openingMinutesLimit = 120
const maxPages = 64

const oneSymbols: readonly string[] = [...new Set([...openingStocks, ...intradayLimits.benchmarks])]
const fiveSymbols: readonly string[] = [
  ...new Set(catchupGroups.flatMap((group) => [...group.leaders, ...group.followers])),
]

const wholeHourUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00(?:\.0+)?Z$/
const wholeMinuteUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0+)?Z$/

export type ShadowMarketStage = 'config' | 'calendar' | 'closes' | 'bars' | 'assets'

export interface V4AssetShortInfo {
  readonly symbol: string
  readonly assetActive: boolean
  readonly tradable: boolean
  readonly marginable: boolean | null
  readonly shortable: boolean | null
  readonly easyToBorrow: boolean | null
  readonly assetHash: string
  readonly observedAt: string
}

export class ShadowMarketError extends Data.TaggedError('IntradayShadowMarketError')<{
  readonly stage: ShadowMarketStage
  readonly message: string
  readonly status?: number
  readonly reason?: string
}> {}

export interface ShadowSession {
  readonly session: string
  readonly openMs: number
  readonly minutes: 210 | 390
}

export interface ShadowBars {
  readonly one: Panel
  readonly five: Panel
}

const failure = (
  stage: ShadowMarketStage,
  message: string,
  details?: { readonly status?: number; readonly reason?: string },
) =>
  new ShadowMarketError({
    stage,
    message,
    ...(details?.status === undefined ? {} : { status: details.status }),
    ...(details?.reason === undefined ? {} : { reason: details.reason }),
  })

const mapRestError = (stage: ShadowMarketStage, error: AlpacaRestError): ShadowMarketError =>
  failure(error.reason === 'config' ? 'config' : stage, error.message, {
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.detail === undefined ? {} : { reason: error.detail }),
  })

const isWeekdayUtc = (epochMs: number): boolean => {
  const { weekDay } = DateTime.toPartsUtc(DateTime.makeUnsafe(epochMs))
  return weekDay >= 1 && weekDay <= 5
}

const parseUtcEpochMs = (timestamp: string): number | null => {
  const instant = DateTime.make(timestamp)
  return instant._tag === 'Some' ? DateTime.toEpochMillis(instant.value) : null
}

const validateDateSpan = (stage: 'calendar' | 'closes', start: string, end: string) =>
  !isIsoDate(start) || !isIsoDate(end) || start > end
    ? Effect.fail(failure(stage, 'Expected an ordered inclusive ISO date range'))
    : Effect.void

const validateShadowSession = (day: ShadowSession): Effect.Effect<void, ShadowMarketError> => {
  if (!isIsoDate(day.session) || (day.minutes !== 210 && day.minutes !== 390) || !Number.isSafeInteger(day.openMs)) {
    return Effect.fail(failure('bars', 'Invalid shadow session specification'))
  }
  const expectedOpenMs = nyTime(day.session, '09:30')
  const expectedCloseMs = nyTime(day.session, day.minutes === 210 ? '13:00' : '16:00')
  if (
    day.openMs !== expectedOpenMs ||
    !isWeekdayUtc(expectedOpenMs) ||
    expectedCloseMs - expectedOpenMs !== day.minutes * minuteMs
  ) {
    return Effect.fail(failure('bars', 'Shadow session does not match a regular or half-day New York trading session'))
  }
  return Effect.void
}

const loadCredentials: Effect.Effect<AlpacaRestCredentials, ShadowMarketError> = loadAlpacaRestCredentials.pipe(
  Effect.mapError((error) => mapRestError('config', error)),
)

const fetchPagedBars = <Bar>(
  stage: 'closes' | 'bars',
  credentials: AlpacaRestCredentials,
  query: {
    readonly symbols: readonly string[]
    readonly timeframe: '1Day' | '1Min' | '5Min'
    readonly start: string
    readonly end: string
    readonly feed?: 'iex' | 'sip'
  },
  schema: Schema.ConstraintDecoder<AlpacaBarsPageOf<Bar>, never>,
  onBar: (symbol: string, bar: Bar) => Effect.Effect<void, ShadowMarketError>,
  adjustment: AlpacaBarsAdjustment = 'split',
  sipEmbargoCheck?: { readonly throughMs: number; readonly nowMs: number },
): Effect.Effect<void, ShadowMarketError, HttpClient.HttpClient> =>
  fetchAlpacaBarsPages({
    credentials,
    query: { ...query, adjustment },
    schema,
    maxPages,
    ...(sipEmbargoCheck === undefined ? {} : { sipEmbargoCheck }),
    onBar,
  }).pipe(Effect.mapError((error) => (error instanceof AlpacaRestError ? mapRestError(stage, error) : error)))

export const shadowCalendar = Effect.fn('intraday-shadow.calendar')(function* (
  start: string,
  end: string,
): Effect.fn.Return<readonly ShadowSession[], ShadowMarketError, HttpClient.HttpClient> {
  yield* validateDateSpan('calendar', start, end)
  const credentials = yield* loadCredentials
  const rows = yield* fetchAlpacaCalendarDays({ credentials, start, end }).pipe(
    Effect.mapError((error) => mapRestError('calendar', error)),
  )

  const sessions: ShadowSession[] = []
  let previousDate: string | null = null
  for (const row of rows) {
    if (row.date < start || row.date > end) {
      return yield* failure('calendar', 'Calendar returned a trading date outside the requested range')
    }
    if (previousDate !== null && row.date <= previousDate) {
      return yield* failure('calendar', 'Calendar trading dates must be strictly ascending')
    }
    if (row.open !== '09:30') {
      return yield* failure('calendar', 'Calendar session must open at regular 09:30 Eastern')
    }
    if (row.close !== '13:00' && row.close !== '16:00') {
      return yield* failure('calendar', 'Calendar session must close at 13:00 or 16:00 Eastern')
    }
    const openMs = nyTime(row.date, row.open)
    const closeMs = nyTime(row.date, row.close)
    const expectedMinutes: 210 | 390 = row.close === '13:00' ? 210 : 390
    if (
      !Number.isSafeInteger(openMs) ||
      !Number.isSafeInteger(closeMs) ||
      openMs % minuteMs !== 0 ||
      !isWeekdayUtc(openMs) ||
      closeMs - openMs !== expectedMinutes * minuteMs
    ) {
      return yield* failure('calendar', 'Calendar session timestamps failed New York schedule validation')
    }
    sessions.push({ session: row.date, openMs, minutes: expectedMinutes })
    previousDate = row.date
  }
  return sessions
})

export const shadowCloses = Effect.fn('intraday-shadow.closes')(function* (
  start: string,
  end: string,
): Effect.fn.Return<
  Readonly<Record<string, Readonly<Record<string, number>>>>,
  ShadowMarketError,
  HttpClient.HttpClient
> {
  yield* validateDateSpan('closes', start, end)
  const credentials = yield* loadCredentials
  const startMs = nyTime(start, '00:00')
  const endMs = nyTime(end, '00:00')

  const lastTimeBySymbol = new Map<string, number>()
  const byDate = new Map<string, Map<string, number>>()

  yield* fetchPagedBars(
    'closes',
    credentials,
    {
      symbols: openingStocks,
      timeframe: '1Day',
      start: utcInstantFromEpochMillis(startMs),
      end: utcInstantFromEpochMillis(endMs),
    },
    AlpacaDailyBarsPageSchema,
    (symbol, bar) => {
      if (!wholeHourUtcPattern.test(bar.t) || bar.l > Math.min(bar.o, bar.c) || bar.h < Math.max(bar.o, bar.c)) {
        return Effect.fail(failure('closes', 'Malformed IEX daily bar'))
      }
      const timestampMs = parseUtcEpochMs(bar.t)
      if (timestampMs === null || timestampMs < startMs || timestampMs > endMs) {
        return Effect.fail(failure('closes', 'IEX daily bar timestamp is outside the requested range'))
      }
      const date = accountTradingDate(bar.t)
      if (
        !isIsoDate(date) ||
        date < start ||
        date > end ||
        nyTime(date, '00:00') !== timestampMs ||
        !isWeekdayUtc(nyTime(date, '09:30'))
      ) {
        return Effect.fail(failure('closes', 'IEX daily bar is not aligned to an exchange trading date'))
      }
      const previousMs = lastTimeBySymbol.get(symbol)
      if (previousMs !== undefined && timestampMs <= previousMs) {
        return Effect.fail(failure('closes', 'IEX daily bars must be strictly ascending without duplicates'))
      }
      lastTimeBySymbol.set(symbol, timestampMs)
      let closesOnDate = byDate.get(date)
      if (closesOnDate === undefined) {
        closesOnDate = new Map<string, number>()
        byDate.set(date, closesOnDate)
      }
      closesOnDate.set(symbol, bar.c)
      return Effect.void
    },
  )

  const sortedDates = [...byDate.keys()].toSorted((a, b) => a.localeCompare(b))
  const result: Record<string, Readonly<Record<string, number>>> = {}
  for (const date of sortedDates) {
    const closesOnDate = byDate.get(date)!
    const entries: [string, number][] = []
    for (const symbol of openingStocks) {
      const close = closesOnDate.get(symbol)
      if (close !== undefined) entries.push([symbol, close])
    }
    result[date] = Object.fromEntries(entries)
  }
  return result
})

const emptyPanel = (symbols: readonly string[]): Panel =>
  Object.fromEntries(symbols.map((symbol) => [symbol, [] as Series]))

const readIncrementalPanel = (
  credentials: AlpacaRestCredentials,
  day: ShadowSession,
  params: {
    readonly symbols: readonly string[]
    readonly timeframe: '1Min' | '5Min'
    readonly feed?: 'iex' | 'sip'
    readonly adjustment?: AlpacaBarsAdjustment
    readonly stepMinutes: 1 | 5
    readonly startIndex: number
    readonly endExclusive: number
    readonly sipEmbargoCheck?: { readonly throughMs: number; readonly nowMs: number }
  },
): Effect.Effect<Panel, ShadowMarketError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const count = params.endExclusive - params.startIndex
    if (count === 0) return emptyPanel(params.symbols)

    const feedLabel = (params.feed ?? 'iex').toUpperCase()
    const stepMs = params.stepMinutes * minuteMs
    const firstOpenMs = day.openMs + params.startIndex * stepMs
    const lastOpenMs = day.openMs + (params.endExclusive - 1) * stepMs

    const seriesBySymbol = new Map<string, (IntradayBar | null)[]>(
      params.symbols.map((symbol) => [symbol, Array.from({ length: count }, () => null)]),
    )
    const lastTimeBySymbol = new Map<string, number>()

    yield* fetchPagedBars(
      'bars',
      credentials,
      {
        symbols: params.symbols,
        timeframe: params.timeframe,
        start: utcInstantFromEpochMillis(firstOpenMs),
        end: utcInstantFromEpochMillis(lastOpenMs),
        ...(params.feed === undefined ? {} : { feed: params.feed }),
      },
      AlpacaIntradayBarsPageSchema,
      (symbol, bar) => {
        if (
          !wholeMinuteUtcPattern.test(bar.t) ||
          bar.l > Math.min(bar.o, bar.c, bar.vw) ||
          bar.h < Math.max(bar.o, bar.c, bar.vw)
        ) {
          return Effect.fail(failure('bars', `Malformed ${feedLabel} ${params.timeframe} bar`))
        }
        const timestampMs = parseUtcEpochMs(bar.t)
        if (timestampMs === null || timestampMs < firstOpenMs || timestampMs > lastOpenMs) {
          return Effect.fail(
            failure('bars', `${feedLabel} ${params.timeframe} bar is outside the closed incremental interval`),
          )
        }
        const offsetMs = timestampMs - firstOpenMs
        if (offsetMs % stepMs !== 0) {
          return Effect.fail(
            failure('bars', `${feedLabel} ${params.timeframe} bar is not aligned to the native session grid`),
          )
        }
        const slot = offsetMs / stepMs
        if (!Number.isInteger(slot) || slot < 0 || slot >= count) {
          return Effect.fail(failure('bars', `${feedLabel} ${params.timeframe} bar index is out of range`))
        }
        const previousMs = lastTimeBySymbol.get(symbol)
        if (previousMs !== undefined && timestampMs <= previousMs) {
          return Effect.fail(
            failure('bars', `${feedLabel} ${params.timeframe} bars must be strictly ascending without duplicates`),
          )
        }
        const series = seriesBySymbol.get(symbol)
        if (series === undefined || series[slot] !== null) {
          return Effect.fail(failure('bars', `Duplicate ${feedLabel} ${params.timeframe} bar slot`))
        }
        lastTimeBySymbol.set(symbol, timestampMs)
        series[slot] = {
          open: bar.o,
          high: bar.h,
          low: bar.l,
          close: bar.c,
          vwap: bar.vw,
          volume: bar.v,
        }
        return Effect.void
      },
      params.adjustment,
      params.sipEmbargoCheck,
    )
    return Object.fromEntries(seriesBySymbol)
  })

export const shadowBars = Effect.fn('intraday-shadow.bars')(function* (
  day: ShadowSession,
  afterMinute: number,
  throughMinute: number,
): Effect.fn.Return<ShadowBars, ShadowMarketError, HttpClient.HttpClient> {
  yield* validateShadowSession(day)
  if (
    !Number.isInteger(afterMinute) ||
    !Number.isInteger(throughMinute) ||
    afterMinute < -1 ||
    throughMinute < 0 ||
    throughMinute >= day.minutes ||
    afterMinute >= throughMinute
  ) {
    return yield* failure('bars', 'Invalid incremental shadow bar minute indices')
  }

  const credentials = yield* loadCredentials

  const oneStart = Math.min(openingMinutesLimit, afterMinute + 1)
  const oneEndExclusive = Math.min(openingMinutesLimit, throughMinute + 1)
  const fiveStart = Math.floor((afterMinute + 1) / 5)
  const fiveEndExclusive = Math.floor((throughMinute + 1) / 5)

  const one = yield* readIncrementalPanel(credentials, day, {
    symbols: oneSymbols,
    timeframe: '1Min',
    stepMinutes: 1,
    startIndex: oneStart,
    endExclusive: oneEndExclusive,
  })
  const five = yield* readIncrementalPanel(credentials, day, {
    symbols: fiveSymbols,
    timeframe: '5Min',
    stepMinutes: 5,
    startIndex: fiveStart,
    endExclusive: fiveEndExclusive,
  })

  return { one, five }
})

const validateV4Symbols = (
  stage: ShadowMarketStage,
  symbols: readonly string[],
): Effect.Effect<readonly string[], ShadowMarketError> => {
  const unique = new Set<string>()
  for (const symbol of symbols) {
    if (!v4AllowedSymbols.has(symbol)) {
      return Effect.fail(failure(stage, 'Requested symbol is outside the allowed v4 shadow universe'))
    }
    unique.add(symbol)
  }
  if (unique.size === 0) {
    return Effect.fail(failure(stage, 'Expected at least one v4 shadow symbol'))
  }
  return Effect.succeed([...unique].sort())
}

export const v4ShadowDailyOhlc = Effect.fn('intraday-shadow.v4DailyOhlc')(function* (
  symbols: readonly string[],
  start: string,
  end: string,
): Effect.fn.Return<readonly PriorSessionDailySummary[], ShadowMarketError, HttpClient.HttpClient> {
  yield* validateDateSpan('closes', start, end)
  const uniqueSymbols = yield* validateV4Symbols('closes', symbols)
  const credentials = yield* loadCredentials
  const startMs = nyTime(start, '00:00')
  const endMs = nyTime(end, '00:00')

  const lastTimeBySymbol = new Map<string, number>()
  const rows: PriorSessionDailySummary[] = []

  yield* fetchPagedBars(
    'closes',
    credentials,
    {
      symbols: uniqueSymbols,
      timeframe: '1Day',
      start: utcInstantFromEpochMillis(startMs),
      end: utcInstantFromEpochMillis(endMs),
    },
    AlpacaDailyBarsPageSchema,
    (symbol, bar) => {
      if (!wholeHourUtcPattern.test(bar.t) || bar.l > Math.min(bar.o, bar.c) || bar.h < Math.max(bar.o, bar.c)) {
        return Effect.fail(failure('closes', 'Malformed IEX daily bar'))
      }
      const timestampMs = parseUtcEpochMs(bar.t)
      if (timestampMs === null || timestampMs < startMs || timestampMs > endMs) {
        return Effect.fail(failure('closes', 'IEX daily bar timestamp is outside the requested range'))
      }
      const date = accountTradingDate(bar.t)
      if (
        !isIsoDate(date) ||
        date < start ||
        date > end ||
        nyTime(date, '00:00') !== timestampMs ||
        !isWeekdayUtc(nyTime(date, '09:30'))
      ) {
        return Effect.fail(failure('closes', 'IEX daily bar is not aligned to an exchange trading date'))
      }
      const previousMs = lastTimeBySymbol.get(symbol)
      if (previousMs !== undefined && timestampMs <= previousMs) {
        return Effect.fail(failure('closes', 'IEX daily bars must be strictly ascending without duplicates'))
      }
      lastTimeBySymbol.set(symbol, timestampMs)
      rows.push({
        symbol,
        sessionDate: date as IsoDate,
        open: bar.o,
        high: bar.h,
        low: bar.l,
        close: bar.c,
      })
      return Effect.void
    },
  )

  return rows.toSorted((a, b) => a.symbol.localeCompare(b.symbol) || a.sessionDate.localeCompare(b.sessionDate))
})

export const v4ShadowOneMinBars = Effect.fn('intraday-shadow.v4OneMinBars')(function* (
  day: ShadowSession,
  symbols: readonly string[],
  afterMinute: number,
  throughMinute: number,
): Effect.fn.Return<Panel, ShadowMarketError, HttpClient.HttpClient> {
  yield* validateShadowSession(day)
  if (
    !Number.isInteger(afterMinute) ||
    !Number.isInteger(throughMinute) ||
    afterMinute < -1 ||
    throughMinute < 0 ||
    throughMinute >= day.minutes ||
    afterMinute >= throughMinute
  ) {
    return yield* failure('bars', 'Invalid incremental v4 shadow bar minute indices')
  }
  const uniqueSymbols = yield* validateV4Symbols('bars', symbols)
  const credentials = yield* loadCredentials
  return yield* readIncrementalPanel(credentials, day, {
    symbols: uniqueSymbols,
    timeframe: '1Min',
    stepMinutes: 1,
    startIndex: afterMinute + 1,
    endExclusive: throughMinute + 1,
  })
})

export const v53ShadowOneMinBars = Effect.fn('intraday-shadow.v53OneMinBars')(function* (
  day: ShadowSession,
  symbols: readonly string[],
): Effect.fn.Return<Panel, ShadowMarketError, HttpClient.HttpClient> {
  yield* validateShadowSession(day)
  const names = [...new Set(symbols)].sort()
  const allowed: readonly string[] = candidateJevProtocolV53Document.candidateSymbols
  if (names.length === 0 || names.some((symbol) => !allowed.includes(symbol))) {
    return yield* failure('bars', 'Expected filled symbols from the Jev v53 universe')
  }
  return yield* readIncrementalPanel(yield* loadCredentials, day, {
    symbols: names,
    timeframe: '1Min',
    adjustment: 'raw',
    stepMinutes: 1,
    startIndex: 0,
    endExclusive: day.minutes - jevExitEconomicsCandidates.v53CloseTrail50SessionHold.policy.flattenBeforeCloseMinutes,
  }).pipe(
    Effect.retry({
      times: 2,
      schedule: Schedule.exponential('1 second'),
      while: ({ reason, status }) =>
        reason === 'TransportError' || status === 408 || status === 429 || (status ?? 0) >= 500,
    }),
  )
})

const xenonHistoryLookbackSessions = 10
const transientShadowRetry = {
  times: 2,
  schedule: Schedule.exponential('1 second'),
  while: ({ reason, status }: ShadowMarketError) =>
    reason === 'TransportError' || status === 408 || status === 429 || (status ?? 0) >= 500,
}

export const xenonParityOneMinBars = Effect.fn('intraday-shadow.xenonParityOneMinBars')(function* (
  day: ShadowSession,
): Effect.fn.Return<Panel, ShadowMarketError, HttpClient.HttpClient> {
  yield* validateShadowSession(day)
  const credentials = yield* loadCredentials
  return yield* readIncrementalPanel(credentials, day, {
    symbols: [...v52CandidateSymbols],
    timeframe: '1Min',
    adjustment: 'raw',
    stepMinutes: 1,
    startIndex: 0,
    endExclusive: day.minutes,
  }).pipe(Effect.retry(transientShadowRetry))
})

export const xenonParitySipOneMinBars = Effect.fn('intraday-shadow.xenonParitySipOneMinBars')(function* (
  day: ShadowSession,
): Effect.fn.Return<Panel | null, ShadowMarketError, HttpClient.HttpClient> {
  yield* validateShadowSession(day)
  const closeMs = day.openMs + day.minutes * minuteMs
  const now = yield* Clock.currentTimeMillis
  if (closeMs + alpacaSipEmbargoMs > now) return null
  const credentials = yield* loadCredentials
  return yield* readIncrementalPanel(credentials, day, {
    symbols: [...v52CandidateSymbols],
    timeframe: '1Min',
    feed: 'sip',
    adjustment: 'raw',
    stepMinutes: 1,
    startIndex: 0,
    endExclusive: day.minutes,
    sipEmbargoCheck: { throughMs: closeMs, nowMs: now },
  }).pipe(Effect.retry(transientShadowRetry))
})

export const isClosedWeekdayGap = (date: string, previous: string, next: string) => {
  const time = Date.parse(date)
  const { weekDay } = DateTime.toPartsUtc(DateTime.makeUnsafe(time))
  return (
    weekDay >= 1 &&
    weekDay <= 5 &&
    previous === utcDateFromEpochMillis(time - (weekDay === 1 ? 3 : 1) * 86_400_000) &&
    next === utcDateFromEpochMillis(time + (weekDay === 5 ? 3 : 1) * 86_400_000)
  )
}

// Capture once before the opening observation. A later historical GET cannot establish availability at the cut.
export const openingHistory = Effect.fn('intraday-shadow.openingHistory')(function* (date: string) {
  if (!isIsoDate(date)) return yield* failure('calendar', 'Invalid opening session date')
  const start = utcDateFromEpochMillis(Date.parse(date) - 14 * 86_400_000)
  const end = utcDateFromEpochMillis(Date.parse(date) + 7 * 86_400_000)
  if (!isIsoDate(start) || !isIsoDate(end)) return yield* failure('calendar', 'Invalid opening calendar range')
  const credentials = yield* loadCredentials
  const calendar = yield* fetchAlpacaCalendar({ credentials, start, end }).pipe(
    Effect.mapError((error) => mapRestError('calendar', error)),
  )
  // A truncated calendar also ends before today. Require a session on each side
  // of a single missing weekday before recording an exchange closure.
  const index = calendar.providerSessions.findIndex((session) => session.date >= date)
  const today = calendar.providerSessions[index]
  const previous = calendar.providerSessions[index - 1]
  if (today === undefined || previous === undefined)
    return yield* failure('calendar', 'Opening calendar does not cover the requested day')
  if (today.date !== date) {
    if (!isClosedWeekdayGap(date, previous.date, today.date))
      return yield* failure('calendar', 'Ambiguous opening calendar gap')
    return {
      status: 'CLOSED' as const,
      previousSession: previous.date,
      nextSession: today.date,
      calendarHash: calendar.normalizedResponseHash,
    }
  }
  const openMs = Date.parse(previous.regularOpenAt)
  const closeMs = Date.parse(previous.regularCloseAt)
  const minutes = (closeMs - openMs) / minuteMs
  if (minutes !== 210 && minutes !== 390) return yield* failure('calendar', 'Unexpected previous session length')
  const panel = yield* readIncrementalPanel(
    credentials,
    { session: previous.date, openMs, minutes },
    {
      symbols: v52CandidateSymbols,
      timeframe: '1Min',
      adjustment: 'raw',
      stepMinutes: 1,
      startIndex: minutes - 30,
      endExclusive: minutes,
    },
  )
  const ingested = yield* Clock.currentTimeMillis
  const prior = Object.entries(panel).flatMap(([symbol, bars]) =>
    (bars ?? []).flatMap((bar, slot) => {
      if (bar == null) return []
      const minute = slot - 30
      const { open, high, low, close, volume } = bar
      return [
        {
          symbol,
          minute,
          open,
          high,
          low,
          close,
          volume,
          eventAt: utcInstantFromEpochMillis(closeMs + minute * minuteMs),
          ingested,
          final: true,
        },
      ]
    }),
  )
  if (prior.length === 0) return yield* failure('bars', 'Empty prior opening history')
  return { calendar, prior }
})

const xenonHistoryChunkSessions = 5
const xenonHistoryMaxSymbolOpenGapMinutes = 5
const xenonHistoryMinOpenBoundarySymbols = Math.ceil(v52CandidateSymbols.length / 2)

export const xenonParityPriorHistory = Effect.fn('intraday-shadow.xenonParityPriorHistory')(function* (
  sessionDate: string,
): Effect.fn.Return<XenonHistorySnapshot, ShadowMarketError, HttpClient.HttpClient> {
  if (!isIsoDate(sessionDate)) {
    return yield* failure('closes', 'Expected an ISO sessionDate for Xenon parity prior history')
  }
  const dayMs = 86_400_000
  const start = utcInstantFromEpochMillis(Date.parse(sessionDate) - 30 * dayMs).slice(0, 10)
  const end = utcInstantFromEpochMillis(Date.parse(sessionDate) - dayMs).slice(0, 10)
  const calendar = yield* shadowCalendar(start, end)
  const sessions = calendar.slice(-xenonHistoryLookbackSessions)
  if (
    sessions.length !== xenonHistoryLookbackSessions ||
    sessions.some((s) => s.session < start || s.session >= sessionDate)
  ) {
    return yield* failure('closes', 'Xenon parity requires 10 prior regular trading sessions')
  }

  const credentials = yield* loadCredentials
  const barsByKey = new Map<
    string,
    {
      readonly minute: number
      readonly o: number
      readonly h: number
      readonly l: number
      readonly c: number
      readonly v: number
    }[]
  >()

  // Aggregate raw regular-session 1m bars per session chunk to match src/market-data/intraday/xenon-history.ts exactly.
  for (let offset = 0; offset < sessions.length; offset += xenonHistoryChunkSessions) {
    const chunk = sessions.slice(offset, offset + xenonHistoryChunkSessions)
    const first = chunk[0]!
    const last = chunk.at(-1)!
    const chunkStartMs = first.openMs
    const chunkEndMs = last.openMs + (last.minutes - 1) * minuteMs
    const sessionByDate = new Map(chunk.map((session) => [session.session, session]))

    // Allocate pagination accumulators per attempt so transient retries restart cleanly without duplicate timestamps.
    const chunkBars = yield* Effect.suspend(() => {
      const lastTimeBySymbol = new Map<string, number>()
      const attemptBars = new Map<
        string,
        {
          readonly minute: number
          readonly o: number
          readonly h: number
          readonly l: number
          readonly c: number
          readonly v: number
        }[]
      >()
      return fetchPagedBars(
        'closes',
        credentials,
        {
          symbols: [...v52CandidateSymbols],
          timeframe: '1Min',
          start: utcInstantFromEpochMillis(chunkStartMs),
          end: utcInstantFromEpochMillis(chunkEndMs),
        },
        AlpacaIntradayBarsPageSchema,
        (symbol, bar) => {
          if (
            !wholeMinuteUtcPattern.test(bar.t) ||
            bar.o <= 0 ||
            bar.c <= 0 ||
            bar.l > Math.min(bar.o, bar.c, bar.vw) ||
            bar.h < Math.max(bar.o, bar.c, bar.vw)
          ) {
            return Effect.fail(failure('closes', 'Malformed IEX 1Min bar for Xenon parity prior history'))
          }
          const timestampMs = parseUtcEpochMs(bar.t)
          if (timestampMs === null || timestampMs < chunkStartMs || timestampMs > chunkEndMs) {
            return Effect.fail(failure('closes', 'IEX 1Min bar timestamp is outside the Xenon parity chunk range'))
          }
          const previousMs = lastTimeBySymbol.get(symbol)
          if (previousMs !== undefined && timestampMs <= previousMs) {
            return Effect.fail(failure('closes', 'IEX 1Min bars must be strictly ascending without duplicates'))
          }
          lastTimeBySymbol.set(symbol, timestampMs)

          const date = accountTradingDate(bar.t)
          const session = sessionByDate.get(date)
          if (session === undefined) return Effect.void
          const closeMs = session.openMs + session.minutes * minuteMs
          if (timestampMs < session.openMs || timestampMs >= closeMs) return Effect.void
          const offsetMs = timestampMs - session.openMs
          if (offsetMs % minuteMs !== 0) {
            return Effect.fail(failure('closes', 'IEX 1Min bar is not aligned to the regular session grid'))
          }
          const minute = offsetMs / minuteMs
          const key = `${date}/${symbol}`
          const list = attemptBars.get(key)
          const entry = { minute, o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v }
          if (list === undefined) attemptBars.set(key, [entry])
          else list.push(entry)
          return Effect.void
        },
        'raw',
      ).pipe(Effect.as(attemptBars))
    }).pipe(Effect.retry(transientShadowRetry))

    for (const [key, list] of chunkBars) {
      barsByKey.set(key, list)
    }
  }

  const histCloses: number[][] = []
  const histRanges: number[][] = []
  const histDvols: number[][] = []
  for (const session of sessions) {
    const closes: number[] = []
    const ranges: number[] = []
    const dvols: number[] = []
    let openBoundaryHits = 0
    for (const symbol of v52CandidateSymbols) {
      const list = barsByKey.get(`${session.session}/${symbol}`)
      if (list === undefined || list.length === 0) {
        return yield* failure('closes', `Missing Xenon parity history for ${symbol} on ${session.session}`)
      }
      const firstBar = list[0]!
      const lastBar = list.at(-1)!
      // Allow up to a 5m quiet open per symbol (matching src/market-data/intraday/xenon-history.ts)
      // while keeping the closing bar strictly exact and requiring majority exact-open coverage.
      if (
        firstBar.minute > xenonHistoryMaxSymbolOpenGapMinutes ||
        lastBar.minute !== session.minutes - 1 ||
        list.length * 390 < pureEtfFullSessionMinimumBars * session.minutes
      ) {
        return yield* failure('closes', `Incomplete Xenon parity history for ${symbol} on ${session.session}`)
      }
      if (firstBar.minute === 0) openBoundaryHits += 1
      let high = firstBar.h
      let low = firstBar.l
      let volume = 0
      for (const bar of list) {
        if (bar.h > high) high = bar.h
        if (bar.l < low) low = bar.l
        volume += bar.v
      }
      closes.push(lastBar.c)
      ranges.push((10_000 * (high - low)) / firstBar.o)
      dvols.push(volume * lastBar.c)
    }
    if (openBoundaryHits < xenonHistoryMinOpenBoundarySymbols) {
      return yield* failure('closes', `Incomplete Xenon parity opening boundary coverage on ${session.session}`)
    }
    histCloses.push(closes)
    histRanges.push(ranges)
    histDvols.push(dvols)
  }
  return {
    histCloses,
    histRanges,
    histDvols,
    lastSymbols: [...v52CandidateSymbols],
  }
})

const noiseHistoryChunkSessions = 5
const noiseHistoryFullSessionMinimumBars = 200

export const v4ShadowNoiseHistory = Effect.fn('intraday-shadow.v4NoiseHistory')(function* (
  priorSessions: readonly ShadowSession[],
): Effect.fn.Return<
  {
    readonly dailyRows: readonly PriorSessionDailySummary[]
    readonly checkpointRows: readonly PriorSessionCheckpointSummary[]
  },
  ShadowMarketError,
  HttpClient.HttpClient
> {
  if (priorSessions.length === 0) {
    return { dailyRows: [], checkpointRows: [] }
  }
  let previousDate: string | null = null
  for (const session of priorSessions) {
    yield* validateShadowSession(session)
    if (previousDate !== null && session.session <= previousDate) {
      return yield* failure('bars', 'Prior sessions for v4 noise history must be strictly ascending')
    }
    previousDate = session.session
  }

  const credentials = yield* loadCredentials
  const noiseSymbols = [...intradayAlphaNoiseAreaSymbols]
  const dailyRows: PriorSessionDailySummary[] = []
  const checkpointRows: PriorSessionCheckpointSummary[] = []

  for (let offset = 0; offset < priorSessions.length; offset += noiseHistoryChunkSessions) {
    const chunk = priorSessions.slice(offset, offset + noiseHistoryChunkSessions)
    const first = chunk[0]!
    const last = chunk.at(-1)!
    const chunkStartMs = first.openMs
    const chunkEndMs = last.openMs + (last.minutes - 1) * minuteMs
    const sessionByDate = new Map(chunk.map((session) => [session.session, session]))
    const barsByKey = new Map<
      string,
      {
        readonly minute: number
        readonly open: number
        readonly high: number
        readonly low: number
        readonly close: number
      }[]
    >()
    const lastTimeBySymbol = new Map<string, number>()

    yield* fetchPagedBars(
      'bars',
      credentials,
      {
        symbols: noiseSymbols,
        timeframe: '1Min',
        start: utcInstantFromEpochMillis(chunkStartMs),
        end: utcInstantFromEpochMillis(chunkEndMs),
      },
      AlpacaIntradayBarsPageSchema,
      (symbol, bar) => {
        if (
          !wholeMinuteUtcPattern.test(bar.t) ||
          bar.l > Math.min(bar.o, bar.c, bar.vw) ||
          bar.h < Math.max(bar.o, bar.c, bar.vw)
        ) {
          return Effect.fail(failure('bars', 'Malformed IEX 1Min noise-history bar'))
        }
        const timestampMs = parseUtcEpochMs(bar.t)
        if (timestampMs === null || timestampMs < chunkStartMs || timestampMs > chunkEndMs) {
          return Effect.fail(failure('bars', 'IEX 1Min noise-history bar is outside the requested chunk interval'))
        }
        const previousMs = lastTimeBySymbol.get(symbol)
        if (previousMs !== undefined && timestampMs <= previousMs) {
          return Effect.fail(failure('bars', 'IEX 1Min noise-history bars must be strictly ascending'))
        }
        lastTimeBySymbol.set(symbol, timestampMs)

        const date = accountTradingDate(bar.t)
        const session = sessionByDate.get(date)
        if (session === undefined) return Effect.void
        const closeMs = session.openMs + session.minutes * minuteMs
        if (timestampMs < session.openMs || timestampMs >= closeMs) return Effect.void
        const minute = (timestampMs - session.openMs) / minuteMs
        if (!Number.isInteger(minute) || minute < 0 || minute >= session.minutes) return Effect.void

        const key = `${symbol}|${session.session}`
        const list = barsByKey.get(key) ?? []
        list.push({ minute, open: bar.o, high: bar.h, low: bar.l, close: bar.c })
        barsByKey.set(key, list)
        return Effect.void
      },
    )

    for (const session of chunk) {
      const minimumBars = Math.floor((noiseHistoryFullSessionMinimumBars * session.minutes) / 390)
      for (const symbol of noiseSymbols) {
        const list = barsByKey.get(`${symbol}|${session.session}`)
        if (list === undefined || list.length < minimumBars || list[0]!.minute !== 0) continue
        const firstBar = list[0]!
        const lastBar = list.at(-1)!
        let high = firstBar.high
        let low = firstBar.low
        for (const bar of list) {
          if (bar.high > high) high = bar.high
          if (bar.low < low) low = bar.low
        }
        dailyRows.push({
          symbol,
          sessionDate: session.session as IsoDate,
          open: firstBar.open,
          high,
          low,
          close: lastBar.close,
        })
        for (const checkpoint of pureEtfCheckpointMinutes) {
          if (checkpoint > session.minutes) continue
          let latestBefore: (typeof list)[number] | undefined
          for (const bar of list) {
            if (bar.minute < checkpoint) latestBefore = bar
            else break
          }
          if (latestBefore !== undefined) {
            checkpointRows.push({
              symbol,
              sessionDate: session.session as IsoDate,
              minuteFromOpen: checkpoint,
              close: latestBefore.close,
            })
          }
        }
      }
    }
  }

  return {
    dailyRows: dailyRows.toSorted(
      (a, b) => a.symbol.localeCompare(b.symbol) || a.sessionDate.localeCompare(b.sessionDate),
    ),
    checkpointRows: checkpointRows.toSorted(
      (a, b) =>
        a.symbol.localeCompare(b.symbol) ||
        a.sessionDate.localeCompare(b.sessionDate) ||
        a.minuteFromOpen - b.minuteFromOpen,
    ),
  }
})

export const v4ShadowShortableAssets = Effect.fn('intraday-shadow.v4ShortableAssets')(function* (
  symbols: readonly string[],
): Effect.fn.Return<Readonly<Record<string, V4AssetShortInfo>>, ShadowMarketError, HttpClient.HttpClient> {
  const uniqueSymbols = yield* validateV4Symbols('assets', symbols)
  const credentials = yield* loadCredentials
  const entries = yield* Effect.forEach(
    uniqueSymbols,
    (symbol) =>
      Effect.gen(function* () {
        const raw = yield* fetchAlpacaAsset({ credentials, symbol }).pipe(
          Effect.mapError((error) => mapRestError('assets', error)),
        )
        const observedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
        const hashResult = canonicalHashV1Result(raw)
        if (Result.isFailure(hashResult)) {
          return yield* failure('assets', `Unable to hash Alpaca asset payload for ${symbol}`)
        }
        const info: V4AssetShortInfo = {
          symbol,
          assetActive: raw.status === 'active',
          tradable: raw.tradable,
          marginable: raw.marginable ?? null,
          shortable: raw.shortable ?? null,
          easyToBorrow: raw.easy_to_borrow ?? null,
          assetHash: hashResult.success,
          observedAt,
        }
        return [symbol, info] as const
      }),
    { concurrency: 4 },
  )
  return Object.freeze(Object.fromEntries(entries))
})

const equityTickerPattern = /^[A-Z][A-Z0-9.-]{0,14}$/

export interface PaperSessionSipBar {
  readonly symbol: string
  readonly at: string
  readonly feed: 'sip'
  readonly closeMicros: string
}

/**
 * Fetches post-embargo raw Consolidated SIP 1-minute bars matching the IEX symbols present in a
 * completed session audit, enabling honest same-minute IEX-vs-SIP close drift reporting.
 */
export const paperSessionSipBars = Effect.fn('daily-sleeves.paperSessionSipBars')(function* (session: {
  readonly date: string
  readonly calendar: { readonly openAt: string; readonly closeAt: string } | null
  readonly market: { readonly bars: readonly { readonly symbol: string; readonly feed: 'iex' | 'sip' }[] }
}): Effect.fn.Return<readonly PaperSessionSipBar[], ShadowMarketError, HttpClient.HttpClient> {
  if (session.calendar === null) return []
  const openMs = parseUtcEpochMs(session.calendar.openAt)
  const closeMs = parseUtcEpochMs(session.calendar.closeAt)
  if (
    !isIsoDate(session.date) ||
    openMs === null ||
    closeMs === null ||
    openMs % minuteMs !== 0 ||
    closeMs % minuteMs !== 0 ||
    closeMs <= openMs
  ) {
    return yield* failure('bars', 'Invalid session calendar bounds for SIP bar drift comparison')
  }
  const now = yield* Clock.currentTimeMillis
  if (closeMs + alpacaSipEmbargoMs > now) return []
  const symbols = [
    ...new Set(
      session.market.bars
        .filter((bar) => bar.feed === 'iex' && !bar.symbol.includes('/') && equityTickerPattern.test(bar.symbol))
        .map((bar) => bar.symbol),
    ),
  ].sort()
  if (symbols.length === 0) return []
  const credentials = yield* loadCredentials
  const lastTimeBySymbol = new Map<string, number>()
  const bars: PaperSessionSipBar[] = []
  yield* fetchPagedBars(
    'bars',
    credentials,
    {
      symbols,
      timeframe: '1Min',
      start: utcInstantFromEpochMillis(openMs),
      end: utcInstantFromEpochMillis(closeMs - minuteMs),
      feed: 'sip',
    },
    AlpacaIntradayBarsPageSchema,
    (symbol, bar) => {
      if (
        !wholeMinuteUtcPattern.test(bar.t) ||
        bar.l > Math.min(bar.o, bar.c, bar.vw) ||
        bar.h < Math.max(bar.o, bar.c, bar.vw)
      ) {
        return Effect.fail(failure('bars', 'Malformed SIP 1Min bar'))
      }
      const timestampMs = parseUtcEpochMs(bar.t)
      if (timestampMs === null || timestampMs < openMs || timestampMs >= closeMs || timestampMs % minuteMs !== 0) {
        return Effect.fail(failure('bars', 'SIP 1Min bar is outside the regular session bounds'))
      }
      const previousMs = lastTimeBySymbol.get(symbol)
      if (previousMs !== undefined && timestampMs <= previousMs) {
        return Effect.fail(failure('bars', 'SIP 1Min bars must be strictly ascending without duplicates'))
      }
      lastTimeBySymbol.set(symbol, timestampMs)
      const closeMicros = priceNumberToMicros(bar.c, 'SIP bar close', 'NEAREST')
      if (Result.isFailure(closeMicros)) {
        return Effect.fail(failure('bars', 'SIP 1Min bar close cannot be encoded as micros'))
      }
      bars.push({
        symbol,
        at: utcInstantFromEpochMillis(timestampMs),
        feed: 'sip',
        closeMicros: closeMicros.success.toString(),
      })
      return Effect.void
    },
    'raw',
  )
  return bars
})
