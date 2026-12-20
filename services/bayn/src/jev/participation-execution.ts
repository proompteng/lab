import { Result, Schema, SchemaTransformation } from 'effect'

import { alpacaLimitPriceIncrementMicros, quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { InstrumentSymbolSchema } from '../instruments'
import {
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  UnsignedMicrosSchema,
  strictParseOptions,
} from '../schemas'

export const PARTICIPATION_BPS_SCALE = 10_000n
export const PARTICIPATION_MILLI_BPS_SCALE = 10_000_000n

export const JevParticipationSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevParticipationSide = typeof JevParticipationSideSchema.Type

export const JevParticipationModeSchema = Schema.Literals(['one-shot-ioc', 'adaptive-multi-slice'])
export type JevParticipationMode = typeof JevParticipationModeSchema.Type

const PositiveBigIntSchema = PositiveMicrosSchema.pipe(
  Schema.decodeTo(Schema.BigInt.check(Schema.isGreaterThanBigInt(0n)), SchemaTransformation.bigintFromString),
)
const UnsignedBigIntSchema = UnsignedMicrosSchema.pipe(
  Schema.decodeTo(Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(0n)), SchemaTransformation.bigintFromString),
)

const IntRange = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

export const JevParticipationPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-participation-execution-policy.v1'),
  mode: JevParticipationModeSchema,
  maxAdverseMidReversalMilliBps: IntRange(0, 50_000),
  displayedSweepFractionBps: IntRange(1, 10_000),
  maximumDisplayedSpreadBps: IntRange(1, 500),
  maximumEntryOffsetBps: IntRange(0, 50),
  clampEntryLimitToDisplayedQuote: Schema.Boolean,
  minimumEffectiveStopDistanceBps: IntRange(1, 500),
  maxChildBarSlices: IntRange(0, 5),
  requireInitialQuoteFillForChildSlice: Schema.Boolean,
  childBarParticipationCapBps: IntRange(1, 2_500),
  childBarSlippageBps: IntRange(0, 50),
}).check(
  Schema.makeFilter((policy) =>
    policy.mode === 'one-shot-ioc' && policy.maxChildBarSlices > 0
      ? [{ path: ['maxChildBarSlices'], issue: 'one-shot-ioc mode cannot submit child bar slices' }]
      : [],
  ),
)
export type JevParticipationPolicy = typeof JevParticipationPolicySchema.Type

const encodePolicy = Schema.encodeSync(JevParticipationPolicySchema, strictParseOptions)
export const participationPolicyHash = (policy: JevParticipationPolicy): string =>
  Result.getOrThrow(canonicalHashV1Result(encodePolicy(policy)))

/**
 * Frozen matched one-shot IOC baseline matching the current tight-quote-clamped behavior.
 * Evaluates only the first post-arrival quote snapshot with zero child bar slices.
 */
export const oneShotIocParticipationPolicy: JevParticipationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-participation-execution-policy.v1',
  mode: 'one-shot-ioc',
  maxAdverseMidReversalMilliBps: 1_000,
  displayedSweepFractionBps: 10_000,
  maximumDisplayedSpreadBps: 50,
  maximumEntryOffsetBps: 5,
  clampEntryLimitToDisplayedQuote: true,
  minimumEffectiveStopDistanceBps: 15,
  maxChildBarSlices: 0,
  requireInitialQuoteFillForChildSlice: true,
  childBarParticipationCapBps: 1_000,
  childBarSlippageBps: 2,
})

/**
 * Quote-only adaptive multi-slice sweep with trailing 1.0 bp adverse mid-reversal abort,
 * anti-double-counting across distinct quote updates, and unclamped authorized latency offset.
 */
export const adaptiveQuoteOnlyParticipationPolicy: JevParticipationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-participation-execution-policy.v1',
  mode: 'adaptive-multi-slice',
  maxAdverseMidReversalMilliBps: 1_000,
  displayedSweepFractionBps: 10_000,
  maximumDisplayedSpreadBps: 50,
  maximumEntryOffsetBps: 5,
  clampEntryLimitToDisplayedQuote: false,
  minimumEffectiveStopDistanceBps: 15,
  maxChildBarSlices: 0,
  requireInitialQuoteFillForChildSlice: true,
  childBarParticipationCapBps: 1_000,
  childBarSlippageBps: 2,
})

/**
 * Adaptive multi-slice participation policy with trailing 1.0 bp adverse mid-reversal abort
 * plus at most one bounded child bar slice (10% bar volume cap, 2 bp adverse slippage)
 * gated on an initial quote fill and no adverse-reversal abort.
 */
export const adaptiveMultiSliceParticipationPolicy: JevParticipationPolicy = Object.freeze({
  ...adaptiveQuoteOnlyParticipationPolicy,
  maxChildBarSlices: 1,
})

export const ParticipationQuoteSnapshotSchema = Schema.Struct({
  elapsedMs: NonNegativeIntegerSchema,
  bidPriceMicros: PositiveBigIntSchema,
  askPriceMicros: PositiveBigIntSchema,
  bidQuantityShares: UnsignedBigIntSchema,
  askQuantityShares: UnsignedBigIntSchema,
})
export type ParticipationQuoteSnapshot = typeof ParticipationQuoteSnapshotSchema.Type

export const ParticipationChildBarSchema = Schema.Struct({
  minuteIndex: NonNegativeIntegerSchema,
  openPriceMicros: PositiveBigIntSchema,
  highPriceMicros: PositiveBigIntSchema,
  lowPriceMicros: PositiveBigIntSchema,
  closePriceMicros: PositiveBigIntSchema,
  volumeShares: UnsignedBigIntSchema,
})
export type ParticipationChildBar = typeof ParticipationChildBarSchema.Type

