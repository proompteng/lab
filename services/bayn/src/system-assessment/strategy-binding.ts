import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { ExecutionStrategyIdentitySchema } from '../execution/authority'
import { canonicalHashV1Result } from '../hash'
import { JevResearchPolicy } from '../jev/acceptance'
import { chartPolicyFor } from '../jev/chart-questions'
import { compositeEntryJudgmentPolicy, verifiedStopJudgmentPolicy } from '../jev/composite-questions'
import {
  hasCompositeEntryProtocol,
  hasVerifiedStopProtocol,
  usesXenonJevSystemOneFilter,
} from '../jev/protocol-features'
import { isDormantV62XenonProtocol, xenonRuntimeQuestionSetForProtocol } from '../jev/protocol-schema'
import {
  buildV59XenonQuestions,
  buildV60OrderFlowXenonQuestions,
  buildV60XenonQuestions,
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  v60XenonQuestionSetFingerprint,
} from '../jev/v59-xenon-jev-questions'
import { buildV62XenonQuestions, v62XenonJevPolicyHash, v62XenonQuestionSetFingerprint } from '../jev/v62-xenon-prompt'
import { decisionsModel } from '../jev/decisions'
import { EntryAblationPolicySchema, entryAblationStrategyIdentity } from '../jev/entry-ablation-policy'
import { entryJudgmentPolicy } from '../jev/entry-questions'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { JevProtocolSchema, jevBehaviorHashForProtocol, usesJevOnlyInference, type JevProtocol } from '../jev/protocol'
import { Sha256Schema, strictParseOptions } from '../schemas'
import {
  IntradayAlphaV2PolicySchema,
  IntradayAlphaV4PolicySchema,
  PureEtfPolicySchema,
  intradayAlphaPromptPolicy,
  intradayAlphaStrategyIdentity,
} from '../strategy/intraday-alpha/policy'
import {
  RepeatedMomentumPolicySchema,
  repeatedMomentumPromptPolicy,
  repeatedMomentumStrategyIdentity,
} from '../strategy/repeated-momentum/policy'
import { SystemAssessmentError } from './economics'
import {
  frozenControlContinuation,
  frozenControlOrigin,
  frozenControlPrompts,
  frozenDeployedControlIdentity,
} from './frozen-control-identity'

/** Policy roles name economic comparisons; they never select an implementation. */
export enum ResearchStrategyEngine {
  Jev = 'JEV_V44',
  IntradayAlpha = 'INTRADAY_ALPHA_V2',
  PureEtf = 'INTRADAY_ALPHA_V3',
  IntradayAlphaV4 = 'INTRADAY_ALPHA_V4',
  EntryAblation = 'ENTRY_ABLATION_V1',
  RepeatedMomentum = 'REPEATED_MOMENTUM_V1',
  FrozenDeployed = 'FROZEN_DEPLOYED_V3',
}

const JevMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.Jev),
  parameters: JevProtocolSchema,
})
const AlphaMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.IntradayAlpha),
  parameters: IntradayAlphaV2PolicySchema,
})
const PureEtfMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.PureEtf),
  parameters: PureEtfPolicySchema,
})
const AlphaV4MaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.IntradayAlphaV4),
  parameters: IntradayAlphaV4PolicySchema,
})
export const isAlphaEngine = (
  engine: ResearchStrategyEngine | undefined,
): engine is
  | ResearchStrategyEngine.IntradayAlpha
  | ResearchStrategyEngine.PureEtf
  | ResearchStrategyEngine.IntradayAlphaV4 =>
  engine === ResearchStrategyEngine.IntradayAlpha ||
  engine === ResearchStrategyEngine.PureEtf ||
  engine === ResearchStrategyEngine.IntradayAlphaV4

export const isAlphaBinding = (
  binding: { readonly engine: ResearchStrategyEngine } | null | undefined,
): binding is Extract<
  ResearchStrategyBinding,
  {
    readonly engine:
      | ResearchStrategyEngine.IntradayAlpha
      | ResearchStrategyEngine.PureEtf
      | ResearchStrategyEngine.IntradayAlphaV4
  }
> => isAlphaEngine(binding?.engine)

const AblationMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.EntryAblation),
  parameters: EntryAblationPolicySchema,
})
const MomentumMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.RepeatedMomentum),
  parameters: RepeatedMomentumPolicySchema,
})
const FrozenMaterialSchema = Schema.Struct({
  engine: Schema.Literal(ResearchStrategyEngine.FrozenDeployed),
  // Preserve every original field. The full canonical hash must equal the pinned pre-Jev protocol.
  parameters: Schema.Record(Schema.String, Schema.Json),
})
const ResearchStrategyMaterialSchema = Schema.Union([
  JevMaterialSchema,
  AlphaMaterialSchema,
  PureEtfMaterialSchema,
  AlphaV4MaterialSchema,
  AblationMaterialSchema,
  MomentumMaterialSchema,
  FrozenMaterialSchema,
])
export type ResearchStrategyMaterial = typeof ResearchStrategyMaterialSchema.Type

const bindingFields = {
  schemaVersion: Schema.Literal('bayn.research-strategy-binding.v1'),
  strategy: ExecutionStrategyIdentitySchema,
  protocolHash: Sha256Schema,
}
export const ServingResearchStrategyBindingSchema = Schema.Union([
  Schema.Struct({ ...bindingFields, ...JevMaterialSchema.fields }),
  Schema.Struct({ ...bindingFields, ...AlphaMaterialSchema.fields }),
  Schema.Struct({ ...bindingFields, ...PureEtfMaterialSchema.fields }),
  Schema.Struct({ ...bindingFields, ...AlphaV4MaterialSchema.fields }),
])
export type ServingResearchStrategyBinding = typeof ServingResearchStrategyBindingSchema.Type
export const ResearchStrategyBindingSchema = Schema.Union([
  ServingResearchStrategyBindingSchema,
  Schema.Struct({ ...bindingFields, ...AblationMaterialSchema.fields }),
  Schema.Struct({ ...bindingFields, ...MomentumMaterialSchema.fields }),
  Schema.Struct({ ...bindingFields, ...FrozenMaterialSchema.fields }),
])
export type ResearchStrategyBinding = typeof ResearchStrategyBindingSchema.Type

const strategyIdentity = (material: ResearchStrategyMaterial) =>
  Result.gen(function* () {
    if (material.engine !== ResearchStrategyEngine.FrozenDeployed) {
      const protocol =
        material.engine === ResearchStrategyEngine.Jev ? material.parameters : material.parameters.sharedProtocol
      if (
        protocol.schemaVersion !== 'bayn.jev.protocol.v44' &&
        protocol.schemaVersion !== 'bayn.jev.protocol.v45' &&
        protocol.schemaVersion !== 'bayn.jev.protocol.v46' &&
        !hasCompositeEntryProtocol(protocol)
      )
        return yield* Result.fail(
          new SystemAssessmentError({
            message: 'This research engine requires an explicit v44, v45, v46 or composite-entry Jev protocol',
          }),
        )
    }
    switch (material.engine) {
      case ResearchStrategyEngine.PureEtf:
      case ResearchStrategyEngine.IntradayAlpha:
      case ResearchStrategyEngine.IntradayAlphaV4:
        return yield* intradayAlphaStrategyIdentity(material.parameters)
      case ResearchStrategyEngine.EntryAblation:
        return yield* entryAblationStrategyIdentity(material.parameters)
      case ResearchStrategyEngine.RepeatedMomentum:
        return yield* repeatedMomentumStrategyIdentity(material.parameters)
      case ResearchStrategyEngine.FrozenDeployed: {
        if (
          material.parameters['schemaVersion'] !== frozenControlOrigin.parameterSchemaVersion ||
          (yield* canonicalHashV1Result(material.parameters)) !== frozenDeployedControlIdentity.parametersHash
        )
          return yield* Result.fail(
            new SystemAssessmentError({ message: 'Frozen control requires its complete original protocol material' }),
          )
        return {
          strategy: {
            name: frozenControlOrigin.strategyName,
            behaviorHash: frozenDeployedControlIdentity.strategyHash,
            parameterHash: frozenDeployedControlIdentity.parametersHash,
            parameterSchemaVersion: frozenControlOrigin.parameterSchemaVersion,
          },
          protocolHash: frozenDeployedControlIdentity.protocolHash,
        }
      }
      case ResearchStrategyEngine.Jev: {
        const strategy = {
          name: 'jev' as const,
          behaviorHash: jevBehaviorHashForProtocol(material.parameters),
          parameterHash: yield* canonicalHashV1Result(material.parameters),
          parameterSchemaVersion: material.parameters.schemaVersion,
        }
        return { strategy, protocolHash: yield* makeStrategyProtocolHashResult(strategy) }
      }
    }
  })

