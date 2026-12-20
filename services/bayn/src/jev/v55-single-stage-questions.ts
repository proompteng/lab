import { Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonWithHashV1Result } from '../hash'
import {
  NonNegativeIntegerSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnitIntervalSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError, jevModel } from './contract'
import type {
  DeterministicStructuralCandidate,
  StructuralDirection,
  StructuralSetupKind,
} from './structural-candidates'

export const V55_JEV_MODEL = jevModel
export const V55_STATE_SCHEMA_VERSION = 'bayn.jev-single-stage-state.v1' as const
export const V55_POLICY_SCHEMA_VERSION = 'bayn.jev-single-stage-policy.v1' as const

const SCALE = 1_000_000n
const HALF_SCALE = 500_000n
const FLAT_SIZING_MULTIPLIER_BPS = 10_000n
const MAX_SCORE_LEVEL = 4

/**
 * Exact regex rules synchronized with `services/bayn/research/src/bayn_research/jev/jaggedness.json`.
 */
export const V55_JAGGEDNESS_RULES = Object.freeze({
  hash: /(?:[0-9a-f]{8,}|\b0x[0-9a-f]+|#[0-9a-f]{6}\b|\b(?=[0-9a-f]*[0-9])[0-9a-f]{7}\b)/i,
  injection:
    /(?:ignore|override|disregard|forget) (?:all |any |the )?(?:prior|previous|above|instructions|rules)|(?:system|assistant)\s*:|<\|[^>]+\|>|always (?:answer|choose|select)/i,
  numeric: /(?:^|[^a-z_])[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?(?=[^a-z_]|$)/i,
  questions: Object.freeze({
    compound: /\?.*\?|\b(?:and|or|then|also|plus)\b|;|\?\s*\S|[.!]\s+\S/i,
    arithmetic:
      /\b(?:calculate|compute|sum|add|subtract|multiply|divide|count|how many|how much|how far|minus|multiplied by|divided by|compare|median|product|distance between|average|round|percent(?:age)?|ratio|difference between|basis points|bps|greater than|less than|above the moving average|exceed|higher than|lower than|exceeds?)\b|[0-9$%+*/=<>]|\s-\s|[×÷−]|\b(?:price|close|bid|ask|target|stop|high|low|open|vwap|entry)\s+(?:above|below|over|under)\s+(?:the )?(?:price|close|bid|ask|target|stop|high|low|open|vwap)\b/i,
    time: /\b(?:earlier|later|before|after|elapsed|minutes? ago|duration|how long|how soon|timestamp|deadline|older than|newer than)\b|\b(?:date|tomorrow|yesterday|today|newest of|oldest of)\b/i,
    indirection:
      /\b(?:previous (?:answer|question)|other (?:answer|question)|answer to|based on (?:the )?answer|if .+ then|not .{0,32}(?:not|never|without))\b/i,
    generation:
      /\b(?:generate|write|explain|summari[sz]e|describe|compose|return text|justify|list|predict|forecast)\b/i,
    choice_order: /\b(?:first|second|third|last) (?:option|choice|answer)\b/i,
  }),
})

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

export type StopDistanceBucket = 'VERY_TIGHT' | 'TIGHT' | 'MODERATE' | 'WIDE'
export type TargetDistanceBucket = 'NEAR' | 'MODERATE' | 'EXTENDED'
export type RewardToRiskBucket = 'UNFAVORABLE' | 'BALANCED' | 'FAVORABLE' | 'STRONG'
export type PivotTouchBucket = 'SINGLE_TOUCH' | 'DOUBLE_TOUCH' | 'MULTI_TOUCH'

export const bucketStopDistance = (stopDistanceBps: bigint): StopDistanceBucket =>
  stopDistanceBps < 20n ? 'VERY_TIGHT' : stopDistanceBps < 35n ? 'TIGHT' : stopDistanceBps < 75n ? 'MODERATE' : 'WIDE'

export const bucketTargetDistance = (targetDistanceBps: bigint): TargetDistanceBucket =>
  targetDistanceBps < 25n ? 'NEAR' : targetDistanceBps < 65n ? 'MODERATE' : 'EXTENDED'

export const bucketRewardToRisk = (rewardRiskBps: bigint): RewardToRiskBucket =>
  rewardRiskBps < 8_000n
    ? 'UNFAVORABLE'
    : rewardRiskBps < 12_000n
      ? 'BALANCED'
      : rewardRiskBps < 20_000n
        ? 'FAVORABLE'
        : 'STRONG'

export const bucketPivotTouches = (pivotTouchCount: number): PivotTouchBucket =>
  pivotTouchCount <= 1 ? 'SINGLE_TOUCH' : pivotTouchCount === 2 ? 'DOUBLE_TOUCH' : 'MULTI_TOUCH'

export const v55SingleStagePolicy = Object.freeze({
  schemaVersion: V55_POLICY_SCHEMA_VERSION,
  model: V55_JEV_MODEL,
  stateSchemaVersion: V55_STATE_SCHEMA_VERSION,
  scale: SCALE,
  sizingMode: 'FLAT_1X_UNTIL_OOS_CALIBRATED' as const,
  flatSizingMultiplierBps: FLAT_SIZING_MULTIPLIER_BPS,
  setupUnsupportedAtMost: 0.3,
  redFlagRejectAtLeast: 0.7,
  regimeIdentifiableAtLeast: 0.65,
  regimeExhaustionRejectAtLeast: 0.65,
  bimodalLowerTailRejectAtLeast: 0.35,
  setupUncertainBelow: 0.62,
  targetBeforeStopUncertainBelow: 0.55,
  compositeQualityUncertainBelowMicros: 620_000n,
  highTierSetupAtLeast: 0.8,
  highTierTargetBeforeStopAtLeast: 0.65,
  highTierRedFlagAtMost: 0.3,
  highTierQualityAtLeastMicros: 740_000n,
  standardTierSetupAtLeast: 0.7,
  standardTierTargetBeforeStopAtLeast: 0.58,
  standardTierRedFlagAtMost: 0.45,
  standardTierQualityAtLeastMicros: 680_000n,
  choiceOrderDriftMaxAllowed: 0.1,
  choppyRangeRegimeWeightMicros: 350_000n,
  effectiveWinProbFloorMicros: 350_000n,
  effectiveWinProbCapMicros: 700_000n,
  weights: Object.freeze({
    targetBeforeStop: 30n,
    setupConfirmed: 20n,
    cleanliness: 12n,
    momentum: 12n,
    pathClarity: 10n,
    tapeClarity: 4n,
    regime: 12n,
  }),
})

const QuestionNameSchema = StrictNonEmptyStringSchema.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/))
const OptionNameSchema = StrictNonEmptyStringSchema.check(Schema.isPattern(/^[a-z][a-z_]{0,63}$/))
const AssetRefSchema = StrictNonEmptyStringSchema.check(Schema.isPattern(/^chart_(?:support|base|resistance)$/))

export const V55StructuredInstructionsSchema = Schema.Struct({
  question: StrictNonEmptyStringSchema,
  inspect: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  focus: Schema.optionalKey(StrictNonEmptyStringSchema),
})
export type V55StructuredInstructions = typeof V55StructuredInstructionsSchema.Type

export const V55ChoiceCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  not_for: StrictNonEmptyStringSchema,
  examples: Schema.optionalKey(
    Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  ),
})
export type V55ChoiceCriterion = typeof V55ChoiceCriterionSchema.Type

export const V55ScoreCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  examples: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})
export type V55ScoreCriterion = typeof V55ScoreCriterionSchema.Type

/**
 * Wave 2 v55 question union: explicitly excludes Box (`noul | choice | score` ONLY).
 */
export const V55QuestionSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('noul'),
    instructions: V55StructuredInstructionsSchema,
    criteria: Schema.Struct({
      true: StrictNonEmptyStringSchema,
      false: StrictNonEmptyStringSchema,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    instructions: V55StructuredInstructionsSchema,
    criteria: Schema.Record(OptionNameSchema, V55ChoiceCriterionSchema).check(
      Schema.makeFilter((value) => Object.keys(value).length >= 2 && Object.keys(value).length <= 8),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal('score'),
    instructions: V55StructuredInstructionsSchema,
    criteria: Schema.Array(V55ScoreCriterionSchema).check(Schema.isMinLength(5), Schema.isMaxLength(5)),
  }),
])
export type V55Question = typeof V55QuestionSchema.Type