export const ParticipationExecutionInputSchema = Schema.Struct({
  symbol: InstrumentSymbolSchema.check(Schema.makeFilter((symbol) => !symbol.includes('/'))),
  side: JevParticipationSideSchema,
  anchorPriceMicros: PositiveBigIntSchema,
  stopPriceMicros: PositiveBigIntSchema,
  takeProfitPriceMicros: PositiveBigIntSchema,
  targetShares: PositiveBigIntSchema,
  quotes: Schema.Array(ParticipationQuoteSnapshotSchema),
  childBars: Schema.Array(ParticipationChildBarSchema),
  /** Optional externally imposed limit override (e.g. recorded proposal limit). */
  entryLimitOverrideMicros: Schema.optionalKey(PositiveBigIntSchema),
})
export type ParticipationExecutionInput = typeof ParticipationExecutionInputSchema.Type

export const ParticipationLimitRejectionReasonSchema = Schema.Literals([
  'INVALID_POLICY',
  'INVALID_INPUT',
  'INVALID_QUOTE',
  'ENTRY_LIMIT_NON_POSITIVE',
  'INVALID_BRACKET_GEOMETRY',
  'EFFECTIVE_STOP_BELOW_FLOOR',
])
export type ParticipationLimitRejectionReason = typeof ParticipationLimitRejectionReasonSchema.Type

export const ParticipationExecutionRejectionReasonSchema = Schema.Literals([
  'INVALID_POLICY',
  'INVALID_INPUT',
  'NO_QUOTES',
  'INVALID_QUOTE',
  'NON_MONOTONIC_QUOTE_CLOCK',
  'INVALID_CHILD_BAR',
  'NON_MONOTONIC_CHILD_BAR_CLOCK',
  'ENTRY_LIMIT_NON_POSITIVE',
  'INVALID_BRACKET_GEOMETRY',
  'EFFECTIVE_STOP_BELOW_FLOOR',
])
export type ParticipationExecutionRejectionReason = typeof ParticipationExecutionRejectionReasonSchema.Type

export const ParticipationAbortReasonSchema = Schema.Literals(['NONE', 'ADVERSE_MID_REVERSAL'])
export type ParticipationAbortReason = typeof ParticipationAbortReasonSchema.Type

export const ParticipationFillSourceSchema = Schema.Literals(['quote', 'child-bar'])
export type ParticipationFillSource = typeof ParticipationFillSourceSchema.Type

export const ParticipationFillSliceSchema = Schema.Struct({
  source: ParticipationFillSourceSchema,
  sequenceIndex: NonNegativeIntegerSchema,
  elapsedMsOrMinute: NonNegativeIntegerSchema,
  shares: PositiveMicrosSchema,
  priceMicros: PositiveMicrosSchema,
})
export type ParticipationFillSlice = typeof ParticipationFillSliceSchema.Type

const ParticipationExecutionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-participation-execution-result.v1'),
  policyHash: Sha256Schema,
  mode: JevParticipationModeSchema,
  symbol: InstrumentSymbolSchema,
  side: JevParticipationSideSchema,
  entryLimitPriceMicros: PositiveMicrosSchema,
  targetShares: PositiveMicrosSchema,
  filledShares: UnsignedMicrosSchema,
  remainingShares: UnsignedMicrosSchema,
  vwapPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  participationRateBps: IntRange(0, 10_000),
  quoteSlicesCount: NonNegativeIntegerSchema,
  childBarSlicesCount: NonNegativeIntegerSchema,
  abortedAdverseReversal: Schema.Boolean,
  abortReason: ParticipationAbortReasonSchema,
  sameBarStopTriggered: Schema.Boolean,
  slices: Schema.Array(ParticipationFillSliceSchema),
})

export const ParticipationExecutionResultSchema = Schema.Struct({
  ...ParticipationExecutionMaterialSchema.fields,
  receiptHash: Sha256Schema,
})
export type ParticipationExecutionResult = typeof ParticipationExecutionResultSchema.Type

export type AdaptiveEntryLimitDecision =
  | { readonly admitted: false; readonly reason: ParticipationLimitRejectionReason }
  | {
      readonly admitted: true
      readonly policyHash: string
      readonly entryLimitPriceMicros: bigint
      readonly clampedToDisplayedQuote: boolean
      readonly effectiveStopDistanceBps: bigint
    }

export type ParticipationExecutionOutcome =
  | { readonly ok: false; readonly reason: ParticipationExecutionRejectionReason }
  | { readonly ok: true; readonly result: ParticipationExecutionResult }

const decodePolicy = Schema.decodeUnknownResult(Schema.toType(JevParticipationPolicySchema), strictParseOptions)
const decodeInput = Schema.decodeUnknownResult(Schema.toType(ParticipationExecutionInputSchema), strictParseOptions)
const decodeWireInput = Schema.decodeUnknownResult(ParticipationExecutionInputSchema, strictParseOptions)

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const maxBigInt = (a: bigint, b: bigint): bigint => (a > b ? a : b)

const isValidQuote = (quote: ParticipationQuoteSnapshot): boolean =>
  quote.bidPriceMicros > 0n && quote.askPriceMicros >= quote.bidPriceMicros

const isSpreadWithinCap = (quote: ParticipationQuoteSnapshot, maximumSpreadBps: number): boolean => {
  const spread = quote.askPriceMicros - quote.bidPriceMicros
  const twiceMid = quote.askPriceMicros + quote.bidPriceMicros
  return 2n * spread * PARTICIPATION_BPS_SCALE <= BigInt(maximumSpreadBps) * twiceMid
}

const isValidChildBar = (bar: ParticipationChildBar): boolean =>
  bar.highPriceMicros >= bar.lowPriceMicros &&
  bar.openPriceMicros >= bar.lowPriceMicros &&
  bar.openPriceMicros <= bar.highPriceMicros &&
  bar.closePriceMicros >= bar.lowPriceMicros &&
  bar.closePriceMicros <= bar.highPriceMicros

const isExecutableFillPriceValid = (
  side: JevParticipationSide,
  priceMicros: bigint,
  stopMicros: bigint,
  takeProfitMicros: bigint,
  minimumEffectiveStopDistanceBps: number,
): boolean => {
  const buy = side === 'LONG'
  const stopDist = buy ? priceMicros - stopMicros : stopMicros - priceMicros
  const targetDist = buy ? takeProfitMicros - priceMicros : priceMicros - takeProfitMicros
  return (
    stopDist > 0n &&
    targetDist > 0n &&
    stopDist * PARTICIPATION_BPS_SCALE >= BigInt(minimumEffectiveStopDistanceBps) * priceMicros
  )
}

