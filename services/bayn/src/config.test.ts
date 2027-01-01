import { describe, expect, test } from 'bun:test'

import { ConfigProvider, Effect, FileSystem, Redacted, Result } from 'effect'
import { ValkeyCache } from './valkey-cache'
import { PgClient } from '@effect/sql-pg'

import { BrokerProvider, alpacaLiveBaseUrl, alpacaSandboxBaseUrl } from './broker/connection'
import type { EmbeddedBuildMetadata } from './build'
import { loadConfig } from './config/load'
import { resolveRuntimeConfig } from './config/resolution'
import {
  type ParsedRuntimeConfig,
  type RuntimeConfigResolutionFailure,
  type RuntimeConfigResolutionInput,
} from './config/model'
import { BrokerAccess, BrokerEnvironment, CapitalAuthorityKind } from './execution/authority'
import { CapitalAuthoritySelection } from './execution/configuration'
import { loadApplicationPlan } from './application-plan'
import { executionControllerConfig } from './composition/native-execution-runtime'
import { selectWorkerNativeArrivalCapture } from './composition/resources'
import { makeApplicationPlan } from './app'
import { executionControllerPlanHash } from './execution/controller-plan'
import { loadForwardPerformanceConfig } from './forward-performance/config'
import { captureQualificationRuntime, qualificationRuntime } from './system-assessment/configuration'
import { canonicalHashV1Result } from './hash'
import { activeStrategyBehaviorHash, loadActiveStrategyProtocol, loadSharedJevProtocol } from './strategy'
import { historicalSignalConfig } from './testing/historical-signal-fixture'
import { MarketKind } from './instruments'
import { captureSystemSourceCut } from './system-assessment/capture'
import { registrationFixture } from './system-assessment/fixtures.test-support'
import { JevAcceptanceVersion } from './jev/acceptance'
import { operationalRegistrationFixture } from './system-assessment/operational-period.test-support'
import { qualificationDeadlines } from './system-assessment/configuration'
import { makeBrokerIdentity } from './broker/identity'
import { KafkaBootstrapTimestampPolicy } from './market-data/streaming/bootstrap'
import { nativeArrivalEpochFixture } from './market-data/streaming/native-arrival.test-support'
import { projectionWorkerOptions } from './market-data/streaming/worker'

const sourceRevision = 'a'.repeat(40)
const imageRepository = 'registry.ide-newton.ts.net/lab/bayn'
const imageDigest = `sha256:${'b'.repeat(64)}`
const authorityGenerationHash = '1'.repeat(64)
const persistedCapitalGrantHash = '2'.repeat(64)
const expectedExecutionControllerPlanHash = '6'.repeat(64)
const buildMetadata: EmbeddedBuildMetadata = {
  sourceRevision,
  imageRepository,
  strategyBehaviorHash: 'c'.repeat(64),
  strategyParameterHash: 'd'.repeat(64),
}
const alpacaAccountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const clickhousePassword = 'clickhouse-password-must-remain-redacted'
const postgresUrl = 'postgresql://bayn:postgres-secret-must-remain-redacted@postgres.test:5432/bayn'
const baseParsedConfig: ParsedRuntimeConfig = {
  host: '0.0.0.0',
  port: 8080,
  brokerAccess: BrokerAccess.ReadOnly,
  capitalAuthority: CapitalAuthoritySelection.None,
  persistedCapitalGrantHash: undefined,
  configuredBuild: { ...buildMetadata, imageDigest },
  provenanceMode: 'production',
  healthIntervalMs: 30_000,
  operationTimeoutMs: 30_000,
  expectedExecutionControllerPlanHash,
  cycleStallThresholdMs: 300_000,
  reconciliationStaleThresholdMs: 120_000,
  unknownMutationThresholdMs: 300_000,
  authorityGenerationHash,
  configuredAlpaca: {
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    accountId: alpacaAccountId,
    key: Redacted.make('sandbox-key'),
    secret: Redacted.make('sandbox-secret'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    retryAttempts: 2,
    reconciliationIntervalMs: 30_000,
  },
  clickhouse: {
    url: 'http://clickhouse.test:8123',
    username: 'bayn',
    password: Redacted.make(clickhousePassword),
  },
  postgres: {
    url: Redacted.make(postgresUrl),
    tls: true,
    caPath: '/var/run/secrets/bayn/postgres/ca.crt',
  },
  tigerBeetle: {
    clusterId: 2001n,
    replicaAddresses: ['tigerbeetle.test:3000'],
    ledger: 7001,
  },
}

const alpaca = (environment: BrokerEnvironment): ParsedRuntimeConfig['configuredAlpaca'] => ({
  ...baseParsedConfig.configuredAlpaca,
  environment,
  baseUrl: environment === BrokerEnvironment.Sandbox ? alpacaSandboxBaseUrl : alpacaLiveBaseUrl,
  accountId: alpacaAccountId,
  key: Redacted.make(`${environment}-key`),
  secret: Redacted.make(`${environment}-secret`),
})

const resolutionInput = (
  overrides: Partial<ParsedRuntimeConfig> = {},
  embedded: EmbeddedBuildMetadata | undefined = buildMetadata,
): RuntimeConfigResolutionInput => ({
  parsed: { ...baseParsedConfig, ...overrides },
  embeddedBuildMetadata: embedded,
})

const expectFailure = (overrides: Partial<ParsedRuntimeConfig>, expected: RuntimeConfigResolutionFailure): void => {
  const result = resolveRuntimeConfig(resolutionInput(overrides))
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure).toEqual(expected)
}

