import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { strictParseOptions } from '../schemas'
import { readVerifiedRenderedChartPng, type RenderedAnnotatedChart } from './annotated-chart-renderer'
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
  v59XenonJevCompletePolicyHash,
  type XenonChartScaleLayout,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonJevCandidateState,
} from './v59-xenon-features'
import {
  MarketContextWithBenchmarkTechnicalSchema,
  UNAVAILABLE_MARKET_CONTEXT,
  UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL,
  isMarketContextWithBenchmarkTechnical,
  type XenonMarketContextWithBenchmarkTechnical,
} from './xenon-market-context'
import { ObservedMarketSchema, type ObservedMarket } from './xenon-observed-market'
import { UNAVAILABLE_PEER_CONTEXT } from './xenon-peer-context'
import { TaSignalsContextSchema, UNAVAILABLE_TA_SIGNALS_CONTEXT, type XenonTaSignalsContext } from './xenon-ta-signals'
import { WebullTapeContextSchema } from './xenon-webull-tape'
import {
  UNAVAILABLE_TAPE_CONTEXT,
  UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
  isTapeContextWithOrderFlow,
} from './xenon-tape-context'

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

export type V59XenonQuestionName = (typeof V59_XENON_QUESTION_NAMES)[keyof typeof V59_XENON_QUESTION_NAMES]

/**
 * Exhaustive, pairwise-disjoint mapping from every compact `candidate.observedMarket` field (27/27,
 * covering all 14 `dorvud.technical-indicators-1m.v2` values plus price-window, quote, and volume context)
 * to its single owning System One question in `v60_order_flow`.
 */
export const V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER: Readonly<Record<keyof ObservedMarket, V59XenonQuestionName>> =
  Object.freeze({
    minuteBars: V59_XENON_QUESTION_NAMES.brokenTape,
    technicalAvailability: V59_XENON_QUESTION_NAMES.brokenTape,
    closeVsFastEma: V59_XENON_QUESTION_NAMES.favorableExcursion,
    closeVsSlowEma: V59_XENON_QUESTION_NAMES.favorableExcursion,
    fastVsSlowEma: V59_XENON_QUESTION_NAMES.favorableExcursion,
    macdLevel: V59_XENON_QUESTION_NAMES.favorableExcursion,
    macdVsSignal: V59_XENON_QUESTION_NAMES.favorableExcursion,
    macdHistogram: V59_XENON_QUESTION_NAMES.favorableExcursion,
    closeVsFiveMinuteWeightedClose: V59_XENON_QUESTION_NAMES.favorableExcursion,
    closeVsSessionWeightedClose: V59_XENON_QUESTION_NAMES.favorableExcursion,
    closeVsFiveMinuteVwap: V59_XENON_QUESTION_NAMES.vwapPosture,
    closeVsSessionVwap: V59_XENON_QUESTION_NAMES.vwapPosture,
    fiveMinuteVsSessionVwap: V59_XENON_QUESTION_NAMES.vwapPosture,
    rsiRegime: V59_XENON_QUESTION_NAMES.exhaustionChase,
    closeVsBollingerBands: V59_XENON_QUESTION_NAMES.exhaustionChase,
    sessionRangeLocation: V59_XENON_QUESTION_NAMES.exhaustionChase,
    bollingerBandwidth: V59_XENON_QUESTION_NAMES.tapeRegime,
    realizedVolatility: V59_XENON_QUESTION_NAMES.tapeRegime,
    lookbackPathEfficiency: V59_XENON_QUESTION_NAMES.tapeRegime,
    recentFiveMinuteReturn: V59_XENON_QUESTION_NAMES.catalystConfirmed,
    lookbackReturn: V59_XENON_QUESTION_NAMES.catalystConfirmed,
    quoteVsLastClose: V59_XENON_QUESTION_NAMES.catalystConfirmed,
    observedSpread: V59_XENON_QUESTION_NAMES.tapeQuality,
    executionSideDepth: V59_XENON_QUESTION_NAMES.tapeQuality,
    quoteDepthBalance: V59_XENON_QUESTION_NAMES.tapeQuality,
    fiveMinuteVsEarlierTodayShareVolume: V59_XENON_QUESTION_NAMES.tapeQuality,
    sessionVsHistoricalDollarVolume: V59_XENON_QUESTION_NAMES.tapeQuality,
  })

export const V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES: readonly V59XenonQuestionName[] = Object.freeze(
  Array.from(new Set(Object.values(V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER))),
)
const V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_SET: ReadonlySet<string> = new Set(
  V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES,
)

/**
 * Exhaustive, pairwise-disjoint mapping from every `candidate.marketContext` field (7/7)
 * in `v60_order_flow` to its single owning System One question. Webull cross-venue checks and
 * `#17779` opening context stay on `adverseReversal`, while SPY benchmark regime and session VWAP
 * alignment belong to `catalystConfirmed` to prevent double votes.
 */
export const V60_ORDER_FLOW_MARKET_CONTEXT_FIELD_OWNER: Readonly<
  Record<keyof XenonMarketContextWithBenchmarkTechnical, V59XenonQuestionName>
> = Object.freeze({
  webullBarDirection: V59_XENON_QUESTION_NAMES.adverseReversal,
  webullCloseVsIex: V59_XENON_QUESTION_NAMES.adverseReversal,
  webullBarAgreement: V59_XENON_QUESTION_NAMES.adverseReversal,
  overnightVsPriorIntraday: V59_XENON_QUESTION_NAMES.adverseReversal,
  benchmarkRegime: V59_XENON_QUESTION_NAMES.catalystConfirmed,
  benchmarkSessionVwapDirection: V59_XENON_QUESTION_NAMES.catalystConfirmed,
  candidateVsBenchmarkVwapAlignment: V59_XENON_QUESTION_NAMES.catalystConfirmed,
})

