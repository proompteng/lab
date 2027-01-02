import { Result, Schema } from 'effect'

import {
  defaultAdaptiveStopCollarPolicy,
  defaultQuoteOnlyLiquidationExitPricingPolicy,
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
import {
  computeV62BrokerRestingExpiresAt,
  computeV62PartialFillCancelDueAt,
  computeV62PreSubmitApprovalExpiresAt,
  v62ExecutionTimingPolicy,
} from '../risk/v62-timing'
import { PositiveMicrosSchema, SignedMicrosSchema } from '../schemas'
import { portfolioRiskClusterForSymbol, type PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { isJevProtocolV62OrNewer, type ProtocolVersionInput } from './protocol-features'

export {
  computeV62BrokerRestingExpiresAt,
  computeV62PartialFillCancelDueAt,
  computeV62PreSubmitApprovalExpiresAt,
  v62ExecutionTimingPolicy,
}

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
  schemaVersion: 'bayn.v62-hedge-netting-policy.v2' as const,
  /**
   * Conservative 25% residual basis risk charged on matched opposing proven F1/F3 hedged stop risk
   * under the open-stop budget (`netted = max(L, S) + ceil(0.25 * min(L, S))`).
   * Account-protection budgets (`daily`, `drawdown`) NEVER net and always enforce gross `L + S`.
   */
  opposingHedgeResidualRiskBps: 2_500 as const,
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
 * Nets proven opposing LONG and SHORT F1/F3 hedged stop-limit risks with a conservative residual
 * basis factor (default `2_500 bp` = 25% of the matched smaller side) so cross-symbol whipsaw risk
 * is never zeroed out.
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
  /** Explicit proven F1/F3 hedge eligibility (required alongside or instead of an `F1_`/`F3_` tag). */
  readonly hedgeEligible?: boolean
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
 * Single-source-of-truth `v62` sleeve stop-risk accounting:
 * - Only legs with explicit proven F1/F3 hedge eligibility (`hedgeEligible === true` or `F1_`/`F3_` tag)
 *   net opposing LONG vs SHORT risk with `opposingHedgeResidualRiskBps` (25% residual basis floor).
 * - All untagged legs, `P2_MID` legs, and single-sided legs remain strictly additive in `unhedgedRiskMicros`.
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
    const eligibleForNetting = leg.hedgeEligible === true || isV62HedgeNettingEligibleTag(leg.tag)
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

export interface V62DualRiskBudgetEvaluation {
  readonly summary: V62SleeveStopRiskSummary
  readonly openLimitMicros: bigint
  readonly dailyLimitMicros: bigint
  readonly drawdownLimitMicros: bigint
  readonly accountProtectionLimitMicros: bigint
  readonly bindingAccountProtectionBudget: 'daily' | 'drawdown'
  readonly fitsOpen: boolean
  readonly fitsDaily: boolean
  readonly fitsDrawdown: boolean
  readonly fits: boolean
  readonly failedBudget: 'open' | 'daily' | 'drawdown' | null
  readonly failedLimitMicros: bigint | null
  readonly failedProjectedMicros: bigint | null
}

/**
 * Single-source-of-truth `v62` dual-budget evaluator shared by `entryCapacity`,
 * `constrainAllocationCapitalByBracketRisk`, and `validateBracketRisk`:
 * - Account-protection budgets (`daily`, `drawdown`) ALWAYS enforce **gross unnetted** stop risk (`L + S`)
 *   so simultaneous double stop-outs can never breach the `$12,000` daily loss limit or `maxDrawdown`.
 * - The simultaneous open-stop budget (`1_125 bp`) enforces `nettedRiskMicros`, where only proven
 *   `F1`/`F3` opposing hedged legs net with the conservative `25%` residual basis floor.
 */
export const evaluateV62DualRiskBudgets = (input: {
  readonly legs: readonly V62SleeveStopRiskLeg[]
  readonly openLimitMicros: bigint
  readonly dailyLimitMicros: bigint
  readonly drawdownLimitMicros: bigint
  readonly residualBps?: number
}): V62DualRiskBudgetEvaluation => {
  const summary = netV62SleeveStopRiskMicros(input.legs, input.residualBps)
  const bindingAccountProtectionBudget = input.dailyLimitMicros <= input.drawdownLimitMicros ? 'daily' : 'drawdown'
  const accountProtectionLimitMicros =
    bindingAccountProtectionBudget === 'daily' ? input.dailyLimitMicros : input.drawdownLimitMicros
  const fitsDaily = summary.grossRiskMicros <= input.dailyLimitMicros
  const fitsDrawdown = summary.grossRiskMicros <= input.drawdownLimitMicros
  const fitsOpen = summary.nettedRiskMicros <= input.openLimitMicros
  let failedBudget: 'open' | 'daily' | 'drawdown' | null = null
  let failedLimitMicros: bigint | null = null
  let failedProjectedMicros: bigint | null = null
  if (!fitsDaily || !fitsDrawdown) {
    failedBudget = bindingAccountProtectionBudget
    failedLimitMicros = accountProtectionLimitMicros
    failedProjectedMicros = summary.grossRiskMicros
  } else if (!fitsOpen) {
    failedBudget = 'open'
    failedLimitMicros = input.openLimitMicros
    failedProjectedMicros = summary.nettedRiskMicros
  }
  return {
    summary,
    openLimitMicros: input.openLimitMicros,
    dailyLimitMicros: input.dailyLimitMicros,
    drawdownLimitMicros: input.drawdownLimitMicros,
    accountProtectionLimitMicros,
    bindingAccountProtectionBudget,
    fitsOpen,
    fitsDaily,
    fitsDrawdown,
    fits: failedBudget === null,
    failedBudget,
    failedLimitMicros,
    failedProjectedMicros,
  }
}

/**
 * Exact closed-form maximum additional stop-risk headroom (in micros) for a candidate leg
 * matching `evaluateV62DualRiskBudgets` to the single micro.
 */
export const v62AvailableRiskHeadroomMicros = (input: {
  readonly held: Pick<
    V62SleeveStopRiskSummary,
    'grossRiskMicros' | 'hedgedLongRiskMicros' | 'hedgedShortRiskMicros' | 'unhedgedRiskMicros' | 'nettedRiskMicros'
  >
  readonly openLimitMicros: bigint
  readonly dailyLimitMicros: bigint
  readonly drawdownLimitMicros: bigint
  readonly candidateSide: 'LONG' | 'SHORT'
  readonly candidateHedgeEligible: boolean
  readonly residualBps?: number
}): bigint => {
  const accountCap =
    input.dailyLimitMicros < input.drawdownLimitMicros ? input.dailyLimitMicros : input.drawdownLimitMicros
  const grossHeadroom = accountCap > input.held.grossRiskMicros ? accountCap - input.held.grossRiskMicros : 0n
  if (grossHeadroom <= 0n || input.openLimitMicros <= 0n) return 0n
  if (!input.candidateHedgeEligible) {
    const openHeadroom =
      input.openLimitMicros > input.held.nettedRiskMicros ? input.openLimitMicros - input.held.nettedRiskMicros : 0n
    return grossHeadroom < openHeadroom ? grossHeadroom : openHeadroom
  }
  const openBudgetForHedged = input.openLimitMicros - input.held.unhedgedRiskMicros
  if (openBudgetForHedged <= 0n) return 0n
  const same = input.candidateSide === 'LONG' ? input.held.hedgedLongRiskMicros : input.held.hedgedShortRiskMicros
  const opp = input.candidateSide === 'LONG' ? input.held.hedgedShortRiskMicros : input.held.hedgedLongRiskMicros
  const residualBps = Math.max(
    0,
    Math.min(10_000, Math.floor(input.residualBps ?? v62HedgeNettingPolicy.opposingHedgeResidualRiskBps)),
  )
  let openHeadroom: bigint
  if (same >= opp) {
    const oppResidual = residualBps === 0 || opp === 0n ? 0n : divideUp(opp * BigInt(residualBps), BPS_SCALE)
    const maxSame = openBudgetForHedged - oppResidual
    openHeadroom = maxSame > same ? maxSame - same : 0n
  } else {
    const remAboveOpp = openBudgetForHedged - opp
    if (remAboveOpp < 0n) {
      openHeadroom = 0n
    } else if (residualBps === 0) {
      openHeadroom = openBudgetForHedged > same ? openBudgetForHedged - same : 0n
    } else {
      const maxMatched = (remAboveOpp * BPS_SCALE) / BigInt(residualBps)
      if (maxMatched >= opp) {
        const oppResidual = divideUp(opp * BigInt(residualBps), BPS_SCALE)
        const maxSame = openBudgetForHedged - oppResidual
        openHeadroom = maxSame > same ? maxSame - same : 0n
      } else {
        openHeadroom = maxMatched > same ? maxMatched - same : 0n
      }
    }
  }
  return grossHeadroom < openHeadroom ? grossHeadroom : openHeadroom
}

export const displayedSpreadBpsFromQuoteMicros = (
  bidPriceMicros: string | undefined,
  askPriceMicros: string | undefined,
): number | undefined => {
  if (bidPriceMicros === undefined || askPriceMicros === undefined) return undefined
  const bid = BigInt(bidPriceMicros)
  const ask = BigInt(askPriceMicros)
  if (bid <= 0n || ask < bid) return undefined
  const twiceMid = bid + ask
  return Number((2n * (ask - bid) * BPS_SCALE + twiceMid - 1n) / twiceMid)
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
 * Wired via `resolveProtocolEntryBracketProtection` in `execution/position-protection.ts`;
 * exit-plan origination wiring in `jev/xenon-orders.ts` lands after PR #18063 merges.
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
    ...defaultQuoteOnlyLiquidationExitPricingPolicy,
    urgentCloseSlippageBps: 10,
    maximumExitCollarBps: 25,
    maxPassiveWindowMs: 30_000,
  }) satisfies GuardedExitPricingPolicy,
  rescueGuardedExitPolicy: Object.freeze({
    ...defaultQuoteOnlyLiquidationExitPricingPolicy,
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
