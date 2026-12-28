import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import type { DynamicExitPolicy } from '../execution/dynamic-exit-policy'
import { floorDivSigned } from '../fixed-point'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { quantityScale } from '../quantity'
import { NonNegativeIntegerSchema, PositiveIntegerSchema, strictParseOptions } from '../schemas'
import { JevContractError } from './contract'

const BPS_SCALE = 10_000n
const MINUTE_MS = 60_000
const MIN_TARGET_EXTENSION_BPS = 10_000
const MAX_TARGET_EXTENSION_BPS = 30_000
const MAX_SLIPPAGE_BPS = 10_000

export const JevExitEconomicsSideSchema = Schema.Literals(['LONG', 'SHORT'])
export type JevExitEconomicsSide = typeof JevExitEconomicsSideSchema.Type

export const JevExitEconomicsRatchetSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('DISABLED'),
  }),
  Schema.Struct({
    kind: Schema.Literal('FIXED_BPS'),
    triggerBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
    bufferBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  }).check(
    Schema.makeFilter(
      (ratchet) => ratchet.bufferBps <= ratchet.triggerBps || 'breakeven buffer must not exceed trigger',
    ),
  ),
  Schema.Struct({
    kind: Schema.Literal('CLOSE_TRAIL_BPS'),
    triggerBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
    trailBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  }).check(
    Schema.makeFilter(
      (ratchet) => ratchet.trailBps <= ratchet.triggerBps || 'trailing distance must not exceed activation trigger',
    ),
  ),
])
export type JevExitEconomicsRatchet = typeof JevExitEconomicsRatchetSchema.Type

export const JevExitEconomicsPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-exit-economics-policy.v1'),
  targetExtensionMultiplierBps: Schema.NullOr(
    PositiveIntegerSchema.check(
      Schema.isGreaterThanOrEqualTo(MIN_TARGET_EXTENSION_BPS),
      Schema.isLessThanOrEqualTo(MAX_TARGET_EXTENSION_BPS),
    ),
  ),
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  flattenBeforeCloseMinutes: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  ratchet: JevExitEconomicsRatchetSchema,
})
export type JevExitEconomicsPolicy = typeof JevExitEconomicsPolicySchema.Type

export const decodeJevExitEconomicsPolicy = Schema.decodeUnknownSync(JevExitEconomicsPolicySchema, strictParseOptions)

export const describeJevExitEconomicsPolicy = (id: string, policy: JevExitEconomicsPolicy) => {
  const decoded = decodeJevExitEconomicsPolicy(policy)
  return Object.freeze({
    id,
    policy: decoded,
    policyHash: Result.getOrThrow(canonicalHashV1Result(decoded)),
  })
}

const fail = (message: string) => Result.fail(new JevContractError({ message }))

const signOf = (side: JevExitEconomicsSide) => (side === 'LONG' ? 1n : -1n)

/**
 * Computes the proxy-anchored resting take-profit limit price on the instrument tick grid,
 * matching `exitPlanForProtocol` in `src/jev/decision.ts`.
 */
export const computeExtendedTargetPriceMicros = (input: {
  readonly symbol: string
  readonly side: JevExitEconomicsSide
  readonly referencePriceMicros: bigint
  readonly originalTargetPriceMicros: bigint
  readonly multiplierBps: number
}): Result.Result<bigint, JevContractError> => {
  const { symbol, side, referencePriceMicros, originalTargetPriceMicros, multiplierBps } = input
  if (instrumentMarket(symbol) !== MarketKind.Equity) {
    return fail(`Extended target computation only supports US equities (got ${symbol})`)
  }
  if (
    !Number.isSafeInteger(multiplierBps) ||
    multiplierBps < MIN_TARGET_EXTENSION_BPS ||
    multiplierBps > MAX_TARGET_EXTENSION_BPS
  ) {
    return fail(
      `Target extension multiplierBps must be a safe integer in [${MIN_TARGET_EXTENSION_BPS}, ${MAX_TARGET_EXTENSION_BPS}]`,
    )
  }
  if (referencePriceMicros <= 0n || originalTargetPriceMicros <= 0n) {
    return fail('Target extension prices must be strictly positive micros')
  }
  const direction = signOf(side)
  if (direction * (originalTargetPriceMicros - referencePriceMicros) <= 0n) {
    return fail('Original target must lie strictly on the profitable side of referencePriceMicros')
  }
  const multiplier = BigInt(multiplierBps)
  if (multiplier === BPS_SCALE) {
    return Result.succeed(originalTargetPriceMicros)
  }
  if (side === 'SHORT') {
    const rawExtended =
      referencePriceMicros - ((referencePriceMicros - originalTargetPriceMicros) * multiplier) / BPS_SCALE
    if (rawExtended <= 0n) {
      return fail('Extended short target price must remain strictly positive')
    }
    const quantized = quantizeInstrumentPriceMicros(symbol, rawExtended, 'UP')
    return Result.succeed(
      quantized > 0n && quantized < originalTargetPriceMicros ? quantized : originalTargetPriceMicros,
    )
  }
  const rawExtended =
    referencePriceMicros + ((originalTargetPriceMicros - referencePriceMicros) * multiplier) / BPS_SCALE
  const quantized = quantizeInstrumentPriceMicros(symbol, rawExtended, 'DOWN')
  return Result.succeed(quantized > originalTargetPriceMicros ? quantized : originalTargetPriceMicros)
}

