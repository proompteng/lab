import { expect, test } from 'bun:test'
import { Effect, Exit, Layer, Result } from 'effect'
import fc from 'fast-check'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { CycleRunnerError } from '../cycle/runner/model'
import { CycleStoreError } from '../cycle/store/model'
import { OperationalError } from '../errors'
import {
  Authority,
  IntentState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  executionIntentSchemaVersion,
  type Intent,
} from '../execution/contracts'
import { legacyMutationEventSchemaVersion } from '../execution/legacy-wire'
import {
  MutationEventType,
  MutationStore,
  type MutationEvent,
  type MutationStoreShape,
} from '../execution/mutations/model'
import { continuousExecutionPolicy } from '../market-hours'
import { checkAsyncProperty, checkProperty } from '../testing/property-test-support'
import {
  boundExecutionCycleCloseWindow,
  resolveExecutionCycleCloseWindow,
  type ExecutionCycleCloseWindowFacts,
} from './execution-window'
import {
  decideExecutionPhaseCompletion,
  decideMutationIntentSettlement,
  decidePreparedCloseIntentAdmission,
  decidePreparedMutationIntentAdmission,
  decidePreparedMutationRecovery,
  type ExecutionIntentTerminalDisposition,
  type PreparedMutationIntentDecision,
} from './mutation-decisions'
import { executeMutationIntentWithExecutor, shouldRestrictMutationLoopFailure } from './mutation-interpreter'
import { inspectPreparedMutation, operationForMutationAction, type MutationAction } from './mutation-lifecycle'

const shaA = 'a'.repeat(64)
const shaB = 'b'.repeat(64)
const shaC = 'c'.repeat(64)

const baseEpochMs = Date.parse('2026-12-21T20:00:00.000Z')
const isoAtOffset = (offsetMs: number): string => new Date(baseEpochMs + offsetMs).toISOString()

const makeIntent = (state: IntentState, terminalOutcome?: TerminalOutcome): Intent => ({
  schemaVersion: executionIntentSchemaVersion,
  authorityGenerationHash: shaA,
  intentId: shaA,
  ...(state === IntentState.Planned ? {} : { riskDecisionId: shaB }),
  strategyName: 'jev',
  cycleId: shaB,
  decisionHash: shaC,
  policyHash: shaC,
  accountId: 'acct-1',
  clientOrderId: 'client-1',
  symbol: 'AAPL',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '10000000000',
  notionalLimitMicros: '1500000000',
  limitPriceMicros: '150000000',
  state,
  ...(state === IntentState.Terminal ? { terminalOutcome: terminalOutcome ?? TerminalOutcome.Filled } : {}),
  createdAt: '2026-12-21T15:00:00.000Z',
})

const allMutationEventTypes = Object.values(MutationEventType) as readonly MutationEventType[]
const allIntentStates = Object.values(IntentState) as readonly IntentState[]
const allMutationOperations = Object.values(MutationOperation) as readonly MutationOperation[]
const allMutationActions: readonly MutationAction[] = ['SUBMIT', 'CANCEL', 'RECOVER_SUBMIT', 'RECOVER_CANCEL']

const makeMutationEvent = (params: {
  readonly eventId?: string
  readonly intentId?: string
  readonly operation: MutationOperation
  readonly eventType: MutationEventType
  readonly brokerOrderId?: string
}): MutationEvent => ({
  schemaVersion: legacyMutationEventSchemaVersion,
  eventId: params.eventId ?? shaB,
  mutationId: shaC,
  intentId: params.intentId ?? shaA,
  sequence: 1,
  operation: params.operation,
  eventType: params.eventType,
  requestHash: shaC,
  consistencyDelayMs: 1_000,
  ...(params.brokerOrderId === undefined ? {} : { brokerOrderId: params.brokerOrderId }),
  occurredAt: '2026-12-21T15:00:00.000Z',
})

