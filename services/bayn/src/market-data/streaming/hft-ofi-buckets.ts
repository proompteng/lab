import { Result, Schema } from 'effect'

import {
  defaultHftOfiGatePolicy,
  evaluateHftOfiGate,
  type HftOfiGateCandidate,
  type HftOfiGateDecision,
  type HftOfiGatePolicy,
  type HftOfiQuoteBucket,
  type HftOfiSide,
  type HftOfiTradeBucket,
} from '../../jev/hft-ofi-gate'
import {
  TRAILING_5S_TRADE_BUCKET_DURATION_MS,
  TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
  type TimedTrailing5sTradeBucket,
} from '../../jev/trade-anchored-entry'
import { quantityFromNumber, quantityScale } from '../../quantity'
import { isUtcSourceTimestamp, PositiveIntegerSchema } from '../../schemas'
import type { IntradayQuote, IntradayTrade } from '../intraday/model'
import { intradayInstantNanos, millisecondsAsNanos } from '../intraday/time'

export const HFT_OFI_DEFAULT_BUCKET_DURATION_MS = 5_000
export const HFT_OFI_DEFAULT_MAX_BUCKETS_PER_SYMBOL = 12
export const HFT_OFI_PRICE_MICROS_SCALE = 1_000_000
export const HFT_OFI_SIZE_ATOMS_SCALE = quantityScale

const NANOS_PER_MS = 1_000_000n
const NANOS_PER_UTC_DAY = 86_400_000_000_000n
const MAX_SAFE_PRICE_WHOLE = 9_000_000_000
const MAX_BUCKET_DURATION_MS = 60_000
const MAX_BUCKETS_PER_SYMBOL = 120
const MAX_SOURCE_PARTITION = 2_147_483_647
const UNSIGNED_INT_PATTERN = /^(?:0|[1-9][0-9]*)$/
// Exact pattern match to InstrumentSymbolSchema / SymbolSchema without per-tick Effect Schema AST overhead.
const SYMBOL_PATTERN = /^(?!(?:BTCUSD|ETHUSD|SOLUSD)$)(?:[A-Z][A-Z0-9.-]{0,15}|(?:BTC|ETH|SOL)\/USD)$/

const isSymbol = (value: unknown): value is string => typeof value === 'string' && SYMBOL_PATTERN.test(value)

export const HftOfiBucketConfigSchema = Schema.Struct({
  bucketDurationMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BUCKET_DURATION_MS)),
  maxBucketsPerSymbol: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BUCKETS_PER_SYMBOL)),
})
export type HftOfiBucketConfig = typeof HftOfiBucketConfigSchema.Type

export const defaultHftOfiBucketConfig: HftOfiBucketConfig = Object.freeze({
  bucketDurationMs: HFT_OFI_DEFAULT_BUCKET_DURATION_MS,
  maxBucketsPerSymbol: HFT_OFI_DEFAULT_MAX_BUCKETS_PER_SYMBOL,
})

const isValidBucketConfig = Schema.is(HftOfiBucketConfigSchema)

export interface HftOfiSourceCoordinate {
  readonly sourceTopic: string
  readonly sourcePartition: number
  readonly sourceOffset: string
}

interface HftOfiTick {
  readonly symbol: string
  readonly eventAtNanos: bigint
  readonly ingestedAtNanos?: bigint
  readonly availableAtMs: number
  readonly coordinate?: HftOfiSourceCoordinate
}

export interface HftOfiQuoteTick extends HftOfiTick {
  readonly bidPriceMicros: bigint
  readonly askPriceMicros: bigint
  readonly bidSizeAtoms: bigint
  readonly askSizeAtoms: bigint
}

export interface HftOfiTradeTick extends HftOfiTick {
  readonly priceMicros: bigint
  readonly sizeAtoms: bigint
}

interface FlowBucket {
  readonly bucketStartNanos: string
  readonly bucketStartAt: string
  readonly lastTickAvailableAtNanos: string
  readonly flowAvailableAtNanos: string
}

export interface InternalHftOfiQuoteBucket extends FlowBucket {
  readonly lastBidPriceMicros: string
  readonly lastAskPriceMicros: string
  readonly lastBidSizeAtoms: string
  readonly lastAskSizeAtoms: string
  readonly cksOfiAtoms: string
  readonly quoteCount: number
}

export interface InternalHftOfiTradeBucket extends FlowBucket {
  readonly volumeAtoms: string
  readonly uptickVolumeAtoms: string
  readonly downtickVolumeAtoms: string
  readonly highPriceMicros: string
  readonly lowPriceMicros: string
  readonly closePriceMicros: string
  readonly tradeCount: number
  readonly maxAvailableAtMs: number
  readonly maxTickAvailableAtNanos: string
}

export interface HftOfiSymbolQuoteState {
  readonly lastEventAtNanos: string
  readonly lastUtcDay: number
  readonly lastCoordinate?: HftOfiSourceCoordinate
  readonly lastBidPriceMicros: string
  readonly lastAskPriceMicros: string
  readonly lastBidSizeAtoms: string
  readonly lastAskSizeAtoms: string
  readonly buckets: readonly InternalHftOfiQuoteBucket[]
}

export interface HftOfiSymbolTradeState {
  readonly lastEventAtNanos: string
  readonly lastUtcDay: number
  readonly lastCoordinate?: HftOfiSourceCoordinate
  readonly lastPriceMicros: string
  readonly buckets: readonly InternalHftOfiTradeBucket[]
}

export interface HftOfiProjection {
  readonly bucketDurationMs: number
  readonly maxBucketsPerSymbol: number
  readonly quotes: ReadonlyMap<string, HftOfiSymbolQuoteState>
  readonly trades: ReadonlyMap<string, HftOfiSymbolTradeState>
}

export interface ReadHftOfiBucketsOptions {
  readonly bucketDurationMs?: number
  readonly observedAtMs?: number
}

export interface HftOfiSymbolBuckets {
  readonly quoteBuckets: readonly HftOfiQuoteBucket[]
  readonly tradeBuckets: readonly HftOfiTradeBucket[]
}

export interface HftOfiGateEvaluationInput {
  readonly symbol: string
  readonly side: HftOfiSide
  readonly evaluatedAt: string
  readonly observedAtMs?: number
  readonly bucketDurationMs?: number
}

/** Create an empty immutable O(1)-per-symbol 5s CKS OFI & signed trade ring-buffer projection. */
export const emptyHftOfiProjection = (config: HftOfiBucketConfig = defaultHftOfiBucketConfig): HftOfiProjection => {
  if (!isValidBucketConfig(config)) {
    throw new RangeError(
      `Invalid HftOfiBucketConfig: bucketDurationMs must be in [1, ${MAX_BUCKET_DURATION_MS}] and maxBucketsPerSymbol in [1, ${MAX_BUCKETS_PER_SYMBOL}]`,
    )
  }
  return {
    bucketDurationMs: config.bucketDurationMs,
    maxBucketsPerSymbol: config.maxBucketsPerSymbol,
    quotes: new Map(),
    trades: new Map(),
  }
}

