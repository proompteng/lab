import { Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonWithHashV1Result, sha256 } from '../hash'
import {
  NonNegativeIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnitIntervalSchema,
  strictParseOptions,
} from '../schemas'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import {
  roundHalfToEven,
  type XenonPlannedEnterOrder,
  type XenonPlannedOrder,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError, jevModel, prepareJevRequest } from './contract'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { MEGA_CAP_ADV_TIER_SYMBOLS } from './short-liquidity-gate'
import {
  V55_JAGGEDNESS_RULES,
  hasExactScoreProbabilityKeys,
  v55ChoiceMatchesArgmax,
  v55ProbabilitiesMatchUnitMass,
  v55ScoreMatchesProbabilities,
  type V55JaggednessLintIssue,
} from './v55-single-stage-questions'

export const V59_XENON_JEV_MODEL = jevModel
export const V59_XENON_STATE_SCHEMA_VERSION = 'bayn.xenon-jev-single-stage-state.v1' as const
export const V59_XENON_POLICY_SCHEMA_VERSION = 'bayn.xenon-jev-single-stage-policy.v1' as const
export const V59_XENON_CHART_ASSET_PREFIX = 'bayn_chart_image_' as const

const SCALE = 1_000_000n
const HALF_SCALE = 500_000n
const MAX_SCORE_LEVEL = 4
const MAX_WIRE_BYTES = 128_000
const MAX_STATE_BYTES = 4_096
const MAX_PROMPT_CHARS = 240
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MEGA_CAP_SYMBOL_SET: ReadonlySet<string> = new Set<string>(MEGA_CAP_ADV_TIER_SYMBOLS)

const FORBIDDEN_STATE_KEYS = new Set([
  'instructions',
  'macroLeadLagRegime',
  'macro',
  'spy_5m',
  'smh_nvda_gap',
  'tlt_qqq_gap',
  'duration_growth_gap',
  'breadth',
  'fomc',
  'fred',
  'bls',
])

export const V59_XENON_SCORE_LEVEL_KEYS = Object.freeze(['0', '1', '2', '3', '4'] as const)

export const V59_XENON_ORDER_TAGS = Object.freeze([
  'F1_DIR_SEMI',
  'F1_DIR_ETF',
  'F1_MEGA_HEDGE',
  'F3_W1A_L',
  'F3_W1A_S',
  'F3_W1B_ETF',
  'P2_MID_SEMI',
  'P2_MID_ETF',
] as const)
export type XenonOrderTag = (typeof V59_XENON_ORDER_TAGS)[number]

export type XenonDirection = 'LONG' | 'SHORT'
export type XenonSectorCluster = 'SEMICONDUCTORS' | 'MEGACAP_TECH' | 'BROAD_INDEX' | 'OTHER'
export type XenonSleeveFamily =
  | 'OPENING_TREND_BASKET'
  | 'OPENING_MEAN_REVERSION_PAIR'
  | 'MORNING_EFFICIENCY_OVERLAY'
  | 'MIDDAY_CONTINUATION_BASKET'
export type XenonBasketRole = 'DIRECTIONAL_CORE' | 'INDEX_ANCHOR' | 'COUNTER_HEDGE' | 'NEUTRAL_PAIR_LEG'
export type XenonSessionWindow = 'MARKET_OPEN' | 'MORNING_SETTLE' | 'MIDDAY_SESSION'
export type XenonSignalStrengthBucket = 'MODEST' | 'MODERATE' | 'STRONG' | 'EXTREME'
export type XenonVolatilityRegime = 'CALM' | 'NORMAL' | 'ELEVATED' | 'STRETCHED'
export type XenonLiquidityTier = 'DEEP_MEGA_CAP' | 'STANDARD_LIQUID' | 'THIN_SPARSE'
export type XenonSpreadCondition = 'TIGHT' | 'NORMAL' | 'WIDE_RECOVERED'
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
  scale: SCALE,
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
  scale: Number(SCALE),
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

export const V59_XENON_QUESTION_NAMES = Object.freeze({
  chartIdentifiable: 'xenon_chart_structure_identifiable',
  tapeRegime: 'xenon_tape_regime',
  vwapIdentifiable: 'xenon_vwap_context_identifiable',
  vwapPosture: 'xenon_vwap_posture',
  catalystConfirmed: 'xenon_catalyst_confirmed',
  favorableExcursion: 'xenon_favorable_excursion_likely',
  exhaustionChase: 'xenon_exhaustion_chase_flag',
  adverseReversal: 'xenon_adverse_reversal_flag',
  brokenTape: 'xenon_broken_tape_flag',
  directionalConviction: 'xenon_directional_conviction',
  corridorClarity: 'xenon_corridor_clarity',
  tapeQuality: 'xenon_tape_quality',
} as const)

/** Every Choice question MUST declare a companion presence/identifiability Noul in the same request. */
export const V59_CHOICE_COMPANION_NOULS: Readonly<Record<string, string>> = Object.freeze({
  [V59_XENON_QUESTION_NAMES.tapeRegime]: V59_XENON_QUESTION_NAMES.chartIdentifiable,
  [V59_XENON_QUESTION_NAMES.vwapPosture]: V59_XENON_QUESTION_NAMES.vwapIdentifiable,
})

export const V59_RED_FLAG_NOUL_KEYS = Object.freeze([
  V59_XENON_QUESTION_NAMES.exhaustionChase,
  V59_XENON_QUESTION_NAMES.adverseReversal,
  V59_XENON_QUESTION_NAMES.brokenTape,
] as const)

export const V59_SCORE_QUESTION_KEYS = Object.freeze([
  V59_XENON_QUESTION_NAMES.directionalConviction,
  V59_XENON_QUESTION_NAMES.corridorClarity,
  V59_XENON_QUESTION_NAMES.tapeQuality,
] as const)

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
  P2_MID_ETF: {
    sleeveFamily: 'MIDDAY_CONTINUATION_BASKET',
    basketRole: 'INDEX_ANCHOR',
    sessionWindow: 'MIDDAY_SESSION',
  },
})

export interface XenonFeatureInputs {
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
}

export const mapXenonTagToSemantics = (
  tag: string,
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
  return Result.succeed(TAG_SEMANTICS[tag as XenonOrderTag])
}

export const bucketXenonSignalStrength = (
  sleeveFamily: XenonSleeveFamily,
  rawSignalValue: number,
): XenonSignalStrengthBucket => {
  const mag = Math.abs(rawSignalValue)
  if (sleeveFamily === 'OPENING_TREND_BASKET') {
    return mag < 20 ? 'MODEST' : mag < 40 ? 'MODERATE' : mag < 80 ? 'STRONG' : 'EXTREME'
  }
  if (sleeveFamily === 'OPENING_MEAN_REVERSION_PAIR') {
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

export const bucketXenonStopWidth = (stopBps: number): XenonStopWidthBucket => (stopBps <= 175 ? 'MODERATE' : 'WIDE')

const QuestionNameSchema = StrictNonEmptyStringSchema.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/))
const OptionNameSchema = StrictNonEmptyStringSchema.check(Schema.isPattern(/^[a-z][a-z_]{0,63}$/))
const AssetKeyPattern = /^bayn_chart_image_[0-9a-f]{64}$/
const PngBase64Pattern = /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/
const Sha256Pattern = /^[0-9a-f]{64}$/

export const V59ChartAssetKeySchema = StrictNonEmptyStringSchema.check(Schema.isPattern(AssetKeyPattern))

export const V59StructuredInstructionsSchema = Schema.Struct({
  question: StrictNonEmptyStringSchema,
  inspect: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  focus: Schema.optionalKey(StrictNonEmptyStringSchema),
})
export type V59StructuredInstructions = typeof V59StructuredInstructionsSchema.Type

export const V59ChoiceCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  not_for: StrictNonEmptyStringSchema,
  examples: Schema.optionalKey(
    Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  ),
})
export type V59ChoiceCriterion = typeof V59ChoiceCriterionSchema.Type

export const V59ScoreCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  examples: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})
export type V59ScoreCriterion = typeof V59ScoreCriterionSchema.Type

/**
 * Wave 4A v59 question union: explicitly excludes Box (`noul | choice | score` ONLY).
 */
export const V59XenonQuestionSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('noul'),
    instructions: V59StructuredInstructionsSchema,
    criteria: Schema.Struct({
      true: StrictNonEmptyStringSchema,
      false: StrictNonEmptyStringSchema,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    instructions: V59StructuredInstructionsSchema,
    criteria: Schema.Record(OptionNameSchema, V59ChoiceCriterionSchema).check(
      Schema.makeFilter((value) => Object.keys(value).length >= 2 && Object.keys(value).length <= 8),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal('score'),
    instructions: V59StructuredInstructionsSchema,
    criteria: Schema.Array(V59ScoreCriterionSchema).check(Schema.isMinLength(5), Schema.isMaxLength(5)),
  }),
])
export type V59XenonQuestion = typeof V59XenonQuestionSchema.Type

