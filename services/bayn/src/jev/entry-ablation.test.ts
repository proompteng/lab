import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { makeEntryAblationRuntime } from '../intraday-replay/strategy'
import { prepareObserveStartup } from '../observe-composition/startup'
import { fixtureProtocol, fixtureRuntime } from '../testing/runtime-fixtures'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  jevBatchQuestionSetHash,
  makeJevBatchPlan,
  usableEntryBatchInferences,
} from './batch'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { decideEntryAblation, EntryAblationTargetSchema, selectEntryAblationProposal } from './entry-ablation'
import {
  decodeEntryAblationPolicy,
  entryAblationStrategyIdentity,
  makeEntryAblationPolicy,
} from './entry-ablation-policy'
import { EntryAblationSelection, prepareEntryInferenceInput } from './entry-inference-input'
import { entryCompletionFixture, entryEvaluationRequestFixture } from './entry-inference.test-support'
import { EntrySetup } from './entry-proposals'
import { JevOutcome, makeJevEvaluationReceipt, makeJevEvaluationRequest } from './evidence'
import { nativeJevBatchResult, nativeJevFixture } from './native.test-support'
import { retainedJevProtocolV41Document } from './protocol'
import { makeJevTradingSignalBatch, reproduceJevTradingSignalBatchEvidence } from './trading-signals'

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const fixture = () => {
  const base = entryEvaluationRequestFixture(
    undefined,
    undefined,
    EntryAblationSelection.LowestModeledLoss,
    retainedJevProtocolV41Document,
  )
  const bars = [
    { minuteBeforeWindowEnd: 6, open: 100, high: 103, low: 97, close: 101, volume: 100 },
    { minuteBeforeWindowEnd: 5, open: 101, high: 102, low: 99, close: 100, volume: 100 },
    { minuteBeforeWindowEnd: 4, open: 100, high: 102, low: 99, close: 101, volume: 100 },
    { minuteBeforeWindowEnd: 3, open: 101, high: 102, low: 99, close: 100, volume: 100 },
    { minuteBeforeWindowEnd: 2, open: 103, high: 108, low: 102, close: 104, volume: 100 },
    { minuteBeforeWindowEnd: 1, open: 104, high: 105, low: 103, close: 104, volume: 100 },
  ]
  const prepared = Result.getOrThrow(
    prepareEntryInferenceInput({
      ...base.request,
      chartSource: { ...base.request.chartSource, bars },
      numericalState: { ...base.request.numericalState, candidate: { symbol: 'AAPL', bars1m: bars } },
    }),
  )
  const { requestId: _, ...material } = base
  const request = Result.getOrThrow(
    makeJevEvaluationRequest({
      ...material,
      request: prepared.input,
      requestHash: prepared.requestHash,
    }),
  )
  const completion = entryCompletionFixture(request)
  const receipt = Result.getOrThrow(
    makeJevEvaluationReceipt(request, {
      schemaVersion: 'bayn.jev-evaluation-receipt.v3',
      requestId: request.requestId,
      startedAt: request.observedAt,
      completedAt: completion.completedAt,
      outcome: { status: JevOutcome.Completed, completion },
    }),
  )
  return { request, receipt, decidedAt: Date.parse(request.observedAt), completion }
}

test('removing Jev selects the least modeled loss from reproduced funded chart proposals', () => {
  const input = fixture()
  const handoff = input.completion.handoff
  expect(handoff.disposition.status).toBe('READY')
  if (handoff.schemaVersion !== 'bayn.entry-handoff.v5' || handoff.disposition.status !== 'READY')
    throw new Error('Expected two funded source proposals')
  const disposition = handoff.disposition
  expect(disposition.evaluation.proposals).toHaveLength(2)
  const selected = Result.getOrThrow(selectEntryAblationProposal(input))
  expect(selected.proposal?.source.setup).toBe(EntrySetup.SupportRecovery)
  const expected = disposition.evaluation.proposals.find(
    (proposal) => proposal.source.setup === EntrySetup.SupportRecovery,
  )
  if (expected === undefined) throw new Error('Expected the independently funded recovery')
  expect(selected.proposal).toEqual(expected)
  expect(input.completion.jev).toEqual({ status: 'OMITTED_BY_POLICY' })
})

