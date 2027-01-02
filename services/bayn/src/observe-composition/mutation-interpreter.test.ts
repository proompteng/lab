import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { ExecutionError, ExecutionFailure } from '../execution/coordinator'
import {
  MutationEventType,
  MutationStore,
  type MutationEvent,
  type MutationStoreShape,
} from '../execution/mutations/model'
import {
  confirmAcceptedCancellation,
  executeMutationIntentWithExecutor,
  isUnresolvedMutationRecovery,
  type ExecutionMutationExecutor,
} from './mutation-interpreter'

const at = '2026-11-06T15:14:30.000Z'
const accepted: MutationEvent = {
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'a'.repeat(64),
  mutationId: 'b'.repeat(64),
  requestHash: 'c'.repeat(64),
  intentId: 'd'.repeat(64),
  sequence: 2,
  operation: MutationOperation.Cancel,
  eventType: MutationEventType.CancelAccepted,
  consistencyDelayMs: 1_000,
  brokerOrderId: 'cancel-confirmation-order',
  occurredAt: at,
}
const forbidden = () => Effect.die(new Error('confirmation cannot issue a broker or accounting mutation'))
const store = (event: MutationEvent | undefined): MutationStoreShape => ({
  latest: () => Effect.succeed(event),
  authorizeSubmit: forbidden,
  beginSubmit: forbidden,
  submitAccepted: forbidden,
  submitRejected: forbidden,
  submitDenied: forbidden,
  submitUnknown: forbidden,
  beginCancel: forbidden,
  cancelAccepted: forbidden,
  cancelUnknown: forbidden,
  recoveryFound: forbidden,
  recoveryNotFound: forbidden,
  recoveryUnknown: forbidden,
})
const run = (
  event: MutationEvent | undefined,
  recover: ExecutionMutationExecutor<Error, never>['recover'],
  observedAt = '2026-11-06T15:14:31.000Z',
) =>
  Effect.runPromise(
    confirmAcceptedCancellation(accepted.intentId, { recover }, Effect.succeed(observedAt)).pipe(
      Effect.provideService(MutationStore, store(event)),
      Effect.result,
    ),
  )

test('accepted cancellation confirmation preserves its consistency delay and only uses lookup recovery', async () => {
  let lookups = 0
  const recover: ExecutionMutationExecutor<Error, never>['recover'] = (intentId, operation) =>
    Effect.sync(() => {
      expect(intentId).toBe(accepted.intentId)
      expect(operation).toBe(MutationOperation.Cancel)
      lookups += 1
      return { ...accepted, eventId: 'e'.repeat(64), sequence: 3, eventType: MutationEventType.RecoveryFound }
    })
  expect(Result.getOrThrow(await run(accepted, recover, at))).toEqual({ delayMs: 1_000 })
  expect(Result.getOrThrow(await run(accepted, recover, '2026-11-06T15:14:30.999Z'))).toEqual({ delayMs: 1 })
  expect(lookups).toBe(0)
  expect(Result.getOrThrow(await run(accepted, recover))).toEqual({ delayMs: 0 })
  expect(lookups).toBe(1)
})

test.each([MutationEventType.RecoveryFound, MutationEventType.CancelUnknown])(
  'changed cancellation outcome %s returns to mandatory reconciliation without an extra lookup',
  async (eventType) => {
    expect(Result.getOrThrow(await run({ ...accepted, eventType }, forbidden))).toEqual({ delayMs: 0 })
  },
)

test.each([undefined, { ...accepted, intentId: 'f'.repeat(64) }, { ...accepted, operation: MutationOperation.Submit }])(
  'missing or changed durable cancellation identity fails closed',
  async (event) => {
    const result = await run(event, forbidden)
    expect(Result.isFailure(result) && result.failure.failure).toBe('contract')
  },
)

test('failed or unresolved confirmation is not converted into successful reconciliation', async () => {
  const failed = await run(accepted, () => Effect.fail(new Error('broker lookup failed')))
  expect(Result.isFailure(failed) && failed.failure.failure).toBe('operational')
  const unresolved = await run(accepted, () =>
    Effect.succeed({ ...accepted, eventType: MutationEventType.RecoveryUnknown }),
  )
  expect(Result.isFailure(unresolved) && unresolved.failure.failure).toBe('operational')
})