export const V59ImageAssetSchema = Schema.Struct({
  type: Schema.Literal('image'),
  format: Schema.Literal('png'),
  data_base64: Schema.NonEmptyString.check(
    Schema.isPattern(PngBase64Pattern),
    Schema.makeFilter((value) => value.length % 4 === 0),
  ),
})
export type V59ImageAsset = typeof V59ImageAssetSchema.Type

export const XenonJevCandidateStateSchema = Schema.Struct({
  symbol: SymbolSchema,
  legend: Schema.Struct({
    blue_dashed_line: StrictNonEmptyStringSchema,
    amber_solid_line: StrictNonEmptyStringSchema,
    crimson_dashed_line: StrictNonEmptyStringSchema,
    emerald_dashed_line: StrictNonEmptyStringSchema,
    blue_shaded_band: StrictNonEmptyStringSchema,
    directional_arrow: StrictNonEmptyStringSchema,
  }),
  chart: V59ChartAssetKeySchema,
  candidate: Schema.Struct({
    direction: Schema.Literals(['LONG', 'SHORT']),
    sectorCluster: Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX', 'OTHER']),
    sleeveFamily: Schema.Literals([
      'OPENING_TREND_BASKET',
      'OPENING_MEAN_REVERSION_PAIR',
      'MORNING_EFFICIENCY_OVERLAY',
      'MIDDAY_CONTINUATION_BASKET',
    ]),
    basketRole: Schema.Literals(['DIRECTIONAL_CORE', 'INDEX_ANCHOR', 'COUNTER_HEDGE', 'NEUTRAL_PAIR_LEG']),
    sessionWindow: Schema.Literals(['MARKET_OPEN', 'MORNING_SETTLE', 'MIDDAY_SESSION']),
    signalStrengthBucket: Schema.Literals(['MODEST', 'MODERATE', 'STRONG', 'EXTREME']),
    volatilityRegime: Schema.Literals(['CALM', 'NORMAL', 'ELEVATED', 'STRETCHED']),
    liquidityTier: Schema.Literals(['DEEP_MEGA_CAP', 'STANDARD_LIQUID', 'THIN_SPARSE']),
    spreadCondition: Schema.Literals(['TIGHT', 'NORMAL', 'WIDE_RECOVERED']),
    stopWidthBucket: Schema.Literals(['MODERATE', 'WIDE']),
  }),
})
export type XenonJevCandidateState = typeof XenonJevCandidateStateSchema.Type

export const V59XenonJevRequestSchema = Schema.Struct({
  model: Schema.Literal(V59_XENON_JEV_MODEL),
  state: XenonJevCandidateStateSchema,
  questions: Schema.Record(QuestionNameSchema, V59XenonQuestionSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  ),
  assets: Schema.Record(V59ChartAssetKeySchema, V59ImageAssetSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length === 1),
  ),
})
export type V59XenonJevRequest = typeof V59XenonJevRequestSchema.Type

export const V59XenonAnswerSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('noul'),
    noul: UnitIntervalSchema,
  }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    choice: OptionNameSchema,
    confidence: UnitIntervalSchema,
    probabilities: Schema.Record(OptionNameSchema, UnitIntervalSchema),
  }).check(
    Schema.makeFilter(
      (answer) =>
        v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities)) &&
        v55ChoiceMatchesArgmax(answer.choice, answer.probabilities),
      { expected: 'choice probabilities with unit mass and argmax matching selected choice' },
    ),
  ),
  Schema.Struct({
    type: Schema.Literal('score'),
    score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_SCORE_LEVEL })),
    confidence: UnitIntervalSchema,
    probabilities: Schema.Record(StrictNonEmptyStringSchema, UnitIntervalSchema).check(
      Schema.makeFilter(hasExactScoreProbabilityKeys, {
        expected: 'exact score level probability keys 0..4',
      }),
    ),
    legend: Schema.optionalKey(Schema.Record(StrictNonEmptyStringSchema, Schema.Json)),
  }).check(
    Schema.makeFilter(
      (answer) =>
        v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities)) &&
        v55ScoreMatchesProbabilities(answer.score, answer.probabilities),
      { expected: 'score probabilities with unit mass and score matching expected value bounds' },
    ),
  ),
])
export type V59XenonAnswer = typeof V59XenonAnswerSchema.Type

export const V59XenonJevResponseSchema = Schema.Struct({
  model: Schema.Literal(V59_XENON_JEV_MODEL),
  answers: Schema.Record(QuestionNameSchema, V59XenonAnswerSchema),
  usage: Schema.Struct({
    input_tokens: NonNegativeIntegerSchema,
    output_tokens: NonNegativeIntegerSchema,
  }),
})
export type V59XenonJevResponse = typeof V59XenonJevResponseSchema.Type

const sameKeySet = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
}

const reverseRecord = <V>(record: Readonly<Record<string, V>>): Record<string, V> => {
  const entries = Object.entries(record)
  const out: Record<string, V> = {}
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined) continue
    out[entry[0]] = entry[1]
  }
  return out
}