const makeMutationStoreLayer = (latestEvent: MutationEvent | undefined) => {
  const unexpected = () => Effect.die('unexpected MutationStore call in property test')
  const store: MutationStoreShape = {
    authorizeSubmit: unexpected,
    beginSubmit: unexpected,
    submitAccepted: unexpected,
    submitRejected: unexpected,
    submitDenied: unexpected,
    submitUnknown: unexpected,
    beginCancel: unexpected,
    cancelAccepted: unexpected,
    cancelUnknown: unexpected,
    recoveryFound: unexpected,
    recoveryNotFound: unexpected,
    recoveryUnknown: unexpected,
    latest: () => Effect.succeed(latestEvent),
  }
  return Layer.succeed(MutationStore, store)
}

test('property: resolveExecutionCycleCloseWindow preserves monotonic timestamps and bounded recovery leases', () => {
  const calendarSchemaArb = fc.constantFrom<ExecutionCycleCloseWindowFacts['executionCalendarSchemaVersion']>(
    'bayn.alpaca-market-calendar-observation.v2',
    'bayn.continuous-market-hours.v1',
  )

  checkProperty(
    'execution-close-window-invariants',
    fc.property(
      calendarSchemaArb,
      fc.integer({ min: -3_600_000, max: 3_600_000 }),
      fc.integer({ min: 0, max: 1_800_000 }),
      fc.integer({ min: 0, max: 1_800_000 }),
      fc.option(fc.integer({ min: -600_000, max: continuousExecutionPolicy.closeRecoveryMs * 2 }), { nil: null }),
      (calendarSchema, observedOffsetMs, sessionStartLeadMs, submitLeadMs, recoveryDeltaFromObservedMs) => {
        const executionCloseAt = isoAtOffset(0)
        const observedAt = isoAtOffset(observedOffsetMs)
        const recoveryExpiresAt =
          recoveryDeltaFromObservedMs === null ? null : isoAtOffset(observedOffsetMs + recoveryDeltaFromObservedMs)

        const result = resolveExecutionCycleCloseWindow({
          executionCalendarSchemaVersion: calendarSchema,
          observedAt,
          executionCloseAt,
          recoveryExpiresAt,
          sessionCloseStartLeadMs: sessionStartLeadMs,
          sessionCloseSubmitLeadMs: submitLeadMs,
        })

        const effectiveStartLeadMs =
          calendarSchema === 'bayn.continuous-market-hours.v1'
            ? continuousExecutionPolicy.closeRecoveryMs
            : sessionStartLeadMs
        const isRecovery = recoveryExpiresAt !== null && observedAt >= executionCloseAt
        const expectedValid =
          effectiveStartLeadMs > submitLeadMs &&
          (!isRecovery ||
            (submitLeadMs < continuousExecutionPolicy.closeRecoveryMs &&
              recoveryDeltaFromObservedMs !== null &&
              recoveryDeltaFromObservedMs > 0 &&
              recoveryDeltaFromObservedMs <= continuousExecutionPolicy.closeRecoveryMs))

        expect(Result.isSuccess(result)).toBe(expectedValid)

        if (Result.isSuccess(result)) {
          const { startAt, submitCutoffAt, expiresAt } = result.success
          expect(startAt < submitCutoffAt).toBe(true)
          expect(submitCutoffAt <= expiresAt).toBe(true)
          expect(Date.parse(expiresAt) - Date.parse(submitCutoffAt)).toBe(submitLeadMs)
          if (isRecovery) {
            expect(expiresAt > observedAt).toBe(true)
            expect(Date.parse(expiresAt) - Date.parse(observedAt)).toBeLessThanOrEqual(
              continuousExecutionPolicy.closeRecoveryMs,
            )
          } else {
            expect(expiresAt).toBe(executionCloseAt)
          }

          // boundExecutionCycleCloseWindow preserves exact submit lead duration.
          const boundedExpiresAt = isoAtOffset(observedOffsetMs + 120_000)
          const bounded = boundExecutionCycleCloseWindow(result.success, { expiresAt: boundedExpiresAt })
          expect(bounded.expiresAt).toBe(boundedExpiresAt)
          expect(Date.parse(bounded.expiresAt) - Date.parse(bounded.submitCutoffAt)).toBe(submitLeadMs)
        }
      },
    ),
    200,
  )
})

