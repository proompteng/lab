import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Project tiny governance/admission/completion fields out of multi-megabyte TOASTed
// autonomous_cycle_shadow_decisions.document JSONB payloads so dispatch triggers and
// decision-read guards avoid repeatedly decompressing the full body.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_shadow_decision_metadata (
    cycle_id text NOT NULL,
    decision_hash text NOT NULL,
    schema_version text NOT NULL,
    mode text NOT NULL,
    dispatchable boolean NOT NULL,
    has_risk_block boolean NOT NULL,
    target_plan_status text,
    created_at timestamptz NOT NULL,
    account_id text,
    authority_generation_hash text,
    strategy_name text,
    strategy_decision_hash text,
    policy_hash text,
    ordered_intent_ids jsonb NOT NULL,
    delta_risk_bindings jsonb NOT NULL,
    PRIMARY KEY (cycle_id, decision_hash),
    FOREIGN KEY (cycle_id, decision_hash)
      REFERENCES public.autonomous_cycle_shadow_decisions (cycle_id, decision_hash)
      ON DELETE RESTRICT
  )`

  yield* sql`DROP TRIGGER IF EXISTS execution_shadow_decision_metadata_append_only
    ON public.execution_shadow_decision_metadata`
  yield* sql`CREATE TRIGGER execution_shadow_decision_metadata_append_only
    BEFORE UPDATE OR DELETE ON public.execution_shadow_decision_metadata
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`

  yield* sql`DROP TRIGGER IF EXISTS execution_shadow_decision_metadata_no_truncate
    ON public.execution_shadow_decision_metadata`
  yield* sql`CREATE TRIGGER execution_shadow_decision_metadata_no_truncate
    BEFORE TRUNCATE ON public.execution_shadow_decision_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`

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
      delta_risk_bindings
    )
    VALUES (
      p_cycle_id,
      p_decision_hash,
      p_schema_version,
      COALESCE(p_doc ->> 'mode', ''),
      COALESCE(p_doc -> 'dispatchable' = 'true'::jsonb, false),
      (p_doc -> 'riskBlock') IS NOT NULL,
      p_doc #>> '{targetPlan,status}',
      p_created_at,
      p_doc #>> '{bindings,accountId}',
      p_doc #>> '{bindings,authorityGenerationHash}',
      p_doc #>> '{bindings,strategyName}',
      p_doc #>> '{bindings,strategyDecisionHash}',
      p_doc #>> '{bindings,policyHash}',
      CASE
        WHEN jsonb_typeof(p_doc -> 'orderedIntentIds') = 'array'
          THEN p_doc -> 'orderedIntentIds'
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
              WHEN jsonb_typeof(p_doc -> 'deltaRisk') = 'array'
                THEN p_doc -> 'deltaRisk'
              ELSE '[]'::jsonb
            END
          ) WITH ORDINALITY AS dr(entry, ordinal)
        ),
        '[]'::jsonb
      )
    )
    ON CONFLICT (cycle_id, decision_hash) DO NOTHING
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_shadow_decision_metadata(text, text, text, timestamptz, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_execution_shadow_decision_metadata()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  BEGIN
    PERFORM public.insert_execution_shadow_decision_metadata(
      NEW.cycle_id,
      NEW.decision_hash,
      NEW.schema_version,
      NEW.created_at,
      NEW.document
    );
    RETURN NULL;
  END
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.project_execution_shadow_decision_metadata() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS autonomous_cycle_shadow_decisions_metadata
    ON public.autonomous_cycle_shadow_decisions`
  yield* sql`CREATE TRIGGER autonomous_cycle_shadow_decisions_metadata
    AFTER INSERT ON public.autonomous_cycle_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_shadow_decision_metadata()`

  // Bounded backfill: active/pending cycles plus the last 48 hours of decisions,
  // avoiding a full historical TOAST scan during migration rollout.
  yield* sql`SELECT public.insert_execution_shadow_decision_metadata(
    d.cycle_id,
    d.decision_hash,
    d.schema_version,
    d.created_at,
    d.document
  )
  FROM public.autonomous_cycle_shadow_decisions AS d
  WHERE d.created_at >= clock_timestamp() - interval '48 hours'
    OR EXISTS (
      SELECT 1
      FROM public.autonomous_cycles AS c
      WHERE c.cycle_id = d.cycle_id
        AND c.decision_hash = d.decision_hash
        AND c.state IN ('PENDING', 'ACTIVE')
    )`

  yield* sql`CREATE OR REPLACE FUNCTION public.paper_cycle_generation_is_superseded(
    bound_cycle_id text,
    bound_decision_hash text
  )
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  AS $function$
  DECLARE
    v_schema_version text;
    v_mode text;
    v_generation_hash text;
    v_account_id text;
    v_strategy_decision_hash text;
    v_ordered_intent_ids jsonb;
    v_found boolean := false;
    v_result boolean := false;
  BEGIN
    SELECT
      meta.schema_version,
      meta.mode,
      meta.authority_generation_hash,
      meta.account_id,
      meta.strategy_decision_hash,
      meta.ordered_intent_ids
    INTO
      v_schema_version,
      v_mode,
      v_generation_hash,
      v_account_id,
      v_strategy_decision_hash,
      v_ordered_intent_ids
    FROM public.execution_shadow_decision_metadata AS meta
    WHERE meta.cycle_id = bound_cycle_id
      AND meta.decision_hash = bound_decision_hash;

    IF FOUND THEN
      v_found := true;
    ELSE
      SELECT
        decision.document ->> 'schemaVersion',
        COALESCE(decision.document ->> 'mode', ''),
        decision.document #>> '{bindings,authorityGenerationHash}',
        decision.document #>> '{bindings,accountId}',
        decision.document #>> '{bindings,strategyDecisionHash}',
        CASE
          WHEN jsonb_typeof(decision.document -> 'orderedIntentIds') = 'array'
            THEN decision.document -> 'orderedIntentIds'
          ELSE '[]'::jsonb
        END
      INTO
        v_schema_version,
        v_mode,
        v_generation_hash,
        v_account_id,
        v_strategy_decision_hash,
        v_ordered_intent_ids
      FROM autonomous_cycle_shadow_decisions AS decision
      WHERE decision.cycle_id = bound_cycle_id
        AND decision.decision_hash = bound_decision_hash;
      v_found := FOUND;
    END IF;

    IF NOT v_found
      OR v_schema_version IS DISTINCT FROM 'bayn.paper-cycle-decision.v2'
      OR v_mode IS DISTINCT FROM 'PAPER'
    THEN
      RETURN false;
    END IF;

    WITH RECURSIVE generation_lineage AS (
      SELECT generation.generation_hash, generation.previous_generation_hash, 0 AS depth
      FROM authority_generations AS generation
      WHERE generation.generation_hash = v_generation_hash
        AND generation.maximum = 'PAPER'
        AND generation.account_id = v_account_id

      UNION ALL

      SELECT successor.generation_hash, successor.previous_generation_hash, lineage.depth + 1
      FROM authority_generations AS successor
      JOIN generation_lineage AS lineage
        ON successor.previous_generation_hash = lineage.generation_hash
    ), planned_intents AS (
      SELECT
        v_account_id AS account_id,
        bound_cycle_id AS cycle_id,
        v_strategy_decision_hash AS strategy_decision_hash,
        planned.intent_id
      FROM jsonb_array_elements_text(v_ordered_intent_ids) AS planned(intent_id)
    ), durable_intents AS (
      SELECT
        planned.intent_id,
        intent.state
      FROM planned_intents AS planned
      LEFT JOIN intents AS intent
        ON intent.intent_id = planned.intent_id
        AND intent.account_id = planned.account_id
        AND intent.cycle_id = planned.cycle_id
        AND intent.decision_hash = planned.strategy_decision_hash
    ), latest_mutations AS (
      SELECT DISTINCT ON (event.intent_id)
        event.intent_id,
        event.operation,
        event.event_type
      FROM mutation_events AS event
      JOIN planned_intents AS planned
        ON planned.intent_id = event.intent_id
      ORDER BY
        event.intent_id,
        CASE event.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC,
        event.sequence DESC
    )
    SELECT
      EXISTS (
        SELECT 1
        FROM generation_lineage
        WHERE depth > 0
      )
      AND NOT EXISTS (
        SELECT 1
        FROM latest_mutations AS mutation
        JOIN durable_intents AS intent
          ON intent.intent_id = mutation.intent_id
        WHERE intent.state IS DISTINCT FROM 'TERMINAL'
          OR (
            mutation.operation = 'SUBMIT'
            AND mutation.event_type NOT IN (
              'SUBMIT_ACCEPTED',
              'SUBMIT_REJECTED',
              'SUBMIT_DENIED',
              'RECOVERY_FOUND'
            )
          )
          OR (
            mutation.operation = 'CANCEL'
            AND mutation.event_type <> 'RECOVERY_FOUND'
          )
      )
    INTO v_result;

    RETURN COALESCE(v_result, false);
  END
  $function$`

  yield* sql`CREATE OR REPLACE FUNCTION public.paper_cycle_completion_evidence_matches(
    bound_cycle_id text,
    bound_decision_hash text,
    completion_observed_at timestamp with time zone
  )
  RETURNS boolean
  LANGUAGE plpgsql
  STABLE
  AS $function$
  DECLARE
    v_account_id text;
    v_cycle_updated_at timestamptz;
    v_schema_version text;
    v_mode text;
    v_dispatchable boolean;
    v_has_risk_block boolean;
    v_target_plan_status text;
    v_decision_created_at timestamptz;
    v_strategy_name text;
    v_strategy_decision_hash text;
    v_policy_hash text;
    v_authority_generation_hash text;
    v_ordered_intent_ids jsonb;
    v_delta_risk_bindings jsonb;
    v_result boolean := false;
  BEGIN
    SELECT cycle.account_id, cycle.updated_at
    INTO v_account_id, v_cycle_updated_at
    FROM autonomous_cycles AS cycle
    WHERE cycle.cycle_id = bound_cycle_id
      AND cycle.decision_hash = bound_decision_hash;

    IF NOT FOUND OR completion_observed_at < v_cycle_updated_at THEN
      RETURN false;
    END IF;

    SELECT
      meta.schema_version,
      meta.mode,
      meta.dispatchable,
      meta.has_risk_block,
      meta.target_plan_status,
      meta.created_at,
      meta.strategy_name,
      meta.strategy_decision_hash,
      meta.policy_hash,
      meta.authority_generation_hash,
      meta.ordered_intent_ids,
      meta.delta_risk_bindings
    INTO
      v_schema_version,
      v_mode,
      v_dispatchable,
      v_has_risk_block,
      v_target_plan_status,
      v_decision_created_at,
      v_strategy_name,
      v_strategy_decision_hash,
      v_policy_hash,
      v_authority_generation_hash,
      v_ordered_intent_ids,
      v_delta_risk_bindings
    FROM public.execution_shadow_decision_metadata AS meta
    WHERE meta.cycle_id = bound_cycle_id
      AND meta.decision_hash = bound_decision_hash;

    IF NOT FOUND THEN
      SELECT
        decision.document ->> 'schemaVersion',
        COALESCE(decision.document ->> 'mode', ''),
        COALESCE(decision.document -> 'dispatchable' = 'true'::jsonb, false),
        (decision.document -> 'riskBlock') IS NOT NULL,
        decision.document #>> '{targetPlan,status}',
        (decision.document ->> 'createdAt')::timestamptz,
        decision.document #>> '{bindings,strategyName}',
        decision.document #>> '{bindings,strategyDecisionHash}',
        decision.document #>> '{bindings,policyHash}',
        decision.document #>> '{bindings,authorityGenerationHash}',
        CASE
          WHEN jsonb_typeof(decision.document -> 'orderedIntentIds') = 'array'
            THEN decision.document -> 'orderedIntentIds'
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
                WHEN jsonb_typeof(decision.document -> 'deltaRisk') = 'array'
                  THEN decision.document -> 'deltaRisk'
                ELSE '[]'::jsonb
              END
            ) WITH ORDINALITY AS dr(entry, ordinal)
          ),
          '[]'::jsonb
        )
      INTO
        v_schema_version,
        v_mode,
        v_dispatchable,
        v_has_risk_block,
        v_target_plan_status,
        v_decision_created_at,
        v_strategy_name,
        v_strategy_decision_hash,
        v_policy_hash,
        v_authority_generation_hash,
        v_ordered_intent_ids,
        v_delta_risk_bindings
      FROM autonomous_cycle_shadow_decisions AS decision
      WHERE decision.cycle_id = bound_cycle_id
        AND decision.decision_hash = bound_decision_hash;

      IF NOT FOUND THEN
        RETURN false;
      END IF;
    END IF;

    IF v_schema_version IS DISTINCT FROM 'bayn.paper-cycle-decision.v2'
      OR v_mode IS DISTINCT FROM 'PAPER'
      OR NOT COALESCE(v_dispatchable, false)
      OR COALESCE(v_has_risk_block, true)
      OR v_target_plan_status IS DISTINCT FROM 'PLANNED'
      OR jsonb_array_length(v_ordered_intent_ids) = 0
      OR jsonb_array_length(v_ordered_intent_ids) <> jsonb_array_length(v_delta_risk_bindings)
    THEN
      RETURN false;
    END IF;

    SELECT
      NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(v_ordered_intent_ids) WITH ORDINALITY
          AS planned(intent_id, intent_ordinal)
        JOIN jsonb_array_elements(v_delta_risk_bindings) WITH ORDINALITY
          AS risk(entry, risk_ordinal)
          ON risk.risk_ordinal = planned.intent_ordinal
        LEFT JOIN intents AS intent
          ON intent.intent_id = planned.intent_id
        WHERE risk.entry ->> 'intentId' IS DISTINCT FROM planned.intent_id
          OR risk.entry ->> 'outcome' IS DISTINCT FROM 'APPROVED'
          OR intent.intent_id IS NULL
          OR intent.account_id IS DISTINCT FROM v_account_id
          OR intent.cycle_id IS DISTINCT FROM bound_cycle_id
          OR intent.strategy_name IS DISTINCT FROM v_strategy_name
          OR intent.decision_hash IS DISTINCT FROM v_strategy_decision_hash
          OR intent.policy_hash IS DISTINCT FROM v_policy_hash
          OR intent.authority_generation_hash IS DISTINCT FROM v_authority_generation_hash
          OR intent.risk_decision_id IS DISTINCT FROM risk.entry ->> 'decisionId'
          OR intent.state IS DISTINCT FROM 'TERMINAL'
          OR (
            intent.terminal_outcome IS DISTINCT FROM 'FILLED'
            AND NOT (
              intent.terminal_outcome = 'CANCELED'
              AND intent.order_type = 'LIMIT'
              AND intent.time_in_force IN ('DAY', 'IOC')
              AND EXISTS (
                SELECT 1
                FROM LATERAL (
                  SELECT event.broker_order_id, event.event_type
                  FROM mutation_events AS event
                  WHERE event.intent_id = intent.intent_id
                    AND event.operation = 'SUBMIT'
                  ORDER BY event.sequence DESC
                  LIMIT 1
                ) AS accepted
                JOIN LATERAL (
                  SELECT
                    broker_order.account_id,
                    broker_order.broker_order_id,
                    broker_order.client_order_id,
                    broker_order.intent_id,
                    broker_order.symbol,
                    broker_order.side,
                    broker_order.order_type,
                    broker_order.time_in_force,
                    broker_order.quantity_atoms,
                    broker_order.filled_quantity_atoms,
                    broker_order.status
                  FROM orders AS broker_order
                  JOIN broker_events AS event ON event.event_id = broker_order.event_id
                  WHERE broker_order.account_id = intent.account_id
                    AND broker_order.broker_order_id = accepted.broker_order_id
                  ORDER BY event.source_sequence DESC
                  LIMIT 1
                ) AS latest_order ON true
                WHERE accepted.broker_order_id IS NOT NULL
                  AND accepted.event_type IN ('SUBMIT_ACCEPTED', 'RECOVERY_FOUND')
                  AND latest_order.account_id = intent.account_id
                  AND latest_order.client_order_id = intent.client_order_id
                  AND latest_order.intent_id = intent.intent_id
                  AND latest_order.symbol = intent.symbol
                  AND latest_order.side = intent.side
                  AND latest_order.order_type = intent.order_type
                  AND latest_order.time_in_force = intent.time_in_force
                  AND latest_order.quantity_atoms = intent.quantity_atoms
                  AND latest_order.status = 'CANCELED'
                  AND (
                    (
                      latest_order.filled_quantity_atoms = 0
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orders AS observed_order
                        WHERE observed_order.account_id = intent.account_id
                          AND observed_order.broker_order_id = accepted.broker_order_id
                          AND observed_order.filled_quantity_atoms > 0
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM fills AS observed_fill
                        WHERE observed_fill.account_id = intent.account_id
                          AND observed_fill.broker_order_id = accepted.broker_order_id
                      )
                    )
                    OR (
                      latest_order.filled_quantity_atoms > 0
                      AND latest_order.filled_quantity_atoms < intent.quantity_atoms
                      AND paper_partial_limit_entry_is_reconciled_flat(
                        intent.intent_id, accepted.broker_order_id,
                        latest_order.filled_quantity_atoms, completion_observed_at
                      )
                    )
                  )
              )
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM intents AS extra
        WHERE extra.cycle_id = bound_cycle_id
          AND extra.decision_hash = v_strategy_decision_hash
          AND NOT (v_ordered_intent_ids ? extra.intent_id)
          AND NOT COALESCE(
            extra.state = 'TERMINAL'
            AND extra.protection ->> '_tag' IN ('Oco', 'StopLimit', 'EquityShortOco', 'EquityShortStopLimit')
            AND extra.protection ->> 'entryDecisionHash' = bound_decision_hash,
            false
          )
      )
      AND NOT paper_account_has_unresolved_mutation(v_account_id, completion_observed_at)
      AND NOT EXISTS (
        SELECT 1
        FROM orders AS unknown_order
        WHERE unknown_order.account_id = v_account_id
          AND unknown_order.intent_id IS NULL
      )
      AND EXISTS (
        WITH completion_cutoff AS MATERIALIZED (
          SELECT GREATEST(
            v_decision_created_at,
            COALESCE(
              (
                SELECT max(intent.updated_at)
                FROM intents AS intent
                WHERE intent.cycle_id = bound_cycle_id
              ),
              v_decision_created_at
            ),
            COALESCE(
              (
                SELECT max(event.occurred_at)
                FROM mutation_events AS event
                WHERE EXISTS (
                  SELECT 1
                  FROM intents AS effect
                  WHERE effect.intent_id = event.intent_id
                    AND effect.cycle_id = bound_cycle_id
                )
              ),
              v_decision_created_at
            ),
            COALESCE(
              (
                SELECT max(event.observed_at)
                FROM orders AS broker_order
                JOIN broker_events AS event ON event.event_id = broker_order.event_id
                WHERE EXISTS (
                  SELECT 1
                  FROM intents AS effect
                  WHERE effect.intent_id = broker_order.intent_id
                    AND effect.cycle_id = bound_cycle_id
                )
              ),
              v_decision_created_at
            )
          ) AS evidence_cutoff_at
        )
        SELECT 1
        FROM completion_cutoff AS completion
        CROSS JOIN reconciliations AS reconciliation
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN jsonb_typeof(reconciliation.discrepancies) = 'array'
              THEN reconciliation.discrepancies
            ELSE '[]'::jsonb
          END AS discrepancies
        ) AS exact
        WHERE reconciliation.account_id = v_account_id
          AND reconciliation.status = 'EXACT'
          AND reconciliation.expected_hash = reconciliation.observed_hash
          AND jsonb_array_length(exact.discrepancies) = 0
          AND reconciliation.reconciled_at > completion.evidence_cutoff_at
          AND reconciliation.reconciled_at <= completion_observed_at
      )
    INTO v_result;

    RETURN COALESCE(v_result, false);
  END
  $function$`

  yield* sql`CREATE OR REPLACE FUNCTION public.retain_submission_decision_admission()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $function$
  DECLARE
    target intents;
    has_shadow_meta boolean := false;
  BEGIN
    IF NEW.event_type <> 'SUBMIT_STARTED' THEN RETURN NEW; END IF;
    SELECT * INTO STRICT target FROM intents WHERE intent_id = NEW.intent_id;
    SELECT EXISTS (
      SELECT 1
      FROM public.execution_shadow_decision_metadata AS meta
      JOIN autonomous_cycles AS cycle
        ON cycle.cycle_id = meta.cycle_id AND cycle.decision_hash = meta.decision_hash
      WHERE meta.cycle_id = target.cycle_id
    ) INTO has_shadow_meta;

    IF has_shadow_meta THEN
      INSERT INTO execution_decision_admissions(event_id, decision_id)
        SELECT NEW.event_id, source.decision_hash FROM (
          SELECT
            meta.decision_hash,
            meta.ordered_intent_ids,
            meta.account_id,
            meta.authority_generation_hash,
            meta.strategy_decision_hash,
            meta.policy_hash,
            meta.created_at,
            shadow.xmin::text AS source_xid
          FROM public.execution_shadow_decision_metadata AS meta
          JOIN autonomous_cycle_shadow_decisions AS shadow
            ON shadow.cycle_id = meta.cycle_id AND shadow.decision_hash = meta.decision_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = shadow.cycle_id AND cycle.decision_hash = shadow.decision_hash
          WHERE meta.cycle_id = target.cycle_id
          UNION ALL
          SELECT
            (document->'document')->>'contentHash',
            (document->'document')->'orderedIntentIds',
            (document->'document') #>> '{bindings,accountId}',
            (document->'document') #>> '{bindings,authorityGenerationHash}',
            (document->'document') #>> '{bindings,strategyDecisionHash}',
            (document->'document') #>> '{bindings,policyHash}',
            ((document->'document')->>'createdAt')::timestamptz,
            xmin::text
          FROM autonomous_cycle_paper_closures
          WHERE cycle_id = target.cycle_id
          UNION ALL
          SELECT
            (document->'document')->>'contentHash',
            (document->'document')->'orderedIntentIds',
            (document->'document') #>> '{bindings,accountId}',
            (document->'document') #>> '{bindings,authorityGenerationHash}',
            (document->'document') #>> '{bindings,strategyDecisionHash}',
            (document->'document') #>> '{bindings,policyHash}',
            ((document->'document')->>'createdAt')::timestamptz,
            xmin::text
          FROM autonomous_cycle_paper_close_replans
          WHERE cycle_id = target.cycle_id
        ) source
        WHERE (source.ordered_intent_ids ? NEW.intent_id OR (
            target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
            AND target.protection->>'entryDecisionHash' = source.decision_hash
            AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
              AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
              AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
              AND system_evidence_source_committed(risk.xmin))))
          AND source.account_id = target.account_id
          AND source.authority_generation_hash = target.authority_generation_hash
          AND source.strategy_decision_hash = target.decision_hash
          AND source.policy_hash = target.policy_hash
          AND source.created_at <= NEW.occurred_at
          AND system_evidence_source_committed(source.source_xid::xid)
        ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO execution_decision_admissions(event_id, decision_id)
        SELECT NEW.event_id, source.decision_hash FROM (
          SELECT
            shadow.document->>'contentHash' AS decision_hash,
            shadow.document->'orderedIntentIds' AS ordered_intent_ids,
            shadow.document #>> '{bindings,accountId}' AS account_id,
            shadow.document #>> '{bindings,authorityGenerationHash}' AS authority_generation_hash,
            shadow.document #>> '{bindings,strategyDecisionHash}' AS strategy_decision_hash,
            shadow.document #>> '{bindings,policyHash}' AS policy_hash,
            (shadow.document->>'createdAt')::timestamptz AS created_at,
            shadow.xmin::text AS source_xid
          FROM autonomous_cycle_shadow_decisions AS shadow
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = shadow.cycle_id AND cycle.decision_hash = shadow.decision_hash
          WHERE shadow.cycle_id = target.cycle_id
          UNION ALL
          SELECT
            (document->'document')->>'contentHash',
            (document->'document')->'orderedIntentIds',
            (document->'document') #>> '{bindings,accountId}',
            (document->'document') #>> '{bindings,authorityGenerationHash}',
            (document->'document') #>> '{bindings,strategyDecisionHash}',
            (document->'document') #>> '{bindings,policyHash}',
            ((document->'document')->>'createdAt')::timestamptz,
            xmin::text
          FROM autonomous_cycle_paper_closures
          WHERE cycle_id = target.cycle_id
          UNION ALL
          SELECT
            (document->'document')->>'contentHash',
            (document->'document')->'orderedIntentIds',
            (document->'document') #>> '{bindings,accountId}',
            (document->'document') #>> '{bindings,authorityGenerationHash}',
            (document->'document') #>> '{bindings,strategyDecisionHash}',
            (document->'document') #>> '{bindings,policyHash}',
            ((document->'document')->>'createdAt')::timestamptz,
            xmin::text
          FROM autonomous_cycle_paper_close_replans
          WHERE cycle_id = target.cycle_id
        ) source
        WHERE (source.ordered_intent_ids ? NEW.intent_id OR (
            target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
            AND target.protection->>'entryDecisionHash' = source.decision_hash
            AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
              AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
              AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
              AND system_evidence_source_committed(risk.xmin))))
          AND source.account_id = target.account_id
          AND source.authority_generation_hash = target.authority_generation_hash
          AND source.strategy_decision_hash = target.decision_hash
          AND source.policy_hash = target.policy_hash
          AND source.created_at <= NEW.occurred_at
          AND system_evidence_source_committed(source.source_xid::xid)
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEW;
  END $function$`
})