export interface QuoteTopOfBook {
  readonly bidPriceMicros: bigint
  readonly askPriceMicros: bigint
  readonly bidSizeAtoms: bigint
  readonly askSizeAtoms: bigint
}

/**
 * Exact-BigInt Cont-Kukanov-Stoikov Order Flow Imbalance delta matching ClickHouse `signal.intraday_quotes_v1`
 * and `#17488` bit-for-bit. Returns `0n` for the first valid quote of a UTC day.
 */
export const computeCksOfiDeltaAtoms = (prev: QuoteTopOfBook | null, curr: QuoteTopOfBook): bigint => {
  if (prev === null) return 0n
  const bidTerm =
    curr.bidPriceMicros > prev.bidPriceMicros
      ? curr.bidSizeAtoms
      : curr.bidPriceMicros === prev.bidPriceMicros
        ? curr.bidSizeAtoms - prev.bidSizeAtoms
        : -prev.bidSizeAtoms
  const askTerm =
    curr.askPriceMicros > prev.askPriceMicros
      ? prev.askSizeAtoms
      : curr.askPriceMicros === prev.askPriceMicros
        ? prev.askSizeAtoms - curr.askSizeAtoms
        : -curr.askSizeAtoms
  return bidTerm + askTerm
}

/**
 * Exact-BigInt strict tick-rule signed trade volume matching ClickHouse `signal.intraday_trades_v1`.
 * Zero-tick trades (`priceMicros === prevPriceMicros`) contribute `0n` to both uptick and downtick volume.
 */
export const classifyTickSignedVolumeAtoms = (
  prevPriceMicros: bigint | null,
  priceMicros: bigint,
  sizeAtoms: bigint,
): { readonly uptickAtoms: bigint; readonly downtickAtoms: bigint } => {
  if (prevPriceMicros === null || priceMicros === prevPriceMicros) {
    return { uptickAtoms: 0n, downtickAtoms: 0n }
  }
  return priceMicros > prevPriceMicros
    ? { uptickAtoms: sizeAtoms, downtickAtoms: 0n }
    : { uptickAtoms: 0n, downtickAtoms: sizeAtoms }
}

/**
 * Convert a finite positive IEEE-754 price number to exact integer micros (1e6 scale).
 * Returns `null` if non-finite, non-positive, overflowing safe precision, or rounding to `<= 0`.
 */
export const priceNumberToExactMicros = (price: number): bigint | null => {
  if (!Number.isFinite(price) || price <= 0 || price > MAX_SAFE_PRICE_WHOLE) return null
  const scaled = price * HFT_OFI_PRICE_MICROS_SCALE
  const rounded = Math.round(scaled)
  if (!Number.isSafeInteger(rounded) || rounded <= 0) return null
  const tolerance = Math.max(1e-9, Number.EPSILON * Math.abs(scaled) * 4)
  if (Math.abs(scaled - rounded) > tolerance) return null
  return BigInt(rounded)
}

/**
 * Convert a finite non-negative IEEE-754 size number to exact integer atoms.
 * Defaults to Bayn's `quantityScale` (`1_000_000_000n`) so fractional crypto sizes stay exact.
 */
export const sizeNumberToExactAtoms = (size: number, sizeScale: bigint = HFT_OFI_SIZE_ATOMS_SCALE): bigint | null => {
  if (!Number.isFinite(size) || size < 0 || sizeScale <= 0n) return null
  if (size === 0) return 0n
  if (Number.isInteger(size) && Number.isSafeInteger(size)) {
    return BigInt(size) * sizeScale
  }
  if (sizeScale === quantityScale) {
    const parsed = quantityFromNumber(size)
    return Result.isSuccess(parsed) ? parsed.success : null
  }
  const scaleNumber = Number(sizeScale)
  if (!Number.isFinite(scaleNumber) || scaleNumber <= 0) return null
  const scaled = size * scaleNumber
  const rounded = Math.round(scaled)
  if (!Number.isSafeInteger(rounded) || rounded < 0) return null
  const tolerance = Math.max(1e-9, Number.EPSILON * Math.abs(scaled) * 4)
  if (Math.abs(scaled - rounded) > tolerance) return null
  return BigInt(rounded)
}

const isValidCoordinate = (coordinate: HftOfiSourceCoordinate | undefined): boolean => {
  if (coordinate === undefined) return true
  return (
    coordinate.sourceTopic.length > 0 &&
    Number.isSafeInteger(coordinate.sourcePartition) &&
    coordinate.sourcePartition >= 0 &&
    coordinate.sourcePartition <= MAX_SOURCE_PARTITION &&
    UNSIGNED_INT_PATTERN.test(coordinate.sourceOffset)
  )
}

const isCoordinateOutOfOrder = (
  prev: HftOfiSourceCoordinate | undefined,
  curr: HftOfiSourceCoordinate | undefined,
): boolean => {
  if (prev === undefined || curr === undefined) return true
  if (prev.sourceTopic !== curr.sourceTopic) return false
  if (curr.sourcePartition !== prev.sourcePartition) return curr.sourcePartition < prev.sourcePartition
  if (curr.sourceOffset === prev.sourceOffset) return true
  return BigInt(curr.sourceOffset) <= BigInt(prev.sourceOffset)
}

const isValidAvailableAtMs = (availableAtMs: number): boolean =>
  Number.isSafeInteger(availableAtMs) && availableAtMs >= 0

const formatBucketStartAt = (bucketStartNanos: bigint): string =>
  new Date(Number(bucketStartNanos / NANOS_PER_MS)).toISOString()

const flowClock = (tick: HftOfiTick, dependencyAtNanos: string | undefined) => {
  const delivered = millisecondsAsNanos(tick.availableAtMs)
  const available =
    tick.ingestedAtNanos !== undefined && tick.ingestedAtNanos > delivered ? tick.ingestedAtNanos : delivered
  const lastTickAvailableAtNanos = available.toString()
  return {
    lastTickAvailableAtNanos,
    flowAvailableAtNanos:
      dependencyAtNanos !== undefined && BigInt(dependencyAtNanos) > available
        ? dependencyAtNanos
        : lastTickAvailableAtNanos,
  }
}

const appendRingBucket = <B>(buckets: readonly B[], entry: B, maxBucketsPerSymbol: number): readonly B[] => {
  if (buckets.length === 0) return [entry]
  if (buckets.length < maxBucketsPerSymbol) return [...buckets, entry]
  const start = buckets.length - maxBucketsPerSymbol + 1
  const next = buckets.slice(start)
  next.push(entry)
  return next
}

