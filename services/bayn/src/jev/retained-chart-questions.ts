// Read-only reproduction of OpenAI Decisions chart questions and staged transports retained in
// historical financial evidence (inputs v1–v4 and protocols v24–v36).
import { BigDecimal, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { Anchor as ModernAnchor, Presence } from './chart-assessments'
import type { NativeChartEvidence } from './chart-evidence'
import { JevContractError } from './contract'
import {
  DecisionsRequestSchema,
  decodeDecisionsResponse,
  decisionsModel,
  prepareDecisionsRequest,
  type DecisionsRequest,
  type DecisionsResponse,
} from './decisions'
import { jevEntryEconomics } from './entry-economics'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { makeChartSourceCandidates, makeEntrySourceCandidates } from './entry-proposals'

const supportPresent = {
  type: 'predicate',
  name: 'support_present',
  instructions:
    'Does the recent price sequence show a defended support level? A defended level has an observable rebound after price tests it. A low at the end of an ongoing decline is not a defended level.',
} as const
const basePresent = {
  type: 'predicate',
  name: 'base_present',
  instructions:
    'Is there a completed consolidation before the newest directional move? A consolidation is a contiguous period of overlapping candles trading in a bounded range. An uninterrupted directional move is not a consolidation.',
} as const
const unquotedPresenceQuestions = [
  supportPresent,
  {
    type: 'predicate',
    name: 'resistance_present',
    instructions:
      'Does the chart show an identifiable resistance level above the latest completed close? Repeated rejection at a level is resistance. A hypothetical price above the chart is not observed resistance.',
  },
  basePresent,
] as const
const quotedPresenceQuestions = [
  supportPresent,
  {
    type: 'predicate',
    name: 'resistance_present',
    instructions:
      'Does the chart show an identifiable resistance level above executionReference.bidUsd? Repeated rejection at a level is resistance. The latest completed close is historical; use the supplied current quote in USD. A hypothetical price above the chart is not observed resistance.',
  },
  basePresent,
] as const

const supportAnchorV1 = {
  name: 'support_anchor',
  instructions: 'Which completed bar has the low that anchors the most recently defended support level in the chart?',
} as const
const resistanceAnchorV1 = {
  name: 'resistance_anchor',
  instructions:
    'Which completed bar has the high that anchors the clearest observed overhead resistance above the latest completed close?',
} as const
const noBase = { value: 'no_base', description: 'No completed consolidation matches this question.' } as const

const v1AnchorQuestions = [
  supportAnchorV1,
  resistanceAnchorV1,
  {
    name: 'base_first_bar',
    instructions:
      'Which bar begins the most recent completed consolidation before the newest directional move? Identify the first bar of that consolidation.',
  },
  {
    name: 'base_last_bar',
    instructions:
      'Which bar ends the most recent completed consolidation before the newest directional move? Identify the last bar of that consolidation, before the move begins.',
  },
] as const
const conditionalAnchorQuestions = [supportAnchorV1, resistanceAnchorV1] as const
const unquotedSharedInstructions =
  'Read the completed one-minute candlesticks and volume for the identified symbol. Older bars are on the left. The lower histogram is traded volume. Numbers below the chart are minutes before windowEndAt and match chartLabel in the source bars. The image and source table are two representations of the same observations. Judge visible structure, without predicting future prices or using outside information.'

export const retainedChartQuestionPolicy = {
  model: decisionsModel,
  presenceQuestions: unquotedPresenceQuestions,
  anchorQuestions: v1AnchorQuestions,
  sharedInstructions: unquotedSharedInstructions,
}

const conditionalBaseEndInstructions =
  'Which bar ends the most recent completed consolidation before the newest directional move? The consolidation must contain at least two completed bars and end before the newest completed bar. Choose no_base if no such consolidation is identifiable.'
const conditionalBaseStartInstructions =
  'Evaluate a possible consolidation ending at the specified completed bar. Which earlier bar begins that same consolidation? Identify the whole contiguous interval, rather than an isolated low. Choose no_base if the observations do not establish a consolidation with this end.'
export const retainedConditionalChartQuestionPolicy = {
  model: decisionsModel,
  presenceQuestions: unquotedPresenceQuestions,
  anchorQuestions: conditionalAnchorQuestions,
  baseEndInstructions: conditionalBaseEndInstructions,
  baseStartInstructions: conditionalBaseStartInstructions,
  noBase,
  sharedInstructions: unquotedSharedInstructions,
}

const fundedSupportAnchor = {
  name: 'support_anchor',
  instructions:
    'Which offered completed bar has the low that anchors the most recently defended support below the current quote? Choose no_support if none of the offered lows represents defended support. Financial eligibility alone does not establish visible support.',
  noMatch: { value: 'no_support', description: 'None of the eligible source lows identifies defended support.' },
} as const
const fundedResistanceAnchor = {
  name: 'resistance_anchor',
  instructions:
    'Which offered completed bar has the high that anchors observed overhead resistance usable as a profit objective beyond the bounded entry? Choose no_resistance if none of the offered highs represents that structure. Financial eligibility alone does not establish visible resistance.',
  noMatch: {
    value: 'no_resistance',
    description: 'None of the eligible source highs identifies overhead resistance.',
  },
} as const
const observedResistanceAnchor = {
  name: 'resistance_anchor',
  instructions:
    'Which offered completed bar has the high that anchors the nearest identifiable overhead resistance above executionReference.bidUsd? Include resistance even when it is too close to cover trading costs. Choose no_resistance if none of the offered highs represents observed resistance.',
  noMatch: {
    value: 'no_resistance',
    description: 'None of the observed overhead highs identifies resistance.',
  },
} as const
const fundedBaseEndInstructions =
  'Which offered bar ends the most recent completed consolidation before the newest directional move? The consolidation must contain at least two completed bars and end before the newest completed bar. Offered intervals satisfy code-owned price and cost checks, which do not prove a consolidation. Choose no_base if none is identifiable.'
const fundedBaseStartInstructions =
  'Evaluate a possible consolidation ending at the specified completed bar. Which offered earlier bar begins that same consolidation? Identify the whole contiguous interval, rather than an isolated low or an uninterrupted trend. Financial eligibility does not establish visible structure. Choose no_base if none of the offered intervals is a consolidation with this end.'

export const retainedFundedChartQuestionPolicy = {
  model: decisionsModel,
  candidatePolicy: 'funded-source-anchors-for-bounded-entry-v1',
  presenceQuestions: quotedPresenceQuestions,
  anchorQuestions: [fundedSupportAnchor, fundedResistanceAnchor] as const,
  baseEndInstructions: fundedBaseEndInstructions,
  baseStartInstructions: fundedBaseStartInstructions,
  noBase,
  sharedInstructions:
    'Read the completed one-minute candlesticks and volume for the identified symbol. Older bars are on the left. The lower histogram is traded volume. Numbers below the chart are minutes before windowEndAt and match chartLabel in the source bars. The image and source table are the same observations. executionReference supplies the current bid, ask and bounded entry; the latest completed close can differ from that quote. Compare chart prices with the Usd fields, which are dollars. Micros fields are exact integer millionths of a dollar. Code filters offered anchors by executable price and cost checks, not by visual support. Inspect all bars, including closer obstructions outside the offered objectives. Judge visible structure without predicting future prices or inventing a setup to fit an eligible price.',
}

const candidateChartQuestionPolicy = {
  model: decisionsModel,
  candidatePolicy: 'observed-overhead-resistance-with-funded-proposal-preflight-v2',
  presenceQuestions: quotedPresenceQuestions,
  anchorQuestions: [fundedSupportAnchor, observedResistanceAnchor] as const,
  baseEndInstructions: fundedBaseEndInstructions,
  baseStartInstructions: fundedBaseStartInstructions,
  noBase,
  sharedInstructions:
    'Read the completed one-minute candlesticks and volume for the identified symbol. Older bars are on the left. The lower histogram is traded volume. Numbers below the chart are minutes before windowEndAt and match chartLabel in the source bars. The image and source table are the same observations. executionReference supplies the current bid, ask and bounded entry; the latest completed close can differ from that quote. Compare chart prices with the Usd fields, which are dollars. Micros fields are exact integer millionths of a dollar. Support and base candidates pass code-owned price and cost checks; resistance candidates include every observed high above the current bid, whether or not it can fund a trade. Financial eligibility does not establish visible structure. Judge visible structure without predicting future prices or inventing a setup to fit an eligible price.',
}

const observedChartQuestionPolicy = {
  model: decisionsModel,
  candidatePolicy: 'source-structure-with-funded-proposal-preflight-v3',
  presenceQuestions: quotedPresenceQuestions,
  anchorQuestions: [fundedSupportAnchor, observedResistanceAnchor] as const,
  baseEndInstructions:
    'Which offered bar ends the most recent completed consolidation before the newest directional move? The consolidation must contain at least two completed bars and end before the newest completed bar. Identify the observed structure independently of whether trading it would cover costs. Choose no_base if none is identifiable.',
  baseStartInstructions:
    'Evaluate a possible consolidation ending at the specified completed bar. Which offered earlier bar begins that same consolidation? Identify the whole contiguous interval, rather than an isolated low or an uninterrupted trend. Choose no_base if none of the offered intervals is a consolidation with this end.',
  noBase,
  sharedInstructions:
    'Read the completed one-minute candlesticks and volume for the identified symbol. Older bars are on the left. The lower histogram is traded volume. Numbers below the chart are minutes before windowEndAt and match chartLabel in the source bars. The image and source table are the same observations. executionReference supplies the current bid, ask and bounded entry; the latest completed close can differ from that quote. Compare chart prices with the Usd fields, which are dollars. Micros fields are exact integer millionths of a dollar. Anchor choices describe source price structure independently of fees and funding. Code checks whether a proposal based on the selected structure covers all modeled trading costs. Judge visible structure without predicting future prices or inventing a setup to fit an eligible price.',
}

export type ChartDecisionSource = {
  readonly chart: NativeChartEvidence
  readonly protocol: EntryInferenceMaterial['protocol']
  readonly funding: EntryInferenceMaterial['funding']
}

const barAnchorDescription = (name: string, bar: NativeChartEvidence['bars'][number]) =>
  name === 'support_anchor'
    ? `Bar labeled ${bar.chartLabel} minutes before the window end; low ${bar.low} USD at ${bar.timestamp}.`
    : name === 'resistance_anchor'
      ? `Bar labeled ${bar.chartLabel} minutes before the window end; high ${bar.high} USD at ${bar.timestamp}.`
      : `Bar labeled ${bar.chartLabel} minutes before the window end, beginning at ${bar.timestamp}.`

const decodeCachedDecisionsRequest = Schema.decodeUnknownResult(
  Schema.fromJsonString(DecisionsRequestSchema),
  strictParseOptions,
)

const buildUnquotedInput = (chart: NativeChartEvidence) =>
  [
    {
      role: 'user' as const,
      content: [
        { type: 'input_text' as const, text: unquotedSharedInstructions },
        { type: 'input_image' as const, image_url: chart.image },
        {
          type: 'input_json' as const,
          data: {
            symbol: chart.symbol,
            windowEndAt: chart.windowEndAt,
            barsHash: chart.barsHash,
            pngHash: chart.pngHash,
            bars: chart.bars,
          },
        },
      ],
    },
  ] as const

export const makeRetainedChartDecisionsRequest = (chart: NativeChartEvidence) => {
  const anchors: DecisionsRequest['questions'][number][] =
    chart.bars.length < 2
      ? []
      : v1AnchorQuestions.map((question) => ({
          type: 'choice',
          name: question.name,
          instructions: question.instructions,
          choices: chart.bars.map((bar) => ({
            value: bar.id,
            description: barAnchorDescription(question.name, bar),
          })),
        }))
  return prepareDecisionsRequest({
    model: decisionsModel,
    input: buildUnquotedInput(chart),
    questions: [...unquotedPresenceQuestions, ...anchors],
  })
}

const conditionalRequestCache = new Map<string, { readonly body: string; readonly requestHash: string }>()

export const makeRetainedConditionalChartDecisionsRequest = (chart: NativeChartEvidence) =>
  Result.gen(function* () {
    const key = yield* canonicalHashV1Result({ chart, questionPolicy: retainedConditionalChartQuestionPolicy }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Chart request source cannot be hashed', cause })),
    )
    const cached = conditionalRequestCache.get(key)
    if (cached !== undefined) {
      const request = yield* decodeCachedDecisionsRequest(cached.body).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Cached chart request cannot be decoded', cause })),
      )
      return { request, ...cached }
    }
    const anchors: DecisionsRequest['questions'][number][] =
      chart.bars.length < 2
        ? []
        : conditionalAnchorQuestions.map((question) => ({
            type: 'choice',
            name: question.name,
            instructions: question.instructions,
            choices: chart.bars.map((bar) => ({
              value: bar.id,
              description: barAnchorDescription(question.name, bar),
            })),
          }))
    const baseEnds = chart.bars.slice(1, -1)
    const baseQuestions: DecisionsRequest['questions'][number][] =
      baseEnds.length === 0
        ? []
        : [
            {
              type: 'choice',
              name: 'base_last_bar',
              instructions: conditionalBaseEndInstructions,
              choices: [
                ...baseEnds.map((bar) => ({
                  value: bar.id,
                  description: `Consolidation ends at bar labeled ${bar.chartLabel} minutes before windowEndAt, beginning at ${bar.timestamp}.`,
                })),
                noBase,
              ],
            },
            ...baseEnds.map((end) => ({
              type: 'choice' as const,
              name: `base_first_bar_ending_${end.chartLabel}`,
              instructions: `${conditionalBaseStartInstructions} The specified end is bar labeled ${end.chartLabel} minutes before windowEndAt, beginning at ${end.timestamp}.`,
              choices: [
                ...chart.bars
                  .filter((bar) => bar.timestamp < end.timestamp)
                  .map((bar) => ({
                    value: bar.id,
                    description: `Consolidation begins at bar labeled ${bar.chartLabel} minutes before windowEndAt, beginning at ${bar.timestamp}.`,
                  })),
                noBase,
              ],
            })),
          ]
    const prepared = yield* prepareDecisionsRequest({
      model: decisionsModel,
      input: buildUnquotedInput(chart),
      questions: [...unquotedPresenceQuestions, ...anchors, ...baseQuestions],
    })
    if (conditionalRequestCache.size >= 32) {
      const oldest = conditionalRequestCache.keys().next()
      if (oldest.done === false) conditionalRequestCache.delete(oldest.value)
    }
    conditionalRequestCache.set(key, { body: prepared.body, requestHash: prepared.requestHash })
    return prepared
  })

