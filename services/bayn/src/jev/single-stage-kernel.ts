import { Result, Schema } from 'effect'

import {
  NonNegativeIntegerSchema,
  StrictNonEmptyStringSchema,
  UnitIntervalSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError, jevModel } from './contract'

export const SINGLE_STAGE_JEV_MODEL = jevModel
export const SINGLE_STAGE_SCALE = 1_000_000n
export const SINGLE_STAGE_HALF_SCALE = 500_000n
export const SINGLE_STAGE_MAX_SCORE_LEVEL = 4
export const SINGLE_STAGE_MAX_WIRE_BYTES = 128_000
export const SINGLE_STAGE_MAX_STATE_BYTES = 4_096
export const SINGLE_STAGE_MAX_PROMPT_CHARS = 240
export const SINGLE_STAGE_REPORTING_HALF_STEP = 0.005
export const SINGLE_STAGE_SCORE_LEVEL_KEYS = Object.freeze(['0', '1', '2', '3', '4'] as const)

export const SINGLE_STAGE_QUESTION_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
export const SINGLE_STAGE_OPTION_NAME_PATTERN = /^[a-z][a-z_]{0,63}$/
export const SINGLE_STAGE_PNG_BASE64_PATTERN = /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/
export const SINGLE_STAGE_SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * Exact regex rules synchronized with `services/bayn/research/src/bayn_research/jev/jaggedness.json`.
 */
export const SINGLE_STAGE_JAGGEDNESS_RULES = Object.freeze({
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

export const SINGLE_STAGE_FORBIDDEN_STATE_KEYS: ReadonlySet<string> = new Set([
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

export const SingleStageQuestionNameSchema = StrictNonEmptyStringSchema.check(
  Schema.isPattern(SINGLE_STAGE_QUESTION_NAME_PATTERN),
)
export const SingleStageOptionNameSchema = StrictNonEmptyStringSchema.check(
  Schema.isPattern(SINGLE_STAGE_OPTION_NAME_PATTERN),
)

export const SingleStageStructuredInstructionsSchema = Schema.Struct({
  question: StrictNonEmptyStringSchema,
  inspect: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  focus: Schema.optionalKey(StrictNonEmptyStringSchema),
})
export type SingleStageStructuredInstructions = typeof SingleStageStructuredInstructionsSchema.Type

export const SingleStageChoiceCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  not_for: StrictNonEmptyStringSchema,
  examples: Schema.optionalKey(
    Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  ),
})
export type SingleStageChoiceCriterion = typeof SingleStageChoiceCriterionSchema.Type

export const SingleStageScoreCriterionSchema = Schema.Struct({
  what: StrictNonEmptyStringSchema,
  examples: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})
export type SingleStageScoreCriterion = typeof SingleStageScoreCriterionSchema.Type

/** Single-stage System One question union: explicitly excludes Box (`noul | choice | score` only). */
export const SingleStageQuestionSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('noul'),
    instructions: SingleStageStructuredInstructionsSchema,
    criteria: Schema.Struct({
      true: StrictNonEmptyStringSchema,
      false: StrictNonEmptyStringSchema,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    instructions: SingleStageStructuredInstructionsSchema,
    criteria: Schema.Record(SingleStageOptionNameSchema, SingleStageChoiceCriterionSchema).check(
      Schema.makeFilter((value) => Object.keys(value).length >= 2 && Object.keys(value).length <= 8),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal('score'),
    instructions: SingleStageStructuredInstructionsSchema,
    criteria: Schema.Array(SingleStageScoreCriterionSchema).check(Schema.isMinLength(5), Schema.isMaxLength(5)),
  }),
])
export type SingleStageQuestion = typeof SingleStageQuestionSchema.Type

export const SingleStagePngImageAssetSchema = Schema.Struct({
  type: Schema.Literal('image'),
  format: Schema.Literal('png'),
  data_base64: Schema.NonEmptyString.check(
    Schema.isPattern(SINGLE_STAGE_PNG_BASE64_PATTERN),
    Schema.makeFilter((value) => value.length % 4 === 0),
  ),
})
export type SingleStagePngImageAsset = typeof SingleStagePngImageAssetSchema.Type

export const SingleStageChartLegendSchema = Schema.Struct({
  blue_dashed_line: StrictNonEmptyStringSchema,
  amber_solid_line: StrictNonEmptyStringSchema,
  crimson_dashed_line: StrictNonEmptyStringSchema,
  emerald_dashed_line: StrictNonEmptyStringSchema,
  blue_shaded_band: StrictNonEmptyStringSchema,
  directional_arrow: StrictNonEmptyStringSchema,
})

export const sameKeySet = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
}

