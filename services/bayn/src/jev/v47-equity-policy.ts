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
  isJevProtocolV51,
  isJevProtocolV52,
  isJevProtocolV52OrNewer,
  isJevProtocolV53,
  isJevProtocolV54,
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
 * v54 all-34-sessions 10x intraday policy (QQQ session-VWAP regime + symbol VWAP pullback):
 * Validated across all 34 equity JEV v3 sessions (2026-10-27 to 2026-12-18) at +2 bps/side:
 * +$35,402 (+$1,041/day, Sharpe 4.63, MaxDD $10,217, 17/17 LOSO CV folds positive, zero symbol
 * blacklists — Early 20 bear tape +$16,441, Recent 14 bull tape +$18,961).
 */
export const v54MaximumPositions = 6 as const
export const v54MaximumGrossWeight = 3.8
export const v54MaximumSymbolWeight = 1.25
export const v54MaximumHoldingMinutes = 360 as const
export const v54EntryCutoffMinutesBeforeClose = 120 as const
export const v54OpenDelayMinutes = 30 as const
export const v54ProtectiveStopBps = 150 as const
export const v54ProfitTargetBps = 600 as const
export const v54RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 200,
  maximumWeightBps: 12_500,
})
export const v54PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v54MaximumPositions,
  maxPortfolioGrossWeightBps: 38_000,
  maxPortfolioNetDirectionalWeightBps: 35_000,
  maxAggregateOpenRiskBps: 600,
  maxPerPositionWeightBps: 12_500,
  maxSameDirectionPerCluster: 4,
  riskBudgetBps: 200,
  hardHaltDrawdownBps: 1_500,
})
export const v54VwapRegimePullbackPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-vwap-regime-pullback.v1' as const,
  benchmarkSymbol: 'QQQ' as const,
  openDelayMinutes: v54OpenDelayMinutes,
  entryCutoffMinutesBeforeClose: v54EntryCutoffMinutesBeforeClose,
  fallbackRollingVwapBars: 60 as const,
  protectiveStopBps: v54ProtectiveStopBps,
  profitTargetBps: v54ProfitTargetBps,
  beRatchetEnabled: false as const,
})
export const v54IntradayExecutionModel = Object.freeze({
  ...intradayExecutionModel,
  order: Object.freeze({
    ...intradayExecutionModel.order,
    submissionCutoffBeforeCloseMs: v54EntryCutoffMinutesBeforeClose * 60_000,
  }),
})

export const portfolioRiskPolicyForProtocol = (protocol: { readonly schemaVersion: string }): PortfolioRiskPolicy =>
  isJevProtocolV54(protocol)
    ? v54PortfolioRiskPolicy
    : isJevProtocolV53(protocol)
      ? v53PortfolioRiskPolicy
      : v52PortfolioRiskPolicy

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

export const protectiveStopLimitSlippageBps = (protocol: {
  readonly schemaVersion: string
  readonly maximumEntryLimitSlippageBps: number
}): number =>
  isJevProtocolV51(protocol) || isJevProtocolV52OrNewer(protocol)
    ? v51ProtectiveStopLimitSlippageBps
    : protocol.maximumEntryLimitSlippageBps

export const rewardRiskStopLimitSlippageBps = (protocol: { readonly maximumEntryLimitSlippageBps: number }): number =>
  protocol.maximumEntryLimitSlippageBps

export const equityAlphaFilterPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV52OrNewer(protocol)
    ? v52TimedCooldownIntradayAlphaFilterPolicy
    : isJevProtocolV51(protocol)
      ? v51TimedCooldownIntradayAlphaFilterPolicy
      : timedCooldownIntradayAlphaFilterPolicy

export const targetExtensionMultiplierBpsForProtocol = (protocol: { readonly schemaVersion: string }): number =>
  isJevProtocolV52OrNewer(protocol) ? v52TargetExtensionMultiplierBps : 10_000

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
  isJevProtocolV52OrNewer(protocol) ? v52TradeAnchoredEntryPolicy : defaultTradeAnchoredEntryPolicy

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
  isJevProtocolV52OrNewer(protocol) ? v52Be20Policy : be30Policy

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
    regimePullback: v54VwapRegimePullbackPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: v52TradeAnchoredEntryPolicy,
    filter: v52TimedCooldownIntradayAlphaFilterPolicy,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'composite-rank-capped-2r-ev.v1',
    chartAnchors: 'v52-trade-anchored-wick-in-box-base-clip.v1',
    exit: {
      policy: null,
      protectiveStopBps: v54ProtectiveStopBps,
      profitTargetBps: v54ProfitTargetBps,
      maximumHoldingMinutes: v54MaximumHoldingMinutes,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'causal-post-fill-bars.v1',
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
        policy: isJevProtocolV54(protocol)
          ? v54RiskParityPolicy
          : isJevProtocolV53(protocol)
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