describe('pure runtime configuration resolution', () => {
  test('requires one account-bound autonomous service and resolves sandbox or live read-only access', () => {
    const sandbox = Result.getOrThrow(
      resolveRuntimeConfig(resolutionInput({ configuredAlpaca: alpaca(BrokerEnvironment.Sandbox) })),
    )
    const live = Result.getOrThrow(
      resolveRuntimeConfig(resolutionInput({ configuredAlpaca: alpaca(BrokerEnvironment.Live) })),
    )

    expect(sandbox).toMatchObject({
      runtimeMode: 'AutonomousService',
      execution: {
        brokerIdentity: { environment: BrokerEnvironment.Sandbox },
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
    })
    expect(live).toMatchObject({
      runtimeMode: 'AutonomousService',
      execution: {
        brokerIdentity: { environment: BrokerEnvironment.Live },
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
    })
  })

  test('resolves sandbox and live mutation through the same explicit policy shape', () => {
    const sandbox = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          configuredAlpaca: alpaca(BrokerEnvironment.Sandbox),
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: CapitalAuthoritySelection.Granted,
        }),
      ),
    )
    const live = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          configuredAlpaca: alpaca(BrokerEnvironment.Live),
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: CapitalAuthoritySelection.Granted,
          persistedCapitalGrantHash,
        }),
      ),
    )

    expect(sandbox).toMatchObject({
      runtimeMode: 'AutonomousService',
      execution: {
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: { _tag: CapitalAuthorityKind.Granted, authorityGenerationHash },
      },
    })
    expect(live).toMatchObject({
      runtimeMode: 'AutonomousService',
      execution: {
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: {
          _tag: CapitalAuthorityKind.Granted,
          authorityGenerationHash,
          persistedGrantHash: persistedCapitalGrantHash,
        },
      },
    })
  })

  test('reserves the prior post-timestamp tail and next full-pass deadline for every mutation capital mode', () => {
    const paper = {
      configuredAlpaca: {
        ...alpaca(BrokerEnvironment.Sandbox),
        reconciliationIntervalMs: 59_999,
      },
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: CapitalAuthoritySelection.Granted,
    }
    const accepted = Result.getOrThrow(resolveRuntimeConfig(resolutionInput(paper)))
    expect(accepted).toMatchObject({
      runtimeMode: 'AutonomousService',
      alpaca: { reconciliationIntervalMs: 59_999 },
      execution: {
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: { _tag: CapitalAuthorityKind.Granted },
      },
    })

    expectFailure(
      {
        ...paper,
        configuredAlpaca: {
          ...paper.configuredAlpaca,
          reconciliationIntervalMs: 60_000,
        },
      },
      {
        _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold',
        reconciliationIntervalMs: 60_000,
        priorReconciliationTailTimeoutMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        reconciliationStaleThresholdMs: 120_000,
      },
    )
    expectFailure(
      {
        ...paper,
        configuredAlpaca: {
          ...paper.configuredAlpaca,
          reconciliationIntervalMs: 89_999,
        },
      },
      {
        _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold',
        reconciliationIntervalMs: 89_999,
        priorReconciliationTailTimeoutMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        reconciliationStaleThresholdMs: 120_000,
      },
    )
    expectFailure(
      {
        ...paper,
        operationTimeoutMs: 120_000,
        configuredAlpaca: {
          ...paper.configuredAlpaca,
          reconciliationIntervalMs: 1,
        },
      },
      {
        _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold',
        reconciliationIntervalMs: 1,
        priorReconciliationTailTimeoutMs: 120_000,
        reconciliationPassTimeoutMs: 120_000,
        reconciliationStaleThresholdMs: 120_000,
      },
    )

    const live = {
      configuredAlpaca: {
        ...alpaca(BrokerEnvironment.Live),
        reconciliationIntervalMs: 59_999,
      },
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: CapitalAuthoritySelection.Granted,
      persistedCapitalGrantHash,
    }
    expect(Result.getOrThrow(resolveRuntimeConfig(resolutionInput(live)))).toMatchObject({
      runtimeMode: 'AutonomousService',
      alpaca: { reconciliationIntervalMs: 59_999 },
      execution: {
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: { _tag: CapitalAuthorityKind.Granted, persistedGrantHash: persistedCapitalGrantHash },
      },
    })
    expectFailure(
      {
        ...live,
        configuredAlpaca: {
          ...live.configuredAlpaca,
          reconciliationIntervalMs: 60_000,
        },
      },
      {
        _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold',
        reconciliationIntervalMs: 60_000,
        priorReconciliationTailTimeoutMs: 30_000,
        reconciliationPassTimeoutMs: 30_000,
        reconciliationStaleThresholdMs: 120_000,
      },
    )

    const observe = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          configuredAlpaca: {
            ...alpaca(BrokerEnvironment.Sandbox),
            reconciliationIntervalMs: 120_000,
          },
        }),
      ),
    )
    expect(observe).toMatchObject({
      execution: { brokerAccess: BrokerAccess.ReadOnly, capitalAuthority: { _tag: CapitalAuthorityKind.None } },
      alpaca: { reconciliationIntervalMs: 120_000 },
    })
  })

  test('rejects partial credentials and connection binding failures before composition', () => {
    expectFailure(
      {
        configuredAlpaca: {
          ...baseParsedConfig.configuredAlpaca,
          accountId: alpacaAccountId,
          key: undefined,
          secret: undefined,
        },
      },
      {
        _tag: 'IncompleteAlpacaCredentials',
        configured: { accountId: true, keyId: false, secretKey: false },
      },
    )
    expectFailure(
      {
        configuredAlpaca: {
          ...baseParsedConfig.configuredAlpaca,
          accountId: undefined,
          key: undefined,
          secret: undefined,
        },
      },
      { _tag: 'MissingAlpacaCredentials' },
    )
  })

  test('derives the read-only bootstrap generation from the configured account', () => {
    const config = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          configuredAlpaca: alpaca(BrokerEnvironment.Sandbox),
          authorityGenerationHash: undefined,
        }),
      ),
    )
    expect(config.alpaca.authorityGenerationHash).toBe(config.alpaca.identity.identityHash)
  })

  test('rejects every authority mismatch before startup', () => {
    const invalid = [
      {
        overrides: {
          configuredAlpaca: alpaca(BrokerEnvironment.Sandbox),
          brokerAccess: BrokerAccess.ReadOnly,
          capitalAuthority: CapitalAuthoritySelection.Granted,
        },
        tag: 'ReadOnlyBrokerRequiresNoCapital',
      },
      {
        overrides: {
          configuredAlpaca: alpaca(BrokerEnvironment.Live),
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: CapitalAuthoritySelection.None,
        },
        tag: 'MutationBrokerRequiresCapitalAuthority',
      },
      {
        overrides: {
          configuredAlpaca: alpaca(BrokerEnvironment.Live),
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: CapitalAuthoritySelection.Granted,
          persistedCapitalGrantHash: undefined,
        },
        tag: 'PersistedCapitalGrantRequired',
      },
    ] as const

    for (const entry of invalid) {
      const result = resolveRuntimeConfig(resolutionInput(entry.overrides))
      expect(result).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'InvalidExecutionPolicy', cause: { _tag: entry.tag } },
      })
    }
  })

  test('validates provenance and PostgreSQL TLS before runtime startup', () => {
    expectFailure(
      { postgres: { ...baseParsedConfig.postgres, tls: false } },
      { _tag: 'ProductionPostgresRequiresTls', postgresTls: false },
    )
    const noEmbedded = resolveRuntimeConfig({
      parsed: baseParsedConfig,
      embeddedBuildMetadata: undefined,
    })
    expect(noEmbedded).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProductionProvenanceRequiresEmbeddedMetadata' },
    })
  })

  test('defaults native arrival capture off and requires Kafka when enabled', () => {
    const disabled = Result.getOrThrow(resolveRuntimeConfig(resolutionInput()))
    expect(disabled.nativeArrivalCapture).toBe(false)
    expect(disabled.nativeArrivalCaptureUntil).toBeUndefined()

    expectFailure({ nativeArrivalCapture: true }, { _tag: 'NativeArrivalCaptureRequiresKafka' })
    expectFailure(
      { nativeArrivalCaptureUntil: '2026-12-09T21:15:00.000Z' },
      { _tag: 'NativeArrivalCaptureUntilRequiresCapture' },
    )
    expectFailure(
      { nativeArrivalCapture: false, nativeArrivalCaptureUntil: '2026-12-09T21:15:00.000Z' },
      { _tag: 'NativeArrivalCaptureUntilRequiresCapture' },
    )

    const kafka = {
      brokers: ['one:9092'],
      username: 'bayn-market-data',
      password: Redacted.make('kafka-secret'),
      groupPrefix: 'bayn',
      operationTimeoutMs: 30_000,
      bootstrapTimeoutMs: 300_000,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
    }
    expectFailure(
      { nativeArrivalCapture: true, nativeArrivalCaptureUntil: '2026-12-09T21:15:00Z', kafka },
      { _tag: 'InvalidNativeArrivalCaptureUntil', value: '2026-12-09T21:15:00Z' },
    )

    const enabled = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          nativeArrivalCapture: true,
          kafka,
        }),
      ),
    )
    expect(enabled.nativeArrivalCapture).toBe(true)
    expect(enabled.nativeArrivalCaptureUntil).toBeUndefined()

    const bounded = Result.getOrThrow(
      resolveRuntimeConfig(
        resolutionInput({
          nativeArrivalCapture: true,
          nativeArrivalCaptureUntil: '2026-12-09T21:15:00.000Z',
          kafka,
        }),
      ),
    )
    expect(bounded.nativeArrivalCapture).toBe(true)
    expect(bounded.nativeArrivalCaptureUntil).toBe('2026-12-09T21:15:00.000Z')
  })
})