export const reverseRecord = <V>(record: Readonly<Record<string, V>>): Record<string, V> => {
  const entries = Object.entries(record)
  const out: Record<string, V> = {}
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry === undefined) continue
    out[entry[0]] = entry[1]
  }
  return out
}

export const reverseChoiceQuestions = <Q extends SingleStageQuestion>(
  questions: Readonly<Record<string, Q>>,
): Record<string, Q> => {
  const out: Record<string, Q> = {}
  for (const [name, question] of Object.entries(questions)) {
    if (question.type === 'choice') {
      out[name] = {
        ...question,
        criteria: reverseRecord(question.criteria),
      }
    } else {
      out[name] = question
    }
  }
  return out
}

export const hasExactScoreProbabilityKeys = (probabilities: Readonly<Record<string, number>>): boolean => {
  const keys = Object.keys(probabilities)
  if (keys.length !== SINGLE_STAGE_SCORE_LEVEL_KEYS.length) return false
  for (const levelKey of SINGLE_STAGE_SCORE_LEVEL_KEYS) {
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
export const singleStageProbabilitiesMatchUnitMass = (probabilities: readonly number[]): boolean => {
  if (probabilities.length === 0) return false
  let lowerMass = 0
  let upperMass = 0
  for (const probability of probabilities) {
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) return false
    lowerMass += Math.max(0, probability - SINGLE_STAGE_REPORTING_HALF_STEP)
    upperMass += Math.min(1, probability + SINGLE_STAGE_REPORTING_HALF_STEP)
  }
  return lowerMass <= 1 + 1e-9 && upperMass >= 1 - 1e-9
}

/**
 * Verifies a Score's scalar expected value sits inside the exact min/max expectation bounds
 * induced by its level probabilities ±0.005/level (matches `contract.ts` `scoreMatchesProbabilities`).
 */
export const singleStageScoreMatchesProbabilities = (
  score: number,
  probabilities: Readonly<Record<string, number>>,
): boolean => {
  if (!Number.isFinite(score) || !hasExactScoreProbabilityKeys(probabilities)) return false
  const levels = SINGLE_STAGE_SCORE_LEVEL_KEYS.map((levelKey) => {
    const probability = probabilities[levelKey]!
    return {
      level: Number(levelKey),
      lower: Math.max(0, probability - SINGLE_STAGE_REPORTING_HALF_STEP),
      upper: Math.min(1, probability + SINGLE_STAGE_REPORTING_HALF_STEP),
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
    score >= bound(levels) - SINGLE_STAGE_REPORTING_HALF_STEP - 1e-9 &&
    score <= bound(levels.toReversed()) + SINGLE_STAGE_REPORTING_HALF_STEP + 1e-9
  )
}

export const singleStageChoiceMatchesArgmax = (
  choice: string,
  probabilities: Readonly<Record<string, number>>,
): boolean => {
  const values = Object.values(probabilities)
  if (values.length === 0) return false
  const selected = probabilities[choice]
  if (selected === undefined || !Number.isFinite(selected)) return false
  const maximum = Math.max(...values)
  return maximum - selected <= Number.EPSILON * maximum
}

export const SingleStageAnswerSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('noul'),
    noul: UnitIntervalSchema,
  }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    choice: SingleStageOptionNameSchema,
    confidence: UnitIntervalSchema,
    probabilities: Schema.Record(SingleStageOptionNameSchema, UnitIntervalSchema),
  }).check(
    Schema.makeFilter(
      (answer) =>
        singleStageProbabilitiesMatchUnitMass(Object.values(answer.probabilities)) &&
        singleStageChoiceMatchesArgmax(answer.choice, answer.probabilities),
      { expected: 'choice probabilities with unit mass and argmax matching selected choice' },
    ),
  ),
  Schema.Struct({
    type: Schema.Literal('score'),
    score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: SINGLE_STAGE_MAX_SCORE_LEVEL })),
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
        singleStageProbabilitiesMatchUnitMass(Object.values(answer.probabilities)) &&
        singleStageScoreMatchesProbabilities(answer.score, answer.probabilities),
      { expected: 'score probabilities with unit mass and score matching expected value bounds' },
    ),
  ),
])
export type SingleStageAnswer = typeof SingleStageAnswerSchema.Type