export const V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_NAMES: readonly V59XenonQuestionName[] = Object.freeze(
  Array.from(new Set(Object.values(V60_ORDER_FLOW_MARKET_CONTEXT_FIELD_OWNER))),
)
const V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_SET: ReadonlySet<string> = new Set(
  V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_NAMES,
)

/**
 * Exhaustive, pairwise-disjoint mapping from every compact `candidate.taSignals` field (7/7,
 * covering optional `PT1S` timing context and freshest eligible `PT1S`/`PT1M` end-depth balance
 * with its reported cadence) to its single owning System One question in `v60_order_flow`.
 */
export const V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER: Readonly<
  Record<keyof XenonTaSignalsContext, V59XenonQuestionName>
> = Object.freeze({
  secondFiveMinuteVwapPosture: V59_XENON_QUESTION_NAMES.vwapPosture,
  secondSessionVwapPosture: V59_XENON_QUESTION_NAMES.vwapPosture,
  secondTrendConfirmation: V59_XENON_QUESTION_NAMES.favorableExcursion,
  secondOscillatorPosture: V59_XENON_QUESTION_NAMES.exhaustionChase,
  secondVolatilityState: V59_XENON_QUESTION_NAMES.tapeRegime,
  endDepthBalance: V59_XENON_QUESTION_NAMES.tapeQuality,
  endDepthCadence: V59_XENON_QUESTION_NAMES.tapeQuality,
})

export const V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES: readonly V59XenonQuestionName[] = Object.freeze(
  Array.from(new Set(Object.values(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER))),
)
const V60_ORDER_FLOW_TA_SIGNALS_QUESTION_SET: ReadonlySet<string> = new Set(V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES)

export const XENON_QUESTION_SET_VERSIONS = Object.freeze(['v59', 'v60', 'v60_order_flow'] as const)
export type XenonQuestionSetVersion = (typeof XENON_QUESTION_SET_VERSIONS)[number]
export const XenonQuestionSetVersionSchema = Schema.Literals(XENON_QUESTION_SET_VERSIONS)

export const XENON_V60_EVIDENCE_MODES = Object.freeze(['CHART_ONLY', 'CHART_WITH_OBSERVED_MARKET'] as const)
export type XenonV60EvidenceMode = (typeof XENON_V60_EVIDENCE_MODES)[number]

export const XENON_V60_QUESTION_SET_SCHEMA_VERSION = 'bayn.xenon-jev-v60-questions.v1' as const
export const XENON_V60_ORDER_FLOW_QUESTION_SET_SCHEMA_VERSION = 'bayn.xenon-jev-v60-order-flow-questions.v1' as const
const OBSERVED_MARKET_STATE_PATH = '`candidate.observedMarket`'
const MARKET_CONTEXT_STATE_PATH = '`candidate.marketContext`'
const TA_SIGNALS_STATE_PATH = '`candidate.taSignals`'

export const resolveXenonQuestionSetVersion = (protocol?: {
  readonly schemaVersion: string
}): XenonQuestionSetVersion =>
  protocol?.schemaVersion === 'bayn.jev.protocol.v60' || protocol?.schemaVersion === 'bayn.jev.protocol.v61'
    ? 'v60'
    : 'v59'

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
  const frozen = freezeDeep(built)
  memoizedV59Questions.set(key, frozen)
  return frozen
}

/** Returns a frozen, jaggedness-linted V59 Xenon System One question map for the given direction. */
export const buildV59XenonQuestions = (side: XenonDirection, reverseChoice = false): Record<string, V59XenonQuestion> =>
  buildV59Questions(side, reverseChoice)

const buildV60QuestionsUncached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const chart = '`chart`'
  const observed = OBSERVED_MARKET_STATE_PATH
  const tape = '`candidate.tapeContext`'
  const market = '`candidate.marketContext`'
  const peers = '`candidate.peerContext`'
  const withReadings = evidenceMode === 'CHART_WITH_OBSERVED_MARKET'
  const direction = side === 'LONG' ? 'upward' : 'downward'
  const favorable = side === 'LONG' ? 'upper' : 'lower'
  const opposing = side === 'LONG' ? 'red bearish' : 'green bullish'
  const names = V59_XENON_QUESTION_NAMES
  // Keep the visual confirmation, regime, VWAP and exhaustion questions stable.
  const questions = buildV59QuestionsUncached(side, reverseChoice)
  questions[names.favorableExcursion] = {
    type: 'noul',
    instructions: withReadings
      ? {
          question: `Does the current move in ${chart} show sustained ${direction} momentum in ${observed}?`,
          inspect: [chart, observed],
          focus:
            'Use available moving averages, MACD, RSI, price bands, VWAP, weighted closes, ignoring warming, missing, gap readings.',
        }
      : {
          question: `Do recent candle bodies in ${chart} hold the ${favorable} side of the blue dashed line?`,
          inspect: [chart],
        },
    criteria: {
      true: `Successive closes hold the ${favorable} side with continued ${direction} progress`,
      false: `Prominent ${opposing} bodies reverse the move through the blue dashed line`,
    },
  }
  questions[names.tapeQuality] = {
    type: 'score',
    instructions: withReadings
      ? {
          question: `How strong is trading participation in ${chart} given ${tape} with ${observed}?`,
          inspect: [chart, tape, observed],
          focus: 'Use available volume, spread, executable depth, recent prints.',
        }
      : {
          question: `How sustained is trading participation in the recent volume bars of ${chart}?`,
          inspect: [chart],
        },
    criteria: [
      { what: 'Almost no participation', examples: ['Isolated prints amid empty volume bars'] },
      { what: 'Thin sporadic participation', examples: ['Widely spaced bursts with quiet stretches'] },
      { what: 'Mixed participation', examples: ['Ordinary volume interspersed with quieter bars'] },
      { what: 'Steady participation', examples: ['Continuous prints on several substantial volume bars'] },
      { what: 'Strong sustained participation', examples: ['Consecutive high volume bars throughout the move'] },
    ],
  }
  if (!withReadings) return questions
  questions[names.brokenTape] = {
    type: 'noul',
    instructions: {
      question: `Do recent completed bars in ${chart} show severe gaps in trading activity?`,
      inspect: [chart, observed],
      focus: `Use minute coverage in ${observed}, excluding the session boundary, ignoring warming indicators.`,
    },
    criteria: {
      true: 'Repeated empty intervals separate isolated price jumps with sparse prints',
      false: 'Price bars continue through the session with regular prints',
    },
  }
  questions[names.adverseReversal] = {
    type: 'noul',
    instructions: {
      question: `Is the ${direction} move visibly reversing in ${chart}?`,
      inspect: [chart, market],
      focus: `Use an available Webull bar in ${market} for corroboration without treating benchmark headwinds alone as a reversal.`,
    },
    criteria: {
      true: `Strong ${opposing} bodies engulf recent progress with rejection wicks`,
      false: 'Recent closes hold the move despite brief opposing wicks',
    },
  }
  questions[names.directionalConviction] = {
    type: 'score',
    instructions: {
      question: `How strong is the candidate's own ${direction} follow-through in ${chart} relative to ${peers}?`,
      inspect: [chart, peers],
      focus:
        'Weigh group leadership against peer reversals only with full coverage, otherwise use visible candles alone.',
    },
    criteria: [
      { what: 'The move has reversed', examples: [`Large ${opposing} bodies erase progress`] },
      { what: 'Weak follow-through', examples: ['A lagging passenger stalls as its group turns'] },
      { what: 'Mixed follow-through', examples: ['Overlapping candles drift with the group'] },
      { what: 'Firm follow-through', examples: ['Successive directional closes keep pace with confirming peers'] },
      { what: 'Distinct leadership', examples: ['Clean directional closes persist while peers stall'] },
    ],
  }
  return questions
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

