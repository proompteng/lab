import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { StrictNonEmptyStringSchema, SymbolSchema, strictParseOptions } from '../schemas'
import { XENON_ORDER_TAGS, type XenonOrderTag } from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { XenonMarketContextAnySchema } from './xenon-market-context'
import { XenonTapeContextAnySchema } from './xenon-tape-context'
import { ObservedMarketSchema } from './xenon-observed-market'
import { PeerContextSchema } from './xenon-peer-context'
import { TaSignalsContextSchema } from './xenon-ta-signals'
import { WebullTapeContextSchema } from './xenon-webull-tape'
import { MEGA_CAP_ADV_TIER_SYMBOLS } from './short-liquidity-gate'
import {
  SINGLE_STAGE_JEV_MODEL,
  SINGLE_STAGE_SCALE,
  SINGLE_STAGE_SCORE_LEVEL_KEYS,
  SingleStageChartLegendSchema,
  type SingleStageChartLegend,
} from './single-stage-kernel'

export const V59_XENON_JEV_MODEL = SINGLE_STAGE_JEV_MODEL
export const V59_XENON_STATE_SCHEMA_VERSION = 'bayn.xenon-jev-single-stage-state.v1' as const
export const V59_XENON_POLICY_SCHEMA_VERSION = 'bayn.xenon-jev-single-stage-policy.v1' as const
export const V59_XENON_CHART_ASSET_PREFIX = 'bayn_chart_image_' as const
export const V59_XENON_SCORE_LEVEL_KEYS = SINGLE_STAGE_SCORE_LEVEL_KEYS
export const V59_XENON_ORDER_TAGS = XENON_ORDER_TAGS
export type { XenonOrderTag }

const MEGA_CAP_SYMBOL_SET: ReadonlySet<string> = new Set<string>(MEGA_CAP_ADV_TIER_SYMBOLS)
export const V59_CHART_ASSET_KEY_PATTERN = /^bayn_chart_image_[0-9a-f]{64}$/

export type XenonDirection = 'LONG' | 'SHORT'
export type XenonSectorCluster = 'SEMICONDUCTORS' | 'MEGACAP_TECH' | 'BROAD_INDEX' | 'OTHER'
export type XenonSleeveFamily =
  | 'OPENING_TREND_BASKET'
  | 'OPENING_MEAN_REVERSION_PAIR'
  | 'OPENING_MOMENTUM_PAIR'
  | 'MORNING_EFFICIENCY_OVERLAY'
  | 'MIDDAY_CONTINUATION_BASKET'
export type XenonBasketRole = 'DIRECTIONAL_CORE' | 'INDEX_ANCHOR' | 'COUNTER_HEDGE' | 'NEUTRAL_PAIR_LEG'
export type XenonSessionWindow =
  | 'MARKET_OPEN'
  | 'MORNING_SETTLE'
  | 'LATE_MORNING'
  | 'MIDDAY_SESSION'
  | 'AFTERNOON_SESSION'
  | 'LATE_SESSION'
export type XenonSignalStrengthBucket = 'MODEST' | 'MODERATE' | 'STRONG' | 'EXTREME'
export type XenonVolatilityRegime = 'CALM' | 'NORMAL' | 'ELEVATED' | 'STRETCHED'
export type XenonLiquidityTier = 'DEEP_MEGA_CAP' | 'STANDARD_LIQUID' | 'THIN_SPARSE'
export type XenonSpreadCondition = 'TIGHT' | 'NORMAL' | 'WIDE' | 'VERY_WIDE' | 'WIDE_RECOVERED'
export type XenonHoldingHorizon = 'EXTENDED_HOLD' | 'MODERATE_HOLD' | 'SHORT_HOLD' | 'VERY_SHORT_HOLD'
export type XenonStopWidthBucket = 'MODERATE' | 'WIDE'
export type V59NoulBand = 'NO' | 'UNCERTAIN' | 'YES'
export type V59ConvictionTier = 'HIGH_CONVICTION' | 'STANDARD_CONVICTION' | 'CAUTIOUS_STANDARD'
export type V59BasketHedgeMode = 'INDEPENDENT_PER_LEG' | 'STRICT_HEDGE_PRESERVING' | 'NET_CAPPED_HEDGE_PRESERVING'

