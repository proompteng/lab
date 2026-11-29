import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Project tiny (intent_id, symbol, referencePriceMicros) targets out of multi-megabyte TOASTed
// decision documents so execution_fill_slippage_daily resolves reference benchmarks via index
// scans instead of decompressing gigabytes of JSONB per scorecard run.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_decision_reference_targets (
    source_kind text NOT NULL CHECK (source_kind IN ('SHADOW_DECISION', 'PAPER_CLOSURE', 'PAPER_CLOSE_REPLAN')),
    source_row_key text NOT NULL,
    cycle_id text NOT NULL,
    decision_hash text NOT NULL,
    intent_id text NOT NULL,
    symbol text NOT NULL,
    min_reference_price_micros numeric(39, 0) NOT NULL CHECK (min_reference_price_micros > 0),
    max_reference_price_micros numeric(39, 0) NOT NULL CHECK (max_reference_price_micros >= min_reference_price_micros),
    PRIMARY KEY (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol)
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS execution_decision_reference_targets_lookup_idx
    ON public.execution_decision_reference_targets (cycle_id, decision_hash, intent_id, symbol)`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_decision_reference_targets(
    p_source_kind text,
    p_source_row_key text,
    p_cycle_id text,
    p_decision_hash text,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
    INSERT INTO public.execution_decision_reference_targets (
      source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
      min_reference_price_micros, max_reference_price_micros
    )
    SELECT
      p_source_kind,
      p_source_row_key,
      p_cycle_id,
      p_decision_hash,
      ord.elem #>> '{}' AS intent_id,
      targets.target ->> 'symbol' AS symbol,
      min((targets.target ->> 'referencePriceMicros')::numeric(39, 0)),
      max((targets.target ->> 'referencePriceMicros')::numeric(39, 0))
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_doc -> 'orderedIntentIds') = 'array'
        THEN p_doc -> 'orderedIntentIds' ELSE '[]'::jsonb END
    ) AS ord(elem)
    CROSS JOIN jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_doc #> '{targetPlan,targets}') = 'array'
        THEN p_doc #> '{targetPlan,targets}' ELSE '[]'::jsonb END
    ) AS targets(target)
    WHERE jsonb_typeof(ord.elem) = 'string'
      AND targets.target ->> 'symbol' IS NOT NULL
      AND targets.target ->> 'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
    GROUP BY ord.elem #>> '{}', targets.target ->> 'symbol'
    ON CONFLICT (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol) DO NOTHING
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_decision_reference_targets(text, text, text, text, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_execution_decision_reference_targets()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_cycle_id text;
  BEGIN
    IF TG_TABLE_NAME = 'autonomous_cycle_shadow_decisions' THEN
      PERFORM public.insert_execution_decision_reference_targets(
        'SHADOW_DECISION', NEW.cycle_id, NEW.cycle_id, NEW.decision_hash, NEW.document
      );
    ELSIF TG_TABLE_NAME = 'autonomous_cycle_paper_closures' THEN
      PERFORM public.insert_execution_decision_reference_targets(
        'PAPER_CLOSURE', NEW.cycle_id, NEW.cycle_id, NEW.close_decision_hash, NEW.document -> 'document'
      );
    ELSIF TG_TABLE_NAME = 'autonomous_cycle_paper_close_replans' THEN
      PERFORM public.insert_execution_decision_reference_targets(
        'PAPER_CLOSE_REPLAN', NEW.content_hash, NEW.cycle_id, NEW.close_decision_hash, NEW.document -> 'document'
      );
    ELSIF TG_TABLE_NAME = 'execution_decision_admissions' THEN
      SELECT i.cycle_id INTO v_cycle_id
      FROM public.mutation_events AS m
      JOIN public.intents AS i ON i.intent_id = m.intent_id
      WHERE m.event_id = NEW.event_id;

      IF v_cycle_id IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM public.execution_decision_reference_targets AS rt
        WHERE rt.cycle_id = v_cycle_id AND rt.decision_hash = NEW.decision_id
      ) THEN
        PERFORM public.insert_execution_decision_reference_targets(
          'SHADOW_DECISION', d.cycle_id, d.cycle_id, d.decision_hash, d.document
        )
        FROM public.autonomous_cycle_shadow_decisions AS d
        WHERE d.cycle_id = v_cycle_id AND d.decision_hash = NEW.decision_id;

        PERFORM public.insert_execution_decision_reference_targets(
          'PAPER_CLOSURE', c.cycle_id, c.cycle_id, c.close_decision_hash, c.document -> 'document'
        )
        FROM public.autonomous_cycle_paper_closures AS c
        WHERE c.cycle_id = v_cycle_id AND c.close_decision_hash = NEW.decision_id;

        PERFORM public.insert_execution_decision_reference_targets(
          'PAPER_CLOSE_REPLAN', r.content_hash, r.cycle_id, r.close_decision_hash, r.document -> 'document'
        )
        FROM public.autonomous_cycle_paper_close_replans AS r
        WHERE r.cycle_id = v_cycle_id AND r.close_decision_hash = NEW.decision_id;
      END IF;
    END IF;
    RETURN NULL;
  END
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.project_execution_decision_reference_targets() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS autonomous_cycle_shadow_decisions_reference_targets
    ON public.autonomous_cycle_shadow_decisions`
  yield* sql`CREATE TRIGGER autonomous_cycle_shadow_decisions_reference_targets
    AFTER INSERT ON public.autonomous_cycle_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_decision_reference_targets()`

  yield* sql`DROP TRIGGER IF EXISTS autonomous_cycle_paper_closures_reference_targets
    ON public.autonomous_cycle_paper_closures`
  yield* sql`CREATE TRIGGER autonomous_cycle_paper_closures_reference_targets
    AFTER INSERT ON public.autonomous_cycle_paper_closures
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_decision_reference_targets()`

  yield* sql`DROP TRIGGER IF EXISTS autonomous_cycle_paper_close_replans_reference_targets
    ON public.autonomous_cycle_paper_close_replans`
  yield* sql`CREATE TRIGGER autonomous_cycle_paper_close_replans_reference_targets
    AFTER INSERT ON public.autonomous_cycle_paper_close_replans
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_decision_reference_targets()`

  yield* sql`DROP TRIGGER IF EXISTS execution_decision_admissions_reference_targets
    ON public.execution_decision_admissions`
  yield* sql`CREATE TRIGGER execution_decision_admissions_reference_targets
    AFTER INSERT ON public.execution_decision_admissions
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_decision_reference_targets()`

  // Backfill every previously admitted decision via the indexed (cycle_id, decision_hash) keys,
  // plus any decisions created in the last 48 hours to cover in-flight cycles without full-scanning
  // gigabytes of historical unadmitted OBSERVE/shadow documents.
  yield* sql`WITH admitted AS (
      SELECT DISTINCT i.cycle_id, a.decision_id
      FROM public.intents AS i
      JOIN public.mutation_events AS m ON m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED'
      JOIN public.execution_decision_admissions AS a USING (event_id)
    ), candidates AS (
      SELECT d.cycle_id, d.decision_hash, d.document
      FROM admitted AS ad
      JOIN public.autonomous_cycle_shadow_decisions AS d
        ON d.cycle_id = ad.cycle_id AND d.decision_hash = ad.decision_id
      UNION ALL
      SELECT d.cycle_id, d.decision_hash, d.document
      FROM public.autonomous_cycle_shadow_decisions AS d
      WHERE d.created_at >= now() - interval '2 days'
    )
    SELECT count(*)
    FROM candidates AS c
    CROSS JOIN LATERAL public.insert_execution_decision_reference_targets(
      'SHADOW_DECISION', c.cycle_id, c.cycle_id, c.decision_hash, c.document
    )`

  yield* sql`WITH admitted AS (
      SELECT DISTINCT i.cycle_id, a.decision_id
      FROM public.intents AS i
      JOIN public.mutation_events AS m ON m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED'
      JOIN public.execution_decision_admissions AS a USING (event_id)
    ), candidates AS (
      SELECT c.cycle_id, c.close_decision_hash, c.document -> 'document' AS payload
      FROM admitted AS ad
      JOIN public.autonomous_cycle_paper_closures AS c
        ON c.cycle_id = ad.cycle_id AND c.close_decision_hash = ad.decision_id
      UNION ALL
      SELECT c.cycle_id, c.close_decision_hash, c.document -> 'document' AS payload
      FROM public.autonomous_cycle_paper_closures AS c
      WHERE c.created_at >= now() - interval '2 days'
    )
    SELECT count(*)
    FROM candidates AS c
    CROSS JOIN LATERAL public.insert_execution_decision_reference_targets(
      'PAPER_CLOSURE', c.cycle_id, c.cycle_id, c.close_decision_hash, c.payload
    )`

  yield* sql`WITH admitted AS (
      SELECT DISTINCT i.cycle_id, a.decision_id
      FROM public.intents AS i
      JOIN public.mutation_events AS m ON m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED'
      JOIN public.execution_decision_admissions AS a USING (event_id)
    ), candidates AS (
      SELECT r.content_hash, r.cycle_id, r.close_decision_hash, r.document -> 'document' AS payload
      FROM admitted AS ad
      JOIN public.autonomous_cycle_paper_close_replans AS r
        ON r.cycle_id = ad.cycle_id AND r.close_decision_hash = ad.decision_id
      UNION ALL
      SELECT r.content_hash, r.cycle_id, r.close_decision_hash, r.document -> 'document' AS payload
      FROM public.autonomous_cycle_paper_close_replans AS r
      WHERE r.created_at >= now() - interval '2 days'
    )
    SELECT count(*)
    FROM candidates AS c
    CROSS JOIN LATERAL public.insert_execution_decision_reference_targets(
      'PAPER_CLOSE_REPLAN', c.content_hash, c.cycle_id, c.close_decision_hash, c.payload
    )`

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
        SELECT CASE WHEN min(rt.min_reference_price_micros) = max(rt.max_reference_price_micros)
          THEN min(rt.min_reference_price_micros) END AS price_micros
        FROM public.mutation_events AS m
        JOIN public.execution_decision_admissions AS a USING (event_id)
        JOIN public.execution_decision_reference_targets AS rt
          ON rt.cycle_id = i.cycle_id
         AND rt.decision_hash = a.decision_id
         AND rt.intent_id = i.intent_id
         AND rt.symbol = f.symbol
        WHERE m.intent_id = i.intent_id AND m.event_type = 'SUBMIT_STARTED' AND m.occurred_at <= e.occurred_at
          AND o.parent_broker_order_id IS NULL AND i.client_order_id = f.client_order_id AND i.side = f.side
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
