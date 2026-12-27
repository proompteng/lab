import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { retainedJevProtocolV46Document } from './protocol'
import { canonicalHashV1Result } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import {
  decodeJevBatchPlan,
  decodeJevBatchResult,
  isVerifiedJevBatchPlan,
  isVerifiedJevBatchResult,
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  JevEntryExclusion,
  JevSourceExclusion,
  makeJevBatchPlan,
  jevBatchQuestionSetHash,
  makeJevBatchResult,
  prepareJevBatchPlan,
  usableEntryBatchInferences,
  usablePreparedJevBatchInferences,
  type JevBatchPlan,
  type PreparedJevBatchCandidate,
  type PreparedJevBatchPlan,
} from './batch'
import { JevFailure } from './contract'
import {
  decodePreparedJevEvaluationReceipt,
  JevAvailabilityReason,
  JevOutcome,
  makeJevEvaluationReceipt,
  makeJevEvaluationRequest,
  prepareJevEvaluationRequest,
  type PreparedJevEvaluationRequest,
} from './evidence'
import { decodePreparedEntryInferenceCompletion } from './entry-inference-evidence'
import {
  prepareEntryInferenceInput,
  preparedEntryInferenceSource,
  type PreparedEntryInferenceInput,
  type PreparedEntryInferenceSource,
} from './entry-inference-input'
import { makeNativeChartEvidence } from './chart-evidence'
import { makeInitialChartStageRequest, stagedChartQuestionPolicy } from './staged-chart-questions'
import { entryJudgmentPolicy, symmetricEntryJudgmentPolicy } from './entry-questions'
import { symmetricShortEntryJudgmentPolicy } from './short-entry-questions'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { evaluationRequestFixture } from './test-support'
import { entryEvaluationRequestFixture, entryCompletionFixture } from './entry-inference.test-support'
import type { EntryInferenceCompletion } from './entry-inference'
import type { JevEvaluationReceipt, JevEvaluationRequest } from './evidence'