type QuotedChartPolicy =
  | typeof retainedFundedChartQuestionPolicy
  | typeof candidateChartQuestionPolicy
  | typeof observedChartQuestionPolicy

type QuotedChartRequestVariant = {
  readonly policy: QuotedChartPolicy
  readonly candidateSource: 'funded' | 'candidate' | 'observed'
  readonly includeBreakEvenUsd: boolean
}

type PreparedChartRequest = {
  readonly body: string
  readonly requestHash: string
  readonly sourceFeasible: boolean
}
const quotedRequestCache = new Map<string, PreparedChartRequest>()

const buildQuotedDecisionsChartRequest = (
  variant: QuotedChartRequestVariant,
  source: ChartDecisionSource,
  stage: 'ALL' | 'CHART' | { readonly selectedEnd: string },
) =>
  Result.gen(function* () {
    const { chart, protocol, funding } = source
    const { policy } = variant
    // Revalidation must hash actual source content; claimed chart hashes cannot establish cache identity.
    const key = yield* canonicalHashV1Result({
      chart,
      protocol,
      funding,
      stage,
      questionPolicy: policy,
      includeBreakEvenUsd: variant.includeBreakEvenUsd,
    })
    const cached = quotedRequestCache.get(key)
    if (cached !== undefined)
      return yield* decodeCachedDecisionsRequest(cached.body).pipe(Result.map((request) => ({ ...cached, request })))
    const bidMicros = BigInt(funding.bidMicros)
    const economics = yield* jevEntryEconomics({
      feeAt: chart.windowEndAt,
      protocol,
      symbol: chart.symbol,
      bidMicros,
      askMicros: BigInt(funding.askMicros),
      capitalMicros: funding.capitalMicros,
      cryptoFeeTier: funding.cryptoFeeTier,
    })
    const fundable =
      economics === null
        ? { supportBarIds: [] as readonly string[], resistanceBarIds: [] as readonly string[], baseWindows: [] }
        : yield* makeEntrySourceCandidates({ chart, protocol, economics, bidMicros })
    const candidates =
      variant.candidateSource === 'observed' ? makeChartSourceCandidates({ chart, bidMicros }) : fundable
    const anchors: DecisionsRequest['questions'][number][] = policy.anchorQuestions.flatMap((question) => {
      const ids =
        question.name === 'support_anchor'
          ? candidates.supportBarIds
          : variant.candidateSource === 'candidate'
            ? chart.bars
                .filter((bar) =>
                  BigDecimal.isGreaterThan(BigDecimal.fromNumberUnsafe(bar.high), BigDecimal.make(bidMicros, 6)),
                )
                .map((bar) => bar.id)
            : candidates.resistanceBarIds
      if (ids.length === 0) return []
      return [
        {
          type: 'choice',
          name: question.name,
          instructions: question.instructions,
          choices: [
            ...chart.bars
              .filter((bar) => ids.includes(bar.id))
              .map((bar) => ({ value: bar.id, description: barAnchorDescription(question.name, bar) })),
            question.noMatch,
          ],
        },
      ]
    })
    const baseEnds = chart.bars.filter((bar) => candidates.baseWindows.some((span) => span.lastBarId === bar.id))
    const selectedEnds =
      stage === 'CHART' ? [] : stage === 'ALL' ? baseEnds : baseEnds.filter((end) => end.id === stage.selectedEnd)
    const baseQuestions: DecisionsRequest['questions'][number][] =
      baseEnds.length === 0
        ? []
        : [
            ...(typeof stage === 'object'
              ? []
              : [
                  {
                    type: 'choice' as const,
                    name: 'base_last_bar',
                    instructions: policy.baseEndInstructions,
                    choices: [
                      ...baseEnds.map((bar) => ({
                        value: bar.id,
                        description: `Consolidation ends at bar labeled ${bar.chartLabel} minutes before windowEndAt, beginning at ${bar.timestamp}.`,
                      })),
                      noBase,
                    ],
                  },
                ]),
            ...selectedEnds.map((end) => ({
              type: 'choice' as const,
              name: `base_first_bar_ending_${end.chartLabel}`,
              instructions: `${policy.baseStartInstructions} The specified end is bar labeled ${end.chartLabel} minutes before windowEndAt, beginning at ${end.timestamp}.`,
              choices: [
                ...chart.bars
                  .filter((bar) =>
                    candidates.baseWindows.some((span) => span.lastBarId === end.id && span.firstBarId === bar.id),
                  )
                  .map((bar) => ({
                    value: bar.id,
                    description: `Consolidation begins at bar labeled ${bar.chartLabel} minutes before windowEndAt, beginning at ${bar.timestamp}.`,
                  })),
                noBase,
              ],
            })),
          ]
    const prepared = yield* prepareDecisionsRequest({
      model: decisionsModel,
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: policy.sharedInstructions },
            { type: 'input_image', image_url: chart.image },
            {
              type: 'input_json',
              data: {
                symbol: chart.symbol,
                windowEndAt: chart.windowEndAt,
                barsHash: chart.barsHash,
                pngHash: chart.pngHash,
                bars: chart.bars,
                executionReference: {
                  bidUsd: Number(bidMicros) / 1_000_000,
                  askUsd: Number(BigInt(funding.askMicros)) / 1_000_000,
                  maximumEntryPriceUsd: economics?.maximumEntryPriceUsd ?? null,
                  bidMicros: funding.bidMicros,
                  askMicros: funding.askMicros,
                  maximumEntryPriceMicros: economics?.maximumEntryPriceMicros ?? null,
                  ...(variant.includeBreakEvenUsd
                    ? { takeProfitBreakEvenLimitUsd: economics?.takeProfitBreakEvenLimitUsd ?? null }
                    : {}),
                  maximumHoldingMinutes: protocol.maximumHoldingMinutes,
                },
              },
            },
          ],
        },
      ],
      questions:
        typeof stage === 'object' ? baseQuestions : [...policy.presenceQuestions, ...anchors, ...baseQuestions],
    })
    const reusable = {
      body: prepared.body,
      requestHash: prepared.requestHash,
      sourceFeasible:
        fundable.baseWindows.length > 0 || (fundable.supportBarIds.length > 0 && fundable.resistanceBarIds.length > 0),
    }
    if (quotedRequestCache.size >= 64) {
      const oldest = quotedRequestCache.keys().next()
      if (oldest.done === false) quotedRequestCache.delete(oldest.value)
    }
    quotedRequestCache.set(key, reusable)
    return yield* decodeCachedDecisionsRequest(reusable.body).pipe(Result.map((request) => ({ ...reusable, request })))
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Executable chart questions could not be prepared', cause }),
    ),
  )