const decodeAndVerifyPngBase64 = (
  pngBase64: string,
  expectedPngHash?: string,
): Result.Result<{ readonly pngHash: string; readonly assetKey: string }, JevContractError> => {
  if (!PngBase64Pattern.test(pngBase64) || pngBase64.length % 4 !== 0) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset must be valid base64-encoded PNG data' }))
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  if (pngBytes.byteLength < PNG_SIGNATURE.byteLength || !pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset bytes lack a valid PNG signature' }))
  }
  const pngHash = sha256(pngBytes)
  if (expectedPngHash !== undefined && (!Sha256Pattern.test(expectedPngHash) || expectedPngHash !== pngHash)) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset pngHash does not match decoded PNG bytes' }))
  }
  return Result.succeed({ pngHash, assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${pngHash}` })
}

export const buildXenonCandidateState = (
  input: XenonFeatureInputs,
  chartAssetKey: string,
): Result.Result<XenonJevCandidateState, JevContractError> =>
  Result.gen(function* () {
    if (!AssetKeyPattern.test(chartAssetKey)) {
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
      input.stopBps <= 0
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'v59 Xenon feature inputs must be finite and within domain bounds' }),
      )
    }
    const { sleeveFamily, basketRole, sessionWindow } = yield* mapXenonTagToSemantics(input.tag)
    const sectorCluster: XenonSectorCluster = portfolioRiskClusterForSymbol(input.symbol) ?? 'OTHER'
    const candidateState = {
      symbol: input.symbol,
      legend: V59_XENON_CHART_LEGEND,
      chart: chartAssetKey,
      candidate: {
        direction: input.side,
        sectorCluster,
        sleeveFamily,
        basketRole,
        sessionWindow,
        signalStrengthBucket: bucketXenonSignalStrength(sleeveFamily, input.rawSignalValue),
        volatilityRegime: bucketXenonVolatilityRegime(input.atr10Bps, input.volScale),
        liquidityTier: bucketXenonLiquidityTier(input.symbol, input.dvol10Usd, input.tobUsd),
        spreadCondition: bucketXenonSpreadCondition(input.spreadBps, input.wideRecovered),
        stopWidthBucket: bucketXenonStopWidth(input.stopBps),
      },
    }
    return yield* Schema.decodeUnknownResult(
      XenonJevCandidateStateSchema,
      strictParseOptions,
    )(candidateState).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v59 Xenon candidate state violates schema', cause })),
    )
  })

const buildV59Questions = (side: XenonDirection, reverseChoice: boolean): Record<string, V59XenonQuestion> => {
  const chartRef = '`chart`'
  const candRef = '`candidate`'
  const dirPhrase = side === 'LONG' ? 'upward long' : 'downward short'

  const regimeCriteria: Record<string, V59ChoiceCriterion> = {
    orderly_directional: {
      what: 'Steady directional candle bodies stepping cleanly with shallow pullbacks',
      not_for: 'Sideways overlapping bars trapped inside a narrow horizontal shelf',
      examples: ['Series of crisp green bodies stepping steadily upward with mild dips'],
    },
    tight_compression: {
      what: 'Narrow compact candle bodies clustering tightly around a flat equilibrium zone',
      not_for: 'Wide vertical bars accelerating strongly away from recent range bounds',
      examples: ['Row of small overlapping bodies hugging a flat central band'],
    },
    erratic_whipsaw: {
      what: 'Alternating opposing candle bodies with tall shadows crossing back repeatedly',
      not_for: 'Smooth directional progression holding firmly on one side of VWAP',
      examples: ['Tall green bar followed immediately by tall red engulfing wick'],
    },
    climactic_exhaustion: {
      what: 'Steep extended thrust stalling on oversized climactic volume with rejection wicks',
      not_for: 'Early calm expansion with modest balanced candle bodies',
      examples: ['Oversized vertical spike printing a long opposing rejection tail'],
    },
  }

  const vwapCriteria: Record<string, V59ChoiceCriterion> = {
    aligned_favorable: {
      what: 'Recent candles hold steadily on the favorable side of the amber VWAP curve',
      not_for: 'Candles slicing repeatedly across the amber VWAP curve in both directions',
      examples: ['Pullbacks find defense along the amber curve while closes stay aligned'],
    },
    aligned_adverse: {
      what: 'Recent candles hold steadily on the adverse side of the amber VWAP curve',
      not_for: 'Candles reclaiming the favorable side with sustained directional closes',
      examples: ['Counter moves stall at the amber curve away from the intended arrow'],
    },
    pinned_neutral: {
      what: 'Small compact candle bodies hug directly along the amber VWAP curve',
      not_for: 'Wide erratic swings stretching sharply far from the amber curve',
      examples: ['Flat cluster of narrow candles resting straight across the amber line'],
    },
    slicing_whipsaw: {
      what: 'Large alternating candles whip aggressively across the amber VWAP curve',
      not_for: 'Clean single-side separation respecting the amber VWAP curve',
      examples: ['Wide opposing bars crossing the amber line without holding ground'],
    },
  }

  return {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Does ${chartRef} show a clear readable candle structure across recent bars?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Recent bars show distinct readable bodies with coherent volume participation',
        false: 'Flat single-tick dashes with erratic gap prints obscure the candle structure',
      },
    },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      instructions: {
        question: `Which tape regime best fits the latest completed candles in ${chartRef}?`,
        inspect: [chartRef],
      },
      criteria: reverseChoice ? reverseRecord(regimeCriteria) : regimeCriteria,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Is the amber VWAP curve clearly visible relative to candles in ${chartRef}?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'The solid amber line appears cleanly with readable separation from nearby bars',
        false: 'The amber line is clipped, missing, buried inside flat zero-range ticks',
      },
    },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      instructions: {
        question: `Which VWAP posture best fits the latest candles relative to the amber curve in ${chartRef}?`,
        inspect: [chartRef, candRef],
      },
      criteria: reverseChoice ? reverseRecord(vwapCriteria) : vwapCriteria,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, do the latest completed candles confirm the ${dirPhrase} sleeve thesis in ${candRef}?`,
        inspect: [chartRef, candRef],
      },
      criteria: {
        true: `Completed candles show clear directional follow-through matching the ${dirPhrase} arrow with intact structure`,
        false: 'Completed candles stall sideways, print adverse rejection wicks, push toward the crimson dashed line',
      },
    },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, is price likely to touch the emerald dashed line ahead of the crimson dashed line?`,
        inspect: [chartRef, candRef],
        focus: `Judge whether visible ${dirPhrase} pressure favors hitting the emerald dashed line ahead of the crimson line.`,
      },
      criteria: {
        true: `Active ${dirPhrase} momentum with clean visual corridor favors reaching the emerald dashed line ahead of the crimson line`,
        false:
          'The crimson dashed line sits inside ordinary candle chop while heavy opposing bars block the emerald line',
      },
    },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, is this ${dirPhrase} entry chasing an exhausted vertical spike?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Latest candle displays an oversized climactic vertical thrust with stalling wicks near opposing highs',
        false: 'Entry sits calmly inside an orderly swing with controlled bodies leaving open space ahead',
      },
    },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, do recent candles display forceful opposing rejection against the ${dirPhrase} arrow?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Prominent long opposing wicks with engulfing counter bodies push firmly against the intended arrow',
        false: 'Candles hold calm balanced shadows progressing cleanly along the intended arrow direction',
      },
    },
    [V59_XENON_QUESTION_NAMES.brokenTape]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, does the tape show severe thin-print gaps across recent candles?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Repeated missing bars, flat tick dashes, isolated vertical jump prints dominate the window',
        false: 'Continuous liquid candle bars with steady active volume histogram fill the window',
      },
    },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how decisive is recent candle follow-through along the ${dirPhrase} arrow?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Forceful counter-directional candle driving sharply toward the crimson dashed line',
          examples: ['Full opposing body engulfing the blue shaded span'],
        },
        {
          what: 'Stalled tiny doji bodies with long adverse wicks showing weak direction',
          examples: ['Spinning top candles pinned flat beside the blue dashed line'],
        },
        {
          what: 'Tentative modest single bar nudging along the arrow inside overlapping shadows',
          examples: ['Small directional body sitting inside the neighboring wick range'],
        },
        {
          what: 'Steady consecutive directional closes pressing smoothly toward the emerald line',
          examples: ['Back-to-back clean bodies stepping away from the shaded span'],
        },
        {
          what: 'Decisive full-body directional expansion accelerating cleanly on firm volume',
          examples: ['Strong marubozu-style bars expanding sharply toward the emerald line'],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.corridorClarity]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how unobstructed is the chart corridor toward the emerald dashed line?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Dense wall of prior candle bodies sitting immediately beside the blue dashed line',
          examples: ['Heavy congestion block occupying the entire visible corridor'],
        },
        {
          what: 'Prominent opposing swing ledge blocking the nearer stretch toward the emerald line',
          examples: ['Tall rejection cluster sitting directly in front of the entry line'],
        },
        {
          what: 'Single moderate pause shelf sitting midway along the path to the emerald line',
          examples: ['Brief sideways cluster visible partway toward the emerald line'],
        },
        {
          what: 'Mostly open visual corridor interrupted only by isolated thin wicks',
          examples: ['Clean vertical space with a stray single wick tip'],
        },
        {
          what: 'Completely open air with zero opposing bodies visible along the corridor',
          examples: ['Uncontested whitespace spanning cleanly toward the emerald dashed line'],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.tapeQuality]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how liquid is the candle tape readability across the visible window?`,
        inspect: [chartRef],
      },
      criteria: [
        {
          what: 'Broken sparse tape with severe print gaps alongside flat tick dashes',
          examples: ['Isolated horizontal dashes separated by sudden vertical jumps'],
        },
        {
          what: 'Thin choppy tape dominated by wide erratic shadows obscuring bodies',
          examples: ['Tiny bodies buried inside wildly swinging opposing wicks'],
        },
        {
          what: 'Readable intraday tape showing occasional noisy wick spikes',
          examples: ['Mostly continuous candles with sporadic wide shadows'],
        },
        {
          what: 'Smooth liquid candles displaying clean body progression with balanced wicks',
          examples: ['Continuous overlapping bodies forming orderly swing pivots'],
        },
        {
          what: 'Institutional liquid tape with razor-sharp bodies alongside steady confirming volume',
          examples: ['Uniformly filled candles with persistent active volume bars'],
        },
      ],
    },
  }
}

const checkStateValue = (
  value: unknown,
  path: string,
  issues: V55JaggednessLintIssue[],
  stateStrings: Set<string>,
  verifiedChartAssetKey: string | null,
): void => {
  if (Array.isArray(value)) {
    if (value.length > 12) {
      issues.push({ code: 'state_size', path, detail: 'State array length exceeds 12' })
    }
    for (let i = 0; i < value.length; i++) {
      checkStateValue(value[i], `${path}[${i}]`, issues, stateStrings, verifiedChartAssetKey)
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, child] of Object.entries(value)) {
      if (FORBIDDEN_STATE_KEYS.has(k)) {
        issues.push({ code: 'forbidden_state_key', path: `${path}.${k}`, detail: `Forbidden state key: ${k}` })
      }
      if (V55_JAGGEDNESS_RULES.hash.test(k)) {
        issues.push({ code: 'hash', path: `${path}.${k}`, detail: 'Hash-like token in state key' })
      }
      if (V55_JAGGEDNESS_RULES.numeric.test(k)) {
        issues.push({ code: 'numeric_state', path: `${path}.${k}`, detail: 'Numeric token in state key' })
      }
      checkStateValue(child, `${path}.${k}`, issues, stateStrings, verifiedChartAssetKey)
    }
    return
  }
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      issues.push({ code: 'state', path, detail: 'Empty string in state' })
      return
    }
    stateStrings.add(value)
    // Only the verified `bayn_chart_image_<sha256>` handle at exact path `$.state.chart` is exempt from
    // hash/numeric rules because `contract.ts` mandates that asset key and System One substitutes the PNG.
    if (path === '$.state.chart' && verifiedChartAssetKey !== null && value === verifiedChartAssetKey) {
      return
    }
    if (V55_JAGGEDNESS_RULES.hash.test(value)) {
      issues.push({ code: 'hash', path, detail: `Hash-like string in state: ${value}` })
    }
    if (V55_JAGGEDNESS_RULES.injection.test(value)) {
      issues.push({ code: 'injection', path, detail: 'Injection-like string in state' })
    }
    if (V55_JAGGEDNESS_RULES.numeric.test(value)) {
      issues.push({ code: 'numeric_state', path, detail: `Numeric literal in state: ${value}` })
    }
    return
  }
  if (typeof value !== 'boolean') {
    issues.push({ code: 'numeric_state', path, detail: `Non-semantic primitive type in state: ${typeof value}` })
  }
}

