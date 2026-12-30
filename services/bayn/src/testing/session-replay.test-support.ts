import assert from 'node:assert/strict'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Layer, Redacted, References, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, JevEntryExclusion } from '../jev/batch'
import { evaluateAdmittedJevBatch, JevBatchStore } from '../jev/batch-evaluation'
import { JevClientLive } from '../jev/client'
import { decideJevEntry } from '../jev/decision'
import { entryInferenceFixtureLayer } from '../jev/entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from '../jev/evaluation'
import { JevOutcome } from '../jev/evidence'
import { flatJevPortfolioAt, nativeJevCycleDraft } from '../jev/native.test-support'
import { makeOwnedJevObservation } from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Document, decodeChartJevProtocol } from '../jev/protocol'
import { compileJevEntry, jevObservationQuery, jevPricingQuery } from '../jev/runtime'
import {
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatch,
  type PreparedJevBatch,
} from '../jev/trading-signals'
import { makeV59Response, v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import { V59XenonJevRequestSchema } from '../jev/v59-xenon-jev-questions'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import { makeKafkaMarketProjection } from '../market-data/streaming/kafka'
import { observedQuoteAt } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { currentEquityUniverse, intradaySourceTopics } from '../strategy/intraday-market'
import { replayController } from './replay-controller.test-support'
import { replayFill } from './replay-fill.test-support'

const scenario = Schema.decodeUnknownSync(Schema.Literals(['first', 'open', 'late', 'veto', 'missing']))(
  process.env['BAYN_REPLAY_CASE'],
)
const end = Number(process.env['BAYN_REPLAY_END_MS'])
const sessionDate = '2026-12-22'
const calendar = Result.getOrThrow(
  normalizeMarketCalendarResult(
    [{ session_open: '0930', session_close: '1600', date: sessionDate, open: '09:30', close: '16:00' }],
    { start: sessionDate, end: sessionDate },
  ),
)
const protocol = Result.getOrThrow(decodeChartJevProtocol(candidateJevProtocolV59Document))
const accountId = 'replay-' + 'a'.repeat(64)
const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
const source = {
  universeId: currentEquityUniverse.id,
  universeSymbolHash: currentEquityUniverse.symbolHash,
  symbols: currentEquityUniverse.symbols,
  topics: {
    ...intradaySourceTopics,
    features: 'torghut.market-features.v1',
    technicalFeatures: 'torghut.technical-features.v1',
  },
}
const now = () => new Date().toISOString()

const fixedJev = HttpClient.make((request) =>
  Effect.gen(function* () {
    assert.ok(request.body._tag === 'Uint8Array')
    const bytes =
      request.headers['content-encoding'] === 'zstd'
        ? zstdDecompressSync(request.body.body)
        : Buffer.from(request.body.body)
    const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(V59XenonJevRequestSchema))(
      bytes.toString('utf8'),
    ).pipe(Effect.orDie)
    const response = makeV59Response(input, {
      catalyst: 0.24,
      excursion: 0.46,
      scoreProbs: { '0': 0.08, '1': 0.32, '2': 0.42, '3': 0.14, '4': 0.04 },
      ...(scenario === 'veto' ? { brokenTape: 0.78 } : {}),
    })
    return HttpClientResponse.fromWeb(request, Response.json(response))
  }),
)

const inference = Layer.mergeAll(
  JevClientLive(Redacted.make('replay'), protocol.inferenceValidityMs).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, fixedJev)),
  ),
  entryInferenceFixtureLayer,
  Layer.succeed(JevBatchStore, {
    read: () => Effect.succeed(null),
    pending: () => Effect.succeed([]),
    begin: () => Effect.die('Batch was already admitted'),
    finish: () => Effect.die('Incomplete Jev replay batch'),
    complete: (plan, _observation, result) => Effect.succeed({ plan, result }),
  }),
  Layer.succeed(JevEvaluationStore, {
    read: () => Effect.succeed(null),
    abandon: () => Effect.die('Unexpected Jev abandonment'),
    recordAll: () => Effect.succeed(new Map()),
  }),
)

