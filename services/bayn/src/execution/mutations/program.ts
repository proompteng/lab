import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Schema } from 'effect'

import { ExecutionBuildSchema, type ExecutionBuild } from '../../build'
import type { ProtectionReleasePolicyOptions } from '../../db/protection-release'
import { MutationOperation } from '../../broker/alpaca-mutations/model'
import { operationalError } from '../../errors'
import { strictParseOptions } from '../../schemas'
import { storeError } from './decisions'
import {
  MutationStore,
  MutationStoreError,
  type ExpiredEntryCancellationAdmission,
  type MutationStoreShape,
  type ProtectionCloseCommit,
} from './model'
import { makeMutationEventPostgres } from './postgres/events'
import { makeMutationOutcomePostgres } from './postgres/outcome'
import { makeMutationStartPostgres } from './postgres/start'
import { WriterFence, WriterFenceError } from '../writer-fence'

const buildPostgresMutationStore = (
  executionBuild?: ExecutionBuild,
  protectionReleaseOptions?: ProtectionReleasePolicyOptions,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const fence = yield* WriterFence
    const events = makeMutationEventPostgres(sql)
    const start = makeMutationStartPostgres(sql, fence, events, executionBuild, protectionReleaseOptions)
    const outcome = makeMutationOutcomePostgres(sql, fence, events, executionBuild)

    const run = <A, E, R>(
      operation: MutationStoreError['operation'],
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, MutationStoreError | WriterFenceError, R> =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause instanceof MutationStoreError || cause instanceof WriterFenceError
            ? cause
            : storeError({ operation, failure: 'query', message: `mutation ${operation} failed`, cause }),
        ),
      )

    const appendOutcome = outcome.appendOutcome

    return {
      authorizeSubmit: (intentId, closeOnly) => run('begin-submit', start.authorizeSubmit(intentId, closeOnly)),
      acquireSubmitLease: (intentId, accountId, leaseExpiresAt) =>
        run('begin-submit', start.acquireSubmitLease(intentId, accountId, leaseExpiresAt)),
      readSubmitLease: (intentId) =>
        start
          .readSubmitLease(intentId)
          .pipe(
            Effect.mapError((cause) =>
              cause instanceof MutationStoreError
                ? cause
                : storeError({ operation: 'read', failure: 'query', message: 'mutation read failed', cause }),
            ),
          ),
      beginSubmit: (
        intentId,
        requestHash,
        consistencyDelayMs,
        occurredAt,
        closeOnly,
        protectionClose?: ProtectionCloseCommit,
        submitLeaseExpiresAt?: string,
      ) =>
        run(
          'begin-submit',
          start.begin(
            MutationOperation.Submit,
            intentId,
            requestHash,
            consistencyDelayMs,
            occurredAt,
            undefined,
            closeOnly,
            undefined,
            protectionClose,
            submitLeaseExpiresAt,
          ),
        ),
      submitAccepted: (intentId, requestHash, order, evidence, terminalOutcome) =>
        run(
          'record-submit',
          appendOutcome(
            {
              _tag: 'SubmitAccepted',
              ...(terminalOutcome === undefined ? {} : { terminalOutcome }),
            },
            intentId,
            requestHash,
            evidence.observedAt,
            evidence,
            order.brokerOrderId,
            undefined,
            order,
          ),
        ),
      submitRejected: (intentId, requestHash, evidence) =>
        run(
          'record-submit',
          appendOutcome({ _tag: 'SubmitRejected' }, intentId, requestHash, evidence.observedAt, evidence),
        ),
      submitDenied: (intentId, requestHash, occurredAt, denialReason) =>
        run(
          'record-submit',
          appendOutcome(
            { _tag: 'SubmitDenied' },
            intentId,
            requestHash,
            occurredAt,
            undefined,
            undefined,
            denialReason,
          ),
        ),
      submitUnknown: (intentId, requestHash, occurredAt, evidence, brokerOrderId, options) =>
        run(
          'record-submit',
          appendOutcome(
            {
              _tag: 'SubmitUnknown',
              ...(options?.requireExpiredSubmitLease === true ? { requireExpiredSubmitLease: true as const } : {}),
            },
            intentId,
            requestHash,
            occurredAt,
            evidence,
            brokerOrderId,
          ),
        ),
      beginCancel: (
        intentId,
        requestHash,
        brokerOrderId,
        consistencyDelayMs,
        occurredAt,
        expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
      ) =>
        run(
          'begin-cancel',
          start.begin(
            MutationOperation.Cancel,
            intentId,
            requestHash,
            consistencyDelayMs,
            occurredAt,
            brokerOrderId,
            undefined,
            expiredEntryCancellation,
          ),
        ),
      cancelAccepted: (intentId, requestHash, brokerOrderId, evidence) =>
        run(
          'record-cancel',
          appendOutcome(
            { _tag: 'CancelAccepted' },
            intentId,
            requestHash,
            evidence.observedAt,
            evidence,
            brokerOrderId,
          ),
        ),
      cancelUnknown: (intentId, requestHash, brokerOrderId, occurredAt, evidence) =>
        run(
          'record-cancel',
          appendOutcome({ _tag: 'CancelUnknown' }, intentId, requestHash, occurredAt, evidence, brokerOrderId),
        ),
      recoveryFound: (intentId, operation, requestHash, brokerOrderId, evidence, terminalOutcome, order) =>
        run(
          'record-recovery',
          appendOutcome(
            {
              _tag: 'RecoveryFound',
              operation,
              ...(terminalOutcome === undefined ? {} : { terminalOutcome }),
            },
            intentId,
            requestHash,
            evidence.observedAt,
            evidence,
            brokerOrderId,
            undefined,
            order,
          ),
        ),
      recoveryNotFound: (intentId, operation, requestHash, evidence) =>
        run(
          'record-recovery',
          appendOutcome({ _tag: 'RecoveryNotFound', operation }, intentId, requestHash, evidence.observedAt, evidence),
        ),
      recoveryUnknown: (intentId, operation, requestHash, occurredAt, evidence) =>
        run(
          'record-recovery',
          appendOutcome({ _tag: 'RecoveryUnknown', operation }, intentId, requestHash, occurredAt, evidence),
        ),
      latest: events.latest,
    } satisfies MutationStoreShape
  })

export const makePostgresMutationStoreWithOptions = (protectionReleaseOptions?: ProtectionReleasePolicyOptions) =>
  buildPostgresMutationStore(undefined, protectionReleaseOptions)

export const makePostgresMutationStore = makePostgresMutationStoreWithOptions()

export const makeNativePostgresMutationStore = (
  executionBuild: ExecutionBuild,
  protectionReleaseOptions?: ProtectionReleasePolicyOptions,
) =>
  Schema.decodeUnknownEffect(
    ExecutionBuildSchema,
    strictParseOptions,
  )(executionBuild).pipe(
    Effect.mapError((cause) =>
      operationalError({
        component: 'config',
        operation: 'mutation-store',
        message: 'Native mutation attribution requires the physical execution build',
        cause,
      }),
    ),
    Effect.flatMap((build) => buildPostgresMutationStore(build, protectionReleaseOptions)),
  )

export const MutationStoreLive = Layer.effect(MutationStore, makePostgresMutationStore)

export const NativeMutationStoreLive = (executionBuild: ExecutionBuild) =>
  Layer.effect(MutationStore, makeNativePostgresMutationStore(executionBuild))
