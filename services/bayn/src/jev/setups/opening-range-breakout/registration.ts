import { Result } from 'effect'

import { compareCodePoint } from '../../../compare'
import { canonicalHashV1Result } from '../../../hash'
import { freezeEvidence } from '../../../immutable-evidence'
import { currentEquityUniverse, sp100EntrySymbols } from '../../../strategy/intraday-market'
import { XENON_ORDER_TAGS } from '../../../strategy/xenon-intraday-core/signals'
import { operationalReliabilityPolicy } from '../../../system-assessment/operational-period'
import { JevAcceptanceVersion } from '../../acceptance'
import type { JevRequest } from '../../contract'
import {
  compileServingPolicy,
  defaultExitAdviceManagementRule,
  incumbentXenonServingPolicy,
  type AnySetupDefinition,
  type CompiledServingPolicy,
  type SessionSchedule,
  type SetupDefinition,
  type SetupVersion,
} from '../index'
import {
  OPENING_RANGE_FIRST_COMPLETED_MINUTE,
  OPENING_RANGE_MINUTES,
  OPENING_RANGE_TAGS,
  type OpeningRangeBreakoutParameters,
  type OpeningRangeEntryFacts,
  type OpeningRangeManagementFacts,
  type OpeningRangeTag,
} from './breakout'
import {
  OPENING_RANGE_ENTRY_QUESTIONS,
  OPENING_RANGE_EXIT_QUESTIONS,
  createOpeningRangeEntryRule,
  createOpeningRangeExitRule,
  type BuiltOpeningRangeJevRequest,
  type OpeningRangeEntryJudgment,
  type OpeningRangeExitJudgment,
} from './jev-rules'

export const OPENING_RANGE_BREAKOUT_SETUP_ID = 'opening-range-breakout' as const
export const OPENING_RANGE_BREAKOUT_FAMILY = 'OPENING_RANGE_BREAKOUT' as const
export const OPENING_RANGE_BREAKOUT_VERSION = '1.0.0' as const

export interface OpeningRangeBreakoutSetupDefinition extends SetupDefinition<
  OpeningRangeEntryFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeEntryFacts,
  OpeningRangeEntryJudgment,
  OpeningRangeManagementFacts,
  BuiltOpeningRangeJevRequest,
  OpeningRangeManagementFacts,
  OpeningRangeExitJudgment,
  JevRequest,
  JevRequest
> {
  readonly tags: readonly OpeningRangeTag[]
}

const hashCanonical = (label: string, value: unknown): string => {
  const hashed = canonicalHashV1Result(value)
  if (Result.isFailure(hashed)) throw new Error(`Failed to hash ${label}`)
  return hashed.success
}

export const defaultOpeningRangeBreakoutParameters: OpeningRangeBreakoutParameters = freezeEvidence({
  candidateSymbols: [...sp100EntrySymbols]
    .filter((symbol) => currentEquityUniverse.symbols.includes(symbol))
    .sort(compareCodePoint),
  decisionDelaySeconds: 1,
  entryCutoffMinutesBeforeClose: 15,
  flattenBeforeCloseMinutes: 5,
  maximumHoldingMinutes: 90,
  minimumRemainingHoldMinutes: 5,
  maximumQuoteAgeMs: 5_000,
  maximumSpreadBps: 25,
  protectiveStopBps: 60,
  stopLimitSlippageBps: 15,
  entryLimitSlippageBps: 10,
  profitTargetBps: 120,
  minEntryIdentifiableMicros: '700000',
  minEntryConvictionMicros: '600000',
  minEntryStructureProbMicros: '550000',
  maxEntryFalseBreakoutMicros: '400000',
  minExitIdentifiableMicros: '700000',
  minExitFailureConfirmedMicros: '650000',
  minExitFailedBreakoutProbMicros: '550000',
})

const OPENING_RANGE_BEHAVIOR_MATERIAL = Object.freeze({
  setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
  family: OPENING_RANGE_BREAKOUT_FAMILY,
  version: OPENING_RANGE_BREAKOUT_VERSION,
  openingRangeMinutes: OPENING_RANGE_MINUTES,
  confirmationBars: 2,
  equalityRule: 'RESET_STREAK',
  exitTrigger: 'RETURN_INSIDE_FROZEN_RANGE_JEV_CONFIRMATION',
  mandatoryProtection: 'SHARED_BAYN_EXIT_AND_DEADLINES',
})

/**
 * Constructs a generic typed `SetupDefinition` for the research-only opening-range breakout strategy.
 * Never registered in `incumbentXenonServingPolicy`.
 */
