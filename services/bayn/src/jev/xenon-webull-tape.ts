import { BigDecimal, Option, Result, Schema } from 'effect'

import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/contract'
import { intradayEquityClockSession, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import {
  restoreWebullMqtt,
  webullMqttBucketDurationMs,
  webullMqttMaxTradeBucketsPerSymbol,
  webullMqttTradeWindowMs,
  WebullMqttSnapshotEvidenceSchema,
  WebullMqttTradeBucketSchema,
  type WebullMqttTradeBucket,
  type WebullSnapshotEvidence,
} from '../market-data/streaming/webull-projection'
import { WebullDecimalSchema, WebullPriceSchema, WebullSymbolSchema } from '../market-data/webull-contract'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { parseUtcMillis } from '../time'
import { JevContractError } from './contract'
import { WEBULL_IEX_MAX_UNVERIFIED_PRICE_GAP_BPS } from './xenon-market-context'

export const XENON_WEBULL_TAPE_EVIDENCE_SCHEMA_VERSION = 'bayn.xenon-webull-tape-evidence.v1' as const
export const WEBULL_TAPE_CONTEXT_MAX_BYTES = 320 as const

const BPS_SCALE_BD = BigDecimal.make(10_000n, 0)
const MAX_UNVERIFIED_PRICE_GAP_BPS_BD = BigDecimal.make(WEBULL_IEX_MAX_UNVERIFIED_PRICE_GAP_BPS, 0)
const AGGRESSOR_BALANCED_MAX_ABS_BPS_BD = BigDecimal.make(1_000n, 0)
const TWO_BD = BigDecimal.make(2n, 0)
const HUNDRED_BD = BigDecimal.make(100n, 0)
const FIFTY_BD = BigDecimal.make(50n, 0)
const FIFTEEN_BD = BigDecimal.make(15n, 0)
const NEG_FIFTEEN_BD = BigDecimal.make(-15n, 0)
const NEG_FIFTY_BD = BigDecimal.make(-50n, 0)

const TimestampSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(253402300799999))
const NullableTextSchema = Schema.NullOr(StrictNonEmptyStringSchema)

export const WebullTapeCoverageSchema = Schema.Literals(['MULTI_BUCKET', 'SINGLE_BUCKET', 'UNAVAILABLE'])
export type WebullTapeCoverage = typeof WebullTapeCoverageSchema.Type

export const WebullAggressorFlowSchema = Schema.Literals(['FAVORABLE', 'BALANCED', 'ADVERSE', 'UNAVAILABLE'])
export type WebullAggressorFlow = typeof WebullAggressorFlowSchema.Type

export const WebullLatestPrintVsIexQuoteSchema = Schema.Literals([
  'FAVORABLE_BEYOND_IEX_QUOTE',
  'AT_FAVORABLE_EDGE',
  'INSIDE_IEX_QUOTE',
  'AT_ADVERSE_EDGE',
  'ADVERSE_BEYOND_IEX_QUOTE',
  'UNAVAILABLE',
])
export type WebullLatestPrintVsIexQuote = typeof WebullLatestPrintVsIexQuoteSchema.Type

export const WebullDepthBalanceSchema = Schema.Literals([
  'FAVORABLE_HEAVY',
  'FAVORABLE_LEAN',
  'BALANCED',
  'ADVERSE_LEAN',
  'ADVERSE_HEAVY',
  'UNAVAILABLE',
])
export type WebullDepthBalance = typeof WebullDepthBalanceSchema.Type

export const WebullTapeContextSchema = Schema.Struct({
  tapeCoverage: WebullTapeCoverageSchema,
  aggressorFlow: WebullAggressorFlowSchema,
  latestPrintVsIexQuote: WebullLatestPrintVsIexQuoteSchema,
  depthBalance: WebullDepthBalanceSchema,
}).check(
  Schema.makeFilter((ctx) => ctx.tapeCoverage !== 'UNAVAILABLE' || ctx.aggressorFlow === 'UNAVAILABLE', {
    expected: 'aggressorFlow must be UNAVAILABLE when tapeCoverage is UNAVAILABLE',
  }),
)
export type XenonWebullTapeContext = typeof WebullTapeContextSchema.Type

