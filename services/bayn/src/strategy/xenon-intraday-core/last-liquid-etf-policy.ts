import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { freezeEvidence } from '../../immutable-evidence'
import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import { strictParseOptions } from '../../schemas'
import { OBSERVED_P2_RANKING_CONFIG, observedSideLiquidity } from './observed-ranking'
import {
  defaultXenonIntradayCorePolicy,
  resolveXenonEffectiveSizingLimits,
  XENON_BASE_RISK_MULTIPLIER,
  xenonFlattenMinute,
  xenonP2ExitMinute,
  type XenonRiskMultiplier,
} from './policy'
import {
  CENT_MICROS,
  planXenonProtectiveBracket,
  roundHalfToEven,
  usdToMicros,
  type XenonObservedQuote,
  type XenonOpenPosition,
  type XenonOrderSide,
  type XenonProtectiveBracketMicros,
} from './signals'

export const lastLiquidEtfPolicySchemaVersion = 'bayn.xenon-last-liquid-etf-policy.v1' as const
export const lastLiquidEtfOrderTag = 'EOD_LAST_LIQUID_ETF' as const

export const lastLiquidBroadEtfSymbols: readonly string[] = Object.freeze(
  v52CandidateSymbols.filter((symbol) => portfolioRiskClusterForSymbol(symbol) === 'BROAD_INDEX'),
)

const CandidateEtfSymbolsSchema = Schema.Array(Schema.String).check(
  Schema.makeFilter(
    (symbols) =>
      symbols.length === lastLiquidBroadEtfSymbols.length &&
      symbols.every((symbol, index) => symbol === lastLiquidBroadEtfSymbols[index]),
    {
      expected:
        'the exact broad ETF candidate universe from v52CandidateSymbols (IWM, QQQ; excluding context-only SPY)',
    },
  ),
)

export const LastLiquidEtfPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(lastLiquidEtfPolicySchemaVersion),
  candidateSymbols: CandidateEtfSymbolsSchema,
  benchmarkDefinition: Schema.Literal('own-etf-prev-close-to-first-30m'),
  firstHalfHourBarMinute: Schema.Literal(29),
  signalMinute: Schema.Literal(359),
  maxGraceMinutes: Schema.Literal(2),
  minFullSessionMinutes: Schema.Literal(390),
  hardFlatBeforeCloseMinutes: Schema.Literal(defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes),
  minRemainingHoldMinutes: Schema.Literal(15),
  maxHoldMinutes: Schema.Literal(24),
  stopBps: Schema.Literal(defaultXenonIntradayCorePolicy.etfStopBps),
  protectiveStopLimitSlippageBps: Schema.Literal(defaultXenonIntradayCorePolicy.protectiveStopLimitSlippageBps),
  maximumEntryLimitSlippageBps: Schema.Literal(defaultXenonIntradayCorePolicy.maximumEntryLimitSlippageBps),
  maxObservedSpreadBps: Schema.Literal(OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps),
  minObservedSideTobUsd: Schema.Literal(defaultXenonIntradayCorePolicy.minTobUsd),
  allocationMode: Schema.Literal('equal-weight-eligible-broad-etf'),
})

export type LastLiquidEtfPolicy = typeof LastLiquidEtfPolicySchema.Type

export const defaultLastLiquidEtfPolicy: LastLiquidEtfPolicy = freezeEvidence({
  schemaVersion: lastLiquidEtfPolicySchemaVersion,
  candidateSymbols: [...lastLiquidBroadEtfSymbols],
  benchmarkDefinition: 'own-etf-prev-close-to-first-30m',
  firstHalfHourBarMinute: 29,
  signalMinute: 359,
  maxGraceMinutes: 2,
  minFullSessionMinutes: 390,
  hardFlatBeforeCloseMinutes: defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes,
  minRemainingHoldMinutes: 15,
  maxHoldMinutes: 24,
  stopBps: defaultXenonIntradayCorePolicy.etfStopBps,
  protectiveStopLimitSlippageBps: defaultXenonIntradayCorePolicy.protectiveStopLimitSlippageBps,
  maximumEntryLimitSlippageBps: defaultXenonIntradayCorePolicy.maximumEntryLimitSlippageBps,
  maxObservedSpreadBps: OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps,
  minObservedSideTobUsd: defaultXenonIntradayCorePolicy.minTobUsd,
  allocationMode: 'equal-weight-eligible-broad-etf',
})

