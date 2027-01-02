import { Result, Schema } from 'effect'

import {
  defaultAdaptiveStopCollarPolicy,
  defaultGuardedExitPricingPolicy,
  deriveAdaptiveStopLimitCollar,
  type AdaptiveStopCollarDecision,
  type AdaptiveStopCollarPolicy,
  type ExitPositionSide,
  type ExitUrgency,
  type GuardedExitPricingError,
  type GuardedExitPricingPolicy,
} from '../execution/exit-pricing'
import { canonicalHashV1Result } from '../hash'
import { divideUp, positiveDifference } from '../risk/account-protection'
import { v8PaperLimits } from '../risk/paper-limits'
import { PositiveMicrosSchema, SignedMicrosSchema } from '../schemas'
import { utcInstantFromEpochMillis } from '../time'
import { portfolioRiskClusterForSymbol, type PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'

const BPS_SCALE = 10_000n

/**
 * Dormant `bayn.jev.protocol.v62` 3x portfolio risk envelope:
 * - Decouples the opening-equity daily-loss halt ($12,000 aligned with `v8PaperLimits`) from
 *   the simultaneous aggregate open-stop budget (`1_125 bp`, covering four 210 bp legs = 840 bp).
 * - Eliminates false 400 bp intraday unrealized high-water-mark halts.
 */
export const v62PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
  maxConcurrentPositions: 4,
  maxPortfolioGrossWeightBps: 30_000,
  maxPortfolioNetDirectionalWeightBps: 30_000,
  maxAggregateOpenRiskBps: 1_125,
  maxPerPositionWeightBps: 15_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 210,
  hardHaltDrawdownBps: 1_200,
})

/** Dormant `bayn.jev.protocol.v62` 1x baseline portfolio risk envelope. */
export const v62BaselinePortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
  maxConcurrentPositions: 4,
  maxPortfolioGrossWeightBps: 25_000,
  maxPortfolioNetDirectionalWeightBps: 16_670,
  maxAggregateOpenRiskBps: 375,
  maxPerPositionWeightBps: 15_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 167,
  hardHaltDrawdownBps: 400,
})

export const v62PortfolioRiskPolicyForRiskScale = (tripleRisk: boolean): PortfolioRiskPolicy =>
  tripleRisk ? v62PortfolioRiskPolicy : v62BaselinePortfolioRiskPolicy

/** Opening-equity daily-loss halt aligned with `v8PaperLimits.maxDailyLossMicros` ($12,000). */
export const v62OpeningEquityDailyLossLimitMicros = v8PaperLimits.maxDailyLossMicros

export interface V62OpeningEquityDailyLossEvaluation {
  readonly openingEquityMicros: bigint
  readonly currentEquityMicros: bigint
  readonly maxDailyLossMicros: bigint
  readonly incurredDailyLossMicros: bigint
  readonly remainingDailyLossBudgetMicros: bigint
  readonly observedLossBpsFloor: number | null
  readonly halted: boolean
}

export interface V62OpeningEquityDailyLossError {
  readonly _tag: 'EntryProtectionUnverified'
  readonly symbol: string
}

const parseMicrosValue = (
  value: string | bigint,
  schema: typeof PositiveMicrosSchema | typeof SignedMicrosSchema,
): bigint | null => {
  if (typeof value === 'bigint') {
    if (schema === PositiveMicrosSchema && value <= 0n) return null
    return value
  }
  return Schema.is(schema)(value) ? BigInt(value) : null
}

/**
 * Evaluates the `v62` opening-equity daily-loss halt independently of intraday unrealized
 * high-water-mark retracements and simultaneous open-stop budgets.
 */
