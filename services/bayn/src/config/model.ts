import { Schema, type Redacted } from 'effect'

import type { BrokerConnection, BrokerConnectionDecodeFailure, BrokerProvider } from '../broker/connection'
import type { BrokerEnvironment } from '../broker/identity'
import type { EmbeddedBuildMetadata } from '../build'
import type { KafkaMarketConfig } from '../market-data/streaming/kafka'
import type { NativeArrivalCaptureWindow } from '../market-data/streaming/native-arrival-schedule'
import type { BrokerAccess } from '../execution/authority'
import {
  CapitalAuthoritySelection,
  type ExecutionPolicy,
  type ExecutionPolicyResolutionFailure,
} from '../execution/configuration'

export const minimumOperationalThresholdMs = 1_000
export const maximumOperationalThresholdMs = 86_400_000

export const minimumFeatureFlagsTimeoutMs = 50
export const maximumFeatureFlagsTimeoutMs = 5_000
export const defaultFeatureFlagsTimeoutMs = 500
export const minimumFeatureFlagsCacheTtlMs = 0
export const maximumFeatureFlagsCacheTtlMs = 300_000
export const defaultFeatureFlagsCacheTtlMs = 15_000
export const defaultFeatureFlagsNamespaceKey = 'default'
export const defaultFeatureFlagsEntityId = 'bayn'

export interface FeatureFlagsRuntimeConfig {
  readonly enabled: boolean
  readonly url: string | undefined
  readonly timeoutMs: number
  readonly namespaceKey: string
  readonly entityId: string
  readonly cacheTtlMs: number
}

export const defaultFeatureFlagsRuntimeConfig: FeatureFlagsRuntimeConfig = Object.freeze({
  enabled: false,
  url: undefined,
  timeoutMs: defaultFeatureFlagsTimeoutMs,
  namespaceKey: defaultFeatureFlagsNamespaceKey,
  entityId: defaultFeatureFlagsEntityId,
  cacheTtlMs: defaultFeatureFlagsCacheTtlMs,
})

export interface RuntimeBuildMetadata extends EmbeddedBuildMetadata {
  readonly imageDigest: string
  readonly verification: 'embedded' | 'development-configured'
}

export interface RuntimeConfig {
  readonly jevKey?: Redacted.Redacted<string> | undefined
  readonly host: string
  readonly port: number
  readonly capitalActivationRequestJson?: string | undefined
  readonly researchCapitalBuildLineageJson?: string | undefined
  readonly execution: ExecutionPolicy
  readonly build: RuntimeBuildMetadata
  readonly healthIntervalMs: number
  readonly operationTimeoutMs: number
  readonly expectedExecutionControllerPlanHash?: string | undefined
  readonly cycleStallThresholdMs: number
  readonly reconciliationStaleThresholdMs: number
  readonly unknownMutationThresholdMs: number
  readonly alpaca?:
    | (BrokerConnection & {
        readonly authorityGenerationHash: string
        readonly reconciliationIntervalMs: number
      })
    | undefined
  readonly kafka?: KafkaMarketConfig | undefined
  readonly featureFlags?: FeatureFlagsRuntimeConfig | undefined
  readonly nativeArrivalCapture?: boolean | undefined
  readonly nativeArrivalCaptureUntil?: string | undefined
  readonly nativeArrivalCaptureWindows?: readonly NativeArrivalCaptureWindow[] | undefined
  readonly clickhouse: {
    readonly url: string
    readonly username: string
    readonly password: Redacted.Redacted<string>
  }
  readonly postgres: {
    readonly url: Redacted.Redacted<string>
    readonly tls: boolean
    readonly caPath: string
  }
  readonly tigerBeetle: {
    readonly clusterId: bigint
    readonly replicaAddresses: readonly string[]
    readonly ledger: number
  }
}

export type AlpacaRuntimeConfig = NonNullable<RuntimeConfig['alpaca']>

/** The deployed binary has one runtime mode: an account-bound autonomous service. */
export type LoadedRuntimeConfig = Omit<RuntimeConfig, 'alpaca'> & {
  readonly runtimeMode: 'AutonomousService'
  readonly execution: Exclude<ExecutionPolicy, { readonly brokerIdentity?: undefined }>
  readonly alpaca: AlpacaRuntimeConfig
}

export const CapitalAuthoritySelectionSchema = Schema.Enum(CapitalAuthoritySelection)

