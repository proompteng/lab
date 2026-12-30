DO $cutover$
DECLARE
  v58_paper_generation_hash text;
  constraint_count integer := 0;
  definition text;
  constraint_row record;
  guard regprocedure;
  v58_equity_policy constant text := '206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c';
  v59_equity_policy constant text := '642be0d56a5c8a2080d7dc3482a95297c0c725b92270c21075a59bfcf67a9790';
  predecessor constant text := 'bayn.jev.protocol.v58';
  successor constant text := 'bayn.jev.protocol.v59';
BEGIN
  PERFORM pg_advisory_xact_lock(1111588959, 1);
  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  SELECT state.generation_hash INTO v58_paper_generation_hash
  FROM authority_state state JOIN authority_generations generation USING (generation_hash)
  WHERE generation.strategy_name='jev'
    AND generation.strategy_parameter_schema_version=predecessor
    AND generation.activation_schema_version='bayn.paper-authority-generation.v3'
    AND generation.broker_provider='alpaca' AND generation.broker_environment='sandbox'
    AND generation.strategy_behavior_hash='76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
    AND generation.strategy_parameter_hash='74284354a2ffdd8275b35be229d029174e0c9734a1b24d07b787b3dc225e389c'
    AND generation.strategy_protocol_hash='f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40'
    AND state.maximum='PAPER' AND state.effective='PAPER' AND state.kill_state='CLEAR'
    AND state.reason IS NULL;

  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum='OBSERVE' AND state.effective='OBSERVE' AND state.kill_state='CLEAR' AND state.reason IS NULL)
      OR (state.effective='OBSERVE' AND state.kill_state='ACTIVE' AND state.reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
      OR (v58_paper_generation_hash IS NOT NULL AND state.generation_hash=v58_paper_generation_hash)
    )
  )
  THEN
    RAISE EXCEPTION 'v59 protocol cutover requires clear OBSERVE authority, cutover-blocked OBSERVE authority, or an exact clear v58 PAPER generation'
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
    RAISE EXCEPTION 'v59 protocol cutover requires terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference'
      USING ERRCODE='55000';
  END IF;

  IF v58_paper_generation_hash IS NOT NULL THEN
    UPDATE authority_state state
    SET effective='OBSERVE', kill_state='ACTIVE', reason='BLOCKED_STRATEGY_PROTOCOL_CUTOVER',
      version=state.version+1,
      updated_at=greatest(clock_timestamp(), state.updated_at + interval '1 millisecond')
    WHERE state.generation_hash=v58_paper_generation_hash;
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
      RAISE EXCEPTION 'unexpected v59 protocol constraint predecessor: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    definition := replace(constraint_row.ddl, ' NOT VALID', '');
    IF constraint_row.name='jev_evaluation_requests_check' THEN
      IF strpos(definition, quote_literal(v58_equity_policy))=0 THEN
        RAISE EXCEPTION 'unexpected v58 request equity policy predecessor' USING ERRCODE='55000';
      END IF;
      definition := replace(
        definition,
        format('%L::text]', predecessor),
        format('%L::text, %L::text]', predecessor, successor)
      );
      IF strpos(definition, format('%L::text]', successor))=0 THEN
        RAISE EXCEPTION 'missing v59 request protocol admission' USING ERRCODE='55000';
      END IF;
      -- v59 uses 10bp trade-anchored entry allowance on equities while preserving 5bp for v50..v58.
      definition := replace(
        definition,
        'ELSE (((payload #> ''{request,numericalState,entryEconomics,maximumEntryQuoteDriftBps}''::text[]) = ''5''::jsonb) AND ((payload #> ''{request,numericalState,entryEconomics,maximumEntryLimitSlippageBps}''::text[]) = ''5''::jsonb))',
        format(
          'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN (((payload #> ''{request,numericalState,entryEconomics,maximumEntryQuoteDriftBps}''::text[]) = ''10''::jsonb) AND ((payload #> ''{request,numericalState,entryEconomics,maximumEntryLimitSlippageBps}''::text[]) = ''10''::jsonb)) ELSE (((payload #> ''{request,numericalState,entryEconomics,maximumEntryQuoteDriftBps}''::text[]) = ''5''::jsonb) AND ((payload #> ''{request,numericalState,entryEconomics,maximumEntryLimitSlippageBps}''::text[]) = ''5''::jsonb))',
          successor
        )
      );
      IF strpos(definition, '''10''::jsonb')=0 THEN
        RAISE EXCEPTION 'missing v59 10bp entryEconomics allowance update' USING ERRCODE='55000';
      END IF;
      definition := replace(
        definition,
        format(
          'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
          predecessor, v58_equity_policy
        ),
        format(
          'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
          successor, v59_equity_policy, predecessor, v58_equity_policy
        )
      );
      IF strpos(definition, quote_literal(v59_equity_policy))=0 THEN
        RAISE EXCEPTION 'missing v59 request equity policy update' USING ERRCODE='55000';
      END IF;
    ELSE
      definition := replace(
        definition,
        quote_literal(predecessor) || '::text',
        quote_literal(predecessor) || '::text, ' || quote_literal(successor) || '::text'
      );
    END IF;
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v59 constraint update: %', constraint_row.name USING ERRCODE='55000';
    END IF;
    constraint_count := constraint_count + 1;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
      constraint_row.relation, constraint_row.name, constraint_row.name, definition);
  END LOOP;

  IF constraint_count <> 4 THEN
    RAISE EXCEPTION 'missing v59 protocol constraint predecessor' USING ERRCODE='55000';
  END IF;

  ALTER TABLE authority_generations ADD CONSTRAINT authority_generations_v59_sandbox_check CHECK (
    strategy_parameter_schema_version IS DISTINCT FROM 'bayn.jev.protocol.v59'
    OR (activation_schema_version='bayn.paper-authority-generation.v3' AND broker_environment='sandbox') IS TRUE
  );

  -- Admit single-stage Xenon v59 handoff schema (bayn.entry-handoff.v6) without Stage-1 assessments.
  ALTER TABLE jev_inference_handoffs DROP CONSTRAINT jev_inference_handoffs_check,
    ADD CONSTRAINT jev_inference_handoffs_check CHECK (
      jsonb_typeof(payload)='object'
      AND (payload->>'schemaVersion' IN ('bayn.entry-handoff.v1','bayn.entry-handoff.v2','bayn.entry-handoff.v3','bayn.entry-handoff.v4','bayn.entry-handoff.v5','bayn.entry-handoff.v6')) IS TRUE
      AND payload->>'requestId' IS NOT DISTINCT FROM request_id
      AND payload->>'handoffHash' IS NOT DISTINCT FROM handoff_hash
      AND (
        (payload->>'schemaVersion'='bayn.entry-handoff.v6'
          AND (payload #>> '{disposition,status}'='SOURCE_INFEASIBLE'
            OR (payload #>> '{disposition,status}'='READY'
              AND (payload #>> '{disposition,jevRequestHash}' ~ '^[0-9a-f]{64}$') IS TRUE)))
        OR (payload->>'schemaVersion'<>'bayn.entry-handoff.v6'
          AND (payload #>> '{disposition,status}' IN ('SOURCE_INFEASIBLE','VISUAL_FAILED','PREPARATION_FAILED')
            OR (payload #>> '{disposition,status}' IN ('NO_FUNDED_PROPOSALS','READY')
              AND payload #>> '{disposition,assessments,schemaVersion}'=CASE payload->>'schemaVersion'
                WHEN 'bayn.entry-handoff.v1' THEN 'bayn.chart-assessments.v1'
                WHEN 'bayn.entry-handoff.v2' THEN 'bayn.chart-assessments.v2'
                WHEN 'bayn.entry-handoff.v3' THEN 'bayn.chart-assessments.v3' ELSE 'bayn.chart-assessments.v4' END)))) IS TRUE
    ) NOT VALID;

  ALTER TABLE jev_evaluation_receipts DROP CONSTRAINT jev_evaluation_receipts_check,
    ADD CONSTRAINT jev_evaluation_receipts_check CHECK (
      jsonb_typeof(payload)='object'
      AND (payload->>'schemaVersion' IN ('bayn.jev-evaluation-receipt.v2','bayn.jev-evaluation-receipt.v3')) IS TRUE
      AND payload->>'requestId' IS NOT DISTINCT FROM request_id
      AND payload->>'receiptHash' IS NOT DISTINCT FROM receipt_hash
      AND (payload #>> '{outcome,status}'='FAILED'
        OR (payload #>> '{outcome,status}'='COMPLETED'
          AND payload #>> '{outcome,completion,handoff,schemaVersion}' IN ('bayn.entry-handoff.v1','bayn.entry-handoff.v2','bayn.entry-handoff.v3','bayn.entry-handoff.v4','bayn.entry-handoff.v5','bayn.entry-handoff.v6'))) IS TRUE
    ) NOT VALID;

  -- Intentionally exclude:
  -- 1) enforce_jev_replaced_stop(): v59 disables BE20/BE30 ratcheting (ratchet.kind = 'DISABLED').
  -- 2) enforce_staged_dispatch_claim(): v59 is single-stage Jev System One, so PostgreSQL itself
  --    rejects any Stage-1 CHART/BASE_START dispatch claim on bayn.jev.protocol.v59.
  -- admit_system_qualification_registration() already admits bayn.execution-risk-policy.v7 from 0257.
  FOREACH guard IN ARRAY ARRAY[
    'enforce_current_entry_protocol()'::regprocedure,
    'enforce_staged_terminal_receipt()'::regprocedure,
    'enforce_visual_non_dispatch()'::regprocedure,
    'enforce_strategy_protection_plan()'::regprocedure,
    'system_strategy_bound_registration_valid(json)'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(guard);
    IF strpos(definition, quote_literal(predecessor) || ')')=0 OR strpos(definition, quote_literal(successor))>0 THEN
      RAISE EXCEPTION 'unexpected v59 protocol guard predecessor: %', guard USING ERRCODE='55000';
    END IF;
    definition := replace(
      definition,
      quote_literal(predecessor) || ')',
      format('%L, %L)', predecessor, successor)
    );
    IF strpos(definition, quote_literal(successor))=0 THEN
      RAISE EXCEPTION 'missing v59 guard update: %', guard USING ERRCODE='55000';
    END IF;
    EXECUTE definition;
  END LOOP;

  -- Update enforce_entry_inference_handoff(): v59 requires bayn.entry-handoff.v6 (single-stage).
  definition := pg_get_functiondef('enforce_entry_inference_handoff()'::regprocedure);
  IF strpos(definition, 'THEN ''bayn.entry-handoff.v5'' ELSE ''bayn.entry-handoff.v4'' END')=0 THEN
    RAISE EXCEPTION 'unexpected enforce_entry_inference_handoff predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    'NEW.payload->>''schemaVersion''=CASE WHEN source #>> ''{request,protocol,schemaVersion}'' IN (',
    'NEW.payload->>''schemaVersion''=CASE WHEN source #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' THEN ''bayn.entry-handoff.v6'' WHEN source #>> ''{request,protocol,schemaVersion}'' IN ('
  );
  IF strpos(definition, '''bayn.entry-handoff.v6''')=0 THEN
    RAISE EXCEPTION 'missing v59 handoff schema guard update' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;

  -- Update enforce_staged_checkpoint_handoff(): v6 handoffs require v59 and ZERO Stage-1 visual records.
  definition := pg_get_functiondef('enforce_staged_checkpoint_handoff()'::regprocedure);
  IF strpos(definition, 'IF NEW.payload->>''schemaVersion''=''bayn.entry-handoff.v5'' THEN')=0 THEN
    RAISE EXCEPTION 'unexpected enforce_staged_checkpoint_handoff predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    'IF NEW.payload->>''schemaVersion''=''bayn.entry-handoff.v5'' THEN',
    $v6$IF NEW.payload->>'schemaVersion'='bayn.entry-handoff.v6' THEN
        PERFORM 1 FROM jev_evaluation_requests WHERE request_id=NEW.request_id
          AND payload #>> '{request,protocol,schemaVersion}'='bayn.jev.protocol.v59' FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Xenon v59 single-stage handoff requires a v59 request' USING ERRCODE='23514';
        END IF;
        IF EXISTS(SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id=NEW.request_id)
          OR EXISTS(SELECT 1 FROM jev_staged_terminal_receipts WHERE request_id=NEW.request_id)
          OR EXISTS(SELECT 1 FROM jev_staged_skip_receipts WHERE request_id=NEW.request_id)
        THEN RAISE EXCEPTION 'Xenon v59 single-stage handoff cannot contain Stage-1 visual evidence' USING ERRCODE='23514'; END IF;
        IF NEW.payload #>> '{disposition,status}' NOT IN ('SOURCE_INFEASIBLE','READY')
        THEN RAISE EXCEPTION 'Xenon v59 single-stage handoff disposition must be SOURCE_INFEASIBLE or READY' USING ERRCODE='23514'; END IF;
        RETURN NEW;
      END IF;
      IF NEW.payload->>'schemaVersion'='bayn.entry-handoff.v5' THEN$v6$
  );
  IF strpos(definition, '''bayn.entry-handoff.v6''')=0 THEN
    RAISE EXCEPTION 'missing v59 checkpoint handoff guard update' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;

  -- Update inference_expense_source_needs_quotes(text): v59 requires 1 quote (JEV only) when resolved, 0 while unresolved.
  definition := pg_get_functiondef('inference_expense_source_needs_quotes(text)'::regprocedure);
  IF strpos(definition, 'THEN 2 ELSE 3 END')=0 THEN
    RAISE EXCEPTION 'unexpected inference_expense_source_needs_quotes predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    'WHEN request.schema_version=''bayn.jev-evaluation-request.v3'' AND resolution.request_id IS NULL AND NOT EXISTS (',
    'WHEN request.schema_version=''bayn.jev-evaluation-request.v3'' AND resolution.request_id IS NULL AND request.payload #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' THEN 0
        WHEN request.schema_version=''bayn.jev-evaluation-request.v3'' AND resolution.request_id IS NULL AND NOT EXISTS ('
  );
  definition := replace(
    definition,
    'WHEN request.schema_version=''bayn.jev-evaluation-request.v3'' THEN CASE WHEN request.payload #>> ''{request,protocol,schemaVersion}'' IN (',
    'WHEN request.schema_version=''bayn.jev-evaluation-request.v3'' THEN CASE WHEN request.payload #>> ''{request,protocol,schemaVersion}''=''bayn.jev.protocol.v59'' THEN 1 WHEN request.payload #>> ''{request,protocol,schemaVersion}'' IN ('
  );
  IF strpos(definition, 'THEN 1 WHEN')=0 THEN
    RAISE EXCEPTION 'missing v59 single-stage expense count update' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;

  -- Update enforce_inference_expense_stage(): admit v59 JEV-only expense quotes and reject CHART/BASE_START for v59.
  definition := pg_get_functiondef('enforce_inference_expense_stage()'::regprocedure);
  IF strpos(definition, quote_literal(predecessor) || ')')=0 OR strpos(definition, quote_literal(successor))>0 THEN
    RAISE EXCEPTION 'unexpected enforce_inference_expense_stage predecessor' USING ERRCODE='55000';
  END IF;
  definition := replace(
    definition,
    quote_literal(predecessor) || ')',
    format('%L, %L)', predecessor, successor)
  );
  definition := replace(
    definition,
    '      RETURN NEW;' || E'\n' || '    END $function$',
    $exp$      IF source #>> '{request,protocol,schemaVersion}'='bayn.jev.protocol.v59' AND NOT COALESCE(
        NEW.payload #>> '{line,stage}'='JEV'
        AND NEW.payload #>> '{line,model}'='jev-1.16.0'
        AND (NEW.payload->'rate'='null'::jsonb OR NEW.payload #>> '{rate,provider}'='typesafe')
        AND NEW.payload #>> '{line,stageClaimHash}' IS NULL
        AND NEW.payload #>> '{line,stageTerminalHash}' IS NULL
        AND NEW.payload #>> '{line,stageSkipHash}' IS NULL,false)
      THEN RAISE EXCEPTION 'Xenon v59 single-stage expense must record only the JEV System One call' USING ERRCODE='23514'; END IF;
      RETURN NEW;
    END $function$$exp$
  );
  IF strpos(definition, 'Xenon v59 single-stage expense')=0 THEN
    RAISE EXCEPTION 'missing v59 single-stage expense guard update' USING ERRCODE='55000';
  END IF;
  EXECUTE definition;
END $cutover$;
