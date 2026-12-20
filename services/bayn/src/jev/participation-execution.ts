import { Result, Schema, SchemaTransformation } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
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