export const v60XenonJevPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    schemaVersion: 'bayn.xenon-v60-jev-policy.v1',
    scoring: v59XenonJevCompletePolicyHash,
    questions: v60XenonQuestionSetFingerprint,
    chart: 'ELAPSED_MINUTES_WITH_SESSION_BREAK',
    choice: 'IDENTIFIABLE_ADVERSE_MASS',
    admission: 'CORE_AND_LOWER_TAIL_VETO',
    priority: 'ROLLING_COMPOSITE_QUALITY',
  }),
)

const buildV60OrderFlowQuestionsUncached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const chart = '`chart`'
  const candRef = '`candidate`'
  const observed = OBSERVED_MARKET_STATE_PATH
  const market = MARKET_CONTEXT_STATE_PATH
  const taSignals = TA_SIGNALS_STATE_PATH
  const tape = '`candidate.tapeContext`'
  const dirPhrase = side === 'LONG' ? 'upward long' : 'downward short'
  const direction = side === 'LONG' ? 'upward' : 'downward'
  const names = V59_XENON_QUESTION_NAMES
  const questions = buildV60QuestionsUncached(side, evidenceMode, reverseChoice)
  if (side === 'SHORT') {
    const regime = questions[names.tapeRegime]
    if (regime?.type === 'choice' && regime.criteria['orderly_directional'] !== undefined) {
      questions[names.tapeRegime] = {
        ...regime,
        criteria: {
          ...regime.criteria,
          orderly_directional: {
            ...regime.criteria['orderly_directional'],
            examples: ['Series of crisp red bodies stepping steadily downward with mild bounces'],
          },
        },
      }
    }
    const exhaustion = questions[names.exhaustionChase]
    if (exhaustion?.type === 'noul') {
      questions[names.exhaustionChase] = {
        ...exhaustion,
        criteria: {
          ...exhaustion.criteria,
          true: 'Latest candle displays an oversized climactic vertical drop with stalling wicks near opposing lows',
        },
      }
    }
  }
  if (evidenceMode === 'CHART_WITH_OBSERVED_MARKET') {
    const reversal = questions[names.adverseReversal]
    if (reversal?.type === 'noul') {
      questions[names.adverseReversal] = {
        ...reversal,
        instructions: {
          ...reversal.instructions,
          focus: `Use available Webull bar in ${market} for corroboration, treating overnight versus prior intraday returns as opening context only, excluding SPY benchmark regime, session VWAP fields.`,
        },
      }
    }
    const regimeQ = questions[names.tapeRegime]
    if (regimeQ?.type === 'choice') {
      questions[names.tapeRegime] = {
        ...regimeQ,
        instructions: {
          question: `Which tape regime best fits the latest completed candles in ${chart} given ${observed}?`,
          inspect: [chart, observed, taSignals],
          focus: `Use available band width, realized volatility, path efficiency, fresh subminute volatility in ${taSignals}, treating warming, gap, unavailable readings as unknown.`,
        },
      }
    }
    const vwapQ = questions[names.vwapPosture]
    if (vwapQ?.type === 'choice') {
      questions[names.vwapPosture] = {
        ...vwapQ,
        instructions: {
          question: `Which VWAP posture best fits the latest candles relative to the amber curve in ${chart} given ${observed}?`,
          inspect: [chart, candRef, observed, taSignals],
          focus: `Use available short-window VWAP, session VWAP posture in ${observed}, optional subminute VWAP posture in ${taSignals}, treating missing, warming, zero-volume, gap readings as unknown.`,
        },
      }
    }
    const catalystQ = questions[names.catalystConfirmed]
    if (catalystQ?.type === 'noul') {
      questions[names.catalystConfirmed] = {
        ...catalystQ,
        instructions: {
          question: `In ${chart}, do the latest completed candles confirm the ${dirPhrase} sleeve thesis in ${candRef} given ${observed}?`,
          inspect: [chart, candRef, observed, market],
          focus: `Use available recent return, lookback return, latest quote relative to close, available SPY benchmark regime, session VWAP alignment in ${market} excluding Webull fields, treating warming, gap, unavailable readings as unknown.`,
        },
      }
    }
    const excursionQ = questions[names.favorableExcursion]
    if (excursionQ?.type === 'noul') {
      questions[names.favorableExcursion] = {
        ...excursionQ,
        instructions: {
          question: `Does the current move in ${chart} show sustained ${direction} momentum in ${observed}?`,
          inspect: [chart, observed, taSignals],
          focus: `Use available moving averages, MACD trend, weighted closes, optional subminute trend confirmation in ${taSignals}, treating warming, zero-volume, gap, unavailable readings as unknown.`,
        },
      }
    }
    const exhaustionQ = questions[names.exhaustionChase]
    if (exhaustionQ?.type === 'noul') {
      questions[names.exhaustionChase] = {
        ...exhaustionQ,
        instructions: {
          question: `In ${chart}, is this ${dirPhrase} entry chasing an exhausted vertical move given ${observed}?`,
          inspect: [chart, observed, taSignals],
          focus: `Use available RSI stretch, Bollinger band position, session range extreme, optional subminute oscillator posture in ${taSignals}, treating warming, gap, unavailable readings as unknown.`,
        },
      }
    }
    const brokenTapeQ = questions[names.brokenTape]
    if (brokenTapeQ?.type === 'noul') {
      questions[names.brokenTape] = {
        ...brokenTapeQ,
        instructions: {
          ...brokenTapeQ.instructions,
          focus: `Use minute bar coverage in ${observed}, excluding session boundaries, ignoring warming, partial, missing indicator availability.`,
        },
      }
    }
    questions[names.tapeQuality] = {
      type: 'score',
      instructions: {
        question: `How strong is trading participation in ${chart} given ${tape} with ${observed}?`,
        inspect: [chart, tape, observed, taSignals],
        focus: `Weigh available recent share volume, session dollar volume, spread, executable depth, quote depth balance, static end-depth balance with its reported cadence in ${taSignals}, distinct sampled venue order flow as partial context, treating missing flow as unknown, print placement as descriptive.`,
      },
      criteria: [
        { what: 'Almost no participation', examples: ['Isolated prints amid empty volume bars'] },
        { what: 'Thin sporadic participation', examples: ['Widely spaced bursts with quiet stretches'] },
        { what: 'Mixed participation', examples: ['Ordinary volume interspersed with quieter bars'] },
        { what: 'Steady participation', examples: ['Continuous prints on several substantial volume bars'] },
        { what: 'Strong sustained participation', examples: ['Consecutive high volume bars throughout the move'] },
      ],
    }
  }
  return questions
}

