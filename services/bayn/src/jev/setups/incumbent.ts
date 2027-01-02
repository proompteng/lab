import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import type { IntradayQuote } from '../../market-data/intraday/model'
import { quantityScale } from '../../quantity'
import { defaultXenonIntradayCorePolicy as policy } from '../../strategy/xenon-intraday-core/policy'
import { XENON_ORDER_TAGS, type XenonOrderTag } from '../../strategy/xenon-intraday-core/signals'
import type { JevRequest } from '../contract'
import type { EntryInferenceMaterial } from '../entry-inference-input'
import {
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  buildJevExitAdviceRequest,
  evaluateJevExitAdviceResponse,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
  type JevExitAdviceDecision,
  type JevExitAdviceFacts,
} from '../exit-advice'
import { usesXenonVetoes, v60EquityPolicy } from '../protocol-schema'
import {
  buildV59XenonJevRequestFromEntryInput,
  type BuiltV59XenonCandidateRequest,
} from '../v59-xenon-candidate-request'
import type { XenonDirection, XenonSessionWindow } from '../v59-xenon-features'
import { evaluateV59XenonJevFilter, type V59XenonAdmissionMode, type V59XenonFilterDecision } from '../v59-xenon-filter'
import { V59_XENON_QUESTION_NAMES, type V59XenonJevRequest } from '../v59-xenon-prompt'
import { isV60PaperXenonProtocol } from '../xenon-rolling-flags'
import {
  INCUMBENT_SETUP_IDS,
  OPENING_DIRECTIONAL_LEGS,
  OPENING_DIRECTIONAL_SCHEDULE,
  OPENING_PAIR_LEGS,
  OPENING_PAIR_SCHEDULE,
  ROLLING_LEGS,
  ROLLING_SCHEDULE,
  evaluateOpeningDirectionalPrecommit,
  evaluateOpeningPairPrecommit,
  incumbentEffectiveHoldMinutes,
  incumbentMetadataHashes,
  requireIncumbentLeg,
  type OpeningPrecommitEvaluation,
  type OpeningPrecommitLeg,
  type XenonLegDefinition,
} from './incumbent-metadata'
import { compileServingPolicy, lookupSetupByTag } from './registry'
import type {
  ExitAdviceQuoteStateInput,
  ExitAdviceStillAppliesFacts,
  ExitAdviceWindowSummary,
  ExitAdviceZone,
  ExitAdviceZoneInput,
  JevRule,
  ManagementRule,
  SetupDefinition,
  SetupProtocolIdentity,
} from './types'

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

const roundBps = (value: number): number => Math.round(value * 100) / 100

const computeExitSpreadBps = (bid: number, ask: number): number => {
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) return Number.POSITIVE_INFINITY
  const mid = 0.5 * (bid + ask)
  return mid > 0 ? ((ask - bid) / mid) * 10_000 : Number.POSITIVE_INFINITY
}

const computeDirectionalReturnBps = (entryPrice: number, exitPrice: number, side: 'LONG' | 'SHORT'): number => {
  if (entryPrice <= 0 || exitPrice <= 0) return 0
  return side === 'LONG'
    ? ((exitPrice - entryPrice) / entryPrice) * 10_000
    : ((entryPrice - exitPrice) / entryPrice) * 10_000
}

const classifyIncumbentExitAdviceZone = (input: ExitAdviceZoneInput): ExitAdviceZone => {
  if (
    input.netUnrealizedBps <= jevExitAdvicePolicy.failedThesisZoneMaxNetBps ||
    (input.elapsedHoldMinutes >= jevExitAdvicePolicy.failedThesisZoneStallMinutes &&
      input.netUnrealizedBps <= jevExitAdvicePolicy.failedThesisZoneStallMaxNetBps)
  ) {
    return 'FAILED_TRADE'
  }
  if (
    input.reachedSustainedWinner30bp &&
    input.netUnrealizedBps >= jevExitAdvicePolicy.winnerZoneMinNetBps &&
    input.givebackFromPeakBps !== null &&
    input.givebackFromPeakBps >= jevExitAdvicePolicy.winnerZoneMinGivebackBps &&
    input.barConfirmedGivebackBps !== null &&
    input.barConfirmedGivebackBps >= jevExitAdvicePolicy.winnerZoneMinBarGivebackBps &&
    input.givebackShareOfPeak !== null &&
    input.givebackShareOfPeak >= jevExitAdvicePolicy.winnerZoneMinGivebackShare
  ) {
    return 'SUSTAINED_WINNER'
  }
  return 'NEUTRAL'
}