test('ablation cannot consume candidate judgments, missing receipts, future evidence or an expired request', () => {
  const input = fixture()
  const candidate = entryEvaluationRequestFixture()
  for (const changed of [
    { ...input, request: candidate },
    { ...input, receipt: null },
    { ...input, decidedAt: input.decidedAt - 1 },
    { ...input, decidedAt: Date.parse(input.request.expiresAt) },
    { ...input, decidedAt: Number.NaN },
  ])
    expect(Result.isFailure(selectEntryAblationProposal(changed))).toBe(true)
})

test('rehashing a receipt cannot replace original proposals with a more attractive result', () => {
  const input = fixture()
  const srcHandoff = input.completion.handoff
  if (srcHandoff.schemaVersion !== 'bayn.entry-handoff.v5' || srcHandoff.disposition.status !== 'READY')
    throw new Error('Expected funded proposals')
  const disposition = srcHandoff.disposition
  const proposals = disposition.evaluation.proposals.slice().reverse()
  const { handoffHash: _, ...handoff } = input.completion.handoff
  const changed = { ...handoff, disposition: { ...disposition, evaluation: { ...disposition.evaluation, proposals } } }
  const { receiptHash: _receiptHash, ...receipt } = input.receipt
  const altered = {
    ...receipt,
    outcome: {
      status: JevOutcome.Completed,
      completion: {
        ...input.completion,
        handoff: { ...changed, handoffHash: hash(changed) },
      },
    },
  }
  expect(
    Result.isFailure(
      selectEntryAblationProposal({
        ...input,
        receipt: { ...altered, receiptHash: hash(altered) },
      }),
    ),
  ).toBe(true)
})

test('ablation retains an evidenced zero-proposal abstention without manufacturing an entry', () => {
  const base = entryEvaluationRequestFixture(undefined, undefined, EntryAblationSelection.LowestModeledLoss)
  const prepared = Result.getOrThrow(
    prepareEntryInferenceInput({
      ...base.request,
      funding: { ...base.request.funding, bidMicros: '500000000', askMicros: '500020000' },
    }),
  )
  const { requestId: _, ...material } = base
  const request = Result.getOrThrow(
    makeJevEvaluationRequest({ ...material, request: prepared.input, requestHash: prepared.requestHash }),
  )
  const completion = entryCompletionFixture(request)
  const receipt = Result.getOrThrow(
    makeJevEvaluationReceipt(request, {
      schemaVersion: 'bayn.jev-evaluation-receipt.v3',
      requestId: request.requestId,
      startedAt: request.observedAt,
      completedAt: completion.completedAt,
      outcome: { status: JevOutcome.Completed, completion },
    }),
  )
  expect(
    Result.getOrThrow(selectEntryAblationProposal({ request, receipt, decidedAt: Date.parse(request.observedAt) }))
      .proposal,
  ).toBeNull()
})

