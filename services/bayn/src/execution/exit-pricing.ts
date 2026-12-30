import { Data, Result, Schema, SchemaTransformation } from 'effect'

import { alpacaLimitPriceIncrementMicros, quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { ceilDivNonNegative as ceilDiv } from '../fixed-point'
import { canonicalHashV1Result } from '../hash'
import { InstrumentSymbolSchema, instrumentMarket, MarketKind } from '../instruments'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import { PositiveMicrosSchema, Sha256Schema, UtcSourceTimestampSchema, strictParseOptions } from '../schemas'
import type { ExecutionIntentPricing } from './intent-pricing'

export const EXIT_PRICING_BPS_SCALE = 10_000n

export const ExitPositionSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type ExitPositionSide = typeof ExitPositionSideSchema.Type

export const ExitUrgencySchema = Schema.Literals(['PASSIVE_TIMED', 'URGENT_CLOSE', 'PROFIT_TARGET'])
export type ExitUrgency = typeof ExitUrgencySchema.Type

export const GuardedExitAnchorSourceSchema = Schema.Literals([
  'quote-mid',
  'quote-touch',
  'trade-anchored',
  'bar-anchored',
])
export type GuardedExitAnchorSource = typeof GuardedExitAnchorSourceSchema.Type

export const AdaptiveStopCollarDriverSchema = Schema.Literals(['base', 'volatility', 'spread'])
export type AdaptiveStopCollarDriver = typeof AdaptiveStopCollarDriverSchema.Type

const PositiveBigIntSchema = PositiveMicrosSchema.pipe(
  Schema.decodeTo(Schema.BigInt.check(Schema.isGreaterThanBigInt(0n)), SchemaTransformation.bigintFromString),
)
const IntRange = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

export const GuardedExitPricingPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-guarded-exit-pricing-policy.v1'),
  tightSpreadThresholdBps: IntRange(1, 100),
  maximumDisplayedSpreadBps: IntRange(1, 1_000),
  maximumQuoteAgeMs: IntRange(100, 30_000),
  maximumTradeAgeMs: IntRange(100, 30_000),
  maximumTradeToBarDriftBps: IntRange(1, 500),
  urgentCloseSlippageBps: IntRange(0, 100),
  maximumExitCollarBps: IntRange(1, 200),
  passiveAdverseAbortBps: IntRange(1, 100),
  /** Hard cap at 120s grounded in multi-year sqrt(tau) drift scaling vs spread savings. */
  maxPassiveWindowMs: IntRange(1_000, 120_000),
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    if (policy.tightSpreadThresholdBps > policy.maximumDisplayedSpreadBps) {
      issues.push({
        path: ['tightSpreadThresholdBps'],
        issue: 'tightSpreadThresholdBps must not exceed maximumDisplayedSpreadBps',
      })
    }
    if (policy.urgentCloseSlippageBps > policy.maximumExitCollarBps) {
      issues.push({
        path: ['urgentCloseSlippageBps'],
        issue: 'urgentCloseSlippageBps must not exceed maximumExitCollarBps',
      })
    }
    return issues
  }),
)
export type GuardedExitPricingPolicy = typeof GuardedExitPricingPolicySchema.Type

const encodeGuardedExitPolicy = Schema.encodeSync(GuardedExitPricingPolicySchema, strictParseOptions)
export const guardedExitPricingPolicyHash = (policy: GuardedExitPricingPolicy): string =>
  Result.getOrThrow(canonicalHashV1Result(encodeGuardedExitPolicy(policy)))

/**
 * Default guarded exit pricing policy matching v52/v53 wide-spread recovery ceilings (250 bps IEX
 * spread, 10s quote/trade age, 25 bps trade-to-bar drift) while bounding forced-close slippage
 * collars to 25 bps and passive timed-exit windows to <= 120s.
 */
export const defaultGuardedExitPricingPolicy: GuardedExitPricingPolicy = Object.freeze({
  schemaVersion: 'bayn.execution-guarded-exit-pricing-policy.v1',
  tightSpreadThresholdBps: 5,
  maximumDisplayedSpreadBps: 250,
  maximumQuoteAgeMs: 10_000,
  maximumTradeAgeMs: 10_000,
  maximumTradeToBarDriftBps: 25,
  urgentCloseSlippageBps: 10,
  maximumExitCollarBps: 25,
  passiveAdverseAbortBps: 8,
  maxPassiveWindowMs: 120_000,
})

export const GuardedExitQuoteSchema = Schema.Struct({
  bidPriceMicros: PositiveBigIntSchema,
  askPriceMicros: PositiveBigIntSchema,
  eventAt: UtcSourceTimestampSchema,
  ingestedAt: UtcSourceTimestampSchema,
})
export type GuardedExitQuote = typeof GuardedExitQuoteSchema.Type

