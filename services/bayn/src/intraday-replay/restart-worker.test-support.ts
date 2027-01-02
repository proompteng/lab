import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { makeReplayCheckpointStore } from './checkpoint-store.test-support'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Clock, Config, Effect, FileSystem, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { PostgresClientLive } from '../db/postgres-client'
import { ExecutionCycleClosureStoreLive } from '../db/execution-cycle-closure-postgres'
import { PersistedCapitalGrantStoreLive } from '../db/persisted-capital-grant'
import { WriterFenceLive } from '../execution/writer-fence'
import { IntentStoreLive } from '../execution/intents/postgres'
import { BlockedCycleIntentStoreLive } from '../execution/intents/blocked-cycle-postgres'
import { MutationStoreLive } from '../execution/mutations/program'
import { BrokerAccess, noCapitalAuthority } from '../execution/authority'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { AssetClass, AssetExchange, AssetStatus, MarketCalendarResponseSchema } from '../broker/alpaca/model'
import { normalizeAssetResult } from '../broker/alpaca/normalizers'
import { JournalLive } from '../ledger'
import { Sha256Schema } from '../schemas'
import { canonicalJsonV1Result } from '../hash'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import type { RuntimeConfig } from '../config/model'
import { config as baseConfig, fixtureRuntime } from '../testing/runtime-fixtures'
import { nativeSimulationFixture as simulationFixture } from '../testing/simulated-streaming-fixture'
import { makeReplayBroker, ReplayBrokerFailure } from './broker'
import { makeSimulatedExecutionClock } from './clock'
import { makeReplayExecutionRuntime } from './runtime'
import { validateReplayDatabaseTargets } from './database-targets'
import { JevClient } from '../jev/client'
import { nativeJevInference } from '../jev/native.test-support'
import { resetAndMigratePostgresSchema } from '../testing/postgres-schema.test-support'

