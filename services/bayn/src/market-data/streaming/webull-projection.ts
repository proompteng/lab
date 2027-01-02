import { BigDecimal, Result, Schema } from 'effect'

import { sha256 } from '../../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcOrderTimestampSchema,
} from '../../schemas'
import { WebullDecimalSchema, WebullPriceSchema, WebullSymbolSchema } from '../webull-contract'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import { intradayEquityClockSession, intradayInstantNanos, millisecondsAsNanos } from '../intraday/time'
import { parseUtcMillis } from '../../time'
import {
  decodeWebullCapture,
  WebullCaptureKind,
  type WebullMinuteBar,
  type WebullMqttQuote,
  type WebullMqttTick,
  type WebullProducerClockDiagnostic,
} from './webull-capture'
import { utf8KafkaRecordSha256, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'
import type { StreamingProjection } from './projection'
import { compareCodePoint } from '../../compare'
import {
  BoundedRingBuffer,
  LIVE_ACCEPTED_SILENT,
  LIVE_ACCEPTED_WEBULL_BARS,
  LIVE_IGNORED_SEQ_CHANGED,
  LIVE_IGNORED_UNCHANGED,
  LIVE_REJECTED_WEBULL_BARS_SEQ_CHANGED,
  LIVE_REJECTED_WEBULL_BOTH_SEQ_CHANGED,
  LIVE_REJECTED_WEBULL_BOTH_UNCHANGED,
  LIVE_REJECTED_WEBULL_MQTT_SEQ_CHANGED,
  type LiveIncorporationResult,
  type MutableProjectionHost,
} from './ring-buffer'

export const webullMaximumAvailabilityLagMs = 10_000
export const webullMqttTradeWindowMs = 30_000 as const
export const webullMqttBucketDurationMs = 5_000 as const
export const webullMqttMaxTradeBucketsPerSymbol = 6 as const
const webullMqttMaxRetainedBucketsPerSymbol = 8
const webullMqttMaxRetainedWitnessesPerSymbol = 8
const webullMqttMaxRecentCaptureIdsPerSymbol = 256
const webullMaximumRecentRecordHashesPerPartition = 256

const isCausalWebullReceipt = (receivedAt: string, rangeEndMs: number, observedAtMs: number): boolean => {
  const receivedNanos = intradayInstantNanos(receivedAt)
  const rangeEndNanos = millisecondsAsNanos(rangeEndMs)
  const observedAtNanos = millisecondsAsNanos(observedAtMs)
  const maxLagNanos = millisecondsAsNanos(webullMaximumAvailabilityLagMs)
  return (
    receivedNanos >= rangeEndNanos && receivedNanos <= observedAtNanos && receivedNanos - rangeEndNanos <= maxLagNanos
  )
}
const Timestamp = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(253402300799999))
const WebullDeliverySchema = Schema.Struct({
  record: Schema.Struct({
    topic: StrictNonEmptyStringSchema,
    partition: NonNegativeIntegerSchema,
    offset: UnsignedMicrosSchema,
    timestampMs: Timestamp,
    value: Schema.String,
  }),
  availableAtMs: Timestamp,
  sequence: PositiveIntegerSchema,
})
type WebullDelivery = typeof WebullDeliverySchema.Type
export const WebullMqttTradeBucketSchema = Schema.Struct({
  symbol: WebullSymbolSchema,
  sessionId: Schema.String.check(Schema.isUUID()),
  bucketStartMs: Timestamp,
  tickCount: PositiveIntegerSchema,
  totalVolume: WebullPriceSchema,
  buyAggressorVolume: WebullDecimalSchema,
  sellAggressorVolume: WebullDecimalSchema,
  neutralVolume: WebullDecimalSchema,
  firstPrice: WebullPriceSchema,
  lastPrice: WebullPriceSchema,
  lowPrice: WebullPriceSchema,
  highPrice: WebullPriceSchema,
  firstProviderMessageAtMs: Timestamp,
  lastProviderMessageAtMs: Timestamp,
  lastReceivedAt: UtcOrderTimestampSchema,
  firstSequence: PositiveIntegerSchema,
  lastSequence: PositiveIntegerSchema,
  maxAvailableAtMs: Timestamp,
  captureChainHash: Sha256Schema,
})
export type WebullMqttTradeBucket = typeof WebullMqttTradeBucketSchema.Type

export const WebullMqttSnapshotEvidenceSchema = Schema.Struct({
  policy: Schema.Literal('bayn.webull-mqtt-tape-context.v1'),
  maximumFreshAgeMs: PositiveIntegerSchema,
  tradeWindowMs: Schema.Literal(webullMqttTradeWindowMs),
  bucketDurationMs: Schema.Literal(webullMqttBucketDurationMs),
  captures: Schema.Array(WebullDeliverySchema).check(Schema.isMaxLength(128)),
  quotes: Schema.Array(Schema.Struct({ symbol: WebullSymbolSchema, captureId: Schema.String.check(Schema.isUUID()) })),
  ticks: Schema.Array(Schema.Struct({ symbol: WebullSymbolSchema, captureId: Schema.String.check(Schema.isUUID()) })),
  tradeBuckets: Schema.Array(WebullMqttTradeBucketSchema).check(Schema.isMaxLength(384)),
})
export type WebullMqttSnapshotEvidence = typeof WebullMqttSnapshotEvidenceSchema.Type

export const WebullSnapshotEvidenceSchema = Schema.Struct({
  policy: Schema.Literal('bayn.webull-completed-m1-context.v1'),
  topic: StrictNonEmptyStringSchema,
  captures: Schema.Array(WebullDeliverySchema).check(Schema.isMaxLength(64)),
  bars: Schema.Array(Schema.Struct({ symbol: WebullSymbolSchema, captureId: Schema.String.check(Schema.isUUID()) })),
  unavailableSymbols: Schema.Array(WebullSymbolSchema).check(Schema.isUnique()),
  mqtt: Schema.optionalKey(WebullMqttSnapshotEvidenceSchema),
})
export type WebullSnapshotEvidence = typeof WebullSnapshotEvidenceSchema.Type
export interface ObservedWebullBar {
  readonly value: WebullMinuteBar
  readonly captureId: string
  readonly receivedAt: string
  readonly semanticId: string
  readonly delivery: WebullDelivery
}
export interface ObservedWebullMqttQuote {
  readonly value: WebullMqttQuote
  readonly sessionId: string
  readonly captureId: string
  readonly receivedAt: string
  readonly payloadSha256: string
  readonly recordHash: string
  readonly delivery: WebullDelivery
}
export interface ObservedWebullMqttTick {
  readonly value: WebullMqttTick
  readonly sessionId: string
  readonly captureId: string
  readonly receivedAt: string
  readonly payloadSha256: string
  readonly recordHash: string
  readonly delivery: WebullDelivery
}
export interface SymbolWebullMqttState {
  readonly quotes: readonly ObservedWebullMqttQuote[]
  readonly ticks: readonly ObservedWebullMqttTick[]
  readonly buckets: readonly WebullMqttTradeBucket[]
  readonly recentCaptureIds: readonly string[]
}
interface RetainedWebullRecordHash {
  readonly offset: string
  readonly recordHash: string
}
interface WebullRejection {
  readonly reason: string
  readonly availableAtMs: number
  readonly sequence: number
  readonly symbols?: readonly string[]
  readonly producerClock?: WebullProducerClockDiagnostic
}
export interface WebullProjection {
  readonly topic?: string
  readonly bars: ReadonlyMap<string, readonly ObservedWebullBar[]>
  readonly rejections: readonly WebullRejection[]
  readonly discardedThroughSequence: number
  readonly mqtt: ReadonlyMap<string, SymbolWebullMqttState>
  readonly mqttRejections: readonly WebullRejection[]
  readonly mqttDiscardedThroughSequence: number
  readonly recentRecordHashes: ReadonlyMap<string, readonly RetainedWebullRecordHash[]>
}
export const emptyWebullProjection = (topic?: string): WebullProjection => ({
  ...(topic === undefined ? {} : { topic }),
  bars: new Map(),
  rejections: [],
  discardedThroughSequence: 0,
  mqtt: new Map(),
  mqttRejections: [],
  mqttDiscardedThroughSequence: 0,
  recentRecordHashes: new Map(),
})

const appendRejection = (
  existing: readonly WebullRejection[],
  discardedThroughSequence: number,
  entry: WebullRejection,
) => {
  const rejections = [...existing, entry]
  return {
    rejections: rejections.slice(-256),
    discardedThroughSequence: Math.max(discardedThroughSequence, rejections.at(-257)?.sequence ?? 0),
  }
}

const rejectBars = (
  state: StreamingProjection,
  availableAtMs: number,
  reason: string,
  details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
): StreamingProjection => {
  const next = appendRejection(state.webull.rejections, state.webull.discardedThroughSequence, {
    availableAtMs,
    sequence: state.sequence,
    reason,
    ...details,
  })
  return { ...state, webull: { ...state.webull, ...next } }
}