export const UNAVAILABLE_WEBULL_TAPE_CONTEXT: XenonWebullTapeContext = Object.freeze({
  tapeCoverage: 'UNAVAILABLE',
  aggressorFlow: 'UNAVAILABLE',
  latestPrintVsIexQuote: 'UNAVAILABLE',
  depthBalance: 'UNAVAILABLE',
})

const WebullTapeReceiptFields = {
  sessionId: Schema.String.check(Schema.isUUID()),
  captureId: Schema.String.check(Schema.isUUID()),
  instrumentId: StrictNonEmptyStringSchema,
  providerMessageAtMs: TimestampSchema,
  providerSession: NullableTextSchema,
  receivedAt: UtcOrderTimestampSchema,
  availableAtMs: TimestampSchema,
  sequence: PositiveIntegerSchema,
  sourcePartition: NonNegativeIntegerSchema,
  sourceOffset: UnsignedMicrosSchema,
  payloadSha256: Sha256Schema,
  recordHash: Sha256Schema,
} as const

export const ObservedWebullTapeQuoteSchema = Schema.Struct({
  ...WebullTapeReceiptFields,
  bidPrice: Schema.NullOr(WebullDecimalSchema),
  bidSize: Schema.NullOr(WebullDecimalSchema),
  askPrice: Schema.NullOr(WebullDecimalSchema),
  askSize: Schema.NullOr(WebullDecimalSchema),
}).check(
  Schema.makeFilter(
    (q) => (q.bidPrice === null) === (q.bidSize === null) && (q.askPrice === null) === (q.askSize === null),
    { expected: 'quote bid/ask price and size nullability must match' },
  ),
)
export type ObservedWebullTapeQuote = typeof ObservedWebullTapeQuoteSchema.Type

export const ObservedWebullTapeTickSchema = Schema.Struct({
  ...WebullTapeReceiptFields,
  /** Opaque provider trade clock (e.g. "04:04:58"); never parsed as a UTC date or transaction timestamp. */
  tradeClock: StrictNonEmptyStringSchema,
  price: WebullPriceSchema,
  volume: WebullPriceSchema,
  providerSide: NullableTextSchema,
})
export type ObservedWebullTapeTick = typeof ObservedWebullTapeTickSchema.Type

export const ObservedWebullTapeEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_WEBULL_TAPE_EVIDENCE_SCHEMA_VERSION),
  provider: Schema.Literal('webull'),
  feed: Schema.Literal('nasdaq_basic'),
  topic: StrictNonEmptyStringSchema,
  symbol: WebullSymbolSchema,
  cutoffAt: UtcInstantSchema,
  maximumFreshAgeMs: PositiveIntegerSchema,
  tradeWindowMs: Schema.Literal(webullMqttTradeWindowMs),
  bucketDurationMs: Schema.Literal(webullMqttBucketDurationMs),
  latestQuote: Schema.NullOr(ObservedWebullTapeQuoteSchema),
  latestTick: Schema.NullOr(ObservedWebullTapeTickSchema),
  tradeBuckets: Schema.Array(WebullMqttTradeBucketSchema).check(Schema.isMaxLength(webullMqttMaxTradeBucketsPerSymbol)),
})
export type ObservedWebullTapeEvidence = typeof ObservedWebullTapeEvidenceSchema.Type

const decodeManifestMqtt = Schema.decodeUnknownResult(WebullMqttSnapshotEvidenceSchema, strictParseOptions)
const decodeEvidence = Schema.decodeUnknownResult(ObservedWebullTapeEvidenceSchema, strictParseOptions)

const parsePositiveDecimal = (raw: string | null | undefined): BigDecimal.BigDecimal | undefined => {
  if (raw === null || raw === undefined) return undefined
  const parsed = BigDecimal.fromString(raw)
  return Option.isSome(parsed) && BigDecimal.isPositive(parsed.value) ? parsed.value : undefined
}

const isPriceScaleComparable = (left: BigDecimal.BigDecimal, right: BigDecimal.BigDecimal): boolean => {
  const larger = BigDecimal.isGreaterThanOrEqualTo(left, right) ? left : right
  const smaller = BigDecimal.isGreaterThanOrEqualTo(left, right) ? right : left
  const diff = BigDecimal.subtract(larger, smaller)
  return BigDecimal.isLessThan(
    BigDecimal.multiply(diff, BPS_SCALE_BD),
    BigDecimal.multiply(MAX_UNVERIFIED_PRICE_GAP_BPS_BD, larger),
  )
}

