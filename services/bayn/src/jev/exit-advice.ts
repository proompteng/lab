import { Context, Effect, Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import type { OperationalError } from '../errors'
import { freezeEvidence } from '../immutable-evidence'
import type { IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { quantityScale } from '../quantity'
import {
  NonNegativeFiniteSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  strictParseOptions,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
} from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import {
  computeXenonBoundedExcursionPrice,
  prewarmXenonCandidateChartBatch,
  readVerifiedRenderedChartPng,
  renderXenonCandidateChart,
  XENON_CHART_MAX_STOP_BPS,
  XENON_CHART_MIN_STOP_BPS,
  type RenderedAnnotatedChart,
  type XenonCandidateChartInput,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import {
  authenticateJevResponse,
  decodeJevResponse,
  JevContractError,
  JevFailure,
  JevInferenceSchema,
  jevModel,
  JevRequestSchema,
  prepareJevRequest,
  type JevRequest,
} from './contract'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { jevSignalIntervalMs, jevSignalWindowEndMs } from './observation-query'
import type { SetupWorkflowAdapter } from './setups/types'
import type { JevManagedPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocol } from './protocol'
import {
  checkSingleStageStateValue,
  lintSingleStageQuestions,
  roundUnitToMicros,
  sameKeySet,
  shrinkScoreToMicros,
  SINGLE_STAGE_MAX_STATE_BYTES,
  SINGLE_STAGE_MAX_WIRE_BYTES,
  SINGLE_STAGE_PNG_BASE64_PATTERN,
  SINGLE_STAGE_SHA256_PATTERN,
  SingleStageChartLegendSchema,
  type SingleStageJaggednessLintIssue,
} from './single-stage-kernel'
import {
  buildJevExitAdviceEvidenceState,
  extractJevExitAdviceMarketEvidence,
  JevExitAdviceMarketEvidenceSchema,
  JevExitAdviceMomentumSchema,
  JevExitAdviceOrderFlowEvidenceSchema,
  JevExitAdvicePeerAlignmentSchema,
  JevExitAdviceSpyAlignmentSchema,
  JevExitAdviceTechnicalEvidenceSchema,
  JevExitAdviceVolumeParticipationSchema,
  JevExitAdviceVwapPostureSchema,
} from './exit-advice-evidence'
import { JevResolutionStatus, makeJevResolution, type JevResolution } from './resolution'

import {
  buildJevExitAdviceQuestions,
  computeExitSpreadBps,
  isExitAdviceSpreadWithinCap,
  JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN,
  JEV_EXIT_ADVICE_CHART_ASSET_PREFIX,
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES,
  JEV_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JEV_EXIT_ADVICE_MIN_ELAPSED_MINUTES,
  JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
} from './exit-advice-policy'
export {
  buildJevExitAdviceQuestions,
  computeExitSpreadBps,
  isExitAdviceSpreadWithinCap,
  JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN,
  JEV_EXIT_ADVICE_CHART_ASSET_PREFIX,
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES,
  JEV_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JEV_EXIT_ADVICE_MIN_ELAPSED_MINUTES,
  JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
}

const JEV_EXIT_ADVICE_CHART_ASSET_KEY_GLOBAL_PATTERN = /bayn_chart_image_[0-9a-f]{64}/g
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const TRAJECTORY_OPTIONS = Object.freeze({
  favorable_continuation: true,
  orderly_pullback: true,
  stalled_drift: true,
  adverse_reversal: true,
})

const DirectionSchema = Schema.Literals(['LONG', 'SHORT'])
const ExitZoneSchema = Schema.Literals(['FAILED_TRADE', 'SUSTAINED_WINNER', 'NEUTRAL'])
const ExitActionSchema = Schema.Literals(['HOLD', 'EXIT'])
const ExitAdviceSubreasonSchema = Schema.Literals(['FAILED_THESIS', 'PROTECT_WINNER'])

const PostFillBarSchema = Schema.Struct({
  minuteBeforeWindowEnd: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(120)),
  open: Schema.Finite.check(Schema.isGreaterThan(0)),
  high: Schema.Finite.check(Schema.isGreaterThan(0)),
  low: Schema.Finite.check(Schema.isGreaterThan(0)),
  close: Schema.Finite.check(Schema.isGreaterThan(0)),
  volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const JevExitAdviceFactsSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-exit-advice-facts.v1'),
  symbol: SymbolSchema,
  positionSide: DirectionSchema,
  entryTag: StrictNonEmptyStringSchema,
  sectorCluster: Schema.Literals(['SEMICONDUCTORS', 'MEGACAP_TECH', 'BROAD_INDEX', 'OTHER']),
  quantityAtoms: Schema.String.check(Schema.isPattern(/^-?[1-9][0-9]*$/)),
  fillBasisPriceMicros: UnsignedMicrosSchema,
  activeStopPriceMicros: UnsignedMicrosSchema,
  profitLimitPriceMicros: UnsignedMicrosSchema,
  executablePriceMicros: UnsignedMicrosSchema,
  oppositePriceMicros: UnsignedMicrosSchema,
  quoteSpreadBps: NonNegativeFiniteSchema,
  executableDepthShares: NonNegativeFiniteSchema,
  estimatedRoundTripFeeBps: NonNegativeFiniteSchema,
  grossUnrealizedBps: Schema.Finite,
  netUnrealizedBps: Schema.Finite,
  peakFavorableExcursionBps: Schema.NullOr(Schema.Finite),
  sustainedPeakFavorableExcursionBps: Schema.NullOr(Schema.Finite),
  givebackFromPeakBps: Schema.NullOr(Schema.Finite),
  barConfirmedGivebackBps: Schema.NullOr(Schema.Finite),
  givebackShareOfPeak: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  maxAdverseExcursionBps: Schema.NullOr(Schema.Finite),
  reachedSustainedWinner30bp: Schema.Boolean,
  postPeakMomentum: Schema.Literals([
    'HOLDING_PEAK',
    'SHALLOW_PAUSE',
    'MULTI_BAR_REVERSAL',
    'SHARP_UNWIND',
    'UNAVAILABLE',
  ]),
  elapsedHoldMinutes: NonNegativeFiniteSchema,
  remainingHoldMinutes: NonNegativeFiniteSchema,
  holdProgressFraction: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  postFillBarCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sessionBarCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hasChart: Schema.Boolean,
  vwapPosture: JevExitAdviceVwapPostureSchema,
  recentBarMomentum: JevExitAdviceMomentumSchema,
  recentVolumeParticipation: JevExitAdviceVolumeParticipationSchema,
  latestPrintAlignment: Schema.Literals(['FAVORABLE', 'NEUTRAL', 'ADVERSE', 'UNAVAILABLE']),
  peerAlignment: JevExitAdvicePeerAlignmentSchema,
  spyBenchmarkAlignment: JevExitAdviceSpyAlignmentSchema,
  spreadCondition: Schema.Literals(['TIGHT', 'NORMAL', 'WIDE']),
  depthCondition: Schema.Literals(['THIN', 'ADEQUATE', 'DEEP']),
  technicalEvidence: JevExitAdviceTechnicalEvidenceSchema,
  orderFlowEvidence: JevExitAdviceOrderFlowEvidenceSchema,
  marketEvidence: JevExitAdviceMarketEvidenceSchema,
  actionableZone: ExitZoneSchema,
  chartLookbackStartIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  chartLookbackEndIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  chartStopBps: Schema.Finite.check(Schema.isGreaterThan(0)),
  chartBars: Schema.Array(PostFillBarSchema).check(Schema.isMaxLength(120)),
})
export type JevExitAdviceFacts = typeof JevExitAdviceFactsSchema.Type

export const JevExitAdviceDecisionSchema = Schema.Struct({
  action: ExitActionSchema,
  subreason: Schema.NullOr(ExitAdviceSubreasonSchema),
  evidenceIdentifiableMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  thesisIntactMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  adverseReversalConfirmedMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  continuationLikelyMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  winnerExhaustionMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  participationShrunkMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  adverseRegimeProbMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  stalledRegimeProbMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  orderlyPullbackProbMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
  favorableProbMicros: Schema.String.check(Schema.isPattern(/^[0-9]+$/)),
})
export type JevExitAdviceDecision = typeof JevExitAdviceDecisionSchema.Type

export const JevExitAdviceEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(JEV_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  symbol: SymbolSchema,
  positionSide: DirectionSchema,
  factsObservedAt: UtcInstantSchema,
  checkpointMinuteEndAt: UtcInstantSchema,
  contextSnapshotId: Schema.NullOr(Sha256Schema),
  facts: JevExitAdviceFactsSchema,
  request: JevRequestSchema,
  requestHash: Sha256Schema,
  requestId: Sha256Schema,
  inference: JevInferenceSchema,
  receiptHash: Sha256Schema,
  policyHash: Sha256Schema,
  decision: JevExitAdviceDecisionSchema,
})
export type JevExitAdviceEvidence = typeof JevExitAdviceEvidenceSchema.Type

export const JEV_SETUP_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION = 'bayn.jev-setup-exit-advice.v1' as const

export const SetupExitAdviceFactsSchema = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter((facts) => {
    const symbol = facts['symbol']
    const side = facts['positionSide'] ?? facts['direction']
    if (
      facts['schemaVersion'] === 'bayn.jev-exit-advice-facts.v1' ||
      typeof symbol !== 'string' ||
      symbol.trim().length === 0 ||
      (side !== 'LONG' && side !== 'SHORT')
    ) {
      return [
        {
          path: [],
          issue:
            'setup exit advice facts must be a non-incumbent JSON object with non-empty symbol and LONG/SHORT direction',
        },
      ]
    }
    return []
  }),
)
export type SetupExitAdviceFacts = typeof SetupExitAdviceFactsSchema.Type
export type JevExitAdviceRecordedFacts = JevExitAdviceFacts | SetupExitAdviceFacts

export const isIncumbentExitAdviceFacts = (facts: JevExitAdviceRecordedFacts): facts is JevExitAdviceFacts =>
  facts['schemaVersion'] === 'bayn.jev-exit-advice-facts.v1'

export const SetupExitAdviceEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal(JEV_SETUP_EXIT_ADVICE_EVIDENCE_SCHEMA_VERSION),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  symbol: SymbolSchema,
  positionSide: DirectionSchema,
  setupId: StrictNonEmptyStringSchema,
  setupVersionHash: Sha256Schema,
  factsObservedAt: UtcInstantSchema,
  checkpointMinuteEndAt: UtcInstantSchema,
  contextSnapshotId: Schema.NullOr(Sha256Schema),
  facts: Schema.Json,
  factsHash: Sha256Schema,
  request: JevRequestSchema,
  requestHash: Sha256Schema,
  requestId: Sha256Schema,
  inference: JevInferenceSchema,
  receiptHash: Sha256Schema,
  policyHash: Sha256Schema,
  decision: Schema.Struct({
    action: Schema.Literal('EXIT'),
    subreason: Schema.Literal('FAILED_THESIS'),
    reason: StrictNonEmptyStringSchema,
    requestHash: Sha256Schema,
    responseHash: Sha256Schema,
  }),
})
export type SetupExitAdviceEvidence = typeof SetupExitAdviceEvidenceSchema.Type

export const JevExitAdviceEvaluationRequestSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-request.v1'),
  cycleId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  snapshotId: Sha256Schema,
  symbol: SymbolSchema,
  observedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  requestHash: Sha256Schema,
  request: JevRequestSchema,
  requestId: Sha256Schema,
})
export type JevExitAdviceEvaluationRequest = typeof JevExitAdviceEvaluationRequestSchema.Type

export const JevExitAdviceEvaluationReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-receipt.v1'),
  requestId: Sha256Schema,
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  outcome: Schema.Union([
    Schema.Struct({ status: Schema.Literal('RECEIVED'), inference: JevInferenceSchema }),
    Schema.Struct({
      status: Schema.Literal('FAILED'),
      failure: Schema.Enum(JevFailure),
      httpStatus: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))),
      responseHash: Schema.NullOr(Sha256Schema),
      rejectedResponse: Schema.Json,
    }),
  ]),
  receiptHash: Sha256Schema,
})
export type JevExitAdviceEvaluationReceipt = typeof JevExitAdviceEvaluationReceiptSchema.Type

export type JevExitAdviceRecordedExitActionStatus =
  | 'PENDING'
  | 'PROTECTION_CANCEL_ACCEPTED'
  | 'CLOSING_INTENT_COMMITTED'

export interface JevExitAdviceRecordedExit {
  readonly request: JevExitAdviceEvaluationRequest
  readonly receipt: JevExitAdviceEvaluationReceipt
  readonly entryDecisionHash: string
  readonly checkpointMinuteEndAt: string
  readonly contextSnapshotId: string | null
  readonly facts: JevExitAdviceRecordedFacts
  readonly factsHash: string
  readonly policyHash: string
  readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER'
  readonly actionStatus: JevExitAdviceRecordedExitActionStatus
}

export interface JevExitAdvicePositionHistory {
  readonly evaluationCount: number
  readonly latestCheckpointMinuteEndAt: string | null
  readonly pendingExit?: JevExitAdviceRecordedExit
}

export interface JevExitAdviceStoreRecordOutcomeInput {
  readonly request: JevExitAdviceEvaluationRequest
  readonly receipt: JevExitAdviceEvaluationReceipt
  readonly resolution: JevResolution
  readonly entryDecisionHash: string
  readonly checkpointMinuteEndAt: string
  readonly factsHash: string
  readonly policyHash: string
  readonly action: 'HOLD' | 'EXIT'
  readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null
  readonly contextSnapshotId?: string | null
  readonly facts?: JevExitAdviceRecordedFacts
}

export interface JevExitAdviceExecutionFence {
  readonly controllerKey: string
  readonly planHash: string
  readonly epoch: number
}

export type JevExitAdviceExecutionClaim =
  | { readonly status: 'CLAIMED' }
  | {
      readonly status: 'ALREADY_RECORDED'
      readonly recordedOutcome: {
        readonly action: 'HOLD' | 'EXIT'
        readonly subreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null
        readonly receiptHash: string
        readonly completedAt: string
        readonly outcomeStatus: 'RECEIVED' | 'FAILED'
      }
    }
  | { readonly status: 'ALREADY_CLAIMED_UNRECORDED' }
  | { readonly status: 'SLOT_ALREADY_CLAIMED' }
  | { readonly status: 'CONTENDED' }
  | { readonly status: 'STALE_EPOCH' }
  | { readonly status: 'STALE_AUTHORITY' }
  | { readonly status: 'MISMATCH' }

export const maximumDispatchedExitAdvicePerTick = 8

export const ExitAdviceStepDispatchSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.exit-advice-step-dispatch.v1'),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  symbol: SymbolSchema,
  checkpointMinuteEndAt: UtcInstantSchema,
  observedAt: UtcInstantSchema,
  requestId: Sha256Schema,
  requestHash: Sha256Schema,
  expiresAt: UtcInstantSchema,
  optionalCutoffAt: UtcInstantSchema,
  safetyDeadlineAt: UtcInstantSchema,
  holdValidUntil: UtcInstantSchema,
  contextSnapshotId: Schema.NullOr(Sha256Schema),
  factsHash: Sha256Schema,
  policyHash: Sha256Schema,
  facts: JevExitAdviceFactsSchema,
})
export type ExitAdviceStepDispatch = typeof ExitAdviceStepDispatchSchema.Type

export const ExitAdviceInferenceCompletionSchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.exit-advice-completion.v1'),
    status: Schema.Literal('Completed'),
    requestId: Sha256Schema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: SymbolSchema,
    action: ExitActionSchema,
    subreason: Schema.NullOr(ExitAdviceSubreasonSchema),
    receiptHash: Sha256Schema,
    expiresAt: UtcInstantSchema,
    completedAt: UtcInstantSchema,
    outcomeStatus: Schema.Literals(['RECEIVED', 'FAILED']),
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.exit-advice-completion.v1'),
    status: Schema.Literal('Fenced'),
    requestId: Sha256Schema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: SymbolSchema,
    reason: Schema.Literals(['stale-epoch', 'stale-authority', 'clock-skew']),
    completedAt: UtcInstantSchema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.exit-advice-completion.v1'),
    status: Schema.Literal('Ambiguous'),
    requestId: Sha256Schema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: SymbolSchema,
    reason: Schema.Literal('claim-unrecorded'),
    completedAt: UtcInstantSchema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.exit-advice-completion.v1'),
    status: Schema.Literal('Duplicate'),
    requestId: Sha256Schema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: SymbolSchema,
    reason: Schema.Literals(['slot-already-claimed', 'contended']),
    completedAt: UtcInstantSchema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.exit-advice-completion.v1'),
    status: Schema.Literal('Expired'),
    requestId: Sha256Schema,
    cycleId: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    symbol: SymbolSchema,
    completedAt: UtcInstantSchema,
  }),
])
export type ExitAdviceInferenceCompletion = typeof ExitAdviceInferenceCompletionSchema.Type

export class JevExitAdviceStore extends Context.Service<
  JevExitAdviceStore,
  {
    readonly readPositionHistory: (input: {
      readonly cycleId: string
      readonly entryDecisionHash: string
      readonly symbol: string
      readonly checkpointMinuteEndAt?: string
      readonly observedAt?: string
      readonly protectionCancelTarget?: { readonly intentId: string; readonly brokerOrderId: string }
      readonly timeoutMs?: number
    }) => Effect.Effect<JevExitAdvicePositionHistory, OperationalError>
    readonly claimRequest: (input: {
      readonly request: JevExitAdviceEvaluationRequest
      readonly entryDecisionHash: string
      readonly checkpointMinuteEndAt: string
      readonly timeoutMs?: number
    }) => Effect.Effect<'CLAIMED' | 'DUPLICATE', OperationalError>
    readonly recordOutcome: (input: JevExitAdviceStoreRecordOutcomeInput) => Effect.Effect<void, OperationalError>
    readonly claimExecution?: (input: {
      readonly request: JevExitAdviceEvaluationRequest
      readonly entryDecisionHash: string
      readonly checkpointMinuteEndAt: string
      readonly fence?: JevExitAdviceExecutionFence
      readonly timeoutMs?: number
    }) => Effect.Effect<JevExitAdviceExecutionClaim, OperationalError>
  }
>()('@proompteng/bayn/JevExitAdviceStore') {}

export const jevExitAdviceCooldownMinutes = (evaluationCount: number): number => {
  if (evaluationCount <= 0) return 0
  if (evaluationCount < 4) return JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES[0]
  if (evaluationCount < 8) return JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES[1]
  return JEV_EXIT_ADVICE_COOLDOWN_SCHEDULE_MINUTES[2]
}

export const isJevExitAdviceCooldownElapsed = (
  history: JevExitAdvicePositionHistory,
  checkpointMinuteEndAt: string,
): boolean => {
  if (history.evaluationCount >= JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION) return false
  if (history.latestCheckpointMinuteEndAt === null) return true
  const candidateMs = parseUtcMillis(checkpointMinuteEndAt)
  const latestMs = parseUtcMillis(history.latestCheckpointMinuteEndAt)
  if (candidateMs === undefined || latestMs === undefined) return false
  return candidateMs >= latestMs + jevExitAdviceCooldownMinutes(history.evaluationCount) * 60_000
}

/** Resolve the latest genuinely available completed post-fill minute slot eligible for Jev exit advice evaluation. */
export const resolveJevExitAdviceCheckpointSlot = (
  firstFillAt: string,
  observedAt: string,
  decisionDelaySeconds: number,
): {
  readonly checkpointMinute: number
  readonly checkpointMinuteEndAt: string
  readonly availableAt: string
} | null => {
  if (!Number.isFinite(decisionDelaySeconds) || decisionDelaySeconds < 0) return null
  const fillMs = parseUtcMillis(firstFillAt)
  const observedMs = parseUtcMillis(observedAt)
  if (fillMs === undefined || observedMs === undefined || observedMs <= fillMs) return null
  const delayMs = decisionDelaySeconds * 1000
  const minuteEndMs = Math.floor((observedMs - delayMs) / jevSignalIntervalMs) * jevSignalIntervalMs
  const firstFullMinuteStartMs = Math.ceil(fillMs / 60_000) * 60_000
  if (minuteEndMs <= firstFullMinuteStartMs) return null
  const checkpointMinute = Math.floor((minuteEndMs - firstFullMinuteStartMs) / 60_000)
  if (checkpointMinute < JEV_EXIT_ADVICE_MIN_ELAPSED_MINUTES) return null
  return {
    checkpointMinute,
    checkpointMinuteEndAt: utcInstantFromEpochMillis(minuteEndMs),
    availableAt: utcInstantFromEpochMillis(minuteEndMs + delayMs),
  }
}

export const isActionableExitAdviceZone = (zone: JevExitAdviceFacts['actionableZone']): boolean =>
  zone === 'FAILED_TRADE' || zone === 'SUSTAINED_WINNER'

const isFailedTradeMark = (input: Pick<JevExitAdviceFacts, 'netUnrealizedBps' | 'elapsedHoldMinutes'>): boolean =>
  input.netUnrealizedBps <= jevExitAdvicePolicy.failedThesisZoneMaxNetBps ||
  (input.elapsedHoldMinutes >= jevExitAdvicePolicy.failedThesisZoneStallMinutes &&
    input.netUnrealizedBps <= jevExitAdvicePolicy.failedThesisZoneStallMaxNetBps)

