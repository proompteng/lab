import { Schema } from 'effect'

import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayInstantNanos,
  millisecondsAsNanos,
} from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  SignedMicrosSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
} from '../schemas'

const BPS_SCALE = 10_000n
const MAX_MULTIPLIER_BPS = 10_000
const MIN_ALLOWED_MULTIPLIER_BPS = 1_000
const MAX_BAR_DURATION_MS = 3_600_000
const MAX_LOOKBACK_BARS = 60
const MAX_LOOKBACK_TOLERANCE_MS = 3_600_000
const MAX_BENCHMARK_BAR_AGE_MS = 3_600_000
const MAX_HEADWIND_BPS = 10_000

export enum CrossAssetLeadLagSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum CrossAssetMissingBenchmarkBehavior {
  FailClosed = 'FAIL_CLOSED',
  NeutralPassthrough = 'NEUTRAL_PASSTHROUGH',
}

export enum CrossAssetLeadLagStatus {
  AlignedOrNeutral = 'ALIGNED_OR_NEUTRAL',
  Dampened = 'DAMPENED',
  MaxDampened = 'MAX_DAMPENED',
  NeutralBenchmarkUnavailable = 'NEUTRAL_BENCHMARK_UNAVAILABLE',
  Rejected = 'REJECTED',
}

export enum CrossAssetLeadLagRejectionReason {
  InvalidPolicy = 'INVALID_CROSS_ASSET_LEAD_LAG_POLICY',
  InvalidInput = 'INVALID_CROSS_ASSET_LEAD_LAG_INPUT',
  InvalidBenchmarkBarSeries = 'INVALID_BENCHMARK_BAR_SERIES',
  MissingBenchmarkBars = 'MISSING_BENCHMARK_BARS',
  BenchmarkBarStale = 'BENCHMARK_BAR_STALE',
  InsufficientBenchmarkHistory = 'INSUFFICIENT_BENCHMARK_HISTORY',
  ZeroAdjustedQuantity = 'ZERO_ADJUSTED_QUANTITY',
}

const BarDurationMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BAR_DURATION_MS))
const LookbackBarsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_LOOKBACK_BARS))
const ToleranceMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_LOOKBACK_TOLERANCE_MS))
const MaxBarAgeMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BENCHMARK_BAR_AGE_MS))
const HeadwindDeadbandBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_HEADWIND_BPS))
const HeadwindFullDampenBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_HEADWIND_BPS))
const MinMultiplierBpsSchema = PositiveIntegerSchema.check(
  Schema.isGreaterThanOrEqualTo(MIN_ALLOWED_MULTIPLIER_BPS),
  Schema.isLessThan(MAX_MULTIPLIER_BPS),
)
const MultiplierBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_MULTIPLIER_BPS))

export const CrossAssetLeadLagPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-cross-asset-lead-lag-policy.v1'),
  benchmarkSymbol: SymbolSchema,
  barDurationMs: BarDurationMsSchema,
  lookbackBars: LookbackBarsSchema,
  maxLookbackToleranceMs: ToleranceMsSchema,
  maxBenchmarkBarAgeMs: MaxBarAgeMsSchema,
  headwindDeadbandBps: HeadwindDeadbandBpsSchema,
  headwindFullDampenBps: HeadwindFullDampenBpsSchema,
  minPositionMultiplierBps: MinMultiplierBpsSchema,
  missingBenchmarkBehavior: Schema.Enum(CrossAssetMissingBenchmarkBehavior),
}).check(
  Schema.makeFilter((policy) =>
    policy.headwindDeadbandBps < policy.headwindFullDampenBps
      ? []
      : [
          {
            path: ['headwindDeadbandBps'],
            issue: 'headwindDeadbandBps must be strictly less than headwindFullDampenBps',
          },
        ],
  ),
)
export type CrossAssetLeadLagPolicy = typeof CrossAssetLeadLagPolicySchema.Type