export type V59RejectionReason =
  | 'FAIL_CLOSED_API_ERROR'
  | 'RED_FLAG_VETO'
  | 'UNREADABLE_CHART'
  | 'REGIME_EXHAUSTION'
  | 'BIMODAL_SCORE_RISK'
  | 'THESIS_UNSUPPORTED'
  | 'BOTH_CORE_UNCERTAIN'
  | 'COMPOSITE_BELOW_FLOOR'
  | 'MIDDLE_BAND_UNCERTAIN'

/**
 * Exact integer-micros policy thresholds (parity with `V59_POLICY` in `xenon_jev_filter_study.py`).
 */
export const v59XenonJevPolicy = Object.freeze({
  schemaVersion: V59_XENON_POLICY_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  stateSchemaVersion: V59_XENON_STATE_SCHEMA_VERSION,
  scale: SINGLE_STAGE_SCALE,
  noulNoAtMostMicros: 300_000n,
  noulYesAtLeastMicros: 700_000n,
  redFlagVetoAtLeastMicros: 700_000n,
  chartUnreadableAtMostMicros: 300_000n,
  regimeIdentifiableAtLeastMicros: 700_000n,
  regimeExhaustionRejectAtLeastMicros: 650_000n,
  bimodalLowerTailP0P1RejectAtLeastMicros: 350_000n,
  compositeHighConvictionAtLeastMicros: 650_000n,
  compositeStandardAtLeastMicros: 680_000n,
  compositeCautiousStandardAtLeastMicros: 720_000n,
  choiceOrderDriftMaxAllowed: 0.1,
  erraticWhipsawRegimeWeightMicros: 350_000n,
  pinnedNeutralVwapWeightMicros: 500_000n,
  weights: Object.freeze({
    catalystConfirmed: 25n,
    favorableExcursion: 25n,
    directionalConviction: 15n,
    corridorClarity: 10n,
    tapeQuality: 10n,
    regimeQuality: 10n,
    vwapQuality: 5n,
  }),
  netCappedUnhedgedF1MaxEquityFraction: 0.5,
})

/**
 * Legacy v59 hash omitted these two regime/VWAP weights from `v59XenonJevPolicyMaterial`.
 * Keeping them pinned here preserves wire compatibility with active v59 Postgres constraints
 * (`0260`/`0261`) while ensuring TypeScript rejects any untrusted drift or unhashed new field.
 */
const v59LegacyHashOmittedWeights = Object.freeze({
  erraticWhipsawRegimeWeightMicros: 350_000n,
  pinnedNeutralVwapWeightMicros: 500_000n,
} as const)

const serializeCanonicalPolicyValue = (value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(serializeCanonicalPolicyValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = serializeCanonicalPolicyValue(v)
    return Object.freeze(out)
  }
  return value
}

const v59XenonJevPolicyMaterial = Object.freeze({
  schemaVersion: V59_XENON_POLICY_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  stateSchemaVersion: V59_XENON_STATE_SCHEMA_VERSION,
  scale: Number(SINGLE_STAGE_SCALE),
  noulNoAtMostMicros: Number(v59XenonJevPolicy.noulNoAtMostMicros),
  noulYesAtLeastMicros: Number(v59XenonJevPolicy.noulYesAtLeastMicros),
  redFlagVetoAtLeastMicros: Number(v59XenonJevPolicy.redFlagVetoAtLeastMicros),
  chartUnreadableAtMostMicros: Number(v59XenonJevPolicy.chartUnreadableAtMostMicros),
  regimeIdentifiableAtLeastMicros: Number(v59XenonJevPolicy.regimeIdentifiableAtLeastMicros),
  regimeExhaustionRejectAtLeastMicros: Number(v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros),
  bimodalLowerTailP0P1RejectAtLeastMicros: Number(v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros),
  compositeHighConvictionAtLeastMicros: Number(v59XenonJevPolicy.compositeHighConvictionAtLeastMicros),
  compositeStandardAtLeastMicros: Number(v59XenonJevPolicy.compositeStandardAtLeastMicros),
  compositeCautiousStandardAtLeastMicros: Number(v59XenonJevPolicy.compositeCautiousStandardAtLeastMicros),
  choiceOrderDriftMaxAllowed: v59XenonJevPolicy.choiceOrderDriftMaxAllowed,
  weights: Object.freeze({
    catalystConfirmed: Number(v59XenonJevPolicy.weights.catalystConfirmed),
    favorableExcursion: Number(v59XenonJevPolicy.weights.favorableExcursion),
    directionalConviction: Number(v59XenonJevPolicy.weights.directionalConviction),
    corridorClarity: Number(v59XenonJevPolicy.weights.corridorClarity),
    tapeQuality: Number(v59XenonJevPolicy.weights.tapeQuality),
    regimeQuality: Number(v59XenonJevPolicy.weights.regimeQuality),
    vwapQuality: Number(v59XenonJevPolicy.weights.vwapQuality),
  }),
  netCappedUnhedgedF1MaxEquityFraction: v59XenonJevPolicy.netCappedUnhedgedF1MaxEquityFraction,
} satisfies Record<Exclude<keyof typeof v59XenonJevPolicy, keyof typeof v59LegacyHashOmittedWeights>, unknown>)

