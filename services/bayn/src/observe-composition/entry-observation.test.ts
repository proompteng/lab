import { expect, test } from 'bun:test'
import { Effect, Fiber, Layer, Logger, Option, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { make as makeAlpacaRead } from '../broker/alpaca/http'
import { BrokerRead, MarketCalendarObservationSchema, type BrokerReadShape } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { alpacaSandboxBaseUrl, BrokerProvider, decodeBrokerConnection } from '../broker/connection'
import { AutonomousCycleSchema, CycleState, CycleTerminalReason } from '../cycle/model'
import { hasExpiredUnusedEntryAdmission, unusedEntryExpiresAt } from '../cycle/entry-admission'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { operationalError } from '../errors'
import { advanceExecutionOnce } from '../execution/advance'
import { BrokerEnvironment } from '../execution/authority'
import {
  completeExecutionControllerTick,
  decideExecutionControllerActivation,
  decodeExecutionControllerState,
} from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { checkWakeEligibility, inspectWakeHint } from '../execution/controller-wake'
import { canonicalHashV1Result } from '../hash'
import { makeIntradayAlphaRuntime } from '../intraday-replay/strategy'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  decodeJevBatchPlan,
  decodeJevBatchResult,
  makeJevBatchResult,
  type JevBatchPlan,
} from '../jev/batch'
import { evaluateJevBatch, JevBatchStore, retainJevBatchPreparation } from '../jev/batch-evaluation'
import { JevClient, JevError } from '../jev/client'
import { JevFailure } from '../jev/contract'
import { JevAvailabilityReason, JevOutcome, jevAvailabilityMessage, makeJevEvaluationReceipt } from '../jev/evidence'
import { JevResolutionStatus, makeJevResolution } from '../jev/resolution'
import { decideJevEntry, prepareRestoredJevDecisionEvidence } from '../jev/decision'
import { entryInferenceFixtureLayer } from '../jev/entry-inference.test-support'
import { JevEvaluationStore, makeJevDispatch } from '../jev/evaluation'
import { JevInferenceWorkStore } from '../jev/inference-work'
import { nativeJevCycleDraft, nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import {
  ownJevObservation,
  reproduceJevCandidateObservation,
  restoreJevObservation,
  type JevObservation,
} from '../jev/observation'
import { JevPurpose } from '../jev/portfolio'
import {
  candidateJevProtocolV57Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  decodeJevProtocol,
} from '../jev/protocol'
import { JevAwaitingFreshWindow, loadNativeEntryObservation } from '../jev/runtime'
import {
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags/catalog'
import { BaynFeatureFlagsService } from '../feature-flags/service'
import { reproduceJevTradingSignalBatch } from '../jev/trading-signals'
import { xenonEntryFixture } from '../jev/xenon-entry.test-support'
import { v59SessionFixture } from '../jev/v59-xenon-cutover.test-support'
import { XenonHistorySource } from '../market-data/intraday/xenon-history'
import { continuousMarketHours, regularEquitySessions } from '../market-hours'
import { strictParseOptions } from '../schemas'
import { makeJevStrategyRuntime } from '../strategy'
import { intradayAlphaStrategyIdentity } from '../strategy/intraday-alpha/policy'
import { makeAlphaStreamingSnapshot, makeFlatAlphaPortfolio } from '../strategy/intraday-alpha/test-support'
import { Authority } from '../execution/contracts'
import { intradayExecutionModel } from '../strategy/intraday-market'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { shortEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { prepareJevTradingSignalBatch } from '../jev/trading-signals'
import { preparedAlphaBaselineFixture } from './alpha-baseline-preparation.test-support'
import { CandidateObservationStore } from './candidate-observation'
import {
  ObserveDecisionAwaitingSignal,
  prepareObserveDecisionReads,
  readObserveDecisionFacts,
} from './decision-builder'
import { compileObserveStrategyDecision, prepareExecutionSessionBinding } from './decision-builder/entry-observation'
import { accountId as harnessAccountId, reconciliationResultAt } from './observe-composition-harness.test-support'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import {
  isXenonEntryEligibilityRequired,
  observeNativeAlphaEntry,
  observeNativeEntry,
  type EntryObservationContext,
} from './entry-observation'
import { executionAdvanceDeadline, ExecutionDeadlineReason, unusedEntryHandoffDelayMs } from './recovery-driver'

const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
const evidence = nativeJevDecisionEvidence(fixture)
const saved = { plan: evidence.batchPlan, result: evidence.batchResult }
const restored = Result.getOrThrow(restoreJevObservation(fixture.observation.payload))
const unused = Effect.die('Completed inference must not refresh eligibility or reload source')
const context: EntryObservationContext = {
  strategy: fixtureRuntime,
  query: fixture.query,
  observation: fixture.input,
  calendar: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(fixture.snapshot.manifest.calendar),
  sessionDate: fixture.draft.identity.executionSessionDate,
  observedAt: fixture.snapshot.manifest.observedAt,
  admissionExpiresAt: Date.parse(fixture.snapshot.manifest.observedAt) + 60_000,
  loadSnapshot: () => unused,
}
const brokerReads: BrokerReadShape = {
  account: unused,
  accountConfiguration: unused,
  assetBySymbol: () => unused,
  positions: unused,
  orders: () => unused,
  orderById: () => unused,
  orderByClientId: () => unused,
  feeActivities: () => unused,
  fillActivities: () => unused,
  marketCalendar: () => unused,
}
const batches: JevBatchStore['Service'] = {
  read: () => Effect.succeed(saved),
  pending: () => Effect.die('Resume must not discover another batch'),
  begin: () => Effect.die('Resume must not admit another batch'),
  finish: () => Effect.die('Resume must not seal another batch'),
  complete: () => Effect.die('Resume must not rewrite completed evidence'),
}
const inferenceWork: JevInferenceWorkStore['Service'] = {
  pending: () => unused,
  settleExpired: () => unused,
  read: () => unused,
  claim: () => unused,
  resume: (cycleId, generation) => {
    expect(cycleId).toBe(saved.plan.cycleId)
    expect(generation).toBe(saved.plan.authorityGenerationHash)
    return Effect.succeed({ batchId: saved.plan.batchId, loadSource: Effect.succeed(restored) })
  },
}
const layer = Layer.mergeAll(
  entryInferenceFixtureLayer,
  Layer.succeed(BrokerRead, brokerReads),
  Layer.succeed(JevBatchStore, batches),
  Layer.succeed(JevClient, { evaluate: () => Effect.die('Resume must not repeat inference') }),
  Layer.succeed(JevEvaluationStore, {
    read: () => unused,
    abandon: () => unused,
    recordAll: () => unused,
  }),
  Layer.succeed(CandidateObservationStore, {
    record: () => unused,
    latestJevWindowEnd: () => unused,
  }),
  Layer.succeed(JevInferenceWorkStore, inferenceWork),
)

const runObservation = (effect: ReturnType<typeof observeNativeEntry>, now = Date.parse(evidence.decidedAt) + 1) =>
  Effect.runPromise(
    TestClock.setTime(now).pipe(
      Effect.andThen(effect),
      Effect.result,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )

const newObservationServices = Layer.mergeAll(
  Layer.succeed(JevInferenceWorkStore, { ...inferenceWork, resume: () => Effect.succeed(null) }),
  Layer.succeed(JevBatchStore, { ...batches, pending: () => Effect.succeed([]) }),
  Layer.succeed(CandidateObservationStore, {
    record: () => unused,
    latestJevWindowEnd: () => Effect.succeed(Option.none()),
  }),
)

test('native completion preserves admitted evidence without discarded broker eligibility reads', async () => {
  const resumed = Result.getOrThrow(
    await runObservation(observeNativeEntry({ ...context, hasEntryFeature: () => unused })),
  )
  expect(resumed.snapshot).toBe(restored.snapshot)
  expect<unknown>(resumed.decision.evidence.observation).toEqual(restored.observation)
  if (resumed.decision.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected Jev entry target')
  expect(resumed.decision.evidence.batchPlan).toEqual(saved.plan)
  expect(resumed.decision.evidence.batchResult).toEqual(saved.result)
})

test('native completion reuses the admitted source and preserves the exact decision', async () => {
  const source = Result.getOrThrow(ownJevObservation(fixture.observation.payload))
  const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(source, saved.plan.expiresAt, JevBatchPlanVersion.V8))
  const cold = Result.getOrThrow(await runObservation(observeNativeEntry(context)))
  const warm = Result.getOrThrow(
    await runObservation(
      observeNativeEntry(context).pipe(
        Effect.provideService(JevBatchStore, {
          ...batches,
          read: () => Effect.succeed(retainJevBatchPreparation({ ...saved }, prepared)),
        }),
        Effect.provideService(JevInferenceWorkStore, {
          ...inferenceWork,
          resume: () => Effect.succeed({ batchId: saved.plan.batchId, loadSource: unused }),
        }),
      ),
    ),
  )
  expect(warm.decision).toEqual(cold.decision)
  expect(warm.snapshot).toBe(source.verified.snapshot)
  expect(warm.decision.evidence.observation.rows).toBe(source.verified.rows)
})

test.each([true, false])(
  'new native source binds the post-eligibility cut (feature present at probe: %s)',
  async (present) => {
    const now = Date.parse(context.observedAt)
    const eligibilityAt = new Date(now + 500).toISOString()
    const fresh = nativeJevFixture(JevPurpose.Entry, eligibilityAt)
    const reads = shortEntryBrokerReads(fresh.portfolio.brokerState.account, eligibilityAt)
    const calls: string[] = []
    const admitted: { readonly plan: JevBatchPlan; readonly observation: JevObservation }[] = []
    const outcome = await runObservation(
      observeNativeEntry({
        ...context,
        hasEntryFeature: (query) =>
          Effect.sync(() => {
            expect(query.observedAt).toBe(context.observedAt)
            expect(query.rangeEndAt).toBe(context.query.rangeEndAt)
            expect(query.candidateSymbols).toEqual(context.query.candidateSymbols)
            calls.push('feature')
            return present
          }),
        loadSnapshot: (query) =>
          Effect.sync(() => {
            if (!present && query.observedAt === context.observedAt) {
              expect(calls).toEqual(['feature'])
              calls.push('preflight')
              return fixture.snapshot
            }
            expect(query.observedAt).toBe(eligibilityAt)
            expect(calls).toHaveLength((present ? 3 : 4) + (context.query.candidateSymbols?.length ?? 0))
            calls.push('snapshot')
            return fresh.snapshot
          }),
      }).pipe(
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          account: TestClock.setTime(now + 500).pipe(
            Effect.andThen(Effect.sync(() => calls.push('account'))),
            Effect.andThen(reads.account),
          ),
          accountConfiguration: Effect.sync(() => calls.push('configuration')).pipe(
            Effect.andThen(reads.accountConfiguration),
          ),
          assetBySymbol: (symbol, purpose) =>
            Effect.sync(() => calls.push(symbol)).pipe(Effect.andThen(reads.assetBySymbol(symbol, purpose))),
        }),
        Effect.provideService(JevBatchStore, {
          ...batches,
          pending: () => Effect.succeed([]),
          begin: ({ plan, source: { payload: observation } }) =>
            Effect.sync(() => {
              admitted.push({ plan, observation })
              return { plan, result: null, dispatches: null }
            }),
        }),
        Effect.provide(newObservationServices),
      ),
      now,
    )
    expect(Result.isFailure(outcome)).toBe(true)
    if (Result.isFailure(outcome) && outcome.failure._tag === 'JevAwaitingEvidence')
      expect(outcome.failure).toMatchObject({
        readiness: DecisionReadinessReason.DecisionPending,
        availableAt: new Date(Date.parse(eligibilityAt) + fresh.protocol.inferenceValidityMs).toISOString(),
      })
    else throw new Error('Expected a durably admitted batch awaiting inference')
    expect(admitted).toHaveLength(1)
    const admission = admitted[0]!
    expect(calls.filter((call) => call === 'account')).toHaveLength(1)
    expect(calls.filter((call) => call === 'configuration')).toHaveLength(1)
    expect(calls.filter((call) => context.query.candidateSymbols?.includes(call)).sort()).toEqual(
      [...(context.query.candidateSymbols ?? [])].sort(),
    )
    expect(calls.at(-1)).toBe('snapshot')
    expect(admission.observation.observedAt).toBe(eligibilityAt)
    expect(admission.observation.manifest).toEqual(fresh.snapshot.manifest)
    expect(admission.observation.portfolio).toEqual(context.observation.portfolio)
    expect(Object.keys(admission.observation.equityShortEligibility ?? {}).sort()).toEqual(
      [...(context.query.candidateSymbols ?? [])].sort(),
    )
    for (const eligibility of Object.values(admission.observation.equityShortEligibility ?? {})) {
      expect(eligibility.accountObservedAt).toBe(eligibilityAt)
      expect(eligibility.configurationObservedAt).toBe(eligibilityAt)
      expect(eligibility.assetObservedAt).toBe(eligibilityAt)
      expect(eligibility.shortingEnabled).toBe(true)
      expect(eligibility.shortable).toBe(true)
    }
    expect(admission.plan.observationHash).toBe(Result.getOrThrow(canonicalHashV1Result(admission.observation)))
    expect(Date.parse(admission.plan.expiresAt)).toBe(now + 500 + context.observation.protocol.inferenceValidityMs)
    expect(calls.filter((call) => call === 'snapshot')).toHaveLength(1)
  },
)

test('a missing entry feature returns the native snapshot wait without contacting the broker', async () => {
  const wait = new ObserveDecisionAwaitingSignal({
    message: 'No candidate has a matching rolling feature',
    readiness: {
      reason: DecisionReadinessReason.SnapshotUnavailable,
      message: 'No candidate has a matching rolling feature',
    },
    observedAt: context.observedAt,
    submissionCutoffAt: new Date(context.admissionExpiresAt).toISOString(),
  })
  const outcome = await runObservation(
    observeNativeEntry({
      ...context,
      hasEntryFeature: () => Effect.succeed(false),
      loadSnapshot: () => Effect.fail(wait),
    }).pipe(Effect.provide(newObservationServices)),
    Date.parse(context.observedAt),
  )
  expect(outcome).toEqual(Result.fail(wait))
})

test('a stale preflight cut rejects with SnapshotStale without contacting the broker', async () => {
  const staleAt = new Date(Date.parse(context.observedAt) + 20_000).toISOString()
  const staleSnapshot = {
    ...fixture.snapshot,
    manifest: { ...fixture.snapshot.manifest, observedAt: staleAt },
  }
  const outcome = await runObservation(
    observeNativeEntry({
      ...context,
      hasEntryFeature: () => Effect.succeed(false),
      loadSnapshot: () => Effect.succeed(staleSnapshot),
    }).pipe(Effect.provide(newObservationServices)),
    Date.parse(context.observedAt),
  )
  expect(Result.isFailure(outcome)).toBe(true)
  if (Result.isFailure(outcome) && outcome.failure._tag === 'JevAwaitingEvidence')
    expect(outcome.failure.readiness).toBe(DecisionReadinessReason.SnapshotStale)
  else throw new Error('Expected stale preflight pricing to wait without contacting the broker')
})

test('a failed entry feature probe stops before snapshot transfer or broker eligibility reads', async () => {
  const shutdownFailure = operationalError({
    component: 'market-data',
    operation: 'load',
    message: 'Kafka market projection is not ready',
  })
  const outcome = await runObservation(
    observeNativeEntry({
      ...context,
      hasEntryFeature: () => Effect.fail(shutdownFailure),
      loadSnapshot: () => Effect.die('Shutdown feature probe must not load a snapshot'),
    }).pipe(Effect.provide(newObservationServices)),
    Date.parse(context.observedAt),
  )
  expect(outcome).toEqual(Result.fail(shutdownFailure))
})

test.each([
  'original inference expiry',
  'current admission expiry',
  'foreign protocol',
  'foreign cycle',
  'foreign generation',
])('native completion fails closed after %s without acquiring replacement evidence', async (scenario) => {
  const now =
    scenario === 'original inference expiry' ? Date.parse(saved.plan.expiresAt) : Date.parse(evidence.decidedAt) + 1
  const changed = {
    ...context,
    ...(scenario === 'current admission expiry' ? { admissionExpiresAt: now } : {}),
    observation: {
      ...context.observation,
      ...(scenario === 'foreign protocol'
        ? {
            protocol: {
              ...context.observation.protocol,
              inferenceValidityMs: context.observation.protocol.inferenceValidityMs + 1,
            },
          }
        : {}),
      ...(scenario === 'foreign cycle' ? { cycleId: 'b'.repeat(64) } : {}),
      ...(scenario === 'foreign generation' ? { authorityGenerationHash: 'c'.repeat(64) } : {}),
    },
  }
  const outcome = await runObservation(
    observeNativeEntry(changed).pipe(
      Effect.provideService(JevInferenceWorkStore, {
        ...inferenceWork,
        resume: () => Effect.succeed({ batchId: saved.plan.batchId, loadSource: Effect.succeed(restored) }),
      }),
    ),
    now,
  )
  expect(Result.isFailure(outcome)).toBe(true)
  if (Result.isFailure(outcome) && outcome.failure._tag === 'JevAwaitingEvidence')
    expect(outcome.failure.readiness).toBe(DecisionReadinessReason.InferenceExpired)
  else throw new Error('Expected rejected original inference evidence')
})

test('pending native inference keeps its original deadline without refreshing broker eligibility', async () => {
  const outcome = await runObservation(
    observeNativeEntry(context).pipe(
      Effect.provideService(JevBatchStore, {
        ...batches,
        pending: () => Effect.succeed([saved.plan.batchId]),
        finish: () => Effect.succeed({ plan: saved.plan, result: null }),
      }),
      Effect.provide(newObservationServices),
    ),
  )
  expect(Result.isFailure(outcome)).toBe(true)
  if (Result.isFailure(outcome) && outcome.failure._tag === 'JevAwaitingEvidence') {
    expect(outcome.failure.readiness).toBe(DecisionReadinessReason.DecisionPending)
    expect(outcome.failure.availableAt).toBe(saved.plan.expiresAt)
  } else throw new Error('Expected the original pending inference deadline')
})

test('new native eligibility failure remains typed and does not load or admit a source', async () => {
  const failure = new BrokerReadError({
    operation: 'account',
    kind: BrokerReadErrorKind.Transport,
    message: 'Eligibility unavailable',
    retryable: true,
  })
  const reads = shortEntryBrokerReads(fixture.portfolio.brokerState.account, context.observedAt)
  const outcome = await runObservation(
    observeNativeEntry(context).pipe(
      Effect.provideService(BrokerRead, {
        ...brokerReads,
        ...reads,
        account: Effect.fail(failure),
      }),
      Effect.provide(newObservationServices),
    ),
  )
  expect(Result.isFailure(outcome)).toBe(true)
  if (Result.isFailure(outcome) && outcome.failure._tag === 'OperationalError') {
    expect(outcome.failure.operation).toBe('current-decision')
    expect(outcome.failure.cause).toBe(failure)
  } else throw new Error('Expected the original typed eligibility failure')
})

test('a deferred asset eligibility read preserves its quota deadline without reading account or configuration', async () => {
  const now = Date.parse(context.observedAt)
  const retryNotBefore = new Date(now + 15_000).toISOString()
  const failure = new BrokerReadError({
    operation: 'asset-by-symbol',
    kind: BrokerReadErrorKind.RateLimited,
    message: 'asset eligibility quota exhausted',
    retryable: true,
    retryNotBefore,
  })
  const outcome = await runObservation(
    observeNativeEntry({ ...context, loadSnapshot: () => Effect.die('unexpected snapshot read') }).pipe(
      Effect.provideService(BrokerRead, {
        ...brokerReads,
        account: Effect.die('unexpected account read during eligibility cooldown'),
        accountConfiguration: Effect.die('unexpected account configuration read during eligibility cooldown'),
        assetBySymbol: () => Effect.fail(failure),
      }),
      Effect.provide(newObservationServices),
    ),
    now,
  )
  expect(outcome).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevAwaitingEvidence', availableAt: retryNotBefore },
  })
})

const paperAccountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const paperConnection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: paperAccountId,
    key: Redacted.make('paper-key'),
    secret: Redacted.make('paper-secret'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 1_000,
    retryAttempts: 2,
  }),
)

const alpacaJson = (
  request: Parameters<typeof HttpClientResponse.fromWeb>[0],
  body: unknown,
  status = 200,
  headers: Record<string, string> = { 'content-type': 'application/json', 'x-request-id': 'req-native-1' },
) => HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status, headers }))

const makePaperHttpClient = (
  firstAsset429Headers: Record<string, string>,
  counts: { asset: number; account: number; configuration: number },
) =>
  HttpClient.make((request, url) => {
    if (url.pathname === '/v2/account') {
      counts.account++
      return Effect.succeed(
        alpacaJson(request, {
          id: paperAccountId,
          account_number: '010203ABCD',
          status: 'ACTIVE',
          currency: 'USD',
          cash: '100000.00',
          equity: '100000.00',
          last_equity: '100000.00',
          buying_power: '200000.00',
          account_blocked: false,
          trading_blocked: false,
          trade_suspended_by_user: false,
          shorting_enabled: true,
          options_buying_power: '0',
        }),
      )
    }
    if (url.pathname === '/v2/account/configurations') {
      counts.configuration++
      return Effect.succeed(alpacaJson(request, { fractional_trading: true, no_shorting: false, suspend_trade: false }))
    }
    if (url.pathname.startsWith('/v2/assets/')) {
      counts.asset++
      if (counts.asset === 1) {
        return Effect.succeed(
          alpacaJson(request, { code: 42910000, message: 'rate limit exceeded' }, 429, {
            'content-type': 'application/json',
            'x-request-id': 'req-asset-429',
            ...firstAsset429Headers,
          }),
        )
      }
      const symbol = decodeURIComponent(url.pathname.slice('/v2/assets/'.length))
      return Effect.succeed(
        alpacaJson(request, {
          id: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
          class: 'us_equity',
          exchange: 'NASDAQ',
          symbol,
          status: 'active',
          tradable: true,
          marginable: true,
          shortable: true,
          easy_to_borrow: true,
          fractionable: true,
          attributes: [],
          name: symbol,
        }),
      )
    }
    return Effect.die(`Unexpected Alpaca request path: ${url.pathname}`)
  })

const controllerActivation = {
  schemaVersion: 'bayn.execution-controller-activation.v1' as const,
  controllerKey: 'a'.repeat(64),
  epoch: 1,
  firstSequence: 0,
  planHash: 'b'.repeat(64),
  sourceRevision: 'd'.repeat(40),
}