export const GuardedExitTradeSchema = Schema.Struct({
  priceMicros: PositiveBigIntSchema,
  eventAt: UtcSourceTimestampSchema,
  ingestedAt: UtcSourceTimestampSchema,
})
export type GuardedExitTrade = typeof GuardedExitTradeSchema.Type

export const GuardedExitPricingInputSchema = Schema.Struct({
  symbol: InstrumentSymbolSchema,
  positionSide: ExitPositionSideSchema,
  urgency: ExitUrgencySchema,
  quantityAtoms: PositiveBigIntSchema,
  observedAt: UtcSourceTimestampSchema,
  quote: GuardedExitQuoteSchema,
  trade: Schema.NullOr(GuardedExitTradeSchema),
  priorBarCloseMicros: Schema.optionalKey(PositiveBigIntSchema),
  minimumSellPriceMicros: Schema.optionalKey(PositiveBigIntSchema),
  maximumBuyPriceMicros: Schema.optionalKey(PositiveBigIntSchema),
})
export type GuardedExitPricingInput = typeof GuardedExitPricingInputSchema.Type

export type GuardedExitPricingRejectionReason =
  | 'INVALID_POLICY'
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_MARKET'
  | 'INVALID_QUOTE_CLOCK'
  | 'STALE_QUOTE'
  | 'CROSSED_QUOTE'
  | 'ZERO_DISPLAYED_SIZE'
  | 'ADVERSE_STUB_QUOTE'
  | 'MISSING_VERIFIED_ANCHOR'
  | 'STALE_TRADE'
  | 'INVALID_TRADE_CLOCK'
  | 'TRADE_DRIFT_EXCEEDED'
  | 'INVALID_PRICE_BOUND'
  | 'NON_POSITIVE_LIMIT'

export class GuardedExitPricingError extends Data.TaggedError('GuardedExitPricingError')<{
  readonly reason: GuardedExitPricingRejectionReason
  readonly message: string
}> {}

export interface GuardedExitPricingDecision {
  readonly policyHash: string
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly urgency: ExitUrgency
  readonly anchorSource: GuardedExitAnchorSource
  readonly anchorPriceMicros: bigint
  readonly displayedSpreadBps: bigint
  readonly limitPriceMicros: bigint
  readonly notionalLimitMicros: bigint
  readonly escalationTriggerPriceMicros: bigint | null
  readonly maxPassiveWindowMs: number
  readonly decisionHash: string
}

export const AdaptiveStopCollarPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-adaptive-stop-collar-policy.v1'),
  baseCollarBps: IntRange(1, 100),
  minCollarBps: IntRange(1, 100),
  maxCollarBps: IntRange(1, 200),
  volatilityMultiplierBps: IntRange(0, 50_000),
  spreadMultiplierBps: IntRange(0, 50_000),
}).check(
  Schema.makeFilter((policy) =>
    policy.minCollarBps <= policy.baseCollarBps && policy.baseCollarBps <= policy.maxCollarBps
      ? []
      : [
          {
            path: ['baseCollarBps'],
            issue: 'must satisfy minCollarBps <= baseCollarBps <= maxCollarBps',
          },
        ],
  ),
)
export type AdaptiveStopCollarPolicy = typeof AdaptiveStopCollarPolicySchema.Type

const encodeStopCollarPolicy = Schema.encodeSync(AdaptiveStopCollarPolicySchema, strictParseOptions)
export const adaptiveStopCollarPolicyHash = (policy: AdaptiveStopCollarPolicy): string =>
  Result.getOrThrow(canonicalHashV1Result(encodeStopCollarPolicy(policy)))

/**
 * Empirically validated causal stop-limit collar policy:
 * clamp(max(8 bps, 0.75 * priorBarRangeBps, 1.50 * displayedSpreadBps), 8 bps, 35 bps).
 * Cuts stop-limit gap-throughs by 71-79% across 11 years of SIP bars without widening tight ETFs.
 */
export const defaultAdaptiveStopCollarPolicy: AdaptiveStopCollarPolicy = Object.freeze({
  schemaVersion: 'bayn.execution-adaptive-stop-collar-policy.v1',
  baseCollarBps: 8,
  minCollarBps: 8,
  maxCollarBps: 35,
  volatilityMultiplierBps: 7_500,
  spreadMultiplierBps: 15_000,
})

export const AdaptiveStopCollarInputSchema = Schema.Struct({
  symbol: InstrumentSymbolSchema,
  positionSide: ExitPositionSideSchema,
  stopPriceMicros: PositiveBigIntSchema,
  priorBarRangeBps: IntRange(0, 10_000),
  displayedSpreadBps: IntRange(0, 10_000),
})
export type AdaptiveStopCollarInput = typeof AdaptiveStopCollarInputSchema.Type