const runtimeEnvironment = new Map([
  ['BAYN_CODE_REVISION', sourceRevision],
  ['BAYN_IMAGE_REPOSITORY', imageRepository],
  ['BAYN_IMAGE_DIGEST', imageDigest],
  ['BAYN_STRATEGY_BEHAVIOR_HASH', buildMetadata.strategyBehaviorHash],
  ['BAYN_STRATEGY_PARAMETER_HASH', buildMetadata.strategyParameterHash],
  ['BAYN_AUTHORITY_GENERATION_HASH', authorityGenerationHash],
  ['BAYN_ALPACA_ACCOUNT_ID', alpacaAccountId],
  ['BAYN_ALPACA_KEY_ID', 'sandbox-key'],
  ['BAYN_ALPACA_SECRET_KEY', 'sandbox-secret'],
  ['BAYN_EXPECTED_EXECUTION_CONTROLLER_PLAN_HASH', expectedExecutionControllerPlanHash],
  ['BAYN_CLICKHOUSE_URL', 'http://clickhouse.test:8123'],
  ['BAYN_CLICKHOUSE_USERNAME', 'bayn'],
  ['BAYN_CLICKHOUSE_PASSWORD', 'secret'],
  ['BAYN_POSTGRES_URL', 'postgresql://bayn:secret@postgres.test:5432/bayn'],
  ['BAYN_TIGERBEETLE_ADDRESSES', 'tigerbeetle.test:3000'],
])

const provideEnvironment = <A, E>(effect: Effect.Effect<A, E>, environment: Map<string, string>) =>
  effect.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(Object.fromEntries(environment))),
  )