const validateBracketAtLimit = (
  side: JevParticipationSide,
  anchor: bigint,
  limit: bigint,
  stop: bigint,
  takeProfit: bigint,
  minimumEffectiveStopDistanceBps: number,
):
  | { readonly ok: false; readonly reason: 'INVALID_BRACKET_GEOMETRY' | 'EFFECTIVE_STOP_BELOW_FLOOR' }
  | { readonly ok: true; readonly effectiveStopDistanceBps: bigint } => {
  const buy = side === 'LONG'
  if (stop <= 0n || takeProfit <= 0n || (buy ? stop >= takeProfit : stop <= takeProfit)) {
    return { ok: false, reason: 'INVALID_BRACKET_GEOMETRY' }
  }
  const stopRef = buy ? minBigInt(anchor, limit) : maxBigInt(anchor, limit)
  const targetRef = buy ? maxBigInt(anchor, limit) : minBigInt(anchor, limit)
  const stopDist = buy ? stopRef - stop : stop - stopRef
  const targetDist = buy ? takeProfit - targetRef : targetRef - takeProfit
  if (stopDist <= 0n || targetDist <= 0n) {
    return { ok: false, reason: 'INVALID_BRACKET_GEOMETRY' }
  }
  const scaledStop = stopDist * PARTICIPATION_BPS_SCALE
  if (scaledStop < BigInt(minimumEffectiveStopDistanceBps) * stopRef) {
    return { ok: false, reason: 'EFFECTIVE_STOP_BELOW_FLOOR' }
  }
  return { ok: true, effectiveStopDistanceBps: scaledStop / stopRef }
}

const resolveEntryLimit = (
  symbol: string,
  side: JevParticipationSide,
  anchor: bigint,
  stop: bigint,
  takeProfit: bigint,
  displayedTouchMicros: bigint,
  policy: JevParticipationPolicy,
  entryLimitOverrideMicros: bigint | undefined,
):
  | { readonly ok: false; readonly reason: ParticipationLimitRejectionReason }
  | {
      readonly ok: true
      readonly entryLimitPriceMicros: bigint
      readonly clampedToDisplayedQuote: boolean
      readonly effectiveStopDistanceBps: bigint
    } => {
  const buy = side === 'LONG'
  let entryLimitPriceMicros: bigint
  let clampedToDisplayedQuote = false

  if (entryLimitOverrideMicros !== undefined) {
    entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, entryLimitOverrideMicros, buy ? 'DOWN' : 'UP')
  } else {
    const offsetBps = BigInt(policy.maximumEntryOffsetBps)
    const rawLimit = buy
      ? (anchor * (PARTICIPATION_BPS_SCALE + offsetBps)) / PARTICIPATION_BPS_SCALE
      : (anchor * (PARTICIPATION_BPS_SCALE - offsetBps)) / PARTICIPATION_BPS_SCALE
    entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, rawLimit, buy ? 'UP' : 'DOWN')

    if (policy.clampEntryLimitToDisplayedQuote) {
      if (buy && displayedTouchMicros >= anchor && entryLimitPriceMicros > displayedTouchMicros) {
        entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, displayedTouchMicros, 'DOWN')
        clampedToDisplayedQuote = true
      } else if (!buy && displayedTouchMicros <= anchor && entryLimitPriceMicros < displayedTouchMicros) {
        entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, displayedTouchMicros, 'UP')
        clampedToDisplayedQuote = true
      }
    }
  }

  if (entryLimitPriceMicros <= 0n) {
    return { ok: false, reason: 'ENTRY_LIMIT_NON_POSITIVE' }
  }

  const bracket = validateBracketAtLimit(
    side,
    anchor,
    entryLimitPriceMicros,
    stop,
    takeProfit,
    policy.minimumEffectiveStopDistanceBps,
  )
  if (!bracket.ok) {
    return { ok: false, reason: bracket.reason }
  }

  return {
    ok: true,
    entryLimitPriceMicros,
    clampedToDisplayedQuote,
    effectiveStopDistanceBps: bracket.effectiveStopDistanceBps,
  }
}

/**
 * Computes the quantized entry limit price from an anchor price and authorized offset.
 * When `clampEntryLimitToDisplayedQuote` is true, tight quotes clamp the limit back to the
 * displayed opposite touch; when false, the authorized offset is preserved while strictly
 * enforcing stop-floor and bracket validity across both anchor and limit.
 */
export const computeAdaptiveEntryLimitPriceMicros = (
  input: {
    readonly symbol: string
    readonly side: JevParticipationSide
    readonly anchorPriceMicros: bigint
    readonly stopPriceMicros: bigint
    readonly takeProfitPriceMicros: bigint
    readonly displayedTouchMicros: bigint
    readonly entryLimitOverrideMicros?: bigint
  },
  policyInput: unknown = adaptiveMultiSliceParticipationPolicy,
): AdaptiveEntryLimitDecision => {
  const decodedPolicy = decodePolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) return { admitted: false, reason: 'INVALID_POLICY' }
  const policy = decodedPolicy.success
  if (
    input.anchorPriceMicros <= 0n ||
    input.stopPriceMicros <= 0n ||
    input.takeProfitPriceMicros <= 0n ||
    input.displayedTouchMicros <= 0n ||
    (input.entryLimitOverrideMicros !== undefined && input.entryLimitOverrideMicros <= 0n)
  ) {
    return { admitted: false, reason: 'INVALID_INPUT' }
  }
  const resolved = resolveEntryLimit(
    input.symbol,
    input.side,
    input.anchorPriceMicros,
    input.stopPriceMicros,
    input.takeProfitPriceMicros,
    input.displayedTouchMicros,
    policy,
    input.entryLimitOverrideMicros,
  )
  if (!resolved.ok) return { admitted: false, reason: resolved.reason }
  return {
    admitted: true,
    policyHash: participationPolicyHash(policy),
    entryLimitPriceMicros: resolved.entryLimitPriceMicros,
    clampedToDisplayedQuote: resolved.clampedToDisplayedQuote,
    effectiveStopDistanceBps: resolved.effectiveStopDistanceBps,
  }
}