// Compile-time guard: adding any field to `v59XenonJevPolicy` or editing either omitted weight fails typecheck.
const _v59ExhaustivePolicyCoverage: Record<keyof typeof v59XenonJevPolicy, unknown> = {
  ...v59XenonJevPolicyMaterial,
  erraticWhipsawRegimeWeightMicros: v59XenonJevPolicy.erraticWhipsawRegimeWeightMicros satisfies 350_000n,
  pinnedNeutralVwapWeightMicros: v59XenonJevPolicy.pinnedNeutralVwapWeightMicros satisfies 500_000n,
}
void _v59ExhaustivePolicyCoverage

export type V59XenonJevPolicyLike = {
  readonly [K in keyof typeof v59XenonJevPolicy]: (typeof v59XenonJevPolicy)[K] extends bigint
    ? bigint
    : (typeof v59XenonJevPolicy)[K] extends number
      ? number
      : (typeof v59XenonJevPolicy)[K] extends string
        ? string
        : (typeof v59XenonJevPolicy)[K]
}

export const deriveCanonicalV59XenonJevPolicyHash = (policy: V59XenonJevPolicyLike): string => {
  const computed = canonicalHashV1Result(serializeCanonicalPolicyValue(policy))
  if (Result.isFailure(computed)) {
    throw new Error('Failed to compute canonical complete v59 Xenon Jev policy hash')
  }
  return computed.success
}

const computedPolicyHash = canonicalHashV1Result(v59XenonJevPolicyMaterial)
if (Result.isFailure(computedPolicyHash)) {
  throw new Error('Failed to compute canonical v59 Xenon Jev policy hash')
}
export const v59XenonJevPolicyHash: string = computedPolicyHash.success
export const v59XenonJevCompletePolicyHash: string = deriveCanonicalV59XenonJevPolicyHash(v59XenonJevPolicy)

export const V59_XENON_CHART_LEGEND = Object.freeze({
  blue_dashed_line: 'proposed entry reference price',
  amber_solid_line: 'intraday session VWAP curve',
  crimson_dashed_line: 'exact protective stop invalidation level',
  emerald_dashed_line: 'bounded favorable excursion reference level',
  blue_shaded_band: 'causal signal lookback candle span',
  directional_arrow: 'right margin arrow showing intended trade direction',
})

export type XenonChartScaleLayout =
  | { readonly mode: 'unified' }
  | {
      readonly mode: 'split_bracket_inset'
      readonly stopInMainPane: boolean
      readonly targetInMainPane: boolean
    }

const memoizedSplitBracketLegends = new Map<string, SingleStageChartLegend>()

