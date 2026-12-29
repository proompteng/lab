import { Result, Schema } from 'effect'

import { decodeBrokerConnection, type BrokerConnection } from '../broker/connection'
import { EmbeddedBuildMetadataSchema, type EmbeddedBuildMetadata } from '../build'
import { BrokerAccess } from '../execution/authority'
import { CapitalAuthoritySelection, resolveExecutionPolicy, type ExecutionPolicy } from '../execution/configuration'
import { strictParseOptions as StrictParseOptions, UtcInstantSchema } from '../schemas'
import { validateNativeArrivalCaptureWindows } from '../market-data/streaming/native-arrival-schedule'
import {
  defaultFeatureFlagsRuntimeConfig,
  maximumFeatureFlagsCacheTtlMs,
  maximumFeatureFlagsTimeoutMs,
  minimumFeatureFlagsCacheTtlMs,
  minimumFeatureFlagsTimeoutMs,
  type AlpacaCredentialPresence,
  type AlpacaRuntimeConfig,
  type FeatureFlagsRuntimeConfig,
  type LoadedRuntimeConfig,
  type ParsedRuntimeConfig,
  type RuntimeBuildMetadata,
  type RuntimeConfigResolutionFailure,
  type RuntimeConfigResolutionInput,
} from './model'

const decodeEmbeddedBuildMetadata = Schema.decodeUnknownResult(EmbeddedBuildMetadataSchema, StrictParseOptions)

const fail = <A>(failure: RuntimeConfigResolutionFailure): Result.Result<A, RuntimeConfigResolutionFailure> =>
  Result.fail(failure)

const validateExecutionReconciliationTiming = (
  parsed: ParsedRuntimeConfig,
  execution: ExecutionPolicy,
  alpaca: AlpacaRuntimeConfig | undefined,
): Result.Result<void, RuntimeConfigResolutionFailure> => {
  const mutationCapable = execution.brokerAccess === BrokerAccess.Mutation
  if (!mutationCapable || alpaca === undefined) return Result.succeed(undefined)
  const reconciliationPassTimeoutMs = parsed.operationTimeoutMs
  const priorReconciliationTailTimeoutMs = reconciliationPassTimeoutMs
  const requiredFreshnessWindowMs =
    BigInt(alpaca.reconciliationIntervalMs) +
    BigInt(priorReconciliationTailTimeoutMs) +
    BigInt(reconciliationPassTimeoutMs)
  if (requiredFreshnessWindowMs < BigInt(parsed.reconciliationStaleThresholdMs)) {
    return Result.succeed(undefined)
  }
  return fail({
    _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold',
    reconciliationIntervalMs: alpaca.reconciliationIntervalMs,
    priorReconciliationTailTimeoutMs,
    reconciliationPassTimeoutMs,
    reconciliationStaleThresholdMs: parsed.reconciliationStaleThresholdMs,
  })
}

const credentialPresence = (parsed: ParsedRuntimeConfig): AlpacaCredentialPresence => ({
  accountId: parsed.configuredAlpaca.accountId !== undefined,
  keyId: parsed.configuredAlpaca.key !== undefined,
  secretKey: parsed.configuredAlpaca.secret !== undefined,
})

const configuredCredentialCount = (presence: AlpacaCredentialPresence): number =>
  Number(presence.accountId) + Number(presence.keyId) + Number(presence.secretKey)

const decodeAlpaca = (
  parsed: ParsedRuntimeConfig,
): Result.Result<AlpacaRuntimeConfig | undefined, RuntimeConfigResolutionFailure> => {
  const configured = credentialPresence(parsed)
  const count = configuredCredentialCount(configured)
  if (count === 0) return fail({ _tag: 'MissingAlpacaCredentials' })
  if (count !== 3) return fail({ _tag: 'IncompleteAlpacaCredentials', configured })

  const accountId = parsed.configuredAlpaca.accountId
  const key = parsed.configuredAlpaca.key
  const secret = parsed.configuredAlpaca.secret
  if (accountId === undefined || key === undefined || secret === undefined) {
    return fail({ _tag: 'IncompleteAlpacaCredentials', configured })
  }
  const decoded = decodeBrokerConnection({
    provider: parsed.configuredAlpaca.provider,
    environment: parsed.configuredAlpaca.environment,
    baseUrl: parsed.configuredAlpaca.baseUrl,
    expectedAccountId: accountId,
    key,
    secret,
    proxyUrl: parsed.configuredAlpaca.proxyUrl,
    operationTimeoutMs: parsed.operationTimeoutMs,
    retryAttempts: parsed.configuredAlpaca.retryAttempts,
  })
  return Result.isFailure(decoded)
    ? fail({ _tag: 'InvalidBrokerConnection', cause: decoded.failure })
    : Result.succeed({
        ...decoded.success,
        authorityGenerationHash: parsed.authorityGenerationHash ?? decoded.success.identity.identityHash,
        reconciliationIntervalMs: parsed.configuredAlpaca.reconciliationIntervalMs,
      })
}

