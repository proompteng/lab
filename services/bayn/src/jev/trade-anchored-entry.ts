import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { EquityCutFeed } from '../market-data/sip/provenance'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignalRowSymbolSchema,
  SignedMicrosSchema,
  UnsignedMicrosSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { BPS, MICROS } from '../strategy/execution-model/model'
import { JevContractError } from './contract'

export const DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS = 5

const MAX_SPREAD_CEILING_BPS = Number(2n * BPS)
const MAX_RATIO_BPS = Number(BPS)
const MAX_OFFSET_BPS = Number(BPS - 1n)

export enum TradeAnchoredEntrySide {
  Long = 'LONG',
  Short = 'SHORT',
}

export enum TradeAnchoredEntryRejectionReason {
  FeedMismatch = 'FEED_MISMATCH',
  CrossedOrInvalidQuote = 'CROSSED_OR_INVALID_QUOTE',
  InvalidQuoteProvenance = 'INVALID_QUOTE_PROVENANCE',
  FutureQuote = 'FUTURE_QUOTE',
  StaleQuote = 'STALE_QUOTE',
  DisplayedIexSpreadExceedsCeiling = 'DISPLAYED_IEX_SPREAD_EXCEEDS_CEILING',
  InvalidTradePrice = 'INVALID_TRADE_PRICE',
  InvalidTradeProvenance = 'INVALID_TRADE_PROVENANCE',
  FutureTrade = 'FUTURE_TRADE',
  StaleTrade = 'STALE_TRADE',
  TradeOutsideQuoteEnvelope = 'TRADE_OUTSIDE_QUOTE_ENVELOPE',
  InvalidBarClosePrice = 'INVALID_BAR_CLOSE_PRICE',
  TradeToBarCloseDriftExceedsCap = 'TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP',
  InvalidBracketPrices = 'INVALID_BRACKET_PRICES',
  EntryLimitNonPositive = 'ENTRY_LIMIT_NON_POSITIVE',
  EntryLimitCrossesTakeProfit = 'ENTRY_LIMIT_CROSSES_TAKE_PROFIT',
  EntryLimitCrossesStop = 'ENTRY_LIMIT_CROSSES_STOP',
  EffectiveStopDistanceBelowMinimum = 'EFFECTIVE_STOP_DISTANCE_BELOW_MINIMUM',
}

const PositiveSafeAgeMsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const SpreadCeilingBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_SPREAD_CEILING_BPS))
const DriftBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_RATIO_BPS))
const OffsetBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_OFFSET_BPS))
const MinimumStopDistanceBpsSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(MAX_RATIO_BPS))

export const TradeAnchoredEntryPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-trade-anchored-entry-policy.v1'),
  feed: Schema.Literal(EquityCutFeed.Iex),
  maximumDisplayedIexSpreadBps: SpreadCeilingBpsSchema,
  maximumTradeToBarCloseDriftBps: DriftBpsSchema,
  maximumEntryLimitOffsetBps: OffsetBpsSchema,
  minimumEffectiveStopDistanceBps: MinimumStopDistanceBpsSchema,
  maximumTradeAgeMs: PositiveSafeAgeMsSchema,
  maximumQuoteAgeMs: PositiveSafeAgeMsSchema,
  baselineFlatSpreadCapBps: Schema.optionalKey(SpreadCeilingBpsSchema),
}).check(
  Schema.makeFilter((policy) =>
    policy.baselineFlatSpreadCapBps === undefined ||
    policy.baselineFlatSpreadCapBps <= policy.maximumDisplayedIexSpreadBps
      ? []
      : [
          {
            path: ['baselineFlatSpreadCapBps'],
            issue: 'baselineFlatSpreadCapBps must be less than or equal to maximumDisplayedIexSpreadBps',
          },
        ],
  ),
)
export type TradeAnchoredEntryPolicy = typeof TradeAnchoredEntryPolicySchema.Type

/**
 * Default free-plan (`feed=iex`) trade-anchored entry policy:
 * - Recovers sparse single-venue IEX top-of-book spreads up to a 50 bps sanity ceiling when a fresh executed
 *   trade agrees with the completed 1m bar close within 10 bps and sits inside displayed `[bid, ask]`.
 * - Anchors entry limit orders to `freshTrade +/- 5 bps` (clamped inside `[bid, ask]` when spreads are tight).
 * - Enforces a minimum 15 bps effective protective stop distance across the executable fill band so adverse
 *   pre-fill drift cannot collapse protective stops into hair-trigger stops.
 */
export const defaultTradeAnchoredEntryPolicy: TradeAnchoredEntryPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-trade-anchored-entry-policy.v1',
  feed: EquityCutFeed.Iex,
  maximumDisplayedIexSpreadBps: 50,
  maximumTradeToBarCloseDriftBps: 10,
  maximumEntryLimitOffsetBps: 5,
  minimumEffectiveStopDistanceBps: 15,
  maximumTradeAgeMs: 10_000,
  maximumQuoteAgeMs: 10_000,
})

export const defaultTradeAnchoredEntryPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(defaultTradeAnchoredEntryPolicy),
)

/**
 * Explicit opt-in pricing mode flag for Jev entry quotes, proposals, and entry compilation.
 * Unset / `'quote'` preserves exact v45 quote-based pricing and 5 bps flat spread gate;
 * `'trade-anchored'` enables free-plan IEX trade-anchored pricing & spread recovery.
 */
export type EntryPricingMode =
  | { readonly mode: 'quote' }
  | {
      readonly mode: 'trade-anchored'
      readonly policy?: TradeAnchoredEntryPolicy
    }

export const defaultEntryPricingMode: EntryPricingMode = Object.freeze({ mode: 'quote' })

export const TradeAnchoredProposalContextSchema = Schema.Struct({
  feed: Schema.String,
  observedAt: UtcSourceTimestampSchema,
  quote: Schema.Struct({
    bidPriceMicros: SignedMicrosSchema,
    askPriceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  freshTrade: Schema.Struct({
    priceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  completedBarClosePriceMicros: Schema.optionalKey(SignedMicrosSchema),
})
export type TradeAnchoredProposalContext = typeof TradeAnchoredProposalContextSchema.Type

export const TradeAnchoredQuoteAnchorObservationSchema = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  feed: Schema.String,
  observedAt: UtcSourceTimestampSchema,
  quote: Schema.Struct({
    bidPriceMicros: SignedMicrosSchema,
    askPriceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  freshTrade: Schema.Struct({
    priceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  completedBarClosePriceMicros: SignedMicrosSchema,
})
export type TradeAnchoredQuoteAnchorObservation = typeof TradeAnchoredQuoteAnchorObservationSchema.Type

export interface TradeAnchoredQuoteAnchorDecision {
  readonly admitted: boolean
  readonly rejectionReason: TradeAnchoredEntryRejectionReason | null
  readonly anchorPriceMicros: string | null
  readonly displayedIexSpreadBpsMicros: string | null
  readonly tradeToCloseDriftBpsMicros: string | null
  readonly recoveredFromWideIexSpread: boolean
}

export const TradeAnchoredEntryObservationSchema = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  side: Schema.Enum(TradeAnchoredEntrySide),
  // Keep feed open on the observation envelope so wrong-feed inputs fail closed with FEED_MISMATCH.
  feed: Schema.String,
  observedAt: UtcSourceTimestampSchema,
  quote: Schema.Struct({
    // Accept signed integer micros on the envelope so non-positive/crossed books fail closed cleanly.
    bidPriceMicros: SignedMicrosSchema,
    askPriceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  freshTrade: Schema.Struct({
    priceMicros: SignedMicrosSchema,
    eventAt: UtcSourceTimestampSchema,
    ingestedAt: Schema.optionalKey(UtcSourceTimestampSchema),
  }),
  completedBarClosePriceMicros: SignedMicrosSchema,
  stopPriceMicros: SignedMicrosSchema,
  takeProfitPriceMicros: SignedMicrosSchema,
})
export type TradeAnchoredEntryObservation = typeof TradeAnchoredEntryObservationSchema.Type

const TradeAnchoredEntryDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-trade-anchored-entry-decision.v1'),
  policyHash: Sha256Schema,
  symbol: SignalRowSymbolSchema,
  side: Schema.Enum(TradeAnchoredEntrySide),
  admitted: Schema.Boolean,
  rejectionReason: Schema.NullOr(Schema.Enum(TradeAnchoredEntryRejectionReason)),
  anchorPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  entryLimitPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  effectiveStopDistanceBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  displayedIexSpreadBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  tradeToCloseDriftBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  recoveredFromWideIexSpread: Schema.Boolean,
  clampedToDisplayedQuote: Schema.Boolean,
})

export const TradeAnchoredEntryDecisionSchema = Schema.Struct({
  ...TradeAnchoredEntryDecisionMaterialSchema.fields,
  receiptHash: Sha256Schema,
}).check(
  Schema.makeFilter((decision) => {
    const { receiptHash, ...material } = decision
    const hash = canonicalHashV1Result(material)
    const consistentVerdict = decision.admitted
      ? decision.rejectionReason === null &&
        decision.anchorPriceMicros !== null &&
        decision.entryLimitPriceMicros !== null &&
        decision.effectiveStopDistanceBpsMicros !== null &&
        decision.displayedIexSpreadBpsMicros !== null &&
        decision.tradeToCloseDriftBpsMicros !== null
      : decision.rejectionReason !== null && !decision.recoveredFromWideIexSpread
    return consistentVerdict && Result.isSuccess(hash) && hash.success === receiptHash
      ? []
      : [{ path: [], issue: 'trade-anchored entry decision verdict, fields, and receiptHash must agree' }]
  }),
)
export type TradeAnchoredEntryDecision = typeof TradeAnchoredEntryDecisionSchema.Type

const RejectionCountsSchema = Schema.Struct({
  [TradeAnchoredEntryRejectionReason.FeedMismatch]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.InvalidQuoteProvenance]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.FutureQuote]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.StaleQuote]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.InvalidTradePrice]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.InvalidTradeProvenance]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.FutureTrade]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.StaleTrade]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.InvalidBarClosePrice]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.InvalidBracketPrices]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.EntryLimitNonPositive]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop]: NonNegativeIntegerSchema,
  [TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum]: NonNegativeIntegerSchema,
})
export type TradeAnchoredEntryRejectionCounts = typeof RejectionCountsSchema.Type

