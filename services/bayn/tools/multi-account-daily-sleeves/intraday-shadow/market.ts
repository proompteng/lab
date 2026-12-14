import { Config, Data, DateTime, Effect, Redacted, Schema } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from 'effect/http'

import { redactedHeaders } from '@/src/broker/alpaca/model'
import {
  IsoDateSchema,
  NonNegativeFiniteSchema,
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  StrictNonEmptyStringSchema,
  UtcSourceTimestampSchema,
  isIsoDate,
} from '@/src/schemas'
import {
  intradayLimits,
  type IntradayBar,
  type Panel,
  type Series,
} from '@/src/strategy/deterministic-intraday-core/model'
import { catchupGroups } from '@/src/strategy/deterministic-intraday-core/sleeves/cross-asset-catchup'
import { openingStocks } from '@/src/strategy/deterministic-intraday-core/sleeves/opening-hour-momentum'
import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'
import { nyTime } from '@/tools/macro-canary-runner/market'

const paperOrigin = 'https://paper-api.alpaca.markets'
const dataOrigin = 'https://data.alpaca.markets'
const minuteMs = 60_000
const openingMinutesLimit = 120
const barsPageLimit = 10_000
const maxPages = 64

const oneSymbols: readonly string[] = [...new Set([...openingStocks, ...intradayLimits.benchmarks])]
const fiveSymbols: readonly string[] = [
  ...new Set(catchupGroups.flatMap((group) => [...group.leaders, ...group.followers])),
]

const wholeHourUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00(?:\.0+)?Z$/
const wholeMinuteUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0+)?Z$/

const WallTimeSchema = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))
const CalendarResponseSchema = Schema.Array(
  Schema.Struct({
    date: IsoDateSchema,
    open: WallTimeSchema,
    close: WallTimeSchema,
  }),
)

const DailyWireBarSchema = Schema.Struct({
  t: UtcSourceTimestampSchema,
  o: PositiveFiniteSchema,
  h: PositiveFiniteSchema,
  l: PositiveFiniteSchema,
  c: PositiveFiniteSchema,
  v: NonNegativeFiniteSchema,
  vw: Schema.optionalKey(NonNegativeFiniteSchema),
  n: Schema.optionalKey(NonNegativeIntegerSchema),
})

const IntradayWireBarSchema = Schema.Struct({
  t: UtcSourceTimestampSchema,
  o: PositiveFiniteSchema,
  h: PositiveFiniteSchema,
  l: PositiveFiniteSchema,
  c: PositiveFiniteSchema,
  vw: PositiveFiniteSchema,
  v: PositiveFiniteSchema,
  n: Schema.optionalKey(NonNegativeIntegerSchema),
})

const makeBarsPageSchema = <S extends Schema.Top>(barSchema: S) =>
  Schema.Struct({
    // Decode with Schema.String so non-symbol keys are never silently dropped as excess properties.
    bars: Schema.Record(Schema.String, Schema.Array(barSchema)),
    next_page_token: Schema.NullOr(StrictNonEmptyStringSchema),
    feed: Schema.optionalKey(StrictNonEmptyStringSchema),
    adjustment: Schema.optionalKey(StrictNonEmptyStringSchema),
    timeframe: Schema.optionalKey(StrictNonEmptyStringSchema),
  })

const DailyBarsPageSchema = makeBarsPageSchema(DailyWireBarSchema)
const IntradayBarsPageSchema = makeBarsPageSchema(IntradayWireBarSchema)

export type ShadowMarketStage = 'config' | 'calendar' | 'closes' | 'bars'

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

const isAllowedGetUrl = (url: URL): boolean =>
  (url.origin === paperOrigin && url.pathname === '/v2/calendar') ||
  (url.origin === dataOrigin && url.pathname === '/v2/stocks/bars')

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