test('native asset 429 with short Retry-After suppresses market wakes and recovers before entry expiry', async () => {
  const createdAt = '2026-09-04T14:30:32.000Z'
  const createdMs = Date.parse(createdAt)
  const throttleAtMs = createdMs + 10_000
  const resetAtMs = throttleAtMs + 5_000
  const resetAt = new Date(resetAtMs).toISOString()
  const baseFixture = nativeJevFixture(JevPurpose.Entry, createdAt, paperAccountId)
  const activeCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...baseFixture.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt,
    updatedAt: createdAt,
  })
  const counts = { asset: 0, account: 0, configuration: 0 }
  const admitted: JevBatchPlan[] = []
  const client = makePaperHttpClient({ 'retry-after': '5' }, counts)

  await Effect.runPromise(
    Effect.gen(function* () {
      const realBrokerRead = yield* makeAlpacaRead(paperConnection).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      )
      const makeEntryContext = (atMs: number): EntryObservationContext => {
        const at = new Date(atMs).toISOString()
        const f = nativeJevFixture(JevPurpose.Entry, at, paperAccountId)
        return {
          strategy: fixtureRuntime,
          query: f.query,
          observation: f.input,
          calendar: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(f.snapshot.manifest.calendar),
          sessionDate: f.draft.identity.executionSessionDate,
          observedAt: at,
          admissionExpiresAt: unusedEntryExpiresAt(activeCycle),
          loadSnapshot: () => Effect.succeed(f.snapshot),
        }
      }
      const runWithRealBroker = (atMs: number, allowSnapshot: boolean) =>
        TestClock.setTime(atMs).pipe(
          Effect.andThen(
            observeNativeEntry({
              ...makeEntryContext(atMs),
              ...(allowSnapshot ? {} : { loadSnapshot: () => Effect.die('unexpected snapshot load during cooldown') }),
            }),
          ),
          Effect.result,
          Effect.provideService(BrokerRead, realBrokerRead),
          Effect.provideService(JevBatchStore, {
            ...batches,
            pending: () => Effect.succeed([]),
            begin: ({ plan }) =>
              Effect.sync(() => {
                admitted.push(plan)
                return { plan, result: null, dispatches: null }
              }),
          }),
          Effect.provide(newObservationServices),
        )

      // 1. First pass hits 429 with Retry-After: 5 (no x-ratelimit-reset); stops before account/config/snapshot reads.
      const first = yield* runWithRealBroker(throttleAtMs, false)
      expect(first).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'JevAwaitingEvidence',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: resetAt,
        },
      })
      expect(counts.account).toBe(0)
      expect(counts.configuration).toBe(0)
      const assetCallsAfterFirst429 = counts.asset
      expect(assetCallsAfterFirst429).toBeGreaterThanOrEqual(1)
      expect(assetCallsAfterFirst429).toBeLessThanOrEqual(4)

      // 2. Controller persists canonical nextDueAt and marketEligibleAt = T+15s (well before T+60s entry expiry).
      const readiness = {
        reason: DecisionReadinessReason.DecisionPending,
        message: 'Broker entry eligibility is waiting for its quota reset',
        availableAt: resetAt,
      } as const
      const throttleAt = new Date(throttleAtMs).toISOString()
      const passResult = {
        outcome: 'RECOVERED' as const,
        action: 'WAITING' as const,
        cycle: activeCycle,
        observedAt: throttleAt,
        readiness,
      }
      const passObservation = {
        result: 'SUCCESS' as const,
        outcome: 'RECOVERED' as const,
        recoveryAction: 'WAITING' as const,
        observedAt: throttleAt,
        readiness,
      }
      const deadline = executionAdvanceDeadline({ result: passResult, observation: passObservation }, throttleAt, {
        recoveryDelayMs: 30_000,
        financialFreshnessMs: 30_000,
        sessionCloseStartLeadMs: 300_000,
      })
      expect(deadline).toEqual({ at: resetAt, reason: ExecutionDeadlineReason.Eligibility })
      const advance = yield* advanceExecutionOnce(
        {
          controllerKey: controllerActivation.controllerKey,
          epoch: 1,
          sequence: 0,
          issuedAt: throttleAt,
          sourceRevision: controllerActivation.sourceRevision,
        },
        {
          advance: Effect.succeed({
            result: passResult,
            observation: passObservation,
            nextDelayMs: resetAtMs - throttleAtMs,
            nextWakeAt: resetAt,
          }),
          nextDelayMs: 30_000,
        },
      )
      const activated = Result.getOrThrow(decideExecutionControllerActivation(null, controllerActivation)).state
      const waitingState = Result.getOrThrow(
        completeExecutionControllerTick(
          activated,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          {
            completedAt: throttleAt,
            observation: advance.observation,
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: advance.receiptHash,
              nextDelayMs: advance.nextDelayMs,
              ...(advance.nextWakeAt === undefined ? {} : { nextWakeAt: advance.nextWakeAt }),
            },
          },
          controllerActivation.sourceRevision,
        ),
      )
      const decodedState = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(waitingState))))
      expect(decodedState.nextDueAt).toBe(resetAt)
      expect(decodedState.marketEligibleAt).toBe(resetAt)

      // 3. Market data wakes stay suppressed until resetAt; an early non-market wake makes zero broker HTTP calls.
      const marketHint = inspectWakeHint(decodedState, true)
      expect(marketHint.value).toBe('CheckEligibility')
      expect(checkWakeEligibility(marketHint, decodedState, resetAtMs - 1).value).toBe('RetainOnly')
      expect(inspectWakeHint(decodedState, false).value).toBe('Schedule')

      const earlyBrokerWake = yield* runWithRealBroker(throttleAtMs + 2_000, false)
      expect(earlyBrokerWake).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'JevAwaitingEvidence', availableAt: resetAt },
      })
      expect(counts.asset).toBe(assetCallsAfterFirst429)
      expect(counts.account).toBe(0)
      expect(counts.configuration).toBe(0)

      // 4. At exact reset boundary, market wake is eligible and the same entry cycle recovers before expiry.
      expect(checkWakeEligibility(marketHint, decodedState, resetAtMs).value).toBe('Schedule')
      expect(hasExpiredUnusedEntryAdmission(activeCycle, resetAt)).toBe(false)
      const recovered = yield* runWithRealBroker(resetAtMs, true)
      expect(recovered).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'JevAwaitingEvidence',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: new Date(resetAtMs + baseFixture.protocol.inferenceValidityMs).toISOString(),
        },
      })
      expect(admitted).toHaveLength(1)
      expect(counts.account).toBe(1)
      expect(counts.configuration).toBe(1)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
})

test('native asset 429 spanning unused-entry expiry hands off cleanly and defers the successor until reset', async () => {
  const createdAt = '2026-09-04T14:30:32.000Z'
  const createdMs = Date.parse(createdAt)
  const expiryMs = createdMs + 60_000
  const throttleAtMs = createdMs + 45_000
  const resetAtMs = createdMs + 75_000
  const expiryAt = new Date(expiryMs).toISOString()
  const resetAt = new Date(resetAtMs).toISOString()
  const baseFixture = nativeJevFixture(JevPurpose.Entry, createdAt, paperAccountId)
  const firstCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...baseFixture.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt,
    updatedAt: createdAt,
  })
  const counts = { asset: 0, account: 0, configuration: 0 }
  const admitted: JevBatchPlan[] = []
  const client = makePaperHttpClient({ 'x-ratelimit-reset': String(Math.floor(resetAtMs / 1_000)) }, counts)

  await Effect.runPromise(
    Effect.gen(function* () {
      const realBrokerRead = yield* makeAlpacaRead(paperConnection).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      )
      const runPass = (atMs: number, admissionExpiresAt: number, allowSnapshot: boolean) => {
        const at = new Date(atMs).toISOString()
        const f = nativeJevFixture(JevPurpose.Entry, at, paperAccountId)
        return TestClock.setTime(atMs).pipe(
          Effect.andThen(
            observeNativeEntry({
              strategy: fixtureRuntime,
              query: f.query,
              observation: f.input,
              calendar: Schema.decodeUnknownSync(MarketCalendarObservationSchema)(f.snapshot.manifest.calendar),
              sessionDate: f.draft.identity.executionSessionDate,
              observedAt: at,
              admissionExpiresAt,
              loadSnapshot: () =>
                allowSnapshot ? Effect.succeed(f.snapshot) : Effect.die('unexpected snapshot load during cooldown'),
            }),
          ),
          Effect.result,
          Effect.provideService(BrokerRead, realBrokerRead),
          Effect.provideService(JevBatchStore, {
            ...batches,
            pending: () => Effect.succeed([]),
            begin: ({ plan }) =>
              Effect.sync(() => {
                admitted.push(plan)
                return { plan, result: null, dispatches: null }
              }),
          }),
          Effect.provide(newObservationServices),
        )
      }

      // 1. At T+45s, 429 reports reset at T+75s (after firstCycle expiry at T+60s).
      const throttled = yield* runPass(throttleAtMs, expiryMs, false)
      expect(throttled).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'JevAwaitingEvidence', availableAt: resetAt },
      })
      const assetCallsAfter429 = counts.asset
      const throttleAt = new Date(throttleAtMs).toISOString()
      const readiness = {
        reason: DecisionReadinessReason.DecisionPending,
        message: 'Broker entry eligibility is waiting for its quota reset',
        availableAt: resetAt,
      } as const
      const deadline = executionAdvanceDeadline(
        {
          result: { outcome: 'RECOVERED', action: 'WAITING', cycle: firstCycle, observedAt: throttleAt, readiness },
          observation: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            observedAt: throttleAt,
            readiness,
          },
        },
        throttleAt,
        { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 300_000 },
      )
      // Expiry timer fires first at T+60s while market wakes stay gated until T+75s.
      expect(deadline).toEqual({ at: expiryAt, reason: ExecutionDeadlineReason.Expiry })
      const activated = Result.getOrThrow(decideExecutionControllerActivation(null, controllerActivation)).state
      const preExpiryState = Result.getOrThrow(
        completeExecutionControllerTick(
          activated,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          {
            completedAt: throttleAt,
            observation: {
              result: 'SUCCESS',
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              observedAt: throttleAt,
              readiness,
            },
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: '1'.repeat(64),
              nextDelayMs: expiryMs - throttleAtMs,
              nextWakeAt: expiryAt,
            },
          },
          controllerActivation.sourceRevision,
        ),
      )
      expect(preExpiryState.nextDueAt).toBe(expiryAt)
      expect(preExpiryState.marketEligibleAt).toBe(resetAt)
      expect(checkWakeEligibility(inspectWakeHint(preExpiryState, true), preExpiryState, expiryMs - 1).value).toBe(
        'RetainOnly',
      )

      // 2. At T+60s, expired cycle hands off in 1ms and successor defers locally with zero extra broker HTTP calls.
      expect(
        unusedEntryHandoffDelayMs(
          {
            outcome: 'RECOVERED',
            action: 'BLOCKED',
            observedAt: expiryAt,
            cycle: { ...firstCycle, state: CycleState.Blocked, terminalReason: CycleTerminalReason.UnusedEntryExpired },
          },
          30_000,
          expiryAt,
        ),
      ).toBe(1)
      const successorStartMs = expiryMs + 1
      const successorExpiryMs = successorStartMs + 60_000
      const deferredSuccessor = yield* runPass(successorStartMs, successorExpiryMs, false)
      expect(deferredSuccessor).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'JevAwaitingEvidence', availableAt: resetAt },
      })
      expect(counts.asset).toBe(assetCallsAfter429)
      expect(counts.account).toBe(0)
      expect(counts.configuration).toBe(0)

      // 3. At exact T+75s reset boundary, successor recovers and admits cleanly.
      const recovered = yield* runPass(resetAtMs, successorExpiryMs, true)
      expect(recovered).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'JevAwaitingEvidence',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: new Date(resetAtMs + baseFixture.protocol.inferenceValidityMs).toISOString(),
        },
      })
      expect(admitted).toHaveLength(1)
      expect(counts.account).toBe(1)
      expect(counts.configuration).toBe(1)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
})