const isValidRegularWitness = (
  entry: {
    readonly providerMessageAtMs: number
    readonly providerSession: string | null
    readonly receivedAt: string
    readonly availableAtMs: number
  },
  bounds: {
    readonly sessionOpenMs: number
    readonly sessionCloseMs: number
    readonly observedAtMs: number
    readonly observedAtNanos: bigint
    readonly maximumFreshAgeMs: number
  },
): boolean => {
  const receivedAtMs = parseUtcMillis(entry.receivedAt)
  if (receivedAtMs === undefined) return false
  const receivedNanos = intradayInstantNanos(entry.receivedAt)
  if (
    entry.availableAtMs > bounds.observedAtMs ||
    receivedNanos > bounds.observedAtNanos ||
    receivedAtMs < bounds.sessionOpenMs ||
    receivedAtMs > entry.availableAtMs + marketFeatureClockSkewAllowanceMs ||
    entry.providerMessageAtMs > bounds.observedAtMs ||
    entry.providerMessageAtMs < bounds.sessionOpenMs ||
    entry.providerMessageAtMs > bounds.sessionCloseMs ||
    entry.providerMessageAtMs > receivedAtMs + marketFeatureClockSkewAllowanceMs ||
    bounds.observedAtMs - entry.providerMessageAtMs > bounds.maximumFreshAgeMs ||
    bounds.observedAtMs - receivedAtMs > bounds.maximumFreshAgeMs
  ) {
    return false
  }
  if (entry.providerSession !== null && entry.providerSession !== 'RTH') return false
  return intradayEquityClockSession(new Date(entry.providerMessageAtMs).toISOString()) === 'regular'
}

const isValidCompletedBucket = (
  bucket: WebullMqttTradeBucket,
  bounds: {
    readonly sessionOpenMs: number
    readonly sessionCloseMs: number
    readonly observedAtMs: number
    readonly observedAtNanos: bigint
  },
): boolean => {
  const bucketEndMs = bucket.bucketStartMs + webullMqttBucketDurationMs
  const lastReceivedNanos = intradayInstantNanos(bucket.lastReceivedAt)
  if (
    bucket.bucketStartMs % webullMqttBucketDurationMs !== 0 ||
    bucket.bucketStartMs < bounds.sessionOpenMs ||
    bucketEndMs > bounds.observedAtMs ||
    bucketEndMs > bounds.sessionCloseMs ||
    bucketEndMs <= bounds.observedAtMs - webullMqttTradeWindowMs ||
    bucket.maxAvailableAtMs > bounds.observedAtMs ||
    lastReceivedNanos > bounds.observedAtNanos ||
    bucket.firstSequence > bucket.lastSequence ||
    bucket.firstProviderMessageAtMs < bucket.bucketStartMs ||
    bucket.lastProviderMessageAtMs >= bucketEndMs ||
    bucket.firstProviderMessageAtMs > bucket.lastProviderMessageAtMs ||
    bucket.lastProviderMessageAtMs > bounds.observedAtMs ||
    intradayEquityClockSession(new Date(bucket.firstProviderMessageAtMs).toISOString()) !== 'regular' ||
    intradayEquityClockSession(new Date(bucket.lastProviderMessageAtMs).toISOString()) !== 'regular'
  ) {
    return false
  }
  const buy = BigDecimal.fromStringUnsafe(bucket.buyAggressorVolume)
  const sell = BigDecimal.fromStringUnsafe(bucket.sellAggressorVolume)
  const neutral = BigDecimal.fromStringUnsafe(bucket.neutralVolume)
  const total = BigDecimal.fromStringUnsafe(bucket.totalVolume)
  const low = BigDecimal.fromStringUnsafe(bucket.lowPrice)
  const high = BigDecimal.fromStringUnsafe(bucket.highPrice)
  const first = BigDecimal.fromStringUnsafe(bucket.firstPrice)
  const last = BigDecimal.fromStringUnsafe(bucket.lastPrice)
  return (
    BigDecimal.equals(BigDecimal.sum(BigDecimal.sum(buy, sell), neutral), total) &&
    BigDecimal.isLessThanOrEqualTo(low, high) &&
    BigDecimal.isGreaterThanOrEqualTo(first, low) &&
    BigDecimal.isLessThanOrEqualTo(first, high) &&
    BigDecimal.isGreaterThanOrEqualTo(last, low) &&
    BigDecimal.isLessThanOrEqualTo(last, high)
  )
}

