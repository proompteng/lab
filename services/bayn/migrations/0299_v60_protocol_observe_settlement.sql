DO $settlement$
DECLARE
  locked_account_id text;
  incumbent_account_id text;
  state_matches_incumbent boolean := false;
  state_is_clear_observe boolean := false;
  state_is_blocked_incumbent boolean := false;
  state_is_clear_incumbent boolean := false;
  latest_mutation_at timestamptz;
  latest_recon_status text;
  latest_recon_expected_hash text;
  latest_recon_observed_hash text;
  latest_recon_discrepancies jsonb;
  latest_reconciled_at timestamptz;
  pinned_incumbent_generation_hash constant text := 'ef3d045821960d7db599b6e30aba8751ec56cdb13b00960f7245976a802a57a0';
  pinned_incumbent_authority_version constant bigint := 2116;
  unsettled constant text := 'v60 protocol OBSERVE settlement requires terminal cycles, flat inventory, zero cost basis, settled orders and protection, no unknown mutations, complete accounting, verified flat positions, fresh exact reconciliation and no unexpired inference';
  bad_authority constant text := 'v60 protocol OBSERVE settlement requires clear OBSERVE authority, cutover-blocked incumbent OBSERVE authority, or an exact clear v60 order-flow sandbox PAPER generation';
