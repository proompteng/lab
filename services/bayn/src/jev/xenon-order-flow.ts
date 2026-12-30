import { Result, Schema } from 'effect'

import { PositiveMicrosSchema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'
import {
  HftOfiMissingDataBehavior,
  HftOfiQuoteBucketSchema,
  HftOfiTradeBucketSchema,
  type HftOfiGatePolicy,
  type HftOfiQuoteBucket,
  type HftOfiTradeBucket,
} from './hft-ofi-gate'
import { parseUtcNanos } from './xenon-observed-market'

export const XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION = 'bayn.xenon-completed-order-flow.v1' as const
export const XENON_ORDER_FLOW_BUCKET_DURATION_MS = 5_000 as const
export const XENON_ORDER_FLOW_LOOKBACK_BUCKETS = 6 as const

const BPS_SCALE = 10_000n
const BUCKET_DURATION_NANOS = BigInt(XENON_ORDER_FLOW_BUCKET_DURATION_MS) * 1_000_000n
const WINDOW_DURATION_NANOS = BigInt(XENON_ORDER_FLOW_LOOKBACK_BUCKETS) * BUCKET_DURATION_NANOS

export const XENON_ORDER_FLOW_GATE_POLICY: HftOfiGatePolicy = Object.freeze({
  schemaVersion: 'bayn.jev-hft-ofi-gate-policy.v1',
  bucketDurationMs: XENON_ORDER_FLOW_BUCKET_DURATION_MS,
  lookbackBuckets: XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
  minimumQuoteBuckets: 1,
  maximumQuoteAgeMs: XENON_ORDER_FLOW_BUCKET_DURATION_MS * XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
  missingDataBehavior: HftOfiMissingDataBehavior.NeutralPassthrough,
})

export const XENON_ORDER_FLOW_THRESHOLDS = Object.freeze({
  quoteBalancedMaxAbsBps: 500n,
  quoteStrongAtLeastBps: 2_500n,
  tradeBalancedMaxAbsBps: 1_000n,
  tradeStrongAtLeastBps: 3_500n,
})

export const OrderFlowCoverageSchema = Schema.Literals([
  'SAMPLED_MULTI_BUCKET',
  'SAMPLED_SPARSE',
  'QUOTES_ONLY',
  'TRADES_ONLY',
  'UNAVAILABLE',
])
export type XenonOrderFlowCoverage = typeof OrderFlowCoverageSchema.Type

export const DirectionalFlowSchema = Schema.Literals([
  'STRONG_FAVORABLE',
  'FAVORABLE',
  'BALANCED',
  'ADVERSE',
  'STRONG_ADVERSE',
  'UNAVAILABLE',
])
export type XenonDirectionalFlow = typeof DirectionalFlowSchema.Type

export const XenonOrderFlowSummarySchema = Schema.Struct({
  orderFlowCoverage: OrderFlowCoverageSchema,
  quoteOrderFlow: DirectionalFlowSchema,
  signedTradeFlow: DirectionalFlowSchema,
})
export type XenonOrderFlowSummary = typeof XenonOrderFlowSummarySchema.Type

export const UNAVAILABLE_ORDER_FLOW_SUMMARY: XenonOrderFlowSummary = Object.freeze({
  orderFlowCoverage: 'UNAVAILABLE',
  quoteOrderFlow: 'UNAVAILABLE',
  signedTradeFlow: 'UNAVAILABLE',
})

const NonZeroTradeBucketSchema = HftOfiTradeBucketSchema.check(
  Schema.makeFilter((bucket) =>
    Schema.is(PositiveMicrosSchema)(bucket.volumeAtoms)
      ? []
      : [{ path: ['volumeAtoms'], issue: 'completed trade bucket volumeAtoms must be positive' }],
  ),
)

export const Completed5sOrderFlowEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION),
  feed: Schema.Literal('iex'),
  symbol: SymbolSchema,
  cutoffAt: UtcInstantSchema,
  bucketDurationMs: Schema.Literal(XENON_ORDER_FLOW_BUCKET_DURATION_MS),
  lookbackBuckets: Schema.Literal(XENON_ORDER_FLOW_LOOKBACK_BUCKETS),
  quoteBuckets: Schema.Array(HftOfiQuoteBucketSchema).check(Schema.isMaxLength(XENON_ORDER_FLOW_LOOKBACK_BUCKETS)),
  tradeBuckets: Schema.Array(NonZeroTradeBucketSchema).check(Schema.isMaxLength(XENON_ORDER_FLOW_LOOKBACK_BUCKETS)),
})
export type Completed5sOrderFlowEvidence = typeof Completed5sOrderFlowEvidenceSchema.Type

