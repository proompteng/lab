import { Result, Schema } from 'effect'

import type { RecordedEntryFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, StrictNonEmptyStringSchema, SymbolSchema, UtcInstantSchema } from '../schemas'
import type { XenonOrderTag } from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import {
  incumbentJevServingPolicy,
  incumbentXenonPolicyDescriptor,
  lookupSetupByTag,
  requireSetupByTag,
} from './serving-policy'
import {
  lookupVerifiedSetupBuilderRevisionForSetup,
  verifiedSetupBuilderRevisionForSetup,
} from './setups/builder-identity'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'

export const JEV_SETUP_PROPOSAL_BINDING_SCHEMA_VERSION = 'bayn.jev-setup-proposal-binding.v1' as const

export const JevSetupProposalBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal(JEV_SETUP_PROPOSAL_BINDING_SCHEMA_VERSION),
  setupId: StrictNonEmptyStringSchema,
  setupFamily: StrictNonEmptyStringSchema,
  setupVersion: StrictNonEmptyStringSchema,
  setupVersionHash: Sha256Schema,
  builderRevision: Sha256Schema,
  compiledServingPolicyHash: Sha256Schema,
  servingPolicyHash: Sha256Schema,
  protocolHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  observationHash: Sha256Schema,
  availableAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  proposalHash: Sha256Schema,
  companionSetHash: Sha256Schema,
  questionSetHash: Sha256Schema,
  recordedFlagsHash: Sha256Schema,
  symbol: SymbolSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  groupTag: StrictNonEmptyStringSchema,
  requestId: Schema.optionalKey(Sha256Schema),
  batchId: Schema.optionalKey(Sha256Schema),
})
export type JevSetupProposalBinding = typeof JevSetupProposalBindingSchema.Type

export const servingPolicyHashForCompiledPolicy = (policy: CompiledServingPolicy<AnySetupDefinition>): string =>
  policy.policyVersionHash === incumbentXenonPolicyDescriptor.policyVersionHash
    ? incumbentJevServingPolicy.policyHash
    : policy.policyVersionHash

export const hashRecordedEntryFlags = (flags: RecordedEntryFeatureFlags | undefined): string =>
  Result.getOrThrow(canonicalHashV1Result(flags ?? null))

export interface XenonProposalHashInput {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: XenonOrderTag
  readonly stopBps: number
  readonly entryPriceMicros: string
  readonly stopPriceMicros: string
  readonly originatingMinute: number
  readonly signalMinute: number
  readonly originatingBarCloseMicros: string
}