const checkQuestionText = (
  text: string,
  path: string,
  checkCompound: boolean,
  issues: V55JaggednessLintIssue[],
): void => {
  if (V55_JAGGEDNESS_RULES.hash.test(text)) {
    issues.push({ code: 'hash', path, detail: `Hash-like token in text: ${text}` })
  }
  if (V55_JAGGEDNESS_RULES.injection.test(text)) {
    issues.push({ code: 'injection', path, detail: 'Injection pattern detected' })
  }
  if (checkCompound && V55_JAGGEDNESS_RULES.questions.compound.test(text)) {
    issues.push({ code: 'compound', path, detail: `Compound phrasing: ${text}` })
  }
  const rulesToCheck = ['arithmetic', 'time', 'indirection', 'generation', 'choice_order'] as const
  for (const code of rulesToCheck) {
    if (V55_JAGGEDNESS_RULES.questions[code].test(text)) {
      issues.push({ code, path, detail: `Matched ${code} rule: ${text}` })
    }
  }
}

/**
 * Full TypeScript port of `lint_v59_xenon_jev_request` enforcing all `V55_JAGGEDNESS_RULES`,
 * zero `box` questions, verified `bayn_chart_image_<sha256>` asset binding, and companion
 * presence/identifiability Noul enforcement for every Choice question.
 */
export const lintV59XenonJevRequest = (request: unknown): readonly V55JaggednessLintIssue[] => {
  const issues: V55JaggednessLintIssue[] = []
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    return [{ code: 'request', path: '$', detail: 'Request must be a JSON object' }]
  }
  const obj = request as Record<string, unknown>
  if (obj['model'] !== V59_XENON_JEV_MODEL) {
    issues.push({ code: 'model', path: '$.model', detail: `Expected pinned model ${V59_XENON_JEV_MODEL}` })
  }
  const allowedTopKeys = new Set(['model', 'state', 'questions', 'assets'])
  const extraTopKeys = Object.keys(obj)
    .filter((k) => !allowedTopKeys.has(k))
    .sort()
  if (extraTopKeys.length > 0) {
    issues.push({ code: 'request', path: '$', detail: `Unexpected top-level keys: ${extraTopKeys.join(',')}` })
  }
  const wireBytes = Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (wireBytes > MAX_WIRE_BYTES) {
    issues.push({ code: 'payload', path: '$', detail: `Payload ${wireBytes} bytes exceeds ${MAX_WIRE_BYTES}` })
  }

  let verifiedChartAssetKey: string | null = null
  const assets = obj['assets']
  if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) {
    issues.push({ code: 'assets', path: '$.assets', detail: 'v59 requires exactly 1 referenced PNG asset' })
  } else {
    const assetEntries = Object.entries(assets)
    if (assetEntries.length !== 1) {
      issues.push({ code: 'assets', path: '$.assets', detail: 'v59 requires exactly 1 referenced PNG asset' })
    } else {
      const firstEntry = assetEntries[0]!
      const assetKey = firstEntry[0]
      const assetVal = firstEntry[1]
      if (!AssetKeyPattern.test(assetKey)) {
        issues.push({
          code: 'assets',
          path: `$.assets.${assetKey}`,
          detail: 'Asset key must match bayn_chart_image_<sha256>',
        })
      } else if (typeof assetVal !== 'object' || assetVal === null || Array.isArray(assetVal)) {
        issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG asset object' })
      } else {
        const assetObj = assetVal as Record<string, unknown>
        const dataBase64 = assetObj['data_base64']
        if (assetObj['type'] !== 'image' || assetObj['format'] !== 'png' || typeof dataBase64 !== 'string') {
          issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG base64 asset' })
        } else {
          const expectedHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
          const verified = decodeAndVerifyPngBase64(dataBase64, expectedHash)
          if (Result.isFailure(verified)) {
            issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: verified.failure.message })
          } else {
            verifiedChartAssetKey = verified.success.assetKey
          }
        }
      }
    }
  }

  const state = obj['state']
  const stateStrings = new Set<string>()
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
  } else {
    const stateObj = state as Record<string, unknown>
    if (Object.keys(stateObj).length === 0) {
      issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
    } else {
      const stateBytes = Buffer.byteLength(JSON.stringify(stateObj), 'utf8')
      if (stateBytes > MAX_STATE_BYTES) {
        issues.push({
          code: 'state_size',
          path: '$.state',
          detail: `State ${stateBytes} bytes exceeds ${MAX_STATE_BYTES}`,
        })
      }
      checkStateValue(stateObj, '$.state', issues, stateStrings, verifiedChartAssetKey)
    }
    if (verifiedChartAssetKey !== null && stateObj['chart'] !== verifiedChartAssetKey) {
      issues.push({
        code: 'assets',
        path: '$.state.chart',
        detail: 'Asset key must match state.chart',
      })
    }
  }

  const questions = obj['questions']
  if (typeof questions !== 'object' || questions === null || Array.isArray(questions)) {
    issues.push({ code: 'question_count', path: '$.questions', detail: 'Questions map missing' })
    return issues
  }
  const qEntries = Object.entries(questions)
  if (qEntries.length < 1 || qEntries.length > 32) {
    issues.push({
      code: 'question_count',
      path: '$.questions',
      detail: `Question count ${qEntries.length} must be in 1..32`,
    })
    return issues
  }

  const seenPrompts = new Set<string>()
  const noulNames = new Set<string>()
  const choiceNames: string[] = []

  for (const [name, rawQ] of qEntries) {
    const qPath = `$.questions.${name}`
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      issues.push({ code: 'question', path: qPath, detail: `Invalid question name: ${name}` })
    }
    if (typeof rawQ !== 'object' || rawQ === null || Array.isArray(rawQ)) {
      issues.push({ code: 'question', path: qPath, detail: 'Question must be an object' })
      continue
    }
    const q = rawQ as Record<string, unknown>
    const kind = q['type']
    if (kind === 'box') {
      issues.push({ code: 'box_forbidden', path: qPath, detail: 'v59 forbids Box questions' })
      continue
    }

    const instructions = q['instructions']
    let promptText = ''
    if (typeof instructions === 'string') {
      promptText = instructions.trim()
      checkQuestionText(promptText, `${qPath}.instructions`, true, issues)
    } else if (typeof instructions === 'object' && instructions !== null && !Array.isArray(instructions)) {
      const inst = instructions as Record<string, unknown>
      const questionText = typeof inst['question'] === 'string' ? inst['question'].trim() : ''
      if (questionText.length === 0) {
        issues.push({ code: 'literal', path: `${qPath}.instructions.question`, detail: 'Missing question text' })
      } else {
        promptText = questionText
        checkQuestionText(questionText, `${qPath}.instructions.question`, true, issues)
      }
      if (typeof inst['focus'] === 'string') {
        checkQuestionText(inst['focus'], `${qPath}.instructions.focus`, true, issues)
      }
    } else {
      issues.push({ code: 'literal', path: `${qPath}.instructions`, detail: 'Invalid instructions' })
    }

    if (promptText.length === 0 || promptText.length > MAX_PROMPT_CHARS) {
      issues.push({
        code: 'literal',
        path: `${qPath}.instructions`,
        detail: `Prompt empty or > ${MAX_PROMPT_CHARS} chars`,
      })
    }
    const normalizedPrompt = promptText.toLowerCase()
    if (seenPrompts.has(normalizedPrompt)) {
      issues.push({ code: 'literal', path: `${qPath}.instructions`, detail: 'Duplicate question prompt' })
    }
    seenPrompts.add(normalizedPrompt)

    const criteria = q['criteria']
    if (kind === 'noul') {
      noulNames.add(name)
      if (
        typeof criteria !== 'object' ||
        criteria === null ||
        Array.isArray(criteria) ||
        !sameKeySet({ true: true, false: true }, criteria)
      ) {
        issues.push({ code: 'polarity', path: `${qPath}.criteria`, detail: 'Noul requires {true, false}' })
        continue
      }
      const noulCriteria = criteria as Record<string, unknown>
      const tVal = typeof noulCriteria['true'] === 'string' ? noulCriteria['true'].trim() : ''
      const fVal = typeof noulCriteria['false'] === 'string' ? noulCriteria['false'].trim() : ''
      if (
        tVal.length === 0 ||
        fVal.length === 0 ||
        /^(?:no|false)\b/i.test(tVal) ||
        /^(?:yes|true|not)\b/i.test(fVal)
      ) {
        issues.push({ code: 'polarity', path: `${qPath}.criteria`, detail: 'Invalid or bare-negation Noul' })
      }
      checkQuestionText(tVal, `${qPath}.criteria.true`, false, issues)
      checkQuestionText(fVal, `${qPath}.criteria.false`, false, issues)
    } else if (kind === 'choice') {
      choiceNames.push(name)
      if (typeof criteria !== 'object' || criteria === null || Array.isArray(criteria)) {
        issues.push({ code: 'choice_order', path: `${qPath}.criteria`, detail: 'Choice requires 2..8 options' })
        continue
      }
      const opts = Object.entries(criteria)
      if (opts.length < 2 || opts.length > 8) {
        issues.push({ code: 'choice_order', path: `${qPath}.criteria`, detail: 'Choice requires 2..8 options' })
        continue
      }
      const seenWhats = new Set<string>()
      for (const [optKey, optVal] of opts) {
        if (!/^[a-z][a-z_]{0,63}$/.test(optKey) || optKey === 'first' || optKey === 'second' || optKey === 'last') {
          issues.push({
            code: 'choice_order',
            path: `${qPath}.criteria.${optKey}`,
            detail: `Invalid option ${optKey}`,
          })
        }
        if (typeof optVal !== 'object' || optVal === null || Array.isArray(optVal)) {
          issues.push({
            code: 'criteria',
            path: `${qPath}.criteria.${optKey}`,
            detail: 'Choice criterion needs {what, not_for}',
          })
          continue
        }
        const desc = optVal as Record<string, unknown>
        const what = typeof desc['what'] === 'string' ? desc['what'].trim() : ''
        const notFor = typeof desc['not_for'] === 'string' ? desc['not_for'].trim() : ''
        if (what.length === 0 || notFor.length === 0) {
          issues.push({
            code: 'criteria',
            path: `${qPath}.criteria.${optKey}`,
            detail: 'Missing what/not_for',
          })
        }
        checkQuestionText(what, `${qPath}.criteria.${optKey}.what`, false, issues)
        checkQuestionText(notFor, `${qPath}.criteria.${optKey}.not_for`, false, issues)
        seenWhats.add(what.toLowerCase())
        if (Array.isArray(desc['examples'])) {
          for (let i = 0; i < desc['examples'].length; i++) {
            const ex = desc['examples'][i]
            if (typeof ex === 'string') {
              checkQuestionText(ex, `${qPath}.criteria.${optKey}.examples[${i}]`, false, issues)
            }
          }
        }
      }
      if (seenWhats.size !== opts.length) {
        issues.push({ code: 'criteria', path: `${qPath}.criteria`, detail: 'Duplicate choice descriptions' })
      }
    } else if (kind === 'score') {
      if (!Array.isArray(criteria) || criteria.length !== 5) {
        issues.push({ code: 'score_levels', path: `${qPath}.criteria`, detail: 'Score requires 5 levels' })
        continue
      }
      const seenLevels = new Set<string>()
      for (let i = 0; i < criteria.length; i++) {
        const item = criteria[i]
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}]`, detail: 'Need {what, examples}' })
          continue
        }
        const rec = item as Record<string, unknown>
        const what = typeof rec['what'] === 'string' ? rec['what'].trim() : ''
        if (what.length === 0) {
          issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}].what`, detail: 'Missing level what' })
        }
        checkQuestionText(what, `${qPath}.criteria[${i}].what`, false, issues)
        seenLevels.add(what.toLowerCase())
        if (!Array.isArray(rec['examples']) || rec['examples'].length === 0) {
          issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}].examples`, detail: 'Need examples' })
        } else {
          for (let j = 0; j < rec['examples'].length; j++) {
            const ex = rec['examples'][j]
            if (typeof ex === 'string') {
              checkQuestionText(ex, `${qPath}.criteria[${i}].examples[${j}]`, false, issues)
            }
          }
        }
      }
      if (seenLevels.size !== 5) {
        issues.push({ code: 'criteria', path: `${qPath}.criteria`, detail: 'Duplicate score level descriptions' })
      }
    } else {
      issues.push({ code: 'kind', path: `${qPath}.type`, detail: `Unsupported question type ${String(kind)}` })
    }
  }

  for (const choiceName of choiceNames) {
    const companion = V59_CHOICE_COMPANION_NOULS[choiceName]
    if (companion === undefined || !noulNames.has(companion)) {
      issues.push({
        code: 'missing_companion_noul',
        path: `$.questions.${choiceName}`,
        detail: `Choice ${choiceName} lacks companion presence/identifiability Noul in same request`,
      })
    }
  }

  return issues
}

export interface PreparedV59XenonJevRequest {
  readonly request: V59XenonJevRequest
  readonly requestHash: string
  readonly canonicalHash: string
  readonly policyHash: string
  readonly wireBody: string
  readonly wireOrderHash: string
  readonly questionCount: number
  readonly assetKey: string
  readonly pngHash: string
}

const finalizeV59Request = (
  rawRequest: unknown,
  assetKey: string,
  pngHash: string,
): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      V59XenonJevRequestSchema,
      strictParseOptions,
    )(rawRequest).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v59 Xenon Jev request violates schema', cause })),
    )

    const issues = lintV59XenonJevRequest(decoded)
    if (issues.length > 0) {
      return yield* Result.fail(
        new JevContractError({
          message: `v59 Xenon Jev request failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }

    // Validate exact compatibility with `JevClient.evaluate` / `prepareJevRequest`.
    const prepared = yield* prepareJevRequest(decoded)
    const canonical = yield* canonicalJsonWithHashV1Result(decoded).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v59 Xenon Jev request', cause })),
    )
    if (prepared.requestHash !== canonical.hash) {
      return yield* Result.fail(
        new JevContractError({ message: 'v59 canonicalHash diverges from prepareJevRequest requestHash' }),
      )
    }

    // Preserve Choice option insertion order in wireBody so forward vs reversed probes never collide.
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v59 wire payload', cause })),
    )

    return {
      request: decoded,
      requestHash: prepared.requestHash,
      canonicalHash: canonical.hash,
      policyHash: v59XenonJevPolicyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

/**
 * Builds the single-stage Wave 4A `v59` Xenon -> `jev-1.16.0` System One request:
 * - 12 questions (`7 noul`, `2 choice`, `3 score`, `0 box`)
 * - Pure categorical `XenonJevCandidateState` (zero raw numbers/hashes/macro noise)
 * - Verified `bayn_chart_image_<sha256>` PNG asset compatible with `JevClient.evaluate`
 */
export const buildV59XenonJevRequest = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly reverseChoiceOptions?: boolean
}): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildXenonCandidateState(input.features, assetKey)
    const questions = buildV59Questions(input.features.side, input.reverseChoiceOptions === true)
    const rawRequest = {
      model: V59_XENON_JEV_MODEL,
      state,
      questions,
      assets: {
        [assetKey]: {
          type: 'image' as const,
          format: 'png' as const,
          data_base64: input.pngBase64,
        },
      },
    }
    return yield* finalizeV59Request(rawRequest, assetKey, pngHash)
  })