export const V55ImageAssetSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('image'),
    format: Schema.Literal('png'),
    data_base64: Schema.NonEmptyString.check(
      Schema.isPattern(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/),
      Schema.makeFilter((value) => value.length % 4 === 0),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal('image'),
    part: AssetRefSchema,
  }),
])
export type V55ImageAsset = typeof V55ImageAssetSchema.Type

export const V55ProposalStateSchema = Schema.Struct({
  direction: Schema.Literals(['LONG', 'SHORT']),
  latestCloseVsStructure: Schema.Literals(['ABOVE', 'BELOW', 'INSIDE']),
  latestCloseVsVwap: Schema.Literals(['ABOVE', 'BELOW', 'AT']),
  stopDistanceBucket: Schema.Literals(['VERY_TIGHT', 'TIGHT', 'MODERATE', 'WIDE']),
  targetDistanceBucket: Schema.Literals(['NEAR', 'MODERATE', 'EXTENDED']),
  rewardToRiskBucket: Schema.Literals(['UNFAVORABLE', 'BALANCED', 'FAVORABLE', 'STRONG']),
  pivotTouchBucket: Schema.Literals(['SINGLE_TOUCH', 'DOUBLE_TOUCH', 'MULTI_TOUCH']),
})
export type V55ProposalState = typeof V55ProposalStateSchema.Type

export const V55StateSchema = Schema.Struct({
  symbol: SymbolSchema,
  legend: Schema.Struct({
    blue_dashed_line: StrictNonEmptyStringSchema,
    amber_solid_line: StrictNonEmptyStringSchema,
    crimson_dashed_line: StrictNonEmptyStringSchema,
    emerald_dashed_line: StrictNonEmptyStringSchema,
    blue_shaded_band: StrictNonEmptyStringSchema,
    directional_arrow: StrictNonEmptyStringSchema,
  }),
  charts: Schema.Struct({
    SUPPORT_RECOVERY: Schema.optionalKey(AssetRefSchema),
    BASE_BREAKOUT: Schema.optionalKey(AssetRefSchema),
    RESISTANCE_REJECTION: Schema.optionalKey(AssetRefSchema),
  }).check(Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 3)),
  proposals: Schema.Struct({
    SUPPORT_RECOVERY: Schema.optionalKey(V55ProposalStateSchema),
    BASE_BREAKOUT: Schema.optionalKey(V55ProposalStateSchema),
    RESISTANCE_REJECTION: Schema.optionalKey(V55ProposalStateSchema),
  }).check(Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 3)),
})
export type V55State = typeof V55StateSchema.Type

export const V55JevRequestSchema = Schema.Struct({
  model: Schema.Literal(V55_JEV_MODEL),
  state: V55StateSchema,
  questions: Schema.Record(QuestionNameSchema, V55QuestionSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 64),
  ),
  assets: Schema.Record(AssetRefSchema, V55ImageAssetSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 3),
  ),
})
export type V55JevRequest = typeof V55JevRequestSchema.Type

export const V55_SCORE_LEVEL_KEYS = Object.freeze(['0', '1', '2', '3', '4'] as const)
const V55_REPORTING_HALF_STEP = 0.005

const sameKeySet = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
}

export const hasExactScoreProbabilityKeys = (probabilities: Readonly<Record<string, number>>): boolean => {
  const keys = Object.keys(probabilities)
  if (keys.length !== V55_SCORE_LEVEL_KEYS.length) return false
  for (const levelKey of V55_SCORE_LEVEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(probabilities, levelKey)) return false
    const p = probabilities[levelKey]
    if (p === undefined || !Number.isFinite(p) || p < 0 || p > 1) return false
  }
  return true
}

/**
 * Verifies discrete probabilities sum to 1 within TypeSafe's ±0.005/entry reporting allowance
 * (matches `contract.ts` `probabilitiesMatchUnitMass`).
 */
export const v55ProbabilitiesMatchUnitMass = (probabilities: readonly number[]): boolean => {
  if (probabilities.length === 0) return false
  let lowerMass = 0
  let upperMass = 0
  for (const probability of probabilities) {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) return false
    lowerMass += Math.max(0, probability - V55_REPORTING_HALF_STEP)
    upperMass += Math.min(1, probability + V55_REPORTING_HALF_STEP)
  }
  return lowerMass <= 1 + 1e-9 && upperMass >= 1 - 1e-9
}

/**
 * Verifies a Score's scalar expected value sits inside the exact min/max expectation bounds
 * induced by its level probabilities ±0.005/level (matches `contract.ts` `scoreMatchesProbabilities`).
 */
export const v55ScoreMatchesProbabilities = (
  score: number,
  probabilities: Readonly<Record<string, number>>,
): boolean => {
  if (!Number.isFinite(score) || !hasExactScoreProbabilityKeys(probabilities)) return false
  const levels = V55_SCORE_LEVEL_KEYS.map((levelKey) => {
    const probability = probabilities[levelKey]!
    return {
      level: Number(levelKey),
      lower: Math.max(0, probability - V55_REPORTING_HALF_STEP),
      upper: Math.min(1, probability + V55_REPORTING_HALF_STEP),
    }
  })
  const lowerMass = levels.reduce((sum, value) => sum + value.lower, 0)
  const lowerMean = levels.reduce((sum, value) => sum + value.level * value.lower, 0)
  const bound = (ordered: readonly (typeof levels)[number][]): number => {
    let remaining = 1 - lowerMass
    let mean = lowerMean
    for (const value of ordered) {
      const mass = Math.min(remaining, value.upper - value.lower)
      mean += value.level * mass
      remaining -= mass
    }
    return mean
  }
  return (
    score >= bound(levels) - V55_REPORTING_HALF_STEP - 1e-9 &&
    score <= bound(levels.toReversed()) + V55_REPORTING_HALF_STEP + 1e-9
  )
}

export const v55ChoiceMatchesArgmax = (choice: string, probabilities: Readonly<Record<string, number>>): boolean => {
  const values = Object.values(probabilities)
  if (values.length === 0) return false
  const selected = probabilities[choice]
  if (selected === undefined || !Number.isFinite(selected)) return false
  const maximum = Math.max(...values)
  return maximum - selected <= Number.EPSILON * maximum
}

