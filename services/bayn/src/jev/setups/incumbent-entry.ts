import { XENON_ORDER_TAGS, type XenonOrderTag } from '../../strategy/xenon-intraday-core/signals'
import type { EntryInferenceMaterial } from '../entry-inference-input'
import {
  buildV59XenonJevRequestFromEntryInput,
  type BuiltV59XenonCandidateRequest,
} from '../v59-xenon-candidate-request'
import type { XenonDirection } from '../v59-xenon-features'
import { evaluateV59XenonJevFilter, type V59XenonAdmissionMode, type V59XenonFilterDecision } from '../v59-xenon-filter'
import type { V59XenonJevRequest } from '../v59-xenon-prompt'
import {
  openingAdmissionModeFor,
  openingDirectionalSetupSpec,
  openingPairSetupSpec,
  rollingAdmissionModeFor,
  rollingSetupSpec,
  xenonEntryQuestions,
  type IncumbentXenonSetupSpec,
} from './incumbent-policy'
import { compileServingPolicy } from './registry'
import type { AnySetupDefinition, JevRule, SetupProtocolIdentity } from './types'

export type XenonEntryPresentInput = Pick<
  EntryInferenceMaterial,
  'protocol' | 'chartSource' | 'numericalState' | 'funding'
>

export interface XenonEntryInterpretFacts {
  readonly protocol: SetupProtocolIdentity
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
}

export type XenonEntryJevRule = JevRule<
  XenonEntryPresentInput,
  BuiltV59XenonCandidateRequest,
  XenonEntryInterpretFacts,
  V59XenonFilterDecision,
  V59XenonJevRequest
>

export interface IncumbentXenonEntrySetup extends AnySetupDefinition {
  readonly tags: readonly XenonOrderTag[]
  readonly entry: XenonEntryJevRule
}

export const makeXenonEntryRule = (
  admissionModeFor: (protocol: SetupProtocolIdentity) => V59XenonAdmissionMode,
): XenonEntryJevRule => {
  const rule: XenonEntryJevRule = {
    questions: xenonEntryQuestions,
    present: buildV59XenonJevRequestFromEntryInput,
    interpret: (answer, facts) =>
      evaluateV59XenonJevFilter({
        admission: admissionModeFor(facts.protocol),
        protocol: facts.protocol,
        request: answer.request,
        rawResponse: answer.response,
        symbol: facts.symbol,
        tag: facts.tag,
        side: facts.side,
      }),
  }
  return Object.freeze(rule)
}

const withEntryRule = (
  spec: IncumbentXenonSetupSpec,
  admissionModeFor: (protocol: SetupProtocolIdentity) => V59XenonAdmissionMode,
): IncumbentXenonEntrySetup =>
  Object.freeze({
    ...spec,
    entry: makeXenonEntryRule(admissionModeFor),
  })

/**
 * Entry-only compiled incumbent serving policy (no exit-advice dependency).
 * Consumed by entry-inference.ts and entry-inference-evidence.ts to keep the module graph acyclic.
 */
export const incumbentXenonEntryPolicy = compileServingPolicy(
  [
    withEntryRule(openingDirectionalSetupSpec, openingAdmissionModeFor),
    withEntryRule(openingPairSetupSpec, openingAdmissionModeFor),
    withEntryRule(rollingSetupSpec, rollingAdmissionModeFor),
  ],
  {
    requiredTags: XENON_ORDER_TAGS,
    maxAdmittedGroupsPerBatch: 4,
    maxAdmittedLegsPerBatch: 12,
  },
)