export const SingleStageJevResponseSchema = Schema.Struct({
  model: Schema.Literal(SINGLE_STAGE_JEV_MODEL),
  answers: Schema.Record(SingleStageQuestionNameSchema, SingleStageAnswerSchema),
  usage: Schema.Struct({
    input_tokens: NonNegativeIntegerSchema,
    output_tokens: NonNegativeIntegerSchema,
  }),
})
export type SingleStageJevResponse = typeof SingleStageJevResponseSchema.Type

/**
 * Request-aware fail-closed single-stage response decoder verifying pinned model, exact matching
 * question keys, answer types, Choice option keys, Score 0..4 keys, unit mass, argmax, and expectation.
 */
export const decodeSingleStageJevResponse = (
  request: {
    readonly model: string
    readonly questions: Readonly<Record<string, SingleStageQuestion>>
  },
  input: unknown,
  label: string,
): Result.Result<SingleStageJevResponse, JevContractError> =>
  Schema.decodeUnknownResult(
    SingleStageJevResponseSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: `${label} Jev response violates schema contract`, cause }),
    ),
    Result.flatMap((response) => {
      if (response.model !== request.model || response.model !== SINGLE_STAGE_JEV_MODEL) {
        return Result.fail(new JevContractError({ message: `${label} Jev response model differs from the request` }))
      }
      if (!sameKeySet(request.questions, response.answers)) {
        return Result.fail(new JevContractError({ message: `${label} Jev answer keys differ from the request` }))
      }
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = response.answers[name]
        if (answer === undefined || answer.type !== question.type) {
          return Result.fail(
            new JevContractError({ message: `${label} Jev answer type differs from the request`, question: name }),
          )
        }
        if (question.type === 'noul' || answer.type === 'noul') continue
        if (answer.type === 'choice') {
          if (question.type !== 'choice' || !sameKeySet(question.criteria, answer.probabilities)) {
            return Result.fail(
              new JevContractError({
                message: `${label} Jev choice option keys differ from the request`,
                question: name,
              }),
            )
          }
          if (!singleStageProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
            return Result.fail(
              new JevContractError({
                message: `${label} Jev choice probabilities exceed unit-mass reporting allowance`,
                question: name,
              }),
            )
          }
          if (!singleStageChoiceMatchesArgmax(answer.choice, answer.probabilities)) {
            return Result.fail(
              new JevContractError({
                message: `${label} Jev selected choice is not a maximum probability option`,
                question: name,
              }),
            )
          }
          continue
        }
        if (question.type !== 'score' || !hasExactScoreProbabilityKeys(answer.probabilities)) {
          return Result.fail(
            new JevContractError({ message: `${label} Jev score probability keys differ from 0..4`, question: name }),
          )
        }
        if (answer.score > question.criteria.length - 1) {
          return Result.fail(
            new JevContractError({ message: `${label} Jev score exceeds configured maximum level`, question: name }),
          )
        }
        if (!singleStageProbabilitiesMatchUnitMass(Object.values(answer.probabilities))) {
          return Result.fail(
            new JevContractError({
              message: `${label} Jev score probabilities exceed unit-mass reporting allowance`,
              question: name,
            }),
          )
        }
        if (!singleStageScoreMatchesProbabilities(answer.score, answer.probabilities)) {
          return Result.fail(
            new JevContractError({
              message: `${label} Jev score contradicts its probability distribution`,
              question: name,
            }),
          )
        }
        if (answer.legend !== undefined && !sameKeySet(answer.probabilities, answer.legend)) {
          return Result.fail(
            new JevContractError({ message: `${label} Jev score legend keys differ from 0..4`, question: name }),
          )
        }
      }
      return Result.succeed(response)
    }),
  )

