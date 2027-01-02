import { Schema } from 'effect'

import { RecordedEntryFeatureFlagsSchema } from '@/src/feature-flags/catalog'
import { SessionReentryHistorySchema } from '@/src/jev/session-reentry-policy'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UtcInstantSchema,
} from '@/src/schemas'

const Count = NonNegativeIntegerSchema
const SideSchema = Schema.Literals(['LONG', 'SHORT'])

export const CandidateExclusionCategorySchema = Schema.Literals([
  'MISSING_DATA',
  'FRESHNESS',
  'NO_SIGNAL',
  'WEAK_ECONOMICS',
  'EXECUTION_CONSTRAINT',
  'OCCUPIED_SYMBOL',
  'RANK_DISPLACED',
  'FUNDING_REJECTION',
  'JEV_INFERENCE_FAILURE',
  'JEV_REJECTION',
  'EXPIRY',
  'UNKNOWN',
])

export const SelectedCandidateOpportunitySchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.NullOr(SideSchema),
  setupFamily: Schema.NullOr(StrictNonEmptyStringSchema),
  originatingMinute: Schema.NullOr(Count),
  signalMinute: Schema.NullOr(Schema.Int),
})
export type SelectedCandidateOpportunity = typeof SelectedCandidateOpportunitySchema.Type

export const CandidateSelectionExclusionSchema = Schema.Struct({
  symbol: SymbolSchema,
  side: Schema.NullOr(SideSchema),
  setupFamily: Schema.NullOr(StrictNonEmptyStringSchema),
  originatingMinute: Schema.NullOr(Count),
  signalMinute: Schema.NullOr(Schema.Int),
  category: CandidateExclusionCategorySchema,
  stage: StrictNonEmptyStringSchema,
  detail: StrictNonEmptyStringSchema,
  cluster: Schema.optionalKey(StrictNonEmptyStringSchema),
  selectedSymbol: Schema.optionalKey(SymbolSchema),
  displacedSymbol: Schema.optionalKey(SymbolSchema),
})

export const RawBatchPlanCountsSchema = Schema.Struct({
  requested: Count,
  excludedByReason: Schema.Record(StrictNonEmptyStringSchema, Count),
})

export const BatchReplayStatusSchema = Schema.Literals(['VERIFIED', 'MISSING_OBSERVATION', 'REPLAY_UNAVAILABLE'])
export type BatchReplayStatus = typeof BatchReplayStatusSchema.Type

export const AuditedJevBatchAttemptSchema = Schema.Struct({
  batchId: Schema.optionalKey(Sha256Schema),
  replayStatus: BatchReplayStatusSchema,
  cycleId: StrictNonEmptyStringSchema,
  rangeEndAt: UtcInstantSchema,
  originatingMinute: Schema.NullOr(Count),
  signalMinute: Schema.NullOr(Schema.Int),
  selectedCount: Count,
  selectedOpportunities: Schema.Array(SelectedCandidateOpportunitySchema),
  verifiedInputsAvailable: Schema.Boolean,
  rawPlanCounts: RawBatchPlanCountsSchema,
  exclusions: Schema.Array(CandidateSelectionExclusionSchema),
  totalChecks: Count,
})
export type AuditedJevBatchAttempt = typeof AuditedJevBatchAttemptSchema.Type

export const BatchDecisionOutcomeSchema = Schema.Struct({
  targetPlanStatus: Schema.Literals(['PLANNED', 'BLOCKED', 'NO_TRADE']),
  targetPlanReason: Schema.NullOr(StrictNonEmptyStringSchema),
  selectedSymbols: Schema.Array(SymbolSchema),
  strategySelectedSymbols: Schema.optionalKey(Schema.Array(SymbolSchema)),
  entryPlanRejections: Schema.Record(
    SymbolSchema,
    Schema.Literals(['UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS', 'NO_FUNDED_CANDIDATES']),
  ),
  featureFlags: Schema.optionalKey(RecordedEntryFeatureFlagsSchema),
  sessionClosedRoundTrips: Schema.optionalKey(SessionReentryHistorySchema.fields.sessionClosedRoundTrips),
})
export type BatchDecisionOutcome = typeof BatchDecisionOutcomeSchema.Type

export const SavedJevBatchRecordSchema = Schema.Struct({
  batchId: Sha256Schema,
  cycleId: Sha256Schema,
  observationHash: Sha256Schema,
  strategyProtocolHash: Schema.optionalKey(Sha256Schema),
  rangeEndAt: Schema.optionalKey(Schema.NullOr(UtcInstantSchema)),
  plan: Schema.Unknown,
  result: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  observation: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  decision: Schema.optionalKey(Schema.NullOr(BatchDecisionOutcomeSchema)),
})
export type SavedJevBatchRecord = typeof SavedJevBatchRecordSchema.Type

