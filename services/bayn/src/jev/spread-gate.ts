import { BigDecimal, Option, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { sipEquityMarketProfile, validateSipEquityMarketQuote } from '../market-data/sip/market-profile'
import { EquityCutFeed } from '../market-data/sip/provenance'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  SignalRowSymbolSchema,
  StrictNonEmptyStringSchema,
  UtcSourceTimestampSchema,
  strictParseOptions,
} from '../schemas'
import { BPS, MICROS } from '../strategy/execution-model/model'
import { intradaySourceTopics } from '../strategy/intraday-market'

const ShareBpsSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(Number(BPS)))
export const EntrySpreadGatePolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-spread-gate-policy.v1'),
  feed: Schema.Enum(EquityCutFeed),
  maximumSpreadBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(Number(2n * BPS))),
  minimumDisplayedSize: PositiveIntegerSchema,
  maximumQuoteAgeMs: PositiveIntegerSchema,
  maximumSymbolEntryShareBps: Schema.optionalKey(ShareBpsSchema),
  maximumHalfSpreadToTargetRatioBps: ShareBpsSchema,
})
export type EntrySpreadGatePolicy = typeof EntrySpreadGatePolicySchema.Type

const NamedPolicySchema = Schema.Struct({ id: StrictNonEmptyStringSchema, policy: EntrySpreadGatePolicySchema })
const decodePolicies = Schema.decodeUnknownSync(
  Schema.Array(NamedPolicySchema).check(Schema.isMinLength(1)),
  strictParseOptions,
)
const decodePolicy = Schema.decodeUnknownSync(EntrySpreadGatePolicySchema, strictParseOptions)
const isPositiveMicros = Schema.is(PositiveMicrosSchema)