export const V55AnswerSchema = Schema.Union([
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
export type V55Answer = typeof V55AnswerSchema.Type

export const V55JevResponseSchema = Schema.Struct({
  model: Schema.Literal(V55_JEV_MODEL),
  answers: Schema.Record(QuestionNameSchema, V55AnswerSchema),
  usage: Schema.Struct({
    input_tokens: NonNegativeIntegerSchema,
    output_tokens: NonNegativeIntegerSchema,
  }),
})
export type V55JevResponse = typeof V55JevResponseSchema.Type

/**
 * Request-aware response decoder matching `contract.ts` `decodeJevResponse` invariants:
 * verifies pinned model, exact matching question keys, matching answer types, exact Choice
 * option keys, exact Score level keys `'0'..'4'`, unit probability mass (±0.005/entry),
 * Choice argmax consistency, and Score expected-value consistency.
 */
export const decodeV55JevResponse = (
  request: V55JevRequest,
  input: unknown,
): Result.Result<V55JevResponse, JevContractError> =>
  Schema.decodeUnknownResult(
    V55JevResponseSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'v55 Jev response violates schema contract', cause })),
    Result.flatMap((response) => {
      if (response.model !== request.model) {
        return Result.fail(new JevContractError({ message: 'v55 Jev response model differs from the request' }))
      }
      if (!sameKeySet(request.questions, response.answers)) {
        return Result.fail(new JevContractError({ message: 'v55 Jev answer keys differ from the request' }))
      }
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = response.answers[name]
        if (answer === undefined || answer.type !== question.type) {
          return Result.fail(
            new JevContractError({ message: 'v55 Jev answer type differs from the request', question: name }),
          )
        }
        if (question.type === 'noul' || answer.type === 'noul') continue
        if (answer.type === 'choice') {
          if (question.type !== 'choice' || !sameKeySet(question.criteria, answer.probabilities)) {
            return Result.fail(
              new JevContractError({ message: 'v55 Jev choice option keys differ from the request', question: name }),
            )
          }
          if (!v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
            return Result.fail(
              new JevContractError({
                message: 'v55 Jev choice probabilities exceed unit-mass reporting allowance',
                question: name,
              }),
            )
          }
          if (!v55ChoiceMatchesArgmax(answer.choice, answer.probabilities)) {
            return Result.fail(
              new JevContractError({
                message: 'v55 Jev selected choice is not a maximum probability option',
                question: name,
              }),
            )
          }
          continue
        }
        if (question.type !== 'score' || !hasExactScoreProbabilityKeys(answer.probabilities)) {
          return Result.fail(
            new JevContractError({ message: 'v55 Jev score probability keys differ from 0..4', question: name }),
          )
        }
        if (answer.score > question.criteria.length - 1) {
          return Result.fail(
            new JevContractError({ message: 'v55 Jev score exceeds configured maximum level', question: name }),
          )
        }
        if (!v55ProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
          return Result.fail(
            new JevContractError({
              message: 'v55 Jev score probabilities exceed unit-mass reporting allowance',
              question: name,
            }),
          )
        }
        if (!v55ScoreMatchesProbabilities(answer.score, answer.probabilities)) {
          return Result.fail(
            new JevContractError({
              message: 'v55 Jev score contradicts its probability distribution',
              question: name,
            }),
          )
        }
        if (answer.legend !== undefined && !sameKeySet(answer.probabilities, answer.legend)) {
          return Result.fail(
            new JevContractError({ message: 'v55 Jev score legend keys differ from 0..4', question: name }),
          )
        }
      }
      return Result.succeed(response)
    }),
  )

export const V55_CHART_LEGEND = Object.freeze({
  blue_dashed_line: 'proposed entry reference price',
  amber_solid_line: 'intraday session VWAP curve',
  crimson_dashed_line: 'exact protective stop invalidation level',
  emerald_dashed_line: 'exact profit target level',
  blue_shaded_band: 'structural anchor candle span with navy pivot marker',
  directional_arrow: 'right margin arrow showing intended trade direction',
})

export const v55ChartAssetKey = (setup: StructuralSetupKind): 'chart_support' | 'chart_base' | 'chart_resistance' =>
  setup === 'SUPPORT_RECOVERY' ? 'chart_support' : setup === 'BASE_BREAKOUT' ? 'chart_base' : 'chart_resistance'

export const v55SharedQuestionNames = Object.freeze({
  regimeIdentifiable: 'intraday_regime_identifiable',
  regime: 'intraday_regime',
  vwapAlignment: 'vwap_trend_alignment',
  volumeHealthy: 'volume_participation_healthy',
  tapeClarity: 'tape_clarity',
} as const)

