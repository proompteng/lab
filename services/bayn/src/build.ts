import { Effect, Schema } from 'effect'

import { operationalError, type OperationalError } from './errors'
import {
  GitSourceRevisionSchema as SourceRevision,
  ImageRepositorySchema as ImageRepository,
  ImageDigestSchema as ImageDigest,
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as StrictNonEmptyString,
} from './schemas'

declare const __BAYN_BUILD_SOURCE_REVISION__: string
declare const __BAYN_BUILD_IMAGE_REPOSITORY__: string
declare const __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__: string
declare const __BAYN_BUILD_STRATEGY_PARAMETER_HASH__: string
declare const __BAYN_BUILD_STRATEGY_NAME__: string
declare const __BAYN_BUILD_STRATEGY_PROTOCOL_HASH__: string
declare const __BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__: string
declare const __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__: string
declare const __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_DIRECTIONAL__: string
declare const __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_PAIR__: string
declare const __BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__: string

export const ExecutionBuildSchema = Schema.Struct({
  sourceRevision: SourceRevision,
  imageRepository: ImageRepository,
  imageDigest: ImageDigest,
})
export type ExecutionBuild = typeof ExecutionBuildSchema.Type

export const EmbeddedBuildMetadataSchema = Schema.Struct({
  sourceRevision: SourceRevision,
  imageRepository: ImageRepository,
  strategyBehaviorHash: Sha256,
  strategyParameterHash: Sha256,
})
export type EmbeddedBuildMetadata = typeof EmbeddedBuildMetadataSchema.Type

export const EmbeddedRuntimeIdentitySchema = Schema.Struct({
  strategyName: StrictNonEmptyString,
  strategyProtocolHash: Sha256,
  executionRiskPolicyHash: Sha256,
})
export type EmbeddedRuntimeIdentity = typeof EmbeddedRuntimeIdentitySchema.Type

export const EmbeddedSetupBuilderRevisionsSchema = Schema.Struct({
  'xenon-opening-directional': Sha256,
  'xenon-opening-pair': Sha256,
  'xenon-rolling': Sha256,
})
export type EmbeddedSetupBuilderRevisions = typeof EmbeddedSetupBuilderRevisionsSchema.Type

export const EmbeddedSetupBuilderIdentitySchema = Schema.Struct({
  setupBuilderIdentityHash: Sha256,
  setupBuilderRevisions: EmbeddedSetupBuilderRevisionsSchema,
})
export type EmbeddedSetupBuilderIdentity = typeof EmbeddedSetupBuilderIdentitySchema.Type

const sourceRevision =
  typeof __BAYN_BUILD_SOURCE_REVISION__ === 'undefined' ? undefined : __BAYN_BUILD_SOURCE_REVISION__
const imageRepository =
  typeof __BAYN_BUILD_IMAGE_REPOSITORY__ === 'undefined' ? undefined : __BAYN_BUILD_IMAGE_REPOSITORY__
const strategyBehaviorHash =
  typeof __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__ === 'undefined' ? undefined : __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__
const strategyParameterHash =
  typeof __BAYN_BUILD_STRATEGY_PARAMETER_HASH__ === 'undefined' ? undefined : __BAYN_BUILD_STRATEGY_PARAMETER_HASH__
const strategyName = typeof __BAYN_BUILD_STRATEGY_NAME__ === 'undefined' ? undefined : __BAYN_BUILD_STRATEGY_NAME__
const strategyProtocolHash =
  typeof __BAYN_BUILD_STRATEGY_PROTOCOL_HASH__ === 'undefined' ? undefined : __BAYN_BUILD_STRATEGY_PROTOCOL_HASH__
const executionRiskPolicyHash =
  typeof __BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__ === 'undefined'
    ? undefined
    : __BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__
const setupBuilderIdentityHash =
  typeof __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__ === 'undefined'
    ? undefined
    : __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__
const setupBuilderRevisionOpeningDirectional =
  typeof __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_DIRECTIONAL__ === 'undefined'
    ? undefined
    : __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_DIRECTIONAL__
const setupBuilderRevisionOpeningPair =
  typeof __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_PAIR__ === 'undefined'
    ? undefined
    : __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_PAIR__
const setupBuilderRevisionRolling =
  typeof __BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__ === 'undefined'
    ? undefined
    : __BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__

const hasNoEmbeddedMetadata =
  sourceRevision === undefined &&
  imageRepository === undefined &&
  strategyBehaviorHash === undefined &&
  strategyParameterHash === undefined

