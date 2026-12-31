import { createHash } from 'node:crypto'
import { BigDecimal, Data, Result, Schema } from 'effect'

import { NonNegativeIntegerSchema, Sha256Schema, StrictNonEmptyStringSchema, UnsignedMicrosSchema } from '../../schemas'
import { MarketFeatureFailure } from '../features/feature-core'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import { intradayInstantNanos } from '../intraday/time'
import {
  WebullDecimalSchema,
  WebullPriceSchema,
  WebullRequestState,
  WebullSession,
  WebullSymbolSchema,
  webullPriceFields,
} from '../webull-contract'
import { canonicalRawTimestamp, type KafkaMarketRecord } from './raw-events'

export enum WebullCaptureKind {
  Bars = 'BARS',
  Tick = 'TICK',
  Quote = 'QUOTE',
  Gap = 'GAP',
  Ignored = 'IGNORED',
}

export enum WebullProducerClockDirection {
  KafkaAfterCollectorReceipt = 'KAFKA_AFTER_COLLECTOR_RECEIPT',
  KafkaBeforeCollectorReceipt = 'KAFKA_BEFORE_COLLECTOR_RECEIPT',
}
export interface WebullProducerClockDiagnostic {
  readonly kafkaTimestampMs: number
  readonly collectorReceivedAtMs: number
  readonly kafkaMinusCollectorReceiptMs: number
  readonly maximumDifferenceMs: number
  readonly direction: WebullProducerClockDirection
}
export class WebullProducerClockError extends Data.TaggedError('WebullProducerClockError')<{
  readonly message: string
  readonly producerClock: WebullProducerClockDiagnostic
}> {}

const TimeMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 253402300799999 }))
const SourceSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('http'),
    endpoint: Schema.Literals([
      '/trading/instruments/stocks/profiles/list',
      '/market-data/stocks/bars/list',
      '/market-data/stocks/depths/list',
    ]),
    requestedSymbols: Schema.Array(WebullSymbolSchema).check(Schema.isMaxLength(20), Schema.isUnique()),
    requestBody: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal('mqtt'),
    sessionId: Schema.String.check(Schema.isUUID()),
    topic: Schema.Literals(['quote', 'tick', 'notice']),
  }),
  Schema.Struct({
    type: Schema.Literal('collector'),
    operation: Schema.Literals(['catalog', 'subscriptions', 'coverage', 'gap']),
  }),
])
const EnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  provider: Schema.Literal('webull'),
  feed: Schema.Literal('nasdaq_basic'),
  captureId: Schema.String.check(Schema.isUUID()),
  receivedAt: Schema.String,
  source: SourceSchema,
  payloadBase64: Schema.String.check(Schema.isMaxLength(5592408)),
  payloadSha256: Sha256Schema,
})
interface WebullCaptureReceipt {
  readonly captureId: string
  readonly receivedAt: string
  readonly payloadSha256: string
  readonly recordHash: string
  readonly sourceTopic: string
  readonly sourcePartition: number
  readonly sourceOffset: string
}
export type WebullMinuteBar = Pick<
  (typeof BodySchema.Type)['result'][number]['result'][number],
  'open' | 'high' | 'low' | 'close' | 'volume'