const resolvePolicy = (
  parsed: ParsedRuntimeConfig,
  alpaca: AlpacaRuntimeConfig | undefined,
): Result.Result<ExecutionPolicy, RuntimeConfigResolutionFailure> => {
  const policy = resolveExecutionPolicy({
    brokerIdentity: alpaca?.identity,
    brokerAccess: parsed.brokerAccess,
    capitalAuthority: parsed.capitalAuthority,
    authorityGenerationHash:
      parsed.capitalAuthority === CapitalAuthoritySelection.None ? undefined : parsed.authorityGenerationHash,
    persistedCapitalGrantHash: parsed.persistedCapitalGrantHash,
  })
  return Result.isFailure(policy)
    ? fail({ _tag: 'InvalidExecutionPolicy', cause: policy.failure })
    : Result.succeed(policy.success)
}

const validateProvenanceMode = (
  parsed: ParsedRuntimeConfig,
  embedded: EmbeddedBuildMetadata | undefined,
): Result.Result<void, RuntimeConfigResolutionFailure> => {
  if (parsed.provenanceMode === 'production' && embedded === undefined) {
    return fail({ _tag: 'ProductionProvenanceRequiresEmbeddedMetadata', provenanceMode: 'production' })
  }
  if (parsed.provenanceMode === 'development' && embedded !== undefined) {
    return fail({ _tag: 'EmbeddedMetadataRequiresProductionProvenance', provenanceMode: 'development' })
  }
  return Result.succeed(undefined)
}

const validatePostgresTls = (parsed: ParsedRuntimeConfig): Result.Result<void, RuntimeConfigResolutionFailure> =>
  parsed.provenanceMode === 'production' && !parsed.postgres.tls
    ? fail({ _tag: 'ProductionPostgresRequiresTls', postgresTls: false })
    : Result.succeed(undefined)

const validateNativeArrivalCapture = (
  parsed: ParsedRuntimeConfig,
): Result.Result<void, RuntimeConfigResolutionFailure> => {
  if (parsed.nativeArrivalCapture === true && parsed.kafka === undefined) {
    return fail({ _tag: 'NativeArrivalCaptureRequiresKafka' })
  }
  if (parsed.nativeArrivalCaptureUntil !== undefined && parsed.nativeArrivalCapture !== true) {
    return fail({ _tag: 'NativeArrivalCaptureUntilRequiresCapture' })
  }
  if (parsed.nativeArrivalCaptureWindows !== undefined && parsed.nativeArrivalCapture !== true) {
    return fail({ _tag: 'NativeArrivalCaptureWindowsRequiresCapture' })
  }
  if (parsed.nativeArrivalCaptureUntil !== undefined && parsed.nativeArrivalCaptureWindows !== undefined) {
    return fail({ _tag: 'NativeArrivalCaptureBoundaryConflict' })
  }
  if (
    parsed.nativeArrivalCaptureUntil !== undefined &&
    !Schema.is(UtcInstantSchema)(parsed.nativeArrivalCaptureUntil)
  ) {
    return fail({ _tag: 'InvalidNativeArrivalCaptureUntil', value: parsed.nativeArrivalCaptureUntil })
  }
  if (parsed.nativeArrivalCaptureWindows !== undefined) {
    const validated = validateNativeArrivalCaptureWindows(parsed.nativeArrivalCaptureWindows)
    if (Result.isFailure(validated)) {
      return fail({ _tag: 'InvalidNativeArrivalCaptureWindows', message: validated.failure })
    }
  }
  return Result.succeed(undefined)
}

