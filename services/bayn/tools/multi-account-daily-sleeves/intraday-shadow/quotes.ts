import { Clock, Config, Data, Effect, Redacted, Result, Schema } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from 'effect/http'

import { redactedHeaders } from '@/src/broker/alpaca/model'
import { v48EquityMarketProfile } from '@/src/jev/markets'
import { intradayInstantNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { StrictNonEmptyStringSchema, UtcSourceTimestampSchema, isUtcInstant } from '@/src/schemas'
import { utcInstantFromEpochMillisResult } from '@/src/time'

export type ShadowQuote = {
  readonly at: string
  readonly bid: number
  readonly ask: number
  readonly bidSize: number
  readonly askSize: number
}

export type ShadowQuoteFailureReason =
  | 'config'
  | 'invalid-input'
  | 'transport'
  | 'status'
  | 'decode'
  | 'pagination'
  | 'response'

export class ShadowQuoteError extends Data.TaggedError('ShadowQuoteError')<{
  readonly reason: ShadowQuoteFailureReason
  readonly message: string
  readonly status?: number
}> {}

export const maxShadowQuoteWindowMs = 60_000 as const
export const shadowQuotePageLimit = 10_000 as const
export const maxShadowQuotePages = 20 as const

const alpacaQuotesEndpoint = 'https://data.alpaca.markets/v2/stocks/quotes' as const
type Feed = 'iex' | 'sip'
const alpacaAsof = '-' as const
const alpacaSort = 'asc' as const
const alpacaKeyIdConfig = Config.Redacted('BAYN_MACRO_CORE_ALPACA_KEY_ID')
const alpacaSecretKeyConfig = Config.Redacted('BAYN_MACRO_CORE_ALPACA_SECRET_KEY')

const allowedUniverseSymbols: ReadonlySet<string> = new Set(v48EquityMarketProfile.universe)

// CTA (CQS, Tapes A/B) and UTP (UQDF, Tape C) quote condition codes that explicitly
// designate closed, non-firm, auction, LRP/gap-slow, imbalance, halt, or indicative quotes.
// Regular ('R'), opening ('O'), space (' '), and empty/omitted conditions remain eligible.
const nonExecutableQuoteConditions: ReadonlySet<string> = new Set([
  'C',
  'D',
  'E',
  'F',
  'G',
  'I',
  'K',
  'L',
  'M',
  'N',
  'P',
  'Q',
  'S',
  'T',
  'U',
  'X',
  'Y',
  'Z',
  '4',
])

const ProviderConditionCodeSchema = Schema.String.check(Schema.isMinLength(1))

const WireQuoteSchema = Schema.Struct({
  t: UtcSourceTimestampSchema,
  bp: Schema.Finite,
  bs: Schema.Finite,
  ap: Schema.Finite,
  as: Schema.Finite,
  bx: Schema.optionalKey(Schema.String),
  ax: Schema.optionalKey(Schema.String),
  c: Schema.optionalKey(Schema.NullOr(Schema.Array(ProviderConditionCodeSchema))),
  z: Schema.optionalKey(Schema.String),
})

type WireQuote = typeof WireQuoteSchema.Type

const WireQuotesPageSchema = Schema.Struct({
  quotes: Schema.Record(Schema.String, Schema.Array(WireQuoteSchema)),
  next_page_token: Schema.optionalKey(Schema.NullOr(StrictNonEmptyStringSchema)),
})

const decodeWireQuotesPage = Schema.decodeUnknownResult(WireQuotesPageSchema)

const fail = (reason: ShadowQuoteFailureReason, message: string, status?: number): ShadowQuoteError =>
  new ShadowQuoteError({
    reason,
    message,
    ...(status === undefined ? {} : { status }),
  })

const validateWindow = (
  afterMs: number,
  throughMs: number,
): Result.Result<
  {
    readonly start: string
    readonly end: string
    readonly afterNanos: bigint
    readonly throughNanos: bigint
  },
  ShadowQuoteError
> => {
  if (!Number.isSafeInteger(afterMs) || !Number.isSafeInteger(throughMs) || afterMs < 0 || throughMs < 0) {
    return Result.fail(fail('invalid-input', 'afterMs and throughMs must be non-negative safe integer epoch millis'))
  }
  const afterIso = utcInstantFromEpochMillisResult(afterMs)
  const throughIso = utcInstantFromEpochMillisResult(throughMs)
  if (
    Result.isFailure(afterIso) ||
    Result.isFailure(throughIso) ||
    !isUtcInstant(afterIso.success) ||
    !isUtcInstant(throughIso.success)
  ) {
    return Result.fail(fail('invalid-input', 'afterMs and throughMs must represent valid UTC timestamps'))
  }
  if (throughMs <= afterMs) {
    return Result.fail(fail('invalid-input', 'throughMs must be strictly after afterMs'))
  }
  if (throughMs - afterMs > maxShadowQuoteWindowMs) {
    return Result.fail(fail('invalid-input', `quote window must not exceed ${maxShadowQuoteWindowMs}ms`))
  }
  return Result.succeed({
    // Request strictly after afterMs at nanosecond resolution (afterMs has .mmm000000Z).
    start: `${afterIso.success.slice(0, -1)}000001Z`,
    end: throughIso.success,
    afterNanos: millisecondsAsNanos(afterMs),
    throughNanos: millisecondsAsNanos(throughMs),
  })
}

const validateSymbols = (symbols: readonly string[]): Result.Result<readonly string[], ShadowQuoteError> => {
  const unique = new Set<string>()
  for (const symbol of symbols) {
    if (!allowedUniverseSymbols.has(symbol)) {
      return Result.fail(fail('invalid-input', 'requested symbol is outside v48EquityMarketProfile.universe'))
    }
    unique.add(symbol)
  }
  return Result.succeed([...unique].sort())
}

const isIexExchange = (exchange: string | undefined): boolean =>
  exchange === undefined || exchange === '' || exchange === 'V'

const hasNonExecutableCondition = (conditions: readonly string[] | null | undefined): boolean =>
  conditions !== undefined && conditions !== null && conditions.some((code) => nonExecutableQuoteConditions.has(code))

const toEligibleShadowQuote = (
  feed: Feed,
  quote: WireQuote,
  quoteNanos: bigint,
  afterNanos: bigint,
  throughNanos: bigint,
): ShadowQuote | null => {
  if (quoteNanos <= afterNanos || quoteNanos > throughNanos) return null
  if (feed === 'iex' && (!isIexExchange(quote.bx) || !isIexExchange(quote.ax))) return null
  if (hasNonExecutableCondition(quote.c)) return null
  if (
    quote.bp <= 0 ||
    quote.ap <= 0 ||
    quote.bp > quote.ap ||
    !Number.isSafeInteger(quote.bs) ||
    quote.bs <= 0 ||
    !Number.isSafeInteger(quote.as) ||
    quote.as <= 0
  ) {
    return null
  }
  return Object.freeze({
    at: quote.t,
    bid: quote.bp,
    ask: quote.ap,
    bidSize: quote.bs,
    askSize: quote.as,
  })
}

const buildQuotesUrl = (feed: Feed, symbolsCsv: string, start: string, end: string, pageToken: string | null): URL => {
  const url = new URL(alpacaQuotesEndpoint)
  url.searchParams.set('symbols', symbolsCsv)
  url.searchParams.set('start', start)
  url.searchParams.set('end', end)
  url.searchParams.set('feed', feed)
  url.searchParams.set('asof', alpacaAsof)
  url.searchParams.set('sort', alpacaSort)
  url.searchParams.set('limit', String(feed === 'sip' ? 250 : shadowQuotePageLimit))
  if (pageToken !== null) {
    url.searchParams.set('page_token', pageToken)
  }
  return url
}

const readCredentials = Effect.gen(function* () {
  const key = yield* alpacaKeyIdConfig.pipe(
    Effect.mapError(() => fail('config', 'Alpaca macro core market-data credentials are missing or invalid')),
  )
  const secret = yield* alpacaSecretKeyConfig.pipe(
    Effect.mapError(() => fail('config', 'Alpaca macro core market-data credentials are missing or invalid')),
  )
  const keyValue = Redacted.value(key)
  const secretValue = Redacted.value(secret)
  if (keyValue.trim().length === 0 || secretValue.trim().length === 0) {
    return yield* fail('config', 'Alpaca macro core market-data credentials must not be empty')
  }
  return { keyValue, secretValue }
})

const readQuotes = Effect.fn('intraday-shadow.readQuotes')(function* (
  feed: Feed,
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
): Effect.fn.Return<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> {
  const window = yield* Effect.fromResult(validateWindow(afterMs, throughMs))
  const uniqueSymbols = yield* Effect.fromResult(validateSymbols(symbols))
  if (uniqueSymbols.length === 0) {
    return Object.freeze({})
  }

  const { keyValue, secretValue } = yield* readCredentials
  const http = yield* HttpClient.HttpClient
  const symbolsCsv = uniqueSymbols.join(',')
  const requestedSet: ReadonlySet<string> = new Set(uniqueSymbols)
  const selected = new Map<string, ShadowQuote | null>(uniqueSymbols.map((symbol) => [symbol, null]))
  const remaining = new Set<string>(uniqueSymbols)
  const lastNanosBySymbol = new Map<string, bigint>()
  const seenPageTokens = new Set<string>()

  let pageToken: string | null = null
  for (let pageIndex = 0; pageIndex < maxShadowQuotePages; pageIndex++) {
    const url = buildQuotesUrl(feed, symbolsCsv, window.start, window.end, pageToken)
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader('APCA-API-KEY-ID', keyValue),
      HttpClientRequest.setHeader('APCA-API-SECRET-KEY', secretValue),
    )
    const rawJson = yield* Effect.gen(function* () {
      const response = yield* http
        .execute(request)
        .pipe(Effect.mapError(() => fail('transport', 'Alpaca quotes HTTP transport failed')))
      if (response.status >= 300 && response.status <= 399) {
        return yield* fail('status', 'Alpaca quotes redirect responses are forbidden', response.status)
      }
      if (response.status !== 200) {
        return yield* fail('status', `Alpaca quotes request returned HTTP ${response.status}`, response.status)
      }
      return yield* response.json.pipe(
        Effect.mapError(() => fail('decode', 'Alpaca quotes response was not valid JSON')),
      )
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders),
    )
    const decoded = decodeWireQuotesPage(rawJson)
    if (Result.isFailure(decoded)) {
      return yield* fail('decode', 'Alpaca quotes response violated the expected wire schema')
    }

    let pageRowCount = 0
    for (const [symbol, wireQuotes] of Object.entries(decoded.success.quotes)) {
      if (!requestedSet.has(symbol)) {
        return yield* fail('response', 'Alpaca quotes response contained an unrequested symbol')
      }
      let lastNanos = lastNanosBySymbol.get(symbol)
      for (const wireQuote of wireQuotes) {
        pageRowCount += 1
        const quoteNanos = intradayInstantNanos(wireQuote.t)
        if (lastNanos !== undefined && quoteNanos < lastNanos) {
          return yield* fail('response', 'Alpaca quotes response timestamps were not sorted ascending')
        }
        lastNanos = quoteNanos
        if (!remaining.has(symbol)) continue
        const eligible = toEligibleShadowQuote(feed, wireQuote, quoteNanos, window.afterNanos, window.throughNanos)
        if (eligible !== null) {
          selected.set(symbol, eligible)
          remaining.delete(symbol)
        }
      }
      if (lastNanos !== undefined) {
        lastNanosBySymbol.set(symbol, lastNanos)
      }
    }

    if (remaining.size === 0) break

    const nextPageToken = decoded.success.next_page_token ?? null
    if (nextPageToken === null) break
    if (pageRowCount === 0) {
      return yield* fail('pagination', 'Alpaca quotes pagination returned an empty continuation')
    }
    if (seenPageTokens.has(nextPageToken)) {
      return yield* fail('pagination', 'Alpaca quotes pagination loop detected')
    }
    if (pageIndex + 1 >= maxShadowQuotePages) {
      return yield* fail('pagination', 'Alpaca quotes pagination exceeded the maximum page bound')
    }
    seenPageTokens.add(nextPageToken)
    pageToken = nextPageToken
  }

  return Object.freeze(Object.fromEntries(selected))
})

// Only IEX can price a forward fill.
export const shadowQuotes = (symbols: readonly string[], afterMs: number, throughMs: number) =>
  readQuotes('iex', symbols, afterMs, throughMs)

// Historical comparisons use the same times with a separate feed, after the embargo.
// A busy symbol can span thousands of SIP updates within ten seconds. Read its first page independently.
export const shadowAuditQuotes = Effect.fn('intraday-shadow.audit')(function* (
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
) {
  const now = yield* Clock.currentTimeMillis
  if (throughMs > now - 16 * 60_000) return yield* fail('invalid-input', 'Consolidated quote window is too recent')
  const names = yield* Effect.fromResult(validateSymbols(symbols))
  const books = yield* Effect.forEach(names, (symbol) => readQuotes('sip', [symbol], afterMs, throughMs), {
    concurrency: 2,
  })
  return Object.fromEntries(books.flatMap((book) => Object.entries(book)))
})
