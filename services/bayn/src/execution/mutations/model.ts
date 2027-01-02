import { Context, Data, Effect, Schema } from 'effect'

import {
  MutationEvidenceSchema,
  MutationRoutingSchema,
  MutationOperation,
  type MutationEvidence,
  type PartialMutationEvidence,
} from '../../broker/alpaca-mutations/model'
import { ExecutionBuildSchema } from '../../build'
import type { CanonicalHashFailure } from '../../hash'
import type { Order } from '../../broker/alpaca/model'
import { Authority, IntentState, KillState, OrderSide, TerminalOutcome } from '../contracts'
import { legacyMutationEventSchemaVersion } from '../legacy-wire'
import {
  Sha256Schema as Sha256,
  StrictNonEmptyStringSchema as NonEmptyString,
  UtcInstantSchema as UtcInstant,
} from '../../schemas'
import type { IntentEvent } from '../intents/lifecycle'
import type { WriterFenceError } from '../writer-fence'
import { SubmissionDenialReasonSchema, type SubmissionDenialReason } from '../submission-denial'

export enum MutationEventType {
  SubmitStarted = 'SUBMIT_STARTED',
  SubmitAccepted = 'SUBMIT_ACCEPTED',
  SubmitRejected = 'SUBMIT_REJECTED',
  SubmitDenied = 'SUBMIT_DENIED',
  SubmitUnknown = 'SUBMIT_UNKNOWN',
  RecoveryFound = 'RECOVERY_FOUND',
  RecoveryNotFound = 'RECOVERY_NOT_FOUND',
  RecoveryUnknown = 'RECOVERY_UNKNOWN',
  CancelStarted = 'CANCEL_STARTED',
  CancelAccepted = 'CANCEL_ACCEPTED',
  CancelUnknown = 'CANCEL_UNKNOWN',
}

export const Sequence = Schema.Int.check(Schema.isGreaterThan(0))
export const HttpStatus = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))
export const maximumConsistencyDelayMs = 300_000
export const ConsistencyDelay = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumConsistencyDelayMs }))
export const BrokerOrderId = NonEmptyString.check(Schema.isMaxLength(256))
export const MutationEventSchema = Schema.Struct({
  schemaVersion: Schema.Literal(legacyMutationEventSchemaVersion),
  eventId: Sha256,
  mutationId: Sha256,
  intentId: Sha256,
  sequence: Sequence,
  operation: Schema.Enum(MutationOperation),
  eventType: Schema.Enum(MutationEventType),
  requestHash: Sha256,
  consistencyDelayMs: ConsistencyDelay,
  brokerOrderId: Schema.optionalKey(NonEmptyString),
  requestId: Schema.optionalKey(NonEmptyString),
  responseStatus: Schema.optionalKey(HttpStatus),
  responseContentHash: Schema.optionalKey(Sha256),
  routing: Schema.optionalKey(MutationRoutingSchema),
  denialReason: Schema.optionalKey(SubmissionDenialReasonSchema),
  occurredAt: UtcInstant,
})
export type MutationEvent = typeof MutationEventSchema.Type

export const mutationExecutionBuildSchemaVersion = 'bayn.mutation-execution-build.v1' as const

export const MutationExecutionBuildAttributionSchema = Schema.Struct({
  schemaVersion: Schema.Literal(mutationExecutionBuildSchemaVersion),
  eventId: Sha256,
  executionBuild: ExecutionBuildSchema,
  digest: Sha256,
})
export type MutationExecutionBuildAttribution = typeof MutationExecutionBuildAttributionSchema.Type

export const MutationExecutionBuildWitnessSchema = Schema.Struct({
  event: MutationEventSchema,
  attribution: Schema.NullOr(MutationExecutionBuildAttributionSchema),
})
export type MutationExecutionBuildWitness = typeof MutationExecutionBuildWitnessSchema.Type

export const ScopedMutationExecutionBuildWitnessSchema = Schema.Struct({
  authorityGenerationHash: Sha256,
  strategyDecisionHash: Sha256,
  event: MutationEventSchema,
  attribution: Schema.NullOr(MutationExecutionBuildAttributionSchema),
})
export type ScopedMutationExecutionBuildWitness = typeof ScopedMutationExecutionBuildWitnessSchema.Type

/** Evidence for the isolated expired-entry path, checked again at durable cancellation admission. */
export const ExpiredEntryCancellationAdmissionSchema = Schema.Struct({
  accountId: NonEmptyString,
  authorityGenerationHash: Sha256,
  authorityVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  intentId: Sha256,
  clientOrderId: BrokerOrderId,
  brokerOrderId: BrokerOrderId,
  observedAt: UtcInstant,
  validUntil: UtcInstant,
})
export type ExpiredEntryCancellationAdmission = typeof ExpiredEntryCancellationAdmissionSchema.Type

