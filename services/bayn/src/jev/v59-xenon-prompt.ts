import { Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { strictParseOptions } from '../schemas'
import { JevContractError, prepareJevRequest } from './contract'
import {
  SINGLE_STAGE_MAX_STATE_BYTES,
  SINGLE_STAGE_MAX_WIRE_BYTES,
  SINGLE_STAGE_PNG_BASE64_PATTERN,
  SINGLE_STAGE_SHA256_PATTERN,
  SingleStageAnswerSchema,
  SingleStageChoiceCriterionSchema,
  SingleStageJevResponseSchema,
  SingleStagePngImageAssetSchema,
  SingleStageQuestionNameSchema,
  SingleStageQuestionSchema,
  SingleStageScoreCriterionSchema,
  SingleStageStructuredInstructionsSchema,
  checkSingleStageStateValue,
  decodeSingleStageJevResponse,
  evaluateSingleStageAllChoiceOrderInvariance,
  lintSingleStageQuestions,
  reverseChoiceQuestions,
  reverseRecord,
  type SingleStageAnswer,
  type SingleStageChoiceCriterion,
  type SingleStageChoiceOrderInvarianceReport,
  type SingleStageChoiceQuestionInvarianceReport,
  type SingleStageJaggednessLintIssue,
  type SingleStageJevResponse,
  type SingleStagePngImageAsset,
  type SingleStageQuestion,
  type SingleStageScoreCriterion,
  type SingleStageStructuredInstructions,
} from './single-stage-kernel'
import {
  V59_CHART_ASSET_KEY_PATTERN,
  V59_XENON_CHART_ASSET_PREFIX,
  V59_XENON_JEV_MODEL,
  V59ChartAssetKeySchema,
  XenonJevCandidateStateSchema,
  buildXenonCandidateState,
  v59XenonJevPolicy,
  v59XenonJevPolicyHash,
  type XenonDirection,
  type XenonFeatureInputs,
} from './v59-xenon-features'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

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

export const XENON_QUESTION_SET_VERSIONS = Object.freeze(['v59', 'v60'] as const)
export type XenonQuestionSetVersion = (typeof XENON_QUESTION_SET_VERSIONS)[number]
export const XenonQuestionSetVersionSchema = Schema.Literals(XENON_QUESTION_SET_VERSIONS)

export const XENON_V60_EVIDENCE_MODES = Object.freeze(['CHART_ONLY', 'CHART_WITH_OBSERVED_MARKET'] as const)
export type XenonV60EvidenceMode = (typeof XENON_V60_EVIDENCE_MODES)[number]

export const XENON_V60_QUESTION_SET_SCHEMA_VERSION = 'bayn.xenon-jev-v60-questions.v1' as const
const OBSERVED_MARKET_STATE_PATH = '`candidate.observedMarket`'

export const resolveXenonQuestionSetVersion = (protocol?: {
  readonly schemaVersion: string
}): XenonQuestionSetVersion => (protocol?.schemaVersion === 'bayn.jev.protocol.v60' ? 'v60' : 'v59')

export const resolveXenonV60EvidenceMode = (candidate: { readonly observedMarket?: unknown }): XenonV60EvidenceMode =>
  candidate.observedMarket !== undefined ? 'CHART_WITH_OBSERVED_MARKET' : 'CHART_ONLY'

const parseQuestionSet = (
  questionSet: XenonQuestionSetVersion | undefined,
): Result.Result<XenonQuestionSetVersion, JevContractError> => {
  if (questionSet === undefined) return Result.succeed('v59')
  return Schema.decodeUnknownResult(
    XenonQuestionSetVersionSchema,
    strictParseOptions,
  )(questionSet).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: `Unsupported Xenon Jev questionSet: ${String(questionSet)}`, cause }),
    ),
  )
}

