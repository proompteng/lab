import { DecisionConstructionLive } from '../decision-construction'
import { currentEquityMarketProfile as equityMarketProfile, cryptoMarketProfile } from '../jev/markets'

import type { MarketSources } from '../market-data/streaming/raw-events'
import { ValkeyCacheLive } from '../valkey-cache'
import { BrokerObservationsLive } from '../db/broker-observations'
import { brokerSnapshotCacheConfig } from '../broker/alpaca/snapshot-cache'
import { CandidateObservationStoreLive } from '../db/candidate-observation-postgres'
import { NativeAlphaBaselinePreparationLive } from '../db/alpha-baseline-preparation-postgres'
import { JevBatchStoreLive } from '../db/jev-batch-postgres'
import { JevExitAdviceStoreLive } from '../db/jev-exit-advice-postgres'
import { JevInferenceDispatchListenerLive, JevInferenceWorkStoreLive } from '../db/jev-inference-work-postgres'
import { JevPositionStoreLive } from '../db/jev-position-postgres'
import { JevEvaluationStoreLive } from '../db/jev-evaluation-postgres'
import { EntryInferenceJournalLive } from '../db/entry-inference-postgres'
import { JevClient, JevClientLive, JevError } from '../jev/client'
import { JevFailure } from '../jev/contract'
import { JevHttpClientLive } from '../jev/http'
import { defaultJevProtocolDocument } from '../jev/protocol'

import { ClickhouseClient } from '@effect/sql-clickhouse'
import { NodeHttpClient, NodeServices } from '@effect/platform-node'
import { Clock, Effect, Layer, Redacted, type Context } from 'effect'
import { ClickhouseTrailingBaselineLive } from '../market-data/intraday/trailing-baseline'
import { ClickhouseXenonHistoryLive } from '../market-data/intraday/xenon-history'

import type { ApplicationIdentity, ApplicationPlan } from '../app'
import { AlpacaBrokerResourcesLive } from '../broker/alpaca/composition'
import type { LoadedRuntimeConfig } from '../config/model'
import { WriterFencedCycleStoreLive } from '../cycle/store/postgres'
import { ExecutionControllerStatusStoreLive } from '../db/execution-controller-status-postgres'
import { ExecutionCycleClosureStoreLive as ExecutionCycleClosureStorePostgresLive } from '../db/execution-cycle-closure-postgres'
import { PostgresClientLive } from '../db/postgres-client'
import { PostgresMigrationsLive } from '../db/postgres-migrations'
import { ExecutionStoreLive } from '../db/execution-store'
import { PersistedCapitalGrantStoreLive } from '../db/persisted-capital-grant'
import { BlockedCycleIntentStoreLive } from '../execution/intents/blocked-cycle-postgres'
import { IntentStoreLive } from '../execution/intents/postgres'
import { NativeMutationStoreLive } from '../execution/mutations/program'
import { WriterFenceLive } from '../execution/writer-fence'
import { JournalLive } from '../ledger'
import { IntradayMarketData } from '../market-data/intraday/model'
import { KafkaMarketProjection } from '../market-data/streaming/kafka'
import {
  hasRemainingNativeArrivalCaptureWindows,
  resolveNativeArrivalCaptureWindows,
} from '../market-data/streaming/native-arrival-schedule'
import { makeThreadedKafkaProjection, projectionWorkerOptions } from '../market-data/streaming/worker'
import type { DatabaseError } from '../db/database-error'
import { StreamingIntradayMarketDataLive } from '../market-data/streaming/service'
import { BaynFeatureFlagsLive, type BaynFeatureFlagsService } from '../feature-flags/service'
import { operationalError, type OperationalError } from '../errors'

type PostgresResourceConfig = Pick<LoadedRuntimeConfig, 'operationTimeoutMs' | 'postgres'>

export const ExecutionControllerStatusResourceLive = (config: PostgresResourceConfig) => {
  const postgres = PostgresLive(config)
  return Layer.merge(postgres, ExecutionControllerStatusStoreLive.pipe(Layer.provide(postgres))).pipe(
    Layer.provideMerge(ApplicationPlatformLive),
  )
}

const BrokerObservationResourceLive = (config: Extract<LoadedRuntimeConfig, { readonly alpaca: object }>) =>
  Layer.unwrap(
    Effect.map(brokerSnapshotCacheConfig, (cache) =>
      BrokerObservationsLive(config.alpaca.expectedAccountId, config.build.sourceRevision, cache.maxAgeMs),
    ),
  )