export const decodeLastLiquidEtfPolicy = (input: unknown) =>
  Schema.decodeUnknownResult(
    LastLiquidEtfPolicySchema,
    strictParseOptions,
  )(input).pipe(Result.map((policy) => freezeEvidence(policy)))

export const lastLiquidEtfPolicyHash = (policy: LastLiquidEtfPolicy) => canonicalHashV1Result(policy)

export type LastLiquidEtfSessionRejectionReason =
  | 'INVALID_EQUITY'
  | 'MISSING_PRIOR_SESSION'
  | 'SHORTENED_SESSION_EXCLUDED'
  | 'P2_NOT_EXITED'
  | 'OUTSIDE_FINAL_INTERVAL_WINDOW'
  | 'INSUFFICIENT_HOLD_BEFORE_HARD_FLAT'
  | 'OPEN_POSITIONS_PRESENT'

export type LastLiquidEtfRejectionReason =
  | 'NON_CANDIDATE_CONTEXT_ONLY_EXCLUDED'
  | 'DUPLICATE_OBSERVATION'
  | 'INVALID_PRICE_INPUT'
  | 'ZERO_SIGNAL'
  | 'LIQUIDITY_UNAVAILABLE_OR_WIDE'
  | 'INELIGIBLE_CANDIDATE'
  | 'BELOW_MIN_NOTIONAL'
  | 'INVALID_PROTECTIVE_BRACKET'

export interface LastLiquidEtfSymbolObservation {
  readonly symbol: string
  readonly prevRegularClose: number | null
  readonly first30mClose: number | null
  readonly signalClose: number | null
  readonly observedQuote?: XenonObservedQuote | null
}

export interface LastLiquidEtfEvaluationInput {
  readonly policy?: LastLiquidEtfPolicy
  readonly riskMultiplier?: XenonRiskMultiplier
  readonly equityUsd: number
  readonly totalMinutes: number
  readonly minute: number
  readonly graceMinutes?: 0 | 1 | 2
  readonly hasPrevRegularSession: boolean
  readonly positions: readonly XenonOpenPosition[]
  readonly observations: readonly LastLiquidEtfSymbolObservation[]
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
}

export interface LastLiquidEtfPlannedOrder {
  readonly action: 'ENTER'
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly notionalUsd: number
  readonly notionalMicros: bigint
  readonly stopPrice: number
  readonly maxHoldMinutes: number
  readonly tag: typeof lastLiquidEtfOrderTag
  readonly r1Bps: number
  readonly bracketMicros: XenonProtectiveBracketMicros
}

export interface LastLiquidEtfSymbolDecision {
  readonly symbol: string
  readonly r1Bps: number | null
  readonly side: XenonOrderSide | null
  readonly admitted: boolean
  readonly rejectionReason: LastLiquidEtfRejectionReason | null
}

export interface LastLiquidEtfEvaluationResult {
  readonly orders: readonly LastLiquidEtfPlannedOrder[]
  readonly symbolDecisions: readonly LastLiquidEtfSymbolDecision[]
  readonly sessionRejectionReason: LastLiquidEtfSessionRejectionReason | null
  readonly effectiveHoldMinutes: number
}

