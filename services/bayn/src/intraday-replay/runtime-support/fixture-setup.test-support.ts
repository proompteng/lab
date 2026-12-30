import { randomUUID } from 'node:crypto'
import { NodeServices } from '@effect/platform-node'
import { Clock, Effect, Layer, Redacted, Result, Schema } from 'effect'
import type { TestClock } from 'effect/testing'

import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../broker/identity'
import type { RuntimeConfig } from '../../config/model'
import { CandidateObservationStoreLive } from '../../db/candidate-observation-postgres'
import { EntryInferenceJournalLive } from '../../db/entry-inference-postgres'
import { ExecutionCycleClosureStoreLive } from '../../db/execution-cycle-closure-postgres'
import { JevBatchStoreLive } from '../../db/jev-batch-postgres'
import { JevEvaluationStoreLive } from '../../db/jev-evaluation-postgres'
import { JevPositionStoreLive } from '../../db/jev-position-postgres'
import { PersistedCapitalGrantStoreLive } from '../../db/persisted-capital-grant'
import { PostgresClientLive } from '../../db/postgres-client'
import { BrokerAccess, noCapitalAuthority } from '../../execution/authority'
import { BlockedCycleIntentStoreLive } from '../../execution/intents/blocked-cycle-postgres'
import { IntentStoreLive } from '../../execution/intents/postgres'
import { MutationStoreLive } from '../../execution/mutations/program'
import { WriterFenceLive } from '../../execution/writer-fence'
import { canonicalHashV1Result } from '../../hash'
import { JevClient, JevError } from '../../jev/client'
import { isCompositeState } from '../../jev/composite-scoring'
import { JevFailure, prepareJevRequest } from '../../jev/contract'
import { chartProviderFixture, entryProviderFixture } from '../../jev/entry-inference.test-support'
import { entryAblationStrategyIdentity, makeEntryAblationPolicy } from '../../jev/entry-ablation-policy'
import { currentEquityMarketProfile as equityMarketProfile } from '../../jev/markets'
import { nativeJevInference } from '../../jev/native.test-support'
import { Journal, JournalLive } from '../../ledger'
import { IntradaySnapshotPurpose } from '../../market-data/intraday/model'
import { arrivalPosition, compareArrivalPositions } from '../../market-data/streaming/historical'
import { makeJevStrategyRuntime } from '../../strategy'
import { intradayAlphaStrategyIdentity, makePureEtfPolicy } from '../../strategy/intraday-alpha/policy'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { makeRepeatedMomentumPolicy, repeatedMomentumStrategyIdentity } from '../../strategy/repeated-momentum/policy'
import { baynTestPostgresUrl, baynTestTigerBeetleAddress } from '../../test-environment.test-support'
import { historicalRawArrivals } from '../../testing/historical-streaming-fixture'
import { config as baseConfig, fixtureProtocol, fixtureRuntime } from '../../testing/runtime-fixtures'
import { nativeSimulationFixture as simulationFixture } from '../../testing/simulated-streaming-fixture'
import { streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../../time'
import type { ReplayInferenceCall } from '../inference-timing'
import { makeEntryAblationRuntime, makeIntradayAlphaRuntime, makeRepeatedMomentumRuntime } from '../strategy'
import type { RuntimeScenarioFlags } from './scenarios.test-support'

export interface RuntimeScenarioSharedState {
  managementCalls: number
  readonly measuredCalls: ReplayInferenceCall[]
  measuredProviderClock: TestClock.TestClock | undefined
  expiredStartedSubmit: boolean
  expiredApprovedIntent: boolean
  protectedCloseRollbackVerified: boolean
}

export const buildRuntimeScenarioFixture = (flags: RuntimeScenarioFlags, postgresUrl: string) => {
  const {
    mode,
    scenario,
    ablation,
    momentum,
    untouchedExpiry,
    admissionRace,
    latencyStress,
    slippedExit,
    partialEntryReentry,
    noTrade,
    measured,
    sessionCloseLifecycle,
    restingDayLifecycle,
    pureEtfBootstrap,
  } = flags

  if (baynTestPostgresUrl === undefined || baynTestTigerBeetleAddress === undefined)
    throw new Error('Missing replay test databases')
  const url = new URL(postgresUrl)
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    !/^127\.0\.0\.1:\d+$/.test(baynTestTigerBeetleAddress)
  )
    throw new Error('Replay acceptance requires isolated local test databases')

  const protocol = fixtureProtocol
  // Every quote-eligible symbol reaches Jev; the fixture model ranks AAPL above AMZN.
  const eligibleEntrySymbols = [...equityMarketProfile.candidateSymbols]
  const finalizationAtMs = Date.parse('2026-09-04T19:54:15Z')
  const shared: RuntimeScenarioSharedState = {
    managementCalls: 0,
    measuredCalls: [],
    measuredProviderClock: undefined,
    expiredStartedSubmit: false,
    expiredApprovedIntent: false,
    protectedCloseRollbackVerified: false,
  }

  const fixture = {
    ...simulationFixture(undefined, undefined, noTrade || admissionRace ? {} : undefined, true),
    protocol,
  }
  const initialAtMs = Date.parse(fixture.query.observedAt)
  const reentryAtMs = initialAtMs + 240_100
  // Improving arrival quotes fill under the fixed buy ceiling before the later protected-exit jump.
  const measuredPremium = (tick: number) =>
    0.02 + (tick >= (partialEntryReentry ? 100 : 50) ? 0.052 + tick * 0.00002 : -tick * 0.00002)

  const lifecycleObservations = admissionRace
    ? [{ at: initialAtMs + 60_000, fullWindow: true, offset: 300_000n, bidSize: 100, premium: 0.02 }]
    : scenario === 'partial-exit-reentry'
      ? [
          { at: initialAtMs + 1, fullWindow: false, offset: 1000n, bidSize: 10, premium: 0.02 },
          ...Array.from({ length: 25 }, (_, index) => ({
            at: initialAtMs + (index + 1) * 1000,
            fullWindow: (index + 1) % 5 === 0,
            offset: BigInt((index + 2) * 1000),
            bidSize: 10,
            premium: index >= 9 ? 0.072 : 0.02,
          })),
          { at: reentryAtMs, fullWindow: true, offset: 30_000n, bidSize: 100, premium: 0.02 },
          { at: reentryAtMs + 13_000, fullWindow: true, offset: 60_000n, bidSize: 100, premium: 0.072 },
        ]
      : measured
        ? [
            { at: initialAtMs + 1, fullWindow: true, offset: 1000n, bidSize: 100, premium: 0.02 },
            ...Array.from({ length: 200 }, (_, index) => ({
              at: initialAtMs + (index + 1) * 200,
              fullWindow: (index + 1) % 25 === 0,
              offset: BigInt((index + 2) * 1000),
              bidSize: 100,
              premium: measuredPremium(index + 1),
            })),
            ...(scenario === 'measured-zero-fill-reentry' ||
            scenario === 'measured-submit-expired-reentry' ||
            partialEntryReentry
              ? [
                  { at: reentryAtMs, fullWindow: true, offset: 300_000n, bidSize: 100, premium: 0.02 },
                  ...(slippedExit
                    ? [{ at: reentryAtMs + 1000, fullWindow: false, offset: 310_000n, bidSize: 100, premium: 0.0198 }]
                    : []),
                  { at: reentryAtMs + 13_000, fullWindow: true, offset: 330_000n, bidSize: 100, premium: 0.072 },
                ]
              : []),
          ]
        : scenario === 'no-trade'
          ? [{ at: initialAtMs + 1, fullWindow: true, offset: 300_000n, bidSize: 100, premium: 0 }]
          : scenario === 'no-trade-finalization'
            ? [{ at: finalizationAtMs, fullWindow: true, offset: 300_000n, bidSize: 100, premium: 0.02 }]
            : restingDayLifecycle
              ? Array.from({ length: 26 }, (_, index) => ({
                  at: initialAtMs + (index === 0 ? 1 : index * 1000),
                  fullWindow: index % 5 === 0,
                  offset: BigInt((index + 1) * 1000),
                  bidSize: 100,
                  premium: scenario === 'early-exit' && index >= 10 ? 0.072 : 0.02,
                }))
              : []

  const lifecycleArrivals = lifecycleObservations
    .flatMap(({ at, fullWindow, offset, bidSize, premium }) => {
      const windowEnd = Math.floor(at / 60_000) * 60_000
      const query = {
        ...fixture.query,
        symbols: [...equityMarketProfile.candidateSymbols, 'SPY'].sort(),
        candidateSymbols: equityMarketProfile.candidateSymbols,
        rangeStartAt: utcInstantFromEpochMillis(windowEnd - (fullWindow ? 30 : 1) * 60_000),
        rangeEndAt: utcInstantFromEpochMillis(windowEnd),
        observedAt: utcInstantFromEpochMillis(at),
        ...(fullWindow ? {} : { purpose: IntradaySnapshotPurpose.EntryPricing }),
      }
      const original = makeIntradayMomentumTestSnapshot(
        protocol,
        { ...query, archiveWatermarks: [] },
        noTrade ? {} : { AAPL: premium, AMZN: 0.01 },
        100,
        { AAPL: bidSize },
      )
      const shiftOffset = <A extends { readonly sourceOffset: string }>(row: A): A => ({
        ...row,
        sourceOffset: String(BigInt(row.sourceOffset) + offset),
      })
      const raw = {
        ...original,
        bars: original.bars.map((bar) =>
          shiftOffset(
            bar.eventAt === original.bars[0]?.eventAt && bar.symbol !== 'SPY'
              ? {
                  ...bar,
                  high: Math.max(bar.high, bar.open * (bar.symbol === 'AAPL' ? 1.067 : 1.045)),
                  low: Math.min(bar.low, bar.open * 0.99),
                }
              : bar,
          ),
        ),
        quotes: original.quotes.map((row) => ({
          ...shiftOffset(row),
          askSize:
            latencyStress ||
            !restingDayLifecycle ||
            at <= initialAtMs + (measured ? 2000 : 200) ||
            at === reentryAtMs ||
            (slippedExit && at === reentryAtMs + 1000)
              ? 100
              : 0,
        })),
        trades: original.trades.map(shiftOffset),
      }
      const arrivals = historicalRawArrivals(raw, at)
      if (fullWindow) {
        const { cut } = streamingFixtureFromRaw(raw, query)
        arrivals.push(
          ...[...cut.projection.features.values()].flat().map((feature) => ({
            availableAtMs: at,
            record: {
              topic: feature.topic,
              partition: feature.partition,
              offset: String(BigInt(feature.offset) + offset),
              value: JSON.stringify(feature.value),
            },
          })),
        )
      }
      return arrivals
    })
    .toSorted((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))

  const candidateRuntime = makeJevStrategyRuntime(protocol, {
    ...fixtureRuntime.provenance,
    strategy: {
      ...fixtureRuntime.provenance.strategy,
      parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
    },
  })
  const ablationParameters = makeEntryAblationPolicy(protocol)
  const ablationIdentity = Result.getOrThrow(entryAblationStrategyIdentity(ablationParameters))
  const momentumParameters = makeRepeatedMomentumPolicy(protocol)
  const momentumIdentity = Result.getOrThrow(repeatedMomentumStrategyIdentity(momentumParameters))
  const strategyRuntime = (() => {
    if (pureEtfBootstrap) {
      const parameters = makePureEtfPolicy(protocol)
      const { strategy } = Result.getOrThrow(intradayAlphaStrategyIdentity(parameters))
      return makeIntradayAlphaRuntime(parameters, { ...fixtureRuntime.provenance, strategy })
    }
    if (momentum)
      return makeRepeatedMomentumRuntime(momentumParameters, {
        ...fixtureRuntime.provenance,
        strategy: momentumIdentity.strategy,
      })
    if (ablation)
      return makeEntryAblationRuntime(ablationParameters, {
        ...fixtureRuntime.provenance,
        strategy: ablationIdentity.strategy,
      })
    return candidateRuntime
  })()

  const closeAtMs = sessionCloseLifecycle
    ? Date.parse('2026-09-04T20:00:00Z') - protocol.flattenBeforeCloseMinutes * 60_000 + 2_000
    : Date.parse('2026-09-04T19:59:02Z')
  const closeQuery = {
    ...fixture.query,
    ...(ablation || momentum ? { symbols: [...equityMarketProfile.universe] } : {}),
    purpose: IntradaySnapshotPurpose.Liquidation,
    rangeStartAt: utcInstantFromEpochMillis(closeAtMs - 62_000),
    rangeEndAt: utcInstantFromEpochMillis(closeAtMs - 2_000),
    observedAt: utcInstantFromEpochMillis(closeAtMs),
  }
  const closeArrivals = historicalRawArrivals(
    makeIntradayMomentumTestSnapshot(
      fixture.protocol,
      { ...closeQuery, archiveWatermarks: [] },
      { AAPL: 0.02, AMZN: 0.01 },
    ),
    closeAtMs,
  )
    .map((arrival) => ({
      ...arrival,
      record: { ...arrival.record, offset: String(BigInt(arrival.record.offset) + 1_000_000n) },
    }))
    .toSorted((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))

  const runId = Result.getOrThrow(canonicalHashV1Result({ attempt: randomUUID() }))
  const source = {
    ...fixture.source,
    runId,
    sourceManifestHash: Result.getOrThrow(
      canonicalHashV1Result({
        ...fixture.input,
        arrivals: {
          ...fixture.input.arrivals,
          events: [...fixture.input.arrivals.events, ...lifecycleArrivals, ...closeArrivals],
        },
      }),
    ),
  }
  const accountId = `replay-${runId}`
  const config: RuntimeConfig = {
    ...baseConfig,
    build: {
      ...baseConfig.build,
      strategyParameterHash: strategyRuntime.provenance.strategy.parameterHash,
      strategyBehaviorHash: strategyRuntime.provenance.strategy.behaviorHash,
    },
    operationTimeoutMs:
      latencyStress || scenario === 'measured-entry-expired' || scenario === 'measured-submit-expired-reentry'
        ? 20_000
        : 10_000,
    execution: {
      brokerIdentity: Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      ),
      brokerAccess: BrokerAccess.ReadOnly,
      capitalAuthority: noCapitalAuthority,
    },
    postgres: { url: Redacted.make(postgresUrl), tls: false, caPath: '/unused' },
    tigerBeetle: {
      clusterId: 20912n,
      ledger: 70912,
      replicaAddresses: [baynTestTigerBeetleAddress],
    },
  }
  const expiryJournal = Layer.succeed(Journal, {
    post: () => Effect.die('untouched intent recovery must never write accounting'),
    verifyAccount: () => Effect.succeed(true),
    journalAndReconcile: () => Effect.die('untouched intent recovery must never write accounting'),
    check: Effect.void,
    checkRun: () => Effect.void,
  })
  const base = Layer.mergeAll(WriterFenceLive, untouchedExpiry ? expiryJournal : JournalLive(config)).pipe(
    Layer.provideMerge(PostgresClientLive(config)),
    Layer.provide(NodeServices.layer),
  )
  const stores = Layer.mergeAll(
    EntryInferenceJournalLive,
    CandidateObservationStoreLive,
    JevBatchStoreLive,
    JevPositionStoreLive,
    IntentStoreLive,
    BlockedCycleIntentStoreLive,
    MutationStoreLive,
    ExecutionCycleClosureStoreLive,
    PersistedCapitalGrantStoreLive,
  ).pipe(Layer.provideMerge(JevEvaluationStoreLive), Layer.provideMerge(base))

  const chartProvider: JevClient['Service'] =
    momentum || mode === 'missing-candidate'
      ? { evaluate: () => Effect.die('This scenario must not dispatch chart provider requests') }
      : chartProviderFixture

  const jevClient = entryProviderFixture(
    {
      evaluate: (raw) =>
        Effect.gen(function* () {
          if (ablation || momentum || mode === 'missing-candidate')
            return yield* Effect.die('This control must not dispatch a Jev provider request')
          const started = yield* Clock.currentTimeMillis
          const { request, requestHash } = Result.getOrThrow(prepareJevRequest(raw))
          const { symbol } = yield* Schema.decodeUnknownEffect(Schema.Struct({ symbol: Schema.String }))(
            request.state,
          ).pipe(Effect.orDie)
          const compositeEntry = isCompositeState(request.state)
          if (
            Object.values(request.questions).some((question) =>
              compositeEntry ? question.type === 'box' : question.type !== 'noul',
            )
          ) {
            shared.managementCalls += 1
            throw new Error('Native inference accepts only atomic entry judgments; exits are code-owned')
          }
          if (measured) {
            if (shared.measuredProviderClock === undefined) throw new Error('Missing independent provider test clock')
            yield* shared.measuredProviderClock.adjust(100)
          }
          const now = yield* Clock.currentTimeMillis
          if (scenario === 'failed-model-response') {
            const rejected = {
              ...nativeJevInference(raw, utcInstantFromEpochMillis(now), true).response,
              answers: {},
            }
            return yield* new JevError({
              failure: JevFailure.Response,
              message: 'Response has billed usage but no valid decision answers',
              requestHash,
              responseHash: Result.getOrThrow(canonicalHashV1Result(rejected)),
              rejectedResponse: Redacted.make(rejected),
            })
          }
          return {
            ...nativeJevInference(
              raw,
              utcInstantFromEpochMillis(now),
              noTrade || !['AAPL', 'AMZN'].includes(symbol) ? false : true,
              symbol === 'AMZN' ? 0.8 : 0.9,
            ),
            startedAt: utcInstantFromEpochMillis(started),
          }
        }),
    },
    chartProvider,
  )

  return {
    protocol,
    eligibleEntrySymbols,
    finalizationAtMs,
    fixture,
    initialAtMs,
    reentryAtMs,
    measuredPremium,
    lifecycleArrivals,
    closeAtMs,
    closeArrivals,
    strategyRuntime,
    runId,
    source,
    accountId,
    config,
    stores,
    jevClient,
    shared,
  }
}

export type RuntimeScenarioFixture = ReturnType<typeof buildRuntimeScenarioFixture>
