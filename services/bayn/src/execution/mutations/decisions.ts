import { Result, Schema } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import {
  MutationOperation,
  type MutationEvidence,
  type PartialMutationEvidence,
} from '../../broker/alpaca-mutations/model'
import type { ExecutionBuild } from '../../build'
import { canonicalHashV1Result } from '../../hash'
import { Authority, IntentState, KillState, OrderSide, TerminalOutcome } from '../contracts'
import { nextIntentState, type IntentEvent } from '../intents/lifecycle'
import { mutationLedgerMachine } from './lifecycle'
import { legacyMutationEventSchemaVersion, legacyMutationIdentitySchemaVersion } from '../legacy-wire'
import { strictParseOptions } from '../../schemas'
import { parseUtcMillis } from '../../time'
import {
  MutationEventType,
  MutationExecutionBuildAttributionSchema,
  mutationExecutionBuildSchemaVersion,
  OutcomeInputSchema,
  StartInputSchema,
  type MutationAuthorityBinding,
  type MutationAuthoritySnapshot,
  type MutationCancelFirstDecision,
  type MutationCanonicalizationFact,
  type MutationCanonicalizationFailure,
  type MutationEvent,
  type MutationExecutionBuildAttribution,
  type MutationExecutionBuildWitness,
  type MutationIntentSnapshot,
  type MutationIntentWrite,
  type MutationOutcomeDecision,
  type MutationOutcomeDefinition,
  type MutationOutcomeFacts,
  type MutationOutcomeInput,
  type MutationReplayIntentSnapshot,
  type MutationStartDecision,
  type MutationStartInput,
  type MutationStartReplayDecision,
  type MutationStoreError,
  type OutcomeStoreOperation,
  type StartStoreOperation,
} from './model'
import { MutationStoreError as MutationStoreErrorValue } from './model'

import type { SubmissionDenialReason } from '../submission-denial'
import { isExecutionMandateRecoveryRestriction } from '../mandate'
import type { ExpiredEntryCancellationAdmission, ExpiredEntryCancellationFacts } from './model'

const decodeStartInputResult = Schema.decodeUnknownResult(StartInputSchema, strictParseOptions)
const decodeOutcomeInputResult = Schema.decodeUnknownResult(OutcomeInputSchema, strictParseOptions)
const decodeMutationExecutionBuildAttributionResult = Schema.decodeUnknownResult(
  MutationExecutionBuildAttributionSchema,
  strictParseOptions,
)
const hasCompleteEvidence = (evidence: PartialMutationEvidence): evidence is MutationEvidence =>
  evidence.requestId !== undefined &&
  evidence.status !== undefined &&
  evidence.contentHash !== undefined &&
  evidence.observedAt !== undefined

type MutationEvidenceDecision =
  | { readonly _tag: 'OmitIncompleteEvidence' }
  | { readonly _tag: 'RetainCompleteEvidence'; readonly evidence: PartialMutationEvidence }

const decideMutationEvidence = (evidence: PartialMutationEvidence | undefined): MutationEvidenceDecision =>
  evidence !== undefined && hasCompleteEvidence(evidence)
    ? { _tag: 'RetainCompleteEvidence', evidence }
    : { _tag: 'OmitIncompleteEvidence' }

const eventIdentity = (event: Omit<MutationEvent, 'eventId'>) => ({
  schemaVersion: event.schemaVersion,
  mutationId: event.mutationId,
  intentId: event.intentId,
  sequence: event.sequence,
  operation: event.operation,
  eventType: event.eventType,
  requestHash: event.requestHash,
  consistencyDelayMs: event.consistencyDelayMs,
  ...(event.brokerOrderId === undefined ? {} : { brokerOrderId: event.brokerOrderId }),
  ...(event.requestId === undefined ? {} : { requestId: event.requestId }),
  ...(event.responseStatus === undefined ? {} : { responseStatus: event.responseStatus }),
  ...(event.responseContentHash === undefined ? {} : { responseContentHash: event.responseContentHash }),
  ...(event.routing === undefined ? {} : { routing: event.routing }),
  ...(event.denialReason === undefined ? {} : { denialReason: event.denialReason }),
  occurredAt: event.occurredAt,
})

const canonicalHashResult = (
  fact: MutationCanonicalizationFact,
  value: unknown,
): Result.Result<string, MutationCanonicalizationFailure> =>
  Result.mapError(
    canonicalHashV1Result(value),
    (cause): MutationCanonicalizationFailure => ({
      _tag: 'MutationCanonicalizationFailure',
      fact,
      cause,
    }),
  )

export const mutationIdResult = (
  intentId: string,
  operation: MutationOperation,
): Result.Result<string, MutationCanonicalizationFailure> =>
  canonicalHashResult(
    { _tag: 'MutationIdentity', intentId, operation },
    { schemaVersion: legacyMutationIdentitySchemaVersion, intentId, operation },
  )

export const mutationExecutionBuildDigestResult = (
  eventId: string,
  executionBuild: ExecutionBuild,
): Result.Result<string, MutationCanonicalizationFailure> =>
  canonicalHashResult(
    { _tag: 'MutationExecutionBuildAttribution', eventId },
    {
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId,
      executionBuild,
    },
  )

