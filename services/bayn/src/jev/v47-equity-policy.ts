import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { unchokedSessionHoldDynamicExitPolicy } from '../execution/dynamic-exit-policy'
import { defaultAdaptiveStopCollarPolicy } from '../execution/exit-pricing'
import { JevContractError } from './contract'
import {
  applyCrossAssetPositionMultiplier,
  CrossAssetMissingBenchmarkBehavior,
  CrossAssetLeadLagSide,
  CrossAssetLeadLagStatus,
  evaluateCrossAssetHeadwindMultiplier,
  isMissingBenchmarkAvailabilityReason,
  neutralFallbackCrossAssetLeadLagPolicy,
  selectCausalBenchmarkBarPair,
  type CrossAssetBenchmarkBar,
} from './cross-asset-alpha-signal'
import { defaultFlowExhaustionGatePolicy } from './flow-exhaustion-gate'
import { neutralFallbackHftOfiGatePolicy } from './hft-ofi-gate'
import { intradayExecutionModel, sp100EntrySymbols } from '../strategy/intraday-market'
import {
  timedCooldownIntradayAlphaFilterPolicy,
  v51TimedCooldownIntradayAlphaFilterPolicy,
  v52TimedCooldownIntradayAlphaFilterPolicy,
  v54TimedCooldownIntradayAlphaFilterPolicy,
} from './intraday-alpha-filter'
import { v52BreadthRegimeUnchokedPolicy } from './intraday-regime-policy'
import type { PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { calOnlyV53OosFoldPolicy } from './probability-calibration'
import { hasCompositeEntryProtocol, isXenonTripleRiskRequested, type XenonRiskScaleInput } from './protocol-features'
import {
  jevProtocolDescriptor,
  type JevAlphaFilterProfile,
  type JevBreakevenProfile,
  type JevPortfolioRiskProfile,
  type JevRiskParityProfile,
  type JevTradeAnchoredProfile,
} from './protocol-registry'
import { defaultRiskParitySizingPolicy, type EntrySizingMode } from './risk-parity-sizing'
import { defaultShortLiquidityGatePolicyV2, type ShortLiquidityGatePolicyV2 } from './short-liquidity-gate'
import {
  defaultTradeAnchoredEntryPolicy,
  defaultTradeAnchoredEntryPolicyV2,
  type AnyTradeAnchoredEntryPolicy,
  type TradeAnchoredEntryPolicy,
  type TradeAnchoredEntryPolicyV2,
} from './trade-anchored-entry'

export const v47RiskParityPolicy = Object.freeze({ ...defaultRiskParitySizingPolicy, riskBudgetBps: 18 })
export const v52MaximumPositions = 4 as const
export const v52MaximumGrossWeight = 1.5
export const v52MaximumSymbolWeight = 0.5
export const v52TargetExtensionMultiplierBps = 15_000 as const
export const v52RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 45,
  maximumWeightBps: 5_000,
})
export const v52PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v52MaximumPositions,
  maxPortfolioGrossWeightBps: 15_000,
  maxPortfolioNetDirectionalWeightBps: 10_000,
  maxAggregateOpenRiskBps: 180,
  maxPerPositionWeightBps: 5_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 45,
  hardHaltDrawdownBps: 180,
})

/**
 * W2 10x intraday policy for v53 on Paper Account #1:
 * Strictly inside existing bayn.execution-risk-policy.v6 caps ($180k gross, $100k net, $117k single
 * order/symbol, $5k daily loss, $10k drawdown) with zero symbol blacklists (MU fully retained).
 */
export const v53MaximumPositions = 4 as const
export const v53MaximumGrossWeight = 1.8
export const v53MaximumSymbolWeight = 0.8
export const v53RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 75,
  maximumWeightBps: 8_000,
})
export const v53PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v53MaximumPositions,
  maxPortfolioGrossWeightBps: 18_000,
  maxPortfolioNetDirectionalWeightBps: 10_000,
  maxAggregateOpenRiskBps: 300,
  maxPerPositionWeightBps: 8_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 75,
  hardHaltDrawdownBps: 300,
})