const finalizeExecutionResult = (
  material: typeof ParticipationExecutionMaterialSchema.Type,
): ParticipationExecutionResult => ({
  ...material,
  receiptHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

const adversePriceWithSlippage = (priceMicros: bigint, side: JevParticipationSide, slippageBps: number): bigint => {
  const slip = BigInt(slippageBps)
  if (slip === 0n) return priceMicros
  if (side === 'LONG') {
    return (priceMicros * (PARTICIPATION_BPS_SCALE + slip) + PARTICIPATION_BPS_SCALE - 1n) / PARTICIPATION_BPS_SCALE
  }
  return (priceMicros * (PARTICIPATION_BPS_SCALE - slip)) / PARTICIPATION_BPS_SCALE
}

/**
 * Pure, deterministic, exact-BigInt simulator for Jev entry participation execution.
 * Enforces monotonic quote clocks, anti-double-counting across distinct quote updates,
 * trailing adverse mid-reversal aborts, bounded child-bar slices with conservative same-bar
 * stopout detection, and adverse-direction VWAP rounding (ceiling for LONG, floor for SHORT).
 * Accepts native BigInts or decimal-string micros matching `ParticipationExecutionInputSchema`.
 */
export const simulateParticipationExecution = (
  input: unknown,
  policyInput: unknown = adaptiveMultiSliceParticipationPolicy,
): ParticipationExecutionOutcome => {
  const decodedPolicy = decodePolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) return { ok: false, reason: 'INVALID_POLICY' }
  const decodedInput = decodeInput(input)
  const resolvedInput = Result.isSuccess(decodedInput) ? decodedInput : decodeWireInput(input)
  if (Result.isFailure(resolvedInput)) return { ok: false, reason: 'INVALID_INPUT' }

  const policy = decodedPolicy.success
  const data = resolvedInput.success
  const buy = data.side === 'LONG'

  const firstQuote = data.quotes[0]
  if (firstQuote === undefined) return { ok: false, reason: 'NO_QUOTES' }

  for (let index = 0; index < data.quotes.length; index += 1) {
    const quote = data.quotes[index]
    if (quote === undefined || !isValidQuote(quote)) {
      return { ok: false, reason: 'INVALID_QUOTE' }
    }
    if (index > 0) {
      const previous = data.quotes[index - 1]
      if (previous !== undefined && quote.elapsedMs < previous.elapsedMs) {
        return { ok: false, reason: 'NON_MONOTONIC_QUOTE_CLOCK' }
      }
    }
  }

  for (let index = 0; index < data.childBars.length; index += 1) {
    const bar = data.childBars[index]
    if (bar === undefined || !isValidChildBar(bar)) {
      return { ok: false, reason: 'INVALID_CHILD_BAR' }
    }
    if (index > 0) {
      const previous = data.childBars[index - 1]
      if (previous !== undefined && bar.minuteIndex <= previous.minuteIndex) {
        return { ok: false, reason: 'NON_MONOTONIC_CHILD_BAR_CLOCK' }
      }
    }
  }

  const displayedTouch0 = buy ? firstQuote.askPriceMicros : firstQuote.bidPriceMicros
  const resolvedLimit = resolveEntryLimit(
    data.symbol,
    data.side,
    data.anchorPriceMicros,
    data.stopPriceMicros,
    data.takeProfitPriceMicros,
    displayedTouch0,
    policy,
    data.entryLimitOverrideMicros,
  )
  if (!resolvedLimit.ok) return { ok: false, reason: resolvedLimit.reason }

  const entryLimit = resolvedLimit.entryLimitPriceMicros
  const sweepFraction = BigInt(policy.displayedSweepFractionBps)
  const reversalCap = BigInt(policy.maxAdverseMidReversalMilliBps)

  let remainingShares = data.targetShares
  let filledShares = 0n
  let notionalMicros = 0n
  let quoteSlicesCount = 0
  let childBarSlicesCount = 0
  let abortedAdverseReversal = false
  let abortReason: ParticipationAbortReason = 'NONE'
  let sameBarStopTriggered = false
  const slices: ParticipationFillSlice[] = []

  if (policy.mode === 'one-shot-ioc') {
    if (isSpreadWithinCap(firstQuote, policy.maximumDisplayedSpreadBps)) {
      const touch = buy ? firstQuote.askPriceMicros : firstQuote.bidPriceMicros
      const oppShares = buy ? firstQuote.askQuantityShares : firstQuote.bidQuantityShares
      const withinLimit = buy ? touch <= entryLimit : touch >= entryLimit
      const validFillPrice = isExecutableFillPriceValid(
        data.side,
        touch,
        data.stopPriceMicros,
        data.takeProfitPriceMicros,
        policy.minimumEffectiveStopDistanceBps,
      )
      const available = (oppShares * sweepFraction) / PARTICIPATION_BPS_SCALE
      if (withinLimit && validFillPrice && available > 0n) {
        const take = minBigInt(remainingShares, available)
        if (take > 0n) {
          remainingShares -= take
          filledShares += take
          notionalMicros += take * touch
          quoteSlicesCount += 1
          slices.push({
            source: 'quote',
            sequenceIndex: 0,
            elapsedMsOrMinute: firstQuote.elapsedMs,
            shares: take.toString(),
            priceMicros: touch.toString(),
          })
        }
      }
    }
  } else {
    let bestFavorableTwiceMid: bigint | null = null
    let lastFilledElapsedMs: number | null = null
    let lastFilledTouchMicros: bigint | null = null
    let lastFilledOppShares: bigint | null = null

    for (let index = 0; index < data.quotes.length; index += 1) {
      if (remainingShares <= 0n) break
      const quote = data.quotes[index]
      if (quote === undefined) continue

      const twiceMid = quote.bidPriceMicros + quote.askPriceMicros
      if (bestFavorableTwiceMid === null) {
        bestFavorableTwiceMid = twiceMid
      } else {
        const adverseMove = buy ? bestFavorableTwiceMid - twiceMid : twiceMid - bestFavorableTwiceMid
        if (adverseMove > 0n && adverseMove * PARTICIPATION_MILLI_BPS_SCALE > reversalCap * bestFavorableTwiceMid) {
          abortedAdverseReversal = true
          abortReason = 'ADVERSE_MID_REVERSAL'
          break
        }
        const favorableMove = buy ? twiceMid - bestFavorableTwiceMid : bestFavorableTwiceMid - twiceMid
        if (favorableMove > 0n) {
          bestFavorableTwiceMid = twiceMid
        }
      }

      if (!isSpreadWithinCap(quote, policy.maximumDisplayedSpreadBps)) continue

      const touch = buy ? quote.askPriceMicros : quote.bidPriceMicros
      const oppShares = buy ? quote.askQuantityShares : quote.bidQuantityShares

      // Strict anti-double-counting: skip duplicate elapsed timestamps or unchanged displayed (touch, size).
      if (
        lastFilledElapsedMs !== null &&
        (quote.elapsedMs === lastFilledElapsedMs ||
          (touch === lastFilledTouchMicros && oppShares === lastFilledOppShares))
      ) {
        continue
      }

      const withinLimit = buy ? touch <= entryLimit : touch >= entryLimit
      const validFillPrice = isExecutableFillPriceValid(
        data.side,
        touch,
        data.stopPriceMicros,
        data.takeProfitPriceMicros,
        policy.minimumEffectiveStopDistanceBps,
      )
      const available = (oppShares * sweepFraction) / PARTICIPATION_BPS_SCALE
      if (withinLimit && validFillPrice && available > 0n) {
        const take = minBigInt(remainingShares, available)
        if (take > 0n) {
          remainingShares -= take
          filledShares += take
          notionalMicros += take * touch
          quoteSlicesCount += 1
          lastFilledElapsedMs = quote.elapsedMs
          lastFilledTouchMicros = touch
          lastFilledOppShares = oppShares
          slices.push({
            source: 'quote',
            sequenceIndex: index,
            elapsedMsOrMinute: quote.elapsedMs,
            shares: take.toString(),
            priceMicros: touch.toString(),
          })
        }
      }
    }

    const childSlicesAllowed =
      !abortedAdverseReversal &&
      remainingShares > 0n &&
      policy.maxChildBarSlices > 0 &&
      (!policy.requireInitialQuoteFillForChildSlice || filledShares > 0n)

    if (childSlicesAllowed) {
      const capBps = BigInt(policy.childBarParticipationCapBps)
      const barsToCheck = Math.min(policy.maxChildBarSlices, data.childBars.length)
      for (let barIndex = 0; barIndex < barsToCheck; barIndex += 1) {
        if (remainingShares <= 0n) break
        const bar = data.childBars[barIndex]
        if (bar === undefined || bar.volumeShares <= 0n) continue

        const childPrice = adversePriceWithSlippage(bar.openPriceMicros, data.side, policy.childBarSlippageBps)
        const withinLimit = buy ? childPrice <= entryLimit : childPrice >= entryLimit
        const validFillPrice = isExecutableFillPriceValid(
          data.side,
          childPrice,
          data.stopPriceMicros,
          data.takeProfitPriceMicros,
          policy.minimumEffectiveStopDistanceBps,
        )
        const barCap = (bar.volumeShares * capBps) / PARTICIPATION_BPS_SCALE

        if (withinLimit && validFillPrice && barCap > 0n) {
          const take = minBigInt(remainingShares, barCap)
          if (take > 0n) {
            remainingShares -= take
            filledShares += take
            notionalMicros += take * childPrice
            childBarSlicesCount += 1
            slices.push({
              source: 'child-bar',
              sequenceIndex: barIndex,
              elapsedMsOrMinute: bar.minuteIndex,
              shares: take.toString(),
              priceMicros: childPrice.toString(),
            })
          }
        }
        const stopHit = buy ? bar.lowPriceMicros <= data.stopPriceMicros : bar.highPriceMicros >= data.stopPriceMicros
        if (filledShares > 0n && stopHit) {
          sameBarStopTriggered = true
          break
        }
      }
    }
  }

  const vwapPriceMicros =
    filledShares === 0n
      ? null
      : (buy ? (notionalMicros + filledShares - 1n) / filledShares : notionalMicros / filledShares).toString()

  const participationRateBps = Number((filledShares * PARTICIPATION_BPS_SCALE) / data.targetShares)

  return {
    ok: true,
    result: finalizeExecutionResult({
      schemaVersion: 'bayn.jev-participation-execution-result.v1',
      policyHash: participationPolicyHash(policy),
      mode: policy.mode,
      symbol: data.symbol,
      side: data.side,
      entryLimitPriceMicros: entryLimit.toString(),
      targetShares: data.targetShares.toString(),
      filledShares: filledShares.toString(),
      remainingShares: remainingShares.toString(),
      vwapPriceMicros,
      participationRateBps,
      quoteSlicesCount,
      childBarSlicesCount,
      abortedAdverseReversal,
      abortReason,
      sameBarStopTriggered,
      slices,
    }),
  }
}

/* -------------------------------------------------------------------------- */
/* Spread-regime entry routing & passive-first escalating exit participation  */
/* (Strictly additive; leaves all existing v1 entry policy hashes unchanged.) */
/* -------------------------------------------------------------------------- */

export const SpreadRegimeEntryModeSchema = Schema.Literals(['ADAPTIVE_MULTI_SLICE', 'PASSIVE_FIRST_MIDPOINT'])
export type SpreadRegimeEntryMode = typeof SpreadRegimeEntryModeSchema.Type

/** Full displayed spread threshold (6 bps = 3 bps half-spread) validated on 35d receipts. */
export const DEFAULT_WIDE_SPREAD_ROUTING_THRESHOLD_BPS = 6

/**
 * Routes tight-spread stocks (< thresholdBps full spread) to immediate adaptive multi-slice
 * participation to avoid adverse selection, and wide-spread stocks (>= thresholdBps) to
 * passive-first midpoint participation to capture the spread savings.
 */
export const selectSpreadRegimeEntryMode = (
  displayedSpreadBps: number,
  thresholdBps: number = DEFAULT_WIDE_SPREAD_ROUTING_THRESHOLD_BPS,
): Result.Result<SpreadRegimeEntryMode, 'INVALID_SPREAD_INPUT'> => {
  if (
    !Number.isSafeInteger(displayedSpreadBps) ||
    displayedSpreadBps < 0 ||
    !Number.isSafeInteger(thresholdBps) ||
    thresholdBps < 0
  ) {
    return Result.fail('INVALID_SPREAD_INPUT')
  }
  return Result.succeed(displayedSpreadBps >= thresholdBps ? 'PASSIVE_FIRST_MIDPOINT' : 'ADAPTIVE_MULTI_SLICE')
}

export const JevExitParticipationModeSchema = Schema.Literals([
  'marketable-one-shot',
  'passive-first-escalating',
  'emergency-multi-slice',
])
export type JevExitParticipationMode = typeof JevExitParticipationModeSchema.Type

export const JevExitParticipationPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-exit-participation-policy.v1'),
  mode: JevExitParticipationModeSchema,
  /** Hard-capped at 2 bars (<= 120s) per sqrt(tau) drift-vs-spread scaling proof on 11y SIP. */
  maxPassiveBars: IntRange(0, 2),
  maxPassiveWindowMs: IntRange(0, 120_000),
  adverseAbortBps: IntRange(0, 100),
  requireStrictTradeThrough: Schema.Boolean,
  barParticipationCapBps: IntRange(1, 2_500),
  marketableSlippageBps: IntRange(0, 50),
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    if (policy.mode !== 'passive-first-escalating' && policy.maxPassiveBars > 0) {
      issues.push({
        path: ['maxPassiveBars'],
        issue: 'only passive-first-escalating mode may rest passive exit bars',
      })
    }
    if (policy.maxPassiveBars === 0 && policy.maxPassiveWindowMs !== 0) {
      issues.push({
        path: ['maxPassiveWindowMs'],
        issue: 'maxPassiveWindowMs must be 0 when maxPassiveBars is 0',
      })
    }
    if (policy.maxPassiveBars > 0 && policy.maxPassiveWindowMs === 0) {
      issues.push({
        path: ['maxPassiveWindowMs'],
        issue: 'maxPassiveWindowMs must be positive when maxPassiveBars > 0',
      })
    }
    return issues
  }),
)
export type JevExitParticipationPolicy = typeof JevExitParticipationPolicySchema.Type