const makeExitAdviceManagementRule = (ruleId: string): ManagementRule =>
  Object.freeze({
    ruleId,
    policyHash: jevExitAdvicePolicyHash,
    isActionableZone: (zone: ExitAdviceZone): boolean => zone === 'FAILED_TRADE' || zone === 'SUSTAINED_WINNER',
    classifyZone: classifyIncumbentExitAdviceZone,
    recheckCachedZone: (windowBars: ExitAdviceWindowSummary, quoteState: ExitAdviceQuoteStateInput): ExitAdviceZone => {
      const effectivePeak = windowBars.effectivePeakNetBps
      const givebackFromPeakBps =
        effectivePeak === null ? null : roundBps(Math.max(0, effectivePeak - quoteState.netUnrealizedBps))
      const givebackShareOfPeak =
        effectivePeak !== null && effectivePeak > 0 && givebackFromPeakBps !== null
          ? Math.min(1, Math.round((givebackFromPeakBps / effectivePeak) * 10_000) / 10_000)
          : null
      const zone = classifyIncumbentExitAdviceZone({
        reachedSustainedWinner30bp: windowBars.reachedSustainedWinner30bp,
        netUnrealizedBps: quoteState.netUnrealizedBps,
        elapsedHoldMinutes: quoteState.elapsedHoldMinutes,
        givebackFromPeakBps,
        barConfirmedGivebackBps: windowBars.barConfirmedGivebackBps,
        givebackShareOfPeak,
      })
      const thinOrWide = quoteState.depthCondition === 'THIN' || quoteState.spreadCondition === 'WIDE'
      const confirmedByBars =
        zone === 'FAILED_TRADE'
          ? windowBars.failedConfirmedByBars
          : windowBars.barConfirmedGivebackBps !== null &&
            windowBars.barConfirmedGivebackBps >= jevExitAdvicePolicy.protectWinnerMinGivebackBps
      return thinOrWide && !confirmedByBars ? 'NEUTRAL' : zone
    },
    stillApplies: (facts: ExitAdviceStillAppliesFacts, quote: IntradayQuote): boolean => {
      const short = facts.positionSide === 'SHORT'
      const depth = short ? quote.askSize : quote.bidSize
      const spread = computeExitSpreadBps(quote.bidPrice, quote.askPrice)
      if (quote.symbol !== facts.symbol || depth <= 0 || spread > JEV_EXIT_ADVICE_MAX_SPREAD_BPS) return false
      if (spread > 20 && facts.spreadCondition !== 'WIDE') return false
      if (depth * Number(quantityScale) < Math.abs(Number(facts.quantityAtoms)) && facts.depthCondition !== 'THIN') {
        return false
      }
      const executable = short ? quote.askPrice : quote.bidPrice
      const gross = roundBps(
        computeDirectionalReturnBps(Number(facts.fillBasisPriceMicros) / 1_000_000, executable, facts.positionSide),
      )
      const netUnrealizedBps = roundBps(gross - facts.estimatedRoundTripFeeBps)
      const effectivePeak = facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps
      const givebackFromPeakBps =
        effectivePeak === null ? null : roundBps(Math.max(0, effectivePeak - netUnrealizedBps))
      const givebackShareOfPeak =
        effectivePeak !== null && effectivePeak > 0 && givebackFromPeakBps !== null
          ? Math.min(1, Math.round((givebackFromPeakBps / effectivePeak) * 10_000) / 10_000)
          : null
      const zone = classifyIncumbentExitAdviceZone({
        reachedSustainedWinner30bp: facts.reachedSustainedWinner30bp,
        netUnrealizedBps,
        elapsedHoldMinutes: facts.elapsedHoldMinutes,
        givebackFromPeakBps,
        barConfirmedGivebackBps: facts.barConfirmedGivebackBps,
        givebackShareOfPeak,
      })
      if (zone !== facts.actionableZone) return false
      const refreshedThinOrWide = spread > 20 || depth * Number(quantityScale) < Math.abs(Number(facts.quantityAtoms))
      if (
        refreshedThinOrWide &&
        zone === 'SUSTAINED_WINNER' &&
        (facts.barConfirmedGivebackBps === null ||
          facts.barConfirmedGivebackBps < jevExitAdvicePolicy.protectWinnerMinGivebackBps)
      ) {
        return false
      }
      return true
    },
  })

