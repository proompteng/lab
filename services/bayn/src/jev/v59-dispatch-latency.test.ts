import { describe, expect, test } from 'bun:test'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Layer, Logger, Redacted, Result } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result, sha256 } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { prewarmXenonCandidateChartBatch, renderXenonCandidateChart } from './annotated-chart-renderer'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from './batch-evaluation'
import { JevClient, JevClientLive } from './client'
import { isPreparedJevRequestObject, isVerifiedJevResponse, JevFailure, prepareJevRequest } from './contract'
import { EntryInferenceJournal, prepareClaimedEntry } from './entry-inference'
import { evaluateClaimedEntryInferences } from './entry-inference-batch'
import { decodeEntryHandoff } from './entry-inference-evidence'
import { JevEvaluationStore, makeJevDispatch } from './evaluation'
import { makeJevEvaluationReceipt } from './evidence'
import { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput, prewarmV59XenonChartBatch } from './v59-xenon-candidate-request'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { buildV59XenonJevRequest, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { originatingXenonDecisionMinute } from './xenon-signals'

const buildV59Batch = (minute = 120) => {
  const document = candidateJevProtocolV59Document
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((e) => e.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const accountId = `replay-${'d'.repeat(64)}`
  const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt, accountId))
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1_000),
  )
  const { snapshot } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === openMs + (origin - 30) * 60_000 ? 100 : 100.2,
      })),
    },
    query,
  )
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    true,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const expiresAt = utcInstantFromEpochMillis(Date.parse(observedAt) + protocol.inferenceValidityMs)
  const batch = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
  const requests = batch.plan.candidates.flatMap((c) =>
    c.status === JevCandidatePlanStatus.Requested ? [c.request] : [],
  )
  return { batch, requests, owned, observedAt, expiresAt }
}