/**
 * W4 10x+ intraday policy for v54 on Paper Account #1:
 * Strictly inside existing bayn.execution-risk-policy.v6 caps ($180k gross, $100k net, $117k single
 * order/symbol, $5k daily loss, $10k drawdown) with zero symbol blacklists (MU fully retained).
 */
export const v54MaximumPositions = 4 as const
export const v54MaximumGrossWeight = 1.8
export const v54MaximumSymbolWeight = 1.0
export const v54RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 100,
  maximumWeightBps: 10_000,
})
export const v54PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v54MaximumPositions,
  maxPortfolioGrossWeightBps: 18_000,
  maxPortfolioNetDirectionalWeightBps: 10_000,
  maxAggregateOpenRiskBps: 400,
  maxPerPositionWeightBps: 10_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 100,
  hardHaltDrawdownBps: 400,
})

/**
 * Wave 3 live S4 policy for v55 on Paper Account #1:
 * Strictly inside existing bayn.execution-risk-policy.v6 caps ($180k gross, $100k net, $117k single
 * order/symbol, $5k daily loss, $10k drawdown) with zero symbol blacklists (MU fully retained).
 * Wires all four verified Wave 1 & Wave 2 modules:
 * 1) unchoked 1.5x session hold (385m, ratchet: DISABLED)
 * 2) 2-DOF probability calibration & continuous [0x, 1.5x] EV sizing
 * 3) 10m relative flow-exhaustion gate (QQQ / fallback IWM, 25bp, FAIL_CLOSED)
 * 4) causal intraday breadth regime gate (30% entry, 25% flip exit, >=10 symbols, >=5m warmup)
 */
export const v55MaximumPositions = 4 as const
export const v55MaximumGrossWeight = 1.8
export const v55MaximumSymbolWeight = 1.0
export const v55HorizonMinutes = 385 as const
export const v55MaximumHoldingMinutes = 385 as const
export const v55ExecutionRiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 150,
  maximumWeightBps: 10_000,
})
export const v55UnchokedExitPolicy = unchokedSessionHoldDynamicExitPolicy

/**
 * Wave 5 live V7_2.5X_CAPPED policy for v56 on Paper Account #1:
 * Inside certified bayn.execution-risk-policy.v7 ($232,264 gross, $154,873 net, $139,358 sym/order,
 * $4,000 daily loss, $10,000 drawdown; Sandbox only) and bayn.jev-portfolio-risk-policy.v2.
 * Adds:
 * 1) live streaming 5s CKS OFI + Stoikov depth skew + tick-signed trade unanimous-adverse veto
 *    (`#17488` + `#17492`) with neutral passthrough when streaming buckets are absent/stale
 * 2) `#17470` adaptive stop-limit collar (`defaultAdaptiveStopCollarPolicy`) on protective stops
 * 3) `decisionDelaySeconds: 1` (verified against `#17493` 162ms mean / 177ms max Alpaca IEX bar arrival)
 */
export const v56MaximumPositions = 4 as const
export const v56MaximumGrossWeight = 2.5
export const v56MaximumSymbolWeight = 1.5
export const v56HorizonMinutes = 385 as const
export const v56MaximumHoldingMinutes = 385 as const
export const v56DecisionDelaySeconds = 1 as const
export const v56PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
  maxConcurrentPositions: v56MaximumPositions,
  maxPortfolioGrossWeightBps: 25_000,
  maxPortfolioNetDirectionalWeightBps: 16_670,
  maxAggregateOpenRiskBps: 375,
  maxPerPositionWeightBps: 15_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 167,
  hardHaltDrawdownBps: 400,
})
export const v56RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v2' as const,
  riskBudgetBps: 167,
  maximumWeightBps: 15_000,
})
export const v56ExecutionRiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v2' as const,
  riskBudgetBps: 251,
  maximumWeightBps: 15_000,
})
export const v58SafetyTakeProfitBps = 1_500 as const
export const v56HftOfiGatePolicy = neutralFallbackHftOfiGatePolicy
export const v56AdaptiveStopCollarPolicy = defaultAdaptiveStopCollarPolicy

