import { beginRecordedJevBatch } from '../jev/batch-admission.test-support'
import {
  persistVisualClaimFixture,
  persistVisualTransitionFixture,
  persistHandoffFixture,
  persistEvaluationFixture,
} from '../jev/evaluation.test-support'
import { makeNativeChartEvidence } from '../jev/chart-evidence'
import { makeInitialChartStageRequest } from '../jev/staged-chart-questions'
import type { ReplayInferenceCall } from './inference-timing'
import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Clock, Effect, FileSystem, Layer, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from '../jev/batch'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { prepareJevRequest } from '../jev/contract'
import { decodeEntryHandoff } from '../jev/entry-inference-evidence'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { EntryInferenceJournal } from '../jev/entry-inference'
import {
  nativeChartInference,
  entryCompletionFixture,
  stagedCheckpointFixture,
} from '../jev/entry-inference.test-support'
import { decideJevEntry } from '../jev/decision'
import { makeJevObservation } from '../jev/observation'
import { makeJevTradingSignalBatch } from '../jev/trading-signals'
import { JevOutcome, makeJevEvaluationReceipt } from '../jev/evidence'
import { JevEvaluationStore } from '../jev/evaluation'
import { nativeJevFixture, nativeJevInference } from '../jev/native.test-support'
import { JevResolutionStatus } from '../jev/resolution'
import { evaluateJevObservation } from '../jev/runtime'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { formatRecordedEntryFeatureFlags, type BaynFeatureFlags } from '../feature-flags/catalog'
import { regularEquitySessions } from '../market-hours'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { ownJevObservation } from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60Document } from '../jev/protocol'
import { prepareJevTradingSignalBatch } from '../jev/trading-signals'
import { v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from '../jev/xenon-signals'
import { flatJevPortfolioAt, nativeJevMarketInputs } from '../jev/native.test-support'
import { makeControlJevJournal } from './control-jev-journal'

const runId = '3'.repeat(64)
const originalFixture = nativeJevFixture(undefined, undefined, `research-control-${runId}`, undefined, undefined, {
  AAPL: 0.02,
})
const fixture = {
  ...originalFixture,
  observation: Result.getOrThrow(
    makeJevObservation({
      cycleId: Result.getOrThrow(
        canonicalHashV1Result({ runId, sessionDate: originalFixture.snapshot.manifest.sessionDate }),
      ),
      authorityGenerationHash: Result.getOrThrow(
        canonicalHashV1Result({
          runId,
          scope: 'SIMULATED_CONTROL',
          protocol: originalFixture.protocol,
        }),
      ),
      protocol: originalFixture.protocol,
      portfolio: originalFixture.portfolio,
      snapshot: originalFixture.snapshot,
    }),
  ),
}
const plan = Result.getOrThrow(
  makeJevTradingSignalBatch({
    observation: fixture.observation.payload,
    expiresAt: new Date(
      Date.parse(fixture.observation.payload.observedAt) + fixture.protocol.inferenceValidityMs,
    ).toISOString(),
    planVersion: JevBatchPlanVersion.V8,
  }),
)
const candidate = plan.candidates[0]
if (candidate?.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected entry request')
const request = candidate.request
const observation = fixture.observation.payload
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = `${yield* fs.makeTempDirectoryScoped()}/journal`
  const journal = yield* makeControlJevJournal(directory, '3'.repeat(64))
  yield* TestClock.setTime(Date.parse(observation.observedAt))
  return { fs, directory, journal }
})
const run = <A, E>(
  program: Effect.Effect<A, E, FileSystem.FileSystem | import('effect').Scope.Scope | TestClock.TestClock>,
) =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))))
const seed = (journal: Effect.Success<typeof setup>['journal']) =>
  beginRecordedJevBatch(journal.batches, plan, observation).pipe(Effect.asVoid)
const receipt = (evaluationRequest = request) =>
  Result.getOrThrow(
    makeJevEvaluationReceipt(evaluationRequest, {
      schemaVersion: 'bayn.jev-evaluation-receipt.v3',
      requestId: evaluationRequest.requestId,
      startedAt: observation.observedAt,
      completedAt: observation.observedAt,
      outcome: {
        status: JevOutcome.Completed,
        completion: entryCompletionFixture(evaluationRequest, observation.observedAt),
      },
    }),
  )