export interface AdaptiveStopCollarDecision {
  readonly policyHash: string
  readonly effectiveCollarBps: number
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly collarDriver: AdaptiveStopCollarDriver
}

const decodeExitPolicy = Schema.decodeUnknownResult(Schema.toType(GuardedExitPricingPolicySchema), strictParseOptions)
const decodeExitInput = Schema.decodeUnknownResult(Schema.toType(GuardedExitPricingInputSchema), strictParseOptions)
const decodeExitWireInput = Schema.decodeUnknownResult(GuardedExitPricingInputSchema, strictParseOptions)

const decodeCollarPolicy = Schema.decodeUnknownResult(Schema.toType(AdaptiveStopCollarPolicySchema), strictParseOptions)
const decodeCollarInput = Schema.decodeUnknownResult(Schema.toType(AdaptiveStopCollarInputSchema), strictParseOptions)
const decodeCollarWireInput = Schema.decodeUnknownResult(AdaptiveStopCollarInputSchema, strictParseOptions)

const failExit = (reason: GuardedExitPricingRejectionReason, message: string) =>
  Result.fail(new GuardedExitPricingError({ reason, message }))

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const maxBigInt = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const absDiff = (a: bigint, b: bigint): bigint => (a >= b ? a - b : b - a)

const ageNanosAt = (eventAtIso: string, ingestedAtIso: string, observedAtNanos: bigint): bigint | null => {
  const eventAt = intradayInstantNanos(eventAtIso)
  const ingestedAt = intradayInstantNanos(ingestedAtIso)
  return eventAt <= ingestedAt && ingestedAt <= observedAtNanos ? observedAtNanos - eventAt : null
}

const quantizeWithMinTick = (priceMicros: bigint, direction: 'DOWN' | 'UP'): bigint => {
  const tick = alpacaLimitPriceIncrementMicros(priceMicros)
  return direction === 'DOWN' ? (priceMicros / tick) * tick : ceilDiv(priceMicros, tick) * tick
}

/**
 * Pure, exact-BigInt guarded exit pricing for US equities.
 * Prevents stub-quote forced closes on wide single-exchange IEX books (e.g., 40-489 bps gaps)
 * by requiring a fresh verified trade (or bar close for emergency closes) whenever the displayed
 * spread exceeds `tightSpreadThresholdBps`, while supporting passive-first timed exits capped at
 * <= 120s and bounded adverse collars for urgent closes.
 */
