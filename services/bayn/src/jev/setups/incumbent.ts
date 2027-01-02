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
import { compileServingPolicy, lookupSetupById, lookupSetupByTag } from './registry'
import type {
  AnySetupDefinition,
  CompiledServingPolicy,
  JevRule,
  ManagementRule,
  SetupDefinition,
  SetupProtocolIdentity,
  SetupWorkflowAdapter,
} from './types'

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

export type ExitControlsForPosition =
  | {
      readonly kind: 'INCUMBENT'
      readonly management: ManagementRule
      readonly exit: ExitAdviceJevRule
    }
  | {
      readonly kind: 'WORKFLOW'
      readonly management: ManagementRule
      readonly setup: AnySetupDefinition
      readonly workflow: SetupWorkflowAdapter<unknown, unknown>
    }

const defaultExitControls: ExitControlsForPosition = Object.freeze({
  kind: 'INCUMBENT',
  management: defaultExitAdviceManagementRule,
  exit: defaultExitAdviceJevRule,
})

/**
 * Resolves the owning exit/management controls strictly from a position's funded exit-plan source
 * against the caller's compiled `policy` (defaulting to `incumbentXenonServingPolicy`).
 * - For `SETUP_POLICY` positions, requires the owning setup id, version hash, tag, and workflow adapter in `policy`.
 * - For tagged incumbent positions (`tag` present on `levels.source`), rejects unknown or removed tags in `policy`.
 * - For non-tagged legacy/chart Jev positions (no `tag`), returns the explicit default exit-advice controls.
 */
export const resolveExitControlsForExitPlanSource = (
  source: unknown,
  policy: CompiledServingPolicy<AnySetupDefinition> = incumbentXenonServingPolicy,
): ExitControlsForPosition => {
  if (typeof source === 'object' && source !== null) {
    if ('setup' in source && (source as { readonly setup?: unknown }).setup === 'SETUP_POLICY') {
      const candidate = source as {
        readonly setupId?: unknown
        readonly setupVersionHash?: unknown
        readonly tag?: unknown
      }
      if (
        typeof candidate.setupId !== 'string' ||
        typeof candidate.setupVersionHash !== 'string' ||
        typeof candidate.tag !== 'string'
      ) {
        throw new JevContractError({ message: 'Setup policy exit plan source is missing required identity fields' })
      }
      const resolved = lookupSetupById(policy, candidate.setupId)
      if (
        Result.isFailure(resolved) ||
        resolved.success.workflow === undefined ||
        resolved.success.ref.versionHash !== candidate.setupVersionHash ||
        resolved.success.tags?.includes(candidate.tag) !== true
      ) {
        throw new JevContractError({
          message: `Setup ${candidate.setupId} is not registered with matching version in active serving policy`,
        })
      }
      return {
        kind: 'WORKFLOW',
        management: resolved.success.management,
        setup: resolved.success,
        workflow: resolved.success.workflow,
      }
    }
    if ('tag' in source) {
      const tag = (source as { readonly tag?: unknown }).tag
      if (typeof tag === 'string') {
        const resolved = lookupSetupByTag(policy, tag)
        if (Result.isFailure(resolved)) throw resolved.failure
        const exitRule = resolved.success.exit as ExitAdviceJevRule
        if (typeof exitRule.present !== 'function' || typeof exitRule.interpret !== 'function') {
          throw new JevContractError({ message: `Setup for tag ${tag} does not expose an incumbent exit rule` })
        }
        return { kind: 'INCUMBENT', management: resolved.success.management, exit: exitRule }
      }
    }
  }
  return defaultExitControls
}

export const resolveManagementRuleForExitPlanSource = (source: unknown): ManagementRule =>
  resolveExitControlsForExitPlanSource(source).management

export { defaultExitAdviceManagementRule }