export const V59StructuredInstructionsSchema = SingleStageStructuredInstructionsSchema
export type V59StructuredInstructions = SingleStageStructuredInstructions
export const V59ChoiceCriterionSchema = SingleStageChoiceCriterionSchema
export type V59ChoiceCriterion = SingleStageChoiceCriterion
export const V59ScoreCriterionSchema = SingleStageScoreCriterionSchema
export type V59ScoreCriterion = SingleStageScoreCriterion
export const V59XenonQuestionSchema = SingleStageQuestionSchema
export type V59XenonQuestion = SingleStageQuestion
export const V59ImageAssetSchema = SingleStagePngImageAssetSchema
export type V59ImageAsset = SingleStagePngImageAsset
export const V59XenonAnswerSchema = SingleStageAnswerSchema
export type V59XenonAnswer = SingleStageAnswer
export const V59XenonJevResponseSchema = SingleStageJevResponseSchema
export type V59XenonJevResponse = SingleStageJevResponse

export const V59XenonJevRequestSchema = Schema.Struct({
  model: Schema.Literal(V59_XENON_JEV_MODEL),
  state: XenonJevCandidateStateSchema,
  questions: Schema.Record(SingleStageQuestionNameSchema, V59XenonQuestionSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  ),
  assets: Schema.Record(V59ChartAssetKeySchema, V59ImageAssetSchema).check(
    Schema.makeFilter((value) => Object.keys(value).length === 1),
  ),
})
export type V59XenonJevRequest = typeof V59XenonJevRequestSchema.Type

