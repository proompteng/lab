import { Effect, Schema } from 'effect'

import type { BrokerReadError } from '../../broker/alpaca/failures'
import { protectionReleaseReadCount } from '../../broker/alpaca/poll-budget'
import { OrderSchema } from '../../execution/contracts'
import type { NativeProtectionCancelCommand } from '../../execution/intents/domain'
import { strictParseOptions } from '../../schemas'
import { quotaDeadline, runBrokerObservationStore, type BrokerObservationStoreContext } from './shared'
import { ProtectionJsonbPaths, jsonbNumeric, jsonbText } from '../jsonb-paths'

export const makeProtectionReadStore = (ctx: BrokerObservationStoreContext) => {
  const { sql, accountId, sourceRevision } = ctx

  const readProtectionOrder = (brokerOrderId: string, clientOrderId: string) =>
    runBrokerObservationStore(
      // Verified nested submit/lookup responses and canonical reconciliation establish this association. Stream
      // updates can reuse that exact identity, never create one. This proves identity, while the independent session
      // financial fence and complete-history reconciliation continue to govern readiness and money.
      sql`SELECT jsonb_strip_nulls(jsonb_build_object(
        'schemaVersion', child.schema_version, 'accountId', child.account_id,
        'brokerOrderId', child.broker_order_id, 'parentBrokerOrderId', child.parent_broker_order_id,
        'clientOrderId', child.client_order_id, 'intentId', child.intent_id, 'symbol', child.symbol,
        'side', child.side, 'orderType', child.order_type, 'timeInForce', child.time_in_force,
        'quantityAtoms', child.quantity_atoms::text, 'notionalMicros', child.notional_micros::text,
        'filledQuantityAtoms', child.filled_quantity_atoms::text, 'limitPriceMicros', child.limit_price_micros::text,
        'stopPriceMicros', child.stop_price_micros::text, 'status', child.status,
        'observedAt', to_char(event.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )) AS value
      FROM orders AS child JOIN broker_events AS event USING (event_id)
      JOIN intents AS intent ON intent.intent_id = child.intent_id AND intent.account_id = child.account_id
      WHERE child.account_id = ${accountId} AND child.broker_order_id = ${brokerOrderId}
        AND child.client_order_id = ${clientOrderId} AND child.parent_broker_order_id IS NOT NULL
        AND child.symbol = intent.symbol AND child.quantity_atoms > 0 AND child.quantity_atoms <= intent.quantity_atoms
        AND child.time_in_force = 'DAY' AND child.notional_micros IS NULL
        AND ${jsonbText('intent.protection', ProtectionJsonbPaths.tag)} IN ('Bracket','EquityShortBracket','Oco','EquityShortOco')
        AND child.side = CASE WHEN ${jsonbText('intent.protection', ProtectionJsonbPaths.tag)} IN ('EquityShortBracket','EquityShortOco') THEN 'BUY' ELSE 'SELL' END
        AND ((child.order_type = 'STOP_LIMIT' AND child.stop_price_micros = ${jsonbNumeric('intent.protection', ProtectionJsonbPaths.stopPriceMicros)}
          AND child.limit_price_micros = ${jsonbNumeric('intent.protection', ProtectionJsonbPaths.stopLimitPriceMicros)})
          OR (child.order_type = 'LIMIT' AND child.stop_price_micros IS NULL
            AND child.limit_price_micros = ${jsonbNumeric('intent.protection', ProtectionJsonbPaths.profitLimitPriceMicros)}))
        AND EXISTS (
          SELECT 1 FROM orders AS parent WHERE parent.account_id = child.account_id
            AND parent.broker_order_id = child.parent_broker_order_id AND parent.intent_id = child.intent_id
            AND parent.client_order_id = intent.client_order_id AND parent.parent_broker_order_id IS NULL
            AND parent.symbol = intent.symbol AND parent.side = intent.side
            AND parent.quantity_atoms = intent.quantity_atoms AND parent.notional_micros IS NULL
            AND parent.order_type = intent.order_type AND parent.time_in_force = intent.time_in_force
            AND parent.limit_price_micros = intent.limit_price_micros AND parent.stop_price_micros IS NULL
        )
      ORDER BY event.source_sequence DESC LIMIT 1`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ value: OrderSchema })).check(Schema.isMaxLength(1)),
            strictParseOptions,
          ),
        ),
        Effect.map((rows) => rows[0]?.value),
      ),
    )

  const reserveProtectionRead = (
    command: NativeProtectionCancelCommand,
    claimId: string,
    maximumReadMs: number,
    retainedCount: number,
  ): Effect.Effect<number | undefined, BrokerReadError> =>
    runBrokerObservationStore(
      sql`
        WITH eligible AS MATERIALIZED (
          SELECT account_id,
            GREATEST(next_poll_not_before, clock_timestamp())
              + protection_read_cost_ms * ${protectionReleaseReadCount(retainedCount)}::integer * interval '1 millisecond' AS paid_at
          FROM broker_observations
          WHERE account_id = ${accountId} AND account_id = ${command.accountId} AND source_revision = ${sourceRevision}
            AND protection_read_expires_at > clock_timestamp() + ${maximumReadMs}::integer * interval '1 millisecond'
          FOR UPDATE
        ), claimed AS (
          INSERT INTO protection_release_read_claims (claim_id, intent_id, broker_order_id, requested_at)
          SELECT ${claimId}, ${command.intentId}, ${command.brokerOrderId}, ${command.requestedAt}::timestamptz
          FROM eligible
          ON CONFLICT DO NOTHING
          RETURNING claim_id
        )
        UPDATE broker_observations AS owner SET
          protection_read_expires_at = NULL, protection_read_cost_ms = NULL, protection_read_claim_id = claimed.claim_id,
          next_poll_not_before = eligible.paid_at
        FROM eligible, claimed WHERE owner.account_id = eligible.account_id
        RETURNING ceil(EXTRACT(EPOCH FROM eligible.paid_at) * 1000)::double precision AS "paidAtMs"
      `.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ paidAtMs: quotaDeadline })), strictParseOptions),
        ),
        Effect.map(([row]) => row?.paidAtMs),
      ),
    )

  const settleProtectionRead = (claimId: string, nextPollNotBeforeMs: number) =>
    runBrokerObservationStore(
      sql`UPDATE broker_observations
        SET protection_read_claim_id = NULL,
          next_poll_not_before = GREATEST(next_poll_not_before,
            to_timestamp(${nextPollNotBeforeMs}::double precision / 1000.0))
        WHERE account_id = ${accountId} AND source_revision = ${sourceRevision} AND protection_read_claim_id = ${claimId}`.pipe(
        Effect.asVoid,
      ),
    )

  return {
    readProtectionOrder,
    reserveProtectionRead,
    settleProtectionRead,
  }
}