const mutationEventResult = (
  event: Omit<MutationEvent, 'eventId' | 'schemaVersion'>,
): Result.Result<MutationEvent, MutationCanonicalizationFailure> => {
  const content = { schemaVersion: legacyMutationEventSchemaVersion, ...event }
  return Result.map(
    canonicalHashResult(
      {
        _tag: 'MutationEventIdentity',
        intentId: event.intentId,
        operation: event.operation,
        sequence: event.sequence,
        eventType: event.eventType,
      },
      eventIdentity(content),
    ),
    (eventId) => ({ ...content, eventId }),
  )
}

const intentStateForIdentifiedSubmit = (
  event: MutationEvent | undefined,
  intentId: string,
  expectedMutationId: string,
  brokerOrderId: string,
  currentIntentState: IntentState,
): IntentState | undefined => {
  if (
    event?.operation !== MutationOperation.Submit ||
    event.intentId !== intentId ||
    event.mutationId !== expectedMutationId ||
    event.brokerOrderId !== brokerOrderId
  ) {
    return undefined
  }
  switch (event.eventType) {
    case MutationEventType.SubmitAccepted:
    case MutationEventType.RecoveryFound:
      return IntentState.Acknowledged
    case MutationEventType.SubmitUnknown:
      return IntentState.Unknown
    case MutationEventType.RecoveryNotFound:
    case MutationEventType.RecoveryUnknown:
      return currentIntentState === IntentState.Acknowledged || currentIntentState === IntentState.Unknown
        ? currentIntentState
        : undefined
    default:
      return undefined
  }
}

export interface MutationStoreErrorInput {
  readonly operation: MutationStoreError['operation']
  readonly failure: MutationStoreError['failure']
  readonly message: string
  readonly cause?: unknown
  readonly activeSubmitLeaseExpiresAt?: string
}

export const storeError = (input: MutationStoreErrorInput): MutationStoreError => new MutationStoreErrorValue(input)

export const startStoreOperationFor = (operation: MutationOperation): StartStoreOperation =>
  operation === MutationOperation.Submit ? 'begin-submit' : 'begin-cancel'

export const canonicalizationStoreError = (
  operation: MutationStoreError['operation'],
  failure: MutationCanonicalizationFailure,
): MutationStoreError =>
  new MutationStoreErrorValue({
    operation,
    failure: 'invariant',
    message:
      failure.fact._tag === 'MutationIdentity'
        ? 'mutation identity canonicalization failed'
        : failure.fact._tag === 'MutationExecutionBuildAttribution'
          ? 'mutation execution build attribution canonicalization failed'
          : 'mutation event canonicalization failed',
    cause: failure.cause,
    canonicalizationFailure: failure,
  })

export const makeMutationExecutionBuildAttributionResult = (
  storeOperation: MutationStoreError['operation'],
  eventId: string,
  executionBuild: ExecutionBuild,
): Result.Result<MutationExecutionBuildAttribution, MutationStoreError> =>
  Result.map(
    Result.mapError(mutationExecutionBuildDigestResult(eventId, executionBuild), (failure) =>
      canonicalizationStoreError(storeOperation, failure),
    ),
    (digest): MutationExecutionBuildAttribution => ({
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId,
      executionBuild,
      digest,
    }),
  )

export const verifyMutationExecutionBuildAttribution = (
  storeOperation: MutationStoreError['operation'],
  input: unknown,
): Result.Result<MutationExecutionBuildAttribution, MutationStoreError> =>
  Result.flatMap(
    Result.mapError(decodeMutationExecutionBuildAttributionResult(input), (cause) =>
      storeError({
        operation: storeOperation,
        failure: 'decode',
        message: 'invalid mutation execution build attribution',
        cause,
      }),
    ),
    (attribution) =>
      Result.flatMap(
        Result.mapError(
          mutationExecutionBuildDigestResult(attribution.eventId, attribution.executionBuild),
          (failure) => canonicalizationStoreError(storeOperation, failure),
        ),
        (expectedDigest) =>
          attribution.digest === expectedDigest
            ? Result.succeed(attribution)
            : Result.fail(
                storeError({
                  operation: storeOperation,
                  failure: 'invariant',
                  message: 'mutation execution build digest does not match event identity and build',
                }),
              ),
      ),
  )