const encodeExitParticipationPolicy = Schema.encodeSync(JevExitParticipationPolicySchema, strictParseOptions)
export const exitParticipationPolicyHash = (policy: JevExitParticipationPolicy): string =>
  Result.getOrThrow(canonicalHashV1Result(encodeExitParticipationPolicy(policy)))

export const marketableOneShotExitPolicy: JevExitParticipationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-exit-participation-policy.v1',
  mode: 'marketable-one-shot',
  maxPassiveBars: 0,
  maxPassiveWindowMs: 0,
  adverseAbortBps: 8,
  requireStrictTradeThrough: true,
  barParticipationCapBps: 1_000,
  marketableSlippageBps: 3,
})

export const passiveFirstEscalatingExitPolicy: JevExitParticipationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-exit-participation-policy.v1',
  mode: 'passive-first-escalating',
  maxPassiveBars: 2,
  maxPassiveWindowMs: 120_000,
  adverseAbortBps: 8,
  requireStrictTradeThrough: true,
  barParticipationCapBps: 1_000,
  marketableSlippageBps: 3,
})

export const emergencyMarketableExitPolicy: JevExitParticipationPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-exit-participation-policy.v1',
  mode: 'emergency-multi-slice',
  maxPassiveBars: 0,
  maxPassiveWindowMs: 0,
  adverseAbortBps: 0,
  requireStrictTradeThrough: true,
  barParticipationCapBps: 1_000,
  marketableSlippageBps: 3,
})