/**
 * Wave 7 live V7_2.5X_CAPPED cutover policy for `bayn.jev.protocol.v57`:
 * Preserves 100% of `v56` & `bayn.execution-risk-policy.v7` (Sandbox only), adding:
 * 1) `bayn.jev-trade-anchored-entry-policy.v2` (mega-cap active-tape wide-IEX recovery up to 250bp)
 * 2) `bayn.jev-short-liquidity-gate-policy.v2` (trade-tape & 25% prior-1m vol / 5bp ADV short gate
 *    for the 16 mega-cap / ETF symbols, fixing the live -$460.53/day IEX 90% bid-depth starvation bug)
 */
export const v57TradeAnchoredEntryPolicy = defaultTradeAnchoredEntryPolicyV2
export const v57ShortLiquidityGatePolicy: ShortLiquidityGatePolicyV2 = defaultShortLiquidityGatePolicyV2
const v57ExecutionRiskParityMode: EntrySizingMode = Object.freeze({
  mode: 'risk-parity' as const,
  policy: v56ExecutionRiskParityPolicy,
  shortLiquidityGatePolicy: v57ShortLiquidityGatePolicy,
})

export const XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS = 25 as const
export const XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS = 10 as const

export const v59XenonTradeAnchoredEntryPolicy: TradeAnchoredEntryPolicyV2 = Object.freeze({
  ...defaultTradeAnchoredEntryPolicyV2,
  maximumEntryLimitOffsetBps: XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
})

/**
 * Opt-in shadow policy for Xenon v59 entry execution: preserves strict trade-anchored pricing on
 * wide single-venue IEX spreads (> 5bp), while avoiding pre-Jev touch clamping on tight spreads
 * (<= 5bp) so the configured 10bp entry limit offset remains intact across Jev/dispatch latency.
 */
export const v59MarketableTightTradeAnchoredEntryPolicy: TradeAnchoredEntryPolicyV2 = Object.freeze({
  ...v59XenonTradeAnchoredEntryPolicy,
  clampTightQuoteToDisplayedTouch: false,
})

/**
 * PAPER-only 3x Xenon risk successor (`bayn.jev.protocol.v60`) portfolio and sizing profiles.
 * Retains v59 cluster caps, maxConcurrentPositions=4, maxPerPositionWeightBps=15,000, and hardHaltDrawdownBps=400,
 * while raising gross/net to 30,000bp, aggregate open stop risk to 1,125bp (3x375bp), and risk budget to 210bp (3x70bp).
 */
export const v60MaximumPositions = 4 as const
export const v60MaximumGrossWeight = 3.0
export const v60MaximumSymbolWeight = 1.5
export const v60PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
  maxConcurrentPositions: v60MaximumPositions,
  maxPortfolioGrossWeightBps: 30_000,
  maxPortfolioNetDirectionalWeightBps: 30_000,
  maxAggregateOpenRiskBps: 1_125,
  maxPerPositionWeightBps: 15_000,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 210,
  hardHaltDrawdownBps: 400,
})
export const v60RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  schemaVersion: 'bayn.jev-risk-parity-sizing-policy.v2' as const,
  riskBudgetBps: 210,
  maximumWeightBps: 15_000,
})
const v60ExecutionRiskParityMode: EntrySizingMode = Object.freeze({
  mode: 'risk-parity' as const,
  policy: v60RiskParityPolicy,
  shortLiquidityGatePolicy: v57ShortLiquidityGatePolicy,
})

const portfolioRiskPoliciesByProfile: Readonly<Record<JevPortfolioRiskProfile, PortfolioRiskPolicy>> = Object.freeze({
  v52: v52PortfolioRiskPolicy,
  v53: v53PortfolioRiskPolicy,
  v54: v54PortfolioRiskPolicy,
  v56: v56PortfolioRiskPolicy,
  v60: v60PortfolioRiskPolicy,
})

export const shortLiquidityGatePolicyForProtocol = (protocol: {
  readonly schemaVersion: string
}): ShortLiquidityGatePolicyV2 | undefined =>
  jevProtocolDescriptor(protocol)?.capabilities.shortLiquidityGateV2 === true ? v57ShortLiquidityGatePolicy : undefined

