-- Repeatable bounded historical Jev v44 calibration inventory (development only).
--
-- Approved standby command (run one New York equity session at a time, strictly before 2026-12-07):
--   psql -X -q -v ON_ERROR_STOP=1 -At \
--     -v account_id='<verified_account_id>' \
--     -v session_date='2026-11-24' \
--     -f services/bayn/tools/jev/calibration-inventory.sql
--
-- Contract and safety limits:
-- - Read-only REPEATABLE READ transaction with 8s statement_timeout and 2s lock_timeout.
-- - Uses only existing public.* relations granted SELECT to bayn_audit_ro (migration 0226).
-- - Strictly excludes all Dec 7-8 (and later) dates and timestamps (< 2026-12-07T00:00:00Z) on
--   every source table that can enter evaluation (cycles, authority generations, intents,
--   shadow decisions, paper closures, close replans, mutation events, orders, fills, broker events,
--   accounting transactions/receipts, broker fee accounting, and broker inventory debits).
-- - Explicitly honors equity NY session vs continuous crypto UTC semantics: supports equity
--   (alpaca-v2-calendar) sessions only and returns UNMEASURED_UNSUPPORTED_MARKET_SESSION with
--   evidence when continuous crypto filled entries, crypto-only sessions, unknown calendars, or
--   crypto symbols in equity cycles are observed.
-- - Anchors on autonomous_cycles -> intents -> fills/orders/broker_events/accounting for one
--   session, materializes bounded filled entry roots (cap: 5000 cycles, 500 filled roots), joins
--   mutation_events via mutation_events_intent_id_operation_sequence_key to prove exact SUBMIT
--   acceptance and broker_order_id binding, verifies order-vs-fills quantity completeness, and
--   joins autonomous_cycle_shadow_decisions ONLY for exact-v44 protocol roots on
--   (cycle_id, decision_hash), detoasting d.document once per matched root via
--   LATERAL jsonb_to_record.
-- - Raw SQL CANNOT compute canonical JSON SHA-256 hashes or run ExecutionDecisionDocumentSchema
--   (comparing generated decision_hash to document->>'contentHash' is tautological). Therefore raw
--   SQL ALWAYS emits verificationLevel = 'SQL_WITNESS_ONLY', canonicalDecisionVerified = false,
--   and exactV44Proof = false with CANONICAL_DECISION_UNVERIFIED. Full canonical proof requires
--   readJevCalibrationInventory in services/bayn/tools/jev/calibration-inventory.ts, which reuses
--   verifyPerformanceDecisionJson, makeExecutionIntentFromDecodedPlan, and
--   decodeExecutionCycleClosureResult in the same read-only snapshot.
-- - Rejected lineage, retired authority generations, unaccepted/mismatched submit mutations,
--   incomplete parent fills, invalid/unknown clocks, conflicting bracket children, and rejected
--   exits withhold unverified classifications and attributed economics (UNKNOWN, null PnL/fees).
-- - Partial exits keep incomplete closing economics unknown (directFillFeesVerified = false,
--   directClosingFeeMicros = null, realizedPnlMicros = null).
-- - Synthetic 0 fill fees and zero closing fills remain UNKNOWN (null/false); account-level posted
--   non-crypto cash rows never prove complete, per-entry, or crypto fee coverage.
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