export const ExitParticipationExecutionInputSchema = Schema.Struct({
  symbol: InstrumentSymbolSchema.check(Schema.makeFilter((symbol) => !symbol.includes('/'))),
  positionSide: JevParticipationSideSchema,
  targetShares: PositiveBigIntSchema,
  protectiveStopPriceMicros: Schema.optionalKey(PositiveBigIntSchema),
  bars: Schema.Array(ParticipationChildBarSchema),
})
export type ExitParticipationExecutionInput = typeof ExitParticipationExecutionInputSchema.Type

export const ExitParticipationRejectionReasonSchema = Schema.Literals([
  'INVALID_POLICY',
  'INVALID_INPUT',
  'NO_BARS',
  'INVALID_BAR',
  'NON_MONOTONIC_BAR_CLOCK',
])
export type ExitParticipationRejectionReason = typeof ExitParticipationRejectionReasonSchema.Type

export const ExitParticipationEscalationReasonSchema = Schema.Literals([
  'NONE',
  'TIMEOUT',
  'ADVERSE_REVERSAL',
  'PROTECTIVE_STOP',
  'IMMEDIATE',
])
export type ExitParticipationEscalationReason = typeof ExitParticipationEscalationReasonSchema.Type

export const ExitParticipationFillSourceSchema = Schema.Literals(['passive-bar', 'marketable-bar', 'stop-bar'])
export type ExitParticipationFillSource = typeof ExitParticipationFillSourceSchema.Type

export const ExitParticipationFillSliceSchema = Schema.Struct({
  source: ExitParticipationFillSourceSchema,
  barIndex: NonNegativeIntegerSchema,
  minuteIndex: NonNegativeIntegerSchema,
  shares: PositiveMicrosSchema,
  priceMicros: PositiveMicrosSchema,
})
export type ExitParticipationFillSlice = typeof ExitParticipationFillSliceSchema.Type

const ExitParticipationExecutionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-exit-participation-result.v1'),
  policyHash: Sha256Schema,
  mode: JevExitParticipationModeSchema,
  symbol: InstrumentSymbolSchema,
  positionSide: JevParticipationSideSchema,
  targetShares: PositiveMicrosSchema,
  filledShares: UnsignedMicrosSchema,
  remainingShares: UnsignedMicrosSchema,
  passiveFilledShares: UnsignedMicrosSchema,
  marketableFilledShares: UnsignedMicrosSchema,
  vwapPriceMicros: Schema.NullOr(PositiveMicrosSchema),
  participationRateBps: IntRange(0, 10_000),
  passiveSlicesCount: NonNegativeIntegerSchema,
  marketableSlicesCount: NonNegativeIntegerSchema,
  escalatedReason: ExitParticipationEscalationReasonSchema,
  stopTriggeredDuringExit: Schema.Boolean,
  slices: Schema.Array(ExitParticipationFillSliceSchema),
})

export const ExitParticipationExecutionResultSchema = Schema.Struct({
  ...ExitParticipationExecutionMaterialSchema.fields,
  receiptHash: Sha256Schema,
})
export type ExitParticipationExecutionResult = typeof ExitParticipationExecutionResultSchema.Type

export type ExitParticipationExecutionOutcome =
  | { readonly ok: false; readonly reason: ExitParticipationRejectionReason }
  | { readonly ok: true; readonly result: ExitParticipationExecutionResult }

const decodeExitParticipationPolicy = Schema.decodeUnknownResult(
  Schema.toType(JevExitParticipationPolicySchema),
  strictParseOptions,
)
const decodeExitParticipationInput = Schema.decodeUnknownResult(
  Schema.toType(ExitParticipationExecutionInputSchema),
  strictParseOptions,
)
const decodeExitParticipationWireInput = Schema.decodeUnknownResult(
  ExitParticipationExecutionInputSchema,
  strictParseOptions,
)

const adverseExitPriceWithSlippage = (
  priceMicros: bigint,
  positionSide: JevParticipationSide,
  slippageBps: number,
): bigint => {
  const slip = BigInt(slippageBps)
  if (slip === 0n) return priceMicros
  if (positionSide === 'LONG') {
    // Selling: adverse move is down (floor).
    return (priceMicros * (PARTICIPATION_BPS_SCALE - slip)) / PARTICIPATION_BPS_SCALE
  }
  // Buying to cover: adverse move is up (ceil).
  return (priceMicros * (PARTICIPATION_BPS_SCALE + slip) + PARTICIPATION_BPS_SCALE - 1n) / PARTICIPATION_BPS_SCALE
}

const finalizeExitExecutionResult = (
  material: typeof ExitParticipationExecutionMaterialSchema.Type,
): ExitParticipationExecutionResult => ({
  ...material,
  receiptHash: Result.getOrThrow(canonicalHashV1Result(material)),
})

/**
 * Pure, deterministic, exact-BigInt simulator for Jev exit participation execution.
 * - Enforces strictly increasing bar clocks and valid OHLC bars.
 * - In `passive-first-escalating` mode, checks protective stop precedence BEFORE passive fills,
 *   enforces strict trade-through (`high >= lim + tick` for LONG exit, `low <= lim - tick` for
 *   SHORT exit), aborts immediately to marketable completion on adverse move > `adverseAbortBps`,
 *   and respects `barParticipationCapBps` of bar volume.
 * - Rounds VWAP adversely (floor for LONG SELL, ceiling for SHORT BUY-to-cover).
 */