export const effectiveLastLiquidEtfHoldMinutes = (input: {
  readonly effectiveMinute: number
  readonly totalMinutes: number
  readonly policy?: LastLiquidEtfPolicy
}): number => {
  const policy = input.policy ?? defaultLastLiquidEtfPolicy
  if (
    !Number.isInteger(input.effectiveMinute) ||
    !Number.isInteger(input.totalMinutes) ||
    input.totalMinutes < policy.minFullSessionMinutes
  ) {
    return 0
  }
  if (
    input.effectiveMinute < policy.signalMinute ||
    input.effectiveMinute > policy.signalMinute + policy.maxGraceMinutes
  ) {
    return 0
  }
  const exitMinute = xenonFlattenMinute(input.totalMinutes) - 2
  const remaining = exitMinute - input.effectiveMinute
  return remaining >= policy.minRemainingHoldMinutes ? Math.min(policy.maxHoldMinutes, remaining) : 0
}

const isPositiveFinite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const rejectSession = (
  reason: LastLiquidEtfSessionRejectionReason,
  observations: readonly LastLiquidEtfSymbolObservation[],
): LastLiquidEtfEvaluationResult => ({
  orders: [],
  symbolDecisions: observations.map((observation) => ({
    symbol: observation.symbol,
    r1Bps: null,
    side: null,
    admitted: false,
    rejectionReason: null,
  })),
  sessionRejectionReason: reason,
  effectiveHoldMinutes: 0,
})

/**
 * Pure, deterministic, strictly causal Gao, Han, Li & Zhou (JFE 2018) final-interval policy
 * over Bayn's existing broad ETF universe (`IWM`, `QQQ`; context-only `SPY` excluded).
 *
 * NOTE: Unwired from live Xenon/Jev/V60 execution because empirical evaluation falsified
 * profitability after realistic costs on both 2016-2023 DEV and 2024-2025 verification data.
 */