const replaceTailBucket = <B>(buckets: readonly B[], tail: B): readonly B[] => {
  const next = buckets.slice()
  next[next.length - 1] = tail
  return next
}

const hasValidBucketOptions = (state: HftOfiProjection, options: ReadHftOfiBucketsOptions | undefined): boolean => {
  if (options === undefined) return true
  if (options.bucketDurationMs !== undefined && options.bucketDurationMs !== state.bucketDurationMs) return false
  if (options.observedAtMs !== undefined && !isValidAvailableAtMs(options.observedAtMs)) return false
  return true
}

const cutNanos = (evaluatedAtNanos: bigint, observedAtMs: number | undefined): bigint => {
  if (observedAtMs === undefined) return evaluatedAtNanos
  const observedAtNanos = millisecondsAsNanos(observedAtMs)
  return observedAtNanos < evaluatedAtNanos ? observedAtNanos : evaluatedAtNanos
}

/**
 * Incorporate one exact-BigInt top-of-book quote tick into the bounded per-symbol ring buffer.
 * Strictly fail-closed on crossed quotes, non-positive prices, negative sizes, zero combined depth,
 * invalid coordinates/timestamps, and out-of-order/duplicate ticks (returning `state` unchanged).
 */
export const incorporateHftOfiQuoteTick = (state: HftOfiProjection, tick: HftOfiQuoteTick): HftOfiProjection => {
  if (
    !isSymbol(tick.symbol) ||
    tick.eventAtNanos < 0n ||
    !isValidAvailableAtMs(tick.availableAtMs) ||
    tick.bidPriceMicros <= 0n ||
    tick.askPriceMicros <= 0n ||
    tick.askPriceMicros < tick.bidPriceMicros ||
    tick.bidSizeAtoms < 0n ||
    tick.askSizeAtoms < 0n ||
    tick.bidSizeAtoms + tick.askSizeAtoms <= 0n ||
    !isValidCoordinate(tick.coordinate)
  ) {
    return state
  }

  const prev = state.quotes.get(tick.symbol)
  if (prev !== undefined) {
    const prevEventAtNanos = BigInt(prev.lastEventAtNanos)
    if (
      tick.eventAtNanos < prevEventAtNanos ||
      (tick.eventAtNanos === prevEventAtNanos &&
        (isCoordinateOutOfOrder(prev.lastCoordinate, tick.coordinate) ||
          (tick.bidPriceMicros === BigInt(prev.lastBidPriceMicros) &&
            tick.askPriceMicros === BigInt(prev.lastAskPriceMicros) &&
            tick.bidSizeAtoms === BigInt(prev.lastBidSizeAtoms) &&
            tick.askSizeAtoms === BigInt(prev.lastAskSizeAtoms))))
    ) {
      return state
    }
  }

  const utcDay = Number(tick.eventAtNanos / NANOS_PER_UTC_DAY)
  const cksDelta =
    prev === undefined || prev.lastUtcDay !== utcDay
      ? 0n
      : computeCksOfiDeltaAtoms(
          {
            bidPriceMicros: BigInt(prev.lastBidPriceMicros),
            askPriceMicros: BigInt(prev.lastAskPriceMicros),
            bidSizeAtoms: BigInt(prev.lastBidSizeAtoms),
            askSizeAtoms: BigInt(prev.lastAskSizeAtoms),
          },
          tick,
        )

  const bucketDurationNanos = millisecondsAsNanos(state.bucketDurationMs)
  const bucketStartNanos = (tick.eventAtNanos / bucketDurationNanos) * bucketDurationNanos
  const bucketStartNanosText = bucketStartNanos.toString()
  const bidPriceMicrosText = tick.bidPriceMicros.toString()
  const askPriceMicrosText = tick.askPriceMicros.toString()
  const bidSizeAtomsText = tick.bidSizeAtoms.toString()
  const askSizeAtomsText = tick.askSizeAtoms.toString()
  const prevBuckets = prev?.buckets ?? []
  const tail = prevBuckets[prevBuckets.length - 1]

  let nextBuckets: readonly InternalHftOfiQuoteBucket[]
  if (tail !== undefined && tail.bucketStartNanos === bucketStartNanosText) {
    const updatedTail: InternalHftOfiQuoteBucket = {
      bucketStartNanos: tail.bucketStartNanos,
      bucketStartAt: tail.bucketStartAt,
      lastBidPriceMicros: bidPriceMicrosText,
      lastAskPriceMicros: askPriceMicrosText,
      lastBidSizeAtoms: bidSizeAtomsText,
      lastAskSizeAtoms: askSizeAtomsText,
      cksOfiAtoms: (BigInt(tail.cksOfiAtoms) + cksDelta).toString(),
      quoteCount: tail.quoteCount + 1,
      ...flowClock(tick, tail.flowAvailableAtNanos),
    }
    nextBuckets = replaceTailBucket(prevBuckets, updatedTail)
  } else {
    const opened: InternalHftOfiQuoteBucket = {
      bucketStartNanos: bucketStartNanosText,
      bucketStartAt: formatBucketStartAt(bucketStartNanos),
      lastBidPriceMicros: bidPriceMicrosText,
      lastAskPriceMicros: askPriceMicrosText,
      lastBidSizeAtoms: bidSizeAtomsText,
      lastAskSizeAtoms: askSizeAtomsText,
      cksOfiAtoms: cksDelta.toString(),
      quoteCount: 1,
      ...flowClock(tick, prev?.lastUtcDay === utcDay ? tail?.lastTickAvailableAtNanos : undefined),
    }
    nextBuckets = appendRingBucket(prevBuckets, opened, state.maxBucketsPerSymbol)
  }

  const nextSymbolState: HftOfiSymbolQuoteState = {
    lastEventAtNanos: tick.eventAtNanos.toString(),
    lastUtcDay: utcDay,
    ...(tick.coordinate === undefined ? {} : { lastCoordinate: tick.coordinate }),
    lastBidPriceMicros: bidPriceMicrosText,
    lastAskPriceMicros: askPriceMicrosText,
    lastBidSizeAtoms: bidSizeAtomsText,
    lastAskSizeAtoms: askSizeAtomsText,
    buckets: nextBuckets,
  }

  return {
    ...state,
    quotes: new Map(state.quotes).set(tick.symbol, nextSymbolState),
  }
}

/**
 * Incorporate one exact-BigInt trade print into the bounded per-symbol ring buffer.
 * Strictly fail-closed on non-positive prices/sizes, invalid coordinates/timestamps,
 * and out-of-order/duplicate ticks (returning `state` unchanged).
 */
