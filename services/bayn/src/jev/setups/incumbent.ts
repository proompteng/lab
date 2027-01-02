import { Result } from 'effect'

import { XENON_ORDER_TAGS, type XenonOrderTag } from '../../strategy/xenon-intraday-core/signals'
import { JevContractError, type JevRequest } from '../contract'
import {
  buildJevExitAdviceRequest,
  evaluateJevExitAdviceResponse,
  type JevExitAdviceDecision,
  type JevExitAdviceFacts,
} from '../exit-advice'
import type { BuiltV59XenonCandidateRequest } from '../v59-xenon-candidate-request'
import type { XenonSessionWindow } from '../v59-xenon-features'
import type { V59XenonAdmissionMode, V59XenonFilterDecision } from '../v59-xenon-filter'
import type { V59XenonJevRequest } from '../v59-xenon-prompt'
import {
  makeXenonEntryRule,
  type XenonEntryInterpretFacts,
  type XenonEntryJevRule,
  type XenonEntryPresentInput,
} from './incumbent-entry'
import type { OpeningPrecommitEvaluation, OpeningPrecommitLeg, XenonLegDefinition } from './incumbent-metadata'
import {
  defaultExitAdviceManagementRule,
  exitAdviceQuestions,
  openingAdmissionModeFor,
  openingDirectionalSetupSpec,
  openingPairSetupSpec,
  rollingAdmissionModeFor,
  rollingSetupSpec,
} from './incumbent-policy'
import { compileServingPolicy, lookupSetupByTag } from './registry'
import type { JevRule, ManagementRule, SetupDefinition, SetupProtocolIdentity } from './types'

export type { XenonEntryInterpretFacts, XenonEntryJevRule, XenonEntryPresentInput }

export interface BuiltJevExitAdviceRequest {
  readonly request: JevRequest
  readonly requestHash: string
}

export type ExitAdviceJevRule = JevRule<
  JevExitAdviceFacts,
  BuiltJevExitAdviceRequest,
  JevExitAdviceFacts,
  JevExitAdviceDecision,
  JevRequest
>

export interface IncumbentXenonSetupDefinition extends SetupDefinition<
  XenonEntryPresentInput,
  BuiltV59XenonCandidateRequest,
  XenonEntryInterpretFacts,
  V59XenonFilterDecision,
  JevExitAdviceFacts,
  BuiltJevExitAdviceRequest,
  JevExitAdviceFacts,
  JevExitAdviceDecision,
  V59XenonJevRequest,
  JevRequest
> {
  readonly tags: readonly XenonOrderTag[]
  readonly legDefinitions: readonly XenonLegDefinition[]
  readonly admissionModeFor: (protocol: SetupProtocolIdentity) => V59XenonAdmissionMode
  readonly resolveSessionWindow: (input: {
    readonly tag: string
    readonly signalMinute?: number
    readonly effectiveHoldMinutes: number
    readonly policyBaseHoldMinutes: number
  }) => XenonSessionWindow
  readonly effectiveHoldMinutes: (input: {
    readonly tag: string
    readonly effectiveMinute: number
    readonly totalMinutes: number
  }) => number
  readonly evaluateOpeningPrecommit?: (input: {
    readonly legs: readonly OpeningPrecommitLeg[]
    readonly hedgeHeld: boolean
    readonly dirHeld: boolean
    readonly filledLongs: number
    readonly filledShorts: number
  }) => OpeningPrecommitEvaluation
}

const exitAdviceJevRuleImpl: ExitAdviceJevRule = {
  questions: exitAdviceQuestions,
  present: buildJevExitAdviceRequest,
  interpret: (answer, facts) =>
    evaluateJevExitAdviceResponse({
      facts,
      request: answer.request,
      rawResponse: answer.response,
    }),
}

export const defaultExitAdviceJevRule: ExitAdviceJevRule = Object.freeze(exitAdviceJevRuleImpl)

export const openingDirectionalSetup: IncumbentXenonSetupDefinition = Object.freeze({
  ...openingDirectionalSetupSpec,
  workflow: undefined,
  entry: makeXenonEntryRule(openingAdmissionModeFor),
  exit: defaultExitAdviceJevRule,
})

export const openingPairSetup: IncumbentXenonSetupDefinition = Object.freeze({
  ...openingPairSetupSpec,
  workflow: undefined,
  entry: makeXenonEntryRule(openingAdmissionModeFor),
  exit: defaultExitAdviceJevRule,
})

export const rollingSetup: IncumbentXenonSetupDefinition = Object.freeze({
  ...rollingSetupSpec,
  workflow: undefined,
  entry: makeXenonEntryRule(rollingAdmissionModeFor),
  exit: defaultExitAdviceJevRule,
})

/**
 * Compiled incumbent serving policy (strictly the 3 reviewed families covering the 9 active Xenon tags).
 * Fails fast at startup if any required tag is missing, duplicated, or malformed.
 * Experimental setups (PR7 same-cluster alternate, PR8 minute-17 breakout) are NEVER registered here.
 */
export const incumbentXenonServingPolicy = compileServingPolicy(
  [openingDirectionalSetup, openingPairSetup, rollingSetup],
  {
    requiredTags: XENON_ORDER_TAGS,
    maxAdmittedGroupsPerBatch: 4,
    maxAdmittedLegsPerBatch: 12,
  },
)

export interface ExitControlsForPosition {
  readonly management: ManagementRule
  readonly exit: ExitAdviceJevRule
}

const defaultExitControls: ExitControlsForPosition = Object.freeze({
  management: defaultExitAdviceManagementRule,
  exit: defaultExitAdviceJevRule,
})

/**
 * Resolves the owning ManagementRule and ExitAdviceJevRule strictly from a position's funded exit-plan source.
 * - For Xenon positions (`tag` present on `levels.source`), rejects unknown tags instead of silently falling back.
 * - For non-Xenon legacy/chart Jev positions (no `tag`), returns the explicit default exit-advice controls.
 */
export const resolveExitControlsForExitPlanSource = (source: unknown): ExitControlsForPosition => {
  if (typeof source === 'object' && source !== null) {
    if ('setup' in source && (source as { readonly setup?: unknown }).setup === 'INSTALLED_SETUP') {
      throw new JevContractError({ message: 'Installed setup exit controls require an explicit servingPolicy' })
    }
    if ('tag' in source) {
      const tag = (source as { readonly tag?: unknown }).tag
      if (typeof tag === 'string') {
        const resolved = lookupSetupByTag(incumbentXenonServingPolicy, tag)
        if (Result.isFailure(resolved)) throw resolved.failure
        return { management: resolved.success.management, exit: resolved.success.exit }
      }
    }
  }
  return defaultExitControls
}

export const resolveManagementRuleForExitPlanSource = (source: unknown): ManagementRule =>
  resolveExitControlsForExitPlanSource(source).management

export { defaultExitAdviceManagementRule }
