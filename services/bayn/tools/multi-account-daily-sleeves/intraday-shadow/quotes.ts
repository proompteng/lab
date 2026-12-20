import { entryScreen } from './book'
import { Clock, Config, Data, Effect, Redacted, Result, Schema } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from 'effect/http'

import { redactedHeaders } from '@/src/broker/alpaca/model'
import { currentEquityMarketProfile, v48EquityMarketProfile } from '@/src/jev/markets'
import { marketQuoteMaximumAgeMs } from '@/src/market-data/history'
import { intradayInstantNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { StrictNonEmptyStringSchema, UtcSourceTimestampSchema, isUtcInstant } from '@/src/schemas'
import { intradayAlphaBenchmarkSymbol, intradayAlphaV4CandidateSymbols } from '@/src/strategy/intraday-alpha/constants'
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
export const v4AllowedSymbols: ReadonlySet<string> = new Set([
  ...intradayAlphaV4CandidateSymbols,
  intradayAlphaBenchmarkSymbol,
])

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

const validateSymbols = (
  symbols: readonly string[],
  allowed: ReadonlySet<string> = allowedUniverseSymbols,
): Result.Result<readonly string[], ShadowQuoteError> => {
  const unique = new Set<string>()
  for (const symbol of symbols) {
    if (!allowed.has(symbol)) {
      return Result.fail(
        fail(
          'invalid-input',
          allowed === allowedUniverseSymbols
            ? 'requested symbol is outside v48EquityMarketProfile.universe'
            : 'requested symbol is outside the allowed v4 shadow universe',
        ),
      )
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

const makeQuoteReader = <A>(decode: (input: unknown) => Result.Result<A, unknown>) =>
  Effect.gen(function* () {
    const { keyValue, secretValue } = yield* readCredentials
    const http = yield* HttpClient.HttpClient
    return (url: URL) =>
      Effect.gen(function* () {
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
        const decoded = decode(rawJson)
        if (Result.isFailure(decoded)) {
          return yield* fail('decode', 'Alpaca quotes response violated the expected wire schema')
        }

        return decoded.success
      })
  })

const decodeLatest = Schema.decodeUnknownResult(
  Schema.Struct({
    quotes: Schema.Record(Schema.String, Schema.NullOr(WireQuoteSchema)),
    next_page_token: Schema.optionalKey(Schema.Null),
  }),
)

const readLatestIndications = (
  names: readonly string[],
  maxAgeMs: number,
  allowed: ReadonlySet<string>,
): Effect.Effect<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > maxShadowQuoteWindowMs) {
      return yield* fail('invalid-input', 'maxAgeMs must be a positive integer within maxShadowQuoteWindowMs')
    }
    const symbols = yield* Effect.fromResult(validateSymbols(names, allowed))
    if (symbols.length === 0) return Object.freeze({})
    const url = new URL(alpacaQuotesEndpoint + '/latest')
    url.searchParams.set('symbols', symbols.join(','))
    url.searchParams.set('feed', 'iex')
    const read = yield* makeQuoteReader(decodeLatest)
    const latest = yield* read(url)
    const received = yield* Clock.currentTimeMillis
    const quotes = latest.quotes
    if (Object.keys(quotes).some((s) => !symbols.includes(s)))
      return yield* fail('response', 'Unexpected symbol in latest IEX snapshot')
    const after = millisecondsAsNanos(received - maxAgeMs),
      through = millisecondsAsNanos(received)
    return Object.freeze(
      Object.fromEntries(
        symbols.map((symbol) => {
          const q = quotes[symbol]
          return [symbol, q == null ? null : toEligibleShadowQuote('iex', q, intradayInstantNanos(q.t), after, through)]
        }),
      ),
    )
  })

// Historical windows can be empty for several seconds after publication. Freeze the
// snapshot we can actually read before the decision. Reject future exchange clocks.
export const shadowIndications = Effect.fn('intraday-shadow.indications')(function* (
  names: readonly string[],
): Effect.fn.Return<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> {
  return yield* readLatestIndications(names, entryScreen.maxAgeMs, allowedUniverseSymbols)
})

export const v4ShadowIndications = Effect.fn('intraday-shadow.v4Indications')(function* (
  names: readonly string[],
  maxAgeMs: number = marketQuoteMaximumAgeMs,
): Effect.fn.Return<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> {
  return yield* readLatestIndications(names, maxAgeMs, v4AllowedSymbols)
})

// Only the exact pre-recorded timestamp may confirm a snapshot. Other updates
// cannot fill an empty screen or retrospectively choose a better price.
export type QuoteRead = 'forward' | Readonly<Record<string, string>>

const readQuotes = Effect.fn('intraday-shadow.readQuotes')(function* (
  feed: Feed,
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
  use: QuoteRead = 'forward',
  allowed: ReadonlySet<string> = allowedUniverseSymbols,
): Effect.fn.Return<Readonly<Record<string, ShadowQuote | null>>, ShadowQuoteError, HttpClient.HttpClient> {
  const window = yield* Effect.fromResult(validateWindow(afterMs, throughMs))
  const uniqueSymbols = yield* Effect.fromResult(validateSymbols(symbols, allowed))
  if (uniqueSymbols.length === 0) {
    return Object.freeze({})
  }

  const readPage = yield* makeQuoteReader(decodeWireQuotesPage)
  const symbolsCsv = uniqueSymbols.join(',')
  const requestedSet: ReadonlySet<string> = new Set(uniqueSymbols)
  const selected = new Map<string, ShadowQuote | null>(uniqueSymbols.map((symbol) => [symbol, null]))
  const remaining = new Set<string>(uniqueSymbols)
  const candidateNanosBySymbol = new Map<string, bigint>()
  const lastNanosBySymbol = new Map<string, bigint>()
  const seenPageTokens = new Set<string>()

  let pageToken: string | null = null
  for (let pageIndex = 0; pageIndex < maxShadowQuotePages; pageIndex++) {
    const url = buildQuotesUrl(feed, symbolsCsv, window.start, window.end, pageToken)
    const page = yield* readPage(url)
    let pageRowCount = 0
    for (const [symbol, wireQuotes] of Object.entries(page.quotes)) {
      if (!requestedSet.has(symbol)) {
        return yield* fail('response', 'Alpaca quotes response contained an unrequested symbol')
      }
      const pin = use === 'forward' ? undefined : use[symbol]
      if (use !== 'forward' && !Schema.is(UtcSourceTimestampSchema)(pin))
        return yield* fail('invalid-input', 'Indication requires a recorded quote instant')
      const at = pin === undefined ? undefined : intradayInstantNanos(pin)
      let lastNanos = lastNanosBySymbol.get(symbol)
      for (const wireQuote of wireQuotes) {
        pageRowCount += 1
        const quoteNanos = intradayInstantNanos(wireQuote.t)
        if (lastNanos !== undefined && quoteNanos < lastNanos) {
          return yield* fail('response', 'Alpaca quotes response timestamps were not sorted ascending')
        }
        const tied = lastNanos === quoteNanos
        lastNanos = quoteNanos
        if (!remaining.has(symbol)) continue
        if (use === 'forward') {
          // A forward mark settles only after seeing a strictly later timestamp or a tie.
          // Without a venue sequence, any equal-ns sibling voids the candidate with no fallback.
          const candidateNanos = candidateNanosBySymbol.get(symbol)
          if (candidateNanos !== undefined) {
            if (quoteNanos === candidateNanos) {
              selected.set(symbol, null)
            }
            candidateNanosBySymbol.delete(symbol)
            remaining.delete(symbol)
            continue
          }
        }
        const eligible = toEligibleShadowQuote(feed, wireQuote, quoteNanos, window.afterNanos, window.throughNanos)
        if (at !== undefined) {
          // An equal-nanosecond sibling makes the frozen price ambiguous, including across pages.
          if (quoteNanos === at) selected.set(symbol, tied ? null : eligible)
        } else if (eligible !== null) {
          if (tied) {
            selected.set(symbol, null)
            remaining.delete(symbol)
          } else {
            selected.set(symbol, eligible)
            candidateNanosBySymbol.set(symbol, quoteNanos)
          }
        }
      }
      if (lastNanos !== undefined) {
        lastNanosBySymbol.set(symbol, lastNanos)
      }
    }

    if (remaining.size === 0) break

    const nextPageToken = page.next_page_token ?? null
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
export const shadowQuotes = (
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
  use: QuoteRead = 'forward',
) => readQuotes('iex', symbols, afterMs, throughMs, use)

export const v4ShadowQuotes = (
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
  use: QuoteRead = 'forward',
) => readQuotes('iex', symbols, afterMs, throughMs, use, v4AllowedSymbols)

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

export const v4ShadowAuditQuotes = Effect.fn('intraday-shadow.v4Audit')(function* (
  symbols: readonly string[],
  afterMs: number,
  throughMs: number,
) {
  const now = yield* Clock.currentTimeMillis
  if (throughMs > now - 16 * 60_000) return yield* fail('invalid-input', 'Consolidated quote window is too recent')
  const names = yield* Effect.fromResult(validateSymbols(symbols, v4AllowedSymbols))
  const books = yield* Effect.forEach(
    names,
    (symbol) => readQuotes('sip', [symbol], afterMs, throughMs, 'forward', v4AllowedSymbols),
    {
      concurrency: 2,
    },
  )
  return Object.fromEntries(books.flatMap((book) => Object.entries(book)))
})

type FillWindow = { symbol: string; first: number; last: number; instants: bigint[] }
const paperSymbols: ReadonlySet<string> = new Set(currentEquityMarketProfile.universe)
const priceMicros = (price: number) => {
  const n = Math.round(price * 1_000_000)
  return Number.isSafeInteger(n) && n > 0 && n / 1_000_000 === price ? String(n) : null
}

// Keep only the last update strictly before each fill, including conflicting timestamps
// and withdrawals. Skipping a non-firm update would resurrect the previous quote.
const priorTouches = (
  symbol: string,
  instants: readonly bigint[],
  quotes: readonly WireQuote[],
  afterNanos: bigint,
  throughNanos: bigint,
) => {
  const selected = new Set<WireQuote>()
  const times = quotes.map((q) => intradayInstantNanos(q.t))
  if (times.some((n, i) => n <= afterNanos || n > throughNanos || (i > 0 && n < times[i - 1]!)))
    return Result.fail(fail('response', 'Invalid paper fill quote ordering or range'))
  let next = 0,
    first = 0
  for (const instant of instants) {
    while (next < times.length && times[next]! < instant) {
      if (next === 0 || times[next] !== times[next - 1]) first = next
      next++
    }
    for (let i = first; i < next; i++) selected.add(quotes[i]!)
  }
  return Result.succeed(
    [...selected].map((q) => {
      const meta = { symbol, feed: 'sip' as const, at: q.t }
      const bidMicros = priceMicros(q.bp)
      const askMicros = priceMicros(q.ap)
      return bidMicros !== null &&
        askMicros !== null &&
        toEligibleShadowQuote('sip', q, intradayInstantNanos(q.t), afterNanos, throughNanos) !== null
        ? { ...meta, bidMicros, askMicros, bidShares: q.bs, askShares: q.as }
        : { ...meta, bidMicros: null, askMicros: null, bidShares: 0, askShares: 0 }
    }),
  )
}

export const paperFillQuotes = Effect.fn('daily-sleeves.paperFillQuotes')(function* (
  fills: readonly { readonly symbol: string; readonly at: string }[],
) {
  if (fills.length === 0) return []
  const cutoff = (yield* Clock.currentTimeMillis) - 16 * 60_000
  const windows: FillWindow[] = []
  for (const { symbol, at } of fills.toSorted(
    (a, b) => a.symbol.localeCompare(b.symbol) || Date.parse(a.at) - Date.parse(b.at),
  )) {
    const ms = Date.parse(at)
    if (!paperSymbols.has(symbol) || !Schema.is(UtcSourceTimestampSchema)(at) || ms + 1 > cutoff)
      return yield* fail('invalid-input', 'Unexpected or recent PAPER fill')
    const last = windows.at(-1)
    if (last === undefined || last.symbol !== symbol || ms - last.first > 5_000) {
      windows.push({ symbol, first: ms, last: ms, instants: [intradayInstantNanos(at)] })
    } else {
      last.last = ms
      last.instants.push(intradayInstantNanos(at))
    }
  }
  if (windows.length > 96) return yield* fail('invalid-input', 'Too many paper fill windows')
  const readPage = yield* makeQuoteReader(decodeWireQuotesPage)
  const result = []
  for (const [index, { symbol, first, last, instants }] of windows.entries()) {
    if (index > 0) yield* Effect.sleep('500 millis')
    // Include the two-second freshness boundary and the last sub-millisecond fill.
    const window = yield* Effect.fromResult(validateWindow(first - 2001, last + 1))
    const url = buildQuotesUrl('sip', symbol, window.start, window.end, null)
    url.searchParams.set('limit', String(shadowQuotePageLimit))
    const page = yield* readPage(url)
    if (page.next_page_token != null) return yield* fail('pagination', 'Incomplete SIP fill window')
    const rows = page.quotes[symbol] ?? []
    if (Object.keys(page.quotes).some((k) => k !== symbol) || rows.length > shadowQuotePageLimit)
      return yield* fail('response', 'Unexpected SIP fill book')
    instants.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    result.push(
      ...(yield* Effect.fromResult(priorTouches(symbol, instants, rows, window.afterNanos, window.throughNanos))),
    )
  }
  return result
})
