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
const BPS_MICROS_SCALE = 10_000_000_000n
const MAX_BUCKET_DURATION_MS = 60_000
const MAX_LOOKBACK_BUCKETS = 120
const MAX_QUOTE_AGE_MS = 300_000
const FALLBACK_HASH = '0'.repeat(64)

export enum HftOfiSide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum HftOfiMissingDataBehavior {
  FailClosed = 'FAIL_CLOSED',
  NeutralPassthrough = 'NEUTRAL_PASSTHROUGH',
}

export enum HftOfiRejectionReason {
  InvalidPolicy = 'INVALID_HFT_OFI_POLICY',
  InvalidCandidate = 'INVALID_HFT_OFI_CANDIDATE',
  InvalidQuoteBucketSeries = 'INVALID_QUOTE_BUCKET_SERIES',
  InvalidTradeBucketSeries = 'INVALID_TRADE_BUCKET_SERIES',
  InsufficientQuoteHistory = 'INSUFFICIENT_QUOTE_HISTORY',
  StaleQuoteBuckets = 'STALE_QUOTE_BUCKETS',
  UnanimousAdverseMicrostructure = 'UNANIMOUS_ADVERSE_MICROSTRUCTURE',
}

const MISSING_DATA_REASONS: ReadonlySet<HftOfiRejectionReason> = new Set([
  HftOfiRejectionReason.InsufficientQuoteHistory,
  HftOfiRejectionReason.StaleQuoteBuckets,
])

const isMissingDataReason = (reason: HftOfiRejectionReason): boolean => MISSING_DATA_REASONS.has(reason)

const BucketDurationMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_BUCKET_DURATION_MS))
const LookbackBucketsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_LOOKBACK_BUCKETS))
const MaxQuoteAgeMsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_QUOTE_AGE_MS))
const SignalCountSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(3))

export const HftOfiQuoteBucketSchema = Schema.Struct({
  symbol: SymbolSchema,
  bucketStartAt: UtcSourceTimestampSchema,
  lastBidPriceMicros: PositiveMicrosSchema,
  lastAskPriceMicros: PositiveMicrosSchema,
  lastBidSizeAtoms: UnsignedMicrosSchema,
  lastAskSizeAtoms: UnsignedMicrosSchema,
  cksOfiAtoms: SignedMicrosSchema,
}).check(
  Schema.makeFilter((bucket) => {
    const issues: Schema.FilterIssue[] = []
    if (BigInt(bucket.lastAskPriceMicros) < BigInt(bucket.lastBidPriceMicros)) {
      issues.push({
        path: ['lastAskPriceMicros'],
        issue: 'lastAskPriceMicros must be greater than or equal to lastBidPriceMicros',
      })
    }
    if (BigInt(bucket.lastBidSizeAtoms) + BigInt(bucket.lastAskSizeAtoms) <= 0n) {
      issues.push({
        path: ['lastBidSizeAtoms'],
        issue: 'combined displayed top-of-book size must be positive',
      })
    }
    return issues
  }),
)
export type HftOfiQuoteBucket = typeof HftOfiQuoteBucketSchema.Type

export const HftOfiTradeBucketSchema = Schema.Struct({
  symbol: SymbolSchema,
  bucketStartAt: UtcSourceTimestampSchema,
  volumeAtoms: UnsignedMicrosSchema,
  uptickVolumeAtoms: UnsignedMicrosSchema,
  downtickVolumeAtoms: UnsignedMicrosSchema,
}).check(
  Schema.makeFilter((bucket) =>
    BigInt(bucket.uptickVolumeAtoms) + BigInt(bucket.downtickVolumeAtoms) <= BigInt(bucket.volumeAtoms)
      ? []
      : [
          {
            path: ['volumeAtoms'],
            issue: 'uptickVolumeAtoms + downtickVolumeAtoms must not exceed volumeAtoms',
          },
        ],
  ),
)
export type HftOfiTradeBucket = typeof HftOfiTradeBucketSchema.Type