export const deriveGuardedExitPricing = (
  input: unknown,
  policyInput: unknown = defaultGuardedExitPricingPolicy,
): Result.Result<GuardedExitPricingDecision, GuardedExitPricingError> => {
  const decodedPolicy = decodeExitPolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) {
    return failExit('INVALID_POLICY', 'Invalid guarded exit pricing policy')
  }
  const decodedInput = decodeExitInput(input)
  const resolvedInput = Result.isSuccess(decodedInput) ? decodedInput : decodeExitWireInput(input)
  if (Result.isFailure(resolvedInput)) {
    return failExit('INVALID_INPUT', 'Invalid guarded exit pricing input')
  }

  const policy = decodedPolicy.success
  const data = resolvedInput.success
  const { symbol, positionSide, urgency, quantityAtoms, quote, trade } = data
  if (symbol.includes('/') || instrumentMarket(symbol) !== MarketKind.Equity) {
    return failExit('UNSUPPORTED_MARKET', `Guarded exit pricing only supports US equities (got ${symbol})`)
  }

  const isLong = positionSide === 'LONG'
  const isBuy = !isLong

  if (data.minimumSellPriceMicros !== undefined && isBuy) {
    return failExit('INVALID_PRICE_BOUND', 'minimumSellPriceMicros is only valid for LONG (SELL) exits')
  }
  if (data.maximumBuyPriceMicros !== undefined && isLong) {
    return failExit('INVALID_PRICE_BOUND', 'maximumBuyPriceMicros is only valid for SHORT (BUY) exits')
  }
  if (urgency === 'PROFIT_TARGET') {
    if (isLong && data.minimumSellPriceMicros === undefined) {
      return failExit('INVALID_PRICE_BOUND', 'PROFIT_TARGET LONG exit requires minimumSellPriceMicros')
    }
    if (isBuy && data.maximumBuyPriceMicros === undefined) {
      return failExit('INVALID_PRICE_BOUND', 'PROFIT_TARGET SHORT exit requires maximumBuyPriceMicros')
    }
  }

  const observedAtNanos = intradayInstantNanos(data.observedAt)
  const quoteAgeNanos = ageNanosAt(quote.eventAt, quote.ingestedAt, observedAtNanos)
  if (quoteAgeNanos === null) {
    return failExit('INVALID_QUOTE_CLOCK', 'Quote clock must satisfy eventAt <= ingestedAt <= observedAt')
  }
  if (quoteAgeNanos > millisecondsAsNanos(policy.maximumQuoteAgeMs)) {
    return failExit('STALE_QUOTE', 'Quote exceeds maximumQuoteAgeMs')
  }
  if (quote.bidPriceMicros > quote.askPriceMicros) {
    return failExit('CROSSED_QUOTE', 'Quote is crossed (bidPriceMicros > askPriceMicros)')
  }

  const twiceMid = quote.bidPriceMicros + quote.askPriceMicros
  const scaledSpread = 2n * (quote.askPriceMicros - quote.bidPriceMicros) * EXIT_PRICING_BPS_SCALE
  const displayedSpreadBps = scaledSpread / twiceMid
  const isTightQuote = scaledSpread <= BigInt(policy.tightSpreadThresholdBps) * twiceMid

  let anchorSource: GuardedExitAnchorSource
  let anchorPriceMicros: bigint

  if (isTightQuote) {
    if (urgency === 'PASSIVE_TIMED') {
      anchorSource = 'quote-mid'
      anchorPriceMicros = twiceMid / 2n
    } else {
      anchorSource = 'quote-touch'
      anchorPriceMicros = isLong ? quote.bidPriceMicros : quote.askPriceMicros
    }
  } else {
    if (trade !== null) {
      const tradeAgeNanos = ageNanosAt(trade.eventAt, trade.ingestedAt, observedAtNanos)
      if (tradeAgeNanos === null) {
        return failExit('INVALID_TRADE_CLOCK', 'Trade clock must satisfy eventAt <= ingestedAt <= observedAt')
      }
      if (tradeAgeNanos > millisecondsAsNanos(policy.maximumTradeAgeMs)) {
        return failExit('STALE_TRADE', 'Trade exceeds maximumTradeAgeMs on wide displayed quote')
      }
      if (data.priorBarCloseMicros !== undefined) {
        const driftScaled = absDiff(trade.priceMicros, data.priorBarCloseMicros) * EXIT_PRICING_BPS_SCALE
        if (driftScaled > BigInt(policy.maximumTradeToBarDriftBps) * data.priorBarCloseMicros) {
          return failExit(
            'TRADE_DRIFT_EXCEEDED',
            'Trade price drifts beyond maximumTradeToBarDriftBps from priorBarCloseMicros',
          )
        }
      }
      anchorSource = 'trade-anchored'
      anchorPriceMicros = trade.priceMicros
    } else if (urgency === 'URGENT_CLOSE' && data.priorBarCloseMicros !== undefined) {
      anchorSource = 'bar-anchored'
      anchorPriceMicros = data.priorBarCloseMicros
    } else {
      return failExit(
        'MISSING_VERIFIED_ANCHOR',
        'Wide displayed quote requires a fresh verified trade (or priorBarCloseMicros for URGENT_CLOSE)',
      )
    }
  }

  let limitPriceMicros: bigint
  let escalationTriggerPriceMicros: bigint | null = null
  let maxPassiveWindowMs = 0

  if (urgency === 'PASSIVE_TIMED') {
    const passiveQuantized = quantizeInstrumentPriceMicros(symbol, anchorPriceMicros, isLong ? 'UP' : 'DOWN')
    if (isTightQuote) {
      const bidCeil = quantizeWithMinTick(quote.bidPriceMicros, 'UP')
      const askFloor = quantizeWithMinTick(quote.askPriceMicros, 'DOWN')
      limitPriceMicros =
        bidCeil <= askFloor ? minBigInt(maxBigInt(passiveQuantized, bidCeil), askFloor) : passiveQuantized
    } else {
      limitPriceMicros = passiveQuantized
    }
    const abortBps = BigInt(policy.passiveAdverseAbortBps)
    const rawTrigger = isLong
      ? (anchorPriceMicros * (EXIT_PRICING_BPS_SCALE - abortBps)) / EXIT_PRICING_BPS_SCALE
      : ceilDiv(anchorPriceMicros * (EXIT_PRICING_BPS_SCALE + abortBps), EXIT_PRICING_BPS_SCALE)
    if (rawTrigger <= 0n) {
      return failExit('NON_POSITIVE_LIMIT', 'Computed escalation trigger price is non-positive')
    }
    escalationTriggerPriceMicros = quantizeInstrumentPriceMicros(symbol, rawTrigger, isLong ? 'DOWN' : 'UP')
    if (escalationTriggerPriceMicros <= 0n) {
      return failExit('NON_POSITIVE_LIMIT', 'Quantized escalation trigger price is non-positive')
    }
    maxPassiveWindowMs = policy.maxPassiveWindowMs
  } else {
    const slippageBps = BigInt(minBigInt(BigInt(policy.urgentCloseSlippageBps), BigInt(policy.maximumExitCollarBps)))
    const rawAdverse = isLong
      ? ceilDiv(anchorPriceMicros * (EXIT_PRICING_BPS_SCALE - slippageBps), EXIT_PRICING_BPS_SCALE)
      : (anchorPriceMicros * (EXIT_PRICING_BPS_SCALE + slippageBps)) / EXIT_PRICING_BPS_SCALE
    // Quantize inward (UP for LONG SELL, DOWN for SHORT BUY) so adverse slippage never exceeds cap.
    limitPriceMicros = quantizeInstrumentPriceMicros(symbol, rawAdverse, isLong ? 'UP' : 'DOWN')
  }

  if (isLong && data.minimumSellPriceMicros !== undefined) {
    const floor = quantizeInstrumentPriceMicros(symbol, data.minimumSellPriceMicros, 'UP')
    if (limitPriceMicros < floor) limitPriceMicros = floor
  }
  if (isBuy && data.maximumBuyPriceMicros !== undefined) {
    const ceiling = quantizeInstrumentPriceMicros(symbol, data.maximumBuyPriceMicros, 'DOWN')
    if (limitPriceMicros > ceiling) limitPriceMicros = ceiling
  }

  if (limitPriceMicros <= 0n) {
    return failExit('NON_POSITIVE_LIMIT', 'Computed exit limit price is non-positive')
  }

  const notionalLimitMicros = (quantityAtoms * limitPriceMicros + (isBuy ? quantityScale - 1n : 0n)) / quantityScale
  if (notionalLimitMicros <= 0n) {
    return failExit('NON_POSITIVE_LIMIT', 'Computed exit notional limit is non-positive')
  }

  const policyHash = guardedExitPricingPolicyHash(policy)
  const decisionHash = Result.getOrThrow(
    canonicalHashV1Result({
      schemaVersion: 'bayn.execution-guarded-exit-pricing-decision.v1',
      policyHash,
      symbol,
      positionSide,
      urgency,
      anchorSource,
      anchorPriceMicros: anchorPriceMicros.toString(),
      displayedSpreadBps: displayedSpreadBps.toString(),
      limitPriceMicros: limitPriceMicros.toString(),
      notionalLimitMicros: notionalLimitMicros.toString(),
      escalationTriggerPriceMicros: escalationTriggerPriceMicros?.toString() ?? null,
      maxPassiveWindowMs,
    }),
  )

  return Result.succeed({
    policyHash,
    symbol,
    positionSide,
    urgency,
    anchorSource,
    anchorPriceMicros,
    displayedSpreadBps,
    limitPriceMicros,
    notionalLimitMicros,
    escalationTriggerPriceMicros,
    maxPassiveWindowMs,
    decisionHash,
  })
}