export interface SingleStageChoiceQuestionInvarianceReport {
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

export interface SingleStageChoiceOrderInvarianceReport {
  readonly questionCount: number
  readonly perQuestion: readonly SingleStageChoiceQuestionInvarianceReport[]
  readonly maxAbsDrift: number
  readonly maxAllowedDrift: number
  readonly passedCount: number
  readonly allPassed: boolean
}

export const evaluateSingleStageChoiceQuestionInvariance = (
  forwardResponse: SingleStageJevResponse,
  reversedResponse: SingleStageJevResponse,
  questionName: string,
  maxAllowedDrift: number,
  options?: { readonly roundDriftToMicros?: boolean; readonly tolerance?: number },
): Result.Result<SingleStageChoiceQuestionInvarianceReport, JevContractError> => {
  const fwd = forwardResponse.answers[questionName]
  const rev = reversedResponse.answers[questionName]
  if (fwd === undefined || rev === undefined || fwd.type !== 'choice' || rev.type !== 'choice') {
    return Result.fail(
      new JevContractError({ message: `Choice answer ${questionName} missing from forward or reversed response` }),
    )
  }
  const opts = Object.keys(fwd.probabilities).sort()
  const revOpts = Object.keys(rev.probabilities).sort()
  if (opts.length === 0 || opts.length !== revOpts.length || opts.some((opt, idx) => opt !== revOpts[idx])) {
    return Result.fail(
      new JevContractError({ message: `Choice option keys mismatch for ${questionName} order-invariance check` }),
    )
  }
  const roundDrift = options?.roundDriftToMicros === true
  const tolerance = options?.tolerance ?? 0
  const perOptionAbsDrift: Record<string, number> = {}
  let sumDrift = 0
  let maxAbsDrift = 0
  for (const opt of opts) {
    const pFwd = fwd.probabilities[opt] ?? 0
    const pRev = rev.probabilities[opt] ?? 0
    const rawDrift = Math.abs(pFwd - pRev)
    const drift = roundDrift ? Math.round(rawDrift * 1_000_000) / 1_000_000 : rawDrift
    perOptionAbsDrift[opt] = drift
    sumDrift += drift
    if (drift > maxAbsDrift) maxAbsDrift = drift
  }
  const meanAbsDrift = sumDrift / opts.length
  const passed = meanAbsDrift <= maxAllowedDrift + tolerance && maxAbsDrift <= maxAllowedDrift + tolerance
  return Result.succeed({
    questionName,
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

export const evaluateSingleStageAllChoiceOrderInvariance = (
  request: { readonly questions: Readonly<Record<string, SingleStageQuestion>> },
  forwardResponse: SingleStageJevResponse,
  reversedResponse: SingleStageJevResponse,
  maxAllowedDrift: number,
  options?: { readonly roundDriftToMicros?: boolean; readonly tolerance?: number },
): Result.Result<SingleStageChoiceOrderInvarianceReport, JevContractError> =>
  Result.gen(function* () {
    const choiceNames = Object.entries(request.questions)
      .filter(([, q]) => q.type === 'choice')
      .map(([name]) => name)
    if (choiceNames.length === 0) {
      return yield* Result.fail(
        new JevContractError({ message: 'No choice questions found in request for order-invariance check' }),
      )
    }
    const perQuestion: SingleStageChoiceQuestionInvarianceReport[] = []
    let overallMax = 0
    let passedCount = 0
    for (const name of choiceNames) {
      const report = yield* evaluateSingleStageChoiceQuestionInvariance(
        forwardResponse,
        reversedResponse,
        name,
        maxAllowedDrift,
        options,
      )
      perQuestion.push(report)
      if (report.maxAbsDrift > overallMax) overallMax = report.maxAbsDrift
      if (report.passed) passedCount += 1
    }
    const maxAbsDrift =
      options?.roundDriftToMicros === true ? Math.round(overallMax * 1_000_000) / 1_000_000 : overallMax
    return {
      questionCount: perQuestion.length,
      perQuestion,
      maxAbsDrift,
      maxAllowedDrift,
      passedCount,
      allPassed: passedCount === perQuestion.length,
    }
  })

export interface SingleStageJaggednessLintIssue {
  readonly code: string
  readonly path: string
  readonly detail: string
}

export const checkSingleStageStateValue = (
  value: unknown,
  path: string,
  issues: SingleStageJaggednessLintIssue[],
  stateStrings: Set<string>,
  exemptStateString?: { readonly path: string; readonly value: string } | null,
): void => {
  if (Array.isArray(value)) {
    if (value.length > 12) {
      issues.push({ code: 'state_size', path, detail: 'State array length exceeds 12' })
    }
    for (let i = 0; i < value.length; i++) {
      checkSingleStageStateValue(value[i], `${path}[${i}]`, issues, stateStrings, exemptStateString)
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [k, child] of Object.entries(value)) {
      if (SINGLE_STAGE_FORBIDDEN_STATE_KEYS.has(k)) {
        issues.push({ code: 'forbidden_state_key', path: `${path}.${k}`, detail: `Forbidden state key: ${k}` })
      }
      if (SINGLE_STAGE_JAGGEDNESS_RULES.hash.test(k)) {
        issues.push({ code: 'hash', path: `${path}.${k}`, detail: 'Hash-like token in state key' })
      }
      if (SINGLE_STAGE_JAGGEDNESS_RULES.numeric.test(k)) {
        issues.push({ code: 'numeric_state', path: `${path}.${k}`, detail: 'Numeric token in state key' })
      }
      checkSingleStageStateValue(child, `${path}.${k}`, issues, stateStrings, exemptStateString)
    }
    return
  }
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      issues.push({ code: 'state', path, detail: 'Empty string in state' })
      return
    }
    stateStrings.add(value)
    if (
      exemptStateString !== undefined &&
      exemptStateString !== null &&
      path === exemptStateString.path &&
      value === exemptStateString.value
    ) {
      return
    }
    if (SINGLE_STAGE_JAGGEDNESS_RULES.hash.test(value)) {
      issues.push({ code: 'hash', path, detail: `Hash-like string in state: ${value}` })
    }
    if (SINGLE_STAGE_JAGGEDNESS_RULES.injection.test(value)) {
      issues.push({ code: 'injection', path, detail: 'Injection-like string in state' })
    }
    if (SINGLE_STAGE_JAGGEDNESS_RULES.numeric.test(value)) {
      issues.push({ code: 'numeric_state', path, detail: `Numeric literal in state: ${value}` })
    }
    return
  }
  if (typeof value !== 'boolean') {
    issues.push({ code: 'numeric_state', path, detail: `Non-semantic primitive type in state: ${typeof value}` })
  }
}

export const checkSingleStageQuestionText = (
  text: string,
  path: string,
  checkCompound: boolean,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (SINGLE_STAGE_JAGGEDNESS_RULES.hash.test(text)) {
    issues.push({ code: 'hash', path, detail: `Hash-like token in text: ${text}` })
  }
  if (SINGLE_STAGE_JAGGEDNESS_RULES.injection.test(text)) {
    issues.push({ code: 'injection', path, detail: 'Injection pattern detected' })
  }
  if (checkCompound && SINGLE_STAGE_JAGGEDNESS_RULES.questions.compound.test(text)) {
    issues.push({ code: 'compound', path, detail: `Compound phrasing: ${text}` })
  }
  const rulesToCheck = ['arithmetic', 'time', 'indirection', 'generation', 'choice_order'] as const
  for (const code of rulesToCheck) {
    if (SINGLE_STAGE_JAGGEDNESS_RULES.questions[code].test(text)) {
      issues.push({ code, path, detail: `Matched ${code} jaggedness rule: ${text}` })
    }
  }
}

export interface SingleStageQuestionLintOptions {
  readonly maxQuestions: number
  readonly boxForbiddenDetail: string
  readonly requireExactNoulKeys?: boolean
  readonly allowStringCriteria?: boolean
  readonly choiceCompanionNouls?: Readonly<Record<string, string>>
}

export const lintSingleStageQuestions = (
  questions: unknown,
  options: SingleStageQuestionLintOptions,
  issues: SingleStageJaggednessLintIssue[],
): void => {
  if (typeof questions !== 'object' || questions === null || Array.isArray(questions)) {
    issues.push({ code: 'question_count', path: '$.questions', detail: 'Questions map missing' })
    return
  }
  const qEntries = Object.entries(questions)
  if (qEntries.length < 1 || qEntries.length > options.maxQuestions) {
    issues.push({
      code: 'question_count',
      path: '$.questions',
      detail: `Question count ${qEntries.length} must be in 1..${options.maxQuestions}`,
    })
    return
  }

  const allowStrings = options.allowStringCriteria === true
  const seenPrompts = new Set<string>()
  const noulNames = new Set<string>()
  const choiceNames: string[] = []

  for (const [name, rawQ] of qEntries) {
    const qPath = `$.questions.${name}`
    if (!SINGLE_STAGE_QUESTION_NAME_PATTERN.test(name)) {
      issues.push({ code: 'question', path: qPath, detail: `Invalid question name: ${name}` })
    }
    if (typeof rawQ !== 'object' || rawQ === null || Array.isArray(rawQ)) {
      issues.push({ code: 'question', path: qPath, detail: 'Question must be an object' })
      continue
    }
    const q = rawQ as Record<string, unknown>
    const kind = q['type']
    if (kind === 'box') {
      issues.push({ code: 'box_forbidden', path: qPath, detail: options.boxForbiddenDetail })
      continue
    }

    const instructions = q['instructions']
    let promptText = ''
    if (typeof instructions === 'string') {
      promptText = instructions.trim()
      checkSingleStageQuestionText(promptText, `${qPath}.instructions`, true, issues)
    } else if (typeof instructions === 'object' && instructions !== null && !Array.isArray(instructions)) {
      const inst = instructions as Record<string, unknown>
      const questionText = typeof inst['question'] === 'string' ? inst['question'].trim() : ''
      if (questionText.length === 0) {
        issues.push({ code: 'literal', path: `${qPath}.instructions.question`, detail: 'Missing question text' })
      } else {
        promptText = questionText
        checkSingleStageQuestionText(questionText, `${qPath}.instructions.question`, true, issues)
      }
      if (typeof inst['focus'] === 'string') {
        checkSingleStageQuestionText(inst['focus'], `${qPath}.instructions.focus`, true, issues)
      }
    } else {
      issues.push({ code: 'literal', path: `${qPath}.instructions`, detail: 'Invalid instructions' })
    }

    if (promptText.length === 0 || promptText.length > SINGLE_STAGE_MAX_PROMPT_CHARS) {
      issues.push({
        code: 'literal',
        path: `${qPath}.instructions`,
        detail: `Prompt empty or > ${SINGLE_STAGE_MAX_PROMPT_CHARS} chars`,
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
        (options.requireExactNoulKeys === true && !sameKeySet({ true: true, false: true }, criteria))
      ) {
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
      checkSingleStageQuestionText(tVal, `${qPath}.criteria.true`, false, issues)
      checkSingleStageQuestionText(fVal, `${qPath}.criteria.false`, false, issues)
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
      const seenLabels = new Set<string>()
      for (const [optKey, optVal] of opts) {
        if (
          !SINGLE_STAGE_OPTION_NAME_PATTERN.test(optKey) ||
          optKey === 'first' ||
          optKey === 'second' ||
          optKey === 'last'
        ) {
          issues.push({
            code: 'choice_order',
            path: `${qPath}.criteria.${optKey}`,
            detail: `Invalid option name ${optKey}`,
          })
        }
        if (allowStrings && typeof optVal === 'string') {
          checkSingleStageQuestionText(optVal, `${qPath}.criteria.${optKey}`, false, issues)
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
          checkSingleStageQuestionText(what, `${qPath}.criteria.${optKey}.what`, false, issues)
          checkSingleStageQuestionText(notFor, `${qPath}.criteria.${optKey}.not_for`, false, issues)
          seenLabels.add(what.toLowerCase())
          if (Array.isArray(desc['examples'])) {
            for (let i = 0; i < desc['examples'].length; i++) {
              const ex = desc['examples'][i]
              if (typeof ex === 'string') {
                checkSingleStageQuestionText(ex, `${qPath}.criteria.${optKey}.examples[${i}]`, false, issues)
              }
            }
          }
        } else {
          issues.push({
            code: 'criteria',
            path: `${qPath}.criteria.${optKey}`,
            detail: 'Choice criterion needs { what, not_for }',
          })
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
        if (allowStrings && typeof level === 'string') {
          checkSingleStageQuestionText(level, `${qPath}.criteria[${i}]`, false, issues)
          seenLevels.add(level.trim().toLowerCase())
        } else if (typeof level === 'object' && level !== null && !Array.isArray(level)) {
          const item = level as Record<string, unknown>
          const what = typeof item['what'] === 'string' ? item['what'].trim() : ''
          if (what.length === 0) {
            issues.push({ code: 'criteria', path: `${qPath}.criteria[${i}].what`, detail: 'Missing score level what' })
          }
          checkSingleStageQuestionText(what, `${qPath}.criteria[${i}].what`, false, issues)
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
              if (typeof ex === 'string') {
                checkSingleStageQuestionText(ex, `${qPath}.criteria[${i}].examples[${j}]`, false, issues)
              }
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

  if (options.choiceCompanionNouls !== undefined) {
    for (const choiceName of choiceNames) {
      const companion = options.choiceCompanionNouls[choiceName]
      if (companion === undefined || !noulNames.has(companion)) {
        issues.push({
          code: 'missing_companion_noul',
          path: `$.questions.${choiceName}`,
          detail: `Choice ${choiceName} lacks companion presence/identifiability Noul in same request`,
        })
      }
    }
  }
}

export const roundUnitToMicros = (value: number): bigint => {
  const clamped = Math.max(0, Math.min(1, value))
  return BigInt(Math.round(clamped * Number(SINGLE_STAGE_SCALE)))
}

export const divRoundSigned = (numerator: bigint, denominator: bigint): bigint => {
  if (numerator >= 0n) return (numerator + denominator / 2n) / denominator
  return -((-numerator + denominator / 2n) / denominator)
}

/**
 * Pure confidence-shrunk Score normalization in exact BigInt micros (`0n..1_000_000n`):
 *   s_tilde = 0.5 + c * (s / maxLevel - 0.5)
 */
export const shrinkScoreToMicros = (
  score: number,
  confidence: number,
  maxLevel: number = SINGLE_STAGE_MAX_SCORE_LEVEL,
): bigint => {
  const normMicros = roundUnitToMicros(score / maxLevel)
  const confMicros = roundUnitToMicros(confidence)
  const shrunk =
    SINGLE_STAGE_HALF_SCALE + divRoundSigned(confMicros * (normMicros - SINGLE_STAGE_HALF_SCALE), SINGLE_STAGE_SCALE)
  return shrunk < 0n ? 0n : shrunk > SINGLE_STAGE_SCALE ? SINGLE_STAGE_SCALE : shrunk
}