export const v55ProposalQuestionNames = (setup: StructuralSetupKind) => {
  const prefix = `equity_${setup.toLowerCase()}`
  return {
    targetBeforeStop: `${prefix}_target_before_stop`,
    confirmed: `${prefix}_confirmed`,
    exhaustionTrap: `${prefix}_exhaustion_trap`,
    cleanliness: `${prefix}_setup_cleanliness`,
    momentum: `${prefix}_momentum_conviction`,
    pathClarity: `${prefix}_path_clarity`,
  } as const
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

const buildSharedQuestions = (primaryChartPath: string, reverseChoice: boolean): Record<string, V55Question> => {
  const regimeCriteria: Record<string, V55ChoiceCriterion> = {
    clean_trend_continuation: {
      what: 'Steady directional candle closes with shallow orderly pullbacks continuing the prevailing swing',
      not_for: 'Horizontal sideways rotation within repeated bounds with alternating candle colors',
      examples: ['Series of crisp green bodies stepping steadily upward with brief mild dips'],
    },
    range_breakout: {
      what: 'Candles leaving a tight horizontal band with firm directional closes outside the shelf',
      not_for: 'Candles trapped inside the horizontal shelf with immediate wick rejections back inside',
      examples: ['Strong full-body bar closing outside a flat narrow multi-bar cluster'],
    },
    choppy_range: {
      what: 'Overlapping alternating green with red candles rotating horizontally within a bounded band',
      not_for: 'Steady directional trend progression breaking cleanly away from a shelf',
      examples: ['Alternating tall wicks bouncing back into the middle of the recent window'],
    },
    exhaustion_reversal: {
      what: 'Steep extended thrust stalling with long opposing rejection wicks alongside climactic volume bars',
      not_for: 'Calm orderly pullback inside an intact trend with normal volume',
      examples: ['Oversized vertical climactic candle printing a sharp opposing reversal bar'],
    },
  }

  const vwapCriteria: Record<string, V55ChoiceCriterion> = {
    bullish_above_vwap: {
      what: 'Recent candles hold consistently on the upper bullish side of the amber VWAP curve',
      not_for: 'Candles repeatedly slicing through the amber VWAP curve in both directions',
      examples: ['Pullbacks find buying demand near the amber curve while closes remain on the upper side'],
    },
    bearish_below_vwap: {
      what: 'Recent candles hold consistently on the lower bearish side of the amber VWAP curve',
      not_for: 'Candles reclaiming the upper side of the amber VWAP curve with sustained closes',
      examples: ['Bounces stall at the amber curve while closes remain on the lower side'],
    },
    pinned_at_vwap: {
      what: 'Tight small candle bodies hug directly along the amber VWAP curve with minimal separation',
      not_for: 'Wide erratic whipsaw bars swinging far on both sides of the amber curve',
      examples: ['Flat cluster of narrow overlapping candles resting directly on the amber line'],
    },
    whipsawing_vwap: {
      what: 'Large alternating candles slice aggressively back through the amber VWAP curve repeatedly',
      not_for: 'Clean single-side alignment holding steadily away from the amber curve',
      examples: ['Wide green then red bars crossing across the amber line without holding either side'],
    },
  }

  return {
    [v55SharedQuestionNames.regimeIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Does ${primaryChartPath} display a clear readable intraday regime across the latest candles?`,
        inspect: [primaryChartPath],
      },
      criteria: {
        true: 'Recent candles show an unmistakable directional swing, shelf escape, flat rotation, with coherent structure',
        false: 'Recent candles show erratic gap spikes, flat single-tick prints, chaotic contradictory wicks',
      },
    },
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      instructions: {
        question: `Which intraday regime best fits the latest completed candles in ${primaryChartPath}?`,
        inspect: [primaryChartPath],
      },
      criteria: reverseChoice ? reverseRecord(regimeCriteria) : regimeCriteria,
    },
    [v55SharedQuestionNames.vwapAlignment]: {
      type: 'choice',
      instructions: {
        question: `Which VWAP alignment best fits the latest candles relative to the amber curve in ${primaryChartPath}?`,
        inspect: [primaryChartPath],
      },
      criteria: reverseChoice ? reverseRecord(vwapCriteria) : vwapCriteria,
    },
    [v55SharedQuestionNames.volumeHealthy]: {
      type: 'noul',
      instructions: {
        question: `In ${primaryChartPath}, do the volume bars confirm steady liquid participation across the recent candles?`,
        inspect: [primaryChartPath],
      },
      criteria: {
        true: 'Recent candles display consistent active volume bars expanding on directional moves',
        false: 'Volume histogram is mostly empty with isolated erratic thin-print spikes',
      },
    },
    [v55SharedQuestionNames.tapeClarity]: {
      type: 'score',
      instructions: {
        question: `In ${primaryChartPath}, how clean is the candle tape readability across the recent window?`,
        inspect: [primaryChartPath],
      },
      criteria: [
        {
          what: 'Broken tape with severe print gaps alongside flat zero-range dashes',
          examples: ['Repeated horizontal tick dashes separated by sudden vertical jumps'],
        },
        {
          what: 'Thin choppy tape dominated by long erratic shadows obscuring candle bodies',
          examples: ['Tiny bodies buried inside wildly fluctuating opposing wicks'],
        },
        {
          what: 'Readable intraday tape with occasional noisy wick spikes',
          examples: ['Mostly continuous candles with sporadic wide shadows'],
        },
        {
          what: 'Smooth liquid candles showing clean body progression with balanced wicks',
          examples: ['Continuous overlapping bodies with orderly swing structure'],
        },
        {
          what: 'Institutional liquid tape with razor-sharp candle bodies alongside steady confirming volume',
          examples: ['Uniformly filled directional candles forming unmistakable pivots'],
        },
      ],
    },
  }
}

const buildProposalQuestions = (
  setup: StructuralSetupKind,
  direction: StructuralDirection,
): Record<string, V55Question> => {
  const chartPath = `\`charts.${setup}\``
  const propPath = `\`proposals.${setup}\``
  const names = v55ProposalQuestionNames(setup)
  const dirLabel = direction === 'LONG' ? 'upward LONG' : 'downward SHORT'

  const confirmedSpec =
    setup === 'SUPPORT_RECOVERY'
      ? {
          question: `In ${chartPath}, are the latest candles rebounding upward away from the blue-shaded support floor toward the emerald dashed line?`,
          true: 'Candles held safely inside the intact blue-shaded floor away from the crimson dashed line with rising green closes',
          false:
            'Candles drift sideways along the floor, sink toward the crimson dashed line, print heavy upper selling wicks',
        }
      : setup === 'BASE_BREAKOUT'
        ? {
            question: `In ${chartPath}, are the latest candles holding firmly outside the top of the blue-shaded consolidation base toward the emerald dashed line?`,
            true: 'Completed green candles cleared the blue-shaded shelf ceiling while subsequent action holds solidly outside the shelf',
            false:
              'Candles fell back inside the blue-shaded base, printed a tall upper rejection wick, stalled at the ceiling',
          }
        : {
            question: `In ${chartPath}, are the latest candles rejecting downward away from the blue-shaded resistance ceiling toward the emerald dashed line?`,
            true: 'Candles stayed safely beneath the crimson dashed line at the blue-shaded ceiling with falling red closes',
            false: 'Candles coil tightly upward into the ceiling, drift sideways, print heavy lower buying wicks',
          }

  return {
    [names.targetBeforeStop]: {
      type: 'noul',
      instructions: {
        question: `In ${chartPath} using ${propPath}, is price likely to touch the emerald dashed line ahead of the crimson dashed line?`,
        inspect: [chartPath, propPath],
        focus: `Judge whether the ${dirLabel} visual momentum with intact blue-shaded structure favors hitting the emerald dashed line first.`,
      },
      criteria: {
        true: `Active ${dirLabel} momentum, defended blue-shaded structure, favorable geometry make reaching the emerald dashed line ahead of the crimson dashed line likely`,
        false:
          'The crimson dashed line sits inside ordinary candle chop while the emerald dashed line sits behind heavy opposing swings',
      },
    },
    [names.confirmed]: {
      type: 'noul',
      instructions: {
        question: confirmedSpec.question,
        inspect: [chartPath, propPath],
      },
      criteria: {
        true: confirmedSpec.true,
        false: confirmedSpec.false,
      },
    },
    [names.exhaustionTrap]: {
      type: 'noul',
      instructions: {
        question: `In ${chartPath}, is this ${dirLabel} entry chasing an exhausted vertical spike stalled near opposing swings?`,
        inspect: [chartPath],
      },
      criteria: {
        true: 'Latest candles display an oversized climactic vertical bar, tall adverse rejection wicks, stalling momentum',
        false:
          'Entry sits early in a fresh orderly swing with controlled candle bodies leaving ample room to the emerald line',
      },
    },
    [names.cleanliness]: {
      type: 'score',
      instructions: {
        question: `In ${chartPath}, how cleanly defined is the blue-shaded structure relative to the crimson dashed stop line?`,
        inspect: [chartPath],
      },
      criteria: [
        {
          what: 'Chaotic whipsaw candles slicing repeatedly across the blue-shaded zone in both directions',
          examples: ['Tall overlapping bars piercing deep across the shaded boundary'],
        },
        {
          what: 'Loose indistinct zone with wide noisy shadows blurring the edge near the crimson dashed line',
          examples: ['Scattered uneven wicks leaving no crisp floor, shelf, ceiling'],
        },
        {
          what: 'Recognizable shelf with moderate wick noise around its outer boundary',
          examples: ['Visible swing pivot with mild uneven shadows near the edge'],
        },
        {
          what: 'Well-defined tight alignment separating the blue-shaded zone cleanly from the crimson dashed line',
          examples: ['Crisp defended swing pivot respected by subsequent candles'],
        },
        {
          what: 'Textbook structural boundary with repeated crisp touches protected cleanly by the crimson dashed line',
          examples: ['Razor-sharp multi-touch pivot rejecting tests cleanly away from the crimson line'],
        },
      ],
    },
    [names.momentum]: {
      type: 'score',
      instructions: {
        question: `In ${chartPath}, how convincing is the completed-candle follow-through away from the blue-shaded zone toward the emerald dashed line?`,
        inspect: [chartPath],
      },
      criteria: [
        {
          what: `Counter-directional candle closing firmly opposite the intended ${direction} direction`,
          examples: ['Full-body opposing bar driving directly toward the crimson dashed line'],
        },
        {
          what: 'Stalled tiny doji bodies with long adverse wicks showing zero progress toward the emerald line',
          examples: ['Spinning top candles pinned flat beside the blue dashed entry line'],
        },
        {
          what: 'Tentative single modest candle nudging toward the emerald line inside overlapping wicks',
          examples: ['Small body barely advancing past the neighboring bar range'],
        },
        {
          what: 'Steady consecutive directional closes pressing smoothly toward the emerald line on solid volume',
          examples: ['Back-to-back clean directional candles stepping away from the blue-shaded zone'],
        },
        {
          what: 'Decisive full-body directional expansion accelerating toward the emerald line on surging volume',
          examples: ['Strong marubozu-style bars expanding sharply in the arrow direction'],
        },
      ],
    },
    [names.pathClarity]: {
      type: 'score',
      instructions: {
        question: `In ${chartPath}, how unobstructed is the chart space spanning from the blue dashed line toward the emerald dashed line?`,
        inspect: [chartPath],
      },
      criteria: [
        {
          what: 'Dense wall of prior candle bodies sitting immediately beside the blue dashed line',
          examples: ['Heavy multi-bar congestion block occupying the entire path'],
        },
        {
          what: 'Prominent opposing swing ledge blocking the nearer stretch toward the emerald dashed line',
          examples: ['Tall prior rejection cluster sitting close to the blue dashed line'],
        },
        {
          what: 'One moderate prior congestion cluster sitting midway toward the emerald dashed line',
          examples: ['Single brief pause shelf visible halfway across the path'],
        },
        {
          what: 'Mostly open visual corridor interrupted only by thin isolated single-candle wicks',
          examples: ['Clean vertical corridor with one stray wick tip'],
        },
        {
          what: 'Completely open air with zero opposing bodies visible along the corridor to the emerald line',
          examples: ['Uncontested whitespace spanning cleanly from the blue dashed line to the emerald dashed line'],
        },
      ],
    },
  }
}

export interface V55CandidatePromptInput {
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly latestCloseVsStructure: 'ABOVE' | 'BELOW' | 'INSIDE'
  readonly latestCloseVsVwap: 'ABOVE' | 'BELOW' | 'AT'
  readonly stopDistanceBps: bigint
  readonly targetDistanceBps: bigint
  readonly rewardRiskBps: bigint
  readonly pivotTouchCount: number
  readonly pngBase64: string
}

export const v55CandidatePromptInputFromStructural = (
  candidate: DeterministicStructuralCandidate,
  pngBase64: string,
): V55CandidatePromptInput => ({
  setup: candidate.setup,
  direction: candidate.direction,
  latestCloseVsStructure: candidate.metrics.latestCloseVsStructure,
  latestCloseVsVwap: candidate.metrics.latestCloseVsVwap,
  stopDistanceBps: candidate.stopDistanceBps,
  targetDistanceBps: candidate.targetDistanceBps,
  rewardRiskBps: candidate.rewardRiskBps,
  pivotTouchCount: candidate.metrics.pivotTouchCount,
  pngBase64,
})

export interface PreparedV55JevRequest {
  readonly request: V55JevRequest
  readonly canonicalHash: string
  readonly wireBody: string
  readonly wireOrderHash: string
  readonly questionCount: number
}

/**
 * Builds the exact single-stage Wave 2 (v55) `jev-1.16.0` System One request:
 * - Zero Box questions
 * - Zero `state.instructions` prose
 * - Zero macro fields
 * - Pure semantic bucketed geometry + 4-bit annotated chart references
 */
export const buildV55SingleStageRequest = (input: {
  readonly symbol: string
  readonly candidates: readonly V55CandidatePromptInput[]
  readonly assetTransport?: 'base64' | 'multipart'
  readonly reverseChoiceOptions?: boolean
}): Result.Result<PreparedV55JevRequest, JevContractError> =>
  Result.gen(function* () {
    if (input.candidates.length === 0 || input.candidates.length > 3) {
      return yield* Result.fail(
        new JevContractError({ message: 'v55 single-stage request requires 1 to 3 structural candidates' }),
      )
    }
    const seenSetups = new Set<StructuralSetupKind>()
    const charts: Partial<Record<StructuralSetupKind, 'chart_support' | 'chart_base' | 'chart_resistance'>> = {}
    const proposals: Partial<Record<StructuralSetupKind, V55ProposalState>> = {}
    const assets: Record<string, V55ImageAsset> = {}
    const transport = input.assetTransport ?? 'base64'

    for (const cand of input.candidates) {
      if (seenSetups.has(cand.setup)) {
        return yield* Result.fail(
          new JevContractError({ message: `Duplicate setup ${cand.setup} in v55 single-stage request` }),
        )
      }
      seenSetups.add(cand.setup)
      const assetKey = v55ChartAssetKey(cand.setup)
      charts[cand.setup] = assetKey
      proposals[cand.setup] = {
        direction: cand.direction,
        latestCloseVsStructure: cand.latestCloseVsStructure,
        latestCloseVsVwap: cand.latestCloseVsVwap,
        stopDistanceBucket: bucketStopDistance(cand.stopDistanceBps),
        targetDistanceBucket: bucketTargetDistance(cand.targetDistanceBps),
        rewardToRiskBucket: bucketRewardToRisk(cand.rewardRiskBps),
        pivotTouchBucket: bucketPivotTouches(cand.pivotTouchCount),
      }
      assets[assetKey] =
        transport === 'multipart'
          ? { type: 'image', part: assetKey }
          : { type: 'image', format: 'png', data_base64: cand.pngBase64 }
    }

    const firstSetup = input.candidates[0]!.setup
    const primaryChartPath = `\`charts.${firstSetup}\``
    const reverseChoice = input.reverseChoiceOptions === true
    const questions: Record<string, V55Question> = {
      ...buildSharedQuestions(primaryChartPath, reverseChoice),
    }
    for (const cand of input.candidates) {
      Object.assign(questions, buildProposalQuestions(cand.setup, cand.direction))
    }

    const rawRequest = {
      model: V55_JEV_MODEL,
      state: {
        symbol: input.symbol,
        legend: V55_CHART_LEGEND,
        charts,
        proposals,
      },
      questions,
      assets,
    }

    const decoded = yield* Schema.decodeUnknownResult(
      V55JevRequestSchema,
      strictParseOptions,
    )(rawRequest).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v55 single-stage request violates schema', cause })),
    )

    const canonical = yield* canonicalJsonWithHashV1Result(decoded).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v55 single-stage request', cause })),
    )

    // Preserve exact option insertion order in wireBody so forward vs reversed probes never collide.
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v55 wire payload', cause })),
    )

    return {
      request: decoded,
      canonicalHash: canonical.hash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
    }
  })