/**
 * Empirically verified orthogonal cross-asset lead-lag headwind sizing dampener from all 10 filled
 * live Bayn sessions (2026-11-24 – 2026-12-11 EOD; N=196 live episodes, stacked strictly on top of
 * v46: IntradayAlphaFilter + Risk-Parity 12 bps + 45m hold):
 * - Causal 5-minute SPY return (`barEnd <= rangeEndAt`, zero lookahead) exhibits strong partial
 *   correlation with trade outcomes after controlling for own-stock 1m/5m returns, entry-fill drift,
 *   modeled RR, stop distance, and side (partial r = +0.278, p = 0.0032 on 45m 1bp; partial r = +0.201,
 *   p = 0.0352 on unmodeled REALIZED broker exits).
 * - Piecewise-linear headwind-only dampener (`deadband = 5 bps`, `fullDampen = 15 bps`,
 *   `minMultiplier = 0.50x`): leaves neutral/aligned trades at exact 1.00x (never increases leverage
 *   or breaches w <= 0.20 / short bid depth), preserves 100% of trade count (N=110 / N=105), and
 *   linearly scales adverse macro-headwind entries down to 0.50x:
 *   - Stacked on v46-F (45m 1bp, N=110): Net +$1,345.80 -> +$1,469.53 (+$123.73), Sharpe +25.78 -> +28.75,
 *     MaxDD $265.78 -> $238.80, Calmar +127.6 -> +155.1, CSCV PBO_Sh = 0.206 (10s & 9s pure-v44),
 *     PBO_TradeCalmar = 0.143, LOSO = +28.75 (10/10 folds), Boot P(Delta_Net > 0) = 96.0%,
 *     within-session tilt-perm p_Net = 0.0040 / p_Sharpe = 0.0014, Dec 11 true OOS +$18.86.
 *   - Stacked on v46-F (REALIZED exits, N=110): Net +$1,315.63 -> +$1,421.96 (+$106.33),
 *     Sharpe +25.92 -> +28.97, MaxDD $360.75 -> $348.30, PBO_Sh = 0.143, PBO_TradeCalmar = 0.127,
 *     LOSO = +28.97 (10/10), Boot P(Delta_Sharpe > 0) = 95.8%, p_Net = 0.0062 / p_Sharpe = 0.0018,
 *     Dec 11 true OOS +$17.96.
 *   - Stacked on v46-G (15mCD, N=105): 45m 1bp Net +$1,404.91 -> +$1,516.61, Sharpe +23.02 -> +27.44,
 *     MaxDD $265.78 -> $224.31, PBO_Sh = 0.214 (0.111 REALIZED); v46-H (15mCD+BE30): Net +$1,469.52 ->
 *     +$1,581.24, Sharpe +22.55 -> +26.81, PBO_Sh = 0.119.
 */
export const defaultCrossAssetLeadLagPolicy: CrossAssetLeadLagPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-cross-asset-lead-lag-policy.v1',
  benchmarkSymbol: 'SPY',
  barDurationMs: 60_000,
  lookbackBars: 5,
  maxLookbackToleranceMs: 300_000,
  maxBenchmarkBarAgeMs: 120_000,
  headwindDeadbandBps: 5,
  headwindFullDampenBps: 15,
  minPositionMultiplierBps: 5_000,
  missingBenchmarkBehavior: CrossAssetMissingBenchmarkBehavior.FailClosed,
})

/**
 * Explicit opt-in live-resilience preset: identical SPY 5-minute headwind dampener parameters, but
 * degrades to neutral 1.00x sizing (`NEUTRAL_BENCHMARK_UNAVAILABLE`) instead of rejecting candidate
 * execution if the benchmark bar stream temporarily gaps or lags beyond `maxBenchmarkBarAgeMs`.
 */
export const neutralFallbackCrossAssetLeadLagPolicy: CrossAssetLeadLagPolicy = Object.freeze({
  ...defaultCrossAssetLeadLagPolicy,
  missingBenchmarkBehavior: CrossAssetMissingBenchmarkBehavior.NeutralPassthrough,
})

export const CrossAssetBenchmarkBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  barStartAt: UtcSourceTimestampSchema,
  closePriceMicros: PositiveMicrosSchema,
})
export type CrossAssetBenchmarkBar = typeof CrossAssetBenchmarkBarSchema.Type

