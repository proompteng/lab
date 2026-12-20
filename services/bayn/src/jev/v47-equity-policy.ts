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
  floor50TimedCooldownIntradayAlphaFilterPolicy,
  timedCooldownIntradayAlphaFilterPolicy,
} from './intraday-alpha-filter'
import { hasCompositeEntryProtocol, isJevProtocolV51 } from './protocol-features'
import { defaultRiskParitySizingPolicy, type EntrySizingMode } from './risk-parity-sizing'
import { defaultTradeAnchoredEntryPolicy } from './trade-anchored-entry'

export const v47RiskParityPolicy = Object.freeze({ ...defaultRiskParitySizingPolicy, riskBudgetBps: 18 })
export const v51MaximumGrossWeight = 0.4
export const v51RiskParityPolicy = Object.freeze({
  ...defaultRiskParitySizingPolicy,
  riskBudgetBps: 36,
  maximumWeightBps: 4_000,
})

export const be30BufferBps = 5
export const be30LimitSlippageBps = 5
export const v51ProtectiveStopLimitSlippageBps = 20
export const v51EntryCutoffMinutesBeforeClose = 240
export const v51CandidateSymbols = Object.freeze(sp100EntrySymbols.filter((symbol) => symbol !== 'MU'))
export const v51IntradayExecutionModel = Object.freeze({
  ...intradayExecutionModel,
  order: Object.freeze({
    ...intradayExecutionModel.order,
    submissionCutoffBeforeCloseMs: v51EntryCutoffMinutesBeforeClose * 60_000,
  }),
})

export const protectiveStopLimitSlippageBps = (protocol: {
  readonly schemaVersion: string
  readonly maximumEntryLimitSlippageBps: number
}): number => (isJevProtocolV51(protocol) ? v51ProtectiveStopLimitSlippageBps : protocol.maximumEntryLimitSlippageBps)

export const equityAlphaFilterPolicyForProtocol = (protocol: { readonly schemaVersion: string }) =>
  isJevProtocolV51(protocol) ? floor50TimedCooldownIntradayAlphaFilterPolicy : timedCooldownIntradayAlphaFilterPolicy

export const be30Policy = Object.freeze({
  maximumHoldingMinutes: 45,
  maximumEvidenceAgeMs: defaultTradeAnchoredEntryPolicy.maximumQuoteAgeMs,
  ratchet: Object.freeze({ kind: 'FIXED_BPS', triggerBps: 30 } as const),
  stall: null,
})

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
    sizing: v51RiskParityPolicy,
    macro: neutralFallbackCrossAssetLeadLagPolicy,
    pricing: defaultTradeAnchoredEntryPolicy,
    filter: floor50TimedCooldownIntradayAlphaFilterPolicy,
    ranking: 'composite-rank-capped-2r-ev.v1',
    exit: {
      policy: be30Policy,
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
        policy: isJevProtocolV51(protocol) ? v51RiskParityPolicy : v47RiskParityPolicy,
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