export const incorporateHftOfiTradeTick = (state: HftOfiProjection, tick: HftOfiTradeTick): HftOfiProjection => {
  if (
    !isSymbol(tick.symbol) ||
    tick.eventAtNanos < 0n ||
    !isValidAvailableAtMs(tick.availableAtMs) ||
    tick.priceMicros <= 0n ||
    tick.sizeAtoms <= 0n ||
    !isValidCoordinate(tick.coordinate)
  ) {
    return state
  }

  const prev = state.trades.get(tick.symbol)
  if (prev !== undefined) {
    const prevEventAtNanos = BigInt(prev.lastEventAtNanos)
    if (
      tick.eventAtNanos < prevEventAtNanos ||
      (tick.eventAtNanos === prevEventAtNanos && isCoordinateOutOfOrder(prev.lastCoordinate, tick.coordinate))
    ) {
      return state
    }
  }

  const utcDay = Number(tick.eventAtNanos / NANOS_PER_UTC_DAY)
  const { uptickAtoms, downtickAtoms } = classifyTickSignedVolumeAtoms(
    prev === undefined || prev.lastUtcDay !== utcDay ? null : BigInt(prev.lastPriceMicros),
    tick.priceMicros,
    tick.sizeAtoms,
  )

  const bucketDurationNanos = millisecondsAsNanos(state.bucketDurationMs)
  const bucketStartNanos = (tick.eventAtNanos / bucketDurationNanos) * bucketDurationNanos
  const bucketStartNanosText = bucketStartNanos.toString()
  const deliveredAtNanos = millisecondsAsNanos(tick.availableAtMs)
  const tickAvailableAtNanos =
    tick.ingestedAtNanos !== undefined && tick.ingestedAtNanos > deliveredAtNanos
      ? tick.ingestedAtNanos
      : deliveredAtNanos
  const prevBuckets = prev?.buckets ?? []
  const tail = prevBuckets[prevBuckets.length - 1]

  let nextBuckets: readonly InternalHftOfiTradeBucket[]
  if (tail !== undefined && tail.bucketStartNanos === bucketStartNanosText) {
    const prevHigh = BigInt(tail.highPriceMicros)
    const prevLow = BigInt(tail.lowPriceMicros)
    const prevMaxTickAvailableAtNanos = BigInt(tail.maxTickAvailableAtNanos)
    const updatedTail: InternalHftOfiTradeBucket = {
      bucketStartNanos: tail.bucketStartNanos,
      bucketStartAt: tail.bucketStartAt,
      volumeAtoms: (BigInt(tail.volumeAtoms) + tick.sizeAtoms).toString(),
      uptickVolumeAtoms: (BigInt(tail.uptickVolumeAtoms) + uptickAtoms).toString(),
      downtickVolumeAtoms: (BigInt(tail.downtickVolumeAtoms) + downtickAtoms).toString(),
      highPriceMicros: (tick.priceMicros > prevHigh ? tick.priceMicros : prevHigh).toString(),
      lowPriceMicros: (tick.priceMicros < prevLow ? tick.priceMicros : prevLow).toString(),
      closePriceMicros: tick.priceMicros.toString(),
      tradeCount: tail.tradeCount + 1,
      maxAvailableAtMs: Math.max(tail.maxAvailableAtMs, tick.availableAtMs),
      maxTickAvailableAtNanos: (tickAvailableAtNanos > prevMaxTickAvailableAtNanos
        ? tickAvailableAtNanos
        : prevMaxTickAvailableAtNanos
      ).toString(),
      ...flowClock(tick, tail.flowAvailableAtNanos),
    }
    nextBuckets = replaceTailBucket(prevBuckets, updatedTail)
  } else {
    const priceText = tick.priceMicros.toString()
    const opened: InternalHftOfiTradeBucket = {
      bucketStartNanos: bucketStartNanosText,
      bucketStartAt: formatBucketStartAt(bucketStartNanos),
      volumeAtoms: tick.sizeAtoms.toString(),
      uptickVolumeAtoms: uptickAtoms.toString(),
      downtickVolumeAtoms: downtickAtoms.toString(),
      highPriceMicros: priceText,
      lowPriceMicros: priceText,
      closePriceMicros: priceText,
      tradeCount: 1,
      maxAvailableAtMs: tick.availableAtMs,
      maxTickAvailableAtNanos: tickAvailableAtNanos.toString(),
      ...flowClock(tick, prev?.lastUtcDay === utcDay ? tail?.lastTickAvailableAtNanos : undefined),
    }
    nextBuckets = appendRingBucket(prevBuckets, opened, state.maxBucketsPerSymbol)
  }

  const nextSymbolState: HftOfiSymbolTradeState = {
    lastEventAtNanos: tick.eventAtNanos.toString(),
    lastUtcDay: utcDay,
    ...(tick.coordinate === undefined ? {} : { lastCoordinate: tick.coordinate }),
    lastPriceMicros: tick.priceMicros.toString(),
    buckets: nextBuckets,
  }

  return {
    ...state,
    trades: new Map(state.trades).set(tick.symbol, nextSymbolState),
  }
}

/** Adapt a normalized streaming `IntradayQuote` into the exact-BigInt HFT OFI ring buffer. */
export const incorporateStreamingQuote = (
  state: HftOfiProjection,
  quote: IntradayQuote,
  availableAtMs: number,
  sizeScale: bigint = HFT_OFI_SIZE_ATOMS_SCALE,
): HftOfiProjection => {
  if (!isUtcSourceTimestamp(quote.eventAt) || !isUtcSourceTimestamp(quote.ingestedAt)) return state
  const bidPriceMicros = priceNumberToExactMicros(quote.bidPrice)
  const askPriceMicros = priceNumberToExactMicros(quote.askPrice)
  const bidSizeAtoms = sizeNumberToExactAtoms(quote.bidSize, sizeScale)
  const askSizeAtoms = sizeNumberToExactAtoms(quote.askSize, sizeScale)
  if (bidPriceMicros === null || askPriceMicros === null || bidSizeAtoms === null || askSizeAtoms === null) {
    return state
  }
  return incorporateHftOfiQuoteTick(state, {
    symbol: quote.symbol,
    eventAtNanos: intradayInstantNanos(quote.eventAt),
    ingestedAtNanos: intradayInstantNanos(quote.ingestedAt),
    availableAtMs,
    bidPriceMicros,
    askPriceMicros,
    bidSizeAtoms,
    askSizeAtoms,
    coordinate: {
      sourceTopic: quote.sourceTopic,
      sourcePartition: quote.sourcePartition,
      sourceOffset: quote.sourceOffset,
    },
  })
}