/** Explicit policy material is mandatory; the currently deployed strategy is never consulted. */
export const makeResearchStrategyBinding = (input: ResearchStrategyMaterial) =>
  Result.gen(function* () {
    const material = yield* Schema.decodeUnknownResult(ResearchStrategyMaterialSchema, strictParseOptions)(input)
    const identity = yield* strategyIdentity(material)
    return yield* Schema.decodeUnknownResult(
      ResearchStrategyBindingSchema,
      strictParseOptions,
    )({ schemaVersion: 'bayn.research-strategy-binding.v1', ...material, ...identity })
  }).pipe(
    Result.mapError((cause) => new SystemAssessmentError({ message: 'Research strategy material is invalid', cause })),
  )

export const validateResearchStrategyBinding = (input: unknown) =>
  Result.gen(function* () {
    const binding = yield* Schema.decodeUnknownResult(ResearchStrategyBindingSchema, strictParseOptions)(input)
    const identity = yield* strategyIdentity(binding)
    if (
      binding.protocolHash !== identity.protocolHash ||
      (yield* canonicalHashV1Result(binding.strategy)) !== (yield* canonicalHashV1Result(identity.strategy))
    )
      return yield* Result.fail(
        new SystemAssessmentError({ message: 'Research strategy identity differs from its complete engine policy' }),
      )
    return binding
  }).pipe(
    Result.mapError((cause) => new SystemAssessmentError({ message: 'Research strategy binding is invalid', cause })),
  )

export const researchStrategyEngineMatchesRole = (role: JevResearchPolicy, engine: ResearchStrategyEngine): boolean => {
  switch (role) {
    case JevResearchPolicy.Candidate:
    case JevResearchPolicy.Incumbent:
      return engine === ResearchStrategyEngine.Jev || isAlphaEngine(engine)
    case JevResearchPolicy.Ablation:
      return engine === ResearchStrategyEngine.EntryAblation
    case JevResearchPolicy.Momentum:
      return engine === ResearchStrategyEngine.RepeatedMomentum
    case JevResearchPolicy.Deployed:
      return engine === ResearchStrategyEngine.FrozenDeployed
  }
}

export const researchStrategyProtocol = (binding: ResearchStrategyBinding): JevProtocol | null => {
  switch (binding.engine) {
    case ResearchStrategyEngine.FrozenDeployed:
      return null
    case ResearchStrategyEngine.Jev:
      return binding.parameters
    default:
      return binding.parameters.sharedProtocol
  }
}

/** A provider-free engine still requires complete actual cost and zero-call evidence. */
export const researchStrategyInferenceModels = (
  binding: ResearchStrategyBinding,
): readonly { readonly provider: string; readonly model: string }[] => {
  switch (binding.engine) {
    case ResearchStrategyEngine.FrozenDeployed:
    case ResearchStrategyEngine.RepeatedMomentum:
    case ResearchStrategyEngine.PureEtf:
    case ResearchStrategyEngine.IntradayAlphaV4:
      return []
    case ResearchStrategyEngine.IntradayAlpha:
      return binding.parameters.catalystVeto.enabled
        ? [{ provider: 'typesafe', model: binding.parameters.catalystVeto.model }]
        : []
    case ResearchStrategyEngine.EntryAblation:
      return [
        usesJevOnlyInference(binding.parameters.sharedProtocol)
          ? { provider: 'typesafe', model: binding.parameters.sharedProtocol.model }
          : { provider: 'openai', model: decisionsModel },
      ]
    case ResearchStrategyEngine.Jev:
      return [
        { provider: 'typesafe', model: binding.parameters.model },
        ...(usesJevOnlyInference(binding.parameters) ? [] : [{ provider: 'openai', model: decisionsModel }]),
      ]
  }
}

