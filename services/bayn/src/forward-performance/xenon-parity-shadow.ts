import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import {
  evaluateXenonMatureGivebackExit,
  evaluateXenonWinnerHoldExtension,
  isXenonDirectionalWinnerHoldTag,
  xenonDirectionalWinnerHoldPolicyHash,
  xenonMatureGivebackPolicyHash,
} from '../jev/exit-economics'
import {
  allocateXenonMarginalBasket,
  cashHurdledXenonMarginalAllocationPolicy,
  defaultXenonMarginalAllocationPolicy,
  xenonMarginalAllocationPolicyHash,
  type XenonMarginalAllocationPolicy,
} from '../jev/xenon-allocation'
import { portfolioRiskClusterForSymbol } from '../jev/portfolio-risk-allocator'
import {
  defaultSessionReentryPolicyHash,
  evaluateSessionReentryGate,
  type SessionClosedRoundTrip,
} from '../jev/session-reentry-policy'
import { v52CandidateSymbols } from '../jev/v47-equity-policy'
import {
  defaultV59RollingOpportunityGatePolicy,
  evaluateV59RollingOpportunityGate,
  retireRollingV59OpportunityGatePolicy,
  retireRollingV59OpportunityGatePolicyHash,
  strongRollingV59OpportunityGatePolicy,
  strongRollingV59OpportunityGatePolicyHash,
  type V59RollingOpportunityGatePolicy,
} from '../jev/v59-rolling-opportunity-gate'
import { v59P2SingleLegSelectionPolicyHash, type V59P2ConcentrationPolicy } from '../jev/v59-xenon-features'
import { applyV59BasketHedgePolicy } from '../jev/v59-xenon-filter'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import { isUtcSourceTimestamp } from '../schemas'
import { calculateSessionFees, type FeeInput } from '../strategy/execution-model/fees'
import { intradayExecutionModel } from '../strategy/intraday-market'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import {
  XenonIntradayCorePlanner,
  type XenonHistorySnapshot,
  type XenonOpenPosition,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'

const BPS_SCALE = 10_000n
const PRICE_MICROS_SCALE = 1_000_000n
const GRACE_WINDOW_MINUTES = 2
const MINUTE_MS = 60_000
const DEFAULT_MIN_PAIRED_SESSIONS = 5

export const defaultXenonParitySymbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

export interface XenonMinuteBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
}

export interface XenonLiveLegObservation {
  readonly entryId: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly filledShares: number
  readonly entryVwapMicros: string | null
  readonly exitVwapMicros: string | null
  readonly netPnlMicros: string | null
  readonly feesMicros: string
  readonly signalMicros: string | null
  readonly signalMinute?: number | null
}

export interface XenonLiveSkipObservation {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string | null
  readonly reason: string
  readonly signalMinute?: number | null
}

export interface XenonV59JevEvaluationObservation {
  readonly id: string
  readonly decisionStatus: 'PLANNED' | 'BLOCKED' | 'NO_TRADE'
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly admissionMode: 'VETO_ONLY' | 'CONVICTION'
  readonly usable: boolean
  readonly activeAdmitted: boolean
  readonly activeReason: string | null
  readonly convictionAdmitted: boolean
  readonly convictionReason: string | null
  readonly basketDroppedReason: string | null
  readonly signalMinute: number | null
  readonly barCloseAt?: string | null
  readonly decidedAt?: string | null
  readonly decisionDelayMs?: number | null
}

export interface XenonLiveEvidenceHealth {
  readonly unverifiedDecisions: number
  readonly noAdmissibleCut: number
  readonly controllerPasses: number
}

export interface XenonParityInput {
  readonly sessionDate: string
  readonly totalMinutes: 210 | 390
  readonly openingEquityMicros: string
  readonly sessionOpenAt?: string | null
  readonly symbols?: readonly XenonSymbolMeta[]
  readonly priorHistory: XenonHistorySnapshot
  readonly prevDayClose?: readonly (number | null)[] | null
  readonly prevDayRangeBps?: readonly (number | null)[] | null
  readonly minuteBarsBySymbol: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>
  /** Optional execution/mark bars (e.g. post-embargo Consolidated SIP 1m) decoupled from signal bars. */
  readonly executionMinuteBarsBySymbol?: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>
  /** Provenance label for signal bars (defaults to `'iex'`). */
  readonly signalFeed?: 'iex' | 'sip'
  /** Provenance label for execution/mark bars (defaults to `'sip'` when `executionMinuteBarsBySymbol` is supplied, else `signalFeed`). */
  readonly executionFeed?: 'iex' | 'sip'
  /** Adverse slippage applied per side in basis points (e.g. 0 = frictionless, 2 = friction-parity). */
  readonly slippageBps: number
  /** Optional fee rate applied per side in basis points (defaults to 0 for commission-free equities). */
  readonly feeBpsPerSide?: number
  /** Protocol version bound to this session (defaults to v58 unless Jev evaluations are present). */
  readonly protocolSchemaVersion?: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  /** Enable rolling v59 P2_MID checkpoints (m = 45..315 for 390m, 45..165 for 210m). */
  readonly rollingEntries?: boolean
  /** When true and feeBpsPerSide === 0, apply matched-date SEC/TAF/CAT regulatory equity fees. */
  readonly applyRegulatoryFees?: boolean
  readonly liveLegs: readonly XenonLiveLegObservation[]
  readonly liveSkips?: readonly XenonLiveSkipObservation[]
  readonly jevEvaluations?: readonly XenonV59JevEvaluationObservation[]
  readonly liveEvidence?: XenonLiveEvidenceHealth
}

export interface XenonTheoreticalLeg {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly signalMinute: number
  readonly entryMinute: number
  readonly entryPriceSource: 'NEXT_OPEN'
  readonly exitMinute: number
  readonly exitReason: 'STOP' | 'MAX_HOLD' | 'MATURE_GIVEBACK' | 'F3_W1B_DROP' | 'P2_EXIT' | 'EOD_FLATTEN'
  readonly shares: string
  readonly entryPriceMicros: string
  readonly signalPriceMicros: string | null
  readonly entryVsSignalBps: number | null
  readonly exitPriceMicros: string
  readonly exitBenchmarkMicros: string
  readonly exitVsBenchmarkBps: number | null
  readonly roundTripBps: number | null
  readonly grossPnlMicros: string
  readonly feesMicros: string
  readonly netPnlMicros: string
  readonly notionalMicros: string
}

export type XenonV59CandidateDisposition =
  | 'APPROVED'
  | 'VETOED'
  | 'BASKET_DROPPED'
  | 'JEV_UNAVAILABLE'
  | 'NOT_EVALUATED_PRE_FILTER'
  | 'NOT_EVALUATED_PATH_DIVERGENT'
  | 'NOT_EVALUATED_UNATTRIBUTED'

export interface XenonParityLegComparison {
  readonly key: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly signalMinute: number | null
  readonly matchStatus: 'MATCHED' | 'MISSED' | 'EXTRA_LIVE'
  readonly skipReason: string | null
  readonly v59Disposition: XenonV59CandidateDisposition | null
  readonly theoreticalNetPnlMicros: string | null
  readonly liveNetPnlMicros: string | null
  readonly entrySlippageShortfallMicros: string | null
  readonly exitParityShortfallMicros: string | null
}

export interface XenonV59ReentryParity {
  readonly policyHash: string
  readonly reentryBlockedCount: number
  readonly reentryBlockedByReason: Readonly<Record<string, number>>
  readonly coverageGaps: readonly string[]
  readonly trajectoryLegCount: number
  readonly trajectoryGrossPnlMicros: string
  readonly trajectoryFeesMicros: string
  readonly trajectoryNetPnlMicros: string
  readonly trajectoryNotionalMicros: string
  readonly vsApprovedNetPnlMicros: string
  readonly trajectoryLegs: readonly XenonTheoreticalLeg[]
}

export type XenonGapCategory =
  | 'MARKET_DATA_ACTIVE'
  | 'MARKET_DATA_EXECUTION'
  | 'MARKET_DATA_DECISION'
  | 'MARKET_DATA_OPENING'
  | 'PRIOR_HISTORY'
  | 'JEV_TIMING'
  | 'JEV_COVERAGE'
  | 'LIVE_EVIDENCE'
  | 'OTHER'

export type XenonGapBottleneck =
  | 'NONE'
  | 'ACTIVE_EXECUTION_BARS'
  | 'SIGNAL_DECISION_BARS'
  | 'OPENING_BARS'
  | 'PRIOR_HISTORY'
  | 'JEV_EVALUATION_TIMING'
  | 'JEV_EVALUATION_COVERAGE'
  | 'LIVE_EVIDENCE'
  | 'MIXED_OR_OTHER'

export interface XenonCoverageGapAttribution {
  readonly totalGaps: number
  readonly primaryBottleneck: XenonGapBottleneck
  readonly byCategory: Readonly<Record<string, number>>
  readonly byReason: Readonly<Record<string, number>>
  readonly bySymbol: Readonly<Record<string, number>>
  readonly topSymbols: readonly { readonly symbol: string; readonly count: number }[]
}

export interface XenonFeedBarCoverage {
  readonly feed: 'iex' | 'sip'
  readonly expectedBars: number
  readonly observedBars: number
  readonly missingBars: number
  readonly completeSymbols: number
  readonly totalSymbols: number
  readonly worstSymbols: readonly { readonly symbol: string; readonly missingBars: number }[]
}

export interface XenonMarketDataCoverage {
  readonly signal: XenonFeedBarCoverage
  readonly execution: XenonFeedBarCoverage
}

export interface XenonV59ApprovalParity {
  readonly sessionClassification:
    | 'MEASURED_ACTIVE'
    | 'MEASURED_NO_TRADE_V59_BLOCKED'
    | 'CLEAN_NO_SIGNAL'
    | 'PARTIAL_COVERAGE'
  readonly pairedEvidenceStatus: 'MEASURED' | 'NO_EVALUATED_CANDIDATES' | 'PARTIAL_OR_UNVERIFIED'
  readonly deterministicCandidateCount: number
  readonly evaluatedCandidateCount: number
  readonly usableEvaluatedCount: number
  readonly approvedCount: number
  readonly approvedAndLiveFilledCount: number
  readonly approvedButLiveMissedCount: number
  readonly vetoedCount: number
  readonly basketDroppedCount: number
  readonly jevUnavailableCount: number
  readonly preFilterBlockedCount: number
  readonly unattributedMissedCount: number
  readonly unmatchedJevEvaluationCount: number
  readonly evaluationCoverageRatio: number | null
  readonly usableEvaluationRatio: number | null
  readonly evaluatedDeterministicNetPnlMicros: string
  readonly approvedTheoreticalNetPnlMicros: string
  readonly vetoedTheoreticalNetPnlMicros: string
  readonly basketDroppedTheoreticalNetPnlMicros: string
  readonly jevUnavailableTheoreticalNetPnlMicros: string
  readonly preFilterBlockedTheoreticalNetPnlMicros: string
  readonly unattributedMissedTheoreticalNetPnlMicros: string
  readonly pairedApprovalIncrementalNetPnlMicros: string
  readonly pairedApprovalIncrementalBps: number | null
  readonly approvedExecutionShortfallMicros: string | null
  readonly convictionAdmittedCount: number
  readonly convictionTheoreticalNetPnlMicros: string
  readonly convictionVsDeterministicIncrementalNetPnlMicros: string
  readonly convictionVsActiveIncrementalNetPnlMicros: string
  readonly v59GatedCoverageGaps: readonly string[]
  readonly v59GatedGapAttribution: XenonCoverageGapAttribution
  readonly v59GatedTrajectoryLegCount: number
  readonly v59GatedTrajectoryGrossPnlMicros: string
  readonly v59GatedTrajectoryFeesMicros: string
  readonly v59GatedTrajectoryNetPnlMicros: string
  readonly v59GatedTrajectoryNotionalMicros: string
  readonly v59GatedTrajectoryVsDeterministicNetPnlMicros: string
  readonly v59GatedTrajectoryLegs: readonly XenonTheoreticalLeg[]
  readonly v59ReentryParity?: XenonV59ReentryParity
}

export interface XenonParityShadowReceipt {
  readonly schemaVersion: 'bayn.xenon-parity-shadow.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly sessionDate: string
  readonly variant: 'v2d_2phase'
  readonly protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  readonly rollingEntries: boolean
  readonly slippageBps: number
  readonly feeBpsPerSide: number
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly theoreticalLegCount: number
  readonly liveLegCount: number
  readonly matchedLegCount: number
  readonly missedLegCount: number
  readonly extraLiveLegCount: number
  readonly coverageGaps: readonly string[]
  readonly gapAttribution: XenonCoverageGapAttribution
  readonly marketDataCoverage: XenonMarketDataCoverage
  readonly theoreticalGrossPnlMicros: string
  readonly theoreticalFeesMicros: string
  readonly theoreticalNetPnlMicros: string
  readonly theoreticalNotionalMicros: string
  readonly liveNetPnlMicros: string | null
  readonly totalShortfallMicros: string | null
  readonly entrySlippageShortfallMicros: string
  readonly exitParityShortfallMicros: string
  readonly missedLegOpportunityMicros: string
  readonly extraLiveLegPnlMicros: string
  readonly missedByReason: Readonly<Record<string, string>>
  readonly missedByTag: Readonly<Record<string, string>>
  readonly theoreticalLegs: readonly XenonTheoreticalLeg[]
  readonly comparisons: readonly XenonParityLegComparison[]
  readonly v59ApprovalParity: XenonV59ApprovalParity | null
  readonly contentHash: string
}

export const xenonV59CausalControlChallengerId = 'xenon-v59-jev-approved-causal-control' as const
export const xenonV59P2SingleLegChallengerId = 'xenon-v59-jev-p2-single-leg-shadow' as const
export const xenonV59WinnerHoldChallengerId = 'xenon-v59-jev-winner-hold-shadow' as const
export const xenonV59WinnerProtectChallengerId = 'xenon-v59-jev-winner-protect-shadow' as const
export const xenonV59P2SingleLegWinnerHoldChallengerId = 'xenon-v59-jev-p2-single-leg-winner-hold-shadow' as const
export const xenonV59StrongRollingChallengerId = 'xenon-v59-jev-strong-rolling-1x-shadow' as const
export const xenonV59StrongRollingWinnerProtectChallengerId =
  'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow' as const
export const xenonV59RetireRollingWinnerProtectChallengerId =
  'xenon-v59-jev-retire-rolling-winner-protect-shadow' as const
export const xenonV59AllocEdgePureChallengerId = 'xenon-v59-jev-alloc-edge-pure-shadow' as const
export const xenonV59AllocEdgeCashHurdledChallengerId = 'xenon-v59-jev-alloc-edge-cash-shadow' as const
export const xenonV59ReentryGatedChallengerId = 'xenon-v59-jev-reentry-gated-parity' as const

export interface XenonShadowChallengerReceipt {
  readonly schemaVersion: 'bayn.shadow-challenger-session.v1'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly challengerId:
    | 'xenon-v2d-theoretical-parity'
    | 'xenon-v59-jev-approved-parity'
    | 'xenon-v59-jev-approved-causal-control'
    | 'xenon-v59-jev-p2-single-leg-shadow'
    | 'xenon-v59-jev-winner-hold-shadow'
    | 'xenon-v59-jev-winner-protect-shadow'
    | 'xenon-v59-jev-p2-single-leg-winner-hold-shadow'
    | 'xenon-v59-jev-strong-rolling-1x-shadow'
    | 'xenon-v59-jev-strong-rolling-1x-winner-protect-shadow'
    | 'xenon-v59-jev-retire-rolling-winner-protect-shadow'
    | 'xenon-v59-jev-alloc-edge-pure-shadow'
    | 'xenon-v59-jev-alloc-edge-cash-shadow'
    | 'xenon-v59-jev-reentry-gated-parity'
  readonly strategyName: 'xenon-intraday-core'
  readonly protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59'
  readonly sessionDate: string
  readonly status: 'MEASURED' | 'NO_FILLS' | 'INCOMPLETE'
  readonly entries: number
  readonly fills: number
  readonly grossPnlMicros: string | null
  readonly feesMicros: string
  readonly netPnlMicros: string | null
  readonly tradedNotionalMicros: string
  readonly entryFillRate: number | null
  readonly entryVsSignalMedianBps: number | null
  readonly entryVsReferenceMedianBps: number | null
  readonly roundTrip: {
    readonly samples: number
    readonly meanBps: number | null
    readonly medianBps: number | null
  }
  readonly contentHash: string
}

export interface XenonV59PairedEvidenceSummary {
  readonly schemaVersion: 'bayn.xenon-v59-paired-evidence.v2'
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly minPairedSessions: number
  readonly totalSessions: number
  readonly pairedMeasuredSessions: number
  readonly pairedMeasuredSessionsSinceLastGap: number
  readonly verdictBasis: 'REPRICED_FIXED_FILLS'
  readonly cleanNoSignalSessions: number
  readonly v59BlockedNoTradeSessions: number
  readonly partialOrIncompleteSessions: number
  readonly positiveIncrementalSessions: number
  readonly negativeIncrementalSessions: number
  readonly flatIncrementalSessions: number
  readonly cumulativeEvaluatedDeterministicNetPnlMicros: string
  readonly cumulativeApprovedTheoreticalNetPnlMicros: string
  readonly cumulativePairedIncrementalNetPnlMicros: string
  readonly cumulativeVetoedTheoreticalNetPnlMicros: string
  readonly cumulativeBasketDroppedTheoreticalNetPnlMicros: string
  readonly cumulativeJevUnavailableTheoreticalNetPnlMicros: string
  readonly cumulativePreFilterBlockedTheoreticalNetPnlMicros: string
  readonly cumulativeUnattributedMissedTheoreticalNetPnlMicros: string
  readonly cumulativeConvictionVsDeterministicIncrementalNetPnlMicros: string
  readonly cumulativeConvictionVsActiveIncrementalNetPnlMicros: string
  readonly cumulativeV59GatedTrajectoryNetPnlMicros: string
  readonly cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros: string
  readonly meanDailyPairedIncrementalBps: number | null
  readonly concentration: {
    readonly repricedIncrementalNetPnlMicros: string
    readonly incrementalExcludingTopVetoMicros: string | null
    readonly distinctContributingSymbols: number
    readonly topSymbol: string | null
    readonly topSymbolIncrementalMicros: string | null
    readonly topSymbolShareOfIncremental: number | null
    readonly incrementalExcludingTopSymbolMicros: string | null
    readonly incrementalExcludingBestSessionMicros: string | null
  }
  readonly gatedConcentration: {
    readonly distinctContributingSymbols: number
    readonly topSymbol: string | null
    readonly deltaExcludingTopVetoMicros: string | null
    readonly topSymbolDeltaMicros: string | null
    readonly topSymbolShareOfDelta: number | null
    readonly deltaExcludingTopSymbolMicros: string | null
    readonly deltaExcludingBestSessionMicros: string | null
  }
  readonly verdict: 'INSUFFICIENT_PAIRED_EVIDENCE' | 'NEGATIVE_OR_ZERO_INCREMENTAL_EDGE' | 'POSITIVE_INCREMENTAL_EDGE'
  readonly contentHash: string
}

export type XenonParityError = { readonly _tag: 'XenonParityError'; readonly message: string }

const toMicros = (price: number): bigint => BigInt(Math.max(1, Math.round(price * 1_000_000)))

const applyAdverseSlippage = (priceMicros: bigint, buy: boolean, slippageBps: number): bigint => {
  if (slippageBps <= 0) return priceMicros
  const slip = BigInt(Math.round(slippageBps * 100))
  const scale = BPS_SCALE * 100n
  return buy ? (priceMicros * (scale + slip) + scale - 1n) / scale : (priceMicros * (scale - slip)) / scale
}

const computeSideFeeMicros = (notionalMicros: bigint, feeBpsPerSide: number): bigint => {
  if (feeBpsPerSide <= 0 || notionalMicros <= 0n) return 0n
  const feeScaled = BigInt(Math.round(feeBpsPerSide * 100))
  const scale = BPS_SCALE * 100n
  return (notionalMicros * feeScaled + scale - 1n) / scale
}

const legKey = (symbol: string, side: 'LONG' | 'SHORT', tag: string) => `${symbol}|${side}|${tag}`

const symbolBearingGapReasons = new Set<string>([
  'MISSING_ACTIVE_BAR',
  'MISSING_ENTRY_BAR',
  'MISSING_EXIT_BAR',
  'MISSING_FLATTEN_BAR',
  'MISSING_WINNER_HOLD_DECISION_BAR',
  'MISSING_MATURE_GIVEBACK_DECISION_BAR',
  'EXIT_CLOSE_FALLBACK',
  'FORCE_CLOSE_EOD',
  'UNCLOSED_POSITION',
  'MISSING_DECISION_BAR',
  'MISSING_OPENING_BAR',
  'CONFLICTING_JEV_EVALUATIONS',
  'GATED_MISSING_JEV_EVALUATION',
])