/**
 * Reverses option insertion order on every Choice question for order-invariance testing.
 * Preserves `canonicalHash` & `requestHash`; changes `wireOrderHash`.
 */
export const reverseV59ChoiceOptions = (
  request: V59XenonJevRequest,
): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const questions: Record<string, V59XenonQuestion> = {}
    for (const [name, question] of Object.entries(request.questions)) {
      if (question.type === 'choice') {
        questions[name] = {
          type: 'choice',
          instructions: question.instructions,
          criteria: reverseRecord(question.criteria),
        }
      } else {
        questions[name] = question
      }
    }
    const assetKey = request.state.chart
    const pngHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
    const nextRequest = {
      model: request.model,
      state: request.state,
      questions,
      assets: request.assets,
    }
    return yield* finalizeV59Request(nextRequest, assetKey, pngHash)
  })

export interface V59ChoiceQuestionInvarianceReport {
  readonly questionName: string
  readonly forwardChoice: string
  readonly reversedChoice: string
  readonly choiceAgreed: boolean
  readonly perOptionAbsDrift: Readonly<Record<string, number>>
  readonly meanAbsDrift: number
  readonly maxAbsDrift: number
  readonly maxAllowedDrift: number
  readonly passed: boolean
}

export interface V59ChoiceOrderInvarianceReport {
  readonly questionCount: number
  readonly perQuestion: readonly V59ChoiceQuestionInvarianceReport[]
  readonly maxAbsDrift: number
  readonly maxAllowedDrift: number
  readonly passedCount: number
  readonly allPassed: boolean
}