describe('entry ablation policy identity and startup', () => {
  test('ablation identity commits its whole policy while retaining the exact shared execution protocol', () => {
    const policy = makeEntryAblationPolicy(fixtureProtocol)
    const identity = Result.getOrThrow(entryAblationStrategyIdentity(policy))
    expect(policy.sharedProtocol).toEqual(fixtureProtocol)
    expect(identity.strategy.parameterSchemaVersion).toBe('bayn.entry-ablation-policy.v1')
    expect(identity.strategy.parameterHash).toBe(Result.getOrThrow(canonicalHashV1Result(policy)))
    expect(identity.strategy.parameterHash).not.toBe(fixtureRuntime.provenance.strategy.parameterHash)
    expect(identity.strategy.behaviorHash).not.toBe(fixtureRuntime.provenance.strategy.behaviorHash)
    expect(identity.protocolHash).not.toBe(
      Result.getOrThrow(makeStrategyProtocolHashResult(fixtureRuntime.provenance.strategy)),
    )
    for (const replacement of [
      { selectionPolicy: 'HIGHEST_TARGET' },
      { jevStage: 'RECEIVED' },
      { questionPolicyHash: 'f'.repeat(64) },
      { omittedProvider: 'openai' },
    ])
      expect(Result.isFailure(decodeEntryAblationPolicy({ ...policy, ...replacement }))).toBe(true)
  })

  test('native ablation startup preserves shared risk and timing and rejects a retuned or mislabeled policy', () => {
    const policy = makeEntryAblationPolicy(fixtureProtocol)
    const identity = Result.getOrThrow(entryAblationStrategyIdentity(policy))
    const runtime = makeEntryAblationRuntime(policy, { ...fixtureRuntime.provenance, strategy: identity.strategy })
    const input = {
      accountId: 'ablation-policy-test',
      authorityGenerationHash: 'a'.repeat(64),
      pollIntervalMs: 30000,
      reconciliationIntervalMs: 30000,
      reconciliationPassTimeoutMs: 30000,
      strategy: runtime,
    }
    const prepared = Result.getOrThrow(prepareObserveStartup(input))
    expect(prepared.strategyProtocolHash).toBe(identity.protocolHash)
    expect(prepared.executionModel).toEqual(fixtureProtocol.executionModel)
    const retuned = makeEntryAblationPolicy({ ...fixtureProtocol, maximumGrossWeight: 0.1, maximumSymbolWeight: 0.1 })
    const retunedIdentity = Result.getOrThrow(entryAblationStrategyIdentity(retuned))
    expect(retunedIdentity.protocolHash).not.toBe(identity.protocolHash)
    for (const strategy of [
      makeEntryAblationRuntime(retuned, { ...fixtureRuntime.provenance, strategy: retunedIdentity.strategy }),
      makeEntryAblationRuntime(policy, fixtureRuntime.provenance),
    ])
      expect(Result.isFailure(prepareObserveStartup({ ...input, strategy }))).toBe(true)
  })
})

