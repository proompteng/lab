import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'
import type { Fragment } from 'effect/sql/Statement'

import { BrokerReadError } from '../../broker/alpaca/failures'
import { observationUnavailable, type BrokerObservationTicket } from '../../broker/alpaca/observed-snapshot'

export enum BrokerObservationClaimStatus {
  Reserved = 'RESERVED',
  QuotaWait = 'QUOTA_WAIT',
  AlreadyClaimed = 'ALREADY_CLAIMED',
}

export type BrokerObservationClaim =
  | {
      readonly status: BrokerObservationClaimStatus.Reserved
      readonly ticket: BrokerObservationTicket
      readonly nextPollNotBeforeMs: number
    }
  | {
      readonly status: BrokerObservationClaimStatus.QuotaWait | BrokerObservationClaimStatus.AlreadyClaimed
      readonly nextPollNotBeforeMs: number
    }

export const quotaDeadline = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

export interface BrokerObservationStoreContext {
  readonly sql: PgClient.PgClient
  readonly accountId: string
  readonly sourceRevision: string
  readonly maximumAgeMs: number
}

export const runBrokerObservationStore = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, BrokerReadError, R> =>
  effect.pipe(
    Effect.mapError((cause) =>
      cause instanceof BrokerReadError ? cause : observationUnavailable('Broker observation persistence failed', cause),
    ),
  )

const readOnlyTerminalSubmitRecoveryForCut = (
  sql: PgClient.PgClient,
  cutAtSql: Fragment,
  priorBeforeSql: Fragment,
  extraGuardSql?: Fragment,
) => sql`COALESCE(CASE WHEN (
  ${extraGuardSql === undefined ? sql`true` : extraGuardSql}
  AND mutation.operation = 'SUBMIT'
  AND mutation.event_type = 'RECOVERY_FOUND'
  AND mutation.broker_order_id IS NOT NULL
  AND mutation.occurred_at > ${cutAtSql}
  AND intent.state = 'TERMINAL'
  AND intent.terminal_outcome IN ('FILLED', 'CANCELED', 'EXPIRED', 'REJECTED')
) THEN (
  EXISTS (
    SELECT 1 FROM mutation_events AS prior
    WHERE prior.intent_id = mutation.intent_id
      AND prior.operation = 'SUBMIT'
      AND prior.event_type = 'SUBMIT_ACCEPTED'
      AND prior.broker_order_id = mutation.broker_order_id
      AND prior.occurred_at < ${priorBeforeSql}
  )
  AND EXISTS (
    SELECT 1
    FROM orders AS observed_order
    JOIN broker_events AS order_event ON order_event.event_id = observed_order.event_id
    WHERE observed_order.account_id = intent.account_id
      AND observed_order.broker_order_id = mutation.broker_order_id
      AND observed_order.client_order_id = intent.client_order_id
      AND observed_order.status = intent.terminal_outcome
      AND order_event.observed_at <= ${cutAtSql}
      AND order_event.observed_at < mutation.occurred_at
  )
  AND (
    intent.protection IS NULL
    OR intent.protection->>'_tag' IN ('StopLimit', 'EquityShortStopLimit')
    OR (
      SELECT COUNT(DISTINCT child_order.broker_order_id)
      FROM orders AS child_order
      JOIN broker_events AS child_event ON child_event.event_id = child_order.event_id
      WHERE child_order.account_id = intent.account_id
        AND child_order.parent_broker_order_id = mutation.broker_order_id
        AND child_event.observed_at <= ${cutAtSql}
    ) >= CASE
      WHEN intent.protection->>'_tag' IN ('Bracket', 'EquityShortBracket') THEN 2
      ELSE 1
    END
  )
) ELSE false END, false)`

export const readOnlyTerminalSubmitRecovery = (sql: PgClient.PgClient) =>
  readOnlyTerminalSubmitRecoveryForCut(
    sql,
    sql`completed_at`,
    sql`poll_started_at`,
    sql`notification_fence_at IS NOT NULL
      AND financial_reconciliation_fence_at = notification_fence_at
      AND completed_at IS NOT NULL`,
  )