const fundedVariant: QuotedChartRequestVariant = {
  policy: retainedFundedChartQuestionPolicy,
  candidateSource: 'funded',
  includeBreakEvenUsd: true,
}
const candidateVariant: QuotedChartRequestVariant = {
  policy: candidateChartQuestionPolicy,
  candidateSource: 'candidate',
  includeBreakEvenUsd: true,
}
const observedVariant: QuotedChartRequestVariant = {
  policy: observedChartQuestionPolicy,
  candidateSource: 'observed',
  includeBreakEvenUsd: false,
}

export const makeRetainedFundedChartDecisionsRequest = (source: ChartDecisionSource) =>
  buildQuotedDecisionsChartRequest(fundedVariant, source, 'ALL')

const V1Anchor = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('ASSESSED'),
    barId: Schema.NonEmptyString,
    probability: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  }),
  Schema.Struct({ status: Schema.Literal('SOURCE_SINGLETON'), barId: Schema.NonEmptyString }),
  Schema.Struct({ status: Schema.Literal('REFUSED') }),
])
const V2Anchor = Schema.Union([V1Anchor, Schema.Struct({ status: Schema.Literal('NOT_IDENTIFIED') })])

const chartAssessmentsStruct = <
  V extends 'bayn.chart-assessments.v1' | 'bayn.chart-assessments.v2' | 'bayn.chart-assessments.v3',
  A extends Schema.Top,
