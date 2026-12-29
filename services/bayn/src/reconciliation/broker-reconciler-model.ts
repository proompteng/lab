import { Cause, Data, Result, pipe } from 'effect'

import type { RatchetedStopLineage, VerifiedRatchetedProtectionGroup } from '../broker/alpaca/protection-group'
import type { BrokerReadError } from '../broker/alpaca/failures'
import type { Observed, Order as BrokerOrder, ReadEvidence } from '../broker/alpaca/model'
import type { Fill, NativeProtection, OrderStatus } from '../execution/contracts'
import {
  renderBrokerObservationError,
  sourceTimestamp,
  type BrokerEventInput,
  type BrokerObservationError,
  type FillEventInput,
  type PositionSnapshotInput,
} from '../broker/observations'
import type { ExecutionStoreError } from '../db/execution-store/contract'
import { reconciliationIncompleteRestrictionReason } from '../execution/authority'
import type { BrokerSnapshot, ReconciliationReport } from '../db/reconciliation'
import type { WriterFenceError } from '../execution/writer-fence'
import type { CanonicalHashFailure } from '../hash'
import type { ReconciledBrokerState, ReconciliationRiskContext } from './broker-model'
import type { SessionClosedRoundTrip, SessionReentryError } from '../jev/session-reentry-policy'
import type { SessionStoppedSide } from '../jev/session-stop-cooldown'

import type { CashReportingQuantum } from '../broker/alpaca/cash-reporting'

export const ordersPageSize = 500
export const fillsPageSize = 100
export const incompletePassReason = reconciliationIncompleteRestrictionReason

export type { BrokerHistory, Observed, OrderRead, StableBrokerSnapshot } from '../broker/alpaca/model'

export type AccountEventInput = Extract<BrokerEventInput, { readonly _tag: 'Account' }>
export type OrderEventInput = Extract<BrokerEventInput, { readonly _tag: 'Order' }>

/** The original nested broker read and the immutable intent terms verified during normalization. */
export interface ReconciledProtectionGroup {
  readonly ratchetedStopLineage?: RatchetedStopLineage
  readonly verifiedRatchet?: VerifiedRatchetedProtectionGroup
  readonly be30?:
    | { readonly _tag: 'Reserved' }
    | {
        readonly _tag: 'Verified'
        readonly stopPriceMicros: string
        readonly stopLimitPriceMicros: string
      }
  readonly intentId: string
  readonly symbol: string
  readonly quantityAtoms: string
  readonly protection: NativeProtection
  readonly parent: Observed<BrokerOrder>
  readonly childEvidence?: Readonly<Record<string, ReadEvidence>>
}

export interface NormalizedBrokerSnapshot {
  readonly account: AccountEventInput
  readonly cashReportingQuantumMicros: CashReportingQuantum
  readonly positions: PositionSnapshotInput
  readonly orderEvents: readonly OrderEventInput[]
  readonly protectionGroups: readonly ReconciledProtectionGroup[]
  readonly fillEvents: readonly FillEventInput[]
  readonly fees: readonly Observed<import('../broker/alpaca/model').FeeActivity>[]
}

export interface ReconciliationWriteDecision {
  readonly snapshot: BrokerSnapshot
  readonly unknownOrderCount: number
  readonly orderCount: number
  readonly fillCount: number
}

export interface ReconciliationPassResult {
  readonly report: ReconciliationReport
  readonly brokerState: ReconciledBrokerState
  readonly riskContext: ReconciliationRiskContext
  /** Absent in retained/synthetic passes: active orders remain unavailable for another submission. */
  readonly protectionGroups?: readonly ReconciledProtectionGroup[]
  /** Protective stop-out `(symbol, side)` pairs observed earlier in the current ET trading session. */
  readonly sessionStoppedSides?: readonly SessionStoppedSide[]
  /** Completed flat-to-flat round trips derived from reconciled broker fills strictly before `reconciledAt`. */
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  /** Failure from deriving session closed round trips (never swallowed to `[]`). */
  readonly sessionClosedRoundTripsError?: SessionReentryError
  /** Canonical positive-quantity same-session reconciled broker fills with `occurredAt <= reconciledAt` (including `[]` when flat). */
  readonly sessionFills?: readonly Fill[]
  /** Unclosed prior-session carry fills (`tradingDate < sessionDate`) entering the session non-flat. */
  readonly sessionCarryFills?: readonly Fill[]
}

export type PaginationFailureReason =
  | 'OrderPageTooLarge'
  | 'OrderSubmittedAtMissing'
  | 'OrderHistoryNotDescending'
  | 'OrderTimestampCursorDidNotAdvance'
  | 'DuplicateOrder'
  | 'OrderCursorDidNotAdvance'
  | 'FillPageTooLarge'
  | 'DuplicateFill'
  | 'FillCursorDidNotAdvance'
  | 'InvalidFeeHistory'