export const evaluateV62OpeningEquityDailyLossState = (input: {
  readonly openingEquityMicros: string | bigint
  readonly currentEquityMicros: string | bigint
  readonly maxDailyLossMicros: bigint
  readonly priorDenial?: boolean
  readonly symbol: string
}): Result.Result<V62OpeningEquityDailyLossEvaluation, V62OpeningEquityDailyLossError> => {
  if (input.maxDailyLossMicros < 0n) {
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: input.symbol })
  }
  const openingEquityMicros = parseMicrosValue(input.openingEquityMicros, PositiveMicrosSchema)
  const currentEquityMicros = parseMicrosValue(input.currentEquityMicros, SignedMicrosSchema)
  if (input.priorDenial === true) {
    const safeOpening = openingEquityMicros ?? 0n
    const safeCurrent = currentEquityMicros ?? safeOpening
    return Result.succeed({
      openingEquityMicros: safeOpening,
      currentEquityMicros: safeCurrent,
      maxDailyLossMicros: input.maxDailyLossMicros,
      incurredDailyLossMicros: positiveDifference(safeOpening, safeCurrent),
      remainingDailyLossBudgetMicros: 0n,
      observedLossBpsFloor: null,
      halted: true,
    })
  }
  if (openingEquityMicros === null || currentEquityMicros === null) {
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: input.symbol })
  }
  if (currentEquityMicros <= 0n) {
    return Result.succeed({
      openingEquityMicros,
      currentEquityMicros,
      maxDailyLossMicros: input.maxDailyLossMicros,
      incurredDailyLossMicros: openingEquityMicros - currentEquityMicros,
      remainingDailyLossBudgetMicros: 0n,
      observedLossBpsFloor: 10_000,
      halted: true,
    })
  }
  const incurredDailyLossMicros = positiveDifference(openingEquityMicros, currentEquityMicros)
  const observedLossBpsFloor = Number((incurredDailyLossMicros * BPS_SCALE) / openingEquityMicros)
  const halted = incurredDailyLossMicros >= input.maxDailyLossMicros
  const remainingDailyLossBudgetMicros = halted ? 0n : input.maxDailyLossMicros - incurredDailyLossMicros
  return Result.succeed({
    openingEquityMicros,
    currentEquityMicros,
    maxDailyLossMicros: input.maxDailyLossMicros,
    incurredDailyLossMicros,
    remainingDailyLossBudgetMicros,
    observedLossBpsFloor,
    halted,
  })
}

export const v62HedgeNettingPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-hedge-netting-policy.v1' as const,
  /** Residual bps charged on matched opposing long/short hedged stop risk (0 = full directional netting max(L, S)). */
  opposingHedgeResidualRiskBps: 0 as const,
  eligibleTagPrefixes: Object.freeze(['F1_', 'F3_'] as const),
})

export const isV62HedgeNettingEligibleTag = (tag: string | undefined): boolean =>
  tag !== undefined && v62HedgeNettingPolicy.eligibleTagPrefixes.some((prefix) => tag.startsWith(prefix))

export interface V62OpposingStopRiskNettingResult {
  readonly longRiskMicros: bigint
  readonly shortRiskMicros: bigint
  readonly grossRiskMicros: bigint
  readonly matchedHedgedRiskMicros: bigint
  readonly nettedRiskMicros: bigint
}

/**
 * Nets opposing LONG and SHORT stop-limit risks instead of summing gross stop risk.
 * With `residualBps = 0` (v62 default): `netted = max(longRisk, shortRisk)`, guaranteeing that
 * adding an opposing hedge leg never exceeds the dominant directional stop-risk envelope.
 */
