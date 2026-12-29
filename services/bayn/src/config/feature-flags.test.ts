import { describe, expect, test } from 'bun:test'
import { ConfigProvider, Effect, Redacted, Result } from 'effect'

import { BrokerProvider, alpacaSandboxBaseUrl } from '../broker/connection'
import { BrokerEnvironment } from '../broker/identity'
import type { EmbeddedBuildMetadata } from '../build'
import { BrokerAccess } from '../execution/authority'
import { CapitalAuthoritySelection } from '../execution/configuration'
import { loadConfig } from './load'
import {
  defaultFeatureFlagsRuntimeConfig,
  type FeatureFlagsRuntimeConfig,
  type ParsedRuntimeConfig,
  type RuntimeConfigResolutionFailure,
} from './model'
import { resolveRuntimeConfig } from './resolution'

const sourceRevision = 'a'.repeat(40)
const imageRepository = 'registry.ide-newton.ts.net/lab/bayn'
const imageDigest = `sha256:${'b'.repeat(64)}`
const authorityGenerationHash = '1'.repeat(64)
const alpacaAccountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const buildMetadata: EmbeddedBuildMetadata = {
  sourceRevision,
  imageRepository,
  strategyBehaviorHash: 'c'.repeat(64),
  strategyParameterHash: 'd'.repeat(64),
}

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
    password: Redacted.make('clickhouse-secret'),
  },
  postgres: {
    url: Redacted.make('postgresql://bayn:secret@postgres.test:5432/bayn'),
    tls: true,
    caPath: '/var/run/secrets/bayn/postgres/ca.crt',
  },
  tigerBeetle: {
    clusterId: 2001n,
    replicaAddresses: ['tigerbeetle.test:3000'],
    ledger: 7001,
  },
}

const baseEnvironment: Record<string, string> = {
  BAYN_CODE_REVISION: sourceRevision,
  BAYN_IMAGE_REPOSITORY: imageRepository,
  BAYN_IMAGE_DIGEST: imageDigest,
  BAYN_STRATEGY_BEHAVIOR_HASH: buildMetadata.strategyBehaviorHash,
  BAYN_STRATEGY_PARAMETER_HASH: buildMetadata.strategyParameterHash,
  BAYN_AUTHORITY_GENERATION_HASH: authorityGenerationHash,
  BAYN_ALPACA_ACCOUNT_ID: alpacaAccountId,
  BAYN_ALPACA_KEY_ID: 'sandbox-key',
  BAYN_ALPACA_SECRET_KEY: 'sandbox-secret',
  BAYN_CLICKHOUSE_URL: 'http://clickhouse.test:8123',
  BAYN_CLICKHOUSE_USERNAME: 'bayn',
  BAYN_CLICKHOUSE_PASSWORD: 'secret',
  BAYN_POSTGRES_URL: 'postgresql://bayn:secret@postgres.test:5432/bayn',
  BAYN_TIGERBEETLE_ADDRESSES: 'tigerbeetle.test:3000',
}

const loadWithEnv = (overrides: Record<string, string> = {}) =>
  Effect.runPromise(
    Effect.result(
      loadConfig(buildMetadata).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...baseEnvironment, ...overrides }),
        ),
      ),
    ),
  )

const resolveWithFeatureFlags = (featureFlags: FeatureFlagsRuntimeConfig | undefined) =>
  resolveRuntimeConfig({
    parsed: featureFlags === undefined ? baseParsedConfig : { ...baseParsedConfig, featureFlags },
    embeddedBuildMetadata: buildMetadata,
  })

