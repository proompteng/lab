import { BigDecimal, Result, Schema } from 'effect'

import type { IntradayBar } from '../market-data/intraday/model'
import {
  intradayEquityClockSession,
  intradayInstantNanos,
  isCanonicalIntradaySecond,
} from '../market-data/intraday/time'
import { TechnicalReadiness } from '../market-data/features/feature-core'
import {
  decodeTechnicalMarketFeature,
  technicalFeatureMatchesBars,
  type TechnicalMarketFeature,
} from '../market-data/features/technical-contract'
import { isUtcSourceTimestamp } from '../schemas'

const PriceComparisonSchema = Schema.Literals([
  'FAR_BELOW',
  'BELOW',
  'SLIGHTLY_BELOW',
  'AT',
  'SLIGHTLY_ABOVE',
  'ABOVE',
  'FAR_ABOVE',
  'WARMING',
  'GAP',
  'UNAVAILABLE',
])
const VwapComparisonSchema = Schema.Literals([
  'FAR_BELOW',
  'BELOW',
  'SLIGHTLY_BELOW',
  'AT',
  'SLIGHTLY_ABOVE',
  'ABOVE',
  'FAR_ABOVE',
  'SOURCE_MISSING',
  'ZERO_VOLUME',
  'WARMING',
  'GAP',
  'UNAVAILABLE',
])
const WeightedComparisonSchema = Schema.Literals([
  'FAR_BELOW',
  'BELOW',
  'SLIGHTLY_BELOW',
  'AT',
  'SLIGHTLY_ABOVE',
  'ABOVE',
  'FAR_ABOVE',
  'ZERO_VOLUME',
  'WARMING',
  'GAP',
  'UNAVAILABLE',
])
const SignedLevelSchema = Schema.Literals([
  'STRONGLY_NEGATIVE',
  'NEGATIVE',
  'SLIGHTLY_NEGATIVE',
  'FLAT',
  'SLIGHTLY_POSITIVE',
  'POSITIVE',
  'STRONGLY_POSITIVE',
  'WARMING',
  'GAP',
  'UNAVAILABLE',
])
const ReturnBucketSchema = Schema.Literals([
  'FAR_DOWN',
  'DOWN',
  'SLIGHTLY_DOWN',
  'FLAT',
  'SLIGHTLY_UP',
  'UP',
  'FAR_UP',
  'WARMING',
  'GAP',
  'UNAVAILABLE',
])
const LookbackReturnBucketSchema = Schema.Literals([
  'FAR_DOWN',
  'DOWN',
  'SLIGHTLY_DOWN',
  'FLAT',
  'SLIGHTLY_UP',
  'UP',
  'FAR_UP',
  'GAP',
  'UNAVAILABLE',
])
const QuoteVsCloseSchema = Schema.Literals([
  'FAR_BELOW',
  'BELOW',
  'SLIGHTLY_BELOW',
  'AT',
  'SLIGHTLY_ABOVE',
  'ABOVE',
  'FAR_ABOVE',
  'UNAVAILABLE',
])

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
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  closeVsBollingerMiddle: PriceComparisonSchema,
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
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  bollingerBandwidth: Schema.Literals([
    'ZERO_FLAT',
    'TIGHT_SQUEEZE',
    'NORMAL',
    'WIDE',
    'EXTREME_WIDE',
    'WARMING',
    'GAP',
    'UNAVAILABLE',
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
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  recentFiveMinuteReturn: ReturnBucketSchema,
  lookbackReturn: LookbackReturnBucketSchema,
  lookbackPathEfficiency: Schema.Literals([
    'CHOPPY',
    'MIXED',
    'ORDERLY',
    'CLEAN_TREND',
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  sessionRangeLocation: Schema.Literals([
    'AT_LOW',
    'LOWER_THIRD',
    'MIDDLE',
    'UPPER_THIRD',
    'AT_HIGH',
    'FLAT_RANGE',
    'GAP',
    'UNAVAILABLE',
  ]),
  observedSpread: Schema.Literals(['TIGHT', 'NORMAL', 'MODERATE', 'WIDE', 'VERY_WIDE', 'UNAVAILABLE']),
  executionSideDepth: Schema.Literals(['THIN', 'LIGHT', 'MODERATE', 'DEEP', 'VERY_DEEP', 'UNAVAILABLE']),
  quoteDepthBalance: Schema.Literals(['HEAVY_BID', 'BID_LEAN', 'BALANCED', 'ASK_LEAN', 'HEAVY_ASK', 'UNAVAILABLE']),
  quoteVsLastClose: QuoteVsCloseSchema,
  recentVolumeVsPrior: Schema.Literals([
    'DRY',
    'LIGHT',
    'NORMAL',
    'ELEVATED',
    'SURGE',
    'ZERO_VOLUME',
    'WARMING',
    'GAP',
    'UNAVAILABLE',
  ]),
  sessionRelativeVolume: Schema.Literals(['DRY', 'LIGHT', 'NORMAL', 'ELEVATED', 'SURGE', 'ZERO_VOLUME', 'UNAVAILABLE']),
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

export interface ObservedMarketBarContextInput {
  readonly recentFiveMinuteReturnBps: number | null
  readonly recentFiveMinuteReturnStatus: 'READY' | 'WARMING' | 'GAP'
  readonly lookbackReturnBps: number | null
  readonly lookbackReturnStatus: 'READY' | 'GAP'
  readonly lookbackPathEfficiency: number | null
  readonly lookbackPathEfficiencyStatus: 'READY' | 'WARMING' | 'GAP'
  readonly sessionRangeLocation: number | null
  readonly sessionRangeStatus: 'READY' | 'FLAT_RANGE' | 'GAP'
  readonly recentFiveMinuteAvgVolume: number | null
  readonly priorSessionAvgVolume: number | null
  readonly recentVolumeStatus: 'READY' | 'WARMING' | 'GAP'
  readonly sessionAvgDollarVolumePerMinute: number | null
  readonly historicalAvgDollarVolumePerMinute: number | null
}

type TechnicalValues = TechnicalMarketFeature['material']['values']
type Scalar = TechnicalValues['ema12PriceMicros']
type NonReadyStatus = 'UNAVAILABLE' | 'GAP' | 'SOURCE_MISSING' | 'ZERO_VOLUME' | 'WARMING'

const TECHNICAL_KEYS: readonly (keyof TechnicalValues)[] = [
  'ema12PriceMicros',
  'ema26PriceMicros',
  'macdPriceMicros',
  'macdSignalPriceMicros',
  'macdHistogramPriceMicros',
  'rsi14Micros',
  'bollingerMiddlePriceMicros',
  'bollingerUpperPriceMicros',
  'bollingerLowerPriceMicros',
  'weightedClose5mPriceMicros',
  'weightedCloseSessionPriceMicros',
  'vwap5mPriceMicros',
  'vwapSessionPriceMicros',
  'realizedVolatility60ReturnsPpm',
]

const STATUS_PRIORITY: Readonly<Record<NonReadyStatus, number>> = {
  UNAVAILABLE: 5,
  GAP: 4,
  SOURCE_MISSING: 3,
  ZERO_VOLUME: 2,
  WARMING: 1,
}

const readScalar = (
  scalar: Scalar | undefined,
): { readonly ok: true; readonly value: bigint } | { readonly ok: false; readonly status: NonReadyStatus } => {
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
  let chosen: NonReadyStatus = 'WARMING'
  let maxPriority = 0
  for (const status of statuses) {
    const p = STATUS_PRIORITY[status]
    if (p > maxPriority) {
      maxPriority = p
      chosen = status
    }
  }
  return maxPriority === 0 ? 'UNAVAILABLE' : chosen
}

const toPriceNonReady = (status: NonReadyStatus): 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'WARMING' || status === 'GAP' ? status : 'UNAVAILABLE'

const toWeightedNonReady = (status: NonReadyStatus): 'ZERO_VOLUME' | 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'ZERO_VOLUME' || status === 'WARMING' || status === 'GAP' ? status : 'UNAVAILABLE'

const toVwapNonReady = (status: NonReadyStatus): 'SOURCE_MISSING' | 'ZERO_VOLUME' | 'WARMING' | 'GAP' | 'UNAVAILABLE' =>
  status === 'SOURCE_MISSING' || status === 'ZERO_VOLUME' || status === 'WARMING' || status === 'GAP'
    ? status
    : 'UNAVAILABLE'

const absBigInt = (x: bigint): bigint => (x < 0n ? -x : x)

const comparePriceMicros = (
  left: bigint,
  right: bigint,
  denom: bigint,
  mildBps: bigint,
  strongBps: bigint,
): 'FAR_BELOW' | 'BELOW' | 'SLIGHTLY_BELOW' | 'AT' | 'SLIGHTLY_ABOVE' | 'ABOVE' | 'FAR_ABOVE' | 'UNAVAILABLE' => {
  if (denom <= 0n) return 'UNAVAILABLE'
  const delta = left - right
  if (delta === 0n) return 'AT'
  const scaled = absBigInt(delta) * 10_000n
  if (delta > 0n) {
    if (scaled < mildBps * denom) return 'SLIGHTLY_ABOVE'
    if (scaled < strongBps * denom) return 'ABOVE'
    return 'FAR_ABOVE'
  }
  if (scaled < mildBps * denom) return 'SLIGHTLY_BELOW'
  if (scaled < strongBps * denom) return 'BELOW'
  return 'FAR_BELOW'
}

const compareSignedLevel = (
  value: bigint,
  denom: bigint,
  mildBps: bigint,
  strongBps: bigint,
):
  | 'STRONGLY_NEGATIVE'
  | 'NEGATIVE'
  | 'SLIGHTLY_NEGATIVE'
  | 'FLAT'
  | 'SLIGHTLY_POSITIVE'
  | 'POSITIVE'
  | 'STRONGLY_POSITIVE'
  | 'UNAVAILABLE' => {
  if (denom <= 0n) return 'UNAVAILABLE'
  if (value === 0n) return 'FLAT'
  const scaled = absBigInt(value) * 10_000n
  if (value > 0n) {
    if (scaled < mildBps * denom) return 'SLIGHTLY_POSITIVE'
    if (scaled < strongBps * denom) return 'POSITIVE'
    return 'STRONGLY_POSITIVE'
  }
  if (scaled < mildBps * denom) return 'SLIGHTLY_NEGATIVE'
  if (scaled < strongBps * denom) return 'NEGATIVE'
  return 'STRONGLY_NEGATIVE'
}

const technicalAvailabilityOf = (values: TechnicalValues | undefined): ObservedMarket['technicalAvailability'] => {
  if (values === undefined) return 'MISSING'
  let ready = 0
  let gap = 0
  let warming = 0
  let otherMissing = 0
  for (const key of TECHNICAL_KEYS) {
    const parsed = readScalar(values[key])
    if (parsed.ok) {
      ready += 1
    } else if (parsed.status === 'GAP') {
      gap += 1
    } else if (parsed.status === 'WARMING') {
      warming += 1
    } else {
      otherMissing += 1
    }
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

const classifyBollingerBands = (
  close: bigint,
  lowerScalar: Scalar | undefined,
  middleScalar: Scalar | undefined,
  upperScalar: Scalar | undefined,
): ObservedMarket['closeVsBollingerBands'] => {
  const lower = readScalar(lowerScalar)
  const middle = readScalar(middleScalar)
  const upper = readScalar(upperScalar)
  const missing: NonReadyStatus[] = []
  if (!lower.ok) missing.push(lower.status)
  if (!middle.ok) missing.push(middle.status)
  if (!upper.ok) missing.push(upper.status)
  if (missing.length > 0) return toPriceNonReady(combineNonReady(missing))
  const lo = lower.ok ? lower.value : 0n
  const mid = middle.ok ? middle.value : 0n
  const hi = upper.ok ? upper.value : 0n
  if (lo > mid || mid > hi || lo > hi) return 'UNAVAILABLE'
  if (close < lo) {
    if (lo <= 0n) return 'BELOW_LOWER'
    return (lo - close) * 10_000n >= 15n * lo ? 'FAR_BELOW_LOWER' : 'BELOW_LOWER'
  }
  if (close > hi) {
    if (hi <= 0n) return 'ABOVE_UPPER'
    return (close - hi) * 10_000n >= 15n * hi ? 'FAR_ABOVE_UPPER' : 'ABOVE_UPPER'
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
  lowerScalar: Scalar | undefined,
  middleScalar: Scalar | undefined,
  upperScalar: Scalar | undefined,
): ObservedMarket['bollingerBandwidth'] => {
  const lower = readScalar(lowerScalar)
  const middle = readScalar(middleScalar)
  const upper = readScalar(upperScalar)
  const missing: NonReadyStatus[] = []
  if (!lower.ok) missing.push(lower.status)
  if (!middle.ok) missing.push(middle.status)
  if (!upper.ok) missing.push(upper.status)
  if (missing.length > 0) return toPriceNonReady(combineNonReady(missing))
  const lo = lower.ok ? lower.value : 0n
  const mid = middle.ok ? middle.value : 0n
  const hi = upper.ok ? upper.value : 0n
  if (mid <= 0n || lo > mid || mid > hi || lo > hi) return 'UNAVAILABLE'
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

const classifyReturnBps = (
  bps: number | null,
): 'FAR_DOWN' | 'DOWN' | 'SLIGHTLY_DOWN' | 'FLAT' | 'SLIGHTLY_UP' | 'UP' | 'FAR_UP' | 'UNAVAILABLE' => {
  if (bps === null || !Number.isFinite(bps)) return 'UNAVAILABLE'
  if (bps === 0) return 'FLAT'
  if (bps > 0) {
    if (bps < 15) return 'SLIGHTLY_UP'
    if (bps < 40) return 'UP'
    return 'FAR_UP'
  }
  if (bps > -15) return 'SLIGHTLY_DOWN'
  if (bps > -40) return 'DOWN'
  return 'FAR_DOWN'
}

const classifyVolumeRatio = (
  observed: number | null,
  reference: number | null,
): 'DRY' | 'LIGHT' | 'NORMAL' | 'ELEVATED' | 'SURGE' | 'ZERO_VOLUME' | 'UNAVAILABLE' => {
  if (observed === null || reference === null || !Number.isFinite(observed) || !Number.isFinite(reference)) {
    return 'UNAVAILABLE'
  }
  if (observed < 0 || reference <= 0) return 'UNAVAILABLE'
  if (observed === 0) return 'ZERO_VOLUME'
  const ratio = observed / reference
  if (!Number.isFinite(ratio)) return 'UNAVAILABLE'
  if (ratio < 0.5) return 'DRY'
  if (ratio < 0.85) return 'LIGHT'
  if (ratio <= 1.25) return 'NORMAL'
  if (ratio <= 2.0) return 'ELEVATED'
  return 'SURGE'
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
  if (quote.maximumQuoteAgeMs !== undefined) {
    if (
      !Number.isFinite(quote.maximumQuoteAgeMs) ||
      quote.maximumQuoteAgeMs < 0 ||
      quote.ageMs > quote.maximumQuoteAgeMs
    ) {
      return false
    }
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
  const endBar = barsByMinute.get(signalMinute)

  let recentFiveMinuteReturnBps: number | null = null
  let recentFiveMinuteReturnStatus: ObservedMarketBarContextInput['recentFiveMinuteReturnStatus'] = 'GAP'
  if (signalMinute < 5) {
    recentFiveMinuteReturnStatus = 'WARMING'
  } else {
    const refBar = barsByMinute.get(signalMinute - 5)
    if (
      endBar !== undefined &&
      refBar !== undefined &&
      Number.isFinite(endBar.close) &&
      endBar.close > 0 &&
      Number.isFinite(refBar.close) &&
      refBar.close > 0
    ) {
      const ret = (endBar.close / refBar.close - 1) * 10_000
      if (Number.isFinite(ret)) {
        recentFiveMinuteReturnBps = ret
        recentFiveMinuteReturnStatus = 'READY'
      }
    }
  }

  let lookbackReturnBps: number | null = null
  let lookbackReturnStatus: ObservedMarketBarContextInput['lookbackReturnStatus'] = 'GAP'
  const startBar = barsByMinute.get(lookbackStartMinute)
  if (
    lookbackStartMinute >= 0 &&
    lookbackStartMinute <= signalMinute &&
    startBar !== undefined &&
    endBar !== undefined &&
    Number.isFinite(startBar.close) &&
    startBar.close > 0 &&
    Number.isFinite(endBar.close) &&
    endBar.close > 0
  ) {
    const ret = (endBar.close / startBar.close - 1) * 10_000
    if (Number.isFinite(ret)) {
      lookbackReturnBps = ret
      lookbackReturnStatus = 'READY'
    }
  }

  let lookbackPathEfficiency: number | null = null
  let lookbackPathEfficiencyStatus: ObservedMarketBarContextInput['lookbackPathEfficiencyStatus'] = 'GAP'
  const lookbackSpan = signalMinute - lookbackStartMinute + 1
  if (lookbackSpan < 3) {
    lookbackPathEfficiencyStatus = 'WARMING'
  } else if (startBar !== undefined && endBar !== undefined) {
    const closes: number[] = []
    let valid = true
    for (let m = lookbackStartMinute; m <= signalMinute; m++) {
      const bar = barsByMinute.get(m)
      if (bar === undefined) continue
      if (!Number.isFinite(bar.close) || bar.close <= 0) {
        valid = false
        break
      }
      closes.push(bar.close)
    }
    const minBars = Math.max(3, Math.ceil(lookbackSpan / 2))
    if (valid && closes.length >= minBars) {
      let path = 0
      for (let i = 1; i < closes.length; i++) {
        path += Math.abs(closes[i]! - closes[i - 1]!)
      }
      const eff = path > 0 ? Math.abs(closes.at(-1)! - closes[0]!) / path : 0
      if (Number.isFinite(eff)) {
        lookbackPathEfficiency = eff
        lookbackPathEfficiencyStatus = 'READY'
      }
    }
  }

  let sessionRangeLocation: number | null = null
  let sessionRangeStatus: ObservedMarketBarContextInput['sessionRangeStatus'] = 'GAP'
  let sessionHigh = -Infinity
  let sessionLow = Infinity
  let sessionBars = 0
  let totalDollarVolume = 0
  let validSession = endBar !== undefined && Number.isFinite(endBar.close) && endBar.close > 0
  for (let m = 0; m <= signalMinute; m++) {
    const bar = barsByMinute.get(m)
    if (bar === undefined) continue
    if (
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close) ||
      bar.high < bar.low ||
      bar.low <= 0 ||
      bar.close <= 0 ||
      !Number.isFinite(bar.volume) ||
      bar.volume < 0
    ) {
      validSession = false
      break
    }
    sessionBars += 1
    if (bar.high > sessionHigh) sessionHigh = bar.high
    if (bar.low < sessionLow) sessionLow = bar.low
    totalDollarVolume += bar.close * bar.volume
  }
  if (validSession && sessionBars > 0 && endBar !== undefined && sessionHigh >= sessionLow) {
    if (sessionHigh === sessionLow) {
      sessionRangeStatus = 'FLAT_RANGE'
    } else {
      const rawLoc = (endBar.close - sessionLow) / (sessionHigh - sessionLow)
      if (Number.isFinite(rawLoc)) {
        sessionRangeLocation = Math.min(1, Math.max(0, rawLoc))
        sessionRangeStatus = 'READY'
      }
    }
  }

  let recentFiveMinuteAvgVolume: number | null = null
  let priorSessionAvgVolume: number | null = null
  let recentVolumeStatus: ObservedMarketBarContextInput['recentVolumeStatus'] = 'GAP'
  if (signalMinute < 5) {
    recentVolumeStatus = 'WARMING'
  } else {
    let recentVol = 0
    let recentCount = 0
    let priorVol = 0
    let priorCount = 0
    let volValid = true
    for (let m = 0; m <= signalMinute; m++) {
      const bar = barsByMinute.get(m)
      if (bar === undefined) continue
      if (!Number.isFinite(bar.volume) || bar.volume < 0) {
        volValid = false
        break
      }
      if (m >= signalMinute - 4) {
        recentVol += bar.volume
        recentCount += 1
      } else {
        priorVol += bar.volume
        priorCount += 1
      }
    }
    if (volValid && recentCount === 5 && priorCount > 0) {
      recentFiveMinuteAvgVolume = recentVol / recentCount
      priorSessionAvgVolume = priorVol / priorCount
      recentVolumeStatus = 'READY'
    }
  }

  const sessionAvgDollarVolumePerMinute =
    validSession && sessionBars > 0 && Number.isFinite(totalDollarVolume) ? totalDollarVolume / sessionBars : null
  const historicalAvgDollarVolumePerMinute =
    Number.isFinite(totalSessionMinutes) && totalSessionMinutes > 0 && Number.isFinite(dvol10Usd) && dvol10Usd > 0
      ? dvol10Usd / totalSessionMinutes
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
    recentFiveMinuteAvgVolume,
    priorSessionAvgVolume,
    recentVolumeStatus,
    sessionAvgDollarVolumePerMinute,
    historicalAvgDollarVolumePerMinute,
  }
}

const parseUtcNanos = (value: string): bigint | null => {
  if (!isUtcSourceTimestamp(value)) return null
  if (!isCanonicalIntradaySecond(value.slice(0, 19))) return null
  return intradayInstantNanos(value)
}

const barCloseToMicros = (value: number): bigint | null => {
  if (!Number.isFinite(value) || value <= 0) return null
  const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'half-ceil' })
  const micros = BigDecimal.scale(rounded, 6).value
  return micros > 0n ? micros : null
}

interface ObservedMarketInput {
  readonly technical: TechnicalMarketFeature | undefined
  readonly technicalAvailableAtMs?: number | undefined
  readonly symbol: string
  readonly sessionDate?: string | undefined
  readonly windowStartMs?: number | undefined
  readonly windowEndMs: number
  readonly observedAt?: string | undefined
  readonly observedAtMs: number
  readonly lastBarAtMs: number
  readonly lastCloseMicros: bigint
  readonly hasMinuteGaps: boolean
  readonly bars?: readonly IntradayBar[] | undefined
  readonly side?: 'LONG' | 'SHORT'
  readonly quote?: ObservedMarketQuoteInput
  readonly barContext?: ObservedMarketBarContextInput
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
    if (Result.isFailure(matched) || !matched.success) {
      return undefined
    }
    if (lastBar === undefined || barCloseToMicros(lastBar.close) !== lastCloseMicros) {
      return undefined
    }
  }
  return verified
}
/** Encode comparisons only after verifying the feature, observation clock and source bars. */
export const observedMarketForCandidate = (input: ObservedMarketInput): ObservedMarket => {
  const { windowEndMs, observedAtMs, lastBarAtMs, lastCloseMicros, barContext } = input
  const technical = verifiedTechnical(input)
  const gap =
    input.hasMinuteGaps ||
    (technical !== undefined &&
      technical.material.inputs.length * 60_000 !== windowEndMs - technical.material.windowStartMs)
  const raw = technical?.material.values
  const missing = { status: TechnicalReadiness.Gap, value: null } as const
  // Rolling values with a complete tail can survive earlier gaps. Recursive and full-session values cannot.
  const values =
    !gap || raw === undefined
      ? raw
      : {
          ...raw,
          ema12PriceMicros: missing,
          ema26PriceMicros: missing,
          macdPriceMicros: missing,
          macdSignalPriceMicros: missing,
          macdHistogramPriceMicros: missing,
          rsi14Micros: missing,
          weightedCloseSessionPriceMicros: missing,
          vwapSessionPriceMicros: missing,
        }
  const barIsCurrent =
    Number.isFinite(windowEndMs) &&
    Number.isFinite(observedAtMs) &&
    Number.isFinite(lastBarAtMs) &&
    windowEndMs <= observedAtMs &&
    lastBarAtMs + 60_000 === windowEndMs &&
    lastCloseMicros > 0n
  const compareClose = (scalar: Scalar | undefined) => {
    const parsed = readScalar(scalar)
    if (!parsed.ok) return parsed
    return { ok: true as const, value: comparePriceMicros(lastCloseMicros, parsed.value, parsed.value, 15n, 40n) }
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
    const missing: NonReadyStatus[] = []
    if (!left.ok) missing.push(left.status)
    if (!right.ok) missing.push(right.status)
    if (missing.length > 0) return { ok: false as const, status: combineNonReady(missing) }
    const lVal = left.ok ? left.value : 0n
    const rVal = right.ok ? right.value : 0n
    return { ok: true as const, value: comparePriceMicros(lVal, rVal, denomOverride ?? rVal, mild, strong) }
  }

  const closeFast = compareClose(values?.ema12PriceMicros)
  const closeSlow = compareClose(values?.ema26PriceMicros)
  const fastSlow = comparePair(values?.ema12PriceMicros, values?.ema26PriceMicros)
  const macdRaw = readScalar(values?.macdPriceMicros)
  const macdSig = comparePair(values?.macdPriceMicros, values?.macdSignalPriceMicros, lastCloseMicros, 2n, 8n)
  const macdHistRaw = readScalar(values?.macdHistogramPriceMicros)
  const closeBbMid = compareClose(values?.bollingerMiddlePriceMicros)
  const closeVwap5m = compareClose(values?.vwap5mPriceMicros)
  const closeVwapSession = compareClose(values?.vwapSessionPriceMicros)
  const vwap5mSession = comparePair(values?.vwap5mPriceMicros, values?.vwapSessionPriceMicros)
  const closeWc5m = compareClose(values?.weightedClose5mPriceMicros)
  const closeWcSession = compareClose(values?.weightedCloseSessionPriceMicros)

  const quoteValid = isValidQuote(input.quote, input.symbol)
  const validQuote = quoteValid ? input.quote : undefined
  const midPrice = validQuote === undefined ? Number.NaN : 0.5 * (validQuote.bidPrice + validQuote.askPrice)
  const spreadBps =
    validQuote === undefined || !Number.isFinite(midPrice) || midPrice <= 0
      ? Number.NaN
      : ((validQuote.askPrice - validQuote.bidPrice) / midPrice) * 10_000
  const bidNotional = validQuote === undefined ? Number.NaN : validQuote.bidPrice * validQuote.bidSize
  const askNotional = validQuote === undefined ? Number.NaN : validQuote.askPrice * validQuote.askSize
  const sideNotional = validQuote === undefined ? Number.NaN : input.side === 'SHORT' ? bidNotional : askNotional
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
    closeVsBollingerMiddle: closeBbMid.ok ? closeBbMid.value : toPriceNonReady(closeBbMid.status),
    closeVsBollingerBands:
      values === undefined
        ? 'UNAVAILABLE'
        : classifyBollingerBands(
            lastCloseMicros,
            values.bollingerLowerPriceMicros,
            values.bollingerMiddlePriceMicros,
            values.bollingerUpperPriceMicros,
          ),
    bollingerBandwidth:
      values === undefined
        ? 'UNAVAILABLE'
        : classifyBollingerBandwidth(
            values.bollingerLowerPriceMicros,
            values.bollingerMiddlePriceMicros,
            values.bollingerUpperPriceMicros,
          ),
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
          ? barContext.sessionRangeLocation === null || !Number.isFinite(barContext.sessionRangeLocation)
            ? 'UNAVAILABLE'
            : barContext.sessionRangeLocation <= 0.1
              ? 'AT_LOW'
              : barContext.sessionRangeLocation <= 0.35
                ? 'LOWER_THIRD'
                : barContext.sessionRangeLocation < 0.65
                  ? 'MIDDLE'
                  : barContext.sessionRangeLocation < 0.9
                    ? 'UPPER_THIRD'
                    : 'AT_HIGH'
          : barContext.sessionRangeStatus,
    observedSpread: classifySpreadBps(spreadBps),
    executionSideDepth: classifyDepthUsd(sideNotional),
    quoteDepthBalance: classifyDepthBalance(bidNotional, askNotional),
    quoteVsLastClose:
      midMicros === null ? 'UNAVAILABLE' : comparePriceMicros(midMicros, lastCloseMicros, lastCloseMicros, 8n, 25n),
    recentVolumeVsPrior:
      barContext === undefined
        ? 'UNAVAILABLE'
        : barContext.recentVolumeStatus === 'READY'
          ? classifyVolumeRatio(barContext.recentFiveMinuteAvgVolume, barContext.priorSessionAvgVolume)
          : barContext.recentVolumeStatus,
    sessionRelativeVolume:
      barContext === undefined
        ? 'UNAVAILABLE'
        : classifyVolumeRatio(
            barContext.sessionAvgDollarVolumePerMinute,
            barContext.historicalAvgDollarVolumePerMinute,
          ),
  }
}