const validateFeatureFlags = (
  parsed: ParsedRuntimeConfig,
): Result.Result<FeatureFlagsRuntimeConfig, RuntimeConfigResolutionFailure> => {
  const raw = parsed.featureFlags ?? defaultFeatureFlagsRuntimeConfig
  if (
    !Number.isInteger(raw.timeoutMs) ||
    raw.timeoutMs < minimumFeatureFlagsTimeoutMs ||
    raw.timeoutMs > maximumFeatureFlagsTimeoutMs
  ) {
    return fail({
      _tag: 'InvalidFeatureFlagsConfiguration',
      field: 'timeoutMs',
      message: `BAYN_FEATURE_FLAGS_TIMEOUT_MS must be an integer between ${minimumFeatureFlagsTimeoutMs.toString()} and ${maximumFeatureFlagsTimeoutMs.toString()}`,
    })
  }
  if (
    !Number.isInteger(raw.cacheTtlMs) ||
    raw.cacheTtlMs < minimumFeatureFlagsCacheTtlMs ||
    raw.cacheTtlMs > maximumFeatureFlagsCacheTtlMs
  ) {
    return fail({
      _tag: 'InvalidFeatureFlagsConfiguration',
      field: 'cacheTtlMs',
      message: `BAYN_FEATURE_FLAGS_CACHE_TTL_MS must be an integer between ${minimumFeatureFlagsCacheTtlMs.toString()} and ${maximumFeatureFlagsCacheTtlMs.toString()}`,
    })
  }
  const namespaceKey = raw.namespaceKey.trim()
  if (namespaceKey.length === 0) {
    return fail({
      _tag: 'InvalidFeatureFlagsConfiguration',
      field: 'namespaceKey',
      message: 'BAYN_FEATURE_FLAGS_NAMESPACE must be a non-empty string',
    })
  }
  const entityId = raw.entityId.trim()
  if (entityId.length === 0) {
    return fail({
      _tag: 'InvalidFeatureFlagsConfiguration',
      field: 'entityId',
      message: 'BAYN_FEATURE_FLAGS_ENTITY_ID must be a non-empty string',
    })
  }
  let normalizedUrl: string | undefined
  if (raw.url === undefined) {
    if (raw.enabled) {
      return fail({ _tag: 'FeatureFlagsUrlRequired' })
    }
    normalizedUrl = undefined
  } else {
    const trimmedUrl = raw.url.trim()
    if (trimmedUrl.length === 0) {
      return fail({ _tag: 'InvalidFeatureFlagsUrl', value: raw.url, reason: 'INVALID_URL' })
    }
    const parsedUrl = Result.try({
      try: () => new URL(trimmedUrl),
      catch: () => 'INVALID_URL' as const,
    })
    if (Result.isFailure(parsedUrl)) {
      return fail({ _tag: 'InvalidFeatureFlagsUrl', value: raw.url, reason: 'INVALID_URL' })
    }
    if (parsedUrl.success.protocol !== 'http:' && parsedUrl.success.protocol !== 'https:') {
      return fail({ _tag: 'InvalidFeatureFlagsUrl', value: raw.url, reason: 'HTTP_OR_HTTPS_REQUIRED' })
    }
    if (parsedUrl.success.username !== '' || parsedUrl.success.password !== '') {
      return fail({ _tag: 'InvalidFeatureFlagsUrl', value: raw.url, reason: 'CREDENTIALS_FORBIDDEN' })
    }
    if (parsedUrl.success.search !== '' || parsedUrl.success.hash !== '') {
      return fail({ _tag: 'InvalidFeatureFlagsUrl', value: raw.url, reason: 'QUERY_OR_HASH_FORBIDDEN' })
    }
    normalizedUrl = trimmedUrl.replace(/\/+$/, '')
  }
  return Result.succeed({
    enabled: raw.enabled,
    url: normalizedUrl,
    timeoutMs: raw.timeoutMs,
    namespaceKey,
    entityId,
    cacheTtlMs: raw.cacheTtlMs,
  })
}

const runtimeBuildMetadata = (
  parsed: ParsedRuntimeConfig,
  embedded: EmbeddedBuildMetadata | undefined,
): Result.Result<RuntimeBuildMetadata, RuntimeConfigResolutionFailure> => {
  if (embedded === undefined) {
    return Result.succeed({
      ...parsed.configuredBuild,
      verification: 'development-configured',
    })
  }
  const decoded = decodeEmbeddedBuildMetadata(embedded)
  if (Result.isFailure(decoded)) return fail({ _tag: 'InvalidEmbeddedBuildMetadata', cause: decoded.failure })
  const verified = decoded.success
  if (parsed.configuredBuild.sourceRevision !== verified.sourceRevision) {
    return fail({
      _tag: 'SourceRevisionMismatch',
      configuredSourceRevision: parsed.configuredBuild.sourceRevision,
      embeddedSourceRevision: verified.sourceRevision,
    })
  }
  if (parsed.configuredBuild.imageRepository !== verified.imageRepository) {
    return fail({
      _tag: 'ImageRepositoryMismatch',
      configuredImageRepository: parsed.configuredBuild.imageRepository,
      embeddedImageRepository: verified.imageRepository,
    })
  }
  if (parsed.configuredBuild.strategyBehaviorHash !== verified.strategyBehaviorHash) {
    return fail({
      _tag: 'StrategyBehaviorHashMismatch',
      configuredStrategyBehaviorHash: parsed.configuredBuild.strategyBehaviorHash,
      embeddedStrategyBehaviorHash: verified.strategyBehaviorHash,
    })
  }
  if (parsed.configuredBuild.strategyParameterHash !== verified.strategyParameterHash) {
    return fail({
      _tag: 'StrategyParameterHashMismatch',
      configuredStrategyParameterHash: parsed.configuredBuild.strategyParameterHash,
      embeddedStrategyParameterHash: verified.strategyParameterHash,
    })
  }
  return Result.succeed({
    ...verified,
    imageDigest: parsed.configuredBuild.imageDigest,
    verification: 'embedded',
  })
}