/**
 * Extracts verified, replayable Webull Nasdaq Basic MQTT tape & depth evidence for one equity symbol
 * from `manifest.streaming.webull.mqtt`. Returns `undefined` when `manifestWebull?.mqtt` is absent
 * so pre-change snapshots replay with identical hashes.
 */
export const buildObservedWebullTapeEvidenceFromManifest = (input: {
  readonly feed: string
  readonly symbol: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly observedAt: string
  readonly maximumFreshAgeMs: number
  readonly manifestWebull: WebullSnapshotEvidence | undefined
}): Result.Result<ObservedWebullTapeEvidence | undefined, JevContractError> =>
  Result.gen(function* () {
    if (input.manifestWebull?.mqtt === undefined) return undefined
    if (input.feed !== 'iex') {
      return yield* Result.fail(
        new JevContractError({ message: `Webull tape corroboration requires IEX equity feed, got ${input.feed}` }),
      )
    }
    const sessionOpenMs = parseUtcMillis(input.sessionOpenAt)
    const sessionCloseMs = parseUtcMillis(input.sessionCloseAt)
    const observedAtMs = parseUtcMillis(input.observedAt)
    if (
      sessionOpenMs === undefined ||
      sessionCloseMs === undefined ||
      observedAtMs === undefined ||
      !Number.isSafeInteger(input.maximumFreshAgeMs) ||
      input.maximumFreshAgeMs <= 0 ||
      sessionOpenMs >= sessionCloseMs ||
      observedAtMs < sessionOpenMs
    ) {
      return yield* Result.fail(
        new JevContractError({ message: `Invalid session bounds for Webull tape evidence (${input.symbol})` }),
      )
    }
    const decodedMqtt = yield* decodeManifestMqtt(input.manifestWebull.mqtt).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid manifest.streaming.webull.mqtt', cause })),
    )
    const restored = yield* restoreWebullMqtt(decodedMqtt, input.manifestWebull.topic, {
      sessionOpenMs,
      sessionCloseMs,
      observedAtMs,
      maximumFreshAgeMs: input.maximumFreshAgeMs,
    }).pipe(
      Result.mapError(
        (cause) =>
          new JevContractError({ message: `Failed to verify Webull MQTT evidence for ${input.symbol}`, cause }),
      ),
    )
    const quote = restored.quotes.find((entry) => entry.value.symbol === input.symbol)
    const tick = restored.ticks.find((entry) => entry.value.symbol === input.symbol)
    const tradeBuckets = restored.tradeBuckets
      .filter((bucket) => bucket.symbol === input.symbol)
      .map((bucket) => Object.freeze({ ...bucket }))
    const latestQuote: ObservedWebullTapeQuote | null =
      quote === undefined
        ? null
        : Object.freeze({
            sessionId: quote.sessionId,
            captureId: quote.captureId,
            instrumentId: quote.value.instrumentId,
            providerMessageAtMs: quote.value.providerMessageAtMs,
            providerSession: quote.value.providerSession ?? null,
            receivedAt: quote.receivedAt,
            availableAtMs: quote.delivery.availableAtMs,
            sequence: quote.delivery.sequence,
            sourcePartition: quote.delivery.record.partition,
            sourceOffset: quote.delivery.record.offset,
            payloadSha256: quote.payloadSha256,
            recordHash: quote.recordHash,
            bidPrice: quote.value.bidPrice,
            bidSize: quote.value.bidSize,
            askPrice: quote.value.askPrice,
            askSize: quote.value.askSize,
          })
    const latestTick: ObservedWebullTapeTick | null =
      tick === undefined
        ? null
        : Object.freeze({
            sessionId: tick.sessionId,
            captureId: tick.captureId,
            instrumentId: tick.value.instrumentId,
            providerMessageAtMs: tick.value.providerMessageAtMs,
            providerSession: tick.value.providerSession ?? null,
            receivedAt: tick.receivedAt,
            availableAtMs: tick.delivery.availableAtMs,
            sequence: tick.delivery.sequence,
            sourcePartition: tick.delivery.record.partition,
            sourceOffset: tick.delivery.record.offset,
            payloadSha256: tick.payloadSha256,
            recordHash: tick.recordHash,
            tradeClock: tick.value.tradeClock,
            price: tick.value.price,
            volume: tick.value.volume,
            providerSide: tick.value.providerSide ?? null,
          })
    return Object.freeze({
      schemaVersion: XENON_WEBULL_TAPE_EVIDENCE_SCHEMA_VERSION,
      provider: 'webull' as const,
      feed: 'nasdaq_basic' as const,
      topic: input.manifestWebull.topic,
      symbol: input.symbol,
      cutoffAt: input.observedAt,
      maximumFreshAgeMs: input.maximumFreshAgeMs,
      tradeWindowMs: webullMqttTradeWindowMs,
      bucketDurationMs: webullMqttBucketDurationMs,
      latestQuote,
      latestTick,
      tradeBuckets: Object.freeze(tradeBuckets),
    })
  })

