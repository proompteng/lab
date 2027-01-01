import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Logger, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result, canonicalJsonEqualV1, canonicalUtf8BytesV1Result } from '../hash'
import { isFrozenEvidence } from '../immutable-evidence'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  decodeJevBatchResult,
  makeJevBatchResult,
} from './batch'
import { JevClient } from './client'
import {
  decodeJevResponse,
  isPreparedJevRequestObject,
  isVerifiedJevResponse,
  JevFailure,
  prepareJevRequest,
} from './contract'
import { EntryInferenceJournal, type EntryStageTransition } from './entry-inference'
import { evaluateClaimedEntryInferences } from './entry-inference-batch'
import {
  decodeEntryHandoff,
  isAuthenticatedXenonV59EntryHandoff,
  readTransitionVerifiedRequest,
} from './entry-inference-evidence'
import { prepareEntryInferenceInput } from './entry-inference-input'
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
} from './v59-xenon-candidate-request'
import { lintV59XenonJevRequest } from './v59-xenon-prompt'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import { V59_XENON_CHART_LEGEND, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { makeScaleFixture, OBSERVED_TRIPLE_RISK_FLAGS } from './xenon-risk.test-support'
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
})
