import { Result, Schema } from 'effect'

import { MarketFeatureFailure } from '../features/contract'
import { normalizeBar, normalizeQuote, normalizeTrade } from '../intraday/verification'
import {
  decodeGeneratedIntradayBarRow,
  decodeGeneratedIntradayQuoteRows,
  decodeGeneratedIntradayTradeRows,
  type IntradayBarRow,
  type IntradayQuoteRow,
  type IntradayTradeRow,
} from '../intraday/rows'
import { intradayEquityClockSession, isCanonicalIntradaySecond } from '../intraday/time'
import type { IntradayBar, IntradayQuote, IntradayTrade } from '../intraday/model'
import { nativePayloadCanonicalJson } from '../native-json'
import { sha256 } from '../../hash'
import { instrumentMarket, MarketKind } from '../../instruments'
import {
  isStrictNonEmptyString,
  isUtcOrderTimestamp,
  isUtcSourceTimestamp,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
} from '../../schemas'
import { parseUtcMillis } from '../../time'

export enum RawMarketEventKind {
  Bar = 'bar',
  Quote = 'quote',
  Trade = 'trade',
  Ignored = 'ignored',
}
export type RawMarketEvent =
  | { readonly kind: RawMarketEventKind.Bar; readonly value: IntradayBar }
  | { readonly kind: RawMarketEventKind.Quote; readonly value: IntradayQuote }
  | { readonly kind: RawMarketEventKind.Trade; readonly value: IntradayTrade; readonly executionId?: string }
  | { readonly kind: RawMarketEventKind.Ignored }

export const kafkaProducerClockSkewAllowanceMs = 5_000

export interface KafkaMarketRecord {
  readonly timestampMs?: number
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly value: string
  readonly rawValueSha256?: string | null | undefined
}

const sha256HexPattern = /^[0-9a-f]{64}$/

/**
 * Reuse transport-computed SHA-256 of raw UTF-8 Kafka payload bytes when present and lossless.
 * Falls back to hashing `record.value` whenever raw identity was not captured or UTF-8 decoding
 * introduced U+FFFD replacement characters. Do not use on base64-encoded binary topics.
 */
export const utf8KafkaRecordSha256 = (record: KafkaMarketRecord): string =>
  typeof record.rawValueSha256 === 'string' &&
  sha256HexPattern.test(record.rawValueSha256) &&
  !record.value.includes('\uFFFD')
    ? record.rawValueSha256
    : sha256(record.value)
export const MarketSourceSchema = Schema.Struct({
  universeId: StrictNonEmptyStringSchema,
  universeSymbolHash: Sha256Schema,
  symbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  topics: Schema.Struct({
    bars: StrictNonEmptyStringSchema,
    quotes: StrictNonEmptyStringSchema,
    trades: StrictNonEmptyStringSchema,
    features: StrictNonEmptyStringSchema,
    technicalFeatures: Schema.optionalKey(StrictNonEmptyStringSchema),
    webullBars: Schema.optionalKey(StrictNonEmptyStringSchema),
    taSignals: Schema.optionalKey(StrictNonEmptyStringSchema),
  }),
})
export type MarketSource = typeof MarketSourceSchema.Type
export const MarketSourcesSchema = Schema.NonEmptyArray(MarketSourceSchema).check(
  Schema.makeFilter((sources) => {
    const identities = new Set<string>()
    const symbols = new Set<string>()
    const topics = new Set<string>()
    for (const source of sources) {
      if (identities.has(source.universeId)) return false
      identities.add(source.universeId)
      for (const symbol of source.symbols) {
        if (symbols.has(symbol)) return false
        symbols.add(symbol)
      }
      for (const topic of new Set(Object.values(source.topics))) {
        if (topics.has(topic)) return false
        topics.add(topic)
      }
    }
    return true
  }),
)
export const marketSourceKind = (source: MarketSource): MarketKind => instrumentMarket(source.symbols[0] ?? '')

// The shared producer owns the socket. Bound the complete live IEX symbol roster before
// starting a worker, without imposing today's entitlement on archived market evidence.
const basicIexSymbolLimit = 30
export const isLiveMarketRoster = Schema.is(
  MarketSourcesSchema.check(
    Schema.makeFilter((sources) => {
      let equities = 0
      for (const source of sources) {
        const market = marketSourceKind(source)
        if (source.symbols.some((symbol) => instrumentMarket(symbol) !== market)) return false
        if (market === MarketKind.Crypto && source.topics.taSignals !== undefined) return false
        if (market === MarketKind.Equity) equities += source.symbols.length
      }
      return equities <= basicIexSymbolLimit
    }),
  ),
)

