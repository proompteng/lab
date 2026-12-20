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
  allowTradeOutsideQuoteEnvelope: Schema.optionalKey(Schema.Boolean),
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

const decodePolicySync = Schema.decodeUnknownSync(TradeAnchoredEntryPolicySchema, strictParseOptions)
const decodeObservationSync = Schema.decodeUnknownSync(TradeAnchoredEntryObservationSchema, strictParseOptions)
const decodeQuoteAnchorObservationSync = Schema.decodeUnknownSync(
  TradeAnchoredQuoteAnchorObservationSchema,
  strictParseOptions,
)

/** Floored millionths of a basis point via exact BigInt division. Gates never compare rounded telemetry. */
const asBpsMicrosString = (numerator: bigint, denominator: bigint): string =>
  ((numerator * BPS * MICROS) / denominator).toString()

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

  if (policy.allowTradeOutsideQuoteEnvelope !== true && (tradePrice < bid || tradePrice > ask)) {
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

const cachedTradeAnchoredPolicies = new WeakMap<
  object,
  { readonly policy: TradeAnchoredEntryPolicy; readonly policyHash: string }
>()

const decodeCachedPolicySync = (
  input: unknown,
): { readonly policy: TradeAnchoredEntryPolicy; readonly policyHash: string } => {
  if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
    const cached = cachedTradeAnchoredPolicies.get(input)
    if (cached !== undefined) return cached
  }
  const policy = decodePolicySync(input)
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const entry = { policy, policyHash }
  if (typeof input === 'object' && input !== null && Object.isFrozen(input)) {
    cachedTradeAnchoredPolicies.set(input, entry)
  }
  return entry
}

const computeTradeAnchoredEntryLimit = (
  symbol: string,
  side: TradeAnchoredEntrySide,
  bid: bigint,
  ask: bigint,
  anchor: bigint,
  policy: TradeAnchoredEntryPolicy,
): { readonly entryLimit: bigint; readonly clampedToDisplayedQuote: boolean } => {
  const offsetBps = BigInt(policy.maximumEntryLimitOffsetBps)
  if (side === TradeAnchoredEntrySide.Long) {
    const rawLimit = (anchor * (BPS + offsetBps)) / BPS
    const quantizedLimit = quantizeInstrumentPriceMicros(symbol, rawLimit, 'UP')
    if (ask >= anchor && quantizedLimit > ask) {
      return {
        entryLimit: quantizeInstrumentPriceMicros(symbol, ask, 'DOWN'),
        clampedToDisplayedQuote: true,
      }
    }
    return { entryLimit: quantizedLimit, clampedToDisplayedQuote: false }
  }
  const rawLimit = (anchor * (BPS - offsetBps)) / BPS
  const quantizedLimit = quantizeInstrumentPriceMicros(symbol, rawLimit, 'DOWN')
  if (bid <= anchor && quantizedLimit < bid) {
    return {
      entryLimit: quantizeInstrumentPriceMicros(symbol, bid, 'UP'),
      clampedToDisplayedQuote: true,
    }
  }
  return { entryLimit: quantizedLimit, clampedToDisplayedQuote: false }
}

const evaluateTradeAnchoredBracketPrices = (
  side: TradeAnchoredEntrySide,
  anchor: bigint,
  entryLimit: bigint,
  policy: TradeAnchoredEntryPolicy,
  stop: bigint,
  takeProfit: bigint,
):
  | {
      readonly admitted: false
      readonly rejectionReason: TradeAnchoredEntryRejectionReason
      readonly effectiveStopDistanceBpsMicros?: string
    }
  | {
      readonly admitted: true
      readonly effectiveStopDistanceBpsMicros: string
    } => {
  const validBracketOrder =
    stop > 0n && takeProfit > 0n && (side === TradeAnchoredEntrySide.Long ? stop < takeProfit : stop > takeProfit)
  if (!validBracketOrder) {
    return { admitted: false, rejectionReason: TradeAnchoredEntryRejectionReason.InvalidBracketPrices }
  }
  const crossesTakeProfit =
    side === TradeAnchoredEntrySide.Long
      ? entryLimit >= takeProfit || anchor >= takeProfit
      : entryLimit <= takeProfit || anchor <= takeProfit
  if (crossesTakeProfit) {
    return { admitted: false, rejectionReason: TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit }
  }
  const stopDistAtLimit = side === TradeAnchoredEntrySide.Long ? entryLimit - stop : stop - entryLimit
  const stopDistAtAnchor = side === TradeAnchoredEntrySide.Long ? anchor - stop : stop - anchor
  if (stopDistAtLimit <= 0n || stopDistAtAnchor <= 0n) {
    return { admitted: false, rejectionReason: TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop }
  }
  // Enforce the minimum stop distance at the tightest (worst-case) fill across [anchor, entryLimit].
  const limitStopIsTighter = stopDistAtLimit * anchor <= stopDistAtAnchor * entryLimit
  const worstStopDistance = limitStopIsTighter ? stopDistAtLimit : stopDistAtAnchor
  const worstStopReference = limitStopIsTighter ? entryLimit : anchor
  const effectiveStopDistanceBpsMicros = asBpsMicrosString(worstStopDistance, worstStopReference)
  if (worstStopDistance * BPS < BigInt(policy.minimumEffectiveStopDistanceBps) * worstStopReference) {
    return {
      admitted: false,
      rejectionReason: TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum,
      effectiveStopDistanceBpsMicros,
    }
  }
  return { admitted: true, effectiveStopDistanceBpsMicros }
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
  const { entryLimit, clampedToDisplayedQuote } = computeTradeAnchoredEntryLimit(
    observation.symbol,
    observation.side,
    bid,
    ask,
    anchor,
    policy,
  )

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
  const bracket = evaluateTradeAnchoredBracketPrices(observation.side, anchor, entryLimit, policy, stop, takeProfit)
  if (!bracket.admitted) {
    return {
      decision: rejectDecision(policyHash, observation, bracket.rejectionReason, {
        anchorPriceMicros,
        entryLimitPriceMicros,
        ...(bracket.effectiveStopDistanceBpsMicros === undefined
          ? {}
          : { effectiveStopDistanceBpsMicros: bracket.effectiveStopDistanceBpsMicros }),
        displayedIexSpreadBpsMicros,
        tradeToCloseDriftBpsMicros,
        clampedToDisplayedQuote,
      }),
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
      effectiveStopDistanceBpsMicros: bracket.effectiveStopDistanceBpsMicros,
      displayedIexSpreadBpsMicros,
      tradeToCloseDriftBpsMicros,
      recoveredFromWideIexSpread: wideIexSpread,
      clampedToDisplayedQuote,
    }),
    baselineStarved: wideIexSpread,
  }
}