export const hftOfiGatePolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  jevProtocolDescriptor(protocol)?.capabilities.hftOfiGate === true ? v56HftOfiGatePolicy : undefined

export const adaptiveStopCollarPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  jevProtocolDescriptor(protocol)?.capabilities.adaptiveStopCollar === true ? v56AdaptiveStopCollarPolicy : undefined

export const probabilityCalibrationPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  jevProtocolDescriptor(protocol)?.capabilities.probabilityCalibration === true ? calOnlyV53OosFoldPolicy : undefined

export const flowExhaustionGatePolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  jevProtocolDescriptor(protocol)?.capabilities.flowExhaustionGate === true
    ? defaultFlowExhaustionGatePolicy
    : undefined

export const intradayRegimePolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  jevProtocolDescriptor(protocol)?.capabilities.intradayRegime === true ? v52BreadthRegimeUnchokedPolicy : undefined

/**
 * Resolves the effective portfolio risk policy for a protocol.
 * For `bayn.jev.protocol.v60`, an omitted, false, baseline, contradictory, or failed risk-scale
 * selector fails closed to the 1x baseline (`v56PortfolioRiskPolicy`: 25,000bp gross, 16,670bp net,
 * 375bp aggregate open risk, 167bp risk budget). Only explicit 3x selection returns `v60PortfolioRiskPolicy`.
 */
export const portfolioRiskPolicyForProtocol = (
  protocol: { readonly schemaVersion: string },
  riskScale?: XenonRiskScaleInput,
): PortfolioRiskPolicy => {
  const profile = jevProtocolDescriptor(protocol)?.policyProfiles.portfolioRisk ?? 'v52'
  if (profile === 'v60') {
    return isXenonTripleRiskRequested(riskScale) ? v60PortfolioRiskPolicy : v56PortfolioRiskPolicy
  }
  return portfolioRiskPoliciesByProfile[profile]
}

export const effectiveProtocolExposureWeights = (
  protocol: {
    readonly schemaVersion: string
    readonly maximumGrossWeight: number
    readonly maximumSymbolWeight: number
  },
  riskScale?: XenonRiskScaleInput,
): { readonly maximumGrossWeight: number; readonly maximumSymbolWeight: number } => {
  const policy = portfolioRiskPolicyForProtocol(protocol, riskScale)
  return {
    maximumGrossWeight: Math.min(protocol.maximumGrossWeight, policy.maxPortfolioGrossWeightBps / 10_000),
    maximumSymbolWeight: Math.min(protocol.maximumSymbolWeight, policy.maxPerPositionWeightBps / 10_000),
  }
}

export const be30BufferBps = 5
export const be30LimitSlippageBps = 5
export const v51ProtectiveStopLimitSlippageBps = 20
export const v51EntryCutoffMinutesBeforeClose = 60
export const v51CandidateSymbols = Object.freeze(sp100EntrySymbols.filter((symbol) => symbol !== 'MU'))
export const v51IntradayExecutionModel = Object.freeze({
  ...intradayExecutionModel,
  order: Object.freeze({
    ...intradayExecutionModel.order,
    submissionCutoffBeforeCloseMs: v51EntryCutoffMinutesBeforeClose * 60_000,
  }),
})

export const v52EntryCutoffMinutesBeforeClose = 240
/**
 * 17 already-streaming torghut-core-equity-v3 liquid symbols (zero symbol blacklists — MU retained,
 * 100% contiguous 1m IEX bars, 35-392 IEX trades/min, populating all 3 diversification clusters:
 * MEGACAP_TECH [7], SEMICONDUCTORS [8], BROAD_INDEX [2]).
 */
export const v52CandidateSymbols = Object.freeze([
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'COHR',
  'GOOGL',
  'INTC',
  'IWM',
  'META',
  'MRVL',
  'MSFT',
  'MU',
  'NFLX',
  'NVDA',
  'QQQ',
  'SMH',
  'TSLA',
] as const)
export const v52IntradayExecutionModel = Object.freeze({
  ...intradayExecutionModel,
  order: Object.freeze({
    ...intradayExecutionModel.order,
    submissionCutoffBeforeCloseMs: v52EntryCutoffMinutesBeforeClose * 60_000,
  }),
})

