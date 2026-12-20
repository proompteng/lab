DO $cutover$
DECLARE
  v52_paper_generation_hash text;
  constraint_count integer := 0;
  definition text;
  constraint_row record;
  guard regprocedure;
  v52_equity_policy constant text := '25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f';
  v53_equity_policy constant text := '38f8317325133da8aee547607726fd3c71875426e599ce06202f71d811a6072c';
  predecessor constant text := 'bayn.jev.protocol.v52';
  successor constant text := 'bayn.jev.protocol.v53';
BEGIN
  PERFORM pg_advisory_xact_lock(1111578958, 1);
  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  SELECT state.generation_hash INTO v52_paper_generation_hash
  FROM authority_state state JOIN authority_generations generation USING (generation_hash)
  WHERE generation.strategy_name='jev'
    AND generation.strategy_parameter_schema_version='bayn.jev.protocol.v52'
    AND generation.strategy_behavior_hash='76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
    AND generation.strategy_parameter_hash='b85d4ed5a22e21c76a984ee5de151c73b2debabd56c67c42de7200e8026cbfee'
    AND generation.strategy_protocol_hash='e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40'
    AND state.maximum='PAPER' AND state.effective='PAPER' AND state.kill_state='CLEAR'
    AND state.reason IS NULL;

  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum='OBSERVE' AND state.effective='OBSERVE' AND state.kill_state='CLEAR' AND state.reason IS NULL)
      OR (state.effective='OBSERVE' AND state.kill_state='ACTIVE' AND state.reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
      OR (v52_paper_generation_hash IS NOT NULL AND state.generation_hash=v52_paper_generation_hash)
    )
  )
  THEN
    RAISE EXCEPTION 'v53 protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear v52 PAPER generation'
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
    RAISE EXCEPTION 'v53 protocol cutover requires terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference'
      USING ERRCODE='55000';
  END IF;

  IF v52_paper_generation_hash IS NOT NULL THEN
    UPDATE authority_state state
    SET effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version=state.version+1,
      updated_at=greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
    WHERE state.generation_hash=v52_paper_generation_hash;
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
      RAISE EXCEPTION 'unexpected v53 protocol constraint predecessor: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    definition := replace(constraint_row.ddl, ' NOT VALID', '');
    IF constraint_row.name='jev_evaluation_requests_check' THEN
      IF strpos(definition, quote_literal(v52_equity_policy))=0 THEN
        RAISE EXCEPTION 'unexpected v52 request equity policy predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(
        definition,
        '''bayn.jev.protocol.v52''::text]',
        '''bayn.jev.protocol.v52''::text, ''bayn.jev.protocol.v53''::text]'
      );
      definition := replace(
        definition,
        format('WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text', predecessor, v52_equity_policy),
        format(
          'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
          successor, v53_equity_policy, predecessor, v52_equity_policy
        )
      );
    ELSE
      definition := replace(
        definition,
        quote_literal(predecessor) || '::text',
        quote_literal(predecessor) || '::text, ' || quote_literal(successor) || '::text'
      );
    END IF;
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v53 constraint update: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    constraint_count := constraint_count + 1;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
      constraint_row.relation, constraint_row.name, constraint_row.name, definition);
  END LOOP;

  IF constraint_count <> 4 THEN
    RAISE EXCEPTION 'missing v53 protocol constraint predecessor' USING ERRCODE='55000';
  END IF;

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
      RAISE EXCEPTION 'unexpected v53 protocol guard predecessor: %', guard USING ERRCODE='55000';
    END IF;
    definition := replace(
      definition,
      quote_literal(predecessor) || ')',
      format('%L, %L)', predecessor, successor)
    );
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v53 guard update: %', guard USING ERRCODE='55000';
    END IF;
    EXECUTE definition;
  END LOOP;

  -- Admit bayn.execution-risk-policy.v7 ($125k order/symbol, $360k gross, $330k net, $10k daily loss, $15k drawdown)
  SELECT pg_get_functiondef('admit_system_qualification_registration()'::regprocedure) INTO STRICT definition;
  IF strpos(definition, 'bayn.execution-risk-policy.v6')=0 OR strpos(definition, 'bayn.execution-risk-policy.v7')>0 THEN
    RAISE EXCEPTION 'unexpected prior qualification risk policy for v7 admission' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    $old$WHEN policy #>> '{strategyBinding,engine}'='INTRADAY_ALPHA_V3' THEN 117000000000 ELSE 40000000000 END$old$,
    $new$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 125000000000 WHEN policy #>> '{strategyBinding,engine}'='INTRADAY_ALPHA_V3' THEN 117000000000 ELSE 40000000000 END$new$
  );
  definition := replace(
    definition,
    $old$AND (policy #>> '{riskPolicy,maxNetExposureMicros}')::numeric BETWEEN 0 AND 100000000000
      AND (policy #>> '{riskPolicy,maxDailyLossMicros}')::numeric BETWEEN 0 AND 5000000000
      AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric BETWEEN 0 AND 10000000000$old$,
    $new$AND (policy #>> '{riskPolicy,maxNetExposureMicros}')::numeric BETWEEN 0 AND CASE
        WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 330000000000 ELSE 100000000000 END
      AND (policy #>> '{riskPolicy,maxDailyLossMicros}')::numeric BETWEEN 0 AND CASE
        WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 10000000000 ELSE 5000000000 END
      AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric BETWEEN 0 AND CASE
        WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 15000000000 ELSE 10000000000 END$new$
  );
  definition := replace(
    definition,
    $old$OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v6'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 180000000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 10000000000)))$old$,
    $new$OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v6'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 180000000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 10000000000)
        OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v7'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 360000000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 15000000000)))$new$
  );
  IF strpos(definition, 'bayn.execution-risk-policy.v7')=0 THEN
    RAISE EXCEPTION 'missing v7 risk policy admission update' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;
END $cutover$;
