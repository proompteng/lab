import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { compareIntradayInstants, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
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
const MICROS_SCALE = 1_000_000n
const MAX_BAR_DURATION_MS = 3_600_000
const MAX_LOOKBACK_BARS = 60
const MAX_BAR_AGE_MS = 3_600_000
const MAX_BPS = 10_000

export enum FlowExhaustionSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum FlowExhaustionMissingDataBehavior {
  FailClosed = 'FAIL_CLOSED',
  NeutralPassthrough = 'NEUTRAL_PASSTHROUGH',
}

export enum FlowExhaustionRejectionReason {
  InvalidPolicy = 'INVALID_FLOW_EXHAUSTION_POLICY',
  InvalidCandidate = 'INVALID_FLOW_EXHAUSTION_CANDIDATE',
  InvalidBarSeries = 'INVALID_FLOW_EXHAUSTION_BAR_SERIES',
  InsufficientOwnHistory = 'INSUFFICIENT_OWN_FLOW_HISTORY',
  InsufficientBenchmarkHistory = 'INSUFFICIENT_BENCHMARK_FLOW_HISTORY',
  StaleOwnBars = 'STALE_OWN_FLOW_BARS',
  StaleBenchmarkBars = 'STALE_BENCHMARK_FLOW_BARS',
  RelativeFlowExtensionExceeded = 'RELATIVE_FLOW_EXTENSION_EXCEEDED',
  OrderFlowImbalanceExhausted = 'ORDER_FLOW_IMBALANCE_EXHAUSTED',
}

const MISSING_DATA_REASONS: ReadonlySet<FlowExhaustionRejectionReason> = new Set([
  FlowExhaustionRejectionReason.InsufficientOwnHistory,
  FlowExhaustionRejectionReason.InsufficientBenchmarkHistory,
  FlowExhaustionRejectionReason.StaleOwnBars,
  FlowExhaustionRejectionReason.StaleBenchmarkBars,
])

const isMissingDataReason = (reason: FlowExhaustionRejectionReason): boolean => MISSING_DATA_REASONS.has(reason)

const BarDurationMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BAR_DURATION_MS))
const LookbackBarsSchema = PositiveIntegerSchema.check(
  Schema.isGreaterThanOrEqualTo(2),
  Schema.isLessThanOrEqualTo(MAX_LOOKBACK_BARS),
)
const MaxBarAgeMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BAR_AGE_MS))
const ExtensionBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS))
const OfiBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BPS))

export const FlowExhaustionBarSchema = Schema.Struct({
  symbol: SymbolSchema,
  barStartAt: UtcSourceTimestampSchema,
  openPriceMicros: PositiveMicrosSchema,
  highPriceMicros: PositiveMicrosSchema,
  lowPriceMicros: PositiveMicrosSchema,
  closePriceMicros: PositiveMicrosSchema,
  volumeAtoms: UnsignedMicrosSchema,
}).check(
  Schema.makeFilter((bar) => {
    const open = BigInt(bar.openPriceMicros)
    const high = BigInt(bar.highPriceMicros)
    const low = BigInt(bar.lowPriceMicros)
    const close = BigInt(bar.closePriceMicros)
    return low <= open && open <= high && low <= close && close <= high
      ? []
      : [{ path: [], issue: 'OHLC prices must satisfy low <= open, close <= high' }]
  }),
)
export type FlowExhaustionBar = typeof FlowExhaustionBarSchema.Type

export const FlowExhaustionGatePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-flow-exhaustion-gate-policy.v1'),
  benchmarkSymbol: SymbolSchema,
  fallbackBenchmarkSymbol: SymbolSchema,
  barDurationMs: BarDurationMsSchema,
  lookbackBars: LookbackBarsSchema,
  minimumWindowBars: LookbackBarsSchema,
  maximumBarAgeMs: MaxBarAgeMsSchema,
  maximumRelativeFlowExtensionBps: ExtensionBpsSchema,
  maximumAlignedOrderFlowImbalanceBps: Schema.optionalKey(OfiBpsSchema),
  missingDataBehavior: Schema.Enum(FlowExhaustionMissingDataBehavior),
}).check(
  Schema.makeFilter((policy) => [
    ...(policy.fallbackBenchmarkSymbol !== policy.benchmarkSymbol
      ? []
      : [
          {
            path: ['fallbackBenchmarkSymbol'],
            issue: 'fallbackBenchmarkSymbol must differ from benchmarkSymbol',
          },
        ]),
    ...(policy.minimumWindowBars <= policy.lookbackBars
      ? []
      : [
          {
            path: ['minimumWindowBars'],
            issue: 'minimumWindowBars must be less than or equal to lookbackBars',
          },
        ]),
  ]),
)
export type FlowExhaustionGatePolicy = typeof FlowExhaustionGatePolicySchema.Type