const main = Effect.scoped(
  Effect.gen(function* () {
    const [mode, rawRunId, checkpointPath, resultPath] = process.argv.slice(2)
    if ((mode !== 'crash' && mode !== 'recover') || checkpointPath === undefined || resultPath === undefined)
      return yield* new ReplayBrokerFailure({ message: 'Invalid restart acceptance arguments' })
    const runId = yield* Schema.decodeUnknownEffect(Sha256Schema)(rawRunId)
    const postgresUrl = yield* Config.Redacted('BAYN_TEST_POSTGRES_URL')
    const tigerAddress = yield* Config.String('BAYN_TEST_TIGERBEETLE_ADDRESS')
    const accountId = `replay-${runId}`
    const config: RuntimeConfig = {
      ...baseConfig,
      operationTimeoutMs: 10000,
      execution: {
        brokerIdentity: yield* Effect.fromResult(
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
      postgres: { url: postgresUrl, tls: false, caPath: '/unused' },
      tigerBeetle: { clusterId: 20912n, ledger: 70912, replicaAddresses: [tigerAddress] },
    }
    yield* validateReplayDatabaseTargets(config)
    const base = Layer.mergeAll(WriterFenceLive, JournalLive(config)).pipe(
      Layer.provideMerge(PostgresClientLive(config)),
    )
    const stores = Layer.mergeAll(
      IntentStoreLive,
      BlockedCycleIntentStoreLive,
      MutationStoreLive,
      ExecutionCycleClosureStoreLive,
      PersistedCapitalGrantStoreLive,
    ).pipe(Layer.provideMerge(base))
    yield* Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      const fs = yield* FileSystem.FileSystem
      const checkpointStore = yield* makeReplayCheckpointStore(config)
      const fixture = simulationFixture()
      const saved =
        mode === 'recover' ? yield* checkpointStore.load(runId, fixture.source.sourceManifestHash) : undefined
      const initialMs = saved === undefined ? Date.parse(fixture.query.observedAt) : Date.parse(saved.value.observedAt)
      yield* TestClock.setTime(initialMs)
      if (mode === 'crash') {
        yield* resetAndMigratePostgresSchema
      }
      const source = { ...fixture.source, runId }
      const cursor = {
        ...fixture.cursor,
        runId,
        source,
        projection: { ...fixture.cursor.projection, epoch: `historical-${runId}` },
      }
      const providerClock = yield* TestClock.withLive(Clock.clockWith(Effect.succeed))
      const clock = yield* makeSimulatedExecutionClock(runId, source.sourceManifestHash, providerClock)
      const advanceTo = (atMs: number) =>
        clock.advanceTo(utcInstantFromEpochMillis(atMs)).pipe(
          Effect.andThen(TestClock.setTime(atMs)),
          Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Cannot advance restart test clock', cause })),
        )
      const broker = yield* makeReplayBroker({
        runId,
        sourceManifestHash: source.sourceManifestHash,
        openingCashMicros: '100000000000',
        protocol: { ...fixture.protocol, ...equityMarketProfile },
        assumptions: { latencyMs: 10, slippageBps: 0, availableLiquidityPpm: 1000000, feeMultiplierPpm: 1000000 },
        fractionalTrading: false,
        calendar: Result.getOrThrow(Schema.decodeUnknownResult(MarketCalendarResponseSchema)(fixture.input.calendar)),
        assets: equityMarketProfile.universe.map((symbol, index) =>
          Result.getOrThrow(
            normalizeAssetResult(
              {
                id: `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`,
                symbol,
                class: AssetClass.UsEquity,
                exchange: AssetExchange.Nasdaq,
                status: AssetStatus.Active,
                tradable: true,
                fractionable: true,
              },
              symbol,
              fixture.query.observedAt,
            ),
          ),
        ),
        quoteAt: (symbol) => Effect.succeed(cursor.projection.quotes.get(symbol)),
        advanceToArrival: advanceTo,
        retainSettlement: (checkpoint) =>
          Effect.gen(function* () {
            yield* checkpointStore.retain(checkpoint)
            if (mode === 'crash' && checkpoint.state.fills.length > 0) {
              yield* fs.writeFileString(
                checkpointPath + '.writing',
                yield* Effect.fromResult(canonicalJsonV1Result(checkpoint)),
                { flag: 'wx' },
              )
              yield* fs.rename(checkpointPath + '.writing', checkpointPath)
              // Kill before settlement publishes the Ref or returns a broker response to the coordinator.
              return yield* Effect.never
            }
          }).pipe(
            Effect.mapError((cause) => new ReplayBrokerFailure({ message: 'Cannot commit broker settlement', cause })),
          ),
        ...(saved === undefined ? {} : { restoreCheckpoint: saved }),
      })
      // The restored broker commits at checkpoint time; the restarted process observes it after that instant.
      if (mode === 'recover') yield* advanceTo(initialMs + 1)
      const runtime = yield* makeReplayExecutionRuntime({
        decisionLatencyStress: null,
        currentUtcInstant,
        config,
        strategy: fixtureRuntime,
        broker,
        source,
        cursor: Effect.succeed(cursor),
        clock,
        recordPass: () => Effect.void,
        pollIntervalMs: 1000,
        reconciliationIntervalMs: 1000,
        reconciliationPassTimeoutMs: 1000,
      })
      yield* advanceTo((yield* Clock.currentTimeMillis) + 1)
      for (let pass = 0; pass < 120; pass++) {
        const outcome = yield* runtime.advance
        const isAuthorityRebind =
          outcome.observation.result === 'FAILURE' &&
          outcome.observation.operation === 'read-authority-slot' &&
          outcome.observation.failure === 'context' &&
          outcome.observation.message.includes('preparing the current authority driver')
        if (outcome.observation.result === 'FAILURE' && !isAuthorityRebind)
          return yield* new ReplayBrokerFailure({ message: JSON.stringify(outcome.observation) })
        yield* advanceTo((yield* Clock.currentTimeMillis) + (outcome.nextDelayMs ?? runtime.nextDelayMs))
        if (mode === 'recover') {
          const recovered = yield* runtime.reconcile
          if (recovered.riskContext.unknownMutationCount === 0) break
        }
      }
      if (mode === 'crash')
        return yield* new ReplayBrokerFailure({ message: 'Native execution did not reach the crash point' })
      const reconciliation = yield* runtime.reconcile
      const counts = yield* sql<Record<string, unknown>>`SELECT
      (SELECT count(*)::int FROM intents WHERE account_id=${accountId}) AS intents,
      (SELECT count(*)::int FROM fills WHERE account_id=${accountId}) AS fills,
      (SELECT count(*)::int FROM accounting_transactions WHERE account_id=${accountId}) AS transactions`
      const state = yield* broker.snapshot
      const readAuthority = runtime.store.authorityGeneration.readAuthorityState
      const authority = yield* readAuthority
      yield* fs.writeFileString(
        resultPath,
        yield* Effect.fromResult(
          canonicalJsonV1Result({
            state,
            reconciliation,
            counts,
            initialGenerationHash: runtime.authorityGenerationHash,
            authority,
          }),
        ),
        { flag: 'wx' },
      )
    }).pipe(
      Effect.provideService(
        JevClient,
        entryProviderFixture({
          evaluate: (request) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => nativeJevInference(request, utcInstantFromEpochMillis(now))),
            ),
        }),
      ),
      Effect.provide(Layer.mergeAll(stores, TestClock.layer())),
    )
  }),
)
if (import.meta.main)
  NodeRuntime.runMain(main.pipe(Effect.tapCause(Effect.logError), Effect.provide(NodeServices.layer)), {
    disableErrorReporting: true,
  })