export const resolveXenonChartLegend = (scaleLayout?: XenonChartScaleLayout): SingleStageChartLegend => {
  if (scaleLayout === undefined || scaleLayout.mode === 'unified') return V59_XENON_CHART_LEGEND
  const key = `${scaleLayout.stopInMainPane ? 1 : 0}:${scaleLayout.targetInMainPane ? 1 : 0}`
  const existing = memoizedSplitBracketLegends.get(key)
  if (existing !== undefined) return existing
  const built: SingleStageChartLegend = Object.freeze({
    price_scale_layout:
      'split vertical scale: left candle pane zooms into recent prices, right inset uses a separate wider full-bracket scale; vertical positions are not shared across the split',
    right_bracket_inset:
      'compressed full-bracket inset: diagonal callout lines and gray shaded box map the entire left pane onto the dark candle range bar, showing true proportional stop and excursion corridor distance',
    blue_dashed_line: 'proposed entry reference price (in both left candle pane and right bracket inset)',
    amber_solid_line: 'intraday session VWAP curve (left candle pane scale)',
    crimson_dashed_line: scaleLayout.stopInMainPane
      ? 'exact protective stop invalidation level (in both left candle pane and right bracket inset)'
      : 'exact protective stop invalidation level (off-scale beyond left candle pane; shown only in right bracket inset)',
    emerald_dashed_line: scaleLayout.targetInMainPane
      ? 'bounded favorable excursion reference level (in both left candle pane and right bracket inset)'
      : 'bounded favorable excursion reference level (off-scale beyond left candle pane; shown only in right bracket inset)',
    blue_shaded_band: 'causal signal lookback candle span (left candle pane)',
    directional_arrow: 'right margin arrow showing intended trade direction (right bracket inset scale)',
  })
  memoizedSplitBracketLegends.set(key, built)
  return built
}

const TAG_SEMANTICS: Readonly<
  Record<
    XenonOrderTag,
    {
      readonly sleeveFamily: XenonSleeveFamily
      readonly basketRole: XenonBasketRole
      readonly sessionWindow: XenonSessionWindow
    }
  >
> = Object.freeze({
  F1_DIR_SEMI: {
    sleeveFamily: 'OPENING_TREND_BASKET',
    basketRole: 'DIRECTIONAL_CORE',
    sessionWindow: 'MARKET_OPEN',
  },
  F1_DIR_ETF: {
    sleeveFamily: 'OPENING_TREND_BASKET',
    basketRole: 'INDEX_ANCHOR',
    sessionWindow: 'MARKET_OPEN',
  },
  F1_MEGA_HEDGE: {
    sleeveFamily: 'OPENING_TREND_BASKET',
    basketRole: 'COUNTER_HEDGE',
    sessionWindow: 'MARKET_OPEN',
  },
  F3_W1A_L: {
    sleeveFamily: 'OPENING_MEAN_REVERSION_PAIR',
    basketRole: 'NEUTRAL_PAIR_LEG',
    sessionWindow: 'MARKET_OPEN',
  },
  F3_W1A_S: {
    sleeveFamily: 'OPENING_MEAN_REVERSION_PAIR',
    basketRole: 'NEUTRAL_PAIR_LEG',
    sessionWindow: 'MARKET_OPEN',
  },
  F3_W1B_ETF: {
    sleeveFamily: 'MORNING_EFFICIENCY_OVERLAY',
    basketRole: 'INDEX_ANCHOR',
    sessionWindow: 'MORNING_SETTLE',
  },
  P2_MID_SEMI: {
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    basketRole: 'DIRECTIONAL_CORE',
    sessionWindow: 'MIDDAY_SESSION',
  },
  P2_MID_MEGA: {
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    basketRole: 'DIRECTIONAL_CORE',
    sessionWindow: 'MIDDAY_SESSION',
  },
  P2_MID_ETF: {
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    basketRole: 'INDEX_ANCHOR',
    sessionWindow: 'MIDDAY_SESSION',
  },
})

export interface XenonFeatureInputs {
  readonly observedMarket?: typeof ObservedMarketSchema.Type
  readonly marketContext?: typeof XenonMarketContextAnySchema.Type
  readonly tapeContext?: typeof XenonTapeContextAnySchema.Type
  readonly peerContext?: typeof PeerContextSchema.Type
  readonly taSignals?: typeof TaSignalsContextSchema.Type
  readonly webullTape?: typeof WebullTapeContextSchema.Type
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly rawSignalValue: number
  readonly atr10Bps: number
  readonly volScale: number
  readonly dvol10Usd: number
  readonly tobUsd: number
  readonly spreadBps: number
  readonly wideRecovered: boolean
  readonly stopBps: number
  readonly spreadAdmissionMode?: 'TIGHT_NATIVE' | 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS'
  readonly effectiveHoldMinutes?: number
  readonly policyBaseHoldMinutes?: number
}

