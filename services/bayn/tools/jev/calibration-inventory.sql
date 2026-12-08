-- Repeatable bounded historical Jev v44 calibration inventory (development only).
--
-- Approved standby command (run one New York session at a time, strictly before 2026-12-07):
--   psql -X -q -v ON_ERROR_STOP=1 -At \
--     -v account_id='<verified_account_id>' \
--     -v session_date='2026-11-24' \
--     -f services/bayn/tools/jev/calibration-inventory.sql
--
-- Contract and safety limits:
-- - Read-only REPEATABLE READ transaction with 8s statement_timeout and 2s lock_timeout.
-- - Uses only existing public.* relations granted SELECT to bayn_audit_ro (migration 0226).
-- - Strictly excludes all Dec 7-8 (and later) dates and timestamps (< 2026-12-07T00:00:00Z).
-- - Anchors on autonomous_cycles -> intents -> fills/orders/broker_events/accounting for one
--   New York session, materializes bounded filled entry roots (cap: 5000 cycles, 500 filled roots),
--   and joins autonomous_cycle_shadow_decisions ONLY for exact-v44 generation roots on
--   (cycle_id, decision_hash), detoasting d.document once per matched root via jsonb_to_record.
-- - Ties native broker target/stop outcomes to the exact parent broker order and authority
--   generation (never symbol or calendar day alone). Missing, unverified, application, mixed,
--   ambiguous, cross-generation, or clock-violating outcomes remain UNKNOWN.
-- - Account-level non-crypto cash fees (broker_fee_accounting) are reported separately at
--   session grain and never allocated per trade; missing fee rows remain UNKNOWN (null, never 0).
-- - Verify runtime.inRecovery = true, runtime.currentUser = 'bayn_audit_ro', and
--   runtime.transactionReadOnly = 'on' when executing on bayn-db-ro.

\set ON_ERROR_STOP on
\set QUIET on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '8s';
SET LOCAL lock_timeout = '2s';
SET LOCAL timezone = 'UTC';

\if :{?account_id}
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'Missing required psql variable: -v account_id=<verified_account_id>';
  END $$;
\endif
\if :{?session_date}
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'Missing required psql variable: -v session_date=<YYYY-MM-DD>';
  END $$;
\endif

SELECT (
  length(:'account_id') > 0
  AND :'account_id' = btrim(:'account_id')
  AND :'session_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND CASE
    WHEN :'session_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      THEN :'session_date'::date < DATE '2026-12-07'
    ELSE false
  END
) AS valid_scope \gset
\if :valid_scope
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'Invalid calibration inventory scope: require a non-empty trimmed account_id and a valid YYYY-MM-DD session_date strictly before 2026-12-07 (Dec 7-8 excluded)';
  END $$;
\endif