>(
  version: V,
  anchor: A,
) =>
  Schema.Struct({
    schemaVersion: Schema.Literal(version),
    symbol: SymbolSchema,
    windowEndAt: UtcInstantSchema,
    barsHash: Sha256Schema,
    pngHash: Sha256Schema,
    support: Schema.Struct({ presence: Presence, anchor }),
    resistance: Schema.Struct({ presence: Presence, anchor }),
    base: Schema.Struct({ presence: Presence, first: anchor, last: anchor }),
  })

export const RetainedChartAssessmentsSchema = chartAssessmentsStruct('bayn.chart-assessments.v1', V1Anchor)
export type RetainedChartAssessments = typeof RetainedChartAssessmentsSchema.Type

export const RetainedConditionalChartAssessmentsSchema = chartAssessmentsStruct('bayn.chart-assessments.v2', V2Anchor)
export type RetainedConditionalChartAssessments = typeof RetainedConditionalChartAssessmentsSchema.Type
export type RetainedConditionalChartAssessmentsMaterial = Omit<RetainedConditionalChartAssessments, 'schemaVersion'> & {
  readonly schemaVersion: 'bayn.chart-assessments.v1' | 'bayn.chart-assessments.v2'
}

export const RetainedFundedChartAssessmentsSchema = chartAssessmentsStruct('bayn.chart-assessments.v3', ModernAnchor)
export type RetainedFundedChartAssessments = typeof RetainedFundedChartAssessmentsSchema.Type