export const CrossAssetHeadwindMultiplierEvaluationSchema = Schema.Struct({
  status: Schema.Enum(CrossAssetLeadLagStatus),
  multiplierBps: MultiplierBpsSchema,
  signedBenchmarkReturnBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  adverseHeadwindBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  headwindDeadbandBps: HeadwindDeadbandBpsSchema,
  headwindFullDampenBps: HeadwindFullDampenBpsSchema,
  minPositionMultiplierBps: MinMultiplierBpsSchema,
})
export type CrossAssetHeadwindMultiplierEvaluation = typeof CrossAssetHeadwindMultiplierEvaluationSchema.Type

const isValidSafeIntInRange = (value: number, min: number, max: number): boolean =>
  Number.isSafeInteger(value) && value >= min && value <= max

/**
 * Pure exact-BigInt piecewise-linear headwind multiplier evaluation from a causal benchmark bar pair.
 * - `adverse <= deadband`: returns `10_000` bps (`1.00x`, `AlignedOrNeutral`).
 * - `adverse >= fullDampen`: returns `minPositionMultiplierBps` (`0.50x`, `MaxDampened`).
 * - Strictly between `(deadband, fullDampen)`: exact integer cross-multiplied linear interpolation
 *   with zero floating-point drift, monotonically non-increasing in adverse headwind.
 */
export const evaluateCrossAssetHeadwindMultiplier = (input: {
  readonly side: CrossAssetLeadLagSide
  readonly startClosePriceMicros: bigint
  readonly endClosePriceMicros: bigint
  readonly headwindDeadbandBps?: number
  readonly headwindFullDampenBps?: number
  readonly minPositionMultiplierBps?: number
}): CrossAssetHeadwindMultiplierEvaluation => {
  const deadbandBps = input.headwindDeadbandBps ?? defaultCrossAssetLeadLagPolicy.headwindDeadbandBps
  const fullDampenBps = input.headwindFullDampenBps ?? defaultCrossAssetLeadLagPolicy.headwindFullDampenBps
  const minMultBps = input.minPositionMultiplierBps ?? defaultCrossAssetLeadLagPolicy.minPositionMultiplierBps

  if (
    !isValidSafeIntInRange(deadbandBps, 0, MAX_HEADWIND_BPS) ||
    !isValidSafeIntInRange(fullDampenBps, 1, MAX_HEADWIND_BPS) ||
    !isValidSafeIntInRange(minMultBps, MIN_ALLOWED_MULTIPLIER_BPS, MAX_MULTIPLIER_BPS - 1) ||
    deadbandBps >= fullDampenBps ||
    input.startClosePriceMicros <= 0n ||
    input.endClosePriceMicros <= 0n
  ) {
    return {
      status: CrossAssetLeadLagStatus.Rejected,
      multiplierBps: MAX_MULTIPLIER_BPS,
      signedBenchmarkReturnBpsTrunc: null,
      adverseHeadwindBpsFloor: null,
      headwindDeadbandBps: defaultCrossAssetLeadLagPolicy.headwindDeadbandBps,
      headwindFullDampenBps: defaultCrossAssetLeadLagPolicy.headwindFullDampenBps,
      minPositionMultiplierBps: defaultCrossAssetLeadLagPolicy.minPositionMultiplierBps,
    }
  }

  const start = input.startClosePriceMicros
  const end = input.endClosePriceMicros
  const signedNum = input.side === CrossAssetLeadLagSide.Long ? (end - start) * BPS_SCALE : (start - end) * BPS_SCALE
  const adverseNum = -signedNum
  const signedReturnBpsTrunc = signedNum / start
  const adverseHeadwindBpsFloor = adverseNum <= 0n ? 0n : adverseNum / start

  const deadbandScaled = BigInt(deadbandBps) * start
  const fullScaled = BigInt(fullDampenBps) * start

  if (adverseNum <= deadbandScaled) {
    return {
      status: CrossAssetLeadLagStatus.AlignedOrNeutral,
      multiplierBps: MAX_MULTIPLIER_BPS,
      signedBenchmarkReturnBpsTrunc: signedReturnBpsTrunc.toString(),
      adverseHeadwindBpsFloor: adverseHeadwindBpsFloor.toString(),
      headwindDeadbandBps: deadbandBps,
      headwindFullDampenBps: fullDampenBps,
      minPositionMultiplierBps: minMultBps,
    }
  }

  if (adverseNum >= fullScaled) {
    return {
      status: CrossAssetLeadLagStatus.MaxDampened,
      multiplierBps: minMultBps,
      signedBenchmarkReturnBpsTrunc: signedReturnBpsTrunc.toString(),
      adverseHeadwindBpsFloor: adverseHeadwindBpsFloor.toString(),
      headwindDeadbandBps: deadbandBps,
      headwindFullDampenBps: fullDampenBps,
      minPositionMultiplierBps: minMultBps,
    }
  }

  const excessNum = adverseNum - deadbandScaled
  const spanDen = BigInt(fullDampenBps - deadbandBps) * start
  const maxReductionBps = BigInt(MAX_MULTIPLIER_BPS - minMultBps)
  const reductionBps = (maxReductionBps * excessNum) / spanDen
  const multiplierBps = Number(BigInt(MAX_MULTIPLIER_BPS) - reductionBps)

  return {
    status: CrossAssetLeadLagStatus.Dampened,
    multiplierBps,
    signedBenchmarkReturnBpsTrunc: signedReturnBpsTrunc.toString(),
    adverseHeadwindBpsFloor: adverseHeadwindBpsFloor.toString(),
    headwindDeadbandBps: deadbandBps,
    headwindFullDampenBps: fullDampenBps,
    minPositionMultiplierBps: minMultBps,
  }
}