/**
 * Empirically verified 1-DOF causal order-flow exhaustion / relative price-impact gate:
 * Rejects entries where the candidate stock has already outrun its liquid market benchmark
 * (`QQQ`, or `IWM` when the candidate itself is `QQQ`) by more than `25 bps` in the proposed
 * entry direction over the strictly completed trailing 10-minute bar window.
 */
export const defaultFlowExhaustionGatePolicy: FlowExhaustionGatePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-flow-exhaustion-gate-policy.v1',
  benchmarkSymbol: 'QQQ',
  fallbackBenchmarkSymbol: 'IWM',
  barDurationMs: 60_000,
  lookbackBars: 10,
  minimumWindowBars: 2,
  maximumBarAgeMs: 120_000,
  maximumRelativeFlowExtensionBps: 25,
  missingDataBehavior: FlowExhaustionMissingDataBehavior.FailClosed,
})

/**
 * Explicit opt-in live-resilience preset: identical 10m / 25bp relative flow-extension gate,
 * but passes through neutrally when required completed history is missing or stale.
 * Always fails closed on invalid inputs, malformed bar series, or exceeded thresholds.
 */
export const neutralFallbackFlowExhaustionGatePolicy: FlowExhaustionGatePolicy = Object.freeze({
  ...defaultFlowExhaustionGatePolicy,
  missingDataBehavior: FlowExhaustionMissingDataBehavior.NeutralPassthrough,
})

export const defaultFlowExhaustionGatePolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultFlowExhaustionGatePolicy),
)

export const neutralFallbackFlowExhaustionGatePolicyHash = Result.getOrThrow(
  canonicalHashV1Result(neutralFallbackFlowExhaustionGatePolicy),
)

export const FlowExhaustionGateCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(FlowExhaustionSide),
  evaluatedAt: UtcSourceTimestampSchema,
  ownBars: Schema.Array(FlowExhaustionBarSchema),
  benchmarkBars: Schema.Array(FlowExhaustionBarSchema),
})
export type FlowExhaustionGateCandidate = typeof FlowExhaustionGateCandidateSchema.Type

const FlowExhaustionGateDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-flow-exhaustion-gate-decision.v1'),
  policyHash: Sha256Schema,
  symbol: SymbolSchema,
  side: Schema.Enum(FlowExhaustionSide),
  benchmarkSymbolUsed: SymbolSchema,
  admitted: Schema.Boolean,
  neutralPassthrough: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(FlowExhaustionRejectionReason)),
  ownWindowBarCount: NonNegativeIntegerSchema,
  benchmarkWindowBarCount: NonNegativeIntegerSchema,
  ownReturnBpsMicros: Schema.NullOr(SignedMicrosSchema),
  benchmarkReturnBpsMicros: Schema.NullOr(SignedMicrosSchema),
  signedRelativeExtensionBpsMicros: Schema.NullOr(SignedMicrosSchema),
  alignedOrderFlowImbalanceBps: Schema.NullOr(SignedMicrosSchema),
})

export const FlowExhaustionGateDecisionSchema = Schema.Struct({
  ...FlowExhaustionGateDecisionMaterialSchema.fields,
  decisionHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { decisionHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistentVerdict = decision.neutralPassthrough
      ? decision.admitted &&
        decision.rejectionReasons.length > 0 &&
        decision.rejectionReasons.every(isMissingDataReason)
      : decision.admitted
        ? decision.rejectionReasons.length === 0
        : decision.rejectionReasons.length > 0
    return consistentVerdict && Result.isSuccess(hash) && hash.success === decisionHash
      ? []
      : [{ path: [], issue: 'flow exhaustion gate verdict, reasons, and decisionHash must agree' }]
  }),
)
export type FlowExhaustionGateDecision = typeof FlowExhaustionGateDecisionSchema.Type

