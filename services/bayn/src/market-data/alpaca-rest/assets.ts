import { Effect, Schema } from 'effect'
import type { HttpClient } from 'effect/http'

import { StrictNonEmptyStringSchema } from '../../schemas'
import {
  alpacaPaperOrigin,
  alpacaRestError,
  executeAlpacaGetJson,
  type AlpacaRestCredentials,
  type AlpacaRestError,
  type AlpacaRetryPolicy,
} from './http'

const assetSymbolPattern = /^[A-Z][A-Z0-9.-]{0,14}$/

export const AlpacaAssetWireSchema = Schema.Struct({
  symbol: StrictNonEmptyStringSchema,
  status: StrictNonEmptyStringSchema,
  class: StrictNonEmptyStringSchema,
  tradable: Schema.Boolean,
  marginable: Schema.optionalKey(Schema.Boolean),
  shortable: Schema.optionalKey(Schema.Boolean),
  easy_to_borrow: Schema.optionalKey(Schema.Boolean),
})
export type AlpacaAssetWire = typeof AlpacaAssetWireSchema.Type

export const buildAlpacaAssetUrl = (params: { readonly symbol: string; readonly origin?: string }): URL =>
  new URL(`/v2/assets/${params.symbol}`, params.origin ?? alpacaPaperOrigin)

export const fetchAlpacaAsset = (options: {
  readonly credentials: AlpacaRestCredentials
  readonly symbol: string
  readonly origin?: string
  readonly allowedTradingOrigins?: readonly string[]
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
}): Effect.Effect<AlpacaAssetWire, AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (!assetSymbolPattern.test(options.symbol)) {
      return yield* alpacaRestError('invalid-input', 'Invalid Alpaca asset symbol')
    }
    const url = buildAlpacaAssetUrl({
      symbol: options.symbol,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    })
    const raw = yield* executeAlpacaGetJson(
      {
        url,
        credentials: options.credentials,
        label: 'Alpaca asset',
        ...(options.allowedTradingOrigins === undefined
          ? {}
          : { allowedTradingOrigins: options.allowedTradingOrigins }),
        ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      AlpacaAssetWireSchema,
    )
    if (raw.symbol !== options.symbol) {
      return yield* alpacaRestError('response', `Alpaca asset response symbol mismatch for ${options.symbol}`)
    }
    return raw
  })