export const embeddedBuildMetadata: EmbeddedBuildMetadata | undefined = hasNoEmbeddedMetadata
  ? undefined
  : {
      sourceRevision: sourceRevision ?? 'incomplete',
      imageRepository: imageRepository ?? 'incomplete',
      strategyBehaviorHash: strategyBehaviorHash ?? 'incomplete',
      strategyParameterHash: strategyParameterHash ?? 'incomplete',
    }

const hasNoEmbeddedRuntimeIdentity =
  strategyName === undefined && strategyProtocolHash === undefined && executionRiskPolicyHash === undefined

export const embeddedRuntimeIdentity: EmbeddedRuntimeIdentity | undefined = hasNoEmbeddedRuntimeIdentity
  ? undefined
  : {
      strategyName: strategyName ?? 'incomplete',
      strategyProtocolHash: strategyProtocolHash ?? 'incomplete',
      executionRiskPolicyHash: executionRiskPolicyHash ?? 'incomplete',
    }

const hasNoEmbeddedSetupBuilderIdentity =
  setupBuilderIdentityHash === undefined &&
  setupBuilderRevisionOpeningDirectional === undefined &&
  setupBuilderRevisionOpeningPair === undefined &&
  setupBuilderRevisionRolling === undefined

export const embeddedSetupBuilderIdentity: EmbeddedSetupBuilderIdentity | undefined = hasNoEmbeddedSetupBuilderIdentity
  ? undefined
  : {
      setupBuilderIdentityHash: setupBuilderIdentityHash ?? 'incomplete',
      setupBuilderRevisions: {
        'xenon-opening-directional': setupBuilderRevisionOpeningDirectional ?? 'incomplete',
        'xenon-opening-pair': setupBuilderRevisionOpeningPair ?? 'incomplete',
        'xenon-rolling': setupBuilderRevisionRolling ?? 'incomplete',
      },
    }

export const verifyParameterHash = (
  metadata: EmbeddedBuildMetadata,
  actualParameterHash: string,
): Effect.Effect<void, OperationalError> =>
  metadata.strategyParameterHash === actualParameterHash
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled strategy parameters do not match build metadata',
        }),
      )

export const verifyBehaviorHash = (
  metadata: EmbeddedBuildMetadata,
  actualBehaviorHash: string,
): Effect.Effect<void, OperationalError> =>
  metadata.strategyBehaviorHash === actualBehaviorHash
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled strategy behavior does not match build metadata',
        }),
      )

export const verifyStrategyName = (
  identity: EmbeddedRuntimeIdentity,
  actualStrategyName: string,
): Effect.Effect<void, OperationalError> =>
  identity.strategyName === actualStrategyName
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled strategy name does not match build metadata',
        }),
      )

export const verifyStrategyProtocolHash = (
  identity: EmbeddedRuntimeIdentity,
  actualProtocolHash: string,
): Effect.Effect<void, OperationalError> =>
  identity.strategyProtocolHash === actualProtocolHash
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled strategy protocol does not match build metadata',
        }),
      )

export const verifyExecutionRiskPolicyHash = (
  identity: EmbeddedRuntimeIdentity,
  actualPolicyHash: string,
): Effect.Effect<void, OperationalError> =>
  identity.executionRiskPolicyHash === actualPolicyHash
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled execution risk policy does not match build metadata',
        }),
      )

export const verifySetupBuilderIdentityHash = (
  identity: EmbeddedSetupBuilderIdentity,
  actualIdentityHash: string,
): Effect.Effect<void, OperationalError> =>
  identity.setupBuilderIdentityHash === actualIdentityHash
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled setup builder identity does not match build metadata',
        }),
      )

export const verifySetupBuilderRevisions = (
  identity: EmbeddedSetupBuilderIdentity,
  actualRevisions: EmbeddedSetupBuilderRevisions,
): Effect.Effect<void, OperationalError> =>
  identity.setupBuilderRevisions['xenon-opening-directional'] === actualRevisions['xenon-opening-directional'] &&
  identity.setupBuilderRevisions['xenon-opening-pair'] === actualRevisions['xenon-opening-pair'] &&
  identity.setupBuilderRevisions['xenon-rolling'] === actualRevisions['xenon-rolling']
    ? Effect.void
    : Effect.fail(
        operationalError({
          component: 'config',
          operation: 'provenance',
          message: 'compiled setup builder revisions do not match build metadata',
        }),
      )
