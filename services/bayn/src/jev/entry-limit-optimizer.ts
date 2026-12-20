import { Result, Schema, SchemaTransformation } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { InstrumentSymbolSchema } from '../instruments'
import { intradayInstantNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import { PositiveMicrosSchema, UnsignedMicrosSchema, UtcSourceTimestampSchema, strictParseOptions } from '../schemas'

/** All optimizer Bps fields are milli-bps: 1 bps = 1_000n, 100% = 10_000_000n. */
export const ENTRY_LIMIT_BPS_SCALE = 10_000_000n
export const ENTRY_LIMIT_TIGHT_SPREAD_BPS = 5_000n
export const ENTRY_LIMIT_MINIMUM_STOP_BPS = 15_000n
export const ENTRY_LIMIT_QUOTE_AGE_CAP_NS = Object.freeze({ ws: 500_000_000n, rest: 1_000_000_000n })

export const EntryLimitPositiveIntegerSchema = PositiveMicrosSchema.pipe(
  Schema.decodeTo(Schema.BigInt.check(Schema.isGreaterThanBigInt(0n)), SchemaTransformation.bigintFromString),
)
const UnsignedIntegerSchema = UnsignedMicrosSchema.pipe(
  Schema.decodeTo(Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(0n)), SchemaTransformation.bigintFromString),
)

export const EntryLimitOptimizerPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-entry-limit-optimizer-policy.v1'),
  feed: Schema.Literal('iex'),
  maximumDisplayedSpreadBps: EntryLimitPositiveIntegerSchema.check(Schema.isLessThanOrEqualToBigInt(50_000n)),
  maximumTradeToQuoteDriftBps: EntryLimitPositiveIntegerSchema.check(Schema.isLessThanOrEqualToBigInt(25_000n)),
  maximumEntryOffsetBps: UnsignedIntegerSchema.check(Schema.isLessThanOrEqualToBigInt(5_000n)),
  maximumTradeAgeMs: EntryLimitPositiveIntegerSchema.check(Schema.isLessThanOrEqualToBigInt(10_000n)),
  minimumDisplayedQuantityAtoms: EntryLimitPositiveIntegerSchema,
})
export type EntryLimitOptimizerPolicy = typeof EntryLimitOptimizerPolicySchema.Type

// Research defaults, not estimates of fill probability. Keep the existing 50 bps IEX sanity ceiling
// and 5 bps trade-anchor offset ceiling; the drift and depth limits are separate safety gates.
export const defaultEntryLimitOptimizerPolicy: EntryLimitOptimizerPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-entry-limit-optimizer-policy.v1',
  feed: 'iex',
  maximumDisplayedSpreadBps: 50_000n,
  maximumTradeToQuoteDriftBps: 10_000n,
  maximumEntryOffsetBps: 5_000n,
  maximumTradeAgeMs: 2_000n,
  minimumDisplayedQuantityAtoms: 100n * quantityScale,
})

const encodePolicy = Schema.encodeSync(EntryLimitOptimizerPolicySchema, strictParseOptions)
export const entryLimitOptimizerPolicyHash = (policy: EntryLimitOptimizerPolicy): string =>
  Result.getOrThrow(canonicalHashV1Result(encodePolicy(policy)))

export const EntryLimitQuoteSchema = Schema.Struct({
  feed: Schema.Literal('iex'),
  // Use recorded transport. Age does not establish provenance or make a REST poll a WS quote.
  source: Schema.Literals(['ws', 'rest']),
  eventAt: UtcSourceTimestampSchema,
  ingestedAt: UtcSourceTimestampSchema,
  bidPriceMicros: EntryLimitPositiveIntegerSchema,
  askPriceMicros: EntryLimitPositiveIntegerSchema,
  // Normalized share atoms, not Alpaca's raw round-lot sizes.
  bidQuantityAtoms: UnsignedIntegerSchema,
  askQuantityAtoms: UnsignedIntegerSchema,
})

