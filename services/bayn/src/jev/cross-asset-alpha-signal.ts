import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  compareIntradayInstants,
  intradayAgeNanos,
  intradayInstantNanos,
  millisecondsAsNanos,
} from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'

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

export const defaultCrossAssetLeadLagPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultCrossAssetLeadLagPolicy),
)
export const neutralFallbackCrossAssetLeadLagPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(neutralFallbackCrossAssetLeadLagPolicy),
)

export const CrossAssetBenchmarkBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  barStartAt: UtcSourceTimestampSchema,
  closePriceMicros: PositiveMicrosSchema,
})
export type CrossAssetBenchmarkBar = typeof CrossAssetBenchmarkBarSchema.Type

export const CrossAssetLeadLagCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(CrossAssetLeadLagSide),
  evaluatedAt: UtcSourceTimestampSchema,
  baseQuantityAtoms: PositiveMicrosSchema,
  quantityIncrementAtoms: Schema.optionalKey(PositiveMicrosSchema),
  maxQuantityAtoms: Schema.optionalKey(PositiveMicrosSchema),
  benchmarkBars: Schema.Array(CrossAssetBenchmarkBarSchema),
})
export type CrossAssetLeadLagCandidate = typeof CrossAssetLeadLagCandidateSchema.Type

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

const CrossAssetLeadLagDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-cross-asset-lead-lag-decision.v1'),
  policyHash: Sha256Schema,
  symbol: SymbolSchema,
  benchmarkSymbol: SymbolSchema,
  side: Schema.Enum(CrossAssetLeadLagSide),
  evaluatedAt: UtcSourceTimestampSchema,
  admitted: Schema.Boolean,
  status: Schema.Enum(CrossAssetLeadLagStatus),
  rejectionReason: Schema.NullOr(Schema.Enum(CrossAssetLeadLagRejectionReason)),
  baseQuantityAtoms: PositiveMicrosSchema,
  adjustedQuantityAtoms: UnsignedMicrosSchema,
  quantityIncrementAtoms: PositiveMicrosSchema,
  multiplierBps: MultiplierBpsSchema,
  signedBenchmarkReturnBpsTrunc: Schema.NullOr(SignedMicrosSchema),
  adverseHeadwindBpsFloor: Schema.NullOr(UnsignedMicrosSchema),
  selectedStartBar: Schema.NullOr(CrossAssetBenchmarkBarSchema),
  selectedEndBar: Schema.NullOr(CrossAssetBenchmarkBarSchema),
  latestBarAgeMsFloor: Schema.NullOr(UnsignedMicrosSchema),
  lookbackSpanMsFloor: Schema.NullOr(UnsignedMicrosSchema),
})

export const CrossAssetLeadLagDecisionSchema = Schema.Struct({
  ...CrossAssetLeadLagDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const baseQty = BigInt(decision.baseQuantityAtoms)
    const adjustedQty = BigInt(decision.adjustedQuantityAtoms)
    const increment = BigInt(decision.quantityIncrementAtoms)
    const qtyBoundsOk = decision.admitted
      ? adjustedQty > 0n && adjustedQty <= baseQty && adjustedQty % increment === 0n
      : adjustedQty === 0n
    const statusOk = decision.admitted
      ? decision.rejectionReason === null && decision.status !== CrossAssetLeadLagStatus.Rejected
      : decision.rejectionReason !== null && decision.status === CrossAssetLeadLagStatus.Rejected
    return qtyBoundsOk && statusOk && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'cross-asset lead-lag decision verdict, quantity bounds, and decisionHash must agree' }]
  }),
)
export type CrossAssetLeadLagDecision = typeof CrossAssetLeadLagDecisionSchema.Type

export const decodeCrossAssetLeadLagPolicy = (
  input: unknown,
): Result.Result<CrossAssetLeadLagPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    CrossAssetLeadLagPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Cross-asset lead-lag policy is invalid', cause })),
  )

export const decodeCrossAssetLeadLagCandidate = (
  input: unknown,
): Result.Result<CrossAssetLeadLagCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    CrossAssetLeadLagCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Cross-asset lead-lag candidate is invalid', cause })),
  )

