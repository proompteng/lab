import type { Result } from 'effect'

import type { MarketCalendarSession } from '../../broker/alpaca/model'
import type { IntradayQuote } from '../../market-data/intraday/model'
import type { MarketHours } from '../../market-hours'
import type { IsoDate } from '../../schemas'
import type { JevContractError, JevRequest } from '../contract'
import type { SessionClosedRoundTrip, SessionReentryPolicy } from '../session-reentry-policy'

export type SetupFamilyId = string
export type SetupSide = 'LONG' | 'SHORT'
export type SetupGraceMinutes = 0 | 2

export type ConcurrentWindowRule = 'SAME_WINDOW_ONLY' | 'ALLOW_PRIOR_OPENING_FOR_REBALANCE' | 'ALWAYS_ALLOW_ROLLING'

export interface SetupVersion {
  readonly setupId: string
  readonly family: SetupFamilyId
  readonly version: string
  readonly behaviorHash: string
  readonly parameterHash: string
  readonly versionHash: string
}

export interface FixedMinuteRule {
  readonly minute: number
  readonly requireFlattenMarginAtLeast?: number
  readonly requireOpenBeforeMax?: number
  readonly blockIfRollingPastLimit?: boolean
}

export interface RollingScheduleRule {
  readonly firstMinute: number
  readonly intervalMinutes: number
  readonly lookbackMinutes: number
  readonly minimumMinutesBeforeFlatten: number
  readonly latestExitMinute: number
}

export interface SessionSchedule {
  readonly fixedMinutes: readonly FixedMinuteRule[]
  readonly rolling: RollingScheduleRule | null
  readonly graceMinutes: SetupGraceMinutes
  readonly hardFlatBeforeCloseMinutes: number
  readonly concurrentWindowRule: ConcurrentWindowRule
  readonly allowConcurrentWhenOriginMinutes?: readonly number[]
}

export interface EvidenceRequirements {
  readonly symbols: readonly string[]
  readonly requiredPriorSessions: number
  readonly requiredLookbackMinutes: number
  readonly requiresOpeningHistory: boolean
  readonly requiresObservedQuotes: boolean
  readonly requiresOrderFlow: boolean
}

export interface DerivedHistoryRequirements {
  readonly maxPriorSessions: number
  readonly maxLookbackMinutes: number
  readonly requiresOpeningHistory: boolean
  readonly requiresObservedQuotes: boolean
  readonly requiresOrderFlow: boolean
}

export interface ReviewedQuestions {
  readonly questionSetId: string
  readonly questionNames: readonly string[]
}

export interface VerifiedAnswer<Request extends JevRequest = JevRequest, Response = unknown> {
  readonly request: Request
  readonly response: Response
  readonly requestHash?: string
  readonly responseHash?: string
}

export interface JevRule<
  PresentInput,
  Presented,
  InterpretFacts,
  Judgment,
  Request extends JevRequest = JevRequest,
  Response = unknown,
> {
  readonly questions: ReviewedQuestions
  readonly present: (
    input: PresentInput,
    servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
  ) => Result.Result<Presented, JevContractError>
  readonly interpret: (answer: VerifiedAnswer<Request, Response>, facts: InterpretFacts) => Judgment
}

export interface ProposalLeg {
  readonly setupRef: SetupVersion
  readonly symbol: string
  readonly side: SetupSide
  readonly role?: string
}

export interface ProposalBatch<Leg extends ProposalLeg = ProposalLeg> {
  readonly kind: 'PROPOSAL'
  readonly setupRef: SetupVersion
  readonly groupKey: string
  readonly priority: number
  readonly requiresCompletePair: boolean
  readonly legs: readonly Leg[]
}

export interface SetupGroupConflictAbstention {
  readonly groupKey: string
  readonly setupId: string
  readonly reason: 'CONFLICT_TIE_ABSTAIN' | 'OUTRANKED_BY_PRIORITY' | 'BATCH_GROUP_LIMIT' | 'BATCH_LEG_LIMIT'
  readonly conflictingSetupIds: readonly string[]
  readonly conflictingSymbols: readonly string[]
}

export interface SetupGroupConflictResolution<Leg extends ProposalLeg = ProposalLeg> {
  readonly admitted: readonly ProposalBatch<Leg>[]
  readonly abstained: readonly SetupGroupConflictAbstention[]
}