describe('entry ablation batch planning and decisions', () => {
  const batchFixture = () => {
    const native = nativeJevFixture()
    const observation = native.observation.payload
    const input = {
      observation,
      expiresAt: new Date(Date.parse(observation.observedAt) + native.protocol.inferenceValidityMs).toISOString(),
    }
    const candidate = Result.getOrThrow(makeJevTradingSignalBatch({ ...input, planVersion: JevBatchPlanVersion.V8 }))
    const ablation = Result.getOrThrow(
      makeJevTradingSignalBatch({ ...input, planVersion: JevBatchPlanVersion.Ablation }),
    )
    return { observation, candidate, ablation }
  }

  test('native ablation uses the same verified market, funding, exclusions and deadlines under a distinct policy identity', () => {
    const { observation, candidate, ablation } = batchFixture()
    expect(ablation.batchId).not.toBe(candidate.batchId)
    expect(ablation.questionSetHash).not.toBe(candidate.questionSetHash)
    expect(ablation.observationHash).toBe(candidate.observationHash)
    expect(ablation.expiresAt).toBe(candidate.expiresAt)
    expect(ablation.candidates.map(({ symbol, status }) => ({ symbol, status }))).toEqual(
      candidate.candidates.map(({ symbol, status }) => ({ symbol, status })),
    )
    let compared = 0
    for (const [index, entry] of ablation.candidates.entries()) {
      const original = candidate.candidates[index]
      if (entry.status !== JevCandidatePlanStatus.Requested || original?.status !== JevCandidatePlanStatus.Requested)
        continue
      compared++
      expect(entry.request.request.schemaVersion).toBe('bayn.entry-ablation-input.v1')
      expect(entry.request.requestId).not.toBe(original.request.requestId)
      expect(entry.request.request.numericalState).toEqual(original.request.request.numericalState)
      expect(entry.request.request.chartSource).toEqual(original.request.request.chartSource)
      expect(entry.request.request.funding).toEqual(original.request.request.funding)
    }
    expect(compared).toBeGreaterThan(0)
    expect(Result.getOrThrow(reproduceJevTradingSignalBatchEvidence(observation, ablation)).plan).toEqual(ablation)
  })

  test('complete ablation evidence is available only to the ablation consumer', () => {
    const { ablation } = batchFixture()
    const completedAt = new Date(Date.parse(ablation.observedAt) + 100).toISOString()
    const result = nativeJevBatchResult(ablation, completedAt)
    const inferences = Result.getOrThrow(
      usableEntryBatchInferences(ablation, result, Date.parse(completedAt), JevBatchPlanVersion.Ablation),
    )
    expect(inferences.length).toBeGreaterThan(0)
    expect(
      inferences.every(
        ({ inference }) => inference.jev.status === 'OMITTED_BY_POLICY' || inference.jev.status === 'NOT_REQUESTED',
      ),
    ).toBe(true)
    expect(
      Result.isFailure(usableEntryBatchInferences(ablation, result, Date.parse(completedAt), JevBatchPlanVersion.V8)),
    ).toBe(true)
    expect(
      Result.isFailure(
        usableEntryBatchInferences(ablation, result, Date.parse(ablation.expiresAt), JevBatchPlanVersion.Ablation),
      ),
    ).toBe(true)
  })

  test('a resealed batch cannot mix candidate and ablation requests or relabel the policy', () => {
    const { candidate, ablation } = batchFixture()
    const { batchId: _, ...material } = ablation
    const requestedIndex = candidate.candidates.findIndex((entry) => entry.status === JevCandidatePlanStatus.Requested)
    expect(requestedIndex).toBeGreaterThanOrEqual(0)
    const candidates = ablation.candidates.map((entry, index) =>
      index === requestedIndex ? (candidate.candidates[index] ?? entry) : entry,
    )
    expect(
      Result.isFailure(
        makeJevBatchPlan({
          ...material,
          candidates,
          questionSetHash: Result.getOrThrow(jevBatchQuestionSetHash(candidates)),
        }),
      ),
    ).toBe(true)
    expect(Result.isFailure(makeJevBatchPlan({ ...material, schemaVersion: JevBatchPlanVersion.V8 }))).toBe(true)
  })

  test('ablation produces one reproducible protected target and cannot supply a candidate target', () => {
    const { observation, candidate, ablation } = batchFixture()
    const decidedAt = new Date(Date.parse(ablation.observedAt) + 100).toISOString()
    const evidence = {
      observation,
      batchPlan: ablation,
      batchResult: nativeJevBatchResult(ablation, decidedAt),
      decidedAt,
    }
    const target = Result.getOrThrow(decideEntryAblation(evidence))
    expect(target.selectedSymbols).toHaveLength(1)
    expect(Object.keys(target.exitPolicy.plans)).toEqual(target.selectedSymbols)
    expect(Object.values(target.targetWeights).filter((weight) => weight > 0)).toHaveLength(1)
    expect(Result.isSuccess(Schema.decodeUnknownResult(EntryAblationTargetSchema)(target))).toBe(true)
    expect(Result.isFailure(decideJevEntry(evidence))).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevEntryTargetSchema)({
          ...target,
          schemaVersion: 'bayn.jev-entry-target.v7',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decideEntryAblation({
          ...evidence,
          batchPlan: candidate,
          batchResult: nativeJevBatchResult(candidate, decidedAt),
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(EntryAblationTargetSchema)({
          ...target,
          targetWeights: Object.fromEntries(Object.keys(target.targetWeights).map((symbol) => [symbol, 1])),
        }),
      ),
    ).toBe(true)
    expect(Result.isFailure(decideEntryAblation({ ...evidence, decidedAt: ablation.expiresAt }))).toBe(true)
  })
})