export const simulateExitParticipationExecution = (
  input: unknown,
  policyInput: unknown = passiveFirstEscalatingExitPolicy,
): ExitParticipationExecutionOutcome => {
  const decodedPolicy = decodeExitParticipationPolicy(policyInput)
  if (Result.isFailure(decodedPolicy)) return { ok: false, reason: 'INVALID_POLICY' }
  const decodedInput = decodeExitParticipationInput(input)
  const resolvedInput = Result.isSuccess(decodedInput) ? decodedInput : decodeExitParticipationWireInput(input)
  if (Result.isFailure(resolvedInput)) return { ok: false, reason: 'INVALID_INPUT' }

  const policy = decodedPolicy.success
  const data = resolvedInput.success
  const firstBar = data.bars[0]
  if (firstBar === undefined) return { ok: false, reason: 'NO_BARS' }

  for (let index = 0; index < data.bars.length; index += 1) {
    const bar = data.bars[index]
    if (bar === undefined || !isValidChildBar(bar)) {
      return { ok: false, reason: 'INVALID_BAR' }
    }
    if (index > 0) {
      const previous = data.bars[index - 1]
      if (previous !== undefined && bar.minuteIndex <= previous.minuteIndex) {
        return { ok: false, reason: 'NON_MONOTONIC_BAR_CLOCK' }
      }
    }
  }

  const isLong = data.positionSide === 'LONG'
  const capBps = BigInt(policy.barParticipationCapBps)
  const abortBps = BigInt(policy.adverseAbortBps)
  const stopPrice = data.protectiveStopPriceMicros

  let remainingShares = data.targetShares
  let filledShares = 0n
  let passiveFilledShares = 0n
  let marketableFilledShares = 0n
  let notionalMicros = 0n
  let passiveSlicesCount = 0
  let marketableSlicesCount = 0
  let escalatedReason: ExitParticipationEscalationReason = 'NONE'
  let stopTriggeredDuringExit = false
  const slices: ExitParticipationFillSlice[] = []

  const fillStop = (barIndex: number, bar: ParticipationChildBar) => {
    if (stopPrice === undefined || remainingShares <= 0n) return
    const rawStopPx = isLong ? minBigInt(bar.openPriceMicros, stopPrice) : maxBigInt(bar.openPriceMicros, stopPrice)
    const slippedStopPx = adverseExitPriceWithSlippage(rawStopPx, data.positionSide, policy.marketableSlippageBps)
    const take = remainingShares
    remainingShares -= take
    filledShares += take
    marketableFilledShares += take
    notionalMicros += take * slippedStopPx
    marketableSlicesCount += 1
    stopTriggeredDuringExit = true
    escalatedReason = 'PROTECTIVE_STOP'
    slices.push({
      source: 'stop-bar',
      barIndex,
      minuteIndex: bar.minuteIndex,
      shares: take.toString(),
      priceMicros: slippedStopPx.toString(),
    })
  }

  let stage2StartIndex = 0

  if (policy.mode === 'passive-first-escalating') {
    const anchorOpenMicros = firstBar.openPriceMicros
    const passiveLimitCount = Math.min(policy.maxPassiveBars, data.bars.length)
    let brokeForAbort = false

    for (let index = 0; index < passiveLimitCount; index += 1) {
      if (remainingShares <= 0n) break
      const bar = data.bars[index]
      if (bar === undefined) continue

      const elapsedWindowEndMs = (bar.minuteIndex - firstBar.minuteIndex + 1) * 60_000
      if (elapsedWindowEndMs > policy.maxPassiveWindowMs) {
        escalatedReason = 'TIMEOUT'
        stage2StartIndex = index
        brokeForAbort = true
        break
      }

      const openGappedThroughStop =
        stopPrice !== undefined && (isLong ? bar.openPriceMicros <= stopPrice : bar.openPriceMicros >= stopPrice)
      if (openGappedThroughStop) {
        fillStop(index, bar)
        stage2StartIndex = data.bars.length
        brokeForAbort = true
        break
      }

      if (index > 0) {
        const adverseMove = isLong ? anchorOpenMicros - bar.openPriceMicros : bar.openPriceMicros - anchorOpenMicros
        if (adverseMove > 0n && adverseMove * PARTICIPATION_BPS_SCALE > abortBps * anchorOpenMicros) {
          escalatedReason = 'ADVERSE_REVERSAL'
          stage2StartIndex = index
          brokeForAbort = true
          break
        }
      }

      const intrabarStopHit =
        stopPrice !== undefined && (isLong ? bar.lowPriceMicros <= stopPrice : bar.highPriceMicros >= stopPrice)
      if (intrabarStopHit) {
        fillStop(index, bar)
        stage2StartIndex = data.bars.length
        brokeForAbort = true
        break
      }

      const passiveLimit = quantizeInstrumentPriceMicros(data.symbol, bar.openPriceMicros, isLong ? 'UP' : 'DOWN')
      const tick = alpacaLimitPriceIncrementMicros(passiveLimit)
      const tradedThrough = policy.requireStrictTradeThrough
        ? isLong
          ? bar.highPriceMicros >= passiveLimit + tick
          : bar.lowPriceMicros <= passiveLimit - tick
        : isLong
          ? bar.highPriceMicros >= passiveLimit
          : bar.lowPriceMicros <= passiveLimit

      if (tradedThrough && bar.volumeShares > 0n) {
        const barCap = (bar.volumeShares * capBps) / PARTICIPATION_BPS_SCALE
        if (barCap > 0n) {
          const take = minBigInt(remainingShares, barCap)
          remainingShares -= take
          filledShares += take
          passiveFilledShares += take
          notionalMicros += take * passiveLimit
          passiveSlicesCount += 1
          slices.push({
            source: 'passive-bar',
            barIndex: index,
            minuteIndex: bar.minuteIndex,
            shares: take.toString(),
            priceMicros: passiveLimit.toString(),
          })
        }
      }
      stage2StartIndex = index + 1
    }

    if (!brokeForAbort && remainingShares > 0n) {
      escalatedReason = 'TIMEOUT'
    }
  } else {
    escalatedReason = 'IMMEDIATE'
  }

  if (!stopTriggeredDuringExit && remainingShares > 0n && stage2StartIndex < data.bars.length) {
    const endIndex = policy.mode === 'marketable-one-shot' ? stage2StartIndex + 1 : data.bars.length
    for (let index = stage2StartIndex; index < Math.min(endIndex, data.bars.length); index += 1) {
      if (remainingShares <= 0n) break
      const bar = data.bars[index]
      if (bar === undefined) continue

      const openGappedThroughStop =
        stopPrice !== undefined && (isLong ? bar.openPriceMicros <= stopPrice : bar.openPriceMicros >= stopPrice)
      if (openGappedThroughStop) {
        fillStop(index, bar)
        break
      }

      if (bar.volumeShares > 0n) {
        const barCap = (bar.volumeShares * capBps) / PARTICIPATION_BPS_SCALE
        if (barCap > 0n) {
          const take = minBigInt(remainingShares, barCap)
          const fillPrice = adverseExitPriceWithSlippage(
            bar.openPriceMicros,
            data.positionSide,
            policy.marketableSlippageBps,
          )
          remainingShares -= take
          filledShares += take
          marketableFilledShares += take
          notionalMicros += take * fillPrice
          marketableSlicesCount += 1
          slices.push({
            source: 'marketable-bar',
            barIndex: index,
            minuteIndex: bar.minuteIndex,
            shares: take.toString(),
            priceMicros: fillPrice.toString(),
          })
        }
      }

      if (remainingShares > 0n) {
        const intrabarStopHit =
          stopPrice !== undefined && (isLong ? bar.lowPriceMicros <= stopPrice : bar.highPriceMicros >= stopPrice)
        if (intrabarStopHit) {
          fillStop(index, bar)
          break
        }
      }
    }
  }

  // Adverse VWAP rounding: floor for LONG SELL, ceiling for SHORT BUY-to-cover.
  const vwapPriceMicros =
    filledShares === 0n
      ? null
      : (isLong ? notionalMicros / filledShares : (notionalMicros + filledShares - 1n) / filledShares).toString()

  const participationRateBps = Number((filledShares * PARTICIPATION_BPS_SCALE) / data.targetShares)

  return {
    ok: true,
    result: finalizeExitExecutionResult({
      schemaVersion: 'bayn.jev-exit-participation-result.v1',
      policyHash: exitParticipationPolicyHash(policy),
      mode: policy.mode,
      symbol: data.symbol,
      positionSide: data.positionSide,
      targetShares: data.targetShares.toString(),
      filledShares: filledShares.toString(),
      remainingShares: remainingShares.toString(),
      passiveFilledShares: passiveFilledShares.toString(),
      marketableFilledShares: marketableFilledShares.toString(),
      vwapPriceMicros,
      participationRateBps,
      passiveSlicesCount,
      marketableSlicesCount,
      escalatedReason,
      stopTriggeredDuringExit,
      slices,
    }),
  }
}