export interface SetupProtocolIdentity {
  readonly schemaVersion: string
  readonly equityPolicyHash?: string
  readonly entryMaxMinutesFromOpen?: number
  readonly decisionDelaySeconds?: 1 | 2
}

export type ExitAdviceZone = 'NEUTRAL' | 'FAILED_TRADE' | 'SUSTAINED_WINNER'

export interface ExitAdviceZoneInput {
  readonly reachedSustainedWinner30bp: boolean
  readonly netUnrealizedBps: number
  readonly elapsedHoldMinutes: number
  readonly givebackFromPeakBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly givebackShareOfPeak: number | null
}

export interface ExitAdviceWindowSummary {
  readonly postFillBarCount: number
  readonly reachedSustainedWinner30bp: boolean
  readonly effectivePeakNetBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly failedConfirmedByBars: boolean
  readonly estimatedRoundTripFeeBps: number
}

export interface ExitAdviceQuoteStateInput {
  readonly netUnrealizedBps: number
  readonly elapsedHoldMinutes: number
  readonly spreadCondition: 'TIGHT' | 'NORMAL' | 'WIDE'
  readonly depthCondition: 'ADEQUATE' | 'DEEP' | 'THIN'
}

export interface ExitAdviceStillAppliesFacts {
  readonly symbol: string
  readonly positionSide: SetupSide
  readonly quantityAtoms: string
  readonly fillBasisPriceMicros: string
  readonly estimatedRoundTripFeeBps: number
  readonly sustainedPeakFavorableExcursionBps: number | null
  readonly peakFavorableExcursionBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly elapsedHoldMinutes: number
  readonly reachedSustainedWinner30bp: boolean
  readonly spreadCondition: 'TIGHT' | 'NORMAL' | 'WIDE'
  readonly depthCondition: 'ADEQUATE' | 'DEEP' | 'THIN'
  readonly actionableZone: ExitAdviceZone
}

export interface ManagementRule {
  readonly ruleId: string
  readonly policyHash: string
  readonly isActionableZone: (zone: ExitAdviceZone) => boolean
  readonly classifyZone: (input: ExitAdviceZoneInput) => ExitAdviceZone
  readonly recheckCachedZone: (
    windowBars: ExitAdviceWindowSummary,
    quoteState: ExitAdviceQuoteStateInput,
  ) => ExitAdviceZone
  readonly stillApplies: (facts: ExitAdviceStillAppliesFacts, quote: IntradayQuote) => boolean
}

export interface SetupProposalBar {
  readonly symbol: string
  readonly eventAt: string
  readonly ingestedAt: string
  readonly availableAt?: string
  readonly channel: 'bars' | 'updatedBars'
  readonly final: boolean
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
  readonly sourceOffset?: string
}

export interface SetupProposalQuote {
  readonly symbol: string
  readonly eventAt: string
  readonly ingestedAt?: string
  readonly bidPrice: number
  readonly askPrice: number
  readonly bidSize: number
  readonly askSize: number
}

export interface SetupProposalBracketMicros {
  readonly entryLimitPriceMicros: string
  readonly stopPriceMicros: string
  readonly stopLimitPriceMicros: string
  readonly takeProfitPriceMicros: string
  readonly stopDistanceBps: number
  readonly takeProfitBps: number
}

export interface SetupProposalContext {
  readonly sessionDate: IsoDate
  readonly observedAt: string
  readonly rangeStartAt: string
  readonly rangeEndAt: string
  readonly decisionDelaySeconds: 1 | 2
  readonly calendar: MarketHours
  readonly bars: readonly SetupProposalBar[]
  readonly latestQuotes: Readonly<Record<string, SetupProposalQuote>>
  readonly candidateSymbols: readonly string[]
  readonly excludedSymbols: ReadonlySet<string>
  readonly occupiedSymbols: readonly string[]
  readonly shortEligibleSymbols: readonly string[]
  readonly maxConcurrentPositions: number
  readonly availableBuyingPowerMicros: string
  readonly minimumOrderNotionalMicros: string
  readonly equityMicros: string
  readonly sessionClosedRoundTrips: readonly SessionClosedRoundTrip[]
  readonly sessionIncompleteSymbols: readonly string[]
  readonly reentryPolicy?: SessionReentryPolicy
}

