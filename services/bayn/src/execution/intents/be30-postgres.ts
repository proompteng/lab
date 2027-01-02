import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { jevProtocolVersionsWithCapability } from '../../jev/protocol-registry'
import { reproduceBe30Plan, type Be30Command } from '../be30'

const be30JevProtocolVersions = jevProtocolVersionsWithCapability('breakevenRatchet')

// A command is a one-shot reservation, not proof of an accepted PATCH. Only the broker history
// can prove replacement. An uncertain result cannot authorize a second send, even after restart.
export const checkBe30Command = (sql: PgClient.PgClient, command: Be30Command, phase: 'Reserve' | 'Transmit') =>
  Effect.gen(function* () {
    const { plan, snapshot } = yield* Effect.fromResult(reproduceBe30Plan(command))
    const hash = yield* Effect.fromResult(canonicalHashV1Result(command))
    const { protection } = snapshot
    const rows = yield* sql`
      WITH owner AS MATERIALIZED (
        SELECT i.intent_id,i.account_id FROM intents i
        JOIN autonomous_cycles c USING (cycle_id,account_id)
        JOIN autonomous_cycle_shadow_decisions d ON d.cycle_id=c.cycle_id
        JOIN authority_state a ON a.generation_hash=i.authority_generation_hash
        JOIN authority_generations g ON g.generation_hash=a.generation_hash
        WHERE i.intent_id=${command.intentId} AND i.account_id=${command.accountId}
          AND i.cycle_id=${command.cycleId} AND i.authority_generation_hash=${command.authorityGenerationHash}
          AND a.maximum='PAPER' AND a.effective='PAPER' AND a.kill_state='CLEAR' AND a.reason IS NULL
          AND g.account_id=i.account_id AND g.strategy_name='jev' AND g.strategy_parameter_schema_version IN ${sql.in(be30JevProtocolVersions)}
          AND g.strategy_protocol_hash=c.strategy_protocol_hash AND c.state='ACTIVE'
          AND (i.state='TERMINAL' AND i.terminal_outcome='FILLED' OR
            (i.state='ACKNOWLEDGED' AND i.protection->>'_tag' IN ('Oco','EquityShortOco')))
          AND d.decision_hash=${command.entryDecisionHash}
          AND d.document #>> '{strategyDecision,schemaVersion}'='bayn.jev-entry-target.v7'
          AND cycle_decision_document(d.document) #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}'=g.strategy_parameter_schema_version
          AND i.symbol=${snapshot.symbol} AND i.quantity_atoms=${snapshot.entry.filledQuantityAtoms.toString()}::numeric
          AND i.protection->>'_tag' = ANY(${snapshot.side === 'LONG' ? ['Bracket', 'Oco'] : ['EquityShortBracket', 'EquityShortOco']}::text[])
          AND i.protection->>'stopPriceMicros'=${protection.stopPriceMicros.toString()}
          AND i.protection->>'stopLimitPriceMicros'=${protection.stopLimitPriceMicros.toString()}
          AND i.protection->>'profitLimitPriceMicros'=${plan.request.takeProfitLimitPriceMicros?.toString() ?? null}
          AND (d.document->'orderedIntentIds' ? i.intent_id OR i.protection->>'entryDecisionHash'=d.decision_hash)
        FOR UPDATE OF i,c,a
      ), clock AS MATERIALIZED (
        SELECT *, execution_account_commit_now(account_id) AS at FROM owner
      ), latest AS MATERIALIZED (
        SELECT DISTINCT ON (o.broker_order_id) o.*, e.observed_at
        FROM orders o JOIN broker_events e USING(event_id)
        WHERE o.intent_id=${command.intentId}
        ORDER BY o.broker_order_id,e.source_sequence DESC
      ), eligible AS (
      SELECT intent_id,account_id,at FROM clock
      WHERE at >= ${snapshot.asOf}::timestamptz AND at < ${command.validUntil}::timestamptz
        AND at < ${snapshot.asOf}::timestamptz + interval '5 seconds'
        AND EXISTS (SELECT 1 FROM reconciliations r WHERE r.account_id=clock.account_id
          AND r.reconciliation_id=${command.reconciliationId} AND r.status='EXACT'
          AND r.reconciled_at <= clock.at AND r.reconciled_at > clock.at - interval '10 seconds'
          AND NOT EXISTS (SELECT 1 FROM reconciliations newer WHERE newer.account_id=r.account_id
            AND newer.reconciled_at>r.reconciled_at))
        AND NOT EXISTS (SELECT 1 FROM native_protection_cancel_commands c WHERE c.intent_id=clock.intent_id)
        AND EXISTS (SELECT 1 FROM latest WHERE broker_order_id=${plan.request.brokerOrderId}
          AND client_order_id=${plan.replaceInput.currentClientOrderId}
          AND parent_broker_order_id=${command.parentBrokerOrderId} AND order_type='STOP_LIMIT'
          AND observed_at <= clock.at AND status IN ('NEW','PENDING') AND filled_quantity_atoms=0
          AND quantity_atoms=${protection.stopQuantityAtoms.toString()}::numeric
          AND stop_price_micros=${protection.stopPriceMicros.toString()}::numeric
          AND limit_price_micros=${protection.stopLimitPriceMicros.toString()}::numeric)
        AND EXISTS (SELECT 1 FROM latest WHERE broker_order_id=${command.profitBrokerOrderId}
          AND client_order_id=${command.profitClientOrderId} AND order_type='LIMIT'
          AND COALESCE(parent_broker_order_id,broker_order_id)=${command.parentBrokerOrderId}
          AND observed_at <= clock.at AND status IN ('NEW','PENDING') AND filled_quantity_atoms=0
          AND quantity_atoms=${protection.openQuantityAtoms.toString()}::numeric
          AND limit_price_micros=${plan.request.takeProfitLimitPriceMicros?.toString() ?? null}::numeric)
      )
      ${
        phase === 'Reserve'
          ? sql`
        INSERT INTO jev_be30_commands (intent_id,account_id,command_hash,command,admitted_at)
        SELECT intent_id,account_id,${hash},${sql.json(command)},at FROM eligible
        ON CONFLICT DO NOTHING RETURNING intent_id`
          : sql`
        SELECT intent_id FROM eligible JOIN jev_be30_commands USING(intent_id,account_id)
        WHERE command_hash=${hash} AND admitted_at<=at`
      }`
    return rows.length === 1
  })