/** Re-validates persisted Webull tape evidence for sealed request replay and tamper rejection. */
export const verifyObservedWebullTapeEvidence = (
  raw: unknown,
  expected: {
    readonly feed: string
    readonly symbol: string
    readonly sessionOpenAt: string
    readonly sessionCloseAt: string
    readonly observedAt: string
    readonly maximumFreshAgeMs: number
  },
): ObservedWebullTapeEvidence | undefined => {
  if (expected.feed !== 'iex') return undefined
  const sessionOpenMs = parseUtcMillis(expected.sessionOpenAt)
  const sessionCloseMs = parseUtcMillis(expected.sessionCloseAt)
  const observedAtMs = parseUtcMillis(expected.observedAt)
  if (
    sessionOpenMs === undefined ||
    sessionCloseMs === undefined ||
    observedAtMs === undefined ||
    !Number.isSafeInteger(expected.maximumFreshAgeMs) ||
    expected.maximumFreshAgeMs <= 0 ||
    sessionOpenMs >= sessionCloseMs ||
    observedAtMs < sessionOpenMs
  ) {
    return undefined
  }
  const decoded = decodeEvidence(raw)
  if (Result.isFailure(decoded)) return undefined
  const evidence = decoded.success
  if (
    evidence.symbol !== expected.symbol ||
    evidence.cutoffAt !== expected.observedAt ||
    evidence.maximumFreshAgeMs !== expected.maximumFreshAgeMs
  ) {
    return undefined
  }
  const bounds = {
    sessionOpenMs,
    sessionCloseMs,
    observedAtMs,
    observedAtNanos: millisecondsAsNanos(observedAtMs),
    maximumFreshAgeMs: expected.maximumFreshAgeMs,
  }
  let sessionId: string | undefined
  if (evidence.latestQuote !== null) {
    if (!isValidRegularWitness(evidence.latestQuote, bounds)) return undefined
    const bid = parsePositiveDecimal(evidence.latestQuote.bidPrice)
    const ask = parsePositiveDecimal(evidence.latestQuote.askPrice)
    if (bid !== undefined && ask !== undefined && BigDecimal.isGreaterThan(bid, ask)) return undefined
    sessionId = evidence.latestQuote.sessionId
  }
  if (evidence.latestTick !== null) {
    if (!isValidRegularWitness(evidence.latestTick, bounds)) return undefined
    if (sessionId !== undefined && sessionId !== evidence.latestTick.sessionId) return undefined
    sessionId = evidence.latestTick.sessionId
  }
  let prevStart = -1
  for (const bucket of evidence.tradeBuckets) {
    if (bucket.symbol !== expected.symbol) return undefined
    if (sessionId !== undefined && sessionId !== bucket.sessionId) return undefined
    sessionId = bucket.sessionId
    if (bucket.bucketStartMs <= prevStart) return undefined
    prevStart = bucket.bucketStartMs
    if (!isValidCompletedBucket(bucket, bounds)) return undefined
    if (
      evidence.latestTick !== null &&
      evidence.latestTick.providerMessageAtMs >= bucket.bucketStartMs &&
      evidence.latestTick.providerMessageAtMs < bucket.bucketStartMs + webullMqttBucketDurationMs
    ) {
      const tickPrice = BigDecimal.fromStringUnsafe(evidence.latestTick.price)
      const low = BigDecimal.fromStringUnsafe(bucket.lowPrice)
      const high = BigDecimal.fromStringUnsafe(bucket.highPrice)
      if (
        BigDecimal.isLessThan(tickPrice, low) ||
        BigDecimal.isGreaterThan(tickPrice, high) ||
        evidence.latestTick.sequence < bucket.firstSequence ||
        evidence.latestTick.sequence > bucket.lastSequence
      ) {
        return undefined
      }
    }
  }
  return evidence
}