> & {
  readonly symbol: string
  readonly startMs: number
  readonly session: WebullSession
}
interface WebullBarRequest {
  readonly symbol: string
  readonly state: WebullRequestState
  readonly observations: number
  readonly excluded: number
}
export interface WebullMqttTick {
  readonly symbol: string
  readonly instrumentId: string
  readonly providerMessageAtMs: number
  readonly providerSession?: string
  readonly tradeClock: string
  readonly price: string
  readonly volume: string
  readonly providerSide?: string
}
export interface WebullMqttQuote {
  readonly symbol: string
  readonly instrumentId: string
  readonly providerMessageAtMs: number
  readonly providerSession?: string
  readonly bidPrice: string | null
  readonly bidSize: string | null
  readonly askPrice: string | null
  readonly askSize: string | null
}
const GapSchema = Schema.Struct({
  channel: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  symbols: Schema.optionalKey(Schema.Array(WebullSymbolSchema)),
  reason: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
})
export type DecodedWebullCapture =
  | {
      readonly kind: WebullCaptureKind.Bars
      readonly receipt: WebullCaptureReceipt
      readonly bars: readonly WebullMinuteBar[]
      readonly requests: readonly WebullBarRequest[]
    }
  | {
      readonly kind: WebullCaptureKind.Tick
      readonly receipt: WebullCaptureReceipt
      readonly sessionId: string
      readonly tick: WebullMqttTick
    }
  | {
      readonly kind: WebullCaptureKind.Quote
      readonly receipt: WebullCaptureReceipt
      readonly sessionId: string
      readonly quote: WebullMqttQuote
    }
  | {
      readonly kind: WebullCaptureKind.Gap
      readonly receipt: WebullCaptureReceipt
      readonly gap: typeof GapSchema.Type
    }
  | { readonly kind: WebullCaptureKind.Ignored }

const RequestSchema = Schema.Struct({
  symbols: Schema.Array(WebullSymbolSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.isUnique()),
  category: Schema.Literal('US_STOCK'),
  timespan: Schema.Literal('M1'),
  count: Schema.Literal('5'),
  real_time_required: Schema.Literal(true),
  trading_sessions: Schema.String,
  start_time: TimeMs,
  end_time: TimeMs,
})
const BodySchema = Schema.Struct({
  result: Schema.Array(
    Schema.Struct({
      symbol: WebullSymbolSchema,
      delay_minutes: Schema.Literals(['0', 0]),
      result: Schema.Array(
        Schema.Struct({ time: Schema.String, trading_session: Schema.String, ...webullPriceFields }),
      ),
    }),
  ),
})
const TransportSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  partition: NonNegativeIntegerSchema,
  offset: UnsignedMicrosSchema,
  timestampMs: TimeMs,
})
const failure = (message: string, cause?: unknown) =>
  new MarketFeatureFailure({ reason: 'schema', message, ...(cause === undefined ? {} : { cause }) })
const decodeJson = <A, I>(schema: Schema.Codec<A, I>, value: string, message: string) =>
  Schema.decodeUnknownResult(Schema.fromJsonString(schema))(value).pipe(
    Result.mapError((cause) => failure(message, cause)),
  )

const minuteStart = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0{1,9})?(?:Z|\+00:?00)$/.test(value)) return undefined
  const time = Date.parse(value.replace(/\+00:?00$/, 'Z'))
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : undefined
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const readVarint = (
  bytes: Uint8Array,
  offset: number,
): Result.Result<{ readonly value: bigint; readonly next: number }, MarketFeatureFailure> => {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    const pos = offset + i
    if (pos >= bytes.byteLength) {
      return Result.fail(failure('Truncated Webull protobuf varint'))
    }
    const byte = bytes[pos]!
    if (i === 9 && byte > 1) {
      return Result.fail(failure('Webull protobuf varint exceeds 64 bits'))
    }
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return Result.succeed({ value, next: pos + 1 })
    }
    shift += 7n
  }
  return Result.fail(failure('Webull protobuf varint exceeds 10 bytes'))
}

const parseProtobufLengthDelimitedFields = (
  bytes: Uint8Array,
): Result.Result<ReadonlyMap<number, readonly Uint8Array[]>, MarketFeatureFailure> => {
  const fields = new Map<number, Uint8Array[]>()
  let offset = 0
  while (offset < bytes.byteLength) {
    const tagResult = readVarint(bytes, offset)
    if (Result.isFailure(tagResult)) return Result.fail(tagResult.failure)
    const tag = tagResult.success.value
    offset = tagResult.success.next
    if (tag === 0n || tag > 0xffffffffn) {
      return Result.fail(failure('Invalid Webull protobuf tag'))
    }
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNumber <= 0) {
      return Result.fail(failure('Invalid Webull protobuf field number'))
    }
    if (wireType === 0) {
      const skipped = readVarint(bytes, offset)
      if (Result.isFailure(skipped)) return Result.fail(skipped.failure)
      offset = skipped.success.next
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) {
        return Result.fail(failure('Truncated Webull protobuf 64-bit field'))
      }
      offset += 8
    } else if (wireType === 2) {
      const lenResult = readVarint(bytes, offset)
      if (Result.isFailure(lenResult)) return Result.fail(lenResult.failure)
      const lenBig = lenResult.success.value
      offset = lenResult.success.next
      if (lenBig > BigInt(bytes.byteLength - offset)) {
        return Result.fail(failure('Truncated Webull protobuf length-delimited field'))
      }
      const len = Number(lenBig)
      const slice = bytes.subarray(offset, offset + len)
      offset += len
      const existing = fields.get(fieldNumber)
      if (existing === undefined) fields.set(fieldNumber, [slice])
      else existing.push(slice)
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) {
        return Result.fail(failure('Truncated Webull protobuf 32-bit field'))
      }
      offset += 4
    } else {
      return Result.fail(failure(`Unsupported Webull protobuf wire type ${wireType}`))
    }
  }
  return Result.succeed(fields)
}

