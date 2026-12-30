import { Data, Result, Schema } from 'effect'
import type { JevObservationCheck, JevObservationField } from './observation-diagnostics'

import { attachVerifiedFrozenCanonicalBytes, canonicalJsonEqualV1, canonicalJsonWithHashV1Result } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalSlot } from '../internal-brand'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnitIntervalSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'

export enum JevFailure {
  Request = 'REQUEST',
  Transport = 'TRANSPORT',
  Status = 'STATUS',
  Response = 'RESPONSE',
  Timeout = 'TIMEOUT',
  NotDispatched = 'NOT_DISPATCHED',
}

export const jevModel = 'jev-1.16.0' as const
export const retainedJevModelV49 = 'jev-1.14.0' as const
export const retainedJevModel = 'jev-1.13.0' as const
const Model = Schema.Literals([jevModel, retainedJevModelV49, retainedJevModel])
export const jevEndpoint = 'https://api.typesafe.ai/v1/systemone' as const

const QuestionName = StrictNonEmptyStringSchema.check(Schema.isMaxLength(64))
const Instructions = Schema.Json.check(
  Schema.makeFilter((value) =>
    typeof value === 'string'
      ? value.trim().length > 0
      : value !== null && typeof value === 'object' && Object.keys(value).length > 0,
  ),
)
const ChoiceCriteria = Schema.Record(QuestionName, Schema.NullOr(Instructions)).check(
  Schema.makeFilter((value) => Object.keys(value).length >= 2 && Object.keys(value).length <= 255),
)

const Question = Schema.Union([
  Schema.Struct({ type: Schema.Literal('box'), instructions: Instructions }),
  Schema.Struct({
    type: Schema.Literal('noul'),
    instructions: Instructions,
    criteria: Schema.optionalKey(Schema.Struct({ true: Instructions, false: Instructions })),
  }),
  Schema.Struct({ type: Schema.Literal('choice'), instructions: Instructions, criteria: ChoiceCriteria }),
  Schema.Struct({
    type: Schema.Literal('score'),
    instructions: Instructions,
    criteria: Schema.Array(Instructions).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
  }),
])

export const JevRequestSchema = Schema.Struct({
  model: Model,
  state: Schema.Json.check(
    Schema.makeFilter((value) => typeof value === 'string' || (value !== null && typeof value === 'object')),
  ),
  questions: Schema.Record(QuestionName, Question).check(
    Schema.makeFilter((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 32),
  ),
  assets: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^bayn_chart_image_[0-9a-f]{64}$/)),
      Schema.Struct({
        type: Schema.Literal('image'),
        format: Schema.Literal('png'),
        data_base64: Schema.NonEmptyString.check(
          Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
        ),
      }),
    ).check(Schema.makeFilter((value) => Object.keys(value).length === 1)),
  ),
})

export type JevRequest = typeof JevRequestSchema.Type

const Answer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('box'),
    box: Schema.Struct({
      top: UnitIntervalSchema,
      bottom: UnitIntervalSchema,
      left: UnitIntervalSchema,
      right: UnitIntervalSchema,
    }).check(Schema.makeFilter((box) => box.left <= box.right && box.top <= box.bottom)),
    confidence: Schema.NullOr(UnitIntervalSchema),
  }),
  Schema.Struct({ type: Schema.Literal('noul'), noul: UnitIntervalSchema }),
  Schema.Struct({
    type: Schema.Literal('choice'),
    choice: QuestionName,
    confidence: UnitIntervalSchema,
    probabilities: Schema.Record(QuestionName, UnitIntervalSchema),
  }),
  Schema.Struct({
    type: Schema.Literal('score'),
    score: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 9 })),
    confidence: UnitIntervalSchema,
    probabilities: Schema.Record(QuestionName, UnitIntervalSchema),
    legend: Schema.Record(QuestionName, Schema.Json),
  }),
])

export const JevResponseSchema = Schema.Struct({
  model: Model,
  answers: Schema.Record(QuestionName, Answer),
  usage: Schema.Struct({ input_tokens: NonNegativeIntegerSchema, output_tokens: NonNegativeIntegerSchema }),
})

export type JevResponse = typeof JevResponseSchema.Type

