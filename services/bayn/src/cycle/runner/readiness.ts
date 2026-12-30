import type { ProtectedEntryTarget } from '../../strategy/runtime-decision'
import { Schema } from 'effect'
import { decodeInputReadiness, InputReadinessSchema } from '../../market-data/intraday/input-readiness'

import { UtcInstantSchema } from '../../schemas'
import { Reason as RiskReason } from '../../risk'
import { RequiredMarketFeatureSchema } from '../../market-data/features/contract'
import type { IntradaySnapshotFailure } from '../../market-data/intraday/model'
import type { JevPositionHold } from '../../jev/hold'
import { ExpiredRiskClockEvidenceSchema } from '../../execution/risk-clock'

export enum DecisionReadinessReason {
  AccountProtection = 'ACCOUNT_PROTECTION',
  TurnoverBudgetExhausted = 'TURNOVER_BUDGET_EXHAUSTED',
  DecisionPending = 'DECISION_PENDING',
  InferenceUnavailable = 'INFERENCE_UNAVAILABLE',
  InferenceExpired = 'INFERENCE_EXPIRED',
  ExecutionRiskExpired = 'EXECUTION_RISK_EXPIRED',
  LookbackWarmup = 'LOOKBACK_WARMUP',
  SnapshotUnavailable = 'SNAPSHOT_UNAVAILABLE',
  SnapshotCoverage = 'SNAPSHOT_COVERAGE',
  SnapshotStale = 'SNAPSHOT_STALE',
  ArchiveWatermark = 'ARCHIVE_WATERMARK',
  NoEligibleCandidate = 'NO_ELIGIBLE_CANDIDATE',
  EntryWindowClosed = 'ENTRY_WINDOW_CLOSED',
  SignalWindowObserved = 'SIGNAL_WINDOW_OBSERVED',
}

const readinessFields = {
  message: Schema.NonEmptyString,
  accountProtectionReasons: Schema.optionalKey(
    Schema.Array(Schema.Literals([RiskReason.DailyLossExceeded, RiskReason.DrawdownExceeded])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(2),
      Schema.isUnique(),
    ),
  ),
  availableAt: Schema.optionalKey(UtcInstantSchema),
  symbol: Schema.optionalKey(Schema.NonEmptyString),
  eventAt: Schema.optionalKey(UtcInstantSchema),
  requiredFeature: Schema.optionalKey(RequiredMarketFeatureSchema),
  inputReadiness: Schema.optionalKey(InputReadinessSchema),
  snapshotQuery: Schema.optionalKey(
    Schema.Struct({
      rangeStartAt: UtcInstantSchema,
      rangeEndAt: UtcInstantSchema,
      previousWindowEndAt: Schema.optionalKey(UtcInstantSchema),
      symbols: Schema.Array(Schema.NonEmptyString),
    }),
  ),
} as const
const { ExecutionRiskExpired: _executionRiskExpired, ...ordinaryReadinessReasons } = DecisionReadinessReason
export const DecisionReadinessSchema = Schema.Union([
  Schema.Struct({ reason: Schema.Enum(ordinaryReadinessReasons), ...readinessFields }),
  Schema.Struct({
    reason: Schema.Literal(DecisionReadinessReason.ExecutionRiskExpired),
    ...readinessFields,
    riskClockRejection: ExpiredRiskClockEvidenceSchema,
  }),
]).check(
  Schema.makeFilter(
    (readiness) =>
      readiness.accountProtectionReasons === undefined ||
      readiness.reason === DecisionReadinessReason.AccountProtection,
    { expected: 'account limit reasons belong only to account protection readiness' },
  ),
)

export type DecisionReadiness = typeof DecisionReadinessSchema.Type

export const snapshotReadiness = (failure: IntradaySnapshotFailure): DecisionReadiness => {
  const symbol = failure.facts?.['symbol']
  const eventAt = failure.facts?.['eventAt']
  const requiredFeature = failure.facts?.['requiredFeature']
  const inputReadiness = decodeInputReadiness(failure.facts?.['inputReadiness'])
  return {
    reason:
      failure.reason === 'watermark'
        ? DecisionReadinessReason.ArchiveWatermark
        : failure.reason === 'freshness'
          ? DecisionReadinessReason.SnapshotStale
          : DecisionReadinessReason.SnapshotUnavailable,
    message: failure.message,
    ...(typeof symbol === 'string' && symbol.length > 0 ? { symbol } : {}),
    ...(Schema.is(UtcInstantSchema)(eventAt) ? { eventAt } : {}),
    ...(Schema.is(RequiredMarketFeatureSchema)(requiredFeature) ? { requiredFeature } : {}),
    ...(inputReadiness === undefined ? {} : { inputReadiness }),
  }
}

export const CycleCompletionWaitReasonSchema = Schema.Literals([
  'accounting-inexact',
  'intent-nonterminal',
  'intent-unsuccessful',
  'reconciliation-not-later',
  'reconciliation-not-exact',
  'unknown-mutation',
  'unknown-order',
  'open-position',
])

export type CycleCompletionWaitReason = typeof CycleCompletionWaitReasonSchema.Type

export const CycleWaitReasonSchema = Schema.Union([
  CycleCompletionWaitReasonSchema,
  Schema.Literals([
    'BROKER_OBSERVATION_PENDING',
    'ENTRY_INTENTS_SETTLED_UNTIL_CLOSE',
    'JEV_POSITION_AWAITING_RECONCILIATION',
    'JEV_POSITION_HELD',
    'PROTECTION_RECOVERY_BACKOFF',
    'PROTECTION_RECOVERY_ONLY',
    'PROTECTION_AWAITING_RECONCILIATION',
    'PROTECTION_CANCEL_PENDING',
    'PROTECTION_PUBLICATION_PENDING',
    'PROTECTION_AUTHORITY_UNAVAILABLE',
    'PROTECTION_EXIT_COMMITTED',
    'POST_MUTATION_RECONCILIATION',
    'AWAITING_SUBMISSION_OPEN',
    'AWAITING_CLOSE_WINDOW',
    'CLOSE_STORE_UNAVAILABLE',
    'CLOSE_MARKET_DATA_UNAVAILABLE',
    'CLOSE_WINDOW_EXPIRED',
    'CLOSE_QUOTE_PENDING',
    'CLOSE_RECONCILIATION_PENDING',
    'CLOSE_ONLY_UNTIL_CLOSE',
    'MUTATION_NOT_ADVANCED',
    'MUTATION_RECOVERY_BACKOFF',
    'MUTATION_EVIDENCE_PENDING',
    'COMPLETION_EVIDENCE_PENDING',
    'SUBMISSION_NOT_ALLOWED',
  ]),
])

export type CycleWaitReason = typeof CycleWaitReasonSchema.Type

export type CycleWaitingDetails = {
  readonly protectionReleaseCycleId?: string
  readonly entryExpiryDueAt?: string
  readonly closeCancelDueAt?: string
  readonly maximumHoldDueAt?: string
  readonly maximumHoldExitAt?: string
  readonly maximumHoldEvaluatedAt?: string
  readonly positionHold?: JevPositionHold
  readonly entryAbstention?: ProtectedEntryTarget
  readonly awaitingDurableInferenceResult?: true
} & (
  | { readonly waitReason: CycleWaitReason; readonly readiness?: never }
  | { readonly readiness: DecisionReadiness; readonly waitReason?: never }
)