export const verifyMutationEventWithExecutionBuild = (
  event: MutationEvent,
  executionBuild: ExecutionBuild | null,
  executionBuildDigest: string | null,
): Result.Result<MutationExecutionBuildWitness, MutationStoreError> => {
  const { eventId, ...content } = event
  const expectedEventId = Result.mapError(
    canonicalHashResult(
      {
        _tag: 'MutationEventIdentity',
        intentId: event.intentId,
        operation: event.operation,
        sequence: event.sequence,
        eventType: event.eventType,
      },
      eventIdentity(content),
    ),
    (failure) => canonicalizationStoreError('read', failure),
  )
  if (Result.isFailure(expectedEventId)) return Result.fail(expectedEventId.failure)
  if (expectedEventId.success !== eventId)
    return Result.fail(
      storeError({
        operation: 'read',
        failure: 'invariant',
        message: 'stored mutation event identity does not match its content',
      }),
    )
  if (executionBuild === null && executionBuildDigest === null) return Result.succeed({ event, attribution: null })
  if (executionBuild === null || executionBuildDigest === null)
    return Result.fail(
      storeError({
        operation: 'read',
        failure: 'invariant',
        message: 'stored mutation execution build attribution is incomplete',
      }),
    )
  return Result.map(
    verifyMutationExecutionBuildAttribution('read', {
      schemaVersion: mutationExecutionBuildSchemaVersion,
      eventId,
      executionBuild,
      digest: executionBuildDigest,
    }),
    (attribution): MutationExecutionBuildWitness => ({ event, attribution }),
  )
}

export const matchedMutationExecutionBuild = (
  start: MutationExecutionBuildWitness,
  outcome: MutationExecutionBuildWitness,
): ExecutionBuild | null => {
  if (
    start.event.mutationId !== outcome.event.mutationId ||
    start.event.intentId !== outcome.event.intentId ||
    start.event.operation !== outcome.event.operation ||
    start.attribution === null ||
    outcome.attribution === null
  )
    return null
  const left = start.attribution.executionBuild
  const right = outcome.attribution.executionBuild
  return left.sourceRevision === right.sourceRevision &&
    left.imageRepository === right.imageRepository &&
    left.imageDigest === right.imageDigest
    ? left
    : null
}

export const canonicalMutationId = (
  storeOperation: MutationStoreError['operation'],
  intentId: string,
  operation: MutationOperation,
): Result.Result<string, MutationStoreError> =>
  Result.mapError(mutationIdResult(intentId, operation), (failure) =>
    canonicalizationStoreError(storeOperation, failure),
  )

export const makeEventResult = (
  storeOperation: MutationStoreError['operation'],
  event: Omit<MutationEvent, 'eventId' | 'schemaVersion'>,
): Result.Result<MutationEvent, MutationStoreError> =>
  Result.mapError(mutationEventResult(event), (failure) => canonicalizationStoreError(storeOperation, failure))

export const decideMutationStartReplay = (
  operation: MutationOperation,
  input: MutationStartInput,
  existing: MutationEvent | undefined,
): Result.Result<MutationStartReplayDecision, MutationStoreError> => {
  if (existing === undefined) return Result.succeed({ _tag: 'BeginMutation' })
  const storeOperation = startStoreOperationFor(operation)
  const expectedMutationId = canonicalMutationId(storeOperation, input.intentId, operation)
  if (Result.isFailure(expectedMutationId)) return Result.fail(expectedMutationId.failure)
  if (
    existing.requestHash !== input.requestHash ||
    existing.consistencyDelayMs !== input.consistencyDelayMs ||
    (operation === MutationOperation.Cancel && existing.brokerOrderId !== input.brokerOrderId) ||
    existing.mutationId !== expectedMutationId.success
  ) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'conflict',
        message: 'mutation identity was reused with different request content',
      }),
    )
  }
  return Result.succeed({
    _tag: 'ReplayMutation',
    receipt: { event: existing, started: false },
  })
}

/** Pure admission predicate shared by the PostgreSQL guard and formal conformance vectors. */
export const expiredEntryCancellationAdmissionIsCurrent = (
  admission: ExpiredEntryCancellationAdmission,
  facts: ExpiredEntryCancellationFacts | undefined,
): boolean => {
  if (facts === undefined) return false
  const observedAt = parseUtcMillis(admission.observedAt)
  const validUntil = parseUtcMillis(admission.validUntil)
  const admittedAt = parseUtcMillis(facts.admittedAt)
  return (
    observedAt !== undefined &&
    validUntil !== undefined &&
    admittedAt !== undefined &&
    observedAt <= admittedAt &&
    admittedAt < validUntil &&
    Number.isSafeInteger(facts.authorityVersion) &&
    admission.authorityVersion === facts.authorityVersion &&
    admission.authorityGenerationHash === facts.authorityGenerationHash &&
    admission.authorityGenerationHash === facts.intentAuthorityGenerationHash &&
    admission.accountId === facts.accountId &&
    admission.intentId === facts.intentId &&
    admission.clientOrderId === facts.clientOrderId &&
    admission.brokerOrderId === facts.brokerOrderId &&
    (facts.side === OrderSide.Buy || (facts.side === OrderSide.Sell && facts.protectionTag === 'EquityShortBracket')) &&
    facts.maximum === Authority.Execution &&
    ((facts.effective === Authority.Execution && facts.killState === KillState.Clear) ||
      (facts.effective === Authority.Observe &&
        facts.killState === KillState.Active &&
        isExecutionMandateRecoveryRestriction(facts.reason)))
  )
}