export const GuardedExitPricingDecisionWireSchema = Schema.Struct({
  policyHash: Sha256Schema,
  symbol: InstrumentSymbolSchema,
  positionSide: ExitPositionSideSchema,
  urgency: ExitUrgencySchema,
  anchorSource: GuardedExitAnchorSourceSchema,
  anchorPriceMicros: PositiveMicrosSchema,
  displayedSpreadBps: Schema.String,
  limitPriceMicros: PositiveMicrosSchema,
  notionalLimitMicros: PositiveMicrosSchema,
  escalationTriggerPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  maxPassiveWindowMs: IntRange(0, 120_000),
  decisionHash: Sha256Schema,
})

/**
 * Pure, causal, exact-BigInt volatility- and spread-adaptive protective stop-limit collar.
 * Quantizes adversely away from stopPriceMicros (DOWN for LONG SELL, UP for SHORT BUY) so the
 * stop-limit collar is never under-funded and never loosens the stop trigger itself.
 */
export const deriveAdaptiveStopLimitCollar = (
  input: unknown,
  policyInput: unknown = defaultAdaptiveStopCollarPolicy,
): Result.Result<AdaptiveStopCollarDecision, GuardedExitPricingError> => {
  const decodedPolicy = decodeCollarPolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) {
    return failExit('INVALID_POLICY', 'Invalid adaptive stop collar policy')
  }
  const decodedInput = decodeCollarInput(input)
  const resolvedInput = Result.isSuccess(decodedInput) ? decodedInput : decodeCollarWireInput(input)
  if (Result.isFailure(resolvedInput)) {
    return failExit('INVALID_INPUT', 'Invalid adaptive stop collar input')
  }

  const policy = decodedPolicy.success
  const { symbol, positionSide, stopPriceMicros, priorBarRangeBps, displayedSpreadBps } = resolvedInput.success
  if (symbol.includes('/') || instrumentMarket(symbol) !== MarketKind.Equity) {
    return failExit('UNSUPPORTED_MARKET', `Adaptive stop collar only supports US equities (got ${symbol})`)
  }

  const baseCollar = BigInt(policy.baseCollarBps)
  const volCollar = ceilDiv(BigInt(priorBarRangeBps) * BigInt(policy.volatilityMultiplierBps), EXIT_PRICING_BPS_SCALE)
  const spreadCollar = ceilDiv(BigInt(displayedSpreadBps) * BigInt(policy.spreadMultiplierBps), EXIT_PRICING_BPS_SCALE)

  let rawCollar = baseCollar
  let collarDriver: AdaptiveStopCollarDriver = 'base'
  if (volCollar > rawCollar) {
    rawCollar = volCollar
    collarDriver = 'volatility'
  }
  if (spreadCollar > rawCollar) {
    rawCollar = spreadCollar
    collarDriver = 'spread'
  }

  const collarBps = minBigInt(maxBigInt(rawCollar, BigInt(policy.minCollarBps)), BigInt(policy.maxCollarBps))
  const isLong = positionSide === 'LONG'
  const rawLimit = isLong
    ? (stopPriceMicros * (EXIT_PRICING_BPS_SCALE - collarBps)) / EXIT_PRICING_BPS_SCALE
    : ceilDiv(stopPriceMicros * (EXIT_PRICING_BPS_SCALE + collarBps), EXIT_PRICING_BPS_SCALE)
  if (rawLimit <= 0n) {
    return failExit('NON_POSITIVE_LIMIT', 'Computed stop-limit price is non-positive')
  }
  const stopLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, rawLimit, isLong ? 'DOWN' : 'UP')
  if (stopLimitPriceMicros <= 0n) {
    return failExit('NON_POSITIVE_LIMIT', 'Quantized stop-limit price is non-positive')
  }

  return Result.succeed({
    policyHash: adaptiveStopCollarPolicyHash(policy),
    effectiveCollarBps: Number(collarBps),
    stopPriceMicros,
    stopLimitPriceMicros,
    collarDriver,
  })
}