export const JevInferenceSchema = Schema.Struct({
  requestHash: Sha256Schema,
  responseHash: Sha256Schema,
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  response: JevResponseSchema,
})

export class JevContractError extends Data.TaggedError('JevContractError')<{
  readonly message: string
  readonly question?: string
  readonly cause?: unknown
  readonly observationCheck?: JevObservationCheck
  readonly observationField?: JevObservationField
}> {}

export interface PreparedJevRequest {
  readonly request: JevRequest
  readonly requestHash: string
  readonly body: string
}

const decodeJevRequest = Schema.decodeUnknownResult(JevRequestSchema, strictParseOptions)
const preparedJevRequestByRequestSlot = createInternalSlot<PreparedJevRequest>('bayn.jev.preparedJevRequestByRequest')
const verifiedJevResponseSlot = createInternalSlot<{
  readonly requestHash: string
  readonly responseHash: string
  readonly response: JevResponse
}>('bayn.jev.verifiedJevResponse')

/** Returns true only for an authentic frozen `JevRequest` produced by `prepareJevRequest` with matching hash. */
export const isPreparedJevRequestObject = (value: unknown, expectedHash: string): value is JevRequest => {
  if (!isFrozenEvidence(value)) return false
  const existing = preparedJevRequestByRequestSlot.get(value)
  return existing !== undefined && existing.request === value && existing.requestHash === expectedHash
}

/** Authenticates a decoded, canonically hashed `JevResponse` bound to its exact request/response hashes. */
export const authenticateJevResponse = (
  requestHash: string,
  responseHash: string,
  response: JevResponse,
): JevResponse => {
  if (isVerifiedJevResponse(requestHash, responseHash, response)) return response
  const target = Object.isExtensible(response) ? response : structuredClone(response)
  verifiedJevResponseSlot.attach(target, { requestHash, responseHash, response: target })
  return freezeEvidence(target)
}

/** Returns true only for an authentic frozen `JevResponse` bound to exact request/response hashes and identity. */
export const isVerifiedJevResponse = (
  requestHash: string,
  responseHash: string,
  value: unknown,
): value is JevResponse => {
  if (!isFrozenEvidence(value)) return false
  const existing = verifiedJevResponseSlot.get(value)
  return (
    existing !== undefined &&
    existing.response === value &&
    existing.requestHash === requestHash &&
    existing.responseHash === responseHash
  )
}

export const prepareJevRequest = (input: unknown): Result.Result<PreparedJevRequest, JevContractError> => {
  if (isFrozenEvidence(input)) {
    const existing = preparedJevRequestByRequestSlot.get(input)
    if (existing !== undefined && existing.request === input) return Result.succeed(existing)
  }
  return decodeJevRequest(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev request violates its contract', cause })),
    Result.flatMap((request) =>
      Object.values(request.questions).some((question) => question.type === 'box') &&
      (request.model === retainedJevModel || request.assets === undefined)
        ? Result.fail(new JevContractError({ message: 'Box questions require Jev 1.14 or 1.16 and a source image' }))
        : Result.succeed(request),
    ),
    Result.flatMap((request) =>
      canonicalJsonWithHashV1Result(request).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Jev request cannot be serialized', cause })),
        Result.flatMap(({ hash: requestHash, body }) => {
          const bodyBytes = Buffer.from(body, 'utf8')
          if (bodyBytes.byteLength > 128_000)
            return Result.fail(
              new JevContractError({ message: 'Jev request exceeds the 128000-byte transport budget' }),
            )
          // Detach with `structuredClone` rather than parsing canonical `body` so caller key insertion
          // order is preserved (e.g. permutation probes and retained serialized target snapshots).
          const detached = structuredClone(request)
          const prepared: PreparedJevRequest = Object.freeze({ request: detached, requestHash, body })
          preparedJevRequestByRequestSlot.attach(detached, prepared)
          freezeEvidence(detached)
          attachVerifiedFrozenCanonicalBytes(detached, bodyBytes, requestHash)
          return Result.succeed(prepared)
        }),
      ),
    ),
  )
}

const jsonValuesEqual = (left: unknown, right: unknown): boolean => canonicalJsonEqualV1(left, right)