export const netOpposingStopRiskMicros = (input: {
  readonly longRiskMicros: bigint
  readonly shortRiskMicros: bigint
  readonly residualBps?: number
}): V62OpposingStopRiskNettingResult => {
  const longRiskMicros = input.longRiskMicros > 0n ? input.longRiskMicros : 0n
  const shortRiskMicros = input.shortRiskMicros > 0n ? input.shortRiskMicros : 0n
  const grossRiskMicros = longRiskMicros + shortRiskMicros
  const matchedHedgedRiskMicros = longRiskMicros < shortRiskMicros ? longRiskMicros : shortRiskMicros
  const dominantRiskMicros = longRiskMicros > shortRiskMicros ? longRiskMicros : shortRiskMicros
  const residualBps = Math.max(
    0,
    Math.min(10_000, Math.floor(input.residualBps ?? v62HedgeNettingPolicy.opposingHedgeResidualRiskBps)),
  )
  const residualMicros =
    residualBps === 0 || matchedHedgedRiskMicros === 0n
      ? 0n
      : divideUp(matchedHedgedRiskMicros * BigInt(residualBps), BPS_SCALE)
  return {
    longRiskMicros,
    shortRiskMicros,
    grossRiskMicros,
    matchedHedgedRiskMicros,
    nettedRiskMicros: dominantRiskMicros + residualMicros,
  }
}

export interface V62SleeveStopRiskLeg {
  readonly side: 'LONG' | 'SHORT'
  readonly riskMicros: bigint
  readonly tag?: string
}

export interface V62SleeveStopRiskSummary {
  readonly grossRiskMicros: bigint
  readonly longRiskMicros: bigint
  readonly shortRiskMicros: bigint
  readonly hedgedLongRiskMicros: bigint
  readonly hedgedShortRiskMicros: bigint
  readonly unhedgedRiskMicros: bigint
  readonly nettedRiskMicros: bigint
}

/**
 * Computes netted stop-risk across F1/F3 hedged sleeves (or untagged broker-level opposing legs)
 * while leaving explicitly non-hedged sleeves (e.g., P2_MID) additive.
 */
export const netV62SleeveStopRiskMicros = (
  legs: readonly V62SleeveStopRiskLeg[],
  residualBps: number = v62HedgeNettingPolicy.opposingHedgeResidualRiskBps,
): V62SleeveStopRiskSummary => {
  let longRiskMicros = 0n
  let shortRiskMicros = 0n
  let hedgedLongRiskMicros = 0n
  let hedgedShortRiskMicros = 0n
  let unhedgedRiskMicros = 0n
  for (const leg of legs) {
    const risk = leg.riskMicros > 0n ? leg.riskMicros : 0n
    if (leg.side === 'LONG') {
      longRiskMicros += risk
    } else {
      shortRiskMicros += risk
    }
    const eligibleForNetting = leg.tag === undefined || isV62HedgeNettingEligibleTag(leg.tag)
    if (eligibleForNetting) {
      if (leg.side === 'LONG') {
        hedgedLongRiskMicros += risk
      } else {
        hedgedShortRiskMicros += risk
      }
    } else {
      unhedgedRiskMicros += risk
    }
  }
  const hedged = netOpposingStopRiskMicros({
    longRiskMicros: hedgedLongRiskMicros,
    shortRiskMicros: hedgedShortRiskMicros,
    residualBps,
  })
  return {
    grossRiskMicros: longRiskMicros + shortRiskMicros,
    longRiskMicros,
    shortRiskMicros,
    hedgedLongRiskMicros,
    hedgedShortRiskMicros,
    unhedgedRiskMicros,
    nettedRiskMicros: hedged.nettedRiskMicros + unhedgedRiskMicros,
  }
}

/**
 * Adaptive entry limit collar (`2–5 bp`) strictly for non-trade-anchored `v62` entries.
 * Trade-anchored entries (`allTradeAnchored === true`) always add `0` extra slippage so they
 * are never double-slipped on top of trade-anchored offsets.
 */
export const v62AdaptiveEntryCollarPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-adaptive-entry-collar-policy.v1' as const,
  minCollarBps: 2 as const,
  baseCollarBps: 2 as const,
  maxCollarBps: 5 as const,
  spreadMultiplierBps: 10_000 as const,
  volatilityMultiplierBps: 2_500 as const,
  requireNonTradeAnchored: true as const,
})