export const hashXenonSetupProposal = (input: XenonProposalHashInput): Result.Result<string, JevContractError> =>
  canonicalHashV1Result({
    schemaVersion: 'bayn.jev-setup-proposal.v1',
    symbol: input.symbol,
    side: input.side,
    tag: input.tag,
    stopBps: input.stopBps,
    entryPriceMicros: input.entryPriceMicros,
    stopPriceMicros: input.stopPriceMicros,
    originatingMinute: input.originatingMinute,
    signalMinute: input.signalMinute,
    originatingBarCloseMicros: input.originatingBarCloseMicros,
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup proposal', cause })))

export interface XenonCompanionMember {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly originatingMinute: number
}

export const hashXenonCompanionSet = (
  members: readonly XenonCompanionMember[],
): Result.Result<string, JevContractError> => {
  const ordered = members
    .map((member) => ({
      symbol: member.symbol,
      side: member.side,
      tag: member.tag,
      originatingMinute: member.originatingMinute,
    }))
    .toSorted(
      (left, right) =>
        (left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0) ||
        (left.side < right.side ? -1 : left.side > right.side ? 1 : 0) ||
        (left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0) ||
        left.originatingMinute - right.originatingMinute,
    )
  return canonicalHashV1Result({
    schemaVersion: 'bayn.jev-setup-companion-set.v1',
    members: ordered,
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup companion set', cause })))
}

export const makeJevSetupProposalBinding = (
  input: {
    readonly protocolHash: string
    readonly authorityGenerationHash: string
    readonly observationHash: string
    readonly availableAt: string
    readonly expiresAt: string
    readonly proposalHash: string
    readonly companionSetHash: string
    readonly questionSetHash: string
    readonly recordedFlagsHash: string
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly groupTag: string
  },
  policy: CompiledServingPolicy<AnySetupDefinition> = incumbentXenonPolicyDescriptor,
): JevSetupProposalBinding => {
  const setup = requireSetupByTag(policy, input.groupTag)
  return Object.freeze({
    schemaVersion: JEV_SETUP_PROPOSAL_BINDING_SCHEMA_VERSION,
    setupId: setup.ref.setupId,
    setupFamily: setup.ref.family,
    setupVersion: setup.ref.version,
    setupVersionHash: setup.ref.versionHash,
    builderRevision: verifiedSetupBuilderRevisionForSetup(setup),
    compiledServingPolicyHash: policy.policyVersionHash,
    servingPolicyHash: servingPolicyHashForCompiledPolicy(policy),
    protocolHash: input.protocolHash,
    authorityGenerationHash: input.authorityGenerationHash,
    observationHash: input.observationHash,
    availableAt: input.availableAt,
    expiresAt: input.expiresAt,
    proposalHash: input.proposalHash,
    companionSetHash: input.companionSetHash,
    questionSetHash: input.questionSetHash,
    recordedFlagsHash: input.recordedFlagsHash,
    symbol: input.symbol,
    side: input.side,
    groupTag: input.groupTag,
  })
}

export const bindSetupProposalToBatchRequest = (
  binding: JevSetupProposalBinding,
  envelope: { readonly batchId: string; readonly requestId: string },
): JevSetupProposalBinding =>
  Object.freeze({
    ...binding,
    batchId: envelope.batchId,
    requestId: envelope.requestId,
  })

export interface SetupProposalExpectation {
  readonly builderRevision?: string
  readonly compiledServingPolicyHash?: string
  readonly servingPolicyHash?: string
  readonly protocolHash?: string
  readonly authorityGenerationHash?: string
  readonly observationHash?: string
  readonly availableAt?: string
  readonly expiresAt?: string
  readonly proposalHash?: string
  readonly companionSetHash?: string
  readonly questionSetHash?: string
  readonly recordedFlagsHash?: string
  readonly symbol?: string
  readonly side?: 'LONG' | 'SHORT'
  readonly groupTag?: string
  readonly requestId?: string | null
  readonly batchId?: string | null
}

export const verifyJevSetupProposalBinding = (
  binding: JevSetupProposalBinding | undefined,
  expected: SetupProposalExpectation,
  policy: CompiledServingPolicy<AnySetupDefinition> = incumbentXenonPolicyDescriptor,
): Result.Result<JevSetupProposalBinding, JevContractError> => {
  if (binding === undefined) {
    return Result.fail(new JevContractError({ message: 'Missing required setup proposal binding' }))
  }
  const tag = expected.groupTag ?? binding.groupTag
  const resolved = lookupSetupByTag(policy, tag)
  if (Result.isFailure(resolved)) {
    return Result.fail(
      new JevContractError({
        message: `Unknown setup groupTag in setup proposal binding: ${tag}`,
        cause: resolved.failure,
      }),
    )
  }
  const setup = resolved.success
  const ref = setup.ref
  const expectedBuilderRevision = lookupVerifiedSetupBuilderRevisionForSetup(setup)
  if (Result.isFailure(expectedBuilderRevision)) {
    return Result.fail(
      new JevContractError({
        message: `Setup builder revision verification failed for ${ref.setupId}`,
        cause: expectedBuilderRevision.failure,
      }),
    )
  }
  if (
    binding.schemaVersion !== JEV_SETUP_PROPOSAL_BINDING_SCHEMA_VERSION ||
    binding.setupId !== ref.setupId ||
    binding.setupFamily !== ref.family ||
    binding.setupVersion !== ref.version ||
    binding.setupVersionHash !== ref.versionHash ||
    binding.builderRevision !== expectedBuilderRevision.success ||
    (expected.builderRevision !== undefined && expected.builderRevision !== expectedBuilderRevision.success) ||
    binding.compiledServingPolicyHash !== (expected.compiledServingPolicyHash ?? policy.policyVersionHash) ||
    binding.servingPolicyHash !== (expected.servingPolicyHash ?? servingPolicyHashForCompiledPolicy(policy))
  ) {
    return Result.fail(new JevContractError({ message: 'Setup proposal binding differs from active serving policy' }))
  }
  if (
    (expected.protocolHash !== undefined && binding.protocolHash !== expected.protocolHash) ||
    (expected.authorityGenerationHash !== undefined &&
      binding.authorityGenerationHash !== expected.authorityGenerationHash) ||
    (expected.observationHash !== undefined && binding.observationHash !== expected.observationHash) ||
    (expected.availableAt !== undefined && binding.availableAt !== expected.availableAt) ||
    (expected.expiresAt !== undefined && binding.expiresAt !== expected.expiresAt) ||
    (expected.proposalHash !== undefined && binding.proposalHash !== expected.proposalHash) ||
    (expected.companionSetHash !== undefined && binding.companionSetHash !== expected.companionSetHash) ||
    (expected.questionSetHash !== undefined && binding.questionSetHash !== expected.questionSetHash) ||
    (expected.recordedFlagsHash !== undefined && binding.recordedFlagsHash !== expected.recordedFlagsHash) ||
    (expected.symbol !== undefined && binding.symbol !== expected.symbol) ||
    (expected.side !== undefined && binding.side !== expected.side) ||
    (expected.groupTag !== undefined && binding.groupTag !== expected.groupTag)
  ) {
    return Result.fail(
      new JevContractError({ message: 'Setup proposal binding context does not match sealed evidence' }),
    )
  }
  if (expected.requestId === null && binding.requestId !== undefined) {
    return Result.fail(new JevContractError({ message: 'Pre-request setup binding must not carry a requestId' }))
  }
  if (typeof expected.requestId === 'string' && binding.requestId !== expected.requestId) {
    return Result.fail(new JevContractError({ message: 'Setup proposal binding requestId does not match' }))
  }
  if (expected.batchId === null && binding.batchId !== undefined) {
    return Result.fail(new JevContractError({ message: 'Pre-batch setup binding must not carry a batchId' }))
  }
  if (typeof expected.batchId === 'string' && binding.batchId !== expected.batchId) {
    return Result.fail(new JevContractError({ message: 'Setup proposal binding batchId does not match' }))
  }
  return Result.succeed(binding)
}