type AuthorityEvent =
  | { readonly type: 'SUBMIT'; readonly authority: MutationAuthoritySnapshot; readonly closeOnly: boolean }
  | { readonly type: 'CANCEL'; readonly authority: MutationAuthoritySnapshot }

export const mutationPermissionMachine = setup({
  types: { events: {} as AuthorityEvent },
  guards: {
    observeCeiling: ({ event }) => event.authority.maximum !== Authority.Execution,
    trading: ({ event: { authority } }) =>
      authority.effective === Authority.Execution && authority.killState === KillState.Clear,
    systemClose: ({ event }) =>
      event.type === 'SUBMIT' &&
      event.closeOnly &&
      event.authority.effective === Authority.Observe &&
      event.authority.killState === KillState.Active &&
      isExecutionMandateRecoveryRestriction(event.authority.reason),
    cancellation: ({ event: { authority } }) =>
      authority.effective === Authority.Execution || authority.killState === KillState.Active,
  },
}).createMachine({
  id: 'mutationPermission',
  initial: 'Checking',
  states: {
    Checking: {
      on: {
        SUBMIT: [
          { guard: 'observeCeiling', target: 'ReadOnly' },
          { guard: 'trading', target: 'Trading' },
          { guard: 'systemClose', target: 'RecoveryClose' },
          { target: 'Halted' },
        ],
        CANCEL: [
          { guard: 'observeCeiling', target: 'ReadOnly' },
          { guard: 'cancellation', target: 'Cancellation' },
          { target: 'ReadOnlyCancellation' },
        ],
      },
    },
    ReadOnly: { type: 'final' },
    Trading: { type: 'final' },
    RecoveryClose: { type: 'final' },
    Halted: { type: 'final' },
    Cancellation: { type: 'final' },
    ReadOnlyCancellation: { type: 'final' },
  },
})

export const decideMutationAuthority = (
  operation: MutationOperation,
  authority: MutationAuthoritySnapshot | undefined,
  closeOnly = false,
): Result.Result<MutationAuthorityBinding, MutationStoreError> => {
  const storeOperation = startStoreOperationFor(operation)
  if (authority === undefined) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'authority',
        message: 'execution authority is not initialized',
      }),
    )
  }
  const event: AuthorityEvent =
    operation === MutationOperation.Submit ? { type: 'SUBMIT', authority, closeOnly } : { type: 'CANCEL', authority }
  const { value } = getNextSnapshot(mutationPermissionMachine, initialTransition(mutationPermissionMachine)[0], event)
  if (value === 'ReadOnly') {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'authority',
        message: 'GitOps maximum authority does not permit execution',
      }),
    )
  }
  if (event.type === 'SUBMIT' && value !== 'Trading' && value !== 'RecoveryClose') {
    return Result.fail(
      storeError({
        operation: 'begin-submit',
        failure: 'authority',
        message: 'effective authority does not permit execution with a clear kill state',
      }),
    )
  }
  if (event.type === 'CANCEL' && value !== 'Cancellation') {
    return Result.fail(
      storeError({
        operation: 'begin-cancel',
        failure: 'authority',
        message: 'cancellation requires execution authority or an active kill',
      }),
    )
  }
  if (authority.generationMaximum !== Authority.Execution || authority.generationAccountId === null) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'authority',
        message: 'active execution authority lacks its immutable account binding',
      }),
    )
  }
  return Result.succeed({
    accountId: authority.generationAccountId,
    generationHash: authority.generationHash,
  })
}

export interface FinalSubmitAuthorizationInput {
  readonly authority: MutationAuthorityBinding
  readonly intent: MutationIntentSnapshot | undefined
}

export const decideFinalSubmitAuthorization = (
  input: FinalSubmitAuthorizationInput,
): Result.Result<void, MutationStoreError> => {
  const { authority, intent } = input
  if (intent === undefined) {
    return Result.fail(
      storeError({ operation: 'begin-submit', failure: 'invariant', message: 'final submit intent does not exist' }),
    )
  }
  if (
    intent.state !== IntentState.IoStarted ||
    intent.generationMaximum !== Authority.Execution ||
    intent.generationAccountId === null ||
    intent.generationAccountId !== intent.accountId ||
    intent.generationRiskPolicyHash !== intent.policyHash ||
    intent.generationStrategyName !== intent.strategyName ||
    intent.accountId !== authority.accountId ||
    intent.authorityGenerationHash !== authority.generationHash
  ) {
    return Result.fail(
      storeError({
        operation: 'begin-submit',
        failure: 'authority',
        message: 'final submit no longer matches active execution authority and immutable intent bindings',
      }),
    )
  }
  return Result.succeed(undefined)
}

export const decideMutationContainment = (unresolved: boolean | undefined): Result.Result<void, MutationStoreError> =>
  unresolved === false
    ? Result.succeed(undefined)
    : Result.fail(
        storeError({
          operation: 'begin-submit',
          failure: 'invariant',
          message: 'another broker mutation has an unresolved outcome',
        }),
      )