const request = evaluationRequestFixture()
const second = entryEvaluationRequestFixture(request.observedAt, 'AMZN')
const planMaterial = {
  schemaVersion: JevBatchPlanVersion.V8,
  cycleId: request.cycleId,
  authorityGenerationHash: request.authorityGenerationHash,
  observationHash: 'd'.repeat(64),
  protocolHash: 'e'.repeat(64),
  snapshotId: request.snapshotId,
  observedAt: request.observedAt,
  expiresAt: request.expiresAt,
  questionSetHash: Result.getOrThrow(
    jevBatchQuestionSetHash([request, second].map((request) => ({ symbol: request.symbol, request }))),
  ),
  candidates: [
    { symbol: 'AAPL', status: JevCandidatePlanStatus.Requested, request },
    { symbol: 'AMZN', status: JevCandidatePlanStatus.Requested, request: second },
    {
      symbol: 'NVDA',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevSourceExclusion.NotReady,
      message: 'No complete window',
    },
  ],
}
const plan = Result.getOrThrow(makeJevBatchPlan(planMaterial))
test('120-bar funded batch admission binds bounded CHART and complete selected-start policy', () => {
  const original = entryEvaluationRequestFixture(undefined, undefined, undefined, retainedJevProtocolV46Document)
  const bars = Array.from({ length: 120 }, (_, index) => ({
    minuteBeforeWindowEnd: 120 - index,
    open: 100,
    high: index === 119 ? 108 : 102,
    low: 97,
    close: index === 119 ? 104 : 101,
    volume: 100,
  }))
  const prepared = Result.getOrThrow(
    prepareEntryInferenceInput({
      ...original.request,
      chartSource: { ...original.request.chartSource, bars },
      numericalState: { ...original.request.numericalState, candidate: { symbol: original.symbol, bars1m: bars } },
    }),
  )
  const { requestId: _requestId, ...material } = original
  const current = Result.getOrThrow(
    makeJevEvaluationRequest({ ...material, request: prepared.input, requestHash: prepared.requestHash }),
  )
  const candidates = [{ symbol: current.symbol, status: JevCandidatePlanStatus.Requested, request: current }]
  const questionSetHash = Result.getOrThrow(jevBatchQuestionSetHash(candidates))
  const chart = Result.getOrThrow(makeNativeChartEvidence(prepared.input.chartSource))
  const visual = Result.getOrThrow(
    makeInitialChartStageRequest({ chart, protocol: prepared.input.protocol, funding: prepared.input.funding }),
  )
  expect(questionSetHash).toBe(
    Result.getOrThrow(
      canonicalHashV1Result([
        {
          symbol: current.symbol,
          visual: { model: visual.request.model, questions: visual.request.questions },
          staged: { policy: stagedChartQuestionPolicy, inputHash: prepared.requestHash },
          jev: {
            ...symmetricEntryJudgmentPolicy,
            model: prepared.input.protocol.model,
            short: symmetricShortEntryJudgmentPolicy,
          },
        },
      ]),
    ),
  )
  const batch = Result.getOrThrow(
    makeJevBatchPlan({
      ...planMaterial,
      cycleId: current.cycleId,
      authorityGenerationHash: current.authorityGenerationHash,
      snapshotId: current.snapshotId,
      observedAt: current.observedAt,
      expiresAt: current.expiresAt,
      candidates,
      questionSetHash,
    }),
  )
  expect(Result.isSuccess(decodeJevBatchPlan(batch))).toBe(true)
  const { batchId: _batchId, ...batchMaterial } = batch
  const forged = {
    ...batchMaterial,
    questionSetHash: Result.getOrThrow(
      canonicalHashV1Result([
        {
          symbol: current.symbol,
          visual: { model: visual.request.model, questions: visual.request.questions },
          jev: entryJudgmentPolicy,
        },
      ]),
    ),
  }
  expect(Result.isFailure(makeJevBatchPlan(forged))).toBe(true)
})
const time = (ms: number) => Date.parse(request.observedAt) + ms
const at = (ms: number) => new Date(time(ms)).toISOString()
const resultMaterial = (
  batch: JevBatchPlan = plan,
  completion = 400,
  inferenceAt: (request: JevEvaluationRequest, index: number) => EntryInferenceCompletion = (request) =>
    entryCompletionFixture(request),
) => ({
  schemaVersion: 'bayn.jev-batch-result.v1',
  batchId: batch.batchId,
  completedAt: at(completion),
  candidates: batch.candidates.map((candidate, index) => {
    if (candidate.status === JevCandidatePlanStatus.Excluded)
      return { symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded }
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(candidate.request, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: candidate.request.requestId,
        startedAt: at(0),
        completedAt: at((index + 1) * 100),
        outcome: { status: JevOutcome.Completed, completion: inferenceAt(candidate.request, index) },
      }),
    )
    return {
      symbol: candidate.symbol,
      status: JevCandidateResultStatus.Resolved,
      requestId: candidate.request.requestId,
      receipt,
      resolution: Result.getOrThrow(
        makeJevResolution(candidate.request, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: candidate.request.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      ),
    }
  }),
})