const baseConfig = (
  parsed: ParsedRuntimeConfig,
  execution: ExecutionPolicy,
  build: RuntimeBuildMetadata,
  alpaca: AlpacaRuntimeConfig | undefined,
  featureFlags: FeatureFlagsRuntimeConfig,
) => ({
  host: parsed.host,
  port: parsed.port,
  capitalActivationRequestJson: parsed.capitalActivationRequestJson,
  researchCapitalBuildLineageJson: parsed.researchCapitalBuildLineageJson,
  execution,
  build,
  healthIntervalMs: parsed.healthIntervalMs,
  operationTimeoutMs: parsed.operationTimeoutMs,
  expectedExecutionControllerPlanHash: parsed.expectedExecutionControllerPlanHash,
  cycleStallThresholdMs: parsed.cycleStallThresholdMs,
  reconciliationStaleThresholdMs: parsed.reconciliationStaleThresholdMs,
  unknownMutationThresholdMs: parsed.unknownMutationThresholdMs,
  alpaca,
  kafka: parsed.kafka,
  featureFlags,
  nativeArrivalCapture: parsed.nativeArrivalCapture ?? false,
  nativeArrivalCaptureUntil: parsed.nativeArrivalCaptureUntil,
  nativeArrivalCaptureWindows: parsed.nativeArrivalCaptureWindows,
  jevKey: parsed.jevKey,
  clickhouse: parsed.clickhouse,
  postgres: parsed.postgres,
  tigerBeetle: parsed.tigerBeetle,
})

const loadedConfig = (
  parsed: ParsedRuntimeConfig,
  execution: ExecutionPolicy,
  build: RuntimeBuildMetadata,
  alpaca: AlpacaRuntimeConfig,
  featureFlags: FeatureFlagsRuntimeConfig,
): Result.Result<LoadedRuntimeConfig, RuntimeConfigResolutionFailure> => {
  const common = baseConfig(parsed, execution, build, alpaca, featureFlags)
  return Result.succeed({
    ...common,
    runtimeMode: 'AutonomousService',
    execution: execution as LoadedRuntimeConfig['execution'],
    alpaca,
  })
}

export const resolveRuntimeConfig = (
  input: RuntimeConfigResolutionInput,
): Result.Result<LoadedRuntimeConfig, RuntimeConfigResolutionFailure> => {
  const parsed = input.parsed
  const alpaca = decodeAlpaca(parsed)
  if (Result.isFailure(alpaca)) return Result.fail(alpaca.failure)
  if (alpaca.success === undefined) return Result.fail({ _tag: 'MissingAlpacaCredentials' })
  const execution = resolvePolicy(parsed, alpaca.success)
  if (Result.isFailure(execution)) return Result.fail(execution.failure)
  const reconciliationTiming = validateExecutionReconciliationTiming(parsed, execution.success, alpaca.success)
  if (Result.isFailure(reconciliationTiming)) return Result.fail(reconciliationTiming.failure)
  const provenance = validateProvenanceMode(parsed, input.embeddedBuildMetadata)
  if (Result.isFailure(provenance)) return Result.fail(provenance.failure)
  const postgresTls = validatePostgresTls(parsed)
  if (Result.isFailure(postgresTls)) return Result.fail(postgresTls.failure)
  const nativeArrivalCapture = validateNativeArrivalCapture(parsed)
  if (Result.isFailure(nativeArrivalCapture)) return Result.fail(nativeArrivalCapture.failure)
  const featureFlags = validateFeatureFlags(parsed)
  if (Result.isFailure(featureFlags)) return Result.fail(featureFlags.failure)
  const build = runtimeBuildMetadata(parsed, input.embeddedBuildMetadata)
  if (Result.isFailure(build)) return Result.fail(build.failure)
  return loadedConfig(parsed, execution.success, build.success, alpaca.success, featureFlags.success)
}

export type { BrokerConnection }