export const decideMutationStart = (
  operation: MutationOperation,
  input: MutationStartInput,
  authority: MutationAuthorityBinding,
  intent: MutationIntentSnapshot | undefined,
  submitted: MutationEvent | undefined,
): Result.Result<MutationStartDecision, MutationStoreError> => {
  const storeOperation = startStoreOperationFor(operation)
  if (intent === undefined) {
    return Result.fail(
      storeError({ operation: storeOperation, failure: 'invariant', message: 'intent does not exist' }),
    )
  }
  if (
    intent.generationMaximum !== Authority.Execution ||
    intent.generationAccountId === null ||
    intent.generationAccountId !== intent.accountId ||
    intent.generationRiskPolicyHash !== intent.policyHash ||
    intent.generationStrategyName !== intent.strategyName
  ) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'authority',
        message: 'intent does not match its immutable execution authority-generation bindings',
      }),
    )
  }
  if (intent.accountId !== authority.accountId) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'authority',
        message: 'intent account does not match the active execution authority generation',
      }),
    )
  }
  if (operation === MutationOperation.Submit && intent.authorityGenerationHash !== authority.generationHash) {
    return Result.fail(
      storeError({
        operation: 'begin-submit',
        failure: 'authority',
        message: 'intent authority generation is not the active execution generation',
      }),
    )
  }

  const expectedMutationId = canonicalMutationId(storeOperation, input.intentId, operation)
  if (Result.isFailure(expectedMutationId)) return Result.fail(expectedMutationId.failure)
  const expectedSubmittedMutationId =
    operation === MutationOperation.Cancel
      ? canonicalMutationId(storeOperation, input.intentId, MutationOperation.Submit)
      : undefined
  if (expectedSubmittedMutationId !== undefined && Result.isFailure(expectedSubmittedMutationId)) {
    return Result.fail(expectedSubmittedMutationId.failure)
  }
  const requiredState =
    operation === MutationOperation.Submit
      ? IntentState.Approved
      : input.brokerOrderId === undefined || expectedSubmittedMutationId === undefined
        ? undefined
        : intentStateForIdentifiedSubmit(
            submitted,
            input.intentId,
            expectedSubmittedMutationId.success,
            input.brokerOrderId,
            intent.state,
          )
  if (requiredState === undefined) {
    return Result.fail(
      storeError({
        operation: 'begin-cancel',
        failure: 'invariant',
        message: 'cancel requires the exact durable submitted order identity',
      }),
    )
  }
  const next = nextIntentState(intent.state, {
    type: operation === MutationOperation.Submit ? 'START_SUBMIT' : 'START_CANCEL',
  })
  if (intent.state !== requiredState || next === undefined) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'invariant',
        message: `${operation.toLowerCase()} requires an ${requiredState} intent`,
      }),
    )
  }
  if (input.occurredAt <= intent.updatedAt) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'invariant',
        message: 'mutation time must follow the intent state',
      }),
    )
  }

  const started = getNextSnapshot(mutationLedgerMachine, initialTransition(mutationLedgerMachine)[0], {
    type: operation === MutationOperation.Submit ? MutationEventType.SubmitStarted : MutationEventType.CancelStarted,
  }).value
  if (started !== MutationEventType.SubmitStarted && started !== MutationEventType.CancelStarted)
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'invariant',
        message: 'mutation could not enter its reserved state',
      }),
    )
  return Result.flatMap(
    makeEventResult(storeOperation, {
      mutationId: expectedMutationId.success,
      intentId: input.intentId,
      sequence: 1,
      operation,
      eventType: started,
      requestHash: input.requestHash,
      consistencyDelayMs: input.consistencyDelayMs,
      ...(input.brokerOrderId === undefined ? {} : { brokerOrderId: input.brokerOrderId }),
      occurredAt: input.occurredAt,
    }),
    (event): Result.Result<MutationStartDecision, MutationStoreError> => {
      const intentTransition =
        next === intent.state ? undefined : { from: intent.state, to: next, terminalOutcome: null }
      if (input.executionBuild === undefined)
        return Result.succeed({
          event,
          ...(intentTransition === undefined ? {} : { intentTransition }),
        })
      return Result.map(
        makeMutationExecutionBuildAttributionResult(storeOperation, event.eventId, input.executionBuild),
        (executionBuildAttribution): MutationStartDecision => ({
          event,
          executionBuildAttribution,
          ...(intentTransition === undefined ? {} : { intentTransition }),
        }),
      )
    },
  )
}

export const mutationOutcomeOperation = (definition: MutationOutcomeDefinition): MutationOperation =>
  'operation' in definition
    ? definition.operation
    : definition._tag === 'CancelAccepted' || definition._tag === 'CancelUnknown'
      ? MutationOperation.Cancel
      : MutationOperation.Submit

