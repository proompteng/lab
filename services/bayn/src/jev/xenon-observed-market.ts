import { Result, Schema } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import {
  intradayEquityClockSession,
  intradayInstantNanos,
  isCanonicalIntradaySecond,
} from '../market-data/intraday/time'
import { TechnicalReadiness } from '../market-data/features/feature-core'
import {
  decodeTechnicalMarketFeature,
  TechnicalFeatureDefinition,
  technicalFeatureInputCount,
  technicalFeatureMatchesBars,
  TechnicalMarketValuesSchema,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import { signalPriceMicros } from './signal-window'
import { isUtcSourceTimestamp } from '../schemas'

export const RANGE_LOCATION_LITERALS = [
  'AT_LOW',
  'LOWER_THIRD',
  'MIDDLE',
  'UPPER_THIRD',
  'AT_HIGH',
  'FLAT_RANGE',
] as const
export const VOLUME_RATIO_LITERALS = ['ZERO_VOLUME', 'DRY', 'LIGHT', 'NORMAL', 'ELEVATED', 'SURGE'] as const

const PRICE_COMPARISON_LITERALS = [
  'FAR_BELOW',
  'BELOW',
  'SLIGHTLY_BELOW',
  'AT',
  'SLIGHTLY_ABOVE',
  'ABOVE',
  'FAR_ABOVE',
] as const
const RETURN_BUCKET_LITERALS = ['FAR_DOWN', 'DOWN', 'SLIGHTLY_DOWN', 'FLAT', 'SLIGHTLY_UP', 'UP', 'FAR_UP'] as const
const SIGNED_LEVEL_LITERALS = [
  'STRONGLY_NEGATIVE',
  'NEGATIVE',
  'SLIGHTLY_NEGATIVE',
  'FLAT',
  'SLIGHTLY_POSITIVE',
  'POSITIVE',
  'STRONGLY_POSITIVE',
] as const
const NON_READY_PRICE = ['WARMING', 'GAP', 'UNAVAILABLE'] as const
const NON_READY_WEIGHTED = ['ZERO_VOLUME', ...NON_READY_PRICE] as const
const NON_READY_VWAP = ['SOURCE_MISSING', ...NON_READY_WEIGHTED] as const

const PriceComparisonSchema = Schema.Literals([...PRICE_COMPARISON_LITERALS, ...NON_READY_PRICE])
const VwapComparisonSchema = Schema.Literals([...PRICE_COMPARISON_LITERALS, ...NON_READY_VWAP])
const WeightedComparisonSchema = Schema.Literals([...PRICE_COMPARISON_LITERALS, ...NON_READY_WEIGHTED])
const SignedLevelSchema = Schema.Literals([...SIGNED_LEVEL_LITERALS, ...NON_READY_PRICE])
const ReturnBucketSchema = Schema.Literals([...RETURN_BUCKET_LITERALS, ...NON_READY_PRICE])
const LookbackReturnBucketSchema = Schema.Literals([...RETURN_BUCKET_LITERALS, 'GAP', 'UNAVAILABLE'])
const QuoteVsCloseSchema = Schema.Literals([...PRICE_COMPARISON_LITERALS, 'UNAVAILABLE'])

export const ObservedMarketSchema = Schema.Struct({
  minuteBars: Schema.Literals(['COMPLETE', 'GAPS']),
  technicalAvailability: Schema.Literals(['COMPLETE', 'PARTIAL_WARMING', 'PARTIAL_GAPS', 'WARMING', 'GAPS', 'MISSING']),
  closeVsFastEma: PriceComparisonSchema,
  closeVsSlowEma: PriceComparisonSchema,
  fastVsSlowEma: PriceComparisonSchema,
  macdLevel: SignedLevelSchema,
  macdVsSignal: PriceComparisonSchema,
  macdHistogram: SignedLevelSchema,
  rsiRegime: Schema.Literals([
    'EXTREME_OVERSOLD',
    'OVERSOLD',
    'WEAK',
    'NEUTRAL',
    'FIRM',
    'OVERBOUGHT',
    'EXTREME_OVERBOUGHT',
    ...NON_READY_PRICE,
  ]),
  closeVsBollingerBands: Schema.Literals([
    'FAR_BELOW_LOWER',
    'BELOW_LOWER',
    'NEAR_LOWER',
    'LOWER_HALF',
    'AT_MIDDLE',
    'UPPER_HALF',
    'NEAR_UPPER',
    'ABOVE_UPPER',
    'FAR_ABOVE_UPPER',
    ...NON_READY_PRICE,
  ]),
  bollingerBandwidth: Schema.Literals([
    'ZERO_FLAT',
    'TIGHT_SQUEEZE',
    'NORMAL',
    'WIDE',
    'EXTREME_WIDE',
    ...NON_READY_PRICE,
  ]),
  closeVsFiveMinuteVwap: VwapComparisonSchema,
  closeVsSessionVwap: VwapComparisonSchema,
  fiveMinuteVsSessionVwap: VwapComparisonSchema,
  closeVsFiveMinuteWeightedClose: WeightedComparisonSchema,
  closeVsSessionWeightedClose: WeightedComparisonSchema,
  realizedVolatility: Schema.Literals([
    'ZERO_FLAT',
    'VERY_LOW',
    'LOW',
    'MODERATE',
    'ELEVATED',
    'HIGH',
    ...NON_READY_PRICE,
  ]),
  recentFiveMinuteReturn: ReturnBucketSchema,
  lookbackReturn: LookbackReturnBucketSchema,
  lookbackPathEfficiency: Schema.Literals(['CHOPPY', 'MIXED', 'ORDERLY', 'CLEAN_TREND', ...NON_READY_PRICE]),
  sessionRangeLocation: Schema.Literals([...RANGE_LOCATION_LITERALS, 'GAP', 'UNAVAILABLE']),
  observedSpread: Schema.Literals(['TIGHT', 'NORMAL', 'MODERATE', 'WIDE', 'VERY_WIDE', 'UNAVAILABLE']),
  executionSideDepth: Schema.Literals(['THIN', 'LIGHT', 'MODERATE', 'DEEP', 'VERY_DEEP', 'UNAVAILABLE']),
  quoteDepthBalance: Schema.Literals(['HEAVY_BID', 'BID_LEAN', 'BALANCED', 'ASK_LEAN', 'HEAVY_ASK', 'UNAVAILABLE']),
  quoteVsLastClose: QuoteVsCloseSchema,
  fiveMinuteVsEarlierTodayShareVolume: Schema.Literals([...VOLUME_RATIO_LITERALS, ...NON_READY_PRICE]),
  sessionVsHistoricalDollarVolume: Schema.Literals([...VOLUME_RATIO_LITERALS, 'UNAVAILABLE']),
})

export type ObservedMarket = typeof ObservedMarketSchema.Type

export interface ObservedMarketQuoteInput {
  readonly symbol?: string
  readonly bidPrice: number
  readonly askPrice: number
  readonly bidSize: number
  readonly askSize: number
  readonly ageMs: number
  readonly maximumQuoteAgeMs?: number
  readonly ingestedAgeMs?: number
  readonly excluded?: boolean
}

export const STANDARD_REGULAR_SESSION_MINUTES = 390 as const

export interface ObservedMarketBarContextInput {
  readonly recentFiveMinuteReturnBps: number | null
  readonly recentFiveMinuteReturnStatus: 'READY' | 'WARMING' | 'GAP'
  readonly lookbackReturnBps: number | null
  readonly lookbackReturnStatus: 'READY' | 'GAP'
  readonly lookbackPathEfficiency: number | null
  readonly lookbackPathEfficiencyStatus: 'READY' | 'WARMING' | 'GAP'
  readonly sessionRangeLocation: number | null
  readonly sessionRangeStatus: 'READY' | 'FLAT_RANGE' | 'GAP' | 'UNAVAILABLE'
  readonly recentFiveMinuteAvgVolume: number | null
  readonly earlierTodayAvgVolume: number | null
  readonly recentVolumeStatus: 'READY' | 'WARMING' | 'GAP' | 'UNAVAILABLE'
  readonly sessionAvgDollarVolumePerMinute: number | null
  readonly historicalAvgDollarVolumePerMinute: number | null
}

type RangeLocation = (typeof RANGE_LOCATION_LITERALS)[number] | 'UNAVAILABLE'
type VolumeRatio = (typeof VOLUME_RATIO_LITERALS)[number] | 'UNAVAILABLE'
type TechnicalValues = TechnicalMarketFeature['material']['values']
type Scalar = TechnicalValues['ema12PriceMicros']
type NonReadyStatus = 'UNAVAILABLE' | 'GAP' | 'SOURCE_MISSING' | 'ZERO_VOLUME' | 'WARMING'
type ParsedScalar =
  | { readonly ok: true; readonly value: bigint }
  | { readonly ok: false; readonly status: NonReadyStatus }
type MagnitudeStep = -3 | -2 | -1 | 0 | 1 | 2 | 3

const TECHNICAL_KEYS = Object.keys(TechnicalMarketValuesSchema.fields) as (keyof TechnicalValues)[]

const TECHNICAL_HORIZON_MINUTES: Readonly<Record<keyof TechnicalValues, number>> = {
  ema12PriceMicros: 12,
  ema26PriceMicros: 26,
  macdPriceMicros: 34,
  macdSignalPriceMicros: 34,
  macdHistogramPriceMicros: 34,
  rsi14Micros: 15,
  bollingerMiddlePriceMicros: 20,
  bollingerUpperPriceMicros: 20,
  bollingerLowerPriceMicros: 20,
  weightedClose5mPriceMicros: 5,
  weightedCloseSessionPriceMicros: 1,
  vwap5mPriceMicros: 5,
  vwapSessionPriceMicros: 1,
  realizedVolatility60ReturnsPpm: 61,
}

const STATUS_PRIORITY: Readonly<Record<NonReadyStatus, number>> = {
  UNAVAILABLE: 5,
  GAP: 4,
  SOURCE_MISSING: 3,
  ZERO_VOLUME: 2,
  WARMING: 1,
}

const PRICE_BY_STEP: Readonly<Record<MagnitudeStep, (typeof PRICE_COMPARISON_LITERALS)[number]>> = {
  [-3]: 'FAR_BELOW',
  [-2]: 'BELOW',
  [-1]: 'SLIGHTLY_BELOW',
  [0]: 'AT',
  [1]: 'SLIGHTLY_ABOVE',
  [2]: 'ABOVE',
  [3]: 'FAR_ABOVE',
}

const SIGNED_BY_STEP: Readonly<Record<MagnitudeStep, (typeof SIGNED_LEVEL_LITERALS)[number]>> = {
  [-3]: 'STRONGLY_NEGATIVE',
  [-2]: 'NEGATIVE',
  [-1]: 'SLIGHTLY_NEGATIVE',
  [0]: 'FLAT',
  [1]: 'SLIGHTLY_POSITIVE',
  [2]: 'POSITIVE',
  [3]: 'STRONGLY_POSITIVE',
}

export const parseUtcNanos = (value: unknown): bigint | null => {
  if (typeof value !== 'string' || !isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

export const classifyRangeLocationFraction = (fraction: number | null): RangeLocation => {
  if (fraction === null || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return 'UNAVAILABLE'
  if (fraction <= 0.1) return 'AT_LOW'
  if (fraction <= 0.35) return 'LOWER_THIRD'
  if (fraction < 0.65) return 'MIDDLE'
  if (fraction < 0.9) return 'UPPER_THIRD'
  return 'AT_HIGH'
}

export const classifyPriceRangeLocation = (
  lastClose: number,
  rangeLow: number | null,
  rangeHigh: number | null,
): RangeLocation => {
  if (
    !Number.isFinite(lastClose) ||
    lastClose <= 0 ||
    rangeLow === null ||
    rangeHigh === null ||
    !Number.isFinite(rangeLow) ||
    !Number.isFinite(rangeHigh) ||
    rangeLow <= 0 ||
    rangeHigh < rangeLow ||
    lastClose < rangeLow ||
    lastClose > rangeHigh
  ) {
    return 'UNAVAILABLE'
  }
  const span = rangeHigh - rangeLow
  return span === 0 ? 'FLAT_RANGE' : classifyRangeLocationFraction((lastClose - rangeLow) / span)
}

export const classifyVolumeRatioValue = (ratio: number | null): VolumeRatio => {
  if (ratio === null || !Number.isFinite(ratio) || ratio < 0) return 'UNAVAILABLE'
  if (ratio === 0) return 'ZERO_VOLUME'
  if (ratio < 0.5) return 'DRY'
  if (ratio < 0.85) return 'LIGHT'
  if (ratio <= 1.25) return 'NORMAL'
  if (ratio <= 2.0) return 'ELEVATED'
  return 'SURGE'
}

export const classifyVolumeRatio = (observed: number | null, reference: number | null): VolumeRatio => {
  if (observed === null || reference === null || !Number.isFinite(observed) || !Number.isFinite(reference)) {
    return 'UNAVAILABLE'
  }
  if (observed < 0 || reference <= 0) return 'UNAVAILABLE'
  return observed === 0 ? 'ZERO_VOLUME' : classifyVolumeRatioValue(observed / reference)
}

const readScalar = (scalar: Scalar | undefined): ParsedScalar => {
  if (scalar === undefined) return { ok: false, status: 'UNAVAILABLE' }
  if (scalar.status === TechnicalReadiness.Ready && scalar.value !== null) {
    try {
      return { ok: true, value: BigInt(scalar.value) }
    } catch {
      return { ok: false, status: 'UNAVAILABLE' }
    }
  }
  switch (scalar.status) {
    case TechnicalReadiness.Warming:
      return { ok: false, status: 'WARMING' }
    case TechnicalReadiness.Gap:
      return { ok: false, status: 'GAP' }
    case TechnicalReadiness.SourceMissing:
      return { ok: false, status: 'SOURCE_MISSING' }
    case TechnicalReadiness.ZeroVolume:
      return { ok: false, status: 'ZERO_VOLUME' }
    default:
      return { ok: false, status: 'UNAVAILABLE' }
  }
}

const combineNonReady = (statuses: readonly NonReadyStatus[]): NonReadyStatus => {
  let chosen: NonReadyStatus = 'UNAVAILABLE'
  let maxPriority = 0
  for (const status of statuses) {
    const priority = STATUS_PRIORITY[status]
    if (priority > maxPriority) {
      maxPriority = priority
      chosen = status
    }
  }
  return chosen
}

const toPriceNonReady = (status: NonReadyStatus): 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'WARMING' || status === 'GAP' ? status : 'UNAVAILABLE'

const toWeightedNonReady = (status: NonReadyStatus): 'ZERO_VOLUME' | 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'ZERO_VOLUME' || status === 'WARMING' || status === 'GAP' ? status : 'UNAVAILABLE'

const toVwapNonReady = (status: NonReadyStatus): 'SOURCE_MISSING' | 'ZERO_VOLUME' | 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'SOURCE_MISSING' || status === 'ZERO_VOLUME' || status === 'WARMING' || status === 'GAP'
    ? status
    : 'UNAVAILABLE'

const signedMagnitudeStep = (
  delta: bigint,
  denom: bigint,
  mildBps: bigint,
  strongBps: bigint,
): MagnitudeStep | null => {
  if (denom <= 0n) return null
  if (delta === 0n) return 0
  const scaled = (delta < 0n ? -delta : delta) * 10_000n
  const mag: 1 | 2 | 3 = scaled < mildBps * denom ? 1 : scaled < strongBps * denom ? 2 : 3
  return delta > 0n ? mag : (-mag as MagnitudeStep)
}

const comparePriceMicros = (
  left: bigint,
  right: bigint,
  denom: bigint,
  mildBps: bigint,
  strongBps: bigint,
): (typeof PRICE_COMPARISON_LITERALS)[number] | 'UNAVAILABLE' => {
  const step = signedMagnitudeStep(left - right, denom, mildBps, strongBps)
  return step === null ? 'UNAVAILABLE' : PRICE_BY_STEP[step]
}

const compareSignedLevel = (
  value: bigint,
  denom: bigint,
  mildBps: bigint,
  strongBps: bigint,
): (typeof SIGNED_LEVEL_LITERALS)[number] | 'UNAVAILABLE' => {
  const step = signedMagnitudeStep(value, denom, mildBps, strongBps)
  return step === null ? 'UNAVAILABLE' : SIGNED_BY_STEP[step]
}

const technicalAvailabilityOf = (values: TechnicalValues | undefined): ObservedMarket['technicalAvailability'] => {
  if (values === undefined) return 'MISSING'
  let ready = 0
  let gap = 0
  let warming = 0
  let otherMissing = 0
  for (const key of TECHNICAL_KEYS) {
    const parsed = readScalar(values[key])
    if (parsed.ok) ready += 1
    else if (parsed.status === 'GAP') gap += 1
    else if (parsed.status === 'WARMING') warming += 1
    else otherMissing += 1
  }
  if (ready === TECHNICAL_KEYS.length) return 'COMPLETE'
  if (gap > 0) return ready > 0 || warming > 0 || otherMissing > 0 ? 'PARTIAL_GAPS' : 'GAPS'
  if (warming > 0) return ready > 0 || otherMissing > 0 ? 'PARTIAL_WARMING' : 'WARMING'
  if (otherMissing > 0) return ready > 0 ? 'PARTIAL_GAPS' : 'MISSING'
  return 'MISSING'
}

const classifyRsi = (scalar: Scalar | undefined): ObservedMarket['rsiRegime'] => {
  const parsed = readScalar(scalar)
  if (!parsed.ok) return toPriceNonReady(parsed.status)
  const v = parsed.value
  if (v < 0n || v > 100_000_000n) return 'UNAVAILABLE'
  if (v < 20_000_000n) return 'EXTREME_OVERSOLD'
  if (v < 30_000_000n) return 'OVERSOLD'
  if (v < 45_000_000n) return 'WEAK'
  if (v <= 55_000_000n) return 'NEUTRAL'
  if (v <= 70_000_000n) return 'FIRM'
  if (v <= 80_000_000n) return 'OVERBOUGHT'
  return 'EXTREME_OVERBOUGHT'
}

const readBollingerTriple = (
  values: TechnicalValues | undefined,
):
  | { readonly ok: true; readonly lo: bigint; readonly mid: bigint; readonly hi: bigint }
  | { readonly ok: false; readonly status: NonReadyStatus } => {
  if (values === undefined) return { ok: false, status: 'UNAVAILABLE' }
  const lower = readScalar(values.bollingerLowerPriceMicros)
  const middle = readScalar(values.bollingerMiddlePriceMicros)
  const upper = readScalar(values.bollingerUpperPriceMicros)
  const missing: NonReadyStatus[] = []
  if (!lower.ok) missing.push(lower.status)
  if (!middle.ok) missing.push(middle.status)
  if (!upper.ok) missing.push(upper.status)
  if (missing.length > 0) return { ok: false, status: combineNonReady(missing) }
  const lo = lower.ok ? lower.value : 0n
  const mid = middle.ok ? middle.value : 0n
  const hi = upper.ok ? upper.value : 0n
  if (mid <= 0n || lo > mid || mid > hi || lo > hi) return { ok: false, status: 'UNAVAILABLE' }
  return { ok: true, lo, mid, hi }
}

const classifyBollingerBands = (
  close: bigint,
  triple: ReturnType<typeof readBollingerTriple>,
): ObservedMarket['closeVsBollingerBands'] => {
  if (!triple.ok) return toPriceNonReady(triple.status)
  const { lo, mid, hi } = triple
  if (close < lo) {
    return lo > 0n && (lo - close) * 10_000n >= 15n * lo ? 'FAR_BELOW_LOWER' : 'BELOW_LOWER'
  }
  if (close > hi) {
    return hi > 0n && (close - hi) * 10_000n >= 15n * hi ? 'FAR_ABOVE_UPPER' : 'ABOVE_UPPER'
  }
  if (close === mid) return 'AT_MIDDLE'
  if (close < mid) {
    const lowerHalf = mid - lo
    return close === lo || (lowerHalf > 0n && (close - lo) * 5n <= lowerHalf) ? 'NEAR_LOWER' : 'LOWER_HALF'
  }
  const upperHalf = hi - mid
  return close === hi || (upperHalf > 0n && (hi - close) * 5n <= upperHalf) ? 'NEAR_UPPER' : 'UPPER_HALF'
}

const classifyBollingerBandwidth = (
  triple: ReturnType<typeof readBollingerTriple>,
): ObservedMarket['bollingerBandwidth'] => {
  if (!triple.ok) return toPriceNonReady(triple.status)
  const { lo, mid, hi } = triple
  if (mid <= 0n) return 'UNAVAILABLE'
  const width = hi - lo
  if (width === 0n) return 'ZERO_FLAT'
  const scaled = width * 10_000n
  if (scaled < 30n * mid) return 'TIGHT_SQUEEZE'
  if (scaled < 80n * mid) return 'NORMAL'
  if (scaled < 180n * mid) return 'WIDE'
  return 'EXTREME_WIDE'
}

const classifyRealizedVolatility = (scalar: Scalar | undefined): ObservedMarket['realizedVolatility'] => {
  const parsed = readScalar(scalar)
  if (!parsed.ok) return toPriceNonReady(parsed.status)
  const v = parsed.value
  if (v < 0n) return 'UNAVAILABLE'
  if (v === 0n) return 'ZERO_FLAT'
  if (v <= 400n) return 'VERY_LOW'
  if (v <= 1_000n) return 'LOW'
  if (v <= 2_000n) return 'MODERATE'
  if (v <= 4_000n) return 'ELEVATED'
  return 'HIGH'
}

const classifyReturnBps = (bps: number | null): (typeof RETURN_BUCKET_LITERALS)[number] | 'UNAVAILABLE' => {
  if (bps === null || !Number.isFinite(bps)) return 'UNAVAILABLE'
  if (bps === 0) return 'FLAT'
  if (bps > 0) return bps < 15 ? 'SLIGHTLY_UP' : bps < 40 ? 'UP' : 'FAR_UP'
  return bps > -15 ? 'SLIGHTLY_DOWN' : bps > -40 ? 'DOWN' : 'FAR_DOWN'
}

const classifySpreadBps = (spreadBps: number): ObservedMarket['observedSpread'] => {
  if (!Number.isFinite(spreadBps) || spreadBps < 0) return 'UNAVAILABLE'
  if (spreadBps <= 2) return 'TIGHT'
  if (spreadBps <= 6) return 'NORMAL'
  if (spreadBps <= 15) return 'MODERATE'
  if (spreadBps <= 35) return 'WIDE'
  return 'VERY_WIDE'
}

const classifyDepthUsd = (depthUsd: number): ObservedMarket['executionSideDepth'] => {
  if (!Number.isFinite(depthUsd) || depthUsd < 0) return 'UNAVAILABLE'
  if (depthUsd < 5_000) return 'THIN'
  if (depthUsd < 15_000) return 'LIGHT'
  if (depthUsd < 50_000) return 'MODERATE'
  if (depthUsd < 200_000) return 'DEEP'
  return 'VERY_DEEP'
}

const classifyDepthBalance = (bidNotional: number, askNotional: number): ObservedMarket['quoteDepthBalance'] => {
  const total = bidNotional + askNotional
  if (!Number.isFinite(total) || total <= 0) return 'UNAVAILABLE'
  const imbalance = (bidNotional - askNotional) / total
  if (!Number.isFinite(imbalance)) return 'UNAVAILABLE'
  if (imbalance >= 0.5) return 'HEAVY_BID'
  if (imbalance >= 0.15) return 'BID_LEAN'
  if (imbalance > -0.15) return 'BALANCED'
  if (imbalance > -0.5) return 'ASK_LEAN'
  return 'HEAVY_ASK'
}

const isValidQuote = (
  quote: ObservedMarketQuoteInput | undefined,
  symbol: string,
): quote is ObservedMarketQuoteInput => {
  if (quote === undefined || quote.excluded === true) return false
  if (quote.symbol !== undefined && quote.symbol !== symbol) return false
  if (
    !Number.isFinite(quote.bidPrice) ||
    quote.bidPrice <= 0 ||
    !Number.isFinite(quote.askPrice) ||
    quote.askPrice < quote.bidPrice ||
    !Number.isFinite(quote.bidSize) ||
    quote.bidSize <= 0 ||
    !Number.isFinite(quote.askSize) ||
    quote.askSize <= 0 ||
    !Number.isFinite(quote.ageMs) ||
    quote.ageMs < 0
  ) {
    return false
  }
  if (
    quote.maximumQuoteAgeMs !== undefined &&
    (!Number.isFinite(quote.maximumQuoteAgeMs) || quote.maximumQuoteAgeMs < 0 || quote.ageMs > quote.maximumQuoteAgeMs)
  ) {
    return false
  }
  if (quote.ingestedAgeMs !== undefined && (!Number.isFinite(quote.ingestedAgeMs) || quote.ingestedAgeMs < 0)) {
    return false
  }
  return true
}

/** Pure bar-derived market context computed strictly from causal completed session bars. */
export const computeObservedMarketBarContext = (input: {
  readonly barsByMinute: ReadonlyMap<
    number,
    { readonly high: number; readonly low: number; readonly close: number; readonly volume: number }
  >
  readonly signalMinute: number
  readonly lookbackStartMinute: number
  readonly totalSessionMinutes: number
  readonly dvol10Usd: number
}): ObservedMarketBarContextInput => {
  const { barsByMinute, signalMinute, lookbackStartMinute, totalSessionMinutes, dvol10Usd } = input
  const validSignalMinute = Number.isInteger(signalMinute) && signalMinute >= 0
  const endBar = validSignalMinute ? barsByMinute.get(signalMinute) : undefined
  const returnBpsFrom = (refClose: number | undefined, endClose: number | undefined): number | null => {
    if (
      refClose === undefined ||
      endClose === undefined ||
      !Number.isFinite(refClose) ||
      refClose <= 0 ||
      !Number.isFinite(endClose) ||
      endClose <= 0
    ) {
      return null
    }
    const ret = (endClose / refClose - 1) * 10_000
    return Number.isFinite(ret) ? ret : null
  }

  let recentFiveMinuteReturnBps: number | null = null
  let recentFiveMinuteReturnStatus: ObservedMarketBarContextInput['recentFiveMinuteReturnStatus'] =
    signalMinute < 5 ? 'WARMING' : 'GAP'
  if (signalMinute >= 5) {
    recentFiveMinuteReturnBps = returnBpsFrom(barsByMinute.get(signalMinute - 5)?.close, endBar?.close)
    if (recentFiveMinuteReturnBps !== null) recentFiveMinuteReturnStatus = 'READY'
  }

  const startBar = barsByMinute.get(lookbackStartMinute)
  const lookbackReturnBps =
    lookbackStartMinute >= 0 && lookbackStartMinute <= signalMinute
      ? returnBpsFrom(startBar?.close, endBar?.close)
      : null
  const lookbackReturnStatus: ObservedMarketBarContextInput['lookbackReturnStatus'] =
    lookbackReturnBps !== null ? 'READY' : 'GAP'

  let lookbackPathEfficiency: number | null = null
  let lookbackPathEfficiencyStatus: ObservedMarketBarContextInput['lookbackPathEfficiencyStatus'] = 'GAP'
  const lookbackSpan = signalMinute - lookbackStartMinute + 1
  if (lookbackSpan < 3) {
    lookbackPathEfficiencyStatus = 'WARMING'
  } else if (startBar !== undefined && endBar !== undefined) {
    // Endpoint returns survive an interior gap; total distance travelled does not.
    let path = 0
    let previous = startBar.close
    for (let m = lookbackStartMinute; m <= signalMinute; m++) {
      const bar = barsByMinute.get(m)
      if (bar === undefined || !Number.isFinite(bar.close) || bar.close <= 0) {
        path = Number.NaN
        break
      }
      path += Math.abs(bar.close - previous)
      previous = bar.close
    }
    if (Number.isFinite(path)) {
      lookbackPathEfficiency = path > 0 ? Math.abs(endBar.close - startBar.close) / path : 0
      lookbackPathEfficiencyStatus = 'READY'
    }
  }

  const validEndBar = endBar !== undefined && Number.isFinite(endBar.close) && endBar.close > 0
  let sessionHigh = -Infinity
  let sessionLow = Infinity
  let sessionBars = 0
  let totalDollarVolume = 0
  let hasCorruptSessionBar = false
  let recentVol = 0
  let priorVol = 0
  let hasCorruptVolume = false
  if (validSignalMinute) {
    for (let m = 0; m <= signalMinute; m++) {
      const bar = barsByMinute.get(m)
      if (bar === undefined) continue
      const volumeOk = Number.isFinite(bar.volume) && bar.volume >= 0
      if (
        !Number.isFinite(bar.high) ||
        !Number.isFinite(bar.low) ||
        !Number.isFinite(bar.close) ||
        bar.high < bar.low ||
        bar.low <= 0 ||
        bar.close <= 0 ||
        !volumeOk
      ) {
        hasCorruptSessionBar = true
      } else {
        sessionBars += 1
        if (bar.high > sessionHigh) sessionHigh = bar.high
        if (bar.low < sessionLow) sessionLow = bar.low
        totalDollarVolume += bar.close * bar.volume
      }
      if (signalMinute >= 5) {
        if (!volumeOk) {
          hasCorruptVolume = true
        } else if (m >= signalMinute - 4) {
          recentVol += bar.volume
        } else {
          priorVol += bar.volume
        }
      }
    }
  }

  let sessionRangeLocation: number | null = null
  let sessionRangeStatus: ObservedMarketBarContextInput['sessionRangeStatus'] =
    !validSignalMinute || endBar === undefined
      ? 'GAP'
      : !validEndBar || hasCorruptSessionBar || sessionBars === 0 || sessionHigh < sessionLow
        ? 'UNAVAILABLE'
        : sessionHigh === sessionLow
          ? 'FLAT_RANGE'
          : 'GAP'
  if (
    sessionRangeStatus === 'GAP' &&
    validEndBar &&
    !hasCorruptSessionBar &&
    sessionBars > 0 &&
    sessionHigh > sessionLow
  ) {
    const rawLoc = (endBar!.close - sessionLow) / (sessionHigh - sessionLow)
    if (Number.isFinite(rawLoc)) {
      sessionRangeLocation = Math.min(1, Math.max(0, rawLoc))
      sessionRangeStatus = 'READY'
    } else {
      sessionRangeStatus = 'UNAVAILABLE'
    }
  }

  const recentVolumeStatus: ObservedMarketBarContextInput['recentVolumeStatus'] = !validSignalMinute
    ? 'UNAVAILABLE'
    : signalMinute < 5
      ? 'WARMING'
      : endBar === undefined
        ? 'GAP'
        : hasCorruptVolume || !Number.isFinite(recentVol) || !Number.isFinite(priorVol)
          ? 'UNAVAILABLE'
          : 'READY'
  const recentVolumeReady = recentVolumeStatus === 'READY'

  const validSessionClock =
    validSignalMinute &&
    Number.isFinite(totalSessionMinutes) &&
    totalSessionMinutes > 0 &&
    totalSessionMinutes <= STANDARD_REGULAR_SESSION_MINUTES &&
    signalMinute < totalSessionMinutes
  const sessionAvgDollarVolumePerMinute = !(
    validSessionClock &&
    validEndBar &&
    !hasCorruptSessionBar &&
    sessionBars > 0 &&
    Number.isFinite(totalDollarVolume)
  )
    ? null
    : totalDollarVolume === 0
      ? 0
      : signalMinute < 5
        ? null
        : totalDollarVolume / (signalMinute + 1)
  const historicalAvgDollarVolumePerMinute =
    validSessionClock && Number.isFinite(dvol10Usd) && dvol10Usd > 0
      ? dvol10Usd / STANDARD_REGULAR_SESSION_MINUTES
      : null

  return {
    recentFiveMinuteReturnBps,
    recentFiveMinuteReturnStatus,
    lookbackReturnBps,
    lookbackReturnStatus,
    lookbackPathEfficiency,
    lookbackPathEfficiencyStatus,
    sessionRangeLocation,
    sessionRangeStatus,
    recentFiveMinuteAvgVolume: recentVolumeReady ? recentVol / 5 : null,
    earlierTodayAvgVolume: recentVolumeReady ? priorVol / (signalMinute - 4) : null,
    recentVolumeStatus,
    sessionAvgDollarVolumePerMinute,
    historicalAvgDollarVolumePerMinute,
  }
}

interface ObservedComparisons {
  readonly symbol: string
  readonly windowStartMs?: number | undefined
  readonly windowEndMs: number
  readonly observedAtMs: number
  readonly lastBarAtMs: number
  readonly lastCloseMicros: bigint
  readonly hasMinuteGaps: boolean
  readonly side?: 'LONG' | 'SHORT'
  readonly quote?: ObservedMarketQuoteInput
  readonly barContext?: ObservedMarketBarContextInput
}

interface ObservedMarketInput extends ObservedComparisons {
  readonly technical: TechnicalMarketFeature | undefined
  readonly technicalAvailableAtMs?: number | undefined
  readonly sessionDate?: string | undefined
  readonly observedAt?: string | undefined
  readonly bars?: readonly IntradayBar[] | undefined
}

const verifiedTechnical = (input: ObservedMarketInput): TechnicalMarketFeature | undefined => {
  const { technical, windowEndMs, lastCloseMicros } = input
  if (
    technical === undefined ||
    !Number.isSafeInteger(windowEndMs) ||
    !Number.isSafeInteger(input.observedAtMs) ||
    !Number.isSafeInteger(input.lastBarAtMs) ||
    windowEndMs % 60_000 !== 0 ||
    input.lastBarAtMs % 60_000 !== 0 ||
    input.lastBarAtMs + 60_000 !== windowEndMs ||
    input.observedAtMs < windowEndMs ||
    lastCloseMicros <= 0n
  ) {
    return undefined
  }
  const observedAtNanos =
    input.observedAt !== undefined ? parseUtcNanos(input.observedAt) : BigInt(input.observedAtMs) * 1_000_000n
  if (
    observedAtNanos === null ||
    (input.observedAt !== undefined && Number(observedAtNanos / 1_000_000n) !== input.observedAtMs)
  ) {
    return undefined
  }
  const decoded = decodeTechnicalMarketFeature(technical)
  if (Result.isFailure(decoded)) return undefined
  const verified = decoded.success
  if (
    verified.material.symbol !== input.symbol ||
    verified.material.windowEndMs !== windowEndMs ||
    (input.sessionDate !== undefined && verified.material.sessionDate !== input.sessionDate) ||
    (input.windowStartMs !== undefined && verified.material.windowStartMs !== input.windowStartMs) ||
    verified.computedAtMs > input.observedAtMs ||
    (input.technicalAvailableAtMs !== undefined &&
      (!Number.isSafeInteger(input.technicalAvailableAtMs) || input.technicalAvailableAtMs > input.observedAtMs))
  ) {
    return undefined
  }
  if (verified.material.inputs.some((ref) => BigInt(ref.ingestionTimeNanos) > observedAtNanos)) {
    return undefined
  }
  if (input.bars !== undefined) {
    const matchWindowStartMs = input.windowStartMs ?? verified.material.windowStartMs
    const lastBarNanos = BigInt(input.lastBarAtMs) * 1_000_000n
    let lastBar: IntradayBar | undefined
    for (const bar of input.bars) {
      const eventNanos = parseUtcNanos(bar.eventAt)
      const ingestedNanos = parseUtcNanos(bar.ingestedAt)
      if (
        bar.symbol !== input.symbol ||
        !bar.final ||
        eventNanos === null ||
        ingestedNanos === null ||
        bar.marketSession !== intradayEquityClockSession(bar.eventAt) ||
        ingestedNanos > observedAtNanos
      ) {
        return undefined
      }
      if (eventNanos === lastBarNanos) lastBar = bar
    }
    const matched = technicalFeatureMatchesBars(verified, input.bars, matchWindowStartMs)
    if (Result.isFailure(matched) || !matched.success) return undefined
    if (lastBar === undefined) return undefined
    const close = signalPriceMicros(lastBar.close, 'observed closing price')
    if (Result.isFailure(close) || close.success !== lastCloseMicros) return undefined
  }
  return verified
}

const effectiveTechnicalValues = (
  raw: TechnicalValues | undefined,
  windowStartMs: number | undefined,
  windowEndMs: number,
  gap: boolean,
  allowRecoveredRecursive = true,
  allowCarriedForwardSession = false,
): TechnicalValues | undefined => {
  if (!gap || raw === undefined) return raw
  const missing = { status: TechnicalReadiness.Gap, value: null } as const
  const elapsedMinutes =
    windowStartMs !== undefined &&
    Number.isSafeInteger(windowStartMs) &&
    Number.isSafeInteger(windowEndMs) &&
    windowStartMs % 60_000 === 0 &&
    windowEndMs % 60_000 === 0 &&
    windowEndMs > windowStartMs
      ? (windowEndMs - windowStartMs) / 60_000
      : null
  const gapIfElapsed = (scalar: Scalar, horizonMinutes: number): Scalar =>
    elapsedMinutes !== null && elapsedMinutes >= horizonMinutes && scalar.status === TechnicalReadiness.Warming
      ? missing
      : scalar
  const recursive = (scalar: Scalar, horizonMinutes: number): Scalar =>
    allowRecoveredRecursive ? gapIfElapsed(scalar, horizonMinutes) : missing
  const session = (scalar: Scalar): Scalar => (allowCarriedForwardSession ? gapIfElapsed(scalar, 1) : missing)
  // Rolling values and v3/v4 post-gap-reset recursive values with a complete tail survive earlier gaps.
  // Session-wide values survive only for v4 carried-forward isolated gaps; v2/v3 remain GAP on any session gap.
  // Also promote WARMING emitted past horizon elapsed minutes on gapped sparse sessions to GAP.
  return {
    ...raw,
    ema12PriceMicros: recursive(raw.ema12PriceMicros, 12),
    ema26PriceMicros: recursive(raw.ema26PriceMicros, 26),
    macdPriceMicros: recursive(raw.macdPriceMicros, 34),
    macdSignalPriceMicros: recursive(raw.macdSignalPriceMicros, 34),
    macdHistogramPriceMicros: recursive(raw.macdHistogramPriceMicros, 34),
    rsi14Micros: recursive(raw.rsi14Micros, 15),
    bollingerMiddlePriceMicros: gapIfElapsed(raw.bollingerMiddlePriceMicros, 20),
    bollingerUpperPriceMicros: gapIfElapsed(raw.bollingerUpperPriceMicros, 20),
    bollingerLowerPriceMicros: gapIfElapsed(raw.bollingerLowerPriceMicros, 20),
    weightedClose5mPriceMicros: gapIfElapsed(raw.weightedClose5mPriceMicros, 5),
    weightedCloseSessionPriceMicros: session(raw.weightedCloseSessionPriceMicros),
    vwap5mPriceMicros: gapIfElapsed(raw.vwap5mPriceMicros, 5),
    vwapSessionPriceMicros: session(raw.vwapSessionPriceMicros),
    realizedVolatility60ReturnsPpm: gapIfElapsed(raw.realizedVolatility60ReturnsPpm, 61),
  }
}

const allowsRecoveredRecursive = (technical: TechnicalMarketFeature | undefined): boolean =>
  technical?.material.definitionId === TechnicalFeatureDefinition.Indicators1mV3 ||
  technical?.material.definitionId === TechnicalFeatureDefinition.Indicators1mV4

const allowsCarriedForwardSession = (technical: TechnicalMarketFeature | undefined, windowEndMs: number): boolean =>
  technical !== undefined &&
  technical.material.definitionId === TechnicalFeatureDefinition.Indicators1mV4 &&
  technicalFeatureInputCount(technical) * 60_000 < windowEndMs - technical.material.windowStartMs

/** Count validated ready vs elapsed-horizon technical indicators strictly after provenance and clock verification. */
export const computeObservedTechnicalCompleteness = (
  input: Omit<ObservedMarketInput, 'side' | 'quote' | 'barContext'>,
): { readonly readyCount: number; readonly expectedCount: number } | null => {
  const technical = verifiedTechnical(input)
  if (technical === undefined) return null
  const windowStartMs = input.windowStartMs ?? technical.material.windowStartMs
  if (
    !Number.isSafeInteger(windowStartMs) ||
    !Number.isSafeInteger(input.windowEndMs) ||
    windowStartMs % 60_000 !== 0 ||
    input.windowEndMs % 60_000 !== 0 ||
    input.windowEndMs <= windowStartMs
  ) {
    return null
  }
  const elapsedMinutes = (input.windowEndMs - windowStartMs) / 60_000
  if (!Number.isInteger(elapsedMinutes) || elapsedMinutes <= 0) return null
  const gap =
    input.hasMinuteGaps ||
    technicalFeatureInputCount(technical) * 60_000 !== input.windowEndMs - technical.material.windowStartMs
  const allowRecoveredRecursive = allowsRecoveredRecursive(technical)
  const allowCarriedForwardSession = allowsCarriedForwardSession(technical, input.windowEndMs)
  const values = effectiveTechnicalValues(
    technical.material.values,
    windowStartMs,
    input.windowEndMs,
    gap,
    allowRecoveredRecursive,
    allowCarriedForwardSession,
  )
  if (values === undefined) return null
  let expectedCount = 0
  let readyCount = 0
  for (const key of TECHNICAL_KEYS) {
    if (TECHNICAL_HORIZON_MINUTES[key] <= elapsedMinutes) {
      expectedCount += 1
      if (readScalar(values[key]).ok) readyCount += 1
    }
  }
  return { readyCount, expectedCount }
}

/** Encode comparisons only after verifying the feature, observation clock and source bars. */
export const observedMarketForCandidate = (input: ObservedMarketInput): ObservedMarket => {
  const { windowEndMs } = input
  const technical = verifiedTechnical(input)
  const gap =
    input.hasMinuteGaps ||
    (technical !== undefined &&
      technicalFeatureInputCount(technical) * 60_000 !== windowEndMs - technical.material.windowStartMs)
  const allowRecoveredRecursive = allowsRecoveredRecursive(technical)
  const allowCarriedForwardSession = allowsCarriedForwardSession(technical, windowEndMs)
  return classifyObservedMarket(
    { ...input, windowStartMs: input.windowStartMs ?? technical?.material.windowStartMs },
    technical?.material.values,
    gap,
    allowRecoveredRecursive,
    allowCarriedForwardSession,
  )
}

const marketKeys = Object.keys(ObservedMarketSchema.fields) as (keyof ObservedMarket)[]

// Long sessions omit the chart prefix. Only the admitted observation can prove its
// range, volumes and (via session-wide indicators) minute coverage.
export const matchesObservedMarket = (
  actual: ObservedMarket,
  input: ObservedComparisons,
  values: TechnicalValues | undefined,
  fullSession: boolean,
) => {
  const technicalGap =
    values?.weightedCloseSessionPriceMicros.status === TechnicalReadiness.Gap ||
    values?.vwapSessionPriceMicros.status === TechnicalReadiness.Gap
  if (values !== undefined && fullSession && !input.hasMinuteGaps && technicalGap) return false
  const allowCarriedForwardSession = values !== undefined && !technicalGap
  const effectiveGap =
    input.hasMinuteGaps || technicalGap || (!fullSession && allowCarriedForwardSession && actual.minuteBars === 'GAPS')
  const expected = classifyObservedMarket(input, values, effectiveGap, true, allowCarriedForwardSession)
  for (const key of marketKeys) {
    if (
      !fullSession &&
      (key === 'sessionRangeLocation' ||
        key === 'fiveMinuteVsEarlierTodayShareVolume' ||
        key === 'sessionVsHistoricalDollarVolume' ||
        (key === 'minuteBars' && values === undefined && !input.hasMinuteGaps))
    )
      continue
    if (actual[key] !== expected[key]) return false
  }
  return true
}

const classifyObservedMarket = (
  input: ObservedComparisons,
  raw: TechnicalValues | undefined,
  gap: boolean,
  allowRecoveredRecursive: boolean,
  allowCarriedForwardSession = false,
): ObservedMarket => {
  const { windowEndMs, observedAtMs, lastBarAtMs, lastCloseMicros, barContext } = input
  const values = effectiveTechnicalValues(
    raw,
    input.windowStartMs,
    windowEndMs,
    gap,
    allowRecoveredRecursive,
    allowCarriedForwardSession,
  )
  const barIsCurrent =
    Number.isFinite(windowEndMs) &&
    Number.isFinite(observedAtMs) &&
    Number.isFinite(lastBarAtMs) &&
    windowEndMs <= observedAtMs &&
    lastBarAtMs + 60_000 === windowEndMs &&
    lastCloseMicros > 0n
  const compareClose = (scalar: Scalar | undefined) => {
    const parsed = readScalar(scalar)
    return parsed.ok
      ? { ok: true as const, value: comparePriceMicros(lastCloseMicros, parsed.value, parsed.value, 15n, 40n) }
      : parsed
  }
  const comparePair = (
    leftScalar: Scalar | undefined,
    rightScalar: Scalar | undefined,
    denomOverride?: bigint,
    mild = 15n,
    strong = 40n,
  ) => {
    const left = readScalar(leftScalar)
    const right = readScalar(rightScalar)
    const missingStatuses: NonReadyStatus[] = []
    if (!left.ok) missingStatuses.push(left.status)
    if (!right.ok) missingStatuses.push(right.status)
    if (missingStatuses.length > 0) return { ok: false as const, status: combineNonReady(missingStatuses) }
    const lVal = left.ok ? left.value : 0n
    const rVal = right.ok ? right.value : 0n
    if (denomOverride === undefined && (lVal <= 0n || rVal <= 0n)) {
      return { ok: false as const, status: 'UNAVAILABLE' as const }
    }
    return { ok: true as const, value: comparePriceMicros(lVal, rVal, denomOverride ?? rVal, mild, strong) }
  }

  const closeFast = compareClose(values?.ema12PriceMicros)
  const closeSlow = compareClose(values?.ema26PriceMicros)
  const fastSlow = comparePair(values?.ema12PriceMicros, values?.ema26PriceMicros)
  const macdRaw = readScalar(values?.macdPriceMicros)
  const macdSig = comparePair(values?.macdPriceMicros, values?.macdSignalPriceMicros, lastCloseMicros, 2n, 8n)
  const macdHistRaw = readScalar(values?.macdHistogramPriceMicros)
  const bollinger = readBollingerTriple(values)
  const closeVwap5m = compareClose(values?.vwap5mPriceMicros)
  const closeVwapSession = compareClose(values?.vwapSessionPriceMicros)
  const vwap5mSession = comparePair(values?.vwap5mPriceMicros, values?.vwapSessionPriceMicros)
  const closeWc5m = compareClose(values?.weightedClose5mPriceMicros)
  const closeWcSession = compareClose(values?.weightedCloseSessionPriceMicros)

  const validQuote = isValidQuote(input.quote, input.symbol) ? input.quote : undefined
  const midPrice = validQuote === undefined ? Number.NaN : 0.5 * (validQuote.bidPrice + validQuote.askPrice)
  const spreadBps =
    validQuote === undefined || !Number.isFinite(midPrice) || midPrice <= 0
      ? Number.NaN
      : ((validQuote.askPrice - validQuote.bidPrice) / midPrice) * 10_000
  const bidNotional = validQuote === undefined ? Number.NaN : validQuote.bidPrice * validQuote.bidSize
  const askNotional = validQuote === undefined ? Number.NaN : validQuote.askPrice * validQuote.askSize
  const sideNotional =
    validQuote === undefined || input.side === undefined
      ? Number.NaN
      : input.side === 'SHORT'
        ? bidNotional
        : askNotional
  const midMicros =
    barIsCurrent && Number.isFinite(midPrice) && midPrice > 0 ? BigInt(Math.round(midPrice * 1_000_000)) : null

  return {
    minuteBars: gap ? 'GAPS' : 'COMPLETE',
    technicalAvailability: technicalAvailabilityOf(values),
    closeVsFastEma: closeFast.ok ? closeFast.value : toPriceNonReady(closeFast.status),
    closeVsSlowEma: closeSlow.ok ? closeSlow.value : toPriceNonReady(closeSlow.status),
    fastVsSlowEma: fastSlow.ok ? fastSlow.value : toPriceNonReady(fastSlow.status),
    macdLevel: macdRaw.ok
      ? compareSignedLevel(macdRaw.value, lastCloseMicros, 5n, 20n)
      : toPriceNonReady(macdRaw.status),
    macdVsSignal: macdSig.ok ? macdSig.value : toPriceNonReady(macdSig.status),
    macdHistogram: macdHistRaw.ok
      ? compareSignedLevel(macdHistRaw.value, lastCloseMicros, 2n, 8n)
      : toPriceNonReady(macdHistRaw.status),
    rsiRegime: classifyRsi(values?.rsi14Micros),
    closeVsBollingerBands: classifyBollingerBands(lastCloseMicros, bollinger),
    bollingerBandwidth: classifyBollingerBandwidth(bollinger),
    closeVsFiveMinuteVwap: closeVwap5m.ok ? closeVwap5m.value : toVwapNonReady(closeVwap5m.status),
    closeVsSessionVwap: closeVwapSession.ok ? closeVwapSession.value : toVwapNonReady(closeVwapSession.status),
    fiveMinuteVsSessionVwap: vwap5mSession.ok ? vwap5mSession.value : toVwapNonReady(vwap5mSession.status),
    closeVsFiveMinuteWeightedClose: closeWc5m.ok ? closeWc5m.value : toWeightedNonReady(closeWc5m.status),
    closeVsSessionWeightedClose: closeWcSession.ok ? closeWcSession.value : toWeightedNonReady(closeWcSession.status),
    realizedVolatility: classifyRealizedVolatility(values?.realizedVolatility60ReturnsPpm),
    recentFiveMinuteReturn:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.recentFiveMinuteReturnStatus === 'READY'
          ? classifyReturnBps(barContext.recentFiveMinuteReturnBps)
          : barContext.recentFiveMinuteReturnStatus,
    lookbackReturn:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.lookbackReturnStatus === 'READY'
          ? classifyReturnBps(barContext.lookbackReturnBps)
          : barContext.lookbackReturnStatus,
    lookbackPathEfficiency:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.lookbackPathEfficiencyStatus === 'READY'
          ? barContext.lookbackPathEfficiency === null || !Number.isFinite(barContext.lookbackPathEfficiency)
            ? 'UNAVAILABLE'
            : barContext.lookbackPathEfficiency < 0.25
              ? 'CHOPPY'
              : barContext.lookbackPathEfficiency < 0.45
                ? 'MIXED'
                : barContext.lookbackPathEfficiency < 0.7
                  ? 'ORDERLY'
                  : 'CLEAN_TREND'
          : barContext.lookbackPathEfficiencyStatus,
    sessionRangeLocation:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.sessionRangeStatus === 'READY'
          ? classifyRangeLocationFraction(barContext.sessionRangeLocation)
          : barContext.sessionRangeStatus,
    observedSpread: classifySpreadBps(spreadBps),
    executionSideDepth: classifyDepthUsd(sideNotional),
    quoteDepthBalance: classifyDepthBalance(bidNotional, askNotional),
    quoteVsLastClose:
      midMicros === null ? 'UNAVAILABLE' : comparePriceMicros(midMicros, lastCloseMicros, lastCloseMicros, 8n, 25n),
    fiveMinuteVsEarlierTodayShareVolume:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.recentVolumeStatus === 'READY'
          ? classifyVolumeRatio(barContext.recentFiveMinuteAvgVolume, barContext.earlierTodayAvgVolume)
          : barContext.recentVolumeStatus,
    sessionVsHistoricalDollarVolume:
      barContext === undefined
        ? 'UNAVAILABLE'
        : classifyVolumeRatio(
            barContext.sessionAvgDollarVolumePerMinute,
            barContext.historicalAvgDollarVolumePerMinute,
          ),
  }
}
