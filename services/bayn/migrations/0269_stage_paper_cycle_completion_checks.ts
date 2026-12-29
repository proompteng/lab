import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Stage PL/pgSQL checks inside paper_cycle_generation_is_superseded and
// paper_cycle_completion_evidence_matches so early failures short-circuit
// before PostgreSQL plans and initializes unrelated tables (orders, fills,
// mutation_events, broker_events, reconciliations) on cold connections and
// custom-plan calls #1-#6. Intentionally omits SET search_path and SECURITY
// DEFINER so pg_temp fallback parity tests remain effective.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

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
    v_has_successor boolean := false;
    v_has_unresolved boolean := false;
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

    SELECT EXISTS (
      SELECT 1
      FROM authority_generations AS generation
      JOIN authority_generations AS successor
        ON successor.previous_generation_hash = generation.generation_hash
      WHERE generation.generation_hash = v_generation_hash
        AND generation.maximum = 'PAPER'
        AND generation.account_id = v_account_id
    )
    INTO v_has_successor;

    IF NOT COALESCE(v_has_successor, false) THEN
      RETURN false;
    END IF;

    WITH planned_intents AS (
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
    SELECT EXISTS (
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
    INTO v_has_unresolved;

    RETURN NOT COALESCE(v_has_unresolved, false);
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
    v_has_invalid_planned_intent boolean := false;
    v_has_canceled_limit_intent boolean := false;
    v_has_violation boolean := false;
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

    -- Stage 1: Verify planned intent bindings and terminal state before touching orders/fills/reconciliations.
    SELECT
      bool_or(
        risk.entry ->> 'intentId' IS DISTINCT FROM planned.intent_id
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
          AND NOT COALESCE(
            intent.terminal_outcome = 'CANCELED'
            AND intent.order_type = 'LIMIT'
            AND intent.time_in_force IN ('DAY', 'IOC'),
            false
          )
        )
      ),
      bool_or(
        COALESCE(
          intent.terminal_outcome = 'CANCELED'
          AND intent.order_type = 'LIMIT'
          AND intent.time_in_force IN ('DAY', 'IOC'),
          false
        )
      )
    INTO v_has_invalid_planned_intent, v_has_canceled_limit_intent
    FROM jsonb_array_elements_text(v_ordered_intent_ids) WITH ORDINALITY
      AS planned(intent_id, intent_ordinal)
    JOIN jsonb_array_elements(v_delta_risk_bindings) WITH ORDINALITY
      AS risk(entry, risk_ordinal)
      ON risk.risk_ordinal = planned.intent_ordinal
    LEFT JOIN intents AS intent
      ON intent.intent_id = planned.intent_id;

    IF COALESCE(v_has_invalid_planned_intent, true) THEN
      RETURN false;
    END IF;

    -- Stage 2: Verify broker order/fill evidence only when a planned intent is a canceled DAY/IOC limit.
    IF COALESCE(v_has_canceled_limit_intent, false) THEN
      SELECT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(v_ordered_intent_ids) AS planned(intent_id)
        JOIN intents AS intent
          ON intent.intent_id = planned.intent_id
        WHERE intent.terminal_outcome = 'CANCELED'
          AND intent.order_type = 'LIMIT'
          AND intent.time_in_force IN ('DAY', 'IOC')
          AND NOT EXISTS (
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
      INTO v_has_violation;

      IF COALESCE(v_has_violation, true) THEN
        RETURN false;
      END IF;
    END IF;

    -- Stage 3: Reject extra non-protective intents bound to the same decision.
    SELECT EXISTS (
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
    INTO v_has_violation;

    IF COALESCE(v_has_violation, true) THEN
      RETURN false;
    END IF;

    -- Stage 4: Reject unresolved account mutations or unknown orders.
    IF paper_account_has_unresolved_mutation(v_account_id, completion_observed_at) THEN
      RETURN false;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM orders AS unknown_order
      WHERE unknown_order.account_id = v_account_id
        AND unknown_order.intent_id IS NULL
    )
    INTO v_has_violation;

    IF COALESCE(v_has_violation, true) THEN
      RETURN false;
    END IF;

    -- Stage 5: Require an exact reconciliation strictly after the completion cutoff.
    SELECT EXISTS (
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
})
