import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, type BrokerReadShape } from '../broker/alpaca/model'
import type { BrokerMutationShape } from '../broker/alpaca-mutations/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { CycleStore } from '../cycle/store/model'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority } from '../execution/authority'
import { makeBrokerStateCache } from '../execution/broker-state-cache'
import { Authority, KillState } from '../execution/contracts'
import type { ProtectionReleaseReference } from '../execution/events'
import { IntentStore } from '../execution/intents/domain'
import { MutationStore } from '../execution/mutations/model'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { makeExecutionProgram } from '../execution/runtime-program'
import { WriterFence } from '../execution/writer-fence'
import { JevClient } from '../jev/client'
import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { currentEquityMarketProfile } from '../jev/markets'
import { nativeJevInference } from '../jev/native.test-support'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { buildMutationShadowCycleDecision } from '../observe-composition/decision-builder'
import { executeProtectionReleaseClose } from '../observe-composition/execution-cycle/containment'
import {
  unusedExecutionStores,
  withExecutionStores,
} from '../observe-composition/observe-composition-harness.test-support'
import type { ReconciliationPassResult } from '../reconciler'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { currentUtcInstant } from '../time'
import { ExecutionCycleClosureStore } from './execution-cycle-closure'
import {
  acquireEntryCycle,
  atObservation,
  fixture,
  nativeInput,
  observed,
  replayAccountId,
  retainedRuntime,
} from './jev-native-postgres.test-support'
import { readCurrentProtectionClose, readProtectionSubmit } from './protection-release'
import { readFinalExecutionRiskContext, restrictAuthority } from './reconciliation'

const at = fixture.observation.payload.observedAt
const source = fixture.portfolio.brokerState
const unused = Effect.die(new Error('Unexpected broker read'))
const entryBroker: BrokerReadShape = {
  ...longEntryBrokerReads(source.account, at),
  positions: unused,
  orders: () => unused,
  orderById: () => unused,
  orderByClientId: () => unused,
  feeActivities: () => unused,
  fillActivities: () => unused,
  marketCalendar: () =>
    Effect.succeed({
      value: fixture.snapshot.manifest.calendar,
      evidence: { requestId: 'calendar-test', status: 200, contentHash: 'f'.repeat(64), observedAt: at },
    }),
}
const entryReconciliation: ReconciliationPassResult = {
  brokerState: source,
  report: {
    reconciliation: source.reconciliation,
    metrics: {
      brokerPollAgeMs: 0,
      oldestUnknownMutationAgeMs: 0,
      cashDifferenceMicros: '0',
      positionDifferenceMicros: '0',
      equityDifferenceMicros: '0',
      accountingExact: true,
      discrepancyCount: 0,
    },
  },
  riskContext: {
    tradingDate: fixture.snapshot.manifest.sessionDate,
    authority: {
      schemaVersion: 'bayn.paper-authority.v1',
      generationHash: nativeInput.authorityGenerationHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 1,
      updatedAt: at,
    },
    authorityObservedAt: at,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: source.account.equityMicros,
    peakEquityMicros: source.account.equityMicros,
  },
}

export const closeMarketData: IntradayMarketDataService = {
  check: Effect.void,
  verifyReference: fixtureStreamingReference,
  loadSnapshot: (query) =>
    Effect.succeed(
      streamingFixtureFromRaw(
        makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: -0.02 }),
        query,
      ).snapshot,
    ),
}

export const withReleaseProviders = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  let calls = 0
  return effect.pipe(
    Effect.provideService(BrokerRead, entryBroker),
    Effect.provideService(
      JevClient,
      entryProviderFixture({
        evaluate: (request) =>
          Effect.gen(function* () {
            calls += 1
            if (calls === currentEquityMarketProfile.candidateSymbols.length) yield* TestClock.setTime(observed + 7000)
            return nativeJevInference(
              request,
              new Date(yield* Clock.currentTimeMillis).toISOString(),
              calls <= currentEquityMarketProfile.candidateSymbols.length,
            )
          }),
      }),
    ),
    atObservation,
  )
}