export interface Completed5sSymbolBuckets {
  readonly quoteBuckets: readonly HftOfiQuoteBucket[]
  readonly tradeBuckets: readonly HftOfiTradeBucket[]
}

const isQuoteBucket = Schema.is(HftOfiQuoteBucketSchema)
const isNonZeroTradeBucket = Schema.is(NonZeroTradeBucketSchema)
const decodeEvidence = Schema.decodeUnknownResult(Completed5sOrderFlowEvidenceSchema, strictParseOptions)

interface SessionBoundsNanos {
  readonly observedAtNanos: bigint
  readonly sessionOpenNanos: bigint
  readonly sessionCloseNanos: bigint
  readonly windowStartNanos: bigint
}

const parseSessionBounds = (input: {
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
}): SessionBoundsNanos | undefined => {
  const observedAtNanos = parseUtcNanos(input.observedAt)
  const sessionOpenNanos = parseUtcNanos(input.sessionOpenAt)
  const sessionCloseNanos = parseUtcNanos(input.sessionCloseAt)
  if (
    observedAtNanos === null ||
    sessionOpenNanos === null ||
    sessionCloseNanos === null ||
    sessionOpenNanos >= sessionCloseNanos ||
    observedAtNanos < sessionOpenNanos
  ) {
    return undefined
  }
  return {
    observedAtNanos,
    sessionOpenNanos,
    sessionCloseNanos,
    windowStartNanos: observedAtNanos - WINDOW_DURATION_NANOS,
  }
}

const validateBucketStart = (
  bucket: { readonly symbol: string; readonly bucketStartAt: string },
  expectedSymbol: string,
  prevStartNanos: bigint | null,
  bounds: SessionBoundsNanos,
): { readonly startNanos: bigint; readonly endNanos: bigint } | undefined => {
  if (bucket.symbol !== expectedSymbol) return undefined
  const startNanos = parseUtcNanos(bucket.bucketStartAt)
  if (startNanos === null || startNanos % BUCKET_DURATION_NANOS !== 0n) return undefined
  if (prevStartNanos !== null && startNanos <= prevStartNanos) return undefined
  const endNanos = startNanos + BUCKET_DURATION_NANOS
  if (endNanos > bounds.observedAtNanos || endNanos > bounds.sessionCloseNanos) return undefined
  return { startNanos, endNanos }
}

export const validateCompleted5sSymbolBuckets = (input: {
  readonly symbol: string
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly quoteBuckets: readonly HftOfiQuoteBucket[]
  readonly tradeBuckets: readonly HftOfiTradeBucket[]
}): boolean => {
  const bounds = parseSessionBounds(input)
  if (bounds === undefined) return false
  if (
    input.quoteBuckets.length > XENON_ORDER_FLOW_LOOKBACK_BUCKETS ||
    input.tradeBuckets.length > XENON_ORDER_FLOW_LOOKBACK_BUCKETS
  ) {
    return false
  }
  let prevQuoteStart: bigint | null = null
  for (const bucket of input.quoteBuckets) {
    if (!isQuoteBucket(bucket)) return false
    const timing = validateBucketStart(bucket, input.symbol, prevQuoteStart, bounds)
    if (
      timing === undefined ||
      timing.startNanos < bounds.sessionOpenNanos ||
      timing.endNanos <= bounds.windowStartNanos
    ) {
      return false
    }
    prevQuoteStart = timing.startNanos
  }
  let prevTradeStart: bigint | null = null
  for (const bucket of input.tradeBuckets) {
    if (!isNonZeroTradeBucket(bucket)) return false
    const timing = validateBucketStart(bucket, input.symbol, prevTradeStart, bounds)
    if (
      timing === undefined ||
      timing.startNanos < bounds.sessionOpenNanos ||
      timing.endNanos <= bounds.windowStartNanos
    ) {
      return false
    }
    prevTradeStart = timing.startNanos
  }
  return true
}