const classifyActionableZone = (input: {
  readonly reachedSustainedWinner30bp: boolean
  readonly netUnrealizedBps: number
  readonly elapsedHoldMinutes: number
  readonly givebackFromPeakBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly givebackShareOfPeak: number | null
}): JevExitAdviceFacts['actionableZone'] => {
  if (isFailedTradeMark(input)) return 'FAILED_TRADE'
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

export interface JevExitAdviceQuoteState {
  readonly positionSide: 'LONG' | 'SHORT'
  readonly quantityAtoms: string
  readonly fillBasisPriceMicros: string
  readonly activeStopPriceMicros: string
  readonly profitLimitPriceMicros: string
  readonly estimatedRoundTripFeeBps: number
  readonly netUnrealizedBps: number
  readonly elapsedHoldMinutes: number
  readonly spreadCondition: JevExitAdviceFacts['spreadCondition']
  readonly depthCondition: JevExitAdviceFacts['depthCondition']
}

export interface JevExitAdviceWindowBarSummary {
  readonly postFillBarCount: number
  readonly reachedSustainedWinner30bp: boolean
  readonly effectivePeakNetBps: number | null
  readonly barConfirmedGivebackBps: number | null
  readonly failedConfirmedByBars: boolean
  readonly estimatedRoundTripFeeBps: number
}

/** Recheck the actionable zone for a cached completed-minute bar summary against a new live quote mark. */
export const recheckJevExitAdviceActionableZone = (
  windowBars: JevExitAdviceWindowBarSummary,
  quoteState: Pick<
    JevExitAdviceQuoteState,
    'netUnrealizedBps' | 'elapsedHoldMinutes' | 'spreadCondition' | 'depthCondition'
  >,
): JevExitAdviceFacts['actionableZone'] => {
  const effectivePeak = windowBars.effectivePeakNetBps
  const givebackFromPeakBps =
    effectivePeak === null ? null : roundBps(Math.max(0, effectivePeak - quoteState.netUnrealizedBps))
  const givebackShareOfPeak =
    effectivePeak !== null && effectivePeak > 0 && givebackFromPeakBps !== null
      ? Math.min(1, Math.round((givebackFromPeakBps / effectivePeak) * 10_000) / 10_000)
      : null
  const zone = classifyActionableZone({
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
}

const computeDirectionalReturnBps = (entryPrice: number, exitPrice: number, side: 'LONG' | 'SHORT'): number => {
  if (entryPrice <= 0 || exitPrice <= 0) return 0
  return side === 'LONG'
    ? ((exitPrice - entryPrice) / entryPrice) * 10_000
    : ((entryPrice - exitPrice) / entryPrice) * 10_000
}

export const exitAdviceStillApplies = (facts: JevExitAdviceFacts, quote: IntradayQuote) => {
  const short = facts.positionSide === 'SHORT'
  const depth = short ? quote.askSize : quote.bidSize
  const spread = computeExitSpreadBps(quote.bidPrice, quote.askPrice)
  if (quote.symbol !== facts.symbol || depth <= 0 || spread > JEV_EXIT_ADVICE_MAX_SPREAD_BPS) return false
  if (spread > 20 && facts.spreadCondition !== 'WIDE') return false
  if (depth * Number(quantityScale) < Math.abs(Number(facts.quantityAtoms)) && facts.depthCondition !== 'THIN')
    return false
  const executable = short ? quote.askPrice : quote.bidPrice
  const gross = roundBps(
    computeDirectionalReturnBps(Number(facts.fillBasisPriceMicros) / 1_000_000, executable, facts.positionSide),
  )
  const netUnrealizedBps = roundBps(gross - facts.estimatedRoundTripFeeBps)
  const effectivePeak = facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps
  const givebackFromPeakBps = effectivePeak === null ? null : roundBps(Math.max(0, effectivePeak - netUnrealizedBps))
  const givebackShareOfPeak =
    effectivePeak !== null && effectivePeak > 0 && givebackFromPeakBps !== null
      ? Math.min(1, Math.round((givebackFromPeakBps / effectivePeak) * 10_000) / 10_000)
      : null
  const zone = classifyActionableZone({
    ...facts,
    netUnrealizedBps,
    givebackFromPeakBps,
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
}

const roundBps = (value: number): number => Math.round(value * 100) / 100

const classifyPrintAlignment = (
  trade: StrategyMarketSnapshot['trades'][number] | undefined,
  quote: IntradayQuote,
  side: 'LONG' | 'SHORT',
  observedAt: string,
  maxQuoteAgeMs: number,
): JevExitAdviceFacts['latestPrintAlignment'] => {
  if (trade === undefined || !Number.isFinite(trade.price) || trade.price <= 0) return 'UNAVAILABLE'
  const age = intradayAgeNanos(observedAt, trade.eventAt)
  if (age < 0n || age > millisecondsAsNanos(maxQuoteAgeMs)) return 'UNAVAILABLE'
  const mid = 0.5 * (quote.bidPrice + quote.askPrice)
  if (mid <= 0) return 'UNAVAILABLE'
  const diffBps = computeDirectionalReturnBps(mid, trade.price, side)
  if (diffBps >= 2) return 'FAVORABLE'
  if (diffBps <= -2) return 'ADVERSE'
  return 'NEUTRAL'
}

export const prepareJevExitAdviceQuote = (input: {
  readonly portfolio: JevManagedPortfolio
  readonly exitPlan: FundedEntryExitPlan
  readonly protocol: JevProtocol
  readonly symbol: string
  readonly observedAt: string
  readonly exitAt: string
  readonly quote: IntradayQuote
}) =>
  Result.gen(function* () {
    const { portfolio, exitPlan, protocol, symbol, observedAt, exitAt, quote } = input
    const position = portfolio.brokerState.positions.find(
      (entry) => entry.symbol === symbol && BigInt(entry.quantityAtoms) !== 0n,
    )
    const firstFill = portfolio.entryFills.find((fill) => fill.symbol === symbol)
    if (position === undefined || firstFill === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: 'Exit advice requires a held position and fill basis' }),
      )
    }
    const short = isShortExitPlan(exitPlan)
    const positionSide: 'LONG' | 'SHORT' = short ? 'SHORT' : 'LONG'
    const fillBasisMicros = BigInt(position.averageEntryPriceMicros)
    if (
      quote.symbol !== symbol ||
      exitPlan.levels.symbol !== symbol ||
      short !== BigInt(position.quantityAtoms) < 0n ||
      fillBasisMicros <= 0n ||
      quote.askPrice < quote.bidPrice ||
      (short ? quote.askSize : quote.bidSize) <= 0 ||
      intradayAgeNanos(observedAt, quote.ingestedAt) < 0n ||
      intradayAgeNanos(observedAt, quote.eventAt) < 0n ||
      intradayAgeNanos(observedAt, quote.eventAt) > millisecondsAsNanos(protocol.maximumQuoteAgeMs)
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Exit advice requires the held side, fill and fresh executable quote' }),
      )
    }
    const activeStopMicros = BigInt(portfolio.be30Command?.stopPriceMicros ?? exitPlan.levels.stopPriceMicros)
    const profitLimitMicros = BigInt(exitPlan.levels.profitLimitPriceMicros)
    const bidMicros = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN').pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Exit advice bid quote price is invalid', cause })),
    )
    const askMicros = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP').pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Exit advice ask quote price is invalid', cause })),
    )
    const executableMicros = short ? askMicros : bidMicros
    const oppositeMicros = short ? bidMicros : askMicros
    const executablePrice = Number(executableMicros) / 1_000_000
    const fillBasisPrice = Number(fillBasisMicros) / 1_000_000
    const spreadBps = roundBps(computeExitSpreadBps(quote.bidPrice, quote.askPrice))
    if (!Number.isFinite(spreadBps)) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice quote spread is non-finite' }))
    }
    const absQtyAtoms =
      BigInt(position.quantityAtoms) < 0n ? -BigInt(position.quantityAtoms) : BigInt(position.quantityAtoms)
    const entryNotionalMicros = (absQtyAtoms * fillBasisMicros) / quantityScale
    const exitNotionalMicros = (absQtyAtoms * executableMicros) / quantityScale
    const fees = yield* calculateSessionFees(
      [
        {
          symbol,
          side: short ? 'sell' : 'buy',
          quantityAtoms: absQtyAtoms,
          notionalMicros: entryNotionalMicros,
        },
        {
          symbol,
          side: short ? 'buy' : 'sell',
          quantityAtoms: absQtyAtoms,
          notionalMicros: exitNotionalMicros,
        },
      ],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      observedAt,
    ).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Exit advice cannot establish round-trip fees', cause }),
      ),
    )
    if (entryNotionalMicros <= 0n)
      return yield* Result.fail(new JevContractError({ message: 'Exit advice requires positive entry notional' }))
    const estimatedRoundTripFeeBps = roundBps((Number(fees.totalMicros) / Number(entryNotionalMicros)) * 10_000)
    const grossUnrealizedBps = roundBps(computeDirectionalReturnBps(fillBasisPrice, executablePrice, positionSide))
    const netUnrealizedBps = roundBps(grossUnrealizedBps - estimatedRoundTripFeeBps)

    const firstFillMs = parseUtcMillis(firstFill.occurredAt)
    const observedMs = parseUtcMillis(observedAt)
    const exitAtMs = parseUtcMillis(exitAt)
    if (
      firstFillMs === undefined ||
      observedMs === undefined ||
      exitAtMs === undefined ||
      observedMs <= firstFillMs ||
      observedMs >= exitAtMs
    ) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice timestamps are invalid' }))
    }
    const elapsedHoldMinutes = Math.max(0, roundBps((observedMs - firstFillMs) / 60_000))
    const remainingHoldMinutes = Math.max(0, roundBps((exitAtMs - observedMs) / 60_000))
    const totalHoldMs = Math.max(1, exitAtMs - firstFillMs)
    const holdProgressFraction = Math.max(
      0,
      Math.min(1, Math.round(((observedMs - firstFillMs) / totalHoldMs) * 10_000) / 10_000),
    )

    // A neutral mark cannot qualify through either branch, regardless of the wider market.
    const canQualify =
      isFailedTradeMark({ netUnrealizedBps, elapsedHoldMinutes }) ||
      netUnrealizedBps >= jevExitAdvicePolicy.winnerZoneMinNetBps
    const quoteDepthShares = short ? quote.askSize : quote.bidSize
    const quoteSpreadCondition: JevExitAdviceFacts['spreadCondition'] =
      spreadBps <= 8 ? 'TIGHT' : spreadBps <= 20 ? 'NORMAL' : 'WIDE'
    const quoteDepthCondition: JevExitAdviceFacts['depthCondition'] =
      quoteDepthShares * Number(quantityScale) < Number(absQtyAtoms)
        ? 'THIN'
        : quoteDepthShares < 500
          ? 'ADEQUATE'
          : 'DEEP'
    const quoteState: JevExitAdviceQuoteState = {
      positionSide,
      quantityAtoms: position.quantityAtoms,
      fillBasisPriceMicros: fillBasisMicros.toString(),
      activeStopPriceMicros: activeStopMicros.toString(),
      profitLimitPriceMicros: profitLimitMicros.toString(),
      estimatedRoundTripFeeBps,
      netUnrealizedBps,
      elapsedHoldMinutes,
      spreadCondition: quoteSpreadCondition,
      depthCondition: quoteDepthCondition,
    }
    const withMarketContext = (contextSnapshot: StrategyMarketSnapshot): JevExitAdviceFacts => {
      const windowEndMs = Math.min(observedMs, Date.parse(contextSnapshot.manifest.rangeEndAt))
      const allBars = contextSnapshot.bars.filter(
        (bar) =>
          bar.final &&
          Date.parse(bar.eventAt) + 60_000 <= windowEndMs &&
          intradayAgeNanos(observedAt, bar.ingestedAt) >= 0n,
      )
      const sessionSymbolBars = allBars
        .filter((bar) => bar.symbol === symbol)
        .toSorted((a, b) => compareIntradayInstants(a.eventAt, b.eventAt))
      const postFillBars = sessionSymbolBars.filter((bar) => Date.parse(bar.eventAt) >= firstFillMs)
      const barNetReturns = postFillBars.map((bar) =>
        roundBps(computeDirectionalReturnBps(fillBasisPrice, bar.close, positionSide) - estimatedRoundTripFeeBps),
      )
      const peakFavorableExcursionBps = barNetReturns.length === 0 ? null : roundBps(Math.max(0, ...barNetReturns))
      const maxAdverseExcursionBps = barNetReturns.length === 0 ? null : roundBps(Math.min(0, ...barNetReturns))
      const consecutivePairMins: number[] = []
      for (let index = 1; index < postFillBars.length; index++) {
        const previous = postFillBars[index - 1]
        const current = postFillBars[index]
        if (
          previous !== undefined &&
          current !== undefined &&
          Date.parse(current.eventAt) - Date.parse(previous.eventAt) === 60_000
        ) {
          consecutivePairMins.push(Math.min(barNetReturns[index - 1]!, barNetReturns[index]!))
        }
      }
      const sustainedPeakFavorableExcursionBps =
        consecutivePairMins.length === 0 ? null : roundBps(Math.max(0, ...consecutivePairMins))
      const reachedSustainedWinner30bp =
        sustainedPeakFavorableExcursionBps !== null &&
        sustainedPeakFavorableExcursionBps >= jevExitAdvicePolicy.sustainedWinnerPeakMinNetBps
      const effectivePeakNetBps = sustainedPeakFavorableExcursionBps ?? peakFavorableExcursionBps
      const givebackFromPeakBps =
        effectivePeakNetBps === null ? null : roundBps(Math.max(0, effectivePeakNetBps - netUnrealizedBps))
      const lastBarNetReturn = barNetReturns.at(-1)
      const barConfirmedGivebackBps =
        effectivePeakNetBps === null || lastBarNetReturn === undefined
          ? null
          : roundBps(Math.max(0, effectivePeakNetBps - lastBarNetReturn))
      const givebackShareOfPeak =
        effectivePeakNetBps !== null && effectivePeakNetBps > 0 && givebackFromPeakBps !== null
          ? Math.min(1, Math.round((givebackFromPeakBps / effectivePeakNetBps) * 10_000) / 10_000)
          : null
      let postPeakMomentum: JevExitAdviceFacts['postPeakMomentum'] = 'UNAVAILABLE'
      if (barNetReturns.length >= 3 && effectivePeakNetBps !== null && effectivePeakNetBps >= 15) {
        let peakIdx = 0
        for (let i = 1; i < barNetReturns.length; i++) {
          if (barNetReturns[i]! >= barNetReturns[peakIdx]!) peakIdx = i
        }
        const barsSincePeak = barNetReturns.length - 1 - peakIdx
        let consecutiveAdverseBars = 0
        for (let i = barNetReturns.length - 1; i >= 1; i--) {
          if (barNetReturns[i]! < barNetReturns[i - 1]!) consecutiveAdverseBars += 1
          else break
        }
        if (barConfirmedGivebackBps !== null && barConfirmedGivebackBps < 5) {
          postPeakMomentum = 'HOLDING_PEAK'
        } else if (barConfirmedGivebackBps !== null && barConfirmedGivebackBps >= 20 && consecutiveAdverseBars >= 2) {
          postPeakMomentum = 'SHARP_UNWIND'
        } else if (consecutiveAdverseBars >= 2 && barsSincePeak >= 2) {
          postPeakMomentum = 'MULTI_BAR_REVERSAL'
        } else {
          postPeakMomentum = 'SHALLOW_PAUSE'
        }
      }

      const latestTrade = contextSnapshot.trades
        .filter(
          (t) =>
            t.symbol === symbol &&
            intradayAgeNanos(observedAt, t.ingestedAt) >= 0n &&
            intradayAgeNanos(observedAt, t.eventAt) >= 0n,
        )
        .toSorted((a, b) => compareIntradayInstants(a.eventAt, b.eventAt))
        .at(-1)
      const marketEvidence = extractJevExitAdviceMarketEvidence({
        contextSnapshot,
        symbol,
        positionSide,
        firstFillMs,
        observedAt,
        observedMs,
        quote,
        bidMicros,
        askMicros,
        executablePrice,
        maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
        allBars,
        sessionSymbolBars,
        postFillBars,
        latestTrade,
        windowEndMs,
      })
      const executableDepthShares = short ? quote.askSize : quote.bidSize
      const spreadCondition: JevExitAdviceFacts['spreadCondition'] =
        spreadBps <= 8 ? 'TIGHT' : spreadBps <= 20 ? 'NORMAL' : 'WIDE'
      const depthCondition: JevExitAdviceFacts['depthCondition'] =
        executableDepthShares * Number(quantityScale) < Number(absQtyAtoms)
          ? 'THIN'
          : executableDepthShares < 500
            ? 'ADEQUATE'
            : 'DEEP'

      const rawStopBps = Math.abs(
        computeDirectionalReturnBps(fillBasisPrice, Number(activeStopMicros) / 1_000_000, positionSide),
      )
      const stopOrderValid = short ? executableMicros < activeStopMicros : executableMicros > activeStopMicros
      const chartStopBps = Math.max(
        XENON_CHART_MIN_STOP_BPS,
        Math.min(XENON_CHART_MAX_STOP_BPS, Math.max(rawStopBps, 20)),
      )

      const chartBars = sessionSymbolBars
        .map((bar) => ({
          minuteBeforeWindowEnd: Math.round((windowEndMs - Date.parse(bar.eventAt)) / 60_000),
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        }))
        .filter(
          (b) =>
            Number.isInteger(b.minuteBeforeWindowEnd) && b.minuteBeforeWindowEnd >= 1 && b.minuteBeforeWindowEnd <= 120,
        )
        .toSorted((a, b) => b.minuteBeforeWindowEnd - a.minuteBeforeWindowEnd)
      const firstPostFillOffset =
        postFillBars.length > 0 ? Math.round((windowEndMs - Date.parse(postFillBars[0]!.eventAt)) / 60_000) : 1
      let chartLookbackStartIndex = Math.max(0, chartBars.length - 1)
      if (chartBars.length > 0) {
        const found = chartBars.findIndex((b) => b.minuteBeforeWindowEnd <= firstPostFillOffset)
        chartLookbackStartIndex = found >= 0 ? found : 0
      }
      const chartLookbackEndIndex = Math.max(chartLookbackStartIndex, chartBars.length - 1)
      const hasChart =
        chartBars.length >= JEV_EXIT_ADVICE_MIN_POST_FILL_BARS &&
        stopOrderValid &&
        (short ? fillBasisMicros < activeStopMicros : fillBasisMicros > activeStopMicros)
      const entryTag =
        'setup' in exitPlan.levels.source && exitPlan.levels.source.setup === 'XENON_V2D'
          ? exitPlan.levels.source.tag
          : 'JEV_POSITION'
      const thinOrWide = depthCondition === 'THIN' || spreadCondition === 'WIDE'
      const zone = classifyActionableZone({
        reachedSustainedWinner30bp,
        netUnrealizedBps,
        elapsedHoldMinutes,
        givebackFromPeakBps,
        barConfirmedGivebackBps,
        givebackShareOfPeak,
      })

      const confirmedByBars =
        zone === 'FAILED_TRADE'
          ? lastBarNetReturn !== undefined && lastBarNetReturn < 0 && (barNetReturns.at(-2) ?? 0) < 0
          : barConfirmedGivebackBps !== null &&
            barConfirmedGivebackBps >= jevExitAdvicePolicy.protectWinnerMinGivebackBps
      const actionableZone = thinOrWide && !confirmedByBars ? 'NEUTRAL' : zone
      return {
        schemaVersion: 'bayn.jev-exit-advice-facts.v1',
        symbol,
        positionSide,
        entryTag,
        sectorCluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
        quantityAtoms: position.quantityAtoms,
        fillBasisPriceMicros: fillBasisMicros.toString(),
        activeStopPriceMicros: activeStopMicros.toString(),
        profitLimitPriceMicros: profitLimitMicros.toString(),
        executablePriceMicros: executableMicros.toString(),
        oppositePriceMicros: oppositeMicros.toString(),
        quoteSpreadBps: spreadBps,
        executableDepthShares,
        estimatedRoundTripFeeBps,
        grossUnrealizedBps,
        netUnrealizedBps,
        peakFavorableExcursionBps,
        sustainedPeakFavorableExcursionBps,
        givebackFromPeakBps,
        barConfirmedGivebackBps,
        givebackShareOfPeak,
        maxAdverseExcursionBps,
        reachedSustainedWinner30bp,
        postPeakMomentum,
        elapsedHoldMinutes,
        remainingHoldMinutes,
        holdProgressFraction,
        postFillBarCount: postFillBars.length,
        sessionBarCount: sessionSymbolBars.length,
        hasChart,
        vwapPosture: marketEvidence.vwapPosture,
        recentBarMomentum: marketEvidence.recentBarMomentum,
        recentVolumeParticipation: marketEvidence.recentVolumeParticipation,
        latestPrintAlignment: classifyPrintAlignment(
          latestTrade,
          quote,
          positionSide,
          observedAt,
          protocol.maximumQuoteAgeMs,
        ),
        peerAlignment: marketEvidence.peerAlignment,
        spyBenchmarkAlignment: marketEvidence.spyBenchmarkAlignment,
        spreadCondition,
        depthCondition,
        technicalEvidence: marketEvidence.technicalEvidence,
        orderFlowEvidence: marketEvidence.orderFlowEvidence,
        marketEvidence: marketEvidence.marketEvidence,
        actionableZone,
        chartLookbackStartIndex,
        chartLookbackEndIndex,
        chartStopBps,
        chartBars,
      }
    }
    return { canQualify, quoteState, withMarketContext }
  })