export interface DispatchedSetupProposalLeg extends ProposalLeg {
  readonly tag: string
  readonly proposalHash: string
  readonly notionalMicros: string
  readonly maximumHoldingMinutes: number
  readonly bracketMicros: SetupProposalBracketMicros
  readonly entryFacts: unknown
  readonly positionSourceMeta?: Readonly<Record<string, unknown>>
}

export interface SetupProposalEvaluation {
  readonly batches: readonly ProposalBatch<DispatchedSetupProposalLeg>[]
  readonly exclusions: readonly CandidateSelectionExclusion[]
}

export interface DispatchedEntryDecision {
  readonly admitted: boolean
  readonly reason: string
  readonly detail?: string
  readonly requestHash: string
  readonly responseHash: string
}

export interface DispatchedExitDecision {
  readonly action: 'EXIT' | 'HOLD'
  readonly reason: string
  readonly detail?: string
  readonly requestHash: string
  readonly responseHash: string
}

export interface SetupManagementCheckpointInput {
  readonly symbol: string
  readonly direction: SetupSide
  readonly tag: string
  readonly openedAt: string
  readonly fillPriceMicros: string
  readonly maximumHoldExitAt: string
  readonly maximumQuoteAgeMs: number
  readonly decisionDelaySeconds: 1 | 2
  readonly observedAt: string
  readonly calendar: MarketHours
  readonly bars: readonly SetupProposalBar[]
  readonly quote: SetupProposalQuote | undefined
  readonly positionSourceMeta?: Readonly<Record<string, unknown>>
}

export type SetupManagementCheckpointResult<TFacts = unknown> =
  | {
      readonly kind: 'CHECKPOINT'
      readonly checkpointMinuteEndAt: string
      readonly facts: TFacts
      readonly factsHash: string
    }
  | { readonly kind: 'HOLD' }
  | { readonly kind: 'UNAVAILABLE'; readonly detail: string }

export interface SetupWorkflowAdapter<TEntryFacts = unknown, TExitFacts = unknown> {
  readonly managementPolicyHash: string
  propose(context: SetupProposalContext): SetupProposalEvaluation
  decodeEntryFacts(raw: unknown): Result.Result<TEntryFacts, JevContractError>
  presentEntry(facts: TEntryFacts): Result.Result<
    {
      readonly request: JevRequest
      readonly requestHash: string
      readonly bindingHash: string
    },
    JevContractError
  >
  interpretEntry(answer: VerifiedAnswer<JevRequest, unknown>, facts: TEntryFacts): DispatchedEntryDecision
  evaluateManagementCheckpoint(input: SetupManagementCheckpointInput): SetupManagementCheckpointResult<TExitFacts>
  decodeManagementFacts(raw: unknown): Result.Result<TExitFacts, JevContractError>
  presentManagementExit(facts: TExitFacts): Result.Result<
    {
      readonly request: JevRequest
      readonly requestHash: string
    },
    JevContractError
  >
  interpretManagementExit(answer: VerifiedAnswer<JevRequest, unknown>, facts: TExitFacts): DispatchedExitDecision
}

export interface VerifiedSetupBuilderIdentity {
  readonly setupId: string
  readonly builderRevision: string
  readonly identityHash: string
}

export interface SetupDefinition<
  EntryPresentInput = never,
  EntryPresented = unknown,
  EntryInterpretFacts = never,
  EntryJudgment = unknown,
  ExitPresentInput = never,
  ExitPresented = unknown,
  ExitInterpretFacts = never,
  ExitJudgment = unknown,
  EntryRequest extends JevRequest = JevRequest,
  ExitRequest extends JevRequest = JevRequest,
> {
  readonly ref: SetupVersion
  readonly builderIdentity?: VerifiedSetupBuilderIdentity | undefined
  readonly priority: number
  readonly schedule: SessionSchedule
  readonly inputs: EvidenceRequirements
  readonly requiresCompletePair: boolean
  readonly tags?: readonly string[]
  readonly entry: JevRule<EntryPresentInput, EntryPresented, EntryInterpretFacts, EntryJudgment, EntryRequest>
  readonly management: ManagementRule
  readonly exit: JevRule<ExitPresentInput, ExitPresented, ExitInterpretFacts, ExitJudgment, ExitRequest>
  readonly workflow?: SetupWorkflowAdapter<EntryPresentInput, ExitPresentInput> | undefined
}