test('out-of-range x-ratelimit-reset on 429 falls back to a canonical UTC controller deadline and protects alpha entries too', async () => {
  const nowMs = Date.parse('2026-09-04T14:35:05.000Z')
  const nowAt = new Date(nowMs).toISOString()
  const expectedFallbackAt = new Date(nowMs + 60_000).toISOString()
  const counts = { asset: 0, account: 0, configuration: 0 }
  const client = makePaperHttpClient({ 'x-ratelimit-reset': '1765140840000' }, counts)

  const alphaSource = preparedAlphaBaselineFixture()
  const policy = alphaSource.payload.policy
  if (alphaSource.payload.calendar.schemaVersion !== 'bayn.alpaca-market-calendar-observation.v2')
    throw new Error('Expected equity provider calendar')
  const alphaSnapshot = makeAlphaStreamingSnapshot({
    minutesFromOpen: 65,
    profiles: {},
    snapshotCalendar: alphaSource.payload.calendar,
  })
  const alphaPortfolio = makeFlatAlphaPortfolio(nowAt, undefined, undefined, paperAccountId)
  const alphaIdentity = Result.getOrThrow(intradayAlphaStrategyIdentity(policy))

  await Effect.runPromise(
    Effect.gen(function* () {
      const realBrokerRead = yield* makeAlpacaRead(paperConnection).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      )
      yield* TestClock.setTime(nowMs)
      const alphaOutcome = yield* observeNativeAlphaEntry(
        {
          strategy: makeIntradayAlphaRuntime(policy, {
            ...fixtureRuntime.provenance,
            strategy: alphaIdentity.strategy,
          }),
          query: alphaSnapshot.query,
          observation: {
            cycleId: alphaSource.payload.cycleId,
            authorityGenerationHash: alphaSource.payload.authorityGenerationHash,
            protocol: policy.sharedProtocol,
            portfolio: alphaPortfolio,
          },
          calendar: alphaSource.payload.calendar,
          sessionDate: alphaSource.payload.sessionDate,
          observedAt: nowAt,
          admissionExpiresAt: nowMs + 60_000,
          loadSnapshot: () => Effect.die('unexpected alpha snapshot read during asset quota cooldown'),
        },
        () => Effect.succeed(alphaSource.payload.acquisition.trailingBaseline),
      ).pipe(
        Effect.result,
        Effect.provideService(BrokerRead, realBrokerRead),
        Effect.provideService(CandidateObservationStore, {
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readIntradayAlphaSessionState: () =>
            Effect.succeed({
              morningOrbTakenSymbols: [],
              middayReversionCompleted: false,
              noiseAreaTakenSymbols: [],
            }),
          record: () => Effect.die('unexpected alpha observation record during cooldown'),
        }),
      )

      expect(alphaOutcome).toMatchObject({
        _tag: 'Failure',
        failure: {
          _tag: 'JevAwaitingEvidence',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: expectedFallbackAt,
        },
      })
      expect(counts.account).toBe(0)
      expect(counts.configuration).toBe(0)

      const activated = Result.getOrThrow(decideExecutionControllerActivation(null, controllerActivation)).state
      const nextState = Result.getOrThrow(
        completeExecutionControllerTick(
          activated,
          { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
          {
            completedAt: nowAt,
            observation: {
              result: 'SUCCESS',
              outcome: 'RECOVERED',
              recoveryAction: 'WAITING',
              observedAt: nowAt,
              readiness: {
                reason: DecisionReadinessReason.DecisionPending,
                message: 'Broker entry eligibility is waiting for its quota reset',
                availableAt: expectedFallbackAt,
              },
            },
            outcome: {
              _tag: ExecutionControllerOutcome.Waiting,
              receiptHash: '2'.repeat(64),
              nextDelayMs: 60_000,
              nextWakeAt: expectedFallbackAt,
            },
          },
          controllerActivation.sourceRevision,
        ),
      )
      expect(Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(nextState))))).toMatchObject({
        nextDueAt: expectedFallbackAt,
        marketEligibleAt: expectedFallbackAt,
      })
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
})

test('restored cold-preparation decision evidence preserves exact replay equality and fails closed on stale or mismatched inputs', () => {
  const decodedPlan = Result.getOrThrow(decodeJevBatchPlan(JSON.parse(JSON.stringify(saved.plan))))
  const decodedResult = Result.getOrThrow(decodeJevBatchResult(decodedPlan, JSON.parse(JSON.stringify(saved.result))))
  const restoredEvidence = Result.getOrThrow(
    prepareRestoredJevDecisionEvidence({
      observation: restored.observation,
      batchPlan: decodedPlan,
      batchResult: decodedResult,
      decidedAt: evidence.decidedAt,
    }),
  )
  const fromRestored = Result.getOrThrow(decideJevEntry(restoredEvidence))
  const fromRaw = Result.getOrThrow(decideJevEntry(JSON.parse(JSON.stringify(evidence))))
  expect(fromRestored).toEqual(fromRaw)
  expect(Result.getOrThrow(canonicalHashV1Result(fromRestored))).toBe(Result.getOrThrow(canonicalHashV1Result(fromRaw)))

  // Stale / expired decidedAt still fails closed even with verified restored objects.
  const expiredEvidence = Result.getOrThrow(
    prepareRestoredJevDecisionEvidence({
      observation: restored.observation,
      batchPlan: decodedPlan,
      batchResult: decodedResult,
      decidedAt: decodedPlan.expiresAt,
    }),
  )
  expect(Result.isFailure(decideJevEntry(expiredEvidence))).toBe(true)

  // A valid frozen batchPlan/batchResult from a different observation still fails closed because
  // reproduceJevTradingSignalBatchEvidence rebuilds the plan from the observation.
  const otherFixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:31:32.000Z')
  const otherEvidence = nativeJevDecisionEvidence(otherFixture)
  const otherPlan = Result.getOrThrow(decodeJevBatchPlan(JSON.parse(JSON.stringify(otherEvidence.batchPlan))))
  const otherResult = Result.getOrThrow(
    decodeJevBatchResult(otherPlan, JSON.parse(JSON.stringify(otherEvidence.batchResult))),
  )
  const mismatched = Result.getOrThrow(
    prepareRestoredJevDecisionEvidence({
      observation: restored.observation,
      batchPlan: otherPlan,
      batchResult: otherResult,
      decidedAt: otherEvidence.decidedAt,
    }),
  )
  expect(Result.isFailure(decideJevEntry(mismatched))).toBe(true)
})

test('failed completed Jev batch defers market wakes until the next signal window while preserving expiry', async () => {
  const candidates = saved.result.candidates.map((candidate) => {
    if (candidate.status !== JevCandidateResultStatus.Resolved || candidate.receipt === null) return candidate
    const planCandidate = saved.plan.candidates.find(
      (entry) => entry.status === JevCandidatePlanStatus.Requested && entry.symbol === candidate.symbol,
    )
    if (
      planCandidate === undefined ||
      planCandidate.status !== JevCandidatePlanStatus.Requested ||
      candidate.receipt.outcome.status !== JevOutcome.Completed
    ) {
      throw new Error(`Expected completed receipt for ${candidate.symbol}`)
    }
    const { receiptHash: _hash, ...receiptMaterial } = candidate.receipt
    const failedReceipt = Result.getOrThrow(
      makeJevEvaluationReceipt(planCandidate.request, {
        ...receiptMaterial,
        outcome: {
          status: JevOutcome.Completed,
          completion: {
            ...candidate.receipt.outcome.completion,
            jev: {
              status: 'FAILED',
              failure: JevFailure.Transport,
              httpStatus: null,
              responseHash: null,
              usage: null,
            },
          },
        },
      }),
    )
    const resolution = Result.getOrThrow(
      makeJevResolution(planCandidate.request, failedReceipt, {
        schemaVersion: 'bayn.jev-evaluation-resolution.v1',
        requestId: planCandidate.request.requestId,
        status: JevResolutionStatus.Recorded,
        receiptHash: failedReceipt.receiptHash,
      }),
    )
    return {
      ...candidate,
      receipt: failedReceipt,
      resolution,
    }
  })
  const failedBatchResult = Result.getOrThrow(
    makeJevBatchResult(saved.plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: saved.plan.batchId,
      completedAt: saved.result.completedAt,
      candidates,
    }),
  )
  const failedSaved = { plan: saved.plan, result: failedBatchResult }
  const nowMs = Date.parse(evidence.decidedAt) + 1
  const nowAt = new Date(nowMs).toISOString()
  const expectedAvailableAt = new Date(
    jevSignalDueAtMs(Date.parse(context.query.rangeEndAt) + jevSignalIntervalMs, context.observation.protocol),
  ).toISOString()

  const outcome = await runObservation(
    observeNativeEntry(context).pipe(
      Effect.provideService(JevBatchStore, {
        ...batches,
        read: () => Effect.succeed(failedSaved),
      }),
    ),
    nowMs,
  )
  expect(Result.isFailure(outcome)).toBe(true)
  if (Result.isFailure(outcome) && outcome.failure._tag === 'JevAwaitingEvidence') {
    expect(outcome.failure.readiness).toBe(DecisionReadinessReason.InferenceUnavailable)
    expect(outcome.failure.message).toBe(jevAvailabilityMessage(JevAvailabilityReason.InferenceFailed))
    expect(outcome.failure.availableAt).toBe(expectedAvailableAt)
    const readiness = {
      reason: outcome.failure.readiness,
      message: outcome.failure.message,
      ...(outcome.failure.availableAt === undefined ? {} : { availableAt: outcome.failure.availableAt }),
    }
    const controllerActivation = {
      schemaVersion: 'bayn.execution-controller-activation.v1' as const,
      controllerKey: 'c'.repeat(64),
      epoch: 1,
      firstSequence: 0,
      planHash: 'b'.repeat(64),
      sourceRevision: 'd'.repeat(40),
    }
    const activated = Result.getOrThrow(decideExecutionControllerActivation(null, controllerActivation)).state
    const waitingState = Result.getOrThrow(
      completeExecutionControllerTick(
        activated,
        { schemaVersion: 'bayn.execution-controller-tick.v1', epoch: 1, sequence: 0 },
        {
          completedAt: nowAt,
          observation: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            recoveryAction: 'WAITING',
            observedAt: nowAt,
            readiness,
          },
          outcome: {
            _tag: ExecutionControllerOutcome.Waiting,
            receiptHash: '1'.repeat(64),
            nextDelayMs: Date.parse(expectedAvailableAt) - nowMs,
            nextWakeAt: expectedAvailableAt,
          },
        },
        controllerActivation.sourceRevision,
      ),
    )
    const decodedState = Result.getOrThrow(decodeExecutionControllerState(JSON.parse(JSON.stringify(waitingState))))
    expect(decodedState.marketEligibleAt).toBe(expectedAvailableAt)
    const marketHint = inspectWakeHint(decodedState, true)
    expect(marketHint.value).toBe('CheckEligibility')
    expect(checkWakeEligibility(marketHint, decodedState, Date.parse(expectedAvailableAt) - 1).value).toBe('RetainOnly')
    expect(checkWakeEligibility(marketHint, decodedState, Date.parse(expectedAvailableAt)).value).toBe('Schedule')

    const deadline = executionAdvanceDeadline(
      {
        result: {
          outcome: 'RECOVERED',
          action: 'WAITING',
          cycle: {
            ...Schema.decodeUnknownSync(
              AutonomousCycleSchema,
              strictParseOptions,
            )({
              ...fixture.draft,
              state: CycleState.Active,
              bindings: {},
              stateVersion: 1,
              createdAt: context.observedAt,
              updatedAt: context.observedAt,
            }),
          },
          observedAt: nowAt,
          readiness,
        },
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          observedAt: nowAt,
          readiness,
        },
      },
      nowAt,
      { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 300_000 },
    )
    expect(deadline).toEqual({ at: expectedAvailableAt, reason: ExecutionDeadlineReason.Eligibility })
  } else {
    throw new Error('Expected JevAwaitingEvidence failure')
  }
})