export const computeV62AdaptiveEntryCollarBps = (input: {
  readonly allTradeAnchored: boolean
  readonly maximumEntryLimitSlippageBps: number
  readonly maxAdverseSlippageBps: number
  readonly displayedSpreadBps?: number
  readonly volatilityBps?: number
}): number => {
  if (input.allTradeAnchored) return 0
  const upperCap = Math.min(
    v62AdaptiveEntryCollarPolicy.maxCollarBps,
    Math.max(0, Math.floor(input.maximumEntryLimitSlippageBps)),
    Math.max(0, Math.floor(input.maxAdverseSlippageBps)),
  )
  if (upperCap <= 0) return 0
  const spreadComponent =
    input.displayedSpreadBps !== undefined && Number.isFinite(input.displayedSpreadBps) && input.displayedSpreadBps > 0
      ? Math.ceil((input.displayedSpreadBps * v62AdaptiveEntryCollarPolicy.spreadMultiplierBps) / 10_000)
      : 0
  const volComponent =
    input.volatilityBps !== undefined && Number.isFinite(input.volatilityBps) && input.volatilityBps > 0
      ? Math.ceil((input.volatilityBps * v62AdaptiveEntryCollarPolicy.volatilityMultiplierBps) / 10_000)
      : 0
  const desired = Math.max(v62AdaptiveEntryCollarPolicy.baseCollarBps, spreadComponent, volComponent)
  const floored = Math.max(v62AdaptiveEntryCollarPolicy.minCollarBps, desired)
  return Math.min(floored, upperCap)
}

/**
 * Decoupled `v62` order timing policy:
 * - Pre-submit quote approval TTL: `10s` (prevents submitting on stale quotes).
 * - Post-acceptance broker resting TTL: `15–20s` (default `18s`, prevents premature 6s cancels).
 * - Partial-fill completion grace window: `3–5s` (default `4s`, stops 1-share full-basket cancels).
 */
export const v62ExecutionTimingPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-execution-timing-policy.v1' as const,
  preSubmitQuoteApprovalTtlMs: 10_000 as const,
  minBrokerRestingTtlMs: 15_000 as const,
  defaultBrokerRestingTtlMs: 18_000 as const,
  maxBrokerRestingTtlMs: 20_000 as const,
  minPartialFillGraceMs: 3_000 as const,
  defaultPartialFillGraceMs: 4_000 as const,
  maxPartialFillGraceMs: 5_000 as const,
})

const earliestFiniteMillis = (timestamps: readonly (string | undefined)[]): number | undefined => {
  let earliest: number | undefined
  for (const value of timestamps) {
    if (value === undefined) continue
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) continue
    earliest = earliest === undefined || ms < earliest ? ms : earliest
  }
  return earliest
}

export const computeV62PreSubmitApprovalExpiresAt = (input: {
  readonly evaluatedAt: string
  readonly quoteExpiresAt?: string
  readonly submissionCutoffAt: string
  readonly rolloverAt?: string
}): string => {
  const evaluatedMs = Date.parse(input.evaluatedAt)
  const approvalCapAt = Number.isFinite(evaluatedMs)
    ? utcInstantFromEpochMillis(evaluatedMs + v62ExecutionTimingPolicy.preSubmitQuoteApprovalTtlMs)
    : undefined
  const earliest = earliestFiniteMillis([
    approvalCapAt,
    input.quoteExpiresAt,
    input.submissionCutoffAt,
    input.rolloverAt,
  ])
  return earliest === undefined ? input.submissionCutoffAt : utcInstantFromEpochMillis(earliest)
}

