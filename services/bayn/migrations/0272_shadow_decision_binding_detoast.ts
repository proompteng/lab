import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Eliminate repeated multi-megabyte TOAST detoasts on autonomous_cycle_shadow_decisions.document
// during shadow decision insert triggers and per-intent protection checks.
// Keeps full fallback to autonomous_cycle_shadow_decisions for pre-0272 rows and v3/v4 fill-derived plans.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`ALTER TABLE public.execution_shadow_decision_metadata
    ADD COLUMN IF NOT EXISTS strategy_decision_schema_version text,
    ADD COLUMN IF NOT EXISTS strategy_decision_phase text,
    ADD COLUMN IF NOT EXISTS protocol_schema_version text,
    ADD COLUMN IF NOT EXISTS protocol_position_policy text,
    ADD COLUMN IF NOT EXISTS strategy_exit_plans jsonb,
    ADD COLUMN IF NOT EXISTS target_plan_targets jsonb`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_shadow_decision_metadata(
    p_cycle_id text,
    p_decision_hash text,
    p_schema_version text,
    p_created_at timestamptz,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
    INSERT INTO public.execution_shadow_decision_metadata (
      cycle_id,
      decision_hash,
      schema_version,
      mode,
      dispatchable,
      has_risk_block,
      target_plan_status,
      created_at,
      account_id,
      authority_generation_hash,
      strategy_name,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      delta_risk_bindings,
      strategy_decision_schema_version,
      strategy_decision_phase,
      protocol_schema_version,
      protocol_position_policy,
      strategy_exit_plans,
      target_plan_targets
    )
    SELECT
      p_cycle_id,
      p_decision_hash,
      p_schema_version,
      COALESCE(jt.mode, ''),
      COALESCE(jt.dispatchable = 'true'::jsonb, false),
      COALESCE(jt.has_risk_block, false),
      jt.target_plan_status,
      p_created_at,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_name,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'intentId', dr.entry #>> '{evaluation,input,intentId}',
              'decisionId', dr.entry #>> '{evaluation,decision,decisionId}',
              'outcome', dr.entry #>> '{evaluation,decision,outcome}'
            )
            ORDER BY dr.ordinal
          )
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(jt.delta_risk) = 'array'
                THEN jt.delta_risk
              ELSE '[]'::jsonb
            END
          ) WITH ORDINALITY AS dr(entry, ordinal)
        ),
        '[]'::jsonb
      ),
      jt.sd_schema_version,
      jt.sd_phase,
      jt.protocol_schema_version,
      jt.protocol_position_policy,
      jt.strategy_exit_plans,
      CASE
        WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
          THEN jt.target_plan_targets
        ELSE '[]'::jsonb
      END
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        mode text PATH '$.mode',
        dispatchable jsonb PATH '$.dispatchable',
        has_risk_block boolean EXISTS PATH '$.riskBlock',
        target_plan_status text PATH '$.targetPlan.status',
        account_id text PATH '$.bindings.accountId',
        authority_generation_hash text PATH '$.bindings.authorityGenerationHash',
        strategy_name text PATH '$.bindings.strategyName',
        strategy_decision_hash text PATH '$.bindings.strategyDecisionHash',
        policy_hash text PATH '$.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.orderedIntentIds',
        delta_risk jsonb PATH '$.deltaRisk',
        target_plan_targets jsonb PATH '$.targetPlan.targets',
        sd_schema_version text PATH '$.strategyDecision.schemaVersion',
        sd_phase text PATH '$.strategyDecision.phase',
        protocol_schema_version text PATH '$.strategyDecision.evidence.observation.protocol.schemaVersion',
        protocol_position_policy text PATH '$.strategyDecision.evidence.observation.protocol.positionPolicy',
        strategy_exit_plans jsonb PATH '$.strategyDecision.exitPolicy.plans'
      )
    ) AS jt
    ON CONFLICT (cycle_id, decision_hash) DO NOTHING
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_shadow_decision_metadata(text, text, text, timestamptz, jsonb) FROM PUBLIC`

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
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        ordered_intent_ids jsonb PATH '$.orderedIntentIds',
        target_plan_targets jsonb PATH '$.targetPlan.targets'
      )
    ) AS jt
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
        THEN jt.ordered_intent_ids ELSE '[]'::jsonb END
    ) AS ord(elem)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
        THEN jt.target_plan_targets ELSE '[]'::jsonb END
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
    v_ordered_intent_ids jsonb;
    v_target_plan_targets jsonb;
  BEGIN
    IF TG_TABLE_NAME = 'autonomous_cycle_shadow_decisions' THEN
      SELECT m.ordered_intent_ids, m.target_plan_targets
      INTO v_ordered_intent_ids, v_target_plan_targets
      FROM public.execution_shadow_decision_metadata AS m
      WHERE m.cycle_id = NEW.cycle_id
        AND m.decision_hash = NEW.decision_hash;

      IF FOUND AND v_target_plan_targets IS NOT NULL THEN
        INSERT INTO public.execution_decision_reference_targets (
          source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
          min_reference_price_micros, max_reference_price_micros
        )
        SELECT
          'SHADOW_DECISION',
          NEW.cycle_id,
          NEW.cycle_id,
          NEW.decision_hash,
          ord.elem #>> '{}' AS intent_id,
          targets.target ->> 'symbol' AS symbol,
          min((targets.target ->> 'referencePriceMicros')::numeric(39, 0)),
          max((targets.target ->> 'referencePriceMicros')::numeric(39, 0))
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(v_ordered_intent_ids) = 'array'
            THEN v_ordered_intent_ids ELSE '[]'::jsonb END
        ) AS ord(elem)
        CROSS JOIN jsonb_array_elements(
          CASE WHEN jsonb_typeof(v_target_plan_targets) = 'array'
            THEN v_target_plan_targets ELSE '[]'::jsonb END
        ) AS targets(target)
        WHERE jsonb_typeof(ord.elem) = 'string'
          AND targets.target ->> 'symbol' IS NOT NULL
          AND targets.target ->> 'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
        GROUP BY ord.elem #>> '{}', targets.target ->> 'symbol'
        ON CONFLICT (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol) DO NOTHING;
      ELSE
        PERFORM public.insert_execution_decision_reference_targets(
          'SHADOW_DECISION', NEW.cycle_id, NEW.cycle_id, NEW.decision_hash, NEW.document
        );
      END IF;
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

  yield* sql`CREATE OR REPLACE FUNCTION public.enqueue_system_evidence()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
  DECLARE s_kind text; s_hash text; s_at timestamptz; s_window_at timestamptz; s_issued_at timestamptz;
    s_account text; s_generation text; s_controller text; s_plan text; s_document jsonb; s_correct boolean := true;
  BEGIN
    CASE TG_TABLE_NAME
      WHEN 'execution_controller_observations' THEN
        s_kind := 'CONTROLLER'; s_hash := NEW.status->>'last_receipt_hash';
        s_at := (NEW.status->>'completed_at')::timestamptz;
        s_issued_at := (NEW.status #>> '{last_pass,executionIssuedAt}')::timestamptz;
        s_controller := NEW.controller_key; s_plan := NEW.status->>'plan_hash';
        IF jsonb_typeof(NEW.status->'last_pass') IS DISTINCT FROM 'object' THEN RETURN NEW; END IF;
      WHEN 'jev_batch_results' THEN
        s_kind := 'BATCH'; s_hash := NEW.result_hash; s_at := (NEW.payload->>'completedAt')::timestamptz;
        SELECT cycle.account_id, plan.authority_generation_hash, (plan.payload->>'observedAt')::timestamptz
          INTO STRICT s_account, s_generation, s_window_at
          FROM jev_batch_plans plan JOIN autonomous_cycles cycle USING(cycle_id) WHERE plan.batch_id = NEW.batch_id;
      WHEN 'autonomous_cycle_shadow_decisions' THEN
        s_kind := 'DECISION';
        s_hash := NEW.decision_hash;
        s_at := NEW.created_at;
        SELECT m.authority_generation_hash INTO s_generation
          FROM public.execution_shadow_decision_metadata AS m
          WHERE m.cycle_id = NEW.cycle_id AND m.decision_hash = NEW.decision_hash;
        IF s_generation IS NULL THEN
          s_generation := NEW.document #>> '{bindings,authorityGenerationHash}';
        END IF;
        SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
      WHEN 'autonomous_cycle_paper_closures', 'autonomous_cycle_paper_close_replans' THEN
        s_kind := 'DECISION';
        s_document := NEW.document->'document';
        s_hash := s_document->>'contentHash'; s_at := (s_document->>'createdAt')::timestamptz;
        s_generation := s_document #>> '{bindings,authorityGenerationHash}';
        SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
      WHEN 'reconciliations' THEN
        s_kind := 'RECONCILIATION'; s_hash := NEW.content_hash; s_at := NEW.reconciled_at;
        s_account := NEW.account_id; s_correct := NEW.status = 'EXACT';
      WHEN 'mutation_events' THEN
        s_kind := 'MUTATION'; s_hash := NEW.event_id; s_at := NEW.occurred_at;
        SELECT account_id, authority_generation_hash INTO STRICT s_account, s_generation
          FROM intents WHERE intent_id = NEW.intent_id;
      ELSE RAISE EXCEPTION 'unsupported evidence source %', TG_TABLE_NAME;
    END CASE;
    PERFORM queue_system_evidence(s_kind, s_hash, s_at, s_window_at, s_issued_at,
      s_account, s_generation, s_controller, s_plan, s_correct);
    RETURN NEW;
  END $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION public.enforce_strategy_protection_plan()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
    DECLARE
      root jsonb;
      plan jsonb;
      tag text;
      meta public.execution_shadow_decision_metadata%ROWTYPE;
    BEGIN
      IF NEW.protection IS NULL THEN RETURN NEW; END IF;

      tag := NEW.protection ->> '_tag';
      IF tag IN ('EquityShortBracket','EquityShortOco','EquityShortStopLimit') THEN
        SELECT m.* INTO meta
        FROM public.execution_shadow_decision_metadata AS m
        WHERE m.cycle_id = NEW.cycle_id
          AND (
            (tag = 'EquityShortBracket' AND m.ordered_intent_ids ? NEW.intent_id)
            OR (tag IN ('EquityShortOco','EquityShortStopLimit') AND m.decision_hash = NEW.protection ->> 'entryDecisionHash')
          );

        IF meta.cycle_id IS NOT NULL
          AND meta.strategy_decision_schema_version IS NOT NULL
          AND NOT (
            (meta.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v3'
              OR (meta.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v4'
                AND meta.strategy_decision_phase = 'NOISE_AREA_TREND'))
            AND tag IN ('Oco','EquityShortOco','StopLimit','EquityShortStopLimit')
          )
        THEN
          plan := meta.strategy_exit_plans -> NEW.symbol;
          IF NOT COALESCE(
              meta.strategy_decision_schema_version IN ('bayn.jev-entry-target.v7', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
              AND meta.protocol_schema_version IN ('bayn.jev.protocol.v41','bayn.jev.protocol.v42','bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49', 'bayn.jev.protocol.v50', 'bayn.jev.protocol.v52', 'bayn.jev.protocol.v53', 'bayn.jev.protocol.v54', 'bayn.jev.protocol.v55', 'bayn.jev.protocol.v56', 'bayn.jev.protocol.v57', 'bayn.jev.protocol.v58', 'bayn.jev.protocol.v59', 'bayn.jev.protocol.v60')
              AND meta.protocol_position_policy = 'equity-long-short'
              AND meta.account_id = NEW.account_id AND NEW.strategy_name = 'jev'
              AND meta.strategy_decision_hash = NEW.decision_hash
              AND meta.policy_hash = NEW.policy_hash
              AND plan->>'schemaVersion' IN ('bayn.jev-short-funded-exit-plan.v1', 'bayn.intraday-alpha-short-funded-exit-plan.v1')
              AND plan #>> '{levels,schemaVersion}' IN ('bayn.jev-short-strategy-exit-plan.v1', 'bayn.intraday-alpha-short-exit-levels.v1')
              AND plan #>> '{levels,positionSide}' = 'SHORT' AND plan #>> '{levels,symbol}' = NEW.symbol
              AND NEW.quantity_atoms <= (plan->>'maximumQuantityAtoms')::numeric
              AND position('/' IN NEW.symbol) = 0 AND mod(NEW.quantity_atoms,1000000000) = 0 AND NEW.time_in_force = 'DAY'
              AND meta.created_at <= NEW.created_at
              AND (plan #>> '{levels,profitLimitPriceMicros}')::numeric < (plan #>> '{levels,minimumEntryPriceMicros}')::numeric
              AND (plan #>> '{levels,minimumEntryPriceMicros}')::numeric < (plan #>> '{levels,stopPriceMicros}')::numeric
              AND (plan #>> '{levels,stopPriceMicros}')::numeric <= (plan #>> '{levels,stopLimitPriceMicros}')::numeric
              AND NEW.protection->>'stopPriceMicros' = plan #>> '{levels,stopPriceMicros}'
              AND CASE WHEN tag = 'EquityShortStopLimit' THEN NEW.side = 'BUY' AND NEW.order_type = 'STOP_LIMIT'
                AND NEW.limit_price_micros = (plan #>> '{levels,stopLimitPriceMicros}')::numeric
              ELSE NEW.order_type = 'LIMIT'
                AND NEW.protection->>'stopLimitPriceMicros' = plan #>> '{levels,stopLimitPriceMicros}'
                AND NEW.protection->>'profitLimitPriceMicros' = plan #>> '{levels,profitLimitPriceMicros}'
                AND CASE WHEN tag = 'EquityShortBracket' THEN NEW.side = 'SELL'
                  AND NEW.limit_price_micros >= (plan #>> '{levels,minimumEntryPriceMicros}')::numeric
                  AND NEW.limit_price_micros < (plan #>> '{levels,stopPriceMicros}')::numeric
                ELSE NEW.side = 'BUY' AND NEW.limit_price_micros = (plan #>> '{levels,profitLimitPriceMicros}')::numeric END
              END, false)
          THEN RAISE EXCEPTION 'native short protection must bind its immutable equity short strategy plan' USING ERRCODE = '23514'; END IF;
          RETURN NEW;
        END IF;

        SELECT d.document INTO root FROM autonomous_cycle_shadow_decisions d WHERE d.cycle_id = NEW.cycle_id AND (
          (tag = 'EquityShortBracket' AND d.document -> 'orderedIntentIds' ? NEW.intent_id)
          OR (tag IN ('EquityShortOco','EquityShortStopLimit') AND d.decision_hash = NEW.protection ->> 'entryDecisionHash'));
        plan := root #> ARRAY['strategyDecision','exitPolicy','plans',NEW.symbol];

        IF (root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'
            OR (root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v4'
              AND root #>> '{strategyDecision,phase}' = 'NOISE_AREA_TREND'))
          AND tag IN ('Oco','EquityShortOco','StopLimit','EquityShortStopLimit') THEN
          IF NOT intraday_alpha_v3_protection_matches(NEW, root, plan, tag) THEN
            RAISE EXCEPTION 'v3 native protection must derive from bound, accounted entry fills' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END IF;
        IF NOT COALESCE(
            root #>> '{strategyDecision,schemaVersion}' IN ('bayn.jev-entry-target.v7', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
            AND root #>> '{strategyDecision,evidence,observation,protocol,schemaVersion}' IN ('bayn.jev.protocol.v41','bayn.jev.protocol.v42','bayn.jev.protocol.v43', 'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47', 'bayn.jev.protocol.v49', 'bayn.jev.protocol.v50', 'bayn.jev.protocol.v52', 'bayn.jev.protocol.v53', 'bayn.jev.protocol.v54', 'bayn.jev.protocol.v55', 'bayn.jev.protocol.v56', 'bayn.jev.protocol.v57', 'bayn.jev.protocol.v58', 'bayn.jev.protocol.v59', 'bayn.jev.protocol.v60')
            AND root #>> '{strategyDecision,evidence,observation,protocol,positionPolicy}' = 'equity-long-short'
            AND root #>> '{bindings,accountId}' = NEW.account_id AND NEW.strategy_name = 'jev'
            AND root #>> '{bindings,strategyDecisionHash}' = NEW.decision_hash
            AND root #>> '{bindings,policyHash}' = NEW.policy_hash
            AND plan->>'schemaVersion' IN ('bayn.jev-short-funded-exit-plan.v1', 'bayn.intraday-alpha-short-funded-exit-plan.v1')
            AND plan #>> '{levels,schemaVersion}' IN ('bayn.jev-short-strategy-exit-plan.v1', 'bayn.intraday-alpha-short-exit-levels.v1')
            AND plan #>> '{levels,positionSide}' = 'SHORT' AND plan #>> '{levels,symbol}' = NEW.symbol
            AND NEW.quantity_atoms <= (plan->>'maximumQuantityAtoms')::numeric
            AND position('/' IN NEW.symbol) = 0 AND mod(NEW.quantity_atoms,1000000000) = 0 AND NEW.time_in_force = 'DAY'
            AND (root->>'createdAt')::timestamptz <= NEW.created_at
            AND (plan #>> '{levels,profitLimitPriceMicros}')::numeric < (plan #>> '{levels,minimumEntryPriceMicros}')::numeric
            AND (plan #>> '{levels,minimumEntryPriceMicros}')::numeric < (plan #>> '{levels,stopPriceMicros}')::numeric
            AND (plan #>> '{levels,stopPriceMicros}')::numeric <= (plan #>> '{levels,stopLimitPriceMicros}')::numeric
            AND NEW.protection->>'stopPriceMicros' = plan #>> '{levels,stopPriceMicros}'
            AND CASE WHEN tag = 'EquityShortStopLimit' THEN NEW.side = 'BUY' AND NEW.order_type = 'STOP_LIMIT'
              AND NEW.limit_price_micros = (plan #>> '{levels,stopLimitPriceMicros}')::numeric
            ELSE NEW.order_type = 'LIMIT'
              AND NEW.protection->>'stopLimitPriceMicros' = plan #>> '{levels,stopLimitPriceMicros}'
              AND NEW.protection->>'profitLimitPriceMicros' = plan #>> '{levels,profitLimitPriceMicros}'
              AND CASE WHEN tag = 'EquityShortBracket' THEN NEW.side = 'SELL'
                AND NEW.limit_price_micros >= (plan #>> '{levels,minimumEntryPriceMicros}')::numeric
                AND NEW.limit_price_micros < (plan #>> '{levels,stopPriceMicros}')::numeric
              ELSE NEW.side = 'BUY' AND NEW.limit_price_micros = (plan #>> '{levels,profitLimitPriceMicros}')::numeric END
            END, false)
        THEN RAISE EXCEPTION 'native short protection must bind its immutable equity short strategy plan' USING ERRCODE = '23514'; END IF;
        RETURN NEW;
      END IF;

      SELECT m.* INTO meta
      FROM public.execution_shadow_decision_metadata AS m
      WHERE m.cycle_id = NEW.cycle_id
        AND (
          (tag = 'Bracket' AND m.ordered_intent_ids ? NEW.intent_id)
          OR (tag IN ('Oco','StopLimit') AND m.decision_hash = NEW.protection ->> 'entryDecisionHash')
        );

      IF meta.cycle_id IS NOT NULL
        AND meta.strategy_decision_schema_version IS NOT NULL
        AND NOT (
          (meta.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v3'
            OR (meta.strategy_decision_schema_version = 'bayn.intraday-alpha-target.v4'
              AND meta.strategy_decision_phase = 'NOISE_AREA_TREND'))
          AND tag IN ('Oco','EquityShortOco','StopLimit','EquityShortStopLimit')
        )
      THEN
        plan := meta.strategy_exit_plans -> NEW.symbol;
        IF NOT COALESCE(
          meta.strategy_decision_schema_version IN ('bayn.jev-entry-target.v7', 'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
          AND meta.account_id = NEW.account_id AND NEW.strategy_name = 'jev'
          AND meta.strategy_decision_hash = NEW.decision_hash
          AND meta.policy_hash = NEW.policy_hash
          AND NEW.quantity_atoms <= (plan ->> 'maximumQuantityAtoms')::numeric
          AND meta.created_at <= NEW.created_at
          AND NEW.protection ->> 'stopPriceMicros' = plan #>> '{levels,stopPriceMicros}'
          AND CASE WHEN tag = 'StopLimit' THEN
            NEW.side = 'SELL' AND NEW.order_type = 'STOP_LIMIT' AND NEW.limit_price_micros = (plan #>> '{levels,stopLimitPriceMicros}')::numeric
          ELSE
            tag IN ('Bracket','Oco') AND position('/' IN NEW.symbol) = 0 AND mod(NEW.quantity_atoms,1000000000) = 0
            AND NEW.order_type = 'LIMIT' AND NEW.time_in_force = 'DAY'
            AND NEW.protection ->> 'stopLimitPriceMicros' = plan #>> '{levels,stopLimitPriceMicros}'
            AND NEW.protection ->> 'profitLimitPriceMicros' = plan #>> '{levels,profitLimitPriceMicros}'
            AND CASE WHEN tag = 'Bracket' THEN NEW.side = 'BUY' AND NEW.limit_price_micros <= (plan #>> '{levels,maximumEntryPriceMicros}')::numeric
              ELSE NEW.side = 'SELL' AND NEW.limit_price_micros = (plan #>> '{levels,profitLimitPriceMicros}')::numeric END
          END, false
        ) THEN RAISE EXCEPTION 'native protection must bind the immutable pre-entry strategy plan' USING ERRCODE = '23514'; END IF;
        RETURN NEW;
      END IF;

      SELECT d.document INTO root FROM autonomous_cycle_shadow_decisions d
        WHERE d.cycle_id = NEW.cycle_id AND (
          (tag = 'Bracket' AND d.document -> 'orderedIntentIds' ? NEW.intent_id)
          OR (tag IN ('Oco','StopLimit') AND d.decision_hash = NEW.protection ->> 'entryDecisionHash')
        );
      plan := root #> ARRAY['strategyDecision','exitPolicy','plans',NEW.symbol];

      IF (root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v3'
          OR (root #>> '{strategyDecision,schemaVersion}' = 'bayn.intraday-alpha-target.v4'
            AND root #>> '{strategyDecision,phase}' = 'NOISE_AREA_TREND'))
        AND tag IN ('Oco','EquityShortOco','StopLimit','EquityShortStopLimit') THEN
        IF NOT intraday_alpha_v3_protection_matches(NEW, root, plan, tag) THEN
          RAISE EXCEPTION 'v3 native protection must derive from bound, accounted entry fills' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF NOT COALESCE(
        root #>> '{strategyDecision,schemaVersion}' IN ('bayn.jev-entry-target.v7', 'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1', 'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2', 'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4')
        AND root #>> '{bindings,accountId}' = NEW.account_id AND NEW.strategy_name = 'jev'
        AND root #>> '{bindings,strategyDecisionHash}' = NEW.decision_hash
        AND root #>> '{bindings,policyHash}' = NEW.policy_hash
        AND NEW.quantity_atoms <= (plan ->> 'maximumQuantityAtoms')::numeric
        AND (root ->> 'createdAt')::timestamptz <= NEW.created_at
        AND NEW.protection ->> 'stopPriceMicros' = plan #>> '{levels,stopPriceMicros}'
        AND CASE WHEN tag = 'StopLimit' THEN
          NEW.side = 'SELL' AND NEW.order_type = 'STOP_LIMIT' AND NEW.limit_price_micros = (plan #>> '{levels,stopLimitPriceMicros}')::numeric
        ELSE
          tag IN ('Bracket','Oco') AND position('/' IN NEW.symbol) = 0 AND mod(NEW.quantity_atoms,1000000000) = 0
          AND NEW.order_type = 'LIMIT' AND NEW.time_in_force = 'DAY'
          AND NEW.protection ->> 'stopLimitPriceMicros' = plan #>> '{levels,stopLimitPriceMicros}'
          AND NEW.protection ->> 'profitLimitPriceMicros' = plan #>> '{levels,profitLimitPriceMicros}'
          AND CASE WHEN tag = 'Bracket' THEN NEW.side = 'BUY' AND NEW.limit_price_micros <= (plan #>> '{levels,maximumEntryPriceMicros}')::numeric
            ELSE NEW.side = 'SELL' AND NEW.limit_price_micros = (plan #>> '{levels,profitLimitPriceMicros}')::numeric END
        END, false
      ) THEN RAISE EXCEPTION 'native protection must bind the immutable pre-entry strategy plan' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $fn$`
})