test('readObserveDecisionFacts exits before reconciliation when unused entry admission has expired', async () => {
  const expiredCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...fixture.draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: context.observedAt,
    updatedAt: context.observedAt,
  })
  const expiredAtMs = unusedEntryExpiresAt(expiredCycle)
  let reconcileCalls = 0
  let calendarCalls = 0
  const input = {
    authorityGenerationHash: fixture.input.authorityGenerationHash,
    cycle: expiredCycle,
    executionModel: intradayExecutionModel,
    policy: Result.getOrThrow(strategyExecutionRiskPolicy(expiredCycle.identity.accountId, fixtureRuntime)),
    reconcile: Effect.sync(() => {
      reconcileCalls += 1
      return undefined as never
    }),
    strategy: fixtureRuntime,
  }
  const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
  const outcome = await Effect.runPromise(
    TestClock.setTime(expiredAtMs).pipe(
      Effect.andThen(readObserveDecisionFacts(input, prep, Authority.Execution)),
      Effect.result,
      Effect.provideService(BrokerRead, {
        ...brokerReads,
        marketCalendar: () =>
          Effect.sync(() => {
            calendarCalls += 1
            return undefined as never
          }),
      }),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(reconcileCalls).toBe(0)
  expect(calendarCalls).toBe(0)
  expect(outcome).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ObserveDecisionAwaitingSignal',
      message: 'Entry admission expired before reconciliation',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        message: 'The unused entry lease has expired',
      },
      observedAt: new Date(expiredAtMs).toISOString(),
      submissionCutoffAt: expiredCycle.window.submissionCutoffAt,
    },
  })
})

const makeXenonV58Runtime = (protocol: ReturnType<typeof xenonEntryFixture>['protocol']) =>
  makeJevStrategyRuntime(protocol, {
    ...fixtureRuntime.provenance,
    strategy: {
      ...fixtureRuntime.provenance.strategy,
      parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
      parameterSchemaVersion: protocol.schemaVersion,
    },
  })

test('isXenonEntryEligibilityRequired matches only minutes 1, 29, 180 and fails safe to true', () => {
  const x = xenonEntryFixture(true, 1)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const session = regularEquitySessions(calendar).find((day) => day.date === x.draft.identity.executionSessionDate)!
  const openMs = Date.parse(session.openAt)

  const requiredMinutes: number[] = []
  let skippedIn390 = 0
  let skippedIn186 = 0
  for (let minute = 0; minute < 390; minute++) {
    const rangeEndAt = new Date(openMs + (minute + 1) * 60_000).toISOString()
    const required = isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt },
      observation: x.observation.payload,
    })
    if (required) requiredMinutes.push(minute)
    else {
      skippedIn390++
      if (minute < 186) skippedIn186++
    }
  }
  expect(requiredMinutes).toEqual([1, 29, 180])
  expect(skippedIn390).toBe(387)
  expect(skippedIn186).toBe(183)

  // Fail safe to true for non-v58 protocols, continuous calendars, missing sessions, or invalid bounds.
  const v57 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV57Document))
  const nonEntryRangeEndAt = new Date(openMs + 6 * 60_000).toISOString()
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: nonEntryRangeEndAt },
      observation: { ...x.observation.payload, protocol: v57 },
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar: continuousMarketHours,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: nonEntryRangeEndAt },
      observation: x.observation.payload,
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: '2099-01-01',
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: nonEntryRangeEndAt },
      observation: x.observation.payload,
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: new Date(openMs + 60_000).toISOString(), rangeEndAt: nonEntryRangeEndAt },
      observation: x.observation.payload,
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: session.openAt },
      observation: x.observation.payload,
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: new Date(openMs + 90_000).toISOString() },
      observation: x.observation.payload,
    }),
  ).toBe(true)
  expect(
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate: x.draft.identity.executionSessionDate,
      query: { ...x.query, rangeStartAt: session.openAt, rangeEndAt: new Date(openMs + 391 * 60_000).toISOString() },
      observation: x.observation.payload,
    }),
  ).toBe(true)
})

test('Xenon v58 non-entry minute skips all broker eligibility reads and preserves exact replay contract', async () => {
  const x = xenonEntryFixture(true, 5)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const nowMs = Date.parse(x.snapshot.manifest.observedAt)
  const admitted: { readonly plan: JevBatchPlan; readonly observation: JevObservation }[] = []
  const xenonHistory = x.observation.payload.xenonHistory
  if (xenonHistory === undefined) throw new Error('Expected Xenon history fixture')

  const runtime = makeXenonV58Runtime(x.protocol)
  const baseContext: EntryObservationContext = {
    strategy: runtime,
    query: x.query,
    observation: {
      cycleId: x.draft.identity.cycleId,
      authorityGenerationHash: x.observation.payload.authorityGenerationHash,
      protocol: x.protocol,
      portfolio: x.portfolio,
    },
    calendar,
    sessionDate: x.draft.identity.executionSessionDate,
    observedAt: x.snapshot.manifest.observedAt,
    admissionExpiresAt: nowMs + 60_000,
    loadSnapshot: () => Effect.succeed(x.snapshot),
  }

  const xenonLayer = Layer.succeed(XenonHistorySource, {
    load: () => Effect.succeed(xenonHistory),
  })

  const outcome = await Effect.runPromise(
    TestClock.setTime(nowMs).pipe(
      Effect.andThen(observeNativeEntry(baseContext)),
      Effect.result,
      Effect.provideService(BrokerRead, {
        ...brokerReads,
        account: Effect.die('non-entry Xenon minute must not read account'),
        accountConfiguration: Effect.die('non-entry Xenon minute must not read accountConfiguration'),
        assetBySymbol: () => Effect.die('non-entry Xenon minute must not read assetBySymbol'),
      }),
      Effect.provideService(JevBatchStore, {
        ...batches,
        pending: () => Effect.succeed([]),
        begin: ({ plan, source: { payload: observation } }) =>
          Effect.sync(() => {
            admitted.push({ plan, observation })
            return { plan, result: null, dispatches: null }
          }),
      }),
      Effect.provide(newObservationServices),
      Effect.provide(xenonLayer),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )

  expect(Result.isFailure(outcome)).toBe(true)
  expect(admitted).toHaveLength(1)
  const admission = admitted[0]!
  expect(admission.observation.equityShortEligibility).toBeUndefined()
  const reproducedObs = Result.getOrThrow(reproduceJevCandidateObservation(structuredClone(admission.observation)))
  expect(reproducedObs.contentHash).toBe(admission.plan.observationHash)
  const reproducedPlan = Result.getOrThrow(
    reproduceJevTradingSignalBatch(structuredClone(admission.observation), structuredClone(admission.plan)),
  )
  expect(reproducedPlan.batchId).toBe(admission.plan.batchId)
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(admission.plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: admission.plan.batchId,
      completedAt: new Date(nowMs + 100).toISOString(),
      candidates: admission.plan.candidates.map((candidate) => ({
        status: JevCandidateResultStatus.Excluded,
        symbol: candidate.symbol,
      })),
    }),
  )
  const decision = Result.getOrThrow(
    decideJevEntry({
      observation: admission.observation,
      batchPlan: admission.plan,
      batchResult,
      decidedAt: new Date(nowMs + 100).toISOString(),
    }),
  )
  expect(decision.selectedSymbols).toEqual([])

  // Stale quote on a non-entry Xenon minute still fails closed with SnapshotStale and zero broker reads.
  const staleAt = new Date(nowMs + 20_000).toISOString()
  const staleSnapshot = {
    ...x.snapshot,
    manifest: { ...x.snapshot.manifest, observedAt: staleAt },
  }
  const staleOutcome = await Effect.runPromise(
    TestClock.setTime(nowMs).pipe(
      Effect.andThen(observeNativeEntry({ ...baseContext, loadSnapshot: () => Effect.succeed(staleSnapshot) })),
      Effect.result,
      Effect.provideService(BrokerRead, brokerReads),
      Effect.provide(newObservationServices),
      Effect.provide(xenonLayer),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(staleOutcome).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevAwaitingEvidence', readiness: DecisionReadinessReason.SnapshotStale },
  })
})

test.each([
  [1, 1],
  [29, 0],
  [180, 0],
] as const)(
  'Xenon v58 active entry minute %i scopes broker eligibility strictly to planned short symbols (%i assets)',
  async (activeMinute, expectedShortAssets) => {
    const x = xenonEntryFixture(true, activeMinute)
    const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
    const nowMs = Date.parse(x.snapshot.manifest.observedAt)
    const reads = shortEntryBrokerReads(x.portfolio.brokerState.account, x.snapshot.manifest.observedAt)
    const calls: string[] = []
    const admitted: { readonly plan: JevBatchPlan; readonly observation: JevObservation }[] = []
    const xenonHistory = x.observation.payload.xenonHistory
    if (xenonHistory === undefined) throw new Error('Expected Xenon history fixture')

    const runtime = makeXenonV58Runtime(x.protocol)
    const outcome = await Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          observeNativeEntry({
            strategy: runtime,
            query: x.query,
            observation: {
              cycleId: x.draft.identity.cycleId,
              authorityGenerationHash: x.observation.payload.authorityGenerationHash,
              protocol: x.protocol,
              portfolio: x.portfolio,
            },
            calendar,
            sessionDate: x.draft.identity.executionSessionDate,
            observedAt: x.snapshot.manifest.observedAt,
            admissionExpiresAt: nowMs + 60_000,
            loadSnapshot: () => Effect.succeed(x.snapshot),
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          account: Effect.sync(() => calls.push('account')).pipe(Effect.andThen(reads.account)),
          accountConfiguration: Effect.sync(() => calls.push('configuration')).pipe(
            Effect.andThen(reads.accountConfiguration),
          ),
          assetBySymbol: (symbol, purpose) =>
            Effect.sync(() => calls.push(symbol)).pipe(Effect.andThen(reads.assetBySymbol(symbol, purpose))),
        }),
        Effect.provideService(JevBatchStore, {
          ...batches,
          pending: () => Effect.succeed([]),
          begin: ({ plan, source: { payload: observation } }) =>
            Effect.sync(() => {
              admitted.push({ plan, observation })
              return { plan, result: null, dispatches: null }
            }),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(
          Layer.succeed(XenonHistorySource, {
            load: () => Effect.succeed(xenonHistory),
          }),
        ),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )

    expect(Result.isFailure(outcome)).toBe(true)
    expect(admitted).toHaveLength(1)
    const expectedCalls = expectedShortAssets === 0 ? 0 : 2 + expectedShortAssets
    expect(calls).toHaveLength(expectedCalls)
    expect(calls.filter((c) => c === 'account')).toHaveLength(expectedShortAssets === 0 ? 0 : 1)
    expect(calls.filter((c) => c === 'configuration')).toHaveLength(expectedShortAssets === 0 ? 0 : 1)
    const eligibilityKeys = Object.keys(admitted[0]!.observation.equityShortEligibility ?? {}).sort()
    expect(eligibilityKeys).toHaveLength(expectedShortAssets)
    if (expectedShortAssets > 0) {
      expect(eligibilityKeys).toEqual(calls.filter((c) => c !== 'account' && c !== 'configuration').sort())
    }
  },
)

test('Xenon v59 REST short-eligibility gating covers decision and 2m grace minutes only', () => {
  const x = xenonEntryFixture(true, 1)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const sessionDate = x.draft.identity.executionSessionDate
  const openAt = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(openAt)
  const requiredAt = (minute: number) =>
    isXenonEntryEligibilityRequired({
      calendar,
      sessionDate,
      query: { ...x.query, rangeStartAt: openAt, rangeEndAt: new Date(openMs + (minute + 1) * 60_000).toISOString() },
      observation: { ...x.observation.payload, protocol: candidateJevProtocolV59Document },
    })

  for (const minute of [1, 2, 3, 29, 30, 31, 180, 181, 182]) {
    expect(requiredAt(minute)).toBe(true)
  }
  for (const minute of [0, 4, 28, 32, 179, 183]) {
    expect(requiredAt(minute)).toBe(false)
  }

  const earlyCloseDate = '2026-12-24' as typeof sessionDate
  const earlyCloseCalendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ session_open: '0400', session_close: '2000', date: earlyCloseDate, open: '09:30', close: '13:00' }],
        { start: earlyCloseDate, end: earlyCloseDate },
      ),
    ),
  )
  const earlyOpenAt = '2026-12-24T14:30:00.000Z'
  const earlyOpenMs = Date.parse(earlyOpenAt)
  const earlyRequiredAt = (minute: number) =>
    isXenonEntryEligibilityRequired({
      calendar: earlyCloseCalendar,
      sessionDate: earlyCloseDate,
      query: {
        ...x.query,
        rangeStartAt: earlyOpenAt,
        rangeEndAt: new Date(earlyOpenMs + (minute + 1) * 60_000).toISOString(),
      },
      observation: { ...x.observation.payload, protocol: candidateJevProtocolV59Document },
    })
  expect(earlyRequiredAt(165)).toBe(true)
  expect(earlyRequiredAt(167)).toBe(true)
  expect(earlyRequiredAt(168)).toBe(false)
  expect(earlyRequiredAt(180)).toBe(false)
  expect(earlyRequiredAt(182)).toBe(false)
})