/**
 * Resolves the effective intraday exit deadline as the earlier of `entryFillMs + maximumHoldingMinutes`
 * and `sessionCloseMs - flattenBeforeCloseMinutes`, failing closed on invalid or non-advancing clocks.
 */
export const resolveEffectiveExitDeadlineMs = (input: {
  readonly entryFillMs: number
  readonly sessionCloseMs: number
  readonly policy: Pick<JevExitEconomicsPolicy, 'maximumHoldingMinutes' | 'flattenBeforeCloseMinutes'>
}): Result.Result<
  { readonly effectiveDeadlineMs: number; readonly bindingReason: 'MAXIMUM_HOLD' | 'SESSION_FLATTEN' },
  JevContractError
> => {
  const { entryFillMs, sessionCloseMs, policy } = input
  if (!Number.isSafeInteger(entryFillMs) || !Number.isSafeInteger(sessionCloseMs)) {
    return fail('Exit deadline timestamps must be finite safe integers')
  }
  if (
    !Number.isSafeInteger(policy.maximumHoldingMinutes) ||
    policy.maximumHoldingMinutes < 1 ||
    policy.maximumHoldingMinutes > 390 ||
    !Number.isSafeInteger(policy.flattenBeforeCloseMinutes) ||
    policy.flattenBeforeCloseMinutes < 0 ||
    policy.flattenBeforeCloseMinutes > 60
  ) {
    return fail('Invalid holding or session-flatten minutes in exit deadline policy')
  }
  if (sessionCloseMs <= entryFillMs) {
    return fail('sessionCloseMs must be strictly after entryFillMs')
  }
  const holdDeadlineMs = entryFillMs + policy.maximumHoldingMinutes * MINUTE_MS
  const flattenDeadlineMs = sessionCloseMs - policy.flattenBeforeCloseMinutes * MINUTE_MS
  const effectiveDeadlineMs = Math.min(holdDeadlineMs, flattenDeadlineMs)
  if (effectiveDeadlineMs <= entryFillMs) {
    return fail('Effective exit deadline must be strictly after entryFillMs')
  }
  return Result.succeed({
    effectiveDeadlineMs,
    bindingReason: flattenDeadlineMs <= holdDeadlineMs ? 'SESSION_FLATTEN' : 'MAXIMUM_HOLD',
  })
}

export const toDynamicExitPolicy = (
  policy: JevExitEconomicsPolicy,
  maximumEvidenceAgeMs = 10_000,
): DynamicExitPolicy => {
  const decoded = decodeJevExitEconomicsPolicy(policy)
  return {
    maximumHoldingMinutes: decoded.maximumHoldingMinutes,
    maximumEvidenceAgeMs,
    ratchet:
      decoded.ratchet.kind === 'DISABLED'
        ? { kind: 'DISABLED' }
        : decoded.ratchet.kind === 'CLOSE_TRAIL_BPS'
          ? {
              kind: 'CLOSE_TRAIL_BPS',
              triggerBps: decoded.ratchet.triggerBps,
              trailBps: decoded.ratchet.trailBps,
            }
          : { kind: 'FIXED_BPS', triggerBps: decoded.ratchet.triggerBps },
    stall: null,
  }
}