export interface ParsedRuntimeConfig {
  readonly jevKey?: Redacted.Redacted<string> | undefined
  readonly host: string
  readonly port: number
  readonly capitalActivationRequestJson?: string | undefined
  readonly researchCapitalBuildLineageJson?: string | undefined
  readonly brokerAccess: BrokerAccess
  readonly capitalAuthority: CapitalAuthoritySelection
  readonly persistedCapitalGrantHash: string | undefined
  readonly configuredBuild: EmbeddedBuildMetadata & {
    readonly imageDigest: string
  }
  readonly provenanceMode: 'production' | 'development'
  readonly healthIntervalMs: number
  readonly operationTimeoutMs: number
  readonly expectedExecutionControllerPlanHash?: string | undefined
  readonly cycleStallThresholdMs: number
  readonly reconciliationStaleThresholdMs: number
  readonly unknownMutationThresholdMs: number
  readonly authorityGenerationHash: string | undefined
  readonly configuredAlpaca: {
    readonly provider: BrokerProvider
    readonly environment: BrokerEnvironment
    readonly baseUrl: string
    readonly accountId: string | undefined
    readonly key: Redacted.Redacted<string> | undefined
    readonly secret: Redacted.Redacted<string> | undefined
    readonly proxyUrl: string
    readonly retryAttempts: number
    readonly reconciliationIntervalMs: number
  }
  readonly kafka?: KafkaMarketConfig | undefined
  readonly featureFlags?: FeatureFlagsRuntimeConfig | undefined
  readonly nativeArrivalCapture?: boolean | undefined
  readonly nativeArrivalCaptureUntil?: string | undefined
  readonly nativeArrivalCaptureWindows?: readonly NativeArrivalCaptureWindow[] | undefined
  readonly clickhouse: RuntimeConfig['clickhouse']
  readonly postgres: RuntimeConfig['postgres']
  readonly tigerBeetle: RuntimeConfig['tigerBeetle']
}

export interface RuntimeConfigResolutionInput {
  readonly parsed: ParsedRuntimeConfig
  readonly embeddedBuildMetadata: EmbeddedBuildMetadata | undefined
}

export interface AlpacaCredentialPresence {
  readonly accountId: boolean
  readonly keyId: boolean
  readonly secretKey: boolean
}

export type RuntimeConfigResolutionFailure =
  | {
      readonly _tag: 'ExecutionReconciliationCadenceNotWithinStaleThreshold'
      readonly reconciliationIntervalMs: number
      readonly priorReconciliationTailTimeoutMs: number
      readonly reconciliationPassTimeoutMs: number
      readonly reconciliationStaleThresholdMs: number
    }
  | {
      readonly _tag: 'IncompleteAlpacaCredentials'
      readonly configured: AlpacaCredentialPresence
    }
  | {
      readonly _tag: 'MissingAlpacaCredentials'
    }
  | {
      readonly _tag: 'InvalidBrokerConnection'
      readonly cause: BrokerConnectionDecodeFailure
    }
  | {
      readonly _tag: 'InvalidExecutionPolicy'
      readonly cause: ExecutionPolicyResolutionFailure
    }
  | {
      readonly _tag: 'ProductionProvenanceRequiresEmbeddedMetadata'
      readonly provenanceMode: 'production'
    }
  | {
      readonly _tag: 'EmbeddedMetadataRequiresProductionProvenance'
      readonly provenanceMode: 'development'
    }
  | {
      readonly _tag: 'ProductionPostgresRequiresTls'
      readonly postgresTls: false
    }
  | {
      readonly _tag: 'NativeArrivalCaptureRequiresKafka'
    }
  | {
      readonly _tag: 'NativeArrivalCaptureUntilRequiresCapture'
    }
  | {
      readonly _tag: 'NativeArrivalCaptureWindowsRequiresCapture'
    }
  | {
      readonly _tag: 'NativeArrivalCaptureBoundaryConflict'
    }
  | {
      readonly _tag: 'InvalidNativeArrivalCaptureUntil'
      readonly value: string
    }
  | {
      readonly _tag: 'InvalidNativeArrivalCaptureWindows'
      readonly message: string
    }
  | {
      readonly _tag: 'InvalidEmbeddedBuildMetadata'
      readonly cause: Schema.SchemaError
    }
  | {
      readonly _tag: 'SourceRevisionMismatch'
      readonly configuredSourceRevision: string
      readonly embeddedSourceRevision: string
    }
  | {
      readonly _tag: 'ImageRepositoryMismatch'
      readonly configuredImageRepository: string
      readonly embeddedImageRepository: string
    }
  | {
      readonly _tag: 'StrategyBehaviorHashMismatch'
      readonly configuredStrategyBehaviorHash: string
      readonly embeddedStrategyBehaviorHash: string
    }
  | {
      readonly _tag: 'StrategyParameterHashMismatch'
      readonly configuredStrategyParameterHash: string
      readonly embeddedStrategyParameterHash: string
    }
  | {
      readonly _tag: 'FeatureFlagsUrlRequired'
    }
  | {
      readonly _tag: 'InvalidFeatureFlagsUrl'
      readonly value: string
      readonly reason: 'INVALID_URL' | 'HTTP_OR_HTTPS_REQUIRED' | 'CREDENTIALS_FORBIDDEN' | 'QUERY_OR_HASH_FORBIDDEN'
    }
  | {
      readonly _tag: 'InvalidFeatureFlagsConfiguration'
      readonly field: 'timeoutMs' | 'cacheTtlMs' | 'namespaceKey' | 'entityId'
      readonly message: string
    }