const decodeAndVerifyPngBase64 = (
  pngBase64: string,
  expectedPngHash?: string,
): Result.Result<{ readonly pngHash: string; readonly assetKey: string }, JevContractError> => {
  if (!SINGLE_STAGE_PNG_BASE64_PATTERN.test(pngBase64) || pngBase64.length % 4 !== 0) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset must be valid base64-encoded PNG data' }))
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  if (pngBytes.byteLength < PNG_SIGNATURE.byteLength || !pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset bytes lack a valid PNG signature' }))
  }
  const pngHash = sha256(pngBytes)
  if (
    expectedPngHash !== undefined &&
    (!SINGLE_STAGE_SHA256_PATTERN.test(expectedPngHash) || expectedPngHash !== pngHash)
  ) {
    return Result.fail(new JevContractError({ message: 'v59 chart asset pngHash does not match decoded PNG bytes' }))
  }
  return Result.succeed({ pngHash, assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${pngHash}` })
}

const buildV59QuestionsUncached = (side: XenonDirection, reverseChoice: boolean): Record<string, V59XenonQuestion> => {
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

const memoizedV59Questions = new Map<string, Record<string, V59XenonQuestion>>()
const buildV59Questions = (side: XenonDirection, reverseChoice: boolean): Record<string, V59XenonQuestion> => {
  const key = `${side}:${reverseChoice ? 'r' : 'f'}`
  const existing = memoizedV59Questions.get(key)
  if (existing !== undefined) return existing
  const built = buildV59QuestionsUncached(side, reverseChoice)
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    built,
    {
      maxQuestions: 32,
      boxForbiddenDetail: 'v59 forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(`Static v59 question template failed jaggedness lint: ${issues.map((i) => i.code).join(', ')}`)
  }
  memoizedV59Questions.set(key, built)
  return built
}

const buildV60QuestionsUncached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const chartRef = '`chart`'
  const legendRef = '`legend`'
  const candRef = '`candidate`'
  const obsRef = OBSERVED_MARKET_STATE_PATH
  const hasObserved = evidenceMode === 'CHART_WITH_OBSERVED_MARKET'
  const dirWord = side === 'LONG' ? 'long' : 'short'
  const favSide = side === 'LONG' ? 'upper' : 'lower'
  const advSide = side === 'LONG' ? 'lower' : 'upper'
  const favColor = side === 'LONG' ? 'green upward' : 'red downward'
  const favBar = side === 'LONG' ? 'green bullish' : 'red bearish'
  const revBar = side === 'LONG' ? 'red bearish' : 'green bullish'
  const revTail = side === 'LONG' ? 'upper' : 'lower'
  const spikeDesc =
    side === 'LONG'
      ? 'steep vertical green spike with a long upper rejection wick'
      : 'steep vertical red plunge with a long lower rejection wick'

  const regimeCriteria: Record<string, V59ChoiceCriterion> = {
    orderly_directional: {
      what: `Steady ${favBar} candle bodies stepping cleanly with shallow pullbacks`,
      not_for: 'Sideways overlapping bars trapped inside a narrow horizontal band',
      examples: [`Series of crisp ${favBar} bodies stepping steadily with mild pullbacks`],
    },
    tight_compression: {
      what: 'Narrow compact candle bodies clustering tightly around a flat central band',
      not_for: 'Wide directional bars accelerating sharply away from recent range bounds',
      examples: ['Row of small overlapping bodies hugging a flat horizontal shelf'],
    },
    erratic_whipsaw: {
      what: 'Alternating opposing candle bodies with tall shadows crossing back repeatedly',
      not_for: 'Smooth directional progression holding firmly along one side of VWAP',
      examples: [`Tall ${favBar} bar followed immediately by a tall ${revBar} engulfing wick`],
    },
    climactic_exhaustion: {
      what: 'Steep extended thrust stalling on oversized climactic volume with rejection wicks',
      not_for: 'Calm steady expansion with modest balanced candle bodies',
      examples: [`Oversized ${spikeDesc} printing on heavy volume`],
    },
  }

  const vwapCriteria: Record<string, V59ChoiceCriterion> = {
    aligned_favorable: {
      what: `Recent completed candles close on the ${favSide} side of the amber VWAP curve`,
      not_for: 'Candles slicing repeatedly across the amber VWAP curve in both directions',
      examples: [`Pullbacks pause near the amber curve while closes stay on the ${favSide} side`],
    },
    aligned_adverse: {
      what: `Recent completed candles close on the ${advSide} side of the amber VWAP curve`,
      not_for: `Candles reclaiming the ${favSide} side with sustained ${favBar} closes`,
      examples: [`Counter moves stall at the amber curve on the ${advSide} side`],
    },
    pinned_neutral: {
      what: 'Small compact candle bodies hug directly along the amber VWAP curve',
      not_for: 'Wide erratic swings stretching sharply away from the amber curve',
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
        question: `Does ${chartRef} display distinct recent candlesticks with visible bodies?`,
        inspect: [chartRef],
      },
      criteria: {
        true: 'Recent candlesticks show clear distinct bodies with coherent wicks across the price panel',
        false: 'Flat single-tick dashes or blank gaps obscure the candlestick bodies across the price panel',
      },
    },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      instructions: {
        question: `Which candle pattern best matches the latest completed bars in ${chartRef}?`,
        inspect: [chartRef],
      },
      criteria: reverseChoice ? reverseRecord(regimeCriteria) : regimeCriteria,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: {
      type: 'noul',
      instructions: {
        question: `Is the solid amber VWAP line clearly visible next to the latest candles in ${chartRef}?`,
        inspect: [chartRef, legendRef],
      },
      criteria: {
        true: 'The solid amber line appears cleanly with readable separation from nearby candle bodies',
        false: 'The solid amber line is clipped, absent, or buried inside flat zero-range ticks',
      },
    },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      instructions: {
        question: `In ${chartRef}, which position relative to the amber VWAP curve fits the latest completed candles?`,
        inspect: [chartRef, legendRef],
      },
      criteria: reverseChoice ? reverseRecord(vwapCriteria) : vwapCriteria,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, do the latest completed candles show active ${favColor} momentum with confirming volume?`,
        inspect: [chartRef, legendRef],
      },
      criteria: {
        true: `Recent completed bars print solid ${favBar} bodies backed by active confirming volume bars in the lower pane`,
        false:
          'Recent completed bars stall flat, shrink into tiny bodies with weak volume, or print opposing rejection tails',
      },
    },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: hasObserved
      ? {
          type: 'noul',
          instructions: {
            question: `Does ${obsRef} show complete aligned support for the ${dirWord} direction in ${candRef}?`,
            inspect: [obsRef, candRef],
            focus: 'Require available observed market readings to agree cleanly with the intended direction',
          },
          criteria: {
            true: `All observed market readings show intact complete bars with readings aligned strictly with the ${dirWord} arrow`,
            false:
              'Observed market readings show opposing readings, mixed signals, missing unavailable entries, or minute gaps',
          },
        }
      : {
          type: 'noul',
          instructions: {
            question: `In ${chartRef}, do the latest completed closes hold firmly on the ${favSide} side of the blue dashed line?`,
            inspect: [chartRef, legendRef],
            focus: 'Verify observed close placement away from the crimson stop line without guessing future moves',
          },
          criteria: {
            true: `Latest completed closes sit steadily on the ${favSide} side of the blue dashed line with clear space from the crimson stop`,
            false: `Latest completed closes sit on the ${advSide} side of the blue dashed line pressing toward the crimson dashed stop`,
          },
        },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, does the latest candle print an overextended vertical spike stalling with a rejection wick?`,
        inspect: hasObserved ? [chartRef, obsRef] : [chartRef],
      },
      criteria: {
        true: `Latest bar shows a ${spikeDesc} stretched far from preceding bodies on climactic volume`,
        false: 'Latest bar prints a modest controlled body near recent structure with balanced wicks',
      },
    },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: {
      type: 'noul',
      instructions: {
        question: `In ${chartRef}, do the latest completed candles show an active ${revBar} reversal against the ${dirWord} arrow?`,
        inspect: hasObserved ? [chartRef, obsRef] : [chartRef],
      },
      criteria: {
        true: `Recent completed bars print prominent ${revBar} bodies with long ${revTail} rejection tails pushing toward the crimson line`,
        false: `Recent completed bars hold calm balanced wicks moving steadily with the ${dirWord} arrow direction`,
      },
    },
    [V59_XENON_QUESTION_NAMES.brokenTape]: hasObserved
      ? {
          type: 'noul',
          instructions: {
            question: `Does the recent tape in ${chartRef} show severe print gaps given ${obsRef}?`,
            inspect: [chartRef, obsRef],
          },
          criteria: {
            true: `Missing candle slots, flat single-tick dashes, disjoint jumps, or gap markers in ${obsRef} dominate the window`,
            false: `Continuous candle bodies with steady volume fill the window while ${obsRef} marks bars complete`,
          },
        }
      : {
          type: 'noul',
          instructions: {
            question: `In ${chartRef}, do recent bars show severe missing prints across the visible window?`,
            inspect: [chartRef],
          },
          criteria: {
            true: 'Repeated missing candle slots, flat single-tick dashes, or isolated vertical jumps dominate the visible window',
            false: 'Continuous candle bodies with steady active volume bars fill the visible window',
          },
        },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how decisive is recent ${favColor} candle follow-through toward the emerald line?`,
        inspect: [chartRef, legendRef],
      },
      criteria: [
        {
          what: `Forceful ${revBar} candle pressing sharply toward the crimson dashed line`,
          examples: [`Full ${revBar} body engulfing the blue shaded span`],
        },
        {
          what: 'Stalled tiny doji bodies with opposing rejection tails showing weak push',
          examples: ['Spinning top candles pinned flat beside the blue dashed line'],
        },
        {
          what: `Modest single ${favBar} bar sitting inside overlapping neighboring shadows`,
          examples: [`Small ${favBar} body tucked inside the nearby wick range`],
        },
        {
          what: `Steady consecutive ${favBar} closes stepping cleanly toward the emerald line`,
          examples: [`Back-to-back ${favBar} bodies pressing away from the shaded span`],
        },
        {
          what: `Decisive full-body ${favBar} expansion accelerating on firm confirming volume`,
          examples: [`Strong ${favBar} bars expanding cleanly toward the emerald line with rising volume`],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.corridorClarity]: {
      type: 'score',
      instructions: {
        question: `In ${chartRef}, how clear is the visible price lane toward the emerald dashed line?`,
        inspect: [chartRef, legendRef],
        focus: 'Judge only whether prior candle congestion occupies the space toward the emerald dashed line',
      },
      criteria: [
        {
          what: 'Dense wall of prior candle bodies sitting immediately beside the blue dashed line',
          examples: ['Heavy congestion block occupying the entire visible lane'],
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
          what: 'Mostly open visual lane interrupted only by isolated thin wicks',
          examples: ['Clean vertical space with a stray single wick tip'],
        },
        {
          what: 'Completely open air with zero opposing bodies visible along the lane',
          examples: ['Uncontested whitespace spanning cleanly toward the emerald dashed line'],
        },
      ],
    },
    [V59_XENON_QUESTION_NAMES.tapeQuality]: hasObserved
      ? {
          type: 'score',
          instructions: {
            question: `How consistent are ${chartRef} price-volume bars with ${obsRef} for this ${dirWord} entry?`,
            inspect: [chartRef, obsRef, candRef],
          },
          criteria: [
            {
              what: `Broken gapped bars or ${obsRef} readings directly opposing the ${dirWord} chart signal`,
              examples: [`Sparse ticks alongside opposing markers across ${obsRef}`],
            },
            {
              what: `Thin choppy candles with uneven volume and mostly opposing ${obsRef} markers`,
              examples: [`Tiny erratic bodies while ${obsRef} leans against the ${dirWord} arrow`],
            },
            {
              what: `Mixed candle quality with flat volume or partially unavailable readings in ${obsRef}`,
              examples: [`Readable bars paired with split neutral or unavailable markers in ${obsRef}`],
            },
            {
              what: `Clean active price-volume bars broadly aligned with intact ${obsRef} readings`,
              examples: [`Steady ${favBar} bars with complete ${obsRef} markers supporting the ${dirWord} side`],
            },
            {
              what: `Crisp expanding directional volume with complete full agreement across ${obsRef}`,
              examples: [`Firm ${favBar} expansion backed by uniform volume and unanimous ${obsRef} agreement`],
            },
          ],
        }
      : {
          type: 'score',
          instructions: {
            question: `In ${chartRef}, how coherent is candle price-volume participation across the recent window?`,
            inspect: [chartRef],
          },
          criteria: [
            {
              what: 'Broken sparse prints with empty volume bars and flat single-tick dashes',
              examples: ['Isolated horizontal dashes separated by sudden vertical jumps and blank volume'],
            },
            {
              what: 'Erratic wide shadows paired with choppy uneven volume spikes',
              examples: ['Tiny bodies buried inside opposing wicks with sporadic tall volume bars'],
            },
            {
              what: 'Modest steady candle formation with quiet consistent volume participation',
              examples: ['Continuous small bodies with flat readable volume bars'],
            },
            {
              what: 'Clean continuous candlesticks paired with consistent active volume bars',
              examples: ['Orderly candle bodies moving smoothly alongside firm volume'],
            },
            {
              what: `Crisp full-body ${favBar} candles backed by expanding confirming volume`,
              examples: [`Distinct ${favBar} bodies stepping smoothly with rising volume histogram bars`],
            },
          ],
        },
  }
}