export interface ExpiredEntryCancellationFacts {
  readonly accountId: string
  readonly authorityGenerationHash: string
  readonly authorityVersion: number
  readonly maximum: Authority
  readonly effective: Authority
  readonly killState: KillState
  readonly reason?: string
  readonly intentId: string
  readonly intentAuthorityGenerationHash: string
  readonly clientOrderId: string
  readonly side: OrderSide
  readonly protectionTag?: string | null
  readonly brokerOrderId: string
  readonly admittedAt: string
}

export const StartInputSchema = Schema.Struct({
  intentId: Sha256,
  requestHash: Sha256,
  consistencyDelayMs: ConsistencyDelay,
  occurredAt: UtcInstant,
  brokerOrderId: Schema.optionalKey(BrokerOrderId),
  closeOnly: Schema.optionalKey(Schema.Literal(true)),
  protectionProofId: Schema.optionalKey(Sha256),
  expiredEntryCancellation: Schema.optionalKey(ExpiredEntryCancellationAdmissionSchema),
  submitLeaseExpiresAt: Schema.optionalKey(UtcInstant),
  executionBuild: Schema.optionalKey(ExecutionBuildSchema),
})
export const OutcomeInputSchema = Schema.Struct({
  intentId: Sha256,
  requestHash: Sha256,
  occurredAt: UtcInstant,
  brokerOrderId: Schema.optionalKey(BrokerOrderId),
  evidence: Schema.optionalKey(MutationEvidenceSchema),
  routing: Schema.optionalKey(MutationRoutingSchema),
  denialReason: Schema.optionalKey(SubmissionDenialReasonSchema),
  executionBuild: Schema.optionalKey(ExecutionBuildSchema),
})

export type MutationCanonicalizationFact =
  | {
      readonly _tag: 'MutationIdentity'
      readonly intentId: string
      readonly operation: MutationOperation
    }
  | {
      readonly _tag: 'MutationEventIdentity'
      readonly intentId: string
      readonly operation: MutationOperation
      readonly sequence: number
      readonly eventType: MutationEventType
    }
  | {
      readonly _tag: 'MutationExecutionBuildAttribution'
      readonly eventId: string
    }

export interface MutationCanonicalizationFailure {
  readonly _tag: 'MutationCanonicalizationFailure'
  readonly fact: MutationCanonicalizationFact
  readonly cause: CanonicalHashFailure
}

export class MutationStoreError extends Data.TaggedError('MutationStoreError')<{
  readonly operation: 'begin-submit' | 'record-submit' | 'begin-cancel' | 'record-cancel' | 'record-recovery' | 'read'
  readonly failure: 'authority' | 'conflict' | 'decode' | 'invariant' | 'query'
  readonly message: string
  readonly cause?: unknown
  readonly canonicalizationFailure?: MutationCanonicalizationFailure
  readonly activeSubmitLeaseExpiresAt?: string
}> {}

export type StartStoreOperation = Extract<MutationStoreError['operation'], 'begin-submit' | 'begin-cancel'>
export type OutcomeStoreOperation = Extract<
  MutationStoreError['operation'],
  'record-submit' | 'record-cancel' | 'record-recovery'
>

export interface StartReceipt {
  readonly event: MutationEvent
  readonly started: boolean
}

export interface ProtectionCloseCommit {
  readonly proofId: string
  readonly submitExpiresAt: string
  readonly bind: Effect.Effect<void, MutationStoreError>
}