export const EntryLimitObservationSchema = Schema.Struct({
  symbol: InstrumentSymbolSchema.check(Schema.makeFilter((symbol) => !symbol.includes('/'))),
  side: Schema.Literals(['LONG', 'SHORT']),
  observedAt: UtcSourceTimestampSchema,
  quote: EntryLimitQuoteSchema,
  trade: Schema.NullOr(
    Schema.Struct({
      feed: Schema.Literal('iex'),
      eventAt: UtcSourceTimestampSchema,
      ingestedAt: UtcSourceTimestampSchema,
      priceMicros: EntryLimitPositiveIntegerSchema,
    }),
  ),
  stopPriceMicros: EntryLimitPositiveIntegerSchema,
  takeProfitPriceMicros: EntryLimitPositiveIntegerSchema,
})
export type EntryLimitObservation = typeof EntryLimitObservationSchema.Type

const decodeObservation = Schema.decodeUnknownResult(Schema.toType(EntryLimitObservationSchema), strictParseOptions)
const decodePolicy = Schema.decodeUnknownResult(Schema.toType(EntryLimitOptimizerPolicySchema), strictParseOptions)

type Rejection =
  | 'INVALID_POLICY'
  | 'INVALID_OBSERVATION'
  | 'INVALID_QUOTE_CLOCK'
  | 'STALE_QUOTE'
  | 'LOCKED_OR_CROSSED_QUOTE'
  | 'DISPLAYED_SPREAD_TOO_WIDE'
  | 'INSUFFICIENT_DISPLAYED_DEPTH'
  | 'MISSING_TRADE'
  | 'INVALID_TRADE_CLOCK'
  | 'STALE_TRADE'
  | 'TRADE_OUTSIDE_QUOTE'
  | 'TRADE_TO_QUOTE_DRIFT'
  | 'NO_LEGAL_TICK_IN_COLLAR'
  | 'INVALID_BRACKET_GEOMETRY'
  | 'EFFECTIVE_STOP_BELOW_FLOOR'

export type EntryLimitDecision =
  | { readonly admitted: false; readonly reason: Rejection }
  | {
      readonly admitted: true
      readonly policyHash: string
      readonly spreadRegime: 'tight' | 'trade-anchored-wide'
      readonly quoteAgeNanos: bigint
      readonly displayedSpreadBps: bigint
      readonly tradeToQuoteDriftBps: bigint
      readonly entryLimitPriceMicros: bigint
      readonly quoteDriftBps: bigint
      readonly limitSlippageBps: bigint
      readonly effectiveStopDistanceBps: bigint
    }

const reject = (reason: Rejection) => ({ admitted: false, reason }) as const
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b)

const ageAt = (observation: { readonly eventAt: string; readonly ingestedAt: string }, observedAt: bigint) => {
  const eventAt = intradayInstantNanos(observation.eventAt)
  const ingestedAt = intradayInstantNanos(observation.ingestedAt)
  return eventAt <= ingestedAt && ingestedAt <= observedAt ? observedAt - eventAt : null
}

const quoteMetrics = (quote: EntryLimitObservation['quote'], now: bigint, policy: EntryLimitOptimizerPolicy) => {
  const { bidPriceMicros: bid, askPriceMicros: ask } = quote
  const quoteAge = ageAt(quote, now)
  if (quoteAge === null) return reject('INVALID_QUOTE_CLOCK')
  if (quoteAge > ENTRY_LIMIT_QUOTE_AGE_CAP_NS[quote.source]) return reject('STALE_QUOTE')
  if (bid >= ask) return reject('LOCKED_OR_CROSSED_QUOTE')

  const twiceMid = bid + ask
  const scaledSpread = 2n * (ask - bid) * ENTRY_LIMIT_BPS_SCALE
  const budget = policy.maximumDisplayedSpreadBps * twiceMid
  if (scaledSpread > budget) return reject('DISPLAYED_SPREAD_TOO_WIDE')
  if (min(quote.bidQuantityAtoms, quote.askQuantityAtoms) < policy.minimumDisplayedQuantityAtoms)
    return reject('INSUFFICIENT_DISPLAYED_DEPTH')
  return { admitted: true, quoteAge, twiceMid, scaledSpread, budget } as const
}