const retainCheckpoint = (journal: Effect.Success<typeof setup>['journal'], value = request) =>
  Effect.gen(function* () {
    const checkpoint = stagedCheckpointFixture(value, observation.observedAt)
    for (const claim of checkpoint.claims) {
      yield* persistVisualClaimFixture(journal.handoffs, claim)
      const terminal = checkpoint.terminals.find((row) => row.stage === claim.stage)
      if (terminal !== undefined)
        yield* persistVisualTransitionFixture(journal.handoffs, { terminal: terminal, successor: { kind: 'NONE' } })
    }
  })
const record = (journal: Effect.Success<typeof setup>['journal'], value = request) =>
  Effect.gen(function* () {
    yield* retainCheckpoint(journal, value)
    yield* persistHandoffFixture(journal.handoffs, entryCompletionFixture(value, observation.observedAt).handoff)
    return yield* persistEvaluationFixture(journal.evaluations, value, receipt(value))
  })

test('native entry commits source and request before inference, reproduces its result, and consumes its window once', () =>
  run(
    Effect.gen(function* () {
      const { fs, directory, journal } = yield* setup
      let calls = 0
      const client: JevClient['Service'] = {
        evaluate: (input) =>
          Effect.gen(function* () {
            calls++
            const prepared = Result.getOrThrow(prepareJevRequest(input))
            const { symbol } = yield* Schema.decodeUnknownEffect(Schema.Struct({ symbol: Schema.String }))(
              prepared.request.state,
            )
            const dispatched = plan.candidates.find((candidate) => candidate.symbol === symbol)
            if (dispatched?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing dispatched candidate')
            const actual = dispatched.request
            const persistedRequest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
              yield* fs.readFileString(`${directory}/request-${actual.requestId}.json`),
            )
            expect(persistedRequest).toEqual(actual)
            expect(yield* fs.exists(`${directory}/batch-${plan.batchId}.json`).pipe(Effect.orDie)).toBeTrue()
            const persistedHandoff = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(
              yield* fs.readFileString(`${directory}/handoff-${actual.requestId}.json`),
            )
            const handoff = Result.getOrThrow(
              decodeEntryHandoff(
                {
                  requestId: actual.requestId,
                  input: actual.request,
                  observedAt: actual.observedAt,
                  expiresAt: actual.expiresAt,
                },
                persistedHandoff,
              ),
            )
            if (handoff.disposition.status !== 'READY') throw new Error('Dispatched handoff is not ready')
            expect(Result.getOrThrow(prepareJevRequest(handoff.disposition.jevRequest)).requestHash).toBe(
              prepared.requestHash,
            )
            return nativeJevInference(input, new Date(yield* Clock.currentTimeMillis).toISOString(), true)
          }).pipe(Effect.orDie),
      }
      const evaluation = evaluateJevObservation({
        cycleId: observation.cycleId,
        authorityGenerationHash: observation.authorityGenerationHash,
        protocol: fixture.protocol,
        portfolio: observation.portfolio,
        snapshot: fixture.snapshot,
      }).pipe(
        Effect.provideService(CandidateObservationStore, journal.observations),
        Effect.provideService(JevBatchStore, journal.batches),
        Effect.provideService(JevEvaluationStore, journal.evaluations),
        Effect.provideService(
          JevClient,
          entryProviderFixture(client, {
            evaluate: (raw) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((at) => {
                  const prepared = Result.getOrThrow(prepareJevRequest(raw))
                  const { source } = Schema.decodeUnknownSync(
                    Schema.Struct({ source: Schema.Struct({ symbol: Schema.String }) }),
                  )(prepared.request.state)
                  const branch = plan.candidates.find((value) => value.symbol === source.symbol)
                  if (branch?.status !== JevCandidatePlanStatus.Requested) throw new Error('Missing chart candidate')
                  const { chartSource, protocol, funding } = branch.request.request
                  return nativeChartInference(raw, new Date(at).toISOString(), {
                    chart: Result.getOrThrow(makeNativeChartEvidence(chartSource)),
                    protocol,
                    funding,
                  })
                }),
              ),
          }),
        ),
        Effect.provideService(EntryInferenceJournal, journal.handoffs),
      )
      const evidence = yield* evaluation
      expect(Result.getOrThrow(decideJevEntry(evidence)).selectedSymbols).toHaveLength(1)
      const repeated = yield* Effect.result(evaluation)
      expect(Result.isFailure(repeated) && repeated.failure._tag).toBe('JevAwaitingFreshWindow')
      expect(calls).toBe(
        plan.candidates.filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested).length,
      )
      expect((yield* journal.batches.read(plan.batchId))?.result?.resultHash).toBe(evidence.batchResult.resultHash)
      expect(
        Option.getOrNull(
          yield* journal.observations.latestJevWindowEnd({
            cycleId: observation.cycleId,
            purpose: observation.portfolio.purpose,
          }),
        ),
      ).toBe(fixture.snapshot.manifest.rangeEndAt)
    }),
  ))