export const mapXenonTagToSemantics = (
  tag: string,
  options?: { readonly openingMomentumPairLabel?: boolean },
): Result.Result<
  {
    readonly sleeveFamily: XenonSleeveFamily
    readonly basketRole: XenonBasketRole
    readonly sessionWindow: XenonSessionWindow
  },
  JevContractError
> => {
  if (!Object.hasOwn(TAG_SEMANTICS, tag)) {
    return Result.fail(new JevContractError({ message: `Unknown Xenon order tag: ${tag}` }))
  }
  const base = TAG_SEMANTICS[tag as XenonOrderTag]
  if (options?.openingMomentumPairLabel === true && base.sleeveFamily === 'OPENING_MEAN_REVERSION_PAIR') {
    return Result.succeed({ ...base, sleeveFamily: 'OPENING_MOMENTUM_PAIR' })
  }
  return Result.succeed(base)
}

export const bucketXenonSignalStrength = (
  sleeveFamily: XenonSleeveFamily,
  rawSignalValue: number,
): XenonSignalStrengthBucket => {
  const mag = Math.abs(rawSignalValue)
  if (sleeveFamily === 'OPENING_TREND_BASKET') {
    return mag < 20 ? 'MODEST' : mag < 40 ? 'MODERATE' : mag < 80 ? 'STRONG' : 'EXTREME'
  }
  if (sleeveFamily === 'OPENING_MEAN_REVERSION_PAIR' || sleeveFamily === 'OPENING_MOMENTUM_PAIR') {
    return mag < 0.35 ? 'MODEST' : mag < 0.6 ? 'MODERATE' : mag < 0.85 ? 'STRONG' : 'EXTREME'
  }
  if (sleeveFamily === 'MORNING_EFFICIENCY_OVERLAY') {
    return mag < 0.1 ? 'MODEST' : mag < 0.25 ? 'MODERATE' : mag < 0.45 ? 'STRONG' : 'EXTREME'
  }
  return mag < 8 ? 'MODEST' : mag < 20 ? 'MODERATE' : mag < 45 ? 'STRONG' : 'EXTREME'
}

export const bucketXenonVolatilityRegime = (atr10Bps: number, volScale: number): XenonVolatilityRegime => {
  if (atr10Bps < 180 && volScale >= 0.95) return 'CALM'
  if (atr10Bps < 280) return 'NORMAL'
  if (atr10Bps < 400) return 'ELEVATED'
  return 'STRETCHED'
}

export const bucketXenonLiquidityTier = (symbol: string, dvol10Usd: number, tobUsd: number): XenonLiquidityTier => {
  if (MEGA_CAP_SYMBOL_SET.has(symbol) && dvol10Usd >= 200_000_000 && tobUsd >= 30_000) return 'DEEP_MEGA_CAP'
  if (MEGA_CAP_SYMBOL_SET.has(symbol) && tobUsd >= 15_000) return 'STANDARD_LIQUID'
  return 'THIN_SPARSE'
}

export const bucketXenonSpreadCondition = (spreadBps: number, wideRecovered: boolean): XenonSpreadCondition => {
  if (wideRecovered || spreadBps > 5) return 'WIDE_RECOVERED'
  if (spreadBps <= 1.5) return 'TIGHT'
  return 'NORMAL'
}

export const bucketXenonV60SpreadCondition = (spreadBps: number): 'TIGHT' | 'NORMAL' | 'WIDE' | 'VERY_WIDE' => {
  if (spreadBps <= 1.5) return 'TIGHT'
  if (spreadBps <= 5) return 'NORMAL'
  if (spreadBps <= 15) return 'WIDE'
  return 'VERY_WIDE'
}

