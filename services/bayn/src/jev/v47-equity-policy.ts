import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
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
import { intradayExecutionModel, sp100EntrySymbols } from '../strategy/intraday-market'
import {
  timedCooldownIntradayAlphaFilterPolicy,
  v51TimedCooldownIntradayAlphaFilterPolicy,
  v52TimedCooldownIntradayAlphaFilterPolicy,
} from './intraday-alpha-filter'
import type { PortfolioRiskPolicy } from './portfolio-risk-allocator'
import {
  hasCompositeEntryProtocol,
  isConcurrentJevProtocol,
  isJevProtocolV51,
  isJevProtocolV52,
  isJevProtocolV53,
} from './protocol-features'
import { defaultRiskParitySizingPolicy, type EntrySizingMode } from './risk-parity-sizing'
import { defaultTradeAnchoredEntryPolicy, type TradeAnchoredEntryPolicy } from './trade-anchored-entry'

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
 * Empirically validated across ALL 34 equity JEV v3 sessions (2026-10-27..2026-12-18, N=9,804 proposals,
 * 235,646 1m IEX bars, +2 bps/side = 4 bps RT stress, $92.9k equity):
 * - QQQ session-VWAP regime + symbol pullback-to-VWAP gate (zero symbol blacklists)
 * - 10:00-14:00 ET entry window (30m open delay, 120m pre-close cutoff)
 * - 150 bps protective stop (20 bps stop-limit collar) + 600 bps wide resting target, no BE ratchet, 360m hold
 * - 6 concurrent disjoint slots, 1.25x symbol / 3.8x gross / 3.5x net / 200 bps risk / 600 bps aggregate open risk
 * - Result: +$35,402 (+$1,041/day, Sharpe 4.63, DD $10,217), balanced across Early20 bear (+$16,441)
 *   and Recent14 bull (+$18,961), 17/17 LOSO CV folds positive.
 */
export const v53MaximumPositions = 6 as const
export const v53MaximumGrossWeight = 3.8
export const v53MaximumSymbolWeight = 1.25
export const v53EntryOpenDelayMinutes = 30 as const
export const v53EntryCutoffMinutesBeforeClose = 120 as const
export const v53MaximumHoldingMinutes = 360 as const
export const v53ProtectiveStopBps = 150 as const
export const v53ProfitTargetBps = 600 as const
export const v53RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 200,
  maximumWeightBps: 12_500,
})
export const v53PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v53MaximumPositions,
  maxPortfolioGrossWeightBps: 38_000,
  maxPortfolioNetDirectionalWeightBps: 35_000,
  maxAggregateOpenRiskBps: 600,
  maxPerPositionWeightBps: 12_500,
  maxSameDirectionPerCluster: 4,
  riskBudgetBps: 200,
  hardHaltDrawdownBps: 1_000,
})
export const v53VwapRegimePullbackPolicy = Object.freeze({
  benchmarkSymbol: 'QQQ' as const,
  openDelayMinutes: v53EntryOpenDelayMinutes,
  entryCutoffMinutesBeforeClose: v53EntryCutoffMinutesBeforeClose,
  requireBenchmarkVwapAlignment: true as const,
  requireSymbolPullbackToVwap: true as const,
  fallbackRollingVwapBars: 60 as const,
  protectiveStopBps: v53ProtectiveStopBps,
  profitTargetBps: v53ProfitTargetBps,
  breakevenRatchetEnabled: false as const,
})
export const v53IntradayExecutionModel = Object.freeze({
  ...intradayExecutionModel,
  order: Object.freeze({
    ...intradayExecutionModel.order,
    submissionCutoffBeforeCloseMs: v53EntryCutoffMinutesBeforeClose * 60_000,
  }),
})

export const portfolioRiskPolicyForProtocol = (protocol: { readonly schemaVersion: string }): PortfolioRiskPolicy =>
  isJevProtocolV53(protocol) ? v53PortfolioRiskPolicy : v52PortfolioRiskPolicy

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

export const protectiveStopLimitSlippageBps = (protocol: {
  readonly schemaVersion: string
  readonly maximumEntryLimitSlippageBps: number
}): number =>
  isJevProtocolV51(protocol) || isConcurrentJevProtocol(protocol)
    ? v51ProtectiveStopLimitSlippageBps
    : protocol.maximumEntryLimitSlippageBps

export const rewardRiskStopLimitSlippageBps = (protocol: { readonly maximumEntryLimitSlippageBps: number }): number =>
  protocol.maximumEntryLimitSlippageBps

export const equityAlphaFilterPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isConcurrentJevProtocol(protocol)
    ? v52TimedCooldownIntradayAlphaFilterPolicy
    : isJevProtocolV51(protocol)
      ? v51TimedCooldownIntradayAlphaFilterPolicy
      : timedCooldownIntradayAlphaFilterPolicy

export const targetExtensionMultiplierBpsForProtocol = (protocol: { readonly schemaVersion: string }): number =>
  isJevProtocolV52(protocol) ? v52TargetExtensionMultiplierBps : 10_000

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

export const tradeAnchoredEntryPolicyForProtocol = (protocol: {
  readonly schemaVersion: string
}): TradeAnchoredEntryPolicy =>
  isConcurrentJevProtocol(protocol) ? v52TradeAnchoredEntryPolicy : defaultTradeAnchoredEntryPolicy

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

export const bePolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV52(protocol) ? v52Be20Policy : be30Policy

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
    vwapRegimePullback: v53VwapRegimePullbackPolicy,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'v53-vwap-regime-pullback-ev.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    exit: {
      policy: 'disabled-breakeven-ratchet.v1',
      maximumHoldingMinutes: v53MaximumHoldingMinutes,
      protectiveStopBps: v53ProtectiveStopBps,
      profitTargetBps: v53ProfitTargetBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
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

export const equityRiskParityMode = (
  protocol: { readonly schemaVersion: string },
  macro?: MacroContext['long'],
): EntrySizingMode =>
  hasCompositeEntryProtocol(protocol)
    ? {
        mode: 'risk-parity',
        policy: isJevProtocolV53(protocol)
          ? v53RiskParityPolicy
          : isJevProtocolV52(protocol)
            ? v52RiskParityPolicy
            : v47RiskParityPolicy,
        ...(macro === undefined ? {} : { positionMultiplierBps: macro.multiplierBps }),
      }
    : { mode: 'risk-parity' }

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