-- BEGIN CALIBRATION_INVENTORY_QUERY
WITH params AS MATERIALIZED (
  SELECT
    :'account_id'::text AS account_id,
    :'session_date'::date AS session_date,
    'jev'::text AS expected_strategy_name,
    'bayn.jev.protocol.v44'::text AS expected_protocol_schema_version,
    '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'::text AS expected_behavior_hash,
    'ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3'::text AS expected_parameter_hash,
    'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1'::text AS expected_protocol_hash,
    DATE '2026-12-07' AS excluded_from_date,
    TIMESTAMPTZ '2026-12-07T00:00:00Z' AS dev_cutoff_at,
    5000::integer AS max_candidate_cycles,
    500::integer AS max_filled_entry_roots
),
scope AS MATERIALIZED (
  SELECT
    p.*,
    (p.session_date::timestamp AT TIME ZONE 'America/New_York') AS session_start_at,
    LEAST(
      ((p.session_date + 1)::timestamp AT TIME ZONE 'America/New_York'),
      p.dev_cutoff_at
    ) AS session_end_at,
    to_char(
      (p.session_date::timestamp AT TIME ZONE 'America/New_York') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS'
    ) AS session_start_source_ts,
    to_char(
      LEAST(
        ((p.session_date + 1)::timestamp AT TIME ZONE 'America/New_York'),
        p.dev_cutoff_at
      ) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS'
    ) AS session_end_source_ts
  FROM params AS p
  WHERE length(p.account_id) > 0
    AND p.account_id = btrim(p.account_id)
    AND p.session_date < p.excluded_from_date
),
-- Direct parameter predicates allow PostgreSQL to select partial index
-- autonomous_cycles_inference_expense_scope for dates >= 2026-10-05.
session_cycles_limited AS MATERIALIZED (
  SELECT
    c.cycle_id,
    c.account_id,
    c.execution_session_date,
    c.strategy_name,
    c.strategy_protocol_hash,
    c.decision_hash,
    c.execution_open_at,
    c.execution_close_at,
    c.submission_open_at,
    c.created_at AS cycle_created_at,
    c.state AS cycle_state
  FROM public.autonomous_cycles AS c
  WHERE c.account_id = :'account_id'::text
    AND c.execution_session_date = :'session_date'::date
    AND :'session_date'::date < DATE '2026-12-07'
    AND EXISTS (SELECT 1 FROM scope)
  ORDER BY c.cycle_id COLLATE "C"
  LIMIT 5001
),
cycle_bounds AS MATERIALIZED (
  SELECT
    count(*)::integer AS raw_cycle_count,
    (count(*) > 5000) AS cycles_truncated
  FROM session_cycles_limited
),
session_cycles AS MATERIALIZED (
  SELECT c.*
  FROM session_cycles_limited AS c
  CROSS JOIN cycle_bounds AS cb
  WHERE NOT cb.cycles_truncated
),
session_intents AS MATERIALIZED (
  SELECT
    i.intent_id,
    i.account_id,
    i.client_order_id,
    i.cycle_id,
    i.symbol,
    i.side,
    i.order_type,
    i.time_in_force,
    i.quantity_atoms,
    i.limit_price_micros,
    i.protection,
    i.replan_generation_hash,
    i.decision_hash AS intent_decision_hash,
    i.policy_hash AS intent_policy_hash,
    i.authority_generation_hash,
    i.state AS intent_state,
    i.terminal_outcome AS intent_terminal_outcome,
    i.created_at AS intent_created_at,
    c.execution_session_date,
    c.strategy_name AS cycle_strategy_name,
    c.strategy_protocol_hash AS cycle_protocol_hash,
    c.decision_hash AS cycle_decision_hash,
    c.execution_open_at,
    c.execution_close_at,
    c.submission_open_at,
    c.cycle_created_at,
    c.cycle_state,
    g.strategy_name AS generation_strategy_name,
    g.strategy_parameter_schema_version AS generation_protocol_schema_version,
    g.strategy_behavior_hash AS generation_behavior_hash,
    g.strategy_parameter_hash AS generation_parameter_hash,
    g.strategy_protocol_hash AS generation_protocol_hash,
    g.broker_environment AS generation_broker_environment,
    (
      i.strategy_name = s.expected_strategy_name
      AND c.strategy_name = s.expected_strategy_name
      AND c.strategy_protocol_hash = s.expected_protocol_hash
      AND g.generation_hash IS NOT NULL
      AND g.strategy_name = s.expected_strategy_name
      AND g.strategy_parameter_schema_version = s.expected_protocol_schema_version
      AND g.strategy_behavior_hash = s.expected_behavior_hash
      AND g.strategy_parameter_hash = s.expected_parameter_hash
      AND g.strategy_protocol_hash = s.expected_protocol_hash
    ) AS generation_is_exact_v44
  FROM session_cycles AS c
  JOIN scope AS s
    ON s.account_id = c.account_id
  JOIN public.intents AS i
    ON i.account_id = c.account_id
   AND i.cycle_id = c.cycle_id
  LEFT JOIN public.authority_generations AS g
    ON g.generation_hash = i.authority_generation_hash
   AND g.account_id = i.account_id
),
session_symbols AS MATERIALIZED (
  SELECT DISTINCT account_id, symbol
  FROM session_intents
),
-- Collect fills bound to session intents via fills_account_intent_idx, plus any
-- intent_id-null fills on session symbols inside the NY session via fills_account_source_order_idx.
session_fills_raw AS MATERIALIZED (
  SELECT
    f.event_id,
    f.account_id,
    f.fill_id,
    f.broker_order_id,
    f.client_order_id,
    f.intent_id,
    f.symbol,
    f.side,
    f.quantity_atoms,
    f.price_atoms,
    f.fee_micros,
    f.source_timestamp,
    e.occurred_at,
    e.observed_at,
    e.source_sequence
  FROM session_intents AS si
  JOIN scope AS s ON true
  JOIN public.fills AS f
    ON f.account_id = si.account_id
   AND f.intent_id = si.intent_id
  JOIN public.broker_events AS e
    ON e.event_id = f.event_id
   AND e.account_id = f.account_id
   AND e.event_kind = 'FILL'
  WHERE e.occurred_at < s.session_end_at
    AND e.observed_at < s.dev_cutoff_at
  UNION ALL
  SELECT
    f.event_id,
    f.account_id,
    f.fill_id,
    f.broker_order_id,
    f.client_order_id,
    f.intent_id,
    f.symbol,
    f.side,
    f.quantity_atoms,
    f.price_atoms,
    f.fee_micros,
    f.source_timestamp,
    e.occurred_at,
    e.observed_at,
    e.source_sequence
  FROM session_symbols AS sym
  JOIN scope AS s
    ON s.account_id = sym.account_id
  JOIN public.fills AS f
    ON f.account_id = sym.account_id
   AND f.symbol = sym.symbol
   AND f.intent_id IS NULL
   AND f.source_timestamp COLLATE "C" >= s.session_start_source_ts COLLATE "C"
   AND f.source_timestamp COLLATE "C" < s.session_end_source_ts COLLATE "C"
  JOIN public.broker_events AS e
    ON e.event_id = f.event_id
   AND e.account_id = f.account_id
   AND e.event_kind = 'FILL'
  WHERE e.occurred_at >= s.session_start_at
    AND e.occurred_at < s.session_end_at
    AND e.observed_at < s.dev_cutoff_at
),
session_fills AS MATERIALIZED (
  SELECT
    f.*,
    t.transaction_id,
    t.realized_pnl_micros,
    rec.receipt_id,
    rec.recorded_at AS receipt_recorded_at,
    (
      t.transaction_id IS NOT NULL
      AND rec.receipt_id IS NOT NULL
      AND t.account_id = f.account_id
      AND t.symbol = f.symbol
      AND t.side = f.side
      AND t.quantity_atoms = f.quantity_atoms
      AND t.price_atoms = f.price_atoms
      AND t.fee_micros = f.fee_micros
      AND t.occurred_at = f.occurred_at
      AND f.observed_at >= f.occurred_at
      AND rec.recorded_at < s.dev_cutoff_at
      AND rec.intent_id IS NOT DISTINCT FROM t.intent_id
      AND (f.intent_id IS NULL OR t.intent_id = f.intent_id)
    ) AS accounting_verified
  FROM session_fills_raw AS f
  JOIN scope AS s ON true
  LEFT JOIN public.accounting_transactions AS t
    ON t.broker_event_id = f.event_id
   AND t.account_id = f.account_id
  LEFT JOIN public.accounting_receipts AS rec
    ON rec.broker_event_id = f.event_id
),
fill_order_ids AS MATERIALIZED (
  SELECT DISTINCT account_id, broker_order_id
  FROM session_fills
),
fill_orders_raw AS MATERIALIZED (
  SELECT
    o.account_id,
    o.broker_order_id,
    o.client_order_id,
    o.intent_id,
    o.symbol,
    o.side,
    o.order_type,
    o.time_in_force,
    o.quantity_atoms,
    o.filled_quantity_atoms,
    o.limit_price_micros,
    o.stop_price_micros,
    o.parent_broker_order_id,
    o.status,
    o.broker_updated_at,
    e.event_id,
    e.occurred_at,
    e.observed_at,
    e.source_sequence
  FROM fill_order_ids AS fo
  JOIN scope AS s ON true
  JOIN public.orders AS o
    ON o.account_id = fo.account_id
   AND o.broker_order_id = fo.broker_order_id
  JOIN public.broker_events AS e
    ON e.event_id = o.event_id
   AND e.account_id = o.account_id
   AND e.event_kind = 'ORDER'
  WHERE e.occurred_at < s.session_end_at
    AND e.observed_at < s.dev_cutoff_at
),
missing_parent_order_ids AS MATERIALIZED (
  SELECT DISTINCT r.account_id, r.parent_broker_order_id AS broker_order_id
  FROM fill_orders_raw AS r
  WHERE r.parent_broker_order_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM fill_order_ids AS fo
      WHERE fo.account_id = r.account_id
        AND fo.broker_order_id = r.parent_broker_order_id
    )
),
extra_parent_orders_raw AS MATERIALIZED (
  SELECT
    o.account_id,
    o.broker_order_id,
    o.client_order_id,
    o.intent_id,
    o.symbol,
    o.side,
    o.order_type,
    o.time_in_force,
    o.quantity_atoms,
    o.filled_quantity_atoms,
    o.limit_price_micros,
    o.stop_price_micros,
    o.parent_broker_order_id,
    o.status,
    o.broker_updated_at,
    e.event_id,
    e.occurred_at,
    e.observed_at,
    e.source_sequence
  FROM missing_parent_order_ids AS mp
  JOIN scope AS s ON true
  JOIN public.orders AS o
    ON o.account_id = mp.account_id
   AND o.broker_order_id = mp.broker_order_id
  JOIN public.broker_events AS e
    ON e.event_id = o.event_id
   AND e.account_id = o.account_id
   AND e.event_kind = 'ORDER'
  WHERE e.occurred_at < s.session_end_at
    AND e.observed_at < s.dev_cutoff_at
),
all_orders_raw AS MATERIALIZED (
  SELECT * FROM fill_orders_raw
  UNION ALL
  SELECT * FROM extra_parent_orders_raw
),
order_latest AS MATERIALIZED (
  SELECT DISTINCT ON (account_id, broker_order_id)
    account_id,
    broker_order_id,
    client_order_id AS latest_client_order_id,
    intent_id AS latest_intent_id,
    symbol AS latest_symbol,
    side AS latest_side,
    order_type AS latest_order_type,
    time_in_force AS latest_time_in_force,
    quantity_atoms AS latest_quantity_atoms,
    filled_quantity_atoms AS latest_filled_quantity_atoms,
    limit_price_micros AS latest_limit_price_micros,
    stop_price_micros AS latest_stop_price_micros,
    parent_broker_order_id AS latest_parent_broker_order_id,
    status AS latest_status,
    broker_updated_at AS latest_broker_updated_at
  FROM all_orders_raw
  ORDER BY account_id, broker_order_id, broker_updated_at COLLATE "C" DESC, source_sequence DESC, event_id COLLATE "C" DESC
),
order_agg AS MATERIALIZED (
  SELECT
    account_id,
    broker_order_id,
    count(DISTINCT (order_type, parent_broker_order_id, side, symbol))::integer AS role_variants,
    count(DISTINCT intent_id)::integer AS non_null_intent_variants,
    min(occurred_at) AS first_order_occurred_at,
    min(broker_updated_at COLLATE "C") AS first_broker_updated_at
  FROM all_orders_raw
  GROUP BY account_id, broker_order_id
),
order_summary AS MATERIALIZED (
  SELECT
    l.*,
    a.role_variants,
    a.non_null_intent_variants,
    (a.role_variants = 1 AND a.non_null_intent_variants <= 1) AS order_role_unambiguous,
    a.first_order_occurred_at,
    a.first_broker_updated_at
  FROM order_latest AS l
  JOIN order_agg AS a
    USING (account_id, broker_order_id)
),
-- Identify parent fills for candidate entry intents (excluding standalone protection, replan,
-- and application closure intents).
parent_fill_matches AS MATERIALIZED (
  SELECT
    si.*,
    f.event_id AS fill_event_id,
    f.fill_id,
    f.broker_order_id AS parent_broker_order_id,
    f.quantity_atoms AS fill_quantity_atoms,
    f.price_atoms AS fill_price_atoms,
    f.fee_micros AS fill_fee_micros,
    f.source_timestamp AS fill_source_timestamp,
    f.occurred_at AS fill_occurred_at,
    f.accounting_verified AS fill_accounting_verified,
    f.realized_pnl_micros AS fill_realized_pnl_micros,
    (o.broker_order_id IS NOT NULL) AS parent_order_observed,
    COALESCE(o.order_role_unambiguous, false) AS parent_order_role_unambiguous,
    o.latest_order_type AS parent_order_type,
    o.latest_status AS parent_order_status,
    o.latest_limit_price_micros AS parent_limit_price_micros,
    o.first_order_occurred_at AS parent_first_order_occurred_at
  FROM session_intents AS si
  JOIN session_fills AS f
    ON f.account_id = si.account_id
   AND f.symbol = si.symbol
   AND f.side = si.side
   AND f.client_order_id = si.client_order_id
  LEFT JOIN order_summary AS o
    ON o.account_id = f.account_id
   AND o.broker_order_id = f.broker_order_id
  WHERE si.replan_generation_hash IS NULL
    AND COALESCE(si.protection ->> '_tag', '') NOT IN ('Oco', 'EquityShortOco', 'StopLimit', 'EquityShortStopLimit')
    AND (f.intent_id = si.intent_id OR (f.intent_id IS NULL AND o.latest_intent_id = si.intent_id))
    AND (
      o.broker_order_id IS NULL
      OR (
        o.latest_parent_broker_order_id IS NULL
        AND o.latest_client_order_id = si.client_order_id
        AND o.latest_symbol = si.symbol
        AND o.latest_side = si.side
      )
    )
    AND (
      si.protection IS NOT NULL
      OR (
        NOT EXISTS (
          SELECT 1
          FROM public.autonomous_cycle_paper_closures AS cl
          CROSS JOIN LATERAL jsonb_to_record(cl.document) AS cd("document" jsonb)
          WHERE cl.cycle_id = si.cycle_id
            AND jsonb_typeof(cd."document" -> 'orderedIntentIds') = 'array'
            AND (cd."document" -> 'orderedIntentIds') ? si.intent_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.autonomous_cycle_paper_close_replans AS cr
          CROSS JOIN LATERAL jsonb_to_record(cr.document) AS cd("document" jsonb)
          WHERE cr.cycle_id = si.cycle_id
            AND jsonb_typeof(cd."document" -> 'orderedIntentIds') = 'array'
            AND (cd."document" -> 'orderedIntentIds') ? si.intent_id
        )
      )
    )
),
parent_roots_limited AS MATERIALIZED (
  SELECT
    account_id,
    cycle_id,
    execution_session_date,
    intent_id AS entry_intent_id,
    client_order_id AS entry_client_order_id,
    parent_broker_order_id,
    symbol,
    side AS entry_side,
    order_type AS intent_order_type,
    time_in_force AS intent_time_in_force,
    quantity_atoms AS intent_quantity_atoms,
    limit_price_micros AS intent_limit_price_micros,
    protection AS entry_protection,
    intent_decision_hash,
    intent_policy_hash,
    authority_generation_hash,
    intent_created_at,
    cycle_strategy_name,
    cycle_protocol_hash,
    cycle_decision_hash,
    execution_open_at,
    execution_close_at,
    submission_open_at,
    cycle_created_at,
    cycle_state,
    generation_strategy_name,
    generation_protocol_schema_version,
    generation_behavior_hash,
    generation_parameter_hash,
    generation_protocol_hash,
    generation_broker_environment,
    generation_is_exact_v44,
    bool_and(parent_order_observed) AS parent_order_observed,
    bool_and(parent_order_role_unambiguous) AS parent_order_role_unambiguous,
    count(*)::integer AS parent_fill_count,
    sum(fill_quantity_atoms) AS parent_filled_atoms,
    bool_and(fill_accounting_verified) AS parent_fills_all_accounted,
    sum(fill_fee_micros) FILTER (WHERE fill_accounting_verified) AS parent_verified_direct_fee_micros,
    sum(fill_realized_pnl_micros) FILTER (WHERE fill_accounting_verified) AS parent_verified_realized_pnl_micros,
    min(fill_source_timestamp COLLATE "C") AS first_parent_fill_source_ts,
    max(fill_source_timestamp COLLATE "C") AS last_parent_fill_source_ts,
    min(fill_occurred_at) AS first_parent_fill_occurred_at,
    max(fill_occurred_at) AS last_parent_fill_occurred_at
  FROM parent_fill_matches
  GROUP BY
    account_id,
    cycle_id,
    execution_session_date,
    intent_id,
    client_order_id,
    parent_broker_order_id,
    symbol,
    side,
    order_type,
    time_in_force,
    quantity_atoms,
    limit_price_micros,
    protection,
    intent_decision_hash,
    intent_policy_hash,
    authority_generation_hash,
    intent_created_at,
    cycle_strategy_name,
    cycle_protocol_hash,
    cycle_decision_hash,
    execution_open_at,
    execution_close_at,
    submission_open_at,
    cycle_created_at,
    cycle_state,
    generation_strategy_name,
    generation_protocol_schema_version,
    generation_behavior_hash,
    generation_parameter_hash,
    generation_protocol_hash,
    generation_broker_environment,
    generation_is_exact_v44
  ORDER BY
    min(fill_source_timestamp COLLATE "C"),
    intent_id COLLATE "C",
    parent_broker_order_id COLLATE "C"
  LIMIT 501
),
root_bounds AS MATERIALIZED (
  SELECT
    (SELECT count(*)::integer FROM parent_roots_limited) AS raw_root_count,
    ((SELECT count(*) FROM parent_roots_limited) > 500) AS roots_truncated,
    (cb.cycles_truncated OR (SELECT count(*) FROM parent_roots_limited) > 500) AS truncated
  FROM cycle_bounds AS cb
),
parent_roots AS MATERIALIZED (
  SELECT
    r.*,
    submit.occurred_at AS first_submit_started_at,
    (count(*) OVER (PARTITION BY r.account_id, r.entry_intent_id))::integer AS parent_orders_for_intent,
    (
      r.first_parent_fill_occurred_at >= s.session_start_at
      AND r.last_parent_fill_occurred_at < s.session_end_at
    ) AS parent_fills_in_session_window,
    (
      r.execution_open_at <= r.first_parent_fill_occurred_at
      AND r.submission_open_at <= r.first_parent_fill_occurred_at
      AND r.cycle_created_at <= r.first_parent_fill_occurred_at
      AND r.intent_created_at <= r.first_parent_fill_occurred_at
      AND (submit.occurred_at IS NULL OR submit.occurred_at <= r.first_parent_fill_occurred_at)
    ) AS base_opening_precedes_fills
  FROM parent_roots_limited AS r
  CROSS JOIN scope AS s
  CROSS JOIN root_bounds AS rb
  LEFT JOIN public.mutation_events AS submit
    ON submit.intent_id = r.entry_intent_id
   AND submit.operation = 'SUBMIT'
   AND submit.sequence = 1
   AND submit.event_type = 'SUBMIT_STARTED'
   AND submit.occurred_at < s.dev_cutoff_at
  WHERE NOT rb.truncated
),
-- Join autonomous_cycle_shadow_decisions ONLY for exact-v44 generation filled entry roots,
-- detoasting each shadow document once per matched root via LATERAL jsonb_to_record.
v44_shadow_extract AS MATERIALIZED (
  SELECT
    r.entry_intent_id,
    r.parent_broker_order_id,
    (d.cycle_id IS NOT NULL) AS shadow_decision_found,
    d.decision_hash AS shadow_decision_hash,
    d.created_at AS shadow_decision_created_at,
    (
      d.cycle_id IS NOT NULL
      AND top."schemaVersion" = 'bayn.paper-cycle-decision.v2'
      AND top."mode" = 'PAPER'
      AND top."dispatchable" = 'true'::jsonb
      AND top."contentHash" = d.decision_hash
    ) AS shadow_envelope_ok,
    (
      d.cycle_id IS NOT NULL
      AND b."accountId" = r.account_id
      AND b."cycleId" = r.cycle_id
      AND b."strategyName" = s.expected_strategy_name
      AND b."strategyProtocolHash" = s.expected_protocol_hash
      AND b."strategyDecisionHash" = r.intent_decision_hash
      AND b."policyHash" = r.intent_policy_hash
      AND b."authorityGenerationHash" = r.authority_generation_hash
    ) AS shadow_bindings_ok,
    COALESCE(target_binding.matched_intent_ordinals = 1, false) AS shadow_intent_bound_ok,
    (
      d.cycle_id IS NOT NULL
      AND sd."schemaVersion" = 'bayn.jev-entry-target.v7'
      AND sd."strategy" = s.expected_strategy_name
      AND sd."sessionDate" = r.execution_session_date::text
      AND obs."schemaVersion" = 'bayn.jev-observation.v1'
      AND obs."cycleId" = r.cycle_id
      AND obs."authorityGenerationHash" = r.authority_generation_hash
      AND obs."portfolio" ->> 'purpose' = 'ENTRY'
      AND obs."portfolio" #>> '{brokerState,account,accountId}' = r.account_id
      AND obs."protocol" ->> 'schemaVersion' = s.expected_protocol_schema_version
      AND bp."schemaVersion" = 'bayn.jev-batch-plan.v8'
      AND bp."cycleId" = r.cycle_id
      AND bp."authorityGenerationHash" = r.authority_generation_hash
      AND bp."protocolHash" = s.expected_parameter_hash
      AND br."schemaVersion" = 'bayn.jev-batch-result.v1'
      AND br."batchId" = bp."batchId"
      AND jsonb_typeof(sd."selectedSymbols") = 'array'
      AND jsonb_array_length(sd."selectedSymbols") = 1
      AND sd."selectedSymbols" ? r.symbol
    ) AS shadow_v44_strategy_ok,
    clock_extract.observed_at AS decision_observed_at,
    clock_extract.decided_at AS decision_decided_at,
    (
      d.cycle_id IS NOT NULL
      AND d.created_at <= r.first_parent_fill_occurred_at
      AND clock_extract.observed_at IS NOT NULL
      AND clock_extract.decided_at IS NOT NULL
      AND clock_extract.observed_at <= clock_extract.decided_at
      AND clock_extract.decided_at <= d.created_at
    ) AS shadow_clock_ok,
    plan_extract.plan_schema_version,
    plan_extract.selected_proposal_id,
    plan_extract.selected_setup,
    plan_extract.plan_stop_price_micros,
    plan_extract.plan_stop_limit_price_micros,
    plan_extract.plan_profit_limit_price_micros,
    plan_extract.modeled_gain_micros,
    plan_extract.modeled_loss_micros,
    plan_extract.exit_plan_and_protection_ok,
    support_extract.selected_structural_support,
    support_extract.setup_noul,
    support_extract.stop_noul,
    support_extract.obstruction_noul
  FROM parent_roots AS r
  CROSS JOIN scope AS s
  LEFT JOIN public.autonomous_cycle_shadow_decisions AS d
    ON d.cycle_id = r.cycle_id
   AND d.decision_hash = r.cycle_decision_hash
  LEFT JOIN LATERAL jsonb_to_record(d.document) AS top(
    "schemaVersion" text,
    "mode" text,
    "dispatchable" jsonb,
    "contentHash" text,
    "bindings" jsonb,
    "orderedIntentIds" jsonb,
    "targetPlan" jsonb,
    "strategyDecision" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(top."bindings") = 'object' THEN top."bindings" END
  ) AS b(
    "accountId" text,
    "cycleId" text,
    "strategyName" text,
    "strategyProtocolHash" text,
    "strategyDecisionHash" text,
    "policyHash" text,
    "authorityGenerationHash" text
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(top."strategyDecision") = 'object' THEN top."strategyDecision" END
  ) AS sd(
    "schemaVersion" text,
    "strategy" text,
    "sessionDate" text,
    "observedAt" text,
    "decidedAt" text,
    "selectedSymbols" jsonb,
    "exitPolicy" jsonb,
    "evidence" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(sd."evidence") = 'object' THEN sd."evidence" END
  ) AS ev(
    "observation" jsonb,
    "batchPlan" jsonb,
    "batchResult" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(ev."observation") = 'object' THEN ev."observation" END
  ) AS obs(
    "schemaVersion" text,
    "cycleId" text,
    "authorityGenerationHash" text,
    "portfolio" jsonb,
    "protocol" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(ev."batchPlan") = 'object' THEN ev."batchPlan" END
  ) AS bp(
    "schemaVersion" text,
    "cycleId" text,
    "authorityGenerationHash" text,
    "protocolHash" text,
    "batchId" text,
    "candidates" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(ev."batchResult") = 'object' THEN ev."batchResult" END
  ) AS br(
    "schemaVersion" text,
    "batchId" text,
    "candidates" jsonb
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT count(*)::integer AS matched_intent_ordinals
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(top."orderedIntentIds") = 'array'
          THEN top."orderedIntentIds"
        ELSE '[]'::jsonb
      END
    ) WITH ORDINALITY AS ord(intent_id, pos)
    JOIN jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(top."targetPlan" -> 'intentTargets') = 'array'
          THEN top."targetPlan" -> 'intentTargets'
        ELSE '[]'::jsonb
      END
    ) WITH ORDINALITY AS tgt(target, pos)
      ON tgt.pos = ord.pos
    WHERE ord.intent_id = r.entry_intent_id
      AND tgt.target ->> 'symbol' = r.symbol
      AND tgt.target ->> 'side' = r.entry_side
      AND tgt.target ->> 'quantityAtoms' = r.intent_quantity_atoms::text
      AND tgt.target ->> 'accountId' = r.account_id
      AND tgt.target ->> 'cycleId' = r.cycle_id
      AND tgt.target ->> 'decisionHash' = r.intent_decision_hash
      AND tgt.target ->> 'policyHash' = r.intent_policy_hash
  ) AS target_binding ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT
      CASE
        WHEN sd."observedAt" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?Z$'
          THEN (sd."observedAt")::timestamptz
      END AS observed_at,
      CASE
        WHEN sd."decidedAt" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?Z$'
          THEN (sd."decidedAt")::timestamptz
      END AS decided_at
  ) AS clock_extract ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT
      plan ->> 'schemaVersion' AS plan_schema_version,
      plan #>> '{levels,proposalId}' AS selected_proposal_id,
      plan #>> '{levels,source,setup}' AS selected_setup,
      CASE
        WHEN plan #>> '{levels,stopPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
          THEN (plan #>> '{levels,stopPriceMicros}')::numeric(39, 0)
      END AS plan_stop_price_micros,
      CASE
        WHEN plan #>> '{levels,stopLimitPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
          THEN (plan #>> '{levels,stopLimitPriceMicros}')::numeric(39, 0)
      END AS plan_stop_limit_price_micros,
      CASE
        WHEN plan #>> '{levels,profitLimitPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
          THEN (plan #>> '{levels,profitLimitPriceMicros}')::numeric(39, 0)
      END AS plan_profit_limit_price_micros,
      CASE
        WHEN plan ->> 'schemaVersion' = 'bayn.jev-funded-exit-plan.v4'
         AND plan ->> 'estimatedTargetNetMicros' ~ '^[1-9][0-9]{0,38}$'
         AND plan ->> 'acquisitionCostMicros' ~ '^[1-9][0-9]{0,38}$'
          THEN (plan ->> 'estimatedTargetNetMicros')::numeric(39, 0) - (plan ->> 'acquisitionCostMicros')::numeric(39, 0)
        WHEN plan ->> 'schemaVersion' = 'bayn.jev-short-funded-exit-plan.v1'
         AND plan ->> 'estimatedTargetPnlMicros' ~ '^-?(?:0|[1-9][0-9]{0,38})$'
          THEN (plan ->> 'estimatedTargetPnlMicros')::numeric(39, 0)
      END AS modeled_gain_micros,
      CASE
        WHEN plan ->> 'schemaVersion' = 'bayn.jev-funded-exit-plan.v4'
         AND plan ->> 'acquisitionCostMicros' ~ '^[1-9][0-9]{0,38}$'
         AND plan ->> 'estimatedStopNetMicros' ~ '^[1-9][0-9]{0,38}$'
          THEN (plan ->> 'acquisitionCostMicros')::numeric(39, 0) - (plan ->> 'estimatedStopNetMicros')::numeric(39, 0)
        WHEN plan ->> 'schemaVersion' = 'bayn.jev-short-funded-exit-plan.v1'
         AND plan ->> 'estimatedStopPnlMicros' ~ '^-?(?:0|[1-9][0-9]{0,38})$'
          THEN -((plan ->> 'estimatedStopPnlMicros')::numeric(39, 0))
      END AS modeled_loss_micros,
      (
        jsonb_typeof(plan) = 'object'
        AND plan #>> '{levels,symbol}' = r.symbol
        AND plan #>> '{levels,proposalId}' ~ '^[0-9a-f]{64}$'
        AND plan #>> '{levels,stopPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
        AND plan #>> '{levels,stopLimitPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
        AND plan #>> '{levels,profitLimitPriceMicros}' ~ '^[1-9][0-9]{0,38}$'
        AND (
          (
            r.entry_side = 'BUY'
            AND plan ->> 'schemaVersion' = 'bayn.jev-funded-exit-plan.v4'
            AND plan #>> '{levels,source,setup}' IN ('SUPPORT_RECOVERY', 'BASE_BREAKOUT')
          )
          OR (
            r.entry_side = 'SELL'
            AND r.symbol NOT LIKE '%/%'
            AND plan ->> 'schemaVersion' = 'bayn.jev-short-funded-exit-plan.v1'
            AND plan #>> '{levels,source,setup}' IN ('RESISTANCE_REJECTION', 'BASE_BREAKDOWN')
          )
        )
        AND (
          r.entry_protection IS NULL
          OR (
            r.entry_protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'Bracket' ELSE 'EquityShortBracket' END
            AND r.entry_protection ->> 'stopPriceMicros' = plan #>> '{levels,stopPriceMicros}'
            AND r.entry_protection ->> 'stopLimitPriceMicros' = plan #>> '{levels,stopLimitPriceMicros}'
            AND r.entry_protection ->> 'profitLimitPriceMicros' = plan #>> '{levels,profitLimitPriceMicros}'
          )
        )
      ) AS exit_plan_and_protection_ok
    FROM (
      SELECT sd."exitPolicy" #> ARRAY['plans', r.symbol] AS plan
    ) AS p
  ) AS plan_extract ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT
      CASE
        WHEN count(*) = 1
         AND bool_and(cand_ok)
         AND min(setup_noul) IS NOT NULL
         AND min(stop_noul) IS NOT NULL
         AND min(obstruction_noul) IS NOT NULL
         AND min(setup_noul) >= 0.7::numeric
         AND min(setup_noul) <= 1.0::numeric
         AND min(stop_noul) >= 0.7::numeric
         AND min(stop_noul) <= 1.0::numeric
         AND min(obstruction_noul) >= 0.0::numeric
         AND min(obstruction_noul) <= 0.3::numeric
          THEN LEAST(min(setup_noul), min(stop_noul), 1.0::numeric - min(obstruction_noul))
      END AS selected_structural_support,
      CASE WHEN count(*) = 1 AND bool_and(cand_ok) THEN min(setup_noul) END AS setup_noul,
      CASE WHEN count(*) = 1 AND bool_and(cand_ok) THEN min(stop_noul) END AS stop_noul,
      CASE WHEN count(*) = 1 AND bool_and(cand_ok) THEN min(obstruction_noul) END AS obstruction_noul
    FROM (
      SELECT
        (
          cand ->> 'status' = 'RESOLVED'
          AND cand #>> '{resolution,status}' = 'RECORDED'
          AND cand #>> '{resolution,requestId}' = cand ->> 'requestId'
          AND cand #>> '{resolution,receiptHash}' = cand #>> '{receipt,receiptHash}'
          AND cand #>> '{receipt,requestId}' = cand ->> 'requestId'
          AND cand #>> '{receipt,outcome,status}' = 'COMPLETED'
          AND cand #>> '{receipt,outcome,completion,handoff,disposition,status}' = 'READY'
          AND cand #>> '{receipt,outcome,completion,jev,status}' = 'RECEIVED'
          AND cand #>> '{receipt,outcome,completion,jev,inference,requestHash}'
            = cand #>> '{receipt,outcome,completion,handoff,disposition,jevRequestHash}'
          AND (
            SELECT count(*)
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(bp."candidates") = 'array' THEN bp."candidates"
                ELSE '[]'::jsonb
              END
            ) AS pc(plan_cand)
            WHERE pc.plan_cand ->> 'symbol' = r.symbol
              AND pc.plan_cand ->> 'status' = 'REQUESTED'
              AND pc.plan_cand #>> '{request,requestId}' = cand ->> 'requestId'
          ) = 1
          AND (
            SELECT count(*)
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(cand #> '{receipt,outcome,completion,handoff,disposition,evaluation,proposals}') = 'array'
                  THEN cand #> '{receipt,outcome,completion,handoff,disposition,evaluation,proposals}'
                ELSE '[]'::jsonb
              END
            ) AS pr(prop)
            WHERE pr.prop ->> 'proposalId' = plan_extract.selected_proposal_id
              AND pr.prop ->> 'symbol' = r.symbol
              AND pr.prop #>> '{source,setup}' = plan_extract.selected_setup
              AND pr.prop ->> 'stopPriceMicros' = plan_extract.plan_stop_price_micros::text
              AND pr.prop ->> 'stopLimitPriceMicros' = plan_extract.plan_stop_limit_price_micros::text
              AND pr.prop ->> 'profitLimitPriceMicros' = plan_extract.plan_profit_limit_price_micros::text
          ) = 1
        ) AS cand_ok,
        CASE
          WHEN answers -> q.setup_q ->> 'type' = 'noul'
           AND jsonb_typeof(answers -> q.setup_q -> 'noul') = 'number'
            THEN (answers -> q.setup_q ->> 'noul')::numeric
        END AS setup_noul,
        CASE
          WHEN answers -> q.stop_q ->> 'type' = 'noul'
           AND jsonb_typeof(answers -> q.stop_q -> 'noul') = 'number'
            THEN (answers -> q.stop_q ->> 'noul')::numeric
        END AS stop_noul,
        CASE
          WHEN answers -> q.obstruction_q ->> 'type' = 'noul'
           AND jsonb_typeof(answers -> q.obstruction_q -> 'noul') = 'number'
            THEN (answers -> q.obstruction_q ->> 'noul')::numeric
        END AS obstruction_noul
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(br."candidates") = 'array' THEN br."candidates"
          ELSE '[]'::jsonb
        END
      ) AS bc(cand)
      CROSS JOIN LATERAL (
        SELECT cand #> '{receipt,outcome,completion,jev,inference,response,answers}' AS answers
      ) AS ans
      CROSS JOIN LATERAL (
        SELECT
          prefix || '_' || slug || '_confirmed' AS setup_q,
          prefix || '_' || slug || '_stop_invalidates' AS stop_q,
          prefix || '_' || slug || '_target_obstructed' AS obstruction_q
        FROM (
          SELECT
            CASE WHEN r.symbol LIKE '%/%' THEN 'crypto' ELSE 'equity' END AS prefix,
            CASE plan_extract.selected_setup
              WHEN 'SUPPORT_RECOVERY' THEN 'support_recovery'
              WHEN 'BASE_BREAKOUT' THEN 'base_breakout'
              WHEN 'RESISTANCE_REJECTION' THEN 'resistance_rejection'
              WHEN 'BASE_BREAKDOWN' THEN 'base_breakdown'
            END AS slug
        ) AS names
        WHERE slug IS NOT NULL
      ) AS q
      WHERE bc.cand ->> 'symbol' = r.symbol
    ) AS matched_candidate
  ) AS support_extract ON d.cycle_id IS NOT NULL AND plan_extract.exit_plan_and_protection_ok
  WHERE r.generation_is_exact_v44
),
-- Tie closing fills strictly to each root's exact parent broker order, cycle, and authority generation.
closing_fills_attributed AS MATERIALIZED (
  SELECT
    r.entry_intent_id,
    r.parent_broker_order_id,
    cf.event_id AS fill_event_id,
    cf.quantity_atoms,
    cf.price_atoms,
    cf.fee_micros,
    cf.realized_pnl_micros,
    cf.source_timestamp,
    cf.occurred_at,
    cf.accounting_verified,
    (
      cf.source_timestamp COLLATE "C" >= r.first_parent_fill_source_ts COLLATE "C"
      AND cf.occurred_at >= r.first_parent_fill_occurred_at
    ) AS after_parent_fill,
    CASE
      -- 1. Bracket child directly referencing this exact parent_broker_order_id.
      WHEN co.latest_parent_broker_order_id = r.parent_broker_order_id THEN
        CASE
          WHEN NOT co.order_role_unambiguous THEN 'AMBIGUOUS_NATIVE_ROLE'
          WHEN r.entry_protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'Bracket' ELSE 'EquityShortBracket' END
           AND co.latest_order_type = 'LIMIT'
           AND co.latest_stop_price_micros IS NULL
           AND r.entry_protection ->> 'profitLimitPriceMicros' ~ '^[1-9][0-9]{0,38}$'
           AND co.latest_limit_price_micros = (r.entry_protection ->> 'profitLimitPriceMicros')::numeric(39, 0)
           AND (
             CASE
               WHEN r.entry_side = 'BUY'
                 THEN cf.price_atoms >= (r.entry_protection ->> 'profitLimitPriceMicros')::numeric(39, 0) * 1000
               ELSE cf.price_atoms <= (r.entry_protection ->> 'profitLimitPriceMicros')::numeric(39, 0) * 1000
             END
           )
            THEN 'NATIVE_TARGET'
          WHEN r.entry_protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'Bracket' ELSE 'EquityShortBracket' END
           AND co.latest_order_type = 'STOP_LIMIT'
           AND r.entry_protection ->> 'stopPriceMicros' ~ '^[1-9][0-9]{0,38}$'
           AND r.entry_protection ->> 'stopLimitPriceMicros' ~ '^[1-9][0-9]{0,38}$'
           AND co.latest_stop_price_micros = (r.entry_protection ->> 'stopPriceMicros')::numeric(39, 0)
           AND co.latest_limit_price_micros = (r.entry_protection ->> 'stopLimitPriceMicros')::numeric(39, 0)
            THEN 'NATIVE_STOP'
          ELSE 'UNVERIFIED_NATIVE_CHILD'
        END
      -- 2. Opposite-side fill on the entry intent itself without matching parent_broker_order_id.
      WHEN cf.intent_id = r.entry_intent_id OR co.latest_intent_id = r.entry_intent_id THEN
        'UNVERIFIED_NATIVE_CHILD'
      -- 3. Standalone protection or application close intent in the same cycle.
      WHEN ci.intent_id IS NOT NULL THEN
        CASE
          WHEN ci.authority_generation_hash <> r.authority_generation_hash THEN 'CROSS_GENERATION_EXIT'
          WHEN ci.protection IS NULL THEN
            CASE
              WHEN r.cycle_decision_hash IS NOT NULL AND (
                EXISTS (
                  SELECT 1
                  FROM public.autonomous_cycle_paper_closures AS cl
                  CROSS JOIN LATERAL jsonb_to_record(cl.document) AS cd("entryDecisionHash" text, "document" jsonb)
                  WHERE cl.cycle_id = r.cycle_id
                    AND cd."entryDecisionHash" = r.cycle_decision_hash
                    AND jsonb_typeof(cd."document" -> 'orderedIntentIds') = 'array'
                    AND (cd."document" -> 'orderedIntentIds') ? ci.intent_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM public.autonomous_cycle_paper_close_replans AS cr
                  CROSS JOIN LATERAL jsonb_to_record(cr.document) AS cd("entryDecisionHash" text, "document" jsonb)
                  WHERE cr.cycle_id = r.cycle_id
                    AND cd."entryDecisionHash" = r.cycle_decision_hash
                    AND jsonb_typeof(cd."document" -> 'orderedIntentIds') = 'array'
                    AND (cd."document" -> 'orderedIntentIds') ? ci.intent_id
                )
              ) THEN 'APPLICATION_EXIT'
              ELSE 'UNBOUND_PROTECTION_EXIT'
            END
          WHEN ci.protection ->> 'entryDecisionHash' IS DISTINCT FROM r.cycle_decision_hash THEN 'UNBOUND_PROTECTION_EXIT'
          WHEN ci.protection ->> '_tag' IN ('Oco', 'EquityShortOco')
           AND ci.protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'Oco' ELSE 'EquityShortOco' END THEN
            CASE
              WHEN co.broker_order_id IS NULL OR NOT co.order_role_unambiguous THEN 'AMBIGUOUS_NATIVE_ROLE'
              WHEN COALESCE(vs.shadow_decision_found, false) AND (
                ci.protection ->> 'stopPriceMicros' IS DISTINCT FROM vs.plan_stop_price_micros::text
                OR ci.protection ->> 'stopLimitPriceMicros' IS DISTINCT FROM vs.plan_stop_limit_price_micros::text
                OR ci.protection ->> 'profitLimitPriceMicros' IS DISTINCT FROM vs.plan_profit_limit_price_micros::text
              ) THEN 'UNVERIFIED_NATIVE_CHILD'
              WHEN co.latest_order_type = 'LIMIT'
               AND co.latest_parent_broker_order_id IS NULL
               AND co.latest_client_order_id = ci.client_order_id
               AND co.latest_stop_price_micros IS NULL
               AND ci.protection ->> 'profitLimitPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND co.latest_limit_price_micros = (ci.protection ->> 'profitLimitPriceMicros')::numeric(39, 0)
               AND (
                 CASE
                   WHEN r.entry_side = 'BUY'
                     THEN cf.price_atoms >= (ci.protection ->> 'profitLimitPriceMicros')::numeric(39, 0) * 1000
                   ELSE cf.price_atoms <= (ci.protection ->> 'profitLimitPriceMicros')::numeric(39, 0) * 1000
                 END
               )
                THEN 'NATIVE_TARGET'
              WHEN co.latest_order_type = 'STOP_LIMIT'
               AND co.latest_parent_broker_order_id IS NOT NULL
               AND oco_parent.broker_order_id IS NOT NULL
               AND oco_parent.order_role_unambiguous
               AND oco_parent.latest_parent_broker_order_id IS NULL
               AND oco_parent.latest_intent_id = ci.intent_id
               AND oco_parent.latest_client_order_id = ci.client_order_id
               AND ci.protection ->> 'stopPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND ci.protection ->> 'stopLimitPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND co.latest_stop_price_micros = (ci.protection ->> 'stopPriceMicros')::numeric(39, 0)
               AND co.latest_limit_price_micros = (ci.protection ->> 'stopLimitPriceMicros')::numeric(39, 0)
                THEN 'NATIVE_STOP'
              ELSE 'UNVERIFIED_NATIVE_CHILD'
            END
          WHEN ci.protection ->> '_tag' IN ('StopLimit', 'EquityShortStopLimit')
           AND ci.protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'StopLimit' ELSE 'EquityShortStopLimit' END THEN
            CASE
              WHEN co.broker_order_id IS NULL OR NOT co.order_role_unambiguous THEN 'AMBIGUOUS_NATIVE_ROLE'
              WHEN COALESCE(vs.shadow_decision_found, false) AND (
                ci.protection ->> 'stopPriceMicros' IS DISTINCT FROM vs.plan_stop_price_micros::text
                OR ci.limit_price_micros IS DISTINCT FROM vs.plan_stop_limit_price_micros
              ) THEN 'UNVERIFIED_NATIVE_CHILD'
              WHEN co.latest_order_type = 'STOP_LIMIT'
               AND co.latest_parent_broker_order_id IS NULL
               AND co.latest_client_order_id = ci.client_order_id
               AND ci.protection ->> 'stopPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND co.latest_stop_price_micros = (ci.protection ->> 'stopPriceMicros')::numeric(39, 0)
               AND co.latest_limit_price_micros = ci.limit_price_micros
                THEN 'NATIVE_STOP'
              ELSE 'UNVERIFIED_NATIVE_CHILD'
            END
          ELSE 'UNBOUND_PROTECTION_EXIT'
        END
      ELSE 'UNVERIFIED_NATIVE_CHILD'
    END AS closing_role
  FROM parent_roots AS r
  LEFT JOIN v44_shadow_extract AS vs
    ON vs.entry_intent_id = r.entry_intent_id
   AND vs.parent_broker_order_id = r.parent_broker_order_id
  JOIN session_fills AS cf
    ON cf.account_id = r.account_id
   AND cf.symbol = r.symbol
   AND cf.side <> r.entry_side
  LEFT JOIN order_summary AS co
    ON co.account_id = cf.account_id
   AND co.broker_order_id = cf.broker_order_id
  LEFT JOIN order_summary AS oco_parent
    ON oco_parent.account_id = co.account_id
   AND oco_parent.broker_order_id = co.latest_parent_broker_order_id
  LEFT JOIN session_intents AS ci
    ON ci.account_id = r.account_id
   AND ci.cycle_id = r.cycle_id
   AND ci.symbol = r.symbol
   AND ci.side <> r.entry_side
   AND ci.intent_id <> r.entry_intent_id
   AND ci.intent_id = COALESCE(cf.intent_id, co.latest_intent_id, oco_parent.latest_intent_id)
  WHERE (
      co.latest_parent_broker_order_id = r.parent_broker_order_id
      AND (cf.intent_id IS NULL OR cf.intent_id = r.entry_intent_id)
      AND (co.latest_intent_id IS NULL OR co.latest_intent_id = r.entry_intent_id)
    )
    OR cf.intent_id = r.entry_intent_id
    OR co.latest_intent_id = r.entry_intent_id
    OR ci.intent_id IS NOT NULL
),
closing_summary AS MATERIALIZED (
  SELECT
    entry_intent_id,
    parent_broker_order_id,
    count(*)::integer AS closing_fill_count,
    COALESCE(sum(quantity_atoms), 0) AS closing_filled_atoms,
    bool_and(accounting_verified) AS closing_fills_all_accounted,
    bool_and(after_parent_fill) AS closing_fills_all_after_parent,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_role = 'NATIVE_TARGET' AND accounting_verified AND after_parent_fill), 0) AS native_target_atoms,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_role = 'NATIVE_STOP' AND accounting_verified AND after_parent_fill), 0) AS native_stop_atoms,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_role = 'APPLICATION_EXIT'), 0) AS application_exit_atoms,
    count(*) FILTER (
      WHERE closing_role NOT IN ('NATIVE_TARGET', 'NATIVE_STOP', 'APPLICATION_EXIT')
         OR NOT accounting_verified
         OR NOT after_parent_fill
    )::integer AS invalid_or_unverified_closing_fills,
    sum(fee_micros) FILTER (WHERE accounting_verified) AS closing_verified_direct_fee_micros,
    sum(realized_pnl_micros) FILTER (WHERE accounting_verified) AS closing_verified_realized_pnl_micros,
    min(source_timestamp COLLATE "C") AS first_closing_fill_source_ts
  FROM closing_fills_attributed
  GROUP BY entry_intent_id, parent_broker_order_id
),
-- Session non-crypto account-level cash fees (strictly pre-Dec-7 observation and posting cut).
session_cash_fees AS MATERIALIZED (
  SELECT
    count(f.activity_id)::integer AS observed_cash_fee_rows,
    count(f.activity_id) FILTER (WHERE f.posted_at IS NOT NULL AND f.posted_at < s.dev_cutoff_at)::integer AS posted_cash_fee_rows,
    count(f.activity_id) FILTER (WHERE f.posted_at IS NULL OR f.posted_at >= s.dev_cutoff_at)::integer AS unposted_cash_fee_rows,
    sum(f.net_amount_micros) FILTER (WHERE f.posted_at IS NOT NULL AND f.posted_at < s.dev_cutoff_at) AS posted_cash_fee_signed_micros
  FROM params AS p
  LEFT JOIN scope AS s ON true
  LEFT JOIN public.broker_fee_accounting AS f
    ON s.account_id IS NOT NULL
   AND f.account_id = :'account_id'::text
   AND f.fee_date = :'session_date'::date
   AND :'session_date'::date < DATE '2026-12-07'
   AND f.first_observed_at < s.dev_cutoff_at
   AND NOT (f.data ? 'coinDebit')
   AND f.data ->> 'cryptoCashFee' IS DISTINCT FROM 'true'
),
fee_status AS MATERIALIZED (
  SELECT
    observed_cash_fee_rows,
    posted_cash_fee_rows,
    unposted_cash_fee_rows,
    posted_cash_fee_signed_micros,
    CASE
      WHEN observed_cash_fee_rows = 0 THEN 'UNKNOWN_NO_FEE_ROWS'
      WHEN unposted_cash_fee_rows > 0 THEN 'PARTIAL_UNPOSTED'
      ELSE 'POSTED_ACCOUNT_LEVEL'
    END AS session_cash_fee_status
  FROM session_cash_fees
),
evaluated_entries AS MATERIALIZED (
  SELECT
    r.account_id,
    r.cycle_id,
    r.execution_session_date,
    r.entry_intent_id,
    r.parent_broker_order_id,
    r.symbol,
    r.entry_side,
    r.authority_generation_hash,
    r.generation_strategy_name,
    r.generation_protocol_schema_version,
    r.generation_protocol_hash,
    r.generation_broker_environment,
    r.generation_is_exact_v44,
    r.cycle_decision_hash,
    r.parent_order_observed,
    r.parent_order_role_unambiguous,
    r.parent_orders_for_intent,
    r.parent_fill_count,
    r.parent_filled_atoms,
    r.parent_fills_all_accounted,
    r.parent_fills_in_session_window,
    r.first_parent_fill_source_ts,
    r.first_parent_fill_occurred_at,
    r.parent_verified_direct_fee_micros,
    r.parent_verified_realized_pnl_micros,
    COALESCE(vs.shadow_decision_found, false) AS shadow_decision_found,
    vs.shadow_decision_hash,
    vs.selected_proposal_id,
    vs.selected_setup,
    vs.selected_structural_support,
    vs.setup_noul,
    vs.stop_noul,
    vs.obstruction_noul,
    vs.modeled_gain_micros,
    vs.modeled_loss_micros,
    (
      r.base_opening_precedes_fills
      AND (NOT COALESCE(vs.shadow_decision_found, false) OR COALESCE(vs.shadow_clock_ok, false))
    ) AS opening_precedes_fills,
    COALESCE(cs.closing_fills_all_after_parent, true) AS parent_precedes_closing_fills,
    COALESCE(cs.closing_fill_count, 0) AS closing_fill_count,
    COALESCE(cs.closing_filled_atoms, 0) AS closing_filled_atoms,
    COALESCE(cs.closing_fills_all_accounted, true) AS closing_fills_all_accounted,
    cs.first_closing_fill_source_ts,
    cs.closing_verified_direct_fee_micros,
    cs.closing_verified_realized_pnl_micros,
    proof.v44_proof_failures,
    (cardinality(proof.v44_proof_failures) = 0) AS exact_v44_proof,
    (
      r.parent_fills_all_accounted
      AND COALESCE(cs.closing_fills_all_accounted, true)
    ) AS direct_fill_fees_verified,
    outcome.native_outcome,
    outcome.native_outcome_detail
  FROM parent_roots AS r
  LEFT JOIN v44_shadow_extract AS vs
    ON vs.entry_intent_id = r.entry_intent_id
   AND vs.parent_broker_order_id = r.parent_broker_order_id
  LEFT JOIN closing_summary AS cs
    ON cs.entry_intent_id = r.entry_intent_id
   AND cs.parent_broker_order_id = r.parent_broker_order_id
  CROSS JOIN LATERAL (
    SELECT array_remove(ARRAY[
      CASE WHEN NOT r.generation_is_exact_v44 THEN 'NON_V44_AUTHORITY_GENERATION' END,
      CASE
        WHEN r.parent_orders_for_intent <> 1 OR NOT r.parent_order_observed OR NOT r.parent_order_role_unambiguous
          THEN 'AMBIGUOUS_OR_MISSING_PARENT_ORDER'
      END,
      CASE WHEN NOT r.parent_fills_all_accounted THEN 'UNACCOUNTED_PARENT_FILL' END,
      CASE WHEN NOT r.parent_fills_in_session_window THEN 'PARENT_FILL_OUTSIDE_SESSION_WINDOW' END,
      CASE WHEN NOT r.base_opening_precedes_fills THEN 'OPENING_TIME_AFTER_FILL' END,
      CASE WHEN r.generation_is_exact_v44 AND NOT COALESCE(vs.shadow_decision_found, false) THEN 'MISSING_SHADOW_DECISION' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.shadow_envelope_ok THEN 'SHADOW_DECISION_ENVELOPE_MISMATCH' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.shadow_bindings_ok THEN 'SHADOW_DECISION_BINDINGS_MISMATCH' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.shadow_intent_bound_ok THEN 'INTENT_NOT_BOUND_IN_DECISION' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.shadow_v44_strategy_ok THEN 'NON_V44_STRATEGY_DECISION' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.shadow_clock_ok THEN 'DECISION_CLOCK_AFTER_FILL' END,
      CASE WHEN COALESCE(vs.shadow_decision_found, false) AND NOT vs.exit_plan_and_protection_ok THEN 'EXIT_PLAN_OR_PROTECTION_MISMATCH' END
    ], NULL) AS v44_proof_failures
  ) AS proof
  CROSS JOIN LATERAL (
    SELECT
      CASE
        WHEN r.parent_orders_for_intent <> 1
          OR NOT r.parent_order_observed
          OR NOT r.parent_order_role_unambiguous
          OR NOT r.parent_fills_all_accounted
          OR NOT r.base_opening_precedes_fills
          OR (COALESCE(vs.shadow_decision_found, false) AND (NOT vs.shadow_clock_ok OR NOT vs.exit_plan_and_protection_ok))
          OR COALESCE(cs.invalid_or_unverified_closing_fills, 0) > 0
          THEN 'UNKNOWN'
        WHEN COALESCE(cs.native_target_atoms, 0) = r.parent_filled_atoms
          AND r.parent_filled_atoms > 0
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_TARGET'
        WHEN COALESCE(cs.native_stop_atoms, 0) = r.parent_filled_atoms
          AND r.parent_filled_atoms > 0
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_STOP'
        ELSE 'UNKNOWN'
      END AS native_outcome,
      CASE
        WHEN r.parent_orders_for_intent <> 1
          OR NOT r.parent_order_observed
          OR NOT r.parent_order_role_unambiguous
          OR NOT r.parent_fills_all_accounted
          OR NOT r.base_opening_precedes_fills
          OR (COALESCE(vs.shadow_decision_found, false) AND (NOT vs.shadow_clock_ok OR NOT vs.exit_plan_and_protection_ok))
          OR COALESCE(cs.invalid_or_unverified_closing_fills, 0) > 0
          THEN 'UNKNOWN_INVALID_CLOCK_OR_PARENT'
        WHEN COALESCE(cs.native_target_atoms, 0) = r.parent_filled_atoms
          AND r.parent_filled_atoms > 0
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_TARGET'
        WHEN COALESCE(cs.native_stop_atoms, 0) = r.parent_filled_atoms
          AND r.parent_filled_atoms > 0
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_STOP'
        WHEN COALESCE(cs.application_exit_atoms, 0) = r.parent_filled_atoms
          AND r.parent_filled_atoms > 0
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          THEN 'UNKNOWN_APPLICATION_EXIT'
        WHEN COALESCE(cs.closing_filled_atoms, 0) > 0
          THEN 'UNKNOWN_MIXED_OR_PARTIAL_EXIT'
        ELSE 'UNKNOWN_NO_OBSERVED_EXIT'
      END AS native_outcome_detail
  ) AS outcome
),
cohorts AS MATERIALIZED (
  SELECT
    authority_generation_hash,
    generation_strategy_name,
    generation_protocol_schema_version,
    generation_protocol_hash,
    generation_broker_environment,
    bool_and(generation_is_exact_v44) AS generation_is_exact_v44,
    count(*)::integer AS observed_parent_fill_entries,
    count(*) FILTER (WHERE exact_v44_proof)::integer AS exact_v44_proof_entries,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NOT NULL)::integer AS selected_structural_support_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'NATIVE_TARGET')::integer AS native_target_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'NATIVE_STOP')::integer AS native_stop_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'UNKNOWN')::integer AS native_outcome_unknown_entries
  FROM evaluated_entries
  GROUP BY
    authority_generation_hash,
    generation_strategy_name,
    generation_protocol_schema_version,
    generation_protocol_hash,
    generation_broker_environment
),
stage_summary AS MATERIALIZED (
  SELECT
    (SELECT count(*)::integer FROM session_cycles) AS session_cycles,
    (SELECT count(*)::integer FROM session_cycles AS c JOIN scope AS s ON true WHERE c.strategy_name = s.expected_strategy_name) AS session_jev_strategy_cycles,
    (
      SELECT count(*)::integer
      FROM session_cycles AS c
      JOIN scope AS s ON true
      WHERE c.strategy_name = s.expected_strategy_name
        AND c.strategy_protocol_hash = s.expected_protocol_hash
    ) AS session_exact_v44_protocol_cycles,
    count(*)::integer AS observed_parent_fill_entries,
    COALESCE(sum(parent_fill_count), 0)::integer AS observed_parent_fill_count,
    count(*) FILTER (WHERE parent_fills_all_accounted)::integer AS accounted_parent_fill_entries,
    count(*) FILTER (WHERE opening_precedes_fills AND parent_precedes_closing_fills)::integer AS opening_before_fill_entries,
    count(*) FILTER (WHERE NOT opening_precedes_fills OR NOT parent_precedes_closing_fills)::integer AS opening_after_fill_violation_entries,
    count(*) FILTER (WHERE generation_is_exact_v44)::integer AS exact_v44_generation_entries,
    count(*) FILTER (WHERE shadow_decision_found)::integer AS shadow_decisions_joined,
    count(*) FILTER (WHERE exact_v44_proof)::integer AS exact_v44_proof_entries,
    count(*) FILTER (WHERE NOT exact_v44_proof)::integer AS non_v44_or_unproven_entries,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NOT NULL)::integer AS v44_with_selected_structural_support,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NULL)::integer AS v44_with_missing_structural_support,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'NATIVE_TARGET')::integer AS v44_native_target_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'NATIVE_STOP')::integer AS v44_native_stop_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome = 'UNKNOWN')::integer AS v44_native_outcome_unknown_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome_detail = 'UNKNOWN_APPLICATION_EXIT')::integer AS v44_unknown_application_exit_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome_detail = 'UNKNOWN_MIXED_OR_PARTIAL_EXIT')::integer AS v44_unknown_mixed_or_partial_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome_detail = 'UNKNOWN_NO_OBSERVED_EXIT')::integer AS v44_unknown_no_observed_exit_entries,
    count(*) FILTER (WHERE exact_v44_proof AND native_outcome_detail = 'UNKNOWN_INVALID_CLOCK_OR_PARENT')::integer AS v44_unknown_invalid_or_unverified_entries,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NOT NULL AND native_outcome = 'NATIVE_TARGET')::integer AS calibration_ready_native_target_entries,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NOT NULL AND native_outcome = 'NATIVE_STOP')::integer AS calibration_ready_native_stop_entries,
    count(*) FILTER (WHERE exact_v44_proof AND selected_structural_support IS NOT NULL AND native_outcome = 'UNKNOWN')::integer AS calibration_ready_native_outcome_unknown_entries,
    count(*) FILTER (WHERE exact_v44_proof AND direct_fill_fees_verified)::integer AS v44_verified_direct_fill_fee_entries,
    count(*) FILTER (WHERE exact_v44_proof AND NOT direct_fill_fees_verified)::integer AS v44_unverified_direct_fill_fee_entries,
    count(*) FILTER (WHERE exact_v44_proof AND direct_fill_fees_verified AND fs.session_cash_fee_status = 'POSTED_ACCOUNT_LEVEL')::integer AS v44_with_session_posted_cash_fees,
    count(*) FILTER (WHERE exact_v44_proof AND (NOT direct_fill_fees_verified OR fs.session_cash_fee_status <> 'POSTED_ACCOUNT_LEVEL'))::integer AS v44_with_unknown_or_incomplete_fee_coverage,
    sum(parent_verified_direct_fee_micros) FILTER (WHERE exact_v44_proof AND parent_fills_all_accounted) AS v44_verified_direct_parent_fee_micros,
    sum(closing_verified_direct_fee_micros) FILTER (WHERE exact_v44_proof AND closing_fills_all_accounted AND closing_fill_count > 0) AS v44_verified_direct_closing_fee_micros
  FROM evaluated_entries
  CROSS JOIN fee_status AS fs
)
SELECT jsonb_build_object(
  'schemaVersion', 'bayn.jev-calibration-inventory.v1',
  'sessionDate', to_char(p.session_date, 'YYYY-MM-DD'),
  'accountBindingHash', CASE
    WHEN s.account_id IS NOT NULL
      THEN encode(sha256(('bayn.jev-calibration-inventory-account.v1:' || s.account_id)::bytea), 'hex')
  END,
  'sessionStartAtUtc', CASE
    WHEN s.session_start_at IS NOT NULL
      THEN to_char(s.session_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END,
  'sessionEndAtExclusiveUtc', CASE
    WHEN s.session_end_at IS NOT NULL
      THEN to_char(s.session_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END,
  'developmentCutoffUtc', to_char(p.dev_cutoff_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'runtime', jsonb_build_object(
    'queriedAt', to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'inRecovery', pg_is_in_recovery(),
    'currentUser', current_user,
    'transactionReadOnly', current_setting('transaction_read_only')
  ),
  'protocol', jsonb_build_object(
    'strategyName', p.expected_strategy_name,
    'schemaVersion', p.expected_protocol_schema_version,
    'behaviorHash', p.expected_behavior_hash,
    'parameterHash', p.expected_parameter_hash,
    'protocolHash', p.expected_protocol_hash
  ),
  'bounds', jsonb_build_object(
    'maxCandidateCycles', p.max_candidate_cycles,
    'maxFilledEntryRoots', p.max_filled_entry_roots,
    'cyclesTruncated', cb.cycles_truncated,
    'rootsTruncated', rb.roots_truncated,
    'truncated', rb.truncated
  ),
  'status', CASE
    WHEN s.account_id IS NULL THEN 'INVALID_SCOPE'
    WHEN rb.truncated THEN 'UNMEASURED_ROW_LIMIT'
    WHEN ss.observed_parent_fill_entries = 0 THEN 'UNMEASURED_NO_FILLED_ENTRIES'
    ELSE 'MEASURED'
  END,
  'stageCounts', jsonb_build_object(
    'sessionCycles', ss.session_cycles,
    'sessionJevStrategyCycles', ss.session_jev_strategy_cycles,
    'sessionExactV44ProtocolCycles', ss.session_exact_v44_protocol_cycles,
    'observedParentFillEntries', ss.observed_parent_fill_entries,
    'observedParentFillCount', ss.observed_parent_fill_count,
    'accountedParentFillEntries', ss.accounted_parent_fill_entries,
    'openingBeforeFillEntries', ss.opening_before_fill_entries,
    'openingAfterFillViolationEntries', ss.opening_after_fill_violation_entries,
    'exactV44GenerationEntries', ss.exact_v44_generation_entries,
    'shadowDecisionsJoined', ss.shadow_decisions_joined,
    'exactV44ProofEntries', ss.exact_v44_proof_entries,
    'nonV44OrUnprovenEntries', ss.non_v44_or_unproven_entries,
    'v44WithSelectedStructuralSupport', ss.v44_with_selected_structural_support,
    'v44WithMissingStructuralSupport', ss.v44_with_missing_structural_support,
    'v44NativeTargetEntries', ss.v44_native_target_entries,
    'v44NativeStopEntries', ss.v44_native_stop_entries,
    'v44NativeOutcomeUnknownEntries', ss.v44_native_outcome_unknown_entries,
    'v44UnknownApplicationExitEntries', ss.v44_unknown_application_exit_entries,
    'v44UnknownMixedOrPartialEntries', ss.v44_unknown_mixed_or_partial_entries,
    'v44UnknownNoObservedExitEntries', ss.v44_unknown_no_observed_exit_entries,
    'v44UnknownInvalidOrUnverifiedEntries', ss.v44_unknown_invalid_or_unverified_entries,
    'calibrationReadyNativeTargetEntries', ss.calibration_ready_native_target_entries,
    'calibrationReadyNativeStopEntries', ss.calibration_ready_native_stop_entries,
    'calibrationReadyNativeOutcomeUnknownEntries', ss.calibration_ready_native_outcome_unknown_entries,
    'v44VerifiedDirectFillFeeEntries', ss.v44_verified_direct_fill_fee_entries,
    'v44UnverifiedDirectFillFeeEntries', ss.v44_unverified_direct_fill_fee_entries,
    'v44WithSessionPostedCashFees', ss.v44_with_session_posted_cash_fees,
    'v44WithUnknownOrIncompleteFeeCoverage', ss.v44_with_unknown_or_incomplete_fee_coverage
  ),
  'feeCoverage', jsonb_build_object(
    'sessionCashFeeStatus', CASE WHEN s.account_id IS NULL THEN 'UNKNOWN_NO_FEE_ROWS' ELSE fs.session_cash_fee_status END,
    'observedCashFeeRows', CASE WHEN s.account_id IS NULL THEN 0 ELSE fs.observed_cash_fee_rows END,
    'postedCashFeeRows', CASE WHEN s.account_id IS NULL THEN 0 ELSE fs.posted_cash_fee_rows END,
    'unpostedCashFeeRows', CASE WHEN s.account_id IS NULL THEN 0 ELSE fs.unposted_cash_fee_rows END,
    'postedCashFeeSignedMicros', CASE
      WHEN s.account_id IS NULL OR fs.posted_cash_fee_signed_micros IS NULL THEN NULL
      ELSE fs.posted_cash_fee_signed_micros::text
    END,
    'v44VerifiedDirectParentFeeMicros', CASE
      WHEN ss.v44_verified_direct_parent_fee_micros IS NULL THEN NULL
      ELSE ss.v44_verified_direct_parent_fee_micros::text
    END,
    'v44VerifiedDirectClosingFeeMicros', CASE
      WHEN ss.v44_verified_direct_closing_fee_micros IS NULL THEN NULL
      ELSE ss.v44_verified_direct_closing_fee_micros::text
    END,
    'feeAllocationScope', 'ACCOUNT_LEVEL_DAILY_CASH_FEES_NOT_FILL_ATTRIBUTED',
    'operatingCostCoverage', 'UNKNOWN'
  ),
  'cohortsByAuthorityGeneration', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'authorityGenerationHash', c.authority_generation_hash,
      'strategyName', c.generation_strategy_name,
      'protocolSchemaVersion', c.generation_protocol_schema_version,
      'protocolHash', c.generation_protocol_hash,
      'brokerEnvironment', c.generation_broker_environment,
      'generationIsExactV44', c.generation_is_exact_v44,
      'observedParentFillEntries', c.observed_parent_fill_entries,
      'exactV44ProofEntries', c.exact_v44_proof_entries,
      'selectedStructuralSupportEntries', c.selected_structural_support_entries,
      'nativeTargetEntries', c.native_target_entries,
      'nativeStopEntries', c.native_stop_entries,
      'nativeOutcomeUnknownEntries', c.native_outcome_unknown_entries
    ) ORDER BY c.authority_generation_hash COLLATE "C")
    FROM cohorts AS c
  ), '[]'::jsonb),
  'entries', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'cycleId', e.cycle_id,
      'authorityGenerationHash', e.authority_generation_hash,
      'entryIntentId', e.entry_intent_id,
      'parentBrokerOrderId', e.parent_broker_order_id,
      'entryDecisionHash', e.cycle_decision_hash,
      'symbol', e.symbol,
      'side', e.entry_side,
      'setup', CASE WHEN e.exact_v44_proof THEN e.selected_setup END,
      'proposalId', CASE WHEN e.exact_v44_proof THEN e.selected_proposal_id END,
      'exactV44Proof', e.exact_v44_proof,
      'v44ProofFailureReasons', to_jsonb(e.v44_proof_failures),
      'selectedStructuralSupport', CASE
        WHEN e.exact_v44_proof AND e.selected_structural_support IS NOT NULL
          THEN e.selected_structural_support::double precision
      END,
      'modeledGainMicros', CASE
        WHEN e.exact_v44_proof AND e.modeled_gain_micros IS NOT NULL
          THEN e.modeled_gain_micros::text
      END,
      'modeledLossMicros', CASE
        WHEN e.exact_v44_proof AND e.modeled_loss_micros IS NOT NULL
          THEN e.modeled_loss_micros::text
      END,
      'parentOrderObserved', e.parent_order_observed,
      'parentFillCount', e.parent_fill_count,
      'parentFilledAtoms', e.parent_filled_atoms::text,
      'parentAccountedWithReceipt', e.parent_fills_all_accounted,
      'openingPrecedesFills', e.opening_precedes_fills,
      'parentPrecedesClosingFills', e.parent_precedes_closing_fills,
      'nativeOutcome', e.native_outcome,
      'nativeOutcomeDetail', e.native_outcome_detail,
      'closingFillCount', e.closing_fill_count,
      'closingFilledAtoms', e.closing_filled_atoms::text,
      'closingAccountedWithReceipt', e.closing_fills_all_accounted,
      'directFillFeesVerified', e.direct_fill_fees_verified,
      'directParentFeeMicros', CASE
        WHEN e.parent_fills_all_accounted AND e.parent_verified_direct_fee_micros IS NOT NULL
          THEN e.parent_verified_direct_fee_micros::text
      END,
      'directClosingFeeMicros', CASE
        WHEN e.closing_fills_all_accounted AND e.closing_fill_count > 0 AND e.closing_verified_direct_fee_micros IS NOT NULL
          THEN e.closing_verified_direct_fee_micros::text
      END,
      'realizedPnlMicros', CASE
        WHEN e.parent_fills_all_accounted
         AND e.closing_fills_all_accounted
         AND e.closing_fill_count > 0
         AND e.closing_filled_atoms = e.parent_filled_atoms
          THEN (COALESCE(e.parent_verified_realized_pnl_micros, 0) + COALESCE(e.closing_verified_realized_pnl_micros, 0))::text
      END,
      'firstParentFillAt', e.first_parent_fill_source_ts,
      'firstClosingFillAt', e.first_closing_fill_source_ts
    ) ORDER BY e.first_parent_fill_source_ts COLLATE "C", e.entry_intent_id COLLATE "C", e.parent_broker_order_id COLLATE "C")
    FROM evaluated_entries AS e
  ), '[]'::jsonb)
) AS inventory
FROM params AS p
LEFT JOIN scope AS s ON true
CROSS JOIN cycle_bounds AS cb
CROSS JOIN root_bounds AS rb
CROSS JOIN fee_status AS fs
CROSS JOIN stage_summary AS ss;
-- END CALIBRATION_INVENTORY_QUERY

COMMIT;