test('property: preparedMutationMachine and decidePreparedMutationRecovery never authorize double-submit and fail closed on conflicting durable evidence', () => {
  const optionalEventArb = fc.option(
    fc.record({
      operation: fc.constantFrom(...allMutationOperations),
      eventType: fc.constantFrom(...allMutationEventTypes),
      hasBrokerOrderId: fc.boolean(),
      matchingIntent: fc.boolean(),
    }),
    { nil: undefined },
  )

  checkProperty(
    'prepared-mutation-lifecycle-safety',
    fc.property(
      fc.constantFrom(...allIntentStates),
      optionalEventArb,
      optionalEventArb,
      fc.constantFrom(...allMutationActions),
      fc.constantFrom(...allMutationEventTypes),
      (intentState, submitSpec, cancelSpec, action, settleEventType) => {
        const intent = makeIntent(intentState)
        const submit =
          submitSpec === undefined
            ? undefined
            : makeMutationEvent({
                operation: submitSpec.operation,
                eventType: submitSpec.eventType,
                ...(submitSpec.hasBrokerOrderId ? { brokerOrderId: 'alpaca-order-1' } : {}),
              })
        const cancel =
          cancelSpec === undefined
            ? undefined
            : makeMutationEvent({
                operation: cancelSpec.operation,
                eventType: cancelSpec.eventType,
                ...(cancelSpec.hasBrokerOrderId ? { brokerOrderId: 'alpaca-order-1' } : {}),
              })

        const recovery = decidePreparedMutationRecovery(intent, submit, cancel)

        // Cancel-first safety: any valid durable Cancel event on a non-terminal intent must recover cancel first.
        if (cancel !== undefined) {
          if (cancel.operation !== MutationOperation.Cancel) {
            expect(Result.isFailure(recovery)).toBe(true)
          } else if (intentState === IntentState.Terminal && cancel.eventType === MutationEventType.RecoveryFound) {
            expect(Result.isSuccess(recovery)).toBe(true)
            if (Result.isSuccess(recovery)) expect(recovery.success._tag).toBe('NoRecovery')
          } else {
            expect(Result.isSuccess(recovery)).toBe(true)
            if (Result.isSuccess(recovery)) {
              expect(recovery.success._tag).toBe('Recover')
              if (recovery.success._tag === 'Recover') {
                expect(recovery.success.operation).toBe(MutationOperation.Cancel)
              }
            }
          }
        } else if (submit !== undefined && intentState !== IntentState.Terminal) {
          // On a non-terminal intent with ANY durable submit record, recovery can NEVER return NoRecovery (no double-submit).
          if (Result.isSuccess(recovery)) {
            expect(recovery.success._tag).not.toBe('NoRecovery')
          }
          // Accepted/found submit without brokerOrderId MUST fail closed.
          if (
            submit.operation === MutationOperation.Submit &&
            (submit.eventType === MutationEventType.SubmitAccepted ||
              submit.eventType === MutationEventType.RecoveryFound) &&
            submit.brokerOrderId === undefined
          ) {
            expect(Result.isFailure(recovery)).toBe(true)
          }
        }

        // DISPATCH safety: any matching durable reservation prevents fresh StartSubmit / StartCancel.
        const existing =
          submitSpec === undefined
            ? undefined
            : makeMutationEvent({
                intentId: submitSpec.matchingIntent ? shaA : shaB,
                operation: submitSpec.operation,
                eventType: submitSpec.eventType,
                ...(submitSpec.hasBrokerOrderId ? { brokerOrderId: 'alpaca-order-1' } : {}),
              })
        const dispatch = inspectPreparedMutation({ type: 'DISPATCH', action, intentId: shaA, existing })
        if (existing !== undefined) {
          if (existing.intentId !== shaA || existing.operation !== operationForMutationAction(action)) {
            expect(dispatch).toBe('WrongDispatchIdentity')
          } else {
            expect(dispatch).not.toBe('StartSubmit')
            expect(dispatch).not.toBe('StartCancel')
          }
        } else if (action === 'RECOVER_SUBMIT' || action === 'RECOVER_CANCEL') {
          expect(dispatch).toBe('MissingReservation')
        } else {
          expect(dispatch).toBe(action === 'CANCEL' ? 'StartCancel' : 'StartSubmit')
        }

        // SETTLE partition: exact mapping of all 11 event types.
        const settled = decideMutationIntentSettlement(settleEventType)
        if (
          settleEventType === MutationEventType.SubmitAccepted ||
          settleEventType === MutationEventType.CancelAccepted ||
          settleEventType === MutationEventType.RecoveryFound
        ) {
          expect(settled).toEqual({ _tag: 'Settled', outcome: 'accepted' })
        } else if (settleEventType === MutationEventType.SubmitRejected) {
          expect(settled).toEqual({ _tag: 'Settled', outcome: 'rejected' })
        } else if (settleEventType === MutationEventType.SubmitDenied) {
          expect(settled).toEqual({ _tag: 'Settled', outcome: 'denied' })
        } else {
          expect(settled).toEqual({ _tag: 'Unresolved', eventType: settleEventType })
        }
      },
    ),
    250,
  )
})