// Project only routing keys here. The existing feed-specific decoders own quote provenance.
const decodeObservation = Schema.decodeUnknownSync(
  Schema.Struct({
    observedAt: UtcSourceTimestampSchema,
    quote: Schema.StructWithRest(Schema.Struct({ feed: Schema.Unknown, symbol: SignalRowSymbolSchema }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
    regularSession: Schema.optionalKey(
      Schema.Struct({ regularOpenAt: UtcSourceTimestampSchema, regularCloseAt: UtcSourceTimestampSchema }),
    ),
    targetDistanceMicros: Schema.optionalKey(Schema.Unknown),
  }),
  strictParseOptions,
)
type Observation = ReturnType<typeof decodeObservation>

const zeroExclusions = {
  FEED_MISMATCH: 0,
  INVALID_QUOTE_PROVENANCE: 0,
  STALE_QUOTE: 0,
  FUTURE_QUOTE: 0,
  CROSSED_OR_INVALID_QUOTE: 0,
  DISPLAYED_SIZE: 0,
  SPREAD_EXCEEDS_CAP: 0,
  INVALID_TARGET_DISTANCE: 0,
  SPREAD_CONSUMES_TARGET: 0,
}
type Exclusion = keyof typeof zeroExclusions

interface SpreadCosts {
  readonly spreadBpsMicros: number
  readonly estimatedHalfSpreadCostBpsMicros: number
}
type EntrySpreadGateDecision =
  | ({ readonly admitted: true; readonly reason: null } & SpreadCosts)
  | ({
      readonly admitted: false
      readonly reason: Exclusion
    } & { readonly [Key in keyof SpreadCosts]: SpreadCosts[Key] | null })

const exclude = (reason: Exclusion, costs?: SpreadCosts): EntrySpreadGateDecision => ({
  admitted: false,
  reason,
  spreadBpsMicros: costs?.spreadBpsMicros ?? null,
  estimatedHalfSpreadCostBpsMicros: costs?.estimatedHalfSpreadCostBpsMicros ?? null,
})

const positiveDecimal = (raw: unknown) => {
  if (typeof raw !== 'number' && typeof raw !== 'string') return undefined
  // The archive decoders require finite prices/sizes. Retain decimal-string precision for arithmetic.
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return undefined
  const decimal = BigDecimal.fromString(String(raw))
  return Option.isSome(decimal) ? BigDecimal.normalize(decimal.value) : undefined
}

const priceMicros = (raw: unknown) => {
  const decimal = positiveDecimal(raw)
  // Do not round a sub-micro price into an apparently admissible spread.
  return decimal !== undefined && decimal.scale <= 6 ? BigDecimal.scale(decimal, 6).value : undefined
}

const quoteAvailability = ({ quote, observedAt, regularSession }: Observation, policy: EntrySpreadGatePolicy) => {
  if (policy.feed === EquityCutFeed.Sip) {
    if (regularSession === undefined) return 'INVALID_QUOTE_PROVENANCE'
    const nbbo = validateSipEquityMarketQuote(quote, {
      ...regularSession,
      observedAt,
      maximumQuoteAgeMs: policy.maximumQuoteAgeMs,
    })
    if (Result.isFailure(nbbo)) {
      switch (nbbo.failure.reason) {
        case 'quote-time':
          return 'FUTURE_QUOTE'
        case 'quote-stale':
          return 'STALE_QUOTE'
        default:
          return 'INVALID_QUOTE_PROVENANCE'
      }
    }
    const { event_at, ingested_at } = nbbo.success
    return compareIntradayInstants(ingested_at, event_at) < 0 ? 'INVALID_QUOTE_PROVENANCE' : null
  }

  const decoded = decodeIntradayQuoteRows([quote])
  const row = Result.isSuccess(decoded) ? decoded.success[0] : undefined
  if (row?.source_topic !== intradaySourceTopics.quotes) return 'INVALID_QUOTE_PROVENANCE'
  const age = intradayAgeNanos(observedAt, row.event_at)
  if (age < 0n || compareIntradayInstants(row.ingested_at, observedAt) > 0) return 'FUTURE_QUOTE'
  if (compareIntradayInstants(row.ingested_at, row.event_at) < 0) return 'INVALID_QUOTE_PROVENANCE'
  return age > millisecondsAsNanos(policy.maximumQuoteAgeMs) ? 'STALE_QUOTE' : null
}

// All reported ratios are floored millionths of a basis point. Gates never compare rounded telemetry.
const asBpsMicros = (numerator: bigint, denominator: bigint) => Number((numerator * BPS * MICROS) / denominator)

const evaluate = (observation: Observation, policy: EntrySpreadGatePolicy): EntrySpreadGateDecision => {
  const { quote, targetDistanceMicros } = observation
  if (quote.feed !== policy.feed) return exclude('FEED_MISMATCH')

  const bid = priceMicros(quote['bid_price'])
  const ask = priceMicros(quote['ask_price'])
  if (bid === undefined || ask === undefined || bid <= 0n || ask < bid) return exclude('CROSSED_OR_INVALID_QUOTE')
  const bidSize = positiveDecimal(quote['bid_size'])
  const askSize = positiveDecimal(quote['ask_size'])
  if (bidSize === undefined || askSize === undefined) return exclude('DISPLAYED_SIZE')

  const availability = quoteAvailability(observation, policy)
  if (availability !== null) return exclude(availability)

  const spread = ask - bid
  const twiceMidpoint = ask + bid
  const costs = {
    spreadBpsMicros: asBpsMicros(2n * spread, twiceMidpoint),
    estimatedHalfSpreadCostBpsMicros: asBpsMicros(spread, twiceMidpoint),
  }
  const sizeFloor = BigDecimal.fromNumberUnsafe(policy.minimumDisplayedSize)
  if (BigDecimal.isLessThan(bidSize, sizeFloor) || BigDecimal.isLessThan(askSize, sizeFloor))
    return exclude('DISPLAYED_SIZE', costs)
  if (spread * 2n * BPS > BigInt(policy.maximumSpreadBps) * twiceMidpoint) return exclude('SPREAD_EXCEEDS_CAP', costs)
  if (targetDistanceMicros !== undefined) {
    if (!isPositiveMicros(targetDistanceMicros)) return exclude('INVALID_TARGET_DISTANCE', costs)
    // Compare half the absolute price spread with the target distance in the same price units.
    if (spread * BPS > BigInt(policy.maximumHalfSpreadToTargetRatioBps) * 2n * BigInt(targetDistanceMicros))
      return exclude('SPREAD_CONSUMES_TARGET', costs)
  }
  return { admitted: true, reason: null, ...costs }
}

/** Input validation throws on malformed policy or observation envelopes; a rejected quote never admits. */
export const evaluateEntrySpreadGate = (input: {
  readonly policy: unknown
  readonly observation: unknown
}): EntrySpreadGateDecision => evaluate(decodeObservation(input.observation), decodePolicy(input.policy))

const newStats = () => ({
  observations: 0,
  admitted: 0,
  exclusions: { ...zeroExclusions },
  spreads: new Array<number>(),
})

const tally = (stats: ReturnType<typeof newStats>, decision: EntrySpreadGateDecision) => {
  stats.observations++
  if (decision.admitted) stats.admitted++
  else stats.exclusions[decision.reason]++
  if (decision.spreadBpsMicros !== null) stats.spreads.push(decision.spreadBpsMicros)
}

// Nearest rank on fresh, provenance-valid two-sided spreads, including those over the cap.
const spreadPercentiles = (spreads: number[]) => {
  spreads.sort((a, b) => a - b)
  const rank = (percent: number) => spreads[Math.ceil((percent * spreads.length) / 100) - 1] ?? null
  return { p25: rank(25), p50: rank(50), p75: rank(75), p90: rank(90) }
}

const rate = (count: number, total: number) => (total === 0 ? null : asBpsMicros(BigInt(count), BigInt(total)))

const exceedsShareCap = (admitted: number, total: number, capBps: number | undefined) =>
  capBps === undefined || total === 0 ? null : BigInt(admitted) * BPS > BigInt(capBps) * BigInt(total)

const summarizePolicy = (
  { id, policy }: typeof NamedPolicySchema.Type,
  observations: readonly Observation[],
  symbols: readonly string[],
) => {
  const bySymbol = new Map(symbols.map((symbol) => [symbol, newStats()]))
  const total = newStats()
  for (const observation of observations) {
    const stats = bySymbol.get(observation.quote.symbol)
    if (stats === undefined) throw new Error('observation symbol is missing from the report universe')
    const decision = evaluate(observation, policy)
    tally(stats, decision)
    tally(total, decision)
  }
  let admittedSquares = 0n
  let maxAdmitted = 0
  const shareCap = policy.maximumSymbolEntryShareBps
  const perSymbol = Array.from(bySymbol, ([symbol, stats]) => {
    admittedSquares += BigInt(stats.admitted) ** 2n
    maxAdmitted = Math.max(maxAdmitted, stats.admitted)
    return {
      symbol,
      observationCount: stats.observations,
      admittedCount: stats.admitted,
      passRateBpsMicros: rate(stats.admitted, stats.observations),
      exclusionCounts: stats.exclusions,
      spreadSampleCount: stats.spreads.length,
      spreadPercentilesBpsMicros: spreadPercentiles(stats.spreads),
      admittedShareBpsMicros: rate(stats.admitted, total.admitted),
      symbolEntryShareCapExceeded: exceedsShareCap(stats.admitted, total.admitted, shareCap),
    }
  })
  return {
    id,
    policy,
    marketProfileHash: policy.feed === EquityCutFeed.Sip ? sipEquityMarketProfile.profileHash : null,
    observationCount: total.observations,
    admittedCount: total.admitted,
    passRateBpsMicros: rate(total.admitted, total.observations),
    exclusionCounts: total.exclusions,
    spreadSampleCount: total.spreads.length,
    spreadPercentilesBpsMicros: spreadPercentiles(total.spreads),
    // HHI on the 0–10,000 point scale, in millionths of a point.
    hhiMicros: total.admitted === 0 ? null : asBpsMicros(admittedSquares, BigInt(total.admitted) ** 2n),
    maxSymbolEntryShareBpsMicros: rate(maxAdmitted, total.admitted),
    symbolEntryShareCapExceeded: exceedsShareCap(maxAdmitted, total.admitted, shareCap),
    symbols: perSymbol,
  }
}

/**
 * Compare policies on separate, same-feed denominators. Counts give exact rates;
 * null rates indicate missing samples, not zero pass rates. No trade/fill inference.
 */
export const summarizeSpreadStarvation = (observations: readonly unknown[], policies: unknown) => {
  const namedPolicies = decodePolicies(policies)
  if (new Set(namedPolicies.map(({ id }) => id)).size !== namedPolicies.length)
    throw new Error('spread gate policy ids must be unique')
  const cuts = { [EquityCutFeed.Iex]: new Array<Observation>(), [EquityCutFeed.Sip]: new Array<Observation>() }
  const symbols = new Set<string>()
  for (const [index, input] of observations.entries()) {
    const decoded = Result.try(() => decodeObservation(input))
    if (Result.isFailure(decoded))
      throw new Error(`invalid quote observation at row ${index + 1}`, { cause: decoded.failure })
    const { quote } = decoded.success
    if (quote.feed !== EquityCutFeed.Iex && quote.feed !== EquityCutFeed.Sip)
      throw new Error(`unsupported quote feed at row ${index + 1}`)
    cuts[quote.feed].push(decoded.success)
    symbols.add(quote.symbol)
  }
  const universe = [...symbols].sort()
  const material = {
    schemaVersion: 'bayn.spread-starvation-report.v1' as const,
    policies: namedPolicies
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((entry) => summarizePolicy(entry, cuts[entry.policy.feed], universe)),
  }
  return { ...material, reportHash: Result.getOrThrow(canonicalHashV1Result(material)) }
}
