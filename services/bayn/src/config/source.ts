import { Config, Option, Redacted, Schema, SchemaTransformation } from 'effect'

import { BrokerProvider, alpacaSandboxBaseUrl } from '../broker/connection'
import { BrokerEnvironment, BrokerEnvironmentSchema } from '../broker/identity'
import { Sha256Schema } from '../contracts'
import { BrokerAccess, BrokerAccessSchema } from '../execution/authority'
import { CapitalAuthoritySelection } from '../execution/configuration'
import {
  GitSourceRevisionSchema as SourceRevision,
  ImageDigestSchema as ImageDigest,
  ImageRepositorySchema as ImageRepository,
  PositiveIntegerSchema as PositiveInteger,
  TrimmedNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema,
} from '../schemas'
import {
  CapitalAuthoritySelectionSchema,
  defaultFeatureFlagsCacheTtlMs,
  defaultFeatureFlagsEntityId,
  defaultFeatureFlagsNamespaceKey,
  defaultFeatureFlagsTimeoutMs,
  maximumFeatureFlagsCacheTtlMs,
  maximumFeatureFlagsTimeoutMs,
  maximumOperationalThresholdMs,
  minimumFeatureFlagsCacheTtlMs,
  minimumFeatureFlagsTimeoutMs,
  minimumOperationalThresholdMs,
  type FeatureFlagsRuntimeConfig,
  type ParsedRuntimeConfig,
} from './model'
import { kafkaBootstrapDeadlineMs, KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import type { KafkaMarketConfig } from '../market-data/streaming/kafka'
import { NativeArrivalCaptureWindowsEnvSchema } from '../market-data/streaming/native-arrival-schedule'

const ProvenanceMode = Schema.Literals(['production', 'development'])
const RetryAttempts = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))
const OperationalThresholdMs = Schema.Int.check(
  Schema.isBetween({ minimum: minimumOperationalThresholdMs, maximum: maximumOperationalThresholdMs }),
)
const FeatureFlagsTimeoutMs = Schema.Int.check(
  Schema.isBetween({ minimum: minimumFeatureFlagsTimeoutMs, maximum: maximumFeatureFlagsTimeoutMs }),
)
const FeatureFlagsCacheTtlMs = Schema.Int.check(
  Schema.isBetween({ minimum: minimumFeatureFlagsCacheTtlMs, maximum: maximumFeatureFlagsCacheTtlMs }),
)

export const ReplicaAddresses = Schema.Trim.pipe(
  Schema.decodeTo(
    Schema.Array(NonEmptyString).check(Schema.isMinLength(1)),
    SchemaTransformation.transform<readonly string[], string>({
      decode: (value) =>
        value
          .split(',')
          .map((address) => address.trim())
          .filter(Boolean),
      encode: (addresses) => addresses.join(','),
    }),
  ),
)

const nonEmptyString = (name: string) => Config.schema(NonEmptyString, name)
const secretString = (name: string) => nonEmptyString(name).pipe(Config.map((value) => Redacted.make(value)))
const positiveInteger = (name: string, fallback: number) =>
  Config.schema(PositiveInteger, name).pipe(Config.withDefault(fallback))
const operationalThreshold = (name: string, fallback: number) =>
  Config.schema(OperationalThresholdMs, name).pipe(Config.withDefault(fallback))

export const kafkaMarketConfig = Config.option(Config.schema(ReplicaAddresses, 'BAYN_KAFKA_BROKERS')).pipe(
  Config.flatMap(
    (brokers): Config.Config<KafkaMarketConfig | undefined> =>
      Option.isNone(brokers)
        ? Config.succeed(undefined)
        : Config.all({
            brokers: Config.succeed(brokers.value),
            technicalFeaturesTopic: Config.option(nonEmptyString('BAYN_KAFKA_TECHNICAL_FEATURES_TOPIC')).pipe(
              Config.map(Option.getOrUndefined),
            ),
            webullBarsTopic: Config.option(nonEmptyString('BAYN_KAFKA_WEBULL_BARS_TOPIC')).pipe(
              Config.map(Option.getOrUndefined),
            ),
            taSignalsTopic: Config.option(nonEmptyString('BAYN_KAFKA_TA_SIGNALS_TOPIC')).pipe(
              Config.map(Option.getOrUndefined),
            ),
            username: nonEmptyString('BAYN_KAFKA_USERNAME'),
            password: secretString('BAYN_KAFKA_PASSWORD'),
            groupPrefix: nonEmptyString('BAYN_KAFKA_GROUP_PREFIX').pipe(Config.withDefault('bayn-market-v1')),
            operationTimeoutMs: operationalThreshold('BAYN_KAFKA_OPERATION_TIMEOUT_MS', 10_000),
            bootstrapTimeoutMs: Config.schema(
              Schema.Literal(kafkaBootstrapDeadlineMs),
              'BAYN_KAFKA_BOOTSTRAP_TIMEOUT_MS',
            ).pipe(Config.withDefault(kafkaBootstrapDeadlineMs)),
            timestampPolicy: Config.schema(
              Schema.Literal(KafkaBootstrapTimestampPolicy.ProducerClock),
              'BAYN_KAFKA_TIMESTAMP_POLICY',
            ),
          }),
  ),
)