BEGIN
  -- Bound lock waits so a contended cutover rolls back promptly and retries cleanly.
  SET LOCAL lock_timeout = '2s';

  -- Match the exact WriterFence -> account -> authority_generations lock hierarchy
  -- (services/bayn/src/execution/writer-fence.ts and authority-shared.ts).
  PERFORM pg_advisory_xact_lock(1111578958, 1);

  SELECT generation.account_id INTO locked_account_id
  FROM authority_state state
  JOIN authority_generations generation USING (generation_hash)
  WHERE state.singleton;

  IF locked_account_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ALPACA:' || locked_account_id, 0));
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('bayn.paper-authority-generation.v1', 0));

  -- Lock all checked relations in SHARE ROW EXCLUSIVE mode to block concurrent writers
  -- without blocking read-only observers (no DDL is performed by this migration).
  LOCK TABLE
    authority_generations,
    authority_state,
    intents,
    mutation_events,
    autonomous_cycles,
    broker_events,
    fills,
    orders,
    position_snapshots,
    accounting_transactions,
    accounting_receipts,
    broker_fee_accounting,
    broker_fee_accruals,
    broker_fee_accrual_matches,
    broker_fee_posting_acknowledgements,
    reconciliations,
    native_protection_cancel_commands,
    native_protection_cancel_receipts,
    jev_evaluation_requests,
    jev_evaluation_receipts,
    jev_inference_handoffs,
    jev_evaluation_resolutions,
    jev_chart_dispatch_claims,
    jev_chart_terminal_receipts,
    jev_staged_dispatch_claims,
    jev_staged_terminal_receipts,
    jev_staged_skip_receipts,
    jev_batch_plans,
    jev_batch_results,
    jev_inference_work,
    jev_exit_advice_claims,
    jev_exit_advice_evaluations,
    jev_be30_commands,
    inference_expense_quotes
  IN SHARE ROW EXCLUSIVE MODE;

  IF NOT EXISTS (SELECT 1 FROM authority_state WHERE singleton) THEN
    RETURN;
  END IF;

  SELECT
    (state.maximum = 'OBSERVE'
      AND state.effective = 'OBSERVE'
      AND state.kill_state = 'CLEAR'
      AND state.reason IS NULL),
    (generation.generation_hash = pinned_incumbent_generation_hash
      AND generation.authority_version = pinned_incumbent_authority_version
      AND generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
      AND generation.broker_provider = 'alpaca'
      AND generation.broker_environment = 'sandbox'
      AND generation.strategy_name = 'jev'
      AND generation.strategy_parameter_schema_version = 'bayn.jev.protocol.v60'
      AND generation.strategy_behavior_hash = '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
      AND generation.strategy_parameter_hash = '50138e53385cebdbadb8c0f20bac8f2611ef1255a6275f42500f15eacd204825'
      AND generation.strategy_protocol_hash = 'd1a99ff4ca0bc68559b28197e59d17a96127c3ac6a9b17ada781cd490c41f95a'
      AND generation.maximum = 'PAPER'
      AND generation.account_id IS NOT NULL
      AND generation.risk_policy_hash IS NOT NULL),
    generation.account_id,
    (state.maximum = 'PAPER'
      AND state.effective = 'OBSERVE'
      AND state.kill_state = 'ACTIVE'
      AND state.reason = 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER'
      AND state.version > pinned_incumbent_authority_version),
    (state.maximum = 'PAPER'
      AND state.effective = 'PAPER'
      AND state.kill_state = 'CLEAR'
      AND state.reason IS NULL
      AND state.version = pinned_incumbent_authority_version)
  INTO
    state_is_clear_observe,
    state_matches_incumbent,
    incumbent_account_id,
    state_is_blocked_incumbent,
    state_is_clear_incumbent
  FROM authority_state state
  LEFT JOIN authority_generations generation USING (generation_hash)
  WHERE state.singleton;

  IF state_is_clear_observe IS TRUE THEN
    RETURN;
  END IF;

  IF state_matches_incumbent IS TRUE AND state_is_blocked_incumbent IS TRUE THEN
    RETURN;
  END IF;

  IF NOT (state_matches_incumbent IS TRUE AND state_is_clear_incumbent IS TRUE) THEN
    RAISE EXCEPTION '%', bad_authority USING ERRCODE = '55000';
  END IF;

  IF locked_account_id IS DISTINCT FROM incumbent_account_id THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ALPACA:' || incumbent_account_id, 0));
  END IF;

  SELECT max(m.occurred_at) INTO latest_mutation_at
  FROM mutation_events m
  JOIN intents i USING (intent_id)
  WHERE i.account_id = incumbent_account_id;

  SELECT r.status, r.expected_hash, r.observed_hash, r.discrepancies, r.reconciled_at
  INTO
    latest_recon_status,
    latest_recon_expected_hash,
    latest_recon_observed_hash,
    latest_recon_discrepancies,
    latest_reconciled_at
  FROM reconciliations r
  WHERE r.account_id = incumbent_account_id
  ORDER BY r.reconciled_at DESC, r.reconciliation_id COLLATE "C" DESC
  LIMIT 1;

  IF EXISTS (SELECT 1 FROM intents WHERE state <> 'TERMINAL')
    OR EXISTS (SELECT 1 FROM autonomous_cycles WHERE state IN ('PENDING', 'ACTIVE'))
    OR EXISTS (
      SELECT 1 FROM (
        SELECT account_id, symbol, quantity_delta_atoms AS quantity, cost_basis_delta_micros AS cost
        FROM accounting_transactions
        UNION ALL
        SELECT account_id, symbol, -quantity_atoms, -cost_basis_micros
        FROM broker_inventory_debits
        WHERE posted
      ) inventory
      GROUP BY account_id, symbol
      HAVING sum(quantity) <> 0 OR sum(cost) <> 0
    )
    OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT position_count, observed_at, ingestion_order_trusted
        FROM position_snapshots
        WHERE account_id = incumbent_account_id
        ORDER BY ingestion_sequence DESC
        LIMIT 1
      ) latest_pos
      WHERE latest_pos.ingestion_order_trusted
        AND latest_pos.position_count = 0
        AND latest_pos.observed_at <= latest_reconciled_at
        AND latest_pos.observed_at >= COALESCE(latest_mutation_at, '-infinity'::timestamptz)
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (account_id) position_count
        FROM position_snapshots
        ORDER BY account_id, observed_at DESC, snapshot_id COLLATE "C" DESC
      ) latest_all
      WHERE position_count <> 0
    )
    OR EXISTS (
      SELECT 1
      FROM accounting_transactions t
      LEFT JOIN accounting_receipts r USING (broker_event_id)
      WHERE r.receipt_id IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM fills f
      LEFT JOIN accounting_transactions t ON t.broker_event_id = f.event_id
      WHERE t.transaction_id IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM broker_fee_accounting f
      WHERE f.account_id = incumbent_account_id
        AND (f.posted_at IS NULL OR f.first_observed_at > latest_reconciled_at)
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (o.account_id, o.broker_order_id) o.status, o.intent_id
        FROM orders o
        JOIN broker_events e USING (event_id)
        ORDER BY o.account_id, o.broker_order_id, e.source_sequence DESC
      ) latest_ord
      WHERE latest_ord.status NOT IN ('FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'REPLACED')
        OR latest_ord.intent_id IS NULL
    )
    OR EXISTS (
      SELECT 1
      FROM native_protection_cancel_commands cmd
      JOIN intents i USING (intent_id, account_id)
      LEFT JOIN native_protection_cancel_receipts rcpt USING (intent_id, broker_order_id, requested_at)
      WHERE i.authority_generation_hash = pinned_incumbent_generation_hash
        AND rcpt.intent_id IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (m.mutation_id) m.operation, m.event_type
        FROM mutation_events m
        ORDER BY m.mutation_id, m.sequence DESC
      ) latest_mut
      WHERE (latest_mut.operation = 'SUBMIT'
          AND latest_mut.event_type NOT IN ('SUBMIT_ACCEPTED', 'SUBMIT_REJECTED', 'SUBMIT_DENIED', 'RECOVERY_FOUND'))
        OR (latest_mut.operation = 'CANCEL'
          AND latest_mut.event_type <> 'RECOVERY_FOUND')
    )
    OR EXISTS (
      WITH unresolved AS MATERIALIZED (
        SELECT request.payload
        FROM jev_evaluation_requests request
        LEFT JOIN jev_evaluation_resolutions resolution USING (request_id)
        WHERE resolution.request_id IS NULL
      )
      SELECT 1 FROM unresolved WHERE (payload->>'expiresAt')::timestamptz > clock_timestamp()
    )
    OR EXISTS (
      SELECT 1
      FROM jev_inference_work work
      JOIN jev_batch_plans plan USING (batch_id)
      LEFT JOIN jev_batch_results result USING (batch_id)
      WHERE result.batch_id IS NULL
        AND (plan.payload->>'expiresAt')::timestamptz > clock_timestamp()
    )
    OR latest_recon_status IS DISTINCT FROM 'EXACT'
    OR latest_recon_expected_hash IS DISTINCT FROM latest_recon_observed_hash
    OR COALESCE(jsonb_array_length(latest_recon_discrepancies), -1) <> 0
    OR latest_reconciled_at IS NULL
    OR latest_reconciled_at > clock_timestamp()
    OR latest_reconciled_at < COALESCE(latest_mutation_at, '-infinity'::timestamptz)
  THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE = '55000';
  END IF;

  -- Roll back before waiting for the incumbent controller to refresh an otherwise settled account.
  IF latest_reconciled_at < clock_timestamp() - interval '60 seconds' THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_CUTOVER_RECONCILIATION';
  END IF;

  UPDATE authority_state state
  SET effective = 'OBSERVE',
      kill_state = 'ACTIVE',
      reason = 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version = state.version + 1,
      updated_at = greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
  WHERE state.singleton
    AND state.generation_hash = pinned_incumbent_generation_hash
    AND state.version = pinned_incumbent_authority_version;

  IF NOT FOUND THEN
    RAISE EXCEPTION '%', bad_authority USING ERRCODE = '55000';
  END IF;
END
$settlement$;