/**
 * Quote-only liquidation exit pricing policy for Kafka `LIQUIDATION` snapshots (which carry
 * verified quotes without trades/bars). Allows normal tight/moderate quotes (<= 20 bps) while
 * failing closed on every > 20 bps wide IEX stub quote (eliminating all 45 historical > 20 bps
 * live forced-close blowups including 2026-11-12 AMZN -489.3 bp and 2026-12-18 MU -43.0 bp).
 */
export const defaultQuoteOnlyLiquidationExitPricingPolicy: GuardedExitPricingPolicy = Object.freeze({
  ...defaultGuardedExitPricingPolicy,
  tightSpreadThresholdBps: 20,
})

export type GuardedCloseReason =
  | 'PROFIT_TARGET'
  | 'MAXIMUM_HOLD'
  | 'PROTECTIVE_STOP'
  | 'PROTECTION_RELEASED'
  | 'OPPOSITE_BAND_EXIT'
  | 'SESSION_CLOSE'

export const exitUrgencyForCloseReason = (reason?: GuardedCloseReason): ExitUrgency => {
  if (reason === 'PROFIT_TARGET') return 'PROFIT_TARGET'
  if (reason === 'MAXIMUM_HOLD') return 'PASSIVE_TIMED'
  return 'URGENT_CLOSE'
}

export interface GuardedExitPositionMark {
  readonly priceMicros: bigint
  readonly observedAt: string
}

export interface ClosingLimitSlippageInput {
  readonly market: MarketKind
  readonly policyMaxAdverseSlippageBps: number
  readonly displayedSpreadBps?: bigint
  readonly isResidualReplan: boolean
  readonly policy?: GuardedExitPricingPolicy
}

/**
 * Derives the effective closing limit slippage collar in bps.
 * Caps initial equity urgent closes to `urgentCloseSlippageBps` (10 bps), tapers wide quotes
 * above `tightSpreadThresholdBps` (5 bps) down to a 5 bps floor to prevent stacked wide-spread
 * adverse fills, and escalates residual replans up to `min(policyCap, maximumExitCollarBps)` (25 bps).
 */
export const deriveClosingLimitSlippageBps = (input: ClosingLimitSlippageInput): number => {
  const policyCap = Math.max(0, Math.trunc(input.policyMaxAdverseSlippageBps))
  if (input.market !== MarketKind.Equity) return policyCap
  const exitPolicy = input.policy ?? defaultGuardedExitPricingPolicy
  if (input.isResidualReplan) return Math.min(policyCap, exitPolicy.maximumExitCollarBps)
  const baseUrgentBps = Math.min(policyCap, exitPolicy.urgentCloseSlippageBps)
  const tightThresholdBps = BigInt(exitPolicy.tightSpreadThresholdBps)
  if (input.displayedSpreadBps === undefined || input.displayedSpreadBps <= tightThresholdBps) return baseUrgentBps
  const excessHalfSpreadBps = Number((input.displayedSpreadBps - tightThresholdBps) / 2n)
  const minimumMarketableBps = Math.min(baseUrgentBps, exitPolicy.tightSpreadThresholdBps)
  return Math.max(minimumMarketableBps, baseUrgentBps - excessHalfSpreadBps)
}