const compactSeries = <T extends { readonly symbol: string; readonly bucketStartAt: string }>(
  buckets: readonly T[],
  symbol: string,
  bounds: SessionBoundsNanos,
  isValid: (bucket: unknown) => bucket is T,
  label: string,
): Result.Result<readonly T[], JevContractError> => {
  const kept: T[] = []
  let prevStartNanos: bigint | null = null
  for (const bucket of buckets) {
    if (!isValid(bucket)) {
      return Result.fail(new JevContractError({ message: `Invalid completed 5s ${label} bucket for ${symbol}` }))
    }
    const timing = validateBucketStart(bucket, symbol, prevStartNanos, bounds)
    if (timing === undefined) {
      return Result.fail(
        new JevContractError({ message: `Completed 5s ${label} bucket violates cadence or bounds for ${symbol}` }),
      )
    }
    prevStartNanos = timing.startNanos
    if (timing.startNanos < bounds.sessionOpenNanos || timing.endNanos <= bounds.windowStartNanos) {
      continue
    }
    kept.push(Object.freeze({ ...bucket }))
  }
  if (kept.length > XENON_ORDER_FLOW_LOOKBACK_BUCKETS) {
    return Result.fail(
      new JevContractError({ message: `Completed 5s ${label} bucket count exceeds lookback window for ${symbol}` }),
    )
  }
  return Result.succeed(Object.freeze(kept))
}

export const compactCompleted5sSymbolBuckets = (input: {
  readonly symbol: string
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly buckets: Completed5sSymbolBuckets | undefined
}): Result.Result<Completed5sSymbolBuckets, JevContractError> =>
  Result.gen(function* () {
    const bounds = parseSessionBounds(input)
    if (bounds === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: `Invalid session bounds for completed 5s order flow (${input.symbol})` }),
      )
    }
    if (input.buckets === undefined) {
      return Object.freeze({
        quoteBuckets: Object.freeze([]),
        tradeBuckets: Object.freeze([]),
      })
    }
    const quoteBuckets = yield* compactSeries(input.buckets.quoteBuckets, input.symbol, bounds, isQuoteBucket, 'quote')
    const tradeBuckets = yield* compactSeries(
      input.buckets.tradeBuckets,
      input.symbol,
      bounds,
      isNonZeroTradeBucket,
      'trade',
    )
    return Object.freeze({ quoteBuckets, tradeBuckets })
  })

export const buildCompleted5sOrderFlowEvidence = (input: {
  readonly symbol: string
  readonly observedAt: string
  readonly sessionOpenAt: string
  readonly sessionCloseAt: string
  readonly buckets: Completed5sSymbolBuckets | undefined
}): Result.Result<Completed5sOrderFlowEvidence, JevContractError> =>
  compactCompleted5sSymbolBuckets(input).pipe(
    Result.map((compacted) =>
      Object.freeze({
        schemaVersion: XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION,
        feed: 'iex' as const,
        symbol: input.symbol,
        cutoffAt: input.observedAt,
        bucketDurationMs: XENON_ORDER_FLOW_BUCKET_DURATION_MS,
        lookbackBuckets: XENON_ORDER_FLOW_LOOKBACK_BUCKETS,
        quoteBuckets: compacted.quoteBuckets,
        tradeBuckets: compacted.tradeBuckets,
      }),
    ),
  )

export const verifyCompleted5sOrderFlowEvidence = (
  raw: unknown,
  expected: {
    readonly symbol: string
    readonly feed: string
    readonly observedAt: string
    readonly sessionOpenAt: string
    readonly sessionCloseAt: string
  },
): Completed5sOrderFlowEvidence | undefined => {
  const decoded = decodeEvidence(raw)
  if (Result.isFailure(decoded)) return undefined
  const evidence = decoded.success
  if (
    evidence.feed !== expected.feed ||
    evidence.symbol !== expected.symbol ||
    evidence.cutoffAt !== expected.observedAt
  ) {
    return undefined
  }
  if (
    !validateCompleted5sSymbolBuckets({
      symbol: evidence.symbol,
      observedAt: evidence.cutoffAt,
      sessionOpenAt: expected.sessionOpenAt,
      sessionCloseAt: expected.sessionCloseAt,
      quoteBuckets: evidence.quoteBuckets,
      tradeBuckets: evidence.tradeBuckets,
    })
  ) {
    return undefined
  }
  return evidence
}