test('property: mutation admission and phase completion enforce every authority, expiry, reconciliation, and position gate', () => {
  const preparedArb = fc.constantFrom<PreparedMutationIntentDecision>(
    { _tag: 'Submit' },
    { _tag: 'Recover', eventType: MutationEventType.SubmitUnknown },
    { _tag: 'SkipTerminal' },
  )

  checkProperty(
    'mutation-admission-and-phase-completion-gates',
    fc.property(
      preparedArb,
      fc.constantFrom(Authority.Execution, Authority.Observe),
      fc.integer({ min: -10_000, max: 10_000 }),
      fc.nat({ max: 3 }),
      fc.constantFrom(ReconciliationStatus.Exact, ReconciliationStatus.Discrepancy),
      fc.boolean(),
      fc.nat({ max: 3 }),
      fc.constantFrom<'ENTRY' | 'CLOSE'>('ENTRY', 'CLOSE'),
      fc.constantFrom<ExecutionIntentTerminalDisposition>(
        'FILLED',
        'BENIGN_ZERO_FILL_LIMIT',
        'PARTIAL_FILL_LIMIT',
        'UNSUCCESSFUL',
      ),
      fc.nat({ max: 2 }),
      (
        prepared,
        authority,
        observedVsExpiryDeltaMs,
        unknownMutationCount,
        reconciliationStatus,
        accountingExact,
        unknownOrderCount,
        phase,
        disposition,
        openPositionCount,
      ) => {
        const expiresAt = isoAtOffset(0)
        const observedAt = isoAtOffset(observedVsExpiryDeltaMs)

        const entryAdmission = decidePreparedMutationIntentAdmission(
          prepared,
          authority,
          observedAt,
          expiresAt,
          unknownMutationCount,
          reconciliationStatus,
          accountingExact,
          unknownOrderCount,
        )
        const expectedEntryOk =
          prepared._tag !== 'Submit' ||
          (authority === Authority.Execution &&
            observedAt < expiresAt &&
            reconciliationStatus === ReconciliationStatus.Exact &&
            accountingExact &&
            unknownMutationCount === 0 &&
            unknownOrderCount === 0)
        expect(Result.isSuccess(entryAdmission)).toBe(expectedEntryOk)

        const closeAdmission = decidePreparedCloseIntentAdmission(
          prepared,
          observedAt,
          expiresAt,
          unknownMutationCount,
          reconciliationStatus,
          accountingExact,
          unknownOrderCount,
        )
        const expectedCloseOk =
          prepared._tag !== 'Submit' ||
          (observedAt < expiresAt &&
            reconciliationStatus === ReconciliationStatus.Exact &&
            accountingExact &&
            unknownMutationCount === 0 &&
            unknownOrderCount === 0)
        expect(Result.isSuccess(closeAdmission)).toBe(expectedCloseOk)

        // Phase completion invariant.
        const intentEvidence = [
          {
            state: IntentState.Terminal,
            terminalOutcome: disposition === 'FILLED' ? TerminalOutcome.Filled : TerminalOutcome.Canceled,
            updatedAt: isoAtOffset(-5_000),
            latestMutationAt: isoAtOffset(-3_000),
            terminalDisposition: disposition,
          },
        ]
        const completion = decideExecutionPhaseCompletion(phase, isoAtOffset(-10_000), intentEvidence, {
          status: reconciliationStatus,
          reconciledAt: observedAt,
          accountingExact,
          unknownMutationCount,
          unknownOrderCount,
          openPositionCount,
        })
        const intentAcceptable =
          disposition === 'FILLED' ||
          (phase === 'ENTRY' && (disposition === 'BENIGN_ZERO_FILL_LIMIT' || disposition === 'PARTIAL_FILL_LIMIT'))
        const expectedComplete =
          intentAcceptable &&
          reconciliationStatus === ReconciliationStatus.Exact &&
          accountingExact &&
          unknownMutationCount === 0 &&
          unknownOrderCount === 0 &&
          observedVsExpiryDeltaMs > -3_000 &&
          (phase === 'ENTRY' || openPositionCount === 0)
        expect(completion._tag === 'Complete').toBe(expectedComplete)
      },
    ),
    200,
  )
})