export const v53EntryCutoffMinutesBeforeClose = 5 as const
export const v53EntryMaxMinutesFromOpen = 150 as const
export const v53IntradayExecutionModel = intradayExecutionModel

/**
 * Effective equity entry cutoff for a Jev protocol on a regular equity session:
 * min(session.closeAt - entryCutoffMinutesBeforeClose, session.openAt + entryMaxMinutesFromOpen).
 * For v53 (entryMaxMinutesFromOpen = 150, entryCutoffMinutesBeforeClose = 5):
 * - Regular 390m day (09:30–16:00 ET): 12:00:00 ET (150m after open; 240m before close).
 * - Shortened 210m half-day (09:30–13:00 ET, e.g. Christmas Eve 2026-12-24 / Black Friday): 12:00:00 ET
 *   (150m after open; 60m before close — keeps the 45m hold inside the session without producing an
 *   invalid CycleWindow where closeAt - 240m precedes openAt, while JevPurpose.Manage remains valid
 *   through close - 5m).
 */
export const jevEquityEntryCutoffMs = (
  protocol: {
    readonly entryCutoffMinutesBeforeClose: number
    readonly entryMaxMinutesFromOpen?: number | undefined
  },
  session: { readonly openAt: string; readonly closeAt: string },
): number => {
  const beforeCloseMs = Date.parse(session.closeAt) - protocol.entryCutoffMinutesBeforeClose * 60_000
  if (protocol.entryMaxMinutesFromOpen === undefined) return beforeCloseMs
  return Math.min(beforeCloseMs, Date.parse(session.openAt) + protocol.entryMaxMinutesFromOpen * 60_000)
}

const equityAlphaFilterPoliciesByProfile: Readonly<
  Record<JevAlphaFilterProfile, typeof timedCooldownIntradayAlphaFilterPolicy>
> = Object.freeze({
  v47: timedCooldownIntradayAlphaFilterPolicy,
  v51: v51TimedCooldownIntradayAlphaFilterPolicy,
  v52: v52TimedCooldownIntradayAlphaFilterPolicy,
  v54: v54TimedCooldownIntradayAlphaFilterPolicy,
})

export const protectiveStopLimitSlippageBps = (protocol: {
  readonly schemaVersion: string
  readonly maximumEntryLimitSlippageBps: number
}): number => jevProtocolDescriptor(protocol)?.protectiveStopLimitSlippageBps ?? protocol.maximumEntryLimitSlippageBps

export const rewardRiskStopLimitSlippageBps = (protocol: { readonly maximumEntryLimitSlippageBps: number }): number =>
  protocol.maximumEntryLimitSlippageBps

export const equityAlphaFilterPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  equityAlphaFilterPoliciesByProfile[jevProtocolDescriptor(protocol)?.policyProfiles.alphaFilter ?? 'v47']

export const targetExtensionMultiplierBpsForProtocol = (protocol: { readonly schemaVersion: string }): number =>
  jevProtocolDescriptor(protocol)?.targetExtensionMultiplierBps ?? 10_000

/**
 * Empirically verified free-IEX trade-anchored recovery for v52:
 * Recovers sparse single-venue IEX stub quotes (<=250 bps) when a fresh <=10s executed trade
 * agrees within 25 bps of the completed 1m bar close (preventing adverse selection against fast
 * morning breakouts during 5-8s inference while failing closed on broken books >250 bps or
 * stale trades >10s).
 */
export const v52TradeAnchoredEntryPolicy: TradeAnchoredEntryPolicy = Object.freeze({
  ...defaultTradeAnchoredEntryPolicy,
  maximumDisplayedIexSpreadBps: 250,
  maximumTradeToBarCloseDriftBps: 25,
  allowTradeOutsideQuoteEnvelope: true,
})