describe('complete Jev batch evidence', () => {
  test('machine-precision atomic judgments retain their exact answer and source identity', () => {
    const tied = entryCompletionFixture(request, request.observedAt, 0.7 - Number.EPSILON)
    const result = Result.getOrThrow(
      makeJevBatchResult(
        plan,
        resultMaterial(plan, 400, (candidate, index) => (index === 0 ? tied : entryCompletionFixture(candidate))),
      ),
    )
    const retained = Result.getOrThrow(decodeJevBatchResult(plan, JSON.parse(JSON.stringify(result))))
    const inferences = Result.getOrThrow(usableEntryBatchInferences(plan, retained, time(450), JevBatchPlanVersion.V8))
    expect(inferences.map((value) => value.symbol)).toEqual(['AAPL', 'AMZN'])
    expect(inferences[0]?.inference).toEqual(tied)
    expect(inferences[1]?.inference).toEqual(entryCompletionFixture(second))
    expect(
      Result.isFailure(usableEntryBatchInferences(plan, retained, Date.parse(plan.expiresAt), JevBatchPlanVersion.V8)),
    ).toBe(true)
  })

  test('binds every candidate and reproduces every inference without a provider', () => {
    expect(Result.getOrThrow(decodeJevBatchPlan(JSON.parse(JSON.stringify(plan))))).toEqual(plan)
    const result = Result.getOrThrow(makeJevBatchResult(plan, resultMaterial()))
    expect(Result.getOrThrow(decodeJevBatchResult(plan, JSON.parse(JSON.stringify(result))))).toEqual(result)
    const inferences = Result.getOrThrow(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.V8))
    expect(inferences.map((value) => value.symbol)).toEqual(['AAPL', 'AMZN'])
    expect(inferences.map((value) => value.requestId)).toEqual([request.requestId, second.requestId])
    expect(result.candidates[2]).toEqual({ symbol: 'NVDA', status: JevCandidateResultStatus.Excluded })
  })

  test('only quote-ineligible candidates can justify a zero-inference entry batch', () => {
    const candidates = [
      {
        symbol: 'AAPL',
        status: JevCandidatePlanStatus.Excluded,
        reason: JevEntryExclusion.Spread,
        message: 'Verified wide entry quote',
      },
      {
        symbol: 'AMZN',
        status: JevCandidatePlanStatus.Excluded,
        reason: JevSourceExclusion.NotReady,
        message: 'Missing complete source window',
      },
    ]
    expect(
      Result.isFailure(makeJevBatchPlan({ ...planMaterial, schemaVersion: 'bayn.jev-batch-plan.v1', candidates })),
    ).toBe(true)
    const mixed = Result.getOrThrow(
      makeJevBatchPlan({
        ...planMaterial,
        schemaVersion: JevBatchPlanVersion.V8,
        candidates,
        questionSetHash: Result.getOrThrow(canonicalHashV1Result([])),
      }),
    )
    const result = Result.getOrThrow(makeJevBatchResult(mixed, resultMaterial(mixed)))
    expect(Result.isFailure(usableEntryBatchInferences(mixed, result, time(450), JevBatchPlanVersion.V8))).toBe(true)
    expect(usableEntryBatchInferences(mixed, result, time(450), JevBatchPlanVersion.V8)).toMatchObject({
      failure: { availabilityReason: 'NO_USABLE_CANDIDATES' },
    })
    const versionThree = Result.getOrThrow(
      makeJevBatchPlan({
        ...planMaterial,
        schemaVersion: JevBatchPlanVersion.V8,
        candidates,
        questionSetHash: Result.getOrThrow(canonicalHashV1Result([])),
      }),
    )
    const versionThreeResult = Result.getOrThrow(makeJevBatchResult(versionThree, resultMaterial(versionThree)))
    expect(
      Result.isFailure(usableEntryBatchInferences(versionThree, versionThreeResult, time(450), JevBatchPlanVersion.V8)),
    ).toBe(true)
  })

  test('rejects mixed observations, generation, time, questions and duplicate or reordered candidates', () => {
    for (const change of [
      { cycleId: 'f'.repeat(64) },
      { authorityGenerationHash: 'f'.repeat(64) },
      { snapshotId: 'f'.repeat(64) },
      { observedAt: at(1) },
      { expiresAt: at(9999) },
      { questionSetHash: 'f'.repeat(64) },
      { benchmarkSymbol: 'AAPL' },
      { candidates: planMaterial.candidates.toReversed() },
      { candidates: [planMaterial.candidates[0], ...planMaterial.candidates] },
      { candidates: [] },
    ])
      expect(Result.isFailure(makeJevBatchPlan({ ...planMaterial, ...change }))).toBe(true)
    expect(Result.isFailure(decodeJevBatchPlan({ ...plan, observationHash: 'f'.repeat(64) }))).toBe(true)
  })

  test('rejects omitted, substituted, extra, duplicate and reordered candidate results even when rehashed', () => {
    const material = resultMaterial()
    for (const candidates of [
      material.candidates.slice(0, 1),
      material.candidates.toReversed(),
      [...material.candidates, material.candidates[0]],
      [material.candidates[0], material.candidates[0], material.candidates[2]],
      [{ ...material.candidates[1], symbol: 'AAPL' }, material.candidates[1], material.candidates[2]],
      [{ symbol: 'AAPL', status: JevCandidateResultStatus.Excluded }, ...material.candidates.slice(1)],
    ]) {
      const changed = { ...material, candidates }
      expect(
        Result.isFailure(
          decodeJevBatchResult(plan, { ...changed, resultHash: Result.getOrThrow(canonicalHashV1Result(changed)) }),
        ),
      ).toBe(true)
    }
  })

  test('selection waits for the slowest result and retains the whole completion and persistence delay', () => {
    expect(Result.isFailure(makeJevBatchResult(plan, resultMaterial(plan, 150)))).toBe(true)
    const result = Result.getOrThrow(makeJevBatchResult(plan, resultMaterial()))
    expect(Result.isFailure(usableEntryBatchInferences(plan, result, time(399), JevBatchPlanVersion.V8))).toBe(true)
    expect(Result.isSuccess(usableEntryBatchInferences(plan, result, time(9999), JevBatchPlanVersion.V8))).toBe(true)
    expect(usableEntryBatchInferences(plan, result, time(9999), JevBatchPlanVersion.Ablation)).toMatchObject({
      failure: { availabilityReason: 'POLICY_MISMATCH' },
    })
    expect(Result.isFailure(usableEntryBatchInferences(plan, result, time(10000), JevBatchPlanVersion.V8))).toBe(true)
    expect(usableEntryBatchInferences(plan, result, time(10000), JevBatchPlanVersion.V8)).toMatchObject({
      failure: { availabilityReason: 'OUTSIDE_VALIDITY_WINDOW' },
    })
    expect(Result.isFailure(usableEntryBatchInferences(plan, result, Number.NaN, JevBatchPlanVersion.V8))).toBe(true)
    const { resultHash: _, ...lateMaterial } = result
    const late = Result.getOrThrow(makeJevBatchResult(plan, { ...lateMaterial, completedAt: at(10001) }))
    expect(Result.isFailure(usableEntryBatchInferences(plan, late, time(10001), JevBatchPlanVersion.V8))).toBe(true)
  })

  test('selection reproduces provider evidence even when altered receipts and batches are resealed', () => {
    const { resultHash: _originalResultHash, ...material } = Result.getOrThrow(
      makeJevBatchResult(plan, resultMaterial()),
    )
    const candidate = material.candidates[0]
    if (
      candidate?.status !== JevCandidateResultStatus.Resolved ||
      candidate.receipt === null ||
      candidate.receipt.outcome.status !== JevOutcome.Completed
    )
      throw new Error('Expected a completed candidate')
    const completion = candidate.receipt.outcome.completion
    if (
      completion.handoff.schemaVersion !== 'bayn.entry-handoff.v5' ||
      completion.handoff.disposition.status !== 'READY'
    )
      throw new Error('Expected a funded handoff')
    const disposition = completion.handoff.disposition
    const changedDispositions = [
      { ...disposition, visual: { ...disposition.visual, responseHash: 'f'.repeat(64) } },
      { ...disposition, assessments: { ...disposition.assessments, barsHash: 'f'.repeat(64) } },
      { ...disposition, jevRequestHash: 'f'.repeat(64) },
    ]
    for (const changedDisposition of changedDispositions) {
      const { handoffHash: _, ...originalHandoff } = completion.handoff
      const handoffMaterial = { ...originalHandoff, disposition: changedDisposition }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const { receiptHash: _receiptHash, ...originalReceipt } = candidate.receipt
      const receiptMaterial = {
        ...originalReceipt,
        outcome: { status: JevOutcome.Completed, completion: { ...completion, handoff } },
      } satisfies Omit<JevEvaluationReceipt, 'receiptHash'>
      const receipt = { ...receiptMaterial, receiptHash: Result.getOrThrow(canonicalHashV1Result(receiptMaterial)) }
      const resolution = Result.getOrThrow(
        makeJevResolution(request, receipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: request.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: receipt.receiptHash,
        }),
      )
      const altered = {
        ...material,
        candidates: [{ ...candidate, receipt, resolution }, ...material.candidates.slice(1)],
      }
      const result = { ...altered, resultHash: Result.getOrThrow(canonicalHashV1Result(altered)) }
      expect(Result.isFailure(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.V8))).toBe(true)
    }
  })

  test('a failed candidate remains explicit and prevents using only the successful candidate', () => {
    const failedReceipt = Result.getOrThrow(
      makeJevEvaluationReceipt(second, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: second.requestId,
        startedAt: at(0),
        completedAt: at(300),
        outcome: {
          status: JevOutcome.Failed,
          failure: JevFailure.Timeout,
        },
      }),
    )
    const material = resultMaterial()
    const result = Result.getOrThrow(
      makeJevBatchResult(plan, {
        ...material,
        candidates: [
          material.candidates[0],
          {
            status: JevCandidateResultStatus.Resolved,
            symbol: 'AMZN',
            requestId: second.requestId,
            receipt: failedReceipt,
            resolution: Result.getOrThrow(
              makeJevResolution(second, failedReceipt, {
                schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                requestId: second.requestId,
                status: JevResolutionStatus.Recorded,
                receiptHash: failedReceipt.receiptHash,
              }),
            ),
          },
          material.candidates[2],
        ],
      }),
    )
    expect(Result.isFailure(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.V8))).toBe(true)
    expect(Result.getOrThrow(decodeJevBatchResult(plan, result))).toEqual(result)
    expect(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.V8)).toMatchObject({
      failure: { availabilityReason: 'INFERENCE_INCOMPLETE' },
    })
  })

  test('unattempted and abandoned candidates finalize only after expiry and cannot authorize entry', () => {
    const resolution = Result.getOrThrow(
      makeJevResolution(second, null, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: second.requestId,
        status: JevResolutionStatus.Abandoned,
        abandonedAt: at(11000),
      }),
    )
    const material = resultMaterial()
    for (const outcome of [
      { status: JevCandidateResultStatus.Unattempted, symbol: 'AMZN', requestId: second.requestId },
      {
        status: JevCandidateResultStatus.Resolved,
        symbol: 'AMZN',
        requestId: second.requestId,
        receipt: null,
        resolution,
      },
    ]) {
      const changed = { ...material, candidates: [material.candidates[0], outcome, material.candidates[2]] }
      expect(Result.isFailure(makeJevBatchResult(plan, changed))).toBe(true)
      const result = Result.getOrThrow(makeJevBatchResult(plan, { ...changed, completedAt: at(11000) }))
      expect(Result.isFailure(usableEntryBatchInferences(plan, result, time(11000), JevBatchPlanVersion.V8))).toBe(true)
    }
  })

  test('prepared evidence reuse authenticates ownership at runtime and rejects forged or malformed tokens', () => {
    const preparedInput = Result.getOrThrow(prepareEntryInferenceInput(request.request))
    const preparedSecondInput = Result.getOrThrow(prepareEntryInferenceInput(second.request))
    const requestBinding = {
      schemaVersion: request.schemaVersion,
      cycleId: request.cycleId,
      authorityGenerationHash: request.authorityGenerationHash,
      snapshotId: request.snapshotId,
      symbol: request.symbol,
      observedAt: request.observedAt,
      expiresAt: request.expiresAt,
    }
    const preparedReq = Result.getOrThrow(prepareJevEvaluationRequest(requestBinding, preparedInput))
    const preparedSecondReq = Result.getOrThrow(
      prepareJevEvaluationRequest(
        {
          schemaVersion: second.schemaVersion,
          cycleId: second.cycleId,
          authorityGenerationHash: second.authorityGenerationHash,
          snapshotId: second.snapshotId,
          symbol: second.symbol,
          observedAt: second.observedAt,
          expiresAt: second.expiresAt,
        },
        preparedSecondInput,
      ),
    )
    const planBinding = {
      schemaVersion: planMaterial.schemaVersion,
      cycleId: planMaterial.cycleId,
      authorityGenerationHash: planMaterial.authorityGenerationHash,
      observationHash: planMaterial.observationHash,
      protocolHash: planMaterial.protocolHash,
      snapshotId: planMaterial.snapshotId,
      observedAt: planMaterial.observedAt,
      expiresAt: planMaterial.expiresAt,
    }
    const excludedCandidate = {
      symbol: 'NVDA',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevSourceExclusion.NotReady,
      message: 'No complete window',
    } as const
    const preparedBatch = Result.getOrThrow(
      prepareJevBatchPlan(planBinding, [
        { symbol: 'AAPL', status: JevCandidatePlanStatus.Requested, request: preparedReq },
        { symbol: 'AMZN', status: JevCandidatePlanStatus.Requested, request: preparedSecondReq },
        excludedCandidate,
      ]),
    )
    expect(preparedBatch.plan).toEqual(plan)

    const result = Result.getOrThrow(makeJevBatchResult(plan, resultMaterial()))
    const firstCandidate = result.candidates[0]
    if (
      firstCandidate?.status !== JevCandidateResultStatus.Resolved ||
      firstCandidate.receipt === null ||
      firstCandidate.receipt.outcome.status !== JevOutcome.Completed
    )
      throw new Error('Expected completed candidate receipt')

    // Genuine prepared tokens reproduce exact inferences and receipts.
    expect(Result.getOrThrow(decodePreparedJevEvaluationReceipt(preparedReq, firstCandidate.receipt))).toEqual(
      firstCandidate.receipt,
    )
    expect(
      Result.getOrThrow(usablePreparedJevBatchInferences(preparedBatch, result, time(450), JevBatchPlanVersion.V8)),
    ).toEqual(Result.getOrThrow(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.V8)))

    // Forged or shallow-copied PreparedEntryInferenceInput is rejected.
    const forgedInput = {
      input: { ...request.request, funding: { ...request.request.funding, cryptoFeeTier: 4 } },
      body: '{}',
      requestHash: '0'.repeat(64),
    } as unknown as PreparedEntryInferenceInput
    const copiedInput = { ...preparedInput } as unknown as PreparedEntryInferenceInput
    expect(Result.isFailure(prepareJevEvaluationRequest(requestBinding, forgedInput))).toBe(true)
    expect(Result.isFailure(prepareJevEvaluationRequest(requestBinding, copiedInput))).toBe(true)
    expect(Result.isFailure(prepareJevEvaluationRequest(requestBinding, null as never))).toBe(true)
    expect(Result.isFailure(preparedEntryInferenceSource(forgedInput))).toBe(true)

    // Forged or shallow-copied PreparedEntryInferenceSource is rejected.
    const forgedSource = {
      input: request.request,
      requestHash: request.requestHash,
    } as unknown as PreparedEntryInferenceSource
    const copiedSource = { ...preparedReq.input } as unknown as PreparedEntryInferenceSource
    const entrySource = {
      requestId: request.requestId,
      observedAt: request.observedAt,
      expiresAt: request.expiresAt,
    }
    expect(
      Result.isFailure(
        decodePreparedEntryInferenceCompletion(entrySource, forgedSource, firstCandidate.receipt.outcome.completion),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodePreparedEntryInferenceCompletion(entrySource, copiedSource, firstCandidate.receipt.outcome.completion),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodePreparedEntryInferenceCompletion(entrySource, null as never, firstCandidate.receipt.outcome.completion),
      ),
    ).toBe(true)

    // Forged PreparedJevEvaluationRequest (duck-typed { request, input } or raw request) is rejected.
    const forgedReq = {
      request,
      input: preparedReq.input,
    } as unknown as PreparedJevEvaluationRequest
    expect(Result.isFailure(decodePreparedJevEvaluationReceipt(forgedReq, firstCandidate.receipt))).toBe(true)
    expect(Result.isFailure(decodePreparedJevEvaluationReceipt(null as never, firstCandidate.receipt))).toBe(true)
    expect(
      Result.isFailure(
        prepareJevBatchPlan(planBinding, [
          { symbol: 'AAPL', status: JevCandidatePlanStatus.Requested, request: forgedReq },
        ]),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        prepareJevBatchPlan(planBinding, [
          { symbol: 'AAPL', status: JevCandidatePlanStatus.Requested, request: request as never },
        ]),
      ),
    ).toBe(true)

    // Excess properties on Requested candidates and malformed Excluded candidates are rejected.
    expect(
      Result.isFailure(
        prepareJevBatchPlan(planBinding, [
          {
            symbol: 'AAPL',
            status: JevCandidatePlanStatus.Requested,
            request: preparedReq,
            extraField: 'injected',
          } as unknown as PreparedJevBatchCandidate,
        ]),
      ),
    ).toBe(true)
    for (const badExcluded of [
      { symbol: 'AAPL', status: JevCandidatePlanStatus.Excluded, reason: 'FORGED_REASON', message: 'bad' },
      { symbol: 'AAPL', status: JevCandidatePlanStatus.Excluded, reason: JevSourceExclusion.NotReady, message: '' },
      { ...excludedCandidate, extraField: 'injected' },
    ]) {
      expect(
        Result.isFailure(prepareJevBatchPlan(planBinding, [badExcluded as unknown as PreparedJevBatchCandidate])),
      ).toBe(true)
    }

    // Forged or copied PreparedJevBatchPlan is rejected with InvalidEvidence.
    const forgedBatch = {
      plan: { ...plan, questionSetHash: 'f'.repeat(64) },
      requests: preparedBatch.requests,
    } as unknown as PreparedJevBatchPlan
    const copiedBatch = { ...preparedBatch } as unknown as PreparedJevBatchPlan
    for (const invalidBatch of [forgedBatch, copiedBatch, null as never]) {
      const check = usablePreparedJevBatchInferences(invalidBatch, result, time(450), JevBatchPlanVersion.V8)
      expect(Result.isFailure(check)).toBe(true)
      expect(check).toMatchObject({ failure: { availabilityReason: JevAvailabilityReason.InvalidEvidence } })
    }
  })

  test('verified frozen batch plans and results reject cloning, alteration, cross-batch reuse, expiry, policy mismatch and proxies', () => {
    const plan = Result.getOrThrow(makeJevBatchPlan(planMaterial))
    const decodedPlan = Result.getOrThrow(decodeJevBatchPlan(JSON.parse(JSON.stringify(plan))))
    const result = Result.getOrThrow(makeJevBatchResult(plan, resultMaterial(plan)))
    const decodedResult = Result.getOrThrow(decodeJevBatchResult(decodedPlan, JSON.parse(JSON.stringify(result))))

    expect(isVerifiedJevBatchPlan(plan)).toBe(true)
    expect(isVerifiedJevBatchPlan(decodedPlan)).toBe(true)
    expect(isVerifiedJevBatchResult(plan, result)).toBe(true)
    expect(isVerifiedJevBatchResult(plan, decodedResult)).toBe(true)
    expect(() => (plan.candidates as unknown[]).push(null)).toThrow()
    expect(() => (result.candidates as unknown[]).push(null)).toThrow()

    // Cloning loses verified provenance and altered copies are rejected.
    const clonedPlan = structuredClone(plan)
    const clonedResult = structuredClone(result)
    expect(isVerifiedJevBatchPlan(clonedPlan)).toBe(false)
    expect(isVerifiedJevBatchResult(plan, clonedResult)).toBe(false)
    expect(isVerifiedJevBatchResult(clonedPlan, result)).toBe(false)

    const alteredResult = structuredClone(result)
    const first = alteredResult.candidates[0]
    if (first?.status === JevCandidateResultStatus.Resolved) {
      ;(first as { requestId: string }).requestId = '0'.repeat(64)
    }
    expect(Result.isFailure(decodeJevBatchResult(plan, alteredResult))).toBe(true)
    expect(Result.isFailure(usableEntryBatchInferences(plan, alteredResult, time(450), JevBatchPlanVersion.V8))).toBe(
      true,
    )

    // A result verified for one plan cannot be reused against a different plan.
    const otherMaterial = {
      ...planMaterial,
      observationHash: '9'.repeat(64),
    }
    const otherPlan = Result.getOrThrow(makeJevBatchPlan(otherMaterial))
    expect(isVerifiedJevBatchResult(otherPlan, result)).toBe(false)
    expect(Result.isFailure(decodeJevBatchResult(otherPlan, result))).toBe(true)
    expect(Result.isFailure(usableEntryBatchInferences(otherPlan, result, time(450), JevBatchPlanVersion.V8))).toBe(
      true,
    )

    // Dynamic checks remain enforced on verified frozen plans/results.
    expect(usableEntryBatchInferences(plan, result, time(399), JevBatchPlanVersion.V8)).toMatchObject({
      _tag: 'Failure',
      failure: { availabilityReason: JevAvailabilityReason.OutsideValidityWindow },
    })
    expect(usableEntryBatchInferences(plan, result, Date.parse(plan.expiresAt), JevBatchPlanVersion.V8)).toMatchObject({
      _tag: 'Failure',
      failure: { availabilityReason: JevAvailabilityReason.OutsideValidityWindow },
    })
    expect(usableEntryBatchInferences(plan, result, time(450), JevBatchPlanVersion.Ablation)).toMatchObject({
      _tag: 'Failure',
      failure: { availabilityReason: JevAvailabilityReason.PolicyMismatch },
    })

    // Proxies and getter-backed objects are never marked as frozen evidence.
    const proxied = freezeEvidence(new Proxy({ a: 1 }, {}))
    expect(isFrozenEvidence(proxied)).toBe(false)
    const nestedProxied = freezeEvidence({ nested: new Proxy({ a: 1 }, {}) })
    expect(isFrozenEvidence(nestedProxied)).toBe(false)
    let reads = 0
    const getterBacked = freezeEvidence({
      get value() {
        reads += 1
        return reads
      },
    })
    expect(isFrozenEvidence(getterBacked)).toBe(false)
  })
})
