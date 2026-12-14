// Consolidated historical financial-only fixtures (v24 conditional & v25 funded).
// Never pass these to current execution codecs.
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { retainedIntradayExecutionModel } from '../strategy/intraday-market'
import { makeNativeChartEvidence } from './chart-evidence'
import { JevContractError, decodeJevResponse, prepareJevRequest, retainedJevModel } from './contract'
import { deriveEntryDispositionForChart } from './entry-inference'
import { verifyEntryInferenceSource, type EntryInferenceMaterial } from './entry-inference-input'
import { entryEvaluationRequestFixture as currentRequestFixture } from './entry-inference.test-support'
import { retainedJevProtocolV40Document } from './protocol'
import {
  makeRetainedConditionalChartDecisionsRequest,
  makeRetainedFundedChartDecisionsRequest,
  retainedConditionalChartAssessmentsFromResponse,
  retainedFundedChartAssessmentsFromResponse,
} from './retained-chart-questions'
import { nativeChartInference } from './retained-chart.test-support'
import { makeRetainedEntryJudgmentRequest } from './retained-entry-questions'
import {
  readSequentialInferenceCostEvidence,
  retainedConditionalQuestionPolicyHash,
  retainedFundedQuestionPolicyHash,
} from './sequential-inference-cost-evidence'

export const decodeSequentialEvaluationRequest = (
  input: unknown,
  expectedVersion: 'bayn.entry-inference-input.v3' | 'bayn.entry-inference-input.v4',
) =>
  Result.gen(function* () {
    const graph = yield* readSequentialInferenceCostEvidence({
      request: input,
      receipt: null,
      handoff: null,
      resolution: null,
    })
    if (graph.request.request.schemaVersion !== expectedVersion)
      return yield* Result.fail(
        new JevContractError({ message: `Sequential financial evidence requires ${expectedVersion}` }),
      )
    return graph.request
  })

const buildSequentialRequest = (
  current: ReturnType<typeof currentRequestFixture>,
  variant: 'conditional' | 'funded',
) => {
  const { macro: _macro, ...restNumerical } = current.request.numericalState
  const { bidMicros, askMicros, capitalMicros, cryptoFeeTier } = current.request.funding
  const input =
    variant === 'conditional'
      ? {
          ...current.request,
          numericalState: { ...current.request.numericalState, schemaVersion: 'bayn.jev-entry-state.v22' },
          schemaVersion: 'bayn.entry-inference-input.v3' as const,
          protocol: {
            ...retainedJevProtocolV40Document,
            model: retainedJevModel,
            executionModel: retainedIntradayExecutionModel,
            schemaVersion: 'bayn.jev.protocol.v24' as const,
            entrySignalPolicy: 'openai-decisions-then-jev' as const,
            inputDefinition: 'bayn.jev-entry-state.v22' as const,
            lookbackMinutes: 30 as const,
            candidateEvidencePolicy: IntradayCandidateEvidencePolicy.QuoteWithWindowTrade,
            entryQuestionPolicyHash: retainedConditionalQuestionPolicyHash,
          },
        }
      : {
          ...current.request,
          funding: { bidMicros, askMicros, capitalMicros, cryptoFeeTier },
          numericalState: { ...restNumerical, schemaVersion: 'bayn.jev-entry-state.v22' },
          schemaVersion: 'bayn.entry-inference-input.v4' as const,
          protocol: {
            ...retainedJevProtocolV40Document,
            model: retainedJevModel,
            executionModel: retainedIntradayExecutionModel,
            schemaVersion: 'bayn.jev.protocol.v25' as const,
            entrySignalPolicy: 'openai-decisions-then-jev' as const,
            inputDefinition: 'bayn.jev-entry-state.v22' as const,
            lookbackMinutes: 30 as const,
            candidateEvidencePolicy: IntradayCandidateEvidencePolicy.QuoteWithWindowTrade,
            entryQuestionPolicyHash: retainedFundedQuestionPolicyHash,
          },
        }
  const prepared = Result.getOrThrow(verifyEntryInferenceSource(input))
  const { requestId: _id, ...currentMaterial } = current
  const material = {
    ...currentMaterial,
    schemaVersion: 'bayn.jev-evaluation-request.v2' as const,
    request: input,
    requestHash: prepared.requestHash,
  }
  return Result.getOrThrow(
    decodeSequentialEvaluationRequest(
      { ...material, requestId: Result.getOrThrow(canonicalHashV1Result(material)) },
      variant === 'conditional' ? 'bayn.entry-inference-input.v3' : 'bayn.entry-inference-input.v4',
    ),
  )
}

export const conditionalEntryRequestFixture = (observedAt?: string, symbol?: string) =>
  buildSequentialRequest(currentRequestFixture(observedAt, symbol), 'conditional')