export interface MutationStoreShape {
  readonly authorizeSubmit: (
    intentId: string,
    closeOnly?: boolean,
  ) => Effect.Effect<void, MutationStoreError | WriterFenceError>
  readonly acquireSubmitLease?: (
    intentId: string,
    accountId: string,
    leaseExpiresAt: string,
  ) => Effect.Effect<void, MutationStoreError | WriterFenceError>
  readonly readSubmitLease?: (intentId: string) => Effect.Effect<string | undefined, MutationStoreError>
  readonly beginSubmit: (
    intentId: string,
    requestHash: string,
    consistencyDelayMs: number,
    occurredAt: string,
    closeOnly?: boolean,
    protectionClose?: ProtectionCloseCommit,
    submitLeaseExpiresAt?: string,
  ) => Effect.Effect<StartReceipt, MutationStoreError | WriterFenceError>
  readonly submitAccepted: (
    intentId: string,
    requestHash: string,
    order: Order,
    evidence: MutationEvidence,
    terminalOutcome?: TerminalOutcome,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly submitRejected: (
    intentId: string,
    requestHash: string,
    evidence: MutationEvidence,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly submitDenied: (
    intentId: string,
    requestHash: string,
    occurredAt: string,
    denialReason?: SubmissionDenialReason,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly submitUnknown: (
    intentId: string,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
    brokerOrderId?: string,
    options?: { readonly requireExpiredSubmitLease?: true },
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly beginCancel: (
    intentId: string,
    requestHash: string,
    brokerOrderId: string,
    consistencyDelayMs: number,
    occurredAt: string,
    expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
  ) => Effect.Effect<StartReceipt, MutationStoreError | WriterFenceError>
  readonly cancelAccepted: (
    intentId: string,
    requestHash: string,
    brokerOrderId: string,
    evidence: MutationEvidence,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly cancelUnknown: (
    intentId: string,
    requestHash: string,
    brokerOrderId: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly recoveryFound: (
    intentId: string,
    operation: MutationOperation,
    requestHash: string,
    brokerOrderId: string,
    evidence: MutationEvidence,
    terminalOutcome?: TerminalOutcome,
    order?: Order,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly recoveryNotFound: (
    intentId: string,
    operation: MutationOperation,
    requestHash: string,
    evidence: MutationEvidence,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly recoveryUnknown: (
    intentId: string,
    operation: MutationOperation,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
  ) => Effect.Effect<MutationEvent, MutationStoreError | WriterFenceError>
  readonly latest: (
    intentId: string,
    operation: MutationOperation,
  ) => Effect.Effect<MutationEvent | undefined, MutationStoreError>
}

export class MutationStore extends Context.Service<MutationStore, MutationStoreShape>()(
  '@proompteng/bayn/execution/mutations/model/MutationStore',
) {}

export type MutationStartInput = typeof StartInputSchema.Type
export type MutationOutcomeInput = typeof OutcomeInputSchema.Type

export interface MutationAuthoritySnapshot {
  readonly maximum: Authority
  readonly effective: Authority
  readonly killState: KillState
  readonly reason?: string
  readonly generationHash: string
  readonly generationMaximum: Authority | null
  readonly generationAccountId: string | null
}

export interface MutationAuthorityBinding {
  readonly accountId: string
  readonly generationHash: string
}

export interface MutationIntentSnapshot {
  readonly accountId: string
  readonly authorityGenerationHash: string
  readonly policyHash: string
  readonly state: IntentState
  readonly side: OrderSide
  readonly strategyName: string
  readonly updatedAt: string
  readonly generationAccountId: string | null
  readonly generationMaximum: Authority | null
  readonly generationRiskPolicyHash: string | null
  readonly generationStrategyName: string | null
}

export type MutationStartReplayDecision =
  | { readonly _tag: 'BeginMutation' }
  | { readonly _tag: 'ReplayMutation'; readonly receipt: StartReceipt }

export type MutationStartDecision = {
  readonly event: MutationEvent
  readonly executionBuildAttribution?: MutationExecutionBuildAttribution
  readonly intentTransition?: MutationIntentWrite
}

export interface MutationIntentWrite {
  readonly from: IntentState
  readonly to: IntentState
  readonly terminalOutcome: TerminalOutcome | null
}

export type MutationCancelFirstDecision =
  | { readonly _tag: 'SkipCancelFirstRead' }
  | { readonly _tag: 'RequireNoDurableCancellation' }

export type MutationOutcomeDefinition =
  | { readonly _tag: 'SubmitAccepted'; readonly terminalOutcome?: TerminalOutcome }
  | { readonly _tag: 'SubmitRejected' }
  | { readonly _tag: 'SubmitDenied' }
  | { readonly _tag: 'SubmitUnknown'; readonly requireExpiredSubmitLease?: true }
  | { readonly _tag: 'CancelAccepted' }
  | { readonly _tag: 'CancelUnknown' }
  | {
      readonly _tag: 'RecoveryFound'
      readonly operation: MutationOperation
      readonly terminalOutcome?: TerminalOutcome
    }
  | { readonly _tag: 'RecoveryNotFound'; readonly operation: MutationOperation }
  | { readonly _tag: 'RecoveryUnknown'; readonly operation: MutationOperation }

export interface MutationOutcomeFacts {
  readonly operation: MutationOperation
  readonly eventType: MutationEventType
  readonly intentEvent?: IntentEvent
  readonly checkNonterminalReplay?: true
  readonly cancelFirst: MutationCancelFirstDecision
}

export interface MutationReplayIntentSnapshot {
  readonly state: IntentState
  readonly terminalOutcome: TerminalOutcome | null
}

export type MutationOutcomeDecision =
  | { readonly _tag: 'ReplayMutation'; readonly event: MutationEvent }
  | {
      readonly _tag: 'AppendMutation'
      readonly event: MutationEvent
      readonly executionBuildAttribution?: MutationExecutionBuildAttribution
      readonly intentWrites: readonly MutationIntentWrite[]
      readonly cancelFirst: MutationCancelFirstDecision
    }