const bucketNetPnl = (netBps: number): string => {
  if (netBps <= -50) return 'DEEP_LOSS'
  if (netBps <= -25) return 'MODERATE_LOSS'
  if (netBps <= -10) return 'MILD_LOSS'
  if (netBps < 10) return 'NEAR_FLAT'
  if (netBps < 30) return 'MODEST_GAIN'
  if (netBps < 60) return 'SUSTAINED_GAIN'
  return 'STRONG_GAIN'
}

const bucketGiveback = (givebackBps: number | null): string => {
  if (givebackBps === null) return 'UNAVAILABLE'
  if (givebackBps < 5) return 'AT_PEAK'
  if (givebackBps < 15) return 'SHALLOW_PULLBACK'
  if (givebackBps < 30) return 'MODERATE_GIVEBACK'
  return 'HEAVY_GIVEBACK'
}

const bucketPeakGain = (peakBps: number | null): string => {
  if (peakBps === null || peakBps < 15) return 'NONE'
  if (peakBps < 30) return 'MODEST_PEAK'
  if (peakBps < 60) return 'SUSTAINED_PEAK'
  if (peakBps < 100) return 'STRONG_PEAK'
  return 'EXTENDED_PEAK'
}

const bucketGivebackShare = (share: number | null): string => {
  if (share === null || share <= 0) return 'NONE'
  if (share < 0.25) return 'MINOR_RETRACE'
  if (share < 0.5) return 'MEANINGFUL_GIVEBACK'
  if (share < 0.75) return 'MAJOR_GIVEBACK'
  return 'NEAR_FULL_ERASURE'
}

const bucketHoldStage = (fraction: number): string => {
  if (fraction < 0.2) return 'EARLY'
  if (fraction < 0.5) return 'MID_EARLY'
  if (fraction < 0.8) return 'MATURE'
  return 'LATE'
}