export const SymbolIexSpreadRecoverySchema = Schema.Struct({
  symbol: SignalRowSymbolSchema,
  observationCount: NonNegativeIntegerSchema,
  admittedCount: NonNegativeIntegerSchema,
  admittedTightSpreadCount: NonNegativeIntegerSchema,
  baselineStarvedCount: NonNegativeIntegerSchema,
  recoveredFromWideIexSpreadCount: NonNegativeIntegerSchema,
  starvedBlockedBySanityCeilingCount: NonNegativeIntegerSchema,
  starvedBlockedByDriftOrTradeGuardCount: NonNegativeIntegerSchema,
  starvedBlockedByStopOrBracketGuardCount: NonNegativeIntegerSchema,
  admissionRateBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  starvedRecoveryRateBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  rejectionCounts: RejectionCountsSchema,
})
export type SymbolIexSpreadRecovery = typeof SymbolIexSpreadRecoverySchema.Type

const IexSpreadRecoveryReportMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-iex-spread-recovery-report.v1'),
  policy: TradeAnchoredEntryPolicySchema,
  policyHash: Sha256Schema,
  baselineFlatSpreadCapBps: SpreadCeilingBpsSchema,
  observationCount: NonNegativeIntegerSchema,
  admittedCount: NonNegativeIntegerSchema,
  admittedTightSpreadCount: NonNegativeIntegerSchema,
  baselineStarvedCount: NonNegativeIntegerSchema,
  recoveredFromWideIexSpreadCount: NonNegativeIntegerSchema,
  starvedBlockedBySanityCeilingCount: NonNegativeIntegerSchema,
  starvedBlockedByDriftOrTradeGuardCount: NonNegativeIntegerSchema,
  starvedBlockedByStopOrBracketGuardCount: NonNegativeIntegerSchema,
  starvedSymbolCount: NonNegativeIntegerSchema,
  recoveredSymbolCount: NonNegativeIntegerSchema,
  admissionRateBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  starvedRecoveryRateBpsMicros: Schema.NullOr(UnsignedMicrosSchema),
  rejectionCounts: RejectionCountsSchema,
  symbols: Schema.Array(SymbolIexSpreadRecoverySchema),
})

export const IexSpreadRecoveryReportSchema = Schema.Struct({
  ...IexSpreadRecoveryReportMaterialSchema.fields,
  receiptHash: Sha256Schema,
}).check(
  Schema.makeFilter((report) => {
    const { receiptHash, ...material } = report
    const hash = canonicalHashV1Result(material)
    return Result.isSuccess(hash) && hash.success === receiptHash
      ? []
      : [{ path: ['receiptHash'], issue: 'report receiptHash must match canonicalHashV1Result of report material' }]
  }),
)
export type IexSpreadRecoveryReport = typeof IexSpreadRecoveryReportSchema.Type

const decodePolicySync = Schema.decodeUnknownSync(TradeAnchoredEntryPolicySchema, strictParseOptions)
const decodeObservationSync = Schema.decodeUnknownSync(TradeAnchoredEntryObservationSchema, strictParseOptions)
const decodeQuoteAnchorObservationSync = Schema.decodeUnknownSync(
  TradeAnchoredQuoteAnchorObservationSchema,
  strictParseOptions,
)

export const decodeTradeAnchoredEntryPolicy = (
  input: unknown,
): Result.Result<TradeAnchoredEntryPolicy, JevContractError> =>
  Schema.decodeUnknownResult(
    TradeAnchoredEntryPolicySchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Trade-anchored entry policy is invalid', cause })),
  )

export const decodeTradeAnchoredEntryObservation = (
  input: unknown,
): Result.Result<TradeAnchoredEntryObservation, JevContractError> =>
  Schema.decodeUnknownResult(
    TradeAnchoredEntryObservationSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Trade-anchored entry observation is invalid', cause })),
  )