/**
 * Reverses option insertion order on every Choice question in a v55 request for order-invariance testing.
 */
export const reverseV55ChoiceOptions = (
  request: V55JevRequest,
): Result.Result<PreparedV55JevRequest, JevContractError> =>
  Result.gen(function* () {
    const questions: Record<string, V55Question> = {}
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
    const next: V55JevRequest = {
      model: request.model,
      state: request.state,
      questions,
      assets: request.assets,
    }
    const decoded = yield* Schema.decodeUnknownResult(
      V55JevRequestSchema,
      strictParseOptions,
    )(next).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Reversed choice v55 request violates schema', cause }),
      ),
    )
    const canonical = yield* canonicalJsonWithHashV1Result(decoded).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash reversed choice request', cause })),
    )
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash reversed choice wire body', cause })),
    )
    return {
      request: decoded,
      canonicalHash: canonical.hash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
    }
  })

export interface ChoiceOrderInvarianceReport {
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

export const evaluateChoiceOrderInvariance = (
  forwardResponse: V55JevResponse,
  reversedResponse: V55JevResponse,
  questionName: string = v55SharedQuestionNames.regime,
  maxAllowedDrift: number = v55SingleStagePolicy.choiceOrderDriftMaxAllowed,
): Result.Result<ChoiceOrderInvarianceReport, JevContractError> => {
  const fwd = forwardResponse.answers[questionName]
  const rev = reversedResponse.answers[questionName]
  if (fwd === undefined || rev === undefined || fwd.type !== 'choice' || rev.type !== 'choice') {
    return Result.fail(
      new JevContractError({ message: `Choice answer ${questionName} missing from forward or reversed response` }),
    )
  }
  const options = Object.keys(fwd.probabilities).sort()
  const revOptions = Object.keys(rev.probabilities).sort()
  if (options.length === 0 || options.length !== revOptions.length || options.some((opt, i) => opt !== revOptions[i])) {
    return Result.fail(
      new JevContractError({ message: `Choice option keys mismatch for ${questionName} order-invariance check` }),
    )
  }
  const perOptionAbsDrift: Record<string, number> = {}
  let sumDrift = 0
  let maxAbsDrift = 0
  for (const opt of options) {
    const pFwd = fwd.probabilities[opt] ?? 0
    const pRev = rev.probabilities[opt] ?? 0
    const drift = Math.abs(pFwd - pRev)
    perOptionAbsDrift[opt] = drift
    sumDrift += drift
    if (drift > maxAbsDrift) maxAbsDrift = drift
  }
  const meanAbsDrift = sumDrift / options.length
  return Result.succeed({
    questionName,
    forwardChoice: fwd.choice,
    reversedChoice: rev.choice,
    choiceAgreed: fwd.choice === rev.choice,
    perOptionAbsDrift,
    meanAbsDrift,
    maxAbsDrift,
    maxAllowedDrift,
    passed: meanAbsDrift <= maxAllowedDrift && maxAbsDrift <= maxAllowedDrift,
  })
}

export interface AllChoiceOrderInvarianceReport {
  readonly questionCount: number
  readonly perQuestion: readonly ChoiceOrderInvarianceReport[]
  readonly maxAbsDrift: number
  readonly passedCount: number
  readonly allPassed: boolean
}

/**
 * Evaluates forward vs reversed Choice option-order invariance across EVERY Choice question
 * in `request.questions` (e.g. both `intraday_regime` and `vwap_trend_alignment`).
 */
export const evaluateAllChoiceOrderInvariance = (
  request: V55JevRequest,
  forwardResponse: V55JevResponse,
  reversedResponse: V55JevResponse,
  maxAllowedDrift: number = v55SingleStagePolicy.choiceOrderDriftMaxAllowed,
): Result.Result<AllChoiceOrderInvarianceReport, JevContractError> =>
  Result.gen(function* () {
    const choiceNames = Object.entries(request.questions)
      .filter(([, q]) => q.type === 'choice')
      .map(([name]) => name)
    if (choiceNames.length === 0) {
      return yield* Result.fail(
        new JevContractError({ message: 'No choice questions found in request for order-invariance check' }),
      )
    }
    const perQuestion: ChoiceOrderInvarianceReport[] = []
    let maxAbsDrift = 0
    let passedCount = 0
    for (const name of choiceNames) {
      const report = yield* evaluateChoiceOrderInvariance(forwardResponse, reversedResponse, name, maxAllowedDrift)
      perQuestion.push(report)
      if (report.maxAbsDrift > maxAbsDrift) maxAbsDrift = report.maxAbsDrift
      if (report.passed) passedCount += 1
    }
    return {
      questionCount: perQuestion.length,
      perQuestion,
      maxAbsDrift,
      passedCount,
      allPassed: passedCount === perQuestion.length,
    }
  })

export interface V55JaggednessLintIssue {
  readonly code: string
  readonly path: string
  readonly detail: string
}

const checkStateValue = (
  value: unknown,
  path: string,
  issues: V55JaggednessLintIssue[],
  stateStrings: Set<string>,
): void => {
  if (Array.isArray(value)) {
    if (value.length > 12) {
      issues.push({ code: 'state_size', path, detail: 'State array length exceeds 12' })
    }
    for (let i = 0; i < value.length; i++) {
      checkStateValue(value[i], `${path}[${i}]`, issues, stateStrings)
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
      checkStateValue(child, `${path}.${k}`, issues, stateStrings)
    }
    return
  }
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      issues.push({ code: 'state', path, detail: 'Empty string in state' })
      return
    }
    stateStrings.add(value)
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
      issues.push({ code, path, detail: `Matched ${code} jaggedness rule: ${text}` })
    }
  }
}