export type StreamingUniverse = MarketSource
export type MarketSources = typeof MarketSourcesSchema.Type

export const marketSourceForTopic = (universe: MarketSources, topic: string): MarketSource | undefined =>
  universe.find((source) => Object.values(source.topics).includes(topic))

export const isBase64MarketTopic = (source: MarketSource, topic: string): boolean =>
  source.topics.taSignals !== undefined && source.topics.taSignals === topic

export const base64MarketTopics = (sources: MarketSources): ReadonlySet<string> =>
  new Set(sources.flatMap((source) => (source.topics.taSignals === undefined ? [] : [source.topics.taSignals])))

export const expectedKafkaRecordValue = (rawBytes: Buffer, source: MarketSource | undefined, topic: string): string =>
  source !== undefined && isBase64MarketTopic(source, topic) ? rawBytes.toString('base64') : rawBytes.toString('utf8')

export const EnvelopeSchema = Schema.Struct({
  provider: Schema.Literal('alpaca'),
  feed: Schema.Literals(['iex', 'us']),
  delayClass: Schema.Literals(['real_time_exchange_only', 'real_time_crypto']),
  marketSession: Schema.Literals(['regular', 'pre', 'post', 'overnight', 'continuous']),
  channel: Schema.Literals(['bars', 'updatedBars', 'quotes', 'trades', 'orderbooks', 'dailyBars']),
  source: Schema.optionalKey(Schema.String),
  seq: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  ),
  symbol: Schema.String,
  eventTs: Schema.String,
  ingestTs: Schema.String,
  version: Schema.Literal(2),
  isFinal: Schema.optional(Schema.Boolean),
  payload: Schema.Unknown,
})
export const BarPayloadSchema = Schema.Struct({
  o: Schema.Finite,
  h: Schema.Finite,
  l: Schema.Finite,
  c: Schema.Finite,
  v: Schema.Finite,
  vw: Schema.optional(Schema.NullOr(Schema.Finite)),
  n: Schema.optional(
    Schema.NullOr(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    ),
  ),
  t: Schema.String,
})
export const QuotePayloadSchema = Schema.Struct({
  S: Schema.optionalKey(Schema.String),
  bp: Schema.Finite,
  bs: Schema.Finite,
  ap: Schema.Finite,
  as: Schema.Finite,
  t: Schema.String,
})
export const TradePayloadSchema = Schema.Struct({
  i: Schema.optional(Schema.NullOr(Schema.Union([Schema.Finite, Schema.String]))),
  p: Schema.Finite,
  s: Schema.Finite,
  t: Schema.String,
})

type RawEnvelope = typeof EnvelopeSchema.Type
type BarPayload = typeof BarPayloadSchema.Type
type QuotePayload = typeof QuotePayloadSchema.Type
type TradePayload = typeof TradePayloadSchema.Type
type CryptoPayloadIdentity = { readonly S: string; readonly T: string; readonly t: string }

const decodeEnvelopeSchema = Schema.decodeUnknownResult(EnvelopeSchema)
const decodeBarPayloadSchema = Schema.decodeUnknownResult(BarPayloadSchema)
const decodeQuotePayloadSchema = Schema.decodeUnknownResult(QuotePayloadSchema)
const decodeTradePayloadSchema = Schema.decodeUnknownResult(TradePayloadSchema)
const decodeCryptoPayloadIdentitySchema = Schema.decodeUnknownResult(
  Schema.Struct({ S: Schema.String, T: Schema.String, t: Schema.String }),
)

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