/** Adapt a normalized streaming `IntradayTrade` into the exact-BigInt signed trade ring buffer. */
export const incorporateStreamingTrade = (
  state: HftOfiProjection,
  trade: IntradayTrade,
  availableAtMs: number,
  sizeScale: bigint = HFT_OFI_SIZE_ATOMS_SCALE,
): HftOfiProjection => {
  if (!isUtcSourceTimestamp(trade.eventAt) || !isUtcSourceTimestamp(trade.ingestedAt)) return state
  const priceMicros = priceNumberToExactMicros(trade.price)
  const sizeAtoms = sizeNumberToExactAtoms(trade.size, sizeScale)
  if (priceMicros === null || sizeAtoms === null) return state
  return incorporateHftOfiTradeTick(state, {
    symbol: trade.symbol,
    eventAtNanos: intradayInstantNanos(trade.eventAt),
    ingestedAtNanos: intradayInstantNanos(trade.ingestedAt),
    availableAtMs,
    priceMicros,
    sizeAtoms,
    coordinate: {
      sourceTopic: trade.sourceTopic,
      sourcePartition: trade.sourcePartition,
      sourceOffset: trade.sourceOffset,
    },
  })
}

interface MutableHftOfiSymbolQuoteState {
  lastEventAtNanos: string
  lastUtcDay: number
  lastCoordinate?: HftOfiSourceCoordinate
  lastBidPriceMicros: string
  lastAskPriceMicros: string
  lastBidSizeAtoms: string
  lastAskSizeAtoms: string
  buckets: InternalHftOfiQuoteBucket[]
}

interface MutableHftOfiSymbolTradeState {
  lastEventAtNanos: string
  lastUtcDay: number
  lastCoordinate?: HftOfiSourceCoordinate
  lastPriceMicros: string
  buckets: InternalHftOfiTradeBucket[]
}

/**
 * Single-owner mutable HFT OFI projection used exclusively inside live Kafka ingestion.
 * Supports O(1) in-place updates with true Copy-on-Write isolation for `snapshot()`
 * and detached cloning for `readCompact()`.
 */
export class MutableHftOfiProjection {
  readonly bucketDurationMs: number
  readonly maxBucketsPerSymbol: number
  private readonly bucketDurationNanos: bigint
  private quotes = new Map<string, MutableHftOfiSymbolQuoteState>()
  private trades = new Map<string, MutableHftOfiSymbolTradeState>()
  private quotesShared = false
  private tradesShared = false
  private readonly ownedQuoteSymbols = new Set<string>()
  private readonly ownedTradeSymbols = new Set<string>()
  private snapshotCache: HftOfiProjection | undefined

  constructor(config: HftOfiBucketConfig = defaultHftOfiBucketConfig) {
    if (!isValidBucketConfig(config)) {
      throw new RangeError(
        `Invalid HftOfiBucketConfig: bucketDurationMs must be in [1, ${MAX_BUCKET_DURATION_MS}] and maxBucketsPerSymbol in [1, ${MAX_BUCKETS_PER_SYMBOL}]`,
      )
    }
    this.bucketDurationMs = config.bucketDurationMs
    this.maxBucketsPerSymbol = config.maxBucketsPerSymbol
    this.bucketDurationNanos = millisecondsAsNanos(config.bucketDurationMs)
  }

  incorporateQuoteTick(tick: HftOfiQuoteTick): void {
    if (
      !isSymbol(tick.symbol) ||
      tick.eventAtNanos < 0n ||
      !isValidAvailableAtMs(tick.availableAtMs) ||
      tick.bidPriceMicros <= 0n ||
      tick.askPriceMicros <= 0n ||
      tick.askPriceMicros < tick.bidPriceMicros ||
      tick.bidSizeAtoms < 0n ||
      tick.askSizeAtoms < 0n ||
      tick.bidSizeAtoms + tick.askSizeAtoms <= 0n ||
      !isValidCoordinate(tick.coordinate)
    ) {
      return
    }

    const prev = this.quotes.get(tick.symbol)
    if (prev !== undefined) {
      const prevEventAtNanos = BigInt(prev.lastEventAtNanos)
      if (
        tick.eventAtNanos < prevEventAtNanos ||
        (tick.eventAtNanos === prevEventAtNanos &&
          (isCoordinateOutOfOrder(prev.lastCoordinate, tick.coordinate) ||
            (tick.bidPriceMicros === BigInt(prev.lastBidPriceMicros) &&
              tick.askPriceMicros === BigInt(prev.lastAskPriceMicros) &&
              tick.bidSizeAtoms === BigInt(prev.lastBidSizeAtoms) &&
              tick.askSizeAtoms === BigInt(prev.lastAskSizeAtoms))))
      ) {
        return
      }
    }

    const utcDay = Number(tick.eventAtNanos / NANOS_PER_UTC_DAY)
    const cksDelta =
      prev === undefined || prev.lastUtcDay !== utcDay
        ? 0n
        : computeCksOfiDeltaAtoms(
            {
              bidPriceMicros: BigInt(prev.lastBidPriceMicros),
              askPriceMicros: BigInt(prev.lastAskPriceMicros),
              bidSizeAtoms: BigInt(prev.lastBidSizeAtoms),
              askSizeAtoms: BigInt(prev.lastAskSizeAtoms),
            },
            tick,
          )

    const bucketStartNanos = (tick.eventAtNanos / this.bucketDurationNanos) * this.bucketDurationNanos
    const bucketStartNanosText = bucketStartNanos.toString()
    const bidPriceMicrosText = tick.bidPriceMicros.toString()
    const askPriceMicrosText = tick.askPriceMicros.toString()
    const bidSizeAtomsText = tick.bidSizeAtoms.toString()
    const askSizeAtomsText = tick.askSizeAtoms.toString()
    const prevBuckets = prev?.buckets
    const tail = prevBuckets === undefined || prevBuckets.length === 0 ? undefined : prevBuckets[prevBuckets.length - 1]
    const sameBucket = tail !== undefined && tail.bucketStartNanos === bucketStartNanosText
    const nextBucket: InternalHftOfiQuoteBucket = sameBucket
      ? {
          bucketStartNanos: tail.bucketStartNanos,
          bucketStartAt: tail.bucketStartAt,
          lastBidPriceMicros: bidPriceMicrosText,
          lastAskPriceMicros: askPriceMicrosText,
          lastBidSizeAtoms: bidSizeAtomsText,
          lastAskSizeAtoms: askSizeAtomsText,
          cksOfiAtoms: (BigInt(tail.cksOfiAtoms) + cksDelta).toString(),
          quoteCount: tail.quoteCount + 1,
          ...flowClock(tick, tail.flowAvailableAtNanos),
        }
      : {
          bucketStartNanos: bucketStartNanosText,
          bucketStartAt: formatBucketStartAt(bucketStartNanos),
          lastBidPriceMicros: bidPriceMicrosText,
          lastAskPriceMicros: askPriceMicrosText,
          lastBidSizeAtoms: bidSizeAtomsText,
          lastAskSizeAtoms: askSizeAtomsText,
          cksOfiAtoms: cksDelta.toString(),
          quoteCount: 1,
          ...flowClock(tick, prev?.lastUtcDay === utcDay ? tail?.lastTickAvailableAtNanos : undefined),
        }

    this.snapshotCache = undefined
    if (this.quotesShared) {
      this.quotes = new Map(this.quotes)
      this.quotesShared = false
    }
    const eventAtNanosText = tick.eventAtNanos.toString()
    if (prev !== undefined && this.ownedQuoteSymbols.has(tick.symbol)) {
      prev.lastEventAtNanos = eventAtNanosText
      prev.lastUtcDay = utcDay
      if (tick.coordinate !== undefined) prev.lastCoordinate = tick.coordinate
      else if ('lastCoordinate' in prev) delete prev.lastCoordinate
      prev.lastBidPriceMicros = bidPriceMicrosText
      prev.lastAskPriceMicros = askPriceMicrosText
      prev.lastBidSizeAtoms = bidSizeAtomsText
      prev.lastAskSizeAtoms = askSizeAtomsText
      if (sameBucket) {
        prev.buckets[prev.buckets.length - 1] = nextBucket
      } else {
        if (prev.buckets.length >= this.maxBucketsPerSymbol) prev.buckets.shift()
        prev.buckets.push(nextBucket)
      }
      return
    }
    let nextBuckets: InternalHftOfiQuoteBucket[]
    if (prevBuckets === undefined || prevBuckets.length === 0) {
      nextBuckets = [nextBucket]
    } else if (sameBucket) {
      nextBuckets = prevBuckets.slice()
      nextBuckets[nextBuckets.length - 1] = nextBucket
    } else if (prevBuckets.length < this.maxBucketsPerSymbol) {
      nextBuckets = prevBuckets.slice()
      nextBuckets.push(nextBucket)
    } else {
      nextBuckets = prevBuckets.slice(prevBuckets.length - this.maxBucketsPerSymbol + 1)
      nextBuckets.push(nextBucket)
    }
    const nextSymbolState: MutableHftOfiSymbolQuoteState = {
      lastEventAtNanos: eventAtNanosText,
      lastUtcDay: utcDay,
      ...(tick.coordinate === undefined ? {} : { lastCoordinate: tick.coordinate }),
      lastBidPriceMicros: bidPriceMicrosText,
      lastAskPriceMicros: askPriceMicrosText,
      lastBidSizeAtoms: bidSizeAtomsText,
      lastAskSizeAtoms: askSizeAtomsText,
      buckets: nextBuckets,
    }
    this.quotes.set(tick.symbol, nextSymbolState)
    this.ownedQuoteSymbols.add(tick.symbol)
  }