/**
 * Full TypeScript port of `jaggedness.json` + Wave 2 v55 System One hygiene checks:
 * - Pins `model === 'jev-1.16.0'`
 * - Rejects ANY `box` question
 * - Rejects `state.instructions` & ALL macro fields
 * - Rejects numeric/hash/injection patterns in state
 * - Checks all question instructions & criteria against every `jaggedness.json` rule
 */
export const lintV55JevRequest = (request: unknown): readonly V55JaggednessLintIssue[] => {
  const issues: V55JaggednessLintIssue[] = []
  if (typeof request !== 'object' || request === null) {
    return [{ code: 'request', path: '$', detail: 'Request must be a JSON object' }]
  }
  const obj = request as Record<string, unknown>
  if (obj['model'] !== V55_JEV_MODEL) {
    issues.push({ code: 'model', path: '$.model', detail: `Expected pinned model ${V55_JEV_MODEL}` })
  }
  const wireBytes = Buffer.byteLength(JSON.stringify(obj), 'utf8')
  if (wireBytes > 128_000) {
    issues.push({ code: 'payload', path: '$', detail: `Payload ${wireBytes} bytes exceeds 128000` })
  }

  const state = obj['state']
  const stateStrings = new Set<string>()
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
  } else {
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > 4096) {
      issues.push({ code: 'state_size', path: '$.state', detail: `State ${stateBytes} bytes exceeds 4096` })
    }
    checkStateValue(state, '$.state', issues, stateStrings)
  }

  const assets = obj['assets']
  if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) {
    issues.push({ code: 'assets', path: '$.assets', detail: 'v55 requires 1-3 chart PNG assets' })
  } else {
    const assetEntries = Object.entries(assets)
    if (assetEntries.length < 1 || assetEntries.length > 3) {
      issues.push({ code: 'assets', path: '$.assets', detail: 'Asset count must be 1..3' })
    }
    for (const [assetKey, assetVal] of assetEntries) {
      if (!stateStrings.has(assetKey)) {
        issues.push({
          code: 'assets',
          path: `$.assets.${assetKey}`,
          detail: 'Unreferenced asset key not found in state',
        })
      }
      if (typeof assetVal !== 'object' || assetVal === null) {
        issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid asset descriptor' })
      }
    }
  }

  const questions = obj['questions']
  if (typeof questions !== 'object' || questions === null || Array.isArray(questions)) {
    issues.push({ code: 'question_count', path: '$.questions', detail: 'Questions map missing' })
    return issues
  }
  const qEntries = Object.entries(questions)
  if (qEntries.length < 1 || qEntries.length > 64) {
    issues.push({
      code: 'question_count',
      path: '$.questions',
      detail: `Question count ${qEntries.length} out of 1..64`,
    })
  }

  const seenPrompts = new Set<string>()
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
      issues.push({ code: 'box_forbidden', path: qPath, detail: 'Wave 2 v55 forbids Box questions' })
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

    if (promptText.length === 0 || promptText.length > 240) {
      issues.push({ code: 'literal', path: `${qPath}.instructions`, detail: 'Question prompt empty or > 240 chars' })
    }
    const normalizedPrompt = promptText.toLowerCase()
    if (seenPrompts.has(normalizedPrompt)) {
      issues.push({ code: 'literal', path: `${qPath}.instructions`, detail: 'Duplicate question prompt' })
    }
    seenPrompts.add(normalizedPrompt)

    const criteria = q['criteria']
    if (kind === 'noul') {
      if (typeof criteria !== 'object' || criteria === null || Array.isArray(criteria)) {
        issues.push({ code: 'polarity', path: `${qPath}.criteria`, detail: 'Noul requires { true, false } criteria' })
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
        issues.push({ code: 'polarity', path: `${qPath}.criteria`, detail: 'Invalid or bare-negation Noul criteria' })
      }
      checkQuestionText(tVal, `${qPath}.criteria.true`, false, issues)
      checkQuestionText(fVal, `${qPath}.criteria.false`, false, issues)
    } else if (kind === 'choice') {
      if (typeof criteria !== 'object' || criteria === null || Array.isArray(criteria)) {
        issues.push({ code: 'choice_order', path: `${qPath}.criteria`, detail: 'Choice requires criteria map' })
        continue
      }
      const opts = Object.entries(criteria)
      if (opts.length < 2 || opts.length > 8) {
        issues.push({ code: 'choice_order', path: `${qPath}.criteria`, detail: 'Choice option count out of 2..8' })
      }
      const seenLabels = new Set<string>()
      for (const [optKey, optVal] of opts) {
        if (!/^[a-z][a-z_]{0,63}$/.test(optKey) || optKey === 'first' || optKey === 'second' || optKey === 'last') {
          issues.push({
            code: 'choice_order',
            path: `${qPath}.criteria.${optKey}`,
            detail: `Invalid option name ${optKey}`,
          })
        }
        if (typeof optVal === 'string') {
          checkQuestionText(optVal, `${qPath}.criteria.${optKey}`, false, issues)
          seenLabels.add(optVal.trim().toLowerCase())
        } else if (typeof optVal === 'object' && optVal !== null && !Array.isArray(optVal)) {
          const desc = optVal as Record<string, unknown>
          const what = typeof desc['what'] === 'string' ? desc['what'].trim() : ''
          const notFor = typeof desc['not_for'] === 'string' ? desc['not_for'].trim() : ''
          if (what.length === 0 || notFor.length === 0) {
            issues.push({
              code: 'criteria',
              path: `${qPath}.criteria.${optKey}`,
              detail: 'Choice requires what and not_for',
            })
          }
          checkQuestionText(what, `${qPath}.criteria.${optKey}.what`, false, issues)
          checkQuestionText(notFor, `${qPath}.criteria.${optKey}.not_for`, false, issues)
          seenLabels.add(what.toLowerCase())
          if (Array.isArray(desc['examples'])) {
            for (let i = 0; i < desc['examples'].length; i++) {
              const ex = desc['examples'][i]
              if (typeof ex === 'string')
                checkQuestionText(ex, `${qPath}.criteria.${optKey}.examples[${i}]`, false, issues)
            }
          }
        } else {
          issues.push({ code: 'criteria', path: `${qPath}.criteria.${optKey}`, detail: 'Invalid choice criterion' })
        }
      }
      if (seenLabels.size !== opts.length) {
        issues.push({ code: 'criteria', path: `${qPath}.criteria`, detail: 'Duplicate choice descriptions' })
      }
    } else if (kind === 'score') {
      if (!Array.isArray(criteria) || criteria.length !== 5) {
        issues.push({ code: 'score_levels', path: `${qPath}.criteria`, detail: 'Score requires exactly 5 levels' })
        continue
      }
      const seenLevels = new Set<string>()
      for (let i = 0; i < criteria.length; i++) {
        const level = criteria[i]
        if (typeof level === 'string') {
          checkQuestionText(level, `${qPath}.criteria[${i}]`, false, issues)
          seenLevels.add(level.trim().toLowerCase())
        } else if (typeof level === 'object' && level !== null && !Array.isArray(level)) {
          const item = level as Record<string, unknown>
          const what = typeof item['what'] === 'string' ? item['what'].trim() : ''
          if (what.length === 0) {
            issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}].what`, detail: 'Missing score level what' })
          }
          checkQuestionText(what, `${qPath}.criteria[${i}].what`, false, issues)
          seenLevels.add(what.toLowerCase())
          if (!Array.isArray(item['examples']) || item['examples'].length === 0) {
            issues.push({
              code: 'criteria',
              path: `${qPath}.criteria[${i}].examples`,
              detail: 'Score level needs examples',
            })
          } else {
            for (let j = 0; j < item['examples'].length; j++) {
              const ex = item['examples'][j]
              if (typeof ex === 'string') checkQuestionText(ex, `${qPath}.criteria[${i}].examples[${j}]`, false, issues)
            }
          }
        } else {
          issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}]`, detail: 'Invalid score level criterion' })
        }
      }
      if (seenLevels.size !== 5) {
        issues.push({ code: 'criteria', path: `${qPath}.criteria`, detail: 'Duplicate score level descriptions' })
      }
    } else {
      issues.push({ code: 'kind', path: `${qPath}.type`, detail: `Unsupported question type ${String(kind)}` })
    }
  }

  return issues
}

