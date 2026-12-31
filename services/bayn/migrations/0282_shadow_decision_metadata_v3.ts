import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Extend execution_shadow_decision_metadata (metadata_version = 3) with:
// 1. Precomputed document_digest (SHA-256 of UTF-8 jsonb::text) and document_bytes
//    to eliminate in-SQL TOAST detoast + SHA-256 hashing on selectDecisionDocuments reads.
// 2. Remaining binding/target columns and authority_generation_hash index to eliminate
//    TOAST detoasting on blocked-cycle terminalization and generation settlement queries.
// Keeps full fallback to autonomous_cycle_shadow_decisions for pre-0282 rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`ALTER TABLE public.execution_shadow_decision_metadata
    ADD COLUMN IF NOT EXISTS document_digest text,
    ADD COLUMN IF NOT EXISTS document_bytes integer,
    ADD COLUMN IF NOT EXISTS bindings_cycle_id text,
    ADD COLUMN IF NOT EXISTS bindings_qualification_run_id text,
    ADD COLUMN IF NOT EXISTS bindings_strategy_protocol_hash text,
    ADD COLUMN IF NOT EXISTS bindings_snapshot_id text,
    ADD COLUMN IF NOT EXISTS submission_cutoff_at timestamptz,
    ADD COLUMN IF NOT EXISTS target_plan_intent_targets_empty boolean`

  yield* sql`CREATE INDEX IF NOT EXISTS execution_shadow_decision_metadata_authority_gen_idx
    ON public.execution_shadow_decision_metadata (authority_generation_hash, cycle_id, decision_hash)
    WHERE authority_generation_hash IS NOT NULL`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_shadow_decision_metadata(
    p_cycle_id text,
    p_decision_hash text,
    p_schema_version text,
    p_created_at timestamptz,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_utf8_bytes bytea;
    v_digest text;
    v_bytes integer;
  BEGIN
    v_utf8_bytes := pg_catalog.convert_to(p_doc::text, 'UTF8');
    v_digest := pg_catalog.encode(pg_catalog.sha256(v_utf8_bytes), 'hex');
    v_bytes := pg_catalog.octet_length(v_utf8_bytes)::integer;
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
      entry_allocation_facts,
      document_digest,
      document_bytes,
      bindings_cycle_id,
      bindings_qualification_run_id,
      bindings_strategy_protocol_hash,
      bindings_snapshot_id,
      submission_cutoff_at,
      target_plan_intent_targets_empty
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
      3,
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
      END,
      v_digest,
      v_bytes,
      jt.bindings_cycle_id,
      jt.bindings_qualification_run_id,
      jt.bindings_strategy_protocol_hash,
      jt.bindings_snapshot_id,
      CASE
        WHEN jt.submission_cutoff_at_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
          THEN jt.submission_cutoff_at_text::timestamptz
        ELSE NULL::timestamptz
      END,
      CASE
        WHEN jt.target_plan_intent_targets IS NOT NULL
          THEN jt.target_plan_intent_targets = '[]'::jsonb
        ELSE NULL::boolean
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
        target_plan_intent_targets jsonb PATH '$.targetPlan.intentTargets',
        account_id text PATH '$.bindings.accountId',
        authority_generation_hash text PATH '$.bindings.authorityGenerationHash',
        strategy_name text PATH '$.bindings.strategyName',
        strategy_decision_hash text PATH '$.bindings.strategyDecisionHash',
        policy_hash text PATH '$.bindings.policyHash',
        bindings_cycle_id text PATH '$.bindings.cycleId',
        bindings_qualification_run_id text PATH '$.bindings.qualificationRunId',
        bindings_strategy_protocol_hash text PATH '$.bindings.strategyProtocolHash',
        bindings_snapshot_id text PATH '$.bindings.snapshotId',
        submission_cutoff_at_text text PATH '$.submissionCutoffAt',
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
    ON CONFLICT (cycle_id, decision_hash) DO NOTHING;
  END
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_shadow_decision_metadata(text, text, text, timestamptz, jsonb) FROM PUBLIC`
})