const isAsciiDigits = (value: string): boolean => {
  const length = value.length
  if (length === 0) return false
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

const fastDecodeEnvelope = (raw: unknown): RawEnvelope | undefined => {
  if (!isPlainObject(raw)) return undefined
  const provider = raw['provider']
  if (provider !== 'alpaca') return undefined
  const feed = raw['feed']
  if (feed !== 'iex' && feed !== 'us') return undefined
  const delayClass = raw['delayClass']
  if (delayClass !== 'real_time_exchange_only' && delayClass !== 'real_time_crypto') return undefined
  const marketSession = raw['marketSession']
  if (
    marketSession !== 'regular' &&
    marketSession !== 'pre' &&
    marketSession !== 'post' &&
    marketSession !== 'overnight' &&
    marketSession !== 'continuous'
  )
    return undefined
  const channel = raw['channel']
  if (
    channel !== 'bars' &&
    channel !== 'updatedBars' &&
    channel !== 'quotes' &&
    channel !== 'trades' &&
    channel !== 'orderbooks' &&
    channel !== 'dailyBars'
  )
    return undefined
  const symbol = raw['symbol']
  const eventTs = raw['eventTs']
  const ingestTs = raw['ingestTs']
  const version = raw['version']
  if (
    typeof symbol !== 'string' ||
    typeof eventTs !== 'string' ||
    typeof ingestTs !== 'string' ||
    version !== 2 ||
    !Object.hasOwn(raw, 'payload')
  )
    return undefined
  const hasSource = Object.hasOwn(raw, 'source')
  let source: string | undefined
  if (hasSource) {
    const value = raw['source']
    if (typeof value !== 'string') return undefined
    source = value
  }
  const hasSeq = Object.hasOwn(raw, 'seq')
  let seq: number | undefined
  if (hasSeq) {
    const value = raw['seq']
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined
    seq = value
  }
  const hasIsFinal = Object.hasOwn(raw, 'isFinal')
  let isFinal: boolean | undefined
  if (hasIsFinal) {
    const value = raw['isFinal']
    if (typeof value !== 'boolean') return undefined
    isFinal = value
  }
  return {
    provider,
    feed,
    delayClass,
    marketSession,
    channel,
    ...(source === undefined ? {} : { source }),
    ...(seq === undefined ? {} : { seq }),
    symbol,
    eventTs,
    ingestTs,
    version,
    ...(isFinal === undefined ? {} : { isFinal }),
    payload: raw['payload'],
  }
}

const fastDecodeBarPayload = (raw: unknown): BarPayload | undefined => {
  if (!isPlainObject(raw)) return undefined
  const o = raw['o']
  const h = raw['h']
  const l = raw['l']
  const c = raw['c']
  const v = raw['v']
  const t = raw['t']
  if (
    typeof o !== 'number' ||
    !Number.isFinite(o) ||
    typeof h !== 'number' ||
    !Number.isFinite(h) ||
    typeof l !== 'number' ||
    !Number.isFinite(l) ||
    typeof c !== 'number' ||
    !Number.isFinite(c) ||
    typeof v !== 'number' ||
    !Number.isFinite(v) ||
    typeof t !== 'string'
  )
    return undefined
  const hasVw = Object.hasOwn(raw, 'vw')
  let vw: number | null | undefined
  if (hasVw) {
    const value = raw['vw']
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) return undefined
    vw = value
  }
  const hasN = Object.hasOwn(raw, 'n')
  let n: number | null | undefined
  if (hasN) {
    const value = raw['n']
    if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) return undefined
    n = value
  }
  return {
    o,
    h,
    l,
    c,
    v,
    ...(hasVw ? { vw } : {}),
    ...(hasN ? { n } : {}),
    t,
  }
}

const fastDecodeQuotePayload = (raw: unknown): QuotePayload | undefined => {
  if (!isPlainObject(raw)) return undefined
  const bp = raw['bp']
  const bs = raw['bs']
  const ap = raw['ap']
  const as = raw['as']
  const t = raw['t']
  if (
    typeof bp !== 'number' ||
    !Number.isFinite(bp) ||
    typeof bs !== 'number' ||
    !Number.isFinite(bs) ||
    typeof ap !== 'number' ||
    !Number.isFinite(ap) ||
    typeof as !== 'number' ||
    !Number.isFinite(as) ||
    typeof t !== 'string'
  )
    return undefined
  const hasS = Object.hasOwn(raw, 'S')
  let s: string | undefined
  if (hasS) {
    const value = raw['S']
    if (typeof value !== 'string') return undefined
    s = value
  }
  return {
    ...(s === undefined ? {} : { S: s }),
    bp,
    bs,
    ap,
    as,
    t,
  }
}

const fastDecodeTradePayload = (raw: unknown): TradePayload | undefined => {
  if (!isPlainObject(raw)) return undefined
  const p = raw['p']
  const s = raw['s']
  const t = raw['t']
  if (
    typeof p !== 'number' ||
    !Number.isFinite(p) ||
    typeof s !== 'number' ||
    !Number.isFinite(s) ||
    typeof t !== 'string'
  )
    return undefined
  const hasI = Object.hasOwn(raw, 'i')
  let i: number | string | null | undefined
  if (hasI) {
    const value = raw['i']
    if (value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value)))
      return undefined
    i = value
  }
  return {
    ...(hasI ? { i } : {}),
    p,
    s,
    t,
  }
}