export const evaluateLastLiquidEtfPolicy = (input: LastLiquidEtfEvaluationInput): LastLiquidEtfEvaluationResult => {
  const policy = input.policy ?? defaultLastLiquidEtfPolicy
  const graceMinutes = input.graceMinutes ?? 0

  if (!Number.isFinite(input.equityUsd) || input.equityUsd <= 0) {
    return rejectSession('INVALID_EQUITY', input.observations)
  }
  if (!input.hasPrevRegularSession) {
    return rejectSession('MISSING_PRIOR_SESSION', input.observations)
  }
  if (!Number.isInteger(input.totalMinutes) || input.totalMinutes < policy.minFullSessionMinutes) {
    return rejectSession('SHORTENED_SESSION_EXCLUDED', input.observations)
  }
  if (!Number.isInteger(input.minute) || input.minute <= xenonP2ExitMinute(input.totalMinutes)) {
    return rejectSession('P2_NOT_EXITED', input.observations)
  }
  if (input.minute < policy.signalMinute || input.minute > policy.signalMinute + graceMinutes) {
    return rejectSession('OUTSIDE_FINAL_INTERVAL_WINDOW', input.observations)
  }
  const effectiveHoldMinutes = effectiveLastLiquidEtfHoldMinutes({
    effectiveMinute: input.minute,
    totalMinutes: input.totalMinutes,
    policy,
  })
  if (effectiveHoldMinutes <= 0) {
    return rejectSession('INSUFFICIENT_HOLD_BEFORE_HARD_FLAT', input.observations)
  }
  if (input.positions.length > 0) {
    return rejectSession('OPEN_POSITIONS_PRESENT', input.observations)
  }

  const candidateSet = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const symbolDecisions: LastLiquidEtfSymbolDecision[] = []
  interface EligibleCandidate {
    readonly symbol: string
    readonly side: XenonOrderSide
    readonly sideNum: 1 | -1
    readonly r1Bps: number
    readonly signalClose: number
  }
  const eligible: EligibleCandidate[] = []

  for (const obs of input.observations) {
    if (!candidateSet.has(obs.symbol)) {
      symbolDecisions.push({
        symbol: obs.symbol,
        r1Bps: null,
        side: null,
        admitted: false,
        rejectionReason: 'NON_CANDIDATE_CONTEXT_ONLY_EXCLUDED',
      })
      continue
    }
    if (seen.has(obs.symbol)) {
      symbolDecisions.push({
        symbol: obs.symbol,
        r1Bps: null,
        side: null,
        admitted: false,
        rejectionReason: 'DUPLICATE_OBSERVATION',
      })
      continue
    }
    seen.add(obs.symbol)

    if (
      !isPositiveFinite(obs.prevRegularClose) ||
      !isPositiveFinite(obs.first30mClose) ||
      !isPositiveFinite(obs.signalClose)
    ) {
      symbolDecisions.push({
        symbol: obs.symbol,
        r1Bps: null,
        side: null,
        admitted: false,
        rejectionReason: 'INVALID_PRICE_INPUT',
      })
      continue
    }

    const r1Bps = (obs.first30mClose / obs.prevRegularClose - 1) * 10_000
    if (!Number.isFinite(r1Bps) || r1Bps === 0) {
      symbolDecisions.push({
        symbol: obs.symbol,
        r1Bps: Number.isFinite(r1Bps) ? r1Bps : null,
        side: null,
        admitted: false,
        rejectionReason: 'ZERO_SIGNAL',
      })
      continue
    }

    const sideNum: 1 | -1 = r1Bps > 0 ? 1 : -1
    const side: XenonOrderSide = sideNum > 0 ? 'LONG' : 'SHORT'

    if (obs.observedQuote !== undefined) {
      const liq = observedSideLiquidity(obs.observedQuote, sideNum)
      if (
        liq === null ||
        liq.halfSpreadBps * 2 > policy.maxObservedSpreadBps ||
        liq.sideTobUsd < policy.minObservedSideTobUsd
      ) {
        symbolDecisions.push({
          symbol: obs.symbol,
          r1Bps,
          side,
          admitted: false,
          rejectionReason: 'LIQUIDITY_UNAVAILABLE_OR_WIDE',
        })
        continue
      }
    }

    if (input.eligibleCandidate !== undefined && !input.eligibleCandidate(obs.symbol, side)) {
      symbolDecisions.push({
        symbol: obs.symbol,
        r1Bps,
        side,
        admitted: false,
        rejectionReason: 'INELIGIBLE_CANDIDATE',
      })
      continue
    }

    eligible.push({ symbol: obs.symbol, side, sideNum, r1Bps, signalClose: obs.signalClose })
  }

  eligible.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const orders: LastLiquidEtfPlannedOrder[] = []
  if (eligible.length > 0) {
    const sizing = resolveXenonEffectiveSizingLimits(
      defaultXenonIntradayCorePolicy,
      input.riskMultiplier ?? XENON_BASE_RISK_MULTIPLIER,
    )
    const stopPct = policy.stopBps / 10_000
    const riskCap = ((sizing.riskBudgetBps / 10_000) * input.equityUsd) / stopPct
    const perLegTarget = sizing.etfCapUsd / eligible.length
    const legNotional = Math.min(perLegTarget, riskCap)

    for (const candidate of eligible) {
      if (legNotional < defaultXenonIntradayCorePolicy.minOrderNotionalUsd) {
        symbolDecisions.push({
          symbol: candidate.symbol,
          r1Bps: candidate.r1Bps,
          side: candidate.side,
          admitted: false,
          rejectionReason: 'BELOW_MIN_NOTIONAL',
        })
        continue
      }

      const bracketMicros = planXenonProtectiveBracket({
        symbol: candidate.symbol,
        side: candidate.side,
        refPriceMicros: usdToMicros(candidate.signalClose),
        stopBps: policy.stopBps,
        stopLimitSlippageBps: policy.protectiveStopLimitSlippageBps,
        entryLimitSlippageBps: policy.maximumEntryLimitSlippageBps,
      })
      if (bracketMicros === null) {
        symbolDecisions.push({
          symbol: candidate.symbol,
          r1Bps: candidate.r1Bps,
          side: candidate.side,
          admitted: false,
          rejectionReason: 'INVALID_PROTECTIVE_BRACKET',
        })
        continue
      }

      const roundedNotionalUsd = roundHalfToEven(legNotional, 2)
      const notionalMicros = BigInt(Math.round(roundedNotionalUsd * 100)) * CENT_MICROS
      const stopPrice = roundHalfToEven(candidate.signalClose * (1 - candidate.sideNum * stopPct), 4)
      orders.push({
        action: 'ENTER',
        symbol: candidate.symbol,
        side: candidate.side,
        notionalUsd: roundedNotionalUsd,
        notionalMicros,
        stopPrice,
        maxHoldMinutes: effectiveHoldMinutes,
        tag: lastLiquidEtfOrderTag,
        r1Bps: candidate.r1Bps,
        bracketMicros,
      })
      symbolDecisions.push({
        symbol: candidate.symbol,
        r1Bps: candidate.r1Bps,
        side: candidate.side,
        admitted: true,
        rejectionReason: null,
      })
    }
  }

  symbolDecisions.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  return {
    orders,
    symbolDecisions,
    sessionRejectionReason: null,
    effectiveHoldMinutes,
  }
}