test('a durable pending claim forbids another call, expires once, and preserves a later paid receipt as abandoned', () =>
  run(
    Effect.gen(function* () {
      const { journal } = yield* setup
      yield* seed(journal)
      yield* retainCheckpoint(journal)
      yield* persistHandoffFixture(journal.handoffs, entryCompletionFixture(request, observation.observedAt).handoff)
      expect((yield* beginRecordedJevBatch(journal.batches, plan, observation)).dispatches).toEqual([])
      expect((yield* journal.batches.finish(plan.batchId)).result).toBeNull()
      yield* TestClock.setTime(Date.parse(plan.expiresAt))
      const expired = yield* journal.batches.finish(plan.batchId)
      expect(expired.result).not.toBeNull()
      const late = yield* record(journal)
      expect(late.status).toBe(JevResolutionStatus.Abandoned)
      expect((yield* journal.evaluations.read(request.requestId))?.receipt).toEqual(receipt())
      expect((yield* journal.batches.read(plan.batchId))?.result?.resultHash).toBe(expired.result?.resultHash)
      expect((yield* journal.evaluations.read(request.requestId))?.resolution?.status).toBe(
        JevResolutionStatus.Abandoned,
      )
    }),
  ))

test.each([
  ['malformed', {}],
  ['different valid source', originalFixture.observation.payload],
  ['changed observation time', { ...observation, observedAt: '2000-01-01T00:00:00.000Z' }],
] as const)('batch reads revalidate stored observation bytes: %s', (_name, changed) =>
  run(
    Effect.gen(function* () {
      const { fs, directory, journal } = yield* setup
      yield* seed(journal)
      expect((yield* journal.batches.read(plan.batchId))?.plan).toEqual(plan)
      const path = `${directory}/observation-${plan.observationHash}.json`
      yield* fs.writeFileString(path, JSON.stringify(changed))
      expect(Result.isFailure(yield* Effect.result(journal.batches.read(plan.batchId)))).toBeTrue()
      expect(
        Result.isFailure(yield* Effect.result(beginRecordedJevBatch(journal.batches, plan, observation))),
      ).toBeTrue()
      yield* fs.writeFileString(path, JSON.stringify(observation))
      expect((yield* journal.batches.read(plan.batchId))?.plan).toEqual(plan)
    }),
  ),
)

test('batch reads reject a missing stored observation even after an earlier successful read', () =>
  run(
    Effect.gen(function* () {
      const { fs, directory, journal } = yield* setup
      yield* seed(journal)
      expect((yield* journal.batches.read(plan.batchId))?.plan).toEqual(plan)
      yield* fs.remove(`${directory}/observation-${plan.observationHash}.json`)
      expect(Result.isFailure(yield* Effect.result(journal.batches.read(plan.batchId)))).toBeTrue()
    }),
  ))