const fastDecodeCryptoPayloadIdentity = (raw: unknown): CryptoPayloadIdentity | undefined => {
  if (!isPlainObject(raw)) return undefined
  const s = raw['S']
  const tType = raw['T']
  const t = raw['t']
  if (typeof s !== 'string' || typeof tType !== 'string' || typeof t !== 'string') return undefined
  return { S: s, T: tType, t }
}

export const decodeRawEnvelope = (raw: unknown) => {
  const fast = fastDecodeEnvelope(raw)
  return fast !== undefined ? Result.succeed(fast) : decodeEnvelopeSchema(raw)
}

export const decodeRawBarPayload = (raw: unknown) => {
  const fast = fastDecodeBarPayload(raw)
  return fast !== undefined ? Result.succeed(fast) : decodeBarPayloadSchema(raw)
}

export const decodeRawQuotePayload = (raw: unknown) => {
  const fast = fastDecodeQuotePayload(raw)
  return fast !== undefined ? Result.succeed(fast) : decodeQuotePayloadSchema(raw)
}

export const decodeRawTradePayload = (raw: unknown) => {
  const fast = fastDecodeTradePayload(raw)
  return fast !== undefined ? Result.succeed(fast) : decodeTradePayloadSchema(raw)
}

const decodeCryptoPayloadIdentity = (raw: unknown) => {
  const fast = fastDecodeCryptoPayloadIdentity(raw)
  return fast !== undefined ? Result.succeed(fast) : decodeCryptoPayloadIdentitySchema(raw)
}

const fail = (message: string, cause?: unknown) =>
  new MarketFeatureFailure({ reason: 'schema', message, ...(cause === undefined ? {} : { cause }) })

const extractPayloadTradeIdSource = (rawJson: string): string | undefined => {
  const tokenMap = new Map<object, string>()
  const reviver = function (
    this: unknown,
    key: string,
    value: unknown,
    context?: { readonly source?: string },
  ): unknown {
    if (
      key === 'i' &&
      typeof value === 'number' &&
      typeof context?.source === 'string' &&
      typeof this === 'object' &&
      this !== null
    ) {
      tokenMap.set(this, context.source)
    }
    return value
  }
  const parsed = JSON.parse(rawJson, reviver as (this: unknown, key: string, value: unknown) => unknown) as {
    readonly payload?: unknown
  } | null
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.payload !== 'object' || parsed.payload === null) {
    return undefined
  }
  return tokenMap.get(parsed.payload)
}

const decodeTradeExecutionId = (
  rawJson: string,
  rawId: number | string | null | undefined,
): Result.Result<string | undefined, MarketFeatureFailure> => {
  if (rawId === undefined || rawId === null) return Result.succeed(undefined)
  if (typeof rawId === 'string') {
    return /^\d+$/.test(rawId)
      ? Result.succeed(rawId)
      : Result.fail(fail('trade execution id must be a non-negative integer string'))
  }
  if (!Number.isInteger(rawId) || rawId < 0) {
    return Result.fail(fail('trade execution id must be a non-negative integer'))
  }
  if (Number.isSafeInteger(rawId)) return Result.succeed(String(rawId))
  const sourceToken = extractPayloadTradeIdSource(rawJson)
  return sourceToken !== undefined && /^\d+$/.test(sourceToken)
    ? Result.succeed(sourceToken)
    : Result.fail(fail('unsafe trade execution id must be a canonical integer token'))
}

export const canonicalRawTimestamp = (value: string): Result.Result<string, MarketFeatureFailure> => {
  if (isUtcOrderTimestamp(value)) return Result.succeed(value)
  if (isUtcSourceTimestamp(value)) {
    return Result.succeed(
      value.length === 20 ? `${value.slice(0, 19)}.000000000Z` : `${value.slice(0, value.length - 1).padEnd(29, '0')}Z`,
    )
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value)
  const seconds = match?.[1]
  if (seconds === undefined) return Result.fail(fail('raw market timestamp must be a UTC instant'))
  if (!isCanonicalIntradaySecond(seconds)) return Result.fail(fail('invalid raw market timestamp'))
  return Result.succeed(`${seconds}.${(match?.[2] ?? '').padEnd(9, '0')}Z`)
}