test('Xenon v58 and v59 suppress REST short-eligibility reads past early-close cutoff on 210m sessions', () => {
  const x = xenonEntryFixture(true, 1)
  const baseCalendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const sessionDate = x.draft.identity.executionSessionDate
  const openAt = regularEquitySessions(baseCalendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(openAt)
  const earlyCloseAt = new Date(openMs + 210 * 60_000).toISOString()
  const earlyCloseCalendar = {
    ...baseCalendar,
    sessions: baseCalendar.sessions.map((entry) =>
      entry.date === sessionDate ? { ...entry, closeAt: earlyCloseAt } : entry,
    ),
    providerSessions: baseCalendar.providerSessions.map((entry) =>
      entry.date === sessionDate ? { ...entry, regularCloseAt: earlyCloseAt } : entry,
    ),
  }
  const requiredAt = (
    minute: number,
    protocol: typeof candidateJevProtocolV58Document | typeof candidateJevProtocolV59Document,
  ) =>
    isXenonEntryEligibilityRequired({
      calendar: earlyCloseCalendar,
      sessionDate,
      query: {
        ...x.query,
        calendar: earlyCloseCalendar,
        rangeStartAt: openAt,
        rangeEndAt: new Date(openMs + (minute + 1) * 60_000).toISOString(),
      },
      observation: { ...x.observation.payload, protocol },
    })

  for (const minute of [1, 2, 3, 29, 30, 31, 165, 167]) {
    expect(requiredAt(minute, candidateJevProtocolV59Document)).toBe(true)
  }
  for (const minute of [180, 181, 182, 195, 196, 197]) {
    expect(requiredAt(minute, candidateJevProtocolV59Document)).toBe(false)
    expect(requiredAt(minute, candidateJevProtocolV58Document)).toBe(false)
  }
})

test('Xenon v59 entry with readXenonWindow checks local snapshot before short-only eligibility and fails closed before snapshot on predecessor waits', async () => {
  const x = xenonEntryFixture(true, 2)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const nowMs = Date.parse(x.snapshot.manifest.observedAt)
  const xenonHistory = x.observation.payload.xenonHistory
  if (xenonHistory === undefined) throw new Error('Expected Xenon history fixture')
  const runtime = makeXenonV58Runtime(candidateJevProtocolV59Document)
  const reads = shortEntryBrokerReads(x.portfolio.brokerState.account, x.snapshot.manifest.observedAt)

  const runScenario = async (scenario: 'ready' | 'same-window' | 'unresolved-predecessor' | 'stale') => {
    const events: string[] = []
    let snapshotCalls = 0
    let readXenonWindowCalls = 0
    const admitted: { readonly plan: JevBatchPlan; readonly observation: JevObservation }[] = []
    const snapshot =
      scenario === 'stale'
        ? { ...x.snapshot, manifest: { ...x.snapshot.manifest, observedAt: new Date(nowMs + 20_000).toISOString() } }
        : x.snapshot
    const latestWindow =
      scenario === 'same-window'
        ? Option.some(x.query.rangeEndAt)
        : scenario === 'unresolved-predecessor'
          ? Option.some(new Date(Date.parse(x.query.rangeEndAt) - 60_000).toISOString())
          : Option.none<string>()
    const outcome = await Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          observeNativeEntry({
            strategy: runtime,
            query: x.query,
            observation: {
              cycleId: x.draft.identity.cycleId,
              authorityGenerationHash: x.observation.payload.authorityGenerationHash,
              protocol: candidateJevProtocolV59Document,
              portfolio: { ...x.portfolio, concurrentDisjointPositions: true as const },
            },
            calendar,
            sessionDate: x.draft.identity.executionSessionDate,
            observedAt: x.snapshot.manifest.observedAt,
            admissionExpiresAt: nowMs + 60_000,
            loadSnapshot: () =>
              Effect.sync(() => {
                snapshotCalls += 1
                events.push('snapshot')
                return snapshot
              }),
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          account: Effect.sync(() => events.push('account')).pipe(Effect.andThen(reads.account)),
          accountConfiguration: Effect.sync(() => events.push('configuration')).pipe(
            Effect.andThen(reads.accountConfiguration),
          ),
          assetBySymbol: (symbol, purpose) =>
            Effect.sync(() => events.push(`asset:${symbol}`)).pipe(
              Effect.andThen(reads.assetBySymbol(symbol, purpose)),
            ),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(latestWindow),
          readXenonWindow: () =>
            Effect.sync(() => {
              readXenonWindowCalls += 1
              events.push('readXenonWindow')
              return scenario === 'unresolved-predecessor'
                ? [
                    {
                      cycleId: 'other-cycle-id',
                      authorityGenerationHash: x.observation.payload.authorityGenerationHash,
                      symbol: 'AAPL',
                      protectionIntentIds: ['c'.repeat(64)],
                    },
                  ]
                : null
            }),
        }),
        Effect.provideService(JevBatchStore, {
          ...batches,
          pending: () => Effect.succeed([]),
          begin: ({ plan, source: { payload: observation } }) =>
            Effect.sync(() => {
              admitted.push({ plan, observation })
              return { plan, result: null, dispatches: null }
            }),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(xenonHistory) })),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    return { outcome, events, snapshotCalls, readXenonWindowCalls, admitted }
  }

  const ready = await runScenario('ready')
  expect(ready.readXenonWindowCalls).toBe(1)
  // Initial local snapshot inspects planned legs, fetches eligibility only for SHORT candidates, then re-cuts snapshot.
  expect(ready.snapshotCalls).toBe(2)
  expect(ready.events.indexOf('readXenonWindow')).toBeLessThan(ready.events.indexOf('snapshot'))
  expect(ready.events.indexOf('snapshot')).toBeLessThan(ready.events.indexOf('account'))
  expect(ready.events.at(-1)).toBe('snapshot')
  const readyAssets = ready.events.filter((event) => event.startsWith('asset:'))
  expect(readyAssets.length).toBeLessThan((x.query.candidateSymbols ?? []).length)
  expect(ready.admitted).toHaveLength(1)
  const admission = ready.admitted[0]!
  expect(Result.getOrThrow(reproduceJevCandidateObservation(structuredClone(admission.observation))).contentHash).toBe(
    admission.plan.observationHash,
  )
  expect(
    Result.getOrThrow(
      reproduceJevTradingSignalBatch(structuredClone(admission.observation), structuredClone(admission.plan)),
    ).batchId,
  ).toBe(admission.plan.batchId)

  const sameWindow = await runScenario('same-window')
  expect(sameWindow.readXenonWindowCalls).toBe(1)
  expect(sameWindow.snapshotCalls).toBe(0)
  expect(sameWindow.events).toEqual(['readXenonWindow'])
  expect(sameWindow.outcome).toMatchObject({ _tag: 'Failure', failure: { _tag: 'JevAwaitingFreshWindow' } })

  const unresolved = await runScenario('unresolved-predecessor')
  expect(unresolved.readXenonWindowCalls).toBe(1)
  expect(unresolved.snapshotCalls).toBe(0)
  expect(unresolved.events).toEqual(['readXenonWindow'])
  expect(unresolved.outcome).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevAwaitingEvidence', readiness: DecisionReadinessReason.DecisionPending },
  })

  const stale = await runScenario('stale')
  expect(stale.snapshotCalls).toBe(1)
  expect(stale.outcome).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevAwaitingEvidence', readiness: DecisionReadinessReason.SnapshotStale },
  })
})

test('observeNativeEntry rejects a snapshot cut whose sessionDate or calendar differs from sessionContext', async () => {
  const x = xenonEntryFixture(true, 2)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const nowMs = Date.parse(x.snapshot.manifest.observedAt)
  const xenonHistory = x.observation.payload.xenonHistory
  if (xenonHistory === undefined) throw new Error('Expected Xenon history fixture')
  const runtime = makeXenonV58Runtime(candidateJevProtocolV59Document)
  const reads = shortEntryBrokerReads(x.portfolio.brokerState.account, x.snapshot.manifest.observedAt)

  const runMismatch = (snapshot: typeof x.snapshot) =>
    Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          observeNativeEntry({
            strategy: runtime,
            query: x.query,
            observation: {
              cycleId: x.draft.identity.cycleId,
              authorityGenerationHash: x.observation.payload.authorityGenerationHash,
              protocol: candidateJevProtocolV59Document,
              portfolio: { ...x.portfolio, concurrentDisjointPositions: true as const },
            },
            calendar,
            sessionDate: x.draft.identity.executionSessionDate,
            observedAt: x.snapshot.manifest.observedAt,
            admissionExpiresAt: nowMs + 60_000,
            loadSnapshot: () => Effect.succeed(snapshot),
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          account: reads.account,
          accountConfiguration: reads.accountConfiguration,
          assetBySymbol: reads.assetBySymbol,
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          readXenonWindow: () => Effect.succeed(null),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(Layer.succeed(XenonHistorySource, { load: () => Effect.succeed(xenonHistory) })),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )

  const wrongDate = await runMismatch({
    ...x.snapshot,
    manifest: { ...x.snapshot.manifest, sessionDate: '2099-01-01' as typeof x.draft.identity.executionSessionDate },
  })
  expect(wrongDate).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevContractError', message: 'Jev signal snapshot differs from its session context' },
  })

  const wrongCalendar = await runMismatch({
    ...x.snapshot,
    manifest: {
      ...x.snapshot.manifest,
      calendar: { ...x.snapshot.manifest.calendar, normalizedResponseHash: '0'.repeat(64) },
    },
  })
  expect(wrongCalendar).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'JevContractError', message: 'Jev signal snapshot differs from its session context' },
  })
})

