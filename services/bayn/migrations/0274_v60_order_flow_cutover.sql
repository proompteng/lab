DO $cutover$
DECLARE
  predecessor_generation_hash text;
  unsettled constant text := 'v60 protocol cutover requires terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference';
  definition text;
  predecessor constant text := '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab';
  successor constant text := 'e4379b47c0db32e01b6bb376a1c24b38d8bcd382d941833fe895e9fb2b3852c1';
BEGIN
  PERFORM pg_advisory_xact_lock(1111588959, 1);
  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  SELECT state.generation_hash INTO predecessor_generation_hash
  FROM authority_state state JOIN authority_generations generation USING (generation_hash)
  WHERE generation.strategy_name='jev'
    AND generation.strategy_parameter_schema_version='bayn.jev.protocol.v60'
    AND generation.activation_schema_version='bayn.paper-authority-generation.v3'
    AND generation.broker_provider='alpaca' AND generation.broker_environment='sandbox'
    AND generation.strategy_behavior_hash='76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
    AND generation.strategy_parameter_hash='dbb7269897ba243c71cb9e48aac47387448fcd952e89b1b8478a5d70affb43d4'
    AND generation.strategy_protocol_hash='bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9'
    AND state.maximum='PAPER' AND state.effective='PAPER' AND state.kill_state='CLEAR'
    AND state.reason IS NULL;

  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum='OBSERVE' AND state.effective='OBSERVE' AND state.kill_state='CLEAR' AND state.reason IS NULL)
      OR (state.effective='OBSERVE' AND state.kill_state='ACTIVE' AND state.reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
      OR (predecessor_generation_hash IS NOT NULL AND state.generation_hash=predecessor_generation_hash)
    )
  )
  THEN
    RAISE EXCEPTION 'v60 protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear v60 PAPER generation'
      USING ERRCODE='55000';
  END IF;

  IF EXISTS (SELECT 1 FROM intents WHERE state <> 'TERMINAL')
    OR EXISTS (SELECT 1 FROM autonomous_cycles WHERE state IN ('PENDING','ACTIVE'))
    OR EXISTS (
      SELECT 1 FROM (
        SELECT account_id,symbol,quantity_delta_atoms AS quantity,cost_basis_delta_micros AS cost FROM accounting_transactions
        UNION ALL SELECT account_id,symbol,-quantity_atoms,-cost_basis_micros FROM broker_inventory_debits WHERE posted
      ) inventory GROUP BY account_id,symbol HAVING sum(quantity)<>0 OR sum(cost)<>0)
    OR EXISTS (
      SELECT 1 FROM (SELECT DISTINCT ON (account_id) position_count FROM position_snapshots
        ORDER BY account_id,observed_at DESC,snapshot_id DESC) latest WHERE position_count<>0)
    OR EXISTS (SELECT 1 FROM accounting_transactions t LEFT JOIN accounting_receipts r USING (broker_event_id) WHERE r.receipt_id IS NULL)
    OR EXISTS (SELECT 1 FROM fills f LEFT JOIN accounting_transactions t ON t.broker_event_id=f.event_id WHERE t.transaction_id IS NULL)
    OR ((EXISTS (SELECT 1 FROM authority_state) OR EXISTS (SELECT 1 FROM intents) OR EXISTS (SELECT 1 FROM autonomous_cycles))
      AND EXISTS (
        SELECT 1 FROM (SELECT DISTINCT ON (o.account_id,o.broker_order_id) o.status FROM orders o JOIN broker_events e USING(event_id)
          ORDER BY o.account_id,o.broker_order_id,e.source_sequence DESC) latest WHERE status IN ('NEW','PENDING','PARTIALLY_FILLED','HELD')))
    OR EXISTS (
      SELECT 1 FROM authority_state a JOIN authority_generations g USING(generation_hash)
      LEFT JOIN LATERAL (SELECT status,reconciled_at FROM reconciliations r WHERE r.account_id=g.account_id
        ORDER BY reconciled_at DESC,reconciliation_id DESC LIMIT 1) latest ON true
      WHERE latest.status IS DISTINCT FROM 'EXACT' OR latest.reconciled_at IS NULL
        OR latest.reconciled_at>clock_timestamp()
        OR latest.reconciled_at<(SELECT max(occurred_at) FROM mutation_events m JOIN intents i USING(intent_id) WHERE i.account_id=g.account_id))
    OR EXISTS (
      WITH unresolved AS MATERIALIZED (
        SELECT request.payload FROM jev_evaluation_requests request
        LEFT JOIN jev_evaluation_resolutions resolution USING(request_id)
        WHERE resolution.request_id IS NULL
      )
      SELECT 1 FROM unresolved WHERE (payload->>'expiresAt')::timestamptz>clock_timestamp())
  THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE='55000';
  END IF;

  -- Roll back before waiting for the current controller to refresh an otherwise settled account.
  IF EXISTS (
    SELECT 1 FROM authority_state a JOIN authority_generations g USING(generation_hash)
    WHERE (SELECT r.reconciled_at FROM reconciliations r WHERE r.account_id=g.account_id
      ORDER BY r.reconciled_at DESC,r.reconciliation_id DESC LIMIT 1) < clock_timestamp()-interval '60 seconds'
  ) THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE='55000', DETAIL='BAYN_STALE_CUTOVER_RECONCILIATION';
  END IF;

  IF predecessor_generation_hash IS NOT NULL THEN
    UPDATE authority_state state
    SET effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version=state.version+1,
      updated_at=greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
    WHERE state.generation_hash=predecessor_generation_hash;
  END IF;

  -- Keep the original signed V60 requests valid. The V60 schedule, sandbox and risk checks stay in force.
  SELECT replace(pg_get_constraintdef(oid), ' NOT VALID', '') INTO STRICT definition
    FROM pg_constraint WHERE conrelid='jev_evaluation_requests'::regclass
      AND conname='jev_evaluation_requests_check';
  IF strpos(definition, quote_literal(predecessor))=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected predecessor v60 request constraint' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    format('WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = ''bayn.jev.protocol.v60''::text) THEN %L::text', predecessor),
    format('WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = ''bayn.jev.protocol.v60''::text AND
      (payload #>> ''{request,protocol,equityPolicyHash}''::text[]) = %L::text) THEN %L::text
      WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = ''bayn.jev.protocol.v60''::text) THEN %L::text', predecessor, predecessor, successor)
  );
  IF strpos(definition, quote_literal(successor))=0 THEN
    RAISE EXCEPTION 'missing v60 order flow policy admission' USING ERRCODE='55000';
  END IF;
  EXECUTE format('ALTER TABLE jev_evaluation_requests DROP CONSTRAINT jev_evaluation_requests_check,
    ADD CONSTRAINT jev_evaluation_requests_check %s NOT VALID', definition);
END
$cutover$;