const decodeUtf8 = (bytes: Uint8Array, label: string): Result.Result<string, MarketFeatureFailure> =>
  Result.try({
    try: () => utf8Decoder.decode(bytes),
    catch: (cause) => failure(`Invalid Webull ${label} UTF-8`, cause),
  })

const singleProtobufText = (
  fields: ReadonlyMap<number, readonly Uint8Array[]>,
  fieldNumber: number,
  label: string,
): Result.Result<string, MarketFeatureFailure> => {
  const entries = fields.get(fieldNumber)
  if (entries === undefined || entries.length !== 1) {
    return Result.fail(failure(`Missing or repeated Webull protobuf field ${fieldNumber} (${label})`))
  }
  return decodeUtf8(entries[0]!, label)
}

const optionalProtobufText = (
  fields: ReadonlyMap<number, readonly Uint8Array[]>,
  fieldNumber: number,
  label: string,
): Result.Result<string | undefined, MarketFeatureFailure> => {
  const entries = fields.get(fieldNumber)
  if (entries === undefined || entries.length === 0) return Result.succeed(undefined)
  if (entries.length !== 1) {
    return Result.fail(failure(`Repeated Webull protobuf field ${fieldNumber} (${label})`))
  }
  return decodeUtf8(entries[0]!, label)
}

const isBoundedNonBlankText = (value: string, maxLength: number): boolean =>
  value.length <= maxLength && value.trim().length > 0 && !/\p{Cc}/u.test(value)

const decodeBasicFields = (
  payload: ReadonlyMap<number, readonly Uint8Array[]>,
): Result.Result<
  {
    readonly symbol: string
    readonly instrumentId: string
    readonly providerMessageAtMs: number
    readonly providerSession?: string
  },
  MarketFeatureFailure
> =>
  Result.gen(function* () {
    const basicEntries = payload.get(1)
    if (basicEntries === undefined || basicEntries.length !== 1) {
      return yield* Result.fail(failure('Missing or repeated Webull Basic record'))
    }
    const basic = yield* parseProtobufLengthDelimitedFields(basicEntries[0]!)
    const rawSymbol = yield* singleProtobufText(basic, 1, 'symbol')
    const symbol = yield* Schema.decodeUnknownResult(WebullSymbolSchema)(rawSymbol).pipe(
      Result.mapError((cause) => failure('Invalid Webull MQTT symbol', cause)),
    )
    const instrumentId = yield* singleProtobufText(basic, 2, 'instrument_id')
    if (!isBoundedNonBlankText(instrumentId, 128)) {
      return yield* Result.fail(failure('Invalid Webull MQTT instrument_id'))
    }
    const rawTimestamp = yield* singleProtobufText(basic, 3, 'timestamp')
    if (!/^[0-9]{13}$/.test(rawTimestamp)) {
      return yield* Result.fail(failure('Invalid Webull MQTT Basic.timestamp format'))
    }
    const providerMessageAtMs = yield* Schema.decodeUnknownResult(TimeMs)(Number(rawTimestamp)).pipe(
      Result.mapError((cause) => failure('Webull MQTT Basic.timestamp out of range', cause)),
    )
    const providerSession = yield* optionalProtobufText(basic, 4, 'trading_session')
    if (providerSession !== undefined && !isBoundedNonBlankText(providerSession, 16)) {
      return yield* Result.fail(failure('Invalid Webull MQTT trading_session'))
    }
    return {
      symbol,
      instrumentId,
      providerMessageAtMs,
      ...(providerSession === undefined ? {} : { providerSession }),
    }
  })