test('property: shouldRestrictMutationLoopFailure restricts authority on every unknown or non-exempt failure', () => {
  const operationArb = fc.constantFrom<CycleRunnerError['operation']>(
    'acquire-cycle',
    'build-decision',
    'build-cycle',
    'configure',
    'market-calendar',
    'reconcile',
    'read-oldest-unfinished',
    'read-authority-slot',
    'recover-cycle',
    'run-cycle-pass',
    'select-session',
  )
  const failureArb = fc.constantFrom<CycleRunnerError['failure']>(
    'calendar-read',
    'calendar-unavailable',
    'context',
    'contract',
    'database',
    'invalid-config',
    'market-data',
    'operational',
    'store',
  )
  const causeKindArb = fc.constantFrom<
    | 'none'
    | 'op-recon-retryable'
    | 'op-recon-nonretryable'
    | 'op-other-retryable'
    | 'store-connectivity'
    | 'store-transaction'
    | 'store-constraint'
    | 'store-query'
  >(
    'none',
    'op-recon-retryable',
    'op-recon-nonretryable',
    'op-other-retryable',
    'store-connectivity',
    'store-transaction',
    'store-constraint',
    'store-query',
  )

  checkProperty(
    'mutation-loop-authority-restriction',
    fc.property(operationArb, failureArb, causeKindArb, (operation, failure, causeKind) => {
      const cause = (() => {
        switch (causeKind) {
          case 'none':
            return undefined
          case 'op-recon-retryable':
            return new OperationalError({
              component: 'http',
              operation: 'reconciliation',
              message: 'transient',
              retryable: true,
            })
          case 'op-recon-nonretryable':
            return new OperationalError({
              component: 'http',
              operation: 'reconciliation',
              message: 'fatal',
              retryable: false,
            })
          case 'op-other-retryable':
            return new OperationalError({
              component: 'http',
              operation: 'submit',
              message: 'unknown submit',
              retryable: true,
            })
          case 'store-connectivity':
            return new CycleStoreError({
              operation: 'read-oldest-unfinished',
              failure: 'query',
              persistenceFailure: 'connectivity',
              message: 'conn',
            })
          case 'store-transaction':
            return new CycleStoreError({
              operation: 'read-oldest-unfinished',
              failure: 'query',
              persistenceFailure: 'transaction',
              message: 'tx',
            })
          case 'store-constraint':
            return new CycleStoreError({
              operation: 'read-oldest-unfinished',
              failure: 'conflict',
              persistenceFailure: 'constraint',
              message: 'constraint',
            })
          case 'store-query':
            return new CycleStoreError({
              operation: 'read-oldest-unfinished',
              failure: 'query',
              persistenceFailure: 'query',
              message: 'syntax',
            })
        }
      })()

      const err = new CycleRunnerError({ operation, failure, message: 'prop', cause })
      const exempt =
        operation === 'build-decision' ||
        causeKind === 'op-recon-retryable' ||
        (operation === 'read-oldest-unfinished' &&
          failure === 'store' &&
          (causeKind === 'store-connectivity' || causeKind === 'store-transaction'))

      expect(shouldRestrictMutationLoopFailure(err)).toBe(!exempt)
    }),
    200,
  )
})

