import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { MutationOperation, type PartialMutationEvidence } from '../../../broker/alpaca-mutations/model'
import type { Order } from '../../../broker/alpaca/model'
import type { ExecutionBuild } from '../../../build'
import {
  decideCancelFirst,
  decideMutationOutcome,
  decideMutationOutcomeWrite,
  decodeOutcomeInput,
  mutationOutcomeOperation,
  outcomeStoreOperation,
  storeError,
} from '../decisions'
import { IntentState } from '../../contracts'
import {
  MutationEventType,
  type MutationEvent,
  type MutationIntentWrite,
  type MutationOutcomeDefinition,
  type MutationOutcomeInput,
  type MutationStoreError,
  type OutcomeStoreOperation,
} from '../model'
import { decodeIntentIds, decodeOutcomeIntentSnapshot } from '../rows'
import type { MutationEventPostgres } from './events'
import { fromDecision } from './shared'
import { retainMutationOrder } from './order-evidence'
import type { WriterFenceError, WriterFenceService } from '../../writer-fence'

import type { SubmissionDenialReason } from '../../submission-denial'

export interface MutationOutcomePostgres {
  readonly appendOutcome: (
    definition: MutationOutcomeDefinition,
    intentId: string,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
    brokerOrderId?: string,
    denialReason?: SubmissionDenialReason,
    order?: Order,
  ) => Effect.Effect<MutationEvent, MutationStoreError | SqlError | WriterFenceError>
}