export const decodeFlowExhaustionGatePolicy = (
  input: unknown,
): Result.Result<FlowExhaustionGatePolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    FlowExhaustionGatePolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Flow exhaustion gate policy is invalid', cause })),
  )

export const decodeFlowExhaustionGateCandidate = (
  input: unknown,
): Result.Result<FlowExhaustionGateCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    FlowExhaustionGateCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Flow exhaustion gate candidate is invalid', cause })),
  )

export const resolveFlowExhaustionBenchmarkSymbol = (
  symbol: string,
  policy: Pick<FlowExhaustionGatePolicy, 'benchmarkSymbol' | 'fallbackBenchmarkSymbol'>,
): string => (symbol === policy.benchmarkSymbol ? policy.fallbackBenchmarkSymbol : policy.benchmarkSymbol)

type CausalWindowSelection =
  | {
      readonly ok: true
      readonly bars: readonly FlowExhaustionBar[]
    }
  | {
      readonly ok: false
      readonly reason: FlowExhaustionRejectionReason
      readonly windowBarCount: number
    }

export const selectCausalFlowWindowBars = (
  bars: readonly FlowExhaustionBar[],
  expectedSymbol: string,
  evaluatedAt: string,
  policy: FlowExhaustionGatePolicy,
  isBenchmark: boolean,
): CausalWindowSelection => {
  const barDurationNanos = millisecondsAsNanos(policy.barDurationMs)
  const evaluatedAtNanos = intradayInstantNanos(evaluatedAt)
  const windowStartNanos = evaluatedAtNanos - BigInt(policy.lookbackBars) * barDurationNanos
  const maxAgeNanos = millisecondsAsNanos(policy.maximumBarAgeMs)

  const windowBars: FlowExhaustionBar[] = []
  let previousStartAt: string | null = null
  let lastCompletedEndNanos: bigint | null = null

  for (const bar of bars) {
    if (bar.symbol !== expectedSymbol) {
      return { ok: false, reason: FlowExhaustionRejectionReason.InvalidBarSeries, windowBarCount: 0 }
    }
    if (previousStartAt !== null && compareIntradayInstants(bar.barStartAt, previousStartAt) <= 0) {
      return { ok: false, reason: FlowExhaustionRejectionReason.InvalidBarSeries, windowBarCount: 0 }
    }
    previousStartAt = bar.barStartAt

    const barEndNanos = intradayInstantNanos(bar.barStartAt) + barDurationNanos
    if (barEndNanos <= evaluatedAtNanos) {
      lastCompletedEndNanos = barEndNanos
      if (barEndNanos > windowStartNanos) {
        windowBars.push(bar)
      }
    }
  }

  if (lastCompletedEndNanos === null || evaluatedAtNanos - lastCompletedEndNanos > maxAgeNanos) {
    if (lastCompletedEndNanos === null) {
      return {
        ok: false,
        reason: isBenchmark
          ? FlowExhaustionRejectionReason.InsufficientBenchmarkHistory
          : FlowExhaustionRejectionReason.InsufficientOwnHistory,
        windowBarCount: 0,
      }
    }
    return {
      ok: false,
      reason: isBenchmark
        ? FlowExhaustionRejectionReason.StaleBenchmarkBars
        : FlowExhaustionRejectionReason.StaleOwnBars,
      windowBarCount: windowBars.length,
    }
  }

  if (windowBars.length < policy.minimumWindowBars) {
    return {
      ok: false,
      reason: isBenchmark
        ? FlowExhaustionRejectionReason.InsufficientBenchmarkHistory
        : FlowExhaustionRejectionReason.InsufficientOwnHistory,
      windowBarCount: windowBars.length,
    }
  }

  return { ok: true, bars: windowBars }
}