const classifyAggressorFlow = (
  buckets: readonly WebullMqttTradeBucket[],
  side: 'LONG' | 'SHORT',
): WebullAggressorFlow => {
  if (buckets.length === 0) return 'UNAVAILABLE'
  let buySum = BigDecimal.make(0n, 0)
  let sellSum = BigDecimal.make(0n, 0)
  let totalSum = BigDecimal.make(0n, 0)
  for (const bucket of buckets) {
    buySum = BigDecimal.sum(buySum, BigDecimal.fromStringUnsafe(bucket.buyAggressorVolume))
    sellSum = BigDecimal.sum(sellSum, BigDecimal.fromStringUnsafe(bucket.sellAggressorVolume))
    totalSum = BigDecimal.sum(totalSum, BigDecimal.fromStringUnsafe(bucket.totalVolume))
  }
  const signedSum = BigDecimal.sum(buySum, sellSum)
  if (!BigDecimal.isPositive(totalSum) || !BigDecimal.isPositive(signedSum)) return 'UNAVAILABLE'
  const diff = side === 'LONG' ? BigDecimal.subtract(buySum, sellSum) : BigDecimal.subtract(sellSum, buySum)
  const scaled = BigDecimal.multiply(diff, BPS_SCALE_BD)
  const threshold = BigDecimal.multiply(totalSum, AGGRESSOR_BALANCED_MAX_ABS_BPS_BD)
  if (BigDecimal.isGreaterThan(scaled, threshold)) return 'FAVORABLE'
  if (BigDecimal.isLessThan(scaled, BigDecimal.negate(threshold))) return 'ADVERSE'
  return 'BALANCED'
}

const classifyLatestPrintVsIexQuote = (
  tick: ObservedWebullTapeTick | null,
  iexQuote: { readonly bid: number; readonly ask: number },
  side: 'LONG' | 'SHORT',
): WebullLatestPrintVsIexQuote => {
  if (tick === null || !Number.isFinite(iexQuote.bid) || !Number.isFinite(iexQuote.ask)) return 'UNAVAILABLE'
  if (iexQuote.bid <= 0 || iexQuote.ask < iexQuote.bid) return 'UNAVAILABLE'
  const tickPrice = parsePositiveDecimal(tick.price)
  const iexBid = Option.getOrUndefined(BigDecimal.fromNumber(iexQuote.bid))
  const iexAsk = Option.getOrUndefined(BigDecimal.fromNumber(iexQuote.ask))
  if (tickPrice === undefined || iexBid === undefined || iexAsk === undefined) return 'UNAVAILABLE'
  const iexMid = BigDecimal.divideUnsafe(BigDecimal.sum(iexBid, iexAsk), TWO_BD)
  if (!isPriceScaleComparable(tickPrice, iexMid)) return 'UNAVAILABLE'
  if (BigDecimal.isGreaterThan(tickPrice, iexAsk)) {
    return side === 'LONG' ? 'FAVORABLE_BEYOND_IEX_QUOTE' : 'ADVERSE_BEYOND_IEX_QUOTE'
  }
  if (BigDecimal.isLessThan(tickPrice, iexBid)) {
    return side === 'LONG' ? 'ADVERSE_BEYOND_IEX_QUOTE' : 'FAVORABLE_BEYOND_IEX_QUOTE'
  }
  if (BigDecimal.equals(iexBid, iexAsk)) return 'INSIDE_IEX_QUOTE'
  if (BigDecimal.equals(tickPrice, iexAsk)) {
    return side === 'LONG' ? 'AT_FAVORABLE_EDGE' : 'AT_ADVERSE_EDGE'
  }
  if (BigDecimal.equals(tickPrice, iexBid)) {
    return side === 'LONG' ? 'AT_ADVERSE_EDGE' : 'AT_FAVORABLE_EDGE'
  }
  return 'INSIDE_IEX_QUOTE'
}

