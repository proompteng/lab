import { Effect, Schema } from 'effect'
import type { HttpClient } from 'effect/http'

import { StrictNonEmptyStringSchema, UtcSourceTimestampSchema } from '../../schemas'
import { buildAlpacaDataUrl, type AlpacaDataFeed } from './bars'
import {
  alpacaDataOrigin,
  alpacaRestError,
  defaultAlpacaPageLimit,
  enforceSipEmbargo,
  executeAlpacaGetJson,
  paginateAlpacaPages,
  type AlpacaRestCredentials,
  type AlpacaRestError,
  type AlpacaRetryPolicy,
} from './http'

const ProviderConditionCodeSchema = Schema.String.check(Schema.isMinLength(1))

export const AlpacaWireQuoteSchema = Schema.Struct({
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
export type AlpacaWireQuote = typeof AlpacaWireQuoteSchema.Type

export const AlpacaQuotesPageSchema = Schema.Struct({
  quotes: Schema.Record(Schema.String, Schema.Array(AlpacaWireQuoteSchema)),
  next_page_token: Schema.optionalKey(Schema.NullOr(StrictNonEmptyStringSchema)),
})
export type AlpacaQuotesPage = typeof AlpacaQuotesPageSchema.Type

export const AlpacaLatestQuotesResponseSchema = Schema.Struct({
  quotes: Schema.Record(Schema.String, Schema.NullOr(AlpacaWireQuoteSchema)),
  next_page_token: Schema.optionalKey(Schema.Null),
})
export type AlpacaLatestQuotesResponse = typeof AlpacaLatestQuotesResponseSchema.Type

export interface AlpacaQuotesQuery {
  readonly symbols: readonly string[]
  readonly start: string
  readonly end: string
  readonly feed?: AlpacaDataFeed
  readonly asof?: string
  readonly sort?: 'asc' | 'desc'
  readonly limit?: number
}

export const buildAlpacaQuotesUrl = (params: AlpacaQuotesQuery & { readonly pageToken?: string | null }): URL =>
  buildAlpacaDataUrl({
    kind: 'quotes',
    symbols: params.symbols,
    start: params.start,
    end: params.end,
    feed: params.feed ?? 'iex',
    asof: params.asof ?? '-',
    sort: params.sort ?? 'asc',
    limit: params.limit ?? defaultAlpacaPageLimit,
    ...(params.pageToken === undefined ? {} : { pageToken: params.pageToken }),
  })

export const buildAlpacaLatestQuotesUrl = (params: {
  readonly symbols: readonly string[]
  readonly feed?: AlpacaDataFeed
}): URL => {
  const url = new URL('/v2/stocks/quotes/latest', alpacaDataOrigin)
  url.searchParams.set('symbols', params.symbols.join(','))
  url.searchParams.set('feed', params.feed ?? 'iex')
  return url
}

export const fetchAlpacaLatestQuotes = (options: {
  readonly credentials: AlpacaRestCredentials
  readonly symbols: readonly string[]
  readonly feed?: AlpacaDataFeed
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
}): Effect.Effect<AlpacaLatestQuotesResponse, AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const allowedSymbols = new Set(options.symbols)
    const response = yield* executeAlpacaGetJson(
      {
        url: buildAlpacaLatestQuotesUrl({
          symbols: options.symbols,
          ...(options.feed === undefined ? {} : { feed: options.feed }),
        }),
        credentials: options.credentials,
        label: 'Alpaca quotes',
        ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      AlpacaLatestQuotesResponseSchema,
    )
    if (Object.keys(response.quotes).some((symbol) => !allowedSymbols.has(symbol))) {
      return yield* alpacaRestError('response', 'Unexpected symbol in latest Alpaca quotes snapshot')
    }
    return response
  })

export const fetchAlpacaQuotesPage = (options: {
  readonly credentials: AlpacaRestCredentials
  readonly query: AlpacaQuotesQuery
  readonly pageToken?: string | null
  readonly pageIndex?: number
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
  readonly sipEmbargoCheck?: { readonly throughMs: number; readonly nowMs: number }
}): Effect.Effect<AlpacaQuotesPage, AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if ((options.query.feed ?? 'iex') === 'sip' && options.sipEmbargoCheck !== undefined) {
      yield* Effect.fromResult(enforceSipEmbargo(options.sipEmbargoCheck.throughMs, options.sipEmbargoCheck.nowMs))
    }
    return yield* executeAlpacaGetJson(
      {
        url: buildAlpacaQuotesUrl({
          ...options.query,
          ...(options.pageToken === undefined ? {} : { pageToken: options.pageToken }),
        }),
        credentials: options.credentials,
        label: 'Alpaca quotes',
        ...(options.pageIndex === undefined ? {} : { pageIndex: options.pageIndex }),
        ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      AlpacaQuotesPageSchema,
    )
  })

export const fetchAlpacaQuotesPages = <E = never, R = never>(options: {
  readonly credentials: AlpacaRestCredentials
  readonly query: AlpacaQuotesQuery
  readonly maxPages?: number
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
  readonly sipEmbargoCheck?: { readonly throughMs: number; readonly nowMs: number }
  readonly onPage: (
    page: AlpacaQuotesPage,
    pageIndex: number,
  ) => Effect.Effect<{ readonly itemCount: number; readonly stop?: boolean }, E, R>
}): Effect.Effect<void, AlpacaRestError | E, HttpClient.HttpClient | R> =>
  Effect.gen(function* () {
    if ((options.query.feed ?? 'iex') === 'sip' && options.sipEmbargoCheck !== undefined) {
      yield* Effect.fromResult(enforceSipEmbargo(options.sipEmbargoCheck.throughMs, options.sipEmbargoCheck.nowMs))
    }
    const allowedSymbols = new Set(options.query.symbols)
    yield* paginateAlpacaPages({
      maxPages: options.maxPages ?? 20,
      rejectEmptyContinuation: 'with-next-token',
      label: 'Alpaca quotes',
      fetchPage: (pageToken, pageIndex) =>
        fetchAlpacaQuotesPage({
          credentials: options.credentials,
          query: options.query,
          pageToken,
          pageIndex,
          ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
          ...(options.retry === undefined ? {} : { retry: options.retry }),
        }),
      onPage: (page, pageIndex) =>
        Effect.gen(function* () {
          for (const symbol of Object.keys(page.quotes)) {
            if (!allowedSymbols.has(symbol)) {
              return yield* alpacaRestError('response', 'Alpaca quotes response contained an unrequested symbol', {
                pageIndex,
              })
            }
          }
          const outcome = yield* options.onPage(page, pageIndex)
          return {
            nextPageToken: page.next_page_token ?? null,
            itemCount: outcome.itemCount,
            ...(outcome.stop === undefined ? {} : { stop: outcome.stop }),
          }
        }),
    })
  })
