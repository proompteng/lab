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
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildXenonCandidateState(input.features, assetKey)
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    const stateStrings = new Set<string>()
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
      return yield* Result.fail(
        new JevContractError({
          message: `v59 Xenon Jev state ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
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
          message: `v59 Xenon Jev request failed jaggedness lint: ${stateIssues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    const questions = buildV59Questions(input.features.side, false)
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
    const prepared = yield* prepareJevRequest(rawRequest)
    return {
      request: prepared.request as V59XenonJevRequest,
      requestHash: prepared.requestHash,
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
  request: Pick<V59XenonJevRequest, 'model' | 'questions'>,
  input: unknown,
): Result.Result<V59XenonJevResponse, JevContractError> => decodeSingleStageJevResponse(request, input, 'v59')