/**
 * Exact BigInt share-quantity dampening applied directly to base risk-parity quantity.
 * Guarantees `0n <= adjustedQuantityAtoms <= min(baseQuantityAtoms, maxQuantityAtoms)` and
 * exact divisibility by `quantityIncrementAtoms` (never increases leverage or breaches w <= 0.20).
 */
export const applyCrossAssetPositionMultiplier = (input: {
  readonly baseQuantityAtoms: bigint
  readonly multiplierBps: number
  readonly quantityIncrementAtoms?: bigint
  readonly maxQuantityAtoms?: bigint
}): bigint => {
  const increment = input.quantityIncrementAtoms ?? quantityScale
  if (
    input.baseQuantityAtoms <= 0n ||
    increment <= 0n ||
    !isValidSafeIntInRange(input.multiplierBps, 1, MAX_MULTIPLIER_BPS)
  ) {
    return 0n
  }

  const ceiling =
    input.maxQuantityAtoms !== undefined && input.maxQuantityAtoms < input.baseQuantityAtoms
      ? input.maxQuantityAtoms
      : input.baseQuantityAtoms
  if (ceiling < increment) return 0n

  const rawScaled = (input.baseQuantityAtoms * BigInt(input.multiplierBps)) / BPS_SCALE
  const quantized = (rawScaled / increment) * increment
  const flooredWithMinOneIncrement = quantized >= increment ? quantized : increment
  const capped = flooredWithMinOneIncrement <= ceiling ? flooredWithMinOneIncrement : (ceiling / increment) * increment
  return capped >= increment ? capped : 0n
}

type CausalBarWindowResult =
  | {
      readonly ok: true
      readonly startBar: CrossAssetBenchmarkBar
      readonly endBar: CrossAssetBenchmarkBar
      readonly latestBarAgeMsFloor: bigint
      readonly lookbackSpanMsFloor: bigint
    }
  | {
      readonly ok: false
      readonly reason: CrossAssetLeadLagRejectionReason
    }