export const makeMutationOutcomePostgres = (
  sql: PgClient.PgClient,
  fence: WriterFenceService,
  events: MutationEventPostgres,
  executionBuild?: ExecutionBuild,
): MutationOutcomePostgres => {
  const readOutcomeIntentSnapshot = (operation: OutcomeStoreOperation, intentId: string) =>
    sql<{ state: string; terminal_outcome: string | null }>`
      SELECT state, terminal_outcome
      FROM intents
      WHERE intent_id = ${intentId}
      FOR UPDATE
    `.pipe(Effect.flatMap((rows) => fromDecision(() => decodeOutcomeIntentSnapshot(operation, rows))))

  const writeIntentState = (
    operation: OutcomeStoreOperation,
    input: MutationOutcomeInput,
    write: MutationIntentWrite,
  ) =>
    sql<{ intent_id: string }>`
      UPDATE intents
      SET
        state = ${write.to},
        terminal_outcome = ${write.terminalOutcome},
        state_version = state_version + 1,
        updated_at = GREATEST(${input.occurredAt}::timestamptz, updated_at + interval '1 microsecond')
      WHERE intent_id = ${input.intentId} AND state = ${write.from}
      RETURNING intent_id
    `.pipe(
      Effect.flatMap((rows) =>
        fromDecision(() =>
          Result.flatMap(
            decodeIntentIds(operation, 'mutation outcome transition result failed decoding', rows),
            (intentIds) => decideMutationOutcomeWrite(operation, intentIds),
          ),
        ),
      ),
    )

  const outcomeTransaction = (
    operation: OutcomeStoreOperation,
    input: MutationOutcomeInput,
    definition: MutationOutcomeDefinition,
    order?: Order,
  ) => {
    const mutationOperation = mutationOutcomeOperation(definition)
    return Effect.gen(function* () {
      const previous = yield* events.readLatest(input.intentId, mutationOperation)
      const currentIntent = yield* readOutcomeIntentSnapshot(operation, input.intentId)
      const decision = yield* fromDecision(() => decideMutationOutcome(input, definition, previous, currentIntent))
      const retained =
        order !== undefined
          ? yield* retainMutationOrder(sql, fence, operation, input, order)
          : { allDeduplicated: false }
      if (decision._tag === 'ReplayMutation') return decision.event

      // Recovery-initiated SUBMIT_UNKNOWN must verify no unexpired in-flight submit lease exists
      // atomically inside the same WriterFence transaction so TX 2 lease renewal and recovery
      // cannot both succeed.
      if (definition._tag === 'SubmitUnknown' && definition.requireExpiredSubmitLease === true) {
        const activeLeases = yield* sql<{ readonly lease_expires_at: string }>`
          SELECT to_char(lease_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS lease_expires_at
          FROM public.intent_submit_leases
          WHERE intent_id = ${input.intentId}
            AND lease_expires_at > ${input.occurredAt}::timestamptz
          FOR UPDATE
        `
        if (activeLeases.length > 0) {
          const leaseExpiresAt = activeLeases[0]!.lease_expires_at
          return yield* storeError({
            operation,
            failure: 'conflict',
            message: `active in-flight submit lease prevents marking submission unknown before ${leaseExpiresAt}`,
            activeSubmitLeaseExpiresAt: leaseExpiresAt,
          })
        }
      }

      if (decision.cancelFirst._tag === 'RequireNoDurableCancellation') {
        const cancellation = yield* events.readLatest(input.intentId, MutationOperation.Cancel)
        yield* fromDecision(() => decideCancelFirst(decision.cancelFirst, cancellation))
      }
      yield* events.appendEvent(operation, decision.event, false, decision.executionBuildAttribution)
      for (const write of decision.intentWrites) yield* writeIntentState(operation, input, write)
      if (mutationOperation === MutationOperation.Submit) {
        yield* sql`DELETE FROM public.intent_submit_leases WHERE intent_id = ${input.intentId}`
      }
      if (decision.event.eventType === MutationEventType.RecoveryFound) {
        const terminalOutcome =
          decision.intentWrites.find((write) => write.to === IntentState.Terminal)?.terminalOutcome ?? null
        const canPreserveBrokerObservation =
          mutationOperation === MutationOperation.Submit &&
          previous?.eventType === MutationEventType.SubmitAccepted &&
          previous.brokerOrderId !== undefined &&
          previous.brokerOrderId === decision.event.brokerOrderId &&
          terminalOutcome !== null &&
          retained.allDeduplicated
        // Atomically invalidate the published cut inside the same writer-fenced transaction unless it is already
        // financially reconciled with the exact terminal order (and any bracket children) and zero newer events.
        yield* sql`
          UPDATE broker_observations
          SET generation = generation + 1, available = false
          FROM intents AS intent
          WHERE intent.intent_id = ${input.intentId}
            AND broker_observations.account_id = intent.account_id
            AND broker_observations.available
            AND NOT COALESCE((
              ${canPreserveBrokerObservation}
              AND broker_observations.notification_fence_at IS NOT NULL
              AND broker_observations.financial_reconciliation_fence_at = broker_observations.notification_fence_at
              AND broker_observations.poll_started_at IS NOT NULL
              AND broker_observations.completed_at IS NOT NULL
              AND ${previous?.occurredAt ?? null}::timestamptz < broker_observations.poll_started_at
              AND ${decision.event.occurredAt}::timestamptz > broker_observations.completed_at
              AND EXISTS (
                SELECT 1
                FROM orders AS observed_order
                JOIN broker_events AS order_event ON order_event.event_id = observed_order.event_id
                WHERE observed_order.account_id = intent.account_id
                  AND observed_order.broker_order_id = ${decision.event.brokerOrderId ?? null}::text
                  AND observed_order.client_order_id = intent.client_order_id
                  AND observed_order.status = ${terminalOutcome}::text
                  AND order_event.observed_at <= broker_observations.completed_at
                  AND order_event.observed_at < ${decision.event.occurredAt}::timestamptz
              )
              AND (
                intent.protection IS NULL
                OR intent.protection->>'_tag' IN ('StopLimit', 'EquityShortStopLimit')
                OR (
                  SELECT COUNT(DISTINCT child_order.broker_order_id)
                  FROM orders AS child_order
                  JOIN broker_events AS child_event ON child_event.event_id = child_order.event_id
                  WHERE child_order.account_id = intent.account_id
                    AND child_order.parent_broker_order_id = ${decision.event.brokerOrderId ?? null}::text
                    AND child_event.observed_at <= broker_observations.completed_at
                ) >= CASE
                  WHEN intent.protection->>'_tag' IN ('Bracket', 'EquityShortBracket') THEN 2
                  ELSE 1
                END
              )
              AND NOT EXISTS (
                SELECT 1 FROM broker_events
                WHERE account_id = intent.account_id AND observed_at > broker_observations.completed_at
              )
              AND NOT EXISTS (
                SELECT 1 FROM broker_source_events
                WHERE account_id = intent.account_id AND recorded_at > broker_observations.notification_fence_at
              )
              AND NOT EXISTS (
                SELECT 1 FROM broker_activity_events
                WHERE account_id = intent.account_id AND recorded_at > broker_observations.notification_fence_at
              )
            ), false)
        `
      }
      return decision.event
    })
  }

  const appendOutcome = (
    definition: MutationOutcomeDefinition,
    intentId: string,
    requestHash: string,
    occurredAt: string,
    evidence?: PartialMutationEvidence,
    brokerOrderId?: string,
    denialReason?: SubmissionDenialReason,
    order?: Order,
  ) => {
    const operation = outcomeStoreOperation(definition)
    return fromDecision(() =>
      Result.map(
        decodeOutcomeInput(operation, {
          intentId,
          requestHash,
          occurredAt,
          ...(evidence === undefined ? {} : { evidence }),
          ...(brokerOrderId === undefined ? {} : { brokerOrderId }),
          ...(denialReason === undefined ? {} : { denialReason }),
          ...(executionBuild === undefined ? {} : { executionBuild }),
        }),
        (input) => ({ definition, input }),
      ),
    ).pipe(
      Effect.flatMap(({ definition, input }) =>
        fence.transaction(outcomeTransaction(operation, input, definition, order)),
      ),
    )
  }

  return { appendOutcome }
}