  incorporateTradeTick(tick: HftOfiTradeTick): void {
    if (
      !isSymbol(tick.symbol) ||
      tick.eventAtNanos < 0n ||
      !isValidAvailableAtMs(tick.availableAtMs) ||
      tick.priceMicros <= 0n ||
      tick.sizeAtoms <= 0n ||
      !isValidCoordinate(tick.coordinate)
    ) {
      return
    }

    const prev = this.trades.get(tick.symbol)
    if (prev !== undefined) {
      const prevEventAtNanos = BigInt(prev.lastEventAtNanos)
      if (
        tick.eventAtNanos < prevEventAtNanos ||
        (tick.eventAtNanos === prevEventAtNanos && isCoordinateOutOfOrder(prev.lastCoordinate, tick.coordinate))
      ) {
        return
      }
    }

    const utcDay = Number(tick.eventAtNanos / NANOS_PER_UTC_DAY)
    const { uptickAtoms, downtickAtoms } = classifyTickSignedVolumeAtoms(
      prev === undefined || prev.lastUtcDay !== utcDay ? null : BigInt(prev.lastPriceMicros),
      tick.priceMicros,
      tick.sizeAtoms,
    )

    const bucketStartNanos = (tick.eventAtNanos / this.bucketDurationNanos) * this.bucketDurationNanos
    const bucketStartNanosText = bucketStartNanos.toString()
    const deliveredAtNanos = millisecondsAsNanos(tick.availableAtMs)
    const tickAvailableAtNanos =
      tick.ingestedAtNanos !== undefined && tick.ingestedAtNanos > deliveredAtNanos
        ? tick.ingestedAtNanos
        : deliveredAtNanos
    const prevBuckets = prev?.buckets
    const tail = prevBuckets === undefined || prevBuckets.length === 0 ? undefined : prevBuckets[prevBuckets.length - 1]
    const sameBucket = tail !== undefined && tail.bucketStartNanos === bucketStartNanosText
    const priceText = tick.priceMicros.toString()
    const nextBucket: InternalHftOfiTradeBucket = sameBucket
      ? (() => {
          const prevHigh = BigInt(tail.highPriceMicros)
          const prevLow = BigInt(tail.lowPriceMicros)
          const prevMaxTickAvailableAtNanos = BigInt(tail.maxTickAvailableAtNanos)
          return {
            bucketStartNanos: tail.bucketStartNanos,
            bucketStartAt: tail.bucketStartAt,
            volumeAtoms: (BigInt(tail.volumeAtoms) + tick.sizeAtoms).toString(),
            uptickVolumeAtoms: (BigInt(tail.uptickVolumeAtoms) + uptickAtoms).toString(),
            downtickVolumeAtoms: (BigInt(tail.downtickVolumeAtoms) + downtickAtoms).toString(),
            highPriceMicros: (tick.priceMicros > prevHigh ? tick.priceMicros : prevHigh).toString(),
            lowPriceMicros: (tick.priceMicros < prevLow ? tick.priceMicros : prevLow).toString(),
            closePriceMicros: priceText,
            tradeCount: tail.tradeCount + 1,
            maxAvailableAtMs: Math.max(tail.maxAvailableAtMs, tick.availableAtMs),
            maxTickAvailableAtNanos: (tickAvailableAtNanos > prevMaxTickAvailableAtNanos
              ? tickAvailableAtNanos
              : prevMaxTickAvailableAtNanos
            ).toString(),
            ...flowClock(tick, tail.flowAvailableAtNanos),
          }
        })()
      : {
          bucketStartNanos: bucketStartNanosText,
          bucketStartAt: formatBucketStartAt(bucketStartNanos),
          volumeAtoms: tick.sizeAtoms.toString(),
          uptickVolumeAtoms: uptickAtoms.toString(),
          downtickVolumeAtoms: downtickAtoms.toString(),
          highPriceMicros: priceText,
          lowPriceMicros: priceText,
          closePriceMicros: priceText,
          tradeCount: 1,
          maxAvailableAtMs: tick.availableAtMs,
          maxTickAvailableAtNanos: tickAvailableAtNanos.toString(),
          ...flowClock(tick, prev?.lastUtcDay === utcDay ? tail?.lastTickAvailableAtNanos : undefined),
        }

    this.snapshotCache = undefined
    if (this.tradesShared) {
      this.trades = new Map(this.trades)
      this.tradesShared = false
    }
    const eventAtNanosText = tick.eventAtNanos.toString()
    if (prev !== undefined && this.ownedTradeSymbols.has(tick.symbol)) {
      prev.lastEventAtNanos = eventAtNanosText
      prev.lastUtcDay = utcDay
      if (tick.coordinate !== undefined) prev.lastCoordinate = tick.coordinate
      else if ('lastCoordinate' in prev) delete prev.lastCoordinate
      prev.lastPriceMicros = priceText
      if (sameBucket) {
        prev.buckets[prev.buckets.length - 1] = nextBucket
      } else {
        if (prev.buckets.length >= this.maxBucketsPerSymbol) prev.buckets.shift()
        prev.buckets.push(nextBucket)
      }
      return
    }
    let nextBuckets: InternalHftOfiTradeBucket[]
    if (prevBuckets === undefined || prevBuckets.length === 0) {
      nextBuckets = [nextBucket]
    } else if (sameBucket) {
      nextBuckets = prevBuckets.slice()
      nextBuckets[nextBuckets.length - 1] = nextBucket
    } else if (prevBuckets.length < this.maxBucketsPerSymbol) {
      nextBuckets = prevBuckets.slice()
      nextBuckets.push(nextBucket)
    } else {
      nextBuckets = prevBuckets.slice(prevBuckets.length - this.maxBucketsPerSymbol + 1)
      nextBuckets.push(nextBucket)
    }
    const nextSymbolState: MutableHftOfiSymbolTradeState = {
      lastEventAtNanos: eventAtNanosText,
      lastUtcDay: utcDay,
      ...(tick.coordinate === undefined ? {} : { lastCoordinate: tick.coordinate }),
      lastPriceMicros: priceText,
      buckets: nextBuckets,
    }
    this.trades.set(tick.symbol, nextSymbolState)
    this.ownedTradeSymbols.add(tick.symbol)
  }