describe('feature flags runtime configuration', () => {
  test('defaults to disabled when omitted from ParsedRuntimeConfig and environment', async () => {
    const resolved = Result.getOrThrow(resolveWithFeatureFlags(undefined))
    expect(resolved.featureFlags).toEqual(defaultFeatureFlagsRuntimeConfig)

    const loaded = Result.getOrThrow(await loadWithEnv())
    expect(loaded.featureFlags).toEqual({
      enabled: false,
      url: undefined,
      timeoutMs: 500,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 15_000,
    })
  })

  test('resolves disabled configuration with a valid http(s) URL and trims trailing slashes', async () => {
    const loaded = Result.getOrThrow(
      await loadWithEnv({
        BAYN_FEATURE_FLAGS_ENABLED: 'false',
        BAYN_FEATURE_FLAGS_URL: 'http://feature-flags.feature-flags.svc.cluster.local:8013/',
      }),
    )

    expect(loaded.featureFlags).toEqual({
      enabled: false,
      url: 'http://feature-flags.feature-flags.svc.cluster.local:8013',
      timeoutMs: 500,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 15_000,
    })
  })

  test('resolves valid enabled http and https configurations with custom tuning', async () => {
    const httpLoaded = Result.getOrThrow(
      await loadWithEnv({
        BAYN_FEATURE_FLAGS_ENABLED: 'true',
        BAYN_FEATURE_FLAGS_URL: 'http://feature-flags.feature-flags.svc.cluster.local:8013',
        BAYN_FEATURE_FLAGS_TIMEOUT_MS: '750',
        BAYN_FEATURE_FLAGS_NAMESPACE: 'default',
        BAYN_FEATURE_FLAGS_ENTITY_ID: 'bayn-execution-controller',
        BAYN_FEATURE_FLAGS_CACHE_TTL_MS: '30000',
      }),
    )
    expect(httpLoaded.featureFlags).toEqual({
      enabled: true,
      url: 'http://feature-flags.feature-flags.svc.cluster.local:8013',
      timeoutMs: 750,
      namespaceKey: 'default',
      entityId: 'bayn-execution-controller',
      cacheTtlMs: 30_000,
    })

    const httpsLoaded = Result.getOrThrow(
      await loadWithEnv({
        BAYN_FEATURE_FLAGS_ENABLED: 'true',
        BAYN_FEATURE_FLAGS_URL: 'https://flags.internal.example:8443/flipt///',
        BAYN_FEATURE_FLAGS_CACHE_TTL_MS: '0',
      }),
    )
    expect(httpsLoaded.featureFlags).toEqual({
      enabled: true,
      url: 'https://flags.internal.example:8443/flipt',
      timeoutMs: 500,
      namespaceKey: 'default',
      entityId: 'bayn',
      cacheTtlMs: 0,
    })
  })

  test('fails cleanly with FeatureFlagsUrlRequired when enabled is true and url is undefined', async () => {
    const pureResult = resolveWithFeatureFlags({
      ...defaultFeatureFlagsRuntimeConfig,
      enabled: true,
      url: undefined,
    })
    expect(pureResult).toEqual(Result.fail({ _tag: 'FeatureFlagsUrlRequired' }))

    const envResult = await loadWithEnv({ BAYN_FEATURE_FLAGS_ENABLED: 'true' })
    expect(Result.isFailure(envResult)).toBe(true)
    if (Result.isFailure(envResult)) {
      expect(envResult.failure).toMatchObject({
        component: 'config',
        operation: 'feature-flags',
        retryable: false,
        cause: { _tag: 'FeatureFlagsUrlRequired' },
      })
    }
  })

  test.each([
    ['not-a-url', 'INVALID_URL'],
    ['ftp://feature-flags.internal:8013', 'HTTP_OR_HTTPS_REQUIRED'],
    ['http://user:secret@feature-flags.internal:8013', 'CREDENTIALS_FORBIDDEN'],
    ['http://feature-flags.internal:8013?debug=1', 'QUERY_OR_HASH_FORBIDDEN'],
    ['https://feature-flags.internal:8013#frag', 'QUERY_OR_HASH_FORBIDDEN'],
  ] as const)(
    'rejects invalid feature flags URL %s (%s) whether enabled or disabled',
    async (badUrl, expectedReason) => {
      for (const enabled of [false, true]) {
        const expected: RuntimeConfigResolutionFailure = {
          _tag: 'InvalidFeatureFlagsUrl',
          value: badUrl,
          reason: expectedReason,
        }
        expect(
          resolveWithFeatureFlags({
            ...defaultFeatureFlagsRuntimeConfig,
            enabled,
            url: badUrl,
          }),
        ).toEqual(Result.fail(expected))

        const envResult = await loadWithEnv({
          BAYN_FEATURE_FLAGS_ENABLED: String(enabled),
          BAYN_FEATURE_FLAGS_URL: badUrl,
        })
        expect(Result.isFailure(envResult)).toBe(true)
        if (Result.isFailure(envResult)) {
          expect(envResult.failure).toMatchObject({
            component: 'config',
            operation: 'feature-flags',
            retryable: false,
            cause: expected,
          })
          if (expectedReason === 'CREDENTIALS_FORBIDDEN') {
            expect(envResult.failure.message).not.toContain('secret')
          }
        }
      }
    },
  )

  test.each([
    ['BAYN_FEATURE_FLAGS_TIMEOUT_MS', '49'],
    ['BAYN_FEATURE_FLAGS_TIMEOUT_MS', '5001'],
    ['BAYN_FEATURE_FLAGS_CACHE_TTL_MS', '-1'],
    ['BAYN_FEATURE_FLAGS_CACHE_TTL_MS', '300001'],
    ['BAYN_FEATURE_FLAGS_NAMESPACE', '   '],
    ['BAYN_FEATURE_FLAGS_ENTITY_ID', '   '],
    ['BAYN_FEATURE_FLAGS_URL', '   '],
  ])('rejects out-of-range or blank %s=%j during config loading', async (key, value) => {
    const result = await loadWithEnv({ [key]: value })
    expect(Result.isFailure(result)).toBe(true)
  })
})
