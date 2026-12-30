import { Effect, Schema } from 'effect'
import type { HttpClient } from 'effect/http'

import {
  NonNegativeFiniteSchema,
  NonNegativeIntegerSchema,
  PositiveFiniteSchema,
  StrictNonEmptyStringSchema,
  UtcSourceTimestampSchema,
} from '../../schemas'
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

export type AlpacaDataFeed = 'iex' | 'sip'
export type AlpacaBarsAdjustment = 'raw' | 'split'
export type AlpacaBarsTimeframe = '1Day' | '1Min' | '5Min'
export type AlpacaDataEndpointKind = 'bars' | 'quotes' | 'trades'

export const AlpacaDailyWireBarSchema = Schema.Struct({
  t: UtcSourceTimestampSchema,
  o: PositiveFiniteSchema,
  h: PositiveFiniteSchema,
  l: PositiveFiniteSchema,
  c: PositiveFiniteSchema,
  v: NonNegativeFiniteSchema,
  vw: Schema.optionalKey(NonNegativeFiniteSchema),
  n: Schema.optionalKey(NonNegativeIntegerSchema),
})
export type AlpacaDailyWireBar = typeof AlpacaDailyWireBarSchema.Type

export const AlpacaIntradayWireBarSchema = Schema.Struct({
  t: UtcSourceTimestampSchema,
  o: PositiveFiniteSchema,
  h: PositiveFiniteSchema,
  l: PositiveFiniteSchema,
  c: PositiveFiniteSchema,
  vw: PositiveFiniteSchema,
  v: PositiveFiniteSchema,
  n: Schema.optionalKey(NonNegativeIntegerSchema),
})
export type AlpacaIntradayWireBar = typeof AlpacaIntradayWireBarSchema.Type

export interface AlpacaBarsPageOf<Bar> {
  readonly bars: Readonly<Record<string, readonly Bar[]>>
  readonly next_page_token: string | null
  readonly feed?: string
  readonly adjustment?: string
  readonly timeframe?: string
}

export const makeAlpacaBarsPageSchema = <S extends Schema.Top>(barSchema: S) =>
  Schema.Struct({
    // Decode with Schema.String so non-symbol keys are never silently dropped as excess properties.
    bars: Schema.Record(Schema.String, Schema.Array(barSchema)),
    next_page_token: Schema.NullOr(StrictNonEmptyStringSchema),
    feed: Schema.optionalKey(StrictNonEmptyStringSchema),
    adjustment: Schema.optionalKey(StrictNonEmptyStringSchema),
    timeframe: Schema.optionalKey(StrictNonEmptyStringSchema),
  })

export const AlpacaDailyBarsPageSchema = makeAlpacaBarsPageSchema(AlpacaDailyWireBarSchema)
export const AlpacaIntradayBarsPageSchema = makeAlpacaBarsPageSchema(AlpacaIntradayWireBarSchema)

export interface AlpacaDataUrlParams {
  readonly kind: AlpacaDataEndpointKind
  readonly symbols: readonly string[]
  readonly start: string
  readonly end: string
  readonly asof?: string
  readonly feed?: AlpacaDataFeed
  readonly sort?: 'asc' | 'desc'
  readonly limit?: number
  readonly timeframe?: AlpacaBarsTimeframe
  readonly adjustment?: AlpacaBarsAdjustment
  readonly pageToken?: string | null
}

export const buildAlpacaDataUrl = (params: AlpacaDataUrlParams): URL => {
  const url = new URL(`/v2/stocks/${params.kind}`, alpacaDataOrigin)
  url.searchParams.set('symbols', params.symbols.join(','))
  if (params.timeframe !== undefined) url.searchParams.set('timeframe', params.timeframe)
  url.searchParams.set('start', params.start)
  url.searchParams.set('end', params.end)
  if (params.adjustment !== undefined) url.searchParams.set('adjustment', params.adjustment)
  url.searchParams.set('asof', params.asof ?? '-')
  url.searchParams.set('feed', params.feed ?? 'iex')
  url.searchParams.set('sort', params.sort ?? 'asc')
  url.searchParams.set('limit', String(params.limit ?? defaultAlpacaPageLimit))
  if (params.pageToken !== undefined && params.pageToken !== null) {
    url.searchParams.set('page_token', params.pageToken)
  }
  return url
}

