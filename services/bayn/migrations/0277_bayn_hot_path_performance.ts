import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// High-impact hot-path database optimizations:
// 1. Targeted partial/covering indexes eliminating multi-million-tuple sequential scans on
//    broker_events, broker_activity_events, broker_fee_accrual_matches,
//    native_protection_cancel_commands, native_protection_cancel_receipts, and intents.
// 2. Trigger-maintained pending queue (broker_source_events_pending) eliminating
//    full-table anti-joins on readProjectionBacklog.
// 3. Metadata v2 columns on execution_shadow_decision_metadata (single JSON_TABLE pass)
//    eliminating multi-MB TOAST detoasts on live entry submit risk-context, Jev position
//    management verification, and cycle observability reads, while keeping full fallback
//    to autonomous_cycle_shadow_decisions for pre-0277 rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  // 1. Targeted hot-path indexes.
  yield* sql`CREATE INDEX IF NOT EXISTS broker_events_history_fp_idx
    ON public.broker_events (broker, account_id)
    WHERE event_kind NOT IN ('ACCOUNT', 'POSITION')
      OR (source_event_id NOT LIKE 'account:%' AND source_event_id NOT LIKE 'position:%')`

  yield* sql`CREATE INDEX IF NOT EXISTS broker_events_account_fill_idx
    ON public.broker_events (account_id)
    WHERE event_kind = 'FILL'`

  yield* sql`CREATE INDEX IF NOT EXISTS broker_activity_events_account_recorded_at_idx
    ON public.broker_activity_events (account_id, recorded_at DESC)`

  yield* sql`CREATE INDEX IF NOT EXISTS broker_fee_accrual_matches_account_activity_idx
    ON public.broker_fee_accrual_matches (account_id, activity_id)`

  yield* sql`CREATE INDEX IF NOT EXISTS native_protection_cancel_commands_account_requested_at_idx
    ON public.native_protection_cancel_commands (account_id, requested_at DESC)`

  yield* sql`CREATE INDEX IF NOT EXISTS native_protection_cancel_receipts_account_observed_at_idx
    ON public.native_protection_cancel_receipts (account_id, observed_at DESC)`

  yield* sql`CREATE INDEX IF NOT EXISTS intents_non_terminal_idx
    ON public.intents (account_id, intent_id)
    WHERE state <> 'TERMINAL'`

  // 2. Trigger-maintained unprojected broker source event backlog queue.
  yield* sql`CREATE TABLE IF NOT EXISTS public.broker_source_events_pending (
    account_id text NOT NULL,
    event_id text NOT NULL,
    recorded_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, event_id),
    FOREIGN KEY (account_id, event_id)
      REFERENCES public.broker_source_events (account_id, event_id)
      ON DELETE CASCADE
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS broker_source_events_pending_recorded_at_idx
    ON public.broker_source_events_pending (account_id, recorded_at)`

  yield* sql`CREATE OR REPLACE FUNCTION public.enqueue_pending_broker_source_event()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      INSERT INTO public.broker_source_events_pending (account_id, event_id, recorded_at)
      VALUES (NEW.account_id, NEW.event_id, NEW.recorded_at)
      ON CONFLICT (account_id, event_id) DO NOTHING;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION public.dequeue_pending_broker_source_event()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      DELETE FROM public.broker_source_events_pending
      WHERE account_id = NEW.account_id AND event_id = NEW.event_id;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS enqueue_pending_broker_source_event
    ON public.broker_source_events`
  yield* sql`CREATE TRIGGER enqueue_pending_broker_source_event
    AFTER INSERT ON public.broker_source_events
    FOR EACH ROW EXECUTE FUNCTION public.enqueue_pending_broker_source_event()`

  yield* sql`DROP TRIGGER IF EXISTS dequeue_pending_broker_source_event
    ON public.broker_source_event_projections`
  yield* sql`CREATE TRIGGER dequeue_pending_broker_source_event
    AFTER INSERT ON public.broker_source_event_projections
    FOR EACH ROW EXECUTE FUNCTION public.dequeue_pending_broker_source_event()`

  yield* sql`INSERT INTO public.broker_source_events_pending (account_id, event_id, recorded_at)
    SELECT event.account_id, event.event_id, event.recorded_at
    FROM public.broker_source_events AS event
    WHERE NOT EXISTS (
      SELECT 1 FROM public.broker_source_event_projections AS projection
      WHERE projection.account_id = event.account_id
        AND projection.event_id = event.event_id
    )
    ON CONFLICT (account_id, event_id) DO NOTHING`

  // 3. Extend execution_shadow_decision_metadata (metadata_version = 2) for zero-TOAST reads.
  yield* sql`ALTER TABLE public.execution_shadow_decision_metadata
    ADD COLUMN IF NOT EXISTS metadata_version smallint NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS risk_policy_schema_version text,
    ADD COLUMN IF NOT EXISTS strategy_feature_flags jsonb,
    ADD COLUMN IF NOT EXISTS strategy_exit_policy jsonb,
    ADD COLUMN IF NOT EXISTS strategy_observation_equity_policy_hash text,
    ADD COLUMN IF NOT EXISTS strategy_observation_xenon_filled_symbols jsonb,
    ADD COLUMN IF NOT EXISTS strategy_observation_xenon_history jsonb,
    ADD COLUMN IF NOT EXISTS observability_decision jsonb,
    ADD COLUMN IF NOT EXISTS entry_allocation_facts jsonb`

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
      target_plan_targets,
      metadata_version,
      risk_policy_schema_version,
      strategy_feature_flags,
      strategy_exit_policy,
      strategy_observation_equity_policy_hash,
      strategy_observation_xenon_filled_symbols,
      strategy_observation_xenon_history,
      observability_decision,
      entry_allocation_facts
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
              'decisionIntentId', dr.entry #>> '{evaluation,decision,intentId}',
              'decisionId', dr.entry #>> '{evaluation,decision,decisionId}',
              'outcome', dr.entry #>> '{evaluation,decision,outcome}',
              'referencePriceMicros', dr.entry #>> '{facts,state,referencePriceMicros}'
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
      END,
      2,
      jt.risk_policy_schema_version,
      jt.strategy_feature_flags,
      jt.strategy_exit_policy,
      jt.strategy_observation_equity_policy_hash,
      jt.strategy_observation_xenon_filled_symbols,
      jt.strategy_observation_xenon_history,
      jsonb_build_object(
        'createdAt', to_char(p_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'marketDataObservedAt', jt.market_data_observed_at,
        'barCount', CASE
          WHEN jt.market_data_bar_count ~ '^-?[0-9]+$' THEN jt.market_data_bar_count::integer
          ELSE 0
        END,
        'quoteCount', CASE
          WHEN jt.market_data_quote_count ~ '^-?[0-9]+$' THEN jt.market_data_quote_count::integer
          ELSE 0
        END,
        'tradeCount', CASE
          WHEN jt.market_data_trade_count ~ '^-?[0-9]+$' THEN jt.market_data_trade_count::integer
          ELSE 0
        END,
        'targetPlanStatus', jt.target_plan_status,
        'candidateScreen', CASE
          WHEN jt.sd_schema_version = 'bayn.jev-entry-target.v7'
            AND jsonb_typeof(jt.batch_result_candidates) = 'array'
            AND jsonb_typeof(jt.batch_plan_candidates) = 'array'
          THEN (
            SELECT jsonb_build_object(
              'screenedCount', count(*),
              'requestedSymbols', coalesce(jsonb_agg(candidate->>'symbol' ORDER BY candidate->>'symbol')
                FILTER (WHERE candidate->>'status' = 'REQUESTED'), '[]'::jsonb),
              'excludedSymbols', coalesce(jsonb_object_agg(candidate->>'symbol', candidate->>'reason')
                FILTER (WHERE candidate->>'status' = 'EXCLUDED' AND candidate->>'symbol' IS NOT NULL), '{}'::jsonb),
              'receivedSymbols', (
                SELECT coalesce(jsonb_agg(result->>'symbol' ORDER BY result->>'symbol'), '[]'::jsonb)
                FROM jsonb_array_elements(jt.batch_result_candidates) result
                WHERE result #>> '{receipt,outcome,completion,jev,status}' = 'RECEIVED'
              )
            )
            FROM jsonb_array_elements(jt.batch_plan_candidates) candidate
          )
        END,
        'targetPlanReason', CASE
          WHEN jt.target_plan_status = 'NO_TRADE'
            AND jt.entry_restriction = 'P2_SHADOW_ONLY'
          THEN 'P2_SHADOW_ONLY'
          WHEN jt.target_plan_status = 'NO_TRADE'
            AND jt.sd_schema_version IN (
              'bayn.jev-entry-target.v6', 'bayn.jev-entry-target.v7',
              'bayn.entry-ablation-target.v1', 'bayn.repeated-momentum-target.v1',
              'bayn.intraday-alpha-target.v1', 'bayn.intraday-alpha-target.v2',
              'bayn.intraday-alpha-target.v3', 'bayn.intraday-alpha-target.v4'
            )
            AND jsonb_typeof(jt.entry_plan_rejections) = 'object'
            AND jt.entry_plan_rejections <> '{}'::jsonb
          THEN CASE
            WHEN EXISTS (
              SELECT 1 FROM jsonb_each_text(jt.entry_plan_rejections) reason
              WHERE reason.value IS NULL OR reason.value NOT IN (
                'MODEL_WAIT', 'MODEL_AVOID', 'MODEL_SETUP_UNSUPPORTED',
                'NO_FUNDED_CANDIDATES', 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
              )
            ) THEN NULL
            WHEN EXISTS (
              SELECT 1 FROM jsonb_each_text(jt.entry_plan_rejections) reason
              WHERE reason.value IN (
                'MODEL_WAIT', 'MODEL_AVOID', 'MODEL_SETUP_UNSUPPORTED',
                'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
              )
            ) THEN 'JEV_MODEL_ABSTAINED'
            ELSE 'JEV_NO_FUNDED_CANDIDATES'
          END
          ELSE jt.target_plan_reason
        END,
        'targetCount', (
          SELECT count(*)::integer
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
                THEN jt.target_plan_targets
              ELSE '[]'::jsonb
            END
          ) AS target
          WHERE (target ->> 'currentQuantityAtoms') ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
            AND (target ->> 'targetQuantityAtoms') ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
            AND (target ->> 'currentQuantityAtoms')::numeric <> (target ->> 'targetQuantityAtoms')::numeric
        ),
        'orderedIntentCount', CASE
          WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
            THEN jsonb_array_length(jt.ordered_intent_ids)
          ELSE 0
        END,
        'dispatchable', COALESCE(jt.dispatchable IN ('true'::jsonb, '"true"'::jsonb), false),
        'riskBlockReason', jt.risk_block_reason_0,
        'riskBlockReasonCount', CASE
          WHEN jsonb_typeof(jt.risk_block_reason_codes) = 'array'
            THEN jsonb_array_length(jt.risk_block_reason_codes)
          ELSE 0
        END
      ),
      CASE
        WHEN jt.entry_restriction IS DISTINCT FROM 'P2_SHADOW_ONLY'
          AND jt.planner_input_type = 'object'
          AND jsonb_typeof(planning.positions) = 'array'
        THEN jsonb_build_object(
          'noTrade', coalesce(jt.target_plan_status = 'NO_TRADE', false),
          'positiveTarget', EXISTS (
            SELECT 1
            FROM jsonb_each_text(
              CASE
                WHEN jsonb_typeof(jt.planner_target_weights) = 'object'
                  THEN jt.planner_target_weights
                ELSE '{}'::jsonb
              END
            ) AS weight(symbol, value)
            WHERE weight.value ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
              AND weight.value::numeric > 0
          ),
          'flat', NOT EXISTS (
            SELECT 1
            FROM jsonb_array_elements(planning.positions) AS position
            WHERE (position ->> 'quantityAtoms') ~ '^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
              AND (position ->> 'quantityAtoms')::numeric <> 0
          ),
          'allocationCapitalMicros', jt.planner_allocation_capital_micros,
          'maximumTurnoverMicros', jt.risk_policy_max_daily_traded_notional_micros
        )
        ELSE NULL::jsonb
      END
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        mode text PATH '$.mode',
        dispatchable jsonb PATH '$.dispatchable',
        has_risk_block boolean EXISTS PATH '$.riskBlock',
        target_plan_status text PATH '$.targetPlan.status',
        target_plan_reason text PATH '$.targetPlan.reason',
        account_id text PATH '$.bindings.accountId',
        authority_generation_hash text PATH '$.bindings.authorityGenerationHash',
        strategy_name text PATH '$.bindings.strategyName',
        strategy_decision_hash text PATH '$.bindings.strategyDecisionHash',
        policy_hash text PATH '$.bindings.policyHash',
        market_data_observed_at text PATH '$.bindings.executionMarketData.observedAt',
        market_data_bar_count text PATH '$.bindings.executionMarketData.barCount',
        market_data_quote_count text PATH '$.bindings.executionMarketData.quoteCount',
        market_data_trade_count text PATH '$.bindings.executionMarketData.tradeCount',
        ordered_intent_ids jsonb PATH '$.orderedIntentIds',
        delta_risk jsonb PATH '$.deltaRisk',
        target_plan_targets jsonb PATH '$.targetPlan.targets',
        risk_policy_schema_version text PATH '$.riskPolicy.schemaVersion',
        risk_policy_max_daily_traded_notional_micros text PATH '$.riskPolicy.maxDailyTradedNotionalMicros',
        risk_block_reason_0 text PATH '$.riskBlock.reasonCodes[0]',
        risk_block_reason_codes jsonb PATH '$.riskBlock.reasonCodes',
        planner_input_type text PATH '$.plannerInput.type()',
        entry_restriction text PATH '$.plannerInput.entryRestriction',
        planner_target_weights jsonb PATH '$.plannerInput.targetWeights',
        planner_allocation_capital_micros text PATH '$.plannerInput.allocationCapitalMicros',
        planner_broker_state_type text PATH '$.plannerInput.brokerState.type()',
        planner_broker_state_positions jsonb PATH '$.plannerInput.brokerState.positions',
        sd_schema_version text PATH '$.strategyDecision.schemaVersion',
        sd_phase text PATH '$.strategyDecision.phase',
        strategy_feature_flags jsonb PATH '$.strategyDecision.featureFlags',
        strategy_exit_policy jsonb PATH '$.strategyDecision.exitPolicy',
        strategy_exit_plans jsonb PATH '$.strategyDecision.exitPolicy.plans',
        entry_plan_rejections jsonb PATH '$.strategyDecision.entryPlanRejections',
        batch_plan_candidates jsonb PATH '$.strategyDecision.evidence.batchPlan.candidates',
        batch_result_candidates jsonb PATH '$.strategyDecision.evidence.batchResult.candidates',
        protocol_schema_version text PATH '$.strategyDecision.evidence.observation.protocol.schemaVersion',
        protocol_position_policy text PATH '$.strategyDecision.evidence.observation.protocol.positionPolicy',
        strategy_observation_equity_policy_hash text PATH '$.strategyDecision.evidence.observation.protocol.equityPolicyHash',
        strategy_observation_xenon_filled_symbols jsonb PATH '$.strategyDecision.evidence.observation.xenonFilledSymbols',
        strategy_observation_xenon_history jsonb PATH '$.strategyDecision.evidence.observation.xenonHistory',
        sd_observation_portfolio_purpose text PATH '$.strategyDecision.evidence.observation.portfolio.purpose',
        sd_observation_broker_state_positions jsonb PATH '$.strategyDecision.evidence.observation.portfolio.brokerState.positions'
      )
    ) AS jt
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN jt.planner_broker_state_type IS NOT NULL
          THEN jt.planner_broker_state_positions
        WHEN jt.sd_observation_portfolio_purpose = 'ENTRY'
          THEN jt.sd_observation_broker_state_positions
      END AS positions
    ) AS planning
    ON CONFLICT (cycle_id, decision_hash) DO NOTHING
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_shadow_decision_metadata(text, text, text, timestamptz, jsonb) FROM PUBLIC`
})
