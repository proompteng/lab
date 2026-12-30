import { Result, Schema, pipe } from 'effect'

import {
  DigitsSchema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  isStrictNonEmptyString,
  isUtcInstant,
  isUtcOrderTimestamp,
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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

const isDigits = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const length = value.length
  if (length === 0) return false
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

const isValidPartition = (value: unknown): value is number | string =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || isDigits(value)

const isValidBooleanInteger = (value: unknown): value is 0 | 1 | '0' | '1' =>
  value === 0 || value === 1 || value === '0' || value === '1'

const isValidSchemaVersion = (value: unknown): value is 1 | '1' => value === 1 || value === '1'

const isValidUtcTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && (isUtcOrderTimestamp(value) || isUtcInstant(value))

const isStrictNonEmpty = (value: unknown): value is string => typeof value === 'string' && isStrictNonEmptyString(value)

const parseFiniteNumeric = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN
  if (typeof value !== 'string') return Number.NaN
  const length = value.length
  if (length === 0) return Number.NaN
  const first = value.charCodeAt(0)
  const last = value.charCodeAt(length - 1)
  if (first <= 32 || last <= 32 || ((first >= 127 || last >= 127) && value.trim() !== value)) return Number.NaN
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

const isValidFeed = (value: unknown): value is 'iex' | 'sip' | 'delayed_sip' | 'us' =>
  value === 'iex' || value === 'sip' || value === 'delayed_sip' || value === 'us'

const isValidMarketSession = (value: unknown): value is 'pre' | 'regular' | 'post' | 'continuous' =>
  value === 'pre' || value === 'regular' || value === 'post' || value === 'continuous'

const isValidDelayClass = (
  value: unknown,
): value is 'real_time_exchange_only' | 'real_time_consolidated' | 'delayed_15m_consolidated' | 'real_time_crypto' =>
  value === 'real_time_exchange_only' ||
  value === 'real_time_consolidated' ||
  value === 'delayed_15m_consolidated' ||
  value === 'real_time_crypto'

const isExpectedDelayClass = (
  feed: 'iex' | 'sip' | 'delayed_sip' | 'us',
  marketSession: 'pre' | 'regular' | 'post' | 'continuous',
  delayClass: string,
  hasNativePayload: boolean,
): boolean =>
  ((marketSession === 'pre' || marketSession === 'regular' || marketSession === 'post') &&
    feed === 'iex' &&
    delayClass === 'real_time_exchange_only') ||
  (marketSession === 'regular' && feed === 'sip' && delayClass === 'real_time_consolidated') ||
  (marketSession === 'regular' && feed === 'delayed_sip' && delayClass === 'delayed_15m_consolidated') ||
  (feed === 'us' && delayClass === 'real_time_crypto' && marketSession === 'continuous' && hasNativePayload)

const barFieldCount = Object.keys(IntradayBarRowSchema.fields).length
const quoteFieldCount = Object.keys(IntradayQuoteRowSchema.fields).length
const tradeFieldCount = Object.keys(IntradayTradeRowSchema.fields).length
const watermarkFieldCount = Object.keys(IntradayArchiveWatermarkRowSchema.fields).length

const hasStrictOwnKeys = (row: Record<string, unknown>, expectedCount: number): boolean =>
  Object.getOwnPropertyNames(row).length === expectedCount && Object.getOwnPropertySymbols(row).length === 0

const fastDecodeBarRow = (raw: unknown, strict: boolean): IntradayBarRow | undefined => {
  if (!isPlainObject(raw)) return undefined
  const hasNative = Object.hasOwn(raw, 'native_payload')
  const nativePayload = hasNative ? raw['native_payload'] : undefined
  if (hasNative && typeof nativePayload !== 'string') return undefined
  if (strict && !hasStrictOwnKeys(raw, hasNative ? barFieldCount : barFieldCount - 1)) return undefined

  const provider = raw['provider']
  const universeId = raw['universe_id']
  const universeSymbolHash = raw['universe_symbol_hash']
  const feed = raw['feed']
  const marketSession = raw['market_session']
  const delayClass = raw['delay_class']
  const symbol = raw['symbol']
  const eventAt = raw['event_at']
  const ingestedAt = raw['ingested_at']
  const sourceTopic = raw['source_topic']
  const sourcePartition = raw['source_partition']
  const sourceOffset = raw['source_offset']
  const schemaVersion = raw['schema_version']
  const channel = raw['channel']
  const isFinal = raw['is_final']
  const openRaw = raw['open']
  const highRaw = raw['high']
  const lowRaw = raw['low']
  const closeRaw = raw['close']
  const volumeRaw = raw['volume']
  const vwapRaw = raw['vwap']
  const tradeCount = raw['trade_count']

  if (
    provider !== 'alpaca' ||
    !isStrictNonEmpty(universeId) ||
    typeof universeSymbolHash !== 'string' ||
    !isValidFeed(feed) ||
    !isValidMarketSession(marketSession) ||
    !isValidDelayClass(delayClass) ||
    !isExpectedDelayClass(feed, marketSession, delayClass, hasNative) ||
    typeof symbol !== 'string' ||
    !isValidUtcTimestamp(eventAt) ||
    !isValidUtcTimestamp(ingestedAt) ||
    !isStrictNonEmpty(sourceTopic) ||
    !isValidPartition(sourcePartition) ||
    !isDigits(sourceOffset) ||
    !isValidSchemaVersion(schemaVersion) ||
    (channel !== 'bars' && channel !== 'updatedBars') ||
    !isValidBooleanInteger(isFinal) ||
    (tradeCount !== null && !isDigits(tradeCount))
  )
    return undefined

  const open = parseFiniteNumeric(openRaw)
  const high = parseFiniteNumeric(highRaw)
  const low = parseFiniteNumeric(lowRaw)
  const close = parseFiniteNumeric(closeRaw)
  const volume = parseFiniteNumeric(volumeRaw)
  const vwap = vwapRaw === null ? null : parseFiniteNumeric(vwapRaw)
  if (
    !(open > 0) ||
    !(high > 0) ||
    !(low > 0) ||
    !(close > 0) ||
    !(high >= open && high >= close && high >= low) ||
    !(low <= open && low <= close) ||
    !(volume >= 0) ||
    (vwap !== null && !(vwap > 0))
  )
    return undefined

  const out: IntradayBarRow = {
    provider,
    universe_id: universeId,
    universe_symbol_hash: universeSymbolHash,
    feed,
    market_session: marketSession,
    delay_class: delayClass,
    symbol,
    event_at: eventAt,
    ingested_at: ingestedAt,
    source_topic: sourceTopic,
    source_partition: sourcePartition,
    source_offset: sourceOffset,
    schema_version: schemaVersion,
    channel,
    is_final: isFinal,
    open: openRaw as number | string,
    high: highRaw as number | string,
    low: lowRaw as number | string,
    close: closeRaw as number | string,
    volume: volumeRaw as number | string,
    vwap: vwapRaw as number | string | null,
    trade_count: tradeCount,
    ...(hasNative ? { native_payload: nativePayload as string } : {}),
  }
  return out
}

const fastDecodeQuoteRow = (raw: unknown, strict: boolean): IntradayQuoteRow | undefined => {
  if (!isPlainObject(raw)) return undefined
  const hasNative = Object.hasOwn(raw, 'native_payload')
  const nativePayload = hasNative ? raw['native_payload'] : undefined
  if (hasNative && typeof nativePayload !== 'string') return undefined
  if (strict && !hasStrictOwnKeys(raw, hasNative ? quoteFieldCount : quoteFieldCount - 1)) return undefined

  const provider = raw['provider']
  const universeId = raw['universe_id']
  const universeSymbolHash = raw['universe_symbol_hash']
  const feed = raw['feed']
  const marketSession = raw['market_session']
  const delayClass = raw['delay_class']
  const symbol = raw['symbol']
  const eventAt = raw['event_at']
  const ingestedAt = raw['ingested_at']
  const sourceTopic = raw['source_topic']
  const sourcePartition = raw['source_partition']
  const sourceOffset = raw['source_offset']
  const schemaVersion = raw['schema_version']
  const bidPriceRaw = raw['bid_price']
  const bidSizeRaw = raw['bid_size']
  const askPriceRaw = raw['ask_price']
  const askSizeRaw = raw['ask_size']

  if (
    provider !== 'alpaca' ||
    !isStrictNonEmpty(universeId) ||
    typeof universeSymbolHash !== 'string' ||
    !isValidFeed(feed) ||
    !isValidMarketSession(marketSession) ||
    !isValidDelayClass(delayClass) ||
    !isExpectedDelayClass(feed, marketSession, delayClass, hasNative) ||
    typeof symbol !== 'string' ||
    !isValidUtcTimestamp(eventAt) ||
    !isValidUtcTimestamp(ingestedAt) ||
    !isStrictNonEmpty(sourceTopic) ||
    !isValidPartition(sourcePartition) ||
    !isDigits(sourceOffset) ||
    !isValidSchemaVersion(schemaVersion)
  )
    return undefined

  const bid = parseFiniteNumeric(bidPriceRaw)
  const ask = parseFiniteNumeric(askPriceRaw)
  const bidSize = parseFiniteNumeric(bidSizeRaw)
  const askSize = parseFiniteNumeric(askSizeRaw)
  if (
    !(bid >= 0) ||
    !(ask >= 0) ||
    !(bidSize >= 0) ||
    !(askSize >= 0) ||
    !(bid > 0 || bidSize === 0) ||
    !(ask > 0 || askSize === 0) ||
    !(bid === 0 || ask === 0 || bid <= ask)
  )
    return undefined

  const out: IntradayQuoteRow = {
    provider,
    universe_id: universeId,
    universe_symbol_hash: universeSymbolHash,
    feed,
    market_session: marketSession,
    delay_class: delayClass,
    symbol,
    event_at: eventAt,
    ingested_at: ingestedAt,
    source_topic: sourceTopic,
    source_partition: sourcePartition,
    source_offset: sourceOffset,
    schema_version: schemaVersion,
    bid_price: bidPriceRaw as number | string,
    bid_size: bidSizeRaw as number | string,
    ask_price: askPriceRaw as number | string,
    ask_size: askSizeRaw as number | string,
    ...(hasNative ? { native_payload: nativePayload as string } : {}),
  }
  return out
}

const fastDecodeTradeRow = (raw: unknown, strict: boolean): IntradayTradeRow | undefined => {
  if (!isPlainObject(raw)) return undefined
  const hasNative = Object.hasOwn(raw, 'native_payload')
  const nativePayload = hasNative ? raw['native_payload'] : undefined
  if (hasNative && typeof nativePayload !== 'string') return undefined
  if (strict && !hasStrictOwnKeys(raw, hasNative ? tradeFieldCount : tradeFieldCount - 1)) return undefined

  const provider = raw['provider']
  const universeId = raw['universe_id']
  const universeSymbolHash = raw['universe_symbol_hash']
  const feed = raw['feed']
  const marketSession = raw['market_session']
  const delayClass = raw['delay_class']
  const symbol = raw['symbol']
  const eventAt = raw['event_at']
  const ingestedAt = raw['ingested_at']
  const sourceTopic = raw['source_topic']
  const sourcePartition = raw['source_partition']
  const sourceOffset = raw['source_offset']
  const schemaVersion = raw['schema_version']
  const priceRaw = raw['price']
  const sizeRaw = raw['size']

  if (
    provider !== 'alpaca' ||
    !isStrictNonEmpty(universeId) ||
    typeof universeSymbolHash !== 'string' ||
    !isValidFeed(feed) ||
    !isValidMarketSession(marketSession) ||
    !isValidDelayClass(delayClass) ||
    !isExpectedDelayClass(feed, marketSession, delayClass, hasNative) ||
    typeof symbol !== 'string' ||
    !isValidUtcTimestamp(eventAt) ||
    !isValidUtcTimestamp(ingestedAt) ||
    !isStrictNonEmpty(sourceTopic) ||
    !isValidPartition(sourcePartition) ||
    !isDigits(sourceOffset) ||
    !isValidSchemaVersion(schemaVersion)
  )
    return undefined

  const price = parseFiniteNumeric(priceRaw)
  const size = parseFiniteNumeric(sizeRaw)
  if (!(price > 0) || !(size > 0)) return undefined

  const out: IntradayTradeRow = {
    provider,
    universe_id: universeId,
    universe_symbol_hash: universeSymbolHash,
    feed,
    market_session: marketSession,
    delay_class: delayClass,
    symbol,
    event_at: eventAt,
    ingested_at: ingestedAt,
    source_topic: sourceTopic,
    source_partition: sourcePartition,
    source_offset: sourceOffset,
    schema_version: schemaVersion,
    price: priceRaw as number | string,
    size: sizeRaw as number | string,
    ...(hasNative ? { native_payload: nativePayload as string } : {}),
  }
  return out
}

const fastDecodeWatermarkRow = (raw: unknown, strict: boolean): IntradayArchiveWatermarkRow | undefined => {
  if (!isPlainObject(raw)) return undefined
  if (strict && !hasStrictOwnKeys(raw, watermarkFieldCount)) return undefined
  const sourceTopic = raw['source_topic']
  const sourcePartition = raw['source_partition']
  const inclusiveLastOffset = raw['inclusive_last_offset']
  if (!isStrictNonEmpty(sourceTopic) || !isValidPartition(sourcePartition) || !isDigits(inclusiveLastOffset))
    return undefined
  return {
    source_topic: sourceTopic,
    source_partition: sourcePartition,
    inclusive_last_offset: inclusiveLastOffset,
  }
}

const makeRowsDecoder = <A>(
  kind: 'bars' | 'quotes' | 'trades' | 'watermarks',
  schema: Schema.Codec<A, A>,
  fastDecode: (raw: unknown, strict: boolean) => A | undefined,
) => {
  const array = Schema.Array(schema)
  const decode = Schema.decodeUnknownResult(array, strictParseOptions)
  const archiveFallback = (rows: readonly unknown[]): Result.Result<readonly A[], IntradaySnapshotFailure> =>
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
  const archive = (rows: readonly unknown[]): Result.Result<readonly A[], IntradaySnapshotFailure> => {
    if (Array.isArray(rows)) {
      const length = rows.length
      const out: A[] = []
      let ok = true
      for (let index = 0; index < length; index++) {
        const decoded = fastDecode(rows[index], true)
        if (decoded === undefined) {
          ok = false
          break
        }
        out.push(decoded)
      }
      if (ok) return Result.succeed(out)
    }
    return archiveFallback(rows)
  }
  return {
    archive,
    // Generated row literals have no excess properties. Keep the archive decoder's diagnostics on rejection.
    generated: (
      rows: readonly { readonly [K in keyof A]: unknown }[],
    ): Result.Result<readonly A[], IntradaySnapshotFailure> => {
      if (Array.isArray(rows)) {
        const length = rows.length
        const out: A[] = []
        let ok = true
        for (let index = 0; index < length; index++) {
          const decoded = fastDecode(rows[index], false)
          if (decoded === undefined) {
            ok = false
            break
          }
          out.push(decoded)
        }
        if (ok) return Result.succeed(out)
      }
      const decoded = decodeGenerated(rows)
      return Result.isSuccess(decoded) ? Result.succeed(decoded.success) : archiveFallback(rows)
    },
  }
}

const barRows = makeRowsDecoder('bars', IntradayBarRowSchema, fastDecodeBarRow)
const quoteRows = makeRowsDecoder('quotes', IntradayQuoteRowSchema, fastDecodeQuoteRow)
const tradeRows = makeRowsDecoder('trades', IntradayTradeRowSchema, fastDecodeTradeRow)

export const decodeIntradayBarRows = barRows.archive
export const decodeIntradayQuoteRows = quoteRows.archive
export const decodeIntradayTradeRows = tradeRows.archive
export const decodeIntradayArchiveWatermarkRows = makeRowsDecoder(
  'watermarks',
  IntradayArchiveWatermarkRowSchema,
  fastDecodeWatermarkRow,
).archive

export const decodeGeneratedIntradayBarRows = barRows.generated
export const decodeGeneratedIntradayQuoteRows = quoteRows.generated
export const decodeGeneratedIntradayTradeRows = tradeRows.generated

export const decodeGeneratedIntradayBarRow = (row: {
  readonly [K in keyof IntradayBarRow]: unknown
}): Result.Result<IntradayBarRow, IntradaySnapshotFailure> => {
  const fast = fastDecodeBarRow(row, false)
  if (fast !== undefined) return Result.succeed(fast)
  return Result.map(barRows.generated([row]), (rows) => rows[0]!)
}