export const computeV62BrokerRestingExpiresAt = (input: {
  readonly acceptedAt: string
  readonly submissionCutoffAt: string
  readonly rolloverAt?: string
  readonly restingTtlMs?: number
}): string => {
  const clampedRestingTtlMs = Math.min(
    v62ExecutionTimingPolicy.maxBrokerRestingTtlMs,
    Math.max(
      v62ExecutionTimingPolicy.minBrokerRestingTtlMs,
      Math.floor(input.restingTtlMs ?? v62ExecutionTimingPolicy.defaultBrokerRestingTtlMs),
    ),
  )
  const acceptedMs = Date.parse(input.acceptedAt)
  const restingCapAt = Number.isFinite(acceptedMs)
    ? utcInstantFromEpochMillis(acceptedMs + clampedRestingTtlMs)
    : undefined
  const earliest = earliestFiniteMillis([restingCapAt, input.submissionCutoffAt, input.rolloverAt])
  return earliest === undefined ? input.submissionCutoffAt : utcInstantFromEpochMillis(earliest)
}

export const computeV62PartialFillCancelDueAt = (input: {
  readonly anchorObservedAt: string
  readonly restingExpiresAt: string
  readonly graceMs?: number
}): string => {
  const clampedGraceMs = Math.min(
    v62ExecutionTimingPolicy.maxPartialFillGraceMs,
    Math.max(
      v62ExecutionTimingPolicy.minPartialFillGraceMs,
      Math.floor(input.graceMs ?? v62ExecutionTimingPolicy.defaultPartialFillGraceMs),
    ),
  )
  const anchorMs = Date.parse(input.anchorObservedAt)
  const restingMs = Date.parse(input.restingExpiresAt)
  if (!Number.isFinite(anchorMs)) return input.restingExpiresAt
  const graceDueMs = anchorMs + clampedGraceMs
  const effectiveMs = Number.isFinite(restingMs) ? Math.min(graceDueMs, restingMs) : graceDueMs
  return utcInstantFromEpochMillis(effectiveMs)
}

/**
 * Semi-calibrated `v62` post-observation entry drift policy (`15–20 bp`):
 * `15 bp` for broad-index / megacap symbols and `20 bp` for higher-volatility semiconductors.
 */
export const v62EntryDriftPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-entry-drift-policy.v1' as const,
  maximumTightQuoteSpreadBps: 15 as const,
  maximumChaseDriftBps: 15 as const,
  semiconductorMaximumChaseDriftBps: 20 as const,
  maximumReversalDriftBps: 15 as const,
  semiconductorMaximumReversalDriftBps: 20 as const,
  reversalScope: 'xenon_p2_midday_only' as const,
  enforceOriginatingSignalBarReversal: true as const,
})

export interface V62SymbolEntryDriftLimits {
  readonly maximumTightQuoteSpreadBps: number
  readonly maximumChaseDriftBps: number
  readonly maximumReversalDriftBps: number
  readonly enforceOriginatingSignalBarReversal: boolean
}

export const entryDriftLimitsForV62Symbol = (symbol: string): V62SymbolEntryDriftLimits => {
  const isSemi = portfolioRiskClusterForSymbol(symbol) === 'SEMICONDUCTORS'
  return {
    maximumTightQuoteSpreadBps: v62EntryDriftPolicy.maximumTightQuoteSpreadBps,
    maximumChaseDriftBps: isSemi
      ? v62EntryDriftPolicy.semiconductorMaximumChaseDriftBps
      : v62EntryDriftPolicy.maximumChaseDriftBps,
    maximumReversalDriftBps: isSemi
      ? v62EntryDriftPolicy.semiconductorMaximumReversalDriftBps
      : v62EntryDriftPolicy.maximumReversalDriftBps,
    enforceOriginatingSignalBarReversal: v62EntryDriftPolicy.enforceOriginatingSignalBarReversal,
  }
}

/**
 * ATR14-scaled `8–35 bp` adaptive protective stop-limit collar policy for `v62`,
 * reusing the canonical `bayn.execution-adaptive-stop-collar-policy.v1` contract.
 */
