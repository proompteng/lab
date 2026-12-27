DO $cutover$
DECLARE
  v49_paper_generation_hash text;
  constraint_count integer := 0;
  definition text;
  constraint_row record;
  guard regprocedure;
  old_questions constant text := 'f799695ed266bcd122cc8ef7a476bbc9a78c38ca62c8453781dbbbd68a1d8682';
  new_questions constant text := '836eb1573d05f48e004cf3efaa78d61e10d295e54b6e559170b9200811946fe4';
  old_model constant text := 'jev-1.14.0';
  new_model constant text := 'jev-1.16.0';
  equity_policy constant text := 'e383ebd01d19bd02b56ffd4283e4e0c4b3e3412fc3443cea7089fce8dd60df7e';
  predecessor constant text := 'bayn.jev.protocol.v49';
  successor constant text := 'bayn.jev.protocol.v50';
BEGIN
  PERFORM pg_advisory_xact_lock(1111578958, 1);
  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  SELECT state.generation_hash INTO v49_paper_generation_hash
  FROM authority_state state JOIN authority_generations generation USING (generation_hash)
  WHERE generation.strategy_name='jev'
    AND generation.strategy_parameter_schema_version='bayn.jev.protocol.v49'
    AND generation.strategy_behavior_hash='76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
    AND generation.strategy_parameter_hash='f798921adaf56442526402debbe3a72022e5f097d9c2af182b122f4b48f3ec94'
    AND generation.strategy_protocol_hash='25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd'
    AND state.maximum='PAPER' AND state.effective='PAPER' AND state.kill_state='CLEAR'
    AND state.reason IS NULL;

  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum='OBSERVE' AND state.effective='OBSERVE' AND state.kill_state='CLEAR' AND state.reason IS NULL)
      OR (state.effective='OBSERVE' AND state.kill_state='ACTIVE' AND state.reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
      OR (v49_paper_generation_hash IS NOT NULL AND state.generation_hash=v49_paper_generation_hash)
    )
  )
  THEN
    RAISE EXCEPTION 'v50 protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear v49 PAPER generation'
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
        OR latest.reconciled_at>clock_timestamp() OR latest.reconciled_at<clock_timestamp()-interval '60 seconds'
        OR latest.reconciled_at<(SELECT max(occurred_at) FROM mutation_events m JOIN intents i USING(intent_id) WHERE i.account_id=g.account_id))
    OR EXISTS (
      WITH unresolved AS MATERIALIZED (
        SELECT request.payload FROM jev_evaluation_requests request
        LEFT JOIN jev_evaluation_resolutions resolution USING(request_id)
        WHERE resolution.request_id IS NULL
      )
      SELECT 1 FROM unresolved WHERE (payload->>'expiresAt')::timestamptz>clock_timestamp())
  THEN
    RAISE EXCEPTION 'v50 protocol cutover requires terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference'
      USING ERRCODE='55000';
  END IF;

  IF v49_paper_generation_hash IS NOT NULL THEN
    UPDATE authority_state state
    SET effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version=state.version+1,
      updated_at=greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
    WHERE state.generation_hash=v49_paper_generation_hash;
  END IF;

  FOR constraint_row IN SELECT conrelid::regclass AS relation, conname AS name, pg_get_constraintdef(oid) AS ddl
    FROM pg_constraint
    WHERE (conrelid='authority_generations'::regclass AND conname IN (
      'authority_generations_strategy_parameter_schema_version_check', 'authority_generations_strategy_contract_check'
    )) OR (conrelid='jev_evaluation_requests'::regclass AND conname IN (
      'jev_evaluation_requests_check', 'jev_box_model_check'
    ))
  LOOP
    IF strpos(constraint_row.ddl, quote_literal(predecessor) || '::text')=0
        OR strpos(constraint_row.ddl, quote_literal(successor))>0 THEN
      RAISE EXCEPTION 'unexpected v50 protocol constraint predecessor: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    definition := replace(constraint_row.ddl, ' NOT VALID', '');
    IF constraint_row.name='jev_evaluation_requests_check' THEN
      IF strpos(definition, quote_literal(old_questions))=0 OR strpos(definition, quote_literal(equity_policy))=0 THEN
        RAISE EXCEPTION 'unexpected v49 request policy predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(replace(definition, predecessor, successor), old_questions, new_questions);
    ELSE
      definition := replace(definition, quote_literal(predecessor) || '::text',
        quote_literal(predecessor) || '::text, ' || quote_literal(successor) || '::text');
      IF constraint_row.name='jev_box_model_check' THEN
        IF strpos(definition, quote_literal(old_model) || '::text')=0 THEN
          RAISE EXCEPTION 'missing v49 request model' USING ERRCODE='55000';
        END IF;
        definition := replace(definition, quote_literal(old_model) || '::text',
          format($model$CASE WHEN payload #>> '{request,protocol,schemaVersion}'=%L THEN %L ELSE %L END$model$,
            successor, new_model, old_model));
      END IF;
    END IF;
    constraint_count := constraint_count + 1;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
      constraint_row.relation, constraint_row.name, constraint_row.name, definition);
  END LOOP;

  IF constraint_count <> 4 THEN
    RAISE EXCEPTION 'missing v50 protocol constraint predecessor' USING ERRCODE='55000';
  END IF;

  -- Admit only new v50 requests and dispatches. Retain v49 completion and accounting evidence
  -- with the original model and question hash, including nested expense-stage policy comparisons.
  FOREACH guard IN ARRAY ARRAY[
    'enforce_current_entry_protocol()'::regprocedure,
    'enforce_inference_expense_stage()'::regprocedure,
    'enforce_staged_terminal_receipt()'::regprocedure,
    'enforce_entry_inference_handoff()'::regprocedure,
    'inference_expense_source_needs_quotes(text)'::regprocedure,
    'enforce_staged_dispatch_claim()'::regprocedure,
    'enforce_visual_non_dispatch()'::regprocedure,
    'enforce_strategy_protection_plan()'::regprocedure,
    'system_strategy_bound_registration_valid(json)'::regprocedure,
    'enforce_jev_replaced_stop()'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(guard);
    IF strpos(definition, quote_literal(predecessor))=0 OR strpos(definition, quote_literal(successor))>0 THEN
      RAISE EXCEPTION 'unexpected v50 protocol guard predecessor: %', guard USING ERRCODE='55000';
    END IF;
    IF guard='enforce_staged_dispatch_claim()'::regprocedure THEN
      IF strpos(definition, quote_literal(old_questions))=0 OR strpos(definition, quote_literal(old_model))=0 THEN
        RAISE EXCEPTION 'missing v49 dispatch model or policy' USING ERRCODE='55000';
      END IF;
      definition := replace(replace(replace(definition, quote_literal(predecessor), quote_literal(successor)),
        quote_literal(old_questions), quote_literal(new_questions)), quote_literal(old_model), quote_literal(new_model));
    ELSE
      definition := replace(definition, quote_literal(predecessor) || ')',
        format('%L, %L)', predecessor, successor));
      IF guard IN ('enforce_inference_expense_stage()'::regprocedure,
                   'enforce_staged_terminal_receipt()'::regprocedure,
                   'enforce_visual_non_dispatch()'::regprocedure) THEN
        IF strpos(definition, quote_literal(old_model))=0 THEN
          RAISE EXCEPTION 'missing v49 evidence model: %', guard USING ERRCODE='55000';
        END IF;
        definition := replace(definition, quote_literal(old_model),
          format($model$CASE WHEN source #>> '{request,protocol,schemaVersion}'=%L THEN %L ELSE %L END$model$,
            successor, new_model, old_model));
      END IF;
      IF guard='enforce_inference_expense_stage()'::regprocedure THEN
        definition := replace(definition, 'Box expense must identify its actual v14 call',
          'Box expense must identify its actual model call');
        IF strpos(definition, quote_literal(old_questions))=0 THEN
          RAISE EXCEPTION 'missing v49 expense policy' USING ERRCODE='55000';
        END IF;
        definition := replace(definition, format('%L THEN %L', predecessor, old_questions),
          format($policy$%L THEN %L WHEN source #>> '{request,protocol,schemaVersion}'=%L THEN %L$policy$,
            predecessor, old_questions, successor, new_questions));
        IF strpos(definition, quote_literal(new_questions))=0 THEN
          RAISE EXCEPTION 'missing v50 expense binding' USING ERRCODE='55000';
        END IF;
      END IF;
    END IF;
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v50 guard update: %', guard USING ERRCODE='55000';
    END IF;
    EXECUTE definition;
  END LOOP;
END $cutover$;