const decodeWebullMqttTick = (bytes: Uint8Array): Result.Result<WebullMqttTick, MarketFeatureFailure> =>
  Result.gen(function* () {
    const payload = yield* parseProtobufLengthDelimitedFields(bytes)
    const basic = yield* decodeBasicFields(payload)
    // Retain Tick.time verbatim as opaque provenance; never infer a date or timezone from it.
    const tradeClock = yield* singleProtobufText(payload, 2, 'tick.time')
    if (!isBoundedNonBlankText(tradeClock, 64)) {
      return yield* Result.fail(failure('Invalid Webull MQTT trade clock'))
    }
    const rawPrice = yield* singleProtobufText(payload, 3, 'tick.price')
    const price = yield* Schema.decodeUnknownResult(WebullPriceSchema)(rawPrice).pipe(
      Result.mapError((cause) => failure('Invalid Webull MQTT tick price', cause)),
    )
    const rawVolume = yield* singleProtobufText(payload, 4, 'tick.volume')
    const volume = yield* Schema.decodeUnknownResult(WebullPriceSchema)(rawVolume).pipe(
      Result.mapError((cause) => failure('Invalid Webull MQTT tick volume', cause)),
    )
    const rawSide = yield* optionalProtobufText(payload, 5, 'tick.side')
    let providerSide: string | undefined
    if (rawSide !== undefined && rawSide.length > 0) {
      if (!isBoundedNonBlankText(rawSide, 16)) {
        return yield* Result.fail(failure('Invalid Webull MQTT tick side'))
      }
      providerSide = rawSide
    }
    return {
      ...basic,
      tradeClock,
      price,
      volume,
      ...(providerSide === undefined ? {} : { providerSide }),
    }
  })

const decodeBestLevel = (
  entries: readonly Uint8Array[] | undefined,
  pick: 'min' | 'max',
): Result.Result<{ readonly price: string; readonly size: string } | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    if (entries === undefined || entries.length === 0) return null
    let best: { readonly price: string; readonly size: string; readonly priceBd: BigDecimal.BigDecimal } | null = null
    for (const rawLevel of entries) {
      const level = yield* parseProtobufLengthDelimitedFields(rawLevel)
      const rawPrice = yield* singleProtobufText(level, 1, 'quote.price')
      const rawSize = yield* singleProtobufText(level, 2, 'quote.size')
      const price = yield* Schema.decodeUnknownResult(WebullDecimalSchema)(rawPrice).pipe(
        Result.mapError((cause) => failure('Invalid Webull MQTT quote price', cause)),
      )
      const size = yield* Schema.decodeUnknownResult(WebullDecimalSchema)(rawSize).pipe(
        Result.mapError((cause) => failure('Invalid Webull MQTT quote size', cause)),
      )
      const priceBd = BigDecimal.fromStringUnsafe(price)
      const sizeBd = BigDecimal.fromStringUnsafe(size)
      if (!BigDecimal.isPositive(priceBd) || !BigDecimal.isPositive(sizeBd)) continue
      if (
        best === null ||
        (pick === 'min'
          ? BigDecimal.isLessThan(priceBd, best.priceBd)
          : BigDecimal.isGreaterThan(priceBd, best.priceBd))
      ) {
        best = { price, size, priceBd }
      }
    }
    return best === null ? null : { price: best.price, size: best.size }
  })