test('property: executeMutationIntentWithExecutor never invokes broker submit when a durable reservation exists or cutoff has passed', async () => {
  await checkAsyncProperty(
    'execute-mutation-intent-no-double-submit',
    fc.asyncProperty(
      fc.constantFrom(...allMutationActions),
      fc.option(fc.constantFrom(...allMutationEventTypes), { nil: undefined }),
      fc.integer({ min: -5_000, max: 5_000 }),
      async (action, existingEventType, nowVsExpiryDeltaMs) => {
        const operation = operationForMutationAction(action)
        const existing =
          existingEventType === undefined
            ? undefined
            : makeMutationEvent({
                eventId: shaB,
                operation,
                eventType: existingEventType,
                brokerOrderId: 'alpaca-1',
              })

        let submitCalls = 0
        let cancelCalls = 0
        let recoverCalls = 0

        const settledResponse = makeMutationEvent({
          eventId: shaC,
          operation,
          eventType:
            operation === MutationOperation.Cancel
              ? MutationEventType.CancelAccepted
              : MutationEventType.SubmitAccepted,
          brokerOrderId: 'alpaca-1',
        })

        const exit = await Effect.runPromiseExit(
          executeMutationIntentWithExecutor({
            executor: {
              submit: () =>
                Effect.sync(() => {
                  submitCalls += 1
                  return settledResponse
                }),
              cancel: () =>
                Effect.sync(() => {
                  cancelCalls += 1
                  return settledResponse
                }),
              recover: () =>
                Effect.sync(() => {
                  recoverCalls += 1
                  return settledResponse
                }),
            },
            intentId: shaA,
            action,
            submitExpiresAt: isoAtOffset(0),
            now: Effect.succeed(isoAtOffset(nowVsExpiryDeltaMs)),
          }).pipe(Effect.provide(makeMutationStoreLayer(existing))),
        )

        // Broker submit can NEVER be invoked more than once, and NEVER when a reservation exists,
        // when the cutoff has passed, or for non-SUBMIT actions.
        expect(submitCalls).toBeLessThanOrEqual(1)
        if (existing !== undefined || action !== 'SUBMIT' || nowVsExpiryDeltaMs >= 0) {
          expect(submitCalls).toBe(0)
        } else {
          expect(submitCalls).toBe(1)
          expect(Exit.isSuccess(exit)).toBe(true)
        }

        // Broker cancel can NEVER be invoked when a reservation exists or for non-CANCEL actions.
        expect(cancelCalls).toBeLessThanOrEqual(1)
        if (existing !== undefined || action !== 'CANCEL') {
          expect(cancelCalls).toBe(0)
        } else {
          expect(cancelCalls).toBe(1)
          expect(Exit.isSuccess(exit)).toBe(true)
        }

        // Lookup-only recovery without a durable reservation MUST fail closed without broker I/O.
        if (existing === undefined && (action === 'RECOVER_SUBMIT' || action === 'RECOVER_CANCEL')) {
          expect(Exit.isFailure(exit)).toBe(true)
          expect(recoverCalls).toBe(0)
        }
      },
    ),
    100,
  )
})