test('readObserveDecisionFacts filters stale prior-session sessionStoppedSides and retains same-session entries', async () => {
  const x = xenonEntryFixture(true, 1, 1_000, harnessAccountId)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const session = regularEquitySessions(calendar).find((entry) => entry.date === x.draft.identity.executionSessionDate)!
  const evaluatedAtMs = Date.parse(session.openAt) + 2 * 60_000 + 2_000
  const evaluatedAt = new Date(evaluatedAtMs).toISOString()
  const staleAt = new Date(Date.parse(session.openAt) - 24 * 60 * 60_000).toISOString()
  const strategy = makeXenonV58Runtime(candidateJevProtocolV59Document)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
  const testCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...nativeJevCycleDraft(candidateJevProtocolV59Document, calendar, harnessAccountId, 'a'.repeat(64)),
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: evaluatedAt,
    updatedAt: evaluatedAt,
  })
  const baseReconciliation = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
  const reconciliation = {
    ...baseReconciliation,
    riskContext: {
      ...baseReconciliation.riskContext,
      tradingDate: x.draft.identity.executionSessionDate,
    },
    sessionStoppedSides: [
      { symbol: 'AAPL', side: 'LONG' as const, stoppedAt: staleAt },
      { symbol: 'NVDA', side: 'SHORT' as const, stoppedAt: evaluatedAt },
    ],
  }
  const input = {
    authorityGenerationHash: 'a'.repeat(64),
    cycle: testCycle,
    executionModel: candidateJevProtocolV59Document.executionModel,
    policy,
    strategy,
    reconcile: Effect.succeed(reconciliation),
  }
  const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
  const read = await Effect.runPromise(
    TestClock.setTime(evaluatedAtMs).pipe(
      Effect.andThen(readObserveDecisionFacts(input, prep, Authority.Execution)),
      Effect.provideService(BrokerRead, {
        ...brokerReads,
        marketCalendar: (query) =>
          Effect.succeed({
            value: calendar,
            evidence: {
              requestId: 'cal',
              status: 200,
              contentHash: 'f'.repeat(64),
              observedAt: evaluatedAt,
              query,
            },
          }),
      }),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(read.portfolio.purpose).toBe(JevPurpose.Entry)
  if (read.portfolio.purpose !== JevPurpose.Entry) return
  expect(read.portfolio.sessionStoppedSides).toEqual([{ symbol: 'NVDA', side: 'SHORT', stoppedAt: evaluatedAt }])
})

test('compileObserveStrategyDecision rejects only when refreshed reconciliation records a same-session stop-out on the selected side', async () => {
  const x = xenonEntryFixture(true, 1, 1_000, harnessAccountId)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const session = regularEquitySessions(calendar).find((entry) => entry.date === x.draft.identity.executionSessionDate)!
  const evaluatedAtMs = Date.parse(session.openAt) + 2 * 60_000 + 2_000
  const evaluatedAt = new Date(evaluatedAtMs).toISOString()
  const refreshedAt = new Date(evaluatedAtMs + 1_000).toISOString()
  const staleAt = new Date(Date.parse(session.openAt) - 24 * 60 * 60_000).toISOString()
  const strategy = makeXenonV58Runtime(candidateJevProtocolV59Document)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
  const entryDecision = Result.getOrThrow(decideJevEntry(evidence))
  const selectedSymbol = entryDecision.selectedSymbols[0]
  if (selectedSymbol === undefined) throw new Error('Expected selected symbol in entry decision fixture')
  const selectedPlan = entryDecision.exitPolicy.plans[selectedSymbol]
  if (selectedPlan === undefined) throw new Error('Expected exit plan for selected symbol')
  const selectedSide: 'LONG' | 'SHORT' = isShortExitPlan(selectedPlan) ? 'SHORT' : 'LONG'
  const oppositeSide: 'LONG' | 'SHORT' = selectedSide === 'LONG' ? 'SHORT' : 'LONG'

  const runWithRefreshedStops = async (
    stoppedSides: readonly {
      readonly symbol: string
      readonly side: 'LONG' | 'SHORT'
      readonly stoppedAt: string
    }[],
  ) => {
    const testCycle = Schema.decodeUnknownSync(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...nativeJevCycleDraft(candidateJevProtocolV59Document, calendar, harnessAccountId, 'a'.repeat(64)),
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: evaluatedAt,
      updatedAt: evaluatedAt,
    })
    const initialRecBase = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
    const initialRec = {
      ...initialRecBase,
      riskContext: {
        ...initialRecBase.riskContext,
        tradingDate: x.draft.identity.executionSessionDate,
      },
    }
    const refreshedRecBase = reconciliationResultAt(refreshedAt, 0, 0, [], [], Authority.Execution)
    const refreshedRec = {
      ...refreshedRecBase,
      riskContext: {
        ...refreshedRecBase.riskContext,
        tradingDate: x.draft.identity.executionSessionDate,
      },
      sessionStoppedSides: stoppedSides,
    }
    const input = {
      authorityGenerationHash: 'a'.repeat(64),
      cycle: testCycle,
      executionModel: candidateJevProtocolV59Document.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(initialRec),
      reconcileForPricing: () =>
        Effect.succeed({
          reconciliation: refreshedRec,
          freshUntil: evaluatedAtMs + 30_000,
        }),
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(x.snapshot),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
    return Effect.runPromise(
      TestClock.setTime(evaluatedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
            const sessionBinding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              sessionBinding,
              Authority.Execution,
              read.portfolio,
              () => Effect.succeed({ snapshot: x.snapshot, decision: entryDecision }),
            )
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          marketCalendar: (query) =>
            Effect.succeed({
              value: calendar,
              evidence: {
                requestId: 'cal',
                status: 200,
                contentHash: 'f'.repeat(64),
                observedAt: evaluatedAt,
                query,
              },
            }),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
  }

  const sameSessionStop = await runWithRefreshedStops([
    { symbol: selectedSymbol, side: selectedSide, stoppedAt: refreshedAt },
  ])
  expect(sameSessionStop).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'OperationalError',
      message: 'Selected symbol entered post-stop cooldown during Jev inference',
    },
  })

  const staleStop = await runWithRefreshedStops([{ symbol: selectedSymbol, side: selectedSide, stoppedAt: staleAt }])
  expect(
    Result.isFailure(staleStop) &&
      staleStop.failure.message === 'Selected symbol entered post-stop cooldown during Jev inference',
  ).toBe(false)

  const oppositeStop = await runWithRefreshedStops([
    { symbol: selectedSymbol, side: oppositeSide, stoppedAt: refreshedAt },
  ])
  expect(
    Result.isFailure(oppositeStop) &&
      oppositeStop.failure.message === 'Selected symbol entered post-stop cooldown during Jev inference',
  ).toBe(false)
})

test('compileObserveStrategyDecision clamps Xenon JevAwaitingFreshWindow lease-tail wakes to admissionExpiresAt while preserving normal and non-Xenon windows', async () => {
  const x = xenonEntryFixture(true, 1, 1_000, harnessAccountId)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const session = regularEquitySessions(calendar).find((entry) => entry.date === x.draft.identity.executionSessionDate)!
  const openMs = Date.parse(session.openAt)
  // Minute 1 ends at open + 2m; next signal window is open + 3m + 1s (09:33:01.000).
  const evaluatedAtMs = openMs + 2 * 60_000 + 10_000
  const evaluatedAt = new Date(evaluatedAtMs).toISOString()
  const nextWindowAt = new Date(openMs + 3 * 60_000 + 1_000).toISOString()

  const runFreshWindow = async (options: {
    readonly protocol: typeof candidateJevProtocolV60Document | typeof fixture.protocol
    readonly cycleCreatedAtMs: number
  }) => {
    const strategy = makeXenonV58Runtime(options.protocol)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
    const draft = nativeJevCycleDraft(options.protocol, calendar, harnessAccountId, 'a'.repeat(64))
    const createdAt = new Date(options.cycleCreatedAtMs).toISOString()
    const testCycle = Schema.decodeUnknownSync(
      AutonomousCycleSchema,
      strictParseOptions,
    )({
      ...draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt,
      updatedAt: createdAt,
    })
    const baseRec = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
    const rec = {
      ...baseRec,
      riskContext: { ...baseRec.riskContext, tradingDate: x.draft.identity.executionSessionDate },
    }
    const input = {
      authorityGenerationHash: 'a'.repeat(64),
      cycle: testCycle,
      executionModel: options.protocol.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(rec),
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die('unused'),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const prep = Result.getOrThrow(prepareObserveDecisionReads(input))
    const outcome = await Effect.runPromise(
      TestClock.setTime(evaluatedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(input, prep, Authority.Execution)
            const binding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              binding,
              Authority.Execution,
              read.portfolio,
              () =>
                Effect.fail(
                  new JevAwaitingFreshWindow({
                    message: 'Jev already committed an observation for this completed signal window',
                    availableAt: nextWindowAt,
                  }),
                ),
            )
          }),
        ),
        Effect.result,
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          marketCalendar: (query) =>
            Effect.succeed({
              value: calendar,
              evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: evaluatedAt, query },
            }),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    return { outcome, admissionExpiresAt: new Date(unusedEntryExpiresAt(testCycle)).toISOString() }
  }

  // Lease created at open + 2m + 5s -> expires at open + 3m + 5s.
  // nextWindowAt (09:33:01) + inferenceValidityMs (10s) = 09:33:11 > 09:33:05 -> clamp to 09:33:05.
  const leaseTail = await runFreshWindow({
    protocol: candidateJevProtocolV60Document,
    cycleCreatedAtMs: openMs + 2 * 60_000 + 5_000,
  })
  expect(leaseTail.outcome).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        availableAt: leaseTail.admissionExpiresAt,
      },
    },
  })

  // Normal lease created at open + 2m + 15s -> expires at open + 3m + 15s.
  // nextWindowAt (09:33:01) + inferenceValidityMs (10s) = 09:33:11 <= 09:33:15 -> untouched at 09:33:01.
  const normal = await runFreshWindow({
    protocol: candidateJevProtocolV60Document,
    cycleCreatedAtMs: openMs + 2 * 60_000 + 15_000,
  })
  expect(normal.outcome).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        availableAt: nextWindowAt,
      },
    },
  })

  // Non-Xenon protocol keeps cause.availableAt untouched even in lease tail.
  const nonXenon = await runFreshWindow({
    protocol: fixture.protocol,
    cycleCreatedAtMs: openMs + 2 * 60_000 + 5_000,
  })
  expect(nonXenon.outcome).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        availableAt: nextWindowAt,
      },
    },
  })
})