const rejectMqtt = (
  state: StreamingProjection,
  availableAtMs: number,
  reason: string,
  details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
): StreamingProjection => {
  const next = appendRejection(state.webull.mqttRejections, state.webull.mqttDiscardedThroughSequence, {
    availableAtMs,
    sequence: state.sequence,
    reason,
    ...details,
  })
  return {
    ...state,
    webull: {
      ...state.webull,
      mqttRejections: next.rejections,
      mqttDiscardedThroughSequence: next.discardedThroughSequence,
    },
  }
}

const rejectBoth = (
  state: StreamingProjection,
  availableAtMs: number,
  reason: string,
  details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
): StreamingProjection => rejectMqtt(rejectBars(state, availableAtMs, reason, details), availableAtMs, reason, details)

const semanticId = (bar: WebullMinuteBar) =>
  JSON.stringify([
    bar.symbol,
    bar.startMs,
    bar.session,
    ...[bar.open, bar.high, bar.low, bar.close, bar.volume].map((value) =>
      BigDecimal.format(BigDecimal.normalize(BigDecimal.fromStringUnsafe(value))),
    ),
  ])

const bdFormat = (value: BigDecimal.BigDecimal): string => BigDecimal.format(BigDecimal.normalize(value))

const bdAdd = (left: string, right: string): string =>
  bdFormat(BigDecimal.sum(BigDecimal.fromStringUnsafe(left), BigDecimal.fromStringUnsafe(right)))

const bdMin = (left: string, right: string): string => {
  const l = BigDecimal.fromStringUnsafe(left)
  const r = BigDecimal.fromStringUnsafe(right)
  return BigDecimal.isLessThanOrEqualTo(l, r) ? left : right
}

const bdMax = (left: string, right: string): string => {
  const l = BigDecimal.fromStringUnsafe(left)
  const r = BigDecimal.fromStringUnsafe(right)
  return BigDecimal.isGreaterThanOrEqualTo(l, r) ? left : right
}

const nextBucketCaptureChainHash = (
  previousHash: string | undefined,
  receipt: {
    readonly captureId: string
    readonly payloadSha256: string
    readonly recordHash: string
    readonly sourcePartition: number
    readonly sourceOffset: string
  },
  availableAtMs: number,
  sequence: number,
): string =>
  sha256(
    `${previousHash ?? 'webull-mqtt-bucket-v1'}|${receipt.captureId}|${receipt.payloadSha256}|${receipt.recordHash}|${receipt.sourcePartition}|${receipt.sourceOffset}|${availableAtMs}|${sequence}`,
  )

const isRegularProviderMessage = (providerMessageAtMs: number, providerSession: string | undefined): boolean =>
  (providerSession === undefined || providerSession === 'RTH') &&
  intradayEquityClockSession(new Date(providerMessageAtMs).toISOString()) === 'regular'

const isMqttSequenceRejected = (
  state: Pick<WebullProjection, 'mqttRejections' | 'mqttDiscardedThroughSequence'>,
  symbol: string,
  sequence: number,
  observedAtMs: number,
): boolean =>
  sequence <= state.mqttDiscardedThroughSequence ||
  state.mqttRejections.some(
    (rejection) =>
      rejection.availableAtMs <= observedAtMs &&
      rejection.sequence >= sequence &&
      (rejection.symbols === undefined || rejection.symbols.includes(symbol)),
  )

const emptySymbolMqttState: SymbolWebullMqttState = {
  quotes: [],
  ticks: [],
  buckets: [],
  recentCaptureIds: [],
}

const findPriorRecordHash = (
  webull: WebullProjection,
  record: KafkaMarketRecord,
  partitionKey: string,
): string | undefined => {
  const recent = webull.recentRecordHashes.get(partitionKey)
  if (recent !== undefined) {
    for (let i = recent.length - 1; i >= 0; i--) {
      const entry = recent[i]!
      if (entry.offset === record.offset) return entry.recordHash
    }
  }
  for (const bars of webull.bars.values()) {
    for (const bar of bars) {
      if (
        bar.delivery.record.topic === record.topic &&
        bar.delivery.record.partition === record.partition &&
        bar.delivery.record.offset === record.offset
      )
        return sha256(bar.delivery.record.value)
    }
  }
  for (const symbolState of webull.mqtt.values()) {
    for (const quote of symbolState.quotes) {
      if (
        quote.delivery.record.topic === record.topic &&
        quote.delivery.record.partition === record.partition &&
        quote.delivery.record.offset === record.offset
      )
        return quote.recordHash
    }
    for (const tick of symbolState.ticks) {
      if (
        tick.delivery.record.topic === record.topic &&
        tick.delivery.record.partition === record.partition &&
        tick.delivery.record.offset === record.offset
      )
        return tick.recordHash
    }
  }
  return undefined
}

const incorporateMqttQuote = (
  state: StreamingProjection,
  capture: {
    readonly sessionId: string
    readonly quote: WebullMqttQuote
    readonly receipt: {
      readonly captureId: string
      readonly receivedAt: string
      readonly payloadSha256: string
      readonly recordHash: string
    }
  },
  delivery: WebullDelivery,
  availableAtMs: number,
  universe: StreamingUniverse,
): StreamingProjection => {
  const { symbol, providerMessageAtMs } = capture.quote
  if (!universe.symbols.includes(symbol)) return state
  const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
  if (
    receivedAtMs === undefined ||
    receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs ||
    providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs
  )
    return rejectMqtt(state, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
  const prior = state.webull.mqtt.get(symbol) ?? emptySymbolMqttState
  if (prior.recentCaptureIds.includes(capture.receipt.captureId)) return state
  const nextQuote: ObservedWebullMqttQuote = {
    value: capture.quote,
    sessionId: capture.sessionId,
    captureId: capture.receipt.captureId,
    receivedAt: capture.receipt.receivedAt,
    payloadSha256: capture.receipt.payloadSha256,
    recordHash: capture.receipt.recordHash,
    delivery,
  }
  const quotes = [nextQuote, ...prior.quotes]
    .toSorted((a, b) => b.delivery.sequence - a.delivery.sequence)
    .slice(0, webullMqttMaxRetainedWitnessesPerSymbol)
  const recentCaptureIds = [...prior.recentCaptureIds, capture.receipt.captureId].slice(
    -webullMqttMaxRecentCaptureIdsPerSymbol,
  )
  const mqtt = new Map(state.webull.mqtt).set(symbol, { ...prior, quotes, recentCaptureIds })
  return { ...state, webull: { ...state.webull, mqtt } }
}

const incorporateMqttTick = (
  state: StreamingProjection,
  capture: {
    readonly sessionId: string
    readonly tick: WebullMqttTick
    readonly receipt: {
      readonly captureId: string
      readonly receivedAt: string
      readonly payloadSha256: string
      readonly recordHash: string
      readonly sourcePartition: number
      readonly sourceOffset: string
    }
  },
  delivery: WebullDelivery,
  availableAtMs: number,
  universe: StreamingUniverse,
): StreamingProjection => {
  const { symbol, providerMessageAtMs, price, volume, providerSide, providerSession } = capture.tick
  if (!universe.symbols.includes(symbol)) return state
  const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
  if (
    receivedAtMs === undefined ||
    receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs ||
    providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs
  )
    return rejectMqtt(state, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
  if (!isRegularProviderMessage(providerMessageAtMs, providerSession)) return state
  const prior = state.webull.mqtt.get(symbol) ?? emptySymbolMqttState
  if (prior.recentCaptureIds.includes(capture.receipt.captureId)) return state
  const nextTick: ObservedWebullMqttTick = {
    value: capture.tick,
    sessionId: capture.sessionId,
    captureId: capture.receipt.captureId,
    receivedAt: capture.receipt.receivedAt,
    payloadSha256: capture.receipt.payloadSha256,
    recordHash: capture.receipt.recordHash,
    delivery,
  }
  const ticks = [nextTick, ...prior.ticks]
    .toSorted((a, b) => b.delivery.sequence - a.delivery.sequence)
    .slice(0, webullMqttMaxRetainedWitnessesPerSymbol)
  const recentCaptureIds = [...prior.recentCaptureIds, capture.receipt.captureId].slice(
    -webullMqttMaxRecentCaptureIdsPerSymbol,
  )
  const bucketStartMs = Math.floor(providerMessageAtMs / webullMqttBucketDurationMs) * webullMqttBucketDurationMs
  const isBuy = providerSide === 'B' || providerSide === 'G'
  const isSell = providerSide === 'S' || providerSide === 'L'
  const sessionBuckets =
    prior.buckets.length > 0 && prior.buckets[0]!.sessionId !== capture.sessionId ? [] : prior.buckets
  const existingIdx = sessionBuckets.findIndex((bucket) => bucket.bucketStartMs === bucketStartMs)
  let nextBuckets: readonly WebullMqttTradeBucket[]
  if (existingIdx >= 0) {
    const existing = sessionBuckets[existingIdx]!
    const updated: WebullMqttTradeBucket = {
      ...existing,
      tickCount: existing.tickCount + 1,
      totalVolume: bdAdd(existing.totalVolume, volume),
      buyAggressorVolume: isBuy ? bdAdd(existing.buyAggressorVolume, volume) : existing.buyAggressorVolume,
      sellAggressorVolume: isSell ? bdAdd(existing.sellAggressorVolume, volume) : existing.sellAggressorVolume,
      neutralVolume: !isBuy && !isSell ? bdAdd(existing.neutralVolume, volume) : existing.neutralVolume,
      firstPrice: providerMessageAtMs < existing.firstProviderMessageAtMs ? price : existing.firstPrice,
      lastPrice: providerMessageAtMs >= existing.lastProviderMessageAtMs ? price : existing.lastPrice,
      lowPrice: bdMin(existing.lowPrice, price),
      highPrice: bdMax(existing.highPrice, price),
      firstProviderMessageAtMs: Math.min(existing.firstProviderMessageAtMs, providerMessageAtMs),
      lastProviderMessageAtMs: Math.max(existing.lastProviderMessageAtMs, providerMessageAtMs),
      lastReceivedAt:
        compareCodePoint(capture.receipt.receivedAt, existing.lastReceivedAt) > 0
          ? capture.receipt.receivedAt
          : existing.lastReceivedAt,
      firstSequence: Math.min(existing.firstSequence, delivery.sequence),
      lastSequence: Math.max(existing.lastSequence, delivery.sequence),
      maxAvailableAtMs: Math.max(existing.maxAvailableAtMs, availableAtMs),
      captureChainHash: nextBucketCaptureChainHash(
        existing.captureChainHash,
        capture.receipt,
        availableAtMs,
        delivery.sequence,
      ),
    }
    const copy = sessionBuckets.slice()
    copy[existingIdx] = updated
    nextBuckets = copy
  } else {
    const created: WebullMqttTradeBucket = {
      symbol,
      sessionId: capture.sessionId,
      bucketStartMs,
      tickCount: 1,
      totalVolume: volume,
      buyAggressorVolume: isBuy ? volume : '0',
      sellAggressorVolume: isSell ? volume : '0',
      neutralVolume: !isBuy && !isSell ? volume : '0',
      firstPrice: price,
      lastPrice: price,
      lowPrice: price,
      highPrice: price,
      firstProviderMessageAtMs: providerMessageAtMs,
      lastProviderMessageAtMs: providerMessageAtMs,
      lastReceivedAt: capture.receipt.receivedAt,
      firstSequence: delivery.sequence,
      lastSequence: delivery.sequence,
      maxAvailableAtMs: availableAtMs,
      captureChainHash: nextBucketCaptureChainHash(undefined, capture.receipt, availableAtMs, delivery.sequence),
    }
    nextBuckets = [created, ...sessionBuckets]
      .toSorted((a, b) => b.bucketStartMs - a.bucketStartMs)
      .slice(0, webullMqttMaxRetainedBucketsPerSymbol)
  }
  const mqtt = new Map(state.webull.mqtt).set(symbol, {
    quotes: prior.quotes,
    ticks,
    buckets: nextBuckets,
    recentCaptureIds,
  })
  return { ...state, webull: { ...state.webull, mqtt } }
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/

const isValidWebullSymbol = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && value.trim().length > 0 && !/\p{Cc}/u.test(value)

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const readProtoVarint = (
  bytes: Uint8Array,
  offset: number,
): { readonly value: bigint; readonly next: number } | undefined => {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    const pos = offset + i
    if (pos >= bytes.byteLength) return undefined
    const byte = bytes[pos]!
    if (i === 9 && byte > 1) return undefined
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: pos + 1 }
    shift += 7n
  }
  return undefined
}

const findProtoLengthDelimitedField = (bytes: Uint8Array, targetField: number): Uint8Array | undefined => {
  let offset = 0
  let found: Uint8Array | undefined
  while (offset < bytes.byteLength) {
    const tagRes = readProtoVarint(bytes, offset)
    if (tagRes === undefined) return undefined
    const tag = tagRes.value
    offset = tagRes.next
    if (tag === 0n || tag > 0xffffffffn) return undefined
    const fieldNumber = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (fieldNumber <= 0) return undefined
    if (wireType === 0) {
      const skipped = readProtoVarint(bytes, offset)
      if (skipped === undefined) return undefined
      offset = skipped.next
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) return undefined
      offset += 8
    } else if (wireType === 2) {
      const lenRes = readProtoVarint(bytes, offset)
      if (lenRes === undefined) return undefined
      const lenBig = lenRes.value
      offset = lenRes.next
      if (lenBig > BigInt(bytes.byteLength - offset)) return undefined
      const len = Number(lenBig)
      const slice = bytes.subarray(offset, offset + len)
      offset += len
      if (fieldNumber === targetField) {
        if (found !== undefined) return undefined
        found = slice
      }
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) return undefined
      offset += 4
    } else {
      return undefined
    }
  }
  return found
}