/** Explicit management rule for non-Xenon legacy/chart Jev positions. Never used as an implicit fallback for unknown Xenon tags. */
export const defaultExitAdviceManagementRule: ManagementRule = makeExitAdviceManagementRule(
  'bayn.jev-exit-advice.default.v1',
)

const xenonEntryQuestions = Object.freeze({
  questionSetId: 'bayn.xenon-jev-single-stage.v1',
  questionNames: Object.freeze(Object.values(V59_XENON_QUESTION_NAMES)),
})

const makeXenonEntryRule = (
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

const exitAdviceJevRuleImpl: ExitAdviceJevRule = {
  questions: Object.freeze({
    questionSetId: 'bayn.jev-exit-advice.v1',
    questionNames: Object.freeze(Object.values(JEV_EXIT_ADVICE_QUESTION_NAMES)),
  }),
  present: buildJevExitAdviceRequest,
  interpret: (answer, facts) =>
    evaluateJevExitAdviceResponse({
      facts,
      request: answer.request,
      rawResponse: answer.response,
    }),
}

export const defaultExitAdviceJevRule: ExitAdviceJevRule = Object.freeze(exitAdviceJevRuleImpl)

const hashParam = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))

const openingDirectionalParamHash = hashParam({
  schedule: OPENING_DIRECTIONAL_SCHEDULE,
  legs: OPENING_DIRECTIONAL_LEGS,
  exitAdvicePolicyHash: jevExitAdvicePolicyHash,
})

const openingPairParamHash = hashParam({
  schedule: OPENING_PAIR_SCHEDULE,
  legs: OPENING_PAIR_LEGS,
  exitAdvicePolicyHash: jevExitAdvicePolicyHash,
})

const rollingParamHash = hashParam({
  schedule: ROLLING_SCHEDULE,
  legs: ROLLING_LEGS,
  exitAdvicePolicyHash: jevExitAdvicePolicyHash,
})

const openingAdmissionModeFor = (protocol: SetupProtocolIdentity): V59XenonAdmissionMode =>
  isV60PaperXenonProtocol(protocol)
    ? v60EquityPolicy.admission.opening
    : usesXenonVetoes(protocol)
      ? 'VETO_ONLY'
      : 'CONVICTION'

const rollingAdmissionModeFor = (protocol: SetupProtocolIdentity): V59XenonAdmissionMode =>
  isV60PaperXenonProtocol(protocol)
    ? v60EquityPolicy.admission.rolling
    : usesXenonVetoes(protocol)
      ? 'VETO_ONLY'
      : 'CONVICTION'

const openingDirectionalSetupImpl: IncumbentXenonSetupDefinition = {
  ref: Object.freeze({
    setupId: INCUMBENT_SETUP_IDS.openingDirectional,
    family: 'OPENING_DIRECTIONAL',
    version: '1.0.0',
    behaviorHash: incumbentMetadataHashes.openingDirectionalBehaviorHash,
    parameterHash: openingDirectionalParamHash,
    versionHash: hashParam({
      setupId: INCUMBENT_SETUP_IDS.openingDirectional,
      behaviorHash: incumbentMetadataHashes.openingDirectionalBehaviorHash,
      parameterHash: openingDirectionalParamHash,
    }),
  }),
  priority: 300,
  schedule: OPENING_DIRECTIONAL_SCHEDULE,
  inputs: Object.freeze({
    symbols: policy.candidateSymbols,
    requiredPriorSessions: policy.lookbackSessions,
    requiredLookbackMinutes: 2,
    requiresOpeningHistory: true,
    requiresObservedQuotes: true,
    requiresOrderFlow: false,
  }),
  requiresCompletePair: true,
  tags: Object.freeze(OPENING_DIRECTIONAL_LEGS.map((leg) => leg.tag)),
  legDefinitions: OPENING_DIRECTIONAL_LEGS,
  admissionModeFor: openingAdmissionModeFor,
  resolveSessionWindow: (input) => requireIncumbentLeg(input.tag).baseSessionWindow,
  effectiveHoldMinutes: incumbentEffectiveHoldMinutes,
  evaluateOpeningPrecommit: ({ legs, hedgeHeld, dirHeld }) =>
    evaluateOpeningDirectionalPrecommit({ legs, hedgeHeld, dirHeld }),
  entry: makeXenonEntryRule(openingAdmissionModeFor),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.opening-directional.v1'),
  exit: defaultExitAdviceJevRule,
}

export const openingDirectionalSetup: IncumbentXenonSetupDefinition = Object.freeze(openingDirectionalSetupImpl)