const invalidAssessment = () =>
  Result.fail(new JevContractError({ message: 'Chart assessment does not match its source-bound question' }))

const decodePresenceAnswer = (
  response: DecisionsResponse,
  name: string,
): Result.Result<typeof Presence.Type, JevContractError> => {
  const answer = response.answers.find((value) => value.name === name)
  if (answer?.type === 'refusal') return Result.succeed({ status: 'REFUSED' })
  return answer?.type === 'predicate'
    ? Result.succeed({ status: 'ASSESSED', probability: answer.probability })
    : invalidAssessment()
}

const decodeChoiceAnswer = (
  response: DecisionsResponse,
  name: string,
  notIdentifiedValues: readonly string[],
): Result.Result<typeof ModernAnchor.Type, JevContractError> => {
  const answer = response.answers.find((value) => value.name === name)
  if (answer?.type === 'refusal') return Result.succeed({ status: 'REFUSED' })
  if (answer?.type !== 'choice' || typeof answer.choice !== 'string') return invalidAssessment()
  if (notIdentifiedValues.includes(answer.choice)) return Result.succeed({ status: 'NOT_IDENTIFIED' })
  const probability = answer.probabilities.find((value) => value.value === answer.choice)?.probability
  return probability === undefined
    ? invalidAssessment()
    : Result.succeed({ status: 'ASSESSED', barId: answer.choice, probability })
}