export interface CausalBracketBar {
  readonly minute: number
  readonly openMicros: bigint
  readonly highMicros: bigint
  readonly lowMicros: bigint
  readonly closeMicros: bigint
  readonly volume: bigint
}

export interface CausalBracketSimulationInput {
  readonly symbol: string
  readonly side: JevExitEconomicsSide
  readonly referencePriceMicros: bigint
  readonly entryPriceMicros: bigint
  readonly initialStopPriceMicros: bigint
  readonly originalTargetPriceMicros: bigint
  readonly quantityAtoms: bigint
  readonly entryBarMinute: number
  readonly sessionCloseMinute: number
  readonly slippageBps: number
  readonly regulatoryFeesMicros: bigint
  readonly bars: readonly CausalBracketBar[]
}

export type CausalBracketExitReason =
  | 'STOP'
  | 'STOP_GAP'
  | 'BE_STOP'
  | 'BE_STOP_GAP'
  | 'TRAIL_STOP'
  | 'TRAIL_STOP_GAP'
  | 'TARGET'
  | 'TARGET_GAP'
  | 'MAXIMUM_HOLD'
  | 'SESSION_FLATTEN'

export interface CausalBracketSimulationResult {
  readonly exitMinute: number
  readonly rawExitPriceMicros: bigint
  readonly slippedExitPriceMicros: bigint
  readonly extendedTargetPriceMicros: bigint | null
  readonly finalStopPriceMicros: bigint
  /** Favorable per-share excursions through completed bars only, excluding a stop or target bar. */
  readonly completedBarMfeMicros: bigint
  readonly closeMfeMicros: bigint
  readonly reason: CausalBracketExitReason
  readonly ratcheted: boolean
  readonly grossPnlMicros: bigint
  readonly netPnlMicros: bigint
}

/**
 * Exact BigInt 1-minute causal bracket exit simulator.
 * - Never looks ahead into future bars.
 * - Resolves open-of-bar chronology before intrabar hits.
 * - Resolves ambiguous intrabar collisions conservatively (stop before target).
 * - Fills gapped stops at the adverse bar open and resting targets at the sealed target price.
 * - Applies causal breakeven ratchets strictly from bar `t + 1` onward, never loosens stops,
 *   and refuses to arm a ratchet whose stop already sits at/through the completed bar close.
 */
