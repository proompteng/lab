import { describe, expect, spyOn, test } from 'bun:test'
import * as zlib from 'node:zlib'
import { Effect, Layer, Logger, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result, canonicalJsonEqualV1, canonicalUtf8BytesV1Result, sha256 } from '../hash'
import { isFrozenEvidence } from '../immutable-evidence'
import {
  inspectIndexedPng,
  renderXenonCandidateChart,
  validateXenonCandidateChart,
  type RenderedAnnotatedChart,
} from './annotated-chart-renderer'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  decodeJevBatchPlan,
  decodeJevBatchResult,
  makeJevBatchResult,
} from './batch'
import { JevClient } from './client'
import {
  decodeJevResponse,
  isPreparedJevRequestObject,
  isVerifiedJevResponse,
  JevContractError,
  JevFailure,
  prepareJevRequest,
} from './contract'
import { EntryInferenceJournal, prepareClaimedEntry, type EntryStageTransition } from './entry-inference'
import { evaluateClaimedEntryInferences } from './entry-inference-batch'
import {
  decodeEntryHandoff,
  isAuthenticatedXenonV59EntryHandoff,
  readTransitionVerifiedRequest,
} from './entry-inference-evidence'
import { prepareEntryInferenceInput, verifyEntryInferenceSource } from './entry-inference-input'
import { JevEvaluationStore, makeJevDispatch, verifyDeferredXenonDispatch } from './evaluation'
import {
  JevOutcome,
  decodeJevEvaluationReceipt,
  decodeJevEvaluationRequest,
  makeJevEvaluationReceipt,
  makeJevEvaluationRequest,
} from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { prepareJevTradingSignalBatch } from './trading-signals'
import {
  buildRetainedV60FocusedLegacyLegendXenonJevRequestFromEntryInput,
  buildRetainedV60XenonJevRequestFromEntryInput,
  buildV59XenonJevRequestFromEntryInput,
  validateV59XenonEntryInput,
} from './v59-xenon-candidate-request'
import {
  buildV59XenonJevRequest,
  buildV59XenonJevRequestCompact,
  lintV59XenonJevRequest,
  validateV59XenonJevStateCompact,
  type XenonQuestionSetVersion,
} from './v59-xenon-prompt'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { V59_XENON_CHART_LEGEND, type V59XenonJevRequest, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import { UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL } from './xenon-market-context'
import { makeScaleFixture, OBSERVED_TRIPLE_RISK_FLAGS } from './xenon-risk.test-support'
import { UNAVAILABLE_TA_SIGNALS_CONTEXT } from './xenon-ta-signals'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'
import { captureXenonWire } from './xenon-wire.test-support'

const buildV60Batch = (minute = 120) => {
  const fixture = makeScaleFixture({ minute, shortAllowed: true, trending: true })
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const batch = Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
    }),
  )
  const requests = batch.plan.candidates.flatMap((candidate) =>
    candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
  )
  return { fixture, batch, requests, observedAt: fixture.observedAt, expiresAt }
}

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