const extractJevExitAdviceChartInput = (
  facts: JevExitAdviceFacts,
): { readonly bars: readonly VisualBar[]; readonly input: XenonCandidateChartInput } | null => {
  if (!facts.hasChart || facts.chartBars.length < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS) {
    return null
  }
  const referencePrice = Number(facts.fillBasisPriceMicros) / 1_000_000
  const stopPrice = Number(facts.activeStopPriceMicros) / 1_000_000
  const favorableExcursionPrice = computeXenonBoundedExcursionPrice(
    referencePrice,
    facts.positionSide,
    facts.chartStopBps,
    1,
  )
  return {
    bars: [...facts.chartBars],
    input: {
      referencePrice,
      direction: facts.positionSide,
      stopPrice,
      stopBps: facts.chartStopBps,
      lookbackStartIndex: facts.chartLookbackStartIndex,
      lookbackEndIndex: facts.chartLookbackEndIndex,
      favorableExcursionPrice,
    },
  }
}

/**
 * Concurrently renders and caches MANAGE chart PNGs using libuv's async zlib threadpool.
 * Output bytes are bit-for-bit identical to synchronous `deflateSync` rendering.
 */
export const prewarmJevExitAdviceChartBatch = (factsList: readonly JevExitAdviceFacts[]): Effect.Effect<void> => {
  const entries: { readonly bars: readonly VisualBar[]; readonly input: XenonCandidateChartInput }[] = []
  for (const facts of factsList) {
    const extracted = extractJevExitAdviceChartInput(facts)
    if (extracted !== null) entries.push(extracted)
  }
  return prewarmXenonCandidateChartBatch(entries)
}

/** Prewarms a single MANAGE chart PNG via libuv's async zlib threadpool with zero main-thread deflate stalls. */
export const prewarmJevExitAdviceChart = (facts: JevExitAdviceFacts): Effect.Effect<void> =>
  prewarmJevExitAdviceChartBatch([facts])

const renderVerifiedJevExitAdviceChart = (
  facts: JevExitAdviceFacts,
): Result.Result<
  {
    readonly dataBase64: string
    readonly pngHash: string
    readonly assetKey: string
    readonly rendered: RenderedAnnotatedChart
  } | null,
  JevContractError
> => {
  const extracted = extractJevExitAdviceChartInput(facts)
  if (extracted === null) return Result.succeed(null)
  const rendered = renderXenonCandidateChart(extracted.bars, extracted.input)
  if (Result.isFailure(rendered)) return Result.succeed(null)
  return Result.succeed({
    dataBase64: rendered.success.dataBase64,
    pngHash: rendered.success.pngHash,
    assetKey: `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${rendered.success.pngHash}`,
    rendered: rendered.success,
  })
}

export const renderJevExitAdviceChart = (
  facts: JevExitAdviceFacts,
): Result.Result<
  { readonly dataBase64: string; readonly pngHash: string; readonly assetKey: string } | null,
  JevContractError
> =>
  renderVerifiedJevExitAdviceChart(facts).pipe(
    Result.map((chart) =>
      chart === null ? null : { dataBase64: chart.dataBase64, pngHash: chart.pngHash, assetKey: chart.assetKey },
    ),
  )

const decodeAndVerifyExitAdvicePngBase64 = (
  pngBase64: string,
  expectedPngHash: string,
): Result.Result<{ readonly pngHash: string; readonly assetKey: string }, JevContractError> => {
  if (!SINGLE_STAGE_PNG_BASE64_PATTERN.test(pngBase64) || pngBase64.length % 4 !== 0) {
    return Result.fail(new JevContractError({ message: 'Exit advice chart asset must be valid base64-encoded PNG' }))
  }
  const pngBytes = Buffer.from(pngBase64, 'base64')
  if (pngBytes.byteLength < PNG_SIGNATURE.byteLength || !pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return Result.fail(new JevContractError({ message: 'Exit advice chart asset bytes lack a valid PNG signature' }))
  }
  const pngHash = sha256(pngBytes)
  if (!SINGLE_STAGE_SHA256_PATTERN.test(expectedPngHash) || expectedPngHash !== pngHash) {
    return Result.fail(new JevContractError({ message: 'Exit advice chart asset pngHash mismatch' }))
  }
  return Result.succeed({ pngHash, assetKey: `${JEV_EXIT_ADVICE_CHART_ASSET_PREFIX}${pngHash}` })
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const countAssetHandleMatches = (value: unknown, pattern: RegExp): number => {
  if (typeof value === 'string') return (value.match(pattern) ?? []).length
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countAssetHandleMatches(item, pattern), 0)
  if (isPlainObject(value)) {
    return Object.entries(value).reduce(
      (sum, [key, child]) => sum + countAssetHandleMatches(key, pattern) + countAssetHandleMatches(child, pattern),
      0,
    )
  }
  return 0
}

const decodeExitAdviceSymbol = Schema.decodeUnknownResult(SymbolSchema, strictParseOptions)
const decodeExitAdviceLegend = Schema.decodeUnknownResult(SingleStageChartLegendSchema, strictParseOptions)

const MAX_VERIFIED_EXIT_ADVICE_REQUEST_HASHES = 256
const verifiedExitAdviceRequestHashes = new Set<string>()

const rememberVerifiedExitAdviceRequestHash = (requestHash: string): void => {
  if (verifiedExitAdviceRequestHashes.has(requestHash)) {
    verifiedExitAdviceRequestHashes.delete(requestHash)
  } else if (verifiedExitAdviceRequestHashes.size >= MAX_VERIFIED_EXIT_ADVICE_REQUEST_HASHES) {
    const oldest = verifiedExitAdviceRequestHashes.keys().next()
    if (oldest.done !== true) verifiedExitAdviceRequestHashes.delete(oldest.value)
  }
  verifiedExitAdviceRequestHashes.add(requestHash)
}

const isVerifiedExitAdviceRequestHash = (requestHash: string): boolean => {
  if (!verifiedExitAdviceRequestHashes.has(requestHash)) return false
  verifiedExitAdviceRequestHashes.delete(requestHash)
  verifiedExitAdviceRequestHashes.add(requestHash)
  return true
}

const lintJevExitAdviceRequestInternal = (
  request: unknown,
  verifiedChart?: RenderedAnnotatedChart,
): readonly SingleStageJaggednessLintIssue[] => {
  const issues: SingleStageJaggednessLintIssue[] = []
  if (!isPlainObject(request)) {
    return [{ code: 'request', path: '$', detail: 'Request must be a JSON object' }]
  }
  if (request['model'] !== jevModel) {
    issues.push({ code: 'model', path: '$.model', detail: `Expected pinned model ${jevModel}` })
  }
  const allowedTopKeys = new Set(['model', 'state', 'questions', 'assets'])
  const extraTopKeys = Object.keys(request)
    .filter((k) => !allowedTopKeys.has(k))
    .sort()
  if (extraTopKeys.length > 0) {
    issues.push({ code: 'request', path: '$', detail: `Unexpected top-level keys: ${extraTopKeys.join(',')}` })
  }
  const serialized = JSON.stringify(request)
  const wireBytes = Buffer.byteLength(serialized, 'utf8')
  if (wireBytes > SINGLE_STAGE_MAX_WIRE_BYTES) {
    issues.push({
      code: 'payload',
      path: '$',
      detail: `Payload ${wireBytes} bytes exceeds ${SINGLE_STAGE_MAX_WIRE_BYTES}`,
    })
  }

  let verifiedChartAssetKey: string | null = null
  const hasAssets = 'assets' in request && request['assets'] !== undefined
  if (hasAssets) {
    const assets = request['assets']
    if (!isPlainObject(assets)) {
      issues.push({ code: 'assets', path: '$.assets', detail: 'assets must be an object containing 1 PNG asset' })
    } else {
      const assetEntries = Object.entries(assets)
      if (assetEntries.length !== 1) {
        issues.push({ code: 'assets', path: '$.assets', detail: 'Exit advice requires exactly 1 PNG asset when set' })
      } else {
        const [assetKey, assetVal] = assetEntries[0]!
        if (!JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(assetKey)) {
          issues.push({
            code: 'assets',
            path: `$.assets.${assetKey}`,
            detail: 'Asset key must match bayn_chart_image_<sha256>',
          })
        } else if (!isPlainObject(assetVal)) {
          issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG asset object' })
        } else {
          const dataBase64 = assetVal['data_base64']
          if (assetVal['type'] !== 'image' || assetVal['format'] !== 'png' || typeof dataBase64 !== 'string') {
            issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: 'Invalid PNG base64 asset' })
          } else {
            const expectedHash = assetKey.slice(JEV_EXIT_ADVICE_CHART_ASSET_PREFIX.length)
            const verifiedPng = verifiedChart === undefined ? undefined : readVerifiedRenderedChartPng(verifiedChart)
            if (
              verifiedPng !== undefined &&
              verifiedPng.pngHash === expectedHash &&
              verifiedPng.dataBase64 === dataBase64
            ) {
              verifiedChartAssetKey = assetKey
            } else {
              const verified = decodeAndVerifyExitAdvicePngBase64(dataBase64, expectedHash)
              if (Result.isFailure(verified)) {
                issues.push({ code: 'assets', path: `$.assets.${assetKey}`, detail: verified.failure.message })
              } else {
                verifiedChartAssetKey = verified.success.assetKey
              }
            }
          }
        }
      }
    }
  }

  const state = request['state']
  let side: 'LONG' | 'SHORT' | null = null
  const stateStrings = new Set<string>()
  if (!isPlainObject(state) || Object.keys(state).length === 0) {
    issues.push({ code: 'state', path: '$.state', detail: 'State must be a non-empty object' })
  } else {
    const stateBytes = Buffer.byteLength(JSON.stringify(state), 'utf8')
    if (stateBytes > SINGLE_STAGE_MAX_STATE_BYTES) {
      issues.push({
        code: 'state_size',
        path: '$.state',
        detail: `State ${stateBytes} bytes exceeds ${SINGLE_STAGE_MAX_STATE_BYTES}`,
      })
    }
    if (state['schemaVersion'] !== JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION) {
      issues.push({
        code: 'state_schema',
        path: '$.state.schemaVersion',
        detail: `Expected ${JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION}`,
      })
    }
    const task = state['task']
    if (!isPlainObject(task) || task['decisionPurpose'] !== 'MANAGE') {
      issues.push({
        code: 'task_purpose',
        path: '$.state.task.decisionPurpose',
        detail: 'Exit advice requires decisionPurpose MANAGE',
      })
    }
    if (Result.isFailure(decodeExitAdviceSymbol(state['symbol']))) {
      issues.push({ code: 'symbol', path: '$.state.symbol', detail: 'Invalid symbol in exit advice state' })
    }
    const position = state['position']
    if (isPlainObject(position) && (position['side'] === 'LONG' || position['side'] === 'SHORT')) {
      side = position['side']
    } else {
      issues.push({ code: 'position_side', path: '$.state.position.side', detail: 'Expected LONG or SHORT' })
    }

    const { symbol: _symbol, ...stateWithoutSymbol } = state
    checkSingleStageStateValue(
      stateWithoutSymbol,
      '$.state',
      issues,
      stateStrings,
      verifiedChartAssetKey === null ? null : { path: '$.state.chart', value: verifiedChartAssetKey },
    )

    if (!hasAssets) {
      if (state['chart'] !== 'UNAVAILABLE') {
        issues.push({
          code: 'assets',
          path: '$.state.chart',
          detail: 'No-chart exit advice state must set chart to UNAVAILABLE',
        })
      }
      if ('legend' in state && state['legend'] !== undefined) {
        issues.push({
          code: 'legend',
          path: '$.state.legend',
          detail: 'No-chart exit advice state must omit legend',
        })
      }
      if (
        countAssetHandleMatches(
          { state, questions: request['questions'] },
          JEV_EXIT_ADVICE_CHART_ASSET_KEY_GLOBAL_PATTERN,
        ) !== 0
      ) {
        issues.push({
          code: 'assets',
          path: '$.state',
          detail: 'No-chart exit advice request must not reference any chart asset handle',
        })
      }
    } else if (verifiedChartAssetKey !== null) {
      if (state['chart'] !== verifiedChartAssetKey) {
        issues.push({
          code: 'assets',
          path: '$.state.chart',
          detail: 'Asset key must match state.chart',
        })
      }
      if (Result.isFailure(decodeExitAdviceLegend(state['legend']))) {
        issues.push({
          code: 'legend',
          path: '$.state.legend',
          detail: 'Chart exit advice state requires a valid legend',
        })
      }
      const exactMatches = countAssetHandleMatches(
        { state, questions: request['questions'] },
        new RegExp(verifiedChartAssetKey, 'g'),
      )
      const totalMatches = countAssetHandleMatches(
        { state, questions: request['questions'] },
        JEV_EXIT_ADVICE_CHART_ASSET_KEY_GLOBAL_PATTERN,
      )
      if (exactMatches !== 1 || totalMatches !== 1) {
        issues.push({
          code: 'assets',
          path: '$.state.chart',
          detail: `Chart asset handle must appear exactly once (found exact=${exactMatches}, total=${totalMatches})`,
        })
      }
    }
  }

  lintSingleStageQuestions(
    request['questions'],
    {
      maxQuestions: 16,
      boxForbiddenDetail: 'exit advice forbids Box questions',
      choiceCompanionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
    },
    issues,
  )
  if (side !== null && !canonicalJsonEqualV1(request['questions'], buildJevExitAdviceQuestions(side))) {
    issues.push({
      code: 'questions',
      path: '$.questions',
      detail: `Questions do not match expected ${side} exit advice template`,
    })
  }
  return issues
}