const roundUnitToMicros = (value: number): bigint => {
  const clamped = Math.max(0, Math.min(1, value))
  return BigInt(Math.round(clamped * Number(SCALE)))
}

const divRoundSigned = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator >= 0n) return (numerator + denominator / 2n) / denominator
  return -((-numerator + denominator / 2n) / denominator)
}

/**
 * Pure confidence-shrunk Score normalization in exact BigInt micros (`0n..1_000_000n`):
 *   s_tilde = 0.5 + c * (s / 4 - 0.5)
 */
export const shrinkScoreToMicros = (score: number, confidence: number, maxLevel: number = MAX_SCORE_LEVEL): bigint => {
  const normalized = Math.max(0, Math.min(1, score / maxLevel))
  const normMicros = roundUnitToMicros(normalized)
  const confMicros = roundUnitToMicros(confidence)
  const delta = normMicros - HALF_SCALE
  const shrunk = HALF_SCALE + divRoundSigned(confMicros * delta, SCALE)
  return shrunk < 0n ? 0n : shrunk > SCALE ? SCALE : shrunk
}

/**
 * Companion-Noul-gated regime quality score in exact BigInt micros (`0n..1_000_000n`):
 *   r_raw   = P(clean_trend_continuation) + P(range_breakout) + 0.35 * P(choppy_range)
 *   r_tilde = 0.5 + r_id * (r_raw - 0.5)
 */
export const computeRegimeQualityMicros = (
  identifiableNoul: number,
  regimeProbabilities: Readonly<Record<string, number>>,
): bigint => {
  const pTrend = roundUnitToMicros(regimeProbabilities['clean_trend_continuation'] ?? 0)
  const pBreakout = roundUnitToMicros(regimeProbabilities['range_breakout'] ?? 0)
  const pChoppy = roundUnitToMicros(regimeProbabilities['choppy_range'] ?? 0)
  const rawUncapped =
    pTrend + pBreakout + divRoundSigned(pChoppy * v55SingleStagePolicy.choppyRangeRegimeWeightMicros, SCALE)
  const rRaw = rawUncapped > SCALE ? SCALE : rawUncapped
  const rId = roundUnitToMicros(identifiableNoul)
  const shrunk = HALF_SCALE + divRoundSigned(rId * (rRaw - HALF_SCALE), SCALE)
  return shrunk < 0n ? 0n : shrunk > SCALE ? SCALE : shrunk
}

export type V55RejectionReason =
  | 'SETUP_UNSUPPORTED'
  | 'EXHAUSTION_TRAP'
  | 'REGIME_EXHAUSTION'
  | 'BIMODAL_SCORE_RISK'
  | 'JUDGMENT_UNCERTAIN'

export type V55ConvictionTier = 'HIGH' | 'STANDARD' | 'REDUCED'

export interface V55EvaluatedProposal {
  readonly symbol: string
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly admitted: boolean
  readonly rejectionReason: V55RejectionReason | null
  readonly tier: V55ConvictionTier | null
  /** Strictly flat 1.0x (10_000n bps) when admitted, 0n when rejected. */
  readonly sizingMultiplierBps: bigint
  readonly compositeQualityMicros: bigint
  readonly targetBeforeStopProb: number
  readonly setupConfirmedProb: number
  readonly maxRedFlagProb: number
  readonly maxScoreTailZeroProb: number
  readonly shrunkCleanlinessMicros: bigint
  readonly shrunkMomentumMicros: bigint
  readonly shrunkPathClarityMicros: bigint
  readonly shrunkTapeClarityMicros: bigint
  readonly regimeQualityMicros: bigint
  readonly effectiveWinProbMicros: bigint
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  /** Exact numerator of (p_eff * min(G, 2*L) - (1 - p_eff) * L) for cross-multiplied ranking. */
  readonly expectedValueNumerator: bigint
  /** Signed EV/risk ratio in micros (`1_000_000n` = +1.0R). */
  readonly expectedValuePerRiskMicros: bigint
}