const candidatePaths = ['observedMarket', 'tapeContext', 'marketContext', 'peerContext', 'taSignals'] as const
const referencesPath = (value: unknown, path: string): boolean => {
  if (typeof value === 'string') return value.includes(path)
  return typeof value === 'object' && value !== null && Object.values(value).some((item) => referencesPath(item, path))
}

const lintObservedMarketGrounding = (
  questions: Readonly<Record<string, unknown>>,
  checkStaticMap: boolean,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (checkStaticMap) {
    for (const fieldKey of Object.keys(ObservedMarketSchema.fields)) {
      if (!Object.hasOwn(V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER, fieldKey)) {
        issues.push({
          code: 'observed_market_grounding',
          path: `$.observedMarket.${fieldKey}`,
          detail: `ObservedMarket field ${fieldKey} lacks an owning v60_order_flow question`,
        })
      }
    }
  }
  for (const owner of V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES) {
    const rawQ = questions[owner]
    const inst =
      typeof rawQ === 'object' && rawQ !== null && !Array.isArray(rawQ)
        ? (rawQ as Record<string, unknown>)['instructions']
        : undefined
    const instObj =
      typeof inst === 'object' && inst !== null && !Array.isArray(inst) ? (inst as Record<string, unknown>) : undefined
    const inspect = instObj !== undefined && Array.isArray(instObj['inspect']) ? instObj['inspect'] : []
    const focus = instObj !== undefined && typeof instObj['focus'] === 'string' ? instObj['focus'].trim() : ''
    if (!inspect.includes(OBSERVED_MARKET_STATE_PATH) || focus.length === 0) {
      issues.push({
        code: 'observed_market_grounding',
        path: `$.questions.${owner}`,
        detail: `v60_order_flow owner ${owner} must inspect ${OBSERVED_MARKET_STATE_PATH} with non-empty focus`,
      })
    }
  }
  for (const [name, rawQ] of Object.entries(questions)) {
    if (V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_SET.has(name)) continue
    if (referencesPath(rawQ, OBSERVED_MARKET_STATE_PATH)) {
      issues.push({
        code: 'observed_market_overlap',
        path: `$.questions.${name}`,
        detail: `Non-owning v60_order_flow question ${name} must not reference ${OBSERVED_MARKET_STATE_PATH}`,
      })
    }
  }
}