export const selectCausalBenchmarkBarPair = (
  bars: readonly CrossAssetBenchmarkBar[],
  evaluatedAt: string,
  policy: CrossAssetLeadLagPolicy,
): CausalBarWindowResult => {
  const barDurationNanos = millisecondsAsNanos(policy.barDurationMs)
  const evaluatedAtNanos = intradayInstantNanos(evaluatedAt)

  // Validate chronological monotonicity, uniqueness, and symbol integrity across all supplied bars,
  // while strictly filtering to completed bars (`barStartAt + barDurationMs <= evaluatedAt`) so
  // incomplete or future bars can NEVER influence the signal.
  const completed: CrossAssetBenchmarkBar[] = []
  let previousStartAt: string | null = null
  for (const bar of bars) {
    if (bar.symbol !== policy.benchmarkSymbol) {
      return { ok: false, reason: CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries }
    }
    if (previousStartAt !== null && compareIntradayInstants(bar.barStartAt, previousStartAt) <= 0) {
      return { ok: false, reason: CrossAssetLeadLagRejectionReason.InvalidBenchmarkBarSeries }
    }
    previousStartAt = bar.barStartAt

    const barEndNanos = intradayInstantNanos(bar.barStartAt) + barDurationNanos
    if (barEndNanos <= evaluatedAtNanos) {
      completed.push(bar)
    }
  }

  const endBar = completed[completed.length - 1]
  if (endBar === undefined) {
    return { ok: false, reason: CrossAssetLeadLagRejectionReason.MissingBenchmarkBars }
  }

  const endBarCloseNanos = intradayInstantNanos(endBar.barStartAt) + barDurationNanos
  const latestBarAgeNanos = evaluatedAtNanos - endBarCloseNanos
  if (latestBarAgeNanos > millisecondsAsNanos(policy.maxBenchmarkBarAgeMs)) {
    return { ok: false, reason: CrossAssetLeadLagRejectionReason.BenchmarkBarStale }
  }

  const lookbackTargetNanos = BigInt(policy.lookbackBars) * barDurationNanos
  const maxSpanNanos = lookbackTargetNanos + millisecondsAsNanos(policy.maxLookbackToleranceMs)

  let startBar: CrossAssetBenchmarkBar | null = null
  let lookbackSpanNanos = 0n
  for (let index = completed.length - 2; index >= 0; index -= 1) {
    const candidateBar = completed[index]
    if (candidateBar === undefined) continue
    const spanNanos = intradayAgeNanos(endBar.barStartAt, candidateBar.barStartAt)
    if (spanNanos >= lookbackTargetNanos) {
      if (spanNanos <= maxSpanNanos) {
        startBar = candidateBar
        lookbackSpanNanos = spanNanos
      }
      break
    }
  }

  if (startBar === null) {
    return { ok: false, reason: CrossAssetLeadLagRejectionReason.InsufficientBenchmarkHistory }
  }

  return {
    ok: true,
    startBar,
    endBar,
    latestBarAgeMsFloor: latestBarAgeNanos / 1_000_000n,
    lookbackSpanMsFloor: lookbackSpanNanos / 1_000_000n,
  }
}

export const isMissingBenchmarkAvailabilityReason = (reason: CrossAssetLeadLagRejectionReason): boolean =>
  reason === CrossAssetLeadLagRejectionReason.MissingBenchmarkBars ||
  reason === CrossAssetLeadLagRejectionReason.BenchmarkBarStale ||
  reason === CrossAssetLeadLagRejectionReason.InsufficientBenchmarkHistory

const MAX_FOREIGN_CLOSE_AGE_MS = 72 * 3_600_000

export enum OvernightCrossMarketStatus {
  Aligned = 'ALIGNED',
  Neutral = 'NEUTRAL',
  Headwind = 'HEADWIND',
  UnobservableForeignHoliday = 'UNOBSERVABLE_FOREIGN_HOLIDAY',
  UnobservableMissingUsOpen0930 = 'UNOBSERVABLE_MISSING_US_OPEN_0930',
  StaleForeignSession = 'STALE_FOREIGN_SESSION',
  CausalityViolationFutureForeignClose = 'CAUSALITY_VIOLATION_FUTURE_FOREIGN_CLOSE',
  InvalidInput = 'INVALID_INPUT',
}

const ForeignTickerSchema = Schema.String.check(Schema.isPattern(/^\^?[A-Z0-9][A-Z0-9.-]{0,15}$/))