/** Strict fail-closed validator for Jev System One MANAGE requests and chart asset bindings. */
export const lintJevExitAdviceRequest = (request: unknown): readonly SingleStageJaggednessLintIssue[] =>
  lintJevExitAdviceRequestInternal(request)

export const validateJevExitAdviceRequest = (request: unknown): Result.Result<JevRequest, JevContractError> => {
  const issues = lintJevExitAdviceRequest(request)
  if (issues.length > 0) {
    return Result.fail(
      new JevContractError({
        message: `Exit advice request failed validation: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
      }),
    )
  }
  return prepareJevRequest(request).pipe(
    Result.map((prepared) => {
      rememberVerifiedExitAdviceRequestHash(prepared.requestHash)
      return prepared.request
    }),
  )
}

export const buildJevExitAdviceRequest = (
  facts: JevExitAdviceFacts,
): Result.Result<{ readonly request: JevRequest; readonly requestHash: string }, JevContractError> =>
  Result.gen(function* () {
    const chart = yield* renderVerifiedJevExitAdviceChart(facts)
    const state = {
      schemaVersion: JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
      symbol: facts.symbol,
      task: {
        decisionPurpose: 'MANAGE' as const,
      },
      position: {
        side: facts.positionSide,
        entrySetup: facts.entryTag,
        sectorCluster: facts.sectorCluster,
        actionableZone: facts.actionableZone,
        pnlBucket: bucketNetPnl(facts.netUnrealizedBps),
        peakGainBucket: bucketPeakGain(facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps),
        reachedWinnerMilestone: facts.reachedSustainedWinner30bp,
        givebackBucket: bucketGiveback(facts.givebackFromPeakBps),
        givebackShareBucket: bucketGivebackShare(facts.givebackShareOfPeak),
        holdStage: bucketHoldStage(facts.holdProgressFraction),
      },
      ...buildJevExitAdviceEvidenceState(facts),
      chart: chart === null ? 'UNAVAILABLE' : chart.assetKey,
      ...(chart === null
        ? {}
        : {
            legend: {
              blue_dashed_line: 'Entry fill basis reference price',
              amber_solid_line: 'Volume weighted average price over the displayed bars',
              crimson_dashed_line: 'Active protective stop invalidation level',
              emerald_dashed_line: 'Bounded favorable excursion reference',
              blue_shaded_band: 'Post-fill price candle span',
              directional_arrow: 'Held position direction indicator',
            },
          }),
    }
    const candidate: JevRequest = {
      model: jevModel,
      state,
      questions: buildJevExitAdviceQuestions(facts.positionSide),
      ...(chart === null
        ? {}
        : {
            assets: {
              [chart.assetKey]: {
                type: 'image' as const,
                format: 'png' as const,
                data_base64: chart.dataBase64,
              },
            },
          }),
    }
    const issues = lintJevExitAdviceRequestInternal(candidate, chart?.rendered)
    if (issues.length > 0) {
      return yield* Result.fail(
        new JevContractError({
          message: `Exit advice request failed validation: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
        }),
      )
    }
    const prepared = yield* prepareJevRequest(candidate)
    rememberVerifiedExitAdviceRequestHash(prepared.requestHash)
    return { request: prepared.request, requestHash: prepared.requestHash }
  })

/** Async MANAGE request builder that deflates chart PNGs via libuv's worker pool before constructing the request. */
export const buildJevExitAdviceRequestAsync = (
  facts: JevExitAdviceFacts,
): Effect.Effect<{ readonly request: JevRequest; readonly requestHash: string }, JevContractError> =>
  prewarmJevExitAdviceChart(facts).pipe(Effect.andThen(() => Effect.fromResult(buildJevExitAdviceRequest(facts))))

const holdDecision = (fields?: Partial<JevExitAdviceDecision>): JevExitAdviceDecision => ({
  action: 'HOLD',
  subreason: null,
  evidenceIdentifiableMicros: '0',
  thesisIntactMicros: '0',
  adverseReversalConfirmedMicros: '0',
  continuationLikelyMicros: '0',
  winnerExhaustionMicros: '0',
  participationShrunkMicros: '0',
  adverseRegimeProbMicros: '0',
  stalledRegimeProbMicros: '0',
  orderlyPullbackProbMicros: '0',
  favorableProbMicros: '0',
  ...fields,
})

/** Pure exact-BigInt fail-closed truth table for Jev System One exit advice. */
export const evaluateJevExitAdviceResponse = (input: {
  readonly facts: JevExitAdviceFacts
  readonly request: JevRequest
  readonly rawResponse: unknown
}): JevExitAdviceDecision => {
  const { facts, request, rawResponse } = input
  if (
    request.model !== jevModel ||
    facts.quoteSpreadBps > jevExitAdvicePolicy.maxSpreadBps ||
    facts.postFillBarCount < jevExitAdvicePolicy.minPostFillBars
  ) {
    return holdDecision()
  }
  const decoded = decodeJevResponse(request, rawResponse)
  if (Result.isFailure(decoded)) return holdDecision()
  const { answers } = decoded.success
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const evidenceId = answers[q.evidenceIdentifiable]
  const regime = answers[q.trajectoryRegime]
  const thesis = answers[q.thesisIntact]
  const adverseConf = answers[q.adverseReversalConfirmed]
  const cont = answers[q.continuationLikely]
  const part = answers[q.participationQuality]
  const exhaust = answers[q.winnerExhaustion]
  if (
    evidenceId?.type !== 'noul' ||
    regime?.type !== 'choice' ||
    thesis?.type !== 'noul' ||
    adverseConf?.type !== 'noul' ||
    cont?.type !== 'noul' ||
    part?.type !== 'score' ||
    exhaust?.type !== 'noul' ||
    !sameKeySet(TRAJECTORY_OPTIONS, regime.probabilities)
  ) {
    return holdDecision()
  }

  const evidenceIdentifiableMicros = roundUnitToMicros(evidenceId.noul)
  const thesisIntactMicros = roundUnitToMicros(thesis.noul)
  const adverseReversalConfirmedMicros = roundUnitToMicros(adverseConf.noul)
  const continuationLikelyMicros = roundUnitToMicros(cont.noul)
  const winnerExhaustionMicros = roundUnitToMicros(exhaust.noul)
  const participationShrunkMicros = shrinkScoreToMicros(part.score, part.confidence, 4)
  const adverseRegimeProbMicros = roundUnitToMicros(regime.probabilities['adverse_reversal'] ?? 0)
  const stalledRegimeProbMicros = roundUnitToMicros(regime.probabilities['stalled_drift'] ?? 0)
  const orderlyPullbackProbMicros = roundUnitToMicros(regime.probabilities['orderly_pullback'] ?? 0)
  const favorableProbMicros = roundUnitToMicros(regime.probabilities['favorable_continuation'] ?? 0)

  const summary = {
    evidenceIdentifiableMicros: evidenceIdentifiableMicros.toString(),
    thesisIntactMicros: thesisIntactMicros.toString(),
    adverseReversalConfirmedMicros: adverseReversalConfirmedMicros.toString(),
    continuationLikelyMicros: continuationLikelyMicros.toString(),
    winnerExhaustionMicros: winnerExhaustionMicros.toString(),
    participationShrunkMicros: participationShrunkMicros.toString(),
    adverseRegimeProbMicros: adverseRegimeProbMicros.toString(),
    stalledRegimeProbMicros: stalledRegimeProbMicros.toString(),
    orderlyPullbackProbMicros: orderlyPullbackProbMicros.toString(),
    favorableProbMicros: favorableProbMicros.toString(),
  }

  if (evidenceIdentifiableMicros < jevExitAdvicePolicy.evidenceIdentifiableAtLeastMicros) {
    return holdDecision(summary)
  }

  // Priority 1: Failed/stalling trade before the timer.
  if (
    facts.actionableZone === 'FAILED_TRADE' &&
    thesisIntactMicros <= jevExitAdvicePolicy.failedThesisMaxThesisIntactMicros &&
    continuationLikelyMicros <= jevExitAdvicePolicy.failedThesisMaxContinuationMicros
  ) {
    const confirmedReversal =
      adverseReversalConfirmedMicros >= jevExitAdvicePolicy.failedThesisMinAdverseConfirmedMicros &&
      adverseRegimeProbMicros >= jevExitAdvicePolicy.failedThesisMinAdverseProbMicros &&
      favorableProbMicros + orderlyPullbackProbMicros <=
        jevExitAdvicePolicy.failedThesisMaxFavorableOrPullbackProbMicros
    const persistentWeakness =
      facts.elapsedHoldMinutes >= jevExitAdvicePolicy.failedThesisStallMinMinutes &&
      facts.netUnrealizedBps <= jevExitAdvicePolicy.failedThesisStallMaxNetBps &&
      adverseRegimeProbMicros + stalledRegimeProbMicros >=
        jevExitAdvicePolicy.failedThesisStallMinAdverseOrStalledProbMicros &&
      favorableProbMicros <= jevExitAdvicePolicy.failedThesisStallMaxFavorableProbMicros &&
      participationShrunkMicros <= jevExitAdvicePolicy.failedThesisStallMaxParticipationMicros
    if (confirmedReversal || persistentWeakness) {
      return { action: 'EXIT', subreason: 'FAILED_THESIS', ...summary }
    }
  }

  // Priority 2: Protect sustained winner without cutting ordinary pullbacks.
  if (
    facts.actionableZone === 'SUSTAINED_WINNER' &&
    facts.reachedSustainedWinner30bp &&
    facts.postFillBarCount >= jevExitAdvicePolicy.protectWinnerMinPostFillBars &&
    facts.elapsedHoldMinutes >= jevExitAdvicePolicy.protectWinnerMinMinutes &&
    facts.netUnrealizedBps >= jevExitAdvicePolicy.protectWinnerMinNetBps &&
    facts.givebackFromPeakBps !== null &&
    facts.givebackFromPeakBps >= jevExitAdvicePolicy.protectWinnerMinGivebackBps &&
    facts.barConfirmedGivebackBps !== null &&
    facts.barConfirmedGivebackBps >= jevExitAdvicePolicy.protectWinnerMinBarGivebackBps &&
    facts.givebackShareOfPeak !== null &&
    facts.givebackShareOfPeak >= jevExitAdvicePolicy.protectWinnerMinGivebackShare &&
    orderlyPullbackProbMicros <= jevExitAdvicePolicy.protectWinnerMaxOrderlyPullbackProbMicros &&
    favorableProbMicros <= jevExitAdvicePolicy.protectWinnerMaxFavorableProbMicros &&
    continuationLikelyMicros <= jevExitAdvicePolicy.protectWinnerMaxContinuationMicros
  ) {
    const reversalExit =
      adverseReversalConfirmedMicros >= jevExitAdvicePolicy.protectWinnerMinAdverseConfirmedMicros &&
      adverseRegimeProbMicros >= jevExitAdvicePolicy.protectWinnerMinAdverseProbMicros
    const exhaustionExit =
      winnerExhaustionMicros >= jevExitAdvicePolicy.protectWinnerMinExhaustionMicros &&
      thesisIntactMicros <= jevExitAdvicePolicy.protectWinnerMaxThesisIntactMicros &&
      participationShrunkMicros <= jevExitAdvicePolicy.protectWinnerMaxParticipationMicros &&
      adverseRegimeProbMicros + stalledRegimeProbMicros >=
        jevExitAdvicePolicy.protectWinnerMinAdverseOrStalledProbMicros
    if (reversalExit || exhaustionExit) {
      return { action: 'EXIT', subreason: 'PROTECT_WINNER', ...summary }
    }
  }

  return holdDecision(summary)
}

