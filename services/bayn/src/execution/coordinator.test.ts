import { describe, expect, test } from 'bun:test'
import { SubmissionDenialReason } from './submission-denial'

import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'

import { provideTestLayer } from '../effect-test-support'
import {
  BrokerMutation,
  BrokerMutationError,
  MutationFailure,
  MutationOperation,
  invalidRequest,
  unknownOutcome,
  type BrokerMutationShape,
  type MutationEvidence,
  type PartialMutationEvidence,
} from '../broker/alpaca-mutations/model'
import { orderRequestBody, prepareCancel } from '../broker/alpaca-mutations/decisions'
import {
  AssetClass,
  AccountStatus,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  TradeActivityType,
  type BrokerReadShape,
  type Account,
  type Order,
} from '../broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
} from '../broker/alpaca/model'
import { BrokerObservations, observationUnavailable } from '../broker/alpaca/observed-snapshot'
import { makeBrokerObservationCapture, makeProjectedBrokerRead } from '../broker/alpaca/snapshot-cache'
import { readStableBrokerSnapshot } from '../reconciliation/broker-history'
import { canonicalHashV1Result } from '../hash'
import {
  Authority,
  IntentState,
  KillState,
  MutationOutcome,
  OrderSide,
  OrderType,
  RiskOutcome,
  TerminalOutcome,
  TimeInForce,
  type Intent,
  type RiskDecision,
} from './contracts'
import { cancel, dryRunSubmit, ExecutionError, ExecutionFailure, recover, submit } from './coordinator'
import { IntentStore, type IntentStoreService, type StoredIntent } from './intents/domain'

const encodedRequest = (value: Intent) => Result.getOrThrow(orderRequestBody(value))
import {
  decideFinalSubmitAuthorization,
  decideMutationAuthority,
  decideMutationOutcome,
  decideMutationStart,
  decideMutationStartReplay,
  mutationIdResult,
} from './mutations/decisions'
import {
  MutationEventType,
  MutationStore,
  MutationStoreError,
  type MutationAuthoritySnapshot,
  type MutationEvent,
  type MutationIntentSnapshot,
  type MutationOutcomeDefinition,
  type MutationOutcomeInput,
  type MutationReplayIntentSnapshot,
  type MutationStartInput,
  type MutationStoreShape,
} from './mutations/model'
import { WriterFence, WriterFenceError } from './writer-fence'
import { strategyProtocolCutoverRestrictionReason } from './mandate'

const intentId = 'a'.repeat(64)
const orderId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const initialTime = '1969-12-31T23:59:59.000Z'

const intent: Intent = {
  schemaVersion: 'bayn.execution-intent.v5',
  intentId,
  authorityGenerationHash: 'f'.repeat(64),
  riskDecisionId: 'b'.repeat(64),
  strategyName: 'risk-balanced-trend',
  cycleId: 'c'.repeat(64),
  decisionHash: 'd'.repeat(64),
  policyHash: 'e'.repeat(64),
  accountId,
  clientOrderId: `b1_${'A'.repeat(43)}`,
  symbol: 'AMD',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '1250000000',
  notionalLimitMicros: '200000000',
  limitPriceMicros: '160000000',
  state: IntentState.Approved,
  createdAt: initialTime,
}

const riskDecision: RiskDecision = {
  schemaVersion: 'bayn.paper-risk-decision.v1',
  decisionId: 'b'.repeat(64),
  inputHash: 'f'.repeat(64),
  intentId,
  policyHash: intent.policyHash,
  outcome: RiskOutcome.Approved,
  reasonCodes: [],
  decidedAt: initialTime,
  expiresAt: '1970-01-01T00:10:00.000Z',
}

const brokerOrder = (
  status = OrderStatus.Accepted,
  observedAt = '1970-01-01T00:00:01.000Z',
  representation: 'notional' | 'quantity' = 'quantity',
): Order => ({
  accountId,
  brokerOrderId: orderId,
  clientOrderId: intent.clientOrderId,
  createdAt: observedAt,
  updatedAt: observedAt,
  submittedAt: observedAt,
  assetId: 'b0b6dd9d-8b9b-48a9-ba46-b9d54906e415',
  symbol: intent.symbol,
  assetClass: AssetClass.UsEquity,
  ...(representation === 'notional'
    ? { notionalMicros: intent.notionalLimitMicros }
    : { quantityAtoms: intent.quantityAtoms }),
  filledQuantityAtoms: status === OrderStatus.Filled ? intent.quantityAtoms : '0',
  orderClass: OrderClass.Simple,
  orderType: BrokerOrderType.Limit,
  limitPriceMicros: intent.limitPriceMicros,
  side: BrokerSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status,
  extendedHours: true,
  observedAt,
})

const evidence = (status: number, observedAt: string): MutationEvidence => ({
  requestId: `request-${status}`,
  status,
  contentHash: Result.getOrThrow(canonicalHashV1Result({ status, observedAt })),
  observedAt,
})

const resultSuccess = <A, E>(result: Result.Result<A, E>): A => {
  expect(Result.isSuccess(result)).toBe(true)
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

const resultFailure = <A>(result: Result.Result<A, MutationStoreError>): MutationStoreError => {
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isSuccess(result)) throw new Error('expected a mutation decision failure')
  return result.failure
}

const decisionRequestHash = '1'.repeat(64)
const decisionStartedAt = '1970-01-01T00:00:01.000Z'
const decisionOutcomeAt = '1970-01-01T00:00:02.000Z'

const decisionStartInput = (operation: MutationOperation, brokerOrderId?: string): MutationStartInput => ({
  intentId,
  requestHash: decisionRequestHash,
  consistencyDelayMs: 1_000,
  occurredAt: decisionStartedAt,
  ...(operation === MutationOperation.Cancel && brokerOrderId !== undefined ? { brokerOrderId } : {}),
})

const decisionAuthority: MutationAuthoritySnapshot = {
  maximum: Authority.Execution,
  effective: Authority.Execution,
  killState: KillState.Clear,
  generationHash: intent.authorityGenerationHash,
  generationMaximum: Authority.Execution,
  generationAccountId: accountId,
}

const decisionIntent = (state: IntentState = IntentState.Approved): MutationIntentSnapshot => ({
  accountId,
  authorityGenerationHash: intent.authorityGenerationHash,
  policyHash: intent.policyHash,
  state,
  side: intent.side,
  strategyName: intent.strategyName,
  updatedAt: initialTime,
  generationAccountId: accountId,
  generationMaximum: Authority.Execution,
  generationRiskPolicyHash: intent.policyHash,
  generationStrategyName: intent.strategyName,
})

const decisionEvent = (
  operation: MutationOperation,
  eventType: MutationEventType,
  overrides: Partial<MutationEvent> = {},
): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: Result.getOrThrow(canonicalHashV1Result({ operation, eventType, overrides })),
  mutationId: resultSuccess(mutationIdResult(intentId, operation)),
  intentId,
  sequence: 1,
  operation,
  eventType,
  requestHash: decisionRequestHash,
  consistencyDelayMs: 1_000,
  occurredAt: decisionStartedAt,
  ...overrides,
})

const decisionOutcomeInput = (overrides: Partial<MutationOutcomeInput> = {}): MutationOutcomeInput => ({
  intentId,
  requestHash: decisionRequestHash,
  occurredAt: decisionOutcomeAt,
  ...overrides,
})

const decisionReplayIntent = (
  state: IntentState,
  terminalOutcome: TerminalOutcome | null = null,
): MutationReplayIntentSnapshot => ({ state, terminalOutcome })