test.each([MutationOperation.Submit, MutationOperation.Cancel])(
  'optional recovery fallback requires the exact returned unresolved %s outcome',
  async (operation) => {
    const action = operation === MutationOperation.Submit ? 'RECOVER_SUBMIT' : 'RECOVER_CANCEL'
    const otherAction = operation === MutationOperation.Submit ? 'RECOVER_CANCEL' : 'RECOVER_SUBMIT'
    const unresolved: MutationEvent = { ...accepted, operation, eventType: MutationEventType.RecoveryUnknown }
    const attempt = (recover: ExecutionMutationExecutor<Error, never>['recover']) =>
      Effect.runPromise(
        executeMutationIntentWithExecutor({ executor: { recover }, intentId: accepted.intentId, action }).pipe(
          Effect.provideService(MutationStore, store(unresolved)),
          Effect.flip,
        ),
      )
    const failure = await attempt(() => Effect.succeed(unresolved))
    expect(isUnresolvedMutationRecovery(failure, accepted.intentId, action)).toBe(true)
    expect(JSON.parse(JSON.stringify(failure))).toMatchObject({
      cause: { _tag: 'UnresolvedMutationIntentError', intentId: accepted.intentId, action, event: unresolved },
    })
    expect(isUnresolvedMutationRecovery(failure, 'f'.repeat(64), action)).toBe(false)
    expect(isUnresolvedMutationRecovery(failure, accepted.intentId, otherAction)).toBe(false)
    const wrongIntent = await attempt(() => Effect.succeed({ ...unresolved, intentId: 'f'.repeat(64) }))
    expect(isUnresolvedMutationRecovery(wrongIntent, accepted.intentId, action)).toBe(false)
    const wrongOperation = await attempt(() =>
      Effect.succeed({
        ...unresolved,
        operation: operation === MutationOperation.Submit ? MutationOperation.Cancel : MutationOperation.Submit,
      }),
    )
    expect(isUnresolvedMutationRecovery(wrongOperation, accepted.intentId, action)).toBe(false)
    const unpersisted = await attempt(() => Effect.fail(new Error('recovery persistence failed')))
    expect(isUnresolvedMutationRecovery(unpersisted, accepted.intentId, action)).toBe(false)
  },
)

test('fresh cancellation uncertainty cannot use the lookup-only recovery fallback', async () => {
  const failure = await Effect.runPromise(
    executeMutationIntentWithExecutor({
      executor: {
        recover: forbidden,
        cancel: () => Effect.succeed({ ...accepted, eventType: MutationEventType.CancelUnknown }),
      },
      intentId: accepted.intentId,
      action: 'CANCEL',
    }).pipe(Effect.provideService(MutationStore, store(undefined)), Effect.flip),
  )
  expect(isUnresolvedMutationRecovery(failure, accepted.intentId, 'RECOVER_CANCEL')).toBe(false)
})

test('RECOVER_SUBMIT on SUBMIT_STARTED defers cleanly on RecoveryTooEarly without failing or restricting authority', async () => {
  const started: MutationEvent = {
    ...accepted,
    sequence: 1,
    operation: MutationOperation.Submit,
    eventType: MutationEventType.SubmitStarted,
  }
  const tooEarly = new ExecutionError({
    operation: MutationOperation.Submit,
    failure: ExecutionFailure.RecoveryTooEarly,
    message: 'broker lookup is not allowed before 2026-11-06T15:15:05.000Z',
    eligibleAt: '2026-11-06T15:15:05.000Z',
  })
  const deferred = await Effect.runPromise(
    executeMutationIntentWithExecutor({
      executor: { recover: () => Effect.fail(tooEarly) },
      intentId: started.intentId,
      action: 'RECOVER_SUBMIT',
    }).pipe(Effect.provideService(MutationStore, store(started))),
  )
  expect(deferred).toEqual({
    settlement: { _tag: 'Settled', outcome: 'accepted' },
    consistencyDelayMs: started.consistencyDelayMs,
    operation: MutationOperation.Submit,
    mutationAdvanced: false,
  })

  // Other recovery errors (or RecoveryTooEarly on SUBMIT_UNKNOWN) still fail closed.
  const unknownSubmit: MutationEvent = { ...started, sequence: 2, eventType: MutationEventType.SubmitUnknown }
  const failedOnUnknown = await Effect.runPromise(
    executeMutationIntentWithExecutor({
      executor: { recover: () => Effect.fail(tooEarly) },
      intentId: unknownSubmit.intentId,
      action: 'RECOVER_SUBMIT',
    }).pipe(Effect.provideService(MutationStore, store(unknownSubmit)), Effect.flip),
  )
  expect(failedOnUnknown.failure).toBe('operational')
})