const decodeWebullMqttQuote = (bytes: Uint8Array): Result.Result<WebullMqttQuote, MarketFeatureFailure> =>
  Result.gen(function* () {
    const payload = yield* parseProtobufLengthDelimitedFields(bytes)
    const basic = yield* decodeBasicFields(payload)
    // Official Webull Quote proto: field 2 = asks, field 3 = bids.
    const bestAsk = yield* decodeBestLevel(payload.get(2), 'min')
    const bestBid = yield* decodeBestLevel(payload.get(3), 'max')
    return {
      ...basic,
      bidPrice: bestBid?.price ?? null,
      bidSize: bestBid?.size ?? null,
      askPrice: bestAsk?.price ?? null,
      askSize: bestAsk?.size ?? null,
    }
  })

export const classifyWebullRecordChannel = (recordValue: string): 'bars' | 'mqtt' | 'envelope' => {
  try {
    const parsed = JSON.parse(recordValue) as { readonly source?: { readonly type?: unknown } }
    const sourceType = parsed?.source?.type
    if (sourceType === 'mqtt') return 'mqtt'
    if (sourceType === 'http') return 'bars'
    return 'envelope'
  } catch {
    return 'envelope'
  }
}

export const decodeWebullCapture = (
  record: KafkaMarketRecord,
): Result.Result<DecodedWebullCapture, MarketFeatureFailure | WebullProducerClockError> =>
  Result.gen(function* () {
    const transport = yield* Schema.decodeUnknownResult(TransportSchema)(record).pipe(
      Result.mapError((cause) => failure('Invalid Webull transport coordinate or producer timestamp', cause)),
    )
    if (transport.partition > 2147483647 || BigInt(transport.offset) > 9223372036854775807n)
      return yield* Result.fail(failure('Webull transport coordinate exceeds Kafka bounds'))
    const envelope = yield* decodeJson(EnvelopeSchema, record.value, 'Invalid native Webull envelope')
    const isHttpBars = envelope.source.type === 'http' && envelope.source.endpoint === '/market-data/stocks/bars/list'
    const isMqttMarket =
      envelope.source.type === 'mqtt' && (envelope.source.topic === 'tick' || envelope.source.topic === 'quote')
    const isGap = envelope.source.type === 'collector' && envelope.source.operation === 'gap'
    if (!isHttpBars && !isMqttMarket && !isGap) return { kind: WebullCaptureKind.Ignored }
    const receivedAt = yield* canonicalRawTimestamp(envelope.receivedAt)
    if (envelope.source.type === 'http' || envelope.source.type === 'mqtt') {
      const collectorReceivedAtMs = Number(intradayInstantNanos(receivedAt) / 1000000n)
      const kafkaMinusCollectorReceiptMs = transport.timestampMs - collectorReceivedAtMs
      if (Math.abs(kafkaMinusCollectorReceiptMs) > marketFeatureClockSkewAllowanceMs)
        return yield* Result.fail(
          new WebullProducerClockError({
            message: 'Webull timestamp violates the producer clock contract',
            producerClock: {
              kafkaTimestampMs: transport.timestampMs,
              collectorReceivedAtMs,
              kafkaMinusCollectorReceiptMs,
              maximumDifferenceMs: marketFeatureClockSkewAllowanceMs,
              direction:
                kafkaMinusCollectorReceiptMs > 0
                  ? WebullProducerClockDirection.KafkaAfterCollectorReceipt
                  : WebullProducerClockDirection.KafkaBeforeCollectorReceipt,
            },
          }),
        )
    }
    const bytes = Buffer.from(envelope.payloadBase64, 'base64')
    if (
      bytes.byteLength > 4 * 1024 * 1024 ||
      bytes.toString('base64') !== envelope.payloadBase64 ||
      createHash('sha256').update(bytes).digest('hex') !== envelope.payloadSha256
    )
      return yield* Result.fail(failure('Webull native bytes or payload hash differ'))
    const receipt: WebullCaptureReceipt = {
      captureId: envelope.captureId,
      receivedAt,
      payloadSha256: envelope.payloadSha256,
      recordHash: createHash('sha256').update(record.value).digest('hex'),
      sourceTopic: transport.topic,
      sourcePartition: transport.partition,
      sourceOffset: transport.offset,
    }
    if (envelope.source.type === 'collector' && envelope.source.operation === 'gap') {
      const text = yield* decodeUtf8(bytes, 'gap')
      return { kind: WebullCaptureKind.Gap, receipt, gap: yield* decodeJson(GapSchema, text, 'Invalid Webull gap') }
    }
    if (envelope.source.type === 'mqtt') {
      if (envelope.source.topic === 'tick') {
        return {
          kind: WebullCaptureKind.Tick,
          receipt,
          sessionId: envelope.source.sessionId,
          tick: yield* decodeWebullMqttTick(bytes),
        }
      }
      if (envelope.source.topic === 'quote') {
        return {
          kind: WebullCaptureKind.Quote,
          receipt,
          sessionId: envelope.source.sessionId,
          quote: yield* decodeWebullMqttQuote(bytes),
        }
      }
      return { kind: WebullCaptureKind.Ignored }
    }
    if (envelope.source.type !== 'http' || envelope.source.endpoint !== '/market-data/stocks/bars/list')
      return { kind: WebullCaptureKind.Ignored }
    const request = yield* decodeJson(
      RequestSchema,
      envelope.source.requestBody ?? '',
      'Invalid Webull completed-M1 request',
    )
    const end = request.end_time + 1
    if (
      request.symbols.join('\n') !== envelope.source.requestedSymbols.join('\n') ||
      request.start_time % 60000 !== 0 ||
      end % 60000 !== 0 ||
      end - request.start_time !== 300000 ||
      BigInt(end) * 1000000n > intradayInstantNanos(receipt.receivedAt)
    )
      return yield* Result.fail(failure('Webull request identity or completed recovery window differs'))
    const sessions = new Set(request.trading_sessions.split(','))
    if (
      sessions.size !== request.trading_sessions.split(',').length ||
      [...sessions].some((session) => !Object.values(WebullSession).some((allowed) => allowed === session))
    )
      return yield* Result.fail(failure('Invalid Webull requested trading session'))
    const text = yield* decodeUtf8(bytes, 'bar')
    const body = yield* decodeJson(BodySchema, text, 'Invalid Webull bar payload or real-time entitlement')
    const bars: WebullMinuteBar[] = []
    const requests = new Map<string, WebullBarRequest>()
    for (const group of body.result) {
      if (!request.symbols.includes(group.symbol) || requests.has(group.symbol))
        return yield* Result.fail(failure('Unexpected or repeated Webull response symbol'))
      const seen = new Set<number>()
      let excluded = 0
      for (const bar of group.result) {
        const startMs = minuteStart(bar.time)
        const low = BigDecimal.fromStringUnsafe(bar.low),
          high = BigDecimal.fromStringUnsafe(bar.high)
        if (
          startMs === undefined ||
          BigDecimal.isGreaterThan(low, high) ||
          [bar.open, bar.close].some(
            (price) =>
              BigDecimal.isLessThan(BigDecimal.fromStringUnsafe(price), low) ||
              BigDecimal.isGreaterThan(BigDecimal.fromStringUnsafe(price), high),
          )
        )
          return yield* Result.fail(failure('Webull bar time or OHLC values are inconsistent'))
        if (startMs < request.start_time || startMs + 60000 > end) {
          excluded++
          continue
        }
        if (seen.has(startMs) || !sessions.has(bar.trading_session))
          return yield* Result.fail(failure('Repeated Webull minute or unexpected session'))
        const session = yield* Schema.decodeUnknownResult(Schema.Enum(WebullSession))(bar.trading_session).pipe(
          Result.mapError((cause) => failure('Invalid Webull session', cause)),
        )
        seen.add(startMs)
        bars.push({
          symbol: group.symbol,
          startMs,
          session,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        })
      }
      requests.set(group.symbol, {
        symbol: group.symbol,
        state:
          seen.size > 0
            ? WebullRequestState.Observed
            : excluded > 0
              ? WebullRequestState.Excluded
              : WebullRequestState.Empty,
        observations: seen.size,
        excluded,
      })
    }
    return {
      kind: WebullCaptureKind.Bars,
      receipt,
      bars,
      requests: request.symbols.map(
        (symbol) => requests.get(symbol) ?? { symbol, state: WebullRequestState.Omitted, observations: 0, excluded: 0 },
      ),
    }
  })