export const v62AdaptiveStopCollarPolicy: AdaptiveStopCollarPolicy = defaultAdaptiveStopCollarPolicy

export const v62AdaptiveStopCollarPolicyForProtocol = (
  protocol: ProtocolVersionInput,
): AdaptiveStopCollarPolicy | undefined => (isJevProtocolV62OrNewer(protocol) ? v62AdaptiveStopCollarPolicy : undefined)

export const computeV62AdaptiveStopCollar = (input: {
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly stopPriceMicros: bigint
  readonly atr14Bps: number
  readonly displayedSpreadBps?: number
}): Result.Result<AdaptiveStopCollarDecision, GuardedExitPricingError> => {
  const clampedAtr14Bps = Number.isFinite(input.atr14Bps) ? Math.max(0, Math.min(10_000, Math.ceil(input.atr14Bps))) : 0
  const clampedSpreadBps =
    input.displayedSpreadBps !== undefined && Number.isFinite(input.displayedSpreadBps)
      ? Math.max(0, Math.min(10_000, Math.ceil(input.displayedSpreadBps)))
      : 0
  return deriveAdaptiveStopLimitCollar(
    {
      symbol: input.symbol,
      positionSide: input.positionSide,
      stopPriceMicros: input.stopPriceMicros,
      priorBarRangeBps: clampedAtr14Bps,
      displayedSpreadBps: clampedSpreadBps,
    },
    v62AdaptiveStopCollarPolicy,
  )
}

export interface V62PassiveExitStep {
  readonly stepIndex: number
  readonly maxElapsedMs: number
  readonly limitSlippageBps: number
  readonly urgency: Extract<ExitUrgency, 'PASSIVE_TIMED' | 'URGENT_CLOSE'>
}

/**
 * Stepped `PASSIVE_TIMED` exit pricing policy for `v62` scheduled and profit closes:
 * - Scheduled/profit closes step gently (`0 bp -> 3 bp -> 8 bp -> 15 bp`) instead of blasting 25 bp.
 * - Stop-gap rescues (`PROTECTIVE_STOP`, non-profit `PROTECTION_RELEASED`, `XENON_UNMATCHED_OPENING`)
 *   and EOD flattens keep the full `25 bp` rescue collar.
 */
export const v62SteppedPassiveExitPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-stepped-passive-exit-policy.v1' as const,
  rescueCollarBps: 25 as const,
  steps: Object.freeze([
    Object.freeze({ stepIndex: 0, maxElapsedMs: 10_000, limitSlippageBps: 0, urgency: 'PASSIVE_TIMED' as const }),
    Object.freeze({ stepIndex: 1, maxElapsedMs: 20_000, limitSlippageBps: 3, urgency: 'PASSIVE_TIMED' as const }),
    Object.freeze({ stepIndex: 2, maxElapsedMs: 30_000, limitSlippageBps: 8, urgency: 'PASSIVE_TIMED' as const }),
  ] as const),
  escalationSlippageBps: 15 as const,
  passiveGuardedExitPolicy: Object.freeze({
    ...defaultGuardedExitPricingPolicy,
    urgentCloseSlippageBps: 10,
    maximumExitCollarBps: 25,
    maxPassiveWindowMs: 30_000,
  }) satisfies GuardedExitPricingPolicy,
  rescueGuardedExitPolicy: Object.freeze({
    ...defaultGuardedExitPricingPolicy,
    urgentCloseSlippageBps: 25,
    maximumExitCollarBps: 25,
  }) satisfies GuardedExitPricingPolicy,
})

const V62_SCHEDULED_OR_PROFIT_CLOSE_REASONS = new Set<string>([
  'PROFIT_TARGET',
  'MAXIMUM_HOLD',
  'P2_EXIT',
  'F3_W1B_DROP',
])