const classifyDepthBalance = (
  quote: ObservedWebullTapeQuote | null,
  iexQuote: { readonly bid: number; readonly ask: number },
  side: 'LONG' | 'SHORT',
): WebullDepthBalance => {
  if (quote === null || !Number.isFinite(iexQuote.bid) || !Number.isFinite(iexQuote.ask)) return 'UNAVAILABLE'
  if (iexQuote.bid <= 0 || iexQuote.ask < iexQuote.bid) return 'UNAVAILABLE'
  const bidPrice = parsePositiveDecimal(quote.bidPrice)
  const bidSize = parsePositiveDecimal(quote.bidSize)
  const askPrice = parsePositiveDecimal(quote.askPrice)
  const askSize = parsePositiveDecimal(quote.askSize)
  const iexBid = Option.getOrUndefined(BigDecimal.fromNumber(iexQuote.bid))
  const iexAsk = Option.getOrUndefined(BigDecimal.fromNumber(iexQuote.ask))
  if (
    bidPrice === undefined ||
    bidSize === undefined ||
    askPrice === undefined ||
    askSize === undefined ||
    iexBid === undefined ||
    iexAsk === undefined ||
    BigDecimal.isGreaterThan(bidPrice, askPrice) ||
    !isPriceScaleComparable(bidPrice, iexBid) ||
    !isPriceScaleComparable(askPrice, iexAsk)
  ) {
    return 'UNAVAILABLE'
  }
  const bidNotional = BigDecimal.multiply(bidPrice, bidSize)
  const askNotional = BigDecimal.multiply(askPrice, askSize)
  const total = BigDecimal.sum(bidNotional, askNotional)
  if (!BigDecimal.isPositive(total)) return 'UNAVAILABLE'
  const signedDiff =
    side === 'LONG' ? BigDecimal.subtract(bidNotional, askNotional) : BigDecimal.subtract(askNotional, bidNotional)
  const lhs = BigDecimal.multiply(signedDiff, HUNDRED_BD)
  if (BigDecimal.isGreaterThanOrEqualTo(lhs, BigDecimal.multiply(total, FIFTY_BD))) return 'FAVORABLE_HEAVY'
  if (BigDecimal.isGreaterThanOrEqualTo(lhs, BigDecimal.multiply(total, FIFTEEN_BD))) return 'FAVORABLE_LEAN'
  if (BigDecimal.isGreaterThan(lhs, BigDecimal.multiply(total, NEG_FIFTEEN_BD))) return 'BALANCED'
  if (BigDecimal.isGreaterThan(lhs, BigDecimal.multiply(total, NEG_FIFTY_BD))) return 'ADVERSE_LEAN'
  return 'ADVERSE_HEAVY'
}

/**
 * Classifies verified supplemental Webull Nasdaq Basic MQTT tape & depth evidence into
 * four concise, direction-aware categorical fields for Jev V60 PAPER ENTRY.
 * Never merges Webull prices/volumes with IEX.
 */
export const classifyWebullTapeContext = (input: {
  readonly evidence: ObservedWebullTapeEvidence | undefined
  readonly side: 'LONG' | 'SHORT'
  readonly iexQuote: { readonly bid: number; readonly ask: number }
}): XenonWebullTapeContext => {
  const { evidence, side, iexQuote } = input
  if (evidence === undefined) return UNAVAILABLE_WEBULL_TAPE_CONTEXT
  const count = evidence.tradeBuckets.length
  const tapeCoverage: WebullTapeCoverage = count >= 2 ? 'MULTI_BUCKET' : count === 1 ? 'SINGLE_BUCKET' : 'UNAVAILABLE'
  return Object.freeze({
    tapeCoverage,
    aggressorFlow: tapeCoverage === 'UNAVAILABLE' ? 'UNAVAILABLE' : classifyAggressorFlow(evidence.tradeBuckets, side),
    latestPrintVsIexQuote: classifyLatestPrintVsIexQuote(evidence.latestTick, iexQuote, side),
    depthBalance: classifyDepthBalance(evidence.latestQuote, iexQuote, side),
  })
}