export const retainedChartAssessments = (chart: NativeChartEvidence, input: unknown) =>
  Result.gen(function* () {
    const prepared = yield* makeRetainedChartDecisionsRequest(chart)
    const response = yield* decodeDecisionsResponse(prepared.request, input)
    const anchor = (name: string): Result.Result<typeof V1Anchor.Type, JevContractError> => {
      const only = chart.bars[0]
      if (chart.bars.length === 1 && only !== undefined)
        return Result.succeed({ status: 'SOURCE_SINGLETON', barId: only.id })
      return decodeChoiceAnswer(response, name, []) as Result.Result<typeof V1Anchor.Type, JevContractError>
    }
    return {
      schemaVersion: 'bayn.chart-assessments.v1' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: {
        presence: yield* decodePresenceAnswer(response, 'support_present'),
        anchor: yield* anchor('support_anchor'),
      },
      resistance: {
        presence: yield* decodePresenceAnswer(response, 'resistance_present'),
        anchor: yield* anchor('resistance_anchor'),
      },
      base: {
        presence: yield* decodePresenceAnswer(response, 'base_present'),
        first: yield* anchor('base_first_bar'),
        last: yield* anchor('base_last_bar'),
      },
    } satisfies RetainedChartAssessments
  })

export const retainedConditionalChartAssessmentsFromResponse = (
  chart: NativeChartEvidence,
  response: DecisionsResponse,
) =>
  Result.gen(function* () {
    const anchor = (name: string): Result.Result<typeof V2Anchor.Type, JevContractError> => {
      const only = chart.bars[0]
      if (chart.bars.length === 1 && only !== undefined)
        return Result.succeed({ status: 'SOURCE_SINGLETON', barId: only.id })
      return decodeChoiceAnswer(response, name, ['no_base'])
    }
    const base = yield* Result.gen(function* () {
      const presenceEvidence = yield* decodePresenceAnswer(response, 'base_present')
      if (chart.bars.length < 3)
        return {
          presence: presenceEvidence,
          first: { status: 'NOT_IDENTIFIED' as const },
          last: { status: 'NOT_IDENTIFIED' as const },
        }
      const last = yield* anchor('base_last_bar')
      if (last.status === 'REFUSED' || last.status === 'NOT_IDENTIFIED')
        return { presence: presenceEvidence, first: last, last }
      if (last.status !== 'ASSESSED') return yield* invalidAssessment()
      const end = chart.bars.find((bar) => bar.id === last.barId)
      if (end === undefined) return yield* invalidAssessment()
      const first = yield* anchor(`base_first_bar_ending_${end.chartLabel}`)
      return { presence: presenceEvidence, first, last }
    })
    return {
      schemaVersion: 'bayn.chart-assessments.v2' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: {
        presence: yield* decodePresenceAnswer(response, 'support_present'),
        anchor: yield* anchor('support_anchor'),
      },
      resistance: {
        presence: yield* decodePresenceAnswer(response, 'resistance_present'),
        anchor: yield* anchor('resistance_anchor'),
      },
      base,
    } satisfies RetainedConditionalChartAssessments
  })