export const isV62PassiveTimedEligibleClose = (input: {
  readonly exitReason?: string
  readonly profitExitRequested?: boolean
  readonly isEodFlatten: boolean
}): boolean => {
  if (input.isEodFlatten) return false
  if (input.exitReason === undefined) return false
  if (V62_SCHEDULED_OR_PROFIT_CLOSE_REASONS.has(input.exitReason)) return true
  return input.exitReason === 'PROTECTION_RELEASED' && input.profitExitRequested === true
}

export interface V62ClosingPricingPlan {
  readonly mode: 'PASSIVE_TIMED_STEPPED' | 'RESCUE_URGENT'
  readonly urgency: ExitUrgency
  readonly stepIndex: number | null
  readonly limitSlippageBps: number
  readonly guardedExitPolicy: GuardedExitPricingPolicy
}

export const resolveV62ClosingPricingPlan = (input: {
  readonly exitReason?: string
  readonly profitExitRequested?: boolean
  readonly isEodFlatten: boolean
  readonly elapsedCloseMs?: number
  readonly policyMaxAdverseSlippageBps: number
}): V62ClosingPricingPlan => {
  const maxPolicyCap = Math.max(0, Math.floor(input.policyMaxAdverseSlippageBps))
  if (
    !isV62PassiveTimedEligibleClose({
      ...(input.exitReason === undefined ? {} : { exitReason: input.exitReason }),
      ...(input.profitExitRequested === undefined ? {} : { profitExitRequested: input.profitExitRequested }),
      isEodFlatten: input.isEodFlatten,
    })
  ) {
    return {
      mode: 'RESCUE_URGENT',
      urgency: 'URGENT_CLOSE',
      stepIndex: null,
      limitSlippageBps: Math.min(v62SteppedPassiveExitPolicy.rescueCollarBps, maxPolicyCap),
      guardedExitPolicy: v62SteppedPassiveExitPolicy.rescueGuardedExitPolicy,
    }
  }
  const elapsedMs =
    input.elapsedCloseMs !== undefined && Number.isFinite(input.elapsedCloseMs) ? Math.max(0, input.elapsedCloseMs) : 0
  for (const step of v62SteppedPassiveExitPolicy.steps) {
    if (elapsedMs < step.maxElapsedMs) {
      return {
        mode: 'PASSIVE_TIMED_STEPPED',
        urgency: step.urgency,
        stepIndex: step.stepIndex,
        limitSlippageBps: Math.min(step.limitSlippageBps, maxPolicyCap),
        guardedExitPolicy: v62SteppedPassiveExitPolicy.passiveGuardedExitPolicy,
      }
    }
  }
  return {
    mode: 'PASSIVE_TIMED_STEPPED',
    urgency: 'URGENT_CLOSE',
    stepIndex: v62SteppedPassiveExitPolicy.steps.length,
    limitSlippageBps: Math.min(v62SteppedPassiveExitPolicy.escalationSlippageBps, maxPolicyCap),
    guardedExitPolicy: v62SteppedPassiveExitPolicy.passiveGuardedExitPolicy,
  }
}

export const v62RiskPolicyBundle = Object.freeze({
  schemaVersion: 'bayn.v62-risk-policy-bundle.v1' as const,
  portfolioRisk: v62PortfolioRiskPolicy,
  baselinePortfolioRisk: v62BaselinePortfolioRiskPolicy,
  openingEquityDailyLossLimitMicros: v62OpeningEquityDailyLossLimitMicros.toString(),
  hedgeNetting: v62HedgeNettingPolicy,
  adaptiveEntryCollar: v62AdaptiveEntryCollarPolicy,
  executionTiming: v62ExecutionTimingPolicy,
  entryDrift: v62EntryDriftPolicy,
  adaptiveStopCollar: v62AdaptiveStopCollarPolicy,
  steppedPassiveExit: v62SteppedPassiveExitPolicy,
})

export const v62RiskPolicyHash = Result.getOrThrow(canonicalHashV1Result(v62RiskPolicyBundle))
