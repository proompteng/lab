import { Result, Schema } from 'effect'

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
import { JevSetupProposalBindingSchema, type JevSetupProposalBinding } from './setup-binding'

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

export const extractSetupBindingFromNumericalState = (
  numericalState: Readonly<Record<string, unknown>>,
): JevSetupProposalBinding | undefined => {
  const rawCandidate = numericalState['xenonCandidate'] ?? numericalState['setupCandidate']
  if (typeof rawCandidate === 'object' && rawCandidate !== null && 'setupBinding' in rawCandidate) {
    return (rawCandidate as { readonly setupBinding?: JevSetupProposalBinding }).setupBinding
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
    if (usesSetupPolicyBinding(input.protocol)) {
      const binding = candidate.setupBinding
      if (binding === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: 'Setup-policy-bound installed setup candidate is missing setupBinding' }),
        )
      }
      if (
        binding.setupId !== candidate.setupId ||
        binding.setupFamily !== candidate.setupFamily ||
        binding.setupVersion !== candidate.setupVersion ||
        binding.setupVersionHash !== candidate.setupVersionHash ||
        binding.compiledServingPolicyHash !== candidate.policyVersionHash ||
        binding.proposalHash !== candidate.proposalHash ||
        binding.symbol !== candidate.symbol ||
        binding.side !== candidate.side ||
        binding.groupTag !== candidate.tag
      ) {
        return yield* Result.fail(
          new JevContractError({ message: 'Installed setup candidate setupBinding does not match candidate metadata' }),
        )
      }
    }
    return candidate
  })