export const nativeJevPolicyPrompts = (protocol: JevProtocol, ablation: boolean) => {
  const chart = chartPolicyFor(protocol)
  if (ablation) return chart
  if (!hasCompositeEntryProtocol(protocol)) return { chart, jev: entryJudgmentPolicy }
  const judgment = hasVerifiedStopProtocol(protocol) ? verifiedStopJudgmentPolicy : compositeEntryJudgmentPolicy
  return { chart, jev: { ...judgment, model: protocol.model } }
}

/** The full alpha wrapper owns its phase exits; legacy native control material remains unchanged. */
export const researchStrategyPolicyMaterial = (binding: ResearchStrategyBinding) => {
  if (binding.engine === ResearchStrategyEngine.FrozenDeployed)
    return {
      prompts: frozenControlPrompts,
      continuationAndExits: frozenControlContinuation,
      executionModel: binding.parameters['executionModel'],
    }
  if (isAlphaBinding(binding))
    return {
      prompts:
        binding.engine === ResearchStrategyEngine.PureEtf || binding.engine === ResearchStrategyEngine.IntradayAlphaV4
          ? { inference: false }
          : intradayAlphaPromptPolicy,
      continuationAndExits: {
        schemaVersion: 'bayn.native-alpha-continuation-policy.v1' as const,
        policy: binding.parameters,
      },
      executionModel: binding.parameters.sharedProtocol.executionModel,
    }
  const protocol =
    binding.engine === ResearchStrategyEngine.Jev ? binding.parameters : binding.parameters.sharedProtocol
  const { plans: _plans, ...positionProtection } = jevPositionExitPolicy(protocol, {})
  return {
    prompts:
      binding.engine === ResearchStrategyEngine.RepeatedMomentum
        ? repeatedMomentumPromptPolicy
        : nativeJevPolicyPrompts(protocol, binding.engine === ResearchStrategyEngine.EntryAblation),
    continuationAndExits: {
      schemaVersion: 'bayn.native-continuation-policy.v1' as const,
      protocol,
      positionProtection,
      ...(binding.engine === ResearchStrategyEngine.RepeatedMomentum ? { momentum: binding.parameters } : {}),
    },
    executionModel: protocol.executionModel,
  }
}

const exactStrategyPolicyPrompts = (binding: ResearchStrategyBinding) => {
  if (
    binding.engine === ResearchStrategyEngine.Jev &&
    (usesXenonJevSystemOneFilter(binding.parameters) || isDormantV62XenonProtocol(binding.parameters))
  ) {
    const questionSet = xenonRuntimeQuestionSetForProtocol(binding.parameters)
    if (questionSet === 'v62') {
      return {
        schemaVersion: 'bayn.xenon-exact-prompts.v1' as const,
        questionSet,
        model: binding.parameters.model,
        policyHash: v62XenonJevPolicyHash,
        questionSetFingerprint: v62XenonQuestionSetFingerprint,
        variants: {
          LONG_CHART_ONLY: buildV62XenonQuestions('LONG', 'CHART_ONLY', false),
          SHORT_CHART_ONLY: buildV62XenonQuestions('SHORT', 'CHART_ONLY', false),
          LONG_CHART_WITH_OBSERVED_MARKET: buildV62XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
          SHORT_CHART_WITH_OBSERVED_MARKET: buildV62XenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET', false),
        },
      }
    }
    if (questionSet === 'v60_order_flow') {
      return {
        schemaVersion: 'bayn.xenon-exact-prompts.v1' as const,
        questionSet,
        model: binding.parameters.model,
        policyHash: v60OrderFlowXenonJevPolicyHash,
        questionSetFingerprint: v60OrderFlowXenonQuestionSetFingerprint,
        variants: {
          LONG_CHART_ONLY: buildV60OrderFlowXenonQuestions('LONG', 'CHART_ONLY', false),
          SHORT_CHART_ONLY: buildV60OrderFlowXenonQuestions('SHORT', 'CHART_ONLY', false),
          LONG_CHART_WITH_OBSERVED_MARKET: buildV60OrderFlowXenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
          SHORT_CHART_WITH_OBSERVED_MARKET: buildV60OrderFlowXenonQuestions(
            'SHORT',
            'CHART_WITH_OBSERVED_MARKET',
            false,
          ),
        },
      }
    }
    if (questionSet === 'v60') {
      return {
        schemaVersion: 'bayn.xenon-exact-prompts.v1' as const,
        questionSet,
        model: binding.parameters.model,
        policyHash: v60XenonJevPolicyHash,
        questionSetFingerprint: v60XenonQuestionSetFingerprint,
        variants: {
          LONG_CHART_ONLY: buildV60XenonQuestions('LONG', 'CHART_ONLY', false),
          SHORT_CHART_ONLY: buildV60XenonQuestions('SHORT', 'CHART_ONLY', false),
          LONG_CHART_WITH_OBSERVED_MARKET: buildV60XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET', false),
          SHORT_CHART_WITH_OBSERVED_MARKET: buildV60XenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET', false),
        },
      }
    }
    return {
      schemaVersion: 'bayn.xenon-exact-prompts.v1' as const,
      questionSet,
      model: binding.parameters.model,
      policyHash: v59XenonJevPolicyHash,
      variants: {
        LONG: buildV59XenonQuestions('LONG', false),
        SHORT: buildV59XenonQuestions('SHORT', false),
      },
    }
  }
  return researchStrategyPolicyMaterial(binding).prompts
}