  incorporateStreamingQuote(
    quote: IntradayQuote,
    availableAtMs: number,
    validatedTimestamps = false,
    precomputedIngestedAtNanos?: bigint,
    sizeScale: bigint = HFT_OFI_SIZE_ATOMS_SCALE,
  ): void {
    if (!validatedTimestamps && (!isUtcSourceTimestamp(quote.eventAt) || !isUtcSourceTimestamp(quote.ingestedAt)))
      return
    const bidPriceMicros = priceNumberToExactMicros(quote.bidPrice)
    const askPriceMicros = priceNumberToExactMicros(quote.askPrice)
    const bidSizeAtoms = sizeNumberToExactAtoms(quote.bidSize, sizeScale)
    const askSizeAtoms = sizeNumberToExactAtoms(quote.askSize, sizeScale)
    if (bidPriceMicros === null || askPriceMicros === null || bidSizeAtoms === null || askSizeAtoms === null) {
      return
    }
    this.incorporateQuoteTick({
      symbol: quote.symbol,
      eventAtNanos: intradayInstantNanos(quote.eventAt),
      ingestedAtNanos: precomputedIngestedAtNanos ?? intradayInstantNanos(quote.ingestedAt),
      availableAtMs,
      bidPriceMicros,
      askPriceMicros,
      bidSizeAtoms,
      askSizeAtoms,
      coordinate: {
        sourceTopic: quote.sourceTopic,
        sourcePartition: quote.sourcePartition,
        sourceOffset: quote.sourceOffset,
      },
    })
  }

  incorporateStreamingTrade(
    trade: IntradayTrade,
    availableAtMs: number,
    validatedTimestamps = false,
    precomputedIngestedAtNanos?: bigint,
    sizeScale: bigint = HFT_OFI_SIZE_ATOMS_SCALE,
  ): void {
    if (!validatedTimestamps && (!isUtcSourceTimestamp(trade.eventAt) || !isUtcSourceTimestamp(trade.ingestedAt)))
      return
    const priceMicros = priceNumberToExactMicros(trade.price)
    const sizeAtoms = sizeNumberToExactAtoms(trade.size, sizeScale)
    if (priceMicros === null || sizeAtoms === null) return
    this.incorporateTradeTick({
      symbol: trade.symbol,
      eventAtNanos: intradayInstantNanos(trade.eventAt),
      ingestedAtNanos: precomputedIngestedAtNanos ?? intradayInstantNanos(trade.ingestedAt),
      availableAtMs,
      priceMicros,
      sizeAtoms,
      coordinate: {
        sourceTopic: trade.sourceTopic,
        sourcePartition: trade.sourcePartition,
        sourceOffset: trade.sourceOffset,
      },
    })
  }

  /** Transient synchronous read view that does not mark internal maps as CoW-shared. */
  readView(): HftOfiProjection {
    return {
      bucketDurationMs: this.bucketDurationMs,
      maxBucketsPerSymbol: this.maxBucketsPerSymbol,
      quotes: this.quotes,
      trades: this.trades,
    }
  }

  /** CoW-isolated immutable snapshot for `readCut`. */
  snapshot(): HftOfiProjection {
    if (this.snapshotCache !== undefined) return this.snapshotCache
    this.quotesShared = true
    this.tradesShared = true
    this.ownedQuoteSymbols.clear()
    this.ownedTradeSymbols.clear()
    this.snapshotCache = {
      bucketDurationMs: this.bucketDurationMs,
      maxBucketsPerSymbol: this.maxBucketsPerSymbol,
      quotes: this.quotes,
      trades: this.trades,
    }
    return this.snapshotCache
  }

  /** Detached copy for `readCompact` without disturbing single-owner live write ownership. */
  cloneIsolated(): HftOfiProjection {
    const quotes = new Map<string, HftOfiSymbolQuoteState>()
    for (const [symbol, state] of this.quotes) {
      quotes.set(symbol, {
        ...state,
        buckets: state.buckets.slice(),
      })
    }
    const trades = new Map<string, HftOfiSymbolTradeState>()
    for (const [symbol, state] of this.trades) {
      trades.set(symbol, {
        ...state,
        buckets: state.buckets.slice(),
      })
    }
    return {
      bucketDurationMs: this.bucketDurationMs,
      maxBucketsPerSymbol: this.maxBucketsPerSymbol,
      quotes,
      trades,
    }
  }
}

/**
 * Select strictly completed quote buckets (`bucketStartAt + bucketDurationMs <= evaluatedAt`)
 * in ascending timestamp order, ready for `#17488` `evaluateHftOfiGate()`.
 */
