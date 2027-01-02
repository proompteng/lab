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
  checkSingleStageStateValue,
  lintSingleStageQuestions,
  type SingleStageJaggednessLintIssue,
} from './single-stage-kernel'
import {
  V59_CHART_ASSET_KEY_PATTERN,
  V59_XENON_CHART_ASSET_PREFIX,
  V59_XENON_JEV_MODEL,
  buildXenonCandidateState,
  v59XenonJevCompletePolicyHash,
  type XenonChartScaleLayout,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonJevCandidateState,
} from './v59-xenon-features'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_QUESTION_NAMES,
  V59XenonJevRequestSchema,
  buildV60OrderFlowXenonQuestions,
  resolveXenonV60EvidenceMode,
  type PreparedV59XenonJevRequest,
  type V59XenonJevRequest,
  type V59XenonQuestion,
  type V59XenonQuestionName,
  type XenonV60EvidenceMode,
} from './v59-xenon-prompt'
import {
  UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL,
  isMarketContextWithBenchmarkTechnical,
} from './xenon-market-context'
import { UNAVAILABLE_PEER_CONTEXT } from './xenon-peer-context'
import { TaSignalsContextSchema, UNAVAILABLE_TA_SIGNALS_CONTEXT } from './xenon-ta-signals'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW, isTapeContextWithOrderFlow } from './xenon-tape-context'
import {
  UNAVAILABLE_WEBULL_TAPE_CONTEXT,
  WebullTapeContextSchema,
  type XenonWebullTapeContext,
} from './xenon-webull-tape'

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const WEBULL_TAPE_STATE_PATH = '`candidate.webullTape`'

export const XENON_V62_QUESTION_SET_SCHEMA_VERSION = 'bayn.xenon-jev-v62-questions.v1' as const

/**
 * Dormant `bayn.jev.protocol.v62` ENTRY candidate state paths inspected by System One questions.
 * Explicitly includes `webullTape` so every transmitted `candidate.webullTape` token is grounded
 * in `instructions.inspect` (zero unread `webullTape` token waste).
 */
export const V62_CANDIDATE_PATHS = Object.freeze([
  'observedMarket',
  'tapeContext',
  'marketContext',
  'peerContext',
  'taSignals',
  'webullTape',
] as const)

/**
 * Exhaustive, pairwise-disjoint mapping from every compact `candidate.webullTape` field (4/4)
 * to its single owning System One question in dormant `v62` ENTRY prompts.
 */
export const V62_WEBULL_TAPE_FIELD_OWNER: Readonly<Record<keyof XenonWebullTapeContext, V59XenonQuestionName>> =
  Object.freeze({
    tapeCoverage: V59_XENON_QUESTION_NAMES.brokenTape,
    depthBalance: V59_XENON_QUESTION_NAMES.brokenTape,
    aggressorFlow: V59_XENON_QUESTION_NAMES.adverseReversal,
    latestPrintVsIexQuote: V59_XENON_QUESTION_NAMES.adverseReversal,
  })

export const V62_WEBULL_TAPE_QUESTION_NAMES: readonly V59XenonQuestionName[] = Object.freeze(
  Array.from(new Set(Object.values(V62_WEBULL_TAPE_FIELD_OWNER))),
)
const V62_WEBULL_TAPE_QUESTION_SET: ReadonlySet<string> = new Set(V62_WEBULL_TAPE_QUESTION_NAMES)

const freezeDeep = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
  }
  return value
}

const referencesPath = (value: unknown, path: string): boolean => {
  if (typeof value === 'string') return value.includes(path)
  return typeof value === 'object' && value !== null && Object.values(value).some((item) => referencesPath(item, path))
}

