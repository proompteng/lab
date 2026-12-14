import { Result, Schema, pipe } from 'effect'

import {
  DigitsSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../../schemas'
import { IntradaySnapshotFailure } from './model'

const FiniteNumericStringSchema = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0 && value.trim() === value && Number.isFinite(Number(value)), {
    expected: 'a finite numeric string',
  }),
)
const NumericSchema = Schema.Union([Schema.Finite, FiniteNumericStringSchema])
const numericValue = (value: number | string): number => (typeof value === 'number' ? value : Number(value))
const hasExpectedDelayClass = (row: {
  readonly feed: 'iex' | 'sip' | 'delayed_sip' | 'us'
  readonly delay_class: string
  readonly market_session: string
  readonly native_payload?: string
}): boolean =>
  (['pre', 'regular', 'post'].includes(row.market_session) &&
    row.feed === 'iex' &&
    row.delay_class === 'real_time_exchange_only') ||
  (row.market_session === 'regular' && row.feed === 'sip' && row.delay_class === 'real_time_consolidated') ||
  (row.market_session === 'regular' && row.feed === 'delayed_sip' && row.delay_class === 'delayed_15m_consolidated') ||
  (row.feed === 'us' &&
    row.delay_class === 'real_time_crypto' &&
    row.market_session === 'continuous' &&
    row.native_payload !== undefined)
const BooleanIntegerSchema = Schema.Union([Schema.Literals([0, 1]), Schema.Literals(['0', '1'])])
const PartitionSchema = Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), DigitsSchema])
const SchemaVersionSchema = Schema.Union([Schema.Literal(1), Schema.Literal('1')])

const identityFields = {
  provider: Schema.Literal('alpaca'),
  universe_id: StrictNonEmptyStringSchema,
  universe_symbol_hash: Schema.String,
  feed: Schema.Literals(['iex', 'sip', 'delayed_sip', 'us']),
  market_session: Schema.Literals(['pre', 'regular', 'post', 'continuous']),
  native_payload: Schema.optionalKey(Schema.String),
  delay_class: Schema.Literals([
    'real_time_exchange_only',
    'real_time_consolidated',
    'delayed_15m_consolidated',
    'real_time_crypto',
  ]),
  symbol: Schema.String,
  event_at: Schema.Union([UtcInstantSchema, UtcOrderTimestampSchema]),
  ingested_at: Schema.Union([UtcInstantSchema, UtcOrderTimestampSchema]),
  source_topic: StrictNonEmptyStringSchema,
  source_partition: PartitionSchema,
  source_offset: DigitsSchema,
  schema_version: SchemaVersionSchema,
} as const

export const IntradayBarRowSchema = Schema.Struct({
  ...identityFields,
  channel: Schema.Literals(['bars', 'updatedBars']),
  is_final: BooleanIntegerSchema,
  open: NumericSchema,
  high: NumericSchema,
  low: NumericSchema,
  close: NumericSchema,
  volume: NumericSchema,
  vwap: Schema.NullOr(NumericSchema),
  trade_count: Schema.NullOr(DigitsSchema),
}).check(
  Schema.makeFilter(
    (row) => {
      const open = numericValue(row.open)
      const high = numericValue(row.high)
      const low = numericValue(row.low)
      const close = numericValue(row.close)
      const vwap = row.vwap === null ? null : numericValue(row.vwap)
      return (
        hasExpectedDelayClass(row) &&
        open > 0 &&
        high > 0 &&
        low > 0 &&
        close > 0 &&
        high >= Math.max(open, close, low) &&
        low <= Math.min(open, close, high) &&
        numericValue(row.volume) >= 0 &&
        (vwap === null || vwap > 0)
      )
    },
    { expected: 'positive consistent OHLC, non-negative volume, and positive nullable VWAP' },
  ),
)

export const IntradayQuoteRowSchema = Schema.Struct({
  ...identityFields,
  bid_price: NumericSchema,
  bid_size: NumericSchema,
  ask_price: NumericSchema,
  ask_size: NumericSchema,
}).check(
  Schema.makeFilter(
    (row) => {
      const bid = numericValue(row.bid_price)
      const ask = numericValue(row.ask_price)
      const bidSize = numericValue(row.bid_size)
      const askSize = numericValue(row.ask_size)
      return (
        hasExpectedDelayClass(row) &&
        bid >= 0 &&
        ask >= 0 &&
        bidSize >= 0 &&
        askSize >= 0 &&
        (bid > 0 || bidSize === 0) &&
        (ask > 0 || askSize === 0) &&
        (bid === 0 || ask === 0 || bid <= ask)
      )
    },
    { expected: 'non-negative uncrossed quote sides, with zero size on a withdrawn price' },
  ),
)

const IntradayTradeRowSchema = Schema.Struct({
  ...identityFields,
  price: NumericSchema,
  size: NumericSchema,
}).check(
  Schema.makeFilter((row) => hasExpectedDelayClass(row) && numericValue(row.price) > 0 && numericValue(row.size) > 0, {
    expected: 'positive trade price and size',
  }),
)

const IntradayArchiveWatermarkRowSchema = Schema.Struct({
  source_topic: StrictNonEmptyStringSchema,
  source_partition: PartitionSchema,
  inclusive_last_offset: DigitsSchema,
})

export type IntradayBarRow = typeof IntradayBarRowSchema.Type
export type IntradayQuoteRow = typeof IntradayQuoteRowSchema.Type
export type IntradayTradeRow = typeof IntradayTradeRowSchema.Type
export type IntradayArchiveWatermarkRow = typeof IntradayArchiveWatermarkRowSchema.Type

const makeRowsDecoder = <A>(kind: 'bars' | 'quotes' | 'trades' | 'watermarks', schema: Schema.Codec<A, A>) => {
  const array = Schema.Array(schema)
  const decode = Schema.decodeUnknownResult(array, strictParseOptions)
  const archive = (rows: readonly unknown[]): Result.Result<readonly A[], IntradaySnapshotFailure> =>
    pipe(
      decode(rows),
      Result.mapError(
        (cause) =>
          new IntradaySnapshotFailure({
            reason: 'rows',
            message: `intraday ${kind} rows do not match the archive contract`,
            cause,
          }),
      ),
    )
  const decodeGenerated = Schema.decodeUnknownResult(array)
  return {
    archive,
    // Generated row literals have no excess properties. Keep the archive decoder's diagnostics on rejection.
    generated: (
      rows: readonly { readonly [K in keyof A]: unknown }[],
    ): Result.Result<readonly A[], IntradaySnapshotFailure> => {
      const decoded = decodeGenerated(rows)
      return Result.isSuccess(decoded) ? Result.succeed(decoded.success) : archive(rows)
    },
  }
}

const barRows = makeRowsDecoder('bars', IntradayBarRowSchema)
const quoteRows = makeRowsDecoder('quotes', IntradayQuoteRowSchema)
const tradeRows = makeRowsDecoder('trades', IntradayTradeRowSchema)

export const decodeIntradayBarRows = barRows.archive
export const decodeIntradayQuoteRows = quoteRows.archive
export const decodeIntradayTradeRows = tradeRows.archive
export const decodeIntradayArchiveWatermarkRows = makeRowsDecoder(
  'watermarks',
  IntradayArchiveWatermarkRowSchema,
).archive

export const decodeGeneratedIntradayBarRows = barRows.generated
export const decodeGeneratedIntradayQuoteRows = quoteRows.generated
export const decodeGeneratedIntradayTradeRows = tradeRows.generated