export const simulateCausalBracketExit = (
  input: CausalBracketSimulationInput,
  rawPolicy: JevExitEconomicsPolicy,
): Result.Result<CausalBracketSimulationResult, JevContractError> =>
  Result.gen(function* () {
    const policy = yield* Result.try({
      try: () => decodeJevExitEconomicsPolicy(rawPolicy),
      catch: (cause) => new JevContractError({ message: 'Invalid Jev exit economics policy', cause }),
    })
    const {
      symbol,
      side,
      referencePriceMicros,
      entryPriceMicros,
      initialStopPriceMicros,
      originalTargetPriceMicros,
      quantityAtoms,
      entryBarMinute,
      sessionCloseMinute,
      slippageBps,
      regulatoryFeesMicros,
      bars,
    } = input
    if (instrumentMarket(symbol) !== MarketKind.Equity) {
      return yield* fail(`Bracket exit simulation only supports US equities (got ${symbol})`)
    }
    if (
      referencePriceMicros <= 0n ||
      entryPriceMicros <= 0n ||
      initialStopPriceMicros <= 0n ||
      originalTargetPriceMicros <= 0n ||
      quantityAtoms <= 0n ||
      regulatoryFeesMicros < 0n
    ) {
      return yield* fail('Bracket exit prices and quantity must be positive, and fees must be non-negative')
    }
    if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps >= MAX_SLIPPAGE_BPS) {
      return yield* fail('slippageBps must be a safe integer in [0, 9999]')
    }
    if (
      !Number.isSafeInteger(entryBarMinute) ||
      !Number.isSafeInteger(sessionCloseMinute) ||
      sessionCloseMinute <= entryBarMinute
    ) {
      return yield* fail('sessionCloseMinute must be a safe integer strictly after entryBarMinute')
    }
    const direction = signOf(side)
    if (
      direction * (entryPriceMicros - initialStopPriceMicros) <= 0n ||
      direction * (originalTargetPriceMicros - entryPriceMicros) <= 0n
    ) {
      return yield* fail('Initial stop and original target must straddle entryPriceMicros in the trade direction')
    }
    const flattenMinute = sessionCloseMinute - policy.flattenBeforeCloseMinutes
    if (flattenMinute <= entryBarMinute) {
      return yield* fail('Session flatten minute must be strictly after entryBarMinute')
    }

    const activeBars: CausalBracketBar[] = []
    for (let index = 0; index < bars.length; index += 1) {
      const bar = bars[index]
      if (bar === undefined) continue
      if (bar.minute < entryBarMinute || bar.minute > flattenMinute) {
        return yield* fail(`Bar minute ${bar.minute} lies outside [${entryBarMinute}, ${flattenMinute}]`)
      }
      if (bar.minute !== entryBarMinute + index) {
        return yield* fail('Bars must provide consecutive 1-minute coverage starting at entryBarMinute')
      }
      if (
        bar.openMicros <= 0n ||
        bar.highMicros <= 0n ||
        bar.lowMicros <= 0n ||
        bar.closeMicros <= 0n ||
        bar.volume <= 0n ||
        bar.lowMicros > bar.openMicros ||
        bar.lowMicros > bar.closeMicros ||
        bar.highMicros < bar.openMicros ||
        bar.highMicros < bar.closeMicros
      ) {
        return yield* fail(`Invalid OHLC or non-positive volume at minute ${bar.minute}`)
      }
      activeBars.push(bar)
    }
    if (activeBars.length === 0 || activeBars[0]?.minute !== entryBarMinute) {
      return yield* fail('Bars must begin with the nonzero-volume entryBarMinute bar')
    }

    let extendedTargetPriceMicros: bigint | null = null
    if (policy.targetExtensionMultiplierBps !== null) {
      const candidateExtended = yield* computeExtendedTargetPriceMicros({
        symbol,
        side,
        referencePriceMicros,
        originalTargetPriceMicros,
        multiplierBps: policy.targetExtensionMultiplierBps,
      })
      extendedTargetPriceMicros =
        direction * (candidateExtended - entryPriceMicros) > 0n ? candidateExtended : originalTargetPriceMicros
    }

    const holdDeadlineMinute = entryBarMinute + policy.maximumHoldingMinutes
    const deadlineMinute = Math.min(holdDeadlineMinute, flattenMinute)
    const timeExitReason: 'MAXIMUM_HOLD' | 'SESSION_FLATTEN' =
      flattenMinute <= holdDeadlineMinute ? 'SESSION_FLATTEN' : 'MAXIMUM_HOLD'

    let activeStopMicros = initialStopPriceMicros
    let peakFavorableMicros = entryPriceMicros
    let peakCloseMicros = entryPriceMicros
    let ratcheted = false
    const ratchetedReason: CausalBracketExitReason =
      policy.ratchet.kind === 'CLOSE_TRAIL_BPS' ? 'TRAIL_STOP' : 'BE_STOP'
    const ratchetedGapReason: CausalBracketExitReason =
      policy.ratchet.kind === 'CLOSE_TRAIL_BPS' ? 'TRAIL_STOP_GAP' : 'BE_STOP_GAP'

    const finalize = (
      exitMinute: number,
      rawExitPriceMicros: bigint,
      reason: CausalBracketExitReason,
    ): Result.Result<CausalBracketSimulationResult, JevContractError> => {
      const haircut = (rawExitPriceMicros * BigInt(slippageBps) + BPS_SCALE - 1n) / BPS_SCALE
      const slippedExitPriceMicros = rawExitPriceMicros - direction * haircut
      if (slippedExitPriceMicros <= 0n) {
        return fail('Slipped exit price became non-positive')
      }
      const grossPnlMicros = floorDivSigned(
        direction * (slippedExitPriceMicros - entryPriceMicros) * quantityAtoms,
        quantityScale,
      )
      return Result.succeed({
        exitMinute,
        rawExitPriceMicros,
        slippedExitPriceMicros,
        extendedTargetPriceMicros,
        finalStopPriceMicros: activeStopMicros,
        completedBarMfeMicros: direction * (peakFavorableMicros - entryPriceMicros),
        closeMfeMicros: direction * (peakCloseMicros - entryPriceMicros),
        reason,
        ratcheted,
        grossPnlMicros,
        netPnlMicros: grossPnlMicros - regulatoryFeesMicros,
      })
    }

    for (let index = 0; index < activeBars.length; index += 1) {
      const bar = activeBars[index]
      if (bar === undefined) break
      const adverse = side === 'LONG' ? bar.lowMicros : bar.highMicros
      const favorable = side === 'LONG' ? bar.highMicros : bar.lowMicros

      // 1. The first full bar after a fill can already open through the initial stop.
      if (direction * (bar.openMicros - activeStopMicros) <= 0n) {
        return yield* finalize(bar.minute, bar.openMicros, ratcheted ? ratchetedGapReason : 'STOP_GAP')
      }
      if (bar.minute > entryBarMinute) {
        if (extendedTargetPriceMicros !== null && direction * (bar.openMicros - extendedTargetPriceMicros) >= 0n) {
          return yield* finalize(bar.minute, extendedTargetPriceMicros, 'TARGET_GAP')
        }
        if (bar.minute >= deadlineMinute) {
          return yield* finalize(bar.minute, bar.openMicros, timeExitReason)
        }
      }

      // 2. Intrabar collision: protective stop takes priority over target
      if (direction * (adverse - activeStopMicros) <= 0n) {
        return yield* finalize(bar.minute, activeStopMicros, ratcheted ? ratchetedReason : 'STOP')
      }
      if (extendedTargetPriceMicros !== null && direction * (favorable - extendedTargetPriceMicros) >= 0n) {
        return yield* finalize(bar.minute, extendedTargetPriceMicros, 'TARGET')
      }

      // 3. Only a position that survived the bar can claim its extremes, including the flatten close.
      if (direction * (favorable - peakFavorableMicros) > 0n) {
        peakFavorableMicros = favorable
      }
      if (direction * (bar.closeMicros - peakCloseMicros) > 0n) {
        peakCloseMicros = bar.closeMicros
      }
      if (bar.minute + 1 >= deadlineMinute) {
        return yield* finalize(bar.minute, bar.closeMicros, timeExitReason)
      }
      if (index === activeBars.length - 1) {
        return yield* fail('Incomplete consecutive minute coverage before exit or holding deadline')
      }

      // 4. Causal end-of-bar ratchet update (applies strictly from the next bar onward)
      if (policy.ratchet.kind === 'FIXED_BPS') {
        const mfe = direction * (peakFavorableMicros - entryPriceMicros)
        if (mfe * BPS_SCALE >= entryPriceMicros * BigInt(policy.ratchet.triggerBps)) {
          const offset = (entryPriceMicros * BigInt(policy.ratchet.bufferBps) + BPS_SCALE - 1n) / BPS_SCALE
          const rawCandidate = entryPriceMicros + direction * offset
          // Match evaluateDynamicExitPolicy: round LONG up and SHORT down to fully fund the cost buffer.
          const quantizedCandidate = quantizeInstrumentPriceMicros(
            symbol,
            rawCandidate,
            side === 'LONG' ? 'UP' : 'DOWN',
          )
          if (
            quantizedCandidate > 0n &&
            direction * (quantizedCandidate - activeStopMicros) > 0n &&
            direction * (bar.closeMicros - quantizedCandidate) > 0n &&
            (extendedTargetPriceMicros === null || direction * (extendedTargetPriceMicros - quantizedCandidate) > 0n)
          ) {
            activeStopMicros = quantizedCandidate
            ratcheted = true
          }
        }
      } else if (policy.ratchet.kind === 'CLOSE_TRAIL_BPS') {
        const mfeClose = direction * (peakCloseMicros - entryPriceMicros)
        if (mfeClose * BPS_SCALE >= entryPriceMicros * BigInt(policy.ratchet.triggerBps)) {
          const trailOffset = (peakCloseMicros * BigInt(policy.ratchet.trailBps) + BPS_SCALE - 1n) / BPS_SCALE
          const rawCandidate = peakCloseMicros - direction * trailOffset
          // Quantize conservatively (LONG DOWN, SHORT UP) so trail distance is never tighter than trailBps.
          const quantizedCandidate =
            rawCandidate > 0n
              ? quantizeInstrumentPriceMicros(symbol, rawCandidate, side === 'LONG' ? 'DOWN' : 'UP')
              : 0n
          if (
            quantizedCandidate > 0n &&
            direction * (quantizedCandidate - activeStopMicros) > 0n &&
            direction * (bar.closeMicros - quantizedCandidate) > 0n &&
            (extendedTargetPriceMicros === null || direction * (extendedTargetPriceMicros - quantizedCandidate) > 0n)
          ) {
            activeStopMicros = quantizedCandidate
            ratcheted = true
          }
        }
      }
    }

    return yield* fail('Unable to resolve exit on supplied bar tape')
  })