const freezeDeep = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
  }
  return value
}

const memoizedV60Questions = new Map<string, Record<string, V59XenonQuestion>>()
const buildV60Questions = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const key = `${side}:${evidenceMode}:${reverseChoice ? 'r' : 'f'}`
  const existing = memoizedV60Questions.get(key)
  if (existing !== undefined) return existing
  const built = buildV60QuestionsUncached(side, evidenceMode, reverseChoice)
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    built,
    {
      maxQuestions: 32,
      boxForbiddenDetail: 'v60 forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (issues.length > 0) {
    throw new Error(
      `Static v60 question template failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
    )
  }
  const frozen = freezeDeep(built)
  memoizedV60Questions.set(key, frozen)
  return frozen
}

/** Returns a frozen, jaggedness-linted V60 Xenon System One question map for the given direction and evidence mode. */
export const buildV60XenonQuestions = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice = false,
): Record<string, V59XenonQuestion> => buildV60Questions(side, evidenceMode, reverseChoice)

const computedV60Fingerprint = canonicalHashV1Result({
  schemaVersion: XENON_V60_QUESTION_SET_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  questionNames: V59_XENON_QUESTION_NAMES,
  choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
  variants: {
    LONG_CHART_ONLY: buildV60Questions('LONG', 'CHART_ONLY', false),
    SHORT_CHART_ONLY: buildV60Questions('SHORT', 'CHART_ONLY', false),
    LONG_CHART_WITH_OBSERVED_MARKET: buildV60Questions('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
    SHORT_CHART_WITH_OBSERVED_MARKET: buildV60Questions('SHORT', 'CHART_WITH_OBSERVED_MARKET', false),
  },
})
if (Result.isFailure(computedV60Fingerprint)) {
  throw new Error('Failed to compute canonical v60 Xenon question set fingerprint')
}
export const v60XenonQuestionSetFingerprint: string = computedV60Fingerprint.success

const valueReferencesObservedMarket = (value: unknown): boolean => {
  if (typeof value === 'string') return value.includes(OBSERVED_MARKET_STATE_PATH)
  if (Array.isArray(value)) return value.some(valueReferencesObservedMarket)
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some(valueReferencesObservedMarket)
  }
  return false
}

/**
 * Full TypeScript port of `lint_v59_xenon_jev_request` enforcing all `SINGLE_STAGE_JAGGEDNESS_RULES`,
 * zero `box` questions, verified `bayn_chart_image_<sha256>` asset binding, and companion
 * presence/identifiability Noul enforcement for every Choice question.
 */
export const lintV59XenonJevRequest = (request: unknown): readonly SingleStageJaggednessLintIssue[] => {
  const issues: SingleStageJaggednessLintIssue[] = []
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
  if (wireBytes > SINGLE_STAGE_MAX_WIRE_BYTES) {
    issues.push({
      code: 'payload',
      path: '$',
      detail: `Payload ${wireBytes} bytes exceeds ${SINGLE_STAGE_MAX_WIRE_BYTES}`,
    })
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
      if (!V59_CHART_ASSET_KEY_PATTERN.test(assetKey)) {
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
      if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
        issues.push({
          code: 'state_size',
          path: '$.state',
          detail: `State ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
        })
      }
      // Only the verified `bayn_chart_image_<sha256>` handle at exact path `$.state.chart` is exempt from
      // hash/numeric rules because `contract.ts` mandates that asset key and System One substitutes the PNG.
      checkSingleStageStateValue(
        stateObj,
        '$.state',
        issues,
        stateStrings,
        verifiedChartAssetKey === null ? null : { path: '$.state.chart', value: verifiedChartAssetKey },
      )
    }
    if (verifiedChartAssetKey !== null && stateObj['chart'] !== verifiedChartAssetKey) {
      issues.push({
        code: 'assets',
        path: '$.state.chart',
        detail: 'Asset key must match state.chart',
      })
    }
  }

  lintSingleStageQuestions(
    obj['questions'],
    {
      maxQuestions: 32,
      boxForbiddenDetail: 'v59 forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )

  const candidateObj =
    typeof state === 'object' && state !== null && !Array.isArray(state)
      ? (state as Record<string, unknown>)['candidate']
      : undefined
  const hasObservedMarket =
    typeof candidateObj === 'object' &&
    candidateObj !== null &&
    !Array.isArray(candidateObj) &&
    typeof (candidateObj as Record<string, unknown>)['observedMarket'] === 'object' &&
    (candidateObj as Record<string, unknown>)['observedMarket'] !== null &&
    !Array.isArray((candidateObj as Record<string, unknown>)['observedMarket'])
  if (!hasObservedMarket && typeof obj['questions'] === 'object' && obj['questions'] !== null) {
    for (const [name, rawQ] of Object.entries(obj['questions'] as Record<string, unknown>)) {
      if (valueReferencesObservedMarket(rawQ)) {
        issues.push({
          code: 'state_path',
          path: `$.questions.${name}`,
          detail: 'Question references candidate.observedMarket when state.candidate.observedMarket is absent',
        })
      }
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
  options?: { readonly includeWireOrder?: boolean },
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

    const prepared = yield* prepareJevRequest(decoded)
    const includeWireOrder = options?.includeWireOrder !== false
    // Preserve Choice option insertion order in wireBody so forward vs reversed probes never collide.
    const wireBody = includeWireOrder ? JSON.stringify(decoded) : ''
    const wireOrderHash = includeWireOrder
      ? yield* canonicalHashV1Result({ wireBody }).pipe(
          Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v59 wire payload', cause })),
        )
      : ''

    return {
      request: prepared.request as V59XenonJevRequest,
      requestHash: prepared.requestHash,
      canonicalHash: prepared.requestHash,
      policyHash: v59XenonJevPolicyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

/**
 * Compact internal builder for the runtime candidate path (`v59-xenon-candidate-request.ts`).
 * Skips redundant PNG re-decoding, static question template re-linting, and unused `wireBody` hashing,
 * while still enforcing schema, state jaggedness lint, `state.chart` binding, and `prepareJevRequest`.
 */
export const buildV59XenonJevRequestCompact = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly questionSet?: XenonQuestionSetVersion
}): Result.Result<
  {
    readonly request: V59XenonJevRequest
    readonly requestHash: string
    readonly assetKey: string
    readonly pngHash: string
  },
  JevContractError
> =>
  Result.gen(function* () {
    const questionSet = yield* parseQuestionSet(input.questionSet)
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildXenonCandidateState(input.features, assetKey)
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    const stateStrings = new Set<string>()
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
      return yield* Result.fail(
        new JevContractError({
          message: `${questionSet} Xenon Jev state ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
        }),
      )
    }
    checkSingleStageStateValue(state, '$.state', stateIssues, stateStrings, {
      path: '$.state.chart',
      value: assetKey,
    })
    if (state.chart !== assetKey) {
      stateIssues.push({ code: 'assets', path: '$.state.chart', detail: 'Asset key must match state.chart' })
    }
    if (stateIssues.length > 0) {
      return yield* Result.fail(
        new JevContractError({
          message: `${questionSet} Xenon Jev request failed jaggedness lint: ${stateIssues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    const questions =
      questionSet === 'v60'
        ? buildV60Questions(input.features.side, resolveXenonV60EvidenceMode(state.candidate), false)
        : buildV59Questions(input.features.side, false)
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
    const wireBytes = Buffer.byteLength(JSON.stringify(rawRequest), 'utf8')
    if (wireBytes > SINGLE_STAGE_MAX_WIRE_BYTES) {
      return yield* Result.fail(
        new JevContractError({
          message: `${questionSet} Xenon Jev payload ${wireBytes} bytes exceeds ${SINGLE_STAGE_MAX_WIRE_BYTES}`,
        }),
      )
    }
    const prepared = yield* prepareJevRequest(rawRequest)
    return {
      request: prepared.request as V59XenonJevRequest,
      requestHash: prepared.requestHash,
      assetKey,
      pngHash,
    }
  })

/**
 * Builds the single-stage Xenon -> `jev-1.16.0` System One request:
 * - 12 questions (`7 noul`, `2 choice`, `3 score`, `0 box`)
 * - Pure categorical `XenonJevCandidateState` (zero raw numbers/hashes/macro noise)
 * - Verified `bayn_chart_image_<sha256>` PNG asset compatible with `JevClient.evaluate`
 */
export const buildV59XenonJevRequest = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly reverseChoiceOptions?: boolean
  readonly questionSet?: XenonQuestionSetVersion
}): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const questionSet = yield* parseQuestionSet(input.questionSet)
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildXenonCandidateState(input.features, assetKey)
    const questions =
      questionSet === 'v60'
        ? buildV60Questions(
            input.features.side,
            resolveXenonV60EvidenceMode(state.candidate),
            input.reverseChoiceOptions === true,
          )
        : buildV59Questions(input.features.side, input.reverseChoiceOptions === true)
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
): Result.Result<PreparedV59XenonJevRequest, JevContractError> => {
  const assetKey = request.state.chart
  const pngHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
  return finalizeV59Request(
    {
      model: request.model,
      state: request.state,
      questions: reverseChoiceQuestions(request.questions),
      assets: request.assets,
    },
    assetKey,
    pngHash,
  )
}

export type V59ChoiceQuestionInvarianceReport = SingleStageChoiceQuestionInvarianceReport
export type V59ChoiceOrderInvarianceReport = SingleStageChoiceOrderInvarianceReport

export const evaluateV59ChoiceOrderInvariance = (
  request: V59XenonJevRequest,
  forwardResponse: V59XenonJevResponse,
  reversedResponse: V59XenonJevResponse,
  maxAllowedDrift: number = v59XenonJevPolicy.choiceOrderDriftMaxAllowed,
): Result.Result<V59ChoiceOrderInvarianceReport, JevContractError> =>
  evaluateSingleStageAllChoiceOrderInvariance(request, forwardResponse, reversedResponse, maxAllowedDrift, {
    roundDriftToMicros: true,
    tolerance: 1e-12,
  })

export const decodeV59JevResponse = (
  request: V59XenonJevRequest,
  input: unknown,
): Result.Result<V59XenonJevResponse, JevContractError> => decodeSingleStageJevResponse(request, input, 'v59')