const classifyDirectionalBps = (
  alignedBps: bigint,
  balancedMaxAbsBps: bigint,
  strongAtLeastBps: bigint,
): Exclude<XenonDirectionalFlow, 'UNAVAILABLE'> => {
  if (alignedBps >= strongAtLeastBps) return 'STRONG_FAVORABLE'
  if (alignedBps > balancedMaxAbsBps) return 'FAVORABLE'
  if (alignedBps <= -strongAtLeastBps) return 'STRONG_ADVERSE'
  if (alignedBps < -balancedMaxAbsBps) return 'ADVERSE'
  return 'BALANCED'
}

export const classifyCompleted5sOrderFlow = (
  evidence: Pick<Completed5sOrderFlowEvidence, 'quoteBuckets' | 'tradeBuckets'> | undefined,
  side: 'LONG' | 'SHORT',
): XenonOrderFlowSummary => {
  if (evidence === undefined) return UNAVAILABLE_ORDER_FLOW_SUMMARY
  const { quoteBuckets, tradeBuckets } = evidence
  const quoteCount = quoteBuckets.length
  const tradeCount = tradeBuckets.length
  const orderFlowCoverage: XenonOrderFlowCoverage =
    quoteCount === 0 && tradeCount === 0
      ? 'UNAVAILABLE'
      : quoteCount > 0 && tradeCount === 0
        ? 'QUOTES_ONLY'
        : quoteCount === 0 && tradeCount > 0
          ? 'TRADES_ONLY'
          : quoteCount >= 2 && tradeCount >= 2
            ? 'SAMPLED_MULTI_BUCKET'
            : 'SAMPLED_SPARSE'

  const sideSign = side === 'LONG' ? 1n : -1n

  let quoteOrderFlow: XenonDirectionalFlow = 'UNAVAILABLE'
  if (quoteCount > 0) {
    let ofiSum = 0n
    let displayedSizeSum = 0n
    for (const q of quoteBuckets) {
      ofiSum += BigInt(q.cksOfiAtoms)
      displayedSizeSum += BigInt(q.lastBidSizeAtoms) + BigInt(q.lastAskSizeAtoms)
    }
    if (displayedSizeSum > 0n) {
      const alignedOfiNormalizedBps = (sideSign * ofiSum * BPS_SCALE) / displayedSizeSum
      quoteOrderFlow = classifyDirectionalBps(
        alignedOfiNormalizedBps,
        XENON_ORDER_FLOW_THRESHOLDS.quoteBalancedMaxAbsBps,
        XENON_ORDER_FLOW_THRESHOLDS.quoteStrongAtLeastBps,
      )
    }
  }

  let signedTradeFlow: XenonDirectionalFlow = 'UNAVAILABLE'
  if (tradeCount > 0) {
    let tradeImbSum = 0n
    let tradeVolumeSum = 0n
    let signedVolumeSum = 0n
    for (const t of tradeBuckets) {
      const uptick = BigInt(t.uptickVolumeAtoms)
      const downtick = BigInt(t.downtickVolumeAtoms)
      tradeImbSum += uptick - downtick
      tradeVolumeSum += BigInt(t.volumeAtoms)
      signedVolumeSum += uptick + downtick
    }
    if (tradeVolumeSum > 0n && signedVolumeSum > 0n) {
      const alignedTradeAggressionBps = (sideSign * tradeImbSum * BPS_SCALE) / tradeVolumeSum
      signedTradeFlow = classifyDirectionalBps(
        alignedTradeAggressionBps,
        XENON_ORDER_FLOW_THRESHOLDS.tradeBalancedMaxAbsBps,
        XENON_ORDER_FLOW_THRESHOLDS.tradeStrongAtLeastBps,
      )
    }
  }

  return Object.freeze({
    orderFlowCoverage,
    quoteOrderFlow,
    signedTradeFlow,
  })
}