const tightQuotePolicy = Object.freeze({
  ...defaultEntryLimitOptimizerPolicy,
  maximumDisplayedSpreadBps: ENTRY_LIMIT_TIGHT_SPREAD_BPS,
})
export const spreadAwareEntryLimitPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    schemaVersion: 'bayn.jev-spread-aware-entry-limit.v1',
    optimizerPolicyHash: entryLimitOptimizerPolicyHash(tightQuotePolicy),
    spreadPlusPremiumMilliBps: ENTRY_LIMIT_TIGHT_SPREAD_BPS.toString(),
  }),
)

const decodeQuoteCut = Schema.decodeUnknownResult(
  Schema.Struct({ observedAt: UtcSourceTimestampSchema, quote: Schema.toType(EntryLimitQuoteSchema) }),
  strictParseOptions,
)

/** Fraction of the 5 bp budget left after one displayed spread, in basis points of the budget. */
export const scoreEntryLimitSpreadQuality = (input: Pick<EntryLimitObservation, 'observedAt' | 'quote'>) => {
  const cut = decodeQuoteCut({ observedAt: input?.observedAt, quote: input?.quote })
  if (Result.isFailure(cut)) return reject('INVALID_OBSERVATION')
  const metrics = quoteMetrics(cut.success.quote, intradayInstantNanos(cut.success.observedAt), tightQuotePolicy)
  if (!metrics.admitted) return metrics
  const { budget, scaledSpread } = metrics
  return { admitted: true, spreadQualityBps: ((budget - scaledSpread) * 10_000n) / budget } as const
}

/**
 * Selects the most fill-aggressive legal tick in a trade-centered collar. The collar spends less
 * on immediacy as the IEX quote ages or diverges from the last trade. It cannot predict queue fills.
 * Accepts native BigInts. Decode decimal-string evidence with EntryLimitObservationSchema first.
 */
export const optimizeEntryLimit = (
  input: unknown,
  policyInput: unknown = defaultEntryLimitOptimizerPolicy,
): EntryLimitDecision => {
  const decodedPolicy = decodePolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) return reject('INVALID_POLICY')
  return priceEntryLimit(input, decodedPolicy.success, 'separate')
}

/** Shadow only. Charge the full midpoint spread and adverse trade-to-limit premium to one 5 bp budget. */
export const optimizeSpreadAwareEntryLimit = (input: unknown): EntryLimitDecision =>
  priceEntryLimit(input, tightQuotePolicy, 'combined')

