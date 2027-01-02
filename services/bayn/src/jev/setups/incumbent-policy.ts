import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import type { IntradayQuote } from '../../market-data/intraday/model'
import { quantityScale } from '../../quantity'
import { defaultXenonIntradayCorePolicy as policy } from '../../strategy/xenon-intraday-core/policy'
import { XENON_ORDER_TAGS, type XenonOrderTag } from '../../strategy/xenon-intraday-core/signals'
import {
  computeExitSpreadBps,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
} from '../exit-advice-policy'
import { v60XenonAdmissionPolicy } from '../v47-equity-policy'
import type { XenonSessionWindow } from '../v59-xenon-features'
import { V59_XENON_QUESTION_NAMES } from '../v59-xenon-prompt'
import { isJevProtocolV62OrNewer } from '../protocol-features'
import { isPaperXenonV60OrNewerProtocol } from '../xenon-rolling-flags'
import { incumbentSetupBuilderIdentity } from './builder-identity'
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
import { compileServingPolicy } from './registry'
import type {
  AnySetupDefinition,
  ExitAdviceQuoteStateInput,
  ExitAdviceStillAppliesFacts,
  ExitAdviceWindowSummary,
  ExitAdviceZone,
  ExitAdviceZoneInput,
  ManagementRule,
  SetupProtocolIdentity,
} from './types'

const RETAINED_V59_VETO_EQUITY_POLICY_HASHES = new Set([
  '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89',
  'a1bd657e426ec3752d5575b1e3360bd29722c9c5c53278c4cdeb97eaf82f17a8',
])

const usesRetainedV59XenonVetoes = (protocol: SetupProtocolIdentity): boolean =>
  protocol.schemaVersion === 'bayn.jev.protocol.v59' &&
  protocol.equityPolicyHash !== undefined &&
  RETAINED_V59_VETO_EQUITY_POLICY_HASHES.has(protocol.equityPolicyHash)

export type IncumbentAdmissionMode = 'CONVICTION' | 'VETO_ONLY'

export interface IncumbentXenonSetupSpec extends AnySetupDefinition {
  readonly tags: readonly XenonOrderTag[]
  readonly legDefinitions: readonly XenonLegDefinition[]
  readonly admissionModeFor: (protocol: SetupProtocolIdentity) => IncumbentAdmissionMode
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

export const makeExitAdviceManagementRule = (ruleId: string): ManagementRule =>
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

export const xenonEntryQuestions = Object.freeze({
  questionSetId: 'bayn.xenon-jev-single-stage.v1',
  questionNames: Object.freeze(Object.values(V59_XENON_QUESTION_NAMES)),
})

export const exitAdviceQuestions = Object.freeze({
  questionSetId: 'bayn.jev-exit-advice.v1',
  questionNames: Object.freeze(Object.values(JEV_EXIT_ADVICE_QUESTION_NAMES)),
})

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

export const openingAdmissionModeFor = (protocol: SetupProtocolIdentity): IncumbentAdmissionMode =>
  isPaperXenonV60OrNewerProtocol(protocol) || isJevProtocolV62OrNewer(protocol)
    ? v60XenonAdmissionPolicy.opening
    : usesRetainedV59XenonVetoes(protocol)
      ? 'VETO_ONLY'
      : 'CONVICTION'

export const rollingAdmissionModeFor = (protocol: SetupProtocolIdentity): IncumbentAdmissionMode =>
  isPaperXenonV60OrNewerProtocol(protocol) || isJevProtocolV62OrNewer(protocol)
    ? v60XenonAdmissionPolicy.rolling
    : usesRetainedV59XenonVetoes(protocol)
      ? 'VETO_ONLY'
      : 'CONVICTION'

export const openingDirectionalSetupSpec: IncumbentXenonSetupSpec = Object.freeze<IncumbentXenonSetupSpec>({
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
  builderIdentity: incumbentSetupBuilderIdentity(INCUMBENT_SETUP_IDS.openingDirectional),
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
  entry: Object.freeze({ questions: xenonEntryQuestions }),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.opening-directional.v1'),
  exit: Object.freeze({ questions: exitAdviceQuestions }),
})

export const openingPairSetupSpec: IncumbentXenonSetupSpec = Object.freeze<IncumbentXenonSetupSpec>({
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
  builderIdentity: incumbentSetupBuilderIdentity(INCUMBENT_SETUP_IDS.openingPair),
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
  entry: Object.freeze({ questions: xenonEntryQuestions }),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.opening-pair.v1'),
  exit: Object.freeze({ questions: exitAdviceQuestions }),
})

export const rollingSetupSpec: IncumbentXenonSetupSpec = Object.freeze<IncumbentXenonSetupSpec>({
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
  builderIdentity: incumbentSetupBuilderIdentity(INCUMBENT_SETUP_IDS.rolling),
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
  entry: Object.freeze({ questions: xenonEntryQuestions }),
  management: makeExitAdviceManagementRule('bayn.jev-exit-advice.rolling.v1'),
  exit: Object.freeze({ questions: exitAdviceQuestions }),
})

/**
 * Pure leaf compiled descriptor of the 3 incumbent serving setups (zero runtime rule imports).
 * Consumed by serving-policy.ts and setup-binding.ts to keep the module graph strictly acyclic.
 */
export const incumbentXenonPolicyDescriptor = compileServingPolicy(
  [openingDirectionalSetupSpec, openingPairSetupSpec, rollingSetupSpec],
  {
    requiredTags: XENON_ORDER_TAGS,
    maxAdmittedGroupsPerBatch: 4,
    maxAdmittedLegsPerBatch: 12,
  },
)