export interface TradeAnchoredBracketEvaluation {
  readonly admitted: boolean
  readonly rejectionReason: TradeAnchoredEntryRejectionReason | null
  readonly anchorPriceMicros: string | null
  readonly entryLimitPriceMicros: string | null
}

/**
 * Prepares a per-symbol bracket evaluator by validating policy, feed, quote/trade freshness,
 * spread ceiling, trade-to-bar-close drift, and clamped entry limit once, avoiding repeated
 * schema decoding and policy hashing across candidate (stop, takeProfit) pairs.
 */
export const prepareTradeAnchoredBracketEvaluator = (input: {
  readonly observation: unknown
  readonly side: TradeAnchoredEntrySide
  readonly policy?: unknown
}): ((stop: bigint, takeProfit: bigint) => TradeAnchoredBracketEvaluation) => {
  const { policy } = decodeCachedPolicySync(input.policy ?? defaultTradeAnchoredEntryPolicy)
  const observation = decodeQuoteAnchorObservationSync(input.observation)
  const preBracket = evaluatePreBracketAnchor(observation, policy)
  if (!preBracket.admitted) {
    const failed: TradeAnchoredBracketEvaluation = {
      admitted: false,
      rejectionReason: preBracket.rejectionReason,
      anchorPriceMicros: null,
      entryLimitPriceMicros: null,
    }
    return () => failed
  }
  const { bid, ask, anchor } = preBracket
  const anchorPriceMicros = anchor.toString()
  const { entryLimit } = computeTradeAnchoredEntryLimit(observation.symbol, input.side, bid, ask, anchor, policy)
  if (entryLimit <= 0n) {
    return (stop: bigint, takeProfit: bigint) => {
      const validBracketOrder =
        stop > 0n &&
        takeProfit > 0n &&
        (input.side === TradeAnchoredEntrySide.Long ? stop < takeProfit : stop > takeProfit)
      return {
        admitted: false,
        rejectionReason: validBracketOrder
          ? TradeAnchoredEntryRejectionReason.EntryLimitNonPositive
          : TradeAnchoredEntryRejectionReason.InvalidBracketPrices,
        anchorPriceMicros: validBracketOrder ? anchorPriceMicros : null,
        entryLimitPriceMicros: null,
      }
    }
  }
  const entryLimitPriceMicros = entryLimit.toString()
  return (stop: bigint, takeProfit: bigint) => {
    const bracket = evaluateTradeAnchoredBracketPrices(input.side, anchor, entryLimit, policy, stop, takeProfit)
    if (!bracket.admitted) {
      const isInvalidBracket = bracket.rejectionReason === TradeAnchoredEntryRejectionReason.InvalidBracketPrices
      return {
        admitted: false,
        rejectionReason: bracket.rejectionReason,
        anchorPriceMicros: isInvalidBracket ? null : anchorPriceMicros,
        entryLimitPriceMicros: isInvalidBracket ? null : entryLimitPriceMicros,
      }
    }
    return {
      admitted: true,
      rejectionReason: null,
      anchorPriceMicros,
      entryLimitPriceMicros,
    }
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
  const { policy, policyHash } = decodeCachedPolicySync(input.policy ?? defaultTradeAnchoredEntryPolicy)
  const observation = decodeObservationSync(input.observation)
  return evaluateDecoded(observation, policy, policyHash).decision
}
