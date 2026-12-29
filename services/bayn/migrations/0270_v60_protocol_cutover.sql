DO $cutover$
DECLARE
  v59_paper_generation_hash text;
  constraint_count integer := 0;
  definition text;
  target_old text;
  target_new text;
  constraint_row record;
  guard regprocedure;
  v59_equity_policy constant text := '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89';
  -- VERIFIED against origin/codex/bayn3-1229-protocol (2bf4e777b25eb33def27bf369dccff41e94c0dd5).
  v60_equity_policy constant text := '4a313bc3ce9fc20a14111cf2e08cc01f1f95cd90fc1b7fac4d203cd71b6e8219';
  predecessor constant text := 'bayn.jev.protocol.v59';
  successor constant text := 'bayn.jev.protocol.v60';
BEGIN
  PERFORM pg_advisory_xact_lock(1111588959, 1);
  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  SELECT state.generation_hash INTO v59_paper_generation_hash
  FROM authority_state state JOIN authority_generations generation USING (generation_hash)
  WHERE generation.strategy_name='jev'
    AND generation.strategy_parameter_schema_version=predecessor
    AND generation.activation_schema_version='bayn.paper-authority-generation.v3'
    AND generation.broker_provider='alpaca' AND generation.broker_environment='sandbox'
    AND generation.strategy_behavior_hash='76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
    AND generation.strategy_parameter_hash='e43431d317651d08b12cca7eea5b574910208163f952bc5584f98cb70dfdae72'
    AND generation.strategy_protocol_hash='f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452'
    AND state.maximum='PAPER' AND state.effective='PAPER' AND state.kill_state='CLEAR'
    AND state.reason IS NULL;

  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum='OBSERVE' AND state.effective='OBSERVE' AND state.kill_state='CLEAR' AND state.reason IS NULL)
      OR (state.effective='OBSERVE' AND state.kill_state='ACTIVE' AND state.reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
      OR (v59_paper_generation_hash IS NOT NULL AND state.generation_hash=v59_paper_generation_hash)
    )
  )
  THEN
    RAISE EXCEPTION 'v60 protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear v59 PAPER generation'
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
    RAISE EXCEPTION 'v60 protocol cutover requires terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference'
      USING ERRCODE='55000';
  END IF;

  IF v59_paper_generation_hash IS NOT NULL THEN
    UPDATE authority_state state
    SET effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version=state.version+1,
      updated_at=greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
    WHERE state.generation_hash=v59_paper_generation_hash;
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
      RAISE EXCEPTION 'unexpected v60 protocol constraint predecessor: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    definition := replace(constraint_row.ddl, ' NOT VALID', '');
    IF constraint_row.name='jev_evaluation_requests_check' THEN
      IF strpos(definition, quote_literal(v59_equity_policy))=0 THEN
        RAISE EXCEPTION 'unexpected v59 request equity policy predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(
        definition,
        format('%L::text]', predecessor),
        format('%L::text, %L::text]', predecessor, successor)
      );
      IF strpos(definition, format('%L::text]', successor))=0 THEN
        RAISE EXCEPTION 'missing v60 request protocol admission' USING ERRCODE='55000';
      END IF;
      -- Preserve 10bp trade-anchored entry allowance on equities for both v59 and v60 while keeping 5bp for v50..v58.
      target_old := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN (((payload #> ''{request,numericalState,entryEconomics,maximumEntryQuoteDriftBps}''::text[]) = ''10''::jsonb) AND ((payload #> ''{request,numericalState,entryEconomics,maximumEntryLimitSlippageBps}''::text[]) = ''10''::jsonb))',
        predecessor
      );
      target_new := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = ANY (ARRAY[%L::text, %L::text])) THEN (((payload #> ''{request,numericalState,entryEconomics,maximumEntryQuoteDriftBps}''::text[]) = ''10''::jsonb) AND ((payload #> ''{request,numericalState,entryEconomics,maximumEntryLimitSlippageBps}''::text[]) = ''10''::jsonb))',
        predecessor, successor
      );
      IF strpos(definition, target_old)=0 THEN
        RAISE EXCEPTION 'unexpected v59 10bp entryEconomics predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(definition, target_old, target_new);
      -- Preserve all historical v59 branches (morning, rolling, veto, reconciled) and add v60 equity policy hash.
      target_old := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
        predecessor, v59_equity_policy
      );
      target_new := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
        successor, v60_equity_policy, predecessor, v59_equity_policy
      );
      IF strpos(definition, target_old)=0 THEN
        RAISE EXCEPTION 'unexpected v59 equity policy branch predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(definition, target_old, target_new);
      IF strpos(definition, quote_literal(v60_equity_policy))=0 THEN
        RAISE EXCEPTION 'missing v60 request equity policy update' USING ERRCODE='55000';
      END IF;
    ELSE
      definition := replace(
        definition,
        quote_literal(predecessor) || '::text',
        quote_literal(predecessor) || '::text, ' || quote_literal(successor) || '::text'
      );
    END IF;
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v60 constraint update: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    constraint_count := constraint_count + 1;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
      constraint_row.relation, constraint_row.name, constraint_row.name, definition);
  END LOOP;

  IF constraint_count <> 4 THEN
    RAISE EXCEPTION 'missing v60 protocol constraint predecessor' USING ERRCODE='55000';
  END IF;

  ALTER TABLE authority_generations ADD CONSTRAINT authority_generations_v60_sandbox_check CHECK (
    strategy_parameter_schema_version IS DISTINCT FROM 'bayn.jev.protocol.v60'
    OR (activation_schema_version='bayn.paper-authority-generation.v3' AND broker_environment='sandbox') IS TRUE
  );

  ALTER TABLE jev_evaluation_requests ADD CONSTRAINT jev_v60_session_schedule CHECK (
    payload #>> '{request,protocol,schemaVersion}' IS DISTINCT FROM 'bayn.jev.protocol.v60'
    OR payload #> '{request,protocol,entryMaxMinutesFromOpen}' IS NULL
  ) NOT VALID;

  -- Intentionally exclude:
  -- 1) enforce_jev_replaced_stop(): v60 preserves disabled BE20/BE30 ratcheting (ratchet.kind = 'DISABLED').
  -- 2) enforce_staged_dispatch_claim(): v60 is single-stage Jev System One, so PostgreSQL itself
  --    rejects any Stage-1 CHART/BASE_START dispatch claim on bayn.jev.protocol.v60.
  -- jev_inference_handoffs_check and jev_evaluation_receipts_check already admit bayn.entry-handoff.v6 from 0260.
  FOREACH guard IN ARRAY ARRAY[
    'enforce_current_entry_protocol()'::regprocedure,
    'enforce_staged_terminal_receipt()'::regprocedure,
    'enforce_visual_non_dispatch()'::regprocedure,
    'enforce_strategy_protection_plan()'::regprocedure,
    'system_strategy_bound_registration_valid(json)'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(guard);
    IF strpos(definition, quote_literal(predecessor) || ')')=0 OR strpos(definition, quote_literal(successor))>0 THEN
      RAISE EXCEPTION 'unexpected v60 protocol guard predecessor: %', guard USING ERRCODE='55000';
    END IF;
    definition := replace(
      definition,
      quote_literal(predecessor) || ')',
      format('%L, %L)', predecessor, successor)
    );
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v60 guard update: %', guard USING ERRCODE='55000';
    END IF;
    EXECUTE definition;
  END LOOP;

  -- Update enforce_entry_inference_handoff(): v60 requires bayn.entry-handoff.v6 (single-stage).
  definition := pg_get_functiondef('enforce_entry_inference_handoff()'::regprocedure);
  target_old := 'source #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' THEN ''bayn.entry-handoff.v6''';
  target_new := 'source #>> ''{request,protocol,schemaVersion}'' IN (''bayn.jev.protocol.v59'', ''bayn.jev.protocol.v60'') THEN ''bayn.entry-handoff.v6''';
  IF strpos(definition, target_old)=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected enforce_entry_inference_handoff predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);
  EXECUTE definition;

  -- Update enforce_staged_checkpoint_handoff(): v6 handoffs require v59 or v60 and ZERO Stage-1 visual records.
  definition := pg_get_functiondef('enforce_staged_checkpoint_handoff()'::regprocedure);
  target_old := 'AND payload #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' FOR UPDATE;';
  target_new := 'AND payload #>> ''{request,protocol,schemaVersion}'' IN (''bayn.jev.protocol.v59'', ''bayn.jev.protocol.v60'') FOR UPDATE;';
  IF strpos(definition, target_old)=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected enforce_staged_checkpoint_handoff predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);
  definition := replace(definition, 'Xenon v59 single-stage handoff requires a v59 request', 'Xenon v59/v60 single-stage handoff requires a v59 or v60 request');
  definition := replace(definition, 'Xenon v59 single-stage handoff cannot contain Stage-1 visual evidence', 'Xenon v59/v60 single-stage handoff cannot contain Stage-1 visual evidence');
  definition := replace(definition, 'Xenon v59 single-stage handoff disposition must be SOURCE_INFEASIBLE or READY', 'Xenon v59/v60 single-stage handoff disposition must be SOURCE_INFEASIBLE or READY');
  EXECUTE definition;

  -- Update inference_expense_source_needs_quotes(text): v60 requires 1 quote (JEV only) when resolved, 0 while unresolved.
  definition := pg_get_functiondef('inference_expense_source_needs_quotes(text)'::regprocedure);
  target_old := 'request.payload #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59''';
  target_new := 'request.payload #>> ''{request,protocol,schemaVersion}'' IN (''bayn.jev.protocol.v59'', ''bayn.jev.protocol.v60'')';
  IF strpos(definition, target_old)=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected inference_expense_source_needs_quotes predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);
  EXECUTE definition;

  -- Update enforce_inference_expense_stage(): admit v60 JEV-only expense quotes and reject CHART/BASE_START for v60.
  definition := pg_get_functiondef('enforce_inference_expense_stage()'::regprocedure);
  IF strpos(definition, quote_literal(predecessor) || ')')=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected enforce_inference_expense_stage predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    quote_literal(predecessor) || ')',
    format('%L, %L)', predecessor, successor)
  );
  target_old := 'IF source #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' AND NOT COALESCE(';
  target_new := 'IF source #>> ''{request,protocol,schemaVersion}'' IN (''bayn.jev.protocol.v59'', ''bayn.jev.protocol.v60'') AND NOT COALESCE(';
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected v59 single-stage expense check predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);
  definition := replace(
    definition,
    'Xenon v59 single-stage expense must record only the JEV System One call',
    'Xenon v59/v60 single-stage expense must record only the JEV System One call'
  );
  EXECUTE definition;

  -- Admit V8 Sandbox risk policy (bayn.execution-risk-policy.v8) with exact ceilings while leaving
  -- v4/v5/v6/v7 ceilings strictly unchanged.
  SELECT pg_get_functiondef('admit_system_qualification_registration()'::regprocedure) INTO STRICT definition;
  IF strpos(definition, 'bayn.execution-risk-policy.v8')>0 THEN
    RAISE EXCEPTION 'unexpected v8 risk policy already present in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;

  target_old := $old$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 139358000000$old$;
  target_new := $new$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 139358000000
          WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v8' THEN 139358000000$new$;
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected v7 order/symbol ceiling predecessor in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);

  target_old := $old$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 154873000000 ELSE 100000000000 END$old$;
  target_new := $new$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 154873000000
          WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v8' THEN 278717000000 ELSE 100000000000 END$new$;
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected v7 maxNetExposureMicros predecessor in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);

  target_old := $old$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 4000000000 ELSE 5000000000 END$old$;
  target_new := $new$WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v7' THEN 4000000000
          WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v8' THEN 12000000000 ELSE 5000000000 END$new$;
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected v7 maxDailyLossMicros predecessor in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);

  target_old := $old$(policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric BETWEEN 0 AND 10000000000$old$;
  target_new := $new$(policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric BETWEEN 0 AND CASE
          WHEN policy #>> '{riskPolicy,schemaVersion}'='bayn.execution-risk-policy.v8' THEN 16867370000 ELSE 10000000000 END$new$;
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected maxDrawdownMicros predecessor in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);

  target_old := $old$OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v7'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 232264000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 10000000000)))$old$;
  target_new := $new$OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v7'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 232264000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 10000000000)
        OR (policy #>> '{riskPolicy,schemaVersion}' = 'bayn.execution-risk-policy.v8'
          AND (policy #>> '{riskPolicy,maxGrossExposureMicros}')::numeric BETWEEN 0 AND 278717000000
          AND policy #> '{riskPolicy,maxDailyTradedNotionalMicros}' = 'null'::jsonb
          AND (policy #>> '{riskPolicy,maxDrawdownMicros}')::numeric = 16867370000)))$new$;
  IF strpos(definition, target_old)=0 THEN
    RAISE EXCEPTION 'unexpected v7 schema branch predecessor in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  definition := replace(definition, target_old, target_new);

  IF strpos(definition, 'bayn.execution-risk-policy.v8')=0 THEN
    RAISE EXCEPTION 'missing v8 risk policy update in admit_system_qualification_registration()' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;
END $cutover$;