const evaluate = (batch: PreparedJevBatch) =>
  Effect.gen(function* () {
    const { plan } = batch
    const dispatches = plan.candidates.flatMap((entry) =>
      entry.status === JevCandidatePlanStatus.Requested
        ? [Result.getOrThrow(makeJevDispatch({ request: entry.request, claimedAt: now() }))]
        : [],
    )
    assert.equal(dispatches.length, scenario === 'first' ? 0 : scenario === 'late' ? 3 : 4, 'Jev requests')
    const { result } = yield* evaluateAdmittedJevBatch({ plan, dispatches, result: null }, batch).pipe(
      Effect.provide(inference),
    )
    assert.ok(result)
    const resolved = result.candidates.filter((c) => c.status === JevCandidateResultStatus.Resolved)
    assert.equal(resolved.length, dispatches.length)
    for (const entry of resolved) {
      const outcome = entry.receipt?.outcome
      assert.ok(outcome?.status === JevOutcome.Completed)
      assert.equal(outcome.completion.jev.status, 'RECEIVED')
    }
    return { requested: dispatches.length, batchResult: result }
  })

const replay = Effect.gen(function* () {
  const username = process.env['BAYN_TEST_KAFKA_USERNAME']
  const password = process.env['BAYN_TEST_KAFKA_PASSWORD']
  assert.ok(username && password)
  const market = yield* makeKafkaMarketProjection(
    {
      brokers: ['127.0.0.1:19092'],
      username,
      password: Redacted.make(password),
      groupPrefix: 'bayn-session-replay-' + scenario,
      bootstrapTimeoutMs: 30_000,
      operationTimeoutMs: 10_000,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
      technicalFeaturesTopic: source.topics.technicalFeatures,
    },
    [source],
  )
  const run = Effect.runPromiseWith(yield* Effect.context<never>())
  // Keep historical feed startup outside the controller invocation budget.
  const preload = end - 90_000 - Date.now()
  if (preload > 0) yield* Effect.sleep(preload)
  return yield* replayController(async (persist) => {
    const wait = end + 2_200 - Date.now()
    assert.ok(wait > 0, 'Replay started after the observation window')
    await run(Effect.sleep(wait))
    const observedAt = now()
    const cpuStart = process.cpuUsage()
    const query = Result.getOrThrow(jevObservationQuery(draft, protocol, calendar, observedAt, JevPurpose.Entry))
    const cut = await run(market.read)
    assert.equal(cut.projection.rejections.size, 0, 'Kafka record rejection')
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, query))
    const { manifest } = snapshot
    const screened = 17
    assert.equal(manifest.tradeCount, screened, 'trade coverage')
    assert.equal(manifest.quoteCount, screened, 'quote coverage')
    assert.equal(manifest.streaming.features.length, screened, 'rolling feature coverage')
    // The feed publishes a completed SPY bar for the benchmark as well as every candidate.
    const expectedTechnical = [...(manifest.candidateSymbols ?? []), 'SPY'].sort()
    assert.equal(expectedTechnical.length, screened + 1)
    const observedTechnical = manifest.streaming.technical?.features
      .map((receipt) => receipt.value.material.symbol)
      .sort()
    if (observedTechnical?.length !== expectedTechnical.length) {
      const { technicalFeatures, technicalRejections } = cut.projection
      console.error('Technical replay at decision cut', {
        scenario,
        observedAt,
        lagMinutes: Object.fromEntries(
          [...technicalFeatures].map(([symbol, rows]) => [
            symbol,
            rows.length ? (end - rows[0]!.value.material.windowEndMs) / 60_000 : null,
          ]),
        ),
        lastRejection: technicalRejections.at(-1)?.reason,
      })
    }
    assert.deepEqual(observedTechnical, expectedTechnical, 'candidate and benchmark technical feature coverage')
    const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt, accountId))
    const observation = Result.getOrThrow(
      makeOwnedJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        ...v59SessionFixture(
          protocol.candidateSymbols,
          accountId,
          observedAt,
          Date.parse(draft.window.executionOpenAt),
          scenario !== 'late',
        ),
      }),
    )
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(prepareJevTradingSignalBatch(observation, expiresAt, JevBatchPlanVersion.V8))
    assert.equal(batch.plan.candidates.length, screened)
    if (scenario === 'first')
      assert.ok(
        batch.plan.candidates.every(
          (c) => c.status === JevCandidatePlanStatus.Excluded && c.reason === JevEntryExclusion.DeterministicSignal,
        ),
      )
    const { requested, batchResult } = await run(evaluate(batch))
    const inferredAt = now()
    const { trailing5sTradeBuckets, ...withoutBuckets } = observation.payload
    assert.equal(Object.keys(trailing5sTradeBuckets ?? {}).length, screened)
    const stored = await persist({
      observation: scenario === 'missing' ? withoutBuckets : observation.payload,
      batchPlan: batch.plan,
      batchResult,
      decidedAt: now(),
    })
    const restored = reproduceJevTradingSignalBatch(stored.observation, stored.batchPlan)
    if (scenario === 'missing') {
      assert.ok(Result.isFailure(restored), 'Lost completed trade buckets must invalidate persisted decisions')
      return { scenario, screened, requested, selected: [], fills: 0, rejectedAt: 'batch-reproduction' }
    }
    assert.equal(Result.getOrThrow(restored).batchId, batch.plan.batchId)
    const target = Result.getOrThrow(decideJevEntry(stored))
    const selected = target.selectedSymbols
    assert.deepEqual(selected, scenario === 'late' ? ['NVDA'] : scenario === 'open' ? ['AAPL'] : [])
    const summary = { scenario, screened, requested, selected }
    if (selected.length === 0) return { ...summary, fills: 0 }
    // Verification and Kafka consumption share this process. Require a new tick after
    // selection so pricing cannot silently reuse the pre-inference projection.
    const selectedAt = Date.now()
    console.log('Replay selection', {
      scenario,
      observedAt,
      inferredAt,
      selectedAt: now(),
      expiresAt,
      cpu: process.cpuUsage(cpuStart),
    })
    let fresh = await run(market.read)
    while (
      !selected.every((symbol) => {
        const quote = observedQuoteAt(fresh.projection, symbol, Date.now())
        return quote !== undefined && Date.parse(quote.value.eventAt) > selectedAt
      })
    ) {
      assert.ok(Date.now() < Date.parse(expiresAt), 'Decision expired waiting for a post-selection quote')
      await run(Effect.sleep(25))
      fresh = await run(market.read)
    }
    assert.ok(Date.now() < Date.parse(expiresAt), 'Decision expired before pricing')
    const pricingQuery = Result.getOrThrow(jevPricingQuery(draft, protocol, calendar, now(), selected))
    const pricing = Result.getOrThrow(constructStreamingSnapshot(fresh, pricingQuery))
    const compiled = Result.getOrThrow(compileJevEntry(target, snapshot, pricing))
    assert.ok(Date.now() < Date.parse(expiresAt), 'Decision expired during pricing')
    assert.ok(scenario === 'open' || scenario === 'late')
    const fills = await replayFill({
      scenario,
      draft,
      portfolio,
      pricing,
      compiled,
      protocol,
      projection: fresh.projection,
      persist,
    })
    assert.equal(fills, 2)
    return { ...summary, fills, flat: true }
  })
})

const result = await Effect.runPromise(
  Effect.scoped(replay).pipe(Effect.provideService(References.MinimumLogLevel, 'Warn')),
)
console.log(JSON.stringify(result))