const cryptoPayloadTypes: Readonly<Record<RawEnvelope['channel'], string>> = {
  bars: 'b',
  updatedBars: 'u',
  quotes: 'q',
  trades: 't',
  orderbooks: 'o',
  dailyBars: 'd',
}

export const decodeRawMarketRecord = (
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
): Result.Result<RawMarketEvent, MarketFeatureFailure> => {
  let json: unknown
  try {
    json = JSON.parse(record.value)
  } catch (cause) {
    return Result.fail(fail('raw market message is not JSON', cause))
  }
  let envelope = fastDecodeEnvelope(json)
  if (envelope === undefined) {
    const decoded = decodeEnvelopeSchema(json)
    if (Result.isFailure(decoded)) return Result.fail(fail('invalid raw market envelope', decoded.failure))
    envelope = decoded.success
  }
  const crypto = instrumentMarket(envelope.symbol) === MarketKind.Crypto
  const source = universe
  if (!source.symbols.includes(envelope.symbol))
    return Result.fail(fail('raw market symbol is outside the configured universe'))
  if (marketSourceKind(source) !== instrumentMarket(envelope.symbol))
    return Result.fail(fail('source and symbol market differ'))
  if (
    crypto
      ? envelope.feed !== 'us' ||
        envelope.delayClass !== 'real_time_crypto' ||
        envelope.marketSession !== 'continuous' ||
        envelope.seq === undefined
      : envelope.feed !== 'iex' ||
        envelope.delayClass !== 'real_time_exchange_only' ||
        envelope.marketSession === 'continuous'
  )
    return Result.fail(fail('raw market identity does not match the configured market'))
  const expectedTopic =
    envelope.channel === 'bars' || envelope.channel === 'updatedBars'
      ? source.topics.bars
      : envelope.channel === 'quotes'
        ? source.topics.quotes
        : source.topics.trades
  if (record.topic !== expectedTopic) return Result.fail(fail('raw market topic does not match its channel'))
  const eventAtResult = canonicalRawTimestamp(envelope.eventTs)
  if (Result.isFailure(eventAtResult)) return Result.fail(eventAtResult.failure)
  const eventAt = eventAtResult.success
  let ingestedAt: string
  if (envelope.ingestTs === envelope.eventTs) {
    ingestedAt = eventAt
  } else {
    const ingestedAtResult = canonicalRawTimestamp(envelope.ingestTs)
    if (Result.isFailure(ingestedAtResult)) return Result.fail(ingestedAtResult.failure)
    ingestedAt = ingestedAtResult.success
  }
  if (record.timestampMs !== undefined) {
    const ingestedAtMs = parseUtcMillis(ingestedAt)
    if (
      !Number.isSafeInteger(record.timestampMs) ||
      ingestedAtMs === undefined ||
      Math.abs(record.timestampMs - ingestedAtMs) > kafkaProducerClockSkewAllowanceMs
    )
      return Result.fail(fail('Kafka timestamp violates the producer clock contract'))
  }
  if (crypto) {
    const payloadResult = decodeCryptoPayloadIdentity(envelope.payload)
    if (Result.isFailure(payloadResult))
      return Result.fail(fail('crypto payload identity is invalid', payloadResult.failure))
    const payload = payloadResult.success
    if (payload.S !== envelope.symbol || payload.T !== cryptoPayloadTypes[envelope.channel])
      return Result.fail(fail('crypto payload differs from its envelope identity'))
    if (payload.t !== envelope.eventTs) {
      const payloadAt = canonicalRawTimestamp(payload.t)
      if (Result.isFailure(payloadAt)) return Result.fail(payloadAt.failure)
      if (payloadAt.success !== eventAt) return Result.fail(fail('crypto payload differs from its envelope identity'))
    }
  }
  if (envelope.channel === 'orderbooks' || envelope.channel === 'dailyBars') {
    if (!crypto) return Result.fail(fail('unsupported equity source channel'))
    return Result.succeed({ kind: RawMarketEventKind.Ignored })
  }
  let nativePayload: string | undefined
  if (crypto) {
    const canonicalNative = nativePayloadCanonicalJson(record.value)
    if (Result.isFailure(canonicalNative))
      return Result.fail(fail('invalid native payload provenance', canonicalNative.failure))
    nativePayload = canonicalNative.success
  }
  const hasFastIdentity =
    isStrictNonEmptyString(source.universeId) &&
    typeof source.universeSymbolHash === 'string' &&
    isStrictNonEmptyString(record.topic) &&
    typeof record.partition === 'number' &&
    Number.isSafeInteger(record.partition) &&
    record.partition >= 0 &&
    isAsciiDigits(record.offset)

  switch (envelope.channel) {
    case 'bars':
    case 'updatedBars': {
      let payload = fastDecodeBarPayload(envelope.payload)
      if (payload === undefined) {
        const decodedPayload = decodeBarPayloadSchema(envelope.payload)
        if (Result.isFailure(decodedPayload)) return Result.fail(fail('invalid raw bar', decodedPayload.failure))
        payload = decodedPayload.success
      }
      if (payload.t !== envelope.eventTs) {
        const payloadAt = canonicalRawTimestamp(payload.t)
        if (Result.isFailure(payloadAt)) return Result.fail(payloadAt.failure)
        if (payloadAt.success !== eventAt) return Result.fail(fail('bar payload timestamp differs from envelope'))
      }
      const expectedSession = crypto ? 'continuous' : intradayEquityClockSession(eventAt)
      if (envelope.marketSession !== expectedSession || expectedSession === null)
        return Result.succeed({ kind: RawMarketEventKind.Ignored })
      const isFinal: 0 | 1 = envelope.isFinal === false ? 0 : 1
      const vwap = payload.vw ?? null
      const tradeCount = payload.n === undefined || payload.n === null ? null : String(payload.n)
      const rowCandidate: IntradayBarRow = {
        provider: envelope.provider,
        universe_id: source.universeId,
        universe_symbol_hash: source.universeSymbolHash,
        feed: envelope.feed,
        market_session: expectedSession,
        delay_class: envelope.delayClass,
        symbol: envelope.symbol,
        event_at: eventAt,
        ingested_at: ingestedAt,
        source_topic: record.topic,
        source_partition: record.partition,
        source_offset: record.offset,
        schema_version: 1,
        ...(nativePayload === undefined ? {} : { native_payload: nativePayload }),
        channel: envelope.channel,
        is_final: isFinal,
        open: payload.o,
        high: payload.h,
        low: payload.l,
        close: payload.c,
        volume: payload.v,
        vwap,
        trade_count: tradeCount,
      }
      let row: IntradayBarRow
      if (
        hasFastIdentity &&
        payload.o > 0 &&
        payload.h > 0 &&
        payload.l > 0 &&
        payload.c > 0 &&
        payload.h >= payload.o &&
        payload.h >= payload.c &&
        payload.h >= payload.l &&
        payload.l <= payload.o &&
        payload.l <= payload.c &&
        payload.v >= 0 &&
        (vwap === null || vwap > 0) &&
        (tradeCount === null || isAsciiDigits(tradeCount))
      ) {
        row = rowCandidate
      } else {
        const decodedRow = decodeGeneratedIntradayBarRow(rowCandidate)
        if (Result.isFailure(decodedRow)) return Result.fail(fail('invalid raw bar row', decodedRow.failure))
        row = decodedRow.success
      }
      const normalized = normalizeBar(row)
      if (Result.isFailure(normalized)) return Result.fail(fail('invalid normalized bar', normalized.failure))
      return Result.succeed({ kind: RawMarketEventKind.Bar, value: normalized.success })
    }
    case 'quotes': {
      let payload = fastDecodeQuotePayload(envelope.payload)
      if (payload === undefined) {
        const decodedPayload = decodeQuotePayloadSchema(envelope.payload)
        if (Result.isFailure(decodedPayload)) return Result.fail(fail('invalid raw quote', decodedPayload.failure))
        payload = decodedPayload.success
      }
      if (payload.S !== undefined && payload.S !== envelope.symbol)
        return Result.fail(fail('quote payload symbol differs from envelope'))
      if (payload.t !== envelope.eventTs) {
        const payloadAt = canonicalRawTimestamp(payload.t)
        if (Result.isFailure(payloadAt)) return Result.fail(payloadAt.failure)
        if (payloadAt.success !== eventAt) return Result.fail(fail('quote payload timestamp differs from envelope'))
      }
      const expectedSession = crypto ? 'continuous' : intradayEquityClockSession(eventAt)
      if (envelope.source === 'rest' || envelope.marketSession !== expectedSession || expectedSession === null)
        return Result.succeed({ kind: RawMarketEventKind.Ignored })
      const rowCandidate: IntradayQuoteRow = {
        provider: envelope.provider,
        universe_id: source.universeId,
        universe_symbol_hash: source.universeSymbolHash,
        feed: envelope.feed,
        market_session: expectedSession,
        delay_class: envelope.delayClass,
        symbol: envelope.symbol,
        event_at: eventAt,
        ingested_at: ingestedAt,
        source_topic: record.topic,
        source_partition: record.partition,
        source_offset: record.offset,
        schema_version: 1,
        ...(nativePayload === undefined ? {} : { native_payload: nativePayload }),
        bid_price: payload.bp,
        bid_size: payload.bs,
        ask_price: payload.ap,
        ask_size: payload.as,
      }
      let row: IntradayQuoteRow
      if (
        hasFastIdentity &&
        payload.bp >= 0 &&
        payload.ap >= 0 &&
        payload.bs >= 0 &&
        payload.as >= 0 &&
        (payload.bp > 0 || payload.bs === 0) &&
        (payload.ap > 0 || payload.as === 0) &&
        (payload.bp === 0 || payload.ap === 0 || payload.bp <= payload.ap)
      ) {
        row = rowCandidate
      } else {
        const decodedRows = decodeGeneratedIntradayQuoteRows([rowCandidate])
        if (Result.isFailure(decodedRows)) return Result.fail(fail('invalid raw quote row', decodedRows.failure))
        const first = decodedRows.success[0]
        if (first === undefined) return Result.fail(fail('decoded quote is missing'))
        row = first
      }
      const normalized = normalizeQuote(row)
      if (Result.isFailure(normalized)) return Result.fail(fail('invalid normalized quote', normalized.failure))
      return Result.succeed({ kind: RawMarketEventKind.Quote, value: normalized.success })
    }
    case 'trades': {
      let payload = fastDecodeTradePayload(envelope.payload)
      if (payload === undefined) {
        const decodedPayload = decodeTradePayloadSchema(envelope.payload)
        if (Result.isFailure(decodedPayload)) return Result.fail(fail('invalid raw trade', decodedPayload.failure))
        payload = decodedPayload.success
      }
      if (payload.t !== envelope.eventTs) {
        const payloadAt = canonicalRawTimestamp(payload.t)
        if (Result.isFailure(payloadAt)) return Result.fail(payloadAt.failure)
        if (payloadAt.success !== eventAt) return Result.fail(fail('trade payload timestamp differs from envelope'))
      }
      const expectedSession = crypto ? 'continuous' : intradayEquityClockSession(eventAt)
      if (envelope.source === 'rest' || envelope.marketSession !== expectedSession || expectedSession === null)
        return Result.succeed({ kind: RawMarketEventKind.Ignored })
      const rowCandidate: IntradayTradeRow = {
        provider: envelope.provider,
        universe_id: source.universeId,
        universe_symbol_hash: source.universeSymbolHash,
        feed: envelope.feed,
        market_session: expectedSession,
        delay_class: envelope.delayClass,
        symbol: envelope.symbol,
        event_at: eventAt,
        ingested_at: ingestedAt,
        source_topic: record.topic,
        source_partition: record.partition,
        source_offset: record.offset,
        schema_version: 1,
        ...(nativePayload === undefined ? {} : { native_payload: nativePayload }),
        price: payload.p,
        size: payload.s,
      }
      let row: IntradayTradeRow
      if (hasFastIdentity && payload.p > 0 && payload.s > 0) {
        row = rowCandidate
      } else {
        const decodedRows = decodeGeneratedIntradayTradeRows([rowCandidate])
        if (Result.isFailure(decodedRows)) return Result.fail(fail('invalid raw trade row', decodedRows.failure))
        const first = decodedRows.success[0]
        if (first === undefined) return Result.fail(fail('decoded trade is missing'))
        row = first
      }
      const executionIdResult = decodeTradeExecutionId(record.value, payload.i)
      if (Result.isFailure(executionIdResult)) return Result.fail(executionIdResult.failure)
      const executionId = executionIdResult.success
      const normalized = normalizeTrade(row)
      if (Result.isFailure(normalized)) return Result.fail(fail('invalid normalized trade', normalized.failure))
      return Result.succeed({
        kind: RawMarketEventKind.Trade,
        value: normalized.success,
        ...(executionId === undefined ? {} : { executionId }),
      })
    }
  }
}