export const exactStrategyPolicyMaterial = (raw: ResearchStrategyBinding) =>
  Result.gen(function* () {
    const binding = yield* validateResearchStrategyBinding(raw)
    const material = researchStrategyPolicyMaterial(binding)
    const promptsHash = yield* canonicalHashV1Result(exactStrategyPolicyPrompts(binding))
    const continuationAndExitsHash = yield* canonicalHashV1Result(material.continuationAndExits)
    const executionModelHash = yield* canonicalHashV1Result(material.executionModel)
    const policyMaterialHash = yield* canonicalHashV1Result({
      schemaVersion: 'bayn.exact-strategy-policy-material.v1',
      strategyHash: binding.strategy.behaviorHash,
      parametersHash: binding.strategy.parameterHash,
      protocolHash: binding.protocolHash,
      promptsHash,
      continuationAndExitsHash,
      executionModelHash,
    })
    return {
      binding,
      strategyHash: binding.strategy.behaviorHash,
      parametersHash: binding.strategy.parameterHash,
      protocolHash: binding.protocolHash,
      promptsHash,
      continuationAndExitsHash,
      executionModelHash,
      policyMaterialHash,
    }
  })

/** Match only the unique compiled entry with identical canonical binding and protocolHash. */
export const resolveExactResearchStrategyBinding = (
  raw: ResearchStrategyBinding,
  compiledCatalog: readonly ResearchStrategyBinding[],
) =>
  Result.gen(function* () {
    const binding = yield* validateResearchStrategyBinding(raw)
    const validatedCatalog = yield* Result.all(compiledCatalog.map(validateResearchStrategyBinding))
    const seenProtocolHashes = new Set<string>()
    for (const entry of validatedCatalog) {
      if (seenProtocolHashes.has(entry.protocolHash))
        return yield* Result.fail(
          new SystemAssessmentError({
            message: 'Compiled strategy catalog contains duplicate protocolHash entries',
          }),
        )
      seenProtocolHashes.add(entry.protocolHash)
    }
    const bindingHash = yield* canonicalHashV1Result(binding)
    const matches: ResearchStrategyBinding[] = []
    for (const entry of validatedCatalog) {
      if (entry.protocolHash === binding.protocolHash && (yield* canonicalHashV1Result(entry)) === bindingHash) {
        matches.push(entry)
      }
    }
    const exact = matches[0]
    if (matches.length !== 1 || exact === undefined)
      return yield* Result.fail(
        new SystemAssessmentError({
          message: 'Research strategy binding has no unique exact match in the compiled catalog',
        }),
      )
    return exact
  })