export const selectCompletedHftOfiQuoteBuckets = (
  state: HftOfiProjection,
  symbol: string,
  evaluatedAt: string,
  options?: ReadHftOfiBucketsOptions,
): readonly HftOfiQuoteBucket[] => {
  if (!isSymbol(symbol) || !isUtcSourceTimestamp(evaluatedAt) || !hasValidBucketOptions(state, options)) {
    return []
  }
  const symbolState = state.quotes.get(symbol)
  if (symbolState === undefined || symbolState.buckets.length === 0) return []
  const cutoff = cutNanos(intradayInstantNanos(evaluatedAt), options?.observedAtMs)
  const bucketDurationNanos = millisecondsAsNanos(state.bucketDurationMs)
  const out: HftOfiQuoteBucket[] = []
  for (const bucket of symbolState.buckets) {
    if (BigInt(bucket.bucketStartNanos) + bucketDurationNanos > cutoff) break
    if (BigInt(bucket.flowAvailableAtNanos) > cutoff) continue
    out.push({
      symbol,
      bucketStartAt: bucket.bucketStartAt,
      lastBidPriceMicros: bucket.lastBidPriceMicros,
      lastAskPriceMicros: bucket.lastAskPriceMicros,
      lastBidSizeAtoms: bucket.lastBidSizeAtoms,
      lastAskSizeAtoms: bucket.lastAskSizeAtoms,
      cksOfiAtoms: bucket.cksOfiAtoms,
    })
  }
  return out
}

/**
 * Select strictly completed trade buckets (`bucketStartAt + bucketDurationMs <= evaluatedAt`)
 * in ascending timestamp order, ready for `#17488` `evaluateHftOfiGate()`.
 */
export const selectCompletedHftOfiTradeBuckets = (
  state: HftOfiProjection,
  symbol: string,
  evaluatedAt: string,
  options?: ReadHftOfiBucketsOptions,
): readonly HftOfiTradeBucket[] => {
  if (!isSymbol(symbol) || !isUtcSourceTimestamp(evaluatedAt) || !hasValidBucketOptions(state, options)) {
    return []
  }
  const symbolState = state.trades.get(symbol)
  if (symbolState === undefined || symbolState.buckets.length === 0) return []
  const cutoff = cutNanos(intradayInstantNanos(evaluatedAt), options?.observedAtMs)
  const bucketDurationNanos = millisecondsAsNanos(state.bucketDurationMs)
  const out: HftOfiTradeBucket[] = []
  for (const bucket of symbolState.buckets) {
    if (BigInt(bucket.bucketStartNanos) + bucketDurationNanos > cutoff) break
    if (BigInt(bucket.flowAvailableAtNanos) > cutoff) continue
    out.push({
      symbol,
      bucketStartAt: bucket.bucketStartAt,
      volumeAtoms: bucket.volumeAtoms,
      uptickVolumeAtoms: bucket.uptickVolumeAtoms,
      downtickVolumeAtoms: bucket.downtickVolumeAtoms,
    })
  }
  return out
}

/**
 * Select the most recent strictly completed 5s trade OHLC range bucket prior to `evaluatedAt`
 * (and no older than `maximumAgeMs`, default 30s) retained before streaming latest-trade compaction.
 */
export const selectTrailingCompleted5sTradeRange = (
  state: HftOfiProjection,
  symbol: string,
  evaluatedAt: string,
  options?: ReadHftOfiBucketsOptions & { readonly maximumAgeMs?: number },
): TimedTrailing5sTradeBucket | undefined => {
  if (
    !isSymbol(symbol) ||
    !isUtcSourceTimestamp(evaluatedAt) ||
    state.bucketDurationMs !== TRAILING_5S_TRADE_BUCKET_DURATION_MS ||
    !hasValidBucketOptions(state, options) ||
    (options?.maximumAgeMs !== undefined && !isValidAvailableAtMs(options.maximumAgeMs))
  ) {
    return undefined
  }
  const symbolState = state.trades.get(symbol)
  if (symbolState === undefined || symbolState.buckets.length === 0) return undefined
  const evaluatedAtNanos = intradayInstantNanos(evaluatedAt)
  const bucketDurationNanos = millisecondsAsNanos(state.bucketDurationMs)
  const maximumAgeNanos = millisecondsAsNanos(options?.maximumAgeMs ?? TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS)
  const cutoff = cutNanos(evaluatedAtNanos, options?.observedAtMs)
  for (let index = symbolState.buckets.length - 1; index >= 0; index -= 1) {
    const bucket = symbolState.buckets[index]!
    const bucketEndNanos = BigInt(bucket.bucketStartNanos) + bucketDurationNanos
    if (bucketEndNanos > cutoff) continue
    if (evaluatedAtNanos - bucketEndNanos > maximumAgeNanos) break
    if (BigInt(bucket.maxTickAvailableAtNanos) > cutoff) continue
    if (bucket.tradeCount < 1) continue
    return {
      bucketStartAt: bucket.bucketStartAt,
      bucketEndAt: formatBucketStartAt(bucketEndNanos),
      highPriceMicros: bucket.highPriceMicros,
      lowPriceMicros: bucket.lowPriceMicros,
      closePriceMicros: bucket.closePriceMicros,
      tradeCount: bucket.tradeCount,
    }
  }
  return undefined
}

/** Read strictly completed quote and trade buckets for a symbol at `evaluatedAt`. */
export const readHftOfiSymbolBuckets = (
  state: HftOfiProjection,
  symbol: string,
  evaluatedAt: string,
  options?: ReadHftOfiBucketsOptions,
): HftOfiSymbolBuckets => ({
  quoteBuckets: selectCompletedHftOfiQuoteBuckets(state, symbol, evaluatedAt, options),
  tradeBuckets: selectCompletedHftOfiTradeBuckets(state, symbol, evaluatedAt, options),
})

/** Build a `#17488` `HftOfiGateCandidate` directly from the streaming ring buffer. */
export const buildHftOfiGateCandidate = (
  state: HftOfiProjection,
  input: HftOfiGateEvaluationInput,
): HftOfiGateCandidate => {
  const options: ReadHftOfiBucketsOptions = {
    ...(input.observedAtMs === undefined ? {} : { observedAtMs: input.observedAtMs }),
    ...(input.bucketDurationMs === undefined ? {} : { bucketDurationMs: input.bucketDurationMs }),
  }
  const { quoteBuckets, tradeBuckets } = readHftOfiSymbolBuckets(state, input.symbol, input.evaluatedAt, options)
  return {
    symbol: input.symbol,
    side: input.side,
    evaluatedAt: input.evaluatedAt,
    quoteBuckets,
    tradeBuckets,
  }
}

/** Evaluate `#17488` `evaluateHftOfiGate()` directly against retained strictly completed buckets. */
export const evaluateHftOfiGateFromBuckets = (
  state: HftOfiProjection,
  input: Omit<HftOfiGateEvaluationInput, 'bucketDurationMs'>,
  policy: HftOfiGatePolicy = defaultHftOfiGatePolicy,
): HftOfiGateDecision =>
  evaluateHftOfiGate(
    buildHftOfiGateCandidate(state, {
      ...input,
      bucketDurationMs: policy.bucketDurationMs,
    }),
    policy,
  )