export interface LastLiquidEtfOutcomeInput {
  readonly side: XenonOrderSide
  readonly entryOpenPrice: number
  readonly exitOpenPrice: number
  readonly roundTripCostBps: number
  readonly signalClosePrice?: number
  readonly maxEntryCollarBps?: number
  readonly intervalHigh?: number
  readonly intervalLow?: number
  readonly stopBps?: number
  readonly stopLimitSlippageBps?: number
}

export interface LastLiquidEtfOutcomeResult {
  readonly filled: boolean
  readonly stopped: boolean
  readonly grossBps: number
  readonly netBps: number
  readonly breakEvenRoundTripBps: number
}

/**
 * Pure causal outcome evaluator supporting entry-collar runaway misses and protective stop-limit breaches.
 */
export const evaluateLastLiquidEtfOutcome = (input: LastLiquidEtfOutcomeInput): LastLiquidEtfOutcomeResult => {
  const sideNum: 1 | -1 = input.side === 'LONG' ? 1 : -1
  if (
    !isPositiveFinite(input.entryOpenPrice) ||
    !isPositiveFinite(input.exitOpenPrice) ||
    !Number.isFinite(input.roundTripCostBps) ||
    input.roundTripCostBps < 0
  ) {
    return { filled: false, stopped: false, grossBps: 0, netBps: 0, breakEvenRoundTripBps: 0 }
  }

  const maxEntryCollarBps = input.maxEntryCollarBps ?? defaultLastLiquidEtfPolicy.maximumEntryLimitSlippageBps
  if (input.signalClosePrice !== undefined) {
    if (!isPositiveFinite(input.signalClosePrice)) {
      return { filled: false, stopped: false, grossBps: 0, netBps: 0, breakEvenRoundTripBps: 0 }
    }
    const favorableDriftBps = sideNum * (input.entryOpenPrice / input.signalClosePrice - 1) * 10_000
    if (favorableDriftBps > maxEntryCollarBps) {
      return { filled: false, stopped: false, grossBps: 0, netBps: 0, breakEvenRoundTripBps: 0 }
    }
  }

  const stopBps = input.stopBps ?? defaultLastLiquidEtfPolicy.stopBps
  const stopLimitSlippageBps = input.stopLimitSlippageBps ?? defaultLastLiquidEtfPolicy.protectiveStopLimitSlippageBps
  const stopped =
    sideNum === 1
      ? input.intervalLow !== undefined &&
        Number.isFinite(input.intervalLow) &&
        input.intervalLow <= input.entryOpenPrice * (1 - stopBps / 10_000)
      : input.intervalHigh !== undefined &&
        Number.isFinite(input.intervalHigh) &&
        input.intervalHigh >= input.entryOpenPrice * (1 + stopBps / 10_000)

  const grossBps = stopped
    ? -(stopBps + stopLimitSlippageBps)
    : sideNum * (input.exitOpenPrice / input.entryOpenPrice - 1) * 10_000

  return {
    filled: true,
    stopped,
    grossBps,
    netBps: grossBps - input.roundTripCostBps,
    breakEvenRoundTripBps: grossBps,
  }
}