describe('V60 PAPER dispatch and serialization critical path', () => {
  test('makeJevDispatch preserves the exact frozen authenticated JevEvaluationRequest reference', async () => {
    const { requests, observedAt } = buildV60Batch(120)
    expect(requests.length).toBeGreaterThanOrEqual(3)
    const req = requests[0]!
    expect(isFrozenEvidence(req)).toBe(true)

    const dispatch = Result.getOrThrow(makeJevDispatch({ request: req, claimedAt: observedAt }))
    const consumed = await Effect.runPromise(dispatch.consume)

    expect(consumed.request).toBe(req)
    expect(isFrozenEvidence(consumed.request)).toBe(true)
    expect(consumed.request.request).toBe(consumed.prepared.input)
  })

  test('prepareEntryInferenceInput and prepareJevRequest match canonical bytes and hashes against cold clones', () => {
    const { requests } = buildV60Batch(120)
    const req = requests[0]!

    const coldInput = cloneJson(req.request)
    const preparedInput = Result.getOrThrow(prepareEntryInferenceInput(coldInput))
    expect(isFrozenEvidence(preparedInput.input)).toBe(true)
    const cachedInputBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(preparedInput.input))
    expect(Buffer.from(cachedInputBytes).toString('utf8')).toBe(preparedInput.body)
    expect(Result.getOrThrow(canonicalHashV1Result(preparedInput.input))).toBe(preparedInput.requestHash)
    expect(Result.getOrThrow(canonicalHashV1Result(coldInput))).toBe(preparedInput.requestHash)
    expect(canonicalJsonEqualV1(preparedInput.input, coldInput)).toBe(true)

    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(preparedInput.input))
    const coldJev = cloneJson(built.jevRequest)
    const preparedJev = Result.getOrThrow(prepareJevRequest(coldJev))
    expect(isFrozenEvidence(preparedJev.request)).toBe(true)
    expect(isPreparedJevRequestObject(preparedJev.request, preparedJev.requestHash)).toBe(true)
    const cachedJevBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(preparedJev.request))
    expect(Buffer.from(cachedJevBytes).toString('utf8')).toBe(preparedJev.body)
    expect(Result.getOrThrow(canonicalHashV1Result(preparedJev.request))).toBe(preparedJev.requestHash)
    expect(Result.getOrThrow(canonicalHashV1Result(coldJev))).toBe(preparedJev.requestHash)
    expect(canonicalJsonEqualV1(preparedJev.request, coldJev)).toBe(true)
  })

  test('cold v6 READY handoff normalizes disposition.jevRequest to authenticated PreparedJevRequest and freezes evaluated handoffs', async () => {
    const { requests, observedAt } = buildV60Batch(120)
    const req = requests[0]!
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const atMs = Date.parse(observedAt)
    const dispatch = Result.getOrThrow(makeJevDispatch({ request: req, claimedAt: observedAt }))
    const recordedTransitions: EntryStageTransition[] = []

    const stubLayer = Layer.mergeAll(
      Logger.layer([]),
      Layer.succeed(JevClient, {
        evaluate: () => {
          const response = Result.getOrThrow(
            decodeJevResponse(built.jevRequest, makeV59Response(built.jevRequest as V59XenonJevRequest)),
          )
          const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
          return Effect.succeed({
            requestHash: built.jevRequestHash,
            responseHash,
            startedAt: observedAt,
            completedAt: observedAt,
            response,
          })
        },
      }),
      Layer.succeed(EntryInferenceJournal, {
        recordVisualClaims: () => Effect.succeed([]),
        recordTransitions: (transitions) => {
          recordedTransitions.push(...transitions)
          return Effect.succeed(
            transitions.map((tr) => ({
              requestId: tr.successor.kind === 'HANDOFF' ? tr.successor.handoff.requestId : tr.terminal!.requestId,
              dispatchAllowed: true,
            })),
          )
        },
      }),
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('Unused'),
        recordAll: () => Effect.succeed(new Map()),
      }),
    )

    const [completion] = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        return yield* evaluateClaimedEntryInferences([dispatch])
      }).pipe(Effect.provide(stubLayer), Effect.provide(TestClock.layer())),
    )

    expect(recordedTransitions).toHaveLength(1)
    expect(readTransitionVerifiedRequest(recordedTransitions[0])).toBe(req)
    expect(readTransitionVerifiedRequest({ ...recordedTransitions[0]! })).toBeUndefined()
    expect(readTransitionVerifiedRequest(cloneJson(recordedTransitions[0]!))).toBeUndefined()
    expect(completion?.jev.status).toBe('RECEIVED')
    expect(completion?.handoff.schemaVersion).toBe('bayn.entry-handoff.v6')
    expect(isFrozenEvidence(completion?.handoff)).toBe(true)
    expect(isAuthenticatedXenonV59EntryHandoff(req, req.requestHash, completion?.handoff)).toBe(true)
    expect(isAuthenticatedXenonV59EntryHandoff(req, req.requestHash, cloneJson(completion?.handoff))).toBe(false)

    const coldHandoff = cloneJson(completion!.handoff)
    const decodedHandoff = Result.getOrThrow(
      decodeEntryHandoff(
        { requestId: req.requestId, input: req.request, observedAt: req.observedAt, expiresAt: req.expiresAt },
        coldHandoff,
      ),
    )
    expect(decodedHandoff.handoffHash).toBe(completion!.handoff.handoffHash)
    expect(isFrozenEvidence(decodedHandoff)).toBe(true)
    expect(isAuthenticatedXenonV59EntryHandoff(req, req.requestHash, decodedHandoff)).toBe(true)
    const laterSource = {
      ...req,
      observedAt: new Date(Date.parse(decodedHandoff.recordedAt) + 1_000).toISOString(),
    }
    expect(isAuthenticatedXenonV59EntryHandoff(laterSource, req.requestHash, decodedHandoff)).toBe(false)
    expect(decodedHandoff.disposition.status).toBe('READY')
    if (decodedHandoff.disposition.status === 'READY') {
      expect(isPreparedJevRequestObject(decodedHandoff.disposition.jevRequest, built.jevRequestHash)).toBe(true)
    }
  })

  test('full 3-candidate V60 PAPER batch matches cold PG decode byte-for-byte with authenticated v6 handoffs', async () => {
    const { batch, requests } = buildV60Batch(120)
    expect(requests.length).toBeGreaterThanOrEqual(3)
    const { bodies, outcome } = await captureXenonWire(batch)
    const expectedBodies = requests.map(({ request }) => {
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(request))
      return Result.getOrThrow(prepareJevRequest(built.jevRequest)).body
    })
    expect(bodies.toSorted()).toEqual(expectedBodies.toSorted())

    const warmResult = Result.getOrThrow(outcome).result!
    const coldPlan = cloneJson(batch.plan)
    const coldResultJson = cloneJson(warmResult)
    const decodedBatchResult = Result.getOrThrow(decodeJevBatchResult(coldPlan, coldResultJson))
    expect(decodedBatchResult.resultHash).toBe(warmResult.resultHash)

    for (const candidate of decodedBatchResult.candidates) {
      if (candidate.status !== JevCandidateResultStatus.Resolved || candidate.receipt === null) continue
      const warmCandidate = warmResult.candidates.find((row) => row.symbol === candidate.symbol)!
      expect(warmCandidate.status).toBe(JevCandidateResultStatus.Resolved)
      if (warmCandidate.status === JevCandidateResultStatus.Resolved && warmCandidate.receipt !== null) {
        expect(candidate.receipt.receiptHash).toBe(warmCandidate.receipt.receiptHash)
      }

      const warmRequest = requests.find((row) => row.requestId === candidate.requestId)!
      const coldRequest = Result.getOrThrow(decodeJevEvaluationRequest(cloneJson(warmRequest)))
      expect(coldRequest.requestId).toBe(warmRequest.requestId)
      expect(coldRequest.requestHash).toBe(warmRequest.requestHash)

      const decodedReceipt = Result.getOrThrow(decodeJevEvaluationReceipt(coldRequest, cloneJson(candidate.receipt)))
      expect(decodedReceipt.receiptHash).toBe(candidate.receipt.receiptHash)
      expect(decodedReceipt.outcome.status).toBe(JevOutcome.Completed)
      if (decodedReceipt.outcome.status === JevOutcome.Completed) {
        const handoff = decodedReceipt.outcome.completion.handoff
        expect(handoff.schemaVersion).toBe('bayn.entry-handoff.v6')
        expect(isFrozenEvidence(handoff)).toBe(true)
        if (handoff.disposition.status === 'READY') {
          expect(isPreparedJevRequestObject(handoff.disposition.jevRequest, handoff.disposition.jevRequestHash)).toBe(
            true,
          )
        }
      }

      const { receiptHash: _ignored, ...receiptMaterial } = cloneJson(candidate.receipt)
      const rebuiltReceipt = Result.getOrThrow(makeJevEvaluationReceipt(coldRequest, receiptMaterial))
      expect(rebuiltReceipt.receiptHash).toBe(candidate.receipt.receiptHash)

      const rebuiltResolution = Result.getOrThrow(
        makeJevResolution(coldRequest, rebuiltReceipt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: coldRequest.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: rebuiltReceipt.receiptHash,
        }),
      )
      expect(rebuiltResolution.resolutionHash).toBe(candidate.resolution.resolutionHash)
    }

    const rebuiltBatchResult = Result.getOrThrow(
      makeJevBatchResult(coldPlan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: coldPlan.batchId,
        completedAt: warmResult.completedAt,
        candidates: decodedBatchResult.candidates,
      }),
    )
    expect(rebuiltBatchResult.resultHash).toBe(warmResult.resultHash)
  })

  test('negative controls: tampered requests, extra keys, tampered cold v6 handoffs, Proxy objects, and tampered responses fail closed', async () => {
    const { requests, observedAt } = buildV60Batch(120)
    const req = requests[0]!
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const source = {
      requestId: req.requestId,
      input: req.request,
      observedAt: req.observedAt,
      expiresAt: req.expiresAt,
    }

    // Tampered EntryInferenceInput and extra keys fail closed.
    const tamperedInput = cloneJson(req.request) as typeof req.request & {
      numericalState: { xenonCandidate: { stopBps: number } }
      unexpectedKey?: boolean
    }
    tamperedInput.numericalState.xenonCandidate.stopBps = -10
    expect(Result.isFailure(prepareEntryInferenceInput(tamperedInput))).toBe(true)

    const extraTopKeyInput = { ...cloneJson(req.request), unexpectedKey: true }
    expect(Result.isFailure(prepareEntryInferenceInput(extraTopKeyInput))).toBe(true)

    const extraNestedRequest = {
      ...cloneJson(req),
      unexpectedKey: true,
    }
    expect(Result.isFailure(decodeJevEvaluationRequest(extraNestedRequest))).toBe(true)

    const { requestId: _id, ...requestMaterial } = cloneJson(req)
    expect(Result.isFailure(makeJevEvaluationRequest({ ...requestMaterial, requestHash: '0'.repeat(64) }))).toBe(true)
    expect(Result.isFailure(decodeJevEvaluationRequest({ ...cloneJson(req), requestId: '0'.repeat(64) }))).toBe(true)

    // Cold v6 READY handoff negative controls.
    const validMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: cloneJson(built.jevRequest),
        jevRequestHash: built.jevRequestHash,
      },
    }
    const validHandoff = { ...validMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(validMaterial)) }
    expect(Result.isSuccess(decodeEntryHandoff(source, validHandoff))).toBe(true)

    // Mutated jevRequest (even with recomputed handoffHash) fails closed.
    const mutatedJevReq = cloneJson(built.jevRequest)
    ;(mutatedJevReq.state as { candidate: { direction: string } }).candidate.direction = 'INVALID'
    const mutatedMat = {
      ...validMaterial,
      disposition: { status: 'READY' as const, jevRequest: mutatedJevReq, jevRequestHash: built.jevRequestHash },
    }
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, {
          ...mutatedMat,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(mutatedMat)),
        }),
      ),
    ).toBe(true)

    // jevRequestHash mismatch fails closed.
    const badHashMat = {
      ...validMaterial,
      disposition: {
        status: 'READY' as const,
        jevRequest: cloneJson(built.jevRequest),
        jevRequestHash: 'f'.repeat(64),
      },
    }
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, {
          ...badHashMat,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(badHashMat)),
        }),
      ),
    ).toBe(true)

    // handoffHash mismatch fails closed.
    expect(Result.isFailure(decodeEntryHandoff(source, { ...validHandoff, handoffHash: '1'.repeat(64) }))).toBe(true)

    // recordedAt < observedAt fails closed.
    const earlyMat = { ...validMaterial, recordedAt: new Date(Date.parse(observedAt) - 1_000).toISOString() }
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, { ...earlyMat, handoffHash: Result.getOrThrow(canonicalHashV1Result(earlyMat)) }),
      ),
    ).toBe(true)

    // Extra key on cold v6 handoff fails closed.
    expect(Result.isFailure(decodeEntryHandoff(source, { ...validHandoff, extra: 1 }))).toBe(true)

    // Proxy object wrapping jevRequest that mutates on property read or returns spoofed data fails closed.
    const proxyJevReq = new Proxy(cloneJson(built.jevRequest), {
      get(target, prop, receiver) {
        if (prop === 'model') return 'jev-1.13.0'
        return Reflect.get(target, prop, receiver)
      },
    })
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, {
          ...validHandoff,
          disposition: { status: 'READY' as const, jevRequest: proxyJevReq, jevRequestHash: built.jevRequestHash },
        }),
      ),
    ).toBe(true)

    // Forged / tampered JevResponse never hits isVerifiedJevResponse and fails closed in evaluation.
    const forgedResponse = makeV59Response(built.jevRequest as V59XenonJevRequest)
    const forgedHash = Result.getOrThrow(canonicalHashV1Result(forgedResponse))
    expect(isVerifiedJevResponse(built.jevRequestHash, forgedHash, forgedResponse)).toBe(false)
    const tamperedResponse = {
      ...forgedResponse,
      answers: {
        ...forgedResponse.answers,
        xenon_catalyst_confirmed: { type: 'noul' as const, noul: 0.02 },
      },
    }
    const dispatch = Result.getOrThrow(makeJevDispatch({ request: req, claimedAt: observedAt }))
    const stubLayer = Layer.mergeAll(
      Logger.layer([]),
      Layer.succeed(JevClient, {
        evaluate: () =>
          Effect.succeed({
            requestHash: built.jevRequestHash,
            responseHash: forgedHash,
            startedAt: observedAt,
            completedAt: observedAt,
            response: tamperedResponse,
          }),
      }),
      Layer.succeed(EntryInferenceJournal, {
        recordVisualClaims: () => Effect.succeed([]),
        recordTransitions: (transitions) =>
          Effect.succeed(
            transitions.map((tr) => ({
              requestId: tr.successor.kind === 'HANDOFF' ? tr.successor.handoff.requestId : tr.terminal!.requestId,
              dispatchAllowed: true,
            })),
          ),
      }),
      Layer.succeed(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('Unused'),
        recordAll: () => Effect.succeed(new Map()),
      }),
    )
    const [completion] = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return yield* evaluateClaimedEntryInferences([dispatch])
      }).pipe(Effect.provide(stubLayer), Effect.provide(TestClock.layer())),
    )
    expect(completion?.jev.status).toBe('FAILED')
    if (completion?.jev.status === 'FAILED') {
      expect(completion.jev.failure).toBe(JevFailure.Response)
    }
  })

  test('verifies live v60_focused split-legend, retained v60 unified, and retained v60_focused legacy-legend handoffs and receipts while rejecting tampering', () => {
    const { requests, observedAt } = buildV60Batch(120)
    const req = requests[0]!
    const liveBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const retainedBuilt = Result.getOrThrow(buildRetainedV60XenonJevRequestFromEntryInput(req.request))
    const retainedFocusedLegacyBuilt = Result.getOrThrow(
      buildRetainedV60FocusedLegacyLegendXenonJevRequestFromEntryInput(req.request),
    )
    expect(lintV59XenonJevRequest(liveBuilt.jevRequest)).toEqual([])
    expect(liveBuilt.jevRequest.state.legend.price_scale_layout).toContain('separate wider full-bracket scale')
    expect(liveBuilt.jevRequest.state.legend.right_bracket_inset).toContain('diagonal callout lines')
    expect(retainedBuilt.jevRequest.state.legend).toEqual(V59_XENON_CHART_LEGEND)
    expect(retainedFocusedLegacyBuilt.jevRequest.state.legend).toEqual(V59_XENON_CHART_LEGEND)
    expect(liveBuilt.policyHash).toBe(retainedBuilt.policyHash)
    expect(liveBuilt.policyHash).toBe(retainedFocusedLegacyBuilt.policyHash)
    expect(liveBuilt.chartHash).not.toBe(retainedBuilt.chartHash)
    expect(liveBuilt.chartHash).toBe(retainedFocusedLegacyBuilt.chartHash)
    expect(liveBuilt.jevRequestHash).not.toBe(retainedBuilt.jevRequestHash)
    expect(liveBuilt.jevRequestHash).not.toBe(retainedFocusedLegacyBuilt.jevRequestHash)
    expect(retainedBuilt.jevRequestHash).not.toBe(retainedFocusedLegacyBuilt.jevRequestHash)

    const source = {
      requestId: req.requestId,
      input: req.request,
      observedAt,
      expiresAt: req.expiresAt,
    }
    const makeSealedHandoff = (built: typeof liveBuilt) => {
      const material = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: observedAt,
        disposition: {
          status: 'READY' as const,
          jevRequest: cloneJson(built.jevRequest),
          jevRequestHash: built.jevRequestHash,
        },
      }
      return { ...material, handoffHash: Result.getOrThrow(canonicalHashV1Result(material)) }
    }
    const makeSealedReceipt = (built: typeof liveBuilt, handoff: ReturnType<typeof makeSealedHandoff>) => {
      const response = makeV59Response(built.jevRequest as V59XenonJevRequest)
      const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
      return makeJevEvaluationReceipt(req, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3' as const,
        requestId: req.requestId,
        startedAt: observedAt,
        completedAt: observedAt,
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            handoff,
            completedAt: observedAt,
            jev: {
              status: 'RECEIVED' as const,
              inference: {
                requestHash: built.jevRequestHash,
                responseHash,
                startedAt: observedAt,
                completedAt: observedAt,
                response,
              },
            },
          },
        },
      })
    }

    const liveHandoff = makeSealedHandoff(liveBuilt)
    const retainedHandoff = makeSealedHandoff(retainedBuilt)
    const retainedFocusedLegacyHandoff = makeSealedHandoff(retainedFocusedLegacyBuilt)
    expect(Result.isSuccess(decodeEntryHandoff(source, liveHandoff))).toBe(true)
    expect(Result.isSuccess(decodeEntryHandoff(source, retainedHandoff))).toBe(true)
    expect(Result.isSuccess(decodeEntryHandoff(source, retainedFocusedLegacyHandoff))).toBe(true)

    const liveReceipt = Result.getOrThrow(makeSealedReceipt(liveBuilt, liveHandoff))
    const retainedReceipt = Result.getOrThrow(makeSealedReceipt(retainedBuilt, retainedHandoff))
    const retainedFocusedLegacyReceipt = Result.getOrThrow(
      makeSealedReceipt(retainedFocusedLegacyBuilt, retainedFocusedLegacyHandoff),
    )
    expect(Result.isSuccess(decodeJevEvaluationReceipt(req, cloneJson(liveReceipt)))).toBe(true)
    expect(Result.isSuccess(decodeJevEvaluationReceipt(req, cloneJson(retainedReceipt)))).toBe(true)
    expect(Result.isSuccess(decodeJevEvaluationReceipt(req, cloneJson(retainedFocusedLegacyReceipt)))).toBe(true)

    // Cross-mixing retained unified chartHash with live jevRequest fails closed.
    const mixedMaterial = {
      ...liveHandoff,
      visualRequestHash: retainedBuilt.chartHash,
    }
    const { handoffHash: _ignored, ...mixedBody } = mixedMaterial
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, { ...mixedBody, handoffHash: Result.getOrThrow(canonicalHashV1Result(mixedBody)) }),
      ),
    ).toBe(true)

    // Tampered legend text on live split-scale handoff fails closed even with recomputed hashes.
    const liveClone = cloneJson(liveBuilt.jevRequest)
    const tamperedReq = {
      ...liveClone,
      state: {
        ...liveClone.state,
        legend: { ...liveClone.state.legend, price_scale_layout: 'unified scale' },
      },
    }
    const tamperedReqHash = Result.getOrThrow(canonicalHashV1Result(tamperedReq))
    const tamperedBody = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: liveBuilt.chartHash,
      recordedAt: observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: tamperedReq,
        jevRequestHash: tamperedReqHash,
      },
    }
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, {
          ...tamperedBody,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(tamperedBody)),
        }),
      ),
    ).toBe(true)

    // Cross-mixing retained unified v60 PNG with split-scale legend fails closed.
    const retainedClone = cloneJson(retainedBuilt.jevRequest)
    const unifiedWithSplitLegendReq = {
      ...retainedClone,
      state: {
        ...retainedClone.state,
        legend: cloneJson(liveBuilt.jevRequest.state.legend),
      },
    }
    const unifiedWithSplitLegendBody = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: retainedBuilt.chartHash,
      recordedAt: observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: unifiedWithSplitLegendReq,
        jevRequestHash: Result.getOrThrow(canonicalHashV1Result(unifiedWithSplitLegendReq)),
      },
    }
    expect(
      Result.isFailure(
        decodeEntryHandoff(source, {
          ...unifiedWithSplitLegendBody,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(unifiedWithSplitLegendBody)),
        }),
      ),
    ).toBe(true)
  })

  test('verifyDeferredXenonDispatch validates prepared and cold V60 requests without PNG render and fails closed on invalid claims', () => {
    const { requests, observedAt, expiresAt } = buildV60Batch(120)
    const req = requests[0]!
    expect(isFrozenEvidence(req)).toBe(true)

    const deferredPrepared = Result.getOrThrow(verifyDeferredXenonDispatch({ request: req, claimedAt: observedAt }))
    expect(deferredPrepared).toEqual({
      requestId: req.requestId,
      claimedAt: observedAt,
      visualClaim: null,
    })

    const coldReq = cloneJson(req)
    const deferredCold = Result.getOrThrow(verifyDeferredXenonDispatch({ request: coldReq, claimedAt: observedAt }))
    expect(deferredCold).toEqual(deferredPrepared)

    // Expired claim and regressed clock fail closed.
    expect(Result.isFailure(verifyDeferredXenonDispatch({ request: req, claimedAt: expiresAt }))).toBe(true)
    expect(
      Result.isFailure(
        verifyDeferredXenonDispatch({
          request: req,
          claimedAt: new Date(Date.parse(observedAt) - 1).toISOString(),
        }),
      ),
    ).toBe(true)

    // Tampered cold clone (even on makeJevDispatch) fails closed.
    const tamperedReq = { ...cloneJson(req), requestId: '0'.repeat(64) }
    expect(Result.isFailure(verifyDeferredXenonDispatch({ request: tamperedReq, claimedAt: observedAt }))).toBe(true)
    expect(Result.isFailure(makeJevDispatch({ request: tamperedReq, claimedAt: observedAt }))).toBe(true)

    // Tampered protocol version fails closed.
    const nonXenonReq = cloneJson(req)
    ;(nonXenonReq.request.protocol as { schemaVersion: string }).schemaVersion = 'bayn.jev.protocol.v46'
    expect(Result.isFailure(verifyDeferredXenonDispatch({ request: nonXenonReq, claimedAt: observedAt }))).toBe(true)
  })

  test('deferred V60 preparation, decoding, and validation perform zero PNG renders while worker still emits byte-for-byte identical PNG and Jev request', () => {
    const deflateSyncSpy = spyOn(zlib, 'deflateSync')
    const deflateSpy = spyOn(zlib, 'deflate')
    try {
      // Minute 165 is a rolling Xenon minute distinct from earlier tests so xenonChartCache starts cold.
      const { batch, requests, observedAt, expiresAt } = buildV60Batch(165)
      expect(requests.length).toBeGreaterThanOrEqual(2)
      expect(deflateSyncSpy).not.toHaveBeenCalled()
      expect(deflateSpy).not.toHaveBeenCalled()

      for (const req of requests) {
        const preparedCold = Result.getOrThrow(prepareEntryInferenceInput(cloneJson(req.request)))
        expect(preparedCold.requestHash).toBe(req.requestHash)
        expect(Result.isSuccess(verifyEntryInferenceSource(cloneJson(req.request)))).toBe(true)

        const decodedReq = Result.getOrThrow(decodeJevEvaluationRequest(cloneJson(req)))
        expect(decodedReq.requestId).toBe(req.requestId)
        expect(decodedReq.requestHash).toBe(req.requestHash)

        const deferred = Result.getOrThrow(
          verifyDeferredXenonDispatch({ request: cloneJson(req), claimedAt: observedAt }),
        )
        expect(deferred).toEqual({ requestId: req.requestId, claimedAt: observedAt, visualClaim: null })
      }
      const decodedPlan = Result.getOrThrow(decodeJevBatchPlan(cloneJson(batch.plan)))
      expect(decodedPlan.batchId).toBe(batch.plan.batchId)
      expect(decodedPlan.questionSetHash).toBe(batch.plan.questionSetHash)

      // Zero synchronous or async PNG compression happened on the entire preparation/decode/deferred path.
      expect(deflateSyncSpy).not.toHaveBeenCalled()
      expect(deflateSpy).not.toHaveBeenCalled()

      // Worker path (`prepareClaimedEntry` -> `buildV59XenonJevRequestFromEntryInput`) MUST still render and emit
      // the exact byte-for-byte PNG, chartHash, assetKey, and Jev request payload.
      const req = requests[0]!
      const claimed = Result.getOrThrow(
        prepareClaimedEntry({
          requestId: req.requestId,
          input: req.request,
          observedAt,
          expiresAt,
          claimedAt: observedAt,
        }),
      )
      expect(deflateSyncSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
      const workerBuilt = claimed.xenonPrepared!
      expect(workerBuilt).not.toBeNull()

      const directBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      expect(directBuilt).toBe(workerBuilt)

      const assetKey = workerBuilt.jevRequest.state.chart
      const asset = workerBuilt.jevRequest.assets[assetKey]!
      expect(asset.type).toBe('image')
      expect(asset.format).toBe('png')
      const pngBytes = Buffer.from(asset.data_base64, 'base64')
      const pngHash = sha256(pngBytes)
      expect(assetKey).toBe(`bayn_chart_image_${pngHash}`)
      const decodedPng = Result.getOrThrow(inspectIndexedPng(pngBytes))
      expect(decodedPng.width).toBe(640)
      expect(decodedPng.height).toBe(384)
      expect(decodedPng.bitDepth).toBe(4)
      expect(decodedPng.colorType).toBe(3)

      // Compare against unverified full public builder (`buildV59XenonJevRequest`) for exact byte-for-byte parity.
      const chartScaleLayout =
        workerBuilt.jevRequest.state.legend.price_scale_layout !== undefined
          ? ({
              mode: 'split_bracket_inset',
              stopInMainPane: workerBuilt.jevRequest.state.legend.crimson_dashed_line.includes('both left candle pane'),
              targetInMainPane:
                workerBuilt.jevRequest.state.legend.emerald_dashed_line.includes('both left candle pane'),
            } as const)
          : undefined
      const publicBuilt = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: workerBuilt.context.featureInputs,
          pngBase64: asset.data_base64,
          pngHash,
          questionSet: 'v60',
          signalMinute: workerBuilt.context.signalMinute,
          ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
        }),
      )
      expect(publicBuilt.requestHash).toBe(workerBuilt.jevRequestHash)
      expect(publicBuilt.assetKey).toBe(assetKey)
      expect(publicBuilt.pngHash).toBe(pngHash)
      expect(canonicalJsonEqualV1(publicBuilt.request, workerBuilt.jevRequest)).toBe(true)

      // State byte length produced by placeholder validation equals the real rendered state byte length to the exact byte.
      const validatedState = Result.getOrThrow(
        validateV59XenonJevStateCompact({
          features: workerBuilt.context.featureInputs,
          questionSet: 'v60',
          signalMinute: workerBuilt.context.signalMinute,
          ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
        }),
      )
      expect(Buffer.byteLength(JSON.stringify(validatedState), 'utf8')).toBe(
        Buffer.byteLength(JSON.stringify(workerBuilt.jevRequest.state), 'utf8'),
      )
    } finally {
      deflateSyncSpy.mockRestore()
      deflateSpy.mockRestore()
    }
  })

  test('verified-PNG fast path skips redundant base64 decode while rejecting clones, proxies, and tampered assets', () => {
    const { requests } = buildV60Batch(120)
    const req = requests[0]!
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const bars = req.request.chartSource.bars
    const ctx = built.context
    const rendered = Result.getOrThrow(
      renderXenonCandidateChart(bars, {
        referencePrice: Number(ctx.entryPriceMicros) / 1_000_000,
        direction: ctx.side,
        stopPrice: Number(ctx.stopPriceMicros) / 1_000_000,
        stopBps: ctx.stopBps,
        lookbackStartIndex: 0,
        lookbackEndIndex: bars.length - 1,
        geometry: 'v60_focused',
        windowMinutes: 120,
      }),
    )

    const bufFromSpy = spyOn(Buffer, 'from')
    const base64DecodeCalls = () =>
      bufFromSpy.mock.calls.filter((call: readonly unknown[]) => call[1] === 'base64').length
    try {
      bufFromSpy.mockClear()
      const verified = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features: ctx.featureInputs,
          pngBase64: rendered.dataBase64,
          pngHash: rendered.pngHash,
          verifiedChart: rendered,
          questionSet: 'v60',
          signalMinute: ctx.signalMinute,
        }),
      )
      expect(base64DecodeCalls()).toBe(0)

      bufFromSpy.mockClear()
      const unverified = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features: ctx.featureInputs,
          pngBase64: rendered.dataBase64,
          pngHash: rendered.pngHash,
          questionSet: 'v60',
          signalMinute: ctx.signalMinute,
        }),
      )
      expect(base64DecodeCalls()).toBe(1)

      bufFromSpy.mockClear()
      const cloned = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features: ctx.featureInputs,
          pngBase64: rendered.dataBase64,
          pngHash: rendered.pngHash,
          verifiedChart: { ...rendered },
          questionSet: 'v60',
          signalMinute: ctx.signalMinute,
        }),
      )
      expect(base64DecodeCalls()).toBe(1)

      bufFromSpy.mockClear()
      const proxied = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features: ctx.featureInputs,
          pngBase64: rendered.dataBase64,
          pngHash: rendered.pngHash,
          verifiedChart: new Proxy(rendered, {}),
          questionSet: 'v60',
          signalMinute: ctx.signalMinute,
        }),
      )
      expect(base64DecodeCalls()).toBe(1)

      expect(verified.requestHash).toBe(unverified.requestHash)
      expect(verified.assetKey).toBe(unverified.assetKey)
      expect(verified.pngHash).toBe(unverified.pngHash)
      expect(canonicalJsonEqualV1(verified.request, unverified.request)).toBe(true)
      expect(cloned.requestHash).toBe(unverified.requestHash)
      expect(proxied.requestHash).toBe(unverified.requestHash)

      // Negative controls: mismatched pngBase64/pngHash or forged verifiedChart MUST fail closed with JevContractError.
      const badBase64 = buildV59XenonJevRequestCompact({
        features: ctx.featureInputs,
        pngBase64: 'not-valid-base64',
        pngHash: rendered.pngHash,
        verifiedChart: rendered,
        questionSet: 'v60',
        signalMinute: ctx.signalMinute,
      })
      expect(Result.isFailure(badBase64)).toBe(true)
      if (Result.isFailure(badBase64)) expect(badBase64.failure).toBeInstanceOf(JevContractError)

      const badHash = buildV59XenonJevRequestCompact({
        features: ctx.featureInputs,
        pngBase64: rendered.dataBase64,
        pngHash: '0'.repeat(64),
        verifiedChart: rendered,
        questionSet: 'v60',
        signalMinute: ctx.signalMinute,
      })
      expect(Result.isFailure(badHash)).toBe(true)
      if (Result.isFailure(badHash)) expect(badHash.failure).toBeInstanceOf(JevContractError)

      const forgedChart = buildV59XenonJevRequestCompact({
        features: ctx.featureInputs,
        pngBase64: 'iVBORw0KGgoAAAANSUhEUg==',
        pngHash: 'f'.repeat(64),
        verifiedChart: {
          ...rendered,
          pngHash: 'f'.repeat(64),
          dataBase64: 'iVBORw0KGgoAAAANSUhEUg==',
        } as RenderedAnnotatedChart,
        questionSet: 'v60',
        signalMinute: ctx.signalMinute,
      })
      expect(Result.isFailure(forgedChart)).toBe(true)
      if (Result.isFailure(forgedChart)) expect(forgedChart.failure).toBeInstanceOf(JevContractError)
    } finally {
      bufFromSpy.mockRestore()
    }
  })

  test('malformed V59/V60 inputs fail closed identically with JevContractError in prepareEntryInferenceInput and validateV59XenonEntryInput', () => {
    const { requests } = buildV60Batch(120)
    const req = requests[0]!
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))

    type MutableV60Input = {
      chartSource: {
        symbol: string
        bars: {
          minuteBeforeWindowEnd: number
          open: number
          high: number
          low: number
          close: number
          volume: number
        }[]
      }
      numericalState: {
        candidate: { symbol: string; bars1m: unknown[] }
        xenonCandidate: {
          side: 'LONG' | 'SHORT'
          stopBps: number
          entryPriceMicros: string
          stopPriceMicros: string
          visibleSessionVwap: number[]
          lookbackStartMinute: number
          lookbackEndMinute: number
          signalMinute: number
          featureInputs: Record<string, unknown>
        }
      }
      protocol: { candidateSymbols: string[] }
    }

    const mutateInput = (mutate: (draft: MutableV60Input) => void) => {
      const copy = cloneJson(req.request) as unknown as MutableV60Input
      mutate(copy)
      return copy as unknown as typeof req.request
    }

    const malformedInputs: readonly [string, typeof req.request][] = [
      [
        'inverted stopPrice (wrong side of entry)',
        mutateInput((d) => {
          const entry = BigInt(d.numericalState.xenonCandidate.entryPriceMicros)
          d.numericalState.xenonCandidate.stopPriceMicros = (
            d.numericalState.xenonCandidate.side === 'LONG' ? entry + 1_000_000n : entry - 1_000_000n
          ).toString()
        }),
      ],
      [
        'out-of-range stopBps (< 15)',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.stopBps = 10
          d.numericalState.xenonCandidate.featureInputs['stopBps'] = 10
        }),
      ],
      [
        'out-of-range stopBps (> 1000)',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.stopBps = 1_500
          d.numericalState.xenonCandidate.featureInputs['stopBps'] = 1_500
        }),
      ],
      [
        'mismatched visibleSessionVwap length',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.visibleSessionVwap.pop()
        }),
      ],
      [
        'unordered chart bars',
        mutateInput((d) => {
          if (d.chartSource.bars.length >= 2) {
            const first = d.chartSource.bars[0]!
            const second = d.chartSource.bars[1]!
            d.chartSource.bars[0] = second
            d.chartSource.bars[1] = first
            d.numericalState.candidate.bars1m = cloneJson(d.chartSource.bars)
          }
        }),
      ],
      [
        'incompatible order-flow tapeContext on v60',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.featureInputs['tapeContext'] = UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW
        }),
      ],
      [
        'incompatible order-flow marketContext on v60',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.featureInputs['marketContext'] =
            UNAVAILABLE_MARKET_CONTEXT_WITH_BENCHMARK_TECHNICAL
        }),
      ],
      [
        'taSignals smuggled into non-order-flow v60',
        mutateInput((d) => {
          d.numericalState.xenonCandidate.featureInputs['taSignals'] = UNAVAILABLE_TA_SIGNALS_CONTEXT
        }),
      ],
      [
        'non-equity symbol rejected on Xenon protocol',
        mutateInput((d) => {
          d.chartSource.symbol = 'BTC/USD'
          d.numericalState.candidate.symbol = 'BTC/USD'
          d.numericalState.xenonCandidate.featureInputs['symbol'] = 'BTC/USD'
          d.protocol.candidateSymbols = [...d.protocol.candidateSymbols, 'BTC/USD']
        }),
      ],
      [
        'invalid jagged/numeric string smuggled into observedMarket',
        mutateInput((d) => {
          const observed = d.numericalState.xenonCandidate.featureInputs['observedMarket'] as Record<string, unknown>
          observed['rsiRegime'] = '99.5_OVERBOUGHT'
        }),
      ],
    ]

    for (const [_label, bad] of malformedInputs) {
      const prepared = prepareEntryInferenceInput(bad)
      expect(Result.isFailure(prepared)).toBe(true)
      if (Result.isFailure(prepared)) expect(prepared.failure).toBeInstanceOf(JevContractError)
      if (_label !== 'non-equity symbol rejected on Xenon protocol') {
        const validated = validateV59XenonEntryInput(bad)
        expect(Result.isFailure(validated)).toBe(true)
        if (Result.isFailure(validated)) expect(validated.failure).toBeInstanceOf(JevContractError)
      }
    }

    // Direct validateV59XenonJevStateCompact negative controls: invalid questionSet, split-scale on v59, bad feature bounds, invalid symbol.
    const baseFeatures: XenonFeatureInputs = built.context.featureInputs
    for (const result of [
      validateV59XenonJevStateCompact({
        features: baseFeatures,
        questionSet: 'v99' as unknown as XenonQuestionSetVersion,
      }),
      validateV59XenonJevStateCompact({
        features: baseFeatures,
        questionSet: 'v59',
        chartScaleLayout: { mode: 'split_bracket_inset', stopInMainPane: true, targetInMainPane: false },
      }),
      validateV59XenonJevStateCompact({
        features: { ...baseFeatures, volScale: 0 },
        questionSet: 'v60',
      }),
      validateV59XenonJevStateCompact({
        features: { ...baseFeatures, symbol: 'INVALID_999' },
        questionSet: 'v60',
      }),
    ]) {
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(JevContractError)
    }

    // validateXenonCandidateChart matches renderXenonCandidateChart failure on invalid chart bounds.
    expect(
      Result.isFailure(
        validateXenonCandidateChart([], {
          referencePrice: 100,
          direction: 'LONG',
          stopPrice: 98.5,
          stopBps: 150,
          lookbackStartIndex: 0,
          lookbackEndIndex: 0,
        }),
      ),
    ).toBe(true)

    // Unfrozen mutable object is NOT memoized in frozenValidatedV59Inputs: mutating it after validation fails closed.
    const mutableValid = cloneJson(req.request) as unknown as MutableV60Input
    expect(Result.isSuccess(validateV59XenonEntryInput(mutableValid as unknown as typeof req.request))).toBe(true)
    mutableValid.numericalState.xenonCandidate.stopBps = 5
    expect(Result.isFailure(validateV59XenonEntryInput(mutableValid as unknown as typeof req.request))).toBe(true)
  })
})