const decodeQuotedChartAssessments = <V extends 'bayn.chart-assessments.v3' | 'bayn.chart-assessments.v4'>(
  schemaVersion: V,
  chart: NativeChartEvidence,
  response: DecisionsResponse,
  request: DecisionsRequest,
) =>
  Result.gen(function* () {
    const asked = new Set(request.questions.map((question) => question.name))
    const anchor = (name: string): Result.Result<typeof ModernAnchor.Type, JevContractError> =>
      !asked.has(name)
        ? Result.succeed({ status: 'NOT_IDENTIFIED' })
        : decodeChoiceAnswer(response, name, ['no_base', 'no_support', 'no_resistance'])
    const base = yield* Result.gen(function* () {
      const presenceEvidence = yield* decodePresenceAnswer(response, 'base_present')
      if (!asked.has('base_last_bar'))
        return {
          presence: presenceEvidence,
          first: { status: 'NOT_IDENTIFIED' as const },
          last: { status: 'NOT_IDENTIFIED' as const },
        }
      const last = yield* anchor('base_last_bar')
      if (last.status === 'REFUSED' || last.status === 'NOT_IDENTIFIED')
        return { presence: presenceEvidence, first: last, last }
      if (last.status !== 'ASSESSED') return yield* invalidAssessment()
      const end = chart.bars.find((bar) => bar.id === last.barId)
      if (end === undefined) return yield* invalidAssessment()
      const first = yield* anchor(`base_first_bar_ending_${end.chartLabel}`)
      return { presence: presenceEvidence, first, last }
    })
    return {
      schemaVersion,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: {
        presence: yield* decodePresenceAnswer(response, 'support_present'),
        anchor: yield* anchor('support_anchor'),
      },
      resistance: {
        presence: yield* decodePresenceAnswer(response, 'resistance_present'),
        anchor: yield* anchor('resistance_anchor'),
      },
      base,
    }
  })

export const retainedFundedChartAssessmentsFromResponse = (
  chart: NativeChartEvidence,
  response: DecisionsResponse,
  request: DecisionsRequest,
): Result.Result<RetainedFundedChartAssessments, JevContractError> =>
  decodeQuotedChartAssessments('bayn.chart-assessments.v3', chart, response, request)

const StageResponse = Schema.Struct({ requestHash: Sha256Schema, responseHash: Sha256Schema, response: Schema.Unknown })

const decodeBoundDecisionsStageResponse = (
  prepared: { readonly request: DecisionsRequest; readonly requestHash: string },
  input: unknown,
) =>
  Result.gen(function* () {
    const receipt = yield* Schema.decodeUnknownResult(
      StageResponse,
      strictParseOptions,
    )(input).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Invalid chart stage response identity', cause })),
    )
    const response = yield* decodeDecisionsResponse(prepared.request, receipt.response)
    const responseHash = yield* canonicalHashV1Result(response)
    if (receipt.requestHash !== prepared.requestHash || receipt.responseHash !== responseHash)
      return yield* Result.fail(
        new JevContractError({ message: 'Chart stage response does not match its source-bound request' }),
      )
    return { response, responseHash }
  })

const makeDecisionsStagedChartTransport = <
  T extends 'funded-chart-then-selected-base-start.v2' | 'source-chart-then-selected-base-start.v3',