export const readOnlyTerminalSubmitRecoveryAtReconciliation = (sql: PgClient.PgClient, reconciledAt: string) =>
  readOnlyTerminalSubmitRecoveryForCut(sql, sql`${reconciledAt}::timestamptz`, sql`${reconciledAt}::timestamptz`)

export const availableProjection = (ctx: BrokerObservationStoreContext, intentId: string | null) => {
  const { sql, accountId, sourceRevision } = ctx
  return sql`account_id = ${accountId} AND source_revision = ${sourceRevision} AND available
        AND NOT COALESCE((
          SELECT true FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
          WHERE intent.account_id = ${accountId} AND mutation.occurred_at >= poll_started_at
            AND NOT (${intentId}::text IS NOT NULL AND mutation.intent_id = ${intentId}
              AND mutation.event_type = 'SUBMIT_STARTED')
            AND NOT ${readOnlyTerminalSubmitRecovery(sql)}
          ORDER BY mutation.occurred_at DESC LIMIT 1
        ), false)
        AND NOT EXISTS (
          SELECT 1 FROM jev_be30_commands
          WHERE account_id = ${accountId} AND admitted_at >= poll_started_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM native_protection_cancel_commands
          WHERE account_id = ${accountId} AND requested_at >= poll_started_at
        )
        AND NOT EXISTS (
          SELECT 1 FROM native_protection_cancel_receipts
          WHERE account_id = ${accountId} AND observed_at >= poll_started_at
        )
        AND NOT EXISTS (SELECT 1 FROM broker_events WHERE account_id = ${accountId}
          AND observed_at > completed_at)
        AND NOT EXISTS (SELECT 1 FROM broker_source_events WHERE account_id = ${accountId}
          AND recorded_at > notification_fence_at)
        AND NOT EXISTS (SELECT 1 FROM broker_activity_events WHERE account_id = ${accountId}
          AND recorded_at > notification_fence_at)
        AND (${intentId}::text IS NULL OR NOT EXISTS (
          SELECT 1 FROM (
            SELECT DISTINCT ON (mutation.mutation_id) mutation.intent_id, mutation.event_type, mutation.operation
            FROM mutation_events AS mutation JOIN intents AS intent USING (intent_id)
            WHERE intent.account_id = ${accountId} AND intent.state <> 'TERMINAL'
            ORDER BY mutation.mutation_id, mutation.sequence DESC
          ) AS latest WHERE (
            latest.event_type IN ('SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND', 'RECOVERY_UNKNOWN',
              'CANCEL_STARTED', 'CANCEL_ACCEPTED', 'CANCEL_UNKNOWN')
            OR (latest.operation = 'CANCEL' AND latest.event_type = 'RECOVERY_FOUND')
          ) AND NOT (latest.intent_id = ${intentId} AND latest.event_type = 'SUBMIT_STARTED')
        ))
        AND (${intentId}::text IS NULL OR EXISTS (
          SELECT 1 FROM intents AS reserved
          WHERE reserved.intent_id = ${intentId} AND reserved.account_id = ${accountId} AND reserved.state = 'IO_STARTED'
            AND EXISTS (SELECT 1 FROM mutation_events WHERE intent_id = reserved.intent_id
              AND event_type = 'SUBMIT_STARTED')
        ))`
}

export const freshAvailableProjection = (ctx: BrokerObservationStoreContext, snapshotHash: string, now: string) => {
  const { sql, maximumAgeMs } = ctx
  return sql`
    ${availableProjection(ctx, null)}
    AND snapshot_hash = ${snapshotHash}
    AND observed_at <= ${now}::timestamptz
    AND observed_at > ${now}::timestamptz - ${maximumAgeMs}::bigint * interval '1 millisecond'`
}
