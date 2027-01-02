DO $cutover$
DECLARE
  v60_equity_policy constant text := 'e4379b47c0db32e01b6bb376a1c24b38d8bcd382d941833fe895e9fb2b3852c1';
  v61_equity_policy constant text := 'dcb760b786dc4da8eefc04bf1e54f9a319eccf121f96d7ded7b9f5fa49acc2e6';
  v61_behavior_hash constant text := '5391a8924c304f3efe9f8dde23cc434519dca848239d11a416bb18c86bbade43';
  v61_serving_policy_hash constant text := '36c77ef11436cbefdbcbfd7cda1bca1490c07a914e1e4ecae4c1b39a04bc0095';
  v61_compiled_serving_policy_hash constant text := '93ec852c391d1bff303a21257312dbc6de8051308ebe9f10f5eb22b28cfc8ff8';
  predecessor constant text := 'bayn.jev.protocol.v60';
  successor constant text := 'bayn.jev.protocol.v61';
  unsettled constant text := 'v61 setup policy cutover requires settled OBSERVE authority, terminal cycles, flat inventory, settled orders, fresh exact reconciliation, complete accounting and expired or resolved inference and batches';
  locked_account_id text;
  constraint_count integer := 0;
  match_count integer := 0;
  constraint_row record;
  definition text;
  target_old text;
  target_new text;
  guard regprocedure;