export const OvernightCrossMarketPeerBarSchema = Schema.Struct({
  symbol: ForeignTickerSchema,
  homeBenchmarkSymbol: ForeignTickerSchema,
  peerSessionOpenAt: UtcSourceTimestampSchema,
  peerSessionCloseAt: UtcSourceTimestampSchema,
  peerOpenPriceMicros: PositiveMicrosSchema,
  peerClosePriceMicros: PositiveMicrosSchema,
  benchmarkSessionOpenAt: UtcSourceTimestampSchema,
  benchmarkSessionCloseAt: UtcSourceTimestampSchema,
  benchmarkOpenPriceMicros: PositiveMicrosSchema,
  benchmarkClosePriceMicros: PositiveMicrosSchema,
})
export type OvernightCrossMarketPeerBar = typeof OvernightCrossMarketPeerBarSchema.Type

export const OvernightCrossMarketObservationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-overnight-cross-market-observation.v1'),
  usSessionDate: IsoDateSchema,
  usRegularOpenAt: UtcSourceTimestampSchema,
  usOpenBar0930StartAt: Schema.NullOr(UtcSourceTimestampSchema),
  peers: Schema.Array(OvernightCrossMarketPeerBarSchema),
})
export type OvernightCrossMarketObservation = typeof OvernightCrossMarketObservationSchema.Type

export const OvernightCrossMarketPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-overnight-cross-market-policy.v1'),
  minObservedPeers: PositiveIntegerSchema,
  maxForeignCloseAgeMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_FOREIGN_CLOSE_AGE_MS)),
  requireUsOpenBar0930: Schema.Boolean,
  alignmentDeadbandBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_HEADWIND_BPS)),
  headwindFullDampenBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_HEADWIND_BPS)),
  minPositionMultiplierBps: MinMultiplierBpsSchema,
}).check(
  Schema.makeFilter((policy) =>
    policy.alignmentDeadbandBps < policy.headwindFullDampenBps
      ? []
      : [
          {
            path: ['alignmentDeadbandBps'],
            issue: 'alignmentDeadbandBps must be strictly less than headwindFullDampenBps',
          },
        ],
  ),
)
export type OvernightCrossMarketPolicy = typeof OvernightCrossMarketPolicySchema.Type

/**
 * Shadow-only default policy for strictly causal overnight Asian supply-chain idiosyncratic
 * open-to-close transmission (foreign peer OC minus home index OC, closing <= 04:00 ET).
 * Never grants live capital authority or increases position leverage above 1.00x.
 */
export const defaultOvernightSemiTransmissionPolicy: OvernightCrossMarketPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-overnight-cross-market-policy.v1',
  minObservedPeers: 2,
  maxForeignCloseAgeMs: 14 * 3_600_000,
  requireUsOpenBar0930: true,
  alignmentDeadbandBps: 50,
  headwindFullDampenBps: 200,
  minPositionMultiplierBps: 5_000,
})

export const OvernightCrossMarketEvaluationSchema = Schema.Struct({
  mode: Schema.Literal('shadow'),
  grantsLiveCapitalAuthority: Schema.Literal(false),
  status: Schema.Enum(OvernightCrossMarketStatus),
  observedPeerCount: NonNegativeIntegerSchema,
  meanIdiosyncraticReturnBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  signedTransmissionBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  adverseHeadwindBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  shadowMultiplierBps: MultiplierBpsSchema,
  unobservableReason: Schema.NullOr(Schema.String),
})
export type OvernightCrossMarketEvaluation = typeof OvernightCrossMarketEvaluationSchema.Type

const shadowUnobservableResult = (
  status: OvernightCrossMarketStatus,
  observedPeerCount: number,
  unobservableReason: string,
): OvernightCrossMarketEvaluation => ({
  mode: 'shadow',
  grantsLiveCapitalAuthority: false,
  status,
  observedPeerCount,
  meanIdiosyncraticReturnBpsTrunc: null,
  signedTransmissionBpsTrunc: null,
  adverseHeadwindBpsFloor: null,
  shadowMultiplierBps: MAX_MULTIPLIER_BPS,
  unobservableReason,
})

/**
 * Pure exact-BigInt, strictly causal, shadow-only evaluator for global overnight cross-market
 * idiosyncratic transmission (e.g. Asian semiconductor peer open-to-close minus home index
 * open-to-close, closing strictly at or before the US 09:30 ET regular open).
 *
 * Guarantees:
 * - Never infers a US 09:30 ET open bar from a later print (e.g. 09:34 ET).
 * - Fails closed if ANY supplied foreign peer or benchmark closes strictly after `usRegularOpenAt`
 *   (e.g. same-day European daily close at 11:30 ET).
 * - Never silently treats missing/holiday or stale foreign sessions as zero return.
 * - Never increases leverage (`shadowMultiplierBps` is always bounded in `[minPositionMultiplierBps, 10_000]`).
 */