export const evaluateV59ChoiceOrderInvariance = (
  request: V59XenonJevRequest,
  forwardResponse: V59XenonJevResponse,
  reversedResponse: V59XenonJevResponse,
  maxAllowedDrift: number = v59XenonJevPolicy.choiceOrderDriftMaxAllowed,
): Result.Result<V59ChoiceOrderInvarianceReport, JevContractError> => {
  const choiceNames = Object.entries(request.questions)
    .filter(([, q]) => q.type === 'choice')
    .map(([name]) => name)
  if (choiceNames.length === 0) {
    return Result.fail(new JevContractError({ message: 'No choice questions in v59 request' }))
  }
  const perQuestion: V59ChoiceQuestionInvarianceReport[] = []
  let overallMax = 0
  let passedCount = 0
  for (const name of choiceNames) {
    const fwd = forwardResponse.answers[name]
    const rev = reversedResponse.answers[name]
    if (fwd === undefined || rev === undefined || fwd.type !== 'choice' || rev.type !== 'choice') {
      return Result.fail(
        new JevContractError({ message: `Choice answer ${name} missing from forward or reversed response` }),
      )
    }
    const opts = Object.keys(fwd.probabilities).sort()
    const revOpts = Object.keys(rev.probabilities).sort()
    if (opts.length === 0 || opts.length !== revOpts.length || opts.some((opt, idx) => opt !== revOpts[idx])) {
      return Result.fail(
        new JevContractError({ message: `Choice option keys mismatch for ${name} order-invariance check` }),
      )
    }
    const perOptionAbsDrift: Record<string, number> = {}
    let sumDrift = 0
    let maxAbsDrift = 0
    for (const opt of opts) {
      const pFwd = fwd.probabilities[opt] ?? 0
      const pRev = rev.probabilities[opt] ?? 0
      const drift = Math.round(Math.abs(pFwd - pRev) * 1_000_000) / 1_000_000
      perOptionAbsDrift[opt] = drift
      sumDrift += drift
      if (drift > maxAbsDrift) maxAbsDrift = drift
    }
    const meanAbsDrift = sumDrift / opts.length
    const passed = maxAbsDrift <= maxAllowedDrift + 1e-12
    if (passed) passedCount += 1
    if (maxAbsDrift > overallMax) overallMax = maxAbsDrift
    perQuestion.push({
      questionName: name,
      forwardChoice: fwd.choice,
      reversedChoice: rev.choice,
      choiceAgreed: fwd.choice === rev.choice,
      perOptionAbsDrift,
      meanAbsDrift,
      maxAbsDrift,
      maxAllowedDrift,
      passed,
    })
  }
  return Result.succeed({
    questionCount: perQuestion.length,
    perQuestion,
    maxAbsDrift: Math.round(overallMax * 1_000_000) / 1_000_000,
    maxAllowedDrift,
    passedCount,
    allPassed: passedCount === perQuestion.length,
  })
}

/**
 * Request-aware fail-closed response decoder matching `decodeV55JevResponse` and
 * `decode_v59_jev_response` invariants.
 */
export const decodeV59JevResponse = (
  request: V59XenonJevRequest,
  input: unknown,
): Result.Result<V59XenonJevResponse, JevContractError> =>
  Schema.decodeUnknownResult(
    V59XenonJevResponseSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'v59 Jev response violates schema contract', cause })),
    Result.flatMap((response) => {
      if (response.model !== request.model || response.model !== V59_XENON_JEV_MODEL) {
        return Result.fail(new JevContractError({ message: 'v59 Jev response model differs from the request' }))
      }
      if (!sameKeySet(request.questions, response.answers)) {
        return Result.fail(new JevContractError({ message: 'v59 Jev answer keys differ from the request' }))
      }
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = response.answers[name]
        if (answer === undefined || answer.type !== question.type) {
          return Result.fail(
            new JevContractError({ message: 'v59 Jev answer type differs from the request', question: name }),
          )
        }
        if (question.type === 'noul' || answer.type === 'noul') continue
        if (answer.type === 'choice') {
          if (question.type !== 'choice' || !sameKeySet(question.criteria, answer.probabilities)) {
            return Result.fail(
              new JevContractError({ message: 'v59 Jev choice option keys differ from the request', question: name }),
            )
          }
          if (!v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
            return Result.fail(
              new JevContractError({
                message: 'v59 Jev choice probabilities exceed unit-mass reporting allowance',
                question: name,
              }),
            )
          }
          if (!v55ChoiceMatchesArgmax(answer.choice, answer.probabilities)) {
            return Result.fail(
              new JevContractError({
                message: 'v59 Jev selected choice is not a maximum probability option',
                question: name,
              }),
            )
          }
          continue
        }
        if (question.type !== 'score' || !hasExactScoreProbabilityKeys(answer.probabilities)) {
          return Result.fail(
            new JevContractError({ message: 'v59 Jev score probability keys differ from 0..4', question: name }),
          )
        }
        if (answer.score > question.criteria.length - 1) {
          return Result.fail(
            new JevContractError({ message: 'v59 Jev score exceeds configured maximum level', question: name }),
          )
        }
        if (!v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
          return Result.fail(
            new JevContractError({
              message: 'v59 Jev score probabilities exceed unit-mass reporting allowance',
              question: name,
            }),
          )
        }
        if (!v55ScoreMatchesProbabilities(answer.score, answer.probabilities)) {
          return Result.fail(
            new JevContractError({
              message: 'v59 Jev score contradicts its probability distribution',
              question: name,
            }),
          )
        }
        if (answer.legend !== undefined && !sameKeySet(answer.probabilities, answer.legend)) {
          return Result.fail(
            new JevContractError({ message: 'v59 Jev score legend keys differ from 0..4', question: name }),
          )
        }
      }
      return Result.succeed(response)
    }),
  )

const roundUnitToMicros = (value: number): bigint => {
  const clamped = Math.max(0, Math.min(1, value))
  return BigInt(Math.round(clamped * Number(SCALE)))
}

const divRoundSigned = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator >= 0n) return (numerator + denominator / 2n) / denominator
  return -((-numerator + denominator / 2n) / denominator)
}

export const bandForV59NoulMicros = (valueMicros: bigint): V59NoulBand =>
  valueMicros <= v59XenonJevPolicy.noulNoAtMostMicros
    ? 'NO'
    : valueMicros >= v59XenonJevPolicy.noulYesAtLeastMicros
      ? 'YES'
      : 'UNCERTAIN'

/**
 * Pure confidence-shrunk Score normalization in exact BigInt micros (`0n..1_000_000n`):
 *   s_tilde = 0.5 + c * (s / 4 - 0.5)
 */
export const shrinkV59ScoreToMicros = (
  score: number,
  confidence: number,
  maxLevel: number = MAX_SCORE_LEVEL,
): bigint => {
  const normMicros = roundUnitToMicros(score / maxLevel)
  const confMicros = roundUnitToMicros(confidence)
  const shrunk = HALF_SCALE + divRoundSigned(confMicros * (normMicros - HALF_SCALE), SCALE)
  return shrunk < 0n ? 0n : shrunk > SCALE ? SCALE : shrunk
}

/**
 * Companion-Noul-gated tape regime quality score in exact BigInt micros (`0n..1_000_000n`):
 *   r_raw   = min(1, P(orderly_directional) + P(tight_compression) + 0.35 * P(erratic_whipsaw))
 *   r_tilde = 0.5 + r_id * (r_raw - 0.5)
 */
export const computeV59RegimeQualityMicros = (
  identifiableMicros: bigint,
  probabilities: Readonly<Record<string, number>>,
): bigint => {
  const pOrderly = roundUnitToMicros(probabilities['orderly_directional'] ?? 0)
  const pCompression = roundUnitToMicros(probabilities['tight_compression'] ?? 0)
  const pWhipsaw = roundUnitToMicros(probabilities['erratic_whipsaw'] ?? 0)
  const rawUncapped =
    pOrderly + pCompression + divRoundSigned(pWhipsaw * v59XenonJevPolicy.erraticWhipsawRegimeWeightMicros, SCALE)
  const rRaw = rawUncapped > SCALE ? SCALE : rawUncapped
  const shrunk = HALF_SCALE + divRoundSigned(identifiableMicros * (rRaw - HALF_SCALE), SCALE)
  return shrunk < 0n ? 0n : shrunk > SCALE ? SCALE : shrunk
}

/**
 * Companion-Noul-gated VWAP posture quality score in exact BigInt micros (`0n..1_000_000n`):
 *   v_raw   = min(1, P(aligned_favorable) + 0.50 * P(pinned_neutral))
 *   v_tilde = 0.5 + v_id * (v_raw - 0.5)
 */
export const computeV59VwapQualityMicros = (
  identifiableMicros: bigint,
  probabilities: Readonly<Record<string, number>>,
): bigint => {
  const pFavorable = roundUnitToMicros(probabilities['aligned_favorable'] ?? 0)
  const pNeutral = roundUnitToMicros(probabilities['pinned_neutral'] ?? 0)
  const rawUncapped = pFavorable + divRoundSigned(pNeutral * v59XenonJevPolicy.pinnedNeutralVwapWeightMicros, SCALE)
  const vRaw = rawUncapped > SCALE ? SCALE : rawUncapped
  const shrunk = HALF_SCALE + divRoundSigned(identifiableMicros * (vRaw - HALF_SCALE), SCALE)
  return shrunk < 0n ? 0n : shrunk > SCALE ? SCALE : shrunk
}

export interface V59XenonFilterDecision {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly admitted: boolean
  readonly rejectionReason: V59RejectionReason | null
  readonly tier: V59ConvictionTier | null
  readonly catalystBand: V59NoulBand | null
  readonly excursionBand: V59NoulBand | null
  readonly redFlagBand: V59NoulBand | null
  readonly maxRedFlagMicros: bigint
  readonly maxScoreLowerTailMicros: bigint
  readonly compositeQualityMicros: bigint
}

const REQUIRED_REGIME_OPTIONS = Object.freeze({
  orderly_directional: true,
  tight_compression: true,
  erratic_whipsaw: true,
  climactic_exhaustion: true,
})

const REQUIRED_VWAP_OPTIONS = Object.freeze({
  aligned_favorable: true,
  aligned_adverse: true,
  pinned_neutral: true,
  slicing_whipsaw: true,
})