const peekWebullMqttSymbol = (payloadBase64: unknown): string | undefined => {
  if (typeof payloadBase64 !== 'string' || payloadBase64.length === 0 || payloadBase64.length > 4096) return undefined
  if (payloadBase64.length % 4 !== 0 || !base64Pattern.test(payloadBase64)) return undefined
  const bytes = Buffer.from(payloadBase64, 'base64')
  const basicBytes = findProtoLengthDelimitedField(bytes, 1)
  if (basicBytes === undefined) return undefined
  const symbolBytes = findProtoLengthDelimitedField(basicBytes, 1)
  if (symbolBytes === undefined || symbolBytes.byteLength === 0 || symbolBytes.byteLength > 64) return undefined
  let symbol: string
  try {
    symbol = utf8FatalDecoder.decode(symbolBytes)
  } catch {
    return undefined
  }
  return isValidWebullSymbol(symbol) ? symbol : undefined
}

interface WebullPreDecodeRouting {
  readonly skipNonUniverse: boolean
  readonly channel: 'bars' | 'mqtt' | 'envelope'
  readonly symbols?: readonly string[]
}

/**
 * Inspect the outer envelope before 3x SHA-256 and full Base64/Schema decode.
 * Never skips collector gap records or multi-symbol bar batches containing any universe symbol.
 */
const inspectWebullRecordForRouting = (
  recordValue: string,
  universeSymbols: readonly string[],
): WebullPreDecodeRouting => {
  let parsed: unknown
  try {
    parsed = JSON.parse(recordValue)
  } catch {
    return { skipNonUniverse: false, channel: 'envelope' }
  }
  if (!isPlainRecord(parsed)) return { skipNonUniverse: false, channel: 'envelope' }
  const source = parsed['source']
  if (!isPlainRecord(source)) return { skipNonUniverse: false, channel: 'envelope' }
  const sourceType = source['type']
  const validOuterIdentity =
    parsed['version'] === 1 &&
    parsed['provider'] === 'webull' &&
    parsed['feed'] === 'nasdaq_basic' &&
    typeof parsed['captureId'] === 'string' &&
    typeof parsed['receivedAt'] === 'string' &&
    typeof parsed['payloadSha256'] === 'string'

  if (sourceType === 'mqtt') {
    const topic = source['topic']
    if (topic === 'tick' || topic === 'quote') {
      const symbol = peekWebullMqttSymbol(parsed['payloadBase64'])
      if (symbol !== undefined) {
        const skipNonUniverse =
          validOuterIdentity && typeof source['sessionId'] === 'string' && !universeSymbols.includes(symbol)
        return { skipNonUniverse, channel: 'mqtt', symbols: [symbol] }
      }
    }
    return { skipNonUniverse: false, channel: 'mqtt' }
  }

  if (sourceType === 'http') {
    const endpoint = source['endpoint']
    if (endpoint === '/market-data/stocks/bars/list') {
      const rawSymbols = source['requestedSymbols']
      if (
        Array.isArray(rawSymbols) &&
        rawSymbols.length >= 1 &&
        rawSymbols.length <= 20 &&
        rawSymbols.every(isValidWebullSymbol)
      ) {
        const unique = new Set(rawSymbols)
        if (unique.size === rawSymbols.length) {
          const hasUniverseSymbol = rawSymbols.some((symbol) => universeSymbols.includes(symbol))
          const skipNonUniverse =
            validOuterIdentity && typeof parsed['payloadBase64'] === 'string' && !hasUniverseSymbol
          return { skipNonUniverse, channel: 'bars', symbols: rawSymbols }
        }
      }
    }
    return { skipNonUniverse: false, channel: 'bars' }
  }

  return { skipNonUniverse: false, channel: 'envelope' }
}

