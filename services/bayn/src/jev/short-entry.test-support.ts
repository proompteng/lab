import { Result } from 'effect'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus, makeJevBatchResult } from './batch'
import { decodeJevResponse, prepareJevRequest } from './contract'
import { decideJevEntry } from './decision'
import { entryCompletionFixture, fixtureShortAnswers } from './entry-inference.test-support'
import { makeJevEvaluationReceipt, JevOutcome } from './evidence'
import { nativeJevBatchResult, nativeJevFixture } from './native.test-support'
import { makeJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { defaultJevProtocolDocument } from './protocol'
import { isJevProtocolV55OrNewer } from './protocol-features'
import { v52CandidateSymbols } from './v47-equity-policy'
import { makeJevTradingSignalBatch } from './trading-signals'

/** Synthetic provider responses exercise the actual native receipt, selection and execution contracts. */
export const shortNativeEntryFixture = (
  accountId = 'jev-native-short-test',
  protocolDocument: unknown = defaultJevProtocolDocument,
  momentum = true,
) =>
  Result.gen(function* () {
    const isV55 =
      typeof protocolDocument === 'object' &&
      protocolDocument !== null &&
      'schemaVersion' in protocolDocument &&
      typeof protocolDocument.schemaVersion === 'string' &&
      isJevProtocolV55OrNewer({ schemaVersion: protocolDocument.schemaVersion })
    const native = nativeJevFixture(
      JevPurpose.Entry,
      undefined,
      accountId,
      protocolDocument,
      undefined,
      isV55 ? Object.fromEntries(v52CandidateSymbols.map((sym) => [sym, -0.002])) : undefined,
      undefined,
      true,
      momentum,
      true,
    )
    const observedAt = native.observation.payload.observedAt
    const ownedObservation = yield* makeJevObservation({
      ...native.input,
      equityShortEligibility: { AAPL: shortEligibilityFixture(accountId, 'AAPL', observedAt) },
    })
    const observation = ownedObservation.payload
    const at = new Date(Date.parse(observedAt) + 100).toISOString()
    const batchPlan = yield* makeJevTradingSignalBatch({
      observation,
      expiresAt: new Date(Date.parse(observedAt) + native.protocol.inferenceValidityMs).toISOString(),
      planVersion: JevBatchPlanVersion.V8,
    })
    const initial = nativeJevBatchResult(batchPlan, at, (symbol) => symbol === 'AAPL')
    const candidates = []
    for (const candidate of initial.candidates) {
      if (
        candidate.symbol !== 'AAPL' ||
        candidate.status !== 'RESOLVED' ||
        candidate.receipt?.outcome.status !== JevOutcome.Completed
      ) {
        candidates.push(candidate)
        continue
      }
      const request = batchPlan.candidates.find((row) => row.symbol === candidate.symbol)
      if (request?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing short source request')
      const completion = entryCompletionFixture(request.request, at)
      const disposition = completion.handoff.disposition
      if (disposition.status !== 'READY' || completion.jev.status !== 'RECEIVED')
        throw new Error('Missing short proposals')
      const prepared = yield* prepareJevRequest(disposition.jevRequest)
      const response = yield* decodeJevResponse(prepared.request, {
        model: prepared.request.model,
        answers: fixtureShortAnswers(prepared.request),
        usage: { input_tokens: 200, output_tokens: 0 },
      })
      const receipt = yield* makeJevEvaluationReceipt(request.request, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: request.request.requestId,
        startedAt: at,
        completedAt: at,
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            ...completion,
            jev: {
              status: 'RECEIVED',
              inference: {
                ...completion.jev.inference,
                response,
                responseHash: yield* canonicalHashV1Result(response),
              },
            },
          },
        },
      })
      const resolution = { ...candidate.resolution, receiptHash: receipt.receiptHash }
      const { resolutionHash: _old, ...material } = resolution
      candidates.push({
        ...candidate,
        receipt,
        resolution: { ...material, resolutionHash: yield* canonicalHashV1Result(material) },
      })
    }
    const batchResult = yield* makeJevBatchResult(batchPlan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: batchPlan.batchId,
      completedAt: at,
      candidates,
    })
    const evidence = { observation, batchPlan, batchResult, decidedAt: at }
    const decision = yield* decideJevEntry(evidence)
    return { ...native, observation, ownedObservation, batchPlan, batchResult, evidence, decision }
  })