export const tradeAnchoredEntryPolicyHash = (
  policy: TradeAnchoredEntryPolicy,
): Result.Result<string, JevContractError> =>
  Result.gen(function* () {
    const valid = yield* decodeTradeAnchoredEntryPolicy(policy)
    return yield* canonicalHashV1Result(valid).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash trade-anchored entry policy', cause }),
      ),
    )
  })

/** Floored millionths of a basis point via exact BigInt division. Gates never compare rounded telemetry. */
const asBpsMicrosString = (numerator: bigint, denominator: bigint): string =>
  ((numerator * BPS * MICROS) / denominator).toString()

const rateBpsMicros = (count: number, total: number): string | null =>
  total === 0 ? null : asBpsMicrosString(BigInt(count), BigInt(total))

interface DecisionMetrics {
  readonly anchorPriceMicros?: string | null
  readonly entryLimitPriceMicros?: string | null
  readonly effectiveStopDistanceBpsMicros?: string | null
  readonly displayedIexSpreadBpsMicros?: string | null
  readonly tradeToCloseDriftBpsMicros?: string | null
  readonly clampedToDisplayedQuote?: boolean
}

const finalizeDecision = (
  material: typeof TradeAnchoredEntryDecisionMaterialSchema.Type,
): TradeAnchoredEntryDecision => ({
  ...material,
  receiptHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const rejectDecision = (
  policyHash: string,
  observation: TradeAnchoredEntryObservation,
  rejectionReason: TradeAnchoredEntryRejectionReason,
  metrics: DecisionMetrics = {},
): TradeAnchoredEntryDecision =>
  finalizeDecision({
    schemaVersion: 'bayn.jev-trade-anchored-entry-decision.v1',
    policyHash,
    symbol: observation.symbol,
    side: observation.side,
    admitted: false,
    rejectionReason,
    anchorPriceMicros: metrics.anchorPriceMicros ?? null,
    entryLimitPriceMicros: metrics.entryLimitPriceMicros ?? null,
    effectiveStopDistanceBpsMicros: metrics.effectiveStopDistanceBpsMicros ?? null,
    displayedIexSpreadBpsMicros: metrics.displayedIexSpreadBpsMicros ?? null,
    tradeToCloseDriftBpsMicros: metrics.tradeToCloseDriftBpsMicros ?? null,
    recoveredFromWideIexSpread: false,
    clampedToDisplayedQuote: metrics.clampedToDisplayedQuote ?? false,
  })

const checkTimestampFreshness = (
  observedAt: string,
  eventAt: string,
  ingestedAt: string | undefined,
  maximumAgeMs: number,
  reasons: {
    readonly provenance: TradeAnchoredEntryRejectionReason
    readonly future: TradeAnchoredEntryRejectionReason
    readonly stale: TradeAnchoredEntryRejectionReason
  },
): TradeAnchoredEntryRejectionReason | null => {
  const ageNanos = intradayAgeNanos(observedAt, eventAt)
  if (ageNanos < 0n) return reasons.future
  if (ingestedAt !== undefined) {
    if (compareIntradayInstants(ingestedAt, observedAt) > 0) return reasons.future
    if (compareIntradayInstants(ingestedAt, eventAt) < 0) return reasons.provenance
  }
  if (ageNanos > millisecondsAsNanos(maximumAgeMs)) return reasons.stale
  return null
}

interface EvaluatedObservation {
  readonly decision: TradeAnchoredEntryDecision
  readonly baselineStarved: boolean
}

type PreBracketAnchorEvaluation =
  | {
      readonly admitted: false
      readonly rejectionReason: TradeAnchoredEntryRejectionReason
      readonly metrics: DecisionMetrics
      readonly baselineStarved: boolean
    }
  | {
      readonly admitted: true
      readonly bid: bigint
      readonly ask: bigint
      readonly anchor: bigint
      readonly displayedIexSpreadBpsMicros: string
      readonly tradeToCloseDriftBpsMicros: string
      readonly wideIexSpread: boolean
    }

const evaluatePreBracketAnchor = (
  observation: TradeAnchoredQuoteAnchorObservation,
  policy: TradeAnchoredEntryPolicy,
): PreBracketAnchorEvaluation => {
  if (observation.feed !== policy.feed) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.FeedMismatch,
      metrics: {},
      baselineStarved: false,
    }
  }

  const bid = BigInt(observation.quote.bidPriceMicros)
  const ask = BigInt(observation.quote.askPriceMicros)
  if (bid <= 0n || ask <= 0n || bid > ask) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote,
      metrics: {},
      baselineStarved: false,
    }
  }

  const quoteTimeFailure = checkTimestampFreshness(
    observation.observedAt,
    observation.quote.eventAt,
    observation.quote.ingestedAt,
    policy.maximumQuoteAgeMs,
    {
      provenance: TradeAnchoredEntryRejectionReason.InvalidQuoteProvenance,
      future: TradeAnchoredEntryRejectionReason.FutureQuote,
      stale: TradeAnchoredEntryRejectionReason.StaleQuote,
    },
  )
  if (quoteTimeFailure !== null) {
    return {
      admitted: false,
      rejectionReason: quoteTimeFailure,
      metrics: {},
      baselineStarved: false,
    }
  }

  const spread = ask - bid
  const twiceMidpoint = ask + bid
  const displayedIexSpreadBpsMicros = asBpsMicrosString(2n * spread, twiceMidpoint)
  const baselineSpreadBps = policy.baselineFlatSpreadCapBps ?? DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS
  const wideIexSpread = spread * 2n * BPS > BigInt(baselineSpreadBps) * twiceMidpoint

  if (spread * 2n * BPS > BigInt(policy.maximumDisplayedIexSpreadBps) * twiceMidpoint) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling,
      metrics: { displayedIexSpreadBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  const tradePrice = BigInt(observation.freshTrade.priceMicros)
  if (tradePrice <= 0n) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.InvalidTradePrice,
      metrics: { displayedIexSpreadBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  const tradeTimeFailure = checkTimestampFreshness(
    observation.observedAt,
    observation.freshTrade.eventAt,
    observation.freshTrade.ingestedAt,
    policy.maximumTradeAgeMs,
    {
      provenance: TradeAnchoredEntryRejectionReason.InvalidTradeProvenance,
      future: TradeAnchoredEntryRejectionReason.FutureTrade,
      stale: TradeAnchoredEntryRejectionReason.StaleTrade,
    },
  )
  if (tradeTimeFailure !== null) {
    return {
      admitted: false,
      rejectionReason: tradeTimeFailure,
      metrics: { displayedIexSpreadBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  if (tradePrice < bid || tradePrice > ask) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope,
      metrics: { displayedIexSpreadBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  const barClose = BigInt(observation.completedBarClosePriceMicros)
  if (barClose <= 0n) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.InvalidBarClosePrice,
      metrics: { displayedIexSpreadBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  const tradeToCloseAbsDiff = tradePrice >= barClose ? tradePrice - barClose : barClose - tradePrice
  const tradeToCloseDriftBpsMicros = asBpsMicrosString(tradeToCloseAbsDiff, barClose)
  if (tradeToCloseAbsDiff * BPS > BigInt(policy.maximumTradeToBarCloseDriftBps) * barClose) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap,
      metrics: { displayedIexSpreadBpsMicros, tradeToCloseDriftBpsMicros },
      baselineStarved: wideIexSpread,
    }
  }

  return {
    admitted: true,
    bid,
    ask,
    anchor: tradePrice,
    displayedIexSpreadBpsMicros,
    tradeToCloseDriftBpsMicros,
    wideIexSpread,
  }
}

/**
 * Evaluates pre-bracket trade-anchored IEX quote eligibility (feed, quote/trade freshness,
 * spread <= sanity ceiling, trade inside displayed [bid, ask], and trade-to-bar-close drift cap).
 * Used for opt-in batch candidate screening prior to proposal bracket/stop-floor evaluation.
 */
export const evaluateTradeAnchoredQuoteAnchor = (input: {
  readonly observation: unknown
  readonly policy?: unknown
}): TradeAnchoredQuoteAnchorDecision => {
  const policy = decodePolicySync(input.policy ?? defaultTradeAnchoredEntryPolicy)
  const observation = decodeQuoteAnchorObservationSync(input.observation)
  const evaluated = evaluatePreBracketAnchor(observation, policy)
  if (!evaluated.admitted) {
    return {
      admitted: false,
      rejectionReason: evaluated.rejectionReason,
      anchorPriceMicros: null,
      displayedIexSpreadBpsMicros: evaluated.metrics.displayedIexSpreadBpsMicros ?? null,
      tradeToCloseDriftBpsMicros: evaluated.metrics.tradeToCloseDriftBpsMicros ?? null,
      recoveredFromWideIexSpread: false,
    }
  }
  return {
    admitted: true,
    rejectionReason: null,
    anchorPriceMicros: evaluated.anchor.toString(),
    displayedIexSpreadBpsMicros: evaluated.displayedIexSpreadBpsMicros,
    tradeToCloseDriftBpsMicros: evaluated.tradeToCloseDriftBpsMicros,
    recoveredFromWideIexSpread: evaluated.wideIexSpread,
  }
}

const evaluateDecoded = (
  observation: TradeAnchoredEntryObservation,
  policy: TradeAnchoredEntryPolicy,
  policyHash: string,
): EvaluatedObservation => {
  const preBracket = evaluatePreBracketAnchor(observation, policy)
  if (!preBracket.admitted) {
    return {
      decision: rejectDecision(policyHash, observation, preBracket.rejectionReason, preBracket.metrics),
      baselineStarved: preBracket.baselineStarved,
    }
  }
  const { bid, ask, anchor, displayedIexSpreadBpsMicros, tradeToCloseDriftBpsMicros, wideIexSpread } = preBracket

  const stop = BigInt(observation.stopPriceMicros)
  const takeProfit = BigInt(observation.takeProfitPriceMicros)
  const validBracketOrder =
    stop > 0n &&
    takeProfit > 0n &&
    (observation.side === TradeAnchoredEntrySide.Long ? stop < takeProfit : stop > takeProfit)
  if (!validBracketOrder) {
    return {
      decision: rejectDecision(policyHash, observation, TradeAnchoredEntryRejectionReason.InvalidBracketPrices, {
        displayedIexSpreadBpsMicros,
        tradeToCloseDriftBpsMicros,
      }),
      baselineStarved: wideIexSpread,
    }
  }

  const anchorPriceMicros = anchor.toString()
  const offsetBps = BigInt(policy.maximumEntryLimitOffsetBps)

  let entryLimit: bigint
  let clampedToDisplayedQuote: boolean
  if (observation.side === TradeAnchoredEntrySide.Long) {
    const rawLimit = (anchor * (BPS + offsetBps)) / BPS
    const quantizedLimit = quantizeInstrumentPriceMicros(observation.symbol, rawLimit, 'UP')
    if (quantizedLimit > ask) {
      entryLimit = quantizeInstrumentPriceMicros(observation.symbol, ask, 'DOWN')
      clampedToDisplayedQuote = true
    } else {
      entryLimit = quantizedLimit
      clampedToDisplayedQuote = false
    }
  } else {
    const rawLimit = (anchor * (BPS - offsetBps)) / BPS
    const quantizedLimit = quantizeInstrumentPriceMicros(observation.symbol, rawLimit, 'DOWN')
    if (quantizedLimit < bid) {
      entryLimit = quantizeInstrumentPriceMicros(observation.symbol, bid, 'UP')
      clampedToDisplayedQuote = true
    } else {
      entryLimit = quantizedLimit
      clampedToDisplayedQuote = false
    }
  }

  if (entryLimit <= 0n) {
    return {
      decision: rejectDecision(policyHash, observation, TradeAnchoredEntryRejectionReason.EntryLimitNonPositive, {
        anchorPriceMicros,
        displayedIexSpreadBpsMicros,
        tradeToCloseDriftBpsMicros,
        clampedToDisplayedQuote,
      }),
      baselineStarved: wideIexSpread,
    }
  }

  const entryLimitPriceMicros = entryLimit.toString()

  const crossesTakeProfit =
    observation.side === TradeAnchoredEntrySide.Long
      ? entryLimit >= takeProfit || anchor >= takeProfit
      : entryLimit <= takeProfit || anchor <= takeProfit
  if (crossesTakeProfit) {
    return {
      decision: rejectDecision(policyHash, observation, TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit, {
        anchorPriceMicros,
        entryLimitPriceMicros,
        displayedIexSpreadBpsMicros,
        tradeToCloseDriftBpsMicros,
        clampedToDisplayedQuote,
      }),
      baselineStarved: wideIexSpread,
    }
  }

  const stopDistAtLimit = observation.side === TradeAnchoredEntrySide.Long ? entryLimit - stop : stop - entryLimit
  const stopDistAtAnchor = observation.side === TradeAnchoredEntrySide.Long ? anchor - stop : stop - anchor
  if (stopDistAtLimit <= 0n || stopDistAtAnchor <= 0n) {
    return {
      decision: rejectDecision(policyHash, observation, TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop, {
        anchorPriceMicros,
        entryLimitPriceMicros,
        displayedIexSpreadBpsMicros,
        tradeToCloseDriftBpsMicros,
        clampedToDisplayedQuote,
      }),
      baselineStarved: wideIexSpread,
    }
  }

  // Enforce the minimum stop distance at the tightest (worst-case) fill across [anchor, entryLimit].
  const limitStopIsTighter = stopDistAtLimit * anchor <= stopDistAtAnchor * entryLimit
  const worstStopDistance = limitStopIsTighter ? stopDistAtLimit : stopDistAtAnchor
  const worstStopReference = limitStopIsTighter ? entryLimit : anchor
  const effectiveStopDistanceBpsMicros = asBpsMicrosString(worstStopDistance, worstStopReference)

  if (worstStopDistance * BPS < BigInt(policy.minimumEffectiveStopDistanceBps) * worstStopReference) {
    return {
      decision: rejectDecision(
        policyHash,
        observation,
        TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum,
        {
          anchorPriceMicros,
          entryLimitPriceMicros,
          effectiveStopDistanceBpsMicros,
          displayedIexSpreadBpsMicros,
          tradeToCloseDriftBpsMicros,
          clampedToDisplayedQuote,
        },
      ),
      baselineStarved: wideIexSpread,
    }
  }

  return {
    decision: finalizeDecision({
      schemaVersion: 'bayn.jev-trade-anchored-entry-decision.v1',
      policyHash,
      symbol: observation.symbol,
      side: observation.side,
      admitted: true,
      rejectionReason: null,
      anchorPriceMicros,
      entryLimitPriceMicros,
      effectiveStopDistanceBpsMicros,
      displayedIexSpreadBpsMicros,
      tradeToCloseDriftBpsMicros,
      recoveredFromWideIexSpread: wideIexSpread,
      clampedToDisplayedQuote,
    }),
    baselineStarved: wideIexSpread,
  }
}

/**
 * Pure, deterministic BigInt-micros trade-anchored entry price evaluator for free-plan Alpaca (`feed=iex`).
 * Throws on malformed policy or observation envelopes; fails closed on every feed, freshness, spread-ceiling,
 * trade/bar-close agreement, take-profit, and minimum effective stop-distance guard.
 */
export const evaluateTradeAnchoredEntryPrice = (input: {
  readonly observation: unknown
  readonly policy?: unknown
}): TradeAnchoredEntryDecision => {
  const policy = decodePolicySync(input.policy ?? defaultTradeAnchoredEntryPolicy)
  const observation = decodeObservationSync(input.observation)
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  return evaluateDecoded(observation, policy, policyHash).decision
}

const createZeroRejectionCounts = (): Record<TradeAnchoredEntryRejectionReason, number> => ({
  [TradeAnchoredEntryRejectionReason.FeedMismatch]: 0,
  [TradeAnchoredEntryRejectionReason.CrossedOrInvalidQuote]: 0,
  [TradeAnchoredEntryRejectionReason.InvalidQuoteProvenance]: 0,
  [TradeAnchoredEntryRejectionReason.FutureQuote]: 0,
  [TradeAnchoredEntryRejectionReason.StaleQuote]: 0,
  [TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling]: 0,
  [TradeAnchoredEntryRejectionReason.InvalidTradePrice]: 0,
  [TradeAnchoredEntryRejectionReason.InvalidTradeProvenance]: 0,
  [TradeAnchoredEntryRejectionReason.FutureTrade]: 0,
  [TradeAnchoredEntryRejectionReason.StaleTrade]: 0,
  [TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope]: 0,
  [TradeAnchoredEntryRejectionReason.InvalidBarClosePrice]: 0,
  [TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap]: 0,
  [TradeAnchoredEntryRejectionReason.InvalidBracketPrices]: 0,
  [TradeAnchoredEntryRejectionReason.EntryLimitNonPositive]: 0,
  [TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit]: 0,
  [TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop]: 0,
  [TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum]: 0,
})

const isDriftOrTradeGuardRejection = (reason: TradeAnchoredEntryRejectionReason): boolean =>
  reason === TradeAnchoredEntryRejectionReason.InvalidTradePrice ||
  reason === TradeAnchoredEntryRejectionReason.InvalidTradeProvenance ||
  reason === TradeAnchoredEntryRejectionReason.FutureTrade ||
  reason === TradeAnchoredEntryRejectionReason.StaleTrade ||
  reason === TradeAnchoredEntryRejectionReason.TradeOutsideQuoteEnvelope ||
  reason === TradeAnchoredEntryRejectionReason.InvalidBarClosePrice ||
  reason === TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap

const isStopOrBracketGuardRejection = (reason: TradeAnchoredEntryRejectionReason): boolean =>
  reason === TradeAnchoredEntryRejectionReason.InvalidBracketPrices ||
  reason === TradeAnchoredEntryRejectionReason.EntryLimitNonPositive ||
  reason === TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit ||
  reason === TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop ||
  reason === TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum

const createStats = () => ({
  observationCount: 0,
  admittedCount: 0,
  admittedTightSpreadCount: 0,
  baselineStarvedCount: 0,
  recoveredFromWideIexSpreadCount: 0,
  starvedBlockedBySanityCeilingCount: 0,
  starvedBlockedByDriftOrTradeGuardCount: 0,
  starvedBlockedByStopOrBracketGuardCount: 0,
  rejectionCounts: createZeroRejectionCounts(),
})

type MutableRecoveryStats = ReturnType<typeof createStats>

const recordEvaluation = (stats: MutableRecoveryStats, evaluated: EvaluatedObservation): void => {
  const { decision, baselineStarved } = evaluated
  stats.observationCount += 1
  if (baselineStarved) stats.baselineStarvedCount += 1

  if (decision.admitted) {
    stats.admittedCount += 1
    if (decision.recoveredFromWideIexSpread) {
      stats.recoveredFromWideIexSpreadCount += 1
    } else {
      stats.admittedTightSpreadCount += 1
    }
    return
  }

  const reason = decision.rejectionReason
  if (reason !== null) {
    stats.rejectionCounts[reason] += 1
    if (baselineStarved) {
      if (reason === TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling) {
        stats.starvedBlockedBySanityCeilingCount += 1
      } else if (isDriftOrTradeGuardRejection(reason)) {
        stats.starvedBlockedByDriftOrTradeGuardCount += 1
      } else if (isStopOrBracketGuardRejection(reason)) {
        stats.starvedBlockedByStopOrBracketGuardCount += 1
      }
    }
  }
}

/**
 * Summarize free-plan IEX spread-recovery performance across observations: measures how many observations
 * starved under the flat 5-bps IEX spread cap safely recover vs fail sanity-ceiling, drift/trade-agreement,
 * or stop-floor/bracket guards, with per-symbol breakdown and a deterministic SHA-256 receipt.
 */
export const summarizeIexSpreadRecovery = (
  observations: readonly unknown[],
  policyInput: unknown = defaultTradeAnchoredEntryPolicy,
): IexSpreadRecoveryReport => {
  const policy = decodePolicySync(policyInput)
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const baselineFlatSpreadCapBps = policy.baselineFlatSpreadCapBps ?? DEFAULT_BASELINE_FLAT_IEX_SPREAD_CAP_BPS

  const bySymbol = new Map<string, MutableRecoveryStats>()
  const totals = createStats()

  for (const [index, rawObservation] of observations.entries()) {
    const decoded = Result.try(() => decodeObservationSync(rawObservation))
    if (Result.isFailure(decoded)) {
      throw new Error(`invalid trade-anchored entry observation at row ${index + 1}`, { cause: decoded.failure })
    }
    const observation = decoded.success
    const evaluated = evaluateDecoded(observation, policy, policyHash)
    let symbolStats = bySymbol.get(observation.symbol)
    if (symbolStats === undefined) {
      symbolStats = createStats()
      bySymbol.set(observation.symbol, symbolStats)
    }
    recordEvaluation(symbolStats, evaluated)
    recordEvaluation(totals, evaluated)
  }

  const sortedSymbols = [...bySymbol.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  let starvedSymbolCount = 0
  let recoveredSymbolCount = 0

  const symbols: SymbolIexSpreadRecovery[] = sortedSymbols.map((symbol) => {
    const stats = bySymbol.get(symbol) ?? createStats()
    if (stats.baselineStarvedCount > 0) starvedSymbolCount += 1
    if (stats.recoveredFromWideIexSpreadCount > 0) recoveredSymbolCount += 1
    return {
      symbol,
      observationCount: stats.observationCount,
      admittedCount: stats.admittedCount,
      admittedTightSpreadCount: stats.admittedTightSpreadCount,
      baselineStarvedCount: stats.baselineStarvedCount,
      recoveredFromWideIexSpreadCount: stats.recoveredFromWideIexSpreadCount,
      starvedBlockedBySanityCeilingCount: stats.starvedBlockedBySanityCeilingCount,
      starvedBlockedByDriftOrTradeGuardCount: stats.starvedBlockedByDriftOrTradeGuardCount,
      starvedBlockedByStopOrBracketGuardCount: stats.starvedBlockedByStopOrBracketGuardCount,
      admissionRateBpsMicros: rateBpsMicros(stats.admittedCount, stats.observationCount),
      starvedRecoveryRateBpsMicros: rateBpsMicros(stats.recoveredFromWideIexSpreadCount, stats.baselineStarvedCount),
      rejectionCounts: stats.rejectionCounts,
    }
  })

  const material = {
    schemaVersion: 'bayn.jev-iex-spread-recovery-report.v1' as const,
    policy,
    policyHash,
    baselineFlatSpreadCapBps,
    observationCount: totals.observationCount,
    admittedCount: totals.admittedCount,
    admittedTightSpreadCount: totals.admittedTightSpreadCount,
    baselineStarvedCount: totals.baselineStarvedCount,
    recoveredFromWideIexSpreadCount: totals.recoveredFromWideIexSpreadCount,
    starvedBlockedBySanityCeilingCount: totals.starvedBlockedBySanityCeilingCount,
    starvedBlockedByDriftOrTradeGuardCount: totals.starvedBlockedByDriftOrTradeGuardCount,
    starvedBlockedByStopOrBracketGuardCount: totals.starvedBlockedByStopOrBracketGuardCount,
    starvedSymbolCount,
    recoveredSymbolCount,
    admissionRateBpsMicros: rateBpsMicros(totals.admittedCount, totals.observationCount),
    starvedRecoveryRateBpsMicros: rateBpsMicros(totals.recoveredFromWideIexSpreadCount, totals.baselineStarvedCount),
    rejectionCounts: totals.rejectionCounts,
    symbols,
  }

  return {
    ...material,
    receiptHash: Result.getOrThrow(canonicalHashV1Result(material)),
  }
}