const mutationOutcomeFacts = (definition: MutationOutcomeDefinition): MutationOutcomeFacts => {
  const operation = mutationOutcomeOperation(definition)
  const base = { operation, eventType: MutationEventType[definition._tag] }
  const skip = { _tag: 'SkipCancelFirstRead' } as const
  switch (definition._tag) {
    case 'SubmitAccepted':
      return {
        ...base,
        intentEvent: { type: 'SUBMIT_ACCEPTED', terminalOutcome: definition.terminalOutcome },
        cancelFirst: skip,
      }
    case 'SubmitRejected':
    case 'SubmitDenied':
      return { ...base, intentEvent: { type: 'SUBMIT_REJECTED' }, cancelFirst: skip }
    case 'SubmitUnknown':
      return { ...base, intentEvent: { type: 'SUBMIT_UNKNOWN' }, cancelFirst: skip }
    case 'CancelAccepted':
    case 'CancelUnknown':
      return { ...base, cancelFirst: skip }
    case 'RecoveryFound':
    case 'RecoveryNotFound':
    case 'RecoveryUnknown':
      return {
        ...base,
        ...(definition._tag !== 'RecoveryFound'
          ? {}
          : operation === MutationOperation.Cancel && definition.terminalOutcome === undefined
            ? { checkNonterminalReplay: true as const }
            : { intentEvent: { type: 'RECOVERY_CONFIRMED' as const, terminalOutcome: definition.terminalOutcome } }),
        cancelFirst: operation === MutationOperation.Submit ? { _tag: 'RequireNoDurableCancellation' } : skip,
      }
  }
}

const terminalOutcomeFor = (event: IntentEvent): TerminalOutcome | null =>
  event.type === 'SUBMIT_REJECTED'
    ? TerminalOutcome.Rejected
    : 'terminalOutcome' in event
      ? (event.terminalOutcome ?? null)
      : null

const nonterminal = (current: MutationReplayIntentSnapshot | undefined): boolean =>
  current !== undefined && current.state !== IntentState.Terminal && current.terminalOutcome === null

const planIntentWrites = (
  operation: OutcomeStoreOperation,
  facts: MutationOutcomeFacts,
  current: MutationReplayIntentSnapshot | undefined,
): Result.Result<readonly MutationIntentWrite[], MutationStoreError> => {
  const event = facts.intentEvent
  if (event === undefined) {
    if (facts.checkNonterminalReplay !== true || nonterminal(current)) return Result.succeed([])
  } else if (current !== undefined && current.terminalOutcome === null && current.state !== IntentState.Recovered) {
    const writes: MutationIntentWrite[] = []
    let from: IntentState = current.state
    if (event.type === 'RECOVERY_CONFIRMED') {
      const recovered = nextIntentState(from, { type: 'IDENTIFIED' })
      if (recovered !== undefined) {
        writes.push({ from, to: recovered, terminalOutcome: null })
        from = recovered
      }
    }
    const to = nextIntentState(from, event)
    if (to !== undefined) {
      if (to !== from) writes.push({ from, to, terminalOutcome: terminalOutcomeFor(event) })
      return Result.succeed(writes)
    }
  }
  return Result.fail(
    storeError({
      operation,
      failure: 'conflict',
      message: 'mutation outcome does not match the current durable intent state',
    }),
  )
}

export const outcomeStoreOperation = (definition: MutationOutcomeDefinition): OutcomeStoreOperation => {
  switch (definition._tag) {
    case 'SubmitAccepted':
    case 'SubmitRejected':
    case 'SubmitDenied':
    case 'SubmitUnknown':
      return 'record-submit'
    case 'CancelAccepted':
    case 'CancelUnknown':
      return 'record-cancel'
    case 'RecoveryFound':
    case 'RecoveryNotFound':
    case 'RecoveryUnknown':
      return 'record-recovery'
  }
}

export const allowsOutcomeEvent = (previous: MutationEventType, next: MutationEventType): boolean =>
  mutationLedgerMachine.resolveState({ value: previous }).can({ type: next })

export const sameMutationOutcome = (previous: MutationEvent, event: MutationEvent): boolean =>
  previous.eventType === event.eventType &&
  previous.requestId === event.requestId &&
  previous.responseStatus === event.responseStatus &&
  previous.responseContentHash === event.responseContentHash &&
  previous.routing?.startedAt === event.routing?.startedAt &&
  previous.routing?.requestDispatchedAt === event.routing?.requestDispatchedAt &&
  previous.routing?.completedAt === event.routing?.completedAt &&
  previous.denialReason === event.denialReason &&
  previous.brokerOrderId === event.brokerOrderId

const matchesReplayIntent = (
  facts: MutationOutcomeFacts,
  current: MutationReplayIntentSnapshot | undefined,
): boolean => {
  if (facts.intentEvent === undefined) return facts.checkNonterminalReplay !== true || nonterminal(current)
  const expected = nextIntentState(
    facts.intentEvent.type === 'RECOVERY_CONFIRMED' ? IntentState.Recovered : IntentState.IoStarted,
    facts.intentEvent,
  )
  return (
    current !== undefined &&
    current.state === expected &&
    current.terminalOutcome === terminalOutcomeFor(facts.intentEvent)
  )
}