const tradeAnchoredEntryPoliciesByProfile: Readonly<Record<JevTradeAnchoredProfile, AnyTradeAnchoredEntryPolicy>> =
  Object.freeze({
    default: defaultTradeAnchoredEntryPolicy,
    v52: v52TradeAnchoredEntryPolicy,
    v57: v57TradeAnchoredEntryPolicy,
    v59: v59XenonTradeAnchoredEntryPolicy,
  })

export const tradeAnchoredEntryPolicyForProtocol = (protocol: {
  readonly schemaVersion: string
}): AnyTradeAnchoredEntryPolicy =>
  tradeAnchoredEntryPoliciesByProfile[jevProtocolDescriptor(protocol)?.policyProfiles.tradeAnchored ?? 'default']

export const be30Policy = Object.freeze({
  maximumHoldingMinutes: 45,
  maximumEvidenceAgeMs: defaultTradeAnchoredEntryPolicy.maximumQuoteAgeMs,
  ratchet: Object.freeze({ kind: 'FIXED_BPS', triggerBps: 30 } as const),
  stall: null,
})

export const v52Be20Policy = Object.freeze({
  ...be30Policy,
  ratchet: Object.freeze({ kind: 'FIXED_BPS', triggerBps: 20 } as const),
})

const bePoliciesByProfile: Readonly<
  Record<JevBreakevenProfile, typeof be30Policy | typeof v52Be20Policy | typeof v55UnchokedExitPolicy>
> = Object.freeze({
  be30: be30Policy,
  'v52-be20': v52Be20Policy,
  'v55-unchoked': v55UnchokedExitPolicy,
})

export const bePolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  bePoliciesByProfile[jevProtocolDescriptor(protocol)?.policyProfiles.breakeven ?? 'be30']

