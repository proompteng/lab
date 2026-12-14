import { Context, Data, Effect, Schema } from 'effect'

import { MutationOutcome } from '../../execution/contracts'
import { StrictNonEmptyStringSchema as NonEmptyString, UtcInstantSchema as UtcInstant } from '../../schemas'
import type { Intent } from '../../execution/contracts'
import type { Be30Command } from '../../execution/be30'
import type { BrokerReadError } from '../alpaca/failures'
import type { ReplaceOrderError, ReplaceOrderReceipt, ReplaceStopOrderInput } from '../alpaca/client'
import type { Order, ReadResult } from '../alpaca/model'

import { submissionDenialReason, type SubmissionDenialReason } from '../../execution/submission-denial'

const RequestId = NonEmptyString.check(Schema.isMaxLength(256))

/** Measured request handling, including the projection guard and complete response body. */
export const MutationRoutingSchema = Schema.Struct({
  startedAt: UtcInstant,
  requestDispatchedAt: Schema.NullOr(UtcInstant),
  completedAt: UtcInstant,
}).check(
  Schema.makeFilter(
    (routing) =>
      (routing.startedAt <= routing.completedAt &&
        (routing.requestDispatchedAt === null ||
          (routing.startedAt <= routing.requestDispatchedAt && routing.requestDispatchedAt <= routing.completedAt))) ||
      'routing clocks must be ordered',
  ),
)

export enum MutationOperation {
  Submit = 'SUBMIT',
  Cancel = 'CANCEL',
}

export enum MutationFailure {
  Configuration = 'CONFIGURATION',
  InvalidRequest = 'INVALID_REQUEST',
  Rejected = 'REJECTED',
  Unknown = 'UNKNOWN',
}

export const MutationEvidenceSchema = Schema.Struct({
  requestId: RequestId,
  status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  contentHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  observedAt: UtcInstant,
  routing: Schema.optionalKey(MutationRoutingSchema),
})
export type MutationEvidence = typeof MutationEvidenceSchema.Type
export type PartialMutationEvidence = {
  readonly [K in keyof MutationEvidence]?: MutationEvidence[K] | undefined
}

export class BrokerMutationError extends Data.TaggedError('BrokerMutationError')<{
  readonly operation: MutationOperation
  readonly failure: MutationFailure
  readonly outcome: MutationOutcome
  readonly message: string
  readonly requestHash?: string
  readonly evidence?: PartialMutationEvidence
  readonly brokerOrderId?: string
  readonly brokerCode?: string
  readonly denialReason?: SubmissionDenialReason
  readonly cause?: Readonly<Record<string, string>>
}> {}

export interface SubmitReceipt {
  readonly requestHash: string
  readonly order: Order
  readonly evidence: MutationEvidence
}

export interface CancelReceipt {
  readonly requestHash: string
  readonly brokerOrderId: string
  readonly evidence: MutationEvidence
}

export interface BrokerMutationShape {
  readonly submit: (intent: Intent) => Effect.Effect<SubmitReceipt, BrokerMutationError>
  readonly cancel: (brokerOrderId: string) => Effect.Effect<CancelReceipt, BrokerMutationError>
  readonly replaceStopOrder?: (
    input: ReplaceStopOrderInput & { readonly be30?: Be30Command },
  ) => Effect.Effect<ReplaceOrderReceipt, ReplaceOrderError>
  readonly orderById?: (brokerOrderId: string) => Effect.Effect<ReadResult<Order>, BrokerReadError>
  readonly orderByClientId?: (clientOrderId: string) => Effect.Effect<ReadResult<Order>, BrokerReadError>
}

export class BrokerMutation extends Context.Service<BrokerMutation, BrokerMutationShape>()(
  '@proompteng/bayn/broker/alpaca-mutations/model/BrokerMutation',
) {}

const stringFact = (cause: object, name: string): string | undefined => {
  const value = name in cause ? cause[name as keyof typeof cause] : undefined
  return typeof value === 'string' ? value : undefined
}

export const causeSummary = (cause: unknown): Readonly<Record<string, string>> => {
  if (Schema.isSchemaError(cause)) return { tag: cause._tag, message: cause.message }
  if (typeof cause === 'object' && cause !== null && '_tag' in cause && typeof cause._tag === 'string') {
    const reason =
      'reason' in cause && typeof cause.reason === 'object' && cause.reason !== null && '_tag' in cause.reason
        ? String(cause.reason._tag)
        : stringFact(cause, 'reason')
    const path = stringFact(cause, 'path')
    const actualType = stringFact(cause, 'actualType')
    const failure = stringFact(cause, 'failure')
    const message = cause._tag === 'HttpClientError' ? undefined : stringFact(cause, 'message')
    return {
      tag: cause._tag,
      ...(reason === undefined ? {} : { reason }),
      ...(path === undefined ? {} : { path }),
      ...(actualType === undefined ? {} : { actualType }),
      ...(failure === undefined ? {} : { failure }),
      ...(message === undefined ? {} : { message }),
    }
  }
  if (cause instanceof Error) return { tag: cause.name }
  return { tag: typeof cause }
}

export interface BrokerMutationConfigurationErrorInput {
  readonly message: string
  readonly cause?: unknown
}

export const configurationError = (input: BrokerMutationConfigurationErrorInput) =>
  new BrokerMutationError({
    operation: MutationOperation.Submit,
    failure: MutationFailure.Configuration,
    outcome: MutationOutcome.Known,
    message: input.message,
    ...(input.cause === undefined ? {} : { cause: causeSummary(input.cause) }),
  })

export interface BrokerMutationInvalidRequestInput {
  readonly operation: MutationOperation
  readonly message: string
  readonly cause?: unknown
  readonly denialReason?: SubmissionDenialReason
}

export const invalidRequest = (input: BrokerMutationInvalidRequestInput) =>
  new BrokerMutationError({
    operation: input.operation,
    failure: MutationFailure.InvalidRequest,
    outcome: MutationOutcome.Known,
    denialReason: input.denialReason ?? submissionDenialReason(input.cause),
    message: input.message,
    ...(input.cause === undefined ? {} : { cause: causeSummary(input.cause) }),
  })

export interface BrokerMutationUnknownOutcomeInput {
  readonly operation: MutationOperation
  readonly message: string
  readonly requestHash?: string
  readonly evidence?: PartialMutationEvidence
  readonly cause?: unknown
}

export const unknownOutcome = (input: BrokerMutationUnknownOutcomeInput) =>
  new BrokerMutationError({
    operation: input.operation,
    failure: MutationFailure.Unknown,
    outcome: MutationOutcome.Unknown,
    message: input.message,
    ...(input.requestHash === undefined ? {} : { requestHash: input.requestHash }),
    ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    ...(input.cause === undefined ? {} : { cause: causeSummary(input.cause) }),
  })

export const knownRejection = (
  requestHash: string,
  evidence: MutationEvidence,
  code: string | number,
  message: string,
) =>
  new BrokerMutationError({
    operation: MutationOperation.Submit,
    failure: MutationFailure.Rejected,
    outcome: MutationOutcome.Known,
    message: `Alpaca rejected the order (${String(code)}): ${message}`,
    requestHash,
    evidence,
    brokerCode: String(code),
  })

export const mismatchedAcceptedOrder = (requestHash: string, evidence: MutationEvidence, brokerOrderId: string) =>
  new BrokerMutationError({
    operation: MutationOperation.Submit,
    failure: MutationFailure.Unknown,
    outcome: MutationOutcome.Unknown,
    message: 'Alpaca accepted an order that does not match the durable intent',
    requestHash,
    evidence,
    brokerOrderId,
  })