const decideMutationEventContract = (
  storeOperation: OutcomeStoreOperation,
  event: MutationEvent,
): Result.Result<void, MutationStoreError> => {
  const valid = (() => {
    switch (event.eventType) {
      case MutationEventType.SubmitAccepted:
        return (
          event.operation === MutationOperation.Submit &&
          event.brokerOrderId !== undefined &&
          event.responseStatus === 200
        )
      case MutationEventType.SubmitRejected:
        return (
          event.operation === MutationOperation.Submit &&
          event.brokerOrderId === undefined &&
          (event.responseStatus === 400 ||
            event.responseStatus === 401 ||
            event.responseStatus === 403 ||
            event.responseStatus === 404 ||
            event.responseStatus === 422)
        )
      case MutationEventType.SubmitDenied:
        return (
          event.operation === MutationOperation.Submit &&
          event.brokerOrderId === undefined &&
          event.requestId === undefined &&
          event.responseStatus === undefined &&
          event.responseContentHash === undefined
        )
      case MutationEventType.SubmitUnknown:
        return event.operation === MutationOperation.Submit
      case MutationEventType.RecoveryFound:
        return event.brokerOrderId !== undefined && event.responseStatus === 200
      case MutationEventType.RecoveryNotFound:
        return (
          event.responseStatus === 404 &&
          (event.operation === MutationOperation.Submit || event.brokerOrderId !== undefined)
        )
      case MutationEventType.RecoveryUnknown:
        return true
      case MutationEventType.CancelAccepted:
        return (
          event.operation === MutationOperation.Cancel &&
          event.brokerOrderId !== undefined &&
          event.responseStatus === 204
        )
      case MutationEventType.CancelUnknown:
        return event.operation === MutationOperation.Cancel && event.brokerOrderId !== undefined
      case MutationEventType.SubmitStarted:
      case MutationEventType.CancelStarted:
        return false
    }
  })()
  return valid && (event.denialReason === undefined || event.eventType === MutationEventType.SubmitDenied)
    ? Result.succeed(undefined)
    : Result.fail(
        storeError({
          operation: storeOperation,
          failure: 'invariant',
          message: 'mutation event does not match its operation and evidence contract',
        }),
      )
}

export const decideMutationOutcome = (
  input: MutationOutcomeInput,
  definition: MutationOutcomeDefinition,
  previous: MutationEvent | undefined,
  currentIntent: MutationReplayIntentSnapshot | undefined,
): Result.Result<MutationOutcomeDecision, MutationStoreError> => {
  const storeOperation = outcomeStoreOperation(definition)
  const facts = mutationOutcomeFacts(definition)
  if (previous === undefined) {
    return Result.fail(
      storeError({ operation: storeOperation, failure: 'invariant', message: 'mutation STARTED event does not exist' }),
    )
  }
  const expectedMutationId = canonicalMutationId(storeOperation, input.intentId, facts.operation)
  if (Result.isFailure(expectedMutationId)) return Result.fail(expectedMutationId.failure)
  if (
    previous.intentId !== input.intentId ||
    previous.operation !== facts.operation ||
    previous.mutationId !== expectedMutationId.success
  ) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'conflict',
        message: 'mutation identity and sequence must remain exact',
      }),
    )
  }
  if (previous.requestHash !== input.requestHash) {
    return Result.fail(
      storeError({ operation: storeOperation, failure: 'conflict', message: 'mutation request hash changed' }),
    )
  }
  if (
    previous.brokerOrderId !== undefined &&
    input.brokerOrderId !== undefined &&
    previous.brokerOrderId !== input.brokerOrderId
  ) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'conflict',
        message: 'mutation broker order identity cannot change',
      }),
    )
  }

  const brokerOrderId = previous.brokerOrderId ?? input.brokerOrderId
  if (
    input.routing !== undefined &&
    (input.routing.completedAt > input.occurredAt ||
      ((previous.eventType === MutationEventType.SubmitStarted ||
        previous.eventType === MutationEventType.CancelStarted) &&
        input.routing.startedAt < previous.occurredAt))
  )
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'invariant',
        message: 'routing must follow mutation admission and precede its recorded outcome',
      }),
    )
  const eventResult = makeEventResult(storeOperation, {
    mutationId: previous.mutationId,
    intentId: input.intentId,
    sequence: previous.sequence + 1,
    operation: facts.operation,
    eventType: facts.eventType,
    requestHash: input.requestHash,
    consistencyDelayMs: previous.consistencyDelayMs,
    ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
    ...(input.evidence?.requestId === undefined ? {} : { requestId: input.evidence.requestId }),
    ...(input.evidence?.status === undefined ? {} : { responseStatus: input.evidence.status }),
    ...(input.evidence?.contentHash === undefined ? {} : { responseContentHash: input.evidence.contentHash }),
    ...(input.routing === undefined ? {} : { routing: input.routing }),
    ...(input.denialReason === undefined ? {} : { denialReason: input.denialReason }),
    occurredAt: input.occurredAt,
  })
  if (Result.isFailure(eventResult)) return Result.fail(eventResult.failure)
  const event = eventResult.success
  if (sameMutationOutcome(previous, event)) {
    if (!matchesReplayIntent(facts, currentIntent)) {
      return Result.fail(
        storeError({
          operation: storeOperation,
          failure: 'conflict',
          message: 'mutation outcome replay conflicts with durable intent state',
        }),
      )
    }
    return Result.succeed({ _tag: 'ReplayMutation', event: previous })
  }
  if (input.occurredAt < previous.occurredAt) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'conflict',
        message: 'mutation identity and sequence must remain exact',
      }),
    )
  }
  if (!allowsOutcomeEvent(previous.eventType, facts.eventType)) {
    return Result.fail(
      storeError({
        operation: storeOperation,
        failure: 'conflict',
        message: `invalid mutation transition from ${previous.eventType} to ${facts.eventType}`,
      }),
    )
  }
  const eventContract = decideMutationEventContract(storeOperation, event)
  if (Result.isFailure(eventContract)) return Result.fail(eventContract.failure)
  return Result.flatMap(
    planIntentWrites(storeOperation, facts, currentIntent),
    (intentWrites): Result.Result<MutationOutcomeDecision, MutationStoreError> => {
      if (input.executionBuild === undefined)
        return Result.succeed({
          _tag: 'AppendMutation',
          event,
          intentWrites,
          cancelFirst: facts.cancelFirst,
        })
      return Result.map(
        makeMutationExecutionBuildAttributionResult(storeOperation, event.eventId, input.executionBuild),
        (executionBuildAttribution): MutationOutcomeDecision => ({
          _tag: 'AppendMutation',
          event,
          executionBuildAttribution,
          intentWrites,
          cancelFirst: facts.cancelFirst,
        }),
      )
    },
  )
}