describe('MutationStore decision algebra', () => {
  test('returns a closed canonicalization failure for a malformed mutation identity', () => {
    const identity = mutationIdResult('\ud800', MutationOperation.Submit)

    expect(Result.isFailure(identity)).toBe(true)
    if (Result.isSuccess(identity)) throw new Error('expected malformed mutation identity to fail')
    expect(identity.failure).toMatchObject({
      _tag: 'MutationCanonicalizationFailure',
      fact: {
        _tag: 'MutationIdentity',
        intentId: '\ud800',
        operation: MutationOperation.Submit,
      },
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.intentId',
        reason: 'invalid-unicode-surrogate',
        actualType: 'string',
      },
    })
  })

  test('makes every authority outcome explicit', () => {
    const submitBinding = resultSuccess(decideMutationAuthority(MutationOperation.Submit, decisionAuthority))
    expect(submitBinding).toEqual({
      accountId,
      generationHash: intent.authorityGenerationHash,
    })

    expect(
      resultSuccess(
        decideMutationAuthority(MutationOperation.Cancel, {
          ...decisionAuthority,
          effective: Authority.Observe,
          killState: KillState.Active,
        }),
      ),
    ).toEqual(submitBinding)

    const closeBinding = resultSuccess(
      decideMutationAuthority(
        MutationOperation.Submit,
        {
          ...decisionAuthority,
          effective: Authority.Observe,
          killState: KillState.Active,
          reason: strategyProtocolCutoverRestrictionReason,
        },
        true,
      ),
    )
    expect(closeBinding).toEqual(submitBinding)
    expect(
      resultFailure(
        decideMutationAuthority(
          MutationOperation.Submit,
          { ...decisionAuthority, effective: Authority.Observe, killState: KillState.Active, reason: 'operator hold' },
          true,
        ),
      ),
    ).toMatchObject({ failure: 'authority' })
    expect(
      resultFailure(
        decideMutationAuthority(MutationOperation.Submit, {
          ...decisionAuthority,
          effective: Authority.Observe,
          killState: KillState.Active,
        }),
      ),
    ).toMatchObject({ failure: 'authority' })

    const failures: readonly [MutationOperation, MutationAuthoritySnapshot | undefined, string][] = [
      [MutationOperation.Submit, undefined, 'execution authority is not initialized'],
      [
        MutationOperation.Submit,
        { ...decisionAuthority, maximum: Authority.Observe },
        'GitOps maximum authority does not permit execution',
      ],
      [
        MutationOperation.Submit,
        { ...decisionAuthority, effective: Authority.Observe },
        'effective authority does not permit execution with a clear kill state',
      ],
      [
        MutationOperation.Submit,
        { ...decisionAuthority, killState: KillState.Active },
        'effective authority does not permit execution with a clear kill state',
      ],
      [
        MutationOperation.Cancel,
        { ...decisionAuthority, effective: Authority.Observe },
        'cancellation requires execution authority or an active kill',
      ],
      [
        MutationOperation.Submit,
        { ...decisionAuthority, generationMaximum: Authority.Observe },
        'active execution authority lacks its immutable account binding',
      ],
      [
        MutationOperation.Submit,
        { ...decisionAuthority, generationAccountId: null },
        'active execution authority lacks its immutable account binding',
      ],
    ]
    for (const [operation, authority, message] of failures) {
      expect(resultFailure(decideMutationAuthority(operation, authority))).toMatchObject({
        _tag: 'MutationStoreError',
        failure: 'authority',
        message,
      })
    }
  })

  test('rechecks active authority and immutable IO-started intent bindings before final submit', () => {
    const binding = resultSuccess(decideMutationAuthority(MutationOperation.Submit, decisionAuthority))

    expect(
      resultSuccess(
        decideFinalSubmitAuthorization({ authority: binding, intent: decisionIntent(IntentState.IoStarted) }),
      ),
    ).toBeUndefined()
    for (const snapshot of [
      undefined,
      decisionIntent(IntentState.Approved),
      { ...decisionIntent(IntentState.IoStarted), authorityGenerationHash: '9'.repeat(64) },
      { ...decisionIntent(IntentState.IoStarted), generationAccountId: 'another-account' },
    ]) {
      expect(resultFailure(decideFinalSubmitAuthorization({ authority: binding, intent: snapshot }))).toMatchObject({
        operation: 'begin-submit',
      })
    }

    const closeBinding = resultSuccess(
      decideMutationAuthority(
        MutationOperation.Submit,
        {
          ...decisionAuthority,
          effective: Authority.Observe,
          killState: KillState.Active,
          reason: strategyProtocolCutoverRestrictionReason,
        },
        true,
      ),
    )
    const closeInput = { ...decisionStartInput(MutationOperation.Submit), closeOnly: true as const }
    for (const side of [OrderSide.Buy, OrderSide.Sell]) {
      const closeStarted = resultSuccess(
        decideMutationStart(
          MutationOperation.Submit,
          closeInput,
          closeBinding,
          { ...decisionIntent(), side },
          undefined,
        ),
      )
      expect(closeStarted.intentTransition).toEqual({
        from: IntentState.Approved,
        to: IntentState.IoStarted,
        terminalOutcome: null,
      })
      expect(
        resultSuccess(
          decideFinalSubmitAuthorization({
            authority: closeBinding,
            intent: { ...decisionIntent(IntentState.IoStarted), side },
          }),
        ),
      ).toBeUndefined()
    }
  })

  test('decides start replay, immutable binding, stale time, and retained cancel identity', () => {
    const submitInput = decisionStartInput(MutationOperation.Submit)
    const submitStarted = decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted)
    expect(resultSuccess(decideMutationStartReplay(MutationOperation.Submit, submitInput, undefined))).toEqual({
      _tag: 'BeginMutation',
    })
    const replay = resultSuccess(decideMutationStartReplay(MutationOperation.Submit, submitInput, submitStarted))
    expect(replay).toEqual({
      _tag: 'ReplayMutation',
      receipt: { event: submitStarted, started: false },
    })
    if (replay._tag === 'ReplayMutation') expect(replay.receipt.event).toBe(submitStarted)

    for (const changed of [
      { ...submitStarted, requestHash: '2'.repeat(64) },
      { ...submitStarted, consistencyDelayMs: 2_000 },
      { ...submitStarted, mutationId: '3'.repeat(64) },
    ]) {
      expect(resultFailure(decideMutationStartReplay(MutationOperation.Submit, submitInput, changed))).toMatchObject({
        operation: 'begin-submit',
        failure: 'conflict',
        message: 'mutation identity was reused with different request content',
      })
    }
    const cancelInput = decisionStartInput(MutationOperation.Cancel, orderId)
    expect(
      resultFailure(
        decideMutationStartReplay(
          MutationOperation.Cancel,
          cancelInput,
          decisionEvent(MutationOperation.Cancel, MutationEventType.CancelStarted, {
            brokerOrderId: 'another-order',
          }),
        ),
      ),
    ).toMatchObject({ operation: 'begin-cancel', failure: 'conflict' })
    const malformedReplay = resultFailure(
      decideMutationStartReplay(MutationOperation.Submit, { ...submitInput, intentId: '\ud800' }, submitStarted),
    )
    expect(malformedReplay).toMatchObject({
      operation: 'begin-submit',
      failure: 'invariant',
      message: 'mutation identity canonicalization failed',
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.intentId',
        reason: 'invalid-unicode-surrogate',
        actualType: 'string',
      },
    })
    expect(malformedReplay.cause).toBe(malformedReplay.canonicalizationFailure?.cause)

    const authority = resultSuccess(decideMutationAuthority(MutationOperation.Submit, decisionAuthority))
    const submit = resultSuccess(
      decideMutationStart(MutationOperation.Submit, submitInput, authority, decisionIntent(), undefined),
    )
    expect(submit).toMatchObject({
      event: {
        operation: MutationOperation.Submit,
        eventType: MutationEventType.SubmitStarted,
        sequence: 1,
      },
      intentTransition: { from: IntentState.Approved, to: IntentState.IoStarted, terminalOutcome: null },
    })

    const bindingFailures: readonly [MutationIntentSnapshot, string][] = [
      [
        { ...decisionIntent(), generationMaximum: Authority.Observe },
        'intent does not match its immutable execution authority-generation bindings',
      ],
      [
        { ...decisionIntent(), generationAccountId: null },
        'intent does not match its immutable execution authority-generation bindings',
      ],
      [
        { ...decisionIntent(), generationAccountId: 'another-account' },
        'intent does not match its immutable execution authority-generation bindings',
      ],
      [
        { ...decisionIntent(), generationRiskPolicyHash: '4'.repeat(64) },
        'intent does not match its immutable execution authority-generation bindings',
      ],
      [
        { ...decisionIntent(), generationStrategyName: 'another-strategy' },
        'intent does not match its immutable execution authority-generation bindings',
      ],
    ]
    for (const [snapshot, message] of bindingFailures) {
      expect(
        resultFailure(decideMutationStart(MutationOperation.Submit, submitInput, authority, snapshot, undefined)),
      ).toMatchObject({ operation: 'begin-submit', failure: 'authority', message })
    }
    expect(
      resultFailure(
        decideMutationStart(
          MutationOperation.Submit,
          submitInput,
          { ...authority, accountId: 'another-account' },
          decisionIntent(),
          undefined,
        ),
      ),
    ).toMatchObject({
      message: 'intent account does not match the active execution authority generation',
    })
    expect(
      resultFailure(
        decideMutationStart(
          MutationOperation.Submit,
          submitInput,
          authority,
          { ...decisionIntent(), authorityGenerationHash: '5'.repeat(64) },
          undefined,
        ),
      ),
    ).toMatchObject({
      message: 'intent authority generation is not the active execution generation',
    })
    expect(
      resultFailure(
        decideMutationStart(
          MutationOperation.Submit,
          { ...submitInput, occurredAt: initialTime },
          authority,
          decisionIntent(),
          undefined,
        ),
      ),
    ).toMatchObject({ message: 'mutation time must follow the intent state' })

    const retainedStates: readonly [MutationEventType, IntentState][] = [
      [MutationEventType.SubmitAccepted, IntentState.Acknowledged],
      [MutationEventType.RecoveryFound, IntentState.Acknowledged],
      [MutationEventType.SubmitUnknown, IntentState.Unknown],
      [MutationEventType.RecoveryNotFound, IntentState.Acknowledged],
      [MutationEventType.RecoveryNotFound, IntentState.Unknown],
      [MutationEventType.RecoveryUnknown, IntentState.Acknowledged],
      [MutationEventType.RecoveryUnknown, IntentState.Unknown],
    ]
    for (const [eventType, state] of retainedStates) {
      const cancel = resultSuccess(
        decideMutationStart(
          MutationOperation.Cancel,
          cancelInput,
          authority,
          decisionIntent(state),
          decisionEvent(MutationOperation.Submit, eventType, { brokerOrderId: orderId }),
        ),
      )
      expect(cancel).toMatchObject({
        event: { operation: MutationOperation.Cancel, eventType: MutationEventType.CancelStarted },
      })
      expect(cancel.intentTransition).toBeUndefined()
    }
    for (const submitted of [
      undefined,
      decisionEvent(MutationOperation.Submit, MutationEventType.SubmitRejected, { brokerOrderId: orderId }),
      decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
        brokerOrderId: 'another-order',
      }),
    ]) {
      expect(
        resultFailure(
          decideMutationStart(
            MutationOperation.Cancel,
            cancelInput,
            authority,
            decisionIntent(IntentState.Acknowledged),
            submitted,
          ),
        ),
      ).toMatchObject({
        operation: 'begin-cancel',
        failure: 'invariant',
        message: 'cancel requires the exact durable submitted order identity',
      })
    }

    const malformedBrokerOrderId = '\ud800'
    const malformedEvent = resultFailure(
      decideMutationStart(
        MutationOperation.Cancel,
        decisionStartInput(MutationOperation.Cancel, malformedBrokerOrderId),
        authority,
        decisionIntent(IntentState.Acknowledged),
        {
          ...decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
            brokerOrderId: orderId,
          }),
          brokerOrderId: malformedBrokerOrderId,
        },
      ),
    )
    expect(malformedEvent).toMatchObject({
      operation: 'begin-cancel',
      failure: 'invariant',
      message: 'mutation event canonicalization failed',
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.brokerOrderId',
        reason: 'invalid-unicode-surrogate',
        actualType: 'string',
      },
    })
    expect(malformedEvent.cause).toBe(malformedEvent.canonicalizationFailure?.cause)
  })

  const submitOperation = MutationOperation.Submit
  const cancelOperation = MutationOperation.Cancel
  const {
    SubmitStarted,
    SubmitAccepted,
    SubmitRejected,
    SubmitDenied,
    SubmitUnknown,
    CancelStarted,
    CancelAccepted,
    CancelUnknown,
    RecoveryFound,
    RecoveryNotFound,
    RecoveryUnknown,
  } = MutationEventType

  const eventFrom = (operation: MutationOperation, event: MutationEventType) =>
    decisionEvent(operation, event, event === SubmitStarted ? {} : { brokerOrderId: orderId })

  const submitOutcomes = [
    ['SubmitAccepted', SubmitAccepted, 200, IntentState.Acknowledged, undefined],
    ['SubmitAccepted', SubmitAccepted, 200, IntentState.Terminal, TerminalOutcome.Filled],
    ['SubmitRejected', SubmitRejected, 422, IntentState.Terminal, TerminalOutcome.Rejected],
    ['SubmitDenied', SubmitDenied, undefined, IntentState.Terminal, TerminalOutcome.Rejected],
    ['SubmitUnknown', SubmitUnknown, 200, IntentState.Unknown, undefined],
  ] as const

  test.each(submitOutcomes)(
    'records %s (%s) at HTTP %s as %s / %s',
    (tag, eventType, status, nextState, terminalOutcome) => {
      const outcome: MutationOutcomeDefinition =
        tag === 'SubmitAccepted' && terminalOutcome !== undefined ? { _tag: tag, terminalOutcome } : { _tag: tag }
      const brokerOrderId = tag === 'SubmitAccepted' ? orderId : undefined
      const decision = resultSuccess(
        decideMutationOutcome(
          decisionOutcomeInput({
            ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
            ...(status === undefined ? {} : { evidence: evidence(status, decisionOutcomeAt) }),
          }),
          outcome,
          eventFrom(submitOperation, SubmitStarted),
          decisionReplayIntent(IntentState.IoStarted),
        ),
      )
      expect(decision).toMatchObject({
        _tag: 'AppendMutation',
        event: { operation: submitOperation, eventType, ...(brokerOrderId === undefined ? {} : { brokerOrderId }) },
      })
      if (decision._tag !== 'AppendMutation') throw new Error('expected append decision')
      expect(decision.intentWrites).toEqual([
        { from: IntentState.IoStarted, to: nextState, terminalOutcome: terminalOutcome ?? null },
      ])
    },
  )

  test.each([
    ['CancelAccepted', CancelAccepted, 204],
    ['CancelUnknown', CancelUnknown, 200],
  ] as const)('records %s (%s) at HTTP %s without changing the intent', (tag, eventType, status) => {
    const decision = resultSuccess(
      decideMutationOutcome(
        decisionOutcomeInput({ brokerOrderId: orderId, evidence: evidence(status, decisionOutcomeAt) }),
        { _tag: tag },
        eventFrom(cancelOperation, CancelStarted),
        decisionReplayIntent(IntentState.IoStarted),
      ),
    )
    expect(decision).toMatchObject({
      _tag: 'AppendMutation',
      event: { operation: cancelOperation, eventType, brokerOrderId: orderId },
      intentWrites: [],
    })
  })

  test.each([
    [
      submitOperation,
      SubmitUnknown,
      RecoveryFound,
      'RecoveryFound',
      undefined,
      { _tag: 'RecoverSubmit', nextState: IntentState.Acknowledged },
    ],
    [
      submitOperation,
      SubmitUnknown,
      RecoveryFound,
      'RecoveryFound',
      TerminalOutcome.Expired,
      { _tag: 'RecoverSubmit', nextState: IntentState.Terminal, terminalOutcome: TerminalOutcome.Expired },
    ],
    [cancelOperation, CancelUnknown, RecoveryFound, 'RecoveryFound', undefined, { _tag: 'KeepIntentState' }],
    [
      cancelOperation,
      CancelUnknown,
      RecoveryFound,
      'RecoveryFound',
      TerminalOutcome.Canceled,
      { _tag: 'RecoverCancelTerminal', nextState: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
    ],
    [submitOperation, SubmitUnknown, RecoveryNotFound, 'RecoveryNotFound', undefined, { _tag: 'KeepIntentState' }],
    [cancelOperation, CancelUnknown, RecoveryUnknown, 'RecoveryUnknown', undefined, { _tag: 'KeepIntentState' }],
    [submitOperation, SubmitAccepted, RecoveryFound, 'RecoveryFound', undefined, null],
    [submitOperation, SubmitUnknown, RecoveryNotFound, 'RecoveryNotFound', undefined, null],
    [cancelOperation, CancelAccepted, RecoveryUnknown, 'RecoveryUnknown', undefined, null],
    [submitOperation, RecoveryFound, RecoveryNotFound, 'RecoveryNotFound', undefined, null],
    [submitOperation, RecoveryNotFound, RecoveryUnknown, 'RecoveryUnknown', undefined, null],
    [cancelOperation, RecoveryUnknown, RecoveryFound, 'RecoveryFound', undefined, null],
  ] as const)(
    'records %s recovery from %s to %s (%s / %s)',
    (operation, previousType, eventType, tag, terminalOutcome, transition) => {
      // Exercise both an unknown POST with no order ID and one that retained its broker ID.
      const previous =
        previousType === SubmitUnknown && transition !== null
          ? decisionEvent(operation, previousType)
          : eventFrom(operation, previousType)
      const definition: MutationOutcomeDefinition =
        tag === 'RecoveryFound' && terminalOutcome !== undefined
          ? { _tag: tag, operation, terminalOutcome }
          : { _tag: tag, operation }
      const decision = resultSuccess(
        decideMutationOutcome(
          decisionOutcomeInput({
            brokerOrderId: orderId,
            evidence: evidence(eventType === RecoveryNotFound ? 404 : 200, decisionOutcomeAt),
          }),
          definition,
          previous,
          decisionReplayIntent(IntentState.Unknown),
        ),
      )
      expect(decision).toMatchObject({
        _tag: 'AppendMutation',
        event: { operation, eventType, brokerOrderId: orderId },
      })
      if (decision._tag !== 'AppendMutation') throw new Error('expected append decision')
      if (transition === null) return
      expect(decision.intentWrites).toEqual(
        transition._tag === 'KeepIntentState'
          ? []
          : [
              { from: IntentState.Unknown, to: IntentState.Recovered, terminalOutcome: null },
              {
                from: IntentState.Recovered,
                to: transition.nextState,
                terminalOutcome: 'terminalOutcome' in transition ? transition.terminalOutcome : null,
              },
            ],
      )
    },
  )

  test('retains the order identity and classifies exact replay without appending another durable mutation', () => {
    const replayEvidence = evidence(404, decisionOutcomeAt)
    const replayed = decisionEvent(MutationOperation.Submit, MutationEventType.RecoveryNotFound, {
      sequence: 2,
      brokerOrderId: orderId,
      requestId: replayEvidence.requestId,
      responseStatus: replayEvidence.status,
      responseContentHash: replayEvidence.contentHash,
    })
    const replay = resultSuccess(
      decideMutationOutcome(
        decisionOutcomeInput({
          occurredAt: '1970-01-01T00:00:03.000Z',
          evidence: replayEvidence,
        }),
        { _tag: 'RecoveryNotFound', operation: MutationOperation.Submit },
        replayed,
        decisionReplayIntent(IntentState.Unknown),
      ),
    )
    expect(replay).toEqual({ _tag: 'ReplayMutation', event: replayed })
    if (replay._tag === 'ReplayMutation') expect(replay.event).toBe(replayed)

    const retained = resultSuccess(
      decideMutationOutcome(
        decisionOutcomeInput({ evidence: evidence(200, decisionOutcomeAt) }),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
          brokerOrderId: orderId,
        }),
        decisionReplayIntent(IntentState.Acknowledged),
      ),
    )
    expect(retained).toMatchObject({ _tag: 'AppendMutation', event: { brokerOrderId: orderId } })

    const canonicalizationFailure = resultFailure(
      decideMutationOutcome(
        decisionOutcomeInput({ brokerOrderId: '\ud800' }),
        { _tag: 'SubmitUnknown' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        decisionReplayIntent(IntentState.IoStarted),
      ),
    )
    expect(canonicalizationFailure).toMatchObject({
      operation: 'record-submit',
      failure: 'invariant',
      message: 'mutation event canonicalization failed',
      cause: {
        _tag: 'CanonicalJsonFailure',
        path: '$.brokerOrderId',
        reason: 'invalid-unicode-surrogate',
        actualType: 'string',
      },
    })
    expect(canonicalizationFailure.cause).toBe(canonicalizationFailure.canonicalizationFailure?.cause)

    const outcomeFailures: readonly [
      MutationOutcomeInput,
      MutationOutcomeDefinition,
      MutationEvent | undefined,
      string,
    ][] = [
      [decisionOutcomeInput(), { _tag: 'SubmitAccepted' }, undefined, 'mutation STARTED event does not exist'],
      [
        decisionOutcomeInput({ requestHash: '2'.repeat(64) }),
        { _tag: 'SubmitAccepted' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        'mutation request hash changed',
      ],
      [
        decisionOutcomeInput({ brokerOrderId: 'another-order' }),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
          brokerOrderId: orderId,
        }),
        'mutation broker order identity cannot change',
      ],
      [
        decisionOutcomeInput({ occurredAt: '1969-12-31T23:59:58.000Z' }),
        { _tag: 'SubmitAccepted' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        'mutation identity and sequence must remain exact',
      ],
      [
        decisionOutcomeInput(),
        { _tag: 'CancelAccepted' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        'mutation identity and sequence must remain exact',
      ],
      [
        decisionOutcomeInput(),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitRejected),
        'invalid mutation transition from SUBMIT_REJECTED to RECOVERY_FOUND',
      ],
      [
        decisionOutcomeInput(),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        'invalid mutation transition from SUBMIT_STARTED to RECOVERY_FOUND',
      ],
      [
        decisionOutcomeInput({ brokerOrderId: orderId }),
        { _tag: 'RecoveryUnknown', operation: MutationOperation.Cancel },
        decisionEvent(MutationOperation.Cancel, MutationEventType.CancelStarted, { brokerOrderId: orderId }),
        'invalid mutation transition from CANCEL_STARTED to RECOVERY_UNKNOWN',
      ],
    ]
    for (const [input, definition, previous, message] of outcomeFailures) {
      expect(
        resultFailure(decideMutationOutcome(input, definition, previous, decisionReplayIntent(IntentState.IoStarted))),
      ).toMatchObject({
        failure: message.includes('does not exist') ? 'invariant' : 'conflict',
        message,
      })
    }

    const invalidContracts: readonly [MutationOutcomeInput, MutationOutcomeDefinition, MutationEvent, IntentState][] = [
      [
        decisionOutcomeInput({ evidence: evidence(200, decisionOutcomeAt) }),
        { _tag: 'SubmitAccepted' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        IntentState.IoStarted,
      ],
      [
        decisionOutcomeInput({ evidence: evidence(500, decisionOutcomeAt) }),
        { _tag: 'SubmitRejected' },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitStarted),
        IntentState.IoStarted,
      ],
      [
        decisionOutcomeInput({ evidence: evidence(200, decisionOutcomeAt) }),
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitUnknown),
        IntentState.Unknown,
      ],
      [
        decisionOutcomeInput({ evidence: evidence(200, decisionOutcomeAt) }),
        { _tag: 'RecoveryNotFound', operation: MutationOperation.Submit },
        decisionEvent(MutationOperation.Submit, MutationEventType.SubmitUnknown),
        IntentState.Unknown,
      ],
      [
        decisionOutcomeInput({ brokerOrderId: orderId, evidence: evidence(200, decisionOutcomeAt) }),
        { _tag: 'CancelAccepted' },
        decisionEvent(MutationOperation.Cancel, MutationEventType.CancelStarted, { brokerOrderId: orderId }),
        IntentState.Acknowledged,
      ],
      [
        decisionOutcomeInput(),
        { _tag: 'CancelUnknown' },
        decisionEvent(MutationOperation.Cancel, MutationEventType.CancelStarted),
        IntentState.Acknowledged,
      ],
    ]
    for (const [input, definition, previous, state] of invalidContracts) {
      expect(
        resultFailure(decideMutationOutcome(input, definition, previous, decisionReplayIntent(state))),
      ).toMatchObject({
        failure: 'invariant',
        message: 'mutation event does not match its operation and evidence contract',
      })
    }

    const recoveryInput = decisionOutcomeInput({
      brokerOrderId: orderId,
      evidence: evidence(200, decisionOutcomeAt),
    })
    const unknownSubmit = decisionEvent(MutationOperation.Submit, MutationEventType.SubmitUnknown)
    const terminalSubmit = resultSuccess(
      decideMutationOutcome(
        recoveryInput,
        {
          _tag: 'RecoveryFound',
          operation: MutationOperation.Submit,
          terminalOutcome: TerminalOutcome.Filled,
        },
        unknownSubmit,
        decisionReplayIntent(IntentState.Unknown),
      ),
    )
    expect(terminalSubmit).toMatchObject({
      _tag: 'AppendMutation',
      cancelFirst: { _tag: 'RequireNoDurableCancellation' },
    })
    const openSubmit = resultSuccess(
      decideMutationOutcome(
        recoveryInput,
        { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
        unknownSubmit,
        decisionReplayIntent(IntentState.Unknown),
      ),
    )
    expect(openSubmit).toMatchObject({
      _tag: 'AppendMutation',
      cancelFirst: { _tag: 'RequireNoDurableCancellation' },
    })
    for (const [definition, input] of [
      [
        { _tag: 'RecoveryNotFound', operation: MutationOperation.Submit } as const,
        decisionOutcomeInput({ brokerOrderId: orderId, evidence: evidence(404, decisionOutcomeAt) }),
      ],
      [{ _tag: 'RecoveryUnknown', operation: MutationOperation.Submit } as const, recoveryInput],
    ] as const) {
      expect(
        resultSuccess(
          decideMutationOutcome(input, definition, unknownSubmit, decisionReplayIntent(IntentState.Unknown)),
        ),
      ).toMatchObject({
        _tag: 'AppendMutation',
        cancelFirst: { _tag: 'RequireNoDurableCancellation' },
      })
    }

    const acceptedEvidence = evidence(200, decisionOutcomeAt)
    const accepted = decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
      sequence: 2,
      brokerOrderId: orderId,
      requestId: acceptedEvidence.requestId,
      responseStatus: acceptedEvidence.status,
      responseContentHash: acceptedEvidence.contentHash,
    })
    const acceptedInput = decisionOutcomeInput({
      brokerOrderId: orderId,
      evidence: acceptedEvidence,
      occurredAt: '1970-01-01T00:00:03.000Z',
    })
    expect(
      resultSuccess(
        decideMutationOutcome(
          acceptedInput,
          { _tag: 'SubmitAccepted' },
          accepted,
          decisionReplayIntent(IntentState.Acknowledged),
        ),
      ),
    ).toEqual({ _tag: 'ReplayMutation', event: accepted })
    expect(
      resultFailure(
        decideMutationOutcome(
          acceptedInput,
          { _tag: 'SubmitAccepted', terminalOutcome: TerminalOutcome.Filled },
          accepted,
          decisionReplayIntent(IntentState.Acknowledged),
        ),
      ),
    ).toMatchObject({
      operation: 'record-submit',
      failure: 'conflict',
      message: 'mutation outcome replay conflicts with durable intent state',
    })
    expect(
      resultSuccess(
        decideMutationOutcome(
          acceptedInput,
          { _tag: 'SubmitAccepted', terminalOutcome: TerminalOutcome.Filled },
          accepted,
          decisionReplayIntent(IntentState.Terminal, TerminalOutcome.Filled),
        ),
      ),
    ).toEqual({ _tag: 'ReplayMutation', event: accepted })

    const identicalEvidenceWrongIntent = resultFailure(
      decideMutationOutcome(
        { ...acceptedInput, intentId: '2'.repeat(64) },
        { _tag: 'SubmitAccepted' },
        accepted,
        decisionReplayIntent(IntentState.Acknowledged),
      ),
    )
    expect(identicalEvidenceWrongIntent).toMatchObject({
      operation: 'record-submit',
      failure: 'conflict',
      message: 'mutation identity and sequence must remain exact',
    })
    const identicalEvidenceWrongOperation = resultFailure(
      decideMutationOutcome(
        acceptedInput,
        { _tag: 'CancelAccepted' },
        accepted,
        decisionReplayIntent(IntentState.Acknowledged),
      ),
    )
    expect(identicalEvidenceWrongOperation).toMatchObject({
      operation: 'record-cancel',
      failure: 'conflict',
      message: 'mutation identity and sequence must remain exact',
    })
  })

  test('binds same-evidence replay to the exact terminal outcome while retaining open and unknown replay', () => {
    const submitEvidence = evidence(200, decisionOutcomeAt)
    const submitInput = decisionOutcomeInput({
      brokerOrderId: orderId,
      evidence: submitEvidence,
      occurredAt: '1970-01-01T00:00:03.000Z',
    })
    const submitAccepted = decisionEvent(MutationOperation.Submit, MutationEventType.SubmitAccepted, {
      sequence: 2,
      brokerOrderId: orderId,
      requestId: submitEvidence.requestId,
      responseStatus: submitEvidence.status,
      responseContentHash: submitEvidence.contentHash,
    })
    const submitRecovery = { ...submitAccepted, eventType: MutationEventType.RecoveryFound, sequence: 3 }
    const cancelRecovery = decisionEvent(MutationOperation.Cancel, MutationEventType.RecoveryFound, {
      sequence: 3,
      brokerOrderId: orderId,
      requestId: submitEvidence.requestId,
      responseStatus: submitEvidence.status,
      responseContentHash: submitEvidence.contentHash,
    })

    const terminalCases: readonly {
      readonly durable: MutationReplayIntentSnapshot
      readonly exact: MutationOutcomeDefinition
      readonly conflicting: MutationOutcomeDefinition
      readonly input: MutationOutcomeInput
      readonly operation: MutationStoreError['operation']
      readonly previous: MutationEvent
    }[] = [
      {
        durable: decisionReplayIntent(IntentState.Terminal, TerminalOutcome.Filled),
        exact: { _tag: 'SubmitAccepted', terminalOutcome: TerminalOutcome.Filled },
        conflicting: { _tag: 'SubmitAccepted', terminalOutcome: TerminalOutcome.Canceled },
        input: submitInput,
        operation: 'record-submit',
        previous: submitAccepted,
      },
      {
        durable: decisionReplayIntent(IntentState.Terminal, TerminalOutcome.Filled),
        exact: {
          _tag: 'RecoveryFound',
          operation: MutationOperation.Submit,
          terminalOutcome: TerminalOutcome.Filled,
        },
        conflicting: {
          _tag: 'RecoveryFound',
          operation: MutationOperation.Submit,
          terminalOutcome: TerminalOutcome.Expired,
        },
        input: submitInput,
        operation: 'record-recovery',
        previous: submitRecovery,
      },
      {
        durable: decisionReplayIntent(IntentState.Terminal, TerminalOutcome.Canceled),
        exact: {
          _tag: 'RecoveryFound',
          operation: MutationOperation.Cancel,
          terminalOutcome: TerminalOutcome.Canceled,
        },
        conflicting: {
          _tag: 'RecoveryFound',
          operation: MutationOperation.Cancel,
          terminalOutcome: TerminalOutcome.Expired,
        },
        input: submitInput,
        operation: 'record-recovery',
        previous: cancelRecovery,
      },
    ]

    for (const replay of terminalCases) {
      expect(resultSuccess(decideMutationOutcome(replay.input, replay.exact, replay.previous, replay.durable))).toEqual(
        {
          _tag: 'ReplayMutation',
          event: replay.previous,
        },
      )
      expect(
        resultFailure(decideMutationOutcome(replay.input, replay.conflicting, replay.previous, replay.durable)),
      ).toMatchObject({
        operation: replay.operation,
        failure: 'conflict',
        message: 'mutation outcome replay conflicts with durable intent state',
      })
    }

    const openCancelRecovery = {
      _tag: 'RecoveryFound',
      operation: MutationOperation.Cancel,
    } as const
    for (const state of [IntentState.Acknowledged, IntentState.Unknown, IntentState.Recovered]) {
      expect(
        resultSuccess(
          decideMutationOutcome(submitInput, openCancelRecovery, cancelRecovery, decisionReplayIntent(state)),
        ),
      ).toEqual({ _tag: 'ReplayMutation', event: cancelRecovery })
    }
    expect(
      resultFailure(
        decideMutationOutcome(
          submitInput,
          openCancelRecovery,
          cancelRecovery,
          decisionReplayIntent(IntentState.Terminal, TerminalOutcome.Canceled),
        ),
      ),
    ).toMatchObject({
      operation: 'record-recovery',
      failure: 'conflict',
      message: 'mutation outcome replay conflicts with durable intent state',
    })

    expect(
      resultSuccess(
        decideMutationOutcome(
          submitInput,
          { _tag: 'RecoveryFound', operation: MutationOperation.Submit },
          submitRecovery,
          decisionReplayIntent(IntentState.Acknowledged),
        ),
      ),
    ).toEqual({ _tag: 'ReplayMutation', event: submitRecovery })

    const unknownEvidence = evidence(503, decisionOutcomeAt)
    const unknown = decisionEvent(MutationOperation.Submit, MutationEventType.SubmitUnknown, {
      sequence: 2,
      requestId: unknownEvidence.requestId,
      responseStatus: unknownEvidence.status,
      responseContentHash: unknownEvidence.contentHash,
    })
    expect(
      resultSuccess(
        decideMutationOutcome(
          decisionOutcomeInput({ evidence: unknownEvidence }),
          { _tag: 'SubmitUnknown' },
          unknown,
          decisionReplayIntent(IntentState.Unknown),
        ),
      ),
    ).toEqual({ _tag: 'ReplayMutation', event: unknown })
  })
})