test('terminal receipt and resolution are atomic, idempotent and reject conflicting evidence', () =>
  run(
    Effect.gen(function* () {
      const { journal } = yield* setup
      yield* seed(journal)
      const first = yield* record(journal)
      expect(yield* record(journal)).toEqual(first)
      expect((yield* journal.evaluations.read(request.requestId))?.resolution?.status).toBe(
        JevResolutionStatus.Recorded,
      )
      const conflicting = { ...receipt(), receiptHash: 'a'.repeat(64) }
      expect(
        Result.isFailure(yield* Effect.result(persistEvaluationFixture(journal.evaluations, request, conflicting))),
      ).toBeTrue()
      yield* TestClock.setTime(Date.parse(request.expiresAt))
      expect(yield* journal.evaluations.abandon(request, request.expiresAt)).toEqual(first)
    }),
  ))

test('exclusive directories reject a restarted experiment and corrupted receipts cannot reproduce a batch', () =>
  run(
    Effect.gen(function* () {
      const { fs, directory, journal } = yield* setup
      expect(Result.isFailure(yield* Effect.result(makeControlJevJournal(directory, '3'.repeat(64))))).toBeTrue()
      yield* seed(journal)
      yield* record(journal)
      for (const candidate of plan.candidates) {
        if (candidate.status !== JevCandidatePlanStatus.Requested || candidate.request.requestId === request.requestId)
          continue
        yield* record(journal, candidate.request)
      }
      yield* journal.batches.finish(plan.batchId)
      yield* fs.writeFileString(`${directory}/terminal-${request.requestId}.json`, '{}')
      expect(Result.isFailure(yield* Effect.result(journal.batches.read(plan.batchId)))).toBeTrue()
    }),
  ))

test('raw chart and Jev provider calls bind their parent through the committed stage graph', () =>
  run(
    Effect.gen(function* () {
      const { journal } = yield* setup
      const completion = entryCompletionFixture(request, observation.observedAt)
      if (
        completion.handoff.schemaVersion === 'bayn.entry-handoff.v6' ||
        completion.handoff.disposition.status !== 'READY' ||
        completion.jev.status !== 'RECEIVED' ||
        completion.handoff.disposition.visual.response.model !== fixture.protocol.model
      )
        throw Error('Fixture requires both provider stages')
      const disposition = completion.handoff.disposition
      const visualInference = disposition.visual
      const visualResponse = visualInference.response
      if (visualResponse.model === 'gpt-6-luna') throw Error('Expected Jev visual response')
      const visual = Result.getOrThrow(
        makeInitialChartStageRequest({
          chart: Result.getOrThrow(makeNativeChartEvidence(request.request.chartSource)),
          protocol: request.request.protocol,
          funding: request.request.funding,
        }),
      )
      const common = {
        schemaVersion: 'bayn.replay-inference-call.v4' as const,
        budgetMs: 10_000,
        simulatedStartedAt: observation.observedAt,
        providerStartedAt: observation.observedAt,
        providerCompletedAt: observation.observedAt,
      }
      const chartCall: ReplayInferenceCall = {
        ...common,
        stage: 'CHART',
        request: visual.request,
        requestHash: visual.requestHash,
        outcome: { status: 'RECEIVED', inference: { ...visualInference, response: visualResponse } },
      }
      const jevCall: ReplayInferenceCall = {
        ...common,
        stage: 'JEV',
        request: disposition.jevRequest,
        requestHash: disposition.jevRequestHash,
        outcome: { status: 'RECEIVED', inference: completion.jev.inference },
      }
      expect(chartCall.requestHash).not.toBe(request.requestHash)
      expect(jevCall.requestHash).not.toBe(request.requestHash)
      const checkpoint = stagedCheckpointFixture(request, observation.observedAt)
      const chartClaim = checkpoint.claims.find((row) => row.stage === 'CHART')
      const chartTerminal = checkpoint.terminals.find((row) => row.stage === 'CHART')
      if (chartClaim === undefined || chartTerminal?.outcome.status !== 'RECEIVED')
        throw Error('Fixture requires chart evidence')
      expect(Result.isFailure(yield* journal.retainCall(chartCall).pipe(Effect.result))).toBe(true)
      yield* seed(journal)
      yield* persistVisualClaimFixture(journal.handoffs, chartClaim)
      yield* journal.retainCall(chartCall)
      yield* persistVisualTransitionFixture(journal.handoffs, { terminal: chartTerminal, successor: { kind: 'NONE' } })
      expect(Result.isFailure(yield* journal.retainCall(jevCall).pipe(Effect.result))).toBe(true)
      expect(
        Result.isFailure(
          yield* journal.retainCall({ ...chartCall, requestHash: request.requestHash }).pipe(Effect.result),
        ),
      ).toBe(true)
      yield* persistHandoffFixture(journal.handoffs, completion.handoff)
      yield* journal.retainCall(jevCall)
      expect((yield* journal.calls).map((call) => call.stage)).toEqual(['CHART', 'JEV'])
    }),
  ))