const decodeAndVerifyPngBase64 = (
  pngBase64: string,
  expectedPngHash?: string,
): Result.Result<{ readonly pngHash: string; readonly assetKey: string }, JevContractError> => {
  if (!SINGLE_STAGE_PNG_BASE64_PATTERN.test(pngBase64) || pngBase64.length % 4 !== 0) {
    return Result.fail(new JevContractError({ message: 'v62 chart asset must be valid base64-encoded PNG data' }))
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  if (pngBytes.byteLength < PNG_SIGNATURE.byteLength || !pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return Result.fail(new JevContractError({ message: 'v62 chart asset bytes lack a valid PNG signature' }))
  }
  const pngHash = sha256(pngBytes)
  if (
    expectedPngHash !== undefined &&
    (!SINGLE_STAGE_SHA256_PATTERN.test(expectedPngHash) || expectedPngHash !== pngHash)
  ) {
    return Result.fail(new JevContractError({ message: 'v62 chart asset pngHash does not match decoded PNG bytes' }))
  }
  return Result.succeed({ pngHash, assetKey: `${V59_XENON_CHART_ASSET_PREFIX}${pngHash}` })
}

const buildV62QuestionsUncached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const base = buildV60OrderFlowXenonQuestions(side, evidenceMode, reverseChoice)
  if (evidenceMode !== 'CHART_WITH_OBSERVED_MARKET') {
    return { ...base }
  }
  const chart = '`chart`'
  const observed = '`candidate.observedMarket`'
  const market = '`candidate.marketContext`'
  const webullTape = WEBULL_TAPE_STATE_PATH
  const names = V59_XENON_QUESTION_NAMES
  const questions: Record<string, V59XenonQuestion> = { ...base }

  const reversal = questions[names.adverseReversal]
  if (reversal?.type === 'noul') {
    questions[names.adverseReversal] = {
      ...reversal,
      instructions: {
        question: reversal.instructions.question,
        inspect: [chart, market, webullTape],
        focus: `Use available Webull bar in ${market}, Nasdaq Basic aggressor flow, latest print placement in ${webullTape} for corroboration, treating overnight versus prior intraday returns as opening context only, unavailable readings as unknown.`,
      },
    }
  }

  const brokenTape = questions[names.brokenTape]
  if (brokenTape?.type === 'noul') {
    questions[names.brokenTape] = {
      ...brokenTape,
      instructions: {
        question: brokenTape.instructions.question,
        inspect: [chart, observed, webullTape],
        focus: `Use minute bar coverage in ${observed}, Nasdaq Basic tape coverage, depth balance in ${webullTape}, excluding session boundaries, ignoring warming, partial, missing indicator availability.`,
      },
    }
  }

  return questions
}

export const lintV62WebullTapeGrounding = (
  questions: Readonly<Record<string, unknown>>,
  checkStaticMap: boolean,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (checkStaticMap) {
    for (const fieldKey of Object.keys(WebullTapeContextSchema.fields)) {
      if (!Object.hasOwn(V62_WEBULL_TAPE_FIELD_OWNER, fieldKey)) {
        issues.push({
          code: 'webull_tape_grounding',
          path: `$.webullTape.${fieldKey}`,
          detail: `WebullTape field ${fieldKey} lacks an owning v62 question`,
        })
      }
    }
  }
  for (const owner of V62_WEBULL_TAPE_QUESTION_NAMES) {
    const rawQ = questions[owner]
    const inst =
      typeof rawQ === 'object' && rawQ !== null && !Array.isArray(rawQ)
        ? (rawQ as Record<string, unknown>)['instructions']
        : undefined
    const instObj =
      typeof inst === 'object' && inst !== null && !Array.isArray(inst) ? (inst as Record<string, unknown>) : undefined
    const inspect = instObj !== undefined && Array.isArray(instObj['inspect']) ? instObj['inspect'] : []
    const focus = instObj !== undefined && typeof instObj['focus'] === 'string' ? instObj['focus'].trim() : ''
    if (!inspect.includes(WEBULL_TAPE_STATE_PATH) || focus.length === 0) {
      issues.push({
        code: 'webull_tape_grounding',
        path: `$.questions.${owner}`,
        detail: `v62 owner ${owner} must inspect ${WEBULL_TAPE_STATE_PATH} with non-empty focus`,
      })
    }
  }
  for (const [name, rawQ] of Object.entries(questions)) {
    if (V62_WEBULL_TAPE_QUESTION_SET.has(name)) continue
    if (referencesPath(rawQ, WEBULL_TAPE_STATE_PATH)) {
      issues.push({
        code: 'webull_tape_overlap',
        path: `$.questions.${name}`,
        detail: `Non-owning v62 question ${name} must not reference ${WEBULL_TAPE_STATE_PATH}`,
      })
    }
  }
}