/** Webull cannot replace IEX pricing or invalidate the primary projection. */
export const incorporateWebullRecord = (
  previous: StreamingProjection,
  record: KafkaMarketRecord,
  universe: StreamingUniverse,
  availableAtMs: number,
): StreamingProjection => {
  if (
    !Number.isSafeInteger(availableAtMs) ||
    availableAtMs < 0 ||
    !Number.isSafeInteger(record.partition) ||
    record.partition < 0 ||
    record.partition > 2_147_483_647 ||
    !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
    BigInt(record.offset) > 9_223_372_036_854_775_807n
  )
    return rejectBoth(previous, availableAtMs, 'invalid-webull-transport')
  const key = `${record.topic}:${record.partition}`
  const priorOffset = previous.offsets.get(key)
  if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) {
    const priorHash = findPriorRecordHash(previous.webull, record, key)
    return priorHash !== undefined && priorHash !== utf8KafkaRecordSha256(record)
      ? rejectBoth(previous, availableAtMs, 'conflicting-immutable-webull-record')
      : previous
  }
  const routing = inspectWebullRecordForRouting(record.value, universe.symbols)
  if (routing.skipNonUniverse) return previous
  const recordHash = utf8KafkaRecordSha256(record)
  const priorRecent = previous.webull.recentRecordHashes.get(key) ?? []
  const recentRecordHashes = new Map(previous.webull.recentRecordHashes).set(
    key,
    [...priorRecent, { offset: record.offset, recordHash }].slice(-webullMaximumRecentRecordHashesPerPartition),
  )
  const state = {
    ...previous,
    sequence: previous.sequence + 1,
    sources: new Map(previous.sources).set(universe.universeId, universe),
    offsets: new Map(previous.offsets).set(key, record.offset),
    featureArrival: null,
    technicalFeatureArrival: null,
    webull: { ...previous.webull, topic: record.topic, recentRecordHashes },
  }
  const decoded = decodeWebullCapture(record)
  if (Result.isFailure(decoded)) {
    const details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {
      ...(routing.symbols === undefined ? {} : { symbols: routing.symbols }),
      ...(decoded.failure._tag === 'WebullProducerClockError' ? { producerClock: decoded.failure.producerClock } : {}),
    }
    return routing.channel === 'mqtt'
      ? rejectMqtt(state, availableAtMs, decoded.failure.message, details)
      : routing.channel === 'bars'
        ? rejectBars(state, availableAtMs, decoded.failure.message, details)
        : rejectBoth(state, availableAtMs, decoded.failure.message, details)
  }
  const capture = decoded.success
  if (capture.kind === WebullCaptureKind.Gap) {
    const details = capture.gap.symbols === undefined ? {} : { symbols: capture.gap.symbols }
    if (capture.gap.channel === 'bars') return rejectBars(state, availableAtMs, 'webull-bar-gap', details)
    if (capture.gap.channel === 'mqtt') return rejectMqtt(state, availableAtMs, 'webull-mqtt-gap', details)
    return state
  }
  if (capture.kind === WebullCaptureKind.Ignored) return state
  const delivery = Schema.decodeUnknownResult(WebullDeliverySchema)({ record, availableAtMs, sequence: state.sequence })
  if (Result.isFailure(delivery)) {
    if (capture.kind === WebullCaptureKind.Bars) {
      const symbols = capture.requests.map((entry) => entry.symbol)
      return rejectBars(state, availableAtMs, 'invalid-webull-availability', symbols.length > 0 ? { symbols } : {})
    }
    const symbol = capture.kind === WebullCaptureKind.Quote ? capture.quote.symbol : capture.tick.symbol
    return rejectMqtt(state, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
  }
  if (capture.kind === WebullCaptureKind.Quote) {
    return incorporateMqttQuote(state, capture, delivery.success, availableAtMs, universe)
  }
  if (capture.kind === WebullCaptureKind.Tick) {
    return incorporateMqttTick(state, capture, delivery.success, availableAtMs, universe)
  }
  const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
  if (receivedAtMs === undefined || receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs) {
    const symbols = capture.requests.map((entry) => entry.symbol)
    return rejectBars(state, availableAtMs, 'invalid-webull-availability', symbols.length > 0 ? { symbols } : {})
  }
  const bars = new Map(state.webull.bars)
  let changed = false
  for (const value of capture.bars) {
    if (!universe.symbols.includes(value.symbol)) continue
    const retained = bars.get(value.symbol) ?? []
    const prior = retained.find((bar) => bar.value.startMs === value.startMs)
    const semantic = semanticId(value)
    // Recovery polls and repeated deliveries cannot move the first availability forward.
    if (prior !== undefined && (prior.receivedAt > capture.receipt.receivedAt || prior.semanticId === semantic))
      continue
    changed = true
    bars.set(
      value.symbol,
      [
        {
          value,
          captureId: capture.receipt.captureId,
          receivedAt: capture.receipt.receivedAt,
          semanticId: semantic,
          delivery: delivery.success,
        },
        ...retained,
      ]
        .toSorted(
          (a, b) =>
            b.value.startMs - a.value.startMs ||
            compareCodePoint(b.receivedAt, a.receivedAt) ||
            b.delivery.sequence - a.delivery.sequence,
        )
        .slice(0, 64),
    )
  }
  return changed ? { ...state, webull: { ...state.webull, bars } } : state
}

const decodeWebullDelivery = Schema.decodeUnknownResult(WebullDeliverySchema)
const emptyWebullRecentRecordHashes: ReadonlyMap<string, readonly RetainedWebullRecordHash[]> = new Map()

/** Single-owner mutable Webull projection with O(1) hash ring buffers and CoW snapshots. */
export class MutableWebullProjection {
  private topic: string | undefined
  private bars = new Map<string, readonly ObservedWebullBar[]>()
  private readonly rejections = new BoundedRingBuffer<WebullRejection>(256)
  private discardedThroughSequence = 0
  private mqtt = new Map<string, SymbolWebullMqttState>()
  private readonly mqttRejections = new BoundedRingBuffer<WebullRejection>(256)
  private mqttDiscardedThroughSequence = 0
  private readonly recentRecordHashes = new Map<string, BoundedRingBuffer<RetainedWebullRecordHash>>()
  private barsShared = false
  private mqttShared = false
  private snapshotCache: WebullProjection | undefined

  constructor(topic?: string) {
    this.topic = topic
  }

  barsView(): ReadonlyMap<string, readonly ObservedWebullBar[]> {
    return this.bars
  }

  lastRejection(): WebullRejection | undefined {
    return this.rejections.last()
  }

  lastMqttRejection(): WebullRejection | undefined {
    return this.mqttRejections.last()
  }

  private pushBarRejection(
    sequence: number,
    availableAtMs: number,
    reason: string,
    details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
  ): void {
    this.snapshotCache = undefined
    const evicted = this.rejections.push({ availableAtMs, sequence, reason, ...details })
    if (evicted !== undefined && evicted.sequence > this.discardedThroughSequence) {
      this.discardedThroughSequence = evicted.sequence
    }
  }

  private pushMqttRejection(
    sequence: number,
    availableAtMs: number,
    reason: string,
    details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
  ): void {
    this.snapshotCache = undefined
    const evicted = this.mqttRejections.push({ availableAtMs, sequence, reason, ...details })
    if (evicted !== undefined && evicted.sequence > this.mqttDiscardedThroughSequence) {
      this.mqttDiscardedThroughSequence = evicted.sequence
    }
  }

  private rejectBars(
    sequence: number,
    availableAtMs: number,
    reason: string,
    details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
  ): LiveIncorporationResult {
    this.pushBarRejection(sequence, availableAtMs, reason, details)
    return LIVE_REJECTED_WEBULL_BARS_SEQ_CHANGED
  }

  private rejectMqtt(
    sequence: number,
    availableAtMs: number,
    reason: string,
    details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
  ): LiveIncorporationResult {
    this.pushMqttRejection(sequence, availableAtMs, reason, details)
    return LIVE_REJECTED_WEBULL_MQTT_SEQ_CHANGED
  }

  private rejectBoth(
    sequence: number,
    availableAtMs: number,
    reason: string,
    sequenceChanged: boolean,
    details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {},
  ): LiveIncorporationResult {
    this.pushBarRejection(sequence, availableAtMs, reason, details)
    this.pushMqttRejection(sequence, availableAtMs, reason, details)
    return sequenceChanged ? LIVE_REJECTED_WEBULL_BOTH_SEQ_CHANGED : LIVE_REJECTED_WEBULL_BOTH_UNCHANGED
  }

  private findPriorHash(record: KafkaMarketRecord, partitionKey: string): string | undefined {
    const recent = this.recentRecordHashes.get(partitionKey)
    const recentMatch = recent?.findLast((entry) => entry.offset === record.offset)
    if (recentMatch !== undefined) return recentMatch.recordHash
    for (const bars of this.bars.values()) {
      for (const bar of bars) {
        if (
          bar.delivery.record.topic === record.topic &&
          bar.delivery.record.partition === record.partition &&
          bar.delivery.record.offset === record.offset
        )
          return sha256(bar.delivery.record.value)
      }
    }
    for (const symbolState of this.mqtt.values()) {
      for (const quote of symbolState.quotes) {
        if (
          quote.delivery.record.topic === record.topic &&
          quote.delivery.record.partition === record.partition &&
          quote.delivery.record.offset === record.offset
        )
          return quote.recordHash
      }
      for (const tick of symbolState.ticks) {
        if (
          tick.delivery.record.topic === record.topic &&
          tick.delivery.record.partition === record.partition &&
          tick.delivery.record.offset === record.offset
        )
          return tick.recordHash
      }
    }
    return undefined
  }

  private setMqtt(symbol: string, nextState: SymbolWebullMqttState): void {
    this.snapshotCache = undefined
    if (this.mqttShared) {
      this.mqtt = new Map(this.mqtt)
      this.mqttShared = false
    }
    this.mqtt.set(symbol, nextState)
  }