const classifyGapReason = (reason: string): XenonGapCategory => {
  if (reason === 'MISSING_ACTIVE_BAR') return 'MARKET_DATA_ACTIVE'
  if (
    reason === 'MISSING_ENTRY_BAR' ||
    reason === 'MISSING_EXIT_BAR' ||
    reason === 'MISSING_FLATTEN_BAR' ||
    reason === 'MISSING_WINNER_HOLD_DECISION_BAR' ||
    reason === 'MISSING_MATURE_GIVEBACK_DECISION_BAR' ||
    reason === 'EXIT_CLOSE_FALLBACK' ||
    reason === 'FORCE_CLOSE_EOD' ||
    reason === 'UNCLOSED_POSITION'
  ) {
    return 'MARKET_DATA_EXECUTION'
  }
  if (reason === 'MISSING_DECISION_BAR') return 'MARKET_DATA_DECISION'
  if (reason === 'MISSING_OPENING_BAR') return 'MARKET_DATA_OPENING'
  if (reason === 'INCOMPLETE_PRIOR_HISTORY') return 'PRIOR_HISTORY'
  if (
    reason === 'UNTIMED_JEV_EVALUATION' ||
    reason === 'INVALID_JEV_DECISION_TIME' ||
    reason === 'LATE_JEV_APPROVAL' ||
    reason === 'LATE_JEV_DECISION' ||
    reason === 'CONFLICTING_JEV_EVALUATIONS'
  ) {
    return 'JEV_TIMING'
  }
  if (
    reason === 'GATED_MISSING_JEV_EVALUATION' ||
    reason === 'GATED_JEV_UNAVAILABLE' ||
    reason === 'GATED_INCOHERENT_F1_BASKET' ||
    reason.startsWith('GATED_REENTRY_')
  ) {
    return 'JEV_COVERAGE'
  }
  if (
    reason === 'LIVE_UNVERIFIED_DECISIONS' ||
    reason === 'LIVE_NO_ADMISSIBLE_CUT' ||
    reason === 'NO_LIVE_CONTROLLER_PASSES' ||
    reason === 'UNTIMED_LIVE_LEG'
  ) {
    return 'LIVE_EVIDENCE'
  }
  return 'OTHER'
}

const sortCountMap = (counts: ReadonlyMap<string, number>): Readonly<Record<string, number>> =>
  Object.fromEntries([...counts.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)))

/**
 * Classifies deduplicated Xenon parity coverage gaps into actionable categories,
 * reasons, symbols (excluding non-symbol evaluation/leg IDs), and the primary bottleneck.
 */
export const summarizeXenonCoverageGaps = (gaps: readonly string[]): XenonCoverageGapAttribution => {
  const uniqueGaps = [...new Set(gaps)].sort(compareCodePoint)
  const byCategoryMap = new Map<XenonGapCategory, number>()
  const byReasonMap = new Map<string, number>()
  const bySymbolMap = new Map<string, number>()

  for (const gap of uniqueGaps) {
    const parts = gap.split(':')
    const reason = parts[0] ?? gap
    const category = classifyGapReason(reason)
    byCategoryMap.set(category, (byCategoryMap.get(category) ?? 0) + 1)
    byReasonMap.set(reason, (byReasonMap.get(reason) ?? 0) + 1)
    const hasSymbol = symbolBearingGapReasons.has(reason) || reason.startsWith('GATED_REENTRY_')
    const symbol = hasSymbol ? parts[1] : undefined
    if (symbol !== undefined && symbol.length > 0) {
      bySymbolMap.set(symbol, (bySymbolMap.get(symbol) ?? 0) + 1)
    }
  }

  let primaryBottleneck: XenonGapBottleneck = 'NONE'
  if (uniqueGaps.length > 0) {
    const activeExec =
      (byCategoryMap.get('MARKET_DATA_ACTIVE') ?? 0) + (byCategoryMap.get('MARKET_DATA_EXECUTION') ?? 0)
    const candidates: readonly (readonly [XenonGapBottleneck, number])[] = [
      ['ACTIVE_EXECUTION_BARS', activeExec],
      ['SIGNAL_DECISION_BARS', byCategoryMap.get('MARKET_DATA_DECISION') ?? 0],
      ['OPENING_BARS', byCategoryMap.get('MARKET_DATA_OPENING') ?? 0],
      ['PRIOR_HISTORY', byCategoryMap.get('PRIOR_HISTORY') ?? 0],
      ['JEV_EVALUATION_TIMING', byCategoryMap.get('JEV_TIMING') ?? 0],
      ['JEV_EVALUATION_COVERAGE', byCategoryMap.get('JEV_COVERAGE') ?? 0],
      ['LIVE_EVIDENCE', byCategoryMap.get('LIVE_EVIDENCE') ?? 0],
      ['MIXED_OR_OTHER', byCategoryMap.get('OTHER') ?? 0],
    ]
    let maxCount = -1
    for (const [bottleneck, count] of candidates) {
      if (count > maxCount) {
        maxCount = count
        primaryBottleneck = bottleneck
      }
    }
  }

  const topSymbols = [...bySymbolMap.entries()]
    .toSorted((a, b) => (b[1] !== a[1] ? b[1] - a[1] : compareCodePoint(a[0], b[0])))
    .slice(0, 5)
    .map(([symbol, count]) => ({ symbol, count }))

  return {
    totalGaps: uniqueGaps.length,
    primaryBottleneck,
    byCategory: sortCountMap(byCategoryMap),
    byReason: sortCountMap(byReasonMap),
    bySymbol: sortCountMap(bySymbolMap),
    topSymbols,
  }
}

export const summarizeFeedBarCoverage = (
  barsBySymbol: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>,
  symbols: readonly XenonSymbolMeta[],
  totalMinutes: number,
  feed: 'iex' | 'sip',
): XenonFeedBarCoverage => {
  const expectedBars = symbols.length * totalMinutes
  let observedBars = 0
  let completeSymbols = 0
  const missingBySymbol: { readonly symbol: string; readonly missingBars: number }[] = []

  for (const meta of symbols) {
    const row = barsBySymbol[meta.symbol]
    let symObserved = 0
    for (let m = 0; m < totalMinutes; m += 1) {
      if (finitePositive(row?.[m]?.close)) symObserved += 1
    }
    observedBars += symObserved
    const symMissing = totalMinutes - symObserved
    if (symMissing === 0) completeSymbols += 1
    else missingBySymbol.push({ symbol: meta.symbol, missingBars: symMissing })
  }

  const worstSymbols = missingBySymbol
    .toSorted((a, b) =>
      b.missingBars !== a.missingBars ? b.missingBars - a.missingBars : compareCodePoint(a.symbol, b.symbol),
    )
    .slice(0, 5)

  return {
    feed,
    expectedBars,
    observedBars,
    missingBars: expectedBars - observedBars,
    completeSymbols,
    totalSymbols: symbols.length,
    worstSymbols,
  }
}

type PendingExitReason = 'MAX_HOLD' | 'MATURE_GIVEBACK' | 'F3_W1B_DROP' | 'P2_EXIT' | 'EOD_FLATTEN'

interface PendingSimEntry {
  readonly order: XenonPlannedEnterOrder
  readonly signalMinute: number
  readonly entryMinute: number
  readonly shares: bigint
  readonly signalPriceMicros: bigint | null
}

interface ActiveSimPosition extends PendingSimEntry {
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly peakCompletedCloseMicros: bigint
  readonly exitDeadlineMinute: number
  readonly winnerExtended: boolean
  readonly pendingExitReason: PendingExitReason | null
  readonly pendingExitBenchmarkMicros: bigint | null
}

// Fix whole shares at the planned limit. A later bar can change the mark, never the submitted quantity.
const plannedShares = (order: XenonPlannedEnterOrder): bigint =>
  order.notionalMicros / order.bracketMicros.entryLimitPriceMicros

const regulatoryFill = (symbol: string, side: 'buy' | 'sell', shares: bigint, price: bigint): FeeInput => ({
  symbol,
  side,
  quantityAtoms: shares * quantityScale,
  notionalMicros: shares * price,
})

const regulatoryFees = (fills: readonly FeeInput[], date: string): Result.Result<bigint, XenonParityError> => {
  const fees = calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, date)
  return Result.isFailure(fees)
    ? Result.fail({
        _tag: 'XenonParityError',
        message: `Failed to compute regulatory fees on ${date}: ${fees.failure._tag}`,
      })
    : Result.succeed(fees.success.totalMicros)
}

// Each trajectory owns its fills. Charge the marginal session fee when a fill occurs,
// so reentry sees the final net of each closed leg without looking ahead.
const createTrajectoryFees = (date: string | null, bps: number) => {
  const fills: FeeInput[] = []
  let charged = 0n
  const entryFees = new Map<string, bigint>()
  const charge = (position: ActiveSimPosition, isEntry: boolean, price: bigint) => {
    if (date === null) return Result.succeed(computeSideFeeMicros(position.shares * price, bps))
    const buy = (position.order.side === 'LONG') === isEntry
    fills.push(regulatoryFill(position.order.symbol, buy ? 'buy' : 'sell', position.shares, price))
    const total = regulatoryFees(fills, date)
    if (Result.isFailure(total)) return Result.fail(total.failure)
    const delta = total.success - charged
    charged = total.success
    return Result.succeed(delta)
  }
  return {
    enter: (position: ActiveSimPosition) => {
      const fee = charge(position, true, position.entryPriceMicros)
      if (Result.isSuccess(fee)) entryFees.set(position.order.symbol, fee.success)
      return fee
    },
    close: (position: ActiveSimPosition, exitPrice: bigint): Result.Result<bigint, XenonParityError> => {
      const entry = entryFees.get(position.order.symbol)
      if (entry === undefined) {
        return Result.fail({ _tag: 'XenonParityError', message: `Missing entry fee for ${position.order.symbol}` })
      }
      entryFees.delete(position.order.symbol)
      return Result.map(charge(position, false, exitPrice), (exit) => entry + exit)
    },
  }
}

const closeSimPosition = (
  position: ActiveSimPosition,
  exitMinute: number,
  rawExitPriceMicros: bigint,
  exitBenchmarkMicros: bigint,
  exitReason: XenonTheoreticalLeg['exitReason'],
  slippageBps: number,
  fees: ReturnType<typeof createTrajectoryFees>,
): Result.Result<XenonTheoreticalLeg, XenonParityError> => {
  const isLong = position.order.side === 'LONG'
  const exitPriceMicros = applyAdverseSlippage(rawExitPriceMicros, !isLong, slippageBps)
  const entryNotionalMicros = position.shares * position.entryPriceMicros
  const exitNotionalMicros = position.shares * exitPriceMicros
  const grossPnlMicros = isLong
    ? (exitPriceMicros - position.entryPriceMicros) * position.shares
    : (position.entryPriceMicros - exitPriceMicros) * position.shares

  const fee = fees.close(position, exitPriceMicros)
  if (Result.isFailure(fee)) return Result.fail(fee.failure)
  const feesMicros = fee.success
  const netPnlMicros = grossPnlMicros - feesMicros
  const entryVsSignalBpsRaw =
    position.signalPriceMicros !== null && position.signalPriceMicros > 0n
      ? (((isLong ? 1 : -1) * Number(position.entryPriceMicros - position.signalPriceMicros)) /
          Number(position.signalPriceMicros)) *
        10_000
      : null
  const exitVsBenchmarkBpsRaw =
    exitBenchmarkMicros > 0n
      ? (((isLong ? -1 : 1) * Number(exitPriceMicros - exitBenchmarkMicros)) / Number(exitBenchmarkMicros)) * 10_000
      : null
  const roundTripBpsRaw =
    entryVsSignalBpsRaw !== null && exitVsBenchmarkBpsRaw !== null ? entryVsSignalBpsRaw + exitVsBenchmarkBpsRaw : null
  return Result.succeed({
    symbol: position.order.symbol,
    side: position.order.side,
    tag: position.order.tag,
    signalMinute: position.signalMinute,
    entryMinute: position.entryMinute,
    entryPriceSource: 'NEXT_OPEN',
    exitMinute,
    exitReason,
    shares: position.shares.toString(),
    entryPriceMicros: position.entryPriceMicros.toString(),
    signalPriceMicros: position.signalPriceMicros?.toString() ?? null,
    entryVsSignalBps: entryVsSignalBpsRaw === null ? null : Number(entryVsSignalBpsRaw.toFixed(6)),
    exitPriceMicros: exitPriceMicros.toString(),
    exitBenchmarkMicros: exitBenchmarkMicros.toString(),
    exitVsBenchmarkBps: exitVsBenchmarkBpsRaw === null ? null : Number(exitVsBenchmarkBpsRaw.toFixed(6)),
    roundTripBps: roundTripBpsRaw === null ? null : Number(roundTripBpsRaw.toFixed(6)),
    grossPnlMicros: grossPnlMicros.toString(),
    feesMicros: feesMicros.toString(),
    netPnlMicros: netPnlMicros.toString(),
    notionalMicros: (entryNotionalMicros + exitNotionalMicros).toString(),
  })
}

const toOpenPositions = (
  positions: ReadonlyMap<string, ActiveSimPosition>,
  bars: Readonly<Record<string, readonly (XenonMinuteBar | null)[]>>,
  minute: number,
): XenonOpenPosition[] => {
  const result: XenonOpenPosition[] = []
  for (const pos of positions.values()) {
    const bar = bars[pos.order.symbol]?.[minute]
    const markPrice =
      bar !== undefined && bar !== null ? bar.close : Number(pos.entryPriceMicros) / Number(PRICE_MICROS_SCALE)
    result.push({
      symbol: pos.order.symbol,
      side: pos.order.side,
      shares: Number(pos.shares),
      markPrice,
    })
  }
  return result
}

const finitePositive = (value: number | undefined | null): value is number =>
  value !== undefined && value !== null && Number.isFinite(value) && value > 0

const hasValidMinute = (minute: number | null | undefined, totalMinutes: number): minute is number =>
  minute !== null && minute !== undefined && Number.isInteger(minute) && minute >= 0 && minute < totalMinutes

const hasValidPriorHistory = (priorHistory: XenonHistorySnapshot, symbols: readonly XenonSymbolMeta[]): boolean => {
  const policy = defaultXenonIntradayCorePolicy
  const minimumHistory = Math.max(policy.atrLookbackSessions, policy.dvolLookbackSessions)
  const { histCloses, histRanges, histDvols, lastSymbols } = priorHistory
  if (
    lastSymbols === null ||
    lastSymbols.length !== symbols.length ||
    symbols.some((meta, idx) => meta.symbol !== lastSymbols[idx])
  ) {
    return false
  }
  return [histCloses, histRanges, histDvols].every(
    (history) =>
      history.length === histCloses.length &&
      history.length >= minimumHistory &&
      history
        .slice(-minimumHistory)
        .every(
          (row) =>
            row.length === symbols.length &&
            row.some((v) => !Number.isFinite(v) || (history === histCloses ? v <= 0 : v < 0)) === false,
        ),
  )
}

const withinGraceWindow = (candidateMinute: number, signalMinute: number): boolean =>
  candidateMinute >= signalMinute && candidateMinute <= signalMinute + GRACE_WINDOW_MINUTES

const matchLiveLeg = (
  bucket: XenonLiveLegObservation[] | undefined,
  signalMinute: number,
  totalMinutes: number,
): XenonLiveLegObservation | undefined => {
  if (bucket === undefined || bucket.length === 0) return undefined
  let bestTimedIndex = -1
  let bestTimedMinute = Number.MAX_SAFE_INTEGER
  for (let i = 0; i < bucket.length; i += 1) {
    const candidate = bucket[i]!
    const m = candidate.signalMinute
    if (!hasValidMinute(m, totalMinutes)) continue
    if (withinGraceWindow(m, signalMinute) && m < bestTimedMinute) {
      bestTimedMinute = m
      bestTimedIndex = i
    }
  }
  return bestTimedIndex === -1 ? undefined : bucket.splice(bestTimedIndex, 1)[0]
}

const matchLiveSkipReason = (
  skipsByKey: ReadonlyMap<string, readonly XenonLiveSkipObservation[]>,
  untaggedBySymbolSide: ReadonlyMap<string, readonly XenonLiveSkipObservation[]>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: string,
  signalMinute: number,
  totalMinutes: number,
): string | null => {
  const tagged = skipsByKey.get(legKey(symbol, side, tag)) ?? []
  const timedTagged = tagged.find(
    (skip) => hasValidMinute(skip.signalMinute, totalMinutes) && withinGraceWindow(skip.signalMinute, signalMinute),
  )
  if (timedTagged !== undefined) return timedTagged.reason
  const untagged = untaggedBySymbolSide.get(`${symbol}|${side}`) ?? []
  const timedUntagged = untagged.find(
    (skip) => hasValidMinute(skip.signalMinute, totalMinutes) && withinGraceWindow(skip.signalMinute, signalMinute),
  )
  return timedUntagged?.reason ?? null
}

interface ResolvedEvaluationTiming {
  readonly signalMinute: number
  readonly decisionOffsetMs: number
}

interface TimedJevEvaluation {
  readonly ev: XenonV59JevEvaluationObservation
  readonly timing: ResolvedEvaluationTiming
}

const resolveEvaluationTiming = (
  ev: XenonV59JevEvaluationObservation,
  totalMinutes: number,
  sessionOpenAt: XenonParityInput['sessionOpenAt'],
): { readonly ok: true; readonly timing: ResolvedEvaluationTiming } | { readonly ok: false; readonly gap: string } => {
  if (!hasValidMinute(ev.signalMinute, totalMinutes)) {
    return { ok: false, gap: `UNTIMED_JEV_EVALUATION:${ev.id}` }
  }
  const signalMinute = ev.signalMinute
  const invalid = { ok: false, gap: `INVALID_JEV_DECISION_TIME:${ev.id}` } as const
  const closeOffsetMs = (signalMinute + 1) * MINUTE_MS
  if (sessionOpenAt != null && !isUtcSourceTimestamp(sessionOpenAt)) return invalid
  if (ev.barCloseAt != null && !isUtcSourceTimestamp(ev.barCloseAt)) return invalid
  const expectedClose =
    sessionOpenAt == null ? null : intradayInstantNanos(sessionOpenAt) + millisecondsAsNanos(closeOffsetMs)
  const close = ev.barCloseAt == null ? expectedClose : intradayInstantNanos(ev.barCloseAt)
  if (expectedClose !== null && expectedClose !== close) return invalid
  let delay = ev.decisionDelayMs
  if (ev.decidedAt != null) {
    if (close === null || !isUtcSourceTimestamp(ev.decidedAt)) return invalid
    // Subtract before conversion. Even one nanosecond past an open must wait for the next one.
    const actual = Number(intradayInstantNanos(ev.decidedAt) - close) / 1_000_000
    if (delay != null && delay !== actual) return invalid
    delay = actual
  }
  if (delay == null) return { ok: false, gap: `UNTIMED_JEV_EVALUATION:${ev.id}` }
  if (!Number.isFinite(delay) || delay < 0) return invalid
  return { ok: true, timing: { signalMinute, decisionOffsetMs: closeOffsetMs + delay } }
}

const sameV59EvaluationVerdict = (a: XenonV59JevEvaluationObservation, b: XenonV59JevEvaluationObservation): boolean =>
  a.usable === b.usable &&
  a.activeAdmitted === b.activeAdmitted &&
  a.convictionAdmitted === b.convictionAdmitted &&
  a.basketDroppedReason === b.basketDroppedReason

// The audit checks inference availability against the request deadline separately from bar age.
const matchJevEvaluations = (
  evaluationsByKey: ReadonlyMap<string, readonly TimedJevEvaluation[]>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: string,
  signalMinute: number,
  consumedEvalIds: Set<string>,
  gaps: string[],
): TimedJevEvaluation | null => {
  const candidates = evaluationsByKey.get(legKey(symbol, side, tag)) ?? []
  const matched = candidates
    .filter((entry) => withinGraceWindow(entry.timing.signalMinute, signalMinute))
    .toSorted((a, b) => a.timing.decisionOffsetMs - b.timing.decisionOffsetMs)
  const deadline = (signalMinute + 1 + GRACE_WINDOW_MINUTES) * MINUTE_MS
  let terminal: TimedJevEvaluation | null = null
  for (const entry of matched) {
    const { ev, timing } = entry
    consumedEvalIds.add(ev.id)
    if (timing.decisionOffsetMs >= deadline) {
      // Allow a consistent grace-minute-2 retry only when a strictly timely verdict already exists
      // and the retry itself completed within 60s of its own bar close.
      const consistentGraceRetry =
        terminal !== null &&
        timing.signalMinute === signalMinute + GRACE_WINDOW_MINUTES &&
        ev.usable &&
        sameV59EvaluationVerdict(terminal.ev, ev) &&
        timing.decisionOffsetMs - (timing.signalMinute + 1) * MINUTE_MS < MINUTE_MS
      if (consistentGraceRetry) continue
      gaps.push(isV59EvaluationApproved(ev) ? `LATE_JEV_APPROVAL:${ev.id}` : `LATE_JEV_DECISION:${ev.id}`)
      continue
    }
    // The first usable approval locks the order, even if the execution open is still ahead.
    if (
      terminal !== null &&
      isV59EvaluationApproved(terminal.ev) &&
      timing.decisionOffsetMs > terminal.timing.decisionOffsetMs
    ) {
      if (sameV59EvaluationVerdict(terminal.ev, ev)) continue
      gaps.push(isV59EvaluationApproved(ev) ? `LATE_JEV_APPROVAL:${ev.id}` : `LATE_JEV_DECISION:${ev.id}`)
      continue
    }
    if (
      terminal !== null &&
      terminal.timing.decisionOffsetMs === timing.decisionOffsetMs &&
      !sameV59EvaluationVerdict(terminal.ev, ev)
    ) {
      gaps.push(`CONFLICTING_JEV_EVALUATIONS:${symbol}:${side}:${tag}:m${signalMinute}`)
      return null
    }
    terminal = entry
  }
  return terminal
}