export interface AnySetupDefinition {
  readonly ref: SetupVersion
  readonly builderIdentity?: VerifiedSetupBuilderIdentity | undefined
  readonly priority: number
  readonly schedule: SessionSchedule
  readonly inputs: EvidenceRequirements
  readonly requiresCompletePair: boolean
  readonly tags?: readonly string[]
  readonly entry: { readonly questions: ReviewedQuestions }
  readonly management: ManagementRule
  readonly exit: { readonly questions: ReviewedQuestions }
  readonly workflow?: SetupWorkflowAdapter<unknown, unknown> | undefined
}

export interface CompiledServingPolicy<TSetup extends AnySetupDefinition = AnySetupDefinition> {
  readonly policyVersionHash: string
  readonly setups: readonly TSetup[]
  readonly workflowSetups: readonly TSetup[]
  readonly hasWorkflowSetups: boolean
  readonly setupById: ReadonlyMap<string, TSetup>
  readonly setupByTag: ReadonlyMap<string, TSetup>
  readonly symbols: ReadonlySet<string>
  readonly requiredHistory: DerivedHistoryRequirements
  readonly maxAdmittedGroupsPerBatch: number
  readonly maxAdmittedLegsPerBatch: number
}

export interface ScheduledSessionWindow {
  readonly originatingMinute: number
  readonly rangeStartAt: string
  readonly rangeEndAt: string
  readonly dueAtMs: number
  readonly graceMinutes: readonly number[]
  readonly dueSetupIds: readonly string[]
}

export interface EntryWindowBounds {
  readonly startAt: string
  readonly endAt: string
  readonly lastRangeEndAt: string
  readonly originatingMinute: number
  readonly dueSetupIds: readonly string[]
}

export interface OriginatingMinuteMatch {
  readonly originatingMinute: number
  readonly dueSetupIds: readonly string[]
}

export interface CompiledSessionSchedule {
  readonly policyVersionHash: string
  readonly requiredHistory: DerivedHistoryRequirements
  readonly originatingMinuteFor: (
    minute: number,
    totalMinutes?: number,
    graceOverride?: SetupGraceMinutes,
  ) => OriginatingMinuteMatch | null
  readonly isDecisionOrGraceMinute: (
    minute: number,
    totalMinutes?: number,
    graceOverride?: SetupGraceMinutes,
  ) => boolean
  readonly entryWindowFor: (
    session: MarketCalendarSession,
    rangeEndAt: string,
    graceOverride?: SetupGraceMinutes,
  ) => EntryWindowBounds | null
  readonly nextDueAtMs: (
    session: MarketCalendarSession,
    decisionDelaySeconds: 1 | 2,
    earliestMs: number,
    graceOverride?: SetupGraceMinutes,
  ) => number | null
  readonly scheduledWindowsForSession: (
    session: MarketCalendarSession,
    decisionDelaySeconds: 1 | 2,
    graceOverride?: SetupGraceMinutes,
  ) => readonly ScheduledSessionWindow[]
  readonly allowsConcurrentWindow: (
    session: MarketCalendarSession,
    currentWindow: EntryWindowBounds,
    entryRangeEndAt: string,
    graceOverride?: SetupGraceMinutes,
  ) => boolean
}

export type CandidateExclusionCategory =
  | 'MISSING_DATA'
  | 'FRESHNESS'
  | 'NO_SIGNAL'
  | 'WEAK_ECONOMICS'
  | 'EXECUTION_CONSTRAINT'
  | 'OCCUPIED_SYMBOL'
  | 'RANK_DISPLACED'
  | 'FUNDING_REJECTION'
  | 'JEV_INFERENCE_FAILURE'
  | 'JEV_REJECTION'
  | 'EXPIRY'
  | 'UNKNOWN'

export interface SelectedCandidateOpportunity {
  readonly symbol: string
  readonly side: SetupSide | null
  readonly setupFamily: SetupFamilyId | null
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
}

export interface CandidateSelectionExclusion {
  readonly symbol: string
  readonly side: SetupSide | null
  readonly setupFamily: SetupFamilyId | null
  readonly originatingMinute: number | null
  readonly signalMinute: number | null
  readonly category: CandidateExclusionCategory
  readonly stage: string
  readonly detail: string
  readonly cluster?: string
  readonly selectedSymbol?: string
  readonly displacedSymbol?: string
}