export const buildReleaseEntry = Effect.gen(function* () {
  yield* acquireEntryCycle(at)
  const active = yield* (yield* CycleStore).activate(nativeInput.cycleId, at)
  const closePolicy = yield* Effect.fromResult(makeExecutionRiskPolicy(replayAccountId, fixture.protocol.universe))
  const entryDocument = yield* buildMutationShadowCycleDecision({
    authorityGenerationHash: nativeInput.authorityGenerationHash,
    cycle: active.cycle,
    executionModel: fixture.protocol.executionModel,
    policy: closePolicy,
    strategy: retainedRuntime,
    reconcile: Effect.succeed(entryReconciliation),
    intradayMarketData: {
      check: Effect.void,
      verifyReference: fixtureStreamingReference,
      loadSnapshot: (query) =>
        Effect.sync(() =>
          query.purpose === undefined
            ? fixture.snapshot
            : streamingFixtureFromRaw(
                makeIntradayMomentumTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.02 }),
                query,
              ).snapshot,
        ),
    },
  })
  return { entryDocument, closePolicy }
})

export const releaseDispatcher = (
  submit: BrokerMutationShape['submit'],
  duringAssetRead: Effect.Effect<void> = Effect.void,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const writerFence = yield* WriterFence
    const closureStore = yield* ExecutionCycleClosureStore
    const observedAt = yield* currentUtcInstant
    const riskPolicy = yield* Effect.fromResult(makeExecutionRiskPolicy(replayAccountId, fixture.protocol.universe))
    const authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity: Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId: replayAccountId,
          }),
        ),
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(nativeInput.authorityGenerationHash),
        strategy: retainedRuntime.provenance.strategy,
        observedAt,
      }),
    )
    const { assetBySymbol } = longEntryBrokerReads(source.account, observedAt)
    const program = Result.getOrThrow(
      makeExecutionProgram(authority, {
        brokerStateCache: makeBrokerStateCache(replayAccountId, nativeInput.authorityGenerationHash),
        brokerRead: {
          ...entryBroker,
          assetBySymbol: (...args) => duringAssetRead.pipe(Effect.andThen(assetBySymbol(...args))),
        },
        brokerMutation: { submit, cancel: () => unused },
        intentStore: yield* IntentStore,
        mutationStore: yield* MutationStore,
        writerFence,
        riskPolicy,
        verifyBrokerStateVersion: () => Effect.die('A protected close must use its scoped proof'),
        readFinalExecutionRiskContext: (now) => readFinalExecutionRiskContext(sql, replayAccountId, now),
        persistedCapitalGrants: { read: () => unused, lockForSubmit: () => unused },
        currentUtcInstant,
        isCloseOnlyIntent: (intentId) => closureStore.containsIntent(intentId),
        readProtectionSubmit: (intentId, proofId) =>
          readProtectionSubmit(intentId, proofId, 'transmission').pipe(
            Effect.provideService(PgClient.PgClient, sql),
            Effect.provideService(WriterFence, writerFence),
          ),
      }),
    )
    const cycle = Option.getOrThrow(yield* (yield* CycleStore).read(nativeInput.cycleId))
    return (ref: ProtectionReleaseReference) =>
      executeProtectionReleaseClose(
        {
          accountId: replayAccountId,
          brokerEnvironment: BrokerEnvironment.Sandbox,
          authorityGenerationHash: nativeInput.authorityGenerationHash,
          reconciliationIntervalMs: 1000,
          reconciliationPassTimeoutMs: 1000,
          strategy: retainedRuntime,
          intradayMarketData: closeMarketData,
          executionCycleClosureStore: closureStore,
          readProtectionClose: (reference, maxAge) =>
            readCurrentProtectionClose(reference, replayAccountId, maxAge).pipe(
              Effect.provideService(PgClient.PgClient, sql),
              Effect.provideService(WriterFence, writerFence),
            ),
        },
        cycle,
        riskPolicy,
        { _tag: 'Mutation', executionProgram: program },
        ref,
      ).pipe(
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: (reason, updatedAt) => restrictAuthority(sql, reason, updatedAt).pipe(Effect.orDie),
        }),
      )
  })