export const bucketXenonHoldingHorizon = (effectiveHoldMinutes: number): XenonHoldingHorizon => {
  if (effectiveHoldMinutes >= 135) return 'EXTENDED_HOLD'
  if (effectiveHoldMinutes >= 90) return 'MODERATE_HOLD'
  if (effectiveHoldMinutes >= 45) return 'SHORT_HOLD'
  return 'VERY_SHORT_HOLD'
}

export const resolveXenonV60SessionWindow = (input: {
  readonly tag: XenonOrderTag
  readonly signalMinute?: number
  readonly effectiveHoldMinutes: number
  readonly policyBaseHoldMinutes: number
}): XenonSessionWindow => {
  if (!input.tag.startsWith('P2_')) return TAG_SEMANTICS[input.tag].sessionWindow
  if (input.effectiveHoldMinutes <= 45) return 'LATE_SESSION'
  if (input.effectiveHoldMinutes < input.policyBaseHoldMinutes) return 'AFTERNOON_SESSION'
  if (input.signalMinute !== undefined && input.signalMinute < 120) return 'LATE_MORNING'
  return 'MIDDAY_SESSION'
}

export const bucketXenonStopWidth = (stopBps: number): XenonStopWidthBucket => (stopBps <= 175 ? 'MODERATE' : 'WIDE')

export const V59ChartAssetKeySchema = StrictNonEmptyStringSchema.check(Schema.isPattern(V59_CHART_ASSET_KEY_PATTERN))

export const XenonJevCandidateStateSchema = Schema.Struct({
  symbol: SymbolSchema,
  legend: SingleStageChartLegendSchema,
  chart: V59ChartAssetKeySchema,
  candidate: Schema.Struct({
    direction: Schema.Literals(['LONG', 'SHORT']),
    sectorCluster: Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX', 'OTHER']),
    sleeveFamily: Schema.Literals([
      'OPENING_TREND_BASKET',
      'OPENING_MEAN_REVERSION_PAIR',
      'OPENING_MOMENTUM_PAIR',
      'MORNING_EFFICIENCY_OVERLAY',
      'MIDDAY_CONTINUATION_BASKET',
    ]),
    basketRole: Schema.Literals(['DIRECTIONAL_CORE', 'INDEX_ANCHOR', 'COUNTER_HEDGE', 'NEUTRAL_PAIR_LEG']),
    sessionWindow: Schema.Literals([
      'MARKET_OPEN',
      'MORNING_SETTLE',
      'LATE_MORNING',
      'MIDDAY_SESSION',
      'AFTERNOON_SESSION',
      'LATE_SESSION',
    ]),
    holdingHorizon: Schema.optionalKey(
      Schema.Literals(['EXTENDED_HOLD', 'MODERATE_HOLD', 'SHORT_HOLD', 'VERY_SHORT_HOLD']),
    ),
    signalStrengthBucket: Schema.Literals(['MODEST', 'MODERATE', 'STRONG', 'EXTREME']),
    volatilityRegime: Schema.Literals(['CALM', 'NORMAL', 'ELEVATED', 'STRETCHED']),
    liquidityTier: Schema.Literals(['DEEP_MEGA_CAP', 'STANDARD_LIQUID', 'THIN_SPARSE']),
    spreadCondition: Schema.Literals(['TIGHT', 'NORMAL', 'WIDE', 'VERY_WIDE', 'WIDE_RECOVERED']),
    stopWidthBucket: Schema.Literals(['MODERATE', 'WIDE']),
    observedMarket: Schema.optionalKey(ObservedMarketSchema),
    marketContext: Schema.optionalKey(XenonMarketContextAnySchema),
    tapeContext: Schema.optionalKey(XenonTapeContextAnySchema),
    peerContext: Schema.optionalKey(PeerContextSchema),
    taSignals: Schema.optionalKey(TaSignalsContextSchema),
    webullTape: Schema.optionalKey(WebullTapeContextSchema),
  }),
})
export type XenonJevCandidateState = typeof XenonJevCandidateStateSchema.Type

