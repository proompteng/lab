import { Effect, Result, Schema } from 'effect'
import type { HttpClient } from 'effect/http'

import { MarketCalendarResponseSchema, type MarketCalendarObservation } from '../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../broker/alpaca/normalizers'
import { IsoDateSchema, isIsoDate, type IsoDate } from '../../schemas'
import {
  alpacaPaperOrigin,
  alpacaRestError,
  decodeAlpacaJsonText,
  executeAlpacaGetJson,
  executeAlpacaGetText,
  type AlpacaRestCredentials,
  type AlpacaRestError,
  type AlpacaRetryPolicy,
} from './http'

const WallTimeSchema = Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))

export const AlpacaCalendarDaySchema = Schema.Struct({
  date: IsoDateSchema,
  open: WallTimeSchema,
  close: WallTimeSchema,
})
export type AlpacaCalendarDay = typeof AlpacaCalendarDaySchema.Type

export const AlpacaCalendarDaysResponseSchema = Schema.Array(AlpacaCalendarDaySchema)

export interface AlpacaCalendarQuery {
  readonly start: string
  readonly end: string
  readonly origin?: string
  readonly includeDateType?: boolean
}

export const buildAlpacaCalendarUrl = (query: AlpacaCalendarQuery): URL => {
  const url = new URL('/v2/calendar', query.origin ?? alpacaPaperOrigin)
  const params: Record<string, string> = {
    start: query.start,
    end: query.end,
    ...(query.includeDateType === false ? {} : { date_type: 'TRADING' }),
  }
  url.search = new URLSearchParams(params).toString()
  return url
}

const validateCalendarRange = (
  start: string,
  end: string,
): Result.Result<{ readonly start: IsoDate; readonly end: IsoDate }, AlpacaRestError> =>
  !isIsoDate(start) || !isIsoDate(end) || start > end
    ? Result.fail(alpacaRestError('invalid-input', 'Expected an ordered inclusive ISO date range'))
    : Result.succeed({ start, end })

export interface FetchAlpacaCalendarOptions extends AlpacaCalendarQuery {
  readonly credentials: AlpacaRestCredentials
  readonly allowedTradingOrigins?: readonly string[]
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
}

export const fetchAlpacaCalendarRawText = (
  options: FetchAlpacaCalendarOptions,
): Effect.Effect<
  { readonly rawText: string; readonly rows: typeof MarketCalendarResponseSchema.Type },
  AlpacaRestError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(validateCalendarRange(options.start, options.end))
    const url = buildAlpacaCalendarUrl(options)
    const rawText = yield* executeAlpacaGetText({
      url,
      credentials: options.credentials,
      label: 'Alpaca calendar',
      ...(options.allowedTradingOrigins === undefined ? {} : { allowedTradingOrigins: options.allowedTradingOrigins }),
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.retry === undefined ? {} : { retry: options.retry }),
    })
    const rows = yield* Effect.fromResult(
      decodeAlpacaJsonText(rawText, MarketCalendarResponseSchema, { label: 'Alpaca calendar' }),
    )
    return { rawText, rows }
  })

export const fetchAlpacaCalendar = (
  options: FetchAlpacaCalendarOptions,
): Effect.Effect<MarketCalendarObservation, AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const range = yield* Effect.fromResult(validateCalendarRange(options.start, options.end))
    const { rows } = yield* fetchAlpacaCalendarRawText(options)
    const normalized = normalizeMarketCalendarResult(rows, range)
    if (Result.isFailure(normalized)) {
      return yield* alpacaRestError('response', 'Invalid Alpaca market calendar')
    }
    return normalized.success
  })

export const fetchAlpacaCalendarDays = (
  options: FetchAlpacaCalendarOptions,
): Effect.Effect<readonly AlpacaCalendarDay[], AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    yield* Effect.fromResult(validateCalendarRange(options.start, options.end))
    const url = buildAlpacaCalendarUrl(options)
    return yield* executeAlpacaGetJson(
      {
        url,
        credentials: options.credentials,
        label: 'Alpaca calendar',
        ...(options.allowedTradingOrigins === undefined
          ? {}
          : { allowedTradingOrigins: options.allowedTradingOrigins }),
        ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      AlpacaCalendarDaysResponseSchema,
    )
  })