export type SnapshotFailureReason =
  | 'OpenOrderHistoryRejected'
  | 'OpenProtectionChildTimeMismatch'
  | 'OpenProtectionChildConflict'
  | 'HistoryChanged'
  | 'ActivityVersionChanged'
  | 'FeeWitnessVersionChanged'
  | 'FeeAuthorityMismatch'
  | 'FillActivitiesPending'
  | 'FillOrderMissing'
  | 'AccountBaselineMissing'
  | 'TradingDayChanged'
/** First rejected member only. Diagnostic facts never authorize a snapshot. */
export enum FillActivityRelation {
  NoMatchingFills = 'NO_MATCHING_FILLS',
  BelowOrder = 'FILLS_BELOW_ORDER',
  AboveOrder = 'FILLS_ABOVE_ORDER',
}
export enum FillMismatchOrderRole {
  Order = 'ORDER',
  Leg = 'LEG',
}
export interface FillMismatchDiagnostic {
  readonly activityRelation: FillActivityRelation
  readonly orderRole: FillMismatchOrderRole
  readonly orderStatus: OrderStatus
}
export type HistorySnapshotSide = 'before' | 'after'
export type HistoryHashFailure =
  | { readonly _tag: 'HistoryMaterializationFailed'; readonly cause: unknown }
  | { readonly _tag: 'HistoryCanonicalizationFailed'; readonly cause: CanonicalHashFailure }
export type ValidationFailureReason =
  | 'DuplicateIntentClientOrderId'
  | 'DuplicateBrokerClientOrderId'
  | 'UnexpectedOrderEvent'
  | 'FillOrderMissing'
  | 'UnexpectedAccountEvent'
export type NormalizationStage = 'order-timestamp' | 'order' | 'fill-ordering' | 'fill' | 'account' | 'positions'

type ReconciliationFailure =
  | { readonly _tag: 'Clock' }
  | { readonly _tag: 'Pagination'; readonly reason: PaginationFailureReason }
  | {
      readonly _tag: 'Snapshot'
      readonly reason: SnapshotFailureReason
      readonly fillMismatch?: FillMismatchDiagnostic
    }
  | { readonly _tag: 'HistoryHash'; readonly side: HistorySnapshotSide; readonly error: HistoryHashFailure }
  | { readonly _tag: 'Validation'; readonly reason: ValidationFailureReason; readonly detail: string }
  | {
      readonly _tag: 'Normalization'
      readonly stage: NormalizationStage
      readonly identity?: string
      readonly error: BrokerObservationError
    }
  | {
      readonly _tag: 'AuthorityRestrictionFailed'
      readonly reconciliationCause: Cause.Cause<
        BrokerReadError | ExecutionStoreError | ReconciliationError | WriterFenceError
      >
      readonly restrictionCause: Cause.Cause<ExecutionStoreError | WriterFenceError | ReconciliationError>
    }

export class ReconciliationError extends Data.TaggedError('ReconciliationError')<{
  readonly operation: 'clock' | 'containment' | 'normalization' | 'pagination' | 'snapshot'
  readonly message: string
  readonly failure?: ReconciliationFailure
  readonly cause?: unknown
}> {}

export type ReconciliationPassError = BrokerReadError | ExecutionStoreError | ReconciliationError | WriterFenceError

export const paginationFailure = (reason: PaginationFailureReason, message: string): ReconciliationError =>
  new ReconciliationError({ operation: 'pagination', message, failure: { _tag: 'Pagination', reason } })

export const snapshotFailure = (reason: SnapshotFailureReason, message: string): ReconciliationError =>
  new ReconciliationError({ operation: 'snapshot', message, failure: { _tag: 'Snapshot', reason } })

export const historyHashFailure = (side: HistorySnapshotSide, error: HistoryHashFailure): ReconciliationError =>
  new ReconciliationError({
    operation: 'snapshot',
    message:
      error._tag === 'HistoryMaterializationFailed'
        ? `broker ${side} history materialization failed`
        : `broker ${side} history canonicalization failed`,
    cause: error.cause,
    failure: { _tag: 'HistoryHash', side, error },
  })

export const validationFailure = (reason: ValidationFailureReason, detail: string): ReconciliationError =>
  new ReconciliationError({
    operation: 'normalization',
    message: detail,
    failure: { _tag: 'Validation', reason, detail },
  })

const normalizationFailure = (
  stage: NormalizationStage,
  identity: string | undefined,
  error: BrokerObservationError,
): ReconciliationError =>
  new ReconciliationError({
    operation: 'normalization',
    message: renderBrokerObservationError(error),
    cause: error,
    failure: {
      _tag: 'Normalization',
      stage,
      ...(identity === undefined ? {} : { identity }),
      error,
    },
  })

export const mapObservationFailure = <A>(
  stage: NormalizationStage,
  identity: string | undefined,
  result: Result.Result<A, BrokerObservationError>,
): Result.Result<A, ReconciliationError> =>
  pipe(
    result,
    Result.mapError((error) => normalizationFailure(stage, identity, error)),
  )

export const normalizeTimestamp = (
  stage: Extract<NormalizationStage, 'order-timestamp' | 'fill-ordering'>,
  identity: string,
  value: string,
): Result.Result<string, ReconciliationError> => mapObservationFailure(stage, identity, sourceTimestamp(value))

export const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)