export const buildXenonCandidateState = (
  input: XenonFeatureInputs,
  chartAssetKey: string,
  options?: {
    readonly openingMomentumPairLabel?: boolean
    readonly v60HonestState?: boolean
    readonly signalMinute?: number
    readonly chartScaleLayout?: XenonChartScaleLayout
  },
): Result.Result<XenonJevCandidateState, JevContractError> =>
  Result.gen(function* () {
    if (!V59_CHART_ASSET_KEY_PATTERN.test(chartAssetKey)) {
      return yield* Result.fail(
        new JevContractError({ message: 'v59 chart asset key must match bayn_chart_image_<sha256>' }),
      )
    }
    if (
      !Number.isFinite(input.rawSignalValue) ||
      !Number.isFinite(input.atr10Bps) ||
      input.atr10Bps < 0 ||
      !Number.isFinite(input.volScale) ||
      input.volScale <= 0 ||
      !Number.isFinite(input.dvol10Usd) ||
      input.dvol10Usd < 0 ||
      !Number.isFinite(input.tobUsd) ||
      input.tobUsd < 0 ||
      !Number.isFinite(input.spreadBps) ||
      input.spreadBps < 0 ||
      !Number.isFinite(input.stopBps) ||
      input.stopBps <= 0 ||
      (input.effectiveHoldMinutes !== undefined &&
        (!Number.isInteger(input.effectiveHoldMinutes) || input.effectiveHoldMinutes <= 0)) ||
      (input.policyBaseHoldMinutes !== undefined &&
        (!Number.isInteger(input.policyBaseHoldMinutes) || input.policyBaseHoldMinutes <= 0))
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'v59 Xenon feature inputs must be finite and within domain bounds' }),
      )
    }
    const {
      sleeveFamily,
      basketRole,
      sessionWindow: baseSessionWindow,
    } = yield* mapXenonTagToSemantics(input.tag, options)
    const honestV60 = options?.v60HonestState === true
    const hasHoldContext = input.effectiveHoldMinutes !== undefined && input.policyBaseHoldMinutes !== undefined
    const sessionWindow =
      honestV60 && hasHoldContext
        ? resolveXenonV60SessionWindow({
            tag: input.tag,
            ...(options.signalMinute === undefined ? {} : { signalMinute: options.signalMinute }),
            effectiveHoldMinutes: input.effectiveHoldMinutes,
            policyBaseHoldMinutes: input.policyBaseHoldMinutes,
          })
        : baseSessionWindow
    const holdingHorizon =
      honestV60 && input.effectiveHoldMinutes !== undefined
        ? bucketXenonHoldingHorizon(input.effectiveHoldMinutes)
        : undefined
    const spreadCondition = honestV60
      ? bucketXenonV60SpreadCondition(input.spreadBps)
      : bucketXenonSpreadCondition(input.spreadBps, input.wideRecovered)
    const sectorCluster: XenonSectorCluster = portfolioRiskClusterForSymbol(input.symbol) ?? 'OTHER'
    const candidateState = {
      symbol: input.symbol,
      legend: resolveXenonChartLegend(options?.chartScaleLayout),
      chart: chartAssetKey,
      candidate: {
        direction: input.side,
        sectorCluster,
        sleeveFamily,
        basketRole,
        sessionWindow,
        ...(holdingHorizon === undefined ? {} : { holdingHorizon }),
        signalStrengthBucket: bucketXenonSignalStrength(sleeveFamily, input.rawSignalValue),
        volatilityRegime: bucketXenonVolatilityRegime(input.atr10Bps, input.volScale),
        liquidityTier: bucketXenonLiquidityTier(input.symbol, input.dvol10Usd, input.tobUsd),
        spreadCondition,
        stopWidthBucket: bucketXenonStopWidth(input.stopBps),
        ...(input.observedMarket === undefined ? {} : { observedMarket: input.observedMarket }),
        ...(input.marketContext === undefined ? {} : { marketContext: input.marketContext }),
        ...(input.tapeContext === undefined ? {} : { tapeContext: input.tapeContext }),
        ...(input.peerContext === undefined ? {} : { peerContext: input.peerContext }),
        ...(input.taSignals === undefined ? {} : { taSignals: input.taSignals }),
        ...(input.webullTape === undefined ? {} : { webullTape: input.webullTape }),
      },
    }
    return yield* Schema.decodeUnknownResult(
      XenonJevCandidateStateSchema,
      strictParseOptions,
    )(candidateState).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v59 Xenon candidate state violates schema', cause })),
    )
  })