const BrokerSessionResourceLive = (config: Extract<LoadedRuntimeConfig, { readonly alpaca: object }>) =>
  AlpacaBrokerResourcesLive(config.alpaca).pipe(Layer.provide(BrokerObservationResourceLive(config)))

const ApplicationPlatformLive = Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp)

export const workerStreamingUniverse = (plan: ApplicationIdentity): MarketSources => [
  {
    universeId: equityMarketProfile.universeId,
    universeSymbolHash: equityMarketProfile.universeSymbolHash,
    symbols: equityMarketProfile.universe,
    topics: {
      ...equityMarketProfile.sourceTopics,
      features: equityMarketProfile.streamingInput.featureTopic,
      ...(plan.config.kafka?.technicalFeaturesTopic === undefined
        ? {}
        : { technicalFeatures: plan.config.kafka.technicalFeaturesTopic }),
      ...(plan.config.kafka?.webullBarsTopic === undefined ? {} : { webullBars: plan.config.kafka.webullBarsTopic }),
      ...(plan.config.kafka?.taSignalsTopic === undefined ? {} : { taSignals: plan.config.kafka.taSignalsTopic }),
    },
  },
  {
    universeId: cryptoMarketProfile.universeId,
    universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
    symbols: cryptoMarketProfile.universe,
    topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
  },
]

export const selectWorkerNativeArrivalCapture = (
  config: Pick<
    LoadedRuntimeConfig,
    | 'nativeArrivalCapture'
    | 'nativeArrivalCaptureUntil'
    | 'nativeArrivalCaptureWindows'
    | 'operationTimeoutMs'
    | 'postgres'
    | 'build'
  >,
  nowMs: number,
) => {
  if (config.nativeArrivalCapture !== true) return undefined
  const until = config.nativeArrivalCaptureUntil
  const windows = config.nativeArrivalCaptureWindows
  const resolved = resolveNativeArrivalCaptureWindows({ until, windows })
  if (resolved._tag === 'Failure') {
    throw new Error(resolved.failure)
  }
  if (!hasRemainingNativeArrivalCaptureWindows(resolved.success, nowMs)) return undefined
  return {
    database: config,
    build: config.build,
    ...(until === undefined ? {} : { until }),
    ...(windows === undefined ? {} : { windows }),
  }
}

export const WorkerMarketProjectionLive = (
  plan: ApplicationIdentity,
): Layer.Layer<KafkaMarketProjection, DatabaseError | OperationalError> => {
  const kafka = plan.config.kafka
  if (kafka === undefined)
    return Layer.effect(
      KafkaMarketProjection,
      Effect.fail(
        operationalError({
          component: 'config',
          operation: 'market-data',
          message: 'Trading requires configured Kafka market data',
        }),
      ),
    )
  return Layer.unwrap(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis
      const capture = selectWorkerNativeArrivalCapture(plan.config, nowMs)
      if (plan.config.nativeArrivalCapture === true && capture === undefined) {
        yield* Effect.logInfo(
          'Native arrival capture deadline already reached at startup; starting projection without capture',
          {
            captureUntil:
              plan.config.nativeArrivalCaptureUntil ?? plan.config.nativeArrivalCaptureWindows?.at(-1)?.until,
            observedAtMs: nowMs,
          },
        )
      }
      const projection = Layer.effect(
        KafkaMarketProjection,
        makeThreadedKafkaProjection(
          projectionWorkerOptions(kafka, workerStreamingUniverse(plan), plan.config.build.sourceRevision, capture),
        ).pipe(
          Effect.mapError((cause) =>
            operationalError({
              component: 'market-data',
              operation: 'load',
              message: 'Kafka projection thread could not start',
              cause,
            }),
          ),
        ),
      )
      return capture === undefined
        ? projection
        : projection.pipe(
            Layer.provide(PostgresMigrationsLive(plan.config).pipe(Layer.provide(ApplicationPlatformLive))),
          )
    }),
  )
}

const WorkerMarketDataLive = (
  plan: ApplicationIdentity,
  postgres: ReturnType<typeof PostgresLive>,
  prewarmedProjection?: Layer.Layer<KafkaMarketProjection>,
) => {
  if (plan.config.kafka === undefined)
    return Layer.effect(
      IntradayMarketData,
      Effect.fail(
        operationalError({
          component: 'config',
          operation: 'market-data',
          message: 'Trading requires configured Kafka market data',
        }),
      ),
    )
  const kafka = prewarmedProjection ?? WorkerMarketProjectionLive(plan)
  return StreamingIntradayMarketDataLive.pipe(Layer.provide(kafka), Layer.provide(postgres))
}