export interface GuardEquityClosingQuoteInput {
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly urgency?: ExitUrgency
  readonly quantityAtoms?: bigint
  readonly observedAt: string
  readonly quote: GuardedExitQuote
  readonly bidSize?: number
  readonly askSize?: number
  readonly positionMark?: GuardedExitPositionMark
  readonly trade?: GuardedExitTrade | null
  readonly priorBarCloseMicros?: bigint
  readonly minimumSellPriceMicros?: bigint
  readonly maximumBuyPriceMicros?: bigint
  readonly maximumQuoteAgeMs?: number
  readonly clockSkewAllowanceMs?: number
  readonly policy?: GuardedExitPricingPolicy
}

const normalizeSkewedIngestedAt = (
  eventAt: string,
  ingestedAt: string,
  observedAt: string,
  clockSkewAllowanceMs: number,
): string => {
  if (clockSkewAllowanceMs <= 0) return ingestedAt
  try {
    const eventNanos = intradayInstantNanos(eventAt)
    const ingestedNanos = intradayInstantNanos(ingestedAt)
    const observedNanos = intradayInstantNanos(observedAt)
    if (eventNanos > observedNanos) return ingestedAt
    const skewNanos = millisecondsAsNanos(clockSkewAllowanceMs)
    if (ingestedNanos < eventNanos && eventNanos - ingestedNanos <= skewNanos) return eventAt
    if (ingestedNanos > observedNanos && ingestedNanos - observedNanos <= skewNanos) return observedAt
    return ingestedAt
  } catch {
    return ingestedAt
  }
}

/**
 * Guards an equity closing quote using `deriveGuardedExitPricing`.
 * Automatically selects `defaultQuoteOnlyLiquidationExitPricingPolicy` when neither a fresh trade
 * nor a prior bar close is provided (quote-only `LIQUIDATION` snapshots), and normalizes collector
 * NTP skew on `ingestedAt` only within `clockSkewAllowanceMs`.
 */
export const guardEquityClosingQuote = (
  input: GuardEquityClosingQuoteInput,
): Result.Result<GuardedExitPricingDecision, GuardedExitPricingError> => {
  const hasSecondaryAnchor =
    (input.trade !== undefined && input.trade !== null) || input.priorBarCloseMicros !== undefined
  const basePolicy =
    input.policy ??
    (hasSecondaryAnchor ? defaultGuardedExitPricingPolicy : defaultQuoteOnlyLiquidationExitPricingPolicy)
  const policy: GuardedExitPricingPolicy =
    input.policy === undefined && input.maximumQuoteAgeMs !== undefined
      ? {
          ...basePolicy,
          maximumQuoteAgeMs: Math.min(30_000, Math.max(100, input.maximumQuoteAgeMs)),
        }
      : basePolicy
  const skewMs = input.clockSkewAllowanceMs ?? 0
  const executableSideSize = input.positionSide === 'SHORT' ? input.askSize : input.bidSize
  if (executableSideSize !== undefined && (!Number.isFinite(executableSideSize) || executableSideSize <= 0)) {
    return failExit(
      'ZERO_DISPLAYED_SIZE',
      input.positionSide === 'SHORT'
        ? 'SHORT closing quote requires positive displayed ask size'
        : 'LONG closing quote requires positive displayed bid size',
    )
  }
  const normalizedQuote: GuardedExitQuote = {
    ...input.quote,
    ingestedAt: normalizeSkewedIngestedAt(input.quote.eventAt, input.quote.ingestedAt, input.observedAt, skewMs),
  }
  const result = deriveGuardedExitPricing(
    {
      symbol: input.symbol,
      positionSide: input.positionSide,
      urgency: input.urgency ?? 'URGENT_CLOSE',
      quantityAtoms: input.quantityAtoms ?? quantityScale,
      observedAt: input.observedAt,
      quote: normalizedQuote,
      trade: input.trade ?? null,
      ...(input.priorBarCloseMicros === undefined ? {} : { priorBarCloseMicros: input.priorBarCloseMicros }),
      ...(input.minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros: input.minimumSellPriceMicros }),
      ...(input.maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros: input.maximumBuyPriceMicros }),
    },
    policy,
  )
  if (
    Result.isSuccess(result) &&
    !hasSecondaryAnchor &&
    input.positionMark !== undefined &&
    input.positionMark.priceMicros > 0n &&
    result.success.displayedSpreadBps > BigInt(defaultGuardedExitPricingPolicy.tightSpreadThresholdBps)
  ) {
    let markAgeNanos: bigint | null = null
    try {
      const observedNanos = intradayInstantNanos(input.observedAt)
      const markNanos = intradayInstantNanos(input.positionMark.observedAt)
      const skewNanos = millisecondsAsNanos(skewMs)
      if (markNanos > observedNanos && markNanos - observedNanos <= skewNanos) {
        markAgeNanos = 0n
      } else if (markNanos <= observedNanos) {
        markAgeNanos = observedNanos - markNanos
      }
    } catch {
      markAgeNanos = null
    }
    if (markAgeNanos !== null && markAgeNanos <= millisecondsAsNanos(policy.maximumQuoteAgeMs)) {
      const mark = input.positionMark.priceMicros
      const maxAdverseDriftBps = BigInt(policy.urgentCloseSlippageBps)
      if (
        input.positionSide === 'LONG' &&
        input.quote.bidPriceMicros < mark &&
        mark <= input.quote.askPriceMicros &&
        (mark - input.quote.bidPriceMicros) * EXIT_PRICING_BPS_SCALE > maxAdverseDriftBps * mark
      ) {
        return failExit(
          'ADVERSE_STUB_QUOTE',
          'Wide LONG closing quote bid drifts adversely beyond urgentCloseSlippageBps from fresh position mark',
        )
      }
      if (
        input.positionSide === 'SHORT' &&
        input.quote.bidPriceMicros <= mark &&
        mark < input.quote.askPriceMicros &&
        (input.quote.askPriceMicros - mark) * EXIT_PRICING_BPS_SCALE > maxAdverseDriftBps * mark
      ) {
        return failExit(
          'ADVERSE_STUB_QUOTE',
          'Wide SHORT closing quote ask drifts adversely beyond urgentCloseSlippageBps from fresh position mark',
        )
      }
    }
  }
  return result
}