export const HftOfiGatePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-hft-ofi-gate-policy.v1'),
  bucketDurationMs: BucketDurationMsSchema,
  lookbackBuckets: LookbackBucketsSchema,
  minimumQuoteBuckets: LookbackBucketsSchema,
  maximumQuoteAgeMs: MaxQuoteAgeMsSchema,
  missingDataBehavior: Schema.Enum(HftOfiMissingDataBehavior),
}).check(
  Schema.makeFilter((policy) =>
    policy.minimumQuoteBuckets <= policy.lookbackBuckets
      ? []
      : [
          {
            path: ['minimumQuoteBuckets'],
            issue: 'minimumQuoteBuckets must be less than or equal to lookbackBuckets',
          },
        ],
  ),
)
export type HftOfiGatePolicy = typeof HftOfiGatePolicySchema.Type

/**
 * Empirically verified 1-DOF, zero-threshold causal sub-minute microstructure gate:
 * Over strictly completed 5-second buckets inside the trailing 10-second window
 * (`bucketStartAt + 5_000ms <= evaluatedAt`), evaluates three exact-integer directional signals:
 *  1) Cont-Kukanov-Stoikov OFI (`alignedCksOfiAtoms`)
 *  2) Exact Stoikov microprice depth skew (`sideSign * (bidSize - askSize)` when `ask > bid`)
 *  3) Lee-Ready tick-signed trade aggression (`sideSign * sum(uptick - downtick)`)
 *
 * Rejects entries iff all three fail to confirm (`<= 0`) AND at least one is strictly adverse (`< 0`).
 */
export const defaultHftOfiGatePolicy: HftOfiGatePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-hft-ofi-gate-policy.v1',
  bucketDurationMs: 5_000,
  lookbackBuckets: 2,
  minimumQuoteBuckets: 1,
  maximumQuoteAgeMs: 15_000,
  missingDataBehavior: HftOfiMissingDataBehavior.FailClosed,
})

/**
 * Explicit opt-in live-resilience preset: identical 10s unanimous-adverse microstructure veto,
 * but passes through neutrally when completed quote history is missing or stale.
 * Always fails closed on malformed inputs, unsorted series, or unanimous adverse flow.
 */
export const neutralFallbackHftOfiGatePolicy: HftOfiGatePolicy = Object.freeze({
  ...defaultHftOfiGatePolicy,
  missingDataBehavior: HftOfiMissingDataBehavior.NeutralPassthrough,
})

export const defaultHftOfiGatePolicyHash = Result.getOrThrow(canonicalHashV1Result(defaultHftOfiGatePolicy))

export const neutralFallbackHftOfiGatePolicyHash = Result.getOrThrow(
  canonicalHashV1Result(neutralFallbackHftOfiGatePolicy),
)

export const HftOfiGateCandidateSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.Enum(HftOfiSide),
  evaluatedAt: UtcSourceTimestampSchema,
  quoteBuckets: Schema.Array(HftOfiQuoteBucketSchema),
  tradeBuckets: Schema.Array(HftOfiTradeBucketSchema),
})
export type HftOfiGateCandidate = typeof HftOfiGateCandidateSchema.Type

const HftOfiGateDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-hft-ofi-gate-decision.v1'),
  policyHash: Sha256Schema,
  symbol: SymbolSchema,
  side: Schema.Enum(HftOfiSide),
  admitted: Schema.Boolean,
  neutralPassthrough: Schema.Boolean,
  rejectionReasons: Schema.Array(Schema.Enum(HftOfiRejectionReason)),
  quoteWindowBucketCount: NonNegativeIntegerSchema,
  tradeWindowBucketCount: NonNegativeIntegerSchema,
  alignedCksOfiAtoms: Schema.NullOr(SignedMicrosSchema),
  alignedDepthSkewAtoms: Schema.NullOr(SignedMicrosSchema),
  alignedTradeImbalanceAtoms: Schema.NullOr(SignedMicrosSchema),
  alignedMicropriceTiltBpsMicros: Schema.NullOr(SignedMicrosSchema),
  alignedOfiNormalizedBps: Schema.NullOr(SignedMicrosSchema),
  alignedTradeAggressionBps: Schema.NullOr(SignedMicrosSchema),
  confirmingSignalCount: SignalCountSchema,
  adverseSignalCount: SignalCountSchema,
})