/** Validate a workflow setup MANAGE request against the PostgreSQL v2 exit-advice contract (migration 0297). */
export const validateSetupExitAdviceRequest = (
  request: JevRequest,
  expectedSymbol: string,
): Result.Result<JevRequest, JevContractError> => {
  if (request.model !== jevModel) {
    return Result.fail(new JevContractError({ message: 'Setup exit advice request model mismatch' }))
  }
  if (!isPlainObject(request.state)) {
    return Result.fail(new JevContractError({ message: 'Setup exit advice request state must be an object' }))
  }
  const state = request.state
  if (state['schemaVersion'] !== JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION) {
    return Result.fail(
      new JevContractError({ message: `Setup exit advice requires ${JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION}` }),
    )
  }
  if (state['symbol'] !== expectedSymbol) {
    return Result.fail(new JevContractError({ message: 'Setup exit advice request symbol mismatch' }))
  }
  const task = state['task']
  if (!isPlainObject(task) || task['decisionPurpose'] !== 'MANAGE') {
    return Result.fail(new JevContractError({ message: 'Setup exit advice requires decisionPurpose MANAGE' }))
  }
  const noChartValid = request.assets === undefined && state['chart'] === 'UNAVAILABLE' && !('legend' in state)
  const chartValid =
    isPlainObject(request.assets) &&
    typeof state['chart'] === 'string' &&
    JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(state['chart']) &&
    state['chart'] in request.assets &&
    isPlainObject(state['legend'])
  if (!noChartValid && !chartValid) {
    return Result.fail(
      new JevContractError({ message: 'Setup exit advice chart/assets/legend violates v2 MANAGE contract' }),
    )
  }
  return prepareJevRequest(request).pipe(Result.map((prepared) => prepared.request))
}

export const makeJevExitAdviceEvaluationRequest = (input: {
  readonly cycleId: string
  readonly authorityGenerationHash: string
  readonly snapshotId: string
  readonly symbol: string
  readonly observedAt: string
  readonly expiresAt: string
  readonly requestHash: string
  readonly request: JevRequest
  readonly validateRequest?: (request: JevRequest) => Result.Result<void, JevContractError>
}): Result.Result<JevExitAdviceEvaluationRequest, JevContractError> =>
  Result.gen(function* () {
    const prepared = yield* prepareJevRequest(input.request)
    if (prepared.requestHash !== input.requestHash || prepared.request.model !== jevModel) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice request hash or model mismatch' }))
    }
    if (input.validateRequest !== undefined) {
      yield* input.validateRequest(prepared.request)
    } else if (!isVerifiedExitAdviceRequestHash(prepared.requestHash)) {
      const issues = lintJevExitAdviceRequest(prepared.request)
      if (issues.length > 0) {
        return yield* Result.fail(
          new JevContractError({
            message: `Exit advice request failed validation: ${issues.map((i) => `${i.code}@${i.path}`).join(', ')}`,
          }),
        )
      }
      rememberVerifiedExitAdviceRequestHash(prepared.requestHash)
    }
    const lifetime = Date.parse(input.expiresAt) - Date.parse(input.observedAt)
    if (!Number.isFinite(lifetime) || lifetime <= 0 || lifetime > 10_000) {
      return yield* Result.fail(
        new JevContractError({ message: 'Exit advice request validity window is out of bounds' }),
      )
    }
    const material = {
      schemaVersion: 'bayn.jev-evaluation-request.v1' as const,
      cycleId: input.cycleId,
      authorityGenerationHash: input.authorityGenerationHash,
      snapshotId: input.snapshotId,
      symbol: input.symbol,
      observedAt: input.observedAt,
      expiresAt: input.expiresAt,
      requestHash: prepared.requestHash,
      request: prepared.request,
    }
    const requestId = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice request', cause })),
    )
    return freezeEvidence({ ...material, requestId })
  })

export const makeJevExitAdviceEvaluationReceipt = (
  request: JevExitAdviceEvaluationRequest,
  input: {
    readonly startedAt: string
    readonly completedAt: string
    readonly outcome: JevExitAdviceEvaluationReceipt['outcome']
  },
): Result.Result<JevExitAdviceEvaluationReceipt, JevContractError> =>
  Result.gen(function* () {
    if (input.startedAt < request.observedAt || input.completedAt < input.startedAt) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice receipt clocks regressed' }))
    }
    if (input.outcome.status === 'RECEIVED') {
      const { inference } = input.outcome
      const decoded = yield* decodeJevResponse(request.request, inference.response)
      const responseHash = yield* canonicalHashV1Result(decoded).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice response', cause })),
      )
      if (
        inference.requestHash !== request.requestHash ||
        inference.responseHash !== responseHash ||
        inference.startedAt < input.startedAt ||
        inference.completedAt < inference.startedAt ||
        inference.completedAt > input.completedAt
      ) {
        return yield* Result.fail(
          new JevContractError({ message: 'Exit advice inference does not match request, response, or clocks' }),
        )
      }
      const authenticated = authenticateJevResponse(request.requestHash, responseHash, decoded)
      const material = {
        schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
        requestId: request.requestId,
        startedAt: inference.startedAt,
        completedAt: inference.completedAt,
        outcome: { status: 'RECEIVED' as const, inference: { ...inference, response: authenticated } },
      }
      const receiptHash = yield* canonicalHashV1Result(material).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice receipt', cause })),
      )
      return freezeEvidence({ ...material, receiptHash })
    }
    if (input.outcome.responseHash !== null) {
      const rejectedHash = yield* canonicalHashV1Result(input.outcome.rejectedResponse).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash rejected exit advice response', cause }),
        ),
      )
      if (rejectedHash !== input.outcome.responseHash) {
        return yield* Result.fail(new JevContractError({ message: 'Rejected exit advice response hash mismatch' }))
      }
    }
    if (
      input.outcome.failure === JevFailure.NotDispatched &&
      (input.outcome.httpStatus !== null ||
        input.outcome.responseHash !== null ||
        input.outcome.rejectedResponse !== null ||
        input.startedAt >= request.expiresAt ||
        input.completedAt < request.expiresAt)
    ) {
      return yield* Result.fail(new JevContractError({ message: 'Undispatched exit advice receipt is inconsistent' }))
    }
    const material = {
      schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
      requestId: request.requestId,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      outcome: input.outcome,
    }
    const receiptHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice receipt', cause })),
    )
    return freezeEvidence({ ...material, receiptHash })
  })

export const makeJevExitAdviceResolution = (
  request: JevExitAdviceEvaluationRequest,
  receipt: JevExitAdviceEvaluationReceipt,
): Result.Result<JevResolution, JevContractError> => {
  const material = {
    schemaVersion: 'bayn.jev-evaluation-resolution.v1' as const,
    requestId: request.requestId,
    status: JevResolutionStatus.Recorded as const,
    receiptHash: receipt.receiptHash,
  }
  return makeJevResolution(request, receipt, material).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Unable to resolve exit advice evidence', cause })),
  )
}