export const v47EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v47RiskParityPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: defaultTradeAnchoredEntryPolicy,
    filter: timedCooldownIntradayAlphaFilterPolicy,
    exit: {
      policy: be30Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: be30LimitSlippageBps,
      evidence: 'contiguous-full-post-fill-bars.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v51EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v47RiskParityPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: defaultTradeAnchoredEntryPolicy,
    filter: v51TimedCooldownIntradayAlphaFilterPolicy,
    rewardRiskStopLimitSlippageBps: 5,
    exit: {
      policy: be30Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'contiguous-full-post-fill-bars.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v52EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v52RiskParityPolicy,
    portfolioRisk: v52PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v52TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'composite-rank-capped-2r-ev.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    exit: {
      policy: v52Be20Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'causal-post-fill-bars.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v53EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v53RiskParityPolicy,
    portfolioRisk: v53PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v52TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'composite-rank-capped-2r-ev.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    exit: {
      policy: v52Be20Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'causal-post-fill-bars.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v54EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v54RiskParityPolicy,
    portfolioRisk: v54PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v54TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'composite-rank-capped-2r-ev.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    stage2Pruning: 'pre-dispatch-structural-invalidation-and-obstruction.v1',
    exit: {
      policy: v52Be20Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'causal-post-fill-bars.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v55EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v54RiskParityPolicy,
    executionSizing: v55ExecutionRiskParityPolicy,
    portfolioRisk: v54PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v54TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'calibrated-ev-composite-rank-capped-2r.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    stage2Pruning: 'pre-dispatch-structural-invalidation-and-obstruction.v1',
    probabilityCalibration: calOnlyV53OosFoldPolicy,
    flowExhaustionGate: defaultFlowExhaustionGatePolicy,
    intradayRegime: v52BreadthRegimeUnchokedPolicy,
    exit: {
      policy: v55UnchokedExitPolicy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'unchoked-session-hold-breadth-flip.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v56EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v56RiskParityPolicy,
    executionSizing: v56ExecutionRiskParityPolicy,
    portfolioRisk: v56PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v54TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'calibrated-ev-composite-rank-capped-2r.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    stage2Pruning: 'pre-dispatch-structural-invalidation-and-obstruction.v1',
    probabilityCalibration: calOnlyV53OosFoldPolicy,
    flowExhaustionGate: defaultFlowExhaustionGatePolicy,
    hftOfiGate: v56HftOfiGatePolicy,
    intradayRegime: v52BreadthRegimeUnchokedPolicy,
    adaptiveStopCollar: v56AdaptiveStopCollarPolicy,
    exit: {
      policy: v55UnchokedExitPolicy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'unchoked-session-hold-breadth-flip-adaptive-collar.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

export const v57EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    sizing: v56RiskParityPolicy,
    executionSizing: v56ExecutionRiskParityPolicy,
    portfolioRisk: v56PortfolioRiskPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v57TradeAnchoredEntryPolicy,
    shortLiquidityGate: v57ShortLiquidityGatePolicy,
    filter: v54TimedCooldownIntradayAlphaFilterPolicy,
    targetExtensionMultiplierBps: v52TargetExtensionMultiplierBps,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'calibrated-ev-composite-rank-capped-2r.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    stage2Pruning: 'pre-dispatch-structural-invalidation-and-obstruction.v1',
    probabilityCalibration: calOnlyV53OosFoldPolicy,
    flowExhaustionGate: defaultFlowExhaustionGatePolicy,
    hftOfiGate: v56HftOfiGatePolicy,
    intradayRegime: v52BreadthRegimeUnchokedPolicy,
    adaptiveStopCollar: v56AdaptiveStopCollarPolicy,
    exit: {
      policy: v55UnchokedExitPolicy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'unchoked-session-hold-breadth-flip-adaptive-collar.v1',
    },
    obstruction: 'two-strict-interior-wick-pivots.v1',
  }),
)

const MacroSide = Schema.Struct({
  regime: Schema.Literals([
    'STRONG_TAILWIND',
    'MILD_TAILWIND',
    'NEUTRAL',
    'MILD_HEADWIND',
    'STRONG_HEADWIND',
    'BENCHMARK_UNAVAILABLE',
  ]),
  multiplierBps: Schema.Int.check(
    Schema.isBetween({ minimum: neutralFallbackCrossAssetLeadLagPolicy.minPositionMultiplierBps, maximum: 10_000 }),
  ),
})
const aligned = (side: typeof MacroSide.Type, opposite: typeof MacroSide.Type) => {
  const minimum = neutralFallbackCrossAssetLeadLagPolicy.minPositionMultiplierBps
  switch (side.regime) {
    case 'MILD_HEADWIND':
      return opposite.regime === 'MILD_TAILWIND' && side.multiplierBps > minimum
    case 'STRONG_HEADWIND':
      return opposite.regime === 'STRONG_TAILWIND' && side.multiplierBps === minimum
    case 'MILD_TAILWIND':
      return opposite.regime === 'MILD_HEADWIND' && side.multiplierBps === 10_000
    case 'STRONG_TAILWIND':
      return opposite.regime === 'STRONG_HEADWIND' && side.multiplierBps === 10_000
    case 'NEUTRAL':
    case 'BENCHMARK_UNAVAILABLE':
      return opposite.regime === side.regime && side.multiplierBps === 10_000
  }
}
export const MacroContextSchema = Schema.Struct({ long: MacroSide, short: MacroSide }).check(
  Schema.makeFilter(({ long, short }) =>
    aligned(long, short) && aligned(short, long)
      ? []
      : [{ path: ['long'], issue: 'SPY regime and sizing must be consistent for both sides' }],
  ),
)
export type MacroContext = typeof MacroContextSchema.Type

export const equityMacroContext = (
  bars: readonly CrossAssetBenchmarkBar[],
  observedAt: string,
): Result.Result<MacroContext, JevContractError> => {
  const policy = neutralFallbackCrossAssetLeadLagPolicy
  const pair = selectCausalBenchmarkBarPair(bars, observedAt, policy)
  if (!pair.ok) {
    if (
      policy.missingBenchmarkBehavior !== CrossAssetMissingBenchmarkBehavior.NeutralPassthrough ||
      !isMissingBenchmarkAvailabilityReason(pair.reason)
    )
      return Result.fail(new JevContractError({ message: 'Invalid causal SPY bar series' }))
    const unavailable = { regime: 'BENCHMARK_UNAVAILABLE', multiplierBps: 10_000 } as const
    return Result.succeed({ long: unavailable, short: unavailable })
  }
  const signal = (side: CrossAssetLeadLagSide) =>
    evaluateCrossAssetHeadwindMultiplier({
      ...policy,
      side,
      startClosePriceMicros: BigInt(pair.startBar.closePriceMicros),
      endClosePriceMicros: BigInt(pair.endBar.closePriceMicros),
    })
  const long = signal(CrossAssetLeadLagSide.Long)
  const short = signal(CrossAssetLeadLagSide.Short)
  if (long.status === CrossAssetLeadLagStatus.Rejected || short.status === CrossAssetLeadLagStatus.Rejected)
    return Result.fail(new JevContractError({ message: 'Invalid SPY benchmark prices' }))
  const bucket = (adverse: typeof long, favorable: typeof long): MacroContext['long'] => ({
    multiplierBps: adverse.multiplierBps,
    regime:
      adverse.status === CrossAssetLeadLagStatus.MaxDampened
        ? 'STRONG_HEADWIND'
        : adverse.status === CrossAssetLeadLagStatus.Dampened
          ? 'MILD_HEADWIND'
          : favorable.status === CrossAssetLeadLagStatus.MaxDampened
            ? 'STRONG_TAILWIND'
            : favorable.status === CrossAssetLeadLagStatus.Dampened
              ? 'MILD_TAILWIND'
              : 'NEUTRAL',
  })
  return Result.succeed({ long: bucket(long, short), short: bucket(short, long) })
}

type EquityRiskParityPolicy = NonNullable<Extract<EntrySizingMode, { readonly mode: 'risk-parity' }>['policy']>

const riskParityPoliciesByProfile: Readonly<Record<Exclude<JevRiskParityProfile, 'none'>, EquityRiskParityPolicy>> =
  Object.freeze({
    v47: v47RiskParityPolicy,
    v52: v52RiskParityPolicy,
    v53: v53RiskParityPolicy,
    v54: v54RiskParityPolicy,
    v56: v56RiskParityPolicy,
    v60: v60RiskParityPolicy,
  })

export const equityRiskParityMode = (
  protocol: { readonly schemaVersion: string },
  macro?: MacroContext['long'],
  riskScale?: XenonRiskScaleInput,
): EntrySizingMode => {
  const profile = jevProtocolDescriptor(protocol)?.policyProfiles.riskParity ?? 'none'
  if (profile === 'none') return { mode: 'risk-parity' }
  const policy =
    profile === 'v60'
      ? isXenonTripleRiskRequested(riskScale)
        ? v60RiskParityPolicy
        : v56RiskParityPolicy
      : riskParityPoliciesByProfile[profile]
  return {
    mode: 'risk-parity',
    policy,
    ...(macro === undefined ? {} : { positionMultiplierBps: macro.multiplierBps }),
  }
}

export const executionRiskParityMode = (
  protocol: { readonly schemaVersion: string },
  riskScale?: XenonRiskScaleInput,
): EntrySizingMode => {
  switch (jevProtocolDescriptor(protocol)?.policyProfiles.executionRiskParity ?? 'inherit') {
    case 'v60':
      return isXenonTripleRiskRequested(riskScale) ? v60ExecutionRiskParityMode : v57ExecutionRiskParityMode
    case 'v57':
      return v57ExecutionRiskParityMode
    case 'v56':
      return { mode: 'risk-parity', policy: v56ExecutionRiskParityPolicy }
    case 'v55':
      return { mode: 'risk-parity', policy: v55ExecutionRiskParityPolicy }
    case 'inherit':
      return equityRiskParityMode(protocol)
  }
}

export const fundedRiskParityQuantity = (
  protocol: { readonly schemaVersion: string },
  sizingMode: Extract<EntrySizingMode, { mode: 'risk-parity' }>,
  baseQuantityAtoms: bigint,
  quantityIncrementAtoms: bigint,
) =>
  hasCompositeEntryProtocol(protocol) && sizingMode.positionMultiplierBps !== undefined
    ? applyCrossAssetPositionMultiplier({
        baseQuantityAtoms,
        quantityIncrementAtoms,
        multiplierBps: sizingMode.positionMultiplierBps,
      })
    : baseQuantityAtoms