export const makeFundedEvaluationRequest = (current: ReturnType<typeof currentRequestFixture>) =>
  buildSequentialRequest(current, 'funded')

export const fundedEntryRequestFixture = (observedAt?: string, symbol?: string) =>
  makeFundedEvaluationRequest(currentRequestFixture(observedAt, symbol))

const chartInference = (input: EntryInferenceMaterial, at: string, variant: 'conditional' | 'funded') => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(input.chartSource))
  const prepared = Result.getOrThrow(
    variant === 'conditional'
      ? makeRetainedConditionalChartDecisionsRequest(chart)
      : makeRetainedFundedChartDecisionsRequest({ chart, protocol: input.protocol, funding: input.funding }),
  )
  return nativeChartInference(prepared.request, at)
}

export const conditionalChartInferenceFixture = (input: EntryInferenceMaterial, at: string) =>
  chartInference(input, at, 'conditional')

export const fundedChartInferenceFixture = (input: EntryInferenceMaterial, at: string) =>
  chartInference(input, at, 'funded')

const buildCompletion = (
  request: ReturnType<typeof conditionalEntryRequestFixture>,
  variant: 'conditional' | 'funded',
  at = request.observedAt,
  support = 0.9,
) => {
  const visual = chartInference(request.request, at, variant)
  const disposition = Result.getOrThrow(
    Result.gen(function* () {
      const chart = yield* makeNativeChartEvidence(request.request.chartSource)
      const assessments =
        variant === 'conditional'
          ? yield* retainedConditionalChartAssessmentsFromResponse(chart, visual.response)
          : yield* retainedFundedChartAssessmentsFromResponse(
              chart,
              visual.response,
              (yield* makeRetainedFundedChartDecisionsRequest({
                chart,
                protocol: request.request.protocol,
                funding: request.request.funding,
              })).request,
            )
      return yield* deriveEntryDispositionForChart(
        request.request,
        visual,
        chart,
        assessments,
        makeRetainedEntryJudgmentRequest,
      )
    }),
  )
  const material = {
    schemaVersion: variant === 'conditional' ? ('bayn.entry-handoff.v2' as const) : ('bayn.entry-handoff.v3' as const),
    requestId: request.requestId,
    inputHash: request.requestHash,
    visualRequestHash: disposition.visual.requestHash,
    recordedAt: at,
    disposition,
  }
  const handoff = { ...material, handoffHash: Result.getOrThrow(canonicalHashV1Result(material)) }
  if (disposition.status !== 'READY') return { handoff, completedAt: at, jev: { status: 'NOT_REQUESTED' } }
  const prepared = Result.getOrThrow(prepareJevRequest(disposition.jevRequest))
  const response = Result.getOrThrow(
    decodeJevResponse(prepared.request, {
      model: prepared.request.model,
      answers: Object.fromEntries(
        Object.keys(prepared.request.questions).map((name) => [
          name,
          { type: 'noul', noul: name.endsWith('_target_obstructed') ? 1 - support : support },
        ]),
      ),
      usage: { input_tokens: 200, output_tokens: 0 },
    }),
  )
  return {
    handoff,
    completedAt: at,
    jev: {
      status: 'RECEIVED',
      inference: {
        requestHash: prepared.requestHash,
        responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
        startedAt: at,
        completedAt: at,
        response,
      },
    },
  }
}

export const conditionalEntryCompletionFixture = (
  request: ReturnType<typeof conditionalEntryRequestFixture>,
  at = request.observedAt,
  support = 0.9,
) => buildCompletion(request, 'conditional', at, support)

export const fundedEntryCompletionFixture = (
  request: ReturnType<typeof fundedEntryRequestFixture>,
  at = request.observedAt,
  support = 0.9,
) => buildCompletion(request, 'funded', at, support)

export const makeSequentialEvaluationReceipt = (
  request: ReturnType<typeof conditionalEntryRequestFixture>,
  material: {
    readonly startedAt: string
    readonly completedAt: string
    readonly outcome: {
      readonly status: 'COMPLETED'
      readonly completion: ReturnType<typeof conditionalEntryCompletionFixture>
    }
  },
) =>
  Result.gen(function* () {
    const value = {
      ...material,
      schemaVersion: 'bayn.jev-evaluation-receipt.v2' as const,
      requestId: request.requestId,
    }
    const receipt = { ...value, receiptHash: yield* canonicalHashV1Result(value) }
    const graph = yield* readSequentialInferenceCostEvidence({
      request,
      receipt,
      handoff: material.outcome.completion.handoff,
      resolution: null,
    })
    if (graph.receipt === null) throw new Error('Expected retained receipt')
    return graph.receipt
  })