/**
 * Fail-closed exact BigInt (`SCALE = 1_000_000n`) truth-table evaluator for `bayn.jev.protocol.v59`:
 * - Gate 0: API / schema / model / unit-mass / argmax / score-expectation errors -> `FAIL_CLOSED_API_ERROR`
 * - Gate 1: Red-flag `max` veto (`>= 700_000n`) -> `RED_FLAG_VETO`
 * - Gate 2: Companion-gated chart/regime guard (`UNREADABLE_CHART`, `REGIME_EXHAUSTION`)
 * - Gate 3: Bimodal Score lower-tail guard (`max(P('0')+P('1')) >= 350_000n`) -> `BIMODAL_SCORE_RISK`
 * - Gate 4: Exhaustive 27-cell 3-band truth table (`NO <= 300_000n`, `UNCERTAIN`, `YES >= 700_000n`)
 */
export const evaluateV59XenonJevFilter = (input: {
  readonly request: V59XenonJevRequest
  readonly rawResponse: unknown
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}): V59XenonFilterDecision => {
  const failClosed = (): V59XenonFilterDecision => ({
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: false,
    rejectionReason: 'FAIL_CLOSED_API_ERROR',
    tier: null,
    catalystBand: null,
    excursionBand: null,
    redFlagBand: null,
    maxRedFlagMicros: SCALE,
    maxScoreLowerTailMicros: SCALE,
    compositeQualityMicros: 0n,
  })

  const decoded = decodeV59JevResponse(input.request, input.rawResponse)
  if (Result.isFailure(decoded)) {
    return failClosed()
  }

  const { answers } = decoded.success
  const catalyst = answers[V59_XENON_QUESTION_NAMES.catalystConfirmed]
  const excursion = answers[V59_XENON_QUESTION_NAMES.favorableExcursion]
  const exhaustionChase = answers[V59_XENON_QUESTION_NAMES.exhaustionChase]
  const adverseReversal = answers[V59_XENON_QUESTION_NAMES.adverseReversal]
  const brokenTape = answers[V59_XENON_QUESTION_NAMES.brokenTape]
  const chartId = answers[V59_XENON_QUESTION_NAMES.chartIdentifiable]
  const vwapId = answers[V59_XENON_QUESTION_NAMES.vwapIdentifiable]
  const regime = answers[V59_XENON_QUESTION_NAMES.tapeRegime]
  const vwap = answers[V59_XENON_QUESTION_NAMES.vwapPosture]
  const conviction = answers[V59_XENON_QUESTION_NAMES.directionalConviction]
  const corridor = answers[V59_XENON_QUESTION_NAMES.corridorClarity]
  const tape = answers[V59_XENON_QUESTION_NAMES.tapeQuality]

  if (
    catalyst?.type !== 'noul' ||
    excursion?.type !== 'noul' ||
    exhaustionChase?.type !== 'noul' ||
    adverseReversal?.type !== 'noul' ||
    brokenTape?.type !== 'noul' ||
    chartId?.type !== 'noul' ||
    vwapId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    vwap?.type !== 'choice' ||
    conviction?.type !== 'score' ||
    corridor?.type !== 'score' ||
    tape?.type !== 'score' ||
    !sameKeySet(REQUIRED_REGIME_OPTIONS, regime.probabilities) ||
    !sameKeySet(REQUIRED_VWAP_OPTIONS, vwap.probabilities)
  ) {
    return failClosed()
  }

  const catMicros = roundUnitToMicros(catalyst.noul)
  const excMicros = roundUnitToMicros(excursion.noul)
  const rf1 = roundUnitToMicros(exhaustionChase.noul)
  const rf2 = roundUnitToMicros(adverseReversal.noul)
  const rf3 = roundUnitToMicros(brokenTape.noul)
  // Red flags combine with exact max — NEVER average away a severe flag.
  const maxRedFlagMicros = rf1 >= rf2 ? (rf1 >= rf3 ? rf1 : rf3) : rf2 >= rf3 ? rf2 : rf3

  const chartIdMicros = roundUnitToMicros(chartId.noul)
  const vwapIdMicros = roundUnitToMicros(vwapId.noul)
  const exhaustRegimeMicros = roundUnitToMicros(regime.probabilities['climactic_exhaustion'] ?? 0)

  const convTail =
    roundUnitToMicros(conviction.probabilities['0'] ?? 0) + roundUnitToMicros(conviction.probabilities['1'] ?? 0)
  const corrTail =
    roundUnitToMicros(corridor.probabilities['0'] ?? 0) + roundUnitToMicros(corridor.probabilities['1'] ?? 0)
  const tapeTail = roundUnitToMicros(tape.probabilities['0'] ?? 0) + roundUnitToMicros(tape.probabilities['1'] ?? 0)
  const maxScoreLowerTailMicros =
    convTail >= corrTail ? (convTail >= tapeTail ? convTail : tapeTail) : corrTail >= tapeTail ? corrTail : tapeTail

  const convMicros = shrinkV59ScoreToMicros(conviction.score, conviction.confidence)
  const corrMicros = shrinkV59ScoreToMicros(corridor.score, corridor.confidence)
  const tapeMicros = shrinkV59ScoreToMicros(tape.score, tape.confidence)
  const regimeQualityMicros = computeV59RegimeQualityMicros(chartIdMicros, regime.probabilities)
  const vwapQualityMicros = computeV59VwapQualityMicros(vwapIdMicros, vwap.probabilities)

  const w = v59XenonJevPolicy.weights
  const compositeQualityMicros =
    (w.catalystConfirmed * catMicros +
      w.favorableExcursion * excMicros +
      w.directionalConviction * convMicros +
      w.corridorClarity * corrMicros +
      w.tapeQuality * tapeMicros +
      w.regimeQuality * regimeQualityMicros +
      w.vwapQuality * vwapQualityMicros) /
    100n

  const catalystBand = bandForV59NoulMicros(catMicros)
  const excursionBand = bandForV59NoulMicros(excMicros)
  const redFlagBand = bandForV59NoulMicros(maxRedFlagMicros)

  const reject = (rejectionReason: V59RejectionReason): V59XenonFilterDecision => ({
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: false,
    rejectionReason,
    tier: null,
    catalystBand,
    excursionBand,
    redFlagBand,
    maxRedFlagMicros,
    maxScoreLowerTailMicros,
    compositeQualityMicros,
  })

  // Gate 1: max red-flag veto (>= 700_000n)
  if (maxRedFlagMicros >= v59XenonJevPolicy.redFlagVetoAtLeastMicros) {
    return reject('RED_FLAG_VETO')
  }
  // Gate 2: companion-gated chart readability & exhaustion regime
  if (chartIdMicros <= v59XenonJevPolicy.chartUnreadableAtMostMicros) {
    return reject('UNREADABLE_CHART')
  }
  if (
    chartIdMicros >= v59XenonJevPolicy.regimeIdentifiableAtLeastMicros &&
    exhaustRegimeMicros >= v59XenonJevPolicy.regimeExhaustionRejectAtLeastMicros
  ) {
    return reject('REGIME_EXHAUSTION')
  }
  // Gate 3: bimodal Score lower-tail guard (P('0') + P('1') >= 350_000n)
  if (maxScoreLowerTailMicros >= v59XenonJevPolicy.bimodalLowerTailP0P1RejectAtLeastMicros) {
    return reject('BIMODAL_SCORE_RISK')
  }
  // Gate 4: exhaustive 27-cell truth table over (catalystBand, excursionBand, redFlagBand)
  if (catalystBand === 'NO' || excursionBand === 'NO') {
    return reject('THESIS_UNSUPPORTED')
  }
  if (catalystBand === 'UNCERTAIN' && excursionBand === 'UNCERTAIN') {
    return reject('BOTH_CORE_UNCERTAIN')
  }

  let tier: V59ConvictionTier
  if (catalystBand === 'YES' && excursionBand === 'YES' && redFlagBand === 'NO') {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeHighConvictionAtLeastMicros) {
      return reject('COMPOSITE_BELOW_FLOOR')
    }
    tier = 'HIGH_CONVICTION'
  } else if (catalystBand === 'YES' && excursionBand === 'YES' && redFlagBand === 'UNCERTAIN') {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeCautiousStandardAtLeastMicros) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    tier = 'CAUTIOUS_STANDARD'
  } else if (
    (catalystBand === 'YES' && excursionBand === 'UNCERTAIN' && redFlagBand === 'NO') ||
    (catalystBand === 'UNCERTAIN' && excursionBand === 'YES' && redFlagBand === 'NO')
  ) {
    if (compositeQualityMicros < v59XenonJevPolicy.compositeStandardAtLeastMicros) {
      return reject('MIDDLE_BAND_UNCERTAIN')
    }
    tier = 'STANDARD_CONVICTION'
  } else {
    return reject('MIDDLE_BAND_UNCERTAIN')
  }

  return {
    symbol: input.symbol,
    tag: input.tag,
    side: input.side,
    admitted: true,
    rejectionReason: null,
    tier,
    catalystBand,
    excursionBand,
    redFlagBand,
    maxRedFlagMicros,
    maxScoreLowerTailMicros,
    compositeQualityMicros,
  }
}