export const BatchAuditIntegritySchema = Schema.Struct({
  invalidPlanBatches: Count,
  invalidResultBatches: Count,
  observationHashMismatchBatches: Count,
  missingRangeEndBatches: Count,
  missingObservationBatches: Count,
  replayUnavailableBatches: Count,
})
export type BatchAuditIntegrity = typeof BatchAuditIntegritySchema.Type

const SelectionUnavailableReasonSchema = Schema.Literals(['INSUFFICIENT_PRIVILEGES', 'MISSING_SESSION_CALENDAR'])
export type SelectionUnavailableReason = typeof SelectionUnavailableReasonSchema.Type

export const CandidateSelectionEvidenceSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('UNAVAILABLE'),
    reason: SelectionUnavailableReasonSchema,
  }),
  Schema.Struct({
    status: Schema.Literal('AUDITED_ATTEMPTS'),
    decisionDelaySeconds: Schema.Literals([1, 2]),
    strategyProtocolHash: Schema.optionalKey(Sha256Schema),
    attempts: Schema.Array(AuditedJevBatchAttemptSchema),
    integrity: BatchAuditIntegritySchema,
  }),
  Schema.Struct({
    status: Schema.Literal('SAVED_BATCHES'),
    decisionDelaySeconds: Schema.optionalKey(Schema.Literals([1, 2])),
    strategyProtocolHash: Schema.optionalKey(Sha256Schema),
    batches: Schema.Array(SavedJevBatchRecordSchema),
  }),
])
export type CandidateSelectionEvidence = typeof CandidateSelectionEvidenceSchema.Type

const ScheduledSessionWindowSchema = Schema.Struct({
  originatingMinute: Count,
  rangeStartAt: UtcInstantSchema,
  rangeEndAt: UtcInstantSchema,
  dueAtMs: Schema.Finite,
  graceMinutes: Schema.Array(Count),
  dueSetupIds: Schema.Array(StrictNonEmptyStringSchema),
})

const RankDisplacementInconclusiveReasonSchema = Schema.Literals([
  'INTEGRITY_FAILURE',
  'NO_OBSERVED_ATTEMPTS',
  'UNVERIFIED_REPLAY_INPUTS',
  'NO_ELIGIBLE_RANK_DISPLACEMENT',
])

const CategoryCountsSchema = Schema.Struct({
  MISSING_DATA: Count,
  FRESHNESS: Count,
  NO_SIGNAL: Count,
  WEAK_ECONOMICS: Count,
  EXECUTION_CONSTRAINT: Count,
  OCCUPIED_SYMBOL: Count,
  RANK_DISPLACED: Count,
  JEV_INFERENCE_FAILURE: Count,
  JEV_REJECTION: Count,
  EXPIRY: Count,
  FUNDING_REJECTION: Count,
  UNKNOWN: Count,
})

export const SessionSelectionExclusionsReportSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('UNAVAILABLE'),
    reason: SelectionUnavailableReasonSchema,
  }),
  Schema.Struct({
    status: Schema.Literal('AVAILABLE'),
    sessionDate: StrictNonEmptyStringSchema,
    scheduledWindows: Schema.Array(ScheduledSessionWindowSchema),
    observedWindows: Schema.Array(UtcInstantSchema),
    unplannedWindows: Schema.Array(ScheduledSessionWindowSchema),
    totalAttempts: Count,
    verifiedReplayAttempts: Count,
    unverifiedReplayAttempts: Count,
    totalRawCandidateChecks: Count,
    totalSelectedRawChecks: Count,
    rawBatchPlanCounts: RawBatchPlanCountsSchema,
    rawAttemptCounts: CategoryCountsSchema,
    rawStageCounts: Schema.Record(StrictNonEmptyStringSchema, Count),
    distinctOpportunityCounts: CategoryCountsSchema,
    reconciled: Schema.Boolean,
    integrity: BatchAuditIntegritySchema,
    rankDisplacementCohort: Schema.Struct({
      distinctDisplacedAlternatives: Count,
      rawDisplacedChecks: Count,
      byStage: Schema.Record(StrictNonEmptyStringSchema, Count),
      rankingExperimentSupported: Schema.Boolean,
      verdict: Schema.Literals(['SUPPORTED', 'INCONCLUSIVE']),
      inconclusiveReason: Schema.NullOr(RankDisplacementInconclusiveReasonSchema),
    }),
    prioritizedCauses: Schema.Array(
      Schema.Struct({
        category: CandidateExclusionCategorySchema,
        distinctOpportunities: Count,
      }),
    ),
    displacedAlternatives: Schema.Array(CandidateSelectionExclusionSchema),
  }),
])
export type SessionSelectionExclusionsReport = typeof SessionSelectionExclusionsReportSchema.Type