const loadCredentials = Effect.gen(function* () {
  const key = yield* Config.Redacted('BAYN_MACRO_CORE_ALPACA_KEY_ID').pipe(
    Effect.mapError(() => failure('config', 'Missing BAYN_MACRO_CORE_ALPACA_KEY_ID')),
  )
  const secret = yield* Config.Redacted('BAYN_MACRO_CORE_ALPACA_SECRET_KEY').pipe(
    Effect.mapError(() => failure('config', 'Missing BAYN_MACRO_CORE_ALPACA_SECRET_KEY')),
  )
  if (Redacted.value(key).trim().length === 0 || Redacted.value(secret).trim().length === 0) {
    return yield* failure('config', 'Alpaca shadow credentials must not be empty')
  }
  return { key, secret }
})

type Credentials = Effect.Success<typeof loadCredentials>

const getJson = <S extends Schema.ConstraintDecoder<unknown, never>>(
  stage: ShadowMarketStage,
  credentials: Credentials,
  url: URL,
  schema: S,
) =>
  Effect.gen(function* () {
    if (!isAllowedGetUrl(url)) {
      return yield* failure(stage, 'Blocked request outside the fixed Alpaca GET allowlist')
    }
    const http = yield* HttpClient.HttpClient
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader('APCA-API-KEY-ID', Redacted.value(credentials.key)),
      HttpClientRequest.setHeader('APCA-API-SECRET-KEY', Redacted.value(credentials.secret)),
    )
    const response = yield* http
      .execute(request)
      .pipe(Effect.mapError((cause) => failure(stage, 'Alpaca HTTP transport failed', { reason: cause.reason._tag })))
    if (response.status !== 200) {
      return yield* failure(stage, `Alpaca returned HTTP ${response.status}`, { status: response.status })
    }
    const json = yield* response.json.pipe(
      Effect.mapError((cause) => failure(stage, 'Alpaca response was not valid JSON', { reason: cause.reason._tag })),
    )
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError((cause) => failure(stage, 'Unexpected Alpaca response shape', { reason: cause.issue._tag })),
    )
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders),
  )

const buildBarsUrl = (params: {
  readonly symbols: readonly string[]
  readonly timeframe: '1Day' | '1Min' | '5Min'
  readonly start: string
  readonly end: string
  readonly pageToken: string | null
}): URL => {
  const url = new URL('/v2/stocks/bars', dataOrigin)
  url.search = new URLSearchParams({
    symbols: params.symbols.join(','),
    timeframe: params.timeframe,
    start: params.start,
    end: params.end,
    adjustment: 'split',
    asof: '-',
    feed: 'iex',
    sort: 'asc',
    limit: String(barsPageLimit),
    ...(params.pageToken === null ? {} : { page_token: params.pageToken }),
  }).toString()
  return url
}

interface BarsPageOf<Bar> {
  readonly bars: Readonly<Record<string, readonly Bar[]>>
  readonly next_page_token: string | null
  readonly feed?: string
  readonly adjustment?: string
  readonly timeframe?: string
}