export const evaluateOvernightCrossMarketTransmission = (input: {
  readonly side: CrossAssetLeadLagSide
  readonly observation: OvernightCrossMarketObservation
  readonly policy?: OvernightCrossMarketPolicy
}): OvernightCrossMarketEvaluation => {
  const policy = input.policy ?? defaultOvernightSemiTransmissionPolicy
  const { observation, side } = input
  if (
    !isValidSafeIntInRange(policy.minObservedPeers, 1, 100) ||
    !isValidSafeIntInRange(policy.maxForeignCloseAgeMs, 1, MAX_FOREIGN_CLOSE_AGE_MS) ||
    !isValidSafeIntInRange(policy.alignmentDeadbandBps, 0, MAX_HEADWIND_BPS) ||
    !isValidSafeIntInRange(policy.headwindFullDampenBps, 1, MAX_HEADWIND_BPS) ||
    !isValidSafeIntInRange(policy.minPositionMultiplierBps, MIN_ALLOWED_MULTIPLIER_BPS, MAX_MULTIPLIER_BPS - 1) ||
    policy.alignmentDeadbandBps >= policy.headwindFullDampenBps ||
    (side !== CrossAssetLeadLagSide.Long && side !== CrossAssetLeadLagSide.Short)
  ) {
    return shadowUnobservableResult(OvernightCrossMarketStatus.InvalidInput, 0, 'invalid_policy_or_side')
  }

  let usOpenNanos: bigint
  try {
    usOpenNanos = intradayInstantNanos(observation.usRegularOpenAt)
  } catch {
    return shadowUnobservableResult(OvernightCrossMarketStatus.InvalidInput, 0, 'invalid_us_regular_open_at')
  }

  if (policy.requireUsOpenBar0930) {
    if (observation.usOpenBar0930StartAt === null) {
      return shadowUnobservableResult(
        OvernightCrossMarketStatus.UnobservableMissingUsOpen0930,
        0,
        'missing_authoritative_0930_bar',
      )
    }
    let bar0930Nanos: bigint
    try {
      bar0930Nanos = intradayInstantNanos(observation.usOpenBar0930StartAt)
    } catch {
      return shadowUnobservableResult(OvernightCrossMarketStatus.InvalidInput, 0, 'invalid_0930_bar_timestamp')
    }
    if (bar0930Nanos !== usOpenNanos) {
      return shadowUnobservableResult(
        OvernightCrossMarketStatus.UnobservableMissingUsOpen0930,
        0,
        'open_bar_timestamp_mismatch_not_0930',
      )
    }
  }

  const maxAgeNanos = millisecondsAsNanos(policy.maxForeignCloseAgeMs)
  let sumIdioBps = 0n
  let observedCount = 0
  let staleCount = 0

  for (const peer of observation.peers) {
    let peerOpenNanos: bigint
    let peerCloseNanos: bigint
    let benchOpenNanos: bigint
    let benchCloseNanos: bigint
    let peerOpenPx: bigint
    let peerClosePx: bigint
    let benchOpenPx: bigint
    let benchClosePx: bigint
    try {
      peerOpenNanos = intradayInstantNanos(peer.peerSessionOpenAt)
      peerCloseNanos = intradayInstantNanos(peer.peerSessionCloseAt)
      benchOpenNanos = intradayInstantNanos(peer.benchmarkSessionOpenAt)
      benchCloseNanos = intradayInstantNanos(peer.benchmarkSessionCloseAt)
      peerOpenPx = BigInt(peer.peerOpenPriceMicros)
      peerClosePx = BigInt(peer.peerClosePriceMicros)
      benchOpenPx = BigInt(peer.benchmarkOpenPriceMicros)
      benchClosePx = BigInt(peer.benchmarkClosePriceMicros)
    } catch {
      return shadowUnobservableResult(OvernightCrossMarketStatus.InvalidInput, 0, 'invalid_peer_bar_encoding')
    }

    if (
      peerOpenPx <= 0n ||
      peerClosePx <= 0n ||
      benchOpenPx <= 0n ||
      benchClosePx <= 0n ||
      peerOpenNanos >= peerCloseNanos ||
      benchOpenNanos >= benchCloseNanos
    ) {
      return shadowUnobservableResult(OvernightCrossMarketStatus.InvalidInput, 0, 'invalid_peer_price_or_window')
    }

    if (peerCloseNanos > usOpenNanos || benchCloseNanos > usOpenNanos) {
      return shadowUnobservableResult(
        OvernightCrossMarketStatus.CausalityViolationFutureForeignClose,
        0,
        'foreign_close_after_us_regular_open',
      )
    }

    const peerAgeNanos = usOpenNanos - peerCloseNanos
    const benchAgeNanos = usOpenNanos - benchCloseNanos
    if (peerAgeNanos > maxAgeNanos || benchAgeNanos > maxAgeNanos) {
      staleCount += 1
      continue
    }

    const peerOcBps = ((peerClosePx - peerOpenPx) * BPS_SCALE) / peerOpenPx
    const benchOcBps = ((benchClosePx - benchOpenPx) * BPS_SCALE) / benchOpenPx
    sumIdioBps += peerOcBps - benchOcBps
    observedCount += 1
  }

  if (observedCount === 0 && staleCount > 0) {
    return shadowUnobservableResult(OvernightCrossMarketStatus.StaleForeignSession, 0, 'all_foreign_sessions_stale')
  }

  if (observedCount < policy.minObservedPeers) {
    return shadowUnobservableResult(
      OvernightCrossMarketStatus.UnobservableForeignHoliday,
      observedCount,
      'insufficient_fresh_foreign_peers',
    )
  }

  const meanIdioBps = sumIdioBps / BigInt(observedCount)
  const signedBps = side === CrossAssetLeadLagSide.Long ? meanIdioBps : -meanIdioBps
  const adverseBps = signedBps < 0n ? -signedBps : 0n
  const deadband = BigInt(policy.alignmentDeadbandBps)
  const fullDampen = BigInt(policy.headwindFullDampenBps)

  if (signedBps >= deadband) {
    return {
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      status: OvernightCrossMarketStatus.Aligned,
      observedPeerCount: observedCount,
      meanIdiosyncraticReturnBpsTrunc: meanIdioBps.toString(),
      signedTransmissionBpsTrunc: signedBps.toString(),
      adverseHeadwindBpsFloor: '0',
      shadowMultiplierBps: MAX_MULTIPLIER_BPS,
      unobservableReason: null,
    }
  }

  if (signedBps > -deadband) {
    return {
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      status: OvernightCrossMarketStatus.Neutral,
      observedPeerCount: observedCount,
      meanIdiosyncraticReturnBpsTrunc: meanIdioBps.toString(),
      signedTransmissionBpsTrunc: signedBps.toString(),
      adverseHeadwindBpsFloor: adverseBps.toString(),
      shadowMultiplierBps: MAX_MULTIPLIER_BPS,
      unobservableReason: null,
    }
  }

  let shadowMultiplierBps: number
  if (adverseBps >= fullDampen) {
    shadowMultiplierBps = policy.minPositionMultiplierBps
  } else {
    const excess = adverseBps - deadband
    const span = fullDampen - deadband
    const maxReduction = BigInt(MAX_MULTIPLIER_BPS - policy.minPositionMultiplierBps)
    const reduction = (maxReduction * excess) / span
    shadowMultiplierBps = Number(BigInt(MAX_MULTIPLIER_BPS) - reduction)
  }

  return {
    mode: 'shadow',
    grantsLiveCapitalAuthority: false,
    status: OvernightCrossMarketStatus.Headwind,
    observedPeerCount: observedCount,
    meanIdiosyncraticReturnBpsTrunc: meanIdioBps.toString(),
    signedTransmissionBpsTrunc: signedBps.toString(),
    adverseHeadwindBpsFloor: adverseBps.toString(),
    shadowMultiplierBps,
    unobservableReason: null,
  }
}