describe('runtime configuration loading', () => {
  test('loads the live service without historical snapshot settings', async () => {
    const loaded = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), runtimeEnvironment))
    expect(loaded.clickhouse).toEqual({
      url: 'http://clickhouse.test:8123',
      username: 'bayn',
      password: Redacted.make('secret'),
    })
  })

  test('Restate routing configuration does not enter the hashed runtime configuration or build binding', async () => {
    const baseline = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), runtimeEnvironment))
    for (const prefix of ['', 'sleeve-4']) {
      const environment = new Map(runtimeEnvironment).set('BAYN_RESTATE_SERVICE_PREFIX', prefix)
      const configured = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), environment))
      expect(configured).toEqual(baseline)
    }
  })

  test('loads native forward reporting without inventing a historical snapshot', async () => {
    const report = await Effect.runPromise(
      provideEnvironment(loadForwardPerformanceConfig(buildMetadata), runtimeEnvironment),
    )
    const runtime = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), runtimeEnvironment))
    expect(report).toEqual(runtime)
    expect(report.historicalSignal).toBeUndefined()
  })

  test('preserves complete explicit historical inputs for legacy forward reporting', async () => {
    const environment = new Map(runtimeEnvironment)
    for (const [key, value] of Object.entries({
      BAYN_SIGNAL_SNAPSHOT_ID: historicalSignalConfig.snapshotId,
      BAYN_SIGNAL_PUBLICATION_ASOF: historicalSignalConfig.publicationAsOf,
      BAYN_SIGNAL_CALENDAR_VERSION: historicalSignalConfig.calendarVersion,
      BAYN_SIGNAL_DATA_START: historicalSignalConfig.bounds.dataStart,
      BAYN_SIGNAL_DATA_END: historicalSignalConfig.bounds.dataEnd,
      BAYN_SIGNAL_LOOKBACK_START: historicalSignalConfig.bounds.lookbackStart,
      BAYN_SIGNAL_EVALUATION_START: historicalSignalConfig.bounds.evaluationStart,
      BAYN_SIGNAL_EVALUATION_END: historicalSignalConfig.bounds.evaluationEnd,
    }))
      environment.set(key, value)
    const report = await Effect.runPromise(provideEnvironment(loadForwardPerformanceConfig(buildMetadata), environment))
    expect(report.historicalSignal).toEqual(historicalSignalConfig)
    expect(report.clickhouse).toEqual({
      url: 'http://clickhouse.test:8123',
      username: 'bayn',
      password: Redacted.make('secret'),
    })
  })

  test('reporting binds the native controller plan without an optional read-only status expectation', async () => {
    const environment = new Map(runtimeEnvironment)
    environment.delete('BAYN_EXPECTED_EXECUTION_CONTROLLER_PLAN_HASH')
    const config = await Effect.runPromise(provideEnvironment(loadForwardPerformanceConfig(buildMetadata), environment))
    expect(config.expectedExecutionControllerPlanHash).toBeUndefined()
    const protocol = Result.getOrThrow(loadSharedJevProtocol())
    expect(qualificationRuntime(config, protocol).controllerPlanHash).toBe(executionControllerPlanHash)
    expect(
      qualificationRuntime({ ...config, expectedExecutionControllerPlanHash: '6'.repeat(64) }, protocol)
        .controllerPlanHash,
    ).toBe(executionControllerPlanHash)
  })

  test.each([false, true])(
    'captures a retained null-plan registration through the current runtime builder (scoped=%s)',
    async (scoped) => {
      const environment = new Map(runtimeEnvironment)
      environment.delete('BAYN_EXPECTED_EXECUTION_CONTROLLER_PLAN_HASH')
      const config = await Effect.runPromise(
        provideEnvironment(loadForwardPerformanceConfig(buildMetadata), environment),
      )
      const protocol = Result.getOrThrow(loadSharedJevProtocol())
      const current = qualificationRuntime(config, protocol)
      const { entryMarkets: _scope, ...unscoped } = current
      const configuration = { ...(scoped ? current : unscoped), controllerPlanHash: null }
      const registered = {
        configuration,
        runtimeConfigurationHash: Result.getOrThrow(canonicalHashV1Result(configuration)),
      }
      const captured = Result.getOrThrow(captureQualificationRuntime(current, registered))
      expect(captured).toEqual({
        runtimeConfiguration: configuration,
        runtimeConfigurationHash: registered.runtimeConfigurationHash,
      })
      expect(captured.runtimeConfiguration.controllerPlanHash).toBeNull()
      expect(captured.runtimeConfiguration.entryMarkets).toEqual(scoped ? current.entryMarkets : undefined)
      expect(Result.getOrThrow(canonicalHashV1Result(captured.runtimeConfiguration))).toBe(
        registered.runtimeConfigurationHash,
      )
      expect(current.controllerPlanHash).toBe(executionControllerPlanHash)
      expect(registered.configuration.controllerPlanHash).toBeNull()
      expect(config.execution.capitalAuthority._tag).toBe(CapitalAuthorityKind.None)
      expect(
        Result.isFailure(
          captureQualificationRuntime({ ...current, operationTimeoutMs: current.operationTimeoutMs + 1 }, registered),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          captureQualificationRuntime(
            { ...current, protocol: { ...protocol, maximumDecisionLagMs: protocol.maximumDecisionLagMs + 1 } },
            registered,
          ),
        ),
      ).toBe(true)
      if (scoped)
        expect(
          Result.isFailure(captureQualificationRuntime({ ...current, entryMarkets: [MarketKind.Crypto] }, registered)),
        ).toBe(true)
    },
  )

  test.each([JevAcceptanceVersion.Current, JevAcceptanceVersion.RetainedV5])(
    'operational capture preserves version %s clocks after reporting upgrades and still requires registered capital',
    async (version) => {
      const loaded = await Effect.runPromise(
        provideEnvironment(loadForwardPerformanceConfig(buildMetadata), runtimeEnvironment),
      )
      const config = {
        ...loaded,
        execution: {
          ...loaded.execution,
          brokerIdentity: Result.getOrThrow(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId: alpacaAccountId,
            }),
          ),
        },
      }
      const current = qualificationRuntime(config, Result.getOrThrow(loadSharedJevProtocol()))
      const base = operationalRegistrationFixture(registrationFixture(undefined, 1, version))
      const configuration = { ...base.obligations.configuration, controllerPlanHash: null }
      const registration = {
        ...base,
        obligations: {
          ...base.obligations,
          ...Result.getOrThrow(qualificationDeadlines(configuration)),
          configuration,
        },
      }
      const before = JSON.stringify(registration)
      const registrationHash = Result.getOrThrow(canonicalHashV1Result(registration))
      let accountReads = 0
      const run = (runtime: typeof config, payload: unknown = registration) => {
        const sql = ((strings: TemplateStringsArray) => {
          const query = strings.join('?')
          if (query.includes('FROM system_qualification_registrations')) return Effect.succeed([{ payload }])
          if (query.includes('FROM authority_generations')) {
            accountReads += 1
            return Effect.succeed([])
          }
          return Effect.die(new Error('Unexpected capture query'))
        }) as unknown as PgClient.PgClient
        return Effect.runPromise(
          captureSystemSourceCut(runtime, registrationHash).pipe(
            Effect.provideService(ValkeyCache, {
              get: () => Effect.die('Foreign-account capture must not read broker material'),
              getVersioned: () => Effect.die('Foreign-account capture must not read broker material'),
              existsAll: () => Effect.die('Foreign-account capture must not read broker material'),
              put: () => Effect.die('Foreign-account capture must not write cache'),
              putAll: () => Effect.die('Foreign-account capture must not write cache'),
              remove: () => Effect.die('Foreign-account capture must not remove cache'),
            }),
            Effect.provideService(PgClient.PgClient, sql),
            Effect.provide(FileSystem.layerNoop({})),
            Effect.flip,
          ),
        )
      }
      // Stop at the independent account-binding gate, without a broker, ledger, or capture write.
      const captured = await run(config)
      expect(captured.cause).toMatchObject({
        cause: { message: 'Operational capture account differs from its capital binding' },
      })
      expect(accountReads).toBe(1)
      const drifted = await run({ ...config, operationTimeoutMs: config.operationTimeoutMs + 1 })
      expect(drifted.cause).toMatchObject({
        cause: { message: 'Operational capture account differs from its capital binding' },
      })
      expect(accountReads).toBe(2)
      const tampered = await run(config, {
        ...registration,
        obligations: {
          ...registration.obligations,
          configuration: { ...configuration, operationTimeoutMs: configuration.operationTimeoutMs + 1 },
        },
      })
      expect(tampered.cause).toMatchObject({ message: 'System registration read failed' })
      expect(accountReads).toBe(2)
      expect(JSON.stringify(registration)).toBe(before)
      expect(Result.getOrThrow(canonicalHashV1Result(registration))).toBe(registrationHash)
      expect(registration.obligations.configuration.controllerPlanHash).toBeNull()
      expect(registration.obligations.configuration.entryMarkets).toEqual(current.entryMarkets)
    },
  )

  test('keeps scoped capture bound to the native controller plan from the runtime builder', async () => {
    const config = await Effect.runPromise(
      provideEnvironment(loadForwardPerformanceConfig(buildMetadata), runtimeEnvironment),
    )
    const current = qualificationRuntime(config, Result.getOrThrow(loadSharedJevProtocol()))
    const registered = {
      configuration: current,
      runtimeConfigurationHash: Result.getOrThrow(canonicalHashV1Result(current)),
    }
    expect(Result.getOrThrow(captureQualificationRuntime(current, registered)).runtimeConfiguration).toEqual(current)
    for (const controllerPlanHash of [null, expectedExecutionControllerPlanHash]) {
      const configuration = { ...current, controllerPlanHash }
      const different = {
        configuration,
        runtimeConfigurationHash: Result.getOrThrow(canonicalHashV1Result(configuration)),
      }
      if (controllerPlanHash !== null)
        expect(Result.isFailure(captureQualificationRuntime(current, different))).toBe(true)
      expect(Result.isFailure(captureQualificationRuntime(configuration, registered))).toBe(true)
    }
  })

  test('keeps strategy and controller identities independent of stale historical settings', async () => {
    const environment = new Map(runtimeEnvironment)
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(loadActiveStrategyProtocol())))
    environment.set('BAYN_PROVENANCE_MODE', 'development')
    environment.set('BAYN_STRATEGY_BEHAVIOR_HASH', activeStrategyBehaviorHash)
    environment.set('BAYN_STRATEGY_PARAMETER_HASH', parameterHash)
    const baseline = await Effect.runPromise(provideEnvironment(loadApplicationPlan, environment))
    for (const suffix of [
      'SNAPSHOT_ID',
      'PUBLICATION_ASOF',
      'CALENDAR_VERSION',
      'DATA_START',
      'DATA_END',
      'LOOKBACK_START',
      'EVALUATION_START',
      'EVALUATION_END',
    ])
      environment.set(`BAYN_SIGNAL_${suffix}`, 'not-a-live-runtime-input')
    const stale = await Effect.runPromise(provideEnvironment(loadApplicationPlan, environment))

    expect(stale.parameterHash).toBe(parameterHash)
    expect(stale.parameterHash).toBe(baseline.parameterHash)
    expect(stale.strategyProtocolHash).toBe(baseline.strategyProtocolHash)
    const firstController = Result.getOrThrow(executionControllerConfig(baseline))
    expect(firstController.planHash).toBe(executionControllerPlanHash)
    expect(Result.getOrThrow(executionControllerConfig(stale))).toEqual(firstController)
  })

  test('a configured Kafka adapter requires identity and clock policy', async () => {
    const environment = new Map(runtimeEnvironment)
    const archive = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), environment))
    expect(archive.kafka).toBeUndefined()
    environment.set('BAYN_KAFKA_BROKERS', 'one:9092,two:9092')
    const missing = await Effect.runPromise(Effect.result(provideEnvironment(loadConfig(buildMetadata), environment)))
    expect(Result.isFailure(missing)).toBe(true)
    environment.set('BAYN_KAFKA_BROKERS', 'one:9092,two:9092')
    environment.set('BAYN_KAFKA_USERNAME', 'bayn-market-data')
    environment.set('BAYN_KAFKA_PASSWORD', 'never-print-kafka-secret')
    environment.set('BAYN_KAFKA_TIMESTAMP_POLICY', 'dorvud.producer-clock.v1')
    const streaming = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), environment))
    expect(streaming.kafka?.brokers).toEqual(['one:9092', 'two:9092'])
    expect(streaming.kafka?.bootstrapTimeoutMs).toBe(300000)
    expect(streaming.kafka?.technicalFeaturesTopic).toBeUndefined()
    expect(streaming.kafka?.webullBarsTopic).toBeUndefined()
    expect(streaming.kafka?.taSignalsTopic).toBeUndefined()
    environment.set('BAYN_KAFKA_TECHNICAL_FEATURES_TOPIC', 'torghut.technical-features.v1')
    environment.set('BAYN_KAFKA_WEBULL_BARS_TOPIC', 'dorvud.webull.raw.v1')
    environment.set('BAYN_KAFKA_TA_SIGNALS_TOPIC', 'torghut.ta.signals.v1')
    const technical = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), environment))
    expect(technical.kafka?.technicalFeaturesTopic).toBe('torghut.technical-features.v1')
    expect(technical.kafka?.webullBarsTopic).toBe('dorvud.webull.raw.v1')
    expect(technical.kafka?.taSignalsTopic).toBe('torghut.ta.signals.v1')
    expect(JSON.stringify(streaming.kafka)).not.toContain('never-print-kafka-secret')
    for (const unsupportedDeadline of ['1', '120000', '300001']) {
      environment.set('BAYN_KAFKA_BOOTSTRAP_TIMEOUT_MS', unsupportedDeadline)
      expect(
        Result.isFailure(
          await Effect.runPromise(Effect.result(provideEnvironment(loadConfig(buildMetadata), environment))),
        ),
      ).toBe(true)
    }
  })
  test('decodes the canonical autonomous account binding into the read-only runtime contract', async () => {
    const config = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), runtimeEnvironment))

    expect(config).toMatchObject({
      runtimeMode: 'AutonomousService',
      expectedExecutionControllerPlanHash,
      execution: {
        brokerAccess: BrokerAccess.ReadOnly,
        capitalAuthority: { _tag: CapitalAuthorityKind.None },
      },
    })
    expect(
      JSON.stringify(config, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)),
    ).not.toContain('sandbox-secret')
  })

  test('loads the canonical capital activation request', async () => {
    const environment = new Map(runtimeEnvironment)
    environment.set('BAYN_CAPITAL_ACTIVATION_REQUEST', '{"request":"canonical"}')
    environment.set('BAYN_RESEARCH_CAPITAL_BUILD_LINEAGE', '{"lineage":"canonical"}')

    const config = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), environment))

    expect(config.capitalActivationRequestJson).toBe('{"request":"canonical"}')
    expect(config.researchCapitalBuildLineageJson).toBe('{"lineage":"canonical"}')
  })

  test('maps canonical sandbox and live capital configuration into the account-neutral policy', async () => {
    const sandboxEnvironment = new Map(runtimeEnvironment)
    sandboxEnvironment.set('BAYN_BROKER_ACCESS', BrokerAccess.Mutation)
    sandboxEnvironment.set('BAYN_CAPITAL_AUTHORITY', CapitalAuthoritySelection.Granted)

    const sandbox = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), sandboxEnvironment))
    expect(sandbox.execution).toMatchObject({
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: { _tag: CapitalAuthorityKind.Granted, authorityGenerationHash },
    })

    const liveEnvironment = new Map(sandboxEnvironment)
    liveEnvironment.set('BAYN_BROKER_ENVIRONMENT', BrokerEnvironment.Live)
    liveEnvironment.set('BAYN_ALPACA_BASE_URL', alpacaLiveBaseUrl)
    liveEnvironment.set('BAYN_PERSISTED_CAPITAL_GRANT_HASH', persistedCapitalGrantHash)

    const live = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), liveEnvironment))
    expect(live.execution).toMatchObject({
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: {
        _tag: CapitalAuthorityKind.Granted,
        authorityGenerationHash,
        persistedGrantHash: persistedCapitalGrantHash,
      },
    })
  })

  test('returns a typed startup error when a live broker lacks its persisted capital grant', async () => {
    const environment = new Map(runtimeEnvironment)
    environment.set('BAYN_BROKER_ACCESS', BrokerAccess.Mutation)
    environment.set('BAYN_CAPITAL_AUTHORITY', CapitalAuthoritySelection.Granted)
    environment.set('BAYN_BROKER_ENVIRONMENT', BrokerEnvironment.Live)
    environment.set('BAYN_ALPACA_BASE_URL', alpacaLiveBaseUrl)
    environment.delete('BAYN_PERSISTED_CAPITAL_GRANT_HASH')

    const failure = await Effect.runPromise(Effect.flip(provideEnvironment(loadConfig(buildMetadata), environment)))

    expect(failure).toMatchObject({
      component: 'config',
      operation: 'execution-authority',
      retryable: false,
      cause: {
        _tag: 'InvalidExecutionPolicy',
        cause: { _tag: 'PersistedCapitalGrantRequired', environment: BrokerEnvironment.Live },
      },
    })
  })

  test('loads opt-in native arrival capture and optional UTC end boundary without altering qualification or controller hashes', async () => {
    const baseline = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), runtimeEnvironment))
    expect(baseline.nativeArrivalCapture).toBe(false)
    expect(baseline.nativeArrivalCaptureUntil).toBeUndefined()

    const withoutKafka = new Map(runtimeEnvironment).set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')
    const missingKafkaFailure = await Effect.runPromise(
      Effect.flip(provideEnvironment(loadConfig(buildMetadata), withoutKafka)),
    )
    expect(missingKafkaFailure).toMatchObject({
      component: 'config',
      operation: 'market-data',
      retryable: false,
      cause: { _tag: 'NativeArrivalCaptureRequiresKafka' },
    })

    const untilWithoutCapture = new Map(runtimeEnvironment).set(
      'BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL',
      '2026-12-09T21:15:00.000Z',
    )
    const missingCaptureFailure = await Effect.runPromise(
      Effect.flip(provideEnvironment(loadConfig(buildMetadata), untilWithoutCapture)),
    )
    expect(missingCaptureFailure).toMatchObject({
      component: 'config',
      operation: 'market-data',
      retryable: false,
      cause: { _tag: 'NativeArrivalCaptureUntilRequiresCapture' },
    })

    const invalidBoolean = new Map(runtimeEnvironment).set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'maybe')
    expect(
      Result.isFailure(
        await Effect.runPromise(Effect.result(provideEnvironment(loadConfig(buildMetadata), invalidBoolean))),
      ),
    ).toBe(true)

    const streaming = new Map(runtimeEnvironment)
    streaming.set('BAYN_POSTGRES_URL', postgresUrl)
    streaming.set('BAYN_KAFKA_BROKERS', 'one:9092')
    streaming.set('BAYN_KAFKA_USERNAME', 'bayn-market-data')
    streaming.set('BAYN_KAFKA_PASSWORD', 'never-print-kafka-secret')
    streaming.set('BAYN_KAFKA_TIMESTAMP_POLICY', 'dorvud.producer-clock.v1')
    const disabledStreaming = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), streaming))
    expect(disabledStreaming.nativeArrivalCapture).toBe(false)
    expect(disabledStreaming.nativeArrivalCaptureUntil).toBeUndefined()

    const disabledWithUntil = new Map(streaming).set('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL', '2026-12-09T21:15:00.000Z')
    expect(
      await Effect.runPromise(Effect.flip(provideEnvironment(loadConfig(buildMetadata), disabledWithUntil))),
    ).toMatchObject({
      component: 'config',
      operation: 'market-data',
      retryable: false,
      cause: { _tag: 'NativeArrivalCaptureUntilRequiresCapture' },
    })

    const enabledStreaming = await Effect.runPromise(
      provideEnvironment(loadConfig(buildMetadata), new Map(streaming).set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')),
    )
    expect(enabledStreaming.nativeArrivalCapture).toBe(true)
    expect(enabledStreaming.nativeArrivalCaptureUntil).toBeUndefined()

    const emptyUntil = await Effect.runPromise(
      provideEnvironment(
        loadConfig(buildMetadata),
        new Map(streaming).set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true').set('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL', ''),
      ),
    )
    expect(emptyUntil.nativeArrivalCapture).toBe(true)
    expect(emptyUntil.nativeArrivalCaptureUntil).toBeUndefined()

    const until = '2026-12-09T21:15:00.000Z'
    const untilMs = Date.parse(until)
    for (const invalidUntil of [
      ' ',
      '2026-12-09',
      '2026-12-09T21:15:00Z',
      '2026-12-09T21:15:00.000+00:00',
      '2026-12-09T21:15:00.000-05:00',
      '2026-02-30T21:15:00.000Z',
      'not-a-timestamp',
    ]) {
      const invalidEnv = new Map(streaming)
        .set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')
        .set('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL', invalidUntil)
      expect(
        Result.isFailure(
          await Effect.runPromise(Effect.result(provideEnvironment(loadConfig(buildMetadata), invalidEnv))),
        ),
      ).toBe(true)
    }

    const boundedStreaming = await Effect.runPromise(
      provideEnvironment(
        loadConfig(buildMetadata),
        new Map(streaming).set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true').set('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL', until),
      ),
    )
    expect(boundedStreaming.nativeArrivalCapture).toBe(true)
    expect(boundedStreaming.nativeArrivalCaptureUntil).toBe(until)

    const protocol = Result.getOrThrow(loadSharedJevProtocol())
    expect(qualificationRuntime(enabledStreaming, protocol)).toEqual(qualificationRuntime(disabledStreaming, protocol))
    expect(qualificationRuntime(boundedStreaming, protocol)).toEqual(qualificationRuntime(disabledStreaming, protocol))
    const makePlan = (config: typeof disabledStreaming) =>
      makeApplicationPlan({
        config,
        parameterHash: buildMetadata.strategyParameterHash,
        strategy: {} as never,
        strategyProtocolHash: '7'.repeat(64),
      })
    expect(Result.getOrThrow(executionControllerConfig(makePlan(boundedStreaming)))).toEqual(
      Result.getOrThrow(executionControllerConfig(makePlan(disabledStreaming))),
    )
    const serialized = JSON.stringify(boundedStreaming, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    )
    expect(serialized).not.toContain('never-print-kafka-secret')
    expect(serialized).not.toContain('postgres-secret-must-remain-redacted')

    expect(selectWorkerNativeArrivalCapture(disabledStreaming, untilMs - 1)).toBeUndefined()
    expect(selectWorkerNativeArrivalCapture(enabledStreaming, untilMs + 60_000)).toEqual({
      database: enabledStreaming,
      build: enabledStreaming.build,
    })
    expect(selectWorkerNativeArrivalCapture(boundedStreaming, untilMs - 1)).toEqual({
      database: boundedStreaming,
      build: boundedStreaming.build,
      until,
    })
    expect(selectWorkerNativeArrivalCapture(boundedStreaming, untilMs)).toBeUndefined()
    expect(selectWorkerNativeArrivalCapture(boundedStreaming, untilMs + 1)).toBeUndefined()

    const kafka = enabledStreaming.kafka
    if (kafka === undefined) throw new Error('Expected configured Kafka market data')
    const defaultWorker = projectionWorkerOptions(
      kafka,
      nativeArrivalEpochFixture.sources,
      enabledStreaming.build.sourceRevision,
    )
    expect(defaultWorker.nativeArrivalCapture).toBeUndefined()
    const capturingWorker = projectionWorkerOptions(
      kafka,
      nativeArrivalEpochFixture.sources,
      enabledStreaming.build.sourceRevision,
      { database: enabledStreaming, build: enabledStreaming.build },
    )
    expect(capturingWorker.nativeArrivalCapture).toEqual({
      build: enabledStreaming.build,
      database: {
        operationTimeoutMs: enabledStreaming.operationTimeoutMs,
        postgres: {
          url: postgresUrl,
          tls: enabledStreaming.postgres.tls,
          caPath: enabledStreaming.postgres.caPath,
        },
      },
    })
    const boundedWorker = projectionWorkerOptions(
      kafka,
      nativeArrivalEpochFixture.sources,
      boundedStreaming.build.sourceRevision,
      selectWorkerNativeArrivalCapture(boundedStreaming, untilMs - 1),
    )
    expect(boundedWorker.nativeArrivalCapture).toEqual({
      build: boundedStreaming.build,
      until,
      database: {
        operationTimeoutMs: boundedStreaming.operationTimeoutMs,
        postgres: {
          url: postgresUrl,
          tls: boundedStreaming.postgres.tls,
          caPath: boundedStreaming.postgres.caPath,
        },
      },
    })
    const expiredWorker = projectionWorkerOptions(
      kafka,
      nativeArrivalEpochFixture.sources,
      boundedStreaming.build.sourceRevision,
      selectWorkerNativeArrivalCapture(boundedStreaming, untilMs),
    )
    expect(expiredWorker.nativeArrivalCapture).toBeUndefined()
  })

  test('loads bounded multi-window native arrival capture schedule without altering qualification or controller hashes', async () => {
    const streaming = new Map(runtimeEnvironment)
    streaming.set('BAYN_POSTGRES_URL', postgresUrl)
    streaming.set('BAYN_KAFKA_BROKERS', 'one:9092')
    streaming.set('BAYN_KAFKA_USERNAME', 'bayn-market-data')
    streaming.set('BAYN_KAFKA_PASSWORD', 'never-print-kafka-secret')
    streaming.set('BAYN_KAFKA_TIMESTAMP_POLICY', 'dorvud.producer-clock.v1')

    const windowsRaw = [
      '2026-12-10T06:00:00.000Z/2026-12-10T22:05:00.000Z',
      '2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z',
      '2026-12-24T12:45:00.000Z/2026-12-24T22:05:00.000Z',
    ].join(', ')

    // Fails closed without BAYN_NATIVE_ARRIVAL_CAPTURE=true.
    expect(
      await Effect.runPromise(
        Effect.flip(
          provideEnvironment(
            loadConfig(buildMetadata),
            new Map(streaming).set('BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS', windowsRaw),
          ),
        ),
      ),
    ).toMatchObject({
      component: 'config',
      operation: 'market-data',
      retryable: false,
      cause: { _tag: 'NativeArrivalCaptureWindowsRequiresCapture' },
    })

    // Fails closed when both UNTIL and WINDOWS are configured.
    expect(
      await Effect.runPromise(
        Effect.flip(
          provideEnvironment(
            loadConfig(buildMetadata),
            new Map(streaming)
              .set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')
              .set('BAYN_NATIVE_ARRIVAL_CAPTURE_UNTIL', '2026-12-10T22:05:00.000Z')
              .set('BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS', windowsRaw),
          ),
        ),
      ),
    ).toMatchObject({
      component: 'config',
      operation: 'market-data',
      retryable: false,
      cause: { _tag: 'NativeArrivalCaptureBoundaryConflict' },
    })

    // Fails closed on continuous >24h windows, overlapping windows, or malformed input.
    for (const invalidWindows of [
      ' ',
      '2026-12-14T12:45:00.000Z/2027-01-12T22:05:00.000Z',
      '2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z,2026-12-14T22:05:00.000Z/2026-12-15T22:05:00.000Z',
      '2026-12-15T12:45:00.000Z/2026-12-15T22:05:00.000Z,2026-12-14T12:45:00.000Z/2026-12-14T22:05:00.000Z',
    ]) {
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.result(
              provideEnvironment(
                loadConfig(buildMetadata),
                new Map(streaming)
                  .set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')
                  .set('BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS', invalidWindows),
              ),
            ),
          ),
        ),
      ).toBe(true)
    }

    const disabledStreaming = await Effect.runPromise(provideEnvironment(loadConfig(buildMetadata), streaming))
    const scheduledStreaming = await Effect.runPromise(
      provideEnvironment(
        loadConfig(buildMetadata),
        new Map(streaming)
          .set('BAYN_NATIVE_ARRIVAL_CAPTURE', 'true')
          .set('BAYN_NATIVE_ARRIVAL_CAPTURE_WINDOWS', windowsRaw),
      ),
    )
    expect(scheduledStreaming.nativeArrivalCapture).toBe(true)
    expect(scheduledStreaming.nativeArrivalCaptureUntil).toBeUndefined()
    const expectedWindows = [
      { startAt: '2026-12-10T06:00:00.000Z', until: '2026-12-10T22:05:00.000Z' },
      { startAt: '2026-12-14T12:45:00.000Z', until: '2026-12-14T22:05:00.000Z' },
      { startAt: '2026-12-24T12:45:00.000Z', until: '2026-12-24T22:05:00.000Z' },
    ]
    expect(scheduledStreaming.nativeArrivalCaptureWindows).toEqual(expectedWindows)

    const protocol = Result.getOrThrow(loadSharedJevProtocol())
    expect(qualificationRuntime(scheduledStreaming, protocol)).toEqual(
      qualificationRuntime(disabledStreaming, protocol),
    )
    const makePlan = (config: typeof disabledStreaming) =>
      makeApplicationPlan({
        config,
        parameterHash: buildMetadata.strategyParameterHash,
        strategy: {} as never,
        strategyProtocolHash: '7'.repeat(64),
      })
    expect(Result.getOrThrow(executionControllerConfig(makePlan(scheduledStreaming)))).toEqual(
      Result.getOrThrow(executionControllerConfig(makePlan(disabledStreaming))),
    )

    // Pre-window, active, overnight/holiday gap, and post-final-window selection.
    expect(selectWorkerNativeArrivalCapture(scheduledStreaming, Date.parse('2026-12-11T12:00:00.000Z'))).toEqual({
      database: scheduledStreaming,
      build: scheduledStreaming.build,
      windows: expectedWindows,
    })
    expect(selectWorkerNativeArrivalCapture(scheduledStreaming, Date.parse('2026-12-24T22:04:59.999Z'))).toEqual({
      database: scheduledStreaming,
      build: scheduledStreaming.build,
      windows: expectedWindows,
    })
    expect(selectWorkerNativeArrivalCapture(scheduledStreaming, Date.parse('2026-12-24T22:05:00.000Z'))).toBeUndefined()
    expect(selectWorkerNativeArrivalCapture(scheduledStreaming, Date.parse('2026-12-25T15:00:00.000Z'))).toBeUndefined()

    const kafka = scheduledStreaming.kafka
    if (kafka === undefined) throw new Error('Expected configured Kafka market data')
    const scheduledWorker = projectionWorkerOptions(
      kafka,
      nativeArrivalEpochFixture.sources,
      scheduledStreaming.build.sourceRevision,
      selectWorkerNativeArrivalCapture(scheduledStreaming, Date.parse('2026-12-11T12:00:00.000Z')),
    )
    expect(scheduledWorker.nativeArrivalCapture?.windows).toEqual(scheduledStreaming.nativeArrivalCaptureWindows)
    expect(scheduledWorker.nativeArrivalCapture?.until).toBeUndefined()
  })
})