const fetchPagedBars = <Bar>(
  stage: 'closes' | 'bars',
  credentials: Credentials,
  query: {
    readonly symbols: readonly string[]
    readonly timeframe: '1Day' | '1Min' | '5Min'
    readonly start: string
    readonly end: string
  },
  schema: Schema.ConstraintDecoder<BarsPageOf<Bar>, never>,
  onBar: (symbol: string, bar: Bar) => Effect.Effect<void, ShadowMarketError>,
) =>
  Effect.gen(function* () {
    const allowedSymbols = new Set(query.symbols)
    const seenTokens = new Set<string>()
    let pageToken: string | null = null
    do {
      const url = buildBarsUrl({ ...query, pageToken })
      const page = yield* getJson(stage, credentials, url, schema)
      if (page.feed !== undefined && page.feed !== 'iex') {
        return yield* failure(stage, 'Alpaca bars response feed must be iex')
      }
      if (page.adjustment !== undefined && page.adjustment !== 'split') {
        return yield* failure(stage, 'Alpaca bars response adjustment must be split')
      }
      if (page.timeframe !== undefined && page.timeframe !== query.timeframe) {
        return yield* failure(stage, `Alpaca bars response timeframe must be ${query.timeframe}`)
      }
      let pageBarCount = 0
      for (const [symbol, rows] of Object.entries(page.bars)) {
        if (!allowedSymbols.has(symbol)) {
          return yield* failure(stage, 'Alpaca bars response contained an unrequested symbol')
        }
        for (const bar of rows) {
          yield* onBar(symbol, bar)
          pageBarCount++
        }
      }
      pageToken = page.next_page_token
      if (pageBarCount === 0 && (seenTokens.size > 0 || pageToken !== null)) {
        return yield* failure(stage, 'Alpaca bars pagination returned an empty continuation')
      }
      if (pageToken !== null) {
        if (seenTokens.has(pageToken) || seenTokens.size >= maxPages - 1) {
          return yield* failure(stage, 'Alpaca bars pagination did not terminate within its bound')
        }
        seenTokens.add(pageToken)
      }
    } while (pageToken !== null)
  })

export const shadowCalendar = Effect.fn('intraday-shadow.calendar')(function* (
  start: string,
  end: string,
): Effect.fn.Return<readonly ShadowSession[], ShadowMarketError, HttpClient.HttpClient> {
  yield* validateDateSpan('calendar', start, end)
  const credentials = yield* loadCredentials
  const url = new URL('/v2/calendar', paperOrigin)
  url.search = new URLSearchParams({ start, end, date_type: 'TRADING' }).toString()
  const rows = yield* getJson('calendar', credentials, url, CalendarResponseSchema)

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
    DailyBarsPageSchema,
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
  credentials: Credentials,
  day: ShadowSession,
  params: {
    readonly symbols: readonly string[]
    readonly timeframe: '1Min' | '5Min'
    readonly stepMinutes: 1 | 5
    readonly startIndex: number
    readonly endExclusive: number
  },
): Effect.Effect<Panel, ShadowMarketError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const count = params.endExclusive - params.startIndex
    if (count === 0) return emptyPanel(params.symbols)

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
      },
      IntradayBarsPageSchema,
      (symbol, bar) => {
        if (
          !wholeMinuteUtcPattern.test(bar.t) ||
          bar.l > Math.min(bar.o, bar.c, bar.vw) ||
          bar.h < Math.max(bar.o, bar.c, bar.vw)
        ) {
          return Effect.fail(failure('bars', `Malformed IEX ${params.timeframe} bar`))
        }
        const timestampMs = parseUtcEpochMs(bar.t)
        if (timestampMs === null || timestampMs < firstOpenMs || timestampMs > lastOpenMs) {
          return Effect.fail(failure('bars', `IEX ${params.timeframe} bar is outside the closed incremental interval`))
        }
        const offsetMs = timestampMs - firstOpenMs
        if (offsetMs % stepMs !== 0) {
          return Effect.fail(failure('bars', `IEX ${params.timeframe} bar is not aligned to the native session grid`))
        }
        const slot = offsetMs / stepMs
        if (!Number.isInteger(slot) || slot < 0 || slot >= count) {
          return Effect.fail(failure('bars', `IEX ${params.timeframe} bar index is out of range`))
        }
        const previousMs = lastTimeBySymbol.get(symbol)
        if (previousMs !== undefined && timestampMs <= previousMs) {
          return Effect.fail(
            failure('bars', `IEX ${params.timeframe} bars must be strictly ascending without duplicates`),
          )
        }
        const series = seriesBySymbol.get(symbol)
        if (series === undefined || series[slot] !== null) {
          return Effect.fail(failure('bars', `Duplicate IEX ${params.timeframe} bar slot`))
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