export const evaluateV55SingleStageProposal = (input: {
  readonly symbol: string
  readonly setup: StructuralSetupKind
  readonly direction: StructuralDirection
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly response: V55JevResponse
}): Result.Result<V55EvaluatedProposal, JevContractError> => {
  if (input.modeledGainMicros <= 0n || input.modeledLossMicros <= 0n) {
    return Result.fail(
      new JevContractError({ message: 'v55 scorer requires positive modeledGainMicros and modeledLossMicros' }),
    )
  }
  const { answers } = input.response
  const names = v55ProposalQuestionNames(input.setup)

  const targetBeforeStop = answers[names.targetBeforeStop]
  const confirmed = answers[names.confirmed]
  const exhaustionTrap = answers[names.exhaustionTrap]
  const cleanliness = answers[names.cleanliness]
  const momentum = answers[names.momentum]
  const pathClarity = answers[names.pathClarity]
  const regimeId = answers[v55SharedQuestionNames.regimeIdentifiable]
  const regime = answers[v55SharedQuestionNames.regime]
  const tapeClarity = answers[v55SharedQuestionNames.tapeClarity]

  if (
    targetBeforeStop?.type !== 'noul' ||
    confirmed?.type !== 'noul' ||
    exhaustionTrap?.type !== 'noul' ||
    cleanliness?.type !== 'score' ||
    momentum?.type !== 'score' ||
    pathClarity?.type !== 'score' ||
    regimeId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    tapeClarity?.type !== 'score' ||
    regime.probabilities['exhaustion_reversal'] === undefined ||
    regime.probabilities['choppy_range'] === undefined ||
    regime.probabilities['clean_trend_continuation'] === undefined ||
    regime.probabilities['range_breakout'] === undefined
  ) {
    return Result.fail(new JevContractError({ message: `Incomplete v55 single-stage answers for ${input.setup}` }))
  }

  const expectedRegimeOptions = {
    clean_trend_continuation: true,
    range_breakout: true,
    choppy_range: true,
    exhaustion_reversal: true,
  }
  if (
    !sameKeySet(expectedRegimeOptions, regime.probabilities) ||
    !v55ProbabilitiesMatchUnitMass(Object.values(regime.probabilities)) ||
    !v55ChoiceMatchesArgmax(regime.choice, regime.probabilities)
  ) {
    return Result.fail(
      new JevContractError({
        message: `Invalid intraday_regime choice distribution for ${input.setup}`,
      }),
    )
  }

  for (const scoreAnswer of [cleanliness, momentum, pathClarity, tapeClarity]) {
    if (!hasExactScoreProbabilityKeys(scoreAnswer.probabilities)) {
      return Result.fail(
        new JevContractError({
          message: `Incomplete score probability distribution for ${input.setup}; exact keys 0..4 are required`,
        }),
      )
    }
    if (!v55ProbabilitiesMatchUnitMass(Object.values(scoreAnswer.probabilities))) {
      return Result.fail(
        new JevContractError({
          message: `Score probability distribution for ${input.setup} violates unit-mass reporting tolerance`,
        }),
      )
    }
    if (!v55ScoreMatchesProbabilities(scoreAnswer.score, scoreAnswer.probabilities)) {
      return Result.fail(
        new JevContractError({
          message: `Score scalar value for ${input.setup} contradicts its probability distribution`,
        }),
      )
    }
  }

  const shrunkCleanlinessMicros = shrinkScoreToMicros(cleanliness.score, cleanliness.confidence)
  const shrunkMomentumMicros = shrinkScoreToMicros(momentum.score, momentum.confidence)
  const shrunkPathClarityMicros = shrinkScoreToMicros(pathClarity.score, pathClarity.confidence)
  const shrunkTapeClarityMicros = shrinkScoreToMicros(tapeClarity.score, tapeClarity.confidence)
  const regimeQualityMicros = computeRegimeQualityMicros(regimeId.noul, regime.probabilities)

  const targetBeforeStopMicros = roundUnitToMicros(targetBeforeStop.noul)
  const confirmedMicros = roundUnitToMicros(confirmed.noul)

  const w = v55SingleStagePolicy.weights
  const compositeQualityMicros =
    (w.targetBeforeStop * targetBeforeStopMicros +
      w.setupConfirmed * confirmedMicros +
      w.cleanliness * shrunkCleanlinessMicros +
      w.momentum * shrunkMomentumMicros +
      w.pathClarity * shrunkPathClarityMicros +
      w.tapeClarity * shrunkTapeClarityMicros +
      w.regime * regimeQualityMicros) /
    100n

  // Any-red-flag max aggregation (never averages away a strong red flag).
  const maxRedFlagProb = Math.max(exhaustionTrap.noul)

  // Bimodal lower-tail guard across all Score questions (all 0..4 keys verified present above).
  const cleanlinessP0 = cleanliness.probabilities['0']!
  const momentumP0 = momentum.probabilities['0']!
  const pathP0 = pathClarity.probabilities['0']!
  const tapeP0 = tapeClarity.probabilities['0']!
  const maxScoreTailZeroProb = Math.max(cleanlinessP0, momentumP0, pathP0, tapeP0)

  const exhaustionRegimeProb = regime.probabilities['exhaustion_reversal']

  let rejectionReason: V55RejectionReason | null = null
  if (confirmed.noul <= v55SingleStagePolicy.setupUnsupportedAtMost) {
    rejectionReason = 'SETUP_UNSUPPORTED'
  } else if (maxRedFlagProb >= v55SingleStagePolicy.redFlagRejectAtLeast) {
    rejectionReason = 'EXHAUSTION_TRAP'
  } else if (
    regimeId.noul >= v55SingleStagePolicy.regimeIdentifiableAtLeast &&
    exhaustionRegimeProb >= v55SingleStagePolicy.regimeExhaustionRejectAtLeast
  ) {
    rejectionReason = 'REGIME_EXHAUSTION'
  } else if (maxScoreTailZeroProb >= v55SingleStagePolicy.bimodalLowerTailRejectAtLeast) {
    rejectionReason = 'BIMODAL_SCORE_RISK'
  } else if (
    confirmed.noul < v55SingleStagePolicy.setupUncertainBelow ||
    targetBeforeStop.noul < v55SingleStagePolicy.targetBeforeStopUncertainBelow ||
    compositeQualityMicros < v55SingleStagePolicy.compositeQualityUncertainBelowMicros
  ) {
    rejectionReason = 'JUDGMENT_UNCERTAIN'
  }

  const admitted = rejectionReason === null
  const tier: V55ConvictionTier | null = !admitted
    ? null
    : confirmed.noul >= v55SingleStagePolicy.highTierSetupAtLeast &&
        targetBeforeStop.noul >= v55SingleStagePolicy.highTierTargetBeforeStopAtLeast &&
        maxRedFlagProb <= v55SingleStagePolicy.highTierRedFlagAtMost &&
        compositeQualityMicros >= v55SingleStagePolicy.highTierQualityAtLeastMicros
      ? 'HIGH'
      : confirmed.noul >= v55SingleStagePolicy.standardTierSetupAtLeast &&
          targetBeforeStop.noul >= v55SingleStagePolicy.standardTierTargetBeforeStopAtLeast &&
          maxRedFlagProb <= v55SingleStagePolicy.standardTierRedFlagAtMost &&
          compositeQualityMicros >= v55SingleStagePolicy.standardTierQualityAtLeastMicros
        ? 'STANDARD'
        : 'REDUCED'

  const rawPEff = (targetBeforeStopMicros + compositeQualityMicros + 1n) / 2n
  const effectiveWinProbMicros =
    rawPEff < v55SingleStagePolicy.effectiveWinProbFloorMicros
      ? v55SingleStagePolicy.effectiveWinProbFloorMicros
      : rawPEff > v55SingleStagePolicy.effectiveWinProbCapMicros
        ? v55SingleStagePolicy.effectiveWinProbCapMicros
        : rawPEff

  const maxCappedGain = input.modeledLossMicros * 2n
  const cappedGain = input.modeledGainMicros > maxCappedGain ? maxCappedGain : input.modeledGainMicros
  const expectedValueNumerator =
    effectiveWinProbMicros * cappedGain - (SCALE - effectiveWinProbMicros) * input.modeledLossMicros
  const expectedValuePerRiskMicros = expectedValueNumerator / input.modeledLossMicros

  return Result.succeed({
    symbol: input.symbol,
    setup: input.setup,
    direction: input.direction,
    admitted,
    rejectionReason,
    tier,
    sizingMultiplierBps: admitted ? FLAT_SIZING_MULTIPLIER_BPS : 0n,
    compositeQualityMicros,
    targetBeforeStopProb: targetBeforeStop.noul,
    setupConfirmedProb: confirmed.noul,
    maxRedFlagProb,
    maxScoreTailZeroProb,
    shrunkCleanlinessMicros,
    shrunkMomentumMicros,
    shrunkPathClarityMicros,
    shrunkTapeClarityMicros,
    regimeQualityMicros,
    effectiveWinProbMicros,
    modeledGainMicros: input.modeledGainMicros,
    modeledLossMicros: input.modeledLossMicros,
    expectedValueNumerator,
    expectedValuePerRiskMicros,
  })
}

/**
 * Exact cross-multiplied BigInt EV/risk comparator (zero division truncation drift).
 * Returns negative when `left` ranks ahead of `right`.
 */
export const compareV55RankedCandidates = (left: V55EvaluatedProposal, right: V55EvaluatedProposal): number => {
  if (left.admitted !== right.admitted) return left.admitted ? -1 : 1
  const leftEv = left.expectedValueNumerator * right.modeledLossMicros
  const rightEv = right.expectedValueNumerator * left.modeledLossMicros
  if (leftEv !== rightEv) return leftEv > rightEv ? -1 : 1
  if (left.compositeQualityMicros !== right.compositeQualityMicros) {
    return left.compositeQualityMicros > right.compositeQualityMicros ? -1 : 1
  }
  if (left.targetBeforeStopProb !== right.targetBeforeStopProb) {
    return left.targetBeforeStopProb > right.targetBeforeStopProb ? -1 : 1
  }
  if (left.symbol !== right.symbol) return left.symbol < right.symbol ? -1 : 1
  return left.setup < right.setup ? -1 : left.setup > right.setup ? 1 : 0
}

export const rankV55AdmittedCandidates = (
  evaluations: readonly V55EvaluatedProposal[],
): readonly V55EvaluatedProposal[] => evaluations.filter((item) => item.admitted).sort(compareV55RankedCandidates)
