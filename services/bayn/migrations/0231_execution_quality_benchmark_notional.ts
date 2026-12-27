import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Append exact benchmark-notional numerators and denominators to execution_fill_slippage_daily so
// downstream multi-session and cross-symbol rollups preserve benchmark-notional weighting.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE OR REPLACE VIEW public.execution_fill_slippage_daily AS
    WITH benchmarks AS (
      SELECT f.account_id, (e.occurred_at AT TIME ZONE 'America/New_York')::date AS session_date, f.symbol, f.side,
        i.strategy_name, g.strategy_parameter_schema_version, f.quantity_atoms, f.price_atoms, f.fee_micros,
        f.quantity_atoms * f.price_atoms * 0.000000000001 AS notional_micros,
        CASE WHEN f.side = 'BUY' THEN 1 ELSE -1 END AS side_sign,
        o.limit_price_micros * 1000 AS limit_atoms, reference.price_micros * 1000 AS reference_atoms
      FROM public.fills AS f
      JOIN public.broker_events AS e USING (event_id)
      LEFT JOIN LATERAL (
        SELECT o.intent_id, o.parent_broker_order_id,
          first_value(o.limit_price_micros) OVER (
            ORDER BY o.broker_updated_at COLLATE "C", version.source_sequence
          ) AS limit_price_micros
        FROM public.orders AS o
        JOIN public.broker_events AS version USING (event_id)
        WHERE o.account_id = f.account_id AND o.broker_order_id = f.broker_order_id
          AND o.client_order_id = f.client_order_id AND o.symbol = f.symbol AND o.side = f.side
        ORDER BY o.broker_updated_at COLLATE "C" DESC, version.source_sequence DESC
        LIMIT 1
      ) AS o ON true
      LEFT JOIN LATERAL (
        SELECT parent.intent_id FROM public.orders AS parent
        JOIN public.broker_events AS version USING (event_id)
        WHERE o.parent_broker_order_id IS NOT NULL AND parent.account_id = f.account_id
          AND parent.broker_order_id = o.parent_broker_order_id AND parent.symbol = f.symbol
        ORDER BY parent.broker_updated_at COLLATE "C" DESC, version.source_sequence DESC
        LIMIT 1
      ) AS parent ON true
      LEFT JOIN public.intents AS i ON i.account_id = f.account_id AND i.symbol = f.symbol
        AND i.intent_id = coalesce(f.intent_id, o.intent_id, parent.intent_id)
      LEFT JOIN public.authority_generations AS g ON g.generation_hash = i.authority_generation_hash
        AND g.account_id = i.account_id
      LEFT JOIN LATERAL (
        SELECT CASE WHEN min(target->>'referencePriceMicros') = max(target->>'referencePriceMicros')
          THEN min(target->>'referencePriceMicros')::numeric END AS price_micros
        FROM public.mutation_events AS m
        JOIN public.execution_decision_admissions AS a USING (event_id)
        CROSS JOIN LATERAL (
          SELECT d.document FROM public.autonomous_cycle_shadow_decisions AS d
          WHERE d.cycle_id = i.cycle_id AND d.decision_hash = a.decision_id
          UNION ALL
          SELECT c.document->'document' FROM public.autonomous_cycle_paper_closures AS c
          WHERE c.cycle_id = i.cycle_id AND c.close_decision_hash = a.decision_id
          UNION ALL
          SELECT r.document->'document' FROM public.autonomous_cycle_paper_close_replans AS r
          WHERE r.cycle_id = i.cycle_id AND r.close_decision_hash = a.decision_id
        ) AS decision
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(decision.document #> '{targetPlan,targets}') = 'array'
            THEN decision.document #> '{targetPlan,targets}' ELSE '[]'::jsonb END
        ) AS targets(target)
        WHERE m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED' AND m.occurred_at <= e.occurred_at
          AND o.parent_broker_order_id IS NULL AND i.client_order_id = f.client_order_id AND i.side = f.side
          AND decision.document->'orderedIntentIds' ? i.intent_id
          AND target->>'symbol' = f.symbol AND target->>'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
      ) AS reference ON true
    )
    SELECT account_id, session_date, symbol, side, strategy_name, strategy_parameter_schema_version,
      count(*) AS fill_count, sum(notional_micros) AS total_notional_micros, sum(fee_micros) AS total_fill_fee_micros,
      count(limit_atoms) AS limit_benchmark_fill_count,
      10000 * sum(side_sign * (limit_atoms - price_atoms) * quantity_atoms)
        / nullif(sum(limit_atoms * quantity_atoms), 0) AS limit_price_improvement_bps,
      count(reference_atoms) AS reference_benchmark_fill_count,
      10000 * sum(side_sign * (price_atoms - reference_atoms) * quantity_atoms)
        / nullif(sum(reference_atoms * quantity_atoms), 0) AS reference_slippage_bps,
      10000 * sum(fee_micros) / nullif(sum(notional_micros), 0) AS fill_fee_bps,
      coalesce(sum(side_sign * (limit_atoms - price_atoms) * quantity_atoms * 0.000000000001), 0)
        AS limit_price_improvement_micros,
      coalesce(sum(limit_atoms * quantity_atoms * 0.000000000001), 0)
        AS limit_benchmark_notional_micros,
      coalesce(sum(side_sign * (price_atoms - reference_atoms) * quantity_atoms * 0.000000000001), 0)
        AS reference_slippage_micros,
      coalesce(sum(reference_atoms * quantity_atoms * 0.000000000001), 0)
        AS reference_benchmark_notional_micros
    FROM benchmarks
    GROUP BY account_id, session_date, symbol, side, strategy_name, strategy_parameter_schema_version`

  yield* sql`DO $migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        GRANT USAGE ON SCHEMA public TO bayn_audit_ro;
        GRANT SELECT ON TABLE public.execution_order_churn_daily, public.execution_fill_slippage_daily TO bayn_audit_ro;
      END IF;
    END $migration$`
})