const priceEntryLimit = (
  input: unknown,
  policy: EntryLimitOptimizerPolicy,
  budgetMode: 'separate' | 'combined',
): EntryLimitDecision => {
  const decoded = decodeObservation(input)
  if (Result.isFailure(decoded)) return reject('INVALID_OBSERVATION')
  const { quote, trade, observedAt, side, symbol, stopPriceMicros, takeProfitPriceMicros } = decoded.success
  const { bidPriceMicros: bid, askPriceMicros: ask } = quote
  const now = intradayInstantNanos(observedAt)
  const metrics = quoteMetrics(quote, now, policy)
  if (!metrics.admitted) return metrics
  const { twiceMid, scaledSpread, budget, quoteAge } = metrics

  if (trade === null) return reject('MISSING_TRADE')
  const tradeAge = ageAt(trade, now)
  if (tradeAge === null) return reject('INVALID_TRADE_CLOCK')
  if (tradeAge > policy.maximumTradeAgeMs * 1_000_000n) return reject('STALE_TRADE')
  const anchor = trade.priceMicros
  if (anchor < bid || anchor > ask) return reject('TRADE_OUTSIDE_QUOTE')

  const midpointMove = (twiceMid - 2n * anchor) * ENTRY_LIMIT_BPS_SCALE
  const absoluteMove = midpointMove < 0n ? -midpointMove : midpointMove
  const driftCap = policy.maximumTradeToQuoteDriftBps * 2n * anchor
  if (absoluteMove > driftCap) return reject('TRADE_TO_QUOTE_DRIFT')

  const tight = scaledSpread <= ENTRY_LIMIT_TIGHT_SPREAD_BPS * twiceMid
  const regimeDivisor = (quote.source === 'ws' ? 1n : 2n) * (tight ? 1n : 2n)
  // Never fund more than half the displayed spread, even when the anchor is at the passive touch.
  const twiceBudget = min(2n * anchor * policy.maximumEntryOffsetBps, (ask - bid) * ENTRY_LIMIT_BPS_SCALE)
  // Decay on one absolute clock so switching from WS to REST never restores the age budget.
  // Compare caps above without division, then round this budget inward once, in price micros.
  const decayHorizon = ENTRY_LIMIT_QUOTE_AGE_CAP_NS.rest
  const radius =
    (twiceBudget * (decayHorizon - quoteAge) * (driftCap - absoluteMove)) /
    (2n * ENTRY_LIMIT_BPS_SCALE * regimeDivisor * decayHorizon * driftCap)

  const buy = side === 'LONG'
  // Only adverse ticks spend premium. Keep the passive side of the collar for sub-tick anchors.
  const premiumRadius =
    budgetMode === 'combined'
      ? min(radius, ((budget - scaledSpread) * anchor) / (twiceMid * ENTRY_LIMIT_BPS_SCALE))
      : radius
  const low = max(bid, anchor - (buy ? radius : premiumRadius))
  const high = min(ask, anchor + (buy ? premiumRadius : radius))
  const price = quantizeInstrumentPriceMicros(symbol, buy ? high : low, buy ? 'DOWN' : 'UP')
  if (price < low || price > high) return reject('NO_LEGAL_TICK_IN_COLLAR')

  // Check both ends of the modeled anchor-to-limit band, including any passive tick after snapping.
  const stopReference = buy ? min(anchor, price) : max(anchor, price)
  const targetReference = buy ? max(anchor, price) : min(anchor, price)
  const stopDistance = buy ? stopReference - stopPriceMicros : stopPriceMicros - stopReference
  const targetDistance = buy ? takeProfitPriceMicros - targetReference : targetReference - takeProfitPriceMicros
  if (stopDistance <= 0n || targetDistance <= 0n) return reject('INVALID_BRACKET_GEOMETRY')
  const scaledStop = stopDistance * ENTRY_LIMIT_BPS_SCALE
  if (scaledStop < ENTRY_LIMIT_MINIMUM_STOP_BPS * stopReference) return reject('EFFECTIVE_STOP_BELOW_FLOOR')

  // Attribute the price premium actually authorized: first towards the midpoint, then towards the touch.
  // These allowances describe the chosen tick. Do not add them to the quote or reprice from them.
  const premium = (max(0n, buy ? price - anchor : anchor - price) * ENTRY_LIMIT_BPS_SCALE) / anchor
  const quoteDriftBps = min(premium, max(0n, buy ? midpointMove : -midpointMove) / (2n * anchor))
  return {
    admitted: true,
    policyHash: budgetMode === 'combined' ? spreadAwareEntryLimitPolicyHash : entryLimitOptimizerPolicyHash(policy),
    spreadRegime: tight ? 'tight' : 'trade-anchored-wide',
    quoteAgeNanos: quoteAge,
    displayedSpreadBps: scaledSpread / twiceMid,
    tradeToQuoteDriftBps: absoluteMove / (2n * anchor),
    entryLimitPriceMicros: price,
    quoteDriftBps,
    limitSlippageBps: premium - quoteDriftBps,
    effectiveStopDistanceBps: scaledStop / stopReference,
  }
}