describe('v59 dispatch and client critical-path fast paths', () => {
  test('buildV59XenonJevRequest returns a frozen prepared JevRequest and prepareClaimedEntry skips legacy RGBA chart', () => {
    const { requests, observedAt, expiresAt } = buildV59Batch(120)
    expect(requests.length).toBeGreaterThan(0)
    const req = requests[0]!

    // Regression: before fix, prepareClaimedEntry rendered unused 640x384 RGBA legacy chart on v59.
    const claimed = Result.getOrThrow(
      prepareClaimedEntry({
        requestId: req.requestId,
        input: req.request,
        observedAt,
        expiresAt,
        claimedAt: observedAt,
      }),
    )
    expect(claimed.chart).toBeNull()
    expect(claimed.visualClaim).toBeNull()
    expect(claimed.visualRequest).toBeNull()
    expect(claimed.xenonPrepared).not.toBeNull()

    // Regression: before fix, finalizeV59Request returned unfrozen decoded object, missing prepareJevRequest WeakMap.
    const builtFromInput = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    expect(isPreparedJevRequestObject(builtFromInput.jevRequest, builtFromInput.jevRequestHash)).toBe(true)
    const preparedAgain = Result.getOrThrow(prepareJevRequest(builtFromInput.jevRequest))
    expect(preparedAgain.request).toBe(builtFromInput.jevRequest)
    expect(preparedAgain.requestHash).toBe(builtFromInput.jevRequestHash)

    // Warm frozen input hits WeakMap memoization.
    const builtAgain = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    expect(builtAgain).toBe(builtFromInput)

    // Public buildV59XenonJevRequest preserves wireBody/wireOrderHash and returns frozen prepared request.
    const assetKey = (builtFromInput.jevRequest.state as { chart: string }).chart
    const asset = builtFromInput.jevRequest.assets?.[assetKey]
    const features = (
      req.request.numericalState['xenonCandidate'] as unknown as {
        featureInputs: Parameters<typeof buildV59XenonJevRequest>[0]['features']
      }
    ).featureInputs
    const publicBuilt = Result.getOrThrow(
      buildV59XenonJevRequest({
        features,
        pngBase64: asset!.data_base64,
        pngHash: assetKey.replace('bayn_chart_image_', ''),
      }),
    )
    expect(Object.isFrozen(publicBuilt.request)).toBe(true)
    expect(isPreparedJevRequestObject(publicBuilt.request, publicBuilt.requestHash)).toBe(true)
    expect(publicBuilt.wireBody.length).toBeGreaterThan(0)
    expect(publicBuilt.wireOrderHash).toHaveLength(64)
  })

  test('prewarmXenonCandidateChartBatch produces bit-for-bit identical PNG bytes and still fails closed on invalid input', async () => {
    const bars = Array.from({ length: 12 }, (_, i) => ({
      minuteBeforeWindowEnd: 12 - i,
      open: 100 + i * 0.1,
      high: 100.5 + i * 0.1,
      low: 99.8 + i * 0.1,
      close: 100.2 + i * 0.1,
      volume: 1_000 + i * 50,
    }))
    const chartInput = {
      referencePrice: 101.2,
      direction: 'LONG' as const,
      stopPrice: 100.2,
      stopBps: 98.8,
      lookbackStartIndex: 0,
      lookbackEndIndex: 11,
    }
    const cold = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
    await Effect.runPromise(
      prewarmXenonCandidateChartBatch([
        { bars, input: chartInput },
        { bars: [], input: chartInput }, // malformed entry ignored during prewarm
      ]),
    )
    const warm = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
    expect(warm.pngHash).toBe(cold.pngHash)
    expect(warm.dataBase64).toBe(cold.dataBase64)
    expect(sha256(warm.png)).toBe(sha256(cold.png))

    // Mutating returned PNG buffer must not corrupt cache entry.
    warm.png[0] = 0
    const afterMutate = Result.getOrThrow(renderXenonCandidateChart(bars, chartInput))
    expect(afterMutate.png[0]).toBe(137)
    expect(afterMutate.pngHash).toBe(cold.pngHash)

    // Negative control: invalid inputs fail closed instead of returning cached chart.
    expect(Result.isFailure(renderXenonCandidateChart(bars, { ...chartInput, stopPrice: 105 }))).toBe(true)
    expect(Result.isFailure(renderXenonCandidateChart([], chartInput))).toBe(true)
    expect(Result.isFailure(renderXenonCandidateChart(bars, { ...chartInput, stopBps: 5 }))).toBe(true)

    // prewarmV59XenonChartBatch safely ignores non-v59/malformed entries.
    const { requests } = buildV59Batch(120)
    await Effect.runPromise(prewarmV59XenonChartBatch([null, {}, requests[0]!.request]))
  })

  test('full v59 batch via JevClientLive matches cold JSON-cloned verification byte-for-byte with zero extra spend', async () => {
    const { batch, requests, owned, observedAt } = buildV59Batch(120)
    const atMs = Date.parse(observedAt)
    const dispatches = requests.map((r) => Result.getOrThrow(makeJevDispatch({ request: r, claimedAt: observedAt })))
    let httpCalls = 0
    const outgoingBodies: { readonly requestHash: string; readonly rawSha256: string }[] = []

    const mockHttp = HttpClient.make((request) =>
      Effect.sync(() => {
        httpCalls += 1
        let bodyText = ''
        if (request.body._tag === 'Uint8Array') {
          const raw =
            request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
          bodyText = Buffer.from(raw).toString('utf8')
          const parsed = JSON.parse(bodyText) as V59XenonJevRequest
          const requestHash = Result.getOrThrow(canonicalHashV1Result(parsed))
          outgoingBodies.push({ requestHash, rawSha256: sha256(raw) })
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(makeV59Response(parsed)), { status: 200 }),
          )
        }
        throw new Error('Expected Uint8Array body')
      }),
    )

    const layer = Layer.mergeAll(
      Logger.layer([]),
      JevClientLive(Redacted.make('test-key-never-logged'), 10_000).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, mockHttp)),
      ),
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
      Layer.succeed(JevBatchStore, {
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
        begin: () => Effect.die('Unused'),
        finish: () => Effect.die('Unused'),
        complete: (plan, _obs, result) => Effect.succeed({ plan, result }),
      }),
    )

    const evaluated = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(atMs)
        return yield* evaluateAdmittedJevBatch({ plan: batch.plan, result: null, dispatches }, owned.payload)
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    )

    expect(httpCalls).toBe(requests.length)
    expect(outgoingBodies).toHaveLength(requests.length)
    const warmResult = evaluated.result!

    // Rebuild every receipt, resolution, and batch result from cold JSON-cloned payloads.
    const coldCandidates = warmResult.candidates.map((c) => {
      if (c.status !== JevCandidateResultStatus.Resolved || c.receipt === null) return c
      const req = requests.find((r) => r.requestId === c.requestId)!
      const { receiptHash: _, ...mat } = c.receipt
      const clonedMat = JSON.parse(JSON.stringify(mat))
      const rebuilt = Result.getOrThrow(makeJevEvaluationReceipt(JSON.parse(JSON.stringify(req)), clonedMat))
      expect(rebuilt.receiptHash).toBe(c.receipt.receiptHash)
      expect(rebuilt).toEqual(c.receipt)
      const resolution = Result.getOrThrow(
        makeJevResolution(req, rebuilt, {
          schemaVersion: 'bayn.jev-evaluation-resolution.v1',
          requestId: req.requestId,
          status: JevResolutionStatus.Recorded,
          receiptHash: rebuilt.receiptHash,
        }),
      )
      expect(resolution.resolutionHash).toBe(c.resolution.resolutionHash)
      return {
        symbol: c.symbol,
        status: JevCandidateResultStatus.Resolved as const,
        requestId: c.requestId,
        receipt: rebuilt,
        resolution,
      }
    })
    const coldResult = Result.getOrThrow(
      makeJevBatchResult(batch.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: batch.plan.batchId,
        completedAt: warmResult.completedAt,
        candidates: coldCandidates,
      }),
    )
    expect(coldResult.resultHash).toBe(warmResult.resultHash)
  })

  test('negative controls: cloned/tampered v59 inputs, handoffs, and JevResponse never hit fast paths', async () => {
    const { requests, observedAt } = buildV59Batch(120)
    const req = requests[0]!
    const atMs = Date.parse(observedAt)

    // Cloned & tampered EntryInferenceInput fails closed in buildV59XenonJevRequestFromEntryInput.
    const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
    const tamperedInput = structuredClone(req.request) as typeof req.request & {
      numericalState: { xenonCandidate: { stopBps: number } }
    }
    tamperedInput.numericalState.xenonCandidate.stopBps = -10
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedInput))).toBe(true)

    // Cloned or tampered jevRequest inside v6 handoff never hits prepared fast path and fails closed.
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: req.requestId,
      inputHash: req.requestHash,
      visualRequestHash: built.chartHash,
      recordedAt: observedAt,
      disposition: { status: 'READY' as const, jevRequest: built.jevRequest, jevRequestHash: built.jevRequestHash },
    }
    const validHandoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
    expect(
      Result.isSuccess(
        decodeEntryHandoff(
          { requestId: req.requestId, input: req.request, observedAt: req.observedAt, expiresAt: req.expiresAt },
          validHandoff,
        ),
      ),
    ).toBe(true)
    const tamperedJevReq = structuredClone(built.jevRequest)
    ;(tamperedJevReq.state as { symbol?: string }).symbol = 'FAKE'
    expect(isPreparedJevRequestObject(tamperedJevReq, built.jevRequestHash)).toBe(false)
    expect(
      Result.isFailure(
        decodeEntryHandoff(
          { requestId: req.requestId, input: req.request, observedAt: req.observedAt, expiresAt: req.expiresAt },
          {
            ...validHandoff,
            disposition: { status: 'READY', jevRequest: tamperedJevReq, jevRequestHash: built.jevRequestHash },
          },
        ),
      ),
    ).toBe(true)

    // Cloned/mutated JevResponse never hits isVerifiedJevResponse and fails closed in evaluateClaimedEntryInferences.
    const dispatch = Result.getOrThrow(makeJevDispatch({ request: req, claimedAt: observedAt }))
    const forgedResponse = makeV59Response(built.jevRequest as V59XenonJevRequest)
    const forgedHash = Result.getOrThrow(canonicalHashV1Result(forgedResponse))
    expect(isVerifiedJevResponse(built.jevRequestHash, forgedHash, forgedResponse)).toBe(false)
    expect(isVerifiedJevResponse(built.jevRequestHash, forgedHash, structuredClone(forgedResponse))).toBe(false)

    // Tamper the answer value while keeping the stale responseHash — must be rejected with JevFailure.Response.
    const tamperedResponse = {
      ...forgedResponse,
      answers: {
        ...forgedResponse.answers,
        xenon_catalyst_confirmed: { type: 'noul' as const, noul: 0.01 },
      },
    }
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
        yield* TestClock.setTime(atMs)
        return yield* evaluateClaimedEntryInferences([dispatch])
      }).pipe(Effect.provide(stubLayer), Effect.provide(TestClock.layer())),
    )
    expect(completion?.jev.status).toBe('FAILED')
    if (completion?.jev.status === 'FAILED') {
      expect(completion.jev.failure).toBe(JevFailure.Response)
    }
  })
})