const finalizeDecision = (
  material: typeof FlowExhaustionGateDecisionMaterialSchema.Type,
): FlowExhaustionGateDecision => ({
  ...material,
  decisionHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const computeVolumeWeightedClvBps = (
  bars: readonly FlowExhaustionBar[],
  sideSign: bigint,
): { readonly value: bigint | null; readonly totalVolume: bigint } => {
  let weightedSum = 0n
  let totalVolume = 0n
  for (const bar of bars) {
    const vol = BigInt(bar.volumeAtoms)
    if (vol <= 0n) continue
    totalVolume += vol
    const high = BigInt(bar.highPriceMicros)
    const low = BigInt(bar.lowPriceMicros)
    const range = high - low
    if (range <= 0n) continue
    const close = BigInt(bar.closePriceMicros)
    const clvBps = ((2n * close - high - low) * BPS_SCALE) / range
    weightedSum += clvBps * vol
  }
  if (totalVolume <= 0n) {
    return { value: null, totalVolume: 0n }
  }
  return { value: (sideSign * weightedSum) / totalVolume, totalVolume }
}

const FALLBACK_HASH = '0'.repeat(64)

const rawSymbolOrUnknown = (input: unknown): string => {
  if (typeof input === 'object' && input !== null && 'symbol' in input) {
    const candidate = (input as { readonly symbol?: unknown }).symbol
    if (typeof candidate === 'string' && Schema.is(SymbolSchema)(candidate)) return candidate
  }
  return 'UNKNOWN'
}

const rawSideOrLong = (input: unknown): FlowExhaustionSide => {
  if (typeof input === 'object' && input !== null && 'side' in input) {
    const candidate = (input as { readonly side?: unknown }).side
    if (candidate === FlowExhaustionSide.Short) return FlowExhaustionSide.Short
  }
  return FlowExhaustionSide.Long
}

/**
 * Pure exact-BigInt evaluation of the causal relative flow-extension exhaustion gate.
 * Uses strictly completed bars (`barStartAt + barDurationMs <= evaluatedAt`) inside the trailing
 * `lookbackBars` window and exact integer cross-multiplication with zero floating-point drift.
 */
export const evaluateFlowExhaustionGate = (
  rawCandidate: unknown,
  rawPolicy: unknown = defaultFlowExhaustionGatePolicy,
): FlowExhaustionGateDecision => {
  const decodedPolicy = decodeFlowExhaustionGatePolicy(rawPolicy)
  if (Result.isFailure(decodedPolicy)) {
    const symbol = rawSymbolOrUnknown(rawCandidate)
    const side = rawSideOrLong(rawCandidate)
    return finalizeDecision({
      schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
      policyHash: FALLBACK_HASH,
      symbol,
      side,
      benchmarkSymbolUsed: resolveFlowExhaustionBenchmarkSymbol(symbol, defaultFlowExhaustionGatePolicy),
      admitted: false,
      neutralPassthrough: false,
      rejectionReasons: [FlowExhaustionRejectionReason.InvalidPolicy],
      ownWindowBarCount: 0,
      benchmarkWindowBarCount: 0,
      ownReturnBpsMicros: null,
      benchmarkReturnBpsMicros: null,
      signedRelativeExtensionBpsMicros: null,
      alignedOrderFlowImbalanceBps: null,
    })
  }
  const policy = decodedPolicy.success
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))

  const decodedCandidate = decodeFlowExhaustionGateCandidate(rawCandidate)
  if (Result.isFailure(decodedCandidate)) {
    const symbol = rawSymbolOrUnknown(rawCandidate)
    const side = rawSideOrLong(rawCandidate)
    return finalizeDecision({
      schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
      policyHash,
      symbol,
      side,
      benchmarkSymbolUsed: resolveFlowExhaustionBenchmarkSymbol(symbol, policy),
      admitted: false,
      neutralPassthrough: false,
      rejectionReasons: [FlowExhaustionRejectionReason.InvalidCandidate],
      ownWindowBarCount: 0,
      benchmarkWindowBarCount: 0,
      ownReturnBpsMicros: null,
      benchmarkReturnBpsMicros: null,
      signedRelativeExtensionBpsMicros: null,
      alignedOrderFlowImbalanceBps: null,
    })
  }
  const candidate = decodedCandidate.success
  const benchmarkSymbolUsed = resolveFlowExhaustionBenchmarkSymbol(candidate.symbol, policy)

  const ownSelection = selectCausalFlowWindowBars(
    candidate.ownBars,
    candidate.symbol,
    candidate.evaluatedAt,
    policy,
    false,
  )
  const benchmarkSelection = selectCausalFlowWindowBars(
    candidate.benchmarkBars,
    benchmarkSymbolUsed,
    candidate.evaluatedAt,
    policy,
    true,
  )

  const rejectionReasons: FlowExhaustionRejectionReason[] = []
  const ownWindowBarCount = ownSelection.ok ? ownSelection.bars.length : ownSelection.windowBarCount
  const benchmarkWindowBarCount = benchmarkSelection.ok
    ? benchmarkSelection.bars.length
    : benchmarkSelection.windowBarCount

  if (!ownSelection.ok) rejectionReasons.push(ownSelection.reason)
  if (!benchmarkSelection.ok && !rejectionReasons.includes(benchmarkSelection.reason)) {
    rejectionReasons.push(benchmarkSelection.reason)
  }

  if (!ownSelection.ok || !benchmarkSelection.ok) {
    const canPassthrough =
      policy.missingDataBehavior === FlowExhaustionMissingDataBehavior.NeutralPassthrough &&
      rejectionReasons.length > 0 &&
      rejectionReasons.every(isMissingDataReason)
    return finalizeDecision({
      schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
      policyHash,
      symbol: candidate.symbol,
      side: candidate.side,
      benchmarkSymbolUsed,
      admitted: canPassthrough,
      neutralPassthrough: canPassthrough,
      rejectionReasons,
      ownWindowBarCount,
      benchmarkWindowBarCount,
      ownReturnBpsMicros: null,
      benchmarkReturnBpsMicros: null,
      signedRelativeExtensionBpsMicros: null,
      alignedOrderFlowImbalanceBps: null,
    })
  }

  // Align own and benchmark returns to common completed barStartAt timestamps so partial history or
  // delayed bars cannot produce spurious relative extension from mismatched measurement intervals.
  const benchmarkByStartNanos = new Map<bigint, FlowExhaustionBar>()
  for (const bar of benchmarkSelection.bars) {
    benchmarkByStartNanos.set(intradayInstantNanos(bar.barStartAt), bar)
  }
  const alignedOwnBars: FlowExhaustionBar[] = []
  const alignedBenchmarkBars: FlowExhaustionBar[] = []
  for (const ownBar of ownSelection.bars) {
    const matchedBenchmark = benchmarkByStartNanos.get(intradayInstantNanos(ownBar.barStartAt))
    if (matchedBenchmark !== undefined) {
      alignedOwnBars.push(ownBar)
      alignedBenchmarkBars.push(matchedBenchmark)
    }
  }

  if (alignedOwnBars.length < policy.minimumWindowBars) {
    const insufficientReason =
      ownSelection.bars.length < benchmarkSelection.bars.length
        ? FlowExhaustionRejectionReason.InsufficientOwnHistory
        : FlowExhaustionRejectionReason.InsufficientBenchmarkHistory
    const canPassthrough = policy.missingDataBehavior === FlowExhaustionMissingDataBehavior.NeutralPassthrough
    return finalizeDecision({
      schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
      policyHash,
      symbol: candidate.symbol,
      side: candidate.side,
      benchmarkSymbolUsed,
      admitted: canPassthrough,
      neutralPassthrough: canPassthrough,
      rejectionReasons: [insufficientReason],
      ownWindowBarCount: alignedOwnBars.length,
      benchmarkWindowBarCount: alignedBenchmarkBars.length,
      ownReturnBpsMicros: null,
      benchmarkReturnBpsMicros: null,
      signedRelativeExtensionBpsMicros: null,
      alignedOrderFlowImbalanceBps: null,
    })
  }

  const ownFirst = alignedOwnBars[0]!
  const ownLast = alignedOwnBars[alignedOwnBars.length - 1]!
  const benchFirst = alignedBenchmarkBars[0]!
  const benchLast = alignedBenchmarkBars[alignedBenchmarkBars.length - 1]!

  // Recheck freshness against the aligned endpoint so non-overlapping recent bars cannot admit stale prices.
  const alignedLastEndNanos = intradayInstantNanos(ownLast.barStartAt) + millisecondsAsNanos(policy.barDurationMs)
  if (intradayInstantNanos(candidate.evaluatedAt) - alignedLastEndNanos > millisecondsAsNanos(policy.maximumBarAgeMs)) {
    const ownLatestEndNanos =
      intradayInstantNanos(ownSelection.bars[ownSelection.bars.length - 1]!.barStartAt) +
      millisecondsAsNanos(policy.barDurationMs)
    const benchLatestEndNanos =
      intradayInstantNanos(benchmarkSelection.bars[benchmarkSelection.bars.length - 1]!.barStartAt) +
      millisecondsAsNanos(policy.barDurationMs)
    const staleReasons: FlowExhaustionRejectionReason[] =
      ownLatestEndNanos < benchLatestEndNanos
        ? [FlowExhaustionRejectionReason.StaleOwnBars]
        : benchLatestEndNanos < ownLatestEndNanos
          ? [FlowExhaustionRejectionReason.StaleBenchmarkBars]
          : [FlowExhaustionRejectionReason.StaleOwnBars, FlowExhaustionRejectionReason.StaleBenchmarkBars]
    const canPassthrough = policy.missingDataBehavior === FlowExhaustionMissingDataBehavior.NeutralPassthrough
    return finalizeDecision({
      schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
      policyHash,
      symbol: candidate.symbol,
      side: candidate.side,
      benchmarkSymbolUsed,
      admitted: canPassthrough,
      neutralPassthrough: canPassthrough,
      rejectionReasons: staleReasons,
      ownWindowBarCount: alignedOwnBars.length,
      benchmarkWindowBarCount: alignedBenchmarkBars.length,
      ownReturnBpsMicros: null,
      benchmarkReturnBpsMicros: null,
      signedRelativeExtensionBpsMicros: null,
      alignedOrderFlowImbalanceBps: null,
    })
  }

  const ownStart = BigInt(ownFirst.openPriceMicros)
  const ownEnd = BigInt(ownLast.closePriceMicros)
  const benchStart = BigInt(benchFirst.openPriceMicros)
  const benchEnd = BigInt(benchLast.closePriceMicros)

  const sideSign = candidate.side === FlowExhaustionSide.Long ? 1n : -1n
  const ownDelta = ownEnd - ownStart
  const benchDelta = benchEnd - benchStart
  const signedRelNum = sideSign * (ownDelta * benchStart - benchDelta * ownStart)
  const relDen = ownStart * benchStart

  const ownReturnBpsMicros = (sideSign * ownDelta * BPS_SCALE * MICROS_SCALE) / ownStart
  const benchmarkReturnBpsMicros = (sideSign * benchDelta * BPS_SCALE * MICROS_SCALE) / benchStart
  const signedRelativeExtensionBpsMicros = (signedRelNum * BPS_SCALE * MICROS_SCALE) / relDen

  if (signedRelNum * BPS_SCALE > BigInt(policy.maximumRelativeFlowExtensionBps) * relDen) {
    rejectionReasons.push(FlowExhaustionRejectionReason.RelativeFlowExtensionExceeded)
  }

  const ofi = computeVolumeWeightedClvBps(alignedOwnBars, sideSign)
  if (
    policy.maximumAlignedOrderFlowImbalanceBps !== undefined &&
    ofi.totalVolume > 0n &&
    ofi.value !== null &&
    ofi.value > BigInt(policy.maximumAlignedOrderFlowImbalanceBps)
  ) {
    rejectionReasons.push(FlowExhaustionRejectionReason.OrderFlowImbalanceExhausted)
  }

  return finalizeDecision({
    schemaVersion: 'bayn.jev-flow-exhaustion-gate-decision.v1',
    policyHash,
    symbol: candidate.symbol,
    side: candidate.side,
    benchmarkSymbolUsed,
    admitted: rejectionReasons.length === 0,
    neutralPassthrough: false,
    rejectionReasons,
    ownWindowBarCount: alignedOwnBars.length,
    benchmarkWindowBarCount: alignedBenchmarkBars.length,
    ownReturnBpsMicros: ownReturnBpsMicros.toString(),
    benchmarkReturnBpsMicros: benchmarkReturnBpsMicros.toString(),
    signedRelativeExtensionBpsMicros: signedRelativeExtensionBpsMicros.toString(),
    alignedOrderFlowImbalanceBps: ofi.value === null ? null : ofi.value.toString(),
  })
}