export const computeJevExitAdviceSnapshotId = (input: {
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly symbol: string
  readonly checkpointMinuteEndAt: string
  readonly contextSnapshotId: string | null
  readonly factsHash: string
}): Result.Result<string, JevContractError> =>
  canonicalHashV1Result({
    schemaVersion: 'bayn.jev-exit-advice-snapshot.v1',
    cycleId: input.cycleId,
    entryDecisionHash: input.entryDecisionHash,
    symbol: input.symbol,
    checkpointMinuteEndAt: input.checkpointMinuteEndAt,
    contextSnapshotId: input.contextSnapshotId,
    factsHash: input.factsHash,
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice snapshot', cause })))

export const computeJevExitAdviceOptionalCutoffMs = (input: {
  readonly expiresAtMs: number
  readonly safetyDeadlineMs: number
  readonly holdValidUntilMs: number
}): number =>
  Math.min(
    input.expiresAtMs,
    input.safetyDeadlineMs - JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
    input.holdValidUntilMs - JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  )

export const computeJevExitAdviceInferenceBudgetMs = (input: {
  readonly protocolInferenceValidityMs: number
  readonly remainingHoldMs: number
  readonly brokerFreshRemainingMs: number
}): number =>
  Math.floor(
    Math.min(
      input.protocolInferenceValidityMs,
      JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS,
      input.remainingHoldMs - JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
      input.brokerFreshRemainingMs - JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
    ),
  )

/** Pure deterministic replay verifier for `JevExitReason.JevExitAdvice`. */
export const verifyJevExitAdviceTrigger = (input: {
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly symbol: string
  readonly positionSide: 'LONG' | 'SHORT'
  readonly firstFillOccurredAt: string
  readonly exitObservedAt: string
  readonly decisionDelaySeconds: number
  readonly inferenceValidityMs: number
  readonly advice: JevExitAdviceEvidence
  readonly exitRule?: {
    readonly present: typeof buildJevExitAdviceRequest
    readonly interpret: (
      answer: {
        readonly request: JevRequest
        readonly response: unknown
        readonly requestHash?: string
        readonly responseHash?: string
      },
      facts: JevExitAdviceFacts,
    ) => JevExitAdviceDecision
  }
}): Result.Result<true, JevContractError> =>
  Result.gen(function* () {
    const { advice } = input
    if (
      advice.cycleId !== input.cycleId ||
      advice.entryDecisionHash !== input.entryDecisionHash ||
      advice.symbol !== input.symbol ||
      advice.positionSide !== input.positionSide ||
      advice.facts.symbol !== input.symbol ||
      advice.facts.positionSide !== input.positionSide ||
      advice.policyHash !== jevExitAdvicePolicyHash ||
      advice.request.model !== jevModel ||
      advice.decision.action !== 'EXIT' ||
      advice.decision.subreason === null
    ) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice binding or decision mismatch' }))
    }
    const fillMs = parseUtcMillis(input.firstFillOccurredAt)
    const cpMs = parseUtcMillis(advice.checkpointMinuteEndAt)
    const t0Ms = parseUtcMillis(advice.factsObservedAt)
    const startedMs = parseUtcMillis(advice.inference.startedAt)
    const completedMs = parseUtcMillis(advice.inference.completedAt)
    const t2Ms = parseUtcMillis(input.exitObservedAt)
    const delayMs = input.decisionDelaySeconds * 1000
    if (
      !Number.isFinite(delayMs) ||
      delayMs < 0 ||
      fillMs === undefined ||
      cpMs === undefined ||
      t0Ms === undefined ||
      startedMs === undefined ||
      completedMs === undefined ||
      t2Ms === undefined ||
      !(
        fillMs < cpMs &&
        cpMs + delayMs <= t0Ms &&
        t0Ms <= startedMs &&
        startedMs <= completedMs &&
        completedMs <= t2Ms
      ) ||
      resolveJevExitAdviceCheckpointSlot(input.firstFillOccurredAt, advice.factsObservedAt, input.decisionDelaySeconds)
        ?.checkpointMinuteEndAt !== advice.checkpointMinuteEndAt ||
      t2Ms - t0Ms >= input.inferenceValidityMs
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Exit advice causal timestamps are invalid or expired' }),
      )
    }
    const rebuilt = yield* input.exitRule !== undefined
      ? input.exitRule.present(advice.facts)
      : buildJevExitAdviceRequest(advice.facts)
    if (rebuilt.requestHash !== advice.requestHash || !canonicalJsonEqualV1(rebuilt.request, advice.request)) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice request does not reproduce from facts' }))
    }
    const factsHash = yield* canonicalHashV1Result(advice.facts).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice facts', cause })),
    )
    const snapshotId = yield* computeJevExitAdviceSnapshotId({
      cycleId: advice.cycleId,
      entryDecisionHash: advice.entryDecisionHash,
      symbol: advice.symbol,
      checkpointMinuteEndAt: advice.checkpointMinuteEndAt,
      contextSnapshotId: advice.contextSnapshotId,
      factsHash,
    })
    const expectedRequestMaterial = {
      schemaVersion: 'bayn.jev-evaluation-request.v1' as const,
      cycleId: advice.cycleId,
      authorityGenerationHash: advice.authorityGenerationHash,
      snapshotId,
      symbol: advice.symbol,
      observedAt: advice.factsObservedAt,
      expiresAt: utcInstantFromEpochMillis(t0Ms + input.inferenceValidityMs),
      requestHash: advice.requestHash,
      request: advice.request,
    }
    const expectedRequestId = yield* canonicalHashV1Result(expectedRequestMaterial).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash expected exit advice request', cause }),
      ),
    )
    if (expectedRequestId !== advice.requestId) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice requestId does not reproduce' }))
    }
    const decodedResponse = yield* decodeJevResponse(advice.request, advice.inference.response)
    const responseHash = yield* canonicalHashV1Result(decodedResponse).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash exit advice response', cause })),
    )
    if (advice.inference.requestHash !== advice.requestHash || advice.inference.responseHash !== responseHash) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice inference hashes do not reproduce' }))
    }
    const expectedReceiptMaterial = {
      schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
      requestId: advice.requestId,
      startedAt: advice.inference.startedAt,
      completedAt: advice.inference.completedAt,
      outcome: {
        status: 'RECEIVED' as const,
        inference: advice.inference,
      },
    }
    const expectedReceiptHash = yield* canonicalHashV1Result(expectedReceiptMaterial).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash expected exit advice receipt', cause }),
      ),
    )
    if (expectedReceiptHash !== advice.receiptHash) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice receiptHash does not reproduce' }))
    }
    const reevaluated =
      input.exitRule !== undefined
        ? input.exitRule.interpret(
            {
              request: advice.request,
              requestHash: advice.inference.requestHash,
              responseHash: advice.inference.responseHash,
              response: advice.inference.response,
            },
            advice.facts,
          )
        : evaluateJevExitAdviceResponse({
            facts: advice.facts,
            request: advice.request,
            rawResponse: advice.inference.response,
          })
    if (reevaluated.action !== 'EXIT' || !canonicalJsonEqualV1(reevaluated, advice.decision)) {
      return yield* Result.fail(new JevContractError({ message: 'Exit advice decision does not reproduce as EXIT' }))
    }
    return true as const
  })

/** Pure deterministic replay verifier for `JevExitReason.JevExitAdvice` produced by an installed setup workflow. */
export const verifySetupExitAdviceTrigger = (input: {
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly symbol: string
  readonly positionSide: 'LONG' | 'SHORT'
  readonly setupId: string
  readonly setupVersionHash: string
  readonly firstFillOccurredAt: string
  readonly exitObservedAt: string
  readonly decisionDelaySeconds: 1 | 2
  readonly inferenceValidityMs: number
  readonly advice: SetupExitAdviceEvidence
  readonly workflow: SetupWorkflowAdapter<unknown, unknown>
}): Result.Result<true, JevContractError> =>
  Result.gen(function* () {
    const { advice, workflow } = input
    if (
      advice.cycleId !== input.cycleId ||
      advice.entryDecisionHash !== input.entryDecisionHash ||
      advice.symbol !== input.symbol ||
      advice.positionSide !== input.positionSide ||
      advice.setupId !== input.setupId ||
      advice.setupVersionHash !== input.setupVersionHash ||
      advice.policyHash !== workflow.managementPolicyHash ||
      advice.request.model !== jevModel ||
      advice.decision.action !== 'EXIT'
    ) {
      return yield* Result.fail(new JevContractError({ message: 'Setup exit advice binding or decision mismatch' }))
    }
    const fillMs = parseUtcMillis(input.firstFillOccurredAt)
    const cpMs = parseUtcMillis(advice.checkpointMinuteEndAt)
    const t0Ms = parseUtcMillis(advice.factsObservedAt)
    const startedMs = parseUtcMillis(advice.inference.startedAt)
    const completedMs = parseUtcMillis(advice.inference.completedAt)
    const t2Ms = parseUtcMillis(input.exitObservedAt)
    const delayMs = input.decisionDelaySeconds * 1000
    if (
      fillMs === undefined ||
      cpMs === undefined ||
      t0Ms === undefined ||
      startedMs === undefined ||
      completedMs === undefined ||
      t2Ms === undefined ||
      !(
        fillMs < cpMs &&
        cpMs - 60_000 >= fillMs &&
        cpMs + delayMs <= t0Ms &&
        t0Ms <= startedMs &&
        startedMs <= completedMs &&
        completedMs <= t2Ms
      ) ||
      jevSignalWindowEndMs(t0Ms, { decisionDelaySeconds: input.decisionDelaySeconds }) !== cpMs ||
      t2Ms - t0Ms >= input.inferenceValidityMs
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Setup exit advice causal timestamps are invalid or expired' }),
      )
    }
    const factsHash = yield* canonicalHashV1Result(advice.facts).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup exit advice facts', cause })),
    )
    if (factsHash !== advice.factsHash) {
      return yield* Result.fail(new JevContractError({ message: 'Setup exit advice factsHash does not reproduce' }))
    }
    const decodedFacts = yield* workflow.decodeManagementFacts(advice.facts)
    const rebuilt = yield* workflow.presentManagementExit(decodedFacts)
    if (rebuilt.requestHash !== advice.requestHash || !canonicalJsonEqualV1(rebuilt.request, advice.request)) {
      return yield* Result.fail(
        new JevContractError({ message: 'Setup exit advice request does not reproduce from facts' }),
      )
    }
    const snapshotId = yield* computeJevExitAdviceSnapshotId({
      cycleId: advice.cycleId,
      entryDecisionHash: advice.entryDecisionHash,
      symbol: advice.symbol,
      checkpointMinuteEndAt: advice.checkpointMinuteEndAt,
      contextSnapshotId: advice.contextSnapshotId,
      factsHash,
    })
    const expectedRequestMaterial = {
      schemaVersion: 'bayn.jev-evaluation-request.v1' as const,
      cycleId: advice.cycleId,
      authorityGenerationHash: advice.authorityGenerationHash,
      snapshotId,
      symbol: advice.symbol,
      observedAt: advice.factsObservedAt,
      expiresAt: utcInstantFromEpochMillis(t0Ms + input.inferenceValidityMs),
      requestHash: advice.requestHash,
      request: advice.request,
    }
    const expectedRequestId = yield* canonicalHashV1Result(expectedRequestMaterial).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash expected setup exit advice request', cause }),
      ),
    )
    if (expectedRequestId !== advice.requestId) {
      return yield* Result.fail(new JevContractError({ message: 'Setup exit advice requestId does not reproduce' }))
    }
    const decodedResponse = yield* decodeJevResponse(advice.request, advice.inference.response)
    const responseHash = yield* canonicalHashV1Result(decodedResponse).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash setup exit advice response', cause })),
    )
    if (advice.inference.requestHash !== advice.requestHash || advice.inference.responseHash !== responseHash) {
      return yield* Result.fail(
        new JevContractError({ message: 'Setup exit advice inference hashes do not reproduce' }),
      )
    }
    const expectedReceiptMaterial = {
      schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
      requestId: advice.requestId,
      startedAt: advice.inference.startedAt,
      completedAt: advice.inference.completedAt,
      outcome: {
        status: 'RECEIVED' as const,
        inference: advice.inference,
      },
    }
    const expectedReceiptHash = yield* canonicalHashV1Result(expectedReceiptMaterial).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Unable to hash expected setup exit advice receipt', cause }),
      ),
    )
    if (expectedReceiptHash !== advice.receiptHash) {
      return yield* Result.fail(new JevContractError({ message: 'Setup exit advice receiptHash does not reproduce' }))
    }
    const authenticated = authenticateJevResponse(advice.requestHash, responseHash, decodedResponse)
    const reevaluated = workflow.interpretManagementExit(
      {
        request: advice.request,
        requestHash: advice.inference.requestHash,
        responseHash: advice.inference.responseHash,
        response: authenticated,
      },
      decodedFacts,
    )
    if (reevaluated.action !== 'EXIT' || reevaluated.reason !== advice.decision.reason) {
      return yield* Result.fail(
        new JevContractError({ message: 'Setup exit advice decision does not reproduce as EXIT' }),
      )
    }
    return true as const
  })