const isV59EvaluationApproved = (ev: XenonV59JevEvaluationObservation | null): boolean =>
  ev !== null && ev.usable && ev.activeAdmitted && ev.basketDroppedReason === null

interface AdmissionDecision {
  readonly admit: boolean
  readonly decisionOffsetMs?: number
  readonly entryMinute?: number
}

interface TrajectoryParams {
  readonly input: XenonParityInput
  readonly symbols: readonly XenonSymbolMeta[]
  readonly equityUsd: number
  readonly feeBpsPerSide: number
  readonly rollingEntries: boolean
  readonly sessionDateForRegulatoryFees: string | null
  readonly admitEnterOrder?: (
    order: XenonPlannedEnterOrder,
    signalMinute: number,
    closedLegsForSymbol: readonly XenonTheoreticalLeg[],
  ) => AdmissionDecision
  readonly causalNextOpenMaxHold?: boolean
  readonly winnerHoldExtension?: boolean
  readonly matureGivebackExit?: boolean
  readonly p2ConcentrationPolicy?: V59P2ConcentrationPolicy
  readonly rollingOpportunityGatePolicy?: V59RollingOpportunityGatePolicy
  readonly marginalAllocationPolicy?: XenonMarginalAllocationPolicy
}

interface RollingGateTrajectoryStats {
  readonly blockedWindows: number
  readonly blockedCandidates: number
  readonly blockedByReason: Readonly<Record<string, number>>
}

interface TrajectoryResult {
  readonly legs: readonly XenonTheoreticalLeg[]
  readonly coverageGaps: readonly string[]
  readonly netPnlMicros: bigint
  readonly extendedLegCount: number
  readonly matureGivebackExitCount: number
  readonly p2ConcentrationDroppedCount: number
  readonly occupiedDecisionMinutes: ReadonlySet<number>
  readonly attemptedCandidateKeys: ReadonlySet<string>
  readonly rollingGateStats?: RollingGateTrajectoryStats
}

const validateParityInputs = (
  input: XenonParityInput,
): Result.Result<{ readonly openingEquity: bigint; readonly feeBpsPerSide: number }, XenonParityError> => {
  const openingEquity = BigInt(input.openingEquityMicros)
  if (openingEquity <= 0n) {
    return Result.fail({ _tag: 'XenonParityError', message: 'openingEquityMicros must be strictly positive' })
  }
  if (!Number.isFinite(input.slippageBps) || input.slippageBps < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'slippageBps must be finite and non-negative' })
  }
  const feeBpsPerSide = input.feeBpsPerSide ?? 0
  if (!Number.isFinite(feeBpsPerSide) || feeBpsPerSide < 0) {
    return Result.fail({ _tag: 'XenonParityError', message: 'feeBpsPerSide must be finite and non-negative' })
  }
  return Result.succeed({ openingEquity, feeBpsPerSide })
}

