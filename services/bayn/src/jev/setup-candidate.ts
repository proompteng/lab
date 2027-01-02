import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError } from './contract'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { usesSetupPolicyBinding } from './protocol-features'
import {
  JevSetupProposalBindingSchema,
  verifyJevSetupProposalBinding,
  type JevSetupProposalBinding,
} from './setup-binding'
import { lookupVerifiedSetupBuilderRevisionForSetup } from './setups/builder-identity'
import { incumbentXenonPolicyDescriptor } from './setups/incumbent-policy'
import { lookupSetupById } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'

export const SetupCandidateBracketMicrosSchema = Schema.Struct({
  entryLimitPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  stopLimitPriceMicros: PositiveMicrosSchema,
  takeProfitPriceMicros: PositiveMicrosSchema,
  stopDistanceBps: PositiveIntegerSchema,
  takeProfitBps: PositiveIntegerSchema,
})
export type SetupCandidateBracketMicros = typeof SetupCandidateBracketMicrosSchema.Type

export const SetupCandidateNumericalContextSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.setup-candidate-context.v1'),
  setupId: StrictNonEmptyStringSchema,
  setupFamily: StrictNonEmptyStringSchema,
  setupVersion: StrictNonEmptyStringSchema,
  setupVersionHash: Sha256Schema,
  policyVersionHash: Sha256Schema,
  symbol: SymbolSchema,
  tag: StrictNonEmptyStringSchema,
  side: Schema.Literals(['LONG', 'SHORT']),
  notionalMicros: PositiveMicrosSchema,
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  bracketMicros: SetupCandidateBracketMicrosSchema,
  proposalHash: Sha256Schema,
  entryFacts: Schema.Json,
  positionSourceMeta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  setupBinding: Schema.optionalKey(JevSetupProposalBindingSchema),
})
export type SetupCandidateNumericalContext = typeof SetupCandidateNumericalContextSchema.Type

export const decodeSetupCandidateNumericalContext = (
  input: unknown,
): Result.Result<SetupCandidateNumericalContext, JevContractError> =>
  Schema.decodeUnknownResult(
    SetupCandidateNumericalContextSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Installed setup candidate context is invalid', cause }),
    ),
  )

const decodeSetupProposalBinding = Schema.decodeUnknownResult(JevSetupProposalBindingSchema, strictParseOptions)

const setupCandidateMatchesBinding = (
  candidate: SetupCandidateNumericalContext,
  binding: JevSetupProposalBinding,
): boolean =>
  binding.setupId === candidate.setupId &&
  binding.setupFamily === candidate.setupFamily &&
  binding.setupVersion === candidate.setupVersion &&
  binding.setupVersionHash === candidate.setupVersionHash &&
  binding.compiledServingPolicyHash === candidate.policyVersionHash &&
  binding.proposalHash === candidate.proposalHash &&
  binding.symbol === candidate.symbol &&
  binding.side === candidate.side &&
  binding.groupTag === candidate.tag

export const extractSetupBindingFromNumericalState = (
  numericalState: Readonly<Record<string, unknown>>,
): JevSetupProposalBinding | undefined => {
  const rawXenonCandidate = numericalState['xenonCandidate']
  const rawSetupCandidate = numericalState['setupCandidate']
  if (rawXenonCandidate !== undefined && rawSetupCandidate !== undefined) {
    return undefined
  }
  if (rawSetupCandidate !== undefined) {
    const decoded = decodeSetupCandidateNumericalContext(rawSetupCandidate)
    if (Result.isFailure(decoded) || decoded.success.setupBinding === undefined) {
      return undefined
    }
    return setupCandidateMatchesBinding(decoded.success, decoded.success.setupBinding)
      ? decoded.success.setupBinding
      : undefined
  }
  if (typeof rawXenonCandidate === 'object' && rawXenonCandidate !== null && 'setupBinding' in rawXenonCandidate) {
    const decoded = decodeSetupProposalBinding(rawXenonCandidate['setupBinding'])
    return Result.isSuccess(decoded) ? decoded.success : undefined
  }
  return undefined
}

const isValidBracketOrdering = (side: 'LONG' | 'SHORT', bracket: SetupCandidateBracketMicros): boolean => {
  const entryLimit = BigInt(bracket.entryLimitPriceMicros)
  const stop = BigInt(bracket.stopPriceMicros)
  const stopLimit = BigInt(bracket.stopLimitPriceMicros)
  const takeProfit = BigInt(bracket.takeProfitPriceMicros)
  return side === 'LONG'
    ? stopLimit <= stop && stop < entryLimit && entryLimit < takeProfit
    : takeProfit < entryLimit && entryLimit < stop && stop <= stopLimit
}

export const validateInstalledSetupCandidateEntryInput = (
  input: Pick<EntryInferenceMaterial, 'protocol' | 'chartSource' | 'numericalState'>,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<SetupCandidateNumericalContext, JevContractError> =>
  Result.gen(function* () {
    if (input.numericalState['xenonCandidate'] !== undefined) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Entry inference input cannot carry both xenonCandidate and setupCandidate',
        }),
      )
    }
    const candidate = yield* decodeSetupCandidateNumericalContext(input.numericalState['setupCandidate'])
    if (candidate.symbol !== input.chartSource.symbol) {
      return yield* Result.fail(
        new JevContractError({ message: 'Installed setup candidate symbol must match chartSource.symbol' }),
      )
    }
    if (!isValidBracketOrdering(candidate.side, candidate.bracketMicros)) {
      return yield* Result.fail(
        new JevContractError({ message: 'Installed setup candidate bracket prices are out of order' }),
      )
    }
    const activePolicy = servingPolicy ?? incumbentXenonPolicyDescriptor
    if (activePolicy.policyVersionHash !== candidate.policyVersionHash) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Installed setup candidate policyVersionHash does not match the active servingPolicy',
        }),
      )
    }
    const setup = yield* lookupSetupById(activePolicy, candidate.setupId)
    if (
      setup.workflow === undefined ||
      setup.ref.versionHash !== candidate.setupVersionHash ||
      setup.tags?.includes(candidate.tag) !== true
    ) {
      return yield* Result.fail(
        new JevContractError({
          message: `Installed setup ${candidate.setupId} does not match candidate version, tag, or workflow adapter`,
        }),
      )
    }
    yield* lookupVerifiedSetupBuilderRevisionForSetup(setup)
    if (usesSetupPolicyBinding(input.protocol)) {
      const binding = candidate.setupBinding
      if (binding === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: 'Setup-policy-bound installed setup candidate is missing setupBinding' }),
        )
      }
      if (!setupCandidateMatchesBinding(candidate, binding)) {
        return yield* Result.fail(
          new JevContractError({ message: 'Installed setup candidate setupBinding does not match candidate metadata' }),
        )
      }
      const protocolHash = yield* canonicalHashV1Result(input.protocol).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash protocol for setup binding', cause }),
        ),
      )
      const session = input.numericalState['session']
      const observedAt =
        typeof session === 'object' &&
        session !== null &&
        'observedAt' in session &&
        typeof session['observedAt'] === 'string'
          ? session['observedAt']
          : undefined
      yield* verifyJevSetupProposalBinding(
        binding,
        {
          protocolHash,
          proposalHash: candidate.proposalHash,
          symbol: candidate.symbol,
          side: candidate.side,
          groupTag: candidate.tag,
          ...(observedAt === undefined ? {} : { availableAt: observedAt }),
          requestId: null,
          batchId: null,
        },
        activePolicy,
      )
    }
    return candidate
  })