export const featureFlagsConfig: Config.Config<FeatureFlagsRuntimeConfig> = Config.all({
  enabled: Config.Boolean('BAYN_FEATURE_FLAGS_ENABLED').pipe(Config.withDefault(false)),
  url: Config.option(nonEmptyString('BAYN_FEATURE_FLAGS_URL')).pipe(Config.map(Option.getOrUndefined)),
  timeoutMs: Config.schema(FeatureFlagsTimeoutMs, 'BAYN_FEATURE_FLAGS_TIMEOUT_MS').pipe(
    Config.withDefault(defaultFeatureFlagsTimeoutMs),
  ),
  namespaceKey: nonEmptyString('BAYN_FEATURE_FLAGS_NAMESPACE').pipe(
    Config.withDefault(defaultFeatureFlagsNamespaceKey),
  ),
  entityId: nonEmptyString('BAYN_FEATURE_FLAGS_ENTITY_ID').pipe(Config.withDefault(defaultFeatureFlagsEntityId)),
  cacheTtlMs: Config.schema(FeatureFlagsCacheTtlMs, 'BAYN_FEATURE_FLAGS_CACHE_TTL_MS').pipe(
    Config.withDefault(defaultFeatureFlagsCacheTtlMs),
  ),
})

export const runtimeConfigSource = Config.all({
  kafka: kafkaMarketConfig,
  featureFlags: featureFlagsConfig,
  nativeArrivalCapture: Config.Boolean('BAYN_NATIVE_ARRIVAL_CAPTURE').pipe(Config.withDefault(false)),
  nativeArrivalCaptureUntil: Config.option(Config.schema(UtcInstantSchema, 'BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL')),
  nativeArrivalCaptureWindows: Config.option(
    Config.schema(NativeArrivalCaptureWindowsEnvSchema, 'BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS'),
  ),
  host: nonEmptyString('BAYN_HTTP_HOST').pipe(Config.withDefault('0.0.0.0')),
  port: Config.Port('BAYN_HTTP_PORT').pipe(Config.withDefault(8080)),
  sourceRevision: Config.schema(SourceRevision, 'BAYN_CODE_REVISION'),
  imageRepository: Config.schema(ImageRepository, 'BAYN_IMAGE_REPOSITORY'),
  imageDigest: Config.schema(ImageDigest, 'BAYN_IMAGE_DIGEST'),
  strategyBehaviorHash: Config.schema(Sha256Schema, 'BAYN_STRATEGY_BEHAVIOR_HASH'),
  strategyParameterHash: Config.schema(Sha256Schema, 'BAYN_STRATEGY_PARAMETER_HASH'),
  provenanceMode: Config.schema(ProvenanceMode, 'BAYN_PROVENANCE_MODE').pipe(Config.withDefault('production')),
  capitalActivationRequestJson: Config.option(nonEmptyString('BAYN_CAPITAL_ACTIVATION_REQUEST')),
  researchCapitalBuildLineageJson: Config.option(nonEmptyString('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE')),
  brokerAccess: Config.schema(BrokerAccessSchema, 'BAYN_BROKER_ACCESS').pipe(Config.withDefault(BrokerAccess.ReadOnly)),
  capitalAuthority: Config.schema(CapitalAuthoritySelectionSchema, 'BAYN_CAPITAL_AUTHORITY').pipe(
    Config.withDefault(CapitalAuthoritySelection.None),
  ),
  persistedCapitalGrantHash: Config.option(Config.schema(Sha256Schema, 'BAYN_PERSISTED_CAPITAL_GRANT_HASH')),
  healthIntervalMs: positiveInteger('BAYN_HEALTH_INTERVAL_MS', 30_000),
  operationTimeoutMs: positiveInteger('BAYN_OPERATION_TIMEOUT_MS', 30_000),
  expectedExecutionControllerPlanHash: Config.option(
    Config.schema(Sha256Schema, 'BAYN_EXPECTED_EXECUTION_CONTROLLER_PLAN_HASH'),
  ),
  cycleStallThresholdMs: operationalThreshold('BAYN_CYCLE_STALL_THRESHOLD_MS', 300_000),
  reconciliationStaleThresholdMs: operationalThreshold('BAYN_RECONCILIATION_STALE_THRESHOLD_MS', 120_000),
  unknownMutationThresholdMs: operationalThreshold('BAYN_UNKNOWN_MUTATION_THRESHOLD_MS', 300_000),
  authorityGenerationHash: Config.option(Config.schema(Sha256Schema, 'BAYN_AUTHORITY_GENERATION_HASH')),
  brokerProvider: Config.schema(Schema.Enum(BrokerProvider), 'BAYN_BROKER_PROVIDER').pipe(
    Config.withDefault(BrokerProvider.Alpaca),
  ),
  brokerEnvironment: Config.schema(BrokerEnvironmentSchema, 'BAYN_BROKER_ENVIRONMENT').pipe(
    Config.withDefault(BrokerEnvironment.Sandbox),
  ),
  alpacaBaseUrl: nonEmptyString('BAYN_ALPACA_BASE_URL').pipe(Config.withDefault(alpacaSandboxBaseUrl)),
  alpacaAccountId: Config.option(nonEmptyString('BAYN_ALPACA_ACCOUNT_ID')),
  alpacaKey: Config.option(secretString('BAYN_ALPACA_KEY_ID')),
  jevKey: Config.option(secretString('BAYN_JEV_API_KEY')),
  alpacaSecret: Config.option(secretString('BAYN_ALPACA_SECRET_KEY')),
  alpacaProxyUrl: nonEmptyString('BAYN_ALPACA_PROXY_URL').pipe(Config.withDefault('http://bayn-egress-proxy:3128')),
  alpacaRetryAttempts: Config.schema(RetryAttempts, 'BAYN_ALPACA_RETRY_ATTEMPTS').pipe(Config.withDefault(2)),
  reconciliationIntervalMs: positiveInteger('BAYN_RECONCILIATION_INTERVAL_MS', 30_000),
  clickhouseUrl: nonEmptyString('BAYN_CLICKHOUSE_URL'),
  clickhouseUsername: nonEmptyString('BAYN_CLICKHOUSE_USERNAME'),
  clickhousePassword: secretString('BAYN_CLICKHOUSE_PASSWORD'),
  postgresUrl: Config.Redacted('BAYN_POSTGRES_URL'),
  postgresTls: Config.Boolean('BAYN_POSTGRES_TLS').pipe(Config.withDefault(true)),
  postgresCaPath: nonEmptyString('BAYN_POSTGRES_CA_PATH').pipe(
    Config.withDefault('/var/run/secrets/bayn/postgres/ca.crt'),
  ),
  tigerBeetleClusterId: Config.schema(Schema.BigIntFromString, 'BAYN_TIGERBEETLE_CLUSTER_ID').pipe(
    Config.withDefault(2001n),
  ),
  tigerBeetleReplicaAddresses: Config.schema(ReplicaAddresses, 'BAYN_TIGERBEETLE_ADDRESSES'),
  tigerBeetleLedger: positiveInteger('BAYN_TIGERBEETLE_LEDGER', 7001),
}).pipe(
  Config.map(
    (config): ParsedRuntimeConfig => ({
      kafka: config.kafka,
      featureFlags: config.featureFlags,
      nativeArrivalCapture: config.nativeArrivalCapture,
      nativeArrivalCaptureUntil: Option.getOrUndefined(config.nativeArrivalCaptureUntil),
      nativeArrivalCaptureWindows: Option.getOrUndefined(config.nativeArrivalCaptureWindows),
      jevKey: Option.getOrUndefined(config.jevKey),
      host: config.host,
      port: config.port,
      capitalActivationRequestJson: Option.getOrUndefined(config.capitalActivationRequestJson),
      researchCapitalBuildLineageJson: Option.getOrUndefined(config.researchCapitalBuildLineageJson),
      brokerAccess: config.brokerAccess,
      capitalAuthority: config.capitalAuthority,
      persistedCapitalGrantHash: Option.getOrUndefined(config.persistedCapitalGrantHash),
      configuredBuild: {
        sourceRevision: config.sourceRevision,
        imageRepository: config.imageRepository,
        imageDigest: config.imageDigest,
        strategyBehaviorHash: config.strategyBehaviorHash,
        strategyParameterHash: config.strategyParameterHash,
      },
      provenanceMode: config.provenanceMode,
      healthIntervalMs: config.healthIntervalMs,
      operationTimeoutMs: config.operationTimeoutMs,
      expectedExecutionControllerPlanHash: Option.getOrUndefined(config.expectedExecutionControllerPlanHash),
      cycleStallThresholdMs: config.cycleStallThresholdMs,
      reconciliationStaleThresholdMs: config.reconciliationStaleThresholdMs,
      unknownMutationThresholdMs: config.unknownMutationThresholdMs,
      authorityGenerationHash: Option.getOrUndefined(config.authorityGenerationHash),
      configuredAlpaca: {
        provider: config.brokerProvider,
        environment: config.brokerEnvironment,
        baseUrl: config.alpacaBaseUrl,
        accountId: Option.getOrUndefined(config.alpacaAccountId),
        key: Option.getOrUndefined(config.alpacaKey),
        secret: Option.getOrUndefined(config.alpacaSecret),
        proxyUrl: config.alpacaProxyUrl,
        retryAttempts: config.alpacaRetryAttempts,
        reconciliationIntervalMs: config.reconciliationIntervalMs,
      },
      clickhouse: {
        url: config.clickhouseUrl,
        username: config.clickhouseUsername,
        password: config.clickhousePassword,
      },
      postgres: {
        url: config.postgresUrl,
        tls: config.postgresTls,
        caPath: config.postgresCaPath,
      },
      tigerBeetle: {
        clusterId: config.tigerBeetleClusterId,
        replicaAddresses: config.tigerBeetleReplicaAddresses,
        ledger: config.tigerBeetleLedger,
      },
    }),
  ),
)