const completeEvidence = (response: PartialMutationEvidence | undefined): MutationEvidence | undefined =>
  response?.requestId !== undefined &&
  response.status !== undefined &&
  response.contentHash !== undefined &&
  response.observedAt !== undefined
    ? {
        requestId: response.requestId,
        status: response.status,
        contentHash: response.contentHash,
        observedAt: response.observedAt,
      }
    : undefined

interface HarnessOptions {
  readonly storedUpdatedAt?: string
  readonly riskExpiresAt?: string
  readonly storeReadDelayMs?: number
  readonly afterBeginSubmit?: Effect.Effect<void>
  readonly crashAfterSubmit?: boolean
  readonly lostFence?: boolean
  readonly lostFenceAfterSubmit?: boolean
  readonly lookupFailureOnceAfterMs?: number
  readonly notFoundOnce?: boolean
  readonly unknownSubmit?: boolean
  readonly unknownCancel?: boolean
  readonly submitError?: BrokerMutationError
  readonly submittedOrder?: Order
  readonly lookupOrder?: Order
  readonly lookupOrders?: readonly Order[]
}

const makeHarness = (options: HarnessOptions = {}) => {
  let stored: StoredIntent = {
    intent,
    decision:
      options.riskExpiresAt === undefined ? riskDecision : { ...riskDecision, expiresAt: options.riskExpiresAt },
    stateVersion: 3,
    updatedAt: options.storedUpdatedAt ?? initialTime,
  }
  const latest = new Map<MutationOperation, MutationEvent>()
  let submitCalls = 0
  let cancelCalls = 0
  let lookupCalls = 0
  let lookupClientOrderId: string | undefined
  let intentReads = 0
  let mutationReads = 0
  let submittedIntent: Intent | undefined
  const retainedOrders: Order[] = []

  const event = (
    operation: MutationOperation,
    eventType: MutationEventType,
    requestHash: string,
    consistencyDelayMs: number,
    occurredAt: string,
    brokerOrderId?: string,
    response?: MutationEvidence,
  ): MutationEvent => {
    const previous = latest.get(operation)
    const sequence = (previous?.sequence ?? 0) + 1
    const effectiveBrokerOrderId = brokerOrderId ?? previous?.brokerOrderId
    const value: MutationEvent = {
      schemaVersion: 'bayn.paper-mutation-event.v1',
      eventId: Result.getOrThrow(canonicalHashV1Result({ operation, sequence, eventType, occurredAt })),
      mutationId: resultSuccess(mutationIdResult(intentId, operation)),
      intentId,
      sequence,
      operation,
      eventType,
      requestHash,
      consistencyDelayMs,
      ...(effectiveBrokerOrderId === undefined ? {} : { brokerOrderId: effectiveBrokerOrderId }),
      ...(response === undefined
        ? {}
        : {
            requestId: response.requestId,
            responseStatus: response.status,
            responseContentHash: response.contentHash,
          }),
      occurredAt,
    }
    latest.set(operation, value)
    return value
  }

  const setState = (state: IntentState, updatedAt: string, terminalOutcome?: TerminalOutcome) => {
    stored = {
      ...stored,
      intent: { ...stored.intent, state, ...(terminalOutcome === undefined ? {} : { terminalOutcome }) },
      stateVersion: stored.stateVersion + 1,
      updatedAt,
    }
  }

  const intentStore: IntentStoreService = {
    protectionForCycle: () => Effect.succeed([]),
    beginProtectionCancel: () => Effect.die(new Error('unexpected protection cancellation')),
    recordProtectionCancelAccepted: () => Effect.die(new Error('unexpected protection cancellation acceptance')),
    commit: () => Effect.die(new Error('unexpected commit')),
    read: (id) =>
      Effect.gen(function* () {
        intentReads += 1
        if (options.storeReadDelayMs !== undefined) yield* TestClock.adjust(options.storeReadDelayMs)
        return id === intentId ? Option.some(stored) : Option.none()
      }),
  }

  const fenceCheck = Effect.suspend(() =>
    options.lostFence === true || (options.lostFenceAfterSubmit === true && latest.has(MutationOperation.Submit))
      ? Effect.fail(
          new WriterFenceError({
            failure: 'unavailable',
            operation: 'transaction',
            message: 'injected writer-fence loss',
          }),
        )
      : Effect.void,
  )

  const mutationStore: MutationStoreShape = {
    authorizeSubmit: () => Effect.void,
    beginSubmit: (_intentId, requestHash, consistencyDelayMs, occurredAt) =>
      Effect.gen(function* () {
        yield* fenceCheck
        const existing = latest.get(MutationOperation.Submit)
        if (existing !== undefined) {
          if (existing.requestHash !== requestHash || existing.consistencyDelayMs !== consistencyDelayMs) {
            return yield* Effect.die(new Error('mutation identity was reused with different request content'))
          }
          return { event: existing, started: false }
        }
        const started = event(
          MutationOperation.Submit,
          MutationEventType.SubmitStarted,
          requestHash,
          consistencyDelayMs,
          occurredAt,
        )
        setState(IntentState.IoStarted, occurredAt)
        yield* options.afterBeginSubmit ?? Effect.void
        return { event: started, started: true }
      }),
    submitAccepted: (_intentId, requestHash, order, response, terminal) => {
      retainedOrders.push(order)
      const accepted = event(
        MutationOperation.Submit,
        MutationEventType.SubmitAccepted,
        requestHash,
        latest.get(MutationOperation.Submit)?.consistencyDelayMs ?? 1,
        response.observedAt,
        order.brokerOrderId,
        response,
      )
      setState(terminal === undefined ? IntentState.Acknowledged : IntentState.Terminal, response.observedAt, terminal)
      return Effect.succeed(accepted)
    },
    submitRejected: (_intentId, requestHash, response) => {
      const rejected = event(
        MutationOperation.Submit,
        MutationEventType.SubmitRejected,
        requestHash,
        latest.get(MutationOperation.Submit)?.consistencyDelayMs ?? 1,
        response.observedAt,
        undefined,
        response,
      )
      setState(IntentState.Terminal, response.observedAt, TerminalOutcome.Rejected)
      return Effect.succeed(rejected)
    },
    submitDenied: (_intentId, requestHash, occurredAt, denialReason) =>
      Effect.gen(function* () {
        const outcome = yield* Effect.fromResult(
          decideMutationOutcome(
            { intentId: _intentId, requestHash, occurredAt, ...(denialReason === undefined ? {} : { denialReason }) },
            { _tag: 'SubmitDenied' },
            latest.get(MutationOperation.Submit),
            { state: stored.intent.state, terminalOutcome: stored.intent.terminalOutcome ?? null },
          ),
        )
        const denied = outcome.event
        latest.set(MutationOperation.Submit, denied)
        setState(IntentState.Terminal, occurredAt, TerminalOutcome.Rejected)
        return denied
      }),
    submitUnknown: (_intentId, requestHash, occurredAt, response, brokerOrderId) =>
      Effect.gen(function* () {
        const responseEvidence = completeEvidence(response)
        yield* Effect.fromResult(
          decideMutationOutcome(
            {
              intentId: _intentId,
              requestHash,
              occurredAt,
              ...(responseEvidence === undefined ? {} : { evidence: responseEvidence }),
              ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
            },
            { _tag: 'SubmitUnknown' },
            latest.get(MutationOperation.Submit),
            { state: stored.intent.state, terminalOutcome: stored.intent.terminalOutcome ?? null },
          ),
        )
        const unknown = event(
          MutationOperation.Submit,
          MutationEventType.SubmitUnknown,
          requestHash,
          latest.get(MutationOperation.Submit)?.consistencyDelayMs ?? 1,
          occurredAt,
          brokerOrderId,
          completeEvidence(response),
        )
        setState(IntentState.Unknown, occurredAt)
        return unknown
      }),
    beginCancel: (_intentId, requestHash, brokerOrderId, consistencyDelayMs, occurredAt) =>
      Effect.gen(function* () {
        yield* fenceCheck
        const existing = latest.get(MutationOperation.Cancel)
        if (existing !== undefined) {
          if (
            existing.requestHash !== requestHash ||
            existing.consistencyDelayMs !== consistencyDelayMs ||
            existing.brokerOrderId !== brokerOrderId
          ) {
            return yield* Effect.die(new Error('mutation identity was reused with different request content'))
          }
          return { event: existing, started: false }
        }
        return {
          event: event(
            MutationOperation.Cancel,
            MutationEventType.CancelStarted,
            requestHash,
            consistencyDelayMs,
            occurredAt,
            brokerOrderId,
          ),
          started: true,
        }
      }),
    cancelAccepted: (_intentId, requestHash, brokerOrderId, response) =>
      Effect.succeed(
        event(
          MutationOperation.Cancel,
          MutationEventType.CancelAccepted,
          requestHash,
          latest.get(MutationOperation.Cancel)?.consistencyDelayMs ?? 1,
          response.observedAt,
          brokerOrderId,
          response,
        ),
      ),
    cancelUnknown: (_intentId, requestHash, brokerOrderId, occurredAt, response) =>
      Effect.succeed(
        event(
          MutationOperation.Cancel,
          MutationEventType.CancelUnknown,
          requestHash,
          latest.get(MutationOperation.Cancel)?.consistencyDelayMs ?? 1,
          occurredAt,
          brokerOrderId,
          completeEvidence(response),
        ),
      ),
    recoveryFound: (_intentId, operation, requestHash, brokerOrderId, response, terminal, order) => {
      if (order !== undefined) retainedOrders.push(order)
      const found = event(
        operation,
        MutationEventType.RecoveryFound,
        requestHash,
        latest.get(operation)?.consistencyDelayMs ?? 1,
        response.observedAt,
        brokerOrderId,
        response,
      )
      if (operation === MutationOperation.Submit) {
        setState(
          terminal === undefined ? IntentState.Acknowledged : IntentState.Terminal,
          response.observedAt,
          terminal,
        )
      } else if (terminal !== undefined) {
        setState(IntentState.Terminal, response.observedAt, terminal)
      }
      return Effect.succeed(found)
    },
    recoveryNotFound: (_intentId, operation, requestHash, response) =>
      Effect.succeed(
        event(
          operation,
          MutationEventType.RecoveryNotFound,
          requestHash,
          latest.get(operation)?.consistencyDelayMs ?? 1,
          response.observedAt,
          undefined,
          response,
        ),
      ),
    recoveryUnknown: (_intentId, operation, requestHash, occurredAt, response) =>
      Effect.succeed(
        event(
          operation,
          MutationEventType.RecoveryUnknown,
          requestHash,
          latest.get(operation)?.consistencyDelayMs ?? 1,
          occurredAt,
          undefined,
          completeEvidence(response),
        ),
      ),
    latest: (_intentId, operation) =>
      Effect.gen(function* () {
        mutationReads += 1
        if (options.storeReadDelayMs !== undefined) yield* TestClock.adjust(options.storeReadDelayMs)
        return latest.get(operation)
      }),
  }

  const orderByClientId: BrokerReadShape['orderByClientId'] = (clientOrderId) =>
    Effect.gen(function* () {
      lookupCalls += 1
      lookupClientOrderId = clientOrderId
      if (options.lookupFailureOnceAfterMs !== undefined && lookupCalls === 1) {
        yield* Effect.sleep(Duration.millis(options.lookupFailureOnceAfterMs))
        return yield* new BrokerReadError({
          operation: 'order-by-client-id',
          kind: BrokerReadErrorKind.Timeout,
          message: 'injected delayed lookup timeout',
          retryable: false,
        })
      }
      const observedAt = utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
      if (options.notFoundOnce === true && lookupCalls === 1) {
        return yield* new BrokerReadError({
          operation: 'order-by-client-id',
          kind: BrokerReadErrorKind.NotFound,
          message: 'injected delayed visibility',
          retryable: false,
          status: 404,
          requestId: 'lookup-not-found',
          contentHash: Result.getOrThrow(canonicalHashV1Result({ code: 404, message: 'order not found' })),
          observedAt,
        })
      }
      const selected =
        options.lookupOrders?.[Math.min(lookupCalls - 1, options.lookupOrders.length - 1)] ??
        options.lookupOrder ??
        (latest.get(MutationOperation.Cancel) === undefined
          ? brokerOrder(OrderStatus.Accepted)
          : brokerOrder(OrderStatus.Canceled))
      const value = { ...selected, observedAt }
      return { value, evidence: evidence(200, observedAt) }
    })

  const unexpectedRead = () => Effect.die(new Error('unexpected broker read'))
  const read: BrokerReadShape = {
    account: unexpectedRead(),
    accountConfiguration: unexpectedRead(),
    assetBySymbol: unexpectedRead,
    positions: unexpectedRead(),
    orders: unexpectedRead,
    orderById: unexpectedRead,
    orderByClientId,
    feeActivities: unexpectedRead,
    fillActivities: unexpectedRead,
    marketCalendar: unexpectedRead,
  }

  const mutation: BrokerMutationShape = {
    submit: (submitted) => {
      submitCalls += 1
      submittedIntent = submitted
      if (latest.get(MutationOperation.Submit)?.eventType !== MutationEventType.SubmitStarted) {
        return Effect.die(new Error('submit happened before SUBMIT_STARTED was durable'))
      }
      if (options.crashAfterSubmit === true) return Effect.die(new Error('injected crash after send'))
      if (options.submitError !== undefined) return Effect.fail(options.submitError)
      const hash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(submitted)))
      if (options.unknownSubmit === true) {
        return Effect.fail(
          new BrokerMutationError({
            operation: MutationOperation.Submit,
            failure: MutationFailure.Unknown,
            outcome: MutationOutcome.Unknown,
            message: 'injected timeout',
            requestHash: hash,
          }),
        )
      }
      const response = evidence(200, '1970-01-01T00:00:00.100Z')
      return Effect.succeed({ requestHash: hash, order: options.submittedOrder ?? brokerOrder(), evidence: response })
    },
    cancel: (brokerOrderId) => {
      cancelCalls += 1
      if (options.unknownCancel)
        return Effect.fail(unknownOutcome({ operation: MutationOperation.Cancel, message: 'lost cancel response' }))
      const response = evidence(204, '1970-01-01T00:00:01.100Z')
      return Effect.succeed({
        requestHash: Result.getOrThrow(prepareCancel(brokerOrderId)).requestHash,
        brokerOrderId,
        evidence: response,
      })
    },
  }

  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(IntentStore, intentStore),
      Effect.provideService(MutationStore, mutationStore),
      Effect.provideService(BrokerMutation, mutation),
      Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
      Effect.provideService(BrokerRead, read),
      (self) => provideTestLayer(self, TestClock.layer()),
    )
  const provideIntentRead = <A, E>(effect: Effect.Effect<A, E, IntentStore>) =>
    effect.pipe(Effect.provideService(IntentStore, intentStore), (self) => provideTestLayer(self, TestClock.layer()))
  const provideRecovery = <A, E>(effect: Effect.Effect<A, E, IntentStore | MutationStore | BrokerRead>) =>
    effect.pipe(
      Effect.provideService(IntentStore, intentStore),
      Effect.provideService(MutationStore, mutationStore),
      Effect.provideService(BrokerRead, read),
      (self) => provideTestLayer(self, TestClock.layer()),
    )

  return {
    provide,
    provideIntentRead,
    provideRecovery,
    read,
    intentStore,
    mutations: mutationStore,
    calls: () => ({ submit: submitCalls, cancel: cancelCalls, lookup: lookupCalls }),
    storeReads: () => ({ intent: intentReads, mutation: mutationReads }),
    submittedIntent: () => submittedIntent,
    retainedOrders: () => retainedOrders,
    lookupClientOrderId: () => lookupClientOrderId,
    intent: () => stored.intent,
    state: () => stored.intent.state,
  }
}