const memoizedV62Questions = new Map<string, Record<string, V59XenonQuestion>>()
const buildV62QuestionsCached = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice: boolean,
): Record<string, V59XenonQuestion> => {
  const key = `${side}:${evidenceMode}:${reverseChoice ? 'r' : 'f'}`
  const existing = memoizedV62Questions.get(key)
  if (existing !== undefined) return existing
  const built = buildV62QuestionsUncached(side, evidenceMode, reverseChoice)
  const issues: SingleStageJaggednessLintIssue[] = []
  lintSingleStageQuestions(
    built,
    {
      maxQuestions: 32,
      boxForbiddenDetail: 'v62 forbids Box questions',
      choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (evidenceMode === 'CHART_WITH_OBSERVED_MARKET') {
    lintV62WebullTapeGrounding(built, true, issues)
  }
  if (issues.length > 0) {
    throw new Error(
      `Static v62 question template failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
    )
  }
  const frozen = freezeDeep(built)
  memoizedV62Questions.set(key, frozen)
  return frozen
}

/** Returns a frozen, jaggedness-linted dormant `v62` Xenon System One question map for the given direction and mode. */
export const buildV62XenonQuestions = (
  side: XenonDirection,
  evidenceMode: XenonV60EvidenceMode,
  reverseChoice = false,
): Record<string, V59XenonQuestion> => buildV62QuestionsCached(side, evidenceMode, reverseChoice)

// Run lintSingleStageQuestions + lintV62WebullTapeGrounding across all 4 variants at module load!
const computedV62Fingerprint = canonicalHashV1Result({
  schemaVersion: XENON_V62_QUESTION_SET_SCHEMA_VERSION,
  model: V59_XENON_JEV_MODEL,
  questionNames: V59_XENON_QUESTION_NAMES,
  choiceCompanionNouls: V59_CHOICE_COMPANION_NOULS,
  candidatePaths: V62_CANDIDATE_PATHS,
  webullTapeFieldOwner: V62_WEBULL_TAPE_FIELD_OWNER,
  variants: {
    LONG_CHART_ONLY: buildV62QuestionsCached('LONG', 'CHART_ONLY', false),
    SHORT_CHART_ONLY: buildV62QuestionsCached('SHORT', 'CHART_ONLY', false),
    LONG_CHART_WITH_OBSERVED_MARKET: buildV62QuestionsCached('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
    SHORT_CHART_WITH_OBSERVED_MARKET: buildV62QuestionsCached('SHORT', 'CHART_WITH_OBSERVED_MARKET', false),
  },
})
if (Result.isFailure(computedV62Fingerprint)) {
  throw new Error('Failed to compute canonical v62 Xenon question set fingerprint')
}
export const v62XenonQuestionSetFingerprint: string = computedV62Fingerprint.success

export const v62XenonJevPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    schemaVersion: 'bayn.xenon-v62-jev-policy.v1',
    scoring: v59XenonJevCompletePolicyHash,
    questions: v62XenonQuestionSetFingerprint,
    chart: 'ELAPSED_MINUTES_WITH_SESSION_BREAK',
    choice: 'IDENTIFIABLE_ADVERSE_MASS',
    admission: 'CORE_AND_LOWER_TAIL_VETO_WITH_LIQUIDITY_ONLY_F1_HEDGE',
    priority: 'ROLLING_COMPOSITE_QUALITY',
    orderFlow: 'COMPLETED_5S_SAMPLED_TAPE_EVIDENCE_V1',
    taSignals: 'OPTIONAL_PT1S_PT1M_TA_SIGNALS_END_DEPTH_V2',
    webullTape: 'INSPECTED_WEBULL_NASDAQ_BASIC_TAPE_V1',
  }),
)

const isTaSignalsContext = Schema.is(TaSignalsContextSchema)
const isWebullTapeContext = Schema.is(WebullTapeContextSchema)

export const lintV62XenonJevRequest = (request: unknown): readonly SingleStageJaggednessLintIssue[] => {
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
    issues.push({ code: 'assets', path: '$.assets', detail: 'v62 requires exactly 1 referenced PNG asset' })
  } else {
    const assetEntries = Object.entries(assets)
    if (assetEntries.length !== 1) {
      issues.push({ code: 'assets', path: '$.assets', detail: 'v62 requires exactly 1 referenced PNG asset' })
    } else {
      const [assetKey, assetVal] = assetEntries[0]!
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
      checkSingleStageStateValue(
        stateObj,
        '$.state',
        issues,
        stateStrings,
        verifiedChartAssetKey === null ? null : { path: '$.state.chart', value: verifiedChartAssetKey },
      )
    }
    if (verifiedChartAssetKey !== null && stateObj['chart'] !== verifiedChartAssetKey) {
      issues.push({ code: 'assets', path: '$.state.chart', detail: 'Asset key must match state.chart' })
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
      boxForbiddenDetail: 'v62 forbids Box questions',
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
    for (const field of V62_CANDIDATE_PATHS) {
      const value = candidate[field]
      const token = '`candidate.' + field + '`'
      const hasObject = typeof value === 'object' && value !== null && !Array.isArray(value)
      let inspectedByAny = false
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
        const inspectList = Array.isArray(instObj['inspect']) ? instObj['inspect'] : []
        if (inspectList.includes(token)) inspectedByAny = true
        const textMentions =
          (typeof instObj['question'] === 'string' && instObj['question'].includes(token)) ||
          (typeof instObj['focus'] === 'string' && instObj['focus'].includes(token))
        if (textMentions && !inspectList.includes(token)) {
          issues.push({
            code: 'inspect_path',
            path: '$.questions.' + name,
            detail: 'Question text cites ' + token + ' without listing it in instructions.inspect',
          })
        }
      }
      if (hasObject && !inspectedByAny) {
        issues.push({
          code: 'unread_state_path',
          path: '$.state.candidate.' + field,
          detail: 'state.candidate.' + field + ' is present without any question listing ' + token + ' in inspect',
        })
      }
    }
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
    const observed = candidate['observedMarket']
    if (typeof observed === 'object' && observed !== null && !Array.isArray(observed)) {
      lintV62WebullTapeGrounding(questionsObj, false, issues)
    }
  }

  return issues
}

const buildV62QuestionState = (
  features: XenonFeatureInputs,
  assetKey: string,
  signalMinute?: number,
  chartScaleLayout?: XenonChartScaleLayout,
): Result.Result<XenonJevCandidateState, JevContractError> => {
  if (features.tapeContext !== undefined && !isTapeContextWithOrderFlow(features.tapeContext)) {
    return Result.fail(new JevContractError({ message: 'Xenon v62 rejects incompatible tapeContext schema' }))
  }
  if (features.marketContext !== undefined && !isMarketContextWithBenchmarkTechnical(features.marketContext)) {
    return Result.fail(new JevContractError({ message: 'Xenon v62 rejects incompatible marketContext schema' }))
  }
  const v60HonestState =
    features.spreadAdmissionMode !== undefined ||
    features.effectiveHoldMinutes !== undefined ||
    features.policyBaseHoldMinutes !== undefined
  const stateOptions = {
    openingMomentumPairLabel: true,
    v60HonestState,
    ...(signalMinute === undefined ? {} : { signalMinute }),
    ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
  }
  if (features.observedMarket === undefined) {
    if (features.webullTape !== undefined) {
      return Result.fail(new JevContractError({ message: 'Xenon v62 webullTape requires observedMarket' }))
    }
    return buildXenonCandidateState(features, assetKey, stateOptions)
  }
  return buildXenonCandidateState(
    {
      ...features,
      marketContext: features.marketContext ?? UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL,
      tapeContext: features.tapeContext ?? UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
      peerContext: features.peerContext ?? UNAVAILABLE_PEER_CONTEXT,
      taSignals: features.taSignals ?? UNAVAILABLE_TA_SIGNALS_CONTEXT,
      webullTape: features.webullTape ?? UNAVAILABLE_WEBULL_TAPE_CONTEXT,
    },
    assetKey,
    stateOptions,
  )
}

export const buildV62XenonJevRequest = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly reverseChoiceOptions?: boolean
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<PreparedV59XenonJevRequest, JevContractError> =>
  Result.gen(function* () {
    const { pngHash, assetKey } = yield* decodeAndVerifyPngBase64(input.pngBase64, input.pngHash)
    const state = yield* buildV62QuestionState(input.features, assetKey, input.signalMinute, input.chartScaleLayout)
    const questions = buildV62QuestionsCached(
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
    const decoded = yield* Schema.decodeUnknownResult(
      V59XenonJevRequestSchema,
      strictParseOptions,
    )(rawRequest).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'v62 Xenon Jev request violates schema', cause })),
    )
    const issues = lintV62XenonJevRequest(decoded)
    if (issues.length > 0) {
      return yield* Result.fail(
        new JevContractError({
          message: `v62 Xenon Jev request failed jaggedness lint: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    const prepared = yield* prepareJevRequest(decoded)
    const wireBody = JSON.stringify(decoded)
    const wireOrderHash = yield* canonicalHashV1Result({ wireBody }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash v62 wire payload', cause })),
    )
    return {
      request: prepared.request as V59XenonJevRequest,
      requestHash: prepared.requestHash,
      canonicalHash: prepared.requestHash,
      policyHash: v62XenonJevPolicyHash,
      wireBody,
      wireOrderHash,
      questionCount: Object.keys(decoded.questions).length,
      assetKey,
      pngHash,
    }
  })

const PLACEHOLDER_V62_CHART_ASSET_KEY = `${V59_XENON_CHART_ASSET_PREFIX}${'0'.repeat(64)}` as const

const buildAndValidateV62XenonState = (input: {
  readonly features: XenonFeatureInputs
  readonly assetKey: string
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<XenonJevCandidateState, JevContractError> =>
  Result.gen(function* () {
    const state = yield* buildV62QuestionState(
      input.features,
      input.assetKey,
      input.signalMinute,
      input.chartScaleLayout,
    )
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    const stateStrings = new Set<string>()
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
      return yield* Result.fail(
        new JevContractError({
          message: `v62 Xenon Jev state ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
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
          message: `v62 Xenon Jev request failed jaggedness lint: ${stateIssues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    return state
  })

/**
 * Pure fail-closed validation of dormant `v62` `XenonJevCandidateState` without rendering a PNG.
 * Uses a deterministic 81-char placeholder `assetKey` matching the exact UTF-8 byte length
 * of a real SHA-256 asset key so state schema, byte-budget, and jaggedness checks match
 * `buildV62XenonJevRequestCompact`.
 */
export const validateV62XenonJevStateCompact = (input: {
  readonly features: XenonFeatureInputs
  readonly signalMinute?: number
  readonly chartScaleLayout?: XenonChartScaleLayout
}): Result.Result<XenonJevCandidateState, JevContractError> =>
  buildAndValidateV62XenonState({
    features: input.features,
    assetKey: PLACEHOLDER_V62_CHART_ASSET_KEY,
    ...(input.signalMinute === undefined ? {} : { signalMinute: input.signalMinute }),
    ...(input.chartScaleLayout === undefined ? {} : { chartScaleLayout: input.chartScaleLayout }),
  })

export const buildV62XenonJevRequestCompact = (input: {
  readonly features: XenonFeatureInputs
  readonly pngBase64: string
  readonly pngHash?: string
  readonly verifiedChart?: RenderedAnnotatedChart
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
    const state = yield* buildAndValidateV62XenonState({
      features: input.features,
      assetKey,
      ...(input.signalMinute === undefined ? {} : { signalMinute: input.signalMinute }),
      ...(input.chartScaleLayout === undefined ? {} : { chartScaleLayout: input.chartScaleLayout }),
    })
    const questions = buildV62QuestionsCached(input.features.side, resolveXenonV60EvidenceMode(state.candidate), false)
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
          message: `v62 Xenon Jev payload ${wireBytes} bytes exceeds ${SINGLE_STAGE_MAX_WIRE_BYTES}`,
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

export const matchesV62XenonQuestionsForDirection = (request: V59XenonJevRequest, side: XenonDirection): boolean => {
  const candidate = request.state.candidate
  const evidenceMode = resolveXenonV60EvidenceMode(candidate)
  if (candidate.tapeContext !== undefined && !isTapeContextWithOrderFlow(candidate.tapeContext)) return false
  if (candidate.marketContext !== undefined && !isMarketContextWithBenchmarkTechnical(candidate.marketContext))
    return false
  if (evidenceMode === 'CHART_WITH_OBSERVED_MARKET' && candidate.webullTape === undefined) return false
  return isDeepStrictEqual(request.questions, buildV62QuestionsCached(side, evidenceMode, false))
}