export const HftOfiGateDecisionSchema = Schema.Struct({
  ...HftOfiGateDecisionMaterialSchema.fields,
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
      : [{ path: [], issue: 'hft ofi gate verdict, reasons, and decisionHash must agree' }]
  }),
)
export type HftOfiGateDecision = typeof HftOfiGateDecisionSchema.Type

export const decodeHftOfiGatePolicy = (input: unknown): Result.Result<HftOfiGatePolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    HftOfiGatePolicySchema,
    strictParseOptions,
  )(input).pipe(Result.mapError((cause) => new JevContractError({ message: 'HFT OFI gate policy is invalid', cause })))

export const decodeHftOfiGateCandidate = (input: unknown): Result.Result<HftOfiGateCandidate, JevContractError> =>
  Schema.decodeUnknownResult(
    HftOfiGateCandidateSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'HFT OFI gate candidate is invalid', cause })),
  )

const finalizeDecision = (material: typeof HftOfiGateDecisionMaterialSchema.Type): HftOfiGateDecision => ({
  ...material,
  decisionHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const rawSymbolOrUnknown = (input: unknown): string => {
  if (typeof input === 'object' && input !== null && 'symbol' in input) {
    const candidate = (input as { readonly symbol?: unknown }).symbol
    if (typeof candidate === 'string' && Schema.is(SymbolSchema)(candidate)) return candidate
  }
  return 'UNKNOWN'
}

const rawSideOrLong = (input: unknown): HftOfiSide => {
  if (typeof input === 'object' && input !== null && 'side' in input) {
    const candidate = (input as { readonly side?: unknown }).side
    if (candidate === HftOfiSide.Short) return HftOfiSide.Short
  }
  return HftOfiSide.Long
}

const emptyFailureDecision = (
  policyHash: string,
  symbol: string,
  side: HftOfiSide,
  rejectionReasons: readonly HftOfiRejectionReason[],
  quoteWindowBucketCount = 0,
  tradeWindowBucketCount = 0,
  neutralPassthrough = false,
): HftOfiGateDecision =>
  finalizeDecision({
    schemaVersion: 'bayn.jev-hft-ofi-gate-decision.v1',
    policyHash,
    symbol,
    side,
    admitted: neutralPassthrough,
    neutralPassthrough,
    rejectionReasons: [...rejectionReasons],
    quoteWindowBucketCount,
    tradeWindowBucketCount,
    alignedCksOfiAtoms: null,
    alignedDepthSkewAtoms: null,
    alignedTradeImbalanceAtoms: null,
    alignedMicropriceTiltBpsMicros: null,
    alignedOfiNormalizedBps: null,
    alignedTradeAggressionBps: null,
    confirmingSignalCount: 0,
    adverseSignalCount: 0,
  })

type CausalBucketSelection<T extends { readonly symbol: string; readonly bucketStartAt: string }> =
  | {
      readonly ok: true
      readonly buckets: readonly T[]
      readonly lastCompletedEndNanos: bigint | null
    }
  | {
      readonly ok: false
      readonly reason: HftOfiRejectionReason
      readonly windowBucketCount: number
    }

const selectCausalWindowBuckets = <T extends { readonly symbol: string; readonly bucketStartAt: string }>(
  buckets: readonly T[],
  expectedSymbol: string,
  evaluatedAt: string,
  policy: HftOfiGatePolicy,
  invalidReason: HftOfiRejectionReason,
): CausalBucketSelection<T> => {
  const bucketDurationNanos = millisecondsAsNanos(policy.bucketDurationMs)
  const evaluatedAtNanos = intradayInstantNanos(evaluatedAt)
  const windowStartNanos = evaluatedAtNanos - BigInt(policy.lookbackBuckets) * bucketDurationNanos

  const windowBuckets: T[] = []
  let previousStartAt: string | null = null
  let lastCompletedEndNanos: bigint | null = null

  for (const bucket of buckets) {
    if (bucket.symbol !== expectedSymbol) {
      return { ok: false, reason: invalidReason, windowBucketCount: 0 }
    }
    if (previousStartAt !== null && compareIntradayInstants(bucket.bucketStartAt, previousStartAt) <= 0) {
      return { ok: false, reason: invalidReason, windowBucketCount: 0 }
    }
    previousStartAt = bucket.bucketStartAt

    const bucketEndNanos = intradayInstantNanos(bucket.bucketStartAt) + bucketDurationNanos
    if (bucketEndNanos <= evaluatedAtNanos) {
      lastCompletedEndNanos = bucketEndNanos
      if (bucketEndNanos > windowStartNanos) {
        windowBuckets.push(bucket)
      }
    }
  }

  return { ok: true, buckets: windowBuckets, lastCompletedEndNanos }
}

/**
 * Pure exact-BigInt evaluation of the causal sub-minute OFI / Stoikov microprice /
 * signed trade aggression unanimous-adverse veto gate. Zero floating-point operations.
 *
 * Uses strictly completed buckets (`bucketStartAt + bucketDurationMs <= evaluatedAt`)
 * inside the trailing `lookbackBuckets` window and exact integer division (truncating toward 0).
 */
export const evaluateHftOfiGate = (
  rawCandidate: unknown,
  rawPolicy: unknown = defaultHftOfiGatePolicy,
): HftOfiGateDecision => {
  const decodedPolicy = decodeHftOfiGatePolicy(rawPolicy)
  if (Result.isFailure(decodedPolicy)) {
    return emptyFailureDecision(FALLBACK_HASH, rawSymbolOrUnknown(rawCandidate), rawSideOrLong(rawCandidate), [
      HftOfiRejectionReason.InvalidPolicy,
    ])
  }
  const policy = decodedPolicy.success
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))

  const decodedCandidate = decodeHftOfiGateCandidate(rawCandidate)
  if (Result.isFailure(decodedCandidate)) {
    return emptyFailureDecision(policyHash, rawSymbolOrUnknown(rawCandidate), rawSideOrLong(rawCandidate), [
      HftOfiRejectionReason.InvalidCandidate,
    ])
  }
  const candidate = decodedCandidate.success

  const quoteSelection = selectCausalWindowBuckets(
    candidate.quoteBuckets,
    candidate.symbol,
    candidate.evaluatedAt,
    policy,
    HftOfiRejectionReason.InvalidQuoteBucketSeries,
  )
  const tradeSelection = selectCausalWindowBuckets(
    candidate.tradeBuckets,
    candidate.symbol,
    candidate.evaluatedAt,
    policy,
    HftOfiRejectionReason.InvalidTradeBucketSeries,
  )

  const invalidReasons: HftOfiRejectionReason[] = []
  const quoteWindowBucketCount = quoteSelection.ok ? quoteSelection.buckets.length : quoteSelection.windowBucketCount
  const tradeWindowBucketCount = tradeSelection.ok ? tradeSelection.buckets.length : tradeSelection.windowBucketCount

  if (!quoteSelection.ok) invalidReasons.push(quoteSelection.reason)
  if (!tradeSelection.ok) invalidReasons.push(tradeSelection.reason)
  if (!quoteSelection.ok || !tradeSelection.ok) {
    return emptyFailureDecision(
      policyHash,
      candidate.symbol,
      candidate.side,
      invalidReasons,
      quoteWindowBucketCount,
      tradeWindowBucketCount,
      false,
    )
  }

  const evaluatedAtNanos = intradayInstantNanos(candidate.evaluatedAt)
  const maxAgeNanos = millisecondsAsNanos(policy.maximumQuoteAgeMs)
  const missingReasons: HftOfiRejectionReason[] = []

  if (quoteSelection.lastCompletedEndNanos === null) {
    missingReasons.push(HftOfiRejectionReason.InsufficientQuoteHistory)
  } else if (evaluatedAtNanos - quoteSelection.lastCompletedEndNanos > maxAgeNanos) {
    missingReasons.push(HftOfiRejectionReason.StaleQuoteBuckets)
  } else if (quoteSelection.buckets.length < policy.minimumQuoteBuckets) {
    missingReasons.push(HftOfiRejectionReason.InsufficientQuoteHistory)
  }

  if (missingReasons.length > 0) {
    const canPassthrough =
      policy.missingDataBehavior === HftOfiMissingDataBehavior.NeutralPassthrough &&
      missingReasons.every(isMissingDataReason)
    return emptyFailureDecision(
      policyHash,
      candidate.symbol,
      candidate.side,
      missingReasons,
      quoteWindowBucketCount,
      tradeWindowBucketCount,
      canPassthrough,
    )
  }

  const sideSign = candidate.side === HftOfiSide.Long ? 1n : -1n

  let ofiSum = 0n
  let displayedSizeSum = 0n
  for (const q of quoteSelection.buckets) {
    ofiSum += BigInt(q.cksOfiAtoms)
    displayedSizeSum += BigInt(q.lastBidSizeAtoms) + BigInt(q.lastAskSizeAtoms)
  }
  const lastQuote = quoteSelection.buckets[quoteSelection.buckets.length - 1]!
  const lastBid = BigInt(lastQuote.lastBidPriceMicros)
  const lastAsk = BigInt(lastQuote.lastAskPriceMicros)
  const lastBidSize = BigInt(lastQuote.lastBidSizeAtoms)
  const lastAskSize = BigInt(lastQuote.lastAskSizeAtoms)
  const spread = lastAsk - lastBid
  const depthSkewRaw = lastBidSize - lastAskSize
  const depthSum = lastBidSize + lastAskSize

  let tradeImbSum = 0n
  let tradeVolumeSum = 0n
  for (const t of tradeSelection.buckets) {
    tradeImbSum += BigInt(t.uptickVolumeAtoms) - BigInt(t.downtickVolumeAtoms)
    tradeVolumeSum += BigInt(t.volumeAtoms)
  }

  const alignedCksOfiAtoms = sideSign * ofiSum
  // Exact algebraic identity for Stoikov microprice tilt sign:
  //   dir * (micro - mid) = dir * (ask - bid) * (bidSize - askSize) / (2 * (bidSize + askSize))
  // avoids IEEE-754 tie-breaking artifacts when bidSize === askSize.
  const alignedDepthSkewAtoms = spread > 0n ? sideSign * depthSkewRaw : 0n
  const alignedTradeImbalanceAtoms = sideSign * tradeImbSum

  const alignedMicropriceTiltBpsMicros =
    spread > 0n && depthSum > 0n
      ? (sideSign * spread * depthSkewRaw * BPS_MICROS_SCALE) / ((lastBid + lastAsk) * depthSum)
      : 0n
  const alignedOfiNormalizedBps = displayedSizeSum > 0n ? (alignedCksOfiAtoms * BPS_SCALE) / displayedSizeSum : 0n
  const alignedTradeAggressionBps = tradeVolumeSum > 0n ? (alignedTradeImbalanceAtoms * BPS_SCALE) / tradeVolumeSum : 0n

  const signals = [alignedCksOfiAtoms, alignedDepthSkewAtoms, alignedTradeImbalanceAtoms]
  let confirmingSignalCount = 0
  let adverseSignalCount = 0
  for (const s of signals) {
    if (s > 0n) confirmingSignalCount += 1
    else if (s < 0n) adverseSignalCount += 1
  }

  const rejectionReasons: HftOfiRejectionReason[] =
    confirmingSignalCount === 0 && adverseSignalCount > 0 ? [HftOfiRejectionReason.UnanimousAdverseMicrostructure] : []

  return finalizeDecision({
    schemaVersion: 'bayn.jev-hft-ofi-gate-decision.v1',
    policyHash,
    symbol: candidate.symbol,
    side: candidate.side,
    admitted: rejectionReasons.length === 0,
    neutralPassthrough: false,
    rejectionReasons,
    quoteWindowBucketCount,
    tradeWindowBucketCount,
    alignedCksOfiAtoms: alignedCksOfiAtoms.toString(),
    alignedDepthSkewAtoms: alignedDepthSkewAtoms.toString(),
    alignedTradeImbalanceAtoms: alignedTradeImbalanceAtoms.toString(),
    alignedMicropriceTiltBpsMicros: alignedMicropriceTiltBpsMicros.toString(),
    alignedOfiNormalizedBps: alignedOfiNormalizedBps.toString(),
    alignedTradeAggressionBps: alignedTradeAggressionBps.toString(),
    confirmingSignalCount,
    adverseSignalCount,
  })
}