-- Validate and compare canonical YYYY-MM-DD strings before any ::date cast:
-- PostgreSQL coerces psql-interpolated literal casts during parse analysis ahead of CASE.
SELECT (
  length(:'account_id') > 0
  AND :'account_id' = btrim(:'account_id')
  AND :'session_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  AND pg_input_is_valid(:'session_date', 'date')
  AND :'session_date'::text COLLATE "C" < '2026-12-07'::text COLLATE "C"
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
    '2026-12-07T00:00:00'::text AS dev_cutoff_source_ts,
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
    (p.session_date::timestamp AT TIME ZONE 'UTC') AS crypto_session_start_at,
    LEAST(
      ((p.session_date + 1)::timestamp AT TIME ZONE 'UTC'),
      p.dev_cutoff_at
    ) AS crypto_session_end_at,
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
    ) AS session_end_source_ts,
    to_char(
      (p.session_date::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS'
    ) AS crypto_session_start_source_ts,
    to_char(
      LEAST(
        ((p.session_date + 1)::timestamp AT TIME ZONE 'UTC'),
        p.dev_cutoff_at
      ) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS'
    ) AS crypto_session_end_source_ts
  FROM params AS p
  WHERE length(p.account_id) > 0
    AND p.account_id = btrim(p.account_id)
    AND p.session_date < p.excluded_from_date
),
-- Direct parameter predicates allow PostgreSQL to select partial index
-- autonomous_cycles_inference_expense_scope for dates >= 2026-10-05.
-- Enforce the Dec 7 cutoff on every cycle clock before any cycle enters evaluation.
session_cycles_limited AS MATERIALIZED (
  SELECT
    c.cycle_id,
    c.account_id,
    c.qualification_run_id,
    c.execution_session_date,
    c.execution_calendar_schema_version,
    c.execution_calendar_source,
    c.strategy_name,
    c.strategy_protocol_hash,
    c.decision_hash,
    c.execution_open_at,
    c.execution_close_at,
    c.submission_open_at,
    c.submission_cutoff_at,
    c.created_at AS cycle_created_at,
    c.updated_at AS cycle_updated_at,
    c.terminal_at AS cycle_terminal_at,
    c.state AS cycle_state,
    CASE
      WHEN c.execution_calendar_schema_version IN (
        'bayn.alpaca-market-calendar-observation.v1',
        'bayn.alpaca-market-calendar-observation.v2'
      )
       AND c.execution_calendar_source = 'alpaca-v2-calendar'
        THEN 'EQUITY'
      WHEN c.execution_calendar_schema_version = 'bayn.continuous-market-hours.v1'
       AND c.execution_calendar_source = 'alpaca-crypto-us'
        THEN 'CRYPTO_CONTINUOUS'
      ELSE 'UNKNOWN'
    END AS market_schedule_kind
  FROM public.autonomous_cycles AS c
  WHERE c.account_id = :'account_id'::text
    AND c.execution_session_date = :'session_date'::date
    AND :'session_date'::date < DATE '2026-12-07'
    AND c.created_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND c.updated_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND c.execution_open_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND c.submission_open_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND c.execution_close_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND c.submission_cutoff_at < TIMESTAMPTZ '2026-12-07T00:00:00Z'
    AND (c.terminal_at IS NULL OR c.terminal_at < TIMESTAMPTZ '2026-12-07T00:00:00Z')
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
all_session_cycles AS MATERIALIZED (
  SELECT c.*
  FROM session_cycles_limited AS c
  CROSS JOIN cycle_bounds AS cb
  WHERE NOT cb.cycles_truncated
),
crypto_session_intents AS MATERIALIZED (
  SELECT
    cc.account_id,
    cc.cycle_id,
    i.intent_id,
    i.symbol
  FROM all_session_cycles AS cc
  JOIN scope AS s ON s.account_id = cc.account_id
  JOIN public.intents AS i
    ON i.account_id = cc.account_id
   AND i.cycle_id = cc.cycle_id
   AND i.created_at < s.dev_cutoff_at
   AND i.updated_at < s.dev_cutoff_at
  WHERE cc.market_schedule_kind = 'CRYPTO_CONTINUOUS'
),
crypto_session_symbols AS MATERIALIZED (
  SELECT DISTINCT account_id, symbol
  FROM crypto_session_intents
),
-- Set-based bounded index scan on fills_account_source_order_idx (once per distinct crypto symbol)
-- paired with orders_account_intent_idx (only when unattributed fills exist) via a single Hash Join
-- so unfilled crypto IOC orders avoid O(K x N) order probes and per-order fills Seq Scans while
-- preserving unattributed fill truth regardless of stale orders.filled_quantity_atoms values.
crypto_session_unattributed_fills AS MATERIALIZED (
  SELECT
    f.account_id,
    f.broker_order_id,
    f.event_id
  FROM crypto_session_symbols AS sym
  JOIN scope AS s ON s.account_id = sym.account_id
  JOIN public.fills AS f
    ON f.account_id = sym.account_id
   AND f.symbol = sym.symbol
   AND f.intent_id IS NULL
   AND f.source_timestamp COLLATE "C" >= s.crypto_session_start_source_ts COLLATE "C"
   AND f.source_timestamp COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
),
crypto_session_intent_orders AS MATERIALIZED (
  SELECT DISTINCT
    i.account_id,
    i.intent_id,
    o.broker_order_id
  FROM crypto_session_intents AS i
  JOIN scope AS s ON s.account_id = i.account_id
  JOIN public.orders AS o
    ON o.account_id = i.account_id
   AND o.intent_id = i.intent_id
   AND o.broker_updated_at COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
  JOIN public.broker_events AS oe
    ON oe.event_id = o.event_id
   AND oe.account_id = o.account_id
   AND oe.event_kind = 'ORDER'
   AND oe.occurred_at < s.dev_cutoff_at
   AND oe.observed_at < s.dev_cutoff_at
  WHERE EXISTS (SELECT 1 FROM crypto_session_unattributed_fills)
),
equity_session_intents_raw AS MATERIALIZED (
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
    i.strategy_name AS intent_strategy_name,
    i.state AS intent_state,
    i.terminal_outcome AS intent_terminal_outcome,
    i.created_at AS intent_created_at,
    ec.qualification_run_id,
    ec.execution_session_date,
    ec.strategy_name AS cycle_strategy_name,
    ec.strategy_protocol_hash AS cycle_protocol_hash,
    ec.decision_hash AS cycle_decision_hash,
    ec.execution_open_at,
    ec.execution_close_at,
    ec.submission_open_at,
    ec.cycle_created_at,
    ec.cycle_state
  FROM all_session_cycles AS ec
  JOIN scope AS s ON s.account_id = ec.account_id
  JOIN public.intents AS i
    ON i.account_id = ec.account_id
   AND i.cycle_id = ec.cycle_id
   AND i.created_at < s.dev_cutoff_at
   AND i.updated_at < s.dev_cutoff_at
  WHERE ec.market_schedule_kind = 'EQUITY'
),
market_session_evidence AS MATERIALIZED (
  SELECT
    count(*) FILTER (WHERE c.market_schedule_kind = 'EQUITY')::integer AS equity_session_cycles,
    count(*) FILTER (WHERE c.market_schedule_kind = 'CRYPTO_CONTINUOUS')::integer AS continuous_crypto_cycles,
    count(*) FILTER (WHERE c.market_schedule_kind = 'UNKNOWN')::integer AS unknown_calendar_cycles,
    (
      SELECT count(DISTINCT filled.intent_id)::integer
      FROM (
        SELECT i.intent_id
        FROM crypto_session_intents AS i
        JOIN scope AS s ON s.account_id = i.account_id
        WHERE EXISTS (
          SELECT 1
          FROM public.fills AS f
          JOIN public.broker_events AS e
            ON e.event_id = f.event_id
           AND e.account_id = f.account_id
           AND e.event_kind = 'FILL'
           AND e.occurred_at < s.dev_cutoff_at
           AND e.observed_at < s.dev_cutoff_at
          WHERE f.account_id = i.account_id
            AND f.intent_id = i.intent_id
            AND f.source_timestamp COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
        )
        UNION ALL
        SELECT cio.intent_id
        FROM crypto_session_intent_orders AS cio
        JOIN crypto_session_unattributed_fills AS f
          ON f.account_id = cio.account_id
         AND f.broker_order_id = cio.broker_order_id
        JOIN scope AS s ON s.account_id = f.account_id
        JOIN public.broker_events AS e
          ON e.event_id = f.event_id
         AND e.account_id = f.account_id
         AND e.event_kind = 'FILL'
         AND e.occurred_at < s.dev_cutoff_at
         AND e.observed_at < s.dev_cutoff_at
      ) AS filled
    ) AS continuous_crypto_filled_entries,
    (
      SELECT count(DISTINCT i.intent_id)::integer
      FROM equity_session_intents_raw AS i
      WHERE i.symbol LIKE '%/%'
    ) AS crypto_symbol_in_equity_cycle_entries
  FROM all_session_cycles AS c
),
market_support AS MATERIALIZED (
  SELECT
    mse.*,
    (
      mse.unknown_calendar_cycles > 0
      OR mse.continuous_crypto_filled_entries > 0
      OR mse.crypto_symbol_in_equity_cycle_entries > 0
      OR (mse.continuous_crypto_cycles > 0 AND mse.equity_session_cycles = 0)
    ) AS unsupported_market_session
  FROM market_session_evidence AS mse
),
session_cycles AS MATERIALIZED (
  SELECT c.*
  FROM all_session_cycles AS c
  CROSS JOIN market_support AS ms
  WHERE c.market_schedule_kind = 'EQUITY'
    AND NOT ms.unsupported_market_session
),
session_intents_raw AS MATERIALIZED (
  SELECT i.*
  FROM equity_session_intents_raw AS i
  CROSS JOIN market_support AS ms
  WHERE NOT ms.unsupported_market_session
),
session_symbols AS MATERIALIZED (
  SELECT DISTINCT account_id, symbol
  FROM session_intents_raw
),
-- Collect all pre-cutoff fills bound to session intents via fills_account_intent_idx (preserving
-- fills after session_end_at so cutoff/window violations cannot vanish), plus all other fills on
-- session symbols inside the NY session via fills_account_source_order_idx so conflicting
-- foreign-intent bracket children are captured before proof filtering.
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
  FROM session_intents_raw AS si
  JOIN scope AS s ON true
  JOIN public.fills AS f
    ON f.account_id = si.account_id
   AND f.intent_id = si.intent_id
   AND f.source_timestamp COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
  JOIN public.broker_events AS e
    ON e.event_id = f.event_id
   AND e.account_id = f.account_id
   AND e.event_kind = 'FILL'
  WHERE e.occurred_at < s.dev_cutoff_at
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
   AND f.source_timestamp COLLATE "C" >= s.session_start_source_ts COLLATE "C"
   AND f.source_timestamp COLLATE "C" < s.session_end_source_ts COLLATE "C"
   AND f.source_timestamp COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
   AND (
     f.intent_id IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM session_intents_raw AS si2
       WHERE si2.account_id = f.account_id
         AND si2.intent_id = f.intent_id
     )
   )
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
    t.schema_version AS accounting_schema_version,
    t.notional_micros AS accounting_notional_micros,
    t.cost_basis_micros AS accounting_cost_basis_micros,
    t.realized_pnl_micros,
    rec.receipt_id,
    rec.recorded_at AS receipt_recorded_at,
    COALESCE(
      t.transaction_id IS NOT NULL
      AND rec.receipt_id IS NOT NULL
      AND t.schema_version IN ('bayn.accounting-transaction.v2', 'bayn.equity-short-accounting-transaction.v1')
      AND t.account_id = f.account_id
      AND t.symbol = f.symbol
      AND t.side = f.side
      AND t.quantity_atoms = f.quantity_atoms
      AND t.price_atoms = f.price_atoms
      AND t.notional_micros = trunc((f.quantity_atoms * f.price_atoms + 500000000000::numeric) / 1000000000000::numeric)
      AND t.fee_micros = f.fee_micros
      AND t.quantity_delta_atoms = CASE WHEN f.side = 'BUY' THEN f.quantity_atoms ELSE -f.quantity_atoms END
      AND t.cost_basis_micros > 0
      AND t.cost_basis_delta_micros = CASE WHEN f.side = 'BUY' THEN t.cost_basis_micros ELSE -t.cost_basis_micros END
      AND t.cash_delta_micros = CASE
        WHEN f.side = 'BUY' THEN -(t.notional_micros + f.fee_micros)
        ELSE t.notional_micros - f.fee_micros
      END
      AND t.occurred_at = f.occurred_at
      AND t.occurred_at < s.dev_cutoff_at
      AND f.observed_at >= f.occurred_at
      AND rec.debit_micros > 0
      AND rec.debit_micros = rec.credit_micros
      AND rec.recorded_at >= f.occurred_at
      AND rec.recorded_at < s.dev_cutoff_at
      AND rec.intent_id IS NOT DISTINCT FROM t.intent_id
      AND (f.intent_id IS NULL OR t.intent_id = f.intent_id),
      false
    ) AS accounting_verified
  FROM session_fills_raw AS f
  JOIN scope AS s ON true
  LEFT JOIN public.accounting_transactions AS t
    ON t.broker_event_id = f.event_id
   AND t.account_id = f.account_id
   AND t.occurred_at < s.dev_cutoff_at
  LEFT JOIN public.accounting_receipts AS rec
    ON rec.broker_event_id = f.event_id
   AND rec.recorded_at < s.dev_cutoff_at
),
order_fill_totals AS MATERIALIZED (
  SELECT
    account_id,
    broker_order_id,
    count(*)::integer AS observed_fill_count,
    sum(quantity_atoms) AS observed_fill_quantity_atoms,
    count(DISTINCT intent_id)::integer AS fill_non_null_intent_variants,
    count(DISTINCT (symbol, side, client_order_id))::integer AS fill_identity_variants,
    min(occurred_at) AS first_order_fill_occurred_at,
    max(occurred_at) AS last_order_fill_occurred_at
  FROM session_fills
  GROUP BY account_id, broker_order_id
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
    o.notional_micros,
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
   AND o.broker_updated_at COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
  JOIN public.broker_events AS e
    ON e.event_id = o.event_id
   AND e.account_id = o.account_id
   AND e.event_kind = 'ORDER'
  WHERE e.occurred_at < s.dev_cutoff_at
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
    o.notional_micros,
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
   AND o.broker_updated_at COLLATE "C" < s.dev_cutoff_source_ts COLLATE "C"
  JOIN public.broker_events AS e
    ON e.event_id = o.event_id
   AND e.account_id = o.account_id
   AND e.event_kind = 'ORDER'
  WHERE e.occurred_at < s.dev_cutoff_at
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
    notional_micros AS latest_notional_micros,
    filled_quantity_atoms AS latest_filled_quantity_atoms,
    limit_price_micros AS latest_limit_price_micros,
    stop_price_micros AS latest_stop_price_micros,
    parent_broker_order_id AS latest_parent_broker_order_id,
    status AS latest_status,
    broker_updated_at AS latest_broker_updated_at,
    occurred_at AS latest_order_occurred_at,
    observed_at AS latest_order_observed_at
  FROM all_orders_raw
  ORDER BY account_id, broker_order_id, broker_updated_at COLLATE "C" DESC, source_sequence DESC, event_id COLLATE "C" DESC
),
order_agg AS MATERIALIZED (
  SELECT
    account_id,
    broker_order_id,
    count(DISTINCT (order_type, parent_broker_order_id, side, symbol, client_order_id))::integer AS role_variants,
    count(DISTINCT intent_id)::integer AS non_null_intent_variants,
    COALESCE(array_remove(array_agg(DISTINCT intent_id), NULL), ARRAY[]::text[]) AS observed_intent_ids,
    COALESCE(array_remove(array_agg(DISTINCT parent_broker_order_id), NULL), ARRAY[]::text[]) AS observed_parent_broker_order_ids,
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
    a.observed_intent_ids,
    a.observed_parent_broker_order_ids,
    COALESCE(a.role_variants = 1 AND a.non_null_intent_variants <= 1, false) AS order_role_unambiguous,
    a.first_order_occurred_at,
    a.first_broker_updated_at
  FROM order_latest AS l
  JOIN order_agg AS a
    USING (account_id, broker_order_id)
),
-- Shrink authority-generation and closure lookups strictly to session intents that actually
-- appear on session fills or their orders (parent entry roots and closing intents).
filled_session_intent_ids AS MATERIALIZED (
  SELECT DISTINCT account_id, intent_id
  FROM (
    SELECT f.account_id, f.intent_id
    FROM session_fills AS f
    WHERE f.intent_id IS NOT NULL
    UNION ALL
    SELECT o.account_id, o.latest_intent_id AS intent_id
    FROM order_summary AS o
    WHERE o.latest_intent_id IS NOT NULL
  ) AS matched
),
filled_session_intents_raw AS MATERIALIZED (
  SELECT si.*
  FROM session_intents_raw AS si
  JOIN filled_session_intent_ids AS fi
    ON fi.account_id = si.account_id
   AND fi.intent_id = si.intent_id
),
-- Compute exact historical active boundaries [activated_at, retired_at) ONLY for generations
-- referenced by filled session intents, scanning ALL successor rows in one pass (including
-- intervening OBSERVE transitions without filtering by successor maximum or account_id).
authority_generation_windows AS MATERIALIZED (
  SELECT
    g.*,
    ret.retired_at
  FROM (
    SELECT DISTINCT authority_generation_hash
    FROM filled_session_intents_raw
  ) AS h
  JOIN scope AS s ON true
  JOIN public.authority_generations AS g
    ON g.generation_hash = h.authority_generation_hash
   AND g.account_id = s.account_id
   AND g.activated_at < s.dev_cutoff_at
  LEFT JOIN (
    SELECT
      next_g.previous_generation_hash AS generation_hash,
      min(next_g.activated_at) AS retired_at
    FROM public.authority_generations AS next_g
    JOIN scope AS s_ret ON true
    JOIN (
      SELECT DISTINCT authority_generation_hash
      FROM filled_session_intents_raw
    ) AS h_ret
      ON h_ret.authority_generation_hash = next_g.previous_generation_hash
    WHERE next_g.activated_at < s_ret.dev_cutoff_at
    GROUP BY next_g.previous_generation_hash
  ) AS ret
    ON ret.generation_hash = g.generation_hash
),
session_intents_classified AS MATERIALIZED (
  SELECT
    si.intent_id,
    si.account_id,
    si.client_order_id,
    si.cycle_id,
    si.symbol,
    si.side,
    si.order_type,
    si.time_in_force,
    si.quantity_atoms,
    si.limit_price_micros,
    si.protection,
    si.replan_generation_hash,
    si.intent_decision_hash,
    si.intent_policy_hash,
    si.authority_generation_hash,
    si.intent_state,
    si.intent_terminal_outcome,
    si.intent_created_at,
    si.qualification_run_id,
    si.execution_session_date,
    si.cycle_strategy_name,
    si.cycle_protocol_hash,
    si.cycle_decision_hash,
    si.execution_open_at,
    si.execution_close_at,
    si.submission_open_at,
    si.cycle_created_at,
    si.cycle_state,
    g.strategy_name AS generation_strategy_name,
    g.strategy_parameter_schema_version AS generation_protocol_schema_version,
    g.strategy_behavior_hash AS generation_behavior_hash,
    g.strategy_parameter_hash AS generation_parameter_hash,
    g.strategy_protocol_hash AS generation_protocol_hash,
    g.broker_environment AS generation_broker_environment,
    g.risk_policy_hash AS generation_risk_policy_hash,
    g.activated_at AS generation_activated_at,
    g.retired_at AS generation_retired_at,
    CASE
      WHEN g.activated_at IS NOT NULL
        THEN to_char(g.activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"')
    END AS generation_activated_at_source_ts,
    CASE
      WHEN g.retired_at IS NOT NULL
        THEN to_char(g.retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"')
    END AS generation_retired_at_source_ts,
    COALESCE(g.qualification_run_id, g.research_plan_hash) AS generation_qualification_run_id,
    checks.generation_protocol_ok,
    checks.generation_qualification_lineage_ok,
    checks.generation_risk_policy_ok,
    checks.generation_window_ok,
    COALESCE(
      checks.generation_protocol_ok
      AND checks.generation_qualification_lineage_ok
      AND checks.generation_risk_policy_ok
      AND checks.generation_window_ok,
      false
    ) AS generation_is_exact_v44
  FROM filled_session_intents_raw AS si
  JOIN scope AS s
    ON s.account_id = si.account_id
  LEFT JOIN authority_generation_windows AS g
    ON g.generation_hash = si.authority_generation_hash
   AND g.account_id = si.account_id
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(
        si.intent_strategy_name = s.expected_strategy_name
        AND si.cycle_strategy_name = s.expected_strategy_name
        AND si.cycle_protocol_hash = s.expected_protocol_hash
        AND g.generation_hash IS NOT NULL
        AND g.strategy_name = s.expected_strategy_name
        AND g.strategy_parameter_schema_version = s.expected_protocol_schema_version
        AND g.strategy_behavior_hash = s.expected_behavior_hash
        AND g.strategy_parameter_hash = s.expected_parameter_hash
        AND g.strategy_protocol_hash = s.expected_protocol_hash,
        false
      ) AS generation_protocol_ok,
      COALESCE(
        g.generation_hash IS NOT NULL
        AND COALESCE(g.qualification_run_id, g.research_plan_hash) = si.qualification_run_id,
        false
      ) AS generation_qualification_lineage_ok,
      COALESCE(
        g.generation_hash IS NOT NULL
        AND g.risk_policy_hash = si.intent_policy_hash,
        false
      ) AS generation_risk_policy_ok,
      COALESCE(
        g.generation_hash IS NOT NULL
        AND g.maximum = 'PAPER'
        AND g.activated_at < s.dev_cutoff_at
        AND si.intent_created_at >= g.activated_at
        AND (g.retired_at IS NULL OR si.intent_created_at < g.retired_at),
        false
      ) AS generation_window_ok
  ) AS checks
),
-- Detoast pre-cutoff paper closures and close-replans at most once per cycle that actually has
-- a filled unprotected intent, reusing the extracted fields across parent-root exclusion and
-- application-exit attribution.
session_cycle_closures AS MATERIALIZED (
  SELECT
    raw_cl.cycle_id,
    raw_cl.created_at,
    raw_cl.expires_at,
    cd."entryDecisionHash" AS entry_decision_hash,
    cd."createdAt" AS envelope_created_at_text,
    (jsonb_typeof(cd."document") = 'object') AS inner_document_is_object,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" ->> 'createdAt'
    END AS inner_created_at_text,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" ->> 'expiresAt'
    END AS inner_expires_at_text,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" #>> '{bindings,accountId}'
    END AS bindings_account_id,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" #>> '{bindings,authorityGenerationHash}'
    END AS bindings_authority_generation_hash,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" #>> '{bindings,qualificationRunId}'
    END AS bindings_qualification_run_id,
    CASE
      WHEN jsonb_typeof(cd."document") = 'object'
        THEN cd."document" #>> '{bindings,policyHash}'
    END AS bindings_policy_hash,
    CASE
      WHEN jsonb_typeof(cd."document" -> 'orderedIntentIds') = 'array'
        THEN cd."document" -> 'orderedIntentIds'
    END AS ordered_intent_ids
  FROM (
    SELECT DISTINCT cycle_id
    FROM filled_session_intents_raw
    WHERE protection IS NULL
  ) AS cc
  CROSS JOIN scope AS s
  JOIN LATERAL (
    SELECT cl.cycle_id, cl.created_at, cl.expires_at, cl.document
    FROM public.autonomous_cycle_paper_closures AS cl
    WHERE cl.cycle_id = cc.cycle_id
      AND cl.created_at < s.dev_cutoff_at
      AND cl.expires_at < s.dev_cutoff_at
    UNION ALL
    SELECT cr.cycle_id, cr.created_at, cr.expires_at, cr.document
    FROM public.autonomous_cycle_paper_close_replans AS cr
    WHERE cr.cycle_id = cc.cycle_id
      AND cr.created_at < s.dev_cutoff_at
      AND cr.expires_at < s.dev_cutoff_at
  ) AS raw_cl ON true
  CROSS JOIN LATERAL jsonb_to_record(raw_cl.document) AS cd(
    "entryDecisionHash" text,
    "createdAt" text,
    "document" jsonb
  )
),
-- Identify parent fills for candidate entry intents (excluding standalone protection, replan,
-- pre-cutoff application closure intents, and later opposite-side unprotected close intents
-- within an existing entry cycle).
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
    f.observed_at AS fill_observed_at,
    f.receipt_recorded_at AS fill_receipt_recorded_at,
    COALESCE(
      f.accounting_verified IS TRUE
      AND f.accounting_schema_version = CASE
        WHEN si.side = 'BUY' THEN 'bayn.accounting-transaction.v2'
        ELSE 'bayn.equity-short-accounting-transaction.v1'
      END
      AND f.accounting_cost_basis_micros = f.accounting_notional_micros
      AND f.realized_pnl_micros = 0,
      false
    ) AS fill_accounting_verified,
    f.realized_pnl_micros AS fill_realized_pnl_micros,
    (o.broker_order_id IS NOT NULL) AS parent_order_observed,
    COALESCE(o.order_role_unambiguous, false) AS parent_order_role_unambiguous,
    o.latest_order_type AS parent_order_type,
    o.latest_status AS parent_order_status,
    o.latest_limit_price_micros AS parent_limit_price_micros,
    o.first_order_occurred_at AS parent_first_order_occurred_at
  FROM session_intents_classified AS si
  JOIN scope AS s ON s.account_id = si.account_id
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
          FROM public.intents AS earlier
          WHERE earlier.account_id = si.account_id
            AND earlier.cycle_id = si.cycle_id
            AND earlier.symbol = si.symbol
            AND earlier.side <> si.side
            AND earlier.created_at < s.dev_cutoff_at
            AND earlier.replan_generation_hash IS NULL
            AND COALESCE(earlier.protection ->> '_tag', '') NOT IN ('Oco', 'EquityShortOco', 'StopLimit', 'EquityShortStopLimit')
            AND (
              earlier.created_at < si.intent_created_at
              OR (earlier.created_at = si.intent_created_at AND earlier.protection IS NOT NULL)
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM session_cycle_closures AS cl
          WHERE cl.cycle_id = si.cycle_id
            AND cl.ordered_intent_ids IS NOT NULL
            AND cl.ordered_intent_ids ? si.intent_id
        )
      )
    )
),
parent_roots_limited AS MATERIALIZED (
  SELECT
    account_id,
    cycle_id,
    qualification_run_id,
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
    intent_terminal_outcome,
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
    generation_risk_policy_hash,
    generation_activated_at,
    generation_retired_at,
    generation_activated_at_source_ts,
    generation_retired_at_source_ts,
    generation_qualification_run_id,
    generation_protocol_ok,
    generation_qualification_lineage_ok,
    generation_risk_policy_ok,
    generation_window_ok AS intent_generation_window_ok,
    generation_is_exact_v44,
    COALESCE(bool_and(parent_order_observed), false) AS parent_order_observed,
    COALESCE(bool_and(parent_order_role_unambiguous), false) AS parent_order_role_unambiguous,
    count(*)::integer AS parent_fill_count,
    sum(fill_quantity_atoms) AS parent_filled_atoms,
    COALESCE(
      bool_and(
        CASE
          WHEN order_type = 'MARKET' AND limit_price_micros IS NULL THEN true
          WHEN order_type = 'LIMIT' AND limit_price_micros IS NOT NULL THEN
            CASE
              WHEN side = 'BUY' THEN fill_price_atoms <= limit_price_micros * 1000
              WHEN side = 'SELL' THEN fill_price_atoms >= limit_price_micros * 1000
              ELSE false
            END
          ELSE false
        END
      ),
      false
    ) AS parent_fills_within_limit_price,
    COALESCE(bool_and(fill_accounting_verified), false) AS parent_fills_all_accounted,
    -- Synthetic 0 fill fees are UNKNOWN, never verified zero.
    COALESCE(bool_and(fill_accounting_verified IS TRUE AND fill_fee_micros > 0), false) AS parent_fills_all_positive_fee,
    sum(fill_fee_micros) FILTER (WHERE fill_accounting_verified IS TRUE AND fill_fee_micros > 0) AS parent_verified_direct_fee_micros,
    sum(fill_realized_pnl_micros) FILTER (WHERE fill_accounting_verified IS TRUE) AS parent_verified_realized_pnl_micros,
    min(fill_source_timestamp COLLATE "C") AS first_parent_fill_source_ts,
    max(fill_source_timestamp COLLATE "C") AS last_parent_fill_source_ts,
    min(fill_occurred_at) AS first_parent_fill_occurred_at,
    max(fill_occurred_at) AS last_parent_fill_occurred_at,
    max(fill_observed_at) AS last_parent_fill_observed_at,
    max(fill_receipt_recorded_at) AS last_parent_receipt_recorded_at
  FROM parent_fill_matches
  GROUP BY
    account_id,
    cycle_id,
    qualification_run_id,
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
    intent_terminal_outcome,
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
    generation_risk_policy_hash,
    generation_activated_at,
    generation_retired_at,
    generation_activated_at_source_ts,
    generation_retired_at_source_ts,
    generation_qualification_run_id,
    generation_protocol_ok,
    generation_qualification_lineage_ok,
    generation_risk_policy_ok,
    generation_window_ok,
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
-- Compute exact activation and latest in-window reconciliation watermarks ONLY for the distinct
-- authority generations present on non-truncated parent entry roots, pushing the retirement upper
-- bound directly into reconciliations_account_reconciled_at_idx via COALESCE(retired_at, dev_cutoff_at).
parent_root_generation_reconciliations AS MATERIALIZED (
  SELECT
    g.account_id,
    g.generation_hash,
    COALESCE(
      act_rec.reconciliation_id IS NOT NULL
      AND act_rec.account_id = g.account_id
      AND act_rec.status = 'EXACT'
      AND act_rec.expected_hash = act_rec.observed_hash
      AND jsonb_array_length(act_rec.discrepancies) = 0
      AND act_rec.content_hash = g.reconciliation_content_hash
      AND act_rec.reconciled_at <= g.activated_at
      AND act_rec.reconciled_at < s.dev_cutoff_at,
      false
    ) AS generation_activation_reconciliation_ok,
    COALESCE(
      latest_rec.reconciliation_id IS NOT NULL
      AND latest_rec.status = 'EXACT'
      AND latest_rec.expected_hash = latest_rec.observed_hash
      AND jsonb_array_length(latest_rec.discrepancies) = 0,
      false
    ) AS generation_latest_reconciliation_exact,
    latest_rec.reconciled_at AS generation_latest_reconciled_at
  FROM (
    SELECT DISTINCT
      r.account_id,
      r.authority_generation_hash
    FROM parent_roots_limited AS r
    CROSS JOIN root_bounds AS rb
    WHERE NOT rb.truncated
  ) AS h
  JOIN scope AS s
    ON s.account_id = h.account_id
  JOIN authority_generation_windows AS g
    ON g.generation_hash = h.authority_generation_hash
   AND g.account_id = h.account_id
  LEFT JOIN public.reconciliations AS act_rec
    ON act_rec.reconciliation_id = g.reconciliation_id
  LEFT JOIN LATERAL (
    SELECT
      rec.reconciliation_id,
      rec.status,
      rec.expected_hash,
      rec.observed_hash,
      rec.discrepancies,
      rec.reconciled_at
    FROM public.reconciliations AS rec
    WHERE rec.account_id = g.account_id
      AND rec.reconciled_at >= g.activated_at
      AND rec.reconciled_at <= COALESCE(g.retired_at, s.dev_cutoff_at)
      AND rec.reconciled_at < s.dev_cutoff_at
    ORDER BY rec.reconciled_at DESC, rec.reconciliation_id COLLATE "C" DESC
    LIMIT 1
  ) AS latest_rec ON g.maximum = 'PAPER' AND g.account_id = s.account_id
),
-- Index-only bounded SUBMIT mutation lookup on mutation_events_intent_id_operation_sequence_key
-- for filled parent and closing intents strictly before dev_cutoff_at.
intent_submit_events AS MATERIALIZED (
  SELECT
    m.intent_id,
    m.sequence,
    m.event_type,
    m.broker_order_id,
    m.response_status,
    m.occurred_at
  FROM filled_session_intent_ids AS fi
  CROSS JOIN scope AS s
  CROSS JOIN root_bounds AS rb
  JOIN public.mutation_events AS m
    ON m.intent_id = fi.intent_id
   AND m.operation = 'SUBMIT'
   AND m.occurred_at < s.dev_cutoff_at
  WHERE NOT rb.truncated
    AND rb.raw_root_count > 0
),
intent_submit_latest AS MATERIALIZED (
  SELECT DISTINCT ON (intent_id)
    intent_id,
    event_type AS latest_submit_event_type,
    broker_order_id AS latest_submit_broker_order_id,
    response_status AS latest_submit_response_status,
    occurred_at AS latest_submit_occurred_at
  FROM intent_submit_events
  ORDER BY intent_id, sequence DESC
),
intent_submit_mutations AS MATERIALIZED (
  SELECT
    e.intent_id,
    COALESCE(bool_or(e.sequence = 1 AND e.event_type = 'SUBMIT_STARTED'), false) AS has_submit_started,
    min(e.occurred_at) FILTER (WHERE e.sequence = 1 AND e.event_type = 'SUBMIT_STARTED') AS first_submit_started_at,
    COALESCE(bool_or(e.event_type IN ('SUBMIT_REJECTED', 'SUBMIT_DENIED')), false) AS has_submit_rejected_or_denied,
    COALESCE(
      bool_or(
        e.event_type IN ('SUBMIT_ACCEPTED', 'RECOVERY_FOUND')
        AND e.response_status = 200
        AND e.broker_order_id IS NOT NULL
      ),
      false
    ) AS has_submit_accepted_or_found,
    count(DISTINCT e.broker_order_id) FILTER (WHERE e.broker_order_id IS NOT NULL)::integer AS submit_broker_order_variants,
    min(e.broker_order_id) FILTER (
      WHERE e.event_type IN ('SUBMIT_ACCEPTED', 'RECOVERY_FOUND')
        AND e.response_status = 200
        AND e.broker_order_id IS NOT NULL
    ) AS accepted_broker_order_id,
    max(e.occurred_at) AS last_submit_mutation_at,
    l.latest_submit_event_type,
    l.latest_submit_broker_order_id
  FROM intent_submit_events AS e
  JOIN intent_submit_latest AS l USING (intent_id)
  GROUP BY e.intent_id, l.latest_submit_event_type, l.latest_submit_broker_order_id
),
parent_roots AS MATERIALIZED (
  SELECT
    r.*,
    COALESCE(gr.generation_activation_reconciliation_ok, false) AS generation_activation_reconciliation_ok,
    COALESCE(gr.generation_latest_reconciliation_exact, false) AS generation_latest_reconciliation_exact,
    gr.generation_latest_reconciled_at,
    sm.first_submit_started_at,
    sm.last_submit_mutation_at,
    (count(*) OVER (PARTITION BY r.account_id, r.entry_intent_id))::integer AS parent_orders_for_intent,
    COALESCE(
      (count(*) OVER (PARTITION BY r.account_id, r.entry_intent_id)) = 1
      AND (count(*) OVER (PARTITION BY r.account_id, r.parent_broker_order_id)) = 1
      AND r.parent_order_observed IS TRUE
      AND r.parent_order_role_unambiguous IS TRUE,
      false
    ) AS parent_root_unambiguous,
    COALESCE(
      po.broker_order_id IS NOT NULL
      AND po.order_role_unambiguous IS TRUE
      AND po.latest_parent_broker_order_id IS NULL
      AND po.latest_intent_id = r.entry_intent_id
      AND po.latest_client_order_id = r.entry_client_order_id
      AND po.latest_symbol = r.symbol
      AND po.latest_side = r.entry_side
      AND po.latest_order_type = r.intent_order_type
      AND po.latest_time_in_force = r.intent_time_in_force
      AND po.latest_quantity_atoms IS NOT NULL
      AND po.latest_quantity_atoms = r.intent_quantity_atoms
      AND po.latest_notional_micros IS NULL
      AND po.latest_limit_price_micros IS NOT DISTINCT FROM r.intent_limit_price_micros
      AND r.parent_fills_within_limit_price IS TRUE
      AND po.latest_stop_price_micros IS NULL
      AND po.latest_status IN ('FILLED', 'CANCELED', 'EXPIRED')
      AND po.latest_filled_quantity_atoms > 0
      AND po.latest_filled_quantity_atoms = r.parent_filled_atoms
      AND poft.observed_fill_quantity_atoms = r.parent_filled_atoms
      AND poft.observed_fill_count = r.parent_fill_count
      AND poft.fill_non_null_intent_variants <= 1
      AND poft.fill_identity_variants = 1
      AND r.parent_filled_atoms > 0
      AND r.parent_filled_atoms <= r.intent_quantity_atoms
      AND (po.latest_status <> 'FILLED' OR r.parent_filled_atoms = r.intent_quantity_atoms)
      AND po.latest_order_occurred_at >= r.last_parent_fill_occurred_at
      AND po.latest_order_observed_at >= po.latest_order_occurred_at,
      false
    ) AS parent_order_complete_ok,
    COALESCE(
      sm.has_submit_started IS TRUE
      AND sm.has_submit_rejected_or_denied IS NOT TRUE
      AND sm.has_submit_accepted_or_found IS TRUE
      AND sm.submit_broker_order_variants = 1
      AND sm.accepted_broker_order_id = r.parent_broker_order_id
      AND sm.latest_submit_event_type IN ('SUBMIT_ACCEPTED', 'RECOVERY_FOUND')
      AND sm.latest_submit_broker_order_id = r.parent_broker_order_id
      AND r.intent_terminal_outcome IS DISTINCT FROM 'REJECTED'
      AND r.intent_terminal_outcome IS DISTINCT FROM 'BLOCKED',
      false
    ) AS parent_submit_accepted_ok,
    COALESCE(
      r.intent_generation_window_ok IS TRUE
      AND r.generation_activated_at IS NOT NULL
      AND r.first_parent_fill_occurred_at >= r.generation_activated_at
      AND r.first_parent_fill_source_ts COLLATE "C" >= r.generation_activated_at_source_ts COLLATE "C"
      AND (
        r.generation_retired_at IS NULL
        OR (
          r.last_parent_fill_occurred_at < r.generation_retired_at
          AND r.last_parent_fill_source_ts COLLATE "C" < r.generation_retired_at_source_ts COLLATE "C"
        )
      )
      AND (
        sm.first_submit_started_at IS NULL
        OR (
          sm.first_submit_started_at >= r.generation_activated_at
          AND (r.generation_retired_at IS NULL OR sm.last_submit_mutation_at < r.generation_retired_at)
        )
      ),
      false
    ) AS parent_generation_window_ok,
    COALESCE(
      r.first_parent_fill_occurred_at >= s.session_start_at
      AND r.last_parent_fill_occurred_at < s.session_end_at
      AND r.first_parent_fill_source_ts COLLATE "C" >= s.session_start_source_ts COLLATE "C"
      AND r.last_parent_fill_source_ts COLLATE "C" < s.session_end_source_ts COLLATE "C",
      false
    ) AS parent_fills_in_session_window,
    COALESCE(
      r.execution_open_at <= r.first_parent_fill_occurred_at
      AND r.submission_open_at <= r.first_parent_fill_occurred_at
      AND r.cycle_created_at <= r.first_parent_fill_occurred_at
      AND r.intent_created_at <= r.first_parent_fill_occurred_at
      AND sm.first_submit_started_at IS NOT NULL
      AND sm.first_submit_started_at <= r.first_parent_fill_occurred_at
      AND to_char(r.execution_open_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"') COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C"
      AND to_char(r.submission_open_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"') COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C"
      AND to_char(r.cycle_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"') COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C"
      AND to_char(r.intent_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"') COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C"
      AND to_char(sm.first_submit_started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"000Z"') COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C",
      false
    ) AS base_opening_precedes_fills,
    COALESCE(
      gr.generation_activation_reconciliation_ok IS TRUE
      AND gr.generation_latest_reconciliation_exact IS TRUE
      AND gr.generation_latest_reconciled_at IS NOT NULL
      AND r.last_parent_fill_observed_at IS NOT NULL
      AND r.last_parent_receipt_recorded_at IS NOT NULL
      AND po.latest_order_observed_at IS NOT NULL
      AND gr.generation_latest_reconciled_at >= r.last_parent_fill_observed_at
      AND gr.generation_latest_reconciled_at >= po.latest_order_observed_at
      AND gr.generation_latest_reconciled_at >= r.last_parent_receipt_recorded_at,
      false
    ) AS parent_reconciliation_ok
  FROM parent_roots_limited AS r
  CROSS JOIN scope AS s
  CROSS JOIN root_bounds AS rb
  LEFT JOIN parent_root_generation_reconciliations AS gr
    ON gr.account_id = r.account_id
   AND gr.generation_hash = r.authority_generation_hash
  LEFT JOIN order_summary AS po
    ON po.account_id = r.account_id
   AND po.broker_order_id = r.parent_broker_order_id
  LEFT JOIN order_fill_totals AS poft
    ON poft.account_id = r.account_id
   AND poft.broker_order_id = r.parent_broker_order_id
  LEFT JOIN intent_submit_mutations AS sm
    ON sm.intent_id = r.entry_intent_id
  WHERE NOT rb.truncated
),
-- Join autonomous_cycle_shadow_decisions ONLY for exact-v44 protocol filled entry roots,
-- detoasting each shadow document once per matched root via LATERAL jsonb_to_record.
-- Every predicate is explicitly coalesced to false so absent JSON keys always fail closed.
-- Tautological top."contentHash" = d.decision_hash is intentionally omitted; canonical hash
-- and ExecutionDecisionDocumentSchema verification are performed in calibration-inventory.ts.
v44_shadow_extract AS MATERIALIZED (
  SELECT
    r.entry_intent_id,
    r.parent_broker_order_id,
    COALESCE(d.cycle_id IS NOT NULL, false) AS shadow_decision_found,
    d.decision_hash AS shadow_decision_hash,
    d.created_at AS shadow_decision_created_at,
    COALESCE(
      d.cycle_id IS NOT NULL
      AND top."schemaVersion" = 'bayn.paper-cycle-decision.v2'
      AND top."mode" = 'PAPER'
      AND top."dispatchable" = 'true'::jsonb
      AND clock_extract.doc_created_at IS NOT NULL
      AND clock_extract.doc_created_at = d.created_at
      AND clock_extract.doc_created_at < s.dev_cutoff_at,
      false
    ) AS shadow_envelope_ok,
    COALESCE(
      d.cycle_id IS NOT NULL
      AND b."accountId" = r.account_id
      AND b."cycleId" = r.cycle_id
      AND b."strategyName" = s.expected_strategy_name
      AND b."strategyProtocolHash" = s.expected_protocol_hash
      AND b."strategyDecisionHash" = r.intent_decision_hash
      AND b."policyHash" = r.intent_policy_hash
      AND b."policyHash" = r.generation_risk_policy_hash
      AND b."authorityGenerationHash" = r.authority_generation_hash
      AND b."qualificationRunId" = r.qualification_run_id,
      false
    ) AS shadow_bindings_ok,
    COALESCE(target_binding.matched_intent_ordinals = 1, false) AS shadow_intent_bound_ok,
    COALESCE(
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
      AND sd."selectedSymbols" ? r.symbol,
      false
    ) AS shadow_v44_strategy_ok,
    clock_extract.observed_at AS decision_observed_at,
    clock_extract.decided_at AS decision_decided_at,
    COALESCE(
      d.cycle_id IS NOT NULL
      AND d.created_at < s.dev_cutoff_at
      AND d.created_at <= r.first_parent_fill_occurred_at
      AND clock_extract.doc_created_at IS NOT NULL
      AND clock_extract.doc_created_at = d.created_at
      AND clock_extract.doc_created_at < s.dev_cutoff_at
      AND clock_extract.doc_created_at_ns IS NOT NULL
      AND clock_extract.doc_created_at_ns COLLATE "C" <= r.first_parent_fill_source_ts COLLATE "C"
      AND clock_extract.observed_at IS NOT NULL
      AND clock_extract.decided_at IS NOT NULL
      AND clock_extract.observed_at < s.dev_cutoff_at
      AND clock_extract.decided_at < s.dev_cutoff_at
      AND clock_extract.observed_at_ns COLLATE "C" <= clock_extract.decided_at_ns COLLATE "C"
      AND clock_extract.decided_at_ns COLLATE "C" <= clock_extract.doc_created_at_ns COLLATE "C",
      false
    ) AS shadow_clock_ok,
    COALESCE(
      d.cycle_id IS NOT NULL
      AND r.generation_activated_at IS NOT NULL
      AND d.created_at >= r.generation_activated_at
      AND (r.generation_retired_at IS NULL OR d.created_at < r.generation_retired_at)
      AND clock_extract.doc_created_at IS NOT NULL
      AND clock_extract.doc_created_at >= r.generation_activated_at
      AND (r.generation_retired_at IS NULL OR clock_extract.doc_created_at < r.generation_retired_at),
      false
    ) AS shadow_generation_window_ok,
    plan_extract.plan_stop_price_micros,
    plan_extract.plan_stop_limit_price_micros,
    plan_extract.plan_profit_limit_price_micros,
    COALESCE(plan_extract.exit_plan_and_protection_ok, false) AS exit_plan_and_protection_ok
  FROM parent_roots AS r
  CROSS JOIN scope AS s
  LEFT JOIN public.autonomous_cycle_shadow_decisions AS d
    ON d.cycle_id = r.cycle_id
   AND d.decision_hash = r.cycle_decision_hash
   AND d.created_at < s.dev_cutoff_at
  LEFT JOIN LATERAL jsonb_to_record(d.document) AS top(
    "schemaVersion" text,
    "mode" text,
    "dispatchable" jsonb,
    "createdAt" text,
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
    "authorityGenerationHash" text,
    "qualificationRunId" text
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
    "batchId" text
  ) ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL jsonb_to_record(
    CASE WHEN jsonb_typeof(ev."batchResult") = 'object' THEN ev."batchResult" END
  ) AS br(
    "schemaVersion" text,
    "batchId" text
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
        WHEN top."createdAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(top."createdAt", 'timestamptz')
          THEN (top."createdAt")::timestamptz
      END AS doc_created_at,
      CASE
        WHEN top."createdAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(top."createdAt", 'timestamptz')
          THEN left(top."createdAt", 19) || '.' || rpad(COALESCE(substring(top."createdAt" FROM '\.([0-9]{1,9})Z$'), ''), 9, '0') || 'Z'
      END AS doc_created_at_ns,
      CASE
        WHEN sd."observedAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(sd."observedAt", 'timestamptz')
          THEN (sd."observedAt")::timestamptz
      END AS observed_at,
      CASE
        WHEN sd."observedAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(sd."observedAt", 'timestamptz')
          THEN left(sd."observedAt", 19) || '.' || rpad(COALESCE(substring(sd."observedAt" FROM '\.([0-9]{1,9})Z$'), ''), 9, '0') || 'Z'
      END AS observed_at_ns,
      CASE
        WHEN sd."decidedAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(sd."decidedAt", 'timestamptz')
          THEN (sd."decidedAt")::timestamptz
      END AS decided_at,
      CASE
        WHEN sd."decidedAt" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
         AND pg_input_is_valid(sd."decidedAt", 'timestamptz')
          THEN left(sd."decidedAt", 19) || '.' || rpad(COALESCE(substring(sd."decidedAt" FROM '\.([0-9]{1,9})Z$'), ''), 9, '0') || 'Z'
      END AS decided_at_ns
  ) AS clock_extract ON d.cycle_id IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT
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
      COALESCE(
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
        ),
        false
      ) AS exit_plan_and_protection_ok
    FROM (
      SELECT sd."exitPolicy" #> ARRAY['plans', r.symbol] AS plan
    ) AS p
  ) AS plan_extract ON d.cycle_id IS NOT NULL
  WHERE r.generation_protocol_ok IS TRUE
),
-- Tie closing fills strictly to each root's exact parent broker order, cycle, and authority
-- generation. Conflicting bracket children sharing parent_broker_order_id with another intent_id
-- are accounted for BEFORE proof filtering without attributing them to the parent.
closing_fills_attributed AS MATERIALIZED (
  SELECT
    r.entry_intent_id,
    r.parent_broker_order_id,
    r.parent_root_unambiguous,
    cf.event_id AS fill_event_id,
    cf.quantity_atoms,
    cf.price_atoms,
    cf.fee_micros,
    cf.realized_pnl_micros,
    cf.source_timestamp,
    cf.occurred_at,
    checks.closing_accounting_ok AS accounting_verified,
    checks.closing_order_terminal,
    checks.is_conflicting_bracket_child_intent,
    COALESCE(
      cf.source_timestamp COLLATE "C" >= r.first_parent_fill_source_ts COLLATE "C"
      AND cf.occurred_at >= r.first_parent_fill_occurred_at,
      false
    ) AS after_parent_fill,
    CASE
      WHEN checks.is_conflicting_bracket_child_intent IS TRUE
        OR checks.has_closing_intent_conflict IS TRUE
        THEN 'CONFLICTING_INTENT_BINDING'
      WHEN checks.closing_fill_in_generation_window IS NOT TRUE
        THEN 'CROSS_GENERATION_EXIT'
      -- 1. Bracket child directly referencing this exact parent_broker_order_id.
      WHEN co.latest_parent_broker_order_id = r.parent_broker_order_id
        OR r.parent_broker_order_id = ANY(COALESCE(co.observed_parent_broker_order_ids, ARRAY[]::text[])) THEN
        CASE
          WHEN co.latest_parent_broker_order_id IS DISTINCT FROM r.parent_broker_order_id
            OR co.order_role_unambiguous IS NOT TRUE
            THEN 'AMBIGUOUS_NATIVE_ROLE'
          WHEN checks.closing_order_complete_ok IS NOT TRUE
            THEN 'UNVERIFIED_NATIVE_CHILD'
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
           AND (
             CASE
               WHEN cf.side = 'SELL'
                 THEN cf.price_atoms >= (r.entry_protection ->> 'stopLimitPriceMicros')::numeric(39, 0) * 1000
               WHEN cf.side = 'BUY'
                 THEN cf.price_atoms <= (r.entry_protection ->> 'stopLimitPriceMicros')::numeric(39, 0) * 1000
               ELSE false
             END
           )
            THEN 'NATIVE_STOP'
          ELSE 'UNVERIFIED_NATIVE_CHILD'
        END
      -- 2. Opposite-side fill on the entry intent itself without matching parent_broker_order_id.
      WHEN cf.intent_id = r.entry_intent_id
        OR co.latest_intent_id = r.entry_intent_id
        OR r.entry_intent_id = ANY(COALESCE(co.observed_intent_ids, ARRAY[]::text[])) THEN
        'UNVERIFIED_NATIVE_CHILD'
      -- 3. Standalone protection or application close intent in the same cycle.
      WHEN ci.intent_id IS NOT NULL THEN
        CASE
          WHEN ci.authority_generation_hash IS DISTINCT FROM r.authority_generation_hash
            OR ci.intent_policy_hash IS DISTINCT FROM r.generation_risk_policy_hash
            OR ci.generation_window_ok IS NOT TRUE
            THEN 'CROSS_GENERATION_EXIT'
          WHEN checks.ci_submit_accepted_ok IS NOT TRUE
            OR checks.closing_order_complete_ok IS NOT TRUE
            THEN 'UNVERIFIED_NATIVE_CHILD'
          WHEN ci.protection IS NULL THEN
            CASE
              WHEN r.cycle_decision_hash IS NOT NULL
               AND co.latest_parent_broker_order_id IS NULL
               AND co.latest_client_order_id = ci.client_order_id
               AND co.latest_order_type = ci.order_type
               AND co.latest_limit_price_micros IS NOT DISTINCT FROM ci.limit_price_micros
               AND co.latest_stop_price_micros IS NULL
               AND EXISTS (
                SELECT 1
                FROM session_cycle_closures AS cl
                WHERE cl.cycle_id = r.cycle_id
                  AND cl.created_at >= r.generation_activated_at
                  AND (r.generation_retired_at IS NULL OR cl.created_at < r.generation_retired_at)
                  AND cl.created_at <= cf.occurred_at
                  AND cl.entry_decision_hash = r.cycle_decision_hash
                  AND CASE
                    WHEN cl.envelope_created_at_text ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
                     AND pg_input_is_valid(cl.envelope_created_at_text, 'timestamptz')
                      THEN (cl.envelope_created_at_text)::timestamptz = cl.created_at
                    ELSE false
                  END
                  AND cl.inner_document_is_object IS TRUE
                  AND CASE
                    WHEN cl.inner_created_at_text ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
                     AND pg_input_is_valid(cl.inner_created_at_text, 'timestamptz')
                      THEN (cl.inner_created_at_text)::timestamptz < s.dev_cutoff_at
                    ELSE false
                  END
                  AND CASE
                    WHEN cl.inner_expires_at_text ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
                     AND pg_input_is_valid(cl.inner_expires_at_text, 'timestamptz')
                      THEN (cl.inner_expires_at_text)::timestamptz < s.dev_cutoff_at
                    ELSE false
                  END
                  AND cl.bindings_account_id = r.account_id
                  AND cl.bindings_authority_generation_hash = r.authority_generation_hash
                  AND cl.bindings_qualification_run_id = r.qualification_run_id
                  AND cl.bindings_policy_hash = r.generation_risk_policy_hash
                  AND cl.ordered_intent_ids IS NOT NULL
                  AND cl.ordered_intent_ids ? ci.intent_id
              ) THEN 'APPLICATION_EXIT'
              ELSE 'UNBOUND_PROTECTION_EXIT'
            END
          WHEN r.cycle_decision_hash IS NULL
            OR ci.protection ->> 'entryDecisionHash' IS NULL
            OR ci.protection ->> 'entryDecisionHash' <> r.cycle_decision_hash
            THEN 'UNBOUND_PROTECTION_EXIT'
          WHEN ci.protection ->> '_tag' IN ('Oco', 'EquityShortOco')
           AND ci.protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'Oco' ELSE 'EquityShortOco' END THEN
            CASE
              WHEN co.broker_order_id IS NULL OR co.order_role_unambiguous IS NOT TRUE THEN 'AMBIGUOUS_NATIVE_ROLE'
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
               AND oco_parent.order_role_unambiguous IS TRUE
               AND oco_parent.latest_parent_broker_order_id IS NULL
               AND oco_parent.latest_intent_id = ci.intent_id
               AND oco_parent.latest_client_order_id = ci.client_order_id
               AND oco_parent.latest_symbol = ci.symbol
               AND oco_parent.latest_side = ci.side
               AND ci.protection ->> 'stopPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND ci.protection ->> 'stopLimitPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND co.latest_stop_price_micros = (ci.protection ->> 'stopPriceMicros')::numeric(39, 0)
               AND co.latest_limit_price_micros = (ci.protection ->> 'stopLimitPriceMicros')::numeric(39, 0)
               AND (
                 CASE
                   WHEN cf.side = 'SELL'
                     THEN cf.price_atoms >= (ci.protection ->> 'stopLimitPriceMicros')::numeric(39, 0) * 1000
                   WHEN cf.side = 'BUY'
                     THEN cf.price_atoms <= (ci.protection ->> 'stopLimitPriceMicros')::numeric(39, 0) * 1000
                   ELSE false
                 END
               )
                THEN 'NATIVE_STOP'
              ELSE 'UNVERIFIED_NATIVE_CHILD'
            END
          WHEN ci.protection ->> '_tag' IN ('StopLimit', 'EquityShortStopLimit')
           AND ci.protection ->> '_tag' = CASE WHEN r.entry_side = 'BUY' THEN 'StopLimit' ELSE 'EquityShortStopLimit' END THEN
            CASE
              WHEN co.broker_order_id IS NULL OR co.order_role_unambiguous IS NOT TRUE THEN 'AMBIGUOUS_NATIVE_ROLE'
              WHEN COALESCE(vs.shadow_decision_found, false) AND (
                ci.protection ->> 'stopPriceMicros' IS DISTINCT FROM vs.plan_stop_price_micros::text
                OR ci.limit_price_micros IS DISTINCT FROM vs.plan_stop_limit_price_micros
              ) THEN 'UNVERIFIED_NATIVE_CHILD'
              WHEN co.latest_order_type = 'STOP_LIMIT'
               AND co.latest_parent_broker_order_id IS NULL
               AND co.latest_client_order_id = ci.client_order_id
               AND ci.protection ->> 'stopPriceMicros' ~ '^[1-9][0-9]{0,38}$'
               AND ci.limit_price_micros IS NOT NULL
               AND co.latest_stop_price_micros = (ci.protection ->> 'stopPriceMicros')::numeric(39, 0)
               AND co.latest_limit_price_micros = ci.limit_price_micros
               AND (
                 CASE
                   WHEN cf.side = 'SELL'
                     THEN cf.price_atoms >= ci.limit_price_micros * 1000
                   WHEN cf.side = 'BUY'
                     THEN cf.price_atoms <= ci.limit_price_micros * 1000
                   ELSE false
                 END
               )
                THEN 'NATIVE_STOP'
              ELSE 'UNVERIFIED_NATIVE_CHILD'
            END
          ELSE 'UNBOUND_PROTECTION_EXIT'
        END
      ELSE 'UNVERIFIED_NATIVE_CHILD'
    END AS closing_role
  FROM parent_roots AS r
  CROSS JOIN scope AS s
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
  LEFT JOIN order_fill_totals AS coft
    ON coft.account_id = cf.account_id
   AND coft.broker_order_id = cf.broker_order_id
  LEFT JOIN order_summary AS oco_parent
    ON oco_parent.account_id = co.account_id
   AND oco_parent.broker_order_id = co.latest_parent_broker_order_id
  LEFT JOIN LATERAL (
    SELECT si_c.*
    FROM session_intents_classified AS si_c
    WHERE si_c.account_id = r.account_id
      AND si_c.cycle_id = r.cycle_id
      AND si_c.symbol = r.symbol
      AND si_c.side <> r.entry_side
      AND si_c.intent_id <> r.entry_intent_id
      AND si_c.intent_id IN (cf.intent_id, co.latest_intent_id, oco_parent.latest_intent_id)
    ORDER BY si_c.intent_id COLLATE "C"
    LIMIT 1
  ) AS ci ON true
  LEFT JOIN intent_submit_mutations AS csm
    ON csm.intent_id = ci.intent_id
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(
        (
          co.latest_parent_broker_order_id = r.parent_broker_order_id
          OR r.parent_broker_order_id = ANY(COALESCE(co.observed_parent_broker_order_ids, ARRAY[]::text[]))
        )
        AND (
          (cf.intent_id IS NOT NULL AND cf.intent_id <> r.entry_intent_id)
          OR (co.latest_intent_id IS NOT NULL AND co.latest_intent_id <> r.entry_intent_id)
          OR EXISTS (
            SELECT 1
            FROM unnest(COALESCE(co.observed_intent_ids, ARRAY[]::text[])) AS oid
            WHERE oid <> r.entry_intent_id
          )
          OR (cf.intent_id IS NOT NULL AND co.latest_intent_id IS NOT NULL AND cf.intent_id <> co.latest_intent_id)
        ),
        false
      ) AS is_conflicting_bracket_child_intent,
      COALESCE(
        (cf.intent_id IS NOT NULL AND co.latest_intent_id IS NOT NULL AND cf.intent_id <> co.latest_intent_id)
        OR (cf.intent_id IS NOT NULL AND oco_parent.latest_intent_id IS NOT NULL AND cf.intent_id <> oco_parent.latest_intent_id)
        OR (co.latest_intent_id IS NOT NULL AND oco_parent.latest_intent_id IS NOT NULL AND co.latest_intent_id <> oco_parent.latest_intent_id)
        OR COALESCE(co.non_null_intent_variants, 0) > 1
        OR COALESCE(oco_parent.non_null_intent_variants, 0) > 1
        OR COALESCE(coft.fill_non_null_intent_variants, 0) > 1,
        false
      ) AS has_closing_intent_conflict,
      COALESCE(
        r.generation_activated_at IS NOT NULL
        AND cf.occurred_at >= r.generation_activated_at
        AND cf.source_timestamp COLLATE "C" >= r.generation_activated_at_source_ts COLLATE "C"
        AND (
          r.generation_retired_at IS NULL
          OR (
            cf.occurred_at < r.generation_retired_at
            AND cf.source_timestamp COLLATE "C" < r.generation_retired_at_source_ts COLLATE "C"
          )
        ),
        false
      ) AS closing_fill_in_generation_window,
      COALESCE(
        co.broker_order_id IS NOT NULL
        AND co.order_role_unambiguous IS TRUE
        AND co.latest_symbol = cf.symbol
        AND co.latest_side = cf.side
        AND co.latest_client_order_id = cf.client_order_id
        AND coft.fill_identity_variants = 1
        AND (
          (co.latest_order_type = 'MARKET' AND co.latest_limit_price_micros IS NULL)
          OR (
            co.latest_order_type IN ('LIMIT', 'STOP_LIMIT')
            AND co.latest_limit_price_micros IS NOT NULL
            AND CASE
              WHEN cf.side = 'SELL' THEN cf.price_atoms >= co.latest_limit_price_micros * 1000
              WHEN cf.side = 'BUY' THEN cf.price_atoms <= co.latest_limit_price_micros * 1000
              ELSE false
            END
          )
        )
        AND co.latest_status NOT IN ('NEW', 'PENDING', 'REJECTED')
        AND co.latest_quantity_atoms IS NOT NULL
        AND co.latest_filled_quantity_atoms > 0
        AND co.latest_filled_quantity_atoms <= co.latest_quantity_atoms
        AND co.latest_filled_quantity_atoms = coft.observed_fill_quantity_atoms
        AND (co.latest_status <> 'FILLED' OR co.latest_filled_quantity_atoms = co.latest_quantity_atoms)
        AND co.latest_order_occurred_at >= cf.occurred_at
        AND co.latest_order_observed_at >= co.latest_order_occurred_at,
        false
      ) AS closing_order_complete_ok,
      COALESCE(
        co.latest_status IN ('FILLED', 'CANCELED', 'EXPIRED'),
        false
      ) AS closing_order_terminal,
      COALESCE(
        cf.accounting_verified IS TRUE
        AND cf.accounting_schema_version = CASE
          WHEN r.entry_side = 'BUY' THEN 'bayn.accounting-transaction.v2'
          ELSE 'bayn.equity-short-accounting-transaction.v1'
        END
        AND cf.realized_pnl_micros = CASE
          WHEN r.entry_side = 'BUY' THEN cf.accounting_notional_micros - cf.accounting_cost_basis_micros
          ELSE cf.accounting_cost_basis_micros - cf.accounting_notional_micros
        END
        AND r.generation_latest_reconciliation_exact IS TRUE
        AND r.generation_latest_reconciled_at IS NOT NULL
        AND co.latest_order_observed_at IS NOT NULL
        AND cf.receipt_recorded_at IS NOT NULL
        AND r.generation_latest_reconciled_at >= cf.observed_at
        AND r.generation_latest_reconciled_at >= co.latest_order_observed_at
        AND r.generation_latest_reconciled_at >= cf.receipt_recorded_at,
        false
      ) AS closing_accounting_ok,
      COALESCE(
        csm.has_submit_started IS TRUE
        AND csm.has_submit_rejected_or_denied IS NOT TRUE
        AND csm.has_submit_accepted_or_found IS TRUE
        AND csm.submit_broker_order_variants = 1
        AND csm.latest_submit_event_type IN ('SUBMIT_ACCEPTED', 'RECOVERY_FOUND')
        AND csm.first_submit_started_at >= r.generation_activated_at
        AND csm.first_submit_started_at <= cf.occurred_at
        AND (r.generation_retired_at IS NULL OR csm.last_submit_mutation_at < r.generation_retired_at)
        AND csm.accepted_broker_order_id = CASE
          WHEN co.latest_parent_broker_order_id IS NOT NULL THEN oco_parent.broker_order_id
          ELSE co.broker_order_id
        END
        AND csm.latest_submit_broker_order_id = CASE
          WHEN co.latest_parent_broker_order_id IS NOT NULL THEN oco_parent.broker_order_id
          ELSE co.broker_order_id
        END,
        false
      ) AS ci_submit_accepted_ok
  ) AS checks
  WHERE co.latest_parent_broker_order_id = r.parent_broker_order_id
    OR r.parent_broker_order_id = ANY(COALESCE(co.observed_parent_broker_order_ids, ARRAY[]::text[]))
    OR cf.intent_id = r.entry_intent_id
    OR co.latest_intent_id = r.entry_intent_id
    OR r.entry_intent_id = ANY(COALESCE(co.observed_intent_ids, ARRAY[]::text[]))
    OR ci.intent_id IS NOT NULL
),
closing_fills_validated AS MATERIALIZED (
  SELECT
    cfa.*,
    COALESCE(
      cfa.parent_root_unambiguous IS TRUE
      AND cfa.closing_role IN ('NATIVE_TARGET', 'NATIVE_STOP', 'APPLICATION_EXIT')
      AND cfa.accounting_verified IS TRUE
      AND cfa.after_parent_fill IS TRUE,
      false
    ) AS closing_fill_valid
  FROM closing_fills_attributed AS cfa
),
-- Rejected exits (cross-generation, pre-parent, unbound, ambiguous, unverified, conflicting,
-- unaccounted, or tied to an ambiguous/unverified parent root) NEVER contribute to validated
-- closing atoms, PnL, direct fees, or first_closing_fill_source_ts.
closing_summary AS MATERIALIZED (
  SELECT
    entry_intent_id,
    parent_broker_order_id,
    count(*)::integer AS observed_closing_fill_count,
    count(*) FILTER (WHERE closing_fill_valid IS TRUE)::integer AS validated_closing_fill_count,
    count(*) FILTER (WHERE closing_fill_valid IS NOT TRUE)::integer AS rejected_closing_fill_count,
    count(*) FILTER (WHERE is_conflicting_bracket_child_intent IS TRUE)::integer AS conflicting_bracket_child_count,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_fill_valid IS TRUE), 0) AS validated_closing_filled_atoms,
    COALESCE(bool_and(accounting_verified IS TRUE), false) AS observed_closing_fills_all_accounted,
    COALESCE(bool_and(after_parent_fill IS TRUE), false) AS closing_fills_all_after_parent,
    COALESCE(
      bool_and(closing_order_terminal IS TRUE) FILTER (WHERE closing_fill_valid IS TRUE),
      false
    ) AS closing_orders_all_terminal,
    COALESCE(
      bool_and(fee_micros > 0) FILTER (WHERE closing_fill_valid IS TRUE),
      false
    ) AS validated_closing_fills_all_positive_fee,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_fill_valid IS TRUE AND closing_role = 'NATIVE_TARGET'), 0) AS native_target_atoms,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_fill_valid IS TRUE AND closing_role = 'NATIVE_STOP'), 0) AS native_stop_atoms,
    COALESCE(sum(quantity_atoms) FILTER (WHERE closing_fill_valid IS TRUE AND closing_role = 'APPLICATION_EXIT'), 0) AS application_exit_atoms,
    sum(fee_micros) FILTER (WHERE closing_fill_valid IS TRUE AND fee_micros > 0) AS validated_closing_direct_fee_micros,
    sum(realized_pnl_micros) FILTER (WHERE closing_fill_valid IS TRUE) AS validated_closing_realized_pnl_micros,
    min(source_timestamp COLLATE "C") FILTER (WHERE closing_fill_valid IS TRUE) AS first_validated_closing_fill_source_ts
  FROM closing_fills_validated
  GROUP BY entry_intent_id, parent_broker_order_id
),
-- Session account-level broker fee activities (strictly pre-Dec-7 observation and posting cut).
-- Non-crypto equity cash rows and crypto fee rows/inventory debits are separated explicitly;
-- neither proves complete or per-entry fee coverage.
session_fee_activities AS MATERIALIZED (
  SELECT
    count(f.activity_id) FILTER (
      WHERE NOT (f.data ? 'coinDebit')
        AND f.data ->> 'cryptoCashFee' IS DISTINCT FROM 'true'
    )::integer AS observed_cash_fee_rows,
    count(f.activity_id) FILTER (
      WHERE NOT (f.data ? 'coinDebit')
        AND f.data ->> 'cryptoCashFee' IS DISTINCT FROM 'true'
        AND f.posted_at IS NOT NULL
        AND f.posted_at < s.dev_cutoff_at
    )::integer AS posted_cash_fee_rows,
    count(f.activity_id) FILTER (
      WHERE NOT (f.data ? 'coinDebit')
        AND f.data ->> 'cryptoCashFee' IS DISTINCT FROM 'true'
        AND (f.posted_at IS NULL OR f.posted_at >= s.dev_cutoff_at)
    )::integer AS unposted_cash_fee_rows,
    sum(f.net_amount_micros) FILTER (
      WHERE NOT (f.data ? 'coinDebit')
        AND f.data ->> 'cryptoCashFee' IS DISTINCT FROM 'true'
        AND f.posted_at IS NOT NULL
        AND f.posted_at < s.dev_cutoff_at
    ) AS posted_cash_fee_signed_micros,
    count(f.activity_id) FILTER (
      WHERE (f.data ? 'coinDebit')
         OR f.data ->> 'cryptoCashFee' = 'true'
    )::integer AS observed_crypto_fee_activity_rows,
    COALESCE((
      SELECT count(*)::integer
      FROM scope AS sc
      JOIN public.broker_inventory_debits AS bid
        ON bid.account_id = sc.account_id
       AND bid.effective_at >= sc.crypto_session_start_at
       AND bid.effective_at < sc.crypto_session_end_at
       AND bid.effective_at < sc.dev_cutoff_at
    ), 0) AS observed_crypto_inventory_debit_rows
  FROM params AS p
  LEFT JOIN scope AS s ON true
  LEFT JOIN public.broker_fee_accounting AS f
    ON s.account_id IS NOT NULL
   AND f.account_id = :'account_id'::text
   AND f.fee_date = :'session_date'::date
   AND :'session_date'::date < DATE '2026-12-07'
   AND f.first_observed_at < s.dev_cutoff_at
   AND (
     f.read_evidence ->> 'observedAt' IS NULL
     OR CASE
       WHEN f.read_evidence ->> 'observedAt' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
        AND pg_input_is_valid(f.read_evidence ->> 'observedAt', 'timestamptz')
         THEN (f.read_evidence ->> 'observedAt')::timestamptz < s.dev_cutoff_at
       ELSE false
     END
   )
   AND (
     f.read_evidence ->> 'sourceCreatedAt' IS NULL
     OR CASE
       WHEN f.read_evidence ->> 'sourceCreatedAt' ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,9})?Z$'
        AND pg_input_is_valid(f.read_evidence ->> 'sourceCreatedAt', 'timestamptz')
         THEN (f.read_evidence ->> 'sourceCreatedAt')::timestamptz < s.dev_cutoff_at
       ELSE false
     END
   )
),
fee_status AS MATERIALIZED (
  SELECT
    observed_cash_fee_rows,
    posted_cash_fee_rows,
    unposted_cash_fee_rows,
    posted_cash_fee_signed_micros,
    observed_crypto_fee_activity_rows,
    observed_crypto_inventory_debit_rows,
    CASE
      WHEN observed_cash_fee_rows = 0 THEN 'UNKNOWN_NO_FEE_ROWS'
      WHEN unposted_cash_fee_rows > 0 THEN 'PARTIAL_UNPOSTED'
      ELSE 'POSTED_ACCOUNT_LEVEL'
    END AS session_cash_fee_status
  FROM session_fee_activities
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
    r.generation_protocol_ok,
    COALESCE(
      r.generation_protocol_ok IS TRUE
      AND r.generation_qualification_lineage_ok IS TRUE
      AND r.generation_risk_policy_ok IS TRUE
      AND r.parent_generation_window_ok IS TRUE
      AND (COALESCE(vs.shadow_decision_found, false) IS NOT TRUE OR vs.shadow_generation_window_ok IS TRUE),
      false
    ) AS generation_is_exact_v44,
    r.cycle_decision_hash,
    r.parent_order_observed,
    r.parent_order_role_unambiguous,
    r.parent_orders_for_intent,
    r.parent_root_unambiguous,
    r.parent_fill_count,
    r.parent_filled_atoms,
    r.parent_fills_all_accounted,
    r.parent_fills_all_positive_fee,
    r.parent_fills_in_session_window,
    r.first_parent_fill_source_ts,
    r.first_parent_fill_occurred_at,
    r.parent_verified_direct_fee_micros,
    r.parent_verified_realized_pnl_micros,
    COALESCE(vs.shadow_decision_found, false) AS shadow_decision_found,
    vs.shadow_decision_hash,
    COALESCE(
      r.base_opening_precedes_fills IS TRUE
      AND (
        r.generation_protocol_ok IS NOT TRUE
        OR (COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_clock_ok IS TRUE)
      ),
      false
    ) AS opening_precedes_fills,
    -- Zero observed closing fills remain UNKNOWN (null), never vacuously true.
    CASE
      WHEN COALESCE(cs.observed_closing_fill_count, 0) = 0 THEN NULL
      ELSE cs.closing_fills_all_after_parent
    END AS parent_precedes_closing_fills,
    CASE
      WHEN proof.sql_witness_passed IS NOT TRUE THEN 0
      ELSE COALESCE(cs.validated_closing_fill_count, 0)
    END AS closing_fill_count,
    CASE
      WHEN proof.sql_witness_passed IS NOT TRUE THEN COALESCE(cs.observed_closing_fill_count, 0)
      ELSE COALESCE(cs.rejected_closing_fill_count, 0)
    END AS rejected_closing_fill_count,
    CASE
      WHEN proof.sql_witness_passed IS NOT TRUE THEN 0::numeric(39, 0)
      ELSE COALESCE(cs.validated_closing_filled_atoms, 0::numeric(39, 0))
    END AS closing_filled_atoms,
    CASE
      WHEN COALESCE(cs.observed_closing_fill_count, 0) = 0 THEN NULL
      WHEN proof.sql_witness_passed IS NOT TRUE OR COALESCE(cs.rejected_closing_fill_count, 0) > 0 THEN false
      ELSE cs.observed_closing_fills_all_accounted
    END AS closing_accounted_with_receipt,
    CASE
      WHEN proof.sql_witness_passed IS TRUE
       AND COALESCE(cs.rejected_closing_fill_count, 0) = 0
       AND COALESCE(cs.validated_closing_fill_count, 0) > 0
        THEN cs.first_validated_closing_fill_source_ts
    END AS first_closing_fill_source_ts,
    CASE
      WHEN proof.sql_witness_passed IS TRUE
       AND r.parent_fills_all_accounted IS TRUE
       AND r.parent_fills_all_positive_fee IS TRUE
        THEN r.parent_verified_direct_fee_micros
    END AS direct_parent_fee_micros,
    -- Partial, rejected, or unproven exits keep closing direct fees and realized PnL UNKNOWN (null/false).
    CASE
      WHEN closure_gate.closing_complete_ok IS TRUE
       AND cs.validated_closing_fills_all_positive_fee IS TRUE
        THEN cs.validated_closing_direct_fee_micros
    END AS direct_closing_fee_micros,
    COALESCE(
      closure_gate.closing_complete_ok IS TRUE
      AND r.parent_fills_all_positive_fee IS TRUE
      AND cs.validated_closing_fills_all_positive_fee IS TRUE,
      false
    ) AS direct_fill_fees_verified,
    CASE
      WHEN closure_gate.closing_complete_ok IS TRUE
       AND r.parent_verified_realized_pnl_micros IS NOT NULL
       AND cs.validated_closing_realized_pnl_micros IS NOT NULL
        THEN r.parent_verified_realized_pnl_micros + cs.validated_closing_realized_pnl_micros
    END AS realized_pnl_micros,
    proof.sql_witness_failures,
    proof.sql_witness_passed,
    proof.sql_witness_failures || ARRAY['CANONICAL_DECISION_UNVERIFIED']::text[] AS v44_proof_failures,
    false AS canonical_decision_verified,
    false AS exact_v44_proof,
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
    SELECT
      failures AS sql_witness_failures,
      (cardinality(failures) = 0) AS sql_witness_passed
    FROM (
      SELECT array_remove(ARRAY[
        CASE WHEN r.generation_protocol_ok IS NOT TRUE THEN 'NON_V44_AUTHORITY_GENERATION' END,
        CASE WHEN r.generation_protocol_ok IS TRUE AND r.generation_qualification_lineage_ok IS NOT TRUE THEN 'QUALIFICATION_LINEAGE_MISMATCH' END,
        CASE WHEN r.generation_protocol_ok IS TRUE AND r.generation_risk_policy_ok IS NOT TRUE THEN 'RISK_POLICY_LINEAGE_MISMATCH' END,
        CASE WHEN r.generation_protocol_ok IS TRUE AND (
          r.parent_generation_window_ok IS NOT TRUE
          OR (COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_generation_window_ok IS NOT TRUE)
        ) THEN 'GENERATION_WINDOW_MISMATCH' END,
        CASE WHEN r.parent_root_unambiguous IS NOT TRUE THEN 'AMBIGUOUS_OR_MISSING_PARENT_ORDER' END,
        CASE WHEN r.parent_root_unambiguous IS TRUE AND r.parent_order_complete_ok IS NOT TRUE THEN 'PARENT_ORDER_FILL_MISMATCH' END,
        CASE WHEN r.parent_submit_accepted_ok IS NOT TRUE THEN 'PARENT_MUTATION_UNACCEPTED' END,
        CASE WHEN COALESCE(cs.conflicting_bracket_child_count, 0) > 0 THEN 'CONFLICTING_BRACKET_CHILD_INTENT' END,
        CASE WHEN r.parent_fills_all_accounted IS NOT TRUE THEN 'UNACCOUNTED_PARENT_FILL' END,
        CASE WHEN r.parent_reconciliation_ok IS NOT TRUE THEN 'RECONCILIATION_UNPROVEN' END,
        CASE WHEN r.parent_fills_in_session_window IS NOT TRUE THEN 'PARENT_FILL_OUTSIDE_SESSION_WINDOW' END,
        CASE WHEN r.base_opening_precedes_fills IS NOT TRUE THEN 'OPENING_TIME_AFTER_FILL' END,
        CASE WHEN r.generation_protocol_ok IS TRUE AND COALESCE(vs.shadow_decision_found, false) IS NOT TRUE THEN 'MISSING_SHADOW_DECISION' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_envelope_ok IS NOT TRUE THEN 'SHADOW_DECISION_ENVELOPE_MISMATCH' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_bindings_ok IS NOT TRUE THEN 'SHADOW_DECISION_BINDINGS_MISMATCH' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_intent_bound_ok IS NOT TRUE THEN 'INTENT_NOT_BOUND_IN_DECISION' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_v44_strategy_ok IS NOT TRUE THEN 'NON_V44_STRATEGY_DECISION' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.shadow_clock_ok IS NOT TRUE THEN 'DECISION_CLOCK_AFTER_FILL' END,
        CASE WHEN COALESCE(vs.shadow_decision_found, false) IS TRUE AND vs.exit_plan_and_protection_ok IS NOT TRUE THEN 'EXIT_PLAN_OR_PROTECTION_MISMATCH' END
      ], NULL) AS failures
    ) AS raw_proof
  ) AS proof
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      proof.sql_witness_passed IS TRUE
      AND COALESCE(cs.rejected_closing_fill_count, 0) = 0
      AND COALESCE(cs.validated_closing_fill_count, 0) > 0
      AND cs.observed_closing_fills_all_accounted IS TRUE
      AND cs.closing_fills_all_after_parent IS TRUE
      AND cs.closing_orders_all_terminal IS TRUE
      AND cs.validated_closing_filled_atoms = r.parent_filled_atoms
      AND r.parent_filled_atoms > 0,
      false
    ) AS closing_complete_ok
  ) AS closure_gate
  CROSS JOIN LATERAL (
    SELECT
      CASE
        WHEN proof.sql_witness_passed IS NOT TRUE
          OR COALESCE(cs.rejected_closing_fill_count, 0) > 0
          THEN 'UNKNOWN'
        WHEN closure_gate.closing_complete_ok IS TRUE
          AND COALESCE(cs.native_target_atoms, 0) = r.parent_filled_atoms
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_TARGET'
        WHEN closure_gate.closing_complete_ok IS TRUE
          AND COALESCE(cs.native_stop_atoms, 0) = r.parent_filled_atoms
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_STOP'
        ELSE 'UNKNOWN'
      END AS native_outcome,
      CASE
        WHEN proof.sql_witness_passed IS NOT TRUE
          OR COALESCE(cs.rejected_closing_fill_count, 0) > 0
          THEN 'UNKNOWN_INVALID_CLOCK_OR_PARENT'
        WHEN closure_gate.closing_complete_ok IS TRUE
          AND COALESCE(cs.native_target_atoms, 0) = r.parent_filled_atoms
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_TARGET'
        WHEN closure_gate.closing_complete_ok IS TRUE
          AND COALESCE(cs.native_stop_atoms, 0) = r.parent_filled_atoms
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.application_exit_atoms, 0) = 0
          THEN 'NATIVE_STOP'
        WHEN closure_gate.closing_complete_ok IS TRUE
          AND COALESCE(cs.application_exit_atoms, 0) = r.parent_filled_atoms
          AND COALESCE(cs.native_target_atoms, 0) = 0
          AND COALESCE(cs.native_stop_atoms, 0) = 0
          THEN 'UNKNOWN_APPLICATION_EXIT'
        WHEN COALESCE(cs.validated_closing_filled_atoms, 0) > 0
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
    COALESCE(bool_and(generation_is_exact_v44), false) AS generation_is_exact_v44,
    count(*)::integer AS observed_parent_fill_entries,
    count(*) FILTER (WHERE sql_witness_passed IS TRUE)::integer AS sql_witness_v44_candidate_entries,
    count(*) FILTER (WHERE exact_v44_proof IS TRUE)::integer AS exact_v44_proof_entries,
    0::integer AS selected_structural_support_entries,
    count(*) FILTER (WHERE exact_v44_proof IS TRUE AND native_outcome = 'NATIVE_TARGET')::integer AS native_target_entries,
    count(*) FILTER (WHERE exact_v44_proof IS TRUE AND native_outcome = 'NATIVE_STOP')::integer AS native_stop_entries,
    count(*) FILTER (WHERE exact_v44_proof IS TRUE AND native_outcome = 'UNKNOWN')::integer AS native_outcome_unknown_entries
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
    count(*) FILTER (WHERE parent_fills_all_accounted IS TRUE)::integer AS accounted_parent_fill_entries,
    count(*) FILTER (WHERE opening_precedes_fills IS TRUE AND parent_precedes_closing_fills IS NOT FALSE)::integer AS opening_before_fill_entries,
    count(*) FILTER (WHERE opening_precedes_fills IS NOT TRUE OR parent_precedes_closing_fills IS FALSE)::integer AS opening_after_fill_violation_entries,
    count(*) FILTER (WHERE generation_is_exact_v44 IS TRUE)::integer AS exact_v44_generation_entries,
    count(*) FILTER (WHERE shadow_decision_found IS TRUE)::integer AS shadow_decisions_joined,
    count(*) FILTER (WHERE sql_witness_passed IS TRUE)::integer AS sql_witness_v44_candidate_entries,
    count(*) FILTER (WHERE sql_witness_passed IS TRUE AND native_outcome = 'NATIVE_TARGET')::integer AS sql_witness_native_target_entries,
    count(*) FILTER (WHERE sql_witness_passed IS TRUE AND native_outcome = 'NATIVE_STOP')::integer AS sql_witness_native_stop_entries,
    count(*) FILTER (WHERE sql_witness_passed IS TRUE AND native_outcome = 'UNKNOWN')::integer AS sql_witness_native_outcome_unknown_entries,
    0::integer AS canonical_verified_v44_entries,
    0::integer AS exact_v44_proof_entries,
    count(*)::integer AS non_v44_or_unproven_entries,
    0::integer AS v44_with_selected_structural_support,
    0::integer AS v44_with_missing_structural_support,
    0::integer AS v44_native_target_entries,
    0::integer AS v44_native_stop_entries,
    0::integer AS v44_native_outcome_unknown_entries,
    0::integer AS v44_unknown_application_exit_entries,
    0::integer AS v44_unknown_mixed_or_partial_entries,
    0::integer AS v44_unknown_no_observed_exit_entries,
    0::integer AS v44_unknown_invalid_or_unverified_entries,
    0::integer AS calibration_ready_native_target_entries,
    0::integer AS calibration_ready_native_stop_entries,
    0::integer AS calibration_ready_native_outcome_unknown_entries,
    0::integer AS v44_verified_direct_fill_fee_entries,
    0::integer AS v44_unverified_direct_fill_fee_entries,
    0::integer AS v44_with_unknown_complete_fee_coverage
  FROM evaluated_entries
)
SELECT jsonb_build_object(
  'schemaVersion', 'bayn.jev-calibration-inventory.v1',
  'verificationLevel', 'SQL_WITNESS_ONLY',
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
  'marketSessionEvidence', jsonb_build_object(
    'supportedMarketScope', 'EQUITY_NY_SESSION_ONLY',
    'equitySessionCycles', ms.equity_session_cycles,
    'continuousCryptoCycles', ms.continuous_crypto_cycles,
    'unknownCalendarCycles', ms.unknown_calendar_cycles,
    'continuousCryptoFilledEntries', ms.continuous_crypto_filled_entries,
    'cryptoSymbolInEquityCycleEntries', ms.crypto_symbol_in_equity_cycle_entries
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
    WHEN ms.unsupported_market_session THEN 'UNMEASURED_UNSUPPORTED_MARKET_SESSION'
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
    'sqlWitnessV44CandidateEntries', ss.sql_witness_v44_candidate_entries,
    'sqlWitnessNativeTargetEntries', ss.sql_witness_native_target_entries,
    'sqlWitnessNativeStopEntries', ss.sql_witness_native_stop_entries,
    'sqlWitnessNativeOutcomeUnknownEntries', ss.sql_witness_native_outcome_unknown_entries,
    'canonicalVerifiedV44Entries', ss.canonical_verified_v44_entries,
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
    'v44WithUnknownCompleteFeeCoverage', ss.v44_with_unknown_complete_fee_coverage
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
    'observedCryptoFeeActivityRows', CASE WHEN s.account_id IS NULL THEN 0 ELSE fs.observed_crypto_fee_activity_rows END,
    'observedCryptoInventoryDebitRows', CASE WHEN s.account_id IS NULL THEN 0 ELSE fs.observed_crypto_inventory_debit_rows END,
    'v44VerifiedDirectParentFeeMicros', NULL,
    'v44VerifiedDirectClosingFeeMicros', NULL,
    'perEntryFeeCoverage', 'UNKNOWN',
    'completeSessionFeeCoverage', 'UNKNOWN',
    'cryptoFeeCoverage', 'UNKNOWN',
    'feeAllocationScope', 'ACCOUNT_LEVEL_DAILY_NON_CRYPTO_CASH_FEES_NOT_FILL_ATTRIBUTED',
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
      'sqlWitnessV44CandidateEntries', c.sql_witness_v44_candidate_entries,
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
      'setup', NULL,
      'proposalId', NULL,
      'sqlWitnessPassed', e.sql_witness_passed,
      'canonicalDecisionVerified', e.canonical_decision_verified,
      'exactV44Proof', e.exact_v44_proof,
      'v44ProofFailureReasons', to_jsonb(e.v44_proof_failures),
      'selectedStructuralSupport', NULL,
      'modeledGainMicros', NULL,
      'modeledLossMicros', NULL,
      'parentOrderObserved', e.parent_order_observed,
      'parentFillCount', e.parent_fill_count,
      'parentFilledAtoms', e.parent_filled_atoms::text,
      'parentAccountedWithReceipt', e.parent_fills_all_accounted,
      'openingPrecedesFills', e.opening_precedes_fills,
      'parentPrecedesClosingFills', e.parent_precedes_closing_fills,
      'nativeOutcome', e.native_outcome,
      'nativeOutcomeDetail', e.native_outcome_detail,
      'closingFillCount', e.closing_fill_count,
      'rejectedClosingFillCount', e.rejected_closing_fill_count,
      'closingFilledAtoms', e.closing_filled_atoms::text,
      'closingAccountedWithReceipt', e.closing_accounted_with_receipt,
      'directFillFeesVerified', e.direct_fill_fees_verified,
      'directParentFeeMicros', CASE
        WHEN e.direct_parent_fee_micros IS NOT NULL
          THEN e.direct_parent_fee_micros::text
      END,
      'directClosingFeeMicros', CASE
        WHEN e.direct_closing_fee_micros IS NOT NULL
          THEN e.direct_closing_fee_micros::text
      END,
      'realizedPnlMicros', CASE
        WHEN e.realized_pnl_micros IS NOT NULL
          THEN e.realized_pnl_micros::text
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
CROSS JOIN market_support AS ms
CROSS JOIN root_bounds AS rb
CROSS JOIN fee_status AS fs
CROSS JOIN stage_summary AS ss;
-- END CALIBRATION_INVENTORY_QUERY

COMMIT;