const schemaVersion = 'bayn.jev-exit-economics-policy.v1' as const

export const jevExitEconomicsControls = Object.freeze({
  original45m: describeJevExitEconomicsPolicy('original-45m-no-ratchet', {
    schemaVersion,
    targetExtensionMultiplierBps: 10_000,
    maximumHoldingMinutes: 45,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'DISABLED' },
  }),
  original45mBe30: describeJevExitEconomicsPolicy('original-45m-be30', {
    schemaVersion,
    targetExtensionMultiplierBps: 10_000,
    maximumHoldingMinutes: 45,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'FIXED_BPS', triggerBps: 30, bufferBps: 5 },
  }),
  v52Extended45mBe20: describeJevExitEconomicsPolicy('v52-extended-1.5x-45m-be20', {
    schemaVersion,
    targetExtensionMultiplierBps: 15_000,
    maximumHoldingMinutes: 45,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'FIXED_BPS', triggerBps: 20, bufferBps: 5 },
  }),
})

export const jevExitEconomicsCandidates = Object.freeze({
  unchoked15x45m: describeJevExitEconomicsPolicy('unchoked-1.5x-45m', {
    schemaVersion,
    targetExtensionMultiplierBps: 15_000,
    maximumHoldingMinutes: 45,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'DISABLED' },
  }),
  unchoked15xSessionHold: describeJevExitEconomicsPolicy('unchoked-1.5x-session-hold', {
    schemaVersion,
    targetExtensionMultiplierBps: 15_000,
    maximumHoldingMinutes: 385,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'DISABLED' },
  }),
  v53CloseTrail50SessionHold: describeJevExitEconomicsPolicy('v53-close-trail-50bp-session-hold', {
    schemaVersion,
    targetExtensionMultiplierBps: null,
    maximumHoldingMinutes: 385,
    flattenBeforeCloseMinutes: 5,
    ratchet: { kind: 'CLOSE_TRAIL_BPS', triggerBps: 50, trailBps: 50 },
  }),
})