>(
  variant: QuotedChartRequestVariant,
  transport: T,
  emptyIntervalsMessage: string,
) => {
  const stagedChartQuestionPolicy = {
    ...variant.policy,
    transport,
    predecessor: 'canonical-chart-request-and-response-hashes',
    skip: ['INSUFFICIENT_BARS', 'NO_ELIGIBLE_BASE', 'END_REFUSED', 'NO_BASE'],
  } as const
  const makeInitialChartStageRequest = (source: ChartDecisionSource) =>
    buildQuotedDecisionsChartRequest(variant, source, 'CHART')
  const selectedBaseStartFromChart = (
    source: ChartDecisionSource,
    initial: Result.Result.Success<ReturnType<typeof makeInitialChartStageRequest>>,
    decoded: Result.Result.Success<ReturnType<typeof decodeBoundDecisionsStageResponse>>,
  ) =>
    Result.gen(function* () {
      const { chart } = source
      const { response, responseHash } = decoded
      const predecessor = { requestHash: initial.requestHash, responseHash }
      if (chart.bars.length < 3)
        return { status: 'NOT_REQUESTED' as const, reason: 'INSUFFICIENT_BARS' as const, predecessor }
      if (!initial.request.questions.some((question) => question.name === 'base_last_bar'))
        return { status: 'NOT_REQUESTED' as const, reason: 'NO_ELIGIBLE_BASE' as const, predecessor }
      const answer = response.answers.find((value) => value.name === 'base_last_bar')
      if (answer?.type === 'refusal')
        return { status: 'NOT_REQUESTED' as const, reason: 'END_REFUSED' as const, predecessor }
      if (answer?.type === 'choice' && answer.choice === 'no_base')
        return { status: 'NOT_REQUESTED' as const, reason: 'NO_BASE' as const, predecessor }
      const end = chart.bars.slice(1, -1).find((bar) => answer?.type === 'choice' && bar.id === answer.choice)
      if (end === undefined)
        return yield* Result.fail(new JevContractError({ message: 'Selected base end is not an eligible source bar' }))
      const selected = yield* buildQuotedDecisionsChartRequest(variant, source, { selectedEnd: end.id })
      if (selected.request.questions.length !== 1)
        return yield* Result.fail(new JevContractError({ message: emptyIntervalsMessage }))
      const input = selected.request.input
      const prepared = yield* prepareDecisionsRequest({
        ...selected.request,
        input: [
          {
            ...input[0],
            content: [
              input[0].content[0],
              input[0].content[1],
              {
                type: 'input_json',
                data: { source: input[0].content[2].data, predecessor, selectedEnd: end.id },
              },
            ],
          },
        ],
      })
      return { status: 'PREPARED' as const, predecessor, selectedEnd: end.id, ...prepared }
    })
  const makeSelectedBaseStartStageRequest = (source: ChartDecisionSource, initialResponse: unknown) =>
    Result.gen(function* () {
      const initial = yield* makeInitialChartStageRequest(source)
      const decoded = yield* decodeBoundDecisionsStageResponse(initial, initialResponse)
      return yield* selectedBaseStartFromChart(source, initial, decoded)
    })
  const decodeSelectedBaseStartStageResponse = (
    source: ChartDecisionSource,
    initialResponse: unknown,
    input: unknown,
  ) =>
    Result.gen(function* () {
      const stage = yield* makeSelectedBaseStartStageRequest(source, initialResponse)
      if (stage.status !== 'PREPARED')
        return yield* Result.fail(
          new JevContractError({ message: 'Base start response has no requested predecessor stage' }),
        )
      const decoded = yield* decodeBoundDecisionsStageResponse(stage, input)
      return { requestHash: stage.requestHash, predecessor: stage.predecessor, ...decoded }
    })
  const stagedChartAssessments = (source: ChartDecisionSource, initial: unknown, baseStart: unknown) =>
    Result.gen(function* () {
      const prepared = yield* makeInitialChartStageRequest(source)
      const chartResponse = yield* decodeBoundDecisionsStageResponse(prepared, initial)
      const next = yield* selectedBaseStartFromChart(source, prepared, chartResponse)
      if (next.status === 'NOT_REQUESTED') {
        if (baseStart !== null)
          return yield* Result.fail(new JevContractError({ message: 'Skipped base start has unexpected response' }))
        return yield* decodeQuotedChartAssessments(
          'bayn.chart-assessments.v4',
          source.chart,
          chartResponse.response,
          prepared.request,
        )
      }
      const base = yield* decodeBoundDecisionsStageResponse(next, baseStart)
      // Combine only validated answers for pure structural derivation; original receipts remain separate evidence.
      return yield* decodeQuotedChartAssessments(
        'bayn.chart-assessments.v4',
        source.chart,
        {
          ...chartResponse.response,
          answers: [...chartResponse.response.answers, ...base.response.answers],
        },
        { ...prepared.request, questions: [...prepared.request.questions, ...next.request.questions] },
      )
    })
  return {
    stagedChartQuestionPolicy,
    makeInitialChartStageRequest,
    makeSelectedBaseStartStageRequest,
    decodeSelectedBaseStartStageResponse,
    stagedChartAssessments,
  }
}

export const retainedFilteredChartStages = makeDecisionsStagedChartTransport(
  fundedVariant,
  'funded-chart-then-selected-base-start.v2',
  'Selected base end has no funded source intervals',
)

export const retainedCandidateChartStages = makeDecisionsStagedChartTransport(
  candidateVariant,
  'funded-chart-then-selected-base-start.v2',
  'Selected base end has no funded source intervals',
)

export const retainedObservedChartStages = makeDecisionsStagedChartTransport(
  observedVariant,
  'source-chart-then-selected-base-start.v3',
  'Selected base end has no eligible source intervals',
)

export type DecisionsStagedChartCodecs = typeof retainedObservedChartStages