const mismatchedSubmissionError = () =>
  new BrokerMutationError({
    operation: MutationOperation.Submit,
    failure: MutationFailure.Unknown,
    outcome: MutationOutcome.Unknown,
    message: 'accepted order differs from durable intent',
    requestHash: Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent))),
    evidence: evidence(200, '1970-01-01T00:00:00.100Z'),
    brokerOrderId: orderId,
  })

describe('execution coordinator', () => {
  test.each(['failure', 'defect', 'interruption'] as const)(
    'does not terminalize a compound submit denial with %s and recovers without retransmitting',
    async (kind) => {
      const denied = invalidRequest({ operation: MutationOperation.Submit, message: 'injected denial' })
      const cleanup =
        kind === 'failure'
          ? Cause.fail(invalidRequest({ operation: MutationOperation.Submit, message: 'injected rollback failure' }))
          : kind === 'defect'
            ? Cause.die(new Error('injected rollback defect'))
            : Cause.interrupt()
      const harness = makeHarness({ submitError: denied, lookupOrder: brokerOrder(OrderStatus.Filled) })
      await Effect.runPromise(
        harness.provide(
          Effect.gen(function* () {
            const broker = yield* BrokerMutation
            const exit = yield* submit(intentId, 1_000).pipe(
              Effect.provideService(BrokerMutation, {
                ...broker,
                submit: (value) =>
                  broker
                    .submit(value)
                    .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.combine(cause, cleanup)))),
              }),
              Effect.exit,
            )
            if (Exit.isSuccess(exit)) throw new Error('compound failure must not become a terminal submission outcome')
            expect(exit.cause.reasons).toHaveLength(2)
            expect(Cause.pretty(exit.cause)).toContain('injected denial')
            expect(harness.state()).toBe(IntentState.IoStarted)
            expect((yield* harness.mutations.latest(intentId, MutationOperation.Submit))?.eventType).toBe(
              MutationEventType.SubmitStarted,
            )
            const replay = yield* submit(intentId, 1_000)
            expect(replay.eventType).toBe(MutationEventType.SubmitStarted)
            expect(harness.calls().submit).toBe(1)
            yield* TestClock.adjust(1_100)
            expect((yield* recover(intentId, MutationOperation.Submit)).eventType).toBe(MutationEventType.RecoveryFound)
            expect(harness.state()).toBe(IntentState.Terminal)
            expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 1 })
          }),
        ),
      )
    },
  )

  test('preserves a live approval by avoiding redundant reads around durable admission', async () => {
    const harness = makeHarness({
      riskExpiresAt: '1970-01-01T00:00:00.100Z',
      storeReadDelayMs: 40,
    })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const settled = yield* submit(intentId, 1_000)
          return { settled, elapsedMs: yield* Clock.currentTimeMillis }
        }),
      ),
    )

    expect(result.settled.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(harness.retainedOrders()).toEqual([brokerOrder()])
    expect(result.elapsedMs).toBe(40)
    expect(harness.storeReads()).toEqual({ intent: 1, mutation: 0 })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  test('owns its approved snapshot even if a reader mutates a shared object during admission', async () => {
    const shared = structuredClone({ intent, decision: riskDecision, stateVersion: 3, updatedAt: initialTime })
    const harness = makeHarness({
      afterBeginSubmit: Effect.sync(() => {
        Object.assign(shared.intent, { quantityAtoms: '9000000000', policyHash: '0'.repeat(64) })
        Object.assign(shared.decision, { expiresAt: '1970-01-01T00:00:00.000Z' })
        Reflect.set(shared.decision.reasonCodes, 0, 'MUTATED_READER_ALIAS')
      }),
    })
    let reads = 0
    const sharedReader: IntentStoreService = {
      ...harness.intentStore,
      read: (id) =>
        Effect.suspend(() => {
          reads += 1
          return reads === 1 ? Effect.succeed(Option.some(shared)) : harness.intentStore.read(id)
        }),
    }
    const accepted = await Effect.runPromise(
      harness.provide(submit(intentId, 1_000).pipe(Effect.provideService(IntentStore, sharedReader))),
    )

    expect(accepted.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(harness.submittedIntent()).toEqual({ ...intent, state: IntentState.IoStarted })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  test('replays a competing admission after reading an approved snapshot without another send', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const captured = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let reads = 0
          const racedReader: IntentStoreService = {
            ...harness.intentStore,
            read: (id) =>
              harness.intentStore.read(id).pipe(
                Effect.tap(() => {
                  reads += 1
                  return reads === 1
                    ? Deferred.succeed(captured, undefined).pipe(Effect.andThen(Deferred.await(release)))
                    : Effect.void
                }),
              ),
          }
          const raced = submit(intentId, 1_000).pipe(Effect.provideService(IntentStore, racedReader))
          const first = yield* raced.pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(captured)
          const second = yield* raced
          yield* Deferred.succeed(release, undefined)
          return { first: yield* Fiber.join(first), second }
        }),
      ),
    )

    expect(result.first.eventId).toBe(result.second.eventId)
    expect(result.second.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  for (const denialDelayMs of [0, 5]) {
    test(`persists a known local denial after its durable start with ${denialDelayMs}ms of elapsed time`, async () => {
      const harness = makeHarness({ storedUpdatedAt: '1970-01-01T00:00:00.001Z' })
      const noSend: BrokerMutationShape = {
        submit: () =>
          TestClock.adjust(denialDelayMs).pipe(
            Effect.andThen(
              Effect.fail(
                invalidRequest({
                  operation: MutationOperation.Submit,
                  message: 'synthetic final authorization denied before transmission',
                }),
              ),
            ),
          ),
        cancel: () => Effect.die('local denial must not cancel an order'),
      }
      const denied = await Effect.runPromise(
        harness.provide(submit(intentId, 1_000).pipe(Effect.provideService(BrokerMutation, noSend))),
      )
      expect(denied).toMatchObject({
        eventType: MutationEventType.SubmitDenied,
        occurredAt: denialDelayMs === 0 ? '1970-01-01T00:00:00.002Z' : '1970-01-01T00:00:00.005Z',
      })
      expect(harness.intent()).toMatchObject({ state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Rejected })
      const recovered = await Effect.runPromise(harness.provideRecovery(recover(intentId, MutationOperation.Submit)))
      expect(recovered).toEqual(denied)
      expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    })
  }

  test('persists expiry before broker I/O when its durable start is ahead of the clock', async () => {
    const harness = makeHarness({ storedUpdatedAt: riskDecision.expiresAt, afterBeginSubmit: TestClock.adjust(1) })
    const denied = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(riskDecision.expiresAt) - 1)
          return yield* submit(intentId, 1_000)
        }),
      ),
    )
    expect(denied).toMatchObject({
      eventType: MutationEventType.SubmitDenied,
      occurredAt: '1970-01-01T00:10:00.001Z',
    })
    const recovered = await Effect.runPromise(harness.provideRecovery(recover(intentId, MutationOperation.Submit)))
    expect(recovered).toEqual(denied)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
  })

  test.each([0, 3])(
    'records a lost submit response after a logically advanced start (elapsed=%i ms)',
    async (elapsed) => {
      const harness = makeHarness({
        storedUpdatedAt: '1970-01-01T00:00:00.001Z',
        afterBeginSubmit: TestClock.adjust(elapsed),
        unknownSubmit: true,
      })
      const unknown = await Effect.runPromise(harness.provide(submit(intentId, 1_000)))
      expect(unknown).toMatchObject({
        eventType: MutationEventType.SubmitUnknown,
        occurredAt: elapsed === 0 ? '1970-01-01T00:00:00.002Z' : '1970-01-01T00:00:00.003Z',
      })
      expect(harness.state()).toBe(IntentState.Unknown)
      expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    },
  )

  test('a lost cancel response cannot precede the cancel start or allow another cancel', async () => {
    const harness = makeHarness({ unknownCancel: true })
    await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const accepted = yield* submit(intentId, 1_000)
          yield* TestClock.setTime(Date.parse(accepted.occurredAt))
          const unknown = yield* cancel(intentId, 1_000)
          expect(unknown).toMatchObject({
            eventType: MutationEventType.CancelUnknown,
            occurredAt: utcInstantFromEpochMillis(Date.parse(accepted.occurredAt) + 1),
          })
          expect(yield* cancel(intentId, 1_000)).toEqual(unknown)
        }),
      ),
    )
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 0 })
  })

  test('does not move provider evidence forward to satisfy a logically advanced start', async () => {
    const harness = makeHarness({
      storedUpdatedAt: '1970-01-01T00:00:00.001Z',
      submitError: new BrokerMutationError({
        operation: MutationOperation.Submit,
        failure: MutationFailure.Unknown,
        outcome: MutationOutcome.Unknown,
        message: 'synthetic response after dispatch',
        evidence: evidence(200, '1970-01-01T00:00:00.001Z'),
      }),
    })
    const failure = await Effect.runPromise(harness.provide(Effect.flip(submit(intentId, 1_000))))
    expect(failure).toMatchObject({
      _tag: 'MutationStoreError',
      failure: 'conflict',
      message: 'mutation identity and sequence must remain exact',
    })
    const latest = await Effect.runPromise(harness.mutations.latest(intentId, MutationOperation.Submit))
    expect(latest).toMatchObject({ eventType: MutationEventType.SubmitStarted, occurredAt: '1970-01-01T00:00:00.002Z' })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  test('submits and cancels through the fenced reservation without a standalone fence service', async () => {
    const harness = makeHarness()
    const canceled = await Effect.runPromise(
      harness.provide(submit(intentId, 1_000).pipe(Effect.andThen(cancel(intentId, 1_000)))),
    )
    expect(canceled.eventType).toBe(MutationEventType.CancelAccepted)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 0 })
  })

  test('renders the exact committed request without touching the broker or mutation store', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(harness.provideIntentRead(dryRunSubmit(intentId)))

    expect(result).toEqual({
      schemaVersion: 'bayn.paper-submit-dry-run.v1',
      intentId,
      clientOrderId: intent.clientOrderId,
      requestHash: Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent))),
      request: encodedRequest(intent),
    })
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Approved)
  })

  test.each(['dry-run submission', 'submission'] as const)(
    'rejects %s at exact risk expiry without broker I/O',
    async (mode) => {
      const harness = makeHarness()
      const atExpiry = TestClock.adjust(600_000)
      const failure =
        mode === 'dry-run submission'
          ? await Effect.runPromise(
              harness.provideIntentRead(atExpiry.pipe(Effect.andThen(Effect.flip(dryRunSubmit(intentId))))),
            )
          : await Effect.runPromise(
              harness.provide(atExpiry.pipe(Effect.andThen(Effect.flip(submit(intentId, 1_000))))),
            )

      expect(failure).toBeInstanceOf(ExecutionError)
      expect(failure).toMatchObject({
        failure: ExecutionFailure.InvalidState,
        message: `${mode} risk decision expired at ${riskDecision.expiresAt}`,
      })
      expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
      expect(harness.state()).toBe(IntentState.Approved)
    },
  )

  test('records a durable no-send outcome when the decision expires after SUBMIT_STARTED but before broker I/O', async () => {
    const harness = makeHarness({ afterBeginSubmit: TestClock.adjust(600_000) })
    const denied = await Effect.runPromise(harness.provide(submit(intentId, 1_000)))

    expect(denied).toMatchObject({ eventType: MutationEventType.SubmitDenied })
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    expect(harness.intent()).toMatchObject({ state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Rejected })
  })

  test('records before submission and never calls the broker again for a replayed intent', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const accepted = yield* submit(intentId, 1_000)
          yield* TestClock.adjust(600_000)
          const replay = yield* submit(intentId, 1_000)
          return { accepted, replay }
        }),
      ),
    )

    expect(result.accepted.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(result.replay.eventId).toBe(result.accepted.eventId)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('uses the common explicit LIMIT request for a close-only short cover', async () => {
    const harness = makeHarness({ submittedOrder: brokerOrder(OrderStatus.Accepted, undefined, 'quantity') })
    const accepted = await Effect.runPromise(harness.provide(submit(intentId, 1_000, true)))

    expect(accepted).toMatchObject({
      eventType: MutationEventType.SubmitAccepted,
      requestHash: Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent))),
    })
    expect(encodedRequest(intent)).toMatchObject({
      side: 'buy',
      qty: '1.25',
      type: 'limit',
      time_in_force: 'day',
      limit_price: '160',
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  test('recovers an accepted order to terminal at the exact delay without another POST', async () => {
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled) })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const accepted = yield* submit(intentId, 1_000)
          yield* TestClock.adjust(1_099)
          const tooEarly = yield* Effect.flip(recover(intentId, MutationOperation.Submit))
          yield* TestClock.adjust(1)
          const terminal = yield* recover(intentId, MutationOperation.Submit)
          const replay = yield* recover(intentId, MutationOperation.Submit)
          return { accepted, replay, terminal, tooEarly }
        }),
      ),
    )

    expect(result.accepted.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(result.tooEarly).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: '1970-01-01T00:00:01.100Z',
    })
    expect(result.terminal.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.replay.eventId).toBe(result.terminal.eventId)
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 1 })
  })

  test('retains an accepted open order and allows a later terminal recovery after the next delay', async () => {
    const harness = makeHarness({
      lookupOrders: [brokerOrder(OrderStatus.Accepted), brokerOrder(OrderStatus.Filled)],
    })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* TestClock.adjust(1_100)
          const open = yield* recover(intentId, MutationOperation.Submit)
          const tooEarly = yield* Effect.flip(recover(intentId, MutationOperation.Submit))
          yield* TestClock.adjust(1_000)
          const terminal = yield* recover(intentId, MutationOperation.Submit)
          return { open, terminal, tooEarly }
        }),
      ),
    )

    expect(result.open.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.tooEarly).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: '1970-01-01T00:00:02.100Z',
    })
    expect(result.terminal.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 2 })
  })

  test('timestamps evidence-less recovery failure after lookup I/O and enforces the next full delay', async () => {
    const harness = makeHarness({
      lookupFailureOnceAfterMs: 400,
      lookupOrder: brokerOrder(OrderStatus.Filled),
    })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* TestClock.adjust(1_100)
          const recovery = yield* recover(intentId, MutationOperation.Submit).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          yield* TestClock.adjust(400)
          const unknown = yield* Fiber.join(recovery)
          yield* TestClock.adjust(999)
          const tooEarly = yield* Effect.flip(recover(intentId, MutationOperation.Submit))
          const callsBeforeFullDelay = harness.calls()
          yield* TestClock.adjust(1)
          const terminal = yield* recover(intentId, MutationOperation.Submit)
          return { callsBeforeFullDelay, terminal, tooEarly, unknown }
        }),
      ),
    )

    expect(result.unknown).toMatchObject({
      eventType: MutationEventType.RecoveryUnknown,
      occurredAt: '1970-01-01T00:00:01.500Z',
    })
    expect(result.tooEarly).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: '1970-01-01T00:00:02.500Z',
    })
    expect(result.callsBeforeFullDelay).toEqual({ submit: 1, cancel: 0, lookup: 1 })
    expect(result.terminal.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 2 })
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
    })
  })

  test('retains an accepted broker order identity after a 404 and allows later terminal recovery', async () => {
    const harness = makeHarness({
      notFoundOnce: true,
      lookupOrder: brokerOrder(OrderStatus.Filled),
    })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* TestClock.adjust(1_100)
          const notFound = yield* recover(intentId, MutationOperation.Submit)
          const afterNotFound = harness.intent()
          yield* TestClock.adjust(1_000)
          const terminal = yield* recover(intentId, MutationOperation.Submit)
          return { afterNotFound, notFound, terminal }
        }),
      ),
    )

    expect(result.notFound).toMatchObject({
      eventType: MutationEventType.RecoveryNotFound,
      brokerOrderId: orderId,
    })
    expect(result.afterNotFound).toMatchObject({ state: IntentState.Acknowledged })
    expect(result.terminal).toMatchObject({
      eventType: MutationEventType.RecoveryFound,
      brokerOrderId: orderId,
    })
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Filled,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 2 })
  })

  test('recovers a durable cancellation before allowing submit history to resolve', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* cancel(intentId, 1_000)
          yield* TestClock.adjust(1_100)
          const blockedSubmit = yield* Effect.flip(recover(intentId, MutationOperation.Submit))
          yield* TestClock.adjust(1_000)
          const canceled = yield* recover(intentId, MutationOperation.Cancel)
          const submitReplay = yield* recover(intentId, MutationOperation.Submit)
          return { blockedSubmit, canceled, submitReplay }
        }),
      ),
    )

    expect(result.blockedSubmit).toMatchObject({
      failure: ExecutionFailure.InvalidState,
      message: 'submit recovery requires the durable cancellation to recover first',
    })
    expect(result.canceled).toMatchObject({
      eventType: MutationEventType.RecoveryFound,
      brokerOrderId: orderId,
    })
    expect(result.submitReplay.eventType).toBe(MutationEventType.SubmitAccepted)
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Canceled,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 1 })
  })

  test('keeps an accepted intent acknowledged when lookup returns a different broker order', async () => {
    const otherOrderId = 'f93d3f58-0e70-4cd2-a9e1-2fcb89d76f74'
    const harness = makeHarness({
      lookupOrder: { ...brokerOrder(OrderStatus.Filled), brokerOrderId: otherOrderId },
    })
    const observed = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* TestClock.adjust(1_100)
          return yield* recover(intentId, MutationOperation.Submit)
        }),
      ),
    )

    expect(observed).toMatchObject({
      eventType: MutationEventType.RecoveryUnknown,
      brokerOrderId: orderId,
    })
    expect(harness.intent()).toMatchObject({ state: IntentState.Acknowledged })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 1 })
  })

  test.each([MutationOperation.Submit, MutationOperation.Cancel])(
    'rejects a %s replay whose committed consistency delay changes',
    async (operation) => {
      const harness = makeHarness()
      const result = await Effect.runPromise(
        harness.provide(
          Effect.gen(function* () {
            yield* submit(intentId, 1_000)
            if (operation === MutationOperation.Cancel) yield* cancel(intentId, 1_000)
            return yield* Effect.exit(
              operation === MutationOperation.Cancel ? cancel(intentId, 1_001) : submit(intentId, 1_001),
            )
          }),
        ),
      )

      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        expect(Cause.pretty(result.cause)).toContain('mutation identity was reused with different request content')
      }
      expect(harness.calls()).toEqual({ submit: 1, cancel: operation === MutationOperation.Cancel ? 1 : 0, lookup: 0 })
    },
  )

  test('records a canceled LIMIT partial fill without changing the submitted quantity', async () => {
    const harness = makeHarness({
      submittedOrder: { ...brokerOrder(OrderStatus.Canceled), filledQuantityAtoms: '500000000' },
    })

    const result = await Effect.runPromise(harness.provide(submit(intentId, 1_000)))

    expect(result).toMatchObject({
      eventType: MutationEventType.SubmitAccepted,
      brokerOrderId: orderId,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Terminal)
  })

  test('records a deterministic pre-transmit denial as terminal without recovery or containment', async () => {
    const harness = makeHarness({
      submitError: new BrokerMutationError({
        operation: MutationOperation.Submit,
        failure: MutationFailure.InvalidRequest,
        outcome: MutationOutcome.Known,
        message: 'fresh quote crossed the durable order bound before transmission',
        cause: { tag: 'ExpiredRiskDecision' },
      }),
    })

    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const denied = yield* submit(intentId, 1_000)
          const replay = yield* recover(intentId, MutationOperation.Submit)
          return { denied, replay }
        }),
      ),
    )

    expect(result.denied.eventType).toBe(MutationEventType.SubmitDenied)
    expect(result.denied.denialReason).toBe(SubmissionDenialReason.ExpiredRiskDecision)
    expect(result.replay).toEqual(result.denied)
    expect(harness.intent()).toMatchObject({
      state: IntentState.Terminal,
      terminalOutcome: TerminalOutcome.Rejected,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })

  test('cancels and closes a zero-fill mismatched accepted order by its broker ID', async () => {
    const harness = makeHarness({
      lookupOrder: { ...brokerOrder(OrderStatus.Canceled), symbol: 'NVDA' },
      submitError: mismatchedSubmissionError(),
    })

    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const unknown = yield* submit(intentId, 1_000)
          const canceled = yield* cancel(intentId, 1_000)
          yield* TestClock.adjust(3_000)
          const found = yield* recover(intentId, MutationOperation.Cancel)
          return { unknown, canceled, found }
        }),
      ),
    )

    expect(result.unknown).toMatchObject({
      eventType: MutationEventType.SubmitUnknown,
      brokerOrderId: orderId,
    })
    expect(result.canceled.eventType).toBe(MutationEventType.CancelAccepted)
    expect(result.found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 1 })
    expect(harness.state()).toBe(IntentState.Terminal)
    expect(harness.retainedOrders()).toEqual([])
  })

  test('keeps a partially filled mismatched order UNKNOWN after cancellation', async () => {
    const harness = makeHarness({
      lookupOrder: {
        ...brokerOrder(OrderStatus.Canceled),
        symbol: 'NVDA',
        filledQuantityAtoms: '1000',
      },
      submitError: mismatchedSubmissionError(),
    })

    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* cancel(intentId, 1_000)
          yield* TestClock.adjust(3_000)
          return yield* recover(intentId, MutationOperation.Cancel)
        }),
      ),
    )

    expect(result.eventType).toBe(MutationEventType.RecoveryUnknown)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 1 })
    expect(harness.state()).toBe(IntentState.Unknown)
  })

  test('makes no broker call or durable start when the writer fence is already lost', async () => {
    const harness = makeHarness({ lostFence: true })
    const failure = await Effect.runPromise(harness.provide(Effect.flip(submit(intentId, 1_000))))

    expect(failure).toBeInstanceOf(WriterFenceError)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Approved)
  })

  test('maps exhausted TX 3 writer fence failure after transport to unknownOutcome and leaves SUBMIT_STARTED for lookup', async () => {
    const harness = makeHarness()
    const busy = new WriterFenceError({
      failure: 'busy',
      operation: 'transaction',
      message: 'a competing writer held TX 3 after transport',
    })
    let tx3Attempts = 0
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const fiber = yield* submit(intentId, 1_000).pipe(
            Effect.provideService(WriterFence, {
              check: Effect.void,
              transaction: () =>
                Effect.sync(() => {
                  tx3Attempts += 1
                }).pipe(Effect.andThen(Effect.fail(busy))),
            }),
            Effect.flip,
            Effect.forkChild({ startImmediately: true }),
          )
          for (const delay of [25, 50, 100, 200, 400, 800]) {
            yield* TestClock.adjust(delay)
          }
          const failure = yield* Fiber.join(fiber)
          const replay = yield* submit(intentId, 1_000)
          return { failure, replay }
        }),
      ),
    )
    expect(tx3Attempts).toBe(7)
    expect(result.failure).toBeInstanceOf(BrokerMutationError)
    expect(result.failure).toMatchObject({
      failure: MutationFailure.Unknown,
      outcome: MutationOutcome.Unknown,
    })
    expect(result.replay.eventType).toBe(MutationEventType.SubmitStarted)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.IoStarted)
  })

  test('defers submit recovery until an active submit lease expires even after consistencyDelayMs elapses', async () => {
    const harness = makeHarness()
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    let activeLease: string | undefined = leaseExpiresAt
    const leasedMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(activeLease),
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* leasedMutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          // Advance past 1_000ms consistencyDelayMs while the 35s submit lease is still active.
          yield* TestClock.adjust(2_000)
          const fenced = yield* recover(intentId, MutationOperation.Submit).pipe(
            Effect.provideService(MutationStore, leasedMutations),
            Effect.flip,
          )
          // Advance to lease expiry; recovery proceeds and converges cleanly.
          yield* TestClock.adjust(33_000)
          const recovered = yield* recover(intentId, MutationOperation.Submit).pipe(
            Effect.provideService(MutationStore, leasedMutations),
          )
          return { fenced, recovered }
        }),
      ),
    )

    expect(result.fenced).toBeInstanceOf(ExecutionError)
    expect(result.fenced).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: leaseExpiresAt,
    })
    expect(result.recovered.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 1 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('maps an atomic active-lease conflict inside markInterruptedStart WriterFence to RecoveryTooEarly without broker lookup', async () => {
    const harness = makeHarness()
    const expiredLeaseAt = '1970-01-01T00:00:01.000Z'
    const renewedLeaseAt = '1970-01-01T00:00:37.000Z'
    let receivedRequireExpiredFlag = false
    const racingMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(expiredLeaseAt),
      submitUnknown: (_intentId, _requestHash, _occurredAt, _evidence, _brokerOrderId, options) => {
        receivedRequireExpiredFlag = options?.requireExpiredSubmitLease === true
        return Effect.fail(
          new MutationStoreError({
            operation: 'record-submit',
            failure: 'conflict',
            message: `active in-flight submit lease prevents marking submission unknown before ${renewedLeaseAt}`,
            activeSubmitLeaseExpiresAt: renewedLeaseAt,
          }),
        )
      },
    }
    const failure = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          yield* TestClock.adjust(2_000)
          return yield* recover(intentId, MutationOperation.Submit).pipe(
            Effect.provideService(MutationStore, racingMutations),
            Effect.flip,
          )
        }),
      ),
    )

    expect(receivedRequireExpiredFlag).toBe(true)
    expect(failure).toBeInstanceOf(ExecutionError)
    expect(failure).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: renewedLeaseAt,
    })
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.IoStarted)
  })

  test('allowPositiveLeaseRecovery resolves exact broker matches during an active submit lease while still deferring NotFound', async () => {
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    const harness = makeHarness({ notFoundOnce: true, lookupOrder: brokerOrder(OrderStatus.Filled) })
    let submitUnknownCalls = 0
    const leasedMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitUnknown: (...args) => {
        submitUnknownCalls += 1
        return harness.mutations.submitUnknown(...args)
      },
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          // Past 1s consistencyDelayMs, still 33s before lease expiry.
          yield* TestClock.adjust(2_000)
          // First broker lookup returns NotFound: must still defer RecoveryTooEarly with zero SUBMIT_UNKNOWN writes.
          const deferredOnNotFound = yield* recover(intentId, MutationOperation.Submit, {
            allowPositiveLeaseRecovery: true,
          }).pipe(Effect.provideService(MutationStore, leasedMutations), Effect.flip)
          const writesAfterNotFound = submitUnknownCalls
          // Second broker lookup returns exact matching Filled order: resolves immediately to RECOVERY_FOUND.
          const resolvedOnFound = yield* recover(intentId, MutationOperation.Submit, {
            allowPositiveLeaseRecovery: true,
          }).pipe(Effect.provideService(MutationStore, leasedMutations))
          return { deferredOnNotFound, writesAfterNotFound, resolvedOnFound }
        }),
      ),
    )

    expect(result.deferredOnNotFound).toBeInstanceOf(ExecutionError)
    expect(result.deferredOnNotFound).toMatchObject({
      failure: ExecutionFailure.RecoveryTooEarly,
      eligibleAt: leaseExpiresAt,
    })
    expect(result.writesAfterNotFound).toBe(0)
    expect(result.resolvedOnFound.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.resolvedOnFound.brokerOrderId).toBe(orderId)
    expect(harness.state()).toBe(IntentState.Terminal)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 2 })
  })

  test('late TX 3 submitAccepted replays cleanly when positive lease recovery already recorded matching RECOVERY_FOUND', async () => {
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled) })
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    const leasedMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitAccepted: (...args) =>
        harness.mutations.latest(args[0], MutationOperation.Submit).pipe(
          Effect.flatMap((current) =>
            current?.eventType === MutationEventType.RecoveryFound
              ? Effect.fail(
                  new MutationStoreError({
                    operation: 'record-submit',
                    failure: 'conflict',
                    message: 'invalid mutation transition from RECOVERY_FOUND to SUBMIT_ACCEPTED',
                  }),
                )
              : harness.mutations.submitAccepted(...args),
          ),
        ),
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const broker = yield* BrokerMutation
          return yield* submit(intentId, 1_000).pipe(
            Effect.provideService(MutationStore, leasedMutations),
            Effect.provideService(BrokerMutation, {
              ...broker,
              submit: (submitted) =>
                Effect.gen(function* () {
                  const receipt = yield* broker.submit(submitted)
                  yield* TestClock.adjust(2_000)
                  // Simulate restricted CloseOnly positive-lease recovery resolving before TX 3 runs.
                  yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
                    Effect.provideService(MutationStore, leasedMutations),
                  )
                  return receipt
                }),
            }),
          )
        }),
      ),
    )

    expect(result.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.brokerOrderId).toBe(orderId)
    expect(harness.state()).toBe(IntentState.Terminal)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 1 })
  })

  test.each([
    {
      name: 'ACKNOWLEDGED open order',
      acceptedOrder: brokerOrder(OrderStatus.Accepted, '1970-01-01T00:00:01.000Z'),
      lookupOrder: brokerOrder(OrderStatus.Accepted, '1970-01-01T00:00:02.000Z'),
      terminalOutcome: undefined,
      expectedEvent: MutationEventType.SubmitAccepted,
      expectedState: IntentState.Acknowledged,
      expectedRecoveryFoundCalls: 0,
    },
    {
      name: 'TERMINAL FILLED order',
      acceptedOrder: brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:01.000Z'),
      lookupOrder: brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:02.000Z'),
      terminalOutcome: TerminalOutcome.Filled,
      expectedEvent: MutationEventType.SubmitAccepted,
      expectedState: IntentState.Terminal,
      expectedRecoveryFoundCalls: 0,
    },
    {
      name: 'ACKNOWLEDGED submit followed by FILLED broker lookup advances to TERMINAL',
      acceptedOrder: brokerOrder(OrderStatus.Accepted, '1970-01-01T00:00:01.000Z'),
      lookupOrder: brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:02.000Z'),
      terminalOutcome: undefined,
      expectedEvent: MutationEventType.RecoveryFound,
      expectedState: IntentState.Terminal,
      expectedRecoveryFoundCalls: 1,
    },
  ])(
    'allowPositiveLeaseRecovery handles concurrent TX 3 SUBMIT_ACCEPTED ($name) without conflict',
    async ({
      acceptedOrder,
      lookupOrder,
      terminalOutcome,
      expectedEvent,
      expectedState,
      expectedRecoveryFoundCalls,
    }) => {
      const harness = makeHarness({ lookupOrder })
      const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
      let recoveryFoundCalls = 0
      const racingMutations: MutationStoreShape = {
        ...harness.mutations,
        readSubmitLease: () => Effect.succeed(leaseExpiresAt),
        submitUnknown: (id, reqHash) =>
          // Simulate TX 3 committing SUBMIT_ACCEPTED between orderByClientId and markInterruptedStart.
          harness.mutations
            .submitAccepted(id, reqHash, acceptedOrder, evidence(200, '1970-01-01T00:00:01.000Z'), terminalOutcome)
            .pipe(
              Effect.andThen(
                Effect.fail(
                  new MutationStoreError({
                    operation: 'record-submit',
                    failure: 'conflict',
                    message: 'invalid mutation transition from SUBMIT_ACCEPTED to SUBMIT_UNKNOWN',
                  }),
                ),
              ),
            ),
        recoveryFound: (...args) => {
          recoveryFoundCalls += 1
          return harness.mutations.recoveryFound(...args)
        },
      }
      const result = await Effect.runPromise(
        harness.provide(
          Effect.gen(function* () {
            const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
            yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
            yield* TestClock.adjust(2_000)
            return yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
              Effect.provideService(MutationStore, racingMutations),
            )
          }),
        ),
      )

      expect(result.eventType).toBe(expectedEvent)
      expect(result.brokerOrderId).toBe(orderId)
      expect(harness.state()).toBe(expectedState)
      expect(recoveryFoundCalls).toBe(expectedRecoveryFoundCalls)
    },
  )

  test('allowPositiveLeaseRecovery fails closed if concurrent TX 3 SUBMIT_ACCEPTED recorded a different brokerOrderId', async () => {
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:02.000Z') })
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    const mismatchedOrder = {
      ...brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:01.000Z'),
      brokerOrderId: '99999999-9999-4999-8999-999999999999',
    }
    let recoveryFoundCalls = 0
    const racingMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitUnknown: (id, reqHash) =>
        harness.mutations
          .submitAccepted(
            id,
            reqHash,
            mismatchedOrder,
            evidence(200, '1970-01-01T00:00:01.000Z'),
            TerminalOutcome.Filled,
          )
          .pipe(
            Effect.andThen(
              Effect.fail(
                new MutationStoreError({
                  operation: 'record-submit',
                  failure: 'conflict',
                  message: 'invalid mutation transition from SUBMIT_ACCEPTED to SUBMIT_UNKNOWN',
                }),
              ),
            ),
          ),
      recoveryFound: (...args) => {
        recoveryFoundCalls += 1
        return harness.mutations.recoveryFound(...args)
      },
    }
    const failure = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          yield* TestClock.adjust(2_000)
          return yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
            Effect.provideService(MutationStore, racingMutations),
            Effect.flip,
          )
        }),
      ),
    )

    expect(failure).toBeInstanceOf(ExecutionError)
    expect(failure).toMatchObject({
      failure: ExecutionFailure.InvalidState,
      message: 'concurrent submit resolution recorded a different broker order identity',
    })
    expect(recoveryFoundCalls).toBe(0)
  })

  test('allowPositiveLeaseRecovery returns cleanly when a sibling recovery already committed TERMINAL RECOVERY_FOUND', async () => {
    const filledOrder = brokerOrder(OrderStatus.Filled, '1970-01-01T00:00:02.000Z')
    const harness = makeHarness({ lookupOrder: filledOrder })
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    let recoveryFoundCalls = 0
    const racingMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitUnknown: (id, reqHash, occurredAt) =>
        // Simulate a sibling CloseOnly recovery writing SUBMIT_UNKNOWN -> RECOVERY_FOUND(TERMINAL/FILLED)
        // with a different requestId before this fiber reaches markInterruptedStart.
        harness.mutations.submitUnknown(id, reqHash, occurredAt).pipe(
          Effect.andThen(
            harness.mutations.recoveryFound(
              id,
              MutationOperation.Submit,
              reqHash,
              orderId,
              {
                ...evidence(200, '1970-01-01T00:00:02.000Z'),
                requestId: 'sibling-recovery-request-id',
              },
              TerminalOutcome.Filled,
              filledOrder,
            ),
          ),
          Effect.andThen(
            Effect.fail(
              new MutationStoreError({
                operation: 'record-submit',
                failure: 'conflict',
                message: 'invalid mutation transition from RECOVERY_FOUND to SUBMIT_UNKNOWN',
              }),
            ),
          ),
        ),
      recoveryFound: () => {
        recoveryFoundCalls += 1
        return Effect.fail(
          new MutationStoreError({
            operation: 'record-recovery',
            failure: 'conflict',
            message: 'mutation outcome does not match the current durable intent state',
          }),
        )
      },
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          yield* TestClock.adjust(2_000)
          return yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
            Effect.provideService(MutationStore, racingMutations),
          )
        }),
      ),
    )

    expect(result.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.brokerOrderId).toBe(orderId)
    expect(result.requestId).toBe('sibling-recovery-request-id')
    expect(harness.state()).toBe(IntentState.Terminal)
    expect(recoveryFoundCalls).toBe(0)
  })

  test('allowPositiveLeaseRecovery commits SUBMIT_UNKNOWN and RECOVERY_FOUND inside one WriterFence transaction', async () => {
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled) })
    let fenceDepth = 0
    let fenceTransactions = 0
    const writeDepths: number[] = []
    const countingFence = {
      check: Effect.void,
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            fenceTransactions += 1
            fenceDepth += 1
          }),
          () => effect,
          () =>
            Effect.sync(() => {
              fenceDepth -= 1
            }),
        ),
    }
    const leasedMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitUnknown: (...args) =>
        Effect.sync(() => {
          writeDepths.push(fenceDepth)
        }).pipe(Effect.andThen(harness.mutations.submitUnknown(...args))),
      recoveryFound: (...args) =>
        Effect.sync(() => {
          writeDepths.push(fenceDepth)
        }).pipe(Effect.andThen(harness.mutations.recoveryFound(...args))),
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          yield* TestClock.adjust(2_000)
          return yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
            Effect.provideService(MutationStore, leasedMutations),
            Effect.provideService(WriterFence, countingFence),
          )
        }),
      ),
    )

    expect(result.eventType).toBe(MutationEventType.RecoveryFound)
    expect(fenceTransactions).toBe(1)
    expect(writeDepths).toEqual([1, 1])
    expect(harness.state()).toBe(IntentState.Terminal)
  })

  test('late TX 3 submitUnknown timeout replays cleanly when positive lease recovery already recorded matching RECOVERY_FOUND', async () => {
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled) })
    const leaseExpiresAt = '1970-01-01T00:00:35.000Z'
    const leasedMutations: MutationStoreShape = {
      ...harness.mutations,
      readSubmitLease: () => Effect.succeed(leaseExpiresAt),
      submitUnknown: (...args) =>
        harness.mutations.latest(args[0], MutationOperation.Submit).pipe(
          Effect.flatMap((current) =>
            current?.eventType === MutationEventType.RecoveryFound
              ? Effect.fail(
                  new MutationStoreError({
                    operation: 'record-submit',
                    failure: 'conflict',
                    message: 'invalid mutation transition from RECOVERY_FOUND to SUBMIT_UNKNOWN',
                  }),
                )
              : harness.mutations.submitUnknown(...args),
          ),
        ),
    }
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const broker = yield* BrokerMutation
          return yield* submit(intentId, 1_000).pipe(
            Effect.provideService(MutationStore, leasedMutations),
            Effect.provideService(BrokerMutation, {
              ...broker,
              submit: () =>
                Effect.gen(function* () {
                  yield* TestClock.adjust(2_000)
                  // Simulate restricted CloseOnly positive-lease recovery committing RECOVERY_FOUND while POST is in flight.
                  yield* recover(intentId, MutationOperation.Submit, { allowPositiveLeaseRecovery: true }).pipe(
                    Effect.provideService(MutationStore, leasedMutations),
                    Effect.provideService(IntentStore, harness.intentStore),
                    Effect.provideService(BrokerRead, harness.read),
                    Effect.orDie,
                  )
                  // Original POST then times out without a brokerOrderId -> TX 3 attempts submitUnknown.
                  return yield* unknownOutcome({
                    operation: MutationOperation.Submit,
                    message: 'late POST timed out after positive lease recovery',
                  })
                }),
            }),
          )
        }),
      ),
    )

    expect(result.eventType).toBe(MutationEventType.RecoveryFound)
    expect(result.brokerOrderId).toBe(orderId)
    expect(harness.state()).toBe(IntentState.Terminal)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 1 })
  })

  test('recovers an ambiguous POST through verified read lookup after the committed delay', async () => {
    const harness = makeHarness({ notFoundOnce: true, unknownSubmit: true })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const unknown = yield* submit(intentId, 1_000)
          const tooEarly = yield* Effect.flip(recover(intentId, MutationOperation.Submit))
          yield* TestClock.adjust(1_000)
          const notFound = yield* recover(intentId, MutationOperation.Submit)
          yield* TestClock.adjust(1_000)
          const found = yield* recover(intentId, MutationOperation.Submit)
          return { found, notFound, tooEarly, unknown }
        }),
      ),
    )

    expect(result.unknown.eventType).toBe(MutationEventType.SubmitUnknown)
    expect(result.tooEarly).toBeInstanceOf(ExecutionError)
    expect(result.tooEarly).toMatchObject({ failure: ExecutionFailure.RecoveryTooEarly })
    expect(result.notFound.eventType).toBe(MutationEventType.RecoveryNotFound)
    expect(result.found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 2 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test.each([MutationOperation.Submit, MutationOperation.Cancel])(
    'invalidates cached history when lookup-only %s recovery advances and retains the new poll on replay',
    async (operation) => {
      const harness = makeHarness()
      const orders: Order[] = []
      const observe = <A>(value: (at: string) => A) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            const at = utcInstantFromEpochMillis(now)
            return { value: value(at), evidence: evidence(200, at) }
          }),
        )
      const fresh: BrokerReadShape = {
        ...harness.read,
        orderByClientId: (clientOrderId) =>
          harness.read.orderByClientId(clientOrderId).pipe(
            Effect.map((result) => {
              const { observedAt: _observedAt, ...material } = result.value
              return {
                ...result,
                evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) },
              }
            }),
          ),
        account: observe(
          (observedAt): Account => ({
            cryptoStatus: null,
            cryptoFeeTier: null,
            cashReportingQuantumMicros: '1' as const,
            nonMarginableBuyingPowerMicros: null,

            id: accountId,
            status: AccountStatus.Active,
            currency: 'USD',
            cashMicros: '1000000000',
            equityMicros: '1000000000',
            lastEquityMicros: '1000000000',
            buyingPowerMicros: '1000000000',
            accountBlocked: false,
            tradingBlocked: false,
            tradeSuspendedByUser: false,
            observedAt,
          }),
        ),
        positions: observe(() => []),
        accountConfiguration: observe((observedAt) => ({
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: 'a'.repeat(64),
          fractionalTrading: true,
          normalizedResponseHash: 'b'.repeat(64),
          observedAt,
        })),
        orders: () => observe(() => [...orders]),
        fillActivities: () => observe(() => ({ items: [] })),
        feeActivities: () => observe(() => ({ items: [] })),
      }
      await Effect.runPromise(
        harness.provideRecovery(
          Effect.gen(function* () {
            const captureBrokerObservation = yield* makeBrokerObservationCapture()
            let available = true
            let snapshot = yield* captureBrokerObservation(
              fresh,
              { generation: 1, startedAt: yield* currentUtcInstant },
              30_000,
            )
            const observed = Effect.suspend(() =>
              available ? Effect.succeed(snapshot) : Effect.fail(observationUnavailable('invalidated')),
            )
            const cached = yield* makeProjectedBrokerRead(fresh).pipe(
              Effect.provideService(BrokerObservations, {
                read: observed,
                readForReconciliation: observed.pipe(
                  Effect.map((observation) => ({ observation, complete: Effect.void })),
                ),
                readState: observed,
                readForSubmit: () => observed,
                invalidate: Effect.sync(() => {
                  available = false
                }),
              }),
            )
            const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
            yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, initialTime)
            if (operation === MutationOperation.Submit) {
              yield* harness.mutations.submitUnknown(intentId, requestHash, initialTime)
            } else {
              yield* harness.mutations.submitAccepted(
                intentId,
                requestHash,
                brokerOrder(OrderStatus.Accepted, initialTime),
                evidence(200, initialTime),
              )
              yield* harness.mutations.beginCancel(
                intentId,
                Result.getOrThrow(prepareCancel(orderId)).requestHash,
                orderId,
                1_000,
                initialTime,
              )
              yield* harness.mutations.cancelUnknown(
                intentId,
                Result.getOrThrow(prepareCancel(orderId)).requestHash,
                orderId,
                initialTime,
              )
            }
            yield* TestClock.adjust(2_000)
            expect((yield* readStableBrokerSnapshot(cached, Effect.succeed(initialTime))).history.orders.rows).toEqual(
              [],
            )
            orders.push(
              brokerOrder(operation === MutationOperation.Submit ? OrderStatus.Accepted : OrderStatus.Canceled),
            )
            const found = yield* recover(intentId, operation).pipe(Effect.provideService(BrokerRead, cached))
            expect(found.eventType).toBe(MutationEventType.RecoveryFound)
            expect(Result.isFailure(yield* Effect.result(cached.account))).toBe(true)
            yield* TestClock.adjust(999)
            expect(Result.isFailure(yield* Effect.result(cached.account))).toBe(true)
            yield* TestClock.adjust(1)
            snapshot = yield* captureBrokerObservation(
              fresh,
              { generation: 3, startedAt: yield* currentUtcInstant },
              30_000,
            )
            available = true
            const published = yield* readStableBrokerSnapshot(cached, Effect.succeed(initialTime))
            expect(published.history.orders.rows[0]?.value.brokerOrderId).toBe(orderId)
            expect(published.history.orders.rows[0]?.value.status).toBe(orders[0]?.status)
            expect(published.history.orders.observedAt).toBe('1970-01-01T00:00:03.000Z')
            const replay = yield* recover(intentId, operation).pipe(Effect.provideService(BrokerRead, cached))
            expect(replay.eventId).toBe(found.eventId)
            expect(yield* readStableBrokerSnapshot(cached, Effect.succeed(initialTime))).toBe(published)
          }).pipe(Effect.scoped),
        ),
      )
      expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: operation === MutationOperation.Submit ? 2 : 1 })
    },
  )

  test.each([
    {
      name: 'terminal SUBMIT_ACCEPTED recovery with versioned order preserves cached history',
      initialStatus: OrderStatus.Filled,
      recoveryStatus: OrderStatus.Filled,
      includeUpdatedAt: true,
      includeChildWithoutUpdatedAt: false,
      preservesCache: true,
    },
    {
      name: 'non-terminal SUBMIT_ACCEPTED recovery still invalidates cached history',
      initialStatus: OrderStatus.Accepted,
      recoveryStatus: OrderStatus.Accepted,
      includeUpdatedAt: true,
      includeChildWithoutUpdatedAt: false,
      preservesCache: false,
    },
    {
      name: 'terminal SUBMIT_ACCEPTED recovery missing updatedAt still invalidates cached history',
      initialStatus: OrderStatus.Filled,
      recoveryStatus: OrderStatus.Filled,
      includeUpdatedAt: false,
      preservesCache: false,
    },
  ])('$name', async ({ initialStatus, recoveryStatus, includeUpdatedAt, preservesCache }) => {
    const initialTime = '1970-01-01T00:00:00.000Z'
    const baseOrder = brokerOrder(recoveryStatus, initialTime)
    const { updatedAt: _removedUpdatedAt, ...orderWithoutUpdatedAt } = baseOrder
    const lookupOrder: Order = includeUpdatedAt ? baseOrder : orderWithoutUpdatedAt
    const harness = makeHarness({ lookupOrder })
    let invalidations = 0
    let available = true
    const observe = <A>(value: (at: string) => A) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = utcInstantFromEpochMillis(now)
          return { value: value(at), evidence: evidence(200, at) }
        }),
      )
    const fresh: BrokerReadShape = {
      ...harness.read,
      orderByClientId: (clientOrderId) =>
        harness.read.orderByClientId(clientOrderId).pipe(
          Effect.map((result) => {
            const { observedAt: _observedAt, ...material } = result.value
            return {
              ...result,
              evidence: { ...result.evidence, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) },
            }
          }),
        ),
      account: observe(
        (observedAt): Account => ({
          cryptoStatus: null,
          cryptoFeeTier: null,
          cashReportingQuantumMicros: '1' as const,
          nonMarginableBuyingPowerMicros: null,
          id: accountId,
          status: AccountStatus.Active,
          currency: 'USD',
          cashMicros: '1000000000',
          equityMicros: '1000000000',
          lastEquityMicros: '1000000000',
          buyingPowerMicros: '1000000000',
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          observedAt,
        }),
      ),
      positions: observe(() => []),
      accountConfiguration: observe((observedAt) => ({
        schemaVersion: accountConfigurationObservationSchemaVersion,
        source: accountConfigurationObservationSource,
        requestHash: 'a'.repeat(64),
        fractionalTrading: true,
        normalizedResponseHash: 'b'.repeat(64),
        observedAt,
      })),
      orders: () => observe(() => [brokerOrder(initialStatus, initialTime)]),
      fillActivities: () =>
        observe(() => ({
          items:
            initialStatus === OrderStatus.Filled
              ? [
                  {
                    accountId,
                    activityId: 'fill-1',
                    cumulativeQuantityAtoms: intent.quantityAtoms,
                    leavesQuantityAtoms: '0',
                    priceAtoms: intent.limitPriceMicros + '000',
                    quantityAtoms: intent.quantityAtoms,
                    side: BrokerSide.Buy,
                    symbol: intent.symbol,
                    transactionTime: initialTime,
                    brokerOrderId: orderId,
                    type: TradeActivityType.Fill,
                    orderStatus: OrderStatus.Filled,
                  },
                ]
              : [],
        })),
      feeActivities: () => observe(() => ({ items: [] })),
    }
    await Effect.runPromise(
      harness.provideRecovery(
        Effect.gen(function* () {
          const captureBrokerObservation = yield* makeBrokerObservationCapture()
          const snapshot = yield* captureBrokerObservation(
            fresh,
            { generation: 1, startedAt: yield* currentUtcInstant },
            30_000,
          )
          const observed = Effect.suspend(() =>
            available ? Effect.succeed(snapshot) : Effect.fail(observationUnavailable('invalidated')),
          )
          const cached = yield* makeProjectedBrokerRead(fresh).pipe(
            Effect.provideService(BrokerObservations, {
              read: observed,
              readForReconciliation: observed.pipe(
                Effect.map((observation) => ({ observation, complete: Effect.void })),
              ),
              readState: observed,
              readForSubmit: () => observed,
              invalidate: Effect.sync(() => {
                invalidations += 1
                available = false
              }),
            }),
          )
          const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, initialTime)
          yield* harness.mutations.submitAccepted(
            intentId,
            requestHash,
            brokerOrder(OrderStatus.Accepted, initialTime),
            evidence(200, initialTime),
          )
          yield* TestClock.adjust(1_000)
          const found = yield* recover(intentId, MutationOperation.Submit).pipe(
            Effect.provideService(BrokerRead, cached),
          )
          expect(found.eventType).toBe(MutationEventType.RecoveryFound)
          expect(invalidations > 0).toBe(!preservesCache)
          expect(Result.isSuccess(yield* Effect.result(cached.account))).toBe(preservesCache)
        }).pipe(Effect.scoped),
      ),
    )
  })

  test('recovers SUBMIT_UNKNOWN through verified read capability after mutation authority is removed', async () => {
    const harness = makeHarness({ lookupOrder: brokerOrder(OrderStatus.Filled) })
    const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
    const { found, unknown } = await Effect.runPromise(
      harness.provideRecovery(
        Effect.gen(function* () {
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          const unknown = yield* harness.mutations.submitUnknown(intentId, requestHash, '1970-01-01T00:00:00.000Z')
          yield* TestClock.adjust(1_000)
          const found = yield* recover(intentId, MutationOperation.Submit)
          return { found, unknown }
        }),
      ),
    )
    const replay = await Effect.runPromise(harness.provideRecovery(recover(intentId, MutationOperation.Submit)))

    expect(unknown.eventType).toBe(MutationEventType.SubmitUnknown)
    expect(found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(replay.eventId).toBe(found.eventId)
    expect(harness.lookupClientOrderId()).toBe(intent.clientOrderId)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 1 })
  })

  test('recovers CANCEL_UNKNOWN through verified read capability after mutation authority is removed', async () => {
    const harness = makeHarness()
    const requestHash = Result.getOrThrow(canonicalHashV1Result(encodedRequest(intent)))
    const { found, unknown } = await Effect.runPromise(
      harness.provideRecovery(
        Effect.gen(function* () {
          yield* harness.mutations.beginSubmit(intentId, requestHash, 1_000, '1970-01-01T00:00:00.000Z')
          yield* harness.mutations.submitAccepted(
            intentId,
            requestHash,
            brokerOrder(OrderStatus.Accepted, '1970-01-01T00:00:00.100Z'),
            evidence(200, '1970-01-01T00:00:00.100Z'),
          )
          yield* harness.mutations.beginCancel(
            intentId,
            Result.getOrThrow(prepareCancel(orderId)).requestHash,
            orderId,
            1_000,
            '1970-01-01T00:00:00.200Z',
          )
          const unknown = yield* harness.mutations.cancelUnknown(
            intentId,
            Result.getOrThrow(prepareCancel(orderId)).requestHash,
            orderId,
            '1970-01-01T00:00:00.200Z',
          )
          yield* TestClock.adjust(1_200)
          const found = yield* recover(intentId, MutationOperation.Cancel)
          return { found, unknown }
        }),
      ),
    )
    const replay = await Effect.runPromise(harness.provideRecovery(recover(intentId, MutationOperation.Cancel)))

    expect(unknown.eventType).toBe(MutationEventType.CancelUnknown)
    expect(found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(replay.eventId).toBe(found.eventId)
    expect(harness.lookupClientOrderId()).toBe(intent.clientOrderId)
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 1 })
  })

  test('recovers an injected post-send crash by lookup without resubmitting', async () => {
    const harness = makeHarness({ crashAfterSubmit: true })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          const crashed = yield* Effect.exit(submit(intentId, 1_000))
          yield* TestClock.adjust(1_000)
          const found = yield* recover(intentId, MutationOperation.Submit)
          return { crashed, found }
        }),
      ),
    )

    expect(Exit.isFailure(result.crashed)).toBe(true)
    expect(result.found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 1 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('cancels only the identified order and resolves terminal state through lookup', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          const accepted = yield* cancel(intentId, 1_000)
          yield* TestClock.adjust(3_000)
          const found = yield* recover(intentId, MutationOperation.Cancel)
          return { accepted, found }
        }),
      ),
    )

    expect(result.accepted.eventType).toBe(MutationEventType.CancelAccepted)
    expect(result.found.eventType).toBe(MutationEventType.RecoveryFound)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 1 })
    expect(harness.state()).toBe(IntentState.Terminal)
  })

  test('forwards expired-entry admission and never transmits after its fenced rejection', async () => {
    const harness = makeHarness()
    const admission = {
      accountId,
      authorityGenerationHash: intent.authorityGenerationHash,
      authorityVersion: 2,
      intentId,
      clientOrderId: intent.clientOrderId,
      brokerOrderId: orderId,
      observedAt: '1970-01-01T00:00:00.000Z',
      validUntil: '1970-01-01T00:00:01.000Z',
    }
    const rejected = new MutationStoreError({
      operation: 'begin-cancel',
      failure: 'authority',
      message: 'expired-entry observation expired while waiting',
    })
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          const store = yield* MutationStore
          return yield* cancel(intentId, 1_000, admission).pipe(
            Effect.provideService(MutationStore, {
              ...store,
              beginCancel: (id, _requestHash, parentId, _delay, _occurredAt, supplied) => {
                expect([id, parentId, supplied]).toEqual([intentId, orderId, admission])
                return Effect.fail(rejected)
              },
            }),
            Effect.result,
          )
        }),
      ),
    )
    expect(result).toEqual(Result.fail(rejected))
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('cancels the exact identified order after its new-exposure risk decision expires', async () => {
    const harness = makeHarness()
    const result = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          yield* TestClock.adjust(600_000)
          return yield* cancel(intentId, 1_000)
        }),
      ),
    )

    expect(result).toMatchObject({
      eventType: MutationEventType.CancelAccepted,
      brokerOrderId: orderId,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 1, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('makes no DELETE call when the writer fence is lost after the durable submit', async () => {
    const harness = makeHarness({ lostFenceAfterSubmit: true })
    const failure = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          return yield* Effect.flip(cancel(intentId, 1_000))
        }),
      ),
    )

    expect(failure).toBeInstanceOf(WriterFenceError)
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Acknowledged)
  })

  test('rejects cancellation when no durable submitted order exists', async () => {
    const harness = makeHarness()
    const failure = await Effect.runPromise(harness.provide(Effect.flip(cancel(intentId, 1_000))))

    expect(failure).toBeInstanceOf(ExecutionError)
    expect(failure).toMatchObject({
      failure: ExecutionFailure.InvalidState,
      message: 'cancellation requires a positively identified broker order',
    })
    expect(harness.calls()).toEqual({ submit: 0, cancel: 0, lookup: 0 })
    expect(harness.state()).toBe(IntentState.Approved)
  })

  test('rejects cancellation when the durable submit belongs to a different intent identity', async () => {
    const harness = makeHarness()
    const otherIntentId = '0'.repeat(64)
    const failure = await Effect.runPromise(
      harness.provide(
        Effect.gen(function* () {
          yield* submit(intentId, 1_000)
          return yield* Effect.flip(cancel(otherIntentId, 1_000))
        }),
      ),
    )

    expect(failure).toBeInstanceOf(ExecutionError)
    expect(failure).toMatchObject({
      failure: ExecutionFailure.IntentNotFound,
      message: `intent ${otherIntentId} does not exist`,
    })
    expect(harness.calls()).toEqual({ submit: 1, cancel: 0, lookup: 0 })
  })
})
