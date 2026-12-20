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
} from './intraday-alpha-filter'
import type { PortfolioRiskPolicy } from './portfolio-risk-allocator'
import { hasCompositeEntryProtocol, isJevProtocolV51, isJevProtocolV52 } from './protocol-features'
import { defaultRiskParitySizingPolicy, type EntrySizingMode } from './risk-parity-sizing'
import { defaultTradeAnchoredEntryPolicy, type TradeAnchoredEntryPolicy } from './trade-anchored-entry'

export const v47RiskParityPolicy = Object.freeze({ ...defaultRiskParitySizingPolicy, riskBudgetBps: 18 })
export const v52MaximumPositions = 3 as const
export const v52MaximumGrossWeight = 1
export const v52MaximumSymbolWeight = 0.4
export const v52RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 36,
  maximumWeightBps: 4_000,
})
export const v52PortfolioRiskPolicy: PortfolioRiskPolicy = Object.freeze({
  schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
  maxConcurrentPositions: v52MaximumPositions,
  maxPortfolioGrossWeightBps: 10_000,
  maxPortfolioNetDirectionalWeightBps: 7_000,
  maxAggregateOpenRiskBps: 108,
  maxPerPositionWeightBps: 4_000,
  maxSameDirectionPerCluster: 1,
  riskBudgetBps: 36,
  hardHaltDrawdownBps: 120,
})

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
 * 16 already-streaming torghut-core-equity-v3 liquid symbols (100% contiguous 1m IEX bars,
 * 35-392 IEX trades/min, excluding illiquid wide-spread MU and populating all 3 diversification
 * clusters: MEGACAP_TECH [7], SEMICONDUCTORS [7], BROAD_INDEX [2]).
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
  isJevProtocolV51(protocol) || isJevProtocolV52(protocol)
    ? v51ProtectiveStopLimitSlippageBps
    : protocol.maximumEntryLimitSlippageBps

export const rewardRiskStopLimitSlippageBps = (protocol: { readonly maximumEntryLimitSlippageBps: number }): number =>
  protocol.maximumEntryLimitSlippageBps

export const equityAlphaFilterPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV51(protocol) || isJevProtocolV52(protocol)
    ? v51TimedCooldownIntradayAlphaFilterPolicy
    : timedCooldownIntradayAlphaFilterPolicy

/**
 * Empirically verified free-IEX trade-anchored recovery for v52:
 * Recovers 71.4% of morning false spread exclusions (TSLA/META/AMZN/GOOGL/MSFT/AAPL) where a
 * fresh <=10s executed trade agrees within 10 bps of the completed 1m bar close despite IEX's
 * sparse stub displayed quote (>50 bps or lagged by a penny), while failing closed on broken
 * books (>250 bps), stale trades (>10s), or fast drift (>10 bps).
 */
export const v52TradeAnchoredEntryPolicy: TradeAnchoredEntryPolicy = Object.freeze({
  ...defaultTradeAnchoredEntryPolicy,
  maximumDisplayedIexSpreadBps: 250,
  allowTradeOutsideQuoteEnvelope: true,
})

export const tradeAnchoredEntryPolicyForProtocol = (protocol: {
  readonly schemaVersion: string
}): TradeAnchoredEntryPolicy =>
  isJevProtocolV52(protocol) ? v52TradeAnchoredEntryPolicy : defaultTradeAnchoredEntryPolicy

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
    filter: v51TimedCooldownIntradayAlphaFilterPolicy,
    rewardRiskStopLimitSlippageBps: 5,
    ranking: 'composite-rank-capped-2r-ev.v1',
    exit: {
      policy: v52Be20Policy,
      bufferBps: be30BufferBps,
      limitSlippageBps: v51ProtectiveStopLimitSlippageBps,
      evidence: 'contiguous-full-post-fill-bars.v1',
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
        policy: isJevProtocolV52(protocol) ? v52RiskParityPolicy : v47RiskParityPolicy,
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