  incorporate(
    host: MutableProjectionHost,
    record: KafkaMarketRecord,
    universe: StreamingUniverse,
    availableAtMs: number,
  ): LiveIncorporationResult {
    if (
      !Number.isSafeInteger(availableAtMs) ||
      availableAtMs < 0 ||
      !Number.isSafeInteger(record.partition) ||
      record.partition < 0 ||
      record.partition > 2_147_483_647 ||
      !/^(0|[1-9][0-9]*)$/.test(record.offset) ||
      BigInt(record.offset) > 9_223_372_036_854_775_807n
    )
      return this.rejectBoth(host.getSequence(), availableAtMs, 'invalid-webull-transport', false)
    const key = `${record.topic}:${record.partition}`
    const priorOffset = host.getOffset(key)
    if (priorOffset !== undefined && BigInt(record.offset) <= BigInt(priorOffset)) {
      const priorHash = this.findPriorHash(record, key)
      return priorHash !== undefined && priorHash !== utf8KafkaRecordSha256(record)
        ? this.rejectBoth(host.getSequence(), availableAtMs, 'conflicting-immutable-webull-record', false)
        : LIVE_IGNORED_UNCHANGED
    }
    const routing = inspectWebullRecordForRouting(record.value, universe.symbols)
    if (routing.skipNonUniverse) return LIVE_IGNORED_UNCHANGED
    const recordHash = utf8KafkaRecordSha256(record)
    const sequence = host.advanceSequenceAndOffset(key, record.offset, universe)
    this.snapshotCache = undefined
    this.topic = record.topic
    let recentRing = this.recentRecordHashes.get(key)
    if (recentRing === undefined) {
      recentRing = new BoundedRingBuffer<RetainedWebullRecordHash>(webullMaximumRecentRecordHashesPerPartition)
      this.recentRecordHashes.set(key, recentRing)
    }
    recentRing.push({ offset: record.offset, recordHash })

    const decoded = decodeWebullCapture(record)
    if (Result.isFailure(decoded)) {
      const details: Pick<WebullRejection, 'symbols' | 'producerClock'> = {
        ...(routing.symbols === undefined ? {} : { symbols: routing.symbols }),
        ...(decoded.failure._tag === 'WebullProducerClockError'
          ? { producerClock: decoded.failure.producerClock }
          : {}),
      }
      return routing.channel === 'mqtt'
        ? this.rejectMqtt(sequence, availableAtMs, decoded.failure.message, details)
        : routing.channel === 'bars'
          ? this.rejectBars(sequence, availableAtMs, decoded.failure.message, details)
          : this.rejectBoth(sequence, availableAtMs, decoded.failure.message, true, details)
    }
    const capture = decoded.success
    if (capture.kind === WebullCaptureKind.Gap) {
      const details = capture.gap.symbols === undefined ? {} : { symbols: capture.gap.symbols }
      if (capture.gap.channel === 'bars') return this.rejectBars(sequence, availableAtMs, 'webull-bar-gap', details)
      if (capture.gap.channel === 'mqtt') return this.rejectMqtt(sequence, availableAtMs, 'webull-mqtt-gap', details)
      return LIVE_IGNORED_SEQ_CHANGED
    }
    if (capture.kind === WebullCaptureKind.Ignored) return LIVE_IGNORED_SEQ_CHANGED
    const delivery = decodeWebullDelivery({ record, availableAtMs, sequence })
    if (Result.isFailure(delivery)) {
      if (capture.kind === WebullCaptureKind.Bars) {
        const symbols = capture.requests.map((entry) => entry.symbol)
        return this.rejectBars(
          sequence,
          availableAtMs,
          'invalid-webull-availability',
          symbols.length > 0 ? { symbols } : {},
        )
      }
      const symbol = capture.kind === WebullCaptureKind.Quote ? capture.quote.symbol : capture.tick.symbol
      return this.rejectMqtt(sequence, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
    }
    if (capture.kind === WebullCaptureKind.Quote) {
      const { symbol, providerMessageAtMs } = capture.quote
      if (!universe.symbols.includes(symbol)) return LIVE_IGNORED_SEQ_CHANGED
      const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
      if (
        receivedAtMs === undefined ||
        receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs ||
        providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs
      )
        return this.rejectMqtt(sequence, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
      const prior = this.mqtt.get(symbol) ?? emptySymbolMqttState
      if (prior.recentCaptureIds.includes(capture.receipt.captureId)) return LIVE_IGNORED_SEQ_CHANGED
      const nextQuote: ObservedWebullMqttQuote = {
        value: capture.quote,
        sessionId: capture.sessionId,
        captureId: capture.receipt.captureId,
        receivedAt: capture.receipt.receivedAt,
        payloadSha256: capture.receipt.payloadSha256,
        recordHash: capture.receipt.recordHash,
        delivery: delivery.success,
      }
      const quotes = [nextQuote, ...prior.quotes]
        .toSorted((a, b) => b.delivery.sequence - a.delivery.sequence)
        .slice(0, webullMqttMaxRetainedWitnessesPerSymbol)
      const recentCaptureIds = [...prior.recentCaptureIds, capture.receipt.captureId].slice(
        -webullMqttMaxRecentCaptureIdsPerSymbol,
      )
      this.setMqtt(symbol, { ...prior, quotes, recentCaptureIds })
      return LIVE_ACCEPTED_SILENT
    }
    if (capture.kind === WebullCaptureKind.Tick) {
      const { symbol, providerMessageAtMs, price, volume, providerSide, providerSession } = capture.tick
      if (!universe.symbols.includes(symbol)) return LIVE_IGNORED_SEQ_CHANGED
      const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
      if (
        receivedAtMs === undefined ||
        receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs ||
        providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs
      )
        return this.rejectMqtt(sequence, availableAtMs, 'invalid-webull-mqtt-availability', { symbols: [symbol] })
      if (!isRegularProviderMessage(providerMessageAtMs, providerSession)) return LIVE_IGNORED_SEQ_CHANGED
      const prior = this.mqtt.get(symbol) ?? emptySymbolMqttState
      if (prior.recentCaptureIds.includes(capture.receipt.captureId)) return LIVE_IGNORED_SEQ_CHANGED
      const nextTick: ObservedWebullMqttTick = {
        value: capture.tick,
        sessionId: capture.sessionId,
        captureId: capture.receipt.captureId,
        receivedAt: capture.receipt.receivedAt,
        payloadSha256: capture.receipt.payloadSha256,
        recordHash: capture.receipt.recordHash,
        delivery: delivery.success,
      }
      const ticks = [nextTick, ...prior.ticks]
        .toSorted((a, b) => b.delivery.sequence - a.delivery.sequence)
        .slice(0, webullMqttMaxRetainedWitnessesPerSymbol)
      const recentCaptureIds = [...prior.recentCaptureIds, capture.receipt.captureId].slice(
        -webullMqttMaxRecentCaptureIdsPerSymbol,
      )
      const bucketStartMs = Math.floor(providerMessageAtMs / webullMqttBucketDurationMs) * webullMqttBucketDurationMs
      const isBuy = providerSide === 'B' || providerSide === 'G'
      const isSell = providerSide === 'S' || providerSide === 'L'
      const sessionBuckets =
        prior.buckets.length > 0 && prior.buckets[0]!.sessionId !== capture.sessionId ? [] : prior.buckets
      const existingIdx = sessionBuckets.findIndex((bucket) => bucket.bucketStartMs === bucketStartMs)
      let nextBuckets: readonly WebullMqttTradeBucket[]
      if (existingIdx >= 0) {
        const existing = sessionBuckets[existingIdx]!
        const updated: WebullMqttTradeBucket = {
          ...existing,
          tickCount: existing.tickCount + 1,
          totalVolume: bdAdd(existing.totalVolume, volume),
          buyAggressorVolume: isBuy ? bdAdd(existing.buyAggressorVolume, volume) : existing.buyAggressorVolume,
          sellAggressorVolume: isSell ? bdAdd(existing.sellAggressorVolume, volume) : existing.sellAggressorVolume,
          neutralVolume: !isBuy && !isSell ? bdAdd(existing.neutralVolume, volume) : existing.neutralVolume,
          firstPrice: providerMessageAtMs < existing.firstProviderMessageAtMs ? price : existing.firstPrice,
          lastPrice: providerMessageAtMs >= existing.lastProviderMessageAtMs ? price : existing.lastPrice,
          lowPrice: bdMin(existing.lowPrice, price),
          highPrice: bdMax(existing.highPrice, price),
          firstProviderMessageAtMs: Math.min(existing.firstProviderMessageAtMs, providerMessageAtMs),
          lastProviderMessageAtMs: Math.max(existing.lastProviderMessageAtMs, providerMessageAtMs),
          lastReceivedAt:
            compareCodePoint(capture.receipt.receivedAt, existing.lastReceivedAt) > 0
              ? capture.receipt.receivedAt
              : existing.lastReceivedAt,
          firstSequence: Math.min(existing.firstSequence, delivery.success.sequence),
          lastSequence: Math.max(existing.lastSequence, delivery.success.sequence),
          maxAvailableAtMs: Math.max(existing.maxAvailableAtMs, availableAtMs),
          captureChainHash: nextBucketCaptureChainHash(
            existing.captureChainHash,
            capture.receipt,
            availableAtMs,
            delivery.success.sequence,
          ),
        }
        const copy = sessionBuckets.slice()
        copy[existingIdx] = updated
        nextBuckets = copy
      } else {
        const created: WebullMqttTradeBucket = {
          symbol,
          sessionId: capture.sessionId,
          bucketStartMs,
          tickCount: 1,
          totalVolume: volume,
          buyAggressorVolume: isBuy ? volume : '0',
          sellAggressorVolume: isSell ? volume : '0',
          neutralVolume: !isBuy && !isSell ? volume : '0',
          firstPrice: price,
          lastPrice: price,
          lowPrice: price,
          highPrice: price,
          firstProviderMessageAtMs: providerMessageAtMs,
          lastProviderMessageAtMs: providerMessageAtMs,
          lastReceivedAt: capture.receipt.receivedAt,
          firstSequence: delivery.success.sequence,
          lastSequence: delivery.success.sequence,
          maxAvailableAtMs: availableAtMs,
          captureChainHash: nextBucketCaptureChainHash(
            undefined,
            capture.receipt,
            availableAtMs,
            delivery.success.sequence,
          ),
        }
        nextBuckets = [created, ...sessionBuckets]
          .toSorted((a, b) => b.bucketStartMs - a.bucketStartMs)
          .slice(0, webullMqttMaxRetainedBucketsPerSymbol)
      }
      this.setMqtt(symbol, {
        quotes: prior.quotes,
        ticks,
        buckets: nextBuckets,
        recentCaptureIds,
      })
      return LIVE_ACCEPTED_SILENT
    }
    const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
    if (receivedAtMs === undefined || receivedAtMs > availableAtMs + marketFeatureClockSkewAllowanceMs) {
      const symbols = capture.requests.map((entry) => entry.symbol)
      return this.rejectBars(
        sequence,
        availableAtMs,
        'invalid-webull-availability',
        symbols.length > 0 ? { symbols } : {},
      )
    }
    let changed = false
    for (const value of capture.bars) {
      if (!universe.symbols.includes(value.symbol)) continue
      const retained = this.bars.get(value.symbol) ?? []
      const prior = retained.find((bar) => bar.value.startMs === value.startMs)
      const semantic = semanticId(value)
      if (prior !== undefined && (prior.receivedAt > capture.receipt.receivedAt || prior.semanticId === semantic))
        continue
      if (!changed) {
        changed = true
        this.snapshotCache = undefined
        if (this.barsShared) {
          this.bars = new Map(this.bars)
          this.barsShared = false
        }
      }
      this.bars.set(
        value.symbol,
        [
          {
            value,
            captureId: capture.receipt.captureId,
            receivedAt: capture.receipt.receivedAt,
            semanticId: semantic,
            delivery: delivery.success,
          },
          ...retained,
        ]
          .toSorted(
            (a, b) =>
              b.value.startMs - a.value.startMs ||
              compareCodePoint(b.receivedAt, a.receivedAt) ||
              b.delivery.sequence - a.delivery.sequence,
          )
          .slice(0, 64),
      )
    }
    return changed ? LIVE_ACCEPTED_WEBULL_BARS : LIVE_IGNORED_SEQ_CHANGED
  }

  materializeRecentRecordHashes(): ReadonlyMap<string, readonly RetainedWebullRecordHash[]> {
    const out = new Map<string, readonly RetainedWebullRecordHash[]>()
    for (const [key, ring] of this.recentRecordHashes) {
      out.set(key, ring.toArray())
    }
    return out
  }

  /** Transient synchronous read view that does not mark internal maps as CoW-shared. */
  readView(): WebullProjection {
    return {
      ...(this.topic === undefined ? {} : { topic: this.topic }),
      bars: this.bars,
      rejections: this.rejections.toArray(),
      discardedThroughSequence: this.discardedThroughSequence,
      mqtt: this.mqtt,
      mqttRejections: this.mqttRejections.toArray(),
      mqttDiscardedThroughSequence: this.mqttDiscardedThroughSequence,
      recentRecordHashes: emptyWebullRecentRecordHashes,
    }
  }

  /** CoW-isolated immutable snapshot for `readCut`. */
  snapshot(): WebullProjection {
    if (this.snapshotCache !== undefined) return this.snapshotCache
    this.barsShared = true
    this.mqttShared = true
    this.snapshotCache = {
      ...(this.topic === undefined ? {} : { topic: this.topic }),
      bars: this.bars,
      rejections: this.rejections.toArray(),
      discardedThroughSequence: this.discardedThroughSequence,
      mqtt: this.mqtt,
      mqttRejections: this.mqttRejections.toArray(),
      mqttDiscardedThroughSequence: this.mqttDiscardedThroughSequence,
      recentRecordHashes: this.materializeRecentRecordHashes(),
    }
    return this.snapshotCache
  }
}

export const selectWebullBars = (
  state: WebullProjection,
  symbols: readonly string[],
  rangeEndMs: number,
  observedAtMs: number,
) =>
  Math.floor(observedAtMs / 60_000) * 60_000 !== rangeEndMs
    ? []
    : symbols.flatMap((symbol) => {
        const candidate = (state.bars.get(symbol) ?? []).find(
          (bar) => bar.value.startMs === rangeEndMs - 60_000 && bar.delivery.availableAtMs <= observedAtMs,
        )
        if (
          candidate === undefined ||
          candidate.delivery.availableAtMs < rangeEndMs ||
          candidate.delivery.availableAtMs - rangeEndMs > webullMaximumAvailabilityLagMs ||
          !isCausalWebullReceipt(candidate.receivedAt, rangeEndMs, observedAtMs) ||
          candidate.delivery.sequence <= state.discardedThroughSequence ||
          state.rejections.some(
            (rejection) =>
              rejection.availableAtMs <= observedAtMs &&
              rejection.sequence >= candidate.delivery.sequence &&
              (rejection.symbols === undefined || rejection.symbols.includes(symbol)),
          )
        )
          return []
        return [candidate]
      })

export interface WebullMqttQuery {
  readonly sessionOpenMs: number
  readonly sessionCloseMs: number
  readonly observedAtMs: number
  readonly maximumFreshAgeMs: number
}

export interface SelectedWebullMqtt {
  readonly quotes: readonly ObservedWebullMqttQuote[]
  readonly ticks: readonly ObservedWebullMqttTick[]
  readonly tradeBuckets: readonly WebullMqttTradeBucket[]
}

const isCausalMqttWitness = (
  entry: {
    readonly value: { readonly providerMessageAtMs: number; readonly providerSession?: string }
    readonly receivedAt: string
    readonly delivery: { readonly availableAtMs: number; readonly sequence: number }
  },
  query: WebullMqttQuery,
): boolean => {
  const receivedNanos = intradayInstantNanos(entry.receivedAt)
  const receivedAtMs = Number(receivedNanos / 1_000_000n)
  const observedAtNanos = millisecondsAsNanos(query.observedAtMs)
  const { providerMessageAtMs, providerSession } = entry.value
  return (
    entry.delivery.availableAtMs <= query.observedAtMs &&
    receivedNanos <= observedAtNanos &&
    receivedAtMs >= query.sessionOpenMs &&
    providerMessageAtMs <= query.observedAtMs &&
    providerMessageAtMs >= query.sessionOpenMs &&
    providerMessageAtMs <= query.sessionCloseMs &&
    isRegularProviderMessage(providerMessageAtMs, providerSession)
  )
}

const isFreshMqttWitness = (
  entry: {
    readonly value: { readonly providerMessageAtMs: number }
    readonly receivedAt: string
  },
  query: WebullMqttQuery,
): boolean => {
  const receivedAtMs = Number(intradayInstantNanos(entry.receivedAt) / 1_000_000n)
  return (
    query.observedAtMs - entry.value.providerMessageAtMs <= query.maximumFreshAgeMs &&
    query.observedAtMs - receivedAtMs <= query.maximumFreshAgeMs
  )
}

const isCausalCompletedBucket = (bucket: WebullMqttTradeBucket, query: WebullMqttQuery): boolean => {
  const bucketEndMs = bucket.bucketStartMs + webullMqttBucketDurationMs
  const lastReceivedNanos = intradayInstantNanos(bucket.lastReceivedAt)
  const observedAtNanos = millisecondsAsNanos(query.observedAtMs)
  return (
    bucket.bucketStartMs % webullMqttBucketDurationMs === 0 &&
    bucket.bucketStartMs >= query.sessionOpenMs &&
    bucketEndMs <= query.observedAtMs &&
    bucketEndMs <= query.sessionCloseMs &&
    bucketEndMs > query.observedAtMs - webullMqttTradeWindowMs &&
    bucket.maxAvailableAtMs <= query.observedAtMs &&
    lastReceivedNanos <= observedAtNanos &&
    bucket.firstProviderMessageAtMs >= bucket.bucketStartMs &&
    bucket.lastProviderMessageAtMs < bucketEndMs &&
    bucket.lastProviderMessageAtMs <= query.observedAtMs &&
    isRegularProviderMessage(bucket.firstProviderMessageAtMs, undefined) &&
    isRegularProviderMessage(bucket.lastProviderMessageAtMs, undefined)
  )
}

export const selectWebullMqtt = (
  state: Pick<WebullProjection, 'mqtt' | 'mqttRejections' | 'mqttDiscardedThroughSequence'>,
  symbols: readonly string[],
  query: WebullMqttQuery,
): SelectedWebullMqtt => {
  if (
    !Number.isSafeInteger(query.sessionOpenMs) ||
    !Number.isSafeInteger(query.sessionCloseMs) ||
    !Number.isSafeInteger(query.observedAtMs) ||
    !Number.isSafeInteger(query.maximumFreshAgeMs) ||
    query.maximumFreshAgeMs <= 0 ||
    query.sessionOpenMs >= query.sessionCloseMs ||
    query.observedAtMs < query.sessionOpenMs
  ) {
    return { quotes: [], ticks: [], tradeBuckets: [] }
  }
  const quotes: ObservedWebullMqttQuote[] = []
  const ticks: ObservedWebullMqttTick[] = []
  const tradeBuckets: WebullMqttTradeBucket[] = []
  for (const symbol of symbols) {
    const symbolState = state.mqtt.get(symbol)
    if (symbolState === undefined) continue
    // Determine the active sessionId from the highest-sequence non-rejected causal observation.
    let activeSessionId: string | undefined
    let activeSequence = 0
    const eligibleQuotes: ObservedWebullMqttQuote[] = []
    for (const q of symbolState.quotes) {
      if (isMqttSequenceRejected(state, symbol, q.delivery.sequence, query.observedAtMs)) continue
      if (!isCausalMqttWitness(q, query)) continue
      eligibleQuotes.push(q)
      if (q.delivery.sequence > activeSequence) {
        activeSequence = q.delivery.sequence
        activeSessionId = q.sessionId
      }
    }
    const eligibleTicks: ObservedWebullMqttTick[] = []
    for (const t of symbolState.ticks) {
      if (isMqttSequenceRejected(state, symbol, t.delivery.sequence, query.observedAtMs)) continue
      if (!isCausalMqttWitness(t, query)) continue
      eligibleTicks.push(t)
      if (t.delivery.sequence > activeSequence) {
        activeSequence = t.delivery.sequence
        activeSessionId = t.sessionId
      }
    }
    const eligibleBuckets: WebullMqttTradeBucket[] = []
    for (const b of symbolState.buckets) {
      if (
        isMqttSequenceRejected(state, symbol, b.firstSequence, query.observedAtMs) ||
        isMqttSequenceRejected(state, symbol, b.lastSequence, query.observedAtMs)
      )
        continue
      if (!isCausalCompletedBucket(b, query)) continue
      eligibleBuckets.push(b)
      if (b.lastSequence > activeSequence) {
        activeSequence = b.lastSequence
        activeSessionId = b.sessionId
      }
    }
    if (activeSessionId === undefined) continue
    const bestQuote = eligibleQuotes
      .filter((q) => q.sessionId === activeSessionId && isFreshMqttWitness(q, query))
      .toSorted(
        (a, b) =>
          b.value.providerMessageAtMs - a.value.providerMessageAtMs || b.delivery.sequence - a.delivery.sequence,
      )[0]
    if (bestQuote !== undefined) quotes.push(bestQuote)
    const bestTick = eligibleTicks
      .filter((t) => t.sessionId === activeSessionId && isFreshMqttWitness(t, query))
      .toSorted(
        (a, b) =>
          b.value.providerMessageAtMs - a.value.providerMessageAtMs || b.delivery.sequence - a.delivery.sequence,
      )[0]
    if (bestTick !== undefined) ticks.push(bestTick)
    const symbolBuckets = eligibleBuckets
      .filter((b) => b.sessionId === activeSessionId)
      .toSorted((a, b) => a.bucketStartMs - b.bucketStartMs)
      .slice(-webullMqttMaxTradeBucketsPerSymbol)
    tradeBuckets.push(...symbolBuckets)
  }
  return { quotes, ticks, tradeBuckets }
}

export const webullSnapshotEvidence = (
  state: WebullProjection,
  symbols: readonly string[],
  rangeEndMs: number,
  observedAtMs: number,
  mqttQuery?: Omit<WebullMqttQuery, 'observedAtMs'>,
): WebullSnapshotEvidence | undefined => {
  if (state.topic === undefined) return undefined
  const selected = selectWebullBars(state, symbols, rangeEndMs, observedAtMs)
  const mqttSelected =
    mqttQuery === undefined ? undefined : selectWebullMqtt(state, symbols, { ...mqttQuery, observedAtMs })
  const hasMqtt =
    mqttSelected !== undefined &&
    (mqttSelected.quotes.length > 0 || mqttSelected.ticks.length > 0 || mqttSelected.tradeBuckets.length > 0)
  const mqttCaptures = hasMqtt
    ? [
        ...new Map([
          ...mqttSelected.quotes.map((entry) => [entry.delivery.sequence, entry.delivery] as const),
          ...mqttSelected.ticks.map((entry) => [entry.delivery.sequence, entry.delivery] as const),
        ]).values(),
      ].toSorted((a, b) => a.sequence - b.sequence)
    : []
  return {
    policy: 'bayn.webull-completed-m1-context.v1',
    topic: state.topic,
    captures: [...new Map(selected.map((bar) => [bar.delivery.sequence, bar.delivery])).values()].toSorted(
      (a, b) => a.sequence - b.sequence,
    ),
    bars: selected.map((bar) => ({ symbol: bar.value.symbol, captureId: bar.captureId })),
    unavailableSymbols: symbols.filter((symbol) => !selected.some((bar) => bar.value.symbol === symbol)),
    ...(hasMqtt && mqttQuery !== undefined
      ? {
          mqtt: {
            policy: 'bayn.webull-mqtt-tape-context.v1' as const,
            maximumFreshAgeMs: mqttQuery.maximumFreshAgeMs,
            tradeWindowMs: webullMqttTradeWindowMs,
            bucketDurationMs: webullMqttBucketDurationMs,
            captures: mqttCaptures,
            quotes: mqttSelected.quotes.map((entry) => ({ symbol: entry.value.symbol, captureId: entry.captureId })),
            ticks: mqttSelected.ticks.map((entry) => ({ symbol: entry.value.symbol, captureId: entry.captureId })),
            tradeBuckets: mqttSelected.tradeBuckets,
          },
        }
      : {}),
  }
}

export const restoreWebullMqtt = (
  evidence: WebullMqttSnapshotEvidence,
  topic: string,
  expected: WebullMqttQuery & { readonly stateSequence?: number },
): Result.Result<SelectedWebullMqtt, string> =>
  Result.gen(function* () {
    if (
      evidence.policy !== 'bayn.webull-mqtt-tape-context.v1' ||
      evidence.maximumFreshAgeMs !== expected.maximumFreshAgeMs ||
      evidence.tradeWindowMs !== webullMqttTradeWindowMs ||
      evidence.bucketDurationMs !== webullMqttBucketDurationMs ||
      !Number.isSafeInteger(expected.sessionOpenMs) ||
      !Number.isSafeInteger(expected.sessionCloseMs) ||
      !Number.isSafeInteger(expected.observedAtMs) ||
      !Number.isSafeInteger(expected.maximumFreshAgeMs) ||
      expected.maximumFreshAgeMs <= 0 ||
      expected.sessionOpenMs >= expected.sessionCloseMs ||
      expected.observedAtMs < expected.sessionOpenMs
    ) {
      return yield* Result.fail('Invalid recorded Webull MQTT evidence policy or bounds')
    }
    const decodedQuotes = new Map<string, ObservedWebullMqttQuote>()
    const decodedTicks = new Map<string, ObservedWebullMqttTick>()
    const sequences = new Set<number>()
    const captureIds = new Set<string>()
    for (const delivery of evidence.captures) {
      const capture = yield* decodeWebullCapture(delivery.record).pipe(
        Result.mapError(() => 'Invalid recorded Webull MQTT native capture'),
      )
      if (capture.kind !== WebullCaptureKind.Quote && capture.kind !== WebullCaptureKind.Tick) {
        return yield* Result.fail('Recorded Webull MQTT capture is not a quote or tick')
      }
      const receivedAtMs = parseUtcMillis(capture.receipt.receivedAt)
      if (
        delivery.record.topic !== topic ||
        captureIds.has(capture.receipt.captureId) ||
        sequences.has(delivery.sequence) ||
        (expected.stateSequence !== undefined && delivery.sequence > expected.stateSequence) ||
        delivery.availableAtMs > expected.observedAtMs ||
        receivedAtMs === undefined ||
        receivedAtMs > delivery.availableAtMs + marketFeatureClockSkewAllowanceMs
      ) {
        return yield* Result.fail('Invalid recorded Webull MQTT capture coordinate or availability')
      }
      captureIds.add(capture.receipt.captureId)
      sequences.add(delivery.sequence)
      if (capture.kind === WebullCaptureKind.Quote) {
        if (capture.quote.providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs) {
          return yield* Result.fail('Recorded Webull MQTT quote provider time exceeds receipt')
        }
        const entry: ObservedWebullMqttQuote = {
          value: capture.quote,
          sessionId: capture.sessionId,
          captureId: capture.receipt.captureId,
          receivedAt: capture.receipt.receivedAt,
          payloadSha256: capture.receipt.payloadSha256,
          recordHash: capture.receipt.recordHash,
          delivery,
        }
        if (!isCausalMqttWitness(entry, expected) || !isFreshMqttWitness(entry, expected)) {
          return yield* Result.fail('Recorded Webull MQTT quote fails causality or freshness')
        }
        decodedQuotes.set(entry.captureId, entry)
      } else {
        if (capture.tick.providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs) {
          return yield* Result.fail('Recorded Webull MQTT tick provider time exceeds receipt')
        }
        const entry: ObservedWebullMqttTick = {
          value: capture.tick,
          sessionId: capture.sessionId,
          captureId: capture.receipt.captureId,
          receivedAt: capture.receipt.receivedAt,
          payloadSha256: capture.receipt.payloadSha256,
          recordHash: capture.receipt.recordHash,
          delivery,
        }
        if (!isCausalMqttWitness(entry, expected) || !isFreshMqttWitness(entry, expected)) {
          return yield* Result.fail('Recorded Webull MQTT tick fails causality or freshness')
        }
        decodedTicks.set(entry.captureId, entry)
      }
    }
    const used = new Set<string>()
    const quoteSymbols = new Set<string>()
    const quotes: ObservedWebullMqttQuote[] = []
    const sessionBySymbol = new Map<string, string>()
    for (const ref of evidence.quotes) {
      const entry = decodedQuotes.get(ref.captureId)
      if (entry === undefined || entry.value.symbol !== ref.symbol || quoteSymbols.has(ref.symbol)) {
        return yield* Result.fail('Invalid recorded Webull MQTT quote reference')
      }
      quoteSymbols.add(ref.symbol)
      used.add(ref.captureId)
      sessionBySymbol.set(ref.symbol, entry.sessionId)
      quotes.push(entry)
    }
    const tickSymbols = new Set<string>()
    const ticks: ObservedWebullMqttTick[] = []
    const tickBySymbol = new Map<string, ObservedWebullMqttTick>()
    for (const ref of evidence.ticks) {
      const entry = decodedTicks.get(ref.captureId)
      if (entry === undefined || entry.value.symbol !== ref.symbol || tickSymbols.has(ref.symbol)) {
        return yield* Result.fail('Invalid recorded Webull MQTT tick reference')
      }
      const existingSession = sessionBySymbol.get(ref.symbol)
      if (existingSession !== undefined && existingSession !== entry.sessionId) {
        return yield* Result.fail('Recorded Webull MQTT quote and tick mix sessions')
      }
      sessionBySymbol.set(ref.symbol, entry.sessionId)
      tickSymbols.add(ref.symbol)
      used.add(ref.captureId)
      tickBySymbol.set(ref.symbol, entry)
      ticks.push(entry)
    }
    if (used.size !== captureIds.size) {
      return yield* Result.fail('Unused recorded Webull MQTT capture')
    }
    const lastBucketStartBySymbol = new Map<string, number>()
    const bucketCountBySymbol = new Map<string, number>()
    for (const bucket of evidence.tradeBuckets) {
      if (!isCausalCompletedBucket(bucket, expected)) {
        return yield* Result.fail('Recorded Webull MQTT bucket fails completed window causality')
      }
      if (
        bucket.firstSequence > bucket.lastSequence ||
        (expected.stateSequence !== undefined && bucket.lastSequence > expected.stateSequence) ||
        bucket.firstProviderMessageAtMs > bucket.lastProviderMessageAtMs
      ) {
        return yield* Result.fail('Recorded Webull MQTT bucket sequence or timestamps are inconsistent')
      }
      const priorSession = sessionBySymbol.get(bucket.symbol)
      if (priorSession !== undefined && priorSession !== bucket.sessionId) {
        return yield* Result.fail('Recorded Webull MQTT bucket mixes sessions')
      }
      sessionBySymbol.set(bucket.symbol, bucket.sessionId)
      const prevStart = lastBucketStartBySymbol.get(bucket.symbol)
      if (prevStart !== undefined && bucket.bucketStartMs <= prevStart) {
        return yield* Result.fail('Recorded Webull MQTT buckets are not strictly ascending per symbol')
      }
      lastBucketStartBySymbol.set(bucket.symbol, bucket.bucketStartMs)
      const count = (bucketCountBySymbol.get(bucket.symbol) ?? 0) + 1
      if (count > webullMqttMaxTradeBucketsPerSymbol) {
        return yield* Result.fail('Recorded Webull MQTT bucket count exceeds limit')
      }
      bucketCountBySymbol.set(bucket.symbol, count)
      const buy = BigDecimal.fromStringUnsafe(bucket.buyAggressorVolume)
      const sell = BigDecimal.fromStringUnsafe(bucket.sellAggressorVolume)
      const neutral = BigDecimal.fromStringUnsafe(bucket.neutralVolume)
      const total = BigDecimal.fromStringUnsafe(bucket.totalVolume)
      const low = BigDecimal.fromStringUnsafe(bucket.lowPrice)
      const high = BigDecimal.fromStringUnsafe(bucket.highPrice)
      const first = BigDecimal.fromStringUnsafe(bucket.firstPrice)
      const last = BigDecimal.fromStringUnsafe(bucket.lastPrice)
      if (
        !BigDecimal.equals(BigDecimal.sum(BigDecimal.sum(buy, sell), neutral), total) ||
        BigDecimal.isGreaterThan(low, high) ||
        BigDecimal.isLessThan(first, low) ||
        BigDecimal.isGreaterThan(first, high) ||
        BigDecimal.isLessThan(last, low) ||
        BigDecimal.isGreaterThan(last, high)
      ) {
        return yield* Result.fail('Recorded Webull MQTT bucket volume or price bounds are inconsistent')
      }
      const symTick = tickBySymbol.get(bucket.symbol)
      if (
        symTick !== undefined &&
        symTick.value.providerMessageAtMs >= bucket.bucketStartMs &&
        symTick.value.providerMessageAtMs < bucket.bucketStartMs + webullMqttBucketDurationMs
      ) {
        const tickPrice = BigDecimal.fromStringUnsafe(symTick.value.price)
        if (
          BigDecimal.isLessThan(tickPrice, low) ||
          BigDecimal.isGreaterThan(tickPrice, high) ||
          symTick.delivery.sequence < bucket.firstSequence ||
          symTick.delivery.sequence > bucket.lastSequence
        ) {
          return yield* Result.fail('Recorded Webull MQTT latest tick disagrees with its bucket')
        }
      }
    }
    return { quotes, ticks, tradeBuckets: evidence.tradeBuckets }
  })

/** Verify native bytes again when restoring a compacted, immutable decision cut. */
export const restoreWebullBars = (
  evidence: WebullSnapshotEvidence,
  rangeEndMs: number,
  observedAtMs: number,
): Result.Result<readonly ObservedWebullBar[], string> =>
  Result.gen(function* () {
    const captures = new Map<
      string,
      { readonly delivery: WebullDelivery; readonly bars: readonly WebullMinuteBar[]; readonly receivedAt: string }
    >()
    const sequences = new Set<number>()
    for (const delivery of evidence.captures) {
      const capture = yield* decodeWebullCapture(delivery.record).pipe(
        Result.mapError(() => 'Invalid recorded Webull native capture'),
      )
      const receivedAtMs =
        capture.kind === WebullCaptureKind.Bars ? parseUtcMillis(capture.receipt.receivedAt) : undefined
      if (
        capture.kind !== WebullCaptureKind.Bars ||
        Math.floor(observedAtMs / 60_000) * 60_000 !== rangeEndMs ||
        delivery.record.topic !== evidence.topic ||
        captures.has(capture.receipt.captureId) ||
        sequences.has(delivery.sequence) ||
        delivery.availableAtMs > observedAtMs ||
        delivery.availableAtMs < rangeEndMs ||
        delivery.availableAtMs - rangeEndMs > webullMaximumAvailabilityLagMs ||
        receivedAtMs === undefined ||
        receivedAtMs > delivery.availableAtMs + marketFeatureClockSkewAllowanceMs ||
        !isCausalWebullReceipt(capture.receipt.receivedAt, rangeEndMs, observedAtMs)
      )
        return yield* Result.fail('Invalid recorded Webull availability or capture identity')
      sequences.add(delivery.sequence)
      captures.set(capture.receipt.captureId, { delivery, bars: capture.bars, receivedAt: capture.receipt.receivedAt })
    }
    const symbols = new Set<string>()
    const used = new Set<string>()
    const bars: ObservedWebullBar[] = []
    for (const reference of evidence.bars) {
      const capture = captures.get(reference.captureId)
      const value = capture?.bars.find((bar) => bar.symbol === reference.symbol && bar.startMs === rangeEndMs - 60_000)
      if (
        capture === undefined ||
        value === undefined ||
        symbols.has(reference.symbol) ||
        evidence.unavailableSymbols.includes(reference.symbol)
      )
        return yield* Result.fail('Invalid recorded Webull bar reference')
      symbols.add(reference.symbol)
      used.add(reference.captureId)
      bars.push({
        value,
        captureId: reference.captureId,
        receivedAt: capture.receivedAt,
        semanticId: semanticId(value),
        delivery: capture.delivery,
      })
    }
    if (used.size !== captures.size) return yield* Result.fail('Unused recorded Webull capture')
    return bars
  })