export const decideCancelFirst = (
  decision: MutationCancelFirstDecision,
  cancellation: MutationEvent | undefined,
): Result.Result<void, MutationStoreError> =>
  decision._tag === 'RequireNoDurableCancellation' && cancellation !== undefined
    ? Result.fail(
        storeError({
          operation: 'record-recovery',
          failure: 'conflict',
          message: 'submit recovery cannot overtake a durable cancellation',
        }),
      )
    : Result.succeed(undefined)

export const decideMutationAppend = (
  storeOperation: MutationStoreError['operation'],
  event: MutationEvent,
  appendedEventIds: readonly string[],
  requireCurrentRisk: boolean,
): Result.Result<MutationEvent, MutationStoreError> =>
  appendedEventIds.length === 1
    ? Result.succeed(event)
    : Result.fail(
        storeError({
          operation: storeOperation,
          failure: requireCurrentRisk ? 'invariant' : 'conflict',
          message: requireCurrentRisk
            ? 'mutation start requires a current approved risk decision'
            : 'mutation event append lost its race',
        }),
      )

export const decideSubmitStartWrite = (
  transitionedIntentIds: readonly string[],
): Result.Result<void, MutationStoreError> =>
  transitionedIntentIds.length === 1
    ? Result.succeed(undefined)
    : Result.fail(
        storeError({
          operation: 'begin-submit',
          failure: 'conflict',
          message: 'approved intent transition lost its race',
        }),
      )

export const decideMutationOutcomeWrite = (
  storeOperation: OutcomeStoreOperation,
  transitionedIntentIds: readonly string[],
): Result.Result<void, MutationStoreError> =>
  transitionedIntentIds.length === 1
    ? Result.succeed(undefined)
    : Result.fail(
        storeError({
          operation: storeOperation,
          failure: 'conflict',
          message: 'intent mutation outcome lost its race',
        }),
      )

export const decodeStartInput = (
  operation: MutationOperation,
  input: unknown,
): Result.Result<MutationStartInput, MutationStoreError> =>
  Result.mapError(decodeStartInputResult(input), (cause) =>
    storeError({
      operation: startStoreOperationFor(operation),
      failure: 'decode',
      message: 'invalid mutation start',
      cause,
    }),
  )

export const decodeOutcomeInput = (
  storeOperation: OutcomeStoreOperation,
  input: {
    readonly intentId: string
    readonly requestHash: string
    readonly occurredAt: string
    readonly brokerOrderId?: string
    readonly evidence?: PartialMutationEvidence
    readonly denialReason?: SubmissionDenialReason
    readonly executionBuild?: ExecutionBuild
  },
): Result.Result<MutationOutcomeInput, MutationStoreError> => {
  const evidence = decideMutationEvidence(input.evidence)
  return Result.mapError(
    decodeOutcomeInputResult({
      intentId: input.intentId,
      requestHash: input.requestHash,
      occurredAt: input.occurredAt,
      ...(input.brokerOrderId === undefined ? {} : { brokerOrderId: input.brokerOrderId }),
      ...(evidence._tag === 'RetainCompleteEvidence' ? { evidence: evidence.evidence } : {}),
      ...(input.evidence?.routing === undefined ? {} : { routing: input.evidence.routing }),
      ...(input.denialReason === undefined ? {} : { denialReason: input.denialReason }),
      ...(input.executionBuild === undefined ? {} : { executionBuild: input.executionBuild }),
    }),
    (cause) => storeError({ operation: storeOperation, failure: 'decode', message: 'invalid mutation outcome', cause }),
  )
}