const lintMarketContextGrounding = (
  questions: Readonly<Record<string, unknown>>,
  checkStaticMap: boolean,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (checkStaticMap) {
    for (const fieldKey of Object.keys(MarketContextWithBenchmarkTechnicalSchema.fields)) {
      if (!Object.hasOwn(V60_ORDER_FLOW_MARKET_CONTEXT_FIELD_OWNER, fieldKey)) {
        issues.push({
          code: 'market_context_grounding',
          path: `$.marketContext.${fieldKey}`,
          detail: `MarketContext field ${fieldKey} lacks an owning v60_order_flow question`,
        })
      }
    }
  }
  for (const owner of V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_NAMES) {
    const rawQ = questions[owner]
    const inst =
      typeof rawQ === 'object' && rawQ !== null && !Array.isArray(rawQ)
        ? (rawQ as Record<string, unknown>)['instructions']
        : undefined
    const instObj =
      typeof inst === 'object' && inst !== null && !Array.isArray(inst) ? (inst as Record<string, unknown>) : undefined
    const inspect = instObj !== undefined && Array.isArray(instObj['inspect']) ? instObj['inspect'] : []
    const focus = instObj !== undefined && typeof instObj['focus'] === 'string' ? instObj['focus'].trim() : ''
    if (!inspect.includes(MARKET_CONTEXT_STATE_PATH) || focus.length === 0) {
      issues.push({
        code: 'market_context_grounding',
        path: `$.questions.${owner}`,
        detail: `v60_order_flow owner ${owner} must inspect ${MARKET_CONTEXT_STATE_PATH} with non-empty focus`,
      })
    }
  }
  for (const [name, rawQ] of Object.entries(questions)) {
    if (V60_ORDER_FLOW_MARKET_CONTEXT_QUESTION_SET.has(name)) continue
    if (referencesPath(rawQ, MARKET_CONTEXT_STATE_PATH)) {
      issues.push({
        code: 'market_context_overlap',
        path: `$.questions.${name}`,
        detail: `Non-owning v60_order_flow question ${name} must not reference ${MARKET_CONTEXT_STATE_PATH}`,
      })
    }
  }
}

const lintTaSignalsGrounding = (
  questions: Readonly<Record<string, unknown>>,
  checkStaticMap: boolean,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (checkStaticMap) {
    for (const fieldKey of Object.keys(TaSignalsContextSchema.fields)) {
      if (!Object.hasOwn(V60_ORDER_FLOW_TA_SIGNALS_FIELD_OWNER, fieldKey)) {
        issues.push({
          code: 'ta_signals_grounding',
          path: `$.taSignals.${fieldKey}`,
          detail: `TaSignals field ${fieldKey} lacks an owning v60_order_flow question`,
        })
      }
    }
  }
  for (const owner of V60_ORDER_FLOW_TA_SIGNALS_QUESTION_NAMES) {
    const rawQ = questions[owner]
    const inst =
      typeof rawQ === 'object' && rawQ !== null && !Array.isArray(rawQ)
        ? (rawQ as Record<string, unknown>)['instructions']
        : undefined
    const instObj =
      typeof inst === 'object' && inst !== null && !Array.isArray(inst) ? (inst as Record<string, unknown>) : undefined
    const inspect = instObj !== undefined && Array.isArray(instObj['inspect']) ? instObj['inspect'] : []
    const focus = instObj !== undefined && typeof instObj['focus'] === 'string' ? instObj['focus'].trim() : ''
    if (!inspect.includes(TA_SIGNALS_STATE_PATH) || focus.length === 0) {
      issues.push({
        code: 'ta_signals_grounding',
        path: `$.questions.${owner}`,
        detail: `v60_order_flow owner ${owner} must inspect ${TA_SIGNALS_STATE_PATH} with non-empty focus`,
      })
    }
  }
  for (const [name, rawQ] of Object.entries(questions)) {
    if (V60_ORDER_FLOW_TA_SIGNALS_QUESTION_SET.has(name)) continue
    if (referencesPath(rawQ, TA_SIGNALS_STATE_PATH)) {
      issues.push({
        code: 'ta_signals_overlap',
        path: `$.questions.${name}`,
        detail: `Non-owning v60_order_flow question ${name} must not reference ${TA_SIGNALS_STATE_PATH}`,
      })
    }
  }
}