test('observeNativeEntry clamps Xenon InferenceFailed lease-tail wakes to admissionExpiresAt while preserving normal windows', async () => {
  const x = xenonEntryFixture(true, 1)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const protocol = candidateJevProtocolV60Document
  const runtime = makeXenonV58Runtime(protocol)
  const sessionFixture = v59SessionFixture(
    x.query.candidateSymbols ?? [],
    x.portfolio.brokerState.account.accountId,
    x.observation.payload.observedAt,
    Date.parse(x.query.rangeStartAt),
    true,
    true,
  )
  const source = Result.getOrThrow(
    ownJevObservation({
      ...x.observation.payload,
      protocol,
      xenonHistory: sessionFixture.xenonHistory,
      equityShortEligibility: sessionFixture.equityShortEligibility,
    }),
  )
  const obsMs = Date.parse(source.payload.observedAt)
  const expiresAt = new Date(obsMs + protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(source, expiresAt, JevBatchPlanVersion.V8))
  expect(prepared.plan.candidates.some((candidate) => candidate.status === JevCandidatePlanStatus.Requested)).toBe(true)
  const failedSaved = await Effect.runPromise(
    TestClock.setTime(obsMs + 1_000).pipe(
      Effect.andThen(evaluateJevBatch(prepared)),
      Effect.provideService(JevClient, {
        evaluate: () =>
          Effect.fail(new JevError({ failure: JevFailure.Transport, message: 'synthetic transport failure' })),
      }),
      Effect.provideService(JevEvaluationStore, {
        read: () => Effect.succeed(null),
        abandon: () => Effect.die('unused'),
        recordAll: () => Effect.succeed(new Map()),
      }),
      Effect.provideService(JevBatchStore, {
        read: () => Effect.succeed(null),
        pending: () => Effect.succeed([]),
        begin: (batch) =>
          Effect.succeed({
            plan: batch.plan,
            result: null,
            dispatches: batch.plan.candidates
              .filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested)
              .map((candidate) =>
                Result.getOrThrow(
                  makeJevDispatch({ request: candidate.request, claimedAt: source.payload.observedAt }),
                ),
              ),
            admissionKind: 'ClaimedForLocalEvaluation' as const,
          }),
        finish: () => Effect.die('unused'),
        complete: (plan, _obs, result) => Effect.succeed(retainJevBatchPreparation({ plan, result }, prepared)),
      }),
      Effect.provide(entryInferenceFixtureLayer),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  const nowMs = obsMs + 2_000
  const nextWindowDueMs = jevSignalDueAtMs(Date.parse(x.query.rangeEndAt) + jevSignalIntervalMs, protocol)

  const runWithAdmission = (admissionExpiresAt: number) =>
    Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          observeNativeEntry({
            strategy: runtime,
            query: x.query,
            observation: {
              cycleId: source.payload.cycleId,
              authorityGenerationHash: source.payload.authorityGenerationHash,
              protocol,
              portfolio: source.payload.portfolio,
            },
            calendar,
            sessionDate: x.draft.identity.executionSessionDate,
            observedAt: source.payload.observedAt,
            admissionExpiresAt,
            loadSnapshot: () => Effect.die('Resumed failed batch must not reload snapshot'),
          }),
        ),
        Effect.result,
        Effect.provideService(JevBatchStore, {
          ...batches,
          read: () => Effect.succeed(failedSaved),
        }),
        Effect.provideService(JevInferenceWorkStore, {
          ...inferenceWork,
          resume: () =>
            Effect.succeed({ batchId: prepared.plan.batchId, loadSource: Effect.die('retained preparation used') }),
        }),
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )

  // Lease-tail: nextWindowDueMs + inferenceValidityMs > admissionExpiresAt -> clamped to admissionExpiresAt.
  const leaseTailExpiresAt = nextWindowDueMs + 4_000
  const leaseTail = await runWithAdmission(leaseTailExpiresAt)
  expect(leaseTail).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'JevAwaitingEvidence',
      readiness: DecisionReadinessReason.InferenceUnavailable,
      message: jevAvailabilityMessage(JevAvailabilityReason.InferenceFailed),
      availableAt: new Date(leaseTailExpiresAt).toISOString(),
    },
  })

  // Normal window: nextWindowDueMs + inferenceValidityMs <= admissionExpiresAt -> untouched at nextWindowDueMs.
  const normalExpiresAt = nextWindowDueMs + protocol.inferenceValidityMs + 5_000
  const normal = await runWithAdmission(normalExpiresAt)
  expect(normal).toMatchObject({
    _tag: 'Failure',
    failure: {
      _tag: 'JevAwaitingEvidence',
      readiness: DecisionReadinessReason.InferenceUnavailable,
      message: jevAvailabilityMessage(JevAvailabilityReason.InferenceFailed),
      availableAt: new Date(nextWindowDueMs).toISOString(),
    },
  })
})

test('loadNativeEntryObservation overlaps latestJevWindowEnd and readXenonWindow on grace minutes and stays fail-closed when latest > rangeEndAt', async () => {
  const x = xenonEntryFixture(true, 2)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const nowMs = Date.parse(x.snapshot.manifest.observedAt)
  const sessionContext = { calendar, sessionDate: x.draft.identity.executionSessionDate }
  let inFlight = 0
  let maxInFlight = 0

  const concurrent = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs)
      const fiber = yield* loadNativeEntryObservation(
        {
          cycleId: x.draft.identity.cycleId,
          authorityGenerationHash: x.observation.payload.authorityGenerationHash,
          protocol: candidateJevProtocolV59Document,
          portfolio: { ...x.portfolio, concurrentDisjointPositions: true as const },
          xenonHistory: x.observation.payload.xenonHistory!,
        },
        x.query.rangeEndAt,
        Effect.succeed(x.snapshot),
        undefined,
        sessionContext,
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('unexpected write'),
          latestJevWindowEnd: () =>
            Effect.suspend(() => {
              inFlight += 1
              maxInFlight = Math.max(maxInFlight, inFlight)
              return Effect.sleep(50).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    inFlight -= 1
                    return Option.none<string>()
                  }),
                ),
              )
            }),
          readXenonWindow: () =>
            Effect.suspend(() => {
              inFlight += 1
              maxInFlight = Math.max(maxInFlight, inFlight)
              return Effect.sleep(80).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    inFlight -= 1
                    return null
                  }),
                ),
              )
            }),
        }),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(80)
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
  expect(maxInFlight).toBe(2)
  expect(concurrent.snapshot).toBe(x.snapshot)

  // When latestJevWindowEnd returns a window strictly after rangeEndAt, stay fail-closed with JevAwaitingFreshWindow
  // even if readXenonWindow returns fills.
  const futureWindow = new Date(Date.parse(x.query.rangeEndAt) + 60_000).toISOString()
  const failClosed = await Effect.runPromise(
    loadNativeEntryObservation(
      {
        cycleId: x.draft.identity.cycleId,
        authorityGenerationHash: x.observation.payload.authorityGenerationHash,
        protocol: candidateJevProtocolV59Document,
        portfolio: { ...x.portfolio, concurrentDisjointPositions: true as const },
        xenonHistory: x.observation.payload.xenonHistory!,
      },
      x.query.rangeEndAt,
      Effect.die('Must fail closed before loading snapshot when latest > rangeEndAt'),
      undefined,
      sessionContext,
    ).pipe(
      Effect.result,
      Effect.provideService(CandidateObservationStore, {
        record: () => Effect.die('unexpected write'),
        latestJevWindowEnd: () => Effect.succeed(Option.some(futureWindow)),
        readXenonWindow: () =>
          Effect.succeed([
            {
              cycleId: 'other-cycle-id',
              authorityGenerationHash: x.observation.payload.authorityGenerationHash,
              symbol: 'AAPL',
              protectionIntentIds: ['c'.repeat(64)],
            },
          ]),
      }),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(failClosed).toMatchObject({ _tag: 'Failure', failure: { _tag: 'JevAwaitingFreshWindow' } })
})

test('readObserveDecisionFacts overlaps feature-flag snapshot with reconciliation, reuses it once in compileObserveStrategyDecision, and skips it on expired leases', async () => {
  const x = xenonEntryFixture(true, 1, 1_000, harnessAccountId)
  const calendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(x.snapshot.manifest.calendar)
  const session = regularEquitySessions(calendar).find((entry) => entry.date === x.draft.identity.executionSessionDate)!
  const evaluatedAtMs = Date.parse(session.openAt) + 2 * 60_000 + 2_000
  const evaluatedAt = new Date(evaluatedAtMs).toISOString()
  const strategy = makeXenonV58Runtime(candidateJevProtocolV60Document)
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(harnessAccountId, strategy, BrokerEnvironment.Sandbox))
  const activeCycle = Schema.decodeUnknownSync(
    AutonomousCycleSchema,
    strictParseOptions,
  )({
    ...nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, harnessAccountId, 'a'.repeat(64)),
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt: evaluatedAt,
    updatedAt: evaluatedAt,
  })
  const baseRec = reconciliationResultAt(evaluatedAt, 0, 0, [], [], Authority.Execution)
  const rec = {
    ...baseRec,
    riskContext: { ...baseRec.riskContext, tradingDate: x.draft.identity.executionSessionDate },
  }
  const observedFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })

  // 1. Active lease: reconcile and BaynFeatureFlagsService.snapshot run concurrently and snapshot is read only once.
  let inFlight = 0
  let maxInFlight = 0
  let flagReads = 0
  const activeInput = {
    authorityGenerationHash: 'a'.repeat(64),
    cycle: activeCycle,
    executionModel: candidateJevProtocolV60Document.executionModel,
    policy,
    strategy,
    reconcile: Effect.suspend(() => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      return Effect.sleep(60).pipe(
        Effect.andThen(
          Effect.sync(() => {
            inFlight -= 1
            return rec
          }),
        ),
      )
    }),
    intradayMarketData: {
      check: Effect.void,
      loadSnapshot: () => Effect.die('unused'),
      verifyReference: () => Effect.die('unused'),
    },
  }
  const prep = Result.getOrThrow(prepareObserveDecisionReads(activeInput))
  let capturedFlags: typeof observedFlags | undefined
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(evaluatedAtMs)
      const fiber = yield* Effect.gen(function* () {
        const read = yield* readObserveDecisionFacts(activeInput, prep, Authority.Execution)
        const binding = yield* Effect.fromResult(prepareExecutionSessionBinding(activeInput, read.facts))
        return yield* compileObserveStrategyDecision(
          activeInput,
          read.facts,
          binding,
          Authority.Execution,
          read.portfolio,
          (ctx) => {
            capturedFlags = ctx.featureFlags
            return Effect.fail(
              new JevAwaitingFreshWindow({
                message: 'stop after capturing flags',
                availableAt: new Date(evaluatedAtMs + 60_000).toISOString(),
              }),
            )
          },
        ).pipe(Effect.result)
      }).pipe(
        Effect.provideService(BrokerRead, {
          ...brokerReads,
          marketCalendar: (query) =>
            Effect.succeed({
              value: calendar,
              evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: evaluatedAt, query },
            }),
        }),
        Effect.provideService(BaynFeatureFlagsService, {
          evaluateBoolean: (flagKey) => Effect.succeed(featureFlagValueFromSnapshot(observedFlags, flagKey)),
          snapshot: Effect.suspend(() => {
            flagReads += 1
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            return Effect.sleep(40).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  inFlight -= 1
                  return observedFlags
                }),
              ),
            )
          }),
        }),
        Effect.provide(newObservationServices),
        Effect.provide(layer),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(60)
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
  expect(maxInFlight).toBe(2)
  expect(flagReads).toBe(1)
  expect(capturedFlags).toEqual({ xenonTripleRisk: true, xenonObservedRanking: true })

  // 2. Expired lease: exits fail-fast with zero reconcile and zero feature-flag reads.
  let expiredFlagReads = 0
  const expiredOutcome = await Effect.runPromise(
    TestClock.setTime(unusedEntryExpiresAt(activeCycle)).pipe(
      Effect.andThen(readObserveDecisionFacts(activeInput, prep, Authority.Execution)),
      Effect.result,
      Effect.provideService(BrokerRead, brokerReads),
      Effect.provideService(BaynFeatureFlagsService, {
        evaluateBoolean: () => Effect.die('expired lease must not evaluate flags'),
        snapshot: Effect.sync(() => {
          expiredFlagReads += 1
          return defaultBaynFeatureFlags
        }),
      }),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )
  expect(expiredFlagReads).toBe(0)
  expect(expiredOutcome).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ObserveDecisionAwaitingSignal', message: 'Entry admission expired before reconciliation' },
  })
})