export interface AlpacaBarsQuery {
  readonly symbols: readonly string[]
  readonly timeframe: AlpacaBarsTimeframe
  readonly start: string
  readonly end: string
  readonly adjustment?: AlpacaBarsAdjustment
  readonly asof?: string
  readonly feed?: AlpacaDataFeed
  readonly limit?: number
}

export const buildAlpacaBarsUrl = (params: AlpacaBarsQuery & { readonly pageToken?: string | null }): URL =>
  buildAlpacaDataUrl({
    kind: 'bars',
    symbols: params.symbols,
    timeframe: params.timeframe,
    start: params.start,
    end: params.end,
    adjustment: params.adjustment ?? 'split',
    asof: params.asof ?? '-',
    feed: params.feed ?? 'iex',
    sort: 'asc',
    limit: params.limit ?? defaultAlpacaPageLimit,
    ...(params.pageToken === undefined ? {} : { pageToken: params.pageToken }),
  })

export const fetchAlpacaBarsPages = <Bar, E = never, R = never>(options: {
  readonly credentials: AlpacaRestCredentials
  readonly query: AlpacaBarsQuery
  readonly schema: Schema.ConstraintDecoder<AlpacaBarsPageOf<Bar>, never>
  readonly maxPages?: number
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
  readonly sipEmbargoCheck?: { readonly throughMs: number; readonly nowMs: number }
  readonly onBar: (symbol: string, bar: Bar) => Effect.Effect<void, E, R>
}): Effect.Effect<void, AlpacaRestError | E, HttpClient.HttpClient | R> =>
  Effect.gen(function* () {
    const expectedFeed: AlpacaDataFeed = options.query.feed ?? 'iex'
    const expectedAdjustment: AlpacaBarsAdjustment = options.query.adjustment ?? 'split'
    if (expectedFeed === 'sip' && options.sipEmbargoCheck !== undefined) {
      yield* Effect.fromResult(enforceSipEmbargo(options.sipEmbargoCheck.throughMs, options.sipEmbargoCheck.nowMs))
    }
    const allowedSymbols = new Set(options.query.symbols)
    yield* paginateAlpacaPages({
      maxPages: options.maxPages ?? 64,
      rejectEmptyContinuation: 'any-continuation',
      label: 'Alpaca bars',
      fetchPage: (pageToken, pageIndex) =>
        executeAlpacaGetJson(
          {
            url: buildAlpacaBarsUrl({
              ...options.query,
              adjustment: expectedAdjustment,
              feed: expectedFeed,
              pageToken,
            }),
            credentials: options.credentials,
            pageIndex,
            label: 'Alpaca bars',
            ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
            ...(options.retry === undefined ? {} : { retry: options.retry }),
          },
          options.schema,
        ),
      onPage: (page, pageIndex) =>
        Effect.gen(function* () {
          if (page.feed !== undefined && page.feed !== expectedFeed) {
            return yield* alpacaRestError('response', `Alpaca bars response feed must be ${expectedFeed}`, {
              pageIndex,
            })
          }
          if (page.adjustment !== undefined && page.adjustment !== expectedAdjustment) {
            return yield* alpacaRestError('response', `Alpaca bars response adjustment must be ${expectedAdjustment}`, {
              pageIndex,
            })
          }
          if (page.timeframe !== undefined && page.timeframe !== options.query.timeframe) {
            return yield* alpacaRestError(
              'response',
              `Alpaca bars response timeframe must be ${options.query.timeframe}`,
              { pageIndex },
            )
          }
          let pageBarCount = 0
          for (const [symbol, rows] of Object.entries(page.bars)) {
            if (!allowedSymbols.has(symbol)) {
              return yield* alpacaRestError('response', 'Alpaca bars response contained an unrequested symbol', {
                pageIndex,
              })
            }
            for (const bar of rows) {
              yield* options.onBar(symbol, bar)
              pageBarCount += 1
            }
          }
          return { nextPageToken: page.next_page_token, itemCount: pageBarCount }
        }),
    })
  })