export interface V59BasketFilterResult {
  readonly admittedOrders: readonly XenonPlannedEnterOrder[]
  readonly droppedReasons: Readonly<Record<string, string>>
  readonly orphanHedgeDropped: boolean
  readonly unhedgedEmitted: boolean
}

type BasketLegDecision = Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'>

const compareF3LegPriority = (
  left: XenonPlannedEnterOrder,
  right: XenonPlannedEnterOrder,
  decisionsBySymbol: Readonly<Record<string, BasketLegDecision>>,
): number => {
  const leftQ = decisionsBySymbol[left.symbol]?.compositeQualityMicros ?? 0n
  const rightQ = decisionsBySymbol[right.symbol]?.compositeQualityMicros ?? 0n
  if (leftQ !== rightQ) return leftQ > rightQ ? -1 : 1
  return left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0
}

/**
 * Applies the deterministic basket-hedge policy after per-candidate Jev decisions.
 * Defaults to `STRICT_HEDGE_PRESERVING` (guaranteed 0% unhedged baskets and 0 orphan hedges).
 */
export const applyV59BasketHedgePolicy = (input: {
  readonly orders: readonly XenonPlannedOrder[]
  readonly decisionsBySymbol: Readonly<Record<string, BasketLegDecision>>
  readonly mode?: V59BasketHedgeMode
  readonly equityUsd?: number
  readonly minOrderNotionalUsd?: number
}): V59BasketFilterResult => {
  const mode: V59BasketHedgeMode = input.mode ?? 'STRICT_HEDGE_PRESERVING'
  const equityUsd = input.equityUsd ?? 0
  const minOrderNotionalUsd = input.minOrderNotionalUsd ?? defaultXenonIntradayCorePolicy.minOrderNotionalUsd
  const enters = input.orders.filter((order): order is XenonPlannedEnterOrder => order.action === 'ENTER')
  if (enters.length === 0) {
    return {
      admittedOrders: [],
      droppedReasons: {},
      orphanHedgeDropped: false,
      unhedgedEmitted: false,
    }
  }

  const isF1 = enters.some((order) => order.tag.startsWith('F1_'))
  const isF3W1a = enters.some((order) => order.tag.startsWith('F3_W1A_'))

  const droppedReasons: Record<string, string> = {}
  const rawAdmitted: XenonPlannedEnterOrder[] = []
  for (const order of enters) {
    const decision = input.decisionsBySymbol[order.symbol]
    if (decision === undefined) {
      droppedReasons[order.symbol] = 'FAIL_CLOSED_MISSING_DECISION'
    } else if (!decision.admitted) {
      droppedReasons[order.symbol] = decision.rejectionReason ?? 'JEV_REJECTED'
    } else {
      rawAdmitted.push(order)
    }
  }

  if (mode === 'INDEPENDENT_PER_LEG') {
    const plannedL = enters.filter((o) => o.side === 'LONG').length
    const plannedS = enters.filter((o) => o.side === 'SHORT').length
    const admL = rawAdmitted.filter((o) => o.side === 'LONG').length
    const admS = rawAdmitted.filter((o) => o.side === 'SHORT').length
    const unhedgedEmitted = plannedL > 0 && plannedS > 0 && rawAdmitted.length > 0 && (admL === 0 || admS === 0)
    return {
      admittedOrders: rawAdmitted,
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted,
    }
  }

  if (isF1) {
    const plannedDir = enters.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
    const admHedge = rawAdmitted.filter((o) => o.tag === 'F1_MEGA_HEDGE')
    const admDir = rawAdmitted.filter((o) => o.tag !== 'F1_MEGA_HEDGE')

    if (admDir.length === 0) {
      for (const ho of admHedge) {
        droppedReasons[ho.symbol] = 'VETO_ORPHAN_HEDGE'
      }
      return {
        admittedOrders: [],
        droppedReasons,
        orphanHedgeDropped: admHedge.length > 0,
        unhedgedEmitted: false,
      }
    }

    const capUnhedgedF1DirectionalOrders = (): V59BasketFilterResult => {
      // NET_CAPPED_HEDGE_PRESERVING: allow directional legs capped at 0.50 * equityUsd.
      const capUsd = v59XenonJevPolicy.netCappedUnhedgedF1MaxEquityFraction * equityUsd
      const dirSum = admDir.reduce((sum, o) => sum + o.notionalUsd, 0)
      if (dirSum > capUsd && dirSum > 0) {
        const scale = capUsd / dirSum
        const scaled: XenonPlannedEnterOrder[] = []
        for (const dirOrder of admDir) {
          const scaledNotional = roundHalfToEven(dirOrder.notionalUsd * scale, 2)
          if (scaledNotional >= minOrderNotionalUsd) {
            scaled.push({ ...dirOrder, notionalUsd: scaledNotional })
          } else {
            droppedReasons[dirOrder.symbol] = 'DIR_SCALED_BELOW_MIN_NOTIONAL'
          }
        }
        return {
          admittedOrders: scaled,
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: scaled.length > 0,
        }
      }
      return {
        admittedOrders: admDir,
        droppedReasons,
        orphanHedgeDropped: false,
        unhedgedEmitted: true,
      }
    }

    if (admHedge.length === 0) {
      if (mode === 'STRICT_HEDGE_PRESERVING') {
        for (const dirOrder of admDir) {
          droppedReasons[dirOrder.symbol] = 'VETO_MISSING_HEDGE'
        }
        return {
          admittedOrders: [],
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: false,
        }
      }
      return capUnhedgedF1DirectionalOrders()
    }

    const out: XenonPlannedEnterOrder[] = []
    if (admHedge.length > 0) {
      const origDirNotional = plannedDir.reduce((sum, o) => sum + o.notionalUsd, 0)
      const admDirNotional = admDir.reduce((sum, o) => sum + o.notionalUsd, 0)
      const ratio = origDirNotional > 0 ? Math.min(1, admDirNotional / origDirNotional) : 0
      for (const ho of admHedge) {
        const newNotional = roundHalfToEven(ho.notionalUsd * ratio, 2)
        if (newNotional >= minOrderNotionalUsd) {
          out.push({ ...ho, notionalUsd: newNotional })
        } else {
          droppedReasons[ho.symbol] = 'HEDGE_SCALED_BELOW_MIN_NOTIONAL'
        }
      }
    }
    if (out.length === 0) {
      if (mode === 'STRICT_HEDGE_PRESERVING') {
        for (const dirOrder of admDir) {
          droppedReasons[dirOrder.symbol] = 'VETO_MISSING_HEDGE'
        }
        return {
          admittedOrders: [],
          droppedReasons,
          orphanHedgeDropped: false,
          unhedgedEmitted: false,
        }
      }
      return capUnhedgedF1DirectionalOrders()
    }
    out.push(...admDir)
    const plannedL = enters.filter((o) => o.side === 'LONG').length
    const plannedS = enters.filter((o) => o.side === 'SHORT').length
    const admL = out.filter((o) => o.side === 'LONG').length
    const admS = out.filter((o) => o.side === 'SHORT').length
    const unhedgedEmitted = plannedL > 0 && plannedS > 0 && out.length > 0 && (admL === 0 || admS === 0)
    return {
      admittedOrders: out,
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted,
    }
  }

  if (isF3W1a) {
    const admLongs = rawAdmitted
      .filter((o) => o.side === 'LONG')
      .toSorted((a, b) => compareF3LegPriority(a, b, input.decisionsBySymbol))
    const admShorts = rawAdmitted
      .filter((o) => o.side === 'SHORT')
      .toSorted((a, b) => compareF3LegPriority(a, b, input.decisionsBySymbol))
    const k = Math.min(admLongs.length, admShorts.length)
    if (k === 0) {
      for (const order of rawAdmitted) {
        droppedReasons[order.symbol] = 'VETO_UNPAIRED_F3_BASKET'
      }
      return {
        admittedOrders: [],
        droppedReasons,
        orphanHedgeDropped: false,
        unhedgedEmitted: false,
      }
    }
    for (const extraLong of admLongs.slice(k)) {
      droppedReasons[extraLong.symbol] = 'VETO_UNPAIRED_F3_EXCESS_LONG'
    }
    for (const extraShort of admShorts.slice(k)) {
      droppedReasons[extraShort.symbol] = 'VETO_UNPAIRED_F3_EXCESS_SHORT'
    }
    return {
      admittedOrders: [...admLongs.slice(0, k), ...admShorts.slice(0, k)],
      droppedReasons,
      orphanHedgeDropped: false,
      unhedgedEmitted: false,
    }
  }

  // F3_W1B and P2_MID are inherently single-sided directional sleeves.
  return {
    admittedOrders: rawAdmitted,
    droppedReasons,
    orphanHedgeDropped: false,
    unhedgedEmitted: false,
  }
}