export const XENON_DIRECTIONAL_WINNER_HOLD_TAGS = Object.freeze([
  'F1_DIR_SEMI',
  'F1_DIR_ETF',
  'P2_MID_SEMI',
  'P2_MID_ETF',
] as const)
export const XenonDirectionalWinnerHoldTagSchema = Schema.Literals(XENON_DIRECTIONAL_WINNER_HOLD_TAGS)
export type XenonDirectionalWinnerHoldTag = typeof XenonDirectionalWinnerHoldTagSchema.Type

export const isXenonDirectionalWinnerHoldTag = (tag: string): tag is XenonDirectionalWinnerHoldTag =>
  (XENON_DIRECTIONAL_WINNER_HOLD_TAGS as readonly string[]).includes(tag)

export const XenonDirectionalWinnerHoldPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-directional-winner-hold-policy.v1'),
  mode: Schema.Literal('EXTEND_PROFITABLE_DIRECTIONAL_TO_FLATTEN'),
  eligibleTags: Schema.Array(XenonDirectionalWinnerHoldTagSchema).check(Schema.isMinLength(1)),
  minimumFavorableBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  flattenBeforeCloseMinutes: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(60)),
  preserveProtectiveStop: Schema.Literal(true),
})
export type XenonDirectionalWinnerHoldPolicy = typeof XenonDirectionalWinnerHoldPolicySchema.Type

export const decodeXenonDirectionalWinnerHoldPolicy = Schema.decodeUnknownSync(
  XenonDirectionalWinnerHoldPolicySchema,
  strictParseOptions,
)