export const sameKeys = (left: object, right: object): boolean => {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index])
}

// Bayn bounds the SDK's approximate probabilities without changing the retained provider values.
const reportingHalfStep = 0.005

export const probabilitiesMatchUnitMass = (probabilities: ReadonlyArray<number>): boolean => {
  let lowerMass = 0
  let upperMass = 0
  for (const probability of probabilities) {
    lowerMass += Math.max(0, probability - reportingHalfStep)
    upperMass += Math.min(1, probability + reportingHalfStep)
  }
  return lowerMass <= 1 + 1e-9 && upperMass >= 1 - 1e-9
}

export const scoreMatchesProbabilities = (score: number, probabilities: Readonly<Record<string, number>>): boolean => {
  const levels = Object.entries(probabilities)
    .map(([level, probability]) => ({
      level: Number(level),
      lower: Math.max(0, probability - reportingHalfStep),
      upper: Math.min(1, probability + reportingHalfStep),
    }))
    .sort((left, right) => left.level - right.level)
  const lowerMass = levels.reduce((sum, value) => sum + value.lower, 0)
  const lowerMean = levels.reduce((sum, value) => sum + value.level * value.lower, 0)
  const bound = (ordered: typeof levels): number => {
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
    score >= bound(levels) - reportingHalfStep - 1e-9 && score <= bound(levels.toReversed()) + reportingHalfStep + 1e-9
  )
}

export const decodeJevResponse = (request: JevRequest, input: unknown): Result.Result<JevResponse, JevContractError> =>
  Schema.decodeUnknownResult(
    JevResponseSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev response violates its contract', cause })),
    Result.flatMap((response) => {
      if (response.model !== request.model)
        return Result.fail(new JevContractError({ message: 'Jev response model differs from the request' }))
      if (!sameKeys(request.questions, response.answers)) {
        return Result.fail(new JevContractError({ message: 'Jev answer identities differ from the request' }))
      }
      for (const [name, question] of Object.entries(request.questions)) {
        const answer = response.answers[name]
        if (answer === undefined || answer.type !== question.type) {
          return Result.fail(
            new JevContractError({ message: 'Jev answer type differs from the request', question: name }),
          )
        }
        if (question.type === 'noul' || answer.type === 'noul' || question.type === 'box' || answer.type === 'box')
          continue
        const probabilities = Object.values(answer.probabilities)
        const expected =
          question.type === 'score'
            ? Object.fromEntries(question.criteria.map((description, index) => [String(index), description]))
            : question.criteria
        if (!sameKeys(expected, answer.probabilities)) {
          return Result.fail(
            new JevContractError({ message: 'Jev choice identities differ from the request', question: name }),
          )
        }
        if (!probabilitiesMatchUnitMass(probabilities)) {
          return Result.fail(
            new JevContractError({ message: 'Jev probabilities exceed the reporting allowance', question: name }),
          )
        }
        if (answer.type === 'score') {
          if (
            question.type !== 'score' ||
            answer.score > question.criteria.length - 1 ||
            !sameKeys(expected, answer.legend) ||
            Object.entries(expected).some(([level, description]) => !jsonValuesEqual(answer.legend[level], description))
          ) {
            return Result.fail(
              new JevContractError({ message: 'Jev score levels differ from the request', question: name }),
            )
          }
          if (!scoreMatchesProbabilities(answer.score, answer.probabilities)) {
            return Result.fail(
              new JevContractError({ message: 'Jev score contradicts its probability distribution', question: name }),
            )
          }
          continue
        }
        const selected = answer.probabilities[answer.choice]
        const maximum = Math.max(...probabilities)
        // Decimal probabilities can straddle the same floating-point tie (0.46 vs 0.45999999999999996).
        // This is a relative machine-precision bound, not the much wider reportingHalfStep allowance.
        // Retain the provider's choice and numbers unchanged; never promote a meaningfully lower choice.
        if (selected === undefined || maximum - selected > Number.EPSILON * maximum) {
          return Result.fail(
            new JevContractError({ message: 'Jev selected choice is not a maximum probability', question: name }),
          )
        }
      }
      return Result.succeed(response)
    }),
  )