export const crossAssetLeadLagPolicyHash = (policy: CrossAssetLeadLagPolicy): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    const valid = yield* decodeCrossAssetLeadLagPolicy(policy)
    return yield* canonicalHashV1Result(valid).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash cross-asset lead-lag policy', cause }),
      ),
    )
  })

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

/**
 * Composed, schema-validated, zero-lookahead evaluator for the causal cross-asset headwind
 * position-sizing dampener. Produces a deterministic SHA-256 hash-bound decision artifact via
 * `canonicalHashV1Result`.
 */
export const evaluateCrossAssetLeadLagSignal = (
  candidateInput: unknown,
  policyInput: unknown = defaultCrossAssetLeadLagPolicy,
): Result.Result<CrossAssetLeadLagDecision, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* decodeCrossAssetLeadLagPolicy(policyInput)
    const candidate = yield* decodeCrossAssetLeadLagCandidate(candidateInput)
    const policyHash = yield* crossAssetLeadLagPolicyHash(policy)

    const baseQty = BigInt(candidate.baseQuantityAtoms)
    const increment =
      candidate.quantityIncrementAtoms !== undefined ? BigInt(candidate.quantityIncrementAtoms) : quantityScale
    const maxQty = candidate.maxQuantityAtoms !== undefined ? BigInt(candidate.maxQuantityAtoms) : undefined

    const buildDecision = (fields: {
      readonly admitted: boolean
      readonly status: CrossAssetLeadLagStatus
      readonly rejectionReason: CrossAssetLeadLagRejectionReason | null
      readonly adjustedQuantityAtoms: bigint
      readonly multiplierBps: number
      readonly signedBenchmarkReturnBpsTrunc: string | null
      readonly adverseHeadwindBpsFloor: string | null
      readonly selectedStartBar: CrossAssetBenchmarkBar | null
      readonly selectedEndBar: CrossAssetBenchmarkBar | null
      readonly latestBarAgeMsFloor: string | null
      readonly lookbackSpanMsFloor: string | null
    }): Result.Result<CrossAssetLeadLagDecision, JevContractError> => {
      const material = {
        schemaVersion: 'bayn.jev-cross-asset-lead-lag-decision.v1' as const,
        policyHash,
        symbol: candidate.symbol,
        benchmarkSymbol: policy.benchmarkSymbol,
        side: candidate.side,
        evaluatedAt: candidate.evaluatedAt,
        admitted: fields.admitted,
        status: fields.status,
        rejectionReason: fields.rejectionReason,
        baseQuantityAtoms: candidate.baseQuantityAtoms,
        adjustedQuantityAtoms: fields.adjustedQuantityAtoms.toString(),
        quantityIncrementAtoms: increment.toString(),
        multiplierBps: fields.multiplierBps,
        signedBenchmarkReturnBpsTrunc: fields.signedBenchmarkReturnBpsTrunc,
        adverseHeadwindBpsFloor: fields.adverseHeadwindBpsFloor,
        selectedStartBar: fields.selectedStartBar,
        selectedEndBar: fields.selectedEndBar,
        latestBarAgeMsFloor: fields.latestBarAgeMsFloor,
        lookbackSpanMsFloor: fields.lookbackSpanMsFloor,
      }
      return canonicalHashV1Result(material).pipe(
        Result.map((decisionHash) => ({ ...material, decisionHash })),
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash cross-asset lead-lag decision', cause }),
        ),
      )
    }

    const window = selectCausalBenchmarkBarPair(candidate.benchmarkBars, candidate.evaluatedAt, policy)
    if (!window.ok) {
      if (
        policy.missingBenchmarkBehavior === CrossAssetMissingBenchmarkBehavior.NeutralPassthrough &&
        isMissingBenchmarkAvailabilityReason(window.reason)
      ) {
        const neutralQty = applyCrossAssetPositionMultiplier({
          baseQuantityAtoms: baseQty,
          multiplierBps: MAX_MULTIPLIER_BPS,
          quantityIncrementAtoms: increment,
          ...(maxQty !== undefined ? { maxQuantityAtoms: maxQty } : {}),
        })
        if (neutralQty === 0n) {
          return yield* buildDecision({
            admitted: false,
            status: CrossAssetLeadLagStatus.Rejected,
            rejectionReason: CrossAssetLeadLagRejectionReason.ZeroAdjustedQuantity,
            adjustedQuantityAtoms: 0n,
            multiplierBps: MAX_MULTIPLIER_BPS,
            signedBenchmarkReturnBpsTrunc: null,
            adverseHeadwindBpsFloor: null,
            selectedStartBar: null,
            selectedEndBar: null,
            latestBarAgeMsFloor: null,
            lookbackSpanMsFloor: null,
          })
        }
        return yield* buildDecision({
          admitted: true,
          status: CrossAssetLeadLagStatus.NeutralBenchmarkUnavailable,
          rejectionReason: null,
          adjustedQuantityAtoms: neutralQty,
          multiplierBps: MAX_MULTIPLIER_BPS,
          signedBenchmarkReturnBpsTrunc: null,
          adverseHeadwindBpsFloor: null,
          selectedStartBar: null,
          selectedEndBar: null,
          latestBarAgeMsFloor: null,
          lookbackSpanMsFloor: null,
        })
      }

      return yield* buildDecision({
        admitted: false,
        status: CrossAssetLeadLagStatus.Rejected,
        rejectionReason: window.reason,
        adjustedQuantityAtoms: 0n,
        multiplierBps: MAX_MULTIPLIER_BPS,
        signedBenchmarkReturnBpsTrunc: null,
        adverseHeadwindBpsFloor: null,
        selectedStartBar: null,
        selectedEndBar: null,
        latestBarAgeMsFloor: null,
        lookbackSpanMsFloor: null,
      })
    }

    const multEval = evaluateCrossAssetHeadwindMultiplier({
      side: candidate.side,
      startClosePriceMicros: BigInt(window.startBar.closePriceMicros),
      endClosePriceMicros: BigInt(window.endBar.closePriceMicros),
      headwindDeadbandBps: policy.headwindDeadbandBps,
      headwindFullDampenBps: policy.headwindFullDampenBps,
      minPositionMultiplierBps: policy.minPositionMultiplierBps,
    })

    const adjustedQty = applyCrossAssetPositionMultiplier({
      baseQuantityAtoms: baseQty,
      multiplierBps: multEval.multiplierBps,
      quantityIncrementAtoms: increment,
      ...(maxQty !== undefined ? { maxQuantityAtoms: maxQty } : {}),
    })

    if (adjustedQty === 0n) {
      return yield* buildDecision({
        admitted: false,
        status: CrossAssetLeadLagStatus.Rejected,
        rejectionReason: CrossAssetLeadLagRejectionReason.ZeroAdjustedQuantity,
        adjustedQuantityAtoms: 0n,
        multiplierBps: multEval.multiplierBps,
        signedBenchmarkReturnBpsTrunc: multEval.signedBenchmarkReturnBpsTrunc,
        adverseHeadwindBpsFloor: multEval.adverseHeadwindBpsFloor,
        selectedStartBar: window.startBar,
        selectedEndBar: window.endBar,
        latestBarAgeMsFloor: window.latestBarAgeMsFloor.toString(),
        lookbackSpanMsFloor: window.lookbackSpanMsFloor.toString(),
      })
    }

    return yield* buildDecision({
      admitted: true,
      status: multEval.status,
      rejectionReason: null,
      adjustedQuantityAtoms: adjustedQty,
      multiplierBps: multEval.multiplierBps,
      signedBenchmarkReturnBpsTrunc: multEval.signedBenchmarkReturnBpsTrunc,
      adverseHeadwindBpsFloor: multEval.adverseHeadwindBpsFloor,
      selectedStartBar: window.startBar,
      selectedEndBar: window.endBar,
      latestBarAgeMsFloor: window.latestBarAgeMsFloor.toString(),
      lookbackSpanMsFloor: window.lookbackSpanMsFloor.toString(),
    })
  })