const PostgresLive = (config: PostgresResourceConfig) => {
  const client = PostgresClientLive(config)
  const migrations = PostgresMigrationsLive(config)
  return Layer.merge(client, migrations)
}

export const AutonomousWorkerApplicationResourcesLive = (
  plan: ApplicationPlan,
  prewarmedProjection?: Layer.Layer<KafkaMarketProjection>,
  featureFlags?: Layer.Layer<BaynFeatureFlagsService>,
) =>
  Layer.merge(
    WorkerMarketDataLive(plan, PostgresLive(plan.config), prewarmedProjection),
    featureFlags ?? BaynFeatureFlagsLive(plan.config.featureFlags),
  ).pipe(Layer.provideMerge(ApplicationPlatformLive))

export const JevRuntimeResourcesLive = (plan: ApplicationPlan) =>
  Layer.mergeAll(
    BaynFeatureFlagsLive(plan.config.featureFlags),
    JevBatchStoreLive.pipe(Layer.provideMerge(JevEvaluationStoreLive)),
    JevExitAdviceStoreLive,
    JevInferenceDispatchListenerLive,
    JevInferenceWorkStoreLive,
    EntryInferenceJournalLive,
    plan.config.jevKey === undefined
      ? Layer.succeed(JevClient, {
          evaluate: () =>
            Effect.fail(
              new JevError({
                failure: JevFailure.Request,
                message: 'Jev entry requires the configured TypeSafe credential',
              }),
            ),
        })
      : JevClientLive(plan.config.jevKey, defaultJevProtocolDocument.inferenceValidityMs).pipe(
          Layer.provide(JevHttpClientLive(plan.config.alpaca.proxyUrl)),
          Layer.catch((cause) =>
            Layer.effect(
              JevClient,
              Effect.fail(
                operationalError({
                  component: 'config',
                  operation: 'jev-client',
                  message: 'Jev inference configuration is invalid',
                  cause,
                }),
              ),
            ),
          ),
        ),
  ).pipe(Layer.provideMerge(PostgresClientLive(plan.config)), Layer.provide(ApplicationPlatformLive))

export type JevRuntimeServices = Layer.Success<ReturnType<typeof JevRuntimeResourcesLive>>

export const AutonomousRuntimeResourcesLive = (
  plan: ApplicationPlan,
  inferenceContext: Context.Context<JevRuntimeServices>,
) => {
  const executionBuild = {
    sourceRevision: plan.config.build.sourceRevision,
    imageRepository: plan.config.build.imageRepository,
    imageDigest: plan.config.build.imageDigest,
  }
  const executionPersistence = Layer.mergeAll(
    CandidateObservationStoreLive,
    JevPositionStoreLive,
    ExecutionStoreLive(plan.config),
    BlockedCycleIntentStoreLive,
    IntentStoreLive,
    NativeMutationStoreLive(executionBuild),
    PersistedCapitalGrantStoreLive,
    ExecutionCycleClosureStorePostgresLive,
    ExecutionControllerStatusStoreLive,
  ).pipe(Layer.provideMerge(WriterFenceLive), Layer.provideMerge(JournalLive(plan.config)))
  const trailingBaseline = Layer.merge(ClickhouseTrailingBaselineLive, ClickhouseXenonHistoryLive).pipe(
    Layer.provide(
      ClickhouseClient.layer({
        url: plan.config.clickhouse.url,
        username: plan.config.clickhouse.username,
        password: Redacted.value(plan.config.clickhouse.password),
        database: 'signal',
        application: 'bayn-trailing-baseline',
        request_timeout: 15_000,
      }),
    ),
  )
  return Layer.mergeAll(
    DecisionConstructionLive,
    BrokerSessionResourceLive(plan.config),
    executionPersistence,
    trailingBaseline,
    NativeAlphaBaselinePreparationLive(executionBuild).pipe(Layer.provide(trailingBaseline)),
    WriterFencedCycleStoreLive.pipe(Layer.provide(executionPersistence)),
  ).pipe(
    Layer.provideMerge(ValkeyCacheLive),
    Layer.provideMerge(Layer.succeedContext(inferenceContext)),
    Layer.provideMerge(ApplicationPlatformLive),
  )
}