const memoizedV60OrderFlowQuestions = new Map<string, Record<string, V59XenonQuestion>>()
const buildV60OrderFlowQuestionsCached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const key = `${side}:${evidenceMode}:${reverseChoice ? 'r' : 'f'}`
  const existing = memoizedV60OrderFlowQuestions.get(key)
  if (existing !== undefined) return existing
  const built = buildV60OrderFlowQuestionsUncached(side, evidenceMode, reverseChoice)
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
  if (evidenceMode === 'CHART_WITH_OBSERVED_MARKET') {
    lintObservedMarketGrounding(built, true, issues)
    lintMarketContextGrounding(built, true, issues)
    lintTaSignalsGrounding(built, true, issues)
  }
  if (issues.length > 0) {
    throw new Error(
      `Static v60_order_flow question template failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
    )
  }
  const frozen = freezeDeep(built)
  memoizedV60OrderFlowQuestions.set(key, frozen)
  return frozen
}

export const buildV60OrderFlowXenonQuestions = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice = false,
): Record<string, V59XenonQuestion> => buildV60OrderFlowQuestionsCached(side, evidenceMode, reverseChoice)

const computedV60OrderFlowFingerprint = canonicalHashV1Result({
  schemaVersion: XENON_V60_ORDER_FLOW_QUESTION_SET_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  questionNames: V59_XENON_QUESTION_NAMES,
  choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
  variants: {
    LONG_CHART_ONLY: buildV60OrderFlowQuestionsCached('LONG', 'CHART_ONLY', false),
    SHORT_CHART_ONLY: buildV60OrderFlowQuestionsCached('SHORT', 'CHART_ONLY', false),
    LONG_CHART_WITH_OBSERVED_MARKET: buildV60OrderFlowQuestionsCached('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
    SHORT_CHART_WITH_OBSERVED_MARKET: buildV60OrderFlowQuestionsCached('SHORT', 'CHART_WITH_OBSERVED_MARKET', false),
  },
})
if (Result.isFailure(computedV60OrderFlowFingerprint)) {
  throw new Error('Failed to compute canonical v60_order_flow Xenon question set fingerprint')
}
export const v60OrderFlowXenonQuestionSetFingerprint: string = computedV60OrderFlowFingerprint.success

export const v60OrderFlowXenonJevPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    schemaVersion: 'bayn.xenon-v60-order-flow-jev-policy.v1',
    scoring: v59XenonJevCompletePolicyHash,
    questions: v60OrderFlowXenonQuestionSetFingerprint,
    chart: 'ELAPSED_MINUTES_WITH_SESSION_BREAK',
    choice: 'IDENTIFIABLE_ADVERSE_MASS',
    admission: 'CORE_AND_LOWER_TAIL_VETO',
    priority: 'ROLLING_COMPOSITE_QUALITY',
    orderFlow: 'COMPLETED_5S_SAMPLED_TAPE_EVIDENCE_V1',
    taSignals: 'OPTIONAL_PT1S_PT1M_TA_SIGNALS_END_DEPTH_V2',
  }),
)

const isTaSignalsContext = Schema.is(TaSignalsContextSchema)
const isWebullTapeContext = Schema.is(WebullTapeContextSchema)

const isOrderFlowCandidateRecord = (candidate: Record<string, unknown>): boolean => {
  if (candidate['sleeveFamily'] === 'OPENING_MOMENTUM_PAIR') return true
  if (typeof candidate['taSignals'] === 'object' && candidate['taSignals'] !== null) return true
  const tape = candidate['tapeContext']
  if (typeof tape === 'object' && tape !== null && !Array.isArray(tape) && 'sampledQuoteFlowCoverage' in tape) {
    return true
  }
  const market = candidate['marketContext']
  return (
    typeof market === 'object' && market !== null && !Array.isArray(market) && 'benchmarkSessionVwapDirection' in market
  )
}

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
    const rawLegend = stateObj['legend']
    if (typeof rawLegend === 'object' && rawLegend !== null && !Array.isArray(rawLegend)) {
      const legendObj = rawLegend as Record<string, unknown>
      if ((legendObj['price_scale_layout'] === undefined) !== (legendObj['right_bracket_inset'] === undefined)) {
        issues.push({
          code: 'legend_scale',
          path: '$.state.legend',
          detail: 'Split-scale legend requires both price_scale_layout and right_bracket_inset together',
        })
      }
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
  const candidate =
    typeof candidateObj === 'object' && candidateObj !== null ? (candidateObj as Record<string, unknown>) : {}
  if (typeof obj['questions'] === 'object' && obj['questions'] !== null && !Array.isArray(obj['questions'])) {
    const questionsObj = obj['questions'] as Record<string, unknown>
    for (const field of candidatePaths) {
      const value = candidate[field]
      const token = '`candidate.' + field + '`'
      const hasObject = typeof value === 'object' && value !== null && !Array.isArray(value)
      for (const [name, rawQ] of Object.entries(questionsObj)) {
        if (!hasObject && referencesPath(rawQ, token)) {
          issues.push({
            code: 'state_path',
            path: '$.questions.' + name,
            detail: 'Question references candidate.' + field + ' when state.candidate.' + field + ' is absent',
          })
        }
        const inst =
          typeof rawQ === 'object' && rawQ !== null && !Array.isArray(rawQ)
            ? (rawQ as Record<string, unknown>)['instructions']
            : undefined
        if (typeof inst !== 'object' || inst === null || Array.isArray(inst)) continue
        const instObj = inst as Record<string, unknown>
        const textMentions =
          (typeof instObj['question'] === 'string' && instObj['question'].includes(token)) ||
          (typeof instObj['focus'] === 'string' && instObj['focus'].includes(token))
        if (textMentions && (!Array.isArray(instObj['inspect']) || !instObj['inspect'].includes(token))) {
          issues.push({
            code: 'inspect_path',
            path: '$.questions.' + name,
            detail: 'Question text cites ' + token + ' without listing it in instructions.inspect',
          })
        }
      }
    }
    const observed = candidate['observedMarket']
    const hasObserved = typeof observed === 'object' && observed !== null && !Array.isArray(observed)
    if (candidate['taSignals'] !== undefined && !isTaSignalsContext(candidate['taSignals'])) {
      issues.push({
        code: 'ta_signals_state',
        path: '$.state.candidate.taSignals',
        detail: 'Invalid taSignals context or end-depth cadence/balance mismatch',
      })
    }
    if (candidate['webullTape'] !== undefined && !isWebullTapeContext(candidate['webullTape'])) {
      issues.push({
        code: 'webull_tape_state',
        path: '$.state.candidate.webullTape',
        detail: 'Invalid webullTape context or coverage/aggressor mismatch',
      })
    }
    if (hasObserved && isOrderFlowCandidateRecord(candidate)) {
      lintObservedMarketGrounding(questionsObj, false, issues)
      lintMarketContextGrounding(questionsObj, false, issues)
      lintTaSignalsGrounding(questionsObj, false, issues)
    }
  }

  return issues
}

const buildQuestionState = (
  features: XenonFeatureInputs,
  assetKey: string,
  version: XenonQuestionSetVersion,
  signalMinute?: number,
  chartScaleLayout?: XenonChartScaleLayout,
) => {
  if (features.tapeContext !== undefined) {
    const expectsOrderFlow = version === 'v60_order_flow'
    if (isTapeContextWithOrderFlow(features.tapeContext) !== expectsOrderFlow) {
      return Result.fail(new JevContractError({ message: `Xenon ${version} rejects incompatible tapeContext schema` }))
    }
  }
  if (features.marketContext !== undefined) {
    const expectsOrderFlow = version === 'v60_order_flow'
    if (isMarketContextWithBenchmarkTechnical(features.marketContext) !== expectsOrderFlow) {
      return Result.fail(
        new JevContractError({ message: `Xenon ${version} rejects incompatible marketContext schema` }),
      )
    }
  }
  if (features.taSignals !== undefined && version !== 'v60_order_flow') {
    return Result.fail(new JevContractError({ message: `Xenon ${version} rejects taSignals context` }))
  }
  if (chartScaleLayout?.mode === 'split_bracket_inset' && version === 'v59') {
    return Result.fail(new JevContractError({ message: 'Xenon v59 rejects split_bracket_inset chart scale layout' }))
  }
  if (features.webullTape !== undefined && version !== 'v60_order_flow') {
    return Result.fail(new JevContractError({ message: `Xenon ${version} rejects webullTape context` }))
  }
  const v60HonestState =
    version !== 'v59' &&
    (features.spreadAdmissionMode !== undefined ||
      features.effectiveHoldMinutes !== undefined ||
      features.policyBaseHoldMinutes !== undefined)
  const stateOptions = {
    openingMomentumPairLabel: version === 'v60_order_flow',
    v60HonestState,
    ...(signalMinute === undefined ? {} : { signalMinute }),
    ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
  }
  if (version === 'v59' || features.observedMarket === undefined) {
    return buildXenonCandidateState(features, assetKey, stateOptions)
  }
  return buildXenonCandidateState(
    {
      ...features,
      marketContext:
        features.marketContext ??
        (version === 'v60_order_flow'
          ? UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL
          : UNAVAILABLE_MARKET_CONTEXT),
      tapeContext:
        features.tapeContext ??
        (version === 'v60_order_flow' ? UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW : UNAVAILABLE_TAPE_CONTEXT),
      peerContext: features.peerContext ?? UNAVAILABLE_PEER_CONTEXT,
      ...(version === 'v60_order_flow' ? { taSignals: features.taSignals ?? UNAVAILABLE_TA_SIGNALS_CONTEXT } : {}),
    },
    assetKey,
    stateOptions,
  )
}

const questionsForVersion = (
  version: XenonQuestionSetVersion,
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> =>
  version === 'v60_order_flow'
    ? buildV60OrderFlowQuestionsCached(side, evidenceMode, reverseChoice)
    : version === 'v60'
      ? buildV60Questions(side, evidenceMode, reverseChoice)
      : buildV59Questions(side, reverseChoice)

const policyHashForVersion = (version: XenonQuestionSetVersion): string =>
  version === 'v60_order_flow'
    ? v60OrderFlowXenonJevPolicyHash
    : version === 'v60'
      ? v60XenonJevPolicyHash
      : v59XenonJevPolicyHash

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
  policyHash: string,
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
    // Preserve Choice option insertion order in wireBody so forward vs reversed probes never collide.
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v59 wire payload', cause })),
    )

    return {
      request: prepared.request as V59XenonJevRequest,
      requestHash: prepared.requestHash,
      canonicalHash: prepared.requestHash,
      policyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

const PLACEHOLDER_V59_CHART_ASSET_KEY = `${V59_XENON_CHART_ASSET_PREFIX}${'0'.repeat(64)}` as const

const buildAndValidateV59XenonState = (input: {
  readonly features: XenonFeatureInputs
  readonly assetKey: string
  readonly questionSet: XenonQuestionSetVersion
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<XenonJevCandidateState, JevContractError> =>
  Result.gen(function* () {
    const state = yield* buildQuestionState(
      input.features,
      input.assetKey,
      input.questionSet,
      input.signalMinute,
      input.chartScaleLayout,
    )
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    const stateStrings = new Set<string>()
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
      return yield* Result.fail(
        new JevContractError({
          message: `${input.questionSet} Xenon Jev state ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
        }),
      )
    }
    checkSingleStageStateValue(state, '$.state', stateIssues, stateStrings, {
      path: '$.state.chart',
      value: input.assetKey,
    })
    if (state.chart !== input.assetKey) {
      stateIssues.push({ code: 'assets', path: '$.state.chart', detail: 'Asset key must match state.chart' })
    }
    if (stateIssues.length > 0) {
      return yield* Result.fail(
        new JevContractError({
          message: `${input.questionSet} Xenon Jev request failed jaggedness lint: ${stateIssues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    return state
  })

/**
 * Pure fail-closed validation of `XenonJevCandidateState` without rendering a PNG.
 * Uses a deterministic 81-char placeholder `assetKey` matching the exact UTF-8 byte length
 * of a real SHA-256 asset key so state schema, byte-budget, and jaggedness checks are
 * 100% equivalent to `buildV59XenonJevRequestCompact`.
 */
export const validateV59XenonJevStateCompact = (input: {
  readonly features: XenonFeatureInputs
  readonly questionSet?: XenonQuestionSetVersion
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<XenonJevCandidateState, JevContractError> =>
  Result.gen(function* () {
    const questionSet = yield* parseQuestionSet(input.questionSet)
    return yield* buildAndValidateV59XenonState({
      features: input.features,
      assetKey: PLACEHOLDER_V59_CHART_ASSET_KEY,
      questionSet,
      ...(input.signalMinute === undefined ? {} : { signalMinute: input.signalMinute }),
      ...(input.chartScaleLayout === undefined ? {} : { chartScaleLayout: input.chartScaleLayout }),
    })
  })

/**
 * Compact internal builder for the runtime candidate path (`v59-xenon-candidate-request.ts`).
 * Skips redundant PNG re-decoding, static question template re-linting, and unused `wireBody` hashing,
 * while still enforcing schema, state jaggedness lint, `state.chart` binding, and `prepareJevRequest`.
 * External/unverified callers always run `decodeAndVerifyPngBase64`; only an authentic
 * `RenderedAnnotatedChart` minted by `renderXenonCandidateChart` with matching `pngBase64`/`pngHash`
 * may bypass the redundant base64 decode and second SHA-256.
 */
export const buildV59XenonJevRequestCompact = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly verifiedChart?: RenderedAnnotatedChart
  readonly questionSet?: XenonQuestionSetVersion
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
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
    const verifiedPng =
      input.verifiedChart === undefined ? undefined : readVerifiedRenderedChartPng(input.verifiedChart)
    const { pngHash, assetKey } =
      verifiedPng !== undefined &&
      verifiedPng.dataBase64 === input.pngBase64 &&
      (input.pngHash === undefined || input.pngHash === verifiedPng.pngHash)
        ? {
            pngHash: verifiedPng.pngHash,
            assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${verifiedPng.pngHash}`,
          }
        : yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildAndValidateV59XenonState({
      features: input.features,
      assetKey,
      questionSet,
      ...(input.signalMinute === undefined ? {} : { signalMinute: input.signalMinute }),
      ...(input.chartScaleLayout === undefined ? {} : { chartScaleLayout: input.chartScaleLayout }),
    })
    const questions = questionsForVersion(
      questionSet,
      input.features.side,
      resolveXenonV60EvidenceMode(state.candidate),
      false,
    )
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
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const questionSet = yield* parseQuestionSet(input.questionSet)
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildQuestionState(
      input.features,
      assetKey,
      questionSet,
      input.signalMinute,
      input.chartScaleLayout,
    )
    const questions = questionsForVersion(
      questionSet,
      input.features.side,
      resolveXenonV60EvidenceMode(state.candidate),
      input.reverseChoiceOptions === true,
    )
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
    return yield* finalizeV59Request(rawRequest, assetKey, pngHash, policyHashForVersion(questionSet))
  })

/**
 * Reverses option insertion order on every Choice question for order-invariance testing.
 * Preserves `canonicalHash` & `requestHash`; changes `wireOrderHash`.
 */
const isOrderFlowCandidateState = (candidate: V59XenonJevRequest['state']['candidate']): boolean =>
  candidate.sleeveFamily === 'OPENING_MOMENTUM_PAIR' ||
  candidate.taSignals !== undefined ||
  (candidate.tapeContext !== undefined && isTapeContextWithOrderFlow(candidate.tapeContext)) ||
  (candidate.marketContext !== undefined && isMarketContextWithBenchmarkTechnical(candidate.marketContext))

export const reverseV59ChoiceOptions = (
  request: V59XenonJevRequest,
  questionSet?: XenonQuestionSetVersion,
): Result.Result<PreparedV59XenonJevRequest, JevContractError> => {
  const assetKey = request.state.chart
  const pngHash = assetKey.slice(V59_XENON_CHART_ASSET_PREFIX.length)
  const candidate = request.state.candidate
  const evidenceMode = resolveXenonV60EvidenceMode(candidate)
  const policyHash =
    questionSet !== undefined
      ? policyHashForVersion(questionSet)
      : isOrderFlowCandidateState(candidate)
        ? v60OrderFlowXenonJevPolicyHash
        : isDeepStrictEqual(request.questions, buildV60Questions(candidate.direction, evidenceMode, false))
          ? v60XenonJevPolicyHash
          : isDeepStrictEqual(
                request.questions,
                buildV60OrderFlowQuestionsCached(candidate.direction, evidenceMode, false),
              )
            ? v60OrderFlowXenonJevPolicyHash
            : v59XenonJevPolicyHash
  return finalizeV59Request(
    {
      model: request.model,
      state: request.state,
      questions: reverseChoiceQuestions(request.questions),
      assets: request.assets,
    },
    assetKey,
    pngHash,
    policyHash,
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

export const matchesXenonQuestionsForDirection = (
  request: V59XenonJevRequest,
  side: XenonDirection,
  questionSet?: XenonQuestionSetVersion,
): boolean => {
  const candidate = request.state.candidate
  const evidenceMode = resolveXenonV60EvidenceMode(candidate)
  const tapeContext = candidate.tapeContext
  const marketContext = candidate.marketContext
  const expectedSet: XenonQuestionSetVersion | undefined =
    questionSet ?? (isOrderFlowCandidateState(candidate) ? 'v60_order_flow' : undefined)
  if (expectedSet === 'v60_order_flow') {
    if (tapeContext !== undefined && !isTapeContextWithOrderFlow(tapeContext)) return false
    if (marketContext !== undefined && !isMarketContextWithBenchmarkTechnical(marketContext)) return false
    return isDeepStrictEqual(request.questions, buildV60OrderFlowQuestionsCached(side, evidenceMode, false))
  }
  if (expectedSet === 'v60') {
    if (
      (tapeContext !== undefined && isTapeContextWithOrderFlow(tapeContext)) ||
      (marketContext !== undefined && isMarketContextWithBenchmarkTechnical(marketContext)) ||
      candidate.taSignals !== undefined
    )
      return false
    return (
      isDeepStrictEqual(request.questions, buildV60Questions(side, evidenceMode, false)) ||
      isDeepStrictEqual(request.questions, buildV59Questions(side, false))
    )
  }
  if (expectedSet === 'v59') {
    if (
      (marketContext !== undefined && isMarketContextWithBenchmarkTechnical(marketContext)) ||
      candidate.taSignals !== undefined
    )
      return false
    return isDeepStrictEqual(request.questions, buildV59Questions(side, false))
  }
  return (
    isDeepStrictEqual(request.questions, buildV60Questions(side, evidenceMode, false)) ||
    isDeepStrictEqual(request.questions, buildV59Questions(side, false))
  )
}

export const decodeV59JevResponse = (
  request: V59XenonJevRequest,
  input: unknown,
): Result.Result<V59XenonJevResponse, JevContractError> => decodeSingleStageJevResponse(request, input, 'v59')