test('V60 journal replay preserves recorded featureFlags and sessionReentry and rejects tampered flags', () =>
  run(
    Effect.gen(function* () {
      const { fs, directory, journal } = yield* setup
      const minute = 90
      const document = candidateJevProtocolV60Document
      const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
      const { calendar, sessionDate } = streamingFixtureRequest()
      const openMs = Date.parse(regularEquitySessions(calendar).find((e) => e.date === sessionDate)!.openAt)
      const observedAt = new Date(openMs + (minute + 1) * 60_000 + 2_000).toISOString()
      const controlAccountId = `research-control-${runId}`
      const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt, controlAccountId))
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
        controlAccountId,
        observedAt,
        openMs,
        true,
        true,
      )
      const v60Obs = Result.getOrThrow(
        makeJevObservation({
          cycleId: Result.getOrThrow(canonicalHashV1Result({ runId, sessionDate })),
          authorityGenerationHash: Result.getOrThrow(
            canonicalHashV1Result({ runId, scope: 'SIMULATED_CONTROL', protocol }),
          ),
          protocol,
          portfolio,
          snapshot,
          xenonHistory,
          equityShortEligibility,
        }),
      )
      const owned = Result.getOrThrow(ownJevObservation(v60Obs.payload))
      const baseline = Result.getOrThrow(evaluateXenonPlanWithFullBasket(owned.verified, { graceMinutes: 2 }))
      const enterOrder = baseline.orders.find((o) => o.action === 'ENTER')!
      const closedAt = new Date(Date.parse(snapshot.manifest.rangeEndAt) - 5 * 60_000).toISOString()
      const flags: BaynFeatureFlags = { xenonTripleRisk: true, xenonObservedRanking: true }
      const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
      const prepared = Result.getOrThrow(
        prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, {
          featureFlags: flags,
          sessionClosedRoundTrips: [
            { symbol: enterOrder.symbol, side: enterOrder.side, netPnlMicros: '-1000000', closedAt },
          ],
        }),
      )
      yield* TestClock.setTime(Date.parse(observedAt))
      const begun = yield* journal.batches.begin(prepared)
      expect(begun.plan.featureFlags).toEqual(formatRecordedEntryFeatureFlags(flags))
      expect(begun.plan.sessionReentry?.sessionClosedRoundTrips).toHaveLength(1)
      const readBack = yield* journal.batches.read(prepared.plan.batchId)
      expect(readBack?.plan.batchId).toBe(prepared.plan.batchId)
      expect(readBack?.plan.featureFlags).toEqual(formatRecordedEntryFeatureFlags(flags))

      // Tampering with persisted batch featureFlags fails closed on read.
      const batchPath = `${directory}/batch-${prepared.plan.batchId}.json`
      const tampered = {
        ...prepared.plan,
        featureFlags: formatRecordedEntryFeatureFlags({ xenonTripleRisk: false, xenonObservedRanking: true }),
      }
      yield* fs.writeFileString(batchPath, JSON.stringify(tampered))
      expect(Result.isFailure(yield* Effect.result(journal.batches.read(prepared.plan.batchId)))).toBeTrue()
      yield* fs.writeFileString(batchPath, JSON.stringify(prepared.plan))
      expect((yield* journal.batches.read(prepared.plan.batchId))?.plan.batchId).toBe(prepared.plan.batchId)
    }),
  ))