const runXenonCausalTrajectory = (params: TrajectoryParams): Result.Result<TrajectoryResult, XenonParityError> => {
  const {
    input,
    symbols,
    equityUsd,
    feeBpsPerSide,
    rollingEntries,
    sessionDateForRegulatoryFees,
    admitEnterOrder,
    causalNextOpenMaxHold = false,
    winnerHoldExtension = false,
    matureGivebackExit = false,
    p2ConcentrationPolicy = 'UNBOUNDED',
    rollingOpportunityGatePolicy,
    marginalAllocationPolicy,
  } = params
  const useCausalNextOpenMaxHold = causalNextOpenMaxHold || winnerHoldExtension || matureGivebackExit
  const policy = defaultXenonIntradayCorePolicy
  const flattenMinute = input.totalMinutes - policy.hardFlatBeforeCloseMinutes
  // A hold starts at the modeled entry open. Bar t closes at t+1, the same
  // boundary the causal arms use for the next-open exit.
  const lastHoldBar = (entryOpenMinute: number, holdMinutes: number) =>
    Math.min(flattenMinute, entryOpenMinute + holdMinutes - 1)
  const p2ExitMinute = Math.min(policy.p2MidExitMinute, flattenMinute - 5)
  const p2LatestEntryExclusive = flattenMinute - rollingXenonSchedule.minimumMinutesBeforeFlatten
  let completedP2Baskets = 0
  let blockedWindows = 0
  let blockedCandidates = 0
  const blockedByReason = new Map<string, number>()

  const planner = new XenonIntradayCorePlanner(policy)
  planner.importHistory(input.priorHistory)
  planner.onSessionStart({
    date: input.sessionDate,
    equityUsd,
    totalMinutes: input.totalMinutes,
    flattenBeforeCloseMinutes: policy.hardFlatBeforeCloseMinutes,
    symbols,
    hasPrevDay: true,
    prevDay: {
      close: input.prevDayClose ?? input.priorHistory.histCloses.at(-1) ?? null,
      rangeBps: input.prevDayRangeBps ?? input.priorHistory.histRanges.at(-1) ?? null,
    },
  })

  const fees = createTrajectoryFees(sessionDateForRegulatoryFees, feeBpsPerSide)
  const openPositions = new Map<string, ActiveSimPosition>()
  const orderedPositions = () => {
    const positions = [...openPositions.entries()]
    if (sessionDateForRegulatoryFees !== null) positions.sort(([a], [b]) => compareCodePoint(a, b))
    return positions
  }
  const pendingEntries: PendingSimEntry[] = []
  const theoreticalLegs: XenonTheoreticalLeg[] = []
  const closedLegsBySymbol = new Map<string, XenonTheoreticalLeg[]>()
  const recordClosedLeg = (leg: XenonTheoreticalLeg): void => {
    theoreticalLegs.push(leg)
    const list = closedLegsBySymbol.get(leg.symbol)
    if (list === undefined) closedLegsBySymbol.set(leg.symbol, [leg])
    else list.push(leg)
  }
  const coverageGaps: string[] = []
  const occupiedDecisionMinutes = new Set<number>()
  const attemptedCandidateKeys = new Set<string>()
  const attemptEntry =
    admitEnterOrder === undefined
      ? undefined
      : (order: XenonPlannedEnterOrder, minute: number) => {
          attemptedCandidateKeys.add(`${legKey(order.symbol, order.side, order.tag)}|${minute}`)
          return admitEnterOrder(order, minute, closedLegsBySymbol.get(order.symbol) ?? [])
        }
  let extendedLegCount = 0
  let matureGivebackExitCount = 0
  let p2ConcentrationDroppedCount = 0
  if (!hasValidPriorHistory(input.priorHistory, symbols)) {
    coverageGaps.push('INCOMPLETE_PRIOR_HISTORY')
  }
  const candidateSymbolSet = new Set<string>(policy.candidateSymbols)
  const activeSymbols = symbols.filter((meta) => meta.candidateSymbol !== false && candidateSymbolSet.has(meta.symbol))
  const execBarsBySymbol = input.executionMinuteBarsBySymbol ?? input.minuteBarsBySymbol
  const lastKnownSignalClose = new Map<string, number>()
  const lastKnownExecClose = new Map<string, number>()
  const closes0to29: (number | null)[][] = symbols.map(() => Array.from({ length: 30 }, () => null))

  const signalBarAt = (symbol: string, minute: number): XenonMinuteBar | null => {
    const row = input.minuteBarsBySymbol[symbol]
    const bar = row !== undefined ? row[minute] : undefined
    return bar !== undefined && bar !== null ? bar : null
  }
  const execBarAt = (symbol: string, minute: number): XenonMinuteBar | null => {
    const row = execBarsBySymbol[symbol]
    const bar = row !== undefined ? row[minute] : undefined
    return bar !== undefined && bar !== null ? bar : null
  }

  for (let m = 0; m < input.totalMinutes; m += 1) {
    for (let i = 0; i < symbols.length; i += 1) {
      const sym = symbols[i]
      if (sym === undefined) continue
      const sigBar = signalBarAt(sym.symbol, m)
      if (sigBar !== null && finitePositive(sigBar.close)) {
        lastKnownSignalClose.set(sym.symbol, sigBar.close)
      }
      const execBar = execBarAt(sym.symbol, m)
      if (execBar !== null && finitePositive(execBar.close)) {
        lastKnownExecClose.set(sym.symbol, execBar.close)
      }
      if (m < 30) {
        const series = closes0to29[i]
        if (series !== undefined) {
          series[m] = lastKnownSignalClose.get(sym.symbol) ?? null
        }
      }
    }

    // 0. Fill admitted orders only when the execution bar arrives.
    if (pendingEntries.length > 0) {
      const remaining: PendingSimEntry[] = []
      for (const pending of pendingEntries) {
        if (pending.entryMinute !== m) {
          remaining.push(pending)
          continue
        }
        if (openPositions.has(pending.order.symbol) || m >= flattenMinute) continue
        const bar = execBarAt(pending.order.symbol, m)
        if (bar === null || !finitePositive(bar.open)) {
          coverageGaps.push(`MISSING_ENTRY_BAR:${pending.order.symbol}:m${m}`)
          continue
        }
        const rawEntry = toMicros(bar.open)
        const entryPriceMicros = applyAdverseSlippage(rawEntry, pending.order.side === 'LONG', input.slippageBps)
        openPositions.set(pending.order.symbol, {
          ...pending,
          entryPriceMicros,
          stopPriceMicros: pending.order.bracketMicros.stopPriceMicros,
          peakCompletedCloseMicros: entryPriceMicros,
          exitDeadlineMinute: lastHoldBar(m, pending.order.maxHoldMinutes),
          winnerExtended: false,
          pendingExitReason: null,
          pendingExitBenchmarkMicros: null,
        })
      }
      pendingEntries.length = 0
      pendingEntries.push(...remaining)
    }

    // Opening fills precede exits. Break simultaneous ties by symbol, never basket rank.
    const activePositions = orderedPositions()
    for (const [, pos] of activePositions) {
      if (pos.entryMinute !== m) continue
      const fee = fees.enter(pos)
      if (Result.isFailure(fee)) return Result.fail(fee.failure)
    }

    // 1. Check stop, max-hold, and EOD flatten exits on active positions causally at minute m.
    for (const [symbol, pos] of activePositions) {
      if (m < pos.entryMinute) continue
      const bar = execBarAt(symbol, m)
      if (bar === null) {
        coverageGaps.push(`MISSING_ACTIVE_BAR:${symbol}:m${m}`)
        if (pos.pendingExitReason !== null && m < flattenMinute) {
          coverageGaps.push(`MISSING_EXIT_BAR:${symbol}:m${m}`)
        }
        if (m >= flattenMinute) {
          const fallbackClose = lastKnownExecClose.get(symbol)
          if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
            coverageGaps.push(`MISSING_FLATTEN_BAR:${symbol}:m${m}`)
            const fallbackMicros = toMicros(fallbackClose)
            const closed = closeSimPosition(
              pos,
              m,
              fallbackMicros,
              fallbackMicros,
              'EOD_FLATTEN',
              input.slippageBps,
              fees,
            )
            if (Result.isFailure(closed)) return Result.fail(closed.failure)
            recordClosedLeg(closed.success)
            openPositions.delete(symbol)
          }
        }
        continue
      }
      const isLong = pos.order.side === 'LONG'
      const stopMicros = pos.stopPriceMicros
      if (pos.pendingExitReason !== null) {
        if (!finitePositive(bar.open)) {
          coverageGaps.push(`MISSING_EXIT_BAR:${symbol}:m${m}`)
          continue
        }
        // Only an opening gap can precede a scheduled next-open exit; never inspect bar.low/high/close.
        const barOpenMicros = toMicros(bar.open)
        const openingGapStopHit = isLong ? barOpenMicros <= stopMicros : barOpenMicros >= stopMicros
        const exitBenchmark = openingGapStopHit ? stopMicros : (pos.pendingExitBenchmarkMicros ?? barOpenMicros)
        const closed = closeSimPosition(
          pos,
          m,
          barOpenMicros,
          exitBenchmark,
          openingGapStopHit ? 'STOP' : pos.pendingExitReason,
          input.slippageBps,
          fees,
        )
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        recordClosedLeg(closed.success)
        openPositions.delete(symbol)
        continue
      }
      const barLowMicros = toMicros(bar.low)
      const barHighMicros = toMicros(bar.high)
      const stopHit = isLong ? barLowMicros <= stopMicros : barHighMicros >= stopMicros
      if (stopHit) {
        const barOpenMicros = toMicros(bar.open)
        const fillBase = isLong
          ? barOpenMicros < stopMicros
            ? barOpenMicros
            : stopMicros
          : barOpenMicros > stopMicros
            ? barOpenMicros
            : stopMicros
        const closed = closeSimPosition(pos, m, fillBase, stopMicros, 'STOP', input.slippageBps, fees)
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        recordClosedLeg(closed.success)
        openPositions.delete(symbol)
        continue
      }
      if (m >= flattenMinute) {
        const closeMicros = toMicros(bar.close)
        const closed = closeSimPosition(pos, m, closeMicros, closeMicros, 'EOD_FLATTEN', input.slippageBps, fees)
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        recordClosedLeg(closed.success)
        openPositions.delete(symbol)
        continue
      }
      let currentPos = pos
      if (matureGivebackExit && useCausalNextOpenMaxHold) {
        if (!finitePositive(bar.close)) {
          if (isXenonDirectionalWinnerHoldTag(pos.order.tag)) {
            coverageGaps.push(`MISSING_MATURE_GIVEBACK_DECISION_BAR:${symbol}:m${m}`)
          }
        } else {
          const closeMicros = toMicros(bar.close)
          const updatedPeakMicros = (
            isLong ? closeMicros > pos.peakCompletedCloseMicros : closeMicros < pos.peakCompletedCloseMicros
          )
            ? closeMicros
            : pos.peakCompletedCloseMicros
          currentPos = { ...pos, peakCompletedCloseMicros: updatedPeakMicros }
          openPositions.set(symbol, currentPos)
          const mgDecision = evaluateXenonMatureGivebackExit({
            tag: pos.order.tag,
            side: pos.order.side,
            entryPriceMicros: pos.entryPriceMicros,
            peakCompletedCloseMicros: updatedPeakMicros,
            completedBarCloseMicros: closeMicros,
            holdMinutes: m + 1 - pos.entryMinute,
            currentMinute: m,
            flattenMinute,
          })
          if (mgDecision.shouldExit) {
            openPositions.set(symbol, {
              ...currentPos,
              pendingExitReason: 'MATURE_GIVEBACK',
              pendingExitBenchmarkMicros: closeMicros,
            })
            matureGivebackExitCount += 1
            continue
          }
        }
      }
      if (m >= currentPos.exitDeadlineMinute) {
        if (useCausalNextOpenMaxHold) {
          if (!finitePositive(bar.close)) {
            coverageGaps.push(`MISSING_EXIT_BAR:${symbol}:m${m}`)
            if (
              winnerHoldExtension &&
              !currentPos.winnerExtended &&
              isXenonDirectionalWinnerHoldTag(currentPos.order.tag)
            ) {
              coverageGaps.push(`MISSING_WINNER_HOLD_DECISION_BAR:${symbol}:m${m}`)
            }
            continue
          }
          const closeMicros = toMicros(bar.close)
          if (
            winnerHoldExtension &&
            !currentPos.winnerExtended &&
            isXenonDirectionalWinnerHoldTag(currentPos.order.tag)
          ) {
            const decision = evaluateXenonWinnerHoldExtension({
              tag: currentPos.order.tag,
              side: currentPos.order.side,
              entryPriceMicros: currentPos.entryPriceMicros,
              completedBarCloseMicros: closeMicros,
              currentMinute: m,
              flattenMinute,
              alreadyExtended: currentPos.winnerExtended,
            })
            if (decision.extendToFlatten) {
              openPositions.set(symbol, {
                ...currentPos,
                winnerExtended: true,
                exitDeadlineMinute: flattenMinute,
              })
              extendedLegCount += 1
              continue
            }
          }
          // Causal exit: decide on completed bar[m].close, execute strictly on bar[m+1].open (opening-gap check only).
          openPositions.set(symbol, {
            ...currentPos,
            pendingExitReason: 'MAX_HOLD',
            pendingExitBenchmarkMicros: closeMicros,
          })
          continue
        }
        if (!finitePositive(bar.close)) {
          coverageGaps.push(`MISSING_EXIT_BAR:${symbol}:m${m}`)
          continue
        }
        const closeMicros = toMicros(bar.close)
        const closed = closeSimPosition(currentPos, m, closeMicros, closeMicros, 'MAX_HOLD', input.slippageBps, fees)
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        recordClosedLeg(closed.success)
        openPositions.delete(symbol)
      }
    }

    // 2. Run planner at decision minutes (0, 1, 29, scheduled/rolling P2 entries, p2ExitMinute, flattenMinute).
    const isRollingMinute = rollingEntries && isRollingXenonMinute(m, input.totalMinutes)
    const isScheduledP2EntryMinute = !rollingEntries && m === policy.p2MidEntryMinute && m < p2LatestEntryExclusive
    const isP2EntryMinute = isRollingMinute || isScheduledP2EntryMinute
    const isDecisionMinute =
      m === 0 || m === 1 || m === 29 || isP2EntryMinute || m === p2ExitMinute || m === flattenMinute
    if (!isDecisionMinute) continue

    const lookbackMinute = m - rollingXenonSchedule.lookbackMinutes
    if (m === 0 || m === 1) {
      for (const meta of activeSymbols) {
        if (!finitePositive(signalBarAt(meta.symbol, m)?.close)) {
          coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${m}`)
        }
      }
    } else if (m === 29) {
      const state = planner.exportSessionState()
      if (!state.f1Fired && !state.w1bDone && flattenMinute - m >= 45) {
        for (const meta of activeSymbols) {
          if (!finitePositive(signalBarAt(meta.symbol, m)?.close)) {
            coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${m}`)
          }
          if (rollingEntries) {
            for (let om = 2; om < 29; om += 1) {
              if (!finitePositive(signalBarAt(meta.symbol, om)?.close)) {
                coverageGaps.push(`MISSING_OPENING_BAR:${meta.symbol}:m${om}`)
              }
            }
          }
        }
      }
    } else if (isP2EntryMinute) {
      const state = planner.exportSessionState()
      if (
        policy.enableP2Mid &&
        (rollingEntries || !state.p2Done) &&
        m < p2LatestEntryExclusive &&
        openPositions.size === 0
      ) {
        const { atr10Bps, dvol10Usd } = planner.exportSignalMetrics()
        const broadIndex = activeSymbols
          .map((meta, activeIdx) => ({ meta, activeIdx, dvol: dvol10Usd[activeIdx] ?? 0 }))
          .filter((entry) => entry.meta.cluster === 'BROAD_INDEX')
          .toSorted((a, b) =>
            b.dvol !== a.dvol
              ? b.dvol - a.dvol
              : b.meta.symbol > a.meta.symbol
                ? 1
                : b.meta.symbol < a.meta.symbol
                  ? -1
                  : 0,
          )
        const topEtf = broadIndex.length > 0 && broadIndex.every((e) => e.dvol > 0) ? broadIndex[0] : undefined
        const topNow = topEtf !== undefined ? signalBarAt(topEtf.meta.symbol, m) : null
        const topPrev =
          topEtf !== undefined && lookbackMinute >= 0 ? signalBarAt(topEtf.meta.symbol, lookbackMinute) : null
        if (topEtf !== undefined && finitePositive(topNow?.close) && finitePositive(topPrev?.close)) {
          const rqBps = (topNow.close / topPrev.close - 1.0) * 1e4
          if (Math.abs(rqBps) >= policy.p2MidMinReturnBps) {
            const rankedSemis = activeSymbols
              .map((meta, activeIdx) => ({
                meta,
                activeIdx,
                score:
                  meta.tobUsd / (Math.max(meta.baseHalfSpreadBps, 0.2) * Math.max(atr10Bps[activeIdx] ?? 240.0, 50.0)),
              }))
              .filter(
                ({ meta }) =>
                  meta.cluster === 'SEMICONDUCTORS' &&
                  meta.baseHalfSpreadBps <= policy.maxSemiHalfSpreadBps &&
                  meta.tobUsd >= policy.minTobUsd,
              )
              .toSorted((a, b) => (b.score !== a.score ? b.score - a.score : a.activeIdx - b.activeIdx))
            let validSemiCount = 0
            for (const semi of rankedSemis) {
              if (validSemiCount >= 2) break
              if (!finitePositive(signalBarAt(semi.meta.symbol, m)?.close)) {
                coverageGaps.push(`MISSING_DECISION_BAR:${semi.meta.symbol}:m${m}`)
              } else {
                validSemiCount += 1
              }
            }
          }
        } else {
          // Top ETF missing (or no positive dvol baseline): planner falls back to cross-sectional median,
          // so fail closed on every candidate bar at m and lookbackMinute.
          for (const meta of activeSymbols) {
            if (!finitePositive(signalBarAt(meta.symbol, m)?.close)) {
              coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${m}`)
            }
            if (lookbackMinute >= 0 && !finitePositive(signalBarAt(meta.symbol, lookbackMinute)?.close)) {
              coverageGaps.push(`MISSING_DECISION_BAR:${meta.symbol}:m${lookbackMinute}`)
            }
          }
        }
      }
    }

    const o0 = symbols.map((meta) => signalBarAt(meta.symbol, 0)?.open ?? null)
    const c0 = symbols.map((meta) => signalBarAt(meta.symbol, 0)?.close ?? null)
    const val0 = symbols.map((meta) => signalBarAt(meta.symbol, 0) !== null)
    const cm = symbols.map((meta) => signalBarAt(meta.symbol, m)?.close ?? null)
    const vm = symbols.map((meta) => signalBarAt(meta.symbol, m)?.volume ?? 0)
    const valM = symbols.map((meta) => signalBarAt(meta.symbol, m) !== null)
    const c150 = isP2EntryMinute
      ? symbols.map((meta) => (lookbackMinute >= 0 ? (signalBarAt(meta.symbol, lookbackMinute)?.close ?? null) : null))
      : undefined
    const val150 = isP2EntryMinute
      ? symbols.map((meta) => lookbackMinute >= 0 && signalBarAt(meta.symbol, lookbackMinute) !== null)
      : undefined

    if (openPositions.size > 0 || pendingEntries.length > 0) {
      occupiedDecisionMinutes.add(m)
    }

    const orders = planner.onBar(m, {
      totalMinutes: input.totalMinutes,
      positions: toOpenPositions(openPositions, execBarsBySymbol, m),
      o0,
      c0,
      val0,
      cm,
      vm,
      valM,
      ...(isRollingMinute ? { rollingEntry: true } : {}),
      ...(m === 29 ? { closes0to29 } : {}),
      ...(c150 === undefined ? {} : { c150 }),
      ...(val150 === undefined ? {} : { val150 }),
    })

    let effectiveOrders: readonly XenonPlannedOrder[] = orders
    let openingAdmission: AdmissionDecision | undefined
    if (
      attemptEntry !== undefined &&
      orders.length > 0 &&
      orders.every((order): order is XenonPlannedEnterOrder => order.action === 'ENTER' && order.tag.startsWith('F1_'))
    ) {
      // The audit keeps basket vetoes but loses the resized F1 hedge. Rebuild it from
      // one decision batch and planned direction notionals before any simulated fills.
      const batch = orders.map((order) => ({ symbol: order.symbol, decision: attemptEntry(order, m) }))
      const offsets = new Set(batch.map(({ decision }) => decision.decisionOffsetMs))
      if (offsets.size !== 1 || offsets.has(undefined)) {
        coverageGaps.push(`GATED_INCOHERENT_F1_BASKET:m${m}`)
        continue
      }
      openingAdmission = batch.find(({ decision }) => decision.admit)?.decision
      if (openingAdmission === undefined) continue
      effectiveOrders = applyV59BasketHedgePolicy({
        orders,
        mode: 'STRICT_HEDGE_PRESERVING',
        // Only F3 uses quality ranks. Its recorded basket decisions remain authoritative.
        decisionsBySymbol: Object.fromEntries(
          batch.map(({ symbol, decision }) => [
            symbol,
            {
              admitted: decision.admit,
              rejectionReason: null,
              compositeQualityMicros: 0n,
            },
          ]),
        ),
      }).admittedOrders
    }
    if (isRollingMinute && rollingOpportunityGatePolicy !== undefined) {
      const p2EnterOrders = orders.filter(
        (order): order is XenonPlannedEnterOrder => order.action === 'ENTER' && order.tag.startsWith('P2_MID'),
      )
      if (p2EnterOrders.length > 0 && openPositions.size === 0 && pendingEntries.length === 0) {
        const { rqBps, rqBenchmarkAtr10Bps } = planner.exportSignalMetrics()
        const gateDecision = evaluateV59RollingOpportunityGate(
          { completedP2Baskets, rqBps, benchmarkAtr10Bps: rqBenchmarkAtr10Bps, signalMinute: m },
          rollingOpportunityGatePolicy,
        )
        if (!gateDecision.admitted) {
          blockedWindows += 1
          blockedCandidates += p2EnterOrders.length
          const reasonKey = gateDecision.reason ?? 'UNKNOWN'
          blockedByReason.set(reasonKey, (blockedByReason.get(reasonKey) ?? 0) + 1)
          effectiveOrders = orders.filter((order) => !(order.action === 'ENTER' && order.tag.startsWith('P2_MID')))
        }
      }
    }
    if (marginalAllocationPolicy?.enableCashHurdle === true) {
      // Evaluate deterministic cash-hurdle rules before Jev admission (matching rollingOpportunityGatePolicy)
      // so hurdle-declined waves do not emit spurious counterfactual missing-evaluation gaps.
      const enterOrders = effectiveOrders.filter((order): order is XenonPlannedEnterOrder => order.action === 'ENTER')
      if (enterOrders.length > 0) {
        const { rqBps, rqBenchmarkAtr10Bps, mac } = planner.exportSignalMetrics()
        const benchAtr = Math.max(rqBenchmarkAtr10Bps ?? 240, marginalAllocationPolicy.atrFloorBps)
        const reqRq = Math.max(
          marginalAllocationPolicy.strongP2MinRqBps,
          marginalAllocationPolicy.strongP2MinVolRatio * benchAtr,
        )
        const rqAbs = rqBps !== null && Number.isFinite(rqBps) ? Math.abs(rqBps) : 0
        const macAbs = mac !== null && Number.isFinite(mac) ? Math.abs(mac) : 0
        const blockP2 =
          openPositions.size === 0 &&
          pendingEntries.length === 0 &&
          (completedP2Baskets >= 1 || m > marginalAllocationPolicy.strongP2MaxMinute || rqAbs < reqRq)
        const blockF1 = macAbs < marginalAllocationPolicy.strongF1MinMacBps
        effectiveOrders = effectiveOrders.filter((order) => {
          if (order.action !== 'ENTER') return true
          if (order.tag === 'F3_W1B_ETF') return false
          if (blockP2 && order.tag.startsWith('P2_')) return false
          if (blockF1 && order.tag.startsWith('F1_')) return false
          return true
        })
      }
    }

    let p2WindowOccupied = false
    if (p2ConcentrationPolicy === 'SINGLE_LEG_PER_WINDOW') {
      for (const active of openPositions.values()) {
        if (active.signalMinute === m && active.order.tag.startsWith('P2_')) {
          p2WindowOccupied = true
          break
        }
      }
      if (!p2WindowOccupied) {
        p2WindowOccupied = pendingEntries.some((p) => p.signalMinute === m && p.order.tag.startsWith('P2_'))
      }
    }

    let enteredP2ThisMinute = false
    const admittedForAlloc: {
      readonly order: XenonPlannedEnterOrder
      readonly entryMinute: number
      readonly signalPriceMicros: bigint | null
    }[] = []
    for (const order of effectiveOrders) {
      if (order.action === 'EXIT') {
        const active = openPositions.get(order.symbol)
        if (active === undefined || active.pendingExitReason !== null) continue
        const currBar = execBarAt(order.symbol, m)
        if (winnerHoldExtension && order.tag === 'P2_EXIT') {
          if (active.winnerExtended) continue
          if (isXenonDirectionalWinnerHoldTag(active.order.tag)) {
            if (currBar === null || !finitePositive(currBar.close)) {
              coverageGaps.push(`MISSING_WINNER_HOLD_DECISION_BAR:${order.symbol}:m${m}`)
            } else {
              const decision = evaluateXenonWinnerHoldExtension({
                tag: active.order.tag,
                side: active.order.side,
                entryPriceMicros: active.entryPriceMicros,
                completedBarCloseMicros: toMicros(currBar.close),
                currentMinute: m,
                flattenMinute,
                alreadyExtended: active.winnerExtended,
              })
              if (decision.extendToFlatten) {
                openPositions.set(order.symbol, {
                  ...active,
                  winnerExtended: true,
                  exitDeadlineMinute: flattenMinute,
                })
                extendedLegCount += 1
                continue
              }
            }
          }
        }
        const reason: PendingExitReason =
          order.tag === 'F3_W1B_DROP' ? 'F3_W1B_DROP' : order.tag === 'P2_EXIT' ? 'P2_EXIT' : 'EOD_FLATTEN'
        const exitBenchmark = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : null
        // Causal exit: decide on bar[m], execute strictly on bar[m+1].open with opening-gap stop check.
        if (m + 1 < input.totalMinutes) {
          openPositions.set(order.symbol, {
            ...active,
            pendingExitReason: reason,
            pendingExitBenchmarkMicros: exitBenchmark,
          })
          continue
        }
        if (exitBenchmark === null) {
          coverageGaps.push(`MISSING_EXIT_BAR:${order.symbol}:m${m}`)
          continue
        }
        coverageGaps.push(`EXIT_CLOSE_FALLBACK:${order.symbol}:m${m}`)
        const closed = closeSimPosition(active, m, exitBenchmark, exitBenchmark, reason, input.slippageBps, fees)
        if (Result.isFailure(closed)) return Result.fail(closed.failure)
        recordClosedLeg(closed.success)
        openPositions.delete(order.symbol)
        continue
      }

      if (openPositions.has(order.symbol) || pendingEntries.some((p) => p.order.symbol === order.symbol)) continue
      const isP2Order = order.tag.startsWith('P2_')
      const currBar = signalBarAt(order.symbol, m)
      const signalPriceMicros = currBar !== null && finitePositive(currBar.close) ? toMicros(currBar.close) : null

      const decision = openingAdmission ?? attemptEntry?.(order, m)
      if (decision !== undefined && !decision.admit) continue
      const entryMinute = decision?.entryMinute ?? m + 1
      if (entryMinute >= flattenMinute) continue

      if (marginalAllocationPolicy !== undefined) {
        admittedForAlloc.push({ order, entryMinute, signalPriceMicros })
        continue
      }

      // Enforce post-inference SINGLE_LEG_PER_WINDOW only after Jev admission so
      // vetoed/unfunded legs promote the next Jev-admitted leg and missing/late
      // evaluations still fail closed.
      if (p2ConcentrationPolicy === 'SINGLE_LEG_PER_WINDOW' && isP2Order && p2WindowOccupied) {
        p2ConcentrationDroppedCount += 1
        continue
      }

      // Reserve the slot and size at admission. Only the execution bar can supply the fill.
      const shares = plannedShares(order)
      if (shares <= 0n) continue
      pendingEntries.push({ order, signalMinute: m, entryMinute, signalPriceMicros, shares })
      if (p2ConcentrationPolicy === 'SINGLE_LEG_PER_WINDOW' && isP2Order) p2WindowOccupied = true
      if (order.tag.startsWith('P2_MID')) enteredP2ThisMinute = true
    }
    if (marginalAllocationPolicy !== undefined && admittedForAlloc.length > 0) {
      const equityMicros = BigInt(Math.round(equityUsd * Number(PRICE_MICROS_SCALE)))
      let usedCashMicros = 0n
      let usedRiskMicros = 0n
      for (const pos of openPositions.values()) {
        const notional = pos.shares * pos.entryPriceMicros
        usedCashMicros += pos.order.side === 'SHORT' ? (notional * 3n + 1n) / 2n : notional
        usedRiskMicros +=
          (notional * BigInt(Math.round(pos.order.bracketMicros.stopDistanceBps)) + BPS_SCALE - 1n) / BPS_SCALE
      }
      for (const pend of pendingEntries) {
        const notional = pend.shares * pend.order.bracketMicros.entryLimitPriceMicros
        usedCashMicros += pend.order.side === 'SHORT' ? (notional * 3n + 1n) / 2n : notional
        usedRiskMicros +=
          (notional * BigInt(Math.round(pend.order.bracketMicros.stopDistanceBps)) + BPS_SCALE - 1n) / BPS_SCALE
      }
      const availableCashMicros = equityMicros > usedCashMicros ? equityMicros - usedCashMicros : 0n
      const maxRiskMicros = (equityMicros * BigInt(marginalAllocationPolicy.maxOpenRiskBps)) / BPS_SCALE
      const remainingOpenRiskMicros = maxRiskMicros > usedRiskMicros ? maxRiskMicros - usedRiskMicros : 0n
      const { rqBps, rqBenchmarkAtr10Bps, mac } = planner.exportSignalMetrics()
      const allocResult = allocateXenonMarginalBasket({
        orders: admittedForAlloc.map((a) => a.order),
        equityMicros,
        availableCashMicros,
        remainingOpenRiskMicros,
        history: input.priorHistory,
        policy: marginalAllocationPolicy,
        signalMinute: m,
        rqBps,
        benchmarkAtr10Bps: rqBenchmarkAtr10Bps,
        macroBps: mac,
        p2BasketsCompleted: completedP2Baskets,
      })
      if (Result.isFailure(allocResult)) {
        return Result.fail({ _tag: 'XenonParityError', message: allocResult.failure.message })
      }
      const admittedBySymbol = new Map(admittedForAlloc.map((a) => [a.order.symbol, a]))
      for (const allocatedOrder of allocResult.success.allocatedOrders) {
        const matched = admittedBySymbol.get(allocatedOrder.symbol)
        if (matched === undefined) continue
        const shares = plannedShares(allocatedOrder)
        if (shares <= 0n) continue
        pendingEntries.push({
          order: allocatedOrder,
          signalMinute: m,
          entryMinute: matched.entryMinute,
          signalPriceMicros: matched.signalPriceMicros,
          shares,
        })
        if (allocatedOrder.tag.startsWith('P2_MID')) enteredP2ThisMinute = true
      }
    }
    if (enteredP2ThisMinute) {
      completedP2Baskets += 1
    }
  }

  // Close any remaining open positions at final available bar.
  for (const [symbol, pos] of orderedPositions()) {
    const fallbackClose = lastKnownExecClose.get(symbol)
    if (fallbackClose !== undefined && finitePositive(fallbackClose)) {
      coverageGaps.push(`FORCE_CLOSE_EOD:${symbol}`)
      const fallbackMicros = toMicros(fallbackClose)
      const closed = closeSimPosition(
        pos,
        input.totalMinutes - 1,
        fallbackMicros,
        fallbackMicros,
        'EOD_FLATTEN',
        input.slippageBps,
        fees,
      )
      if (Result.isFailure(closed)) return Result.fail(closed.failure)
      recordClosedLeg(closed.success)
    } else {
      coverageGaps.push(`UNCLOSED_POSITION:${symbol}`)
    }
  }

  const netPnlMicros = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros), 0n)
  return Result.succeed({
    legs: theoreticalLegs,
    coverageGaps: [...new Set(coverageGaps)].sort(),
    netPnlMicros,
    extendedLegCount,
    matureGivebackExitCount,
    p2ConcentrationDroppedCount,
    occupiedDecisionMinutes,
    attemptedCandidateKeys,
    ...(rollingOpportunityGatePolicy !== undefined
      ? {
          rollingGateStats: {
            blockedWindows,
            blockedCandidates,
            blockedByReason: Object.fromEntries(
              [...blockedByReason.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)),
            ),
          },
        }
      : {}),
  })
}

const sumTrajectoryMicros = (
  legs: readonly XenonTheoreticalLeg[],
): { readonly gross: bigint; readonly fees: bigint; readonly notional: bigint } => ({
  gross: legs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n),
  fees: legs.reduce((sum, leg) => sum + BigInt(leg.feesMicros), 0n),
  notional: legs.reduce((sum, leg) => sum + BigInt(leg.notionalMicros), 0n),
})

const makeV59AdmitEnterOrder =
  (
    evaluationsByKey: ReadonlyMap<string, readonly TimedJevEvaluation[]>,
    flattenMinute: number,
    consumedEvalIds: Set<string>,
    gaps: string[],
  ) =>
  (order: XenonPlannedEnterOrder, signalMinute: number): AdmissionDecision => {
    const terminal = matchJevEvaluations(
      evaluationsByKey,
      order.symbol,
      order.side,
      order.tag,
      signalMinute,
      consumedEvalIds,
      gaps,
    )
    if (terminal === null) {
      gaps.push(`GATED_MISSING_JEV_EVALUATION:${order.symbol}:${order.side}:${order.tag}:m${signalMinute}`)
      return { admit: false }
    }
    if (!terminal.ev.usable) {
      gaps.push(`GATED_JEV_UNAVAILABLE:${terminal.ev.id}`)
      return { admit: false }
    }
    const { decisionOffsetMs } = terminal.timing
    if (!isV59EvaluationApproved(terminal.ev)) return { admit: false, decisionOffsetMs }
    // The opening print of m+1 coincides with the signal bar close. Even 1 ms later needs a new mark.
    const entryMinute = Math.ceil(decisionOffsetMs / MINUTE_MS)
    if (entryMinute >= flattenMinute) {
      gaps.push(`LATE_JEV_APPROVAL:${terminal.ev.id}`)
      return { admit: false }
    }
    return { admit: true, decisionOffsetMs, entryMinute }
  }

export const simulateXenonParityShadow = (
  input: XenonParityInput,
): Result.Result<XenonParityShadowReceipt, XenonParityError> => {
  const validated = validateParityInputs(input)
  if (Result.isFailure(validated)) return Result.fail(validated.failure)
  const { openingEquity, feeBpsPerSide } = validated.success

  const symbols = input.symbols ?? defaultXenonParitySymbols
  const equityUsd = Number(openingEquity) / Number(PRICE_MICROS_SCALE)
  const protocolSchemaVersion: 'bayn.jev.protocol.v58' | 'bayn.jev.protocol.v59' =
    input.protocolSchemaVersion ??
    ((input.jevEvaluations?.length ?? 0) > 0 ? 'bayn.jev.protocol.v59' : 'bayn.jev.protocol.v58')
  const rollingEntries = input.rollingEntries ?? false
  const sessionDateForRegulatoryFees =
    input.applyRegulatoryFees === true && feeBpsPerSide === 0 ? input.sessionDate : null
  const flattenMinute = input.totalMinutes - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes

  const sim1 = runXenonCausalTrajectory({
    input,
    symbols,
    equityUsd,
    feeBpsPerSide,
    rollingEntries,
    sessionDateForRegulatoryFees,
  })
  if (Result.isFailure(sim1)) return Result.fail(sim1.failure)
  const theoreticalLegs = sim1.success.legs
  const coverageGaps: string[] = [...sim1.success.coverageGaps]

  if (input.liveEvidence !== undefined) {
    if (input.liveEvidence.unverifiedDecisions > 0) coverageGaps.push('LIVE_UNVERIFIED_DECISIONS')
    if (input.liveEvidence.noAdmissibleCut > 0) coverageGaps.push('LIVE_NO_ADMISSIBLE_CUT')
    if (input.liveEvidence.controllerPasses === 0) coverageGaps.push('NO_LIVE_CONTROLLER_PASSES')
  }

  // Strictly require valid signalMinute on every live leg; never fall back to untimed matching.
  const liveByKey = new Map<string, XenonLiveLegObservation[]>()
  for (const leg of input.liveLegs) {
    if (!hasValidMinute(leg.signalMinute, input.totalMinutes)) {
      coverageGaps.push(`UNTIMED_LIVE_LEG:${leg.entryId}`)
    }
    const key = legKey(leg.symbol, leg.side, leg.tag ?? 'UNTAGGED')
    const list = liveByKey.get(key)
    if (list === undefined) liveByKey.set(key, [leg])
    else list.push(leg)
  }
  const skipsByKey = new Map<string, XenonLiveSkipObservation[]>()
  const untaggedSkipsBySymbolSide = new Map<string, XenonLiveSkipObservation[]>()
  for (const skip of input.liveSkips ?? []) {
    if (skip.tag !== null) {
      const key = legKey(skip.symbol, skip.side, skip.tag)
      const list = skipsByKey.get(key)
      if (list === undefined) skipsByKey.set(key, [skip])
      else list.push(skip)
    } else {
      const key = `${skip.symbol}|${skip.side}`
      const list = untaggedSkipsBySymbolSide.get(key)
      if (list === undefined) untaggedSkipsBySymbolSide.set(key, [skip])
      else list.push(skip)
    }
  }

  const evaluations = input.jevEvaluations ?? []
  const includeV59Parity = protocolSchemaVersion === 'bayn.jev.protocol.v59' || evaluations.length > 0
  const v59GatedCoverageGaps: string[] = []
  const timedEvaluations: TimedJevEvaluation[] = []
  const evaluationsByKey = new Map<string, TimedJevEvaluation[]>()
  if (includeV59Parity) {
    for (const ev of evaluations) {
      const resolved = resolveEvaluationTiming(ev, input.totalMinutes, input.sessionOpenAt)
      if (!resolved.ok) {
        v59GatedCoverageGaps.push(resolved.gap)
        continue
      }
      const entry: TimedJevEvaluation = { ev, timing: resolved.timing }
      timedEvaluations.push(entry)
      const key = legKey(ev.symbol, ev.side, ev.tag)
      const list = evaluationsByKey.get(key)
      if (list === undefined) evaluationsByKey.set(key, [entry])
      else list.push(entry)
    }
  }
  const consumedEvalIds = new Set<string>()
  const sim2ConsumedEvalIds = new Set<string>()
  const sim2Gaps: string[] = []
  let sim2Result: TrajectoryResult | null = null
  if (includeV59Parity) {
    const sim2 = runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries,
      sessionDateForRegulatoryFees,
      admitEnterOrder: makeV59AdmitEnterOrder(evaluationsByKey, flattenMinute, sim2ConsumedEvalIds, sim2Gaps),
    })
    if (Result.isFailure(sim2)) return Result.fail(sim2.failure)
    sim2Result = sim2.success
    sim2Gaps.push(...sim2.success.coverageGaps)
    for (const id of sim2ConsumedEvalIds) consumedEvalIds.add(id)
    v59GatedCoverageGaps.push(...sim2Gaps)
  }

  const comparisons: XenonParityLegComparison[] = []
  let matchedLegCount = 0
  let missedLegCount = 0
  let entrySlippageShortfallMicros = 0n
  let exitParityShortfallMicros = 0n
  let missedLegOpportunityMicros = 0n
  const missedByReasonBig = new Map<string, bigint>()
  const missedByTagBig = new Map<string, bigint>()

  let approvedCount = 0
  let approvedAndLiveFilledCount = 0
  let approvedButLiveMissedCount = 0
  let vetoedCount = 0
  let basketDroppedCount = 0
  let jevUnavailableCount = 0
  let preFilterBlockedCount = 0
  let unattributedMissedCount = 0
  let usableEvaluatedCount = 0
  let evaluatedDeterministicNet = 0n
  let approvedTheoreticalNet = 0n
  let vetoedTheoreticalNet = 0n
  let basketDroppedTheoreticalNet = 0n
  let jevUnavailableTheoreticalNet = 0n
  let preFilterBlockedTheoreticalNet = 0n
  let unattributedMissedTheoreticalNet = 0n
  let matchedApprovedLiveNet = 0n
  let approvedLiveNetComplete = true
  let convictionAdmittedCount = 0
  let convictionTheoreticalNet = 0n

  for (const theo of theoreticalLegs) {
    const key = legKey(theo.symbol, theo.side, theo.tag)
    const live = matchLiveLeg(liveByKey.get(key), theo.signalMinute, input.totalMinutes)
    const theoNet = BigInt(theo.netPnlMicros)
    const matchedSkipReason = matchLiveSkipReason(
      skipsByKey,
      untaggedSkipsBySymbolSide,
      theo.symbol,
      theo.side,
      theo.tag,
      theo.signalMinute,
      input.totalMinutes,
    )

    let v59Disposition: XenonV59CandidateDisposition | null = null
    if (includeV59Parity) {
      const terminal = matchJevEvaluations(
        evaluationsByKey,
        theo.symbol,
        theo.side,
        theo.tag,
        theo.signalMinute,
        consumedEvalIds,
        v59GatedCoverageGaps,
      )
      if (terminal !== null) {
        const { ev } = terminal
        if (!ev.usable) {
          v59Disposition = 'JEV_UNAVAILABLE'
          jevUnavailableCount += 1
          jevUnavailableTheoreticalNet += theoNet
        } else {
          usableEvaluatedCount += 1
          evaluatedDeterministicNet += theoNet
          if (ev.convictionAdmitted) {
            convictionAdmittedCount += 1
            convictionTheoreticalNet += theoNet
          }
          if (!ev.activeAdmitted) {
            v59Disposition = 'VETOED'
            vetoedCount += 1
            vetoedTheoreticalNet += theoNet
          } else if (ev.basketDroppedReason !== null) {
            v59Disposition = 'BASKET_DROPPED'
            basketDroppedCount += 1
            basketDroppedTheoreticalNet += theoNet
          } else {
            v59Disposition = 'APPROVED'
            approvedCount += 1
            approvedTheoreticalNet += theoNet
            if (live !== undefined) {
              approvedAndLiveFilledCount += 1
              if (live.netPnlMicros !== null) {
                matchedApprovedLiveNet += BigInt(live.netPnlMicros)
              } else {
                approvedLiveNetComplete = false
              }
            } else {
              approvedButLiveMissedCount += 1
            }
          }
        }
      } else if (matchedSkipReason !== null) {
        v59Disposition = 'NOT_EVALUATED_PRE_FILTER'
        preFilterBlockedCount += 1
        preFilterBlockedTheoreticalNet += theoNet
      } else if (
        sim2Result !== null &&
        sim2Result.occupiedDecisionMinutes.has(theo.signalMinute) &&
        !sim2Result.attemptedCandidateKeys.has(`${key}|${theo.signalMinute}`)
      ) {
        // Causally unreachable in the Jev-gated trajectory because an earlier Jev-approved position occupied the slot.
        v59Disposition = 'NOT_EVALUATED_PATH_DIVERGENT'
      } else {
        v59Disposition = 'NOT_EVALUATED_UNATTRIBUTED'
        unattributedMissedCount += 1
        unattributedMissedTheoreticalNet += theoNet
      }
    }

    if (live !== undefined) {
      matchedLegCount += 1
      const sign = theo.side === 'LONG' ? 1n : -1n
      const shares = BigInt(Math.max(0, Math.round(live.filledShares)))
      let entryShortfall: bigint | null = null
      if (live.entryVwapMicros !== null && shares > 0n) {
        entryShortfall = sign * (BigInt(live.entryVwapMicros) - BigInt(theo.entryPriceMicros)) * shares
        entrySlippageShortfallMicros += entryShortfall
      }
      let exitShortfall: bigint | null = null
      if (live.exitVwapMicros !== null && shares > 0n) {
        exitShortfall = sign * (BigInt(theo.exitPriceMicros) - BigInt(live.exitVwapMicros)) * shares
        exitParityShortfallMicros += exitShortfall
      }
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        signalMinute: theo.signalMinute,
        matchStatus: 'MATCHED',
        skipReason: null,
        v59Disposition,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: entryShortfall?.toString() ?? null,
        exitParityShortfallMicros: exitShortfall?.toString() ?? null,
      })
    } else {
      missedLegCount += 1
      missedLegOpportunityMicros += theoNet
      const reason = matchedSkipReason ?? 'UNATTRIBUTED_SKIP'
      missedByReasonBig.set(reason, (missedByReasonBig.get(reason) ?? 0n) + theoNet)
      missedByTagBig.set(theo.tag, (missedByTagBig.get(theo.tag) ?? 0n) + theoNet)
      comparisons.push({
        key,
        symbol: theo.symbol,
        side: theo.side,
        tag: theo.tag,
        signalMinute: theo.signalMinute,
        matchStatus: 'MISSED',
        skipReason: reason,
        v59Disposition,
        theoreticalNetPnlMicros: theo.netPnlMicros,
        liveNetPnlMicros: null,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  let extraLiveLegCount = 0
  let extraLiveLegPnlMicros = 0n
  for (const [key, remaining] of [...liveByKey.entries()].toSorted(([a], [b]) => compareCodePoint(a, b))) {
    for (const live of remaining) {
      extraLiveLegCount += 1
      if (live.netPnlMicros !== null) {
        extraLiveLegPnlMicros += BigInt(live.netPnlMicros)
      }
      comparisons.push({
        key,
        symbol: live.symbol,
        side: live.side,
        tag: live.tag ?? 'UNTAGGED',
        signalMinute: live.signalMinute ?? null,
        matchStatus: 'EXTRA_LIVE',
        skipReason: null,
        v59Disposition: null,
        theoreticalNetPnlMicros: null,
        liveNetPnlMicros: live.netPnlMicros,
        entrySlippageShortfallMicros: null,
        exitParityShortfallMicros: null,
      })
    }
  }

  const theoreticalGross = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n)
  const theoreticalFees = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.feesMicros), 0n)
  const theoreticalNet = sim1.success.netPnlMicros
  const theoreticalNotional = theoreticalLegs.reduce((sum, leg) => sum + BigInt(leg.notionalMicros), 0n)
  const liveNetComplete = input.liveLegs.every((leg) => leg.netPnlMicros !== null)
  const liveNet = liveNetComplete
    ? input.liveLegs.reduce((sum, leg) => sum + BigInt(leg.netPnlMicros ?? '0'), 0n)
    : null
  const totalShortfall = liveNet === null ? null : theoreticalNet - liveNet

  const dedupedCoverageGaps = [...new Set(coverageGaps)].sort()
  const status: XenonParityShadowReceipt['status'] =
    dedupedCoverageGaps.length > 0 || liveNet === null
      ? 'INCOMPLETE'
      : theoreticalLegs.length === 0 && input.liveLegs.length === 0
        ? 'NO_FILLS'
        : 'MEASURED'

  let v59ApprovalParity: XenonV59ApprovalParity | null = null
  if (includeV59Parity && sim2Result !== null) {
    const dedupedGatedGaps = [...new Set(v59GatedCoverageGaps)].sort()

    const gatedLegs = sim2Result.legs
    const { gross: gatedGross, fees: gatedFees, notional: gatedNotional } = sumTrajectoryMicros(gatedLegs)
    const gatedNet = sim2Result.netPnlMicros

    const reentryConsumedEvalIds = new Set<string>()
    const v59ReentryGatedCoverageGaps: string[] = []
    const admitReentryJevOrder = makeV59AdmitEnterOrder(
      evaluationsByKey,
      flattenMinute,
      reentryConsumedEvalIds,
      v59ReentryGatedCoverageGaps,
    )
    let reentryBlockedCount = 0
    const reentryBlockedByReasonBig = new Map<string, number>()
    const sim3 = runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries,
      sessionDateForRegulatoryFees,
      admitEnterOrder: (order, signalMinute, closedLegsForSymbol) => {
        // Evaluate Jev first so Jev vetoes are never miscounted as reentry blocks and
        // missing/unusable/late Jev evaluations on counterfactual paths still fail closed.
        const jevDecision = admitReentryJevOrder(order, signalMinute)
        if (!jevDecision.admit) return jevDecision
        const closedRoundTrips: readonly SessionClosedRoundTrip[] = closedLegsForSymbol.map((leg) => ({
          symbol: leg.symbol,
          side: leg.side,
          netPnlMicros: leg.netPnlMicros,
          closedMinute: leg.exitMinute,
        }))
        const gate = evaluateSessionReentryGate({
          symbol: order.symbol,
          side: order.side,
          evaluatedMinute: signalMinute,
          closedRoundTrips,
        })
        if (!gate.admitted) {
          if (gate.reason === 'NON_CAUSAL_PRIOR_CLOSE' || gate.reason === 'INVALID_REENTRY_INPUT') {
            v59ReentryGatedCoverageGaps.push(
              `GATED_REENTRY_${gate.reason}:${order.symbol}:${order.side}:${order.tag}:m${signalMinute}`,
            )
            return { admit: false }
          }
          reentryBlockedCount += 1
          const reason = gate.reason ?? 'REENTRY_BLOCKED'
          reentryBlockedByReasonBig.set(reason, (reentryBlockedByReasonBig.get(reason) ?? 0) + 1)
          return { admit: false }
        }
        return jevDecision
      },
    })
    if (Result.isFailure(sim3)) return Result.fail(sim3.failure)
    v59ReentryGatedCoverageGaps.push(...sim3.success.coverageGaps)
    const dedupedReentryGaps = [...new Set(v59ReentryGatedCoverageGaps)].sort()
    const reentryLegs = sim3.success.legs
    const { gross: reentryGross, fees: reentryFees, notional: reentryNotional } = sumTrajectoryMicros(reentryLegs)
    const reentryNet = sim3.success.netPnlMicros
    const v59ReentryParity: XenonV59ReentryParity = {
      policyHash: defaultSessionReentryPolicyHash,
      reentryBlockedCount,
      reentryBlockedByReason: Object.fromEntries(
        [...reentryBlockedByReasonBig.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)),
      ),
      coverageGaps: dedupedReentryGaps,
      trajectoryLegCount: reentryLegs.length,
      trajectoryGrossPnlMicros: reentryGross.toString(),
      trajectoryFeesMicros: reentryFees.toString(),
      trajectoryNetPnlMicros: reentryNet.toString(),
      trajectoryNotionalMicros: reentryNotional.toString(),
      vsApprovedNetPnlMicros: (reentryNet - gatedNet).toString(),
      trajectoryLegs: reentryLegs,
    }

    const unconsumed = timedEvaluations
      .filter((entry) => !consumedEvalIds.has(entry.ev.id))
      .toSorted(
        (a, b) =>
          compareCodePoint(a.ev.symbol, b.ev.symbol) ||
          compareCodePoint(a.ev.side, b.ev.side) ||
          compareCodePoint(a.ev.tag, b.ev.tag) ||
          a.timing.signalMinute - b.timing.signalMinute ||
          compareCodePoint(a.ev.id, b.ev.id),
      )
    let unmatchedJevEvaluationCount = 0
    let prevKey = ''
    let prevMinute: number | null = null
    for (const entry of unconsumed) {
      const key = legKey(entry.ev.symbol, entry.ev.side, entry.ev.tag)
      const sameBucket =
        key === prevKey && prevMinute !== null && entry.timing.signalMinute - prevMinute <= GRACE_WINDOW_MINUTES
      if (!sameBucket) {
        unmatchedJevEvaluationCount += 1
        prevKey = key
        prevMinute = entry.timing.signalMinute
      }
    }

    const deterministicCandidateCount = theoreticalLegs.length
    const evaluatedCandidateCount = usableEvaluatedCount + jevUnavailableCount
    const pairedApprovalIncremental = approvedTheoreticalNet - evaluatedDeterministicNet
    const pairedEvidenceStatus: XenonV59ApprovalParity['pairedEvidenceStatus'] =
      status === 'INCOMPLETE' ||
      dedupedGatedGaps.length > 0 ||
      unattributedMissedCount > 0 ||
      unmatchedJevEvaluationCount > 0 ||
      jevUnavailableCount > 0
        ? 'PARTIAL_OR_UNVERIFIED'
        : usableEvaluatedCount === 0 && deterministicCandidateCount === 0
          ? 'NO_EVALUATED_CANDIDATES'
          : usableEvaluatedCount === 0
            ? 'PARTIAL_OR_UNVERIFIED'
            : 'MEASURED'
    const sessionClassification: XenonV59ApprovalParity['sessionClassification'] =
      pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED'
        ? 'PARTIAL_COVERAGE'
        : pairedEvidenceStatus === 'NO_EVALUATED_CANDIDATES'
          ? 'CLEAN_NO_SIGNAL'
          : approvedCount === 0 && gatedLegs.length === 0
            ? 'MEASURED_NO_TRADE_V59_BLOCKED'
            : 'MEASURED_ACTIVE'
    const pairedApprovalIncrementalBps =
      pairedEvidenceStatus === 'MEASURED'
        ? Number(((Number(pairedApprovalIncremental) / Number(openingEquity)) * 10_000).toFixed(6))
        : null

    v59ApprovalParity = {
      sessionClassification,
      pairedEvidenceStatus,
      deterministicCandidateCount,
      evaluatedCandidateCount,
      usableEvaluatedCount,
      approvedCount,
      approvedAndLiveFilledCount,
      approvedButLiveMissedCount,
      vetoedCount,
      basketDroppedCount,
      jevUnavailableCount,
      preFilterBlockedCount,
      unattributedMissedCount,
      unmatchedJevEvaluationCount,
      evaluationCoverageRatio:
        deterministicCandidateCount === 0
          ? null
          : Number((evaluatedCandidateCount / deterministicCandidateCount).toFixed(6)),
      usableEvaluationRatio:
        deterministicCandidateCount === 0
          ? null
          : Number((usableEvaluatedCount / deterministicCandidateCount).toFixed(6)),
      evaluatedDeterministicNetPnlMicros: evaluatedDeterministicNet.toString(),
      approvedTheoreticalNetPnlMicros: approvedTheoreticalNet.toString(),
      vetoedTheoreticalNetPnlMicros: vetoedTheoreticalNet.toString(),
      basketDroppedTheoreticalNetPnlMicros: basketDroppedTheoreticalNet.toString(),
      jevUnavailableTheoreticalNetPnlMicros: jevUnavailableTheoreticalNet.toString(),
      preFilterBlockedTheoreticalNetPnlMicros: preFilterBlockedTheoreticalNet.toString(),
      unattributedMissedTheoreticalNetPnlMicros: unattributedMissedTheoreticalNet.toString(),
      pairedApprovalIncrementalNetPnlMicros: pairedApprovalIncremental.toString(),
      pairedApprovalIncrementalBps,
      approvedExecutionShortfallMicros: approvedLiveNetComplete
        ? (approvedTheoreticalNet - matchedApprovedLiveNet).toString()
        : null,
      convictionAdmittedCount,
      convictionTheoreticalNetPnlMicros: convictionTheoreticalNet.toString(),
      convictionVsDeterministicIncrementalNetPnlMicros: (
        convictionTheoreticalNet - evaluatedDeterministicNet
      ).toString(),
      convictionVsActiveIncrementalNetPnlMicros: (convictionTheoreticalNet - approvedTheoreticalNet).toString(),
      v59GatedCoverageGaps: dedupedGatedGaps,
      v59GatedGapAttribution: summarizeXenonCoverageGaps(dedupedGatedGaps),
      v59GatedTrajectoryLegCount: gatedLegs.length,
      v59GatedTrajectoryGrossPnlMicros: gatedGross.toString(),
      v59GatedTrajectoryFeesMicros: gatedFees.toString(),
      v59GatedTrajectoryNetPnlMicros: gatedNet.toString(),
      v59GatedTrajectoryNotionalMicros: gatedNotional.toString(),
      v59GatedTrajectoryVsDeterministicNetPnlMicros: (gatedNet - theoreticalNet).toString(),
      v59GatedTrajectoryLegs: gatedLegs,
      v59ReentryParity,
    }
  }

  const signalFeed = input.signalFeed ?? 'iex'
  const executionFeed = input.executionFeed ?? (input.executionMinuteBarsBySymbol !== undefined ? 'sip' : signalFeed)
  const marketDataCoverage: XenonMarketDataCoverage = {
    signal: summarizeFeedBarCoverage(input.minuteBarsBySymbol, symbols, input.totalMinutes, signalFeed),
    execution: summarizeFeedBarCoverage(
      input.executionMinuteBarsBySymbol ?? input.minuteBarsBySymbol,
      symbols,
      input.totalMinutes,
      executionFeed,
    ),
  }
  const gapAttribution = summarizeXenonCoverageGaps(dedupedCoverageGaps)

  const material = {
    schemaVersion: 'bayn.xenon-parity-shadow.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    sessionDate: input.sessionDate,
    variant: 'v2d_2phase' as const,
    protocolSchemaVersion,
    rollingEntries,
    slippageBps: input.slippageBps,
    feeBpsPerSide,
    status,
    theoreticalLegCount: theoreticalLegs.length,
    liveLegCount: input.liveLegs.length,
    matchedLegCount,
    missedLegCount,
    extraLiveLegCount,
    coverageGaps: dedupedCoverageGaps,
    gapAttribution,
    marketDataCoverage,
    theoreticalGrossPnlMicros: theoreticalGross.toString(),
    theoreticalFeesMicros: theoreticalFees.toString(),
    theoreticalNetPnlMicros: theoreticalNet.toString(),
    theoreticalNotionalMicros: theoreticalNotional.toString(),
    liveNetPnlMicros: liveNet?.toString() ?? null,
    totalShortfallMicros: totalShortfall?.toString() ?? null,
    entrySlippageShortfallMicros: entrySlippageShortfallMicros.toString(),
    exitParityShortfallMicros: exitParityShortfallMicros.toString(),
    missedLegOpportunityMicros: missedLegOpportunityMicros.toString(),
    extraLiveLegPnlMicros: extraLiveLegPnlMicros.toString(),
    missedByReason: Object.fromEntries(
      [...missedByReasonBig.entries()]
        .toSorted(([a], [b]) => compareCodePoint(a, b))
        .map(([k, v]) => [k, v.toString()]),
    ),
    missedByTag: Object.fromEntries(
      [...missedByTagBig.entries()].toSorted(([a], [b]) => compareCodePoint(a, b)).map(([k, v]) => [k, v.toString()]),
    ),
    theoreticalLegs,
    comparisons,
    v59ApprovalParity,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash Xenon parity shadow receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

// Separate deterministic paths with identical prices and costs. This diagnostic never attributes Jev answers.
export const compareXenonSchedules = (input: XenonParityInput) =>
  Result.gen(function* () {
    const { openingEquity, feeBpsPerSide } = yield* validateParityInputs(input)
    const symbols = input.symbols ?? defaultXenonParitySymbols
    const equityUsd = Number(openingEquity) / Number(PRICE_MICROS_SCALE)
    const sessionDateForRegulatoryFees =
      input.applyRegulatoryFees === true && feeBpsPerSide === 0 ? input.sessionDate : null
    const scheduled = yield* simulateXenonParityShadow({ ...input, rollingEntries: false })
    const scheduledMarket = yield* runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries: false,
      sessionDateForRegulatoryFees,
    })
    const rollingPath = yield* runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries: true,
      sessionDateForRegulatoryFees,
    })
    const gatedRollingPath = yield* runXenonCausalTrajectory({
      input,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries: true,
      sessionDateForRegulatoryFees,
      rollingOpportunityGatePolicy: defaultV59RollingOpportunityGatePolicy,
    })
    const incomplete = rollingPath.coverageGaps.length > 0
    const gatedIncomplete = gatedRollingPath.coverageGaps.length > 0
    const rolling = {
      variant: 'rolling' as const,
      grantsLiveCapitalAuthority: false as const,
      status: incomplete
        ? ('INCOMPLETE' as const)
        : rollingPath.legs.length === 0
          ? ('NO_FILLS' as const)
          : ('MEASURED' as const),
      coverageGaps: rollingPath.coverageGaps,
      theoreticalLegs: rollingPath.legs,
      theoreticalLegCount: rollingPath.legs.length,
      theoreticalNetPnlMicros: incomplete ? null : rollingPath.netPnlMicros.toString(),
    }
    const gatedRolling = {
      variant: 'gated_rolling' as const,
      grantsLiveCapitalAuthority: false as const,
      policy: defaultV59RollingOpportunityGatePolicy,
      status: gatedIncomplete
        ? ('INCOMPLETE' as const)
        : gatedRollingPath.legs.length === 0
          ? ('NO_FILLS' as const)
          : ('MEASURED' as const),
      coverageGaps: gatedRollingPath.coverageGaps,
      theoreticalLegs: gatedRollingPath.legs,
      theoreticalLegCount: gatedRollingPath.legs.length,
      theoreticalNetPnlMicros: gatedIncomplete ? null : gatedRollingPath.netPnlMicros.toString(),
      blockedWindows: gatedRollingPath.rollingGateStats?.blockedWindows ?? 0,
      blockedCandidates: gatedRollingPath.rollingGateStats?.blockedCandidates ?? 0,
      blockedByReason: gatedRollingPath.rollingGateStats?.blockedByReason ?? {},
    }
    const scheduledIncomplete = scheduledMarket.coverageGaps.length > 0
    const netDeltaMicros =
      scheduledIncomplete || incomplete ? null : (rollingPath.netPnlMicros - scheduledMarket.netPnlMicros).toString()
    const gatedRollingVsRollingDeltaMicros =
      gatedIncomplete || incomplete ? null : (gatedRollingPath.netPnlMicros - rollingPath.netPnlMicros).toString()
    const gatedRollingVsScheduledDeltaMicros =
      gatedIncomplete || scheduledIncomplete
        ? null
        : (gatedRollingPath.netPnlMicros - scheduledMarket.netPnlMicros).toString()
    return {
      scheduled,
      comparison: {
        rolling,
        netDeltaMicros,
        gatedRolling,
        gatedRollingVsRollingDeltaMicros,
        gatedRollingVsScheduledDeltaMicros,
      },
    }
  })

export type XenonScheduleComparison = Result.Result.Success<ReturnType<typeof compareXenonSchedules>>['comparison']

const medianOrNull = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]
  return lower === undefined || upper === undefined ? null : Number(((lower + upper) / 2).toFixed(6))
}

const meanOrNull = (values: readonly number[]): number | null =>
  values.length === 0 ? null : Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(6))

export const xenonParityToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const incomplete = receipt.status === 'INCOMPLETE'
  const signalSlippages = incomplete
    ? []
    : receipt.theoreticalLegs.flatMap((leg) => (leg.entryVsSignalBps === null ? [] : [leg.entryVsSignalBps]))
  const roundTripSlippages = incomplete
    ? []
    : receipt.theoreticalLegs.flatMap((leg) => (leg.roundTripBps === null ? [] : [leg.roundTripBps]))
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId: 'xenon-v2d-theoretical-parity' as const,
    strategyName: 'xenon-intraday-core' as const,
    protocolSchemaVersion: receipt.protocolSchemaVersion,
    sessionDate: receipt.sessionDate,
    status: receipt.status,
    entries: receipt.theoreticalLegCount,
    fills: receipt.theoreticalLegCount * 2,
    grossPnlMicros: incomplete ? null : receipt.theoreticalGrossPnlMicros,
    feesMicros: receipt.theoreticalFeesMicros,
    netPnlMicros: incomplete ? null : receipt.theoreticalNetPnlMicros,
    tradedNotionalMicros: receipt.theoreticalNotionalMicros,
    entryFillRate: incomplete || receipt.theoreticalLegCount === 0 ? null : 1,
    entryVsSignalMedianBps: medianOrNull(signalSlippages),
    entryVsReferenceMedianBps: null,
    roundTrip: {
      samples: roundTripSlippages.length,
      meanBps: meanOrNull(roundTripSlippages),
      medianBps: medianOrNull(roundTripSlippages),
    },
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash shadow challenger receipt' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

export const xenonV59ApprovedToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const approval = receipt.v59ApprovalParity
  const incomplete =
    receipt.status === 'INCOMPLETE' ||
    approval === null ||
    approval.pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED' ||
    approval.preFilterBlockedCount > 0 ||
    approval.v59GatedCoverageGaps.length > 0
  return buildV59ParityChallengerReceipt({
    challengerId: 'xenon-v59-jev-approved-parity',
    sessionDate: receipt.sessionDate,
    incomplete,
    legs: approval?.v59GatedTrajectoryLegs ?? [],
    grossPnlMicros: approval?.v59GatedTrajectoryGrossPnlMicros ?? '0',
    feesMicros: approval?.v59GatedTrajectoryFeesMicros ?? '0',
    netPnlMicros: approval?.v59GatedTrajectoryNetPnlMicros ?? '0',
    tradedNotionalMicros: approval?.v59GatedTrajectoryNotionalMicros ?? '0',
  })
}

export const xenonV59ReentryGatedToShadowChallengerReceipt = (
  receipt: XenonParityShadowReceipt,
): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const approval = receipt.v59ApprovalParity
  const reentry = approval?.v59ReentryParity
  const incomplete =
    receipt.status === 'INCOMPLETE' ||
    approval === null ||
    reentry === undefined ||
    approval.pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED' ||
    approval.preFilterBlockedCount > 0 ||
    reentry.coverageGaps.length > 0
  return buildV59ParityChallengerReceipt({
    challengerId: xenonV59ReentryGatedChallengerId,
    sessionDate: receipt.sessionDate,
    incomplete,
    legs: reentry?.trajectoryLegs ?? [],
    grossPnlMicros: reentry?.trajectoryGrossPnlMicros ?? '0',
    feesMicros: reentry?.trajectoryFeesMicros ?? '0',
    netPnlMicros: reentry?.trajectoryNetPnlMicros ?? '0',
    tradedNotionalMicros: reentry?.trajectoryNotionalMicros ?? '0',
  })
}

export interface XenonV59WinnerHoldShadowResult {
  readonly challenger: XenonShadowChallengerReceipt
  readonly matchedControlChallenger: XenonShadowChallengerReceipt
  readonly policyHash: string
  readonly p2SelectionPolicyHash: string | null
  readonly extendedLegCount: number
  readonly p2ConcentrationDroppedCount: number
  readonly legs: readonly XenonTheoreticalLeg[]
  readonly matchedControlLegs: readonly XenonTheoreticalLeg[]
  readonly coverageGaps: readonly string[]
  readonly controlNetPnlMicros: string | null
  readonly candidateNetPnlMicros: string | null
  readonly netDeltaMicros: string | null
}

export interface XenonV59CausalShadowSuiteResult {
  readonly matchedControlChallenger: XenonShadowChallengerReceipt
  readonly p2SingleLegChallenger: XenonShadowChallengerReceipt
  readonly winnerHoldChallenger: XenonShadowChallengerReceipt
  readonly winnerProtectChallenger: XenonShadowChallengerReceipt
  readonly p2SingleLegWinnerHoldChallenger: XenonShadowChallengerReceipt
  readonly strongRollingChallenger: XenonShadowChallengerReceipt
  readonly strongRollingWinnerProtectChallenger: XenonShadowChallengerReceipt
  readonly retireRollingWinnerProtectChallenger: XenonShadowChallengerReceipt
  readonly allocEdgePureChallenger: XenonShadowChallengerReceipt
  readonly allocEdgeCashHurdledChallenger: XenonShadowChallengerReceipt
  readonly winnerHoldPolicyHash: string
  readonly matureGivebackPolicyHash: string
  readonly p2SelectionPolicyHash: string
  readonly strongRollingGatePolicyHash: string
  readonly retireRollingGatePolicyHash: string
  readonly allocEdgePurePolicyHash: string
  readonly allocEdgeCashHurdledPolicyHash: string
  readonly matchedControlLegs: readonly XenonTheoreticalLeg[]
  readonly p2SingleLegLegs: readonly XenonTheoreticalLeg[]
  readonly winnerHoldLegs: readonly XenonTheoreticalLeg[]
  readonly winnerProtectLegs: readonly XenonTheoreticalLeg[]
  readonly p2SingleLegWinnerHoldLegs: readonly XenonTheoreticalLeg[]
  readonly strongRollingLegs: readonly XenonTheoreticalLeg[]
  readonly strongRollingWinnerProtectLegs: readonly XenonTheoreticalLeg[]
  readonly retireRollingWinnerProtectLegs: readonly XenonTheoreticalLeg[]
  readonly allocEdgePureLegs: readonly XenonTheoreticalLeg[]
  readonly allocEdgeCashHurdledLegs: readonly XenonTheoreticalLeg[]
  readonly winnerHoldExtendedLegCount: number
  readonly winnerProtectExtendedLegCount: number
  readonly combinedExtendedLegCount: number
  readonly strongRollingWinnerProtectExtendedLegCount: number
  readonly retireRollingWinnerProtectExtendedLegCount: number
  readonly winnerProtectMatureGivebackExitCount: number
  readonly strongRollingWinnerProtectMatureGivebackExitCount: number
  readonly retireRollingWinnerProtectMatureGivebackExitCount: number
  readonly strongRollingBlockedWindows: number
  readonly retireRollingBlockedWindows: number
  readonly p2SingleLegDroppedCount: number
  readonly combinedP2DroppedCount: number
  readonly coverageGaps: readonly string[]
  readonly controlNetPnlMicros: string | null
  readonly p2SingleLegNetPnlMicros: string | null
  readonly winnerHoldNetPnlMicros: string | null
  readonly winnerProtectNetPnlMicros: string | null
  readonly p2SingleLegWinnerHoldNetPnlMicros: string | null
  readonly strongRollingNetPnlMicros: string | null
  readonly strongRollingWinnerProtectNetPnlMicros: string | null
  readonly retireRollingWinnerProtectNetPnlMicros: string | null
  readonly allocEdgePureNetPnlMicros: string | null
  readonly allocEdgeCashHurdledNetPnlMicros: string | null
  readonly p2SingleLegNetDeltaMicros: string | null
  readonly winnerHoldNetDeltaMicros: string | null
  readonly winnerProtectNetDeltaMicros: string | null
  readonly p2SingleLegWinnerHoldNetDeltaMicros: string | null
  readonly strongRollingNetDeltaMicros: string | null
  readonly strongRollingWinnerProtectNetDeltaMicros: string | null
  readonly retireRollingWinnerProtectNetDeltaMicros: string | null
  readonly allocEdgePureNetDeltaMicros: string | null
  readonly allocEdgeCashHurdledNetDeltaMicros: string | null
  readonly combinedVsP2SingleLegNetDeltaMicros: string | null
  readonly combinedVsWinnerHoldNetDeltaMicros: string | null
}

type V59CausalShadowChallengerId =
  | typeof xenonV59CausalControlChallengerId
  | typeof xenonV59P2SingleLegChallengerId
  | typeof xenonV59WinnerHoldChallengerId
  | typeof xenonV59WinnerProtectChallengerId
  | typeof xenonV59P2SingleLegWinnerHoldChallengerId
  | typeof xenonV59StrongRollingChallengerId
  | typeof xenonV59StrongRollingWinnerProtectChallengerId
  | typeof xenonV59RetireRollingWinnerProtectChallengerId
  | typeof xenonV59AllocEdgePureChallengerId
  | typeof xenonV59AllocEdgeCashHurdledChallengerId

type V59ShadowChallengerId =
  | 'xenon-v59-jev-approved-parity'
  | typeof xenonV59ReentryGatedChallengerId
  | V59CausalShadowChallengerId

const buildV59ShadowChallengerReceipt = (input: {
  readonly challengerId: V59ShadowChallengerId
  readonly sessionDate: string
  readonly status: XenonShadowChallengerReceipt['status']
  readonly legs: readonly XenonTheoreticalLeg[]
  readonly grossPnlMicros: string | null
  readonly feesMicros: string
  readonly netPnlMicros: string | null
  readonly tradedNotionalMicros: string
}): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  const signalSlippages =
    input.status === 'MEASURED'
      ? input.legs.flatMap((leg) => (leg.entryVsSignalBps === null ? [] : [leg.entryVsSignalBps]))
      : []
  const roundTripSlippages =
    input.status === 'MEASURED'
      ? input.legs.flatMap((leg) => (leg.roundTripBps === null ? [] : [leg.roundTripBps]))
      : []
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId: input.challengerId,
    strategyName: 'xenon-intraday-core' as const,
    protocolSchemaVersion: 'bayn.jev.protocol.v59' as const,
    sessionDate: input.sessionDate,
    status: input.status,
    entries: input.legs.length,
    fills: input.legs.length * 2,
    grossPnlMicros: input.grossPnlMicros,
    feesMicros: input.feesMicros,
    netPnlMicros: input.netPnlMicros,
    tradedNotionalMicros: input.tradedNotionalMicros,
    // Minute bars establish a mark. They do not establish a filled order.
    entryFillRate: null,
    entryVsSignalMedianBps: input.status === 'MEASURED' ? medianOrNull(signalSlippages) : null,
    entryVsReferenceMedianBps: null,
    roundTrip: {
      samples: roundTripSlippages.length,
      meanBps: input.status === 'MEASURED' ? meanOrNull(roundTripSlippages) : null,
      medianBps: input.status === 'MEASURED' ? medianOrNull(roundTripSlippages) : null,
    },
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: `Failed to hash ${input.challengerId} challenger receipt` })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}

const buildV59ParityChallengerReceipt = (input: {
  readonly challengerId: 'xenon-v59-jev-approved-parity' | typeof xenonV59ReentryGatedChallengerId
  readonly sessionDate: string
  readonly incomplete: boolean
  readonly legs: readonly XenonTheoreticalLeg[]
  readonly grossPnlMicros: string
  readonly feesMicros: string
  readonly netPnlMicros: string
  readonly tradedNotionalMicros: string
}): Result.Result<XenonShadowChallengerReceipt, XenonParityError> => {
  if (input.incomplete) {
    return buildV59ShadowChallengerReceipt({
      challengerId: input.challengerId,
      sessionDate: input.sessionDate,
      status: 'INCOMPLETE',
      legs: input.legs,
      grossPnlMicros: null,
      feesMicros: input.feesMicros,
      netPnlMicros: null,
      tradedNotionalMicros: input.tradedNotionalMicros,
    })
  }
  if (input.legs.length === 0) {
    return buildV59ShadowChallengerReceipt({
      challengerId: input.challengerId,
      sessionDate: input.sessionDate,
      status: 'NO_FILLS',
      legs: [],
      grossPnlMicros: '0',
      feesMicros: '0',
      netPnlMicros: '0',
      tradedNotionalMicros: '0',
    })
  }
  return buildV59ShadowChallengerReceipt({
    challengerId: input.challengerId,
    sessionDate: input.sessionDate,
    status: 'MEASURED',
    legs: input.legs,
    grossPnlMicros: input.grossPnlMicros,
    feesMicros: input.feesMicros,
    netPnlMicros: input.netPnlMicros,
    tradedNotionalMicros: input.tradedNotionalMicros,
  })
}

interface V59CausalShadowContext {
  readonly input: XenonParityInput
  readonly controlReceipt: XenonParityShadowReceipt
  readonly approval: XenonV59ApprovalParity
  readonly symbols: readonly XenonSymbolMeta[]
  readonly equityUsd: number
  readonly feeBpsPerSide: number
  readonly rollingEntries: boolean
  readonly sessionDateForRegulatoryFees: string | null
  readonly flattenMinute: number
  readonly timingGaps: readonly string[]
  readonly evaluationsByKey: ReadonlyMap<string, readonly TimedJevEvaluation[]>
}

interface V59CausalArmRun {
  readonly sim: TrajectoryResult
  readonly gaps: readonly string[]
  readonly gross: bigint
  readonly fees: bigint
  readonly net: bigint
  readonly notional: bigint
}

const prepareV59CausalShadowContext = (
  input: XenonParityInput,
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<V59CausalShadowContext | null, XenonParityError> =>
  Result.gen(function* () {
    const { openingEquity, feeBpsPerSide } = yield* validateParityInputs(input)
    const controlReceipt = precomputedControl ?? (yield* simulateXenonParityShadow(input))
    const approval = controlReceipt.v59ApprovalParity
    if (controlReceipt.protocolSchemaVersion !== 'bayn.jev.protocol.v59' || approval === null) {
      return null
    }

    const symbols = input.symbols ?? defaultXenonParitySymbols
    const equityUsd = Number(openingEquity) / Number(PRICE_MICROS_SCALE)
    const rollingEntries = input.rollingEntries ?? false
    const sessionDateForRegulatoryFees =
      input.applyRegulatoryFees === true && feeBpsPerSide === 0 ? input.sessionDate : null
    const flattenMinute = input.totalMinutes - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes

    const timingGaps: string[] = []
    const evaluationsByKey = new Map<string, TimedJevEvaluation[]>()
    for (const ev of input.jevEvaluations ?? []) {
      const resolved = resolveEvaluationTiming(ev, input.totalMinutes, input.sessionOpenAt)
      if (!resolved.ok) {
        timingGaps.push(resolved.gap)
        continue
      }
      const entry: TimedJevEvaluation = { ev, timing: resolved.timing }
      const key = legKey(ev.symbol, ev.side, ev.tag)
      const list = evaluationsByKey.get(key)
      if (list === undefined) evaluationsByKey.set(key, [entry])
      else list.push(entry)
    }

    return {
      input,
      controlReceipt,
      approval,
      symbols,
      equityUsd,
      feeBpsPerSide,
      rollingEntries,
      sessionDateForRegulatoryFees,
      flattenMinute,
      timingGaps,
      evaluationsByKey,
    }
  })

const runV59CausalArm = (
  ctx: V59CausalShadowContext,
  options: {
    readonly winnerHoldExtension: boolean
    readonly matureGivebackExit?: boolean
    readonly p2ConcentrationPolicy: V59P2ConcentrationPolicy
    readonly rollingOpportunityGatePolicy?: V59RollingOpportunityGatePolicy
    readonly marginalAllocationPolicy?: XenonMarginalAllocationPolicy
  },
): Result.Result<V59CausalArmRun, XenonParityError> =>
  Result.gen(function* () {
    const gaps: string[] = [...ctx.timingGaps]
    const consumedEvalIds = new Set<string>()
    const sim = yield* runXenonCausalTrajectory({
      input: ctx.input,
      symbols: ctx.symbols,
      equityUsd: ctx.equityUsd,
      feeBpsPerSide: ctx.feeBpsPerSide,
      rollingEntries: ctx.rollingEntries,
      sessionDateForRegulatoryFees: ctx.sessionDateForRegulatoryFees,
      causalNextOpenMaxHold: true,
      winnerHoldExtension: options.winnerHoldExtension,
      ...(options.matureGivebackExit === undefined ? {} : { matureGivebackExit: options.matureGivebackExit }),
      p2ConcentrationPolicy: options.p2ConcentrationPolicy,
      ...(options.rollingOpportunityGatePolicy === undefined
        ? {}
        : { rollingOpportunityGatePolicy: options.rollingOpportunityGatePolicy }),
      ...(options.marginalAllocationPolicy === undefined
        ? {}
        : { marginalAllocationPolicy: options.marginalAllocationPolicy }),
      admitEnterOrder: makeV59AdmitEnterOrder(ctx.evaluationsByKey, ctx.flattenMinute, consumedEvalIds, gaps),
    })
    gaps.push(...sim.coverageGaps)
    const { gross, fees, notional } = sumTrajectoryMicros(sim.legs)
    return { sim, gaps, gross, fees, net: sim.netPnlMicros, notional }
  })

const buildIncompleteV59ChallengerReceipt = (challengerId: V59CausalShadowChallengerId, sessionDate: string) =>
  buildV59ShadowChallengerReceipt({
    challengerId,
    sessionDate,
    status: 'INCOMPLETE',
    legs: [],
    grossPnlMicros: null,
    feesMicros: '0',
    netPnlMicros: null,
    tradedNotionalMicros: '0',
  })

const buildReceiptFromArm = (
  challengerId: V59CausalShadowChallengerId,
  sessionDate: string,
  arm: V59CausalArmRun,
  incomplete: boolean,
) =>
  buildV59ShadowChallengerReceipt({
    challengerId,
    sessionDate,
    status: incomplete ? 'INCOMPLETE' : arm.sim.legs.length === 0 ? 'NO_FILLS' : 'MEASURED',
    legs: arm.sim.legs,
    grossPnlMicros: incomplete ? null : arm.gross.toString(),
    feesMicros: arm.fees.toString(),
    netPnlMicros: incomplete ? null : arm.net.toString(),
    tradedNotionalMicros: arm.notional.toString(),
  })

const isContextIncomplete = (ctx: V59CausalShadowContext, dedupedGaps: readonly string[]): boolean =>
  ctx.controlReceipt.status === 'INCOMPLETE' ||
  ctx.approval.pairedEvidenceStatus === 'PARTIAL_OR_UNVERIFIED' ||
  ctx.approval.preFilterBlockedCount > 0 ||
  ctx.approval.v59GatedCoverageGaps.length > 0 ||
  dedupedGaps.length > 0

const simulateXenonV59ShadowVariant = (
  input: XenonParityInput,
  config: {
    readonly challengerId: V59CausalShadowChallengerId
    readonly winnerHoldExtension: boolean
    readonly p2ConcentrationPolicy: V59P2ConcentrationPolicy
    readonly nonV59Gap: string
  },
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<XenonV59WinnerHoldShadowResult, XenonParityError> =>
  Result.gen(function* () {
    const ctx = yield* prepareV59CausalShadowContext(input, precomputedControl)
    const p2SelectionPolicyHash =
      config.p2ConcentrationPolicy === 'SINGLE_LEG_PER_WINDOW' ? v59P2SingleLegSelectionPolicyHash : null
    if (ctx === null) {
      const matchedControlChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59CausalControlChallengerId,
        input.sessionDate,
      )
      const challenger = yield* buildIncompleteV59ChallengerReceipt(config.challengerId, input.sessionDate)
      return {
        challenger,
        matchedControlChallenger,
        policyHash: xenonDirectionalWinnerHoldPolicyHash,
        p2SelectionPolicyHash,
        extendedLegCount: 0,
        p2ConcentrationDroppedCount: 0,
        legs: [],
        matchedControlLegs: [],
        coverageGaps: [config.nonV59Gap],
        controlNetPnlMicros: null,
        candidateNetPnlMicros: null,
        netDeltaMicros: null,
      }
    }

    const controlArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'UNBOUNDED',
    })
    const variantArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: config.winnerHoldExtension,
      p2ConcentrationPolicy: config.p2ConcentrationPolicy,
    })
    const dedupedGaps = [...new Set([...controlArm.gaps, ...variantArm.gaps])].sort()
    const incomplete = isContextIncomplete(ctx, dedupedGaps)
    const matchedControlChallenger = yield* buildReceiptFromArm(
      xenonV59CausalControlChallengerId,
      input.sessionDate,
      controlArm,
      incomplete,
    )
    const challenger = yield* buildReceiptFromArm(config.challengerId, input.sessionDate, variantArm, incomplete)
    return {
      challenger,
      matchedControlChallenger,
      policyHash: xenonDirectionalWinnerHoldPolicyHash,
      p2SelectionPolicyHash,
      extendedLegCount: variantArm.sim.extendedLegCount,
      p2ConcentrationDroppedCount: variantArm.sim.p2ConcentrationDroppedCount,
      legs: variantArm.sim.legs,
      matchedControlLegs: controlArm.sim.legs,
      coverageGaps: dedupedGaps,
      controlNetPnlMicros: incomplete ? null : controlArm.net.toString(),
      candidateNetPnlMicros: incomplete ? null : variantArm.net.toString(),
      netDeltaMicros: incomplete ? null : (variantArm.net - controlArm.net).toString(),
    }
  })

export const simulateXenonV59WinnerHoldShadow = (
  input: XenonParityInput,
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<XenonV59WinnerHoldShadowResult, XenonParityError> =>
  simulateXenonV59ShadowVariant(
    input,
    {
      challengerId: xenonV59WinnerHoldChallengerId,
      winnerHoldExtension: true,
      p2ConcentrationPolicy: 'UNBOUNDED',
      nonV59Gap: 'WINNER_HOLD_REQUIRES_V59',
    },
    precomputedControl,
  )

export const simulateXenonV59P2SingleLegShadow = (
  input: XenonParityInput,
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<XenonV59WinnerHoldShadowResult, XenonParityError> =>
  simulateXenonV59ShadowVariant(
    input,
    {
      challengerId: xenonV59P2SingleLegChallengerId,
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
      nonV59Gap: 'P2_SINGLE_LEG_REQUIRES_V59',
    },
    precomputedControl,
  )

export const simulateXenonV59P2SingleLegWinnerHoldShadow = (
  input: XenonParityInput,
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<XenonV59WinnerHoldShadowResult, XenonParityError> =>
  simulateXenonV59ShadowVariant(
    input,
    {
      challengerId: xenonV59P2SingleLegWinnerHoldChallengerId,
      winnerHoldExtension: true,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
      nonV59Gap: 'WINNER_HOLD_REQUIRES_V59',
    },
    precomputedControl,
  )

export const simulateXenonV59CausalShadowSuite = (
  input: XenonParityInput,
  precomputedControl?: XenonParityShadowReceipt,
): Result.Result<XenonV59CausalShadowSuiteResult, XenonParityError> =>
  Result.gen(function* () {
    const purePolicyHashRes = xenonMarginalAllocationPolicyHash(defaultXenonMarginalAllocationPolicy)
    if (Result.isFailure(purePolicyHashRes)) {
      return yield* Result.fail({ _tag: 'XenonParityError' as const, message: purePolicyHashRes.failure.message })
    }
    const cashPolicyHashRes = xenonMarginalAllocationPolicyHash(cashHurdledXenonMarginalAllocationPolicy)
    if (Result.isFailure(cashPolicyHashRes)) {
      return yield* Result.fail({ _tag: 'XenonParityError' as const, message: cashPolicyHashRes.failure.message })
    }
    const allocEdgePurePolicyHash = purePolicyHashRes.success
    const allocEdgeCashHurdledPolicyHash = cashPolicyHashRes.success

    const ctx = yield* prepareV59CausalShadowContext(input, precomputedControl)
    if (ctx === null) {
      const matchedControlChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59CausalControlChallengerId,
        input.sessionDate,
      )
      const p2SingleLegChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59P2SingleLegChallengerId,
        input.sessionDate,
      )
      const winnerHoldChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59WinnerHoldChallengerId,
        input.sessionDate,
      )
      const winnerProtectChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59WinnerProtectChallengerId,
        input.sessionDate,
      )
      const p2SingleLegWinnerHoldChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59P2SingleLegWinnerHoldChallengerId,
        input.sessionDate,
      )
      const strongRollingChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59StrongRollingChallengerId,
        input.sessionDate,
      )
      const strongRollingWinnerProtectChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59StrongRollingWinnerProtectChallengerId,
        input.sessionDate,
      )
      const retireRollingWinnerProtectChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59RetireRollingWinnerProtectChallengerId,
        input.sessionDate,
      )
      const allocEdgePureChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59AllocEdgePureChallengerId,
        input.sessionDate,
      )
      const allocEdgeCashHurdledChallenger = yield* buildIncompleteV59ChallengerReceipt(
        xenonV59AllocEdgeCashHurdledChallengerId,
        input.sessionDate,
      )
      return {
        matchedControlChallenger,
        p2SingleLegChallenger,
        winnerHoldChallenger,
        winnerProtectChallenger,
        p2SingleLegWinnerHoldChallenger,
        strongRollingChallenger,
        strongRollingWinnerProtectChallenger,
        retireRollingWinnerProtectChallenger,
        allocEdgePureChallenger,
        allocEdgeCashHurdledChallenger,
        winnerHoldPolicyHash: xenonDirectionalWinnerHoldPolicyHash,
        matureGivebackPolicyHash: xenonMatureGivebackPolicyHash,
        p2SelectionPolicyHash: v59P2SingleLegSelectionPolicyHash,
        strongRollingGatePolicyHash: strongRollingV59OpportunityGatePolicyHash,
        retireRollingGatePolicyHash: retireRollingV59OpportunityGatePolicyHash,
        allocEdgePurePolicyHash,
        allocEdgeCashHurdledPolicyHash,
        matchedControlLegs: [],
        p2SingleLegLegs: [],
        winnerHoldLegs: [],
        winnerProtectLegs: [],
        p2SingleLegWinnerHoldLegs: [],
        strongRollingLegs: [],
        strongRollingWinnerProtectLegs: [],
        retireRollingWinnerProtectLegs: [],
        allocEdgePureLegs: [],
        allocEdgeCashHurdledLegs: [],
        winnerHoldExtendedLegCount: 0,
        winnerProtectExtendedLegCount: 0,
        combinedExtendedLegCount: 0,
        strongRollingWinnerProtectExtendedLegCount: 0,
        retireRollingWinnerProtectExtendedLegCount: 0,
        winnerProtectMatureGivebackExitCount: 0,
        strongRollingWinnerProtectMatureGivebackExitCount: 0,
        retireRollingWinnerProtectMatureGivebackExitCount: 0,
        strongRollingBlockedWindows: 0,
        retireRollingBlockedWindows: 0,
        p2SingleLegDroppedCount: 0,
        combinedP2DroppedCount: 0,
        coverageGaps: ['V59_SHADOW_SUITE_REQUIRES_V59'],
        controlNetPnlMicros: null,
        p2SingleLegNetPnlMicros: null,
        winnerHoldNetPnlMicros: null,
        winnerProtectNetPnlMicros: null,
        p2SingleLegWinnerHoldNetPnlMicros: null,
        strongRollingNetPnlMicros: null,
        strongRollingWinnerProtectNetPnlMicros: null,
        retireRollingWinnerProtectNetPnlMicros: null,
        allocEdgePureNetPnlMicros: null,
        allocEdgeCashHurdledNetPnlMicros: null,
        p2SingleLegNetDeltaMicros: null,
        winnerHoldNetDeltaMicros: null,
        winnerProtectNetDeltaMicros: null,
        p2SingleLegWinnerHoldNetDeltaMicros: null,
        strongRollingNetDeltaMicros: null,
        strongRollingWinnerProtectNetDeltaMicros: null,
        retireRollingWinnerProtectNetDeltaMicros: null,
        allocEdgePureNetDeltaMicros: null,
        allocEdgeCashHurdledNetDeltaMicros: null,
        combinedVsP2SingleLegNetDeltaMicros: null,
        combinedVsWinnerHoldNetDeltaMicros: null,
      }
    }

    const controlArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'UNBOUNDED',
    })
    const p2SingleLegArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    })
    const winnerHoldArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: true,
      p2ConcentrationPolicy: 'UNBOUNDED',
    })
    // Isolated current-entry winner-protection challenger (no rolling entry suppression).
    const winnerProtectArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: true,
      matureGivebackExit: true,
      p2ConcentrationPolicy: 'UNBOUNDED',
    })
    const combinedArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: true,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    })
    const strongRollingArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'UNBOUNDED',
      rollingOpportunityGatePolicy: strongRollingV59OpportunityGatePolicy,
    })
    const strongRollingWinnerProtectArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: true,
      matureGivebackExit: true,
      p2ConcentrationPolicy: 'UNBOUNDED',
      rollingOpportunityGatePolicy: strongRollingV59OpportunityGatePolicy,
    })
    const retireRollingWinnerProtectArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: true,
      matureGivebackExit: true,
      p2ConcentrationPolicy: 'UNBOUNDED',
      rollingOpportunityGatePolicy: retireRollingV59OpportunityGatePolicy,
    })
    const allocEdgePureArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'UNBOUNDED',
      marginalAllocationPolicy: defaultXenonMarginalAllocationPolicy,
    })
    const allocEdgeCashHurdledArm = yield* runV59CausalArm(ctx, {
      winnerHoldExtension: false,
      p2ConcentrationPolicy: 'UNBOUNDED',
      marginalAllocationPolicy: cashHurdledXenonMarginalAllocationPolicy,
    })

    const legacyFourArmGaps = [
      ...new Set([...controlArm.gaps, ...p2SingleLegArm.gaps, ...winnerHoldArm.gaps, ...combinedArm.gaps]),
    ].sort()
    const winnerProtectGaps = [...new Set([...legacyFourArmGaps, ...winnerProtectArm.gaps])].sort()
    const retireRollingGaps = [...new Set([...legacyFourArmGaps, ...retireRollingWinnerProtectArm.gaps])].sort()
    const strongRollingPairGaps = [
      ...new Set([...legacyFourArmGaps, ...strongRollingArm.gaps, ...strongRollingWinnerProtectArm.gaps]),
    ].sort()
    const allocEdgePairGaps = [
      ...new Set([...legacyFourArmGaps, ...allocEdgePureArm.gaps, ...allocEdgeCashHurdledArm.gaps]),
    ].sort()
    // Preserve strict 4-arm completeness for the legacy suite without letting counterfactual
    // path-divergence gaps on winnerProtect / strongRolling* / allocEdge* poison unrelated arms.
    const legacyIncomplete = isContextIncomplete(ctx, legacyFourArmGaps)
    const winnerProtectIncomplete = isContextIncomplete(ctx, winnerProtectGaps)
    const retireRollingIncomplete = isContextIncomplete(ctx, retireRollingGaps)
    const strongRollingIncomplete = isContextIncomplete(ctx, strongRollingPairGaps)
    const allocEdgeIncomplete = isContextIncomplete(ctx, allocEdgePairGaps)

    const matchedControlChallenger = yield* buildReceiptFromArm(
      xenonV59CausalControlChallengerId,
      input.sessionDate,
      controlArm,
      legacyIncomplete,
    )
    const p2SingleLegChallenger = yield* buildReceiptFromArm(
      xenonV59P2SingleLegChallengerId,
      input.sessionDate,
      p2SingleLegArm,
      legacyIncomplete,
    )
    const winnerHoldChallenger = yield* buildReceiptFromArm(
      xenonV59WinnerHoldChallengerId,
      input.sessionDate,
      winnerHoldArm,
      legacyIncomplete,
    )
    const winnerProtectChallenger = yield* buildReceiptFromArm(
      xenonV59WinnerProtectChallengerId,
      input.sessionDate,
      winnerProtectArm,
      winnerProtectIncomplete,
    )
    const p2SingleLegWinnerHoldChallenger = yield* buildReceiptFromArm(
      xenonV59P2SingleLegWinnerHoldChallengerId,
      input.sessionDate,
      combinedArm,
      legacyIncomplete,
    )
    const strongRollingChallenger = yield* buildReceiptFromArm(
      xenonV59StrongRollingChallengerId,
      input.sessionDate,
      strongRollingArm,
      strongRollingIncomplete,
    )
    const strongRollingWinnerProtectChallenger = yield* buildReceiptFromArm(
      xenonV59StrongRollingWinnerProtectChallengerId,
      input.sessionDate,
      strongRollingWinnerProtectArm,
      strongRollingIncomplete,
    )
    const retireRollingWinnerProtectChallenger = yield* buildReceiptFromArm(
      xenonV59RetireRollingWinnerProtectChallengerId,
      input.sessionDate,
      retireRollingWinnerProtectArm,
      retireRollingIncomplete,
    )
    const allocEdgePureChallenger = yield* buildReceiptFromArm(
      xenonV59AllocEdgePureChallengerId,
      input.sessionDate,
      allocEdgePureArm,
      allocEdgeIncomplete,
    )
    const allocEdgeCashHurdledChallenger = yield* buildReceiptFromArm(
      xenonV59AllocEdgeCashHurdledChallengerId,
      input.sessionDate,
      allocEdgeCashHurdledArm,
      allocEdgeIncomplete,
    )

    return {
      matchedControlChallenger,
      p2SingleLegChallenger,
      winnerHoldChallenger,
      winnerProtectChallenger,
      p2SingleLegWinnerHoldChallenger,
      strongRollingChallenger,
      strongRollingWinnerProtectChallenger,
      retireRollingWinnerProtectChallenger,
      allocEdgePureChallenger,
      allocEdgeCashHurdledChallenger,
      winnerHoldPolicyHash: xenonDirectionalWinnerHoldPolicyHash,
      matureGivebackPolicyHash: xenonMatureGivebackPolicyHash,
      p2SelectionPolicyHash: v59P2SingleLegSelectionPolicyHash,
      strongRollingGatePolicyHash: strongRollingV59OpportunityGatePolicyHash,
      retireRollingGatePolicyHash: retireRollingV59OpportunityGatePolicyHash,
      allocEdgePurePolicyHash,
      allocEdgeCashHurdledPolicyHash,
      matchedControlLegs: controlArm.sim.legs,
      p2SingleLegLegs: p2SingleLegArm.sim.legs,
      winnerHoldLegs: winnerHoldArm.sim.legs,
      winnerProtectLegs: winnerProtectArm.sim.legs,
      p2SingleLegWinnerHoldLegs: combinedArm.sim.legs,
      strongRollingLegs: strongRollingArm.sim.legs,
      strongRollingWinnerProtectLegs: strongRollingWinnerProtectArm.sim.legs,
      retireRollingWinnerProtectLegs: retireRollingWinnerProtectArm.sim.legs,
      allocEdgePureLegs: allocEdgePureArm.sim.legs,
      allocEdgeCashHurdledLegs: allocEdgeCashHurdledArm.sim.legs,
      winnerHoldExtendedLegCount: winnerHoldArm.sim.extendedLegCount,
      winnerProtectExtendedLegCount: winnerProtectArm.sim.extendedLegCount,
      combinedExtendedLegCount: combinedArm.sim.extendedLegCount,
      strongRollingWinnerProtectExtendedLegCount: strongRollingWinnerProtectArm.sim.extendedLegCount,
      retireRollingWinnerProtectExtendedLegCount: retireRollingWinnerProtectArm.sim.extendedLegCount,
      winnerProtectMatureGivebackExitCount: winnerProtectArm.sim.matureGivebackExitCount,
      strongRollingWinnerProtectMatureGivebackExitCount: strongRollingWinnerProtectArm.sim.matureGivebackExitCount,
      retireRollingWinnerProtectMatureGivebackExitCount: retireRollingWinnerProtectArm.sim.matureGivebackExitCount,
      strongRollingBlockedWindows: strongRollingArm.sim.rollingGateStats?.blockedWindows ?? 0,
      retireRollingBlockedWindows: retireRollingWinnerProtectArm.sim.rollingGateStats?.blockedWindows ?? 0,
      p2SingleLegDroppedCount: p2SingleLegArm.sim.p2ConcentrationDroppedCount,
      combinedP2DroppedCount: combinedArm.sim.p2ConcentrationDroppedCount,
      coverageGaps: legacyFourArmGaps,
      controlNetPnlMicros: legacyIncomplete ? null : controlArm.net.toString(),
      p2SingleLegNetPnlMicros: legacyIncomplete ? null : p2SingleLegArm.net.toString(),
      winnerHoldNetPnlMicros: legacyIncomplete ? null : winnerHoldArm.net.toString(),
      winnerProtectNetPnlMicros: winnerProtectIncomplete ? null : winnerProtectArm.net.toString(),
      p2SingleLegWinnerHoldNetPnlMicros: legacyIncomplete ? null : combinedArm.net.toString(),
      strongRollingNetPnlMicros: strongRollingIncomplete ? null : strongRollingArm.net.toString(),
      strongRollingWinnerProtectNetPnlMicros: strongRollingIncomplete
        ? null
        : strongRollingWinnerProtectArm.net.toString(),
      retireRollingWinnerProtectNetPnlMicros: retireRollingIncomplete
        ? null
        : retireRollingWinnerProtectArm.net.toString(),
      allocEdgePureNetPnlMicros: allocEdgeIncomplete ? null : allocEdgePureArm.net.toString(),
      allocEdgeCashHurdledNetPnlMicros: allocEdgeIncomplete ? null : allocEdgeCashHurdledArm.net.toString(),
      p2SingleLegNetDeltaMicros: legacyIncomplete ? null : (p2SingleLegArm.net - controlArm.net).toString(),
      winnerHoldNetDeltaMicros: legacyIncomplete ? null : (winnerHoldArm.net - controlArm.net).toString(),
      winnerProtectNetDeltaMicros: winnerProtectIncomplete ? null : (winnerProtectArm.net - controlArm.net).toString(),
      p2SingleLegWinnerHoldNetDeltaMicros: legacyIncomplete ? null : (combinedArm.net - controlArm.net).toString(),
      strongRollingNetDeltaMicros: strongRollingIncomplete ? null : (strongRollingArm.net - controlArm.net).toString(),
      strongRollingWinnerProtectNetDeltaMicros: strongRollingIncomplete
        ? null
        : (strongRollingWinnerProtectArm.net - controlArm.net).toString(),
      retireRollingWinnerProtectNetDeltaMicros: retireRollingIncomplete
        ? null
        : (retireRollingWinnerProtectArm.net - controlArm.net).toString(),
      allocEdgePureNetDeltaMicros: allocEdgeIncomplete ? null : (allocEdgePureArm.net - controlArm.net).toString(),
      allocEdgeCashHurdledNetDeltaMicros: allocEdgeIncomplete
        ? null
        : (allocEdgeCashHurdledArm.net - controlArm.net).toString(),
      combinedVsP2SingleLegNetDeltaMicros: legacyIncomplete ? null : (combinedArm.net - p2SingleLegArm.net).toString(),
      combinedVsWinnerHoldNetDeltaMicros: legacyIncomplete ? null : (combinedArm.net - winnerHoldArm.net).toString(),
    }
  })

const excludingBestSession = (values: readonly bigint[]): bigint | null => {
  if (values.length < 2) return null
  let total = 0n
  let best = values[0]!
  for (const v of values) {
    total += v
    if (v > best) best = v
  }
  return total - best
}

const pairedBookNet = (legs: readonly XenonTheoreticalLeg[], date: string | null) => {
  if (legs.length === 0) return Result.succeed(0n)
  if (date === null) return Result.succeed(legs.reduce((net, leg) => net + BigInt(leg.netPnlMicros), 0n))
  const fills = legs.flatMap((leg) => {
    const shares = BigInt(leg.shares)
    const long = leg.side === 'LONG'
    return [
      regulatoryFill(leg.symbol, long ? 'buy' : 'sell', shares, BigInt(leg.entryPriceMicros)),
      regulatoryFill(leg.symbol, long ? 'sell' : 'buy', shares, BigInt(leg.exitPriceMicros)),
    ]
  })
  const gross = legs.reduce((sum, leg) => sum + BigInt(leg.grossPnlMicros), 0n)
  return Result.map(regulatoryFees(fills, date), (fees) => gross - fees)
}

type SymbolImpacts = Map<string, { changed: boolean; delta: bigint; withBasket: bigint }>

const sameFills = (a: readonly XenonTheoreticalLeg[], b: readonly XenonTheoreticalLeg[]) =>
  a.length === b.length &&
  a.every((leg, i) => {
    const other = b[i]!
    return (
      leg.symbol === other.symbol &&
      leg.side === other.side &&
      leg.shares === other.shares &&
      leg.entryPriceMicros === other.entryPriceMicros &&
      leg.exitPriceMicros === other.exitPriceMicros
    )
  })

// Reprice both books at the original fills. These marginal sensitivities do
// not add up to the session delta because regulatory fees round per session.
// A symbol must change fills somewhere, but remove it on every measured date.
const pairedConcentration = (
  before: readonly XenonTheoreticalLeg[],
  after: readonly XenonTheoreticalLeg[],
  date: string | null,
  contributions: readonly SymbolImpacts[],
  linked: ReadonlyMap<string, string | null>,
) =>
  Result.gen(function* () {
    if (sameFills(before, after)) return 0n
    const delta = (yield* pairedBookNet(after, date)) - (yield* pairedBookNet(before, date))
    for (const symbol of new Set([...before, ...after].map((leg) => leg.symbol))) {
      const changed = !sameFills(
        before.filter((leg) => leg.symbol === symbol),
        after.filter((leg) => leg.symbol === symbol),
      )
      const original = before.filter((leg) => leg.symbol !== symbol)
      const revised = after.filter((leg) => leg.symbol !== symbol)
      const marginal = delta - (yield* pairedBookNet(revised, date)) + (yield* pairedBookNet(original, date))
      // Veto stress removes a symbol only on dates when it drove a veto.
      // It may be an approved hedge for a different veto on another date.
      const family = linked.get(symbol)
      let withBasket = family === undefined ? 0n : marginal
      if (family != null) {
        const independent = (leg: XenonTheoreticalLeg) => !leg.tag.startsWith(family)
        withBasket =
          delta -
          (yield* pairedBookNet(revised.filter(independent), date)) +
          (yield* pairedBookNet(original.filter(independent), date))
      }
      for (const impacts of contributions) {
        const previous = impacts.get(symbol)
        impacts.set(symbol, {
          changed: previous?.changed === true || changed,
          delta: (previous?.delta ?? 0n) + marginal,
          withBasket: (previous?.withBasket ?? 0n) + withBasket,
        })
      }
    }
    return delta
  })

const rankedImpacts = (impacts: SymbolImpacts) =>
  [...impacts]
    .flatMap(([symbol, { changed, delta }]) => (changed && delta !== 0n ? [[symbol, delta] as const] : []))
    .toSorted((a, b) => (a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : compareCodePoint(a[0], b[0])))

const excludingTopVeto = (impacts: SymbolImpacts, total: bigint) => {
  let top: bigint | null = null
  for (const { changed, withBasket } of impacts.values()) {
    if (changed && (top === null || withBasket > top)) top = withBasket
  }
  return top === null ? null : total - top
}

// EXTRA_LIVE can repeat an approved candidate's key and minute. Only match
// priced deterministic legs. A missing comparison is a gap, never a zero.
const pairedBooks = (receipt: XenonParityShadowReceipt, approval: XenonV59ApprovalParity) => {
  const legs = receipt.theoreticalLegs
  const rows = receipt.comparisons.filter((c) => c.matchStatus !== 'EXTRA_LIVE')
  if (
    legs.length !== receipt.theoreticalLegCount ||
    rows.length !== legs.length ||
    approval.v59GatedTrajectoryLegCount !== approval.v59GatedTrajectoryLegs.length
  )
    return null
  const byKey = new Map(rows.map((c) => [`${c.key}|${c.signalMinute}`, c]))
  const approved: XenonTheoreticalLeg[] = []
  const evaluated: XenonTheoreticalLeg[] = []
  const blocked: XenonTheoreticalLeg[] = []
  const vetoes: XenonTheoreticalLeg[] = []
  for (const leg of legs) {
    const key = `${legKey(leg.symbol, leg.side, leg.tag)}|${leg.signalMinute}`
    const row = byKey.get(key)
    if (row?.theoreticalNetPnlMicros !== leg.netPnlMicros) return null
    byKey.delete(key)
    if (row.v59Disposition === 'NOT_EVALUATED_PATH_DIVERGENT') continue
    if (row.v59Disposition === 'APPROVED') approved.push(leg)
    else if (row.v59Disposition === 'VETOED' || row.v59Disposition === 'BASKET_DROPPED') blocked.push(leg)
    else return null
    if (row.v59Disposition === 'VETOED') vetoes.push(leg)
    evaluated.push(leg)
  }
  if (
    (approval.pairedEvidenceStatus === 'NO_EVALUATED_CANDIDATES') !== (legs.length === 0) ||
    (blocked.length > 0 && vetoes.length === 0) ||
    blocked.reduce((sum, leg) => sum - BigInt(leg.netPnlMicros), 0n) !==
      BigInt(approval.pairedApprovalIncrementalNetPnlMicros)
  )
    return null

  // F1 resizes its hedge and F3 keeps matched pairs. Stress the whole linked
  // opening as well as the symbol. Never count a redundant direction veto as
  // a separate cause when its required hedge was already vetoed.
  const linked = new Map<string, string | null>()
  const hasHedge = legs.some((leg) => leg.tag === 'F1_MEGA_HEDGE')
  const vetoedHedge = vetoes.some((leg) => leg.tag === 'F1_MEGA_HEDGE')
  for (const vote of vetoes) {
    if (vetoedHedge && vote.tag.startsWith('F1_DIR_')) continue
    if (!linked.has(vote.symbol)) linked.set(vote.symbol, null)
    if (vote.tag.startsWith('F1_') && hasHedge) linked.set(vote.symbol, 'F1_')
    if (
      vote.tag.startsWith('F3_W1A_') &&
      blocked.some((leg) => leg.tag.startsWith('F3_W1A_') && leg.side !== vote.side)
    )
      linked.set(vote.symbol, 'F3_')
  }
  return { approved, evaluated, linked }
}

export const summarizeXenonV59PairedEvidence = (
  receipts: readonly XenonParityShadowReceipt[],
  options?: {
    readonly minPairedSessions?: number
    readonly unavailableSessionDates?: readonly string[]
    // No verified calendar link to the next observation. Reset the evidence
    // minimum after this date without dropping measured P&L or inventing a date.
    readonly unverifiedAfter?: string
  },
): Result.Result<XenonV59PairedEvidenceSummary, XenonParityError> => {
  const minPairedSessions = options?.minPairedSessions ?? DEFAULT_MIN_PAIRED_SESSIONS
  if (!Number.isInteger(minPairedSessions) || minPairedSessions < 1) {
    return Result.fail({ _tag: 'XenonParityError', message: 'minPairedSessions must be a positive integer' })
  }
  const v59Receipts = receipts
    .filter(
      (receipt) => receipt.protocolSchemaVersion === 'bayn.jev.protocol.v59' || receipt.v59ApprovalParity !== null,
    )
    .toSorted((a, b) => compareCodePoint(a.sessionDate, b.sessionDate))

  const unavailable = options?.unavailableSessionDates ?? []
  const dates = [...v59Receipts.map((row) => row.sessionDate), ...unavailable]
  if (new Set(dates).size !== dates.length) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Repeated v59 session date' })
  }
  const lastUnavailable = unavailable.reduce(
    (latest, date) => (date > latest ? date : latest),
    options?.unverifiedAfter ?? '',
  )
  let pairedMeasuredSessions = 0
  const measuredSinceGap: XenonParityShadowReceipt[] = []
  let cleanNoSignalSessions = 0
  let v59BlockedNoTradeSessions = 0
  let partialOrIncompleteSessions = unavailable.length
  let positiveIncrementalSessions = 0
  let negativeIncrementalSessions = 0
  let flatIncrementalSessions = 0

  let cumulativeEvaluatedDeterministic = 0n
  let cumulativeApprovedTheoretical = 0n
  let cumulativePairedIncremental = 0n
  let cumulativeVetoed = 0n
  let cumulativeBasketDropped = 0n
  let cumulativeJevUnavailable = 0n
  let cumulativePreFilterBlocked = 0n
  let cumulativeUnattributedMissed = 0n
  let cumulativeConvictionVsDet = 0n
  let cumulativeConvictionVsActive = 0n
  let cumulativeGatedNet = 0n
  let cumulativeGatedVsDet = 0n

  const pairedIncrementalBpsValues: number[] = []
  const sessionIncrementals: bigint[] = []
  const sessionGatedDeltas: bigint[] = []
  const incrementalBySymbol: SymbolImpacts = new Map()
  let repricedIncremental = 0n
  let reconstructedGatedDelta = 0n
  const gatedDeltaBySymbol: SymbolImpacts = new Map()

  for (const receipt of v59Receipts) {
    const approval = receipt.v59ApprovalParity
    const books = approval === null ? null : pairedBooks(receipt, approval)
    if (
      approval === null ||
      books === null ||
      receipt.liveNetPnlMicros === null ||
      receipt.status === 'INCOMPLETE' ||
      receipt.coverageGaps.length > 0 ||
      approval.jevUnavailableCount > 0 ||
      approval.unmatchedJevEvaluationCount > 0 ||
      approval.unattributedMissedCount > 0 ||
      (approval.pairedEvidenceStatus !== 'MEASURED' && approval.pairedEvidenceStatus !== 'NO_EVALUATED_CANDIDATES') ||
      approval.preFilterBlockedCount > 0 ||
      approval.v59GatedCoverageGaps.length > 0
    ) {
      partialOrIncompleteSessions += 1
      measuredSinceGap.length = 0
      continue
    }
    if (approval.pairedEvidenceStatus === 'NO_EVALUATED_CANDIDATES') {
      cleanNoSignalSessions += 1
      continue
    }
    // A gap restarts the evidence minimum, never the cumulative P&L.
    pairedMeasuredSessions += 1
    if (receipt.sessionDate > lastUnavailable) measuredSinceGap.push(receipt)
    if (approval.sessionClassification === 'MEASURED_NO_TRADE_V59_BLOCKED') {
      v59BlockedNoTradeSessions += 1
    }

    const inc = BigInt(approval.pairedApprovalIncrementalNetPnlMicros)
    const gatedDelta = BigInt(approval.v59GatedTrajectoryVsDeterministicNetPnlMicros)
    sessionGatedDeltas.push(gatedDelta)
    if (inc > 0n) positiveIncrementalSessions += 1
    else if (inc < 0n) negativeIncrementalSessions += 1
    else flatIncrementalSessions += 1

    cumulativeEvaluatedDeterministic += BigInt(approval.evaluatedDeterministicNetPnlMicros)
    cumulativeApprovedTheoretical += BigInt(approval.approvedTheoreticalNetPnlMicros)
    cumulativePairedIncremental += inc
    cumulativeVetoed += BigInt(approval.vetoedTheoreticalNetPnlMicros)
    cumulativeBasketDropped += BigInt(approval.basketDroppedTheoreticalNetPnlMicros)
    cumulativeJevUnavailable += BigInt(approval.jevUnavailableTheoreticalNetPnlMicros)
    cumulativePreFilterBlocked += BigInt(approval.preFilterBlockedTheoreticalNetPnlMicros)
    cumulativeUnattributedMissed += BigInt(approval.unattributedMissedTheoreticalNetPnlMicros)
    cumulativeConvictionVsDet += BigInt(approval.convictionVsDeterministicIncrementalNetPnlMicros)
    cumulativeConvictionVsActive += BigInt(approval.convictionVsActiveIncrementalNetPnlMicros)
    cumulativeGatedNet += BigInt(approval.v59GatedTrajectoryNetPnlMicros)
    cumulativeGatedVsDet += gatedDelta

    if (approval.pairedApprovalIncrementalBps !== null) {
      pairedIncrementalBpsValues.push(approval.pairedApprovalIncrementalBps)
    }

    const gated = approval.v59GatedTrajectoryLegs
    const regulatoryDate =
      receipt.feeBpsPerSide === 0 &&
      (receipt.theoreticalFeesMicros !== '0' || approval.v59GatedTrajectoryFeesMicros !== '0')
        ? receipt.sessionDate
        : null

    // The static receipt keeps each fill's original fee allocation. For the
    // concentration test, reprice the evaluated and approved subsets instead.
    const { approved, evaluated, linked } = books
    // Identical arms share one repricing pass. A delay, hedge resize or path
    // divergence requires its own valuation.
    const shared = evaluated.length === receipt.theoreticalLegs.length && sameFills(approved, gated)
    const paired = pairedConcentration(
      evaluated,
      approved,
      regulatoryDate,
      shared ? [incrementalBySymbol, gatedDeltaBySymbol] : [incrementalBySymbol],
      linked,
    )
    if (Result.isFailure(paired)) return Result.fail(paired.failure)
    repricedIncremental += paired.success
    sessionIncrementals.push(paired.success)
    const trajectory = shared
      ? paired
      : pairedConcentration(receipt.theoreticalLegs, gated, regulatoryDate, [gatedDeltaBySymbol], linked)
    if (Result.isFailure(trajectory)) return Result.fail(trajectory.failure)
    reconstructedGatedDelta += trajectory.success
  }

  const sortedSymbols = rankedImpacts(incrementalBySymbol)
  const topEntry = sortedSymbols[0] ?? null
  const incrementalExTop = topEntry !== null ? repricedIncremental - topEntry[1] : null
  const incrementalExVeto = excludingTopVeto(incrementalBySymbol, repricedIncremental)
  const gatedDeltaExVeto = excludingTopVeto(gatedDeltaBySymbol, reconstructedGatedDelta)
  const topSymbolShare =
    topEntry !== null && repricedIncremental !== 0n
      ? Number((Number(topEntry[1]) / Number(repricedIncremental)).toFixed(6))
      : null
  const incrementalExBestSession = excludingBestSession(sessionIncrementals)

  const sortedGatedSymbols = rankedImpacts(gatedDeltaBySymbol)
  const topGatedEntry = sortedGatedSymbols[0] ?? null
  const gatedDeltaExTop = topGatedEntry !== null ? reconstructedGatedDelta - topGatedEntry[1] : null
  const topGatedSymbolShare =
    topGatedEntry !== null && cumulativeGatedVsDet !== 0n
      ? Number((Number(topGatedEntry[1]) / Number(cumulativeGatedVsDet)).toFixed(6))
      : null
  const gatedDeltaExBestSession = excludingBestSession(sessionGatedDeltas)

  const staticNonPositive = repricedIncremental <= 0n
  const singleVetoDependent = (incrementalExVeto ?? 0n) <= 0n || (gatedDeltaExVeto ?? 0n) <= 0n
  const staticSymbolConcentrated = topEntry === null || (incrementalExTop ?? 0n) <= 0n
  const staticSessionConcentrated = incrementalExBestSession !== null && incrementalExBestSession <= 0n
  const gatedNonPositive = cumulativeGatedVsDet <= 0n || reconstructedGatedDelta !== cumulativeGatedVsDet
  const gatedSymbolConcentrated = topGatedEntry === null || (gatedDeltaExTop ?? 0n) <= 0n
  const gatedSessionConcentrated = gatedDeltaExBestSession !== null && gatedDeltaExBestSession <= 0n

  let verdict: XenonV59PairedEvidenceSummary['verdict'] =
    measuredSinceGap.length < minPairedSessions
      ? 'INSUFFICIENT_PAIRED_EVIDENCE'
      : staticNonPositive ||
          singleVetoDependent ||
          staticSymbolConcentrated ||
          staticSessionConcentrated ||
          gatedNonPositive ||
          gatedSymbolConcentrated ||
          gatedSessionConcentrated
        ? 'NEGATIVE_OR_ZERO_INCREMENTAL_EDGE'
        : 'POSITIVE_INCREMENTAL_EDGE'

  // A fresh run must stand on its own and cannot erase earlier losses. This
  // second pass contains measured receipts only, so it cannot recurse again.
  if (verdict === 'POSITIVE_INCREMENTAL_EDGE' && measuredSinceGap.length < pairedMeasuredSessions) {
    const recent = summarizeXenonV59PairedEvidence(measuredSinceGap, { minPairedSessions })
    if (Result.isFailure(recent)) return Result.fail(recent.failure)
    verdict = recent.success.verdict
  }

  const material = {
    schemaVersion: 'bayn.xenon-v59-paired-evidence.v2' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    minPairedSessions,
    totalSessions: dates.length,
    pairedMeasuredSessions,
    pairedMeasuredSessionsSinceLastGap: measuredSinceGap.length,
    verdictBasis: 'REPRICED_FIXED_FILLS' as const,
    cleanNoSignalSessions,
    v59BlockedNoTradeSessions,
    partialOrIncompleteSessions,
    positiveIncrementalSessions,
    negativeIncrementalSessions,
    flatIncrementalSessions,
    cumulativeEvaluatedDeterministicNetPnlMicros: cumulativeEvaluatedDeterministic.toString(),
    cumulativeApprovedTheoreticalNetPnlMicros: cumulativeApprovedTheoretical.toString(),
    cumulativePairedIncrementalNetPnlMicros: cumulativePairedIncremental.toString(),
    cumulativeVetoedTheoreticalNetPnlMicros: cumulativeVetoed.toString(),
    cumulativeBasketDroppedTheoreticalNetPnlMicros: cumulativeBasketDropped.toString(),
    cumulativeJevUnavailableTheoreticalNetPnlMicros: cumulativeJevUnavailable.toString(),
    cumulativePreFilterBlockedTheoreticalNetPnlMicros: cumulativePreFilterBlocked.toString(),
    cumulativeUnattributedMissedTheoreticalNetPnlMicros: cumulativeUnattributedMissed.toString(),
    cumulativeConvictionVsDeterministicIncrementalNetPnlMicros: cumulativeConvictionVsDet.toString(),
    cumulativeConvictionVsActiveIncrementalNetPnlMicros: cumulativeConvictionVsActive.toString(),
    cumulativeV59GatedTrajectoryNetPnlMicros: cumulativeGatedNet.toString(),
    cumulativeV59GatedTrajectoryVsDeterministicNetPnlMicros: cumulativeGatedVsDet.toString(),
    meanDailyPairedIncrementalBps: meanOrNull(pairedIncrementalBpsValues),
    concentration: {
      repricedIncrementalNetPnlMicros: repricedIncremental.toString(),
      incrementalExcludingTopVetoMicros: incrementalExVeto?.toString() ?? null,
      distinctContributingSymbols: sortedSymbols.length,
      topSymbol: topEntry?.[0] ?? null,
      topSymbolIncrementalMicros: topEntry?.[1].toString() ?? null,
      topSymbolShareOfIncremental: topSymbolShare,
      incrementalExcludingTopSymbolMicros: incrementalExTop?.toString() ?? null,
      incrementalExcludingBestSessionMicros: incrementalExBestSession?.toString() ?? null,
    },
    gatedConcentration: {
      distinctContributingSymbols: sortedGatedSymbols.length,
      topSymbol: topGatedEntry?.[0] ?? null,
      deltaExcludingTopVetoMicros: gatedDeltaExVeto?.toString() ?? null,
      topSymbolDeltaMicros: topGatedEntry?.[1].toString() ?? null,
      topSymbolShareOfDelta: topGatedSymbolShare,
      deltaExcludingTopSymbolMicros: gatedDeltaExTop?.toString() ?? null,
      deltaExcludingBestSessionMicros: gatedDeltaExBestSession?.toString() ?? null,
    },
    verdict,
  }
  const hashed = canonicalHashV1Result(material)
  if (Result.isFailure(hashed)) {
    return Result.fail({ _tag: 'XenonParityError', message: 'Failed to hash v59 paired evidence summary' })
  }
  return Result.succeed({ ...material, contentHash: hashed.success })
}