const openingPairSetupImpl: IncumbentXenonSetupDefinition = {
  ref: Object.freeze({
    setupId: INCUMBENT_SETUP_IDS.openingPair,
    family: 'OPENING_PAIR',
    version: '1.0.0',
    behaviorHash: incumbentMetadataHashes.openingPairBehaviorHash,
    parameterHash: openingPairParamHash,
    versionHash: hashParam({
      setupId: INCUMBENT_SETUP_IDS.openingPair,
      behaviorHash: incumbentMetadataHashes.openingPairBehaviorHash,
      parameterHash: openingPairParamHash,
    }),
  }),
  priority: 200,
  schedule: OPENING_PAIR_SCHEDULE,
  inputs: Object.freeze({
    symbols: policy.candidateSymbols,
    requiredPriorSessions: policy.lookbackSessions,
    requiredLookbackMinutes: 30,
    requiresOpeningHistory: true,
    requiresObservedQuotes: true,
    requiresOrderFlow: false,
  }),
  requiresCompletePair: true,
  tags: Object.freeze(OPENING_PAIR_LEGS.map((leg) => leg.tag)),
  legDefinitions: OPENING_PAIR_LEGS,
  admissionModeFor: openingAdmissionModeFor,
  resolveSessionWindow: (input) => requireIncumbentLeg(input.tag).baseSessionWindow,
  effectiveHoldMinutes: incumbentEffectiveHoldMinutes,
  evaluateOpeningPrecommit: ({ legs, filledLongs, filledShorts }) =>
    evaluateOpeningPairPrecommit({ legs, filledLongs, filledShorts }),
  entry: makeXenonEntryRule(openingAdmissionModeFor),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.opening-pair.v1'),
  exit: defaultExitAdviceJevRule,
}

export const openingPairSetup: IncumbentXenonSetupDefinition = Object.freeze(openingPairSetupImpl)

const rollingSetupImpl: IncumbentXenonSetupDefinition = {
  ref: Object.freeze({
    setupId: INCUMBENT_SETUP_IDS.rolling,
    family: 'ROLLING',
    version: '1.0.0',
    behaviorHash: incumbentMetadataHashes.rollingBehaviorHash,
    parameterHash: rollingParamHash,
    versionHash: hashParam({
      setupId: INCUMBENT_SETUP_IDS.rolling,
      behaviorHash: incumbentMetadataHashes.rollingBehaviorHash,
      parameterHash: rollingParamHash,
    }),
  }),
  priority: 100,
  schedule: ROLLING_SCHEDULE,
  inputs: Object.freeze({
    symbols: policy.candidateSymbols,
    requiredPriorSessions: policy.lookbackSessions,
    requiredLookbackMinutes: ROLLING_SCHEDULE.rolling!.lookbackMinutes,
    requiresOpeningHistory: false,
    requiresObservedQuotes: true,
    requiresOrderFlow: false,
  }),
  requiresCompletePair: false,
  tags: Object.freeze(ROLLING_LEGS.map((leg) => leg.tag)),
  legDefinitions: ROLLING_LEGS,
  admissionModeFor: rollingAdmissionModeFor,
  resolveSessionWindow: (input) => {
    requireIncumbentLeg(input.tag)
    if (input.effectiveHoldMinutes <= 45) return 'LATE_SESSION'
    if (input.effectiveHoldMinutes < input.policyBaseHoldMinutes) return 'AFTERNOON_SESSION'
    if (input.signalMinute !== undefined && input.signalMinute < 120) return 'LATE_MORNING'
    return 'MIDDAY_SESSION'
  },
  effectiveHoldMinutes: incumbentEffectiveHoldMinutes,
  entry: makeXenonEntryRule(rollingAdmissionModeFor),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.rolling.v1'),
  exit: defaultExitAdviceJevRule,
}

export const rollingSetup: IncumbentXenonSetupDefinition = Object.freeze(rollingSetupImpl)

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
  if (typeof source === 'object' && source !== null && 'tag' in source) {
    const tag = (source as { readonly tag?: unknown }).tag
    if (typeof tag === 'string') {
      const resolved = lookupSetupByTag(incumbentXenonServingPolicy, tag)
      if (Result.isFailure(resolved)) throw resolved.failure
      return { management: resolved.success.management, exit: resolved.success.exit }
    }
  }
  return defaultExitControls
}

export const resolveManagementRuleForExitPlanSource = (source: unknown): ManagementRule =>
  resolveExitControlsForExitPlanSource(source).management