export const xenonDirectionalWinnerHoldPolicy: XenonDirectionalWinnerHoldPolicy = Object.freeze(
  decodeXenonDirectionalWinnerHoldPolicy({
    schemaVersion: 'bayn.xenon-directional-winner-hold-policy.v1',
    mode: 'EXTEND_PROFITABLE_DIRECTIONAL_TO_FLATTEN',
    eligibleTags: [...XENON_DIRECTIONAL_WINNER_HOLD_TAGS],
    minimumFavorableBps: 0,
    flattenBeforeCloseMinutes: 5,
    preserveProtectiveStop: true,
  }),
)

export const xenonDirectionalWinnerHoldPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(xenonDirectionalWinnerHoldPolicy),
)

export interface XenonWinnerHoldExtensionInput {
  readonly tag: string
  readonly side: JevExitEconomicsSide
  readonly entryPriceMicros: bigint
  readonly completedBarCloseMicros: bigint
  readonly currentMinute: number
  readonly flattenMinute: number
  readonly alreadyExtended: boolean
}

export type XenonWinnerHoldExtensionReason =
  | 'EXTEND_TO_FLATTEN'
  | 'ALREADY_EXTENDED'
  | 'AT_OR_PAST_FLATTEN'
  | 'INVALID_PRICE'
  | 'INELIGIBLE_TAG'
  | 'NOT_PROFITABLE'

export interface XenonWinnerHoldExtensionDecision {
  readonly extendToFlatten: boolean
  readonly reason: XenonWinnerHoldExtensionReason
}

/**
 * Pure exact-BigInt, strictly causal, fail-closed decision for extending a profitable
 * directional Xenon position from its nominal time exit (MAX_HOLD / P2_EXIT) to flattenMinute
 * while leaving the original protective stop untouched and active.
 */
export const evaluateXenonWinnerHoldExtension = (
  input: XenonWinnerHoldExtensionInput,
  policy: XenonDirectionalWinnerHoldPolicy = xenonDirectionalWinnerHoldPolicy,
): XenonWinnerHoldExtensionDecision => {
  if (input.alreadyExtended) {
    return { extendToFlatten: false, reason: 'ALREADY_EXTENDED' }
  }
  if (
    !Number.isSafeInteger(input.currentMinute) ||
    !Number.isSafeInteger(input.flattenMinute) ||
    input.currentMinute < 0 ||
    input.currentMinute >= input.flattenMinute
  ) {
    return { extendToFlatten: false, reason: 'AT_OR_PAST_FLATTEN' }
  }
  if (input.entryPriceMicros <= 0n || input.completedBarCloseMicros <= 0n) {
    return { extendToFlatten: false, reason: 'INVALID_PRICE' }
  }
  if (!policy.eligibleTags.includes(input.tag as XenonDirectionalWinnerHoldTag)) {
    return { extendToFlatten: false, reason: 'INELIGIBLE_TAG' }
  }
  const favorableMicros = signOf(input.side) * (input.completedBarCloseMicros - input.entryPriceMicros)
  const meetsThreshold =
    policy.minimumFavorableBps === 0
      ? favorableMicros > 0n
      : favorableMicros > 0n &&
        favorableMicros * BPS_SCALE >= input.entryPriceMicros * BigInt(policy.minimumFavorableBps)
  return meetsThreshold
    ? { extendToFlatten: true, reason: 'EXTEND_TO_FLATTEN' }
    : { extendToFlatten: false, reason: 'NOT_PROFITABLE' }
}

export const XenonMatureGivebackPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-mature-giveback-policy.v1'),
  mode: Schema.Literal('MATURE_PEAK_GIVEBACK_EXIT'),
  eligibleTags: Schema.Array(XenonDirectionalWinnerHoldTagSchema).check(Schema.isMinLength(1)),
  armBps: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  minimumHoldMinutes: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  givebackBpsOfPeak: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  preserveProtectiveStop: Schema.Literal(true),
})
export type XenonMatureGivebackPolicy = typeof XenonMatureGivebackPolicySchema.Type

export const decodeXenonMatureGivebackPolicy = Schema.decodeUnknownSync(
  XenonMatureGivebackPolicySchema,
  strictParseOptions,
)