BEGIN
  -- Bound lock waits so a contended cutover rolls back promptly and retries cleanly.
  SET LOCAL lock_timeout = '2s';

  -- Match the exact WriterFence -> account -> authority_generations -> cutover lock hierarchy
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
  PERFORM pg_advisory_xact_lock(1111588959, 1);

  LOCK TABLE intents, mutation_events, autonomous_cycles, authority_state, authority_generations,
    intraday_candidate_observations, autonomous_cycle_shadow_decisions,
    broker_events, fills, orders, position_snapshots, accounting_transactions,
    accounting_receipts, broker_inventory_debits, reconciliations,
    jev_batch_plans, jev_batch_results,
    jev_evaluation_requests, jev_evaluation_receipts, jev_inference_handoffs,
    jev_evaluation_resolutions, jev_exit_advice_claims, jev_exit_advice_evaluations,
    jev_chart_dispatch_claims, jev_chart_terminal_receipts,
    inference_expense_quotes, jev_staged_dispatch_claims, jev_staged_terminal_receipts,
    jev_staged_skip_receipts, jev_be30_commands IN ACCESS EXCLUSIVE MODE;

  -- Clean bootstrap with empty authority_state is permitted without inventing an account.
  -- Populated databases must already be settled in OBSERVE (reject skipping PR4).
  IF EXISTS (
    SELECT 1 FROM authority_state state
    WHERE NOT (
      (state.maximum = 'OBSERVE' AND state.effective = 'OBSERVE' AND state.kill_state = 'CLEAR' AND state.reason IS NULL)
      OR (state.effective = 'OBSERVE' AND state.kill_state = 'ACTIVE' AND state.reason = 'BLOCKED_STRATEGY_PROTOCOL_CUTOVER')
    )
  ) THEN
    RAISE EXCEPTION 'v61 setup policy cutover requires settled OBSERVE authority; active PAPER cannot skip PR4'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (SELECT 1 FROM intents WHERE state <> 'TERMINAL')
    OR EXISTS (SELECT 1 FROM autonomous_cycles WHERE state IN ('PENDING', 'ACTIVE'))
    OR EXISTS (
      SELECT 1 FROM (
        SELECT account_id, symbol, quantity_delta_atoms AS quantity, cost_basis_delta_micros AS cost FROM accounting_transactions
        UNION ALL SELECT account_id, symbol, -quantity_atoms, -cost_basis_micros FROM broker_inventory_debits WHERE posted
      ) inventory GROUP BY account_id, symbol HAVING sum(quantity) <> 0 OR sum(cost) <> 0
    )
    OR EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT ON (account_id) position_count FROM position_snapshots
        ORDER BY account_id, observed_at DESC, snapshot_id DESC
      ) latest WHERE position_count <> 0
    )
    OR EXISTS (SELECT 1 FROM accounting_transactions t LEFT JOIN accounting_receipts r USING (broker_event_id) WHERE r.receipt_id IS NULL)
    OR EXISTS (SELECT 1 FROM fills f LEFT JOIN accounting_transactions t ON t.broker_event_id = f.event_id WHERE t.transaction_id IS NULL)
    OR (
      (EXISTS (SELECT 1 FROM authority_state) OR EXISTS (SELECT 1 FROM intents) OR EXISTS (SELECT 1 FROM autonomous_cycles))
      AND EXISTS (
        SELECT 1 FROM (
          SELECT DISTINCT ON (o.account_id, o.broker_order_id) o.status, o.intent_id
          FROM orders o JOIN broker_events e USING (event_id)
          ORDER BY o.account_id, o.broker_order_id, e.source_sequence DESC
        ) latest WHERE latest.status NOT IN ('FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'REPLACED')
          OR latest.intent_id IS NULL
      )
    )
    OR EXISTS (
      SELECT 1 FROM authority_state a JOIN authority_generations g USING (generation_hash)
      LEFT JOIN LATERAL (
        SELECT status, expected_hash, observed_hash, discrepancies, reconciled_at
        FROM reconciliations r WHERE r.account_id = g.account_id
        ORDER BY reconciled_at DESC, reconciliation_id COLLATE "C" DESC LIMIT 1
      ) latest ON true
      WHERE latest.status IS DISTINCT FROM 'EXACT'
        OR latest.expected_hash IS DISTINCT FROM latest.observed_hash
        OR COALESCE(jsonb_array_length(latest.discrepancies), -1) <> 0
        OR latest.reconciled_at IS NULL
        OR latest.reconciled_at > clock_timestamp()
        OR latest.reconciled_at < (SELECT max(occurred_at) FROM mutation_events m JOIN intents i USING (intent_id) WHERE i.account_id = g.account_id)
    )
    OR EXISTS (
      WITH unresolved AS MATERIALIZED (
        SELECT request.payload FROM jev_evaluation_requests request
        LEFT JOIN jev_evaluation_resolutions resolution USING (request_id)
        WHERE resolution.request_id IS NULL
      )
      SELECT 1 FROM unresolved WHERE (payload->>'expiresAt')::timestamptz > clock_timestamp()
    )
    OR EXISTS (
      SELECT 1 FROM jev_batch_plans plan
      LEFT JOIN jev_batch_results result USING (batch_id)
      WHERE result.batch_id IS NULL
        AND plan.expires_at > clock_timestamp()
    )
  THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE = '55000';
  END IF;

  -- Separate staleness check so callers can distinguish stale reconciliation on an otherwise settled account.
  IF EXISTS (
    SELECT 1 FROM authority_state a JOIN authority_generations g USING (generation_hash)
    WHERE (
      SELECT r.reconciled_at FROM reconciliations r WHERE r.account_id = g.account_id
      ORDER BY r.reconciled_at DESC, r.reconciliation_id COLLATE "C" DESC LIMIT 1
    ) < clock_timestamp() - interval '60 seconds'
  ) THEN
    RAISE EXCEPTION '%', unsettled USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_CUTOVER_RECONCILIATION';
  END IF;

  -- Patch the 4 predecessor constraints with NOT VALID to preserve signed v38..v60 history byte-for-byte.
  FOR constraint_row IN
    SELECT conrelid::regclass AS relation, conname AS name, pg_get_constraintdef(oid) AS ddl
    FROM pg_constraint
    WHERE (conrelid = 'authority_generations'::regclass AND conname IN (
      'authority_generations_strategy_parameter_schema_version_check',
      'authority_generations_strategy_contract_check'
    )) OR (conrelid = 'jev_evaluation_requests'::regclass AND conname IN (
      'jev_evaluation_requests_check',
      'jev_box_model_check'
    ))
  LOOP
    IF strpos(constraint_row.ddl, quote_literal(predecessor) || '::text') = 0
      OR strpos(constraint_row.ddl, quote_literal(successor)) > 0
    THEN
      RAISE EXCEPTION 'unexpected v61 protocol constraint predecessor: %', constraint_row.name USING ERRCODE = '55000';
    END IF;
    definition := replace(constraint_row.ddl, ' NOT VALID', '');
    IF constraint_row.name = 'jev_evaluation_requests_check' THEN
      -- target_old appears strictly twice inside the ENTRY branch (protocol allowlist ARRAY + 10bp entryEconomics ARRAY),
      -- both on 0296 and when wrapped by PR1 migration 0297's v2 MANAGE predicate.
      target_old := format('%L::text]', predecessor);
      target_new := format('%L::text, %L::text]', predecessor, successor);
      match_count := (length(definition) - length(replace(definition, target_old, ''))) / length(target_old);
      IF match_count <> 2 THEN
        RAISE EXCEPTION 'expected exactly 2 v60 request ARRAY predecessors, found %', match_count
          USING ERRCODE = '55000';
      END IF;
      definition := replace(definition, target_old, target_new);
      match_count := (length(definition) - length(replace(definition, target_new, ''))) / length(target_new);
      IF match_count <> 2 OR strpos(definition, target_old) > 0 THEN
        RAISE EXCEPTION 'unexpected v61 request ARRAY replacement count: %', match_count
          USING ERRCODE = '55000';
      END IF;

      target_old := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
        predecessor, v60_equity_policy
      );
      target_new := format(
        'WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text WHEN ((payload #>> ''{request,protocol,schemaVersion}''::text[]) = %L::text) THEN %L::text',
        successor, v61_equity_policy, predecessor, v60_equity_policy
      );
      match_count := (length(definition) - length(replace(definition, target_old, ''))) / length(target_old);
      IF match_count <> 1 THEN
        RAISE EXCEPTION 'expected exactly 1 v60 order-flow equity policy branch predecessor, found %', match_count
          USING ERRCODE = '55000';
      END IF;
      definition := replace(definition, target_old, target_new);
    ELSE
      definition := replace(
        definition,
        quote_literal(predecessor) || '::text',
        quote_literal(predecessor) || '::text, ' || quote_literal(successor) || '::text'
      );
    END IF;
    IF strpos(definition, quote_literal(successor)) = 0 THEN
      RAISE EXCEPTION 'missing v61 constraint update: %', constraint_row.name USING ERRCODE = '55000';
    END IF;
    constraint_count := constraint_count + 1;
    EXECUTE format(
      'ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s NOT VALID',
      constraint_row.relation, constraint_row.name, constraint_row.name, definition
    );
  END LOOP;

  IF constraint_count <> 4 THEN
    RAISE EXCEPTION 'missing v61 protocol constraint predecessor' USING ERRCODE = '55000';
  END IF;

  EXECUTE format($sql$
    ALTER TABLE authority_generations ADD CONSTRAINT authority_generations_v61_sandbox_check CHECK (
      strategy_parameter_schema_version IS DISTINCT FROM %L
      OR (
        activation_schema_version = 'bayn.paper-authority-generation.v3'
        AND broker_environment = 'sandbox'
        AND strategy_behavior_hash = %L
      ) IS TRUE
    ) NOT VALID
  $sql$, successor, v61_behavior_hash);

  EXECUTE format($sql$
    ALTER TABLE jev_evaluation_requests ADD CONSTRAINT jev_v61_session_schedule CHECK (
      payload #>> '{request,protocol,schemaVersion}' IS DISTINCT FROM %L
      OR (
        payload #> '{request,protocol,entryMaxMinutesFromOpen}' IS NULL
        AND payload #>> '{request,numericalState,xenonCandidate,setupBinding,schemaVersion}' = 'bayn.jev-setup-proposal-binding.v1'
        AND payload #>> '{request,numericalState,xenonCandidate,setupBinding,setupId}' IN (
          'xenon-opening-directional',
          'xenon-opening-pair',
          'xenon-rolling'
        )
        AND payload #>> '{request,numericalState,xenonCandidate,setupBinding,compiledServingPolicyHash}' = %L
        AND payload #>> '{request,numericalState,xenonCandidate,setupBinding,servingPolicyHash}' = %L
        AND payload #>> '{request,numericalState,xenonCandidate,setupBinding,authorityGenerationHash}' = authority_generation_hash
      ) IS TRUE
    ) NOT VALID
  $sql$, successor, v61_compiled_serving_policy_hash, v61_serving_policy_hash);

  -- Patch the 9 guard functions whose predecessor clauses terminate with 'bayn.jev.protocol.v60')
  FOREACH guard IN ARRAY ARRAY[
    'enforce_current_entry_protocol()'::regprocedure,
    'enforce_staged_terminal_receipt()'::regprocedure,
    'enforce_visual_non_dispatch()'::regprocedure,
    'enforce_strategy_protection_plan()'::regprocedure,
    'system_strategy_bound_registration_valid(json)'::regprocedure,
    'enforce_entry_inference_handoff()'::regprocedure,
    'enforce_staged_checkpoint_handoff()'::regprocedure,
    'inference_expense_source_needs_quotes(text)'::regprocedure,
    'enforce_inference_expense_stage()'::regprocedure
  ] LOOP
    definition := pg_get_functiondef(guard);
    IF strpos(definition, quote_literal(predecessor) || ')') = 0
      OR strpos(definition, quote_literal(successor)) > 0
    THEN
      RAISE EXCEPTION 'unexpected v61 protocol guard predecessor: %', guard USING ERRCODE = '55000';
    END IF;
    definition := replace(
      definition,
      quote_literal(predecessor) || ')',
      format('%L, %L)', predecessor, successor)
    );
    IF strpos(definition, quote_literal(successor)) = 0 THEN
      RAISE EXCEPTION 'missing v61 guard update: %', guard USING ERRCODE = '55000';
    END IF;
    EXECUTE definition;
  END LOOP;

  -- Patch enforce_entry_policy_identity() to admit MANAGE exit advice for v60 and v61.
  definition := pg_get_functiondef('enforce_entry_policy_identity()'::regprocedure);
  target_old := 'generation.strategy_parameter_schema_version = ''bayn.jev.protocol.v60''';
  target_new := 'generation.strategy_parameter_schema_version IN (''bayn.jev.protocol.v60'', ''bayn.jev.protocol.v61'')';
  IF strpos(definition, target_old) = 0 OR strpos(definition, quote_literal(successor)) > 0 THEN
    RAISE EXCEPTION 'unexpected enforce_entry_policy_identity predecessor' USING ERRCODE = '55000';
  END IF;
  definition := replace(definition, target_old, target_new);
  EXECUTE definition;

  -- Stale-process & active-generation fencing triggers (exempt replay-% accounts and non-Jev research strategies).
  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION public.fence_superseded_jev_authority_generations()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      BEGIN
        IF NEW.account_id LIKE 'replay-%%' THEN
          RETURN NEW;
        END IF;
        IF NEW.strategy_name = 'jev'
          AND NEW.strategy_parameter_schema_version IS NOT NULL
          AND NEW.strategy_parameter_schema_version NOT IN (
            'bayn.entry-ablation-policy.v1',
            'bayn.repeated-momentum-policy.v1',
            'bayn.intraday-alpha-policy.v1',
            'bayn.intraday-alpha-policy.v2',
            'bayn.intraday-alpha-policy.v3',
            'bayn.intraday-alpha-policy.v4'
          )
          AND (
            NEW.strategy_parameter_schema_version IS DISTINCT FROM %L
            OR NEW.strategy_behavior_hash IS DISTINCT FROM %L
          )
        THEN
          RAISE EXCEPTION 'superseded Jev protocol generation cannot be inserted after v61 setup policy cutover'
            USING ERRCODE = '55000', DETAIL = 'BAYN_SUPERSEDED_GENERATION_FENCED';
        END IF;
        RETURN NEW;
      END $function$;
  $sql$, successor, v61_behavior_hash);

  DROP TRIGGER IF EXISTS trg_fence_superseded_jev_authority_generations ON public.authority_generations;
  CREATE TRIGGER trg_fence_superseded_jev_authority_generations
    BEFORE INSERT ON public.authority_generations
    FOR EACH ROW EXECUTE FUNCTION public.fence_superseded_jev_authority_generations();

  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION public.fence_superseded_jev_authority_state()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE gen record;
      BEGIN
        SELECT account_id, strategy_name, strategy_parameter_schema_version, strategy_behavior_hash
          INTO gen
          FROM public.authority_generations
          WHERE generation_hash = NEW.generation_hash;
        IF NOT FOUND THEN
          RETURN NEW;
        END IF;
        IF gen.account_id LIKE 'replay-%%' THEN
          RETURN NEW;
        END IF;
        IF gen.strategy_name = 'jev'
          AND gen.strategy_parameter_schema_version IS NOT NULL
          AND gen.strategy_parameter_schema_version NOT IN (
            'bayn.entry-ablation-policy.v1',
            'bayn.repeated-momentum-policy.v1',
            'bayn.intraday-alpha-policy.v1',
            'bayn.intraday-alpha-policy.v2',
            'bayn.intraday-alpha-policy.v3',
            'bayn.intraday-alpha-policy.v4'
          )
          AND (
            gen.strategy_parameter_schema_version IS DISTINCT FROM %L
            OR gen.strategy_behavior_hash IS DISTINCT FROM %L
          )
        THEN
          -- Permit strictly downgrading/blocking an already-selected superseded generation to OBSERVE.
          IF TG_OP = 'UPDATE'
            AND NEW.generation_hash = OLD.generation_hash
            AND NEW.effective = 'OBSERVE'
            AND (
              NEW.effective IS DISTINCT FROM OLD.effective
              OR NEW.kill_state IS DISTINCT FROM OLD.kill_state
              OR NEW.reason IS DISTINCT FROM OLD.reason
            )
          THEN
            RETURN NEW;
          END IF;
          RAISE EXCEPTION 'superseded Jev generation cannot be activated or reactivated after v61 setup policy cutover'
            USING ERRCODE = '55000', DETAIL = 'BAYN_SUPERSEDED_AUTHORITY_FENCED';
        END IF;
        RETURN NEW;
      END $function$;
  $sql$, successor, v61_behavior_hash);

  DROP TRIGGER IF EXISTS trg_fence_superseded_jev_authority_state ON public.authority_state;
  CREATE TRIGGER trg_fence_superseded_jev_authority_state
    BEFORE INSERT OR UPDATE ON public.authority_state
    FOR EACH ROW EXECUTE FUNCTION public.fence_superseded_jev_authority_state();

  EXECUTE format($sql$
    CREATE OR REPLACE FUNCTION public.fence_active_generation_serving_writes()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $function$
      DECLARE
        v_gen_hash text;
        gen record;
        active_gen record;
      BEGIN
        IF TG_TABLE_NAME IN ('intraday_candidate_observations', 'jev_batch_plans', 'jev_evaluation_requests', 'intents') THEN
          v_gen_hash := NEW.authority_generation_hash;
        ELSIF TG_TABLE_NAME IN (
          'jev_inference_handoffs',
          'jev_evaluation_receipts',
          'jev_evaluation_resolutions',
          'jev_exit_advice_claims',
          'jev_exit_advice_evaluations'
        ) THEN
          SELECT r.authority_generation_hash INTO v_gen_hash
            FROM public.jev_evaluation_requests r
            WHERE r.request_id = NEW.request_id;
        ELSIF TG_TABLE_NAME = 'jev_batch_results' THEN
          SELECT p.authority_generation_hash INTO v_gen_hash
            FROM public.jev_batch_plans p
            WHERE p.batch_id = NEW.batch_id;
        ELSIF TG_TABLE_NAME = 'autonomous_cycle_shadow_decisions' THEN
          IF NEW.batch_id IS NOT NULL THEN
            SELECT p.authority_generation_hash INTO v_gen_hash
              FROM public.jev_batch_plans p
              WHERE p.batch_id = NEW.batch_id;
          END IF;
        ELSIF TG_TABLE_NAME = 'autonomous_cycles' THEN
          IF NEW.account_id LIKE 'replay-%%' OR NEW.strategy_name IS DISTINCT FROM 'jev' THEN
            RETURN NEW;
          END IF;
          -- Reject cycles targeting any superseded non-research Jev generation protocol hash.
          IF EXISTS (
            SELECT 1 FROM public.authority_generations old_gen
            WHERE old_gen.account_id = NEW.account_id
              AND old_gen.strategy_name = 'jev'
              AND old_gen.strategy_protocol_hash = NEW.strategy_protocol_hash
              AND old_gen.strategy_parameter_schema_version IS NOT NULL
              AND old_gen.strategy_parameter_schema_version NOT IN (
                'bayn.entry-ablation-policy.v1',
                'bayn.repeated-momentum-policy.v1',
                'bayn.intraday-alpha-policy.v1',
                'bayn.intraday-alpha-policy.v2',
                'bayn.intraday-alpha-policy.v3',
                'bayn.intraday-alpha-policy.v4'
              )
              AND (
                old_gen.strategy_parameter_schema_version IS DISTINCT FROM %L
                OR old_gen.strategy_behavior_hash IS DISTINCT FROM %L
              )
          ) THEN
            RAISE EXCEPTION 'stale Jev cycle protocol hash fenced after v61 setup policy cutover'
              USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_GENERATION_WRITE_FENCED';
          END IF;
          -- When an active v61 serving generation exists for the account, require matching protocol hash.
          SELECT g.strategy_parameter_schema_version, g.strategy_protocol_hash INTO active_gen
            FROM public.authority_state s
            JOIN public.authority_generations g ON g.generation_hash = s.generation_hash
            WHERE g.account_id = NEW.account_id;
          IF FOUND
            AND active_gen.strategy_parameter_schema_version = %L
            AND NEW.strategy_protocol_hash IS DISTINCT FROM active_gen.strategy_protocol_hash
          THEN
            RAISE EXCEPTION 'autonomous cycle strategy protocol hash differs from active v61 generation'
              USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_GENERATION_WRITE_FENCED';
          END IF;
          RETURN NEW;
        END IF;

        IF v_gen_hash IS NULL THEN
          RETURN NEW;
        END IF;

        SELECT account_id, strategy_name, strategy_parameter_schema_version, strategy_behavior_hash
          INTO gen
          FROM public.authority_generations
          WHERE generation_hash = v_gen_hash;
        IF NOT FOUND THEN
          RETURN NEW;
        END IF;
        IF gen.account_id LIKE 'replay-%%'
          OR gen.strategy_name IS DISTINCT FROM 'jev'
          OR gen.strategy_parameter_schema_version IS NULL
          OR gen.strategy_parameter_schema_version IN (
            'bayn.entry-ablation-policy.v1',
            'bayn.repeated-momentum-policy.v1',
            'bayn.intraday-alpha-policy.v1',
            'bayn.intraday-alpha-policy.v2',
            'bayn.intraday-alpha-policy.v3',
            'bayn.intraday-alpha-policy.v4'
          )
        THEN
          RETURN NEW;
        END IF;

        IF gen.strategy_parameter_schema_version IS DISTINCT FROM %L
          OR gen.strategy_behavior_hash IS DISTINCT FROM %L
        THEN
          RAISE EXCEPTION 'stale Jev serving write rejected: generation is not v61'
            USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_GENERATION_WRITE_FENCED';
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.authority_state s WHERE s.generation_hash = v_gen_hash
        ) THEN
          RAISE EXCEPTION 'stale Jev serving write rejected: generation is not active'
            USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_GENERATION_WRITE_FENCED';
        END IF;

        RETURN NEW;
      END $function$;
  $sql$, successor, v61_behavior_hash, successor, successor, v61_behavior_hash);

  DROP TRIGGER IF EXISTS trg_fence_active_gen_autonomous_cycles ON public.autonomous_cycles;
  CREATE TRIGGER trg_fence_active_gen_autonomous_cycles
    BEFORE INSERT ON public.autonomous_cycles
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_candidate_observations ON public.intraday_candidate_observations;
  CREATE TRIGGER trg_fence_active_gen_candidate_observations
    BEFORE INSERT ON public.intraday_candidate_observations
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_batch_plans ON public.jev_batch_plans;
  CREATE TRIGGER trg_fence_active_gen_jev_batch_plans
    BEFORE INSERT ON public.jev_batch_plans
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_evaluation_requests ON public.jev_evaluation_requests;
  CREATE TRIGGER trg_fence_active_gen_jev_evaluation_requests
    BEFORE INSERT ON public.jev_evaluation_requests
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_inference_handoffs ON public.jev_inference_handoffs;
  CREATE TRIGGER trg_fence_active_gen_jev_inference_handoffs
    BEFORE INSERT ON public.jev_inference_handoffs
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_evaluation_receipts ON public.jev_evaluation_receipts;
  CREATE TRIGGER trg_fence_active_gen_jev_evaluation_receipts
    BEFORE INSERT ON public.jev_evaluation_receipts
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_evaluation_resolutions ON public.jev_evaluation_resolutions;
  CREATE TRIGGER trg_fence_active_gen_jev_evaluation_resolutions
    BEFORE INSERT ON public.jev_evaluation_resolutions
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_batch_results ON public.jev_batch_results;
  CREATE TRIGGER trg_fence_active_gen_jev_batch_results
    BEFORE INSERT ON public.jev_batch_results
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_exit_advice_claims ON public.jev_exit_advice_claims;
  CREATE TRIGGER trg_fence_active_gen_jev_exit_advice_claims
    BEFORE INSERT ON public.jev_exit_advice_claims
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_jev_exit_advice_evaluations ON public.jev_exit_advice_evaluations;
  CREATE TRIGGER trg_fence_active_gen_jev_exit_advice_evaluations
    BEFORE INSERT ON public.jev_exit_advice_evaluations
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_shadow_decisions ON public.autonomous_cycle_shadow_decisions;
  CREATE TRIGGER trg_fence_active_gen_shadow_decisions
    BEFORE INSERT ON public.autonomous_cycle_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();

  DROP TRIGGER IF EXISTS trg_fence_active_gen_intents ON public.intents;
  CREATE TRIGGER trg_fence_active_gen_intents
    BEFORE INSERT ON public.intents
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes();
END $cutover$;