export const createOpeningRangeBreakoutSetup = (
  overrides?: Partial<OpeningRangeBreakoutParameters>,
): OpeningRangeBreakoutSetupDefinition => {
  const params: OpeningRangeBreakoutParameters = freezeEvidence({
    ...defaultOpeningRangeBreakoutParameters,
    ...overrides,
    candidateSymbols: [
      ...new Set(overrides?.candidateSymbols ?? defaultOpeningRangeBreakoutParameters.candidateSymbols),
    ].sort(compareCodePoint),
  })

  const schedule: SessionSchedule = freezeEvidence({
    fixedMinutes: [],
    rolling: {
      firstMinute: OPENING_RANGE_FIRST_COMPLETED_MINUTE,
      intervalMinutes: 1,
      lookbackMinutes: OPENING_RANGE_FIRST_COMPLETED_MINUTE + 1,
      minimumMinutesBeforeFlatten: Math.max(
        params.minimumRemainingHoldMinutes,
        params.entryCutoffMinutesBeforeClose - params.flattenBeforeCloseMinutes,
      ),
      latestExitMinute: 390 - params.flattenBeforeCloseMinutes,
    },
    graceMinutes: 0,
    hardFlatBeforeCloseMinutes: params.flattenBeforeCloseMinutes,
    concurrentWindowRule: 'SAME_WINDOW_ONLY',
  })

  const tags: readonly OpeningRangeTag[] = freezeEvidence([OPENING_RANGE_TAGS.long, OPENING_RANGE_TAGS.short])

  const entryRule = createOpeningRangeEntryRule(params)
  const exitRule = createOpeningRangeExitRule(params)

  const behaviorHash = hashCanonical('orbBehavior', {
    ...OPENING_RANGE_BEHAVIOR_MATERIAL,
    entryQuestions: OPENING_RANGE_ENTRY_QUESTIONS,
    exitQuestions: OPENING_RANGE_EXIT_QUESTIONS,
  })
  const parameterHash = hashCanonical('orbParameters', { params, schedule, tags })
  const versionHash = hashCanonical('orbVersion', {
    setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
    family: OPENING_RANGE_BREAKOUT_FAMILY,
    version: OPENING_RANGE_BREAKOUT_VERSION,
    behaviorHash,
    parameterHash,
  })

  const ref: SetupVersion = freezeEvidence({
    setupId: OPENING_RANGE_BREAKOUT_SETUP_ID,
    family: OPENING_RANGE_BREAKOUT_FAMILY,
    version: OPENING_RANGE_BREAKOUT_VERSION,
    behaviorHash,
    parameterHash,
    versionHash,
  })

  return freezeEvidence({
    ref,
    priority: 50,
    schedule,
    inputs: {
      symbols: params.candidateSymbols,
      requiredPriorSessions: 0,
      requiredLookbackMinutes: OPENING_RANGE_FIRST_COMPLETED_MINUTE + 1,
      requiresOpeningHistory: true,
      requiresObservedQuotes: true,
      requiresOrderFlow: false,
    },
    requiresCompletePair: false,
    tags,
    entry: entryRule,
    management: defaultExitAdviceManagementRule,
    exit: exitRule,
  })
}

export const openingRangeBreakoutEntryRule = createOpeningRangeEntryRule(defaultOpeningRangeBreakoutParameters)
export const openingRangeBreakoutExitRule = createOpeningRangeExitRule(defaultOpeningRangeBreakoutParameters)
export const openingRangeBreakoutSetup: OpeningRangeBreakoutSetupDefinition = createOpeningRangeBreakoutSetup()

/** Research-only registration metadata. Serving membership in `incumbentXenonServingPolicy` is unchanged. */
export const openingRangeBreakoutRegistration = freezeEvidence({
  setupId: openingRangeBreakoutSetup.ref.setupId,
  family: openingRangeBreakoutSetup.ref.family,
  version: openingRangeBreakoutSetup.ref.version,
  versionHash: openingRangeBreakoutSetup.ref.versionHash,
  servingStatus: 'RESEARCH_ONLY' as const,
  grantsLiveCapitalAuthority: false as const,
  environment: 'PAPER' as const,
  requiredAuthority: 'QUALIFIED_PAPER' as const,
  requiredAcceptanceVersion: JevAcceptanceVersion.Current,
  operationalReliabilityPolicy,
})

/**
 * Compiles an isolated research policy using the shared `compileServingPolicy`.
 * Never mutates `incumbentXenonServingPolicy`.
 */
export const compileResearchOpeningRangePolicy = (options?: {
  readonly includeIncumbent?: boolean
  readonly setup?: OpeningRangeBreakoutSetupDefinition
}): CompiledServingPolicy<AnySetupDefinition> => {
  const setup = options?.setup ?? openingRangeBreakoutSetup
  if (options?.includeIncumbent === true) {
    return compileServingPolicy<AnySetupDefinition>([...incumbentXenonServingPolicy.setups, setup], {
      requiredTags: [...XENON_ORDER_TAGS, ...setup.tags],
      maxAdmittedGroupsPerBatch: 4,
      maxAdmittedLegsPerBatch: 12,
    })
  }
  return compileServingPolicy<AnySetupDefinition>([setup], {
    requiredTags: setup.tags,
    maxAdmittedGroupsPerBatch: 4,
    maxAdmittedLegsPerBatch: 12,
  })
}