export const xenonMatureGivebackPolicy: XenonMatureGivebackPolicy = Object.freeze(
  decodeXenonMatureGivebackPolicy({
    schemaVersion: 'bayn.xenon-mature-giveback-policy.v1',
    mode: 'MATURE_PEAK_GIVEBACK_EXIT',
    eligibleTags: [...XENON_DIRECTIONAL_WINNER_HOLD_TAGS],
    armBps: 50,
    minimumHoldMinutes: 75,
    givebackBpsOfPeak: 5_000,
    preserveProtectiveStop: true,
  }),
)

export const xenonMatureGivebackPolicyHash = Result.getOrThrow(canonicalHashV1Result(xenonMatureGivebackPolicy))

export interface XenonMatureGivebackExitInput {
  readonly tag: string
  readonly side: JevExitEconomicsSide
  readonly entryPriceMicros: bigint
  readonly peakCompletedCloseMicros: bigint
  readonly completedBarCloseMicros: bigint
  readonly holdMinutes: number
  readonly currentMinute: number
  readonly flattenMinute: number
}

export type XenonMatureGivebackExitReason =
  | 'MATURE_GIVEBACK_TRIGGERED'
  | 'INVALID_TIMING'
  | 'INVALID_PRICE'
  | 'INELIGIBLE_TAG'
  | 'HOLD_TOO_SHORT'
  | 'PEAK_NOT_ARMED'
  | 'GIVEBACK_BELOW_THRESHOLD'

export interface XenonMatureGivebackExitDecision {
  readonly shouldExit: boolean
  readonly reason: XenonMatureGivebackExitReason
}

/**
 * Pure exact-BigInt, strictly causal, fail-closed exit decision for protecting mature
 * directional Xenon winners after peak close gain >= armBps and holdMinutes >= minimumHoldMinutes
 * when giveback reaches givebackBpsOfPeak of peak favorable gain. Protective stop remains active.
 */
export const evaluateXenonMatureGivebackExit = (
  input: XenonMatureGivebackExitInput,
  policy: XenonMatureGivebackPolicy = xenonMatureGivebackPolicy,
): XenonMatureGivebackExitDecision => {
  if (
    !Number.isSafeInteger(input.holdMinutes) ||
    input.holdMinutes < 0 ||
    !Number.isSafeInteger(input.currentMinute) ||
    !Number.isSafeInteger(input.flattenMinute) ||
    input.currentMinute < 0 ||
    input.currentMinute >= input.flattenMinute
  ) {
    return { shouldExit: false, reason: 'INVALID_TIMING' }
  }
  if (input.entryPriceMicros <= 0n || input.peakCompletedCloseMicros <= 0n || input.completedBarCloseMicros <= 0n) {
    return { shouldExit: false, reason: 'INVALID_PRICE' }
  }
  if (!policy.eligibleTags.includes(input.tag as XenonDirectionalWinnerHoldTag)) {
    return { shouldExit: false, reason: 'INELIGIBLE_TAG' }
  }
  if (input.holdMinutes < policy.minimumHoldMinutes) {
    return { shouldExit: false, reason: 'HOLD_TOO_SHORT' }
  }
  const peakFavorableMicros = signOf(input.side) * (input.peakCompletedCloseMicros - input.entryPriceMicros)
  const currentFavorableMicros = signOf(input.side) * (input.completedBarCloseMicros - input.entryPriceMicros)
  if (peakFavorableMicros <= 0n || peakFavorableMicros * BPS_SCALE < input.entryPriceMicros * BigInt(policy.armBps)) {
    return { shouldExit: false, reason: 'PEAK_NOT_ARMED' }
  }
  if (peakFavorableMicros <= currentFavorableMicros) {
    return { shouldExit: false, reason: 'GIVEBACK_BELOW_THRESHOLD' }
  }
  const givebackMicros = peakFavorableMicros - currentFavorableMicros
  return givebackMicros * BPS_SCALE >= peakFavorableMicros * BigInt(policy.givebackBpsOfPeak)
    ? { shouldExit: true, reason: 'MATURE_GIVEBACK_TRIGGERED' }
    : { shouldExit: false, reason: 'GIVEBACK_BELOW_THRESHOLD' }
}