export interface GuardedForcedCloseIntentPricing extends ExecutionIntentPricing {
  readonly decision: GuardedExitPricingDecision
}

/**
 * Bridges `deriveGuardedExitPricing` directly to `ExecutionIntentPricing` while preserving the full
 * canonical `GuardedExitPricingDecision` audit payload.
 */
export const deriveGuardedForcedCloseIntentPricing = (
  input: unknown,
  policyInput: unknown = defaultGuardedExitPricingPolicy,
): Result.Result<GuardedForcedCloseIntentPricing, GuardedExitPricingError> =>
  Result.map(deriveGuardedExitPricing(input, policyInput), (decision) => ({
    expectedExecutionPriceMicros: decision.limitPriceMicros,
    notionalLimitMicros: decision.notionalLimitMicros,
    decision,
  }))

export interface AdaptiveStopCollarContext {
  readonly policy?: AdaptiveStopCollarPolicy
  readonly priorBarRangeBps: number
  readonly displayedSpreadBps: number
}

export interface ProtectiveStopLimitResolution {
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly effectiveCollarBps: number | null
  readonly collarDriver: AdaptiveStopCollarDriver | null
  readonly adaptivePolicyHash: string | null
}

/**
 * Opt-in protective stop-limit collar resolution.
 * When `adaptive` is omitted, returns the exact static `stopLimitPriceMicros` unchanged (preserving
 * byte-for-byte pinned v44..v54 behavior). When provided, computes `stopLimitPriceMicros` via
 * `deriveAdaptiveStopLimitCollar` while keeping `stopPriceMicros` strictly invariant.
 */
export const resolveProtectiveStopLimitPrices = (input: {
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly stopPriceMicros: string
  readonly staticStopLimitPriceMicros: string
  readonly adaptive?: AdaptiveStopCollarContext
}): Result.Result<ProtectiveStopLimitResolution, GuardedExitPricingError> => {
  if (input.adaptive === undefined) {
    return Result.succeed({
      stopPriceMicros: input.stopPriceMicros,
      stopLimitPriceMicros: input.staticStopLimitPriceMicros,
      effectiveCollarBps: null,
      collarDriver: null,
      adaptivePolicyHash: null,
    })
  }
  return Result.map(
    deriveAdaptiveStopLimitCollar(
      {
        symbol: input.symbol,
        positionSide: input.positionSide,
        stopPriceMicros: input.stopPriceMicros,
        priorBarRangeBps: input.adaptive.priorBarRangeBps,
        displayedSpreadBps: input.adaptive.displayedSpreadBps,
      },
      input.adaptive.policy ?? defaultAdaptiveStopCollarPolicy,
    ),
    (decision) => ({
      stopPriceMicros: input.stopPriceMicros,
      stopLimitPriceMicros: decision.stopLimitPriceMicros.toString(),
      effectiveCollarBps: decision.effectiveCollarBps,
      collarDriver: decision.collarDriver,
      adaptivePolicyHash: decision.policyHash,
    }),
  )
}
