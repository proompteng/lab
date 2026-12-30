import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Eliminate repeated multi-megabyte TOAST detoasts on autonomous_cycle_shadow_decisions,
// autonomous_cycle_paper_closures, autonomous_cycle_paper_close_replans, and
// protection_release_close_plans during close binding, deferred commit deadline checks,
// submit admission triggers, and protection submit revalidation.
// Keeps full fallback to the base tables for pre-0276 rows and pg_temp integration fixtures.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // 1. Metadata-only extension of execution_shadow_decision_metadata (zero backfill).
  yield* sql`ALTER TABLE public.execution_shadow_decision_metadata
    ADD COLUMN IF NOT EXISTS strategy_exit_policy jsonb,
    ADD COLUMN IF NOT EXISTS strategy_feature_flags jsonb,
    ADD COLUMN IF NOT EXISTS strategy_xenon_history jsonb,
    ADD COLUMN IF NOT EXISTS protocol_equity_policy_hash text`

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
      strategy_exit_policy,
      strategy_feature_flags,
      strategy_xenon_history,
      protocol_equity_policy_hash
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
      END,
      jt.strategy_exit_policy,
      jt.strategy_feature_flags,
      jt.strategy_xenon_history,
      jt.protocol_equity_policy_hash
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
        strategy_exit_plans jsonb PATH '$.strategyDecision.exitPolicy.plans',
        strategy_exit_policy jsonb PATH '$.strategyDecision.exitPolicy',
        strategy_feature_flags jsonb PATH '$.strategyDecision.featureFlags',
        strategy_xenon_history jsonb PATH '$.strategyDecision.evidence.observation.xenonHistory',
        protocol_equity_policy_hash text PATH '$.strategyDecision.evidence.observation.protocol.equityPolicyHash'
      )
    ) AS jt
    ON CONFLICT (cycle_id, decision_hash) DO NOTHING
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_shadow_decision_metadata(text, text, text, timestamptz, jsonb) FROM PUBLIC`

  // 2. Append-only metadata tables for close bindings, replans, and staged protection close plans.
  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_cycle_closure_metadata (
    cycle_id text PRIMARY KEY
      REFERENCES public.autonomous_cycle_paper_closures (cycle_id)
      ON DELETE RESTRICT,
    content_hash text NOT NULL,
    close_decision_hash text NOT NULL,
    entry_decision_hash text,
    document_digest text NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    document_created_at timestamptz,
    account_id text,
    authority_generation_hash text,
    strategy_decision_hash text,
    policy_hash text,
    ordered_intent_ids jsonb NOT NULL,
    target_plan_targets jsonb NOT NULL,
    strategy_decision_schema_version text,
    strategy_commit_deadline_at timestamptz,
    protection_proof_id text,
    protection_checked_at timestamptz,
    protection_close jsonb,
    maximum_input_age_ms bigint,
    first_delta_risk_decision_id text,
    first_delta_risk_input_hash text,
    first_delta_risk_decided_at timestamptz,
    first_delta_risk_expires_at timestamptz
  )`

  yield* sql`DROP TRIGGER IF EXISTS execution_cycle_closure_metadata_append_only
    ON public.execution_cycle_closure_metadata`
  yield* sql`CREATE TRIGGER execution_cycle_closure_metadata_append_only
    BEFORE UPDATE OR DELETE ON public.execution_cycle_closure_metadata
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`DROP TRIGGER IF EXISTS execution_cycle_closure_metadata_no_truncate
    ON public.execution_cycle_closure_metadata`
  yield* sql`CREATE TRIGGER execution_cycle_closure_metadata_no_truncate
    BEFORE TRUNCATE ON public.execution_cycle_closure_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`

  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_cycle_close_replan_metadata (
    content_hash text PRIMARY KEY
      REFERENCES public.autonomous_cycle_paper_close_replans (content_hash)
      ON DELETE RESTRICT,
    cycle_id text NOT NULL,
    close_decision_hash text NOT NULL,
    entry_decision_hash text,
    document_digest text NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    document_created_at timestamptz,
    account_id text,
    authority_generation_hash text,
    strategy_decision_hash text,
    policy_hash text,
    ordered_intent_ids jsonb NOT NULL,
    target_plan_targets jsonb NOT NULL
  )`
  yield* sql`CREATE INDEX IF NOT EXISTS execution_cycle_close_replan_metadata_cycle_id_idx
    ON public.execution_cycle_close_replan_metadata (cycle_id)`

  yield* sql`DROP TRIGGER IF EXISTS execution_cycle_close_replan_metadata_append_only
    ON public.execution_cycle_close_replan_metadata`
  yield* sql`CREATE TRIGGER execution_cycle_close_replan_metadata_append_only
    BEFORE UPDATE OR DELETE ON public.execution_cycle_close_replan_metadata
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`DROP TRIGGER IF EXISTS execution_cycle_close_replan_metadata_no_truncate
    ON public.execution_cycle_close_replan_metadata`
  yield* sql`CREATE TRIGGER execution_cycle_close_replan_metadata_no_truncate
    BEFORE TRUNCATE ON public.execution_cycle_close_replan_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`

  yield* sql`CREATE TABLE IF NOT EXISTS public.protection_release_close_plan_metadata (
    proof_id text PRIMARY KEY
      REFERENCES public.protection_release_close_plans (proof_id)
      ON DELETE RESTRICT,
    cycle_id text NOT NULL,
    content_hash text,
    close_decision_hash text,
    document_digest text NOT NULL,
    created_at timestamptz,
    account_id text,
    authority_generation_hash text,
    strategy_decision_hash text,
    policy_hash text,
    ordered_intent_ids jsonb NOT NULL,
    first_delta_risk_decision_id text,
    first_delta_risk_input_hash text,
    first_delta_risk_decided_at timestamptz,
    first_delta_risk_expires_at timestamptz
  )`

  yield* sql`DROP TRIGGER IF EXISTS protection_release_close_plan_metadata_append_only
    ON public.protection_release_close_plan_metadata`
  yield* sql`CREATE TRIGGER protection_release_close_plan_metadata_append_only
    BEFORE UPDATE OR DELETE ON public.protection_release_close_plan_metadata
    FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`DROP TRIGGER IF EXISTS protection_release_close_plan_metadata_no_truncate
    ON public.protection_release_close_plan_metadata`
  yield* sql`CREATE TRIGGER protection_release_close_plan_metadata_no_truncate
    BEFORE TRUNCATE ON public.protection_release_close_plan_metadata
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`

  // 3. Single-pass JSON_TABLE projection helpers + AFTER INSERT triggers.
  // Trigger names start with `a_` so they fire alphabetically BEFORE
  // `autonomous_cycle_paper_closures_reference_targets` and `autonomous_cycle_paper_closures_system_evidence`.
  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_cycle_closure_metadata(
    p_cycle_id text,
    p_content_hash text,
    p_close_decision_hash text,
    p_created_at timestamptz,
    p_expires_at timestamptz,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
  BEGIN
    v_digest := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_doc::text, 'UTF8')), 'hex');
    INSERT INTO public.execution_cycle_closure_metadata (
      cycle_id,
      content_hash,
      close_decision_hash,
      entry_decision_hash,
      document_digest,
      created_at,
      expires_at,
      document_created_at,
      account_id,
      authority_generation_hash,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      target_plan_targets,
      strategy_decision_schema_version,
      strategy_commit_deadline_at,
      protection_proof_id,
      protection_checked_at,
      protection_close,
      maximum_input_age_ms,
      first_delta_risk_decision_id,
      first_delta_risk_input_hash,
      first_delta_risk_decided_at,
      first_delta_risk_expires_at
    )
    SELECT
      p_cycle_id,
      p_content_hash,
      p_close_decision_hash,
      jt.entry_decision_hash,
      v_digest,
      p_created_at,
      p_expires_at,
      jt.document_created_at::timestamptz,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      CASE
        WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
          THEN jt.target_plan_targets
        ELSE '[]'::jsonb
      END,
      jt.sd_schema_version,
      jt.sd_commit_deadline_at::timestamptz,
      jt.protection_proof_id,
      jt.protection_checked_at::timestamptz,
      jt.protection_close,
      jt.maximum_input_age_ms,
      jt.first_delta_risk_decision_id,
      jt.first_delta_risk_input_hash,
      jt.first_delta_risk_decided_at::timestamptz,
      jt.first_delta_risk_expires_at::timestamptz
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        entry_decision_hash text PATH '$.entryDecisionHash',
        document_created_at text PATH '$.document.createdAt',
        account_id text PATH '$.document.bindings.accountId',
        authority_generation_hash text PATH '$.document.bindings.authorityGenerationHash',
        strategy_decision_hash text PATH '$.document.bindings.strategyDecisionHash',
        policy_hash text PATH '$.document.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.document.orderedIntentIds',
        target_plan_targets jsonb PATH '$.document.targetPlan.targets',
        sd_schema_version text PATH '$.document.strategyDecision.schemaVersion',
        sd_commit_deadline_at text PATH '$.document.strategyDecision.commitDeadlineAt',
        protection_proof_id text PATH '$.document.plannerInput.protectionClose.proofId',
        protection_checked_at text PATH '$.document.plannerInput.protectionClose.checkedAt',
        protection_close jsonb PATH '$.document.plannerInput.protectionClose',
        maximum_input_age_ms bigint PATH '$.document.plannerInput.maximumInputAgeMs',
        first_delta_risk_decision_id text PATH '$.document.deltaRisk[0].evaluation.decision.decisionId',
        first_delta_risk_input_hash text PATH '$.document.deltaRisk[0].evaluation.decision.inputHash',
        first_delta_risk_decided_at text PATH '$.document.deltaRisk[0].evaluation.decision.decidedAt',
        first_delta_risk_expires_at text PATH '$.document.deltaRisk[0].evaluation.decision.expiresAt'
      )
    ) AS jt
    ON CONFLICT (cycle_id) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_cycle_closure_metadata(text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_execution_cycle_closure_metadata()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  BEGIN
    PERFORM public.insert_execution_cycle_closure_metadata(
      NEW.cycle_id,
      NEW.content_hash,
      NEW.close_decision_hash,
      NEW.created_at,
      NEW.expires_at,
      NEW.document
    );
    RETURN NEW;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.project_execution_cycle_closure_metadata() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS a_autonomous_cycle_paper_closures_metadata
    ON public.autonomous_cycle_paper_closures`
  yield* sql`CREATE TRIGGER a_autonomous_cycle_paper_closures_metadata
    AFTER INSERT ON public.autonomous_cycle_paper_closures
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_cycle_closure_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_execution_cycle_close_replan_metadata(
    p_content_hash text,
    p_cycle_id text,
    p_close_decision_hash text,
    p_created_at timestamptz,
    p_expires_at timestamptz,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
  BEGIN
    v_digest := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_doc::text, 'UTF8')), 'hex');
    INSERT INTO public.execution_cycle_close_replan_metadata (
      content_hash,
      cycle_id,
      close_decision_hash,
      entry_decision_hash,
      document_digest,
      created_at,
      expires_at,
      document_created_at,
      account_id,
      authority_generation_hash,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      target_plan_targets
    )
    SELECT
      p_content_hash,
      p_cycle_id,
      p_close_decision_hash,
      jt.entry_decision_hash,
      v_digest,
      p_created_at,
      p_expires_at,
      jt.document_created_at::timestamptz,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      CASE
        WHEN jsonb_typeof(jt.target_plan_targets) = 'array'
          THEN jt.target_plan_targets
        ELSE '[]'::jsonb
      END
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        entry_decision_hash text PATH '$.entryDecisionHash',
        document_created_at text PATH '$.document.createdAt',
        account_id text PATH '$.document.bindings.accountId',
        authority_generation_hash text PATH '$.document.bindings.authorityGenerationHash',
        strategy_decision_hash text PATH '$.document.bindings.strategyDecisionHash',
        policy_hash text PATH '$.document.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.document.orderedIntentIds',
        target_plan_targets jsonb PATH '$.document.targetPlan.targets'
      )
    ) AS jt
    ON CONFLICT (content_hash) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_execution_cycle_close_replan_metadata(text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_execution_cycle_close_replan_metadata()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  BEGIN
    PERFORM public.insert_execution_cycle_close_replan_metadata(
      NEW.content_hash,
      NEW.cycle_id,
      NEW.close_decision_hash,
      NEW.created_at,
      NEW.expires_at,
      NEW.document
    );
    RETURN NEW;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.project_execution_cycle_close_replan_metadata() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS a_autonomous_cycle_paper_close_replans_metadata
    ON public.autonomous_cycle_paper_close_replans`
  yield* sql`CREATE TRIGGER a_autonomous_cycle_paper_close_replans_metadata
    AFTER INSERT ON public.autonomous_cycle_paper_close_replans
    FOR EACH ROW EXECUTE FUNCTION public.project_execution_cycle_close_replan_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION public.insert_protection_release_close_plan_metadata(
    p_proof_id text,
    p_cycle_id text,
    p_doc jsonb
  ) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    v_digest text;
  BEGIN
    v_digest := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_doc::text, 'UTF8')), 'hex');
    INSERT INTO public.protection_release_close_plan_metadata (
      proof_id,
      cycle_id,
      content_hash,
      close_decision_hash,
      document_digest,
      created_at,
      account_id,
      authority_generation_hash,
      strategy_decision_hash,
      policy_hash,
      ordered_intent_ids,
      first_delta_risk_decision_id,
      first_delta_risk_input_hash,
      first_delta_risk_decided_at,
      first_delta_risk_expires_at
    )
    SELECT
      p_proof_id,
      p_cycle_id,
      jt.content_hash,
      jt.close_decision_hash,
      v_digest,
      jt.created_at::timestamptz,
      jt.account_id,
      jt.authority_generation_hash,
      jt.strategy_decision_hash,
      jt.policy_hash,
      CASE
        WHEN jsonb_typeof(jt.ordered_intent_ids) = 'array'
          THEN jt.ordered_intent_ids
        ELSE '[]'::jsonb
      END,
      jt.first_delta_risk_decision_id,
      jt.first_delta_risk_input_hash,
      jt.first_delta_risk_decided_at::timestamptz,
      jt.first_delta_risk_expires_at::timestamptz
    FROM JSON_TABLE(
      p_doc,
      '$'
      COLUMNS (
        content_hash text PATH '$.contentHash',
        close_decision_hash text PATH '$.document.contentHash',
        created_at text PATH '$.createdAt',
        account_id text PATH '$.document.bindings.accountId',
        authority_generation_hash text PATH '$.document.bindings.authorityGenerationHash',
        strategy_decision_hash text PATH '$.document.bindings.strategyDecisionHash',
        policy_hash text PATH '$.document.bindings.policyHash',
        ordered_intent_ids jsonb PATH '$.document.orderedIntentIds',
        first_delta_risk_decision_id text PATH '$.document.deltaRisk[0].evaluation.decision.decisionId',
        first_delta_risk_input_hash text PATH '$.document.deltaRisk[0].evaluation.decision.inputHash',
        first_delta_risk_decided_at text PATH '$.document.deltaRisk[0].evaluation.decision.decidedAt',
        first_delta_risk_expires_at text PATH '$.document.deltaRisk[0].evaluation.decision.expiresAt'
      )
    ) AS jt
    ON CONFLICT (proof_id) DO NOTHING;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.insert_protection_release_close_plan_metadata(text, text, jsonb) FROM PUBLIC`

  yield* sql`CREATE OR REPLACE FUNCTION public.project_protection_release_close_plan_metadata()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  BEGIN
    PERFORM public.insert_protection_release_close_plan_metadata(
      NEW.proof_id,
      NEW.cycle_id,
      NEW.document
    );
    RETURN NEW;
  END
  $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.project_protection_release_close_plan_metadata() FROM PUBLIC`

  yield* sql`DROP TRIGGER IF EXISTS a_protection_release_close_plans_metadata
    ON public.protection_release_close_plans`
  yield* sql`CREATE TRIGGER a_protection_release_close_plans_metadata
    AFTER INSERT ON public.protection_release_close_plans
    FOR EACH ROW EXECUTE FUNCTION public.project_protection_release_close_plan_metadata()`

  // 4. Update all 5 hot-path trigger functions to read metadata first with exact pre-0276 fallbacks.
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
      SELECT m.ordered_intent_ids, m.target_plan_targets
      INTO v_ordered_intent_ids, v_target_plan_targets
      FROM public.execution_cycle_closure_metadata AS m
      WHERE m.cycle_id = NEW.cycle_id;

      IF FOUND AND v_target_plan_targets IS NOT NULL THEN
        INSERT INTO public.execution_decision_reference_targets (
          source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
          min_reference_price_micros, max_reference_price_micros
        )
        SELECT
          'PAPER_CLOSURE',
          NEW.cycle_id,
          NEW.cycle_id,
          NEW.close_decision_hash,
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
          'PAPER_CLOSURE', NEW.cycle_id, NEW.cycle_id, NEW.close_decision_hash, NEW.document -> 'document'
        );
      END IF;
    ELSIF TG_TABLE_NAME = 'autonomous_cycle_paper_close_replans' THEN
      SELECT m.ordered_intent_ids, m.target_plan_targets
      INTO v_ordered_intent_ids, v_target_plan_targets
      FROM public.execution_cycle_close_replan_metadata AS m
      WHERE m.content_hash = NEW.content_hash;

      IF FOUND AND v_target_plan_targets IS NOT NULL THEN
        INSERT INTO public.execution_decision_reference_targets (
          source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
          min_reference_price_micros, max_reference_price_micros
        )
        SELECT
          'PAPER_CLOSE_REPLAN',
          NEW.content_hash,
          NEW.cycle_id,
          NEW.close_decision_hash,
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
          'PAPER_CLOSE_REPLAN', NEW.content_hash, NEW.cycle_id, NEW.close_decision_hash, NEW.document -> 'document'
        );
      END IF;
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
        IF EXISTS (
          SELECT 1
          FROM public.execution_shadow_decision_metadata AS m
          WHERE m.cycle_id = v_cycle_id
            AND m.decision_hash = NEW.decision_id
            AND m.target_plan_targets IS NOT NULL
        ) THEN
          INSERT INTO public.execution_decision_reference_targets (
            source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
            min_reference_price_micros, max_reference_price_micros
          )
          SELECT
            'SHADOW_DECISION', m.cycle_id, m.cycle_id, m.decision_hash,
            ord.elem #>> '{}' AS intent_id,
            targets.target ->> 'symbol' AS symbol,
            min((targets.target ->> 'referencePriceMicros')::numeric(39, 0)),
            max((targets.target ->> 'referencePriceMicros')::numeric(39, 0))
          FROM public.execution_shadow_decision_metadata AS m
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.ordered_intent_ids) = 'array'
              THEN m.ordered_intent_ids ELSE '[]'::jsonb END
          ) AS ord(elem)
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.target_plan_targets) = 'array'
              THEN m.target_plan_targets ELSE '[]'::jsonb END
          ) AS targets(target)
          WHERE m.cycle_id = v_cycle_id
            AND m.decision_hash = NEW.decision_id
            AND jsonb_typeof(ord.elem) = 'string'
            AND targets.target ->> 'symbol' IS NOT NULL
            AND targets.target ->> 'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
          GROUP BY m.cycle_id, m.decision_hash, ord.elem #>> '{}', targets.target ->> 'symbol'
          ON CONFLICT (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol) DO NOTHING;
        ELSE
          PERFORM public.insert_execution_decision_reference_targets(
            'SHADOW_DECISION', d.cycle_id, d.cycle_id, d.decision_hash, d.document
          )
          FROM public.autonomous_cycle_shadow_decisions AS d
          WHERE d.cycle_id = v_cycle_id AND d.decision_hash = NEW.decision_id;
        END IF;

        IF EXISTS (
          SELECT 1
          FROM public.execution_cycle_closure_metadata AS m
          WHERE m.cycle_id = v_cycle_id
            AND m.close_decision_hash = NEW.decision_id
            AND m.target_plan_targets IS NOT NULL
        ) THEN
          INSERT INTO public.execution_decision_reference_targets (
            source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
            min_reference_price_micros, max_reference_price_micros
          )
          SELECT
            'PAPER_CLOSURE', m.cycle_id, m.cycle_id, m.close_decision_hash,
            ord.elem #>> '{}' AS intent_id,
            targets.target ->> 'symbol' AS symbol,
            min((targets.target ->> 'referencePriceMicros')::numeric(39, 0)),
            max((targets.target ->> 'referencePriceMicros')::numeric(39, 0))
          FROM public.execution_cycle_closure_metadata AS m
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.ordered_intent_ids) = 'array'
              THEN m.ordered_intent_ids ELSE '[]'::jsonb END
          ) AS ord(elem)
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.target_plan_targets) = 'array'
              THEN m.target_plan_targets ELSE '[]'::jsonb END
          ) AS targets(target)
          WHERE m.cycle_id = v_cycle_id
            AND m.close_decision_hash = NEW.decision_id
            AND jsonb_typeof(ord.elem) = 'string'
            AND targets.target ->> 'symbol' IS NOT NULL
            AND targets.target ->> 'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
          GROUP BY m.cycle_id, m.close_decision_hash, ord.elem #>> '{}', targets.target ->> 'symbol'
          ON CONFLICT (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol) DO NOTHING;
        ELSE
          PERFORM public.insert_execution_decision_reference_targets(
            'PAPER_CLOSURE', c.cycle_id, c.cycle_id, c.close_decision_hash, c.document -> 'document'
          )
          FROM public.autonomous_cycle_paper_closures AS c
          WHERE c.cycle_id = v_cycle_id AND c.close_decision_hash = NEW.decision_id;
        END IF;

        IF EXISTS (
          SELECT 1
          FROM public.execution_cycle_close_replan_metadata AS m
          WHERE m.cycle_id = v_cycle_id
            AND m.close_decision_hash = NEW.decision_id
            AND m.target_plan_targets IS NOT NULL
        ) THEN
          INSERT INTO public.execution_decision_reference_targets (
            source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol,
            min_reference_price_micros, max_reference_price_micros
          )
          SELECT
            'PAPER_CLOSE_REPLAN', m.content_hash, m.cycle_id, m.close_decision_hash,
            ord.elem #>> '{}' AS intent_id,
            targets.target ->> 'symbol' AS symbol,
            min((targets.target ->> 'referencePriceMicros')::numeric(39, 0)),
            max((targets.target ->> 'referencePriceMicros')::numeric(39, 0))
          FROM public.execution_cycle_close_replan_metadata AS m
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.ordered_intent_ids) = 'array'
              THEN m.ordered_intent_ids ELSE '[]'::jsonb END
          ) AS ord(elem)
          CROSS JOIN jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.target_plan_targets) = 'array'
              THEN m.target_plan_targets ELSE '[]'::jsonb END
          ) AS targets(target)
          WHERE m.cycle_id = v_cycle_id
            AND m.close_decision_hash = NEW.decision_id
            AND jsonb_typeof(ord.elem) = 'string'
            AND targets.target ->> 'symbol' IS NOT NULL
            AND targets.target ->> 'referencePriceMicros' ~ '^[1-9][0-9]{0,38}$'
          GROUP BY m.content_hash, m.cycle_id, m.close_decision_hash, ord.elem #>> '{}', targets.target ->> 'symbol'
          ON CONFLICT (source_kind, source_row_key, cycle_id, decision_hash, intent_id, symbol) DO NOTHING;
        ELSE
          PERFORM public.insert_execution_decision_reference_targets(
            'PAPER_CLOSE_REPLAN', r.content_hash, r.cycle_id, r.close_decision_hash, r.document -> 'document'
          )
          FROM public.autonomous_cycle_paper_close_replans AS r
          WHERE r.cycle_id = v_cycle_id AND r.close_decision_hash = NEW.decision_id;
        END IF;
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
      WHEN 'autonomous_cycle_paper_closures' THEN
        s_kind := 'DECISION';
        SELECT m.close_decision_hash, m.document_created_at, m.authority_generation_hash
          INTO s_hash, s_at, s_generation
          FROM public.execution_cycle_closure_metadata AS m
          WHERE m.cycle_id = NEW.cycle_id;
        IF NOT FOUND THEN
          s_document := NEW.document->'document';
          s_hash := s_document->>'contentHash';
          s_at := (s_document->>'createdAt')::timestamptz;
          s_generation := s_document #>> '{bindings,authorityGenerationHash}';
        END IF;
        SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
      WHEN 'autonomous_cycle_paper_close_replans' THEN
        s_kind := 'DECISION';
        SELECT m.close_decision_hash, m.document_created_at, m.authority_generation_hash
          INTO s_hash, s_at, s_generation
          FROM public.execution_cycle_close_replan_metadata AS m
          WHERE m.content_hash = NEW.content_hash;
        IF NOT FOUND THEN
          s_document := NEW.document->'document';
          s_hash := s_document->>'contentHash';
          s_at := (s_document->>'createdAt')::timestamptz;
          s_generation := s_document #>> '{bindings,authorityGenerationHash}';
        END IF;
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

  yield* sql`CREATE OR REPLACE FUNCTION enforce_jev_exit_commit_deadline() RETURNS trigger LANGUAGE plpgsql AS $function$
  DECLARE
    v_schema_version text;
    v_account_id text;
    checked_at timestamptz;
    deadline_at timestamptz;
    v_proof_id text;
    v_max_input_age_ms bigint;
    v_meta_checked_at timestamptz;
    v_release_checked_at timestamptz;
    v_max_quote_age_ms bigint;
  BEGIN
    SELECT
      m.strategy_decision_schema_version,
      m.account_id,
      m.strategy_commit_deadline_at,
      m.protection_proof_id,
      m.maximum_input_age_ms,
      m.protection_checked_at
    INTO
      v_schema_version,
      v_account_id,
      deadline_at,
      v_proof_id,
      v_max_input_age_ms,
      v_meta_checked_at
    FROM public.execution_cycle_closure_metadata AS m
    WHERE m.cycle_id = NEW.cycle_id;

    IF NOT FOUND THEN
      v_schema_version := NEW.document #>> '{document,strategyDecision,schemaVersion}';
      v_account_id := NEW.document #>> '{document,bindings,accountId}';
      deadline_at := (NEW.document #>> '{document,strategyDecision,commitDeadlineAt}')::timestamptz;
      v_proof_id := NEW.document #>> '{document,plannerInput,protectionClose,proofId}';
      IF v_proof_id IS NOT NULL THEN
        v_max_input_age_ms := (NEW.document #>> '{document,plannerInput,maximumInputAgeMs}')::bigint;
        v_meta_checked_at := (NEW.document #>> '{document,plannerInput,protectionClose,checkedAt}')::timestamptz;
      END IF;
    END IF;

    IF v_schema_version IN (
      'bayn.jev-exit-target.v1',
      'bayn.jev-exit-target.v2',
      'bayn.jev-exit-target.v3',
      'bayn.jev-exit-target.v4'
    ) THEN
      RAISE EXCEPTION 'retired Jev exit-target contract' USING ERRCODE = '23514';
    ELSIF v_schema_version = 'bayn.jev-exit-target.v5' THEN
      checked_at := execution_account_commit_now(v_account_id);
      IF v_proof_id IS NOT NULL THEN
        SELECT
          (proof.evidence #>> '{readback,checkedAt}')::timestamptz,
          (cmd.exit_target #>> '{evidence,protocol,maximumQuoteAgeMs}')::bigint
        INTO
          v_release_checked_at,
          v_max_quote_age_ms
        FROM protection_release_proofs AS proof
        JOIN native_protection_cancel_commands AS cmd
          USING (intent_id, broker_order_id, requested_at)
        WHERE proof.proof_id = v_proof_id
          AND proof.evidence ->> 'cycleId' = NEW.cycle_id
          AND proof.evidence #>> '{readback,command,accountId}' = v_account_id
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz = v_meta_checked_at
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            >= (cmd.exit_target ->> 'observedAt')::timestamptz
          AND NEW.created_at >= (proof.evidence #>> '{readback,checkedAt}')::timestamptz
          AND proof.requested_at < (cmd.exit_target ->> 'commitDeadlineAt')::timestamptz
          AND v_max_input_age_ms IS NOT NULL
          AND v_max_input_age_ms > 0
          AND checked_at >= (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
          AND checked_at < (proof.evidence #>> '{readback,root,evidence,observedAt}')::timestamptz
            + v_max_input_age_ms * interval '1 millisecond'
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            >= (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
          AND (proof.evidence #>> '{readback,checkedAt}')::timestamptz
            < (proof.evidence #>> '{readback,acceptedAt}')::timestamptz
            + v_max_input_age_ms * interval '1 millisecond'
          AND cmd.exit_target = NEW.document #> '{document,strategyDecision}';
        IF v_release_checked_at IS NULL OR v_max_quote_age_ms IS NULL OR v_max_quote_age_ms <= 0 THEN
          RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
        END IF;
        deadline_at := GREATEST(deadline_at, v_release_checked_at + v_max_quote_age_ms * interval '1 millisecond');
      END IF;
      IF deadline_at IS NULL OR checked_at < NEW.created_at OR checked_at >= deadline_at THEN
        RAISE EXCEPTION 'initial Jev exit evidence expired before transaction commitment' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END
  $function$`

  yield* sql`CREATE OR REPLACE FUNCTION public.retain_submission_decision_admission()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $function$
  DECLARE
    target intents;
    has_shadow_meta boolean := false;
    has_closure_row boolean := false;
    has_closure_meta boolean := false;
    replan_count bigint := 0;
    replan_meta_count bigint := 0;
  BEGIN
    IF NEW.event_type <> 'SUBMIT_STARTED' THEN RETURN NEW; END IF;
    SELECT * INTO STRICT target FROM intents WHERE intent_id = NEW.intent_id;

    -- 1. Shadow decision source (metadata fast path avoids TOAST reads).
    SELECT EXISTS (
      SELECT 1
      FROM public.execution_shadow_decision_metadata AS meta
      JOIN autonomous_cycles AS cycle
        ON cycle.cycle_id = meta.cycle_id AND cycle.decision_hash = meta.decision_hash
      WHERE meta.cycle_id = target.cycle_id
    ) INTO has_shadow_meta;

    IF has_shadow_meta THEN
      INSERT INTO execution_decision_admissions(event_id, decision_id)
        SELECT NEW.event_id, meta.decision_hash
        FROM public.execution_shadow_decision_metadata AS meta
        JOIN autonomous_cycle_shadow_decisions AS shadow
          ON shadow.cycle_id = meta.cycle_id AND shadow.decision_hash = meta.decision_hash
        JOIN autonomous_cycles AS cycle
          ON cycle.cycle_id = shadow.cycle_id AND cycle.decision_hash = shadow.decision_hash
        WHERE meta.cycle_id = target.cycle_id
          AND (meta.ordered_intent_ids ? NEW.intent_id OR (
              target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
              AND target.protection->>'entryDecisionHash' = meta.decision_hash
              AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                AND system_evidence_source_committed(risk.xmin))))
          AND meta.account_id = target.account_id
          AND meta.authority_generation_hash = target.authority_generation_hash
          AND meta.strategy_decision_hash = target.decision_hash
          AND meta.policy_hash = target.policy_hash
          AND meta.created_at <= NEW.occurred_at
          AND system_evidence_source_committed(shadow.xmin)
        ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO execution_decision_admissions(event_id, decision_id)
        SELECT NEW.event_id, shadow.document->>'contentHash'
        FROM autonomous_cycle_shadow_decisions AS shadow
        JOIN autonomous_cycles AS cycle
          ON cycle.cycle_id = shadow.cycle_id AND cycle.decision_hash = shadow.decision_hash
        WHERE shadow.cycle_id = target.cycle_id
          AND (shadow.document->'orderedIntentIds' ? NEW.intent_id OR (
              target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
              AND target.protection->>'entryDecisionHash' = shadow.document->>'contentHash'
              AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                AND system_evidence_source_committed(risk.xmin))))
          AND shadow.document #>> '{bindings,accountId}' = target.account_id
          AND shadow.document #>> '{bindings,authorityGenerationHash}' = target.authority_generation_hash
          AND shadow.document #>> '{bindings,strategyDecisionHash}' = target.decision_hash
          AND shadow.document #>> '{bindings,policyHash}' = target.policy_hash
          AND (shadow.document->>'createdAt')::timestamptz <= NEW.occurred_at
          AND system_evidence_source_committed(shadow.xmin)
        ON CONFLICT DO NOTHING;
    END IF;

    -- 2. Initial closure source (metadata fast path avoids TOAST reads).
    SELECT EXISTS (
      SELECT 1 FROM autonomous_cycle_paper_closures WHERE cycle_id = target.cycle_id
    ) INTO has_closure_row;

    IF has_closure_row THEN
      SELECT EXISTS (
        SELECT 1 FROM public.execution_cycle_closure_metadata WHERE cycle_id = target.cycle_id
      ) INTO has_closure_meta;

      IF has_closure_meta THEN
        INSERT INTO execution_decision_admissions(event_id, decision_id)
          SELECT NEW.event_id, meta.close_decision_hash
          FROM public.execution_cycle_closure_metadata AS meta
          JOIN autonomous_cycle_paper_closures AS closure
            ON closure.cycle_id = meta.cycle_id
          WHERE meta.cycle_id = target.cycle_id
            AND (meta.ordered_intent_ids ? NEW.intent_id OR (
                target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
                AND target.protection->>'entryDecisionHash' = meta.close_decision_hash
                AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                  AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                  AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                  AND system_evidence_source_committed(risk.xmin))))
            AND meta.account_id = target.account_id
            AND meta.authority_generation_hash = target.authority_generation_hash
            AND meta.strategy_decision_hash = target.decision_hash
            AND meta.policy_hash = target.policy_hash
            AND meta.document_created_at <= NEW.occurred_at
            AND system_evidence_source_committed(closure.xmin)
          ON CONFLICT DO NOTHING;
      ELSE
        INSERT INTO execution_decision_admissions(event_id, decision_id)
          SELECT NEW.event_id, (closure.document->'document')->>'contentHash'
          FROM autonomous_cycle_paper_closures AS closure
          WHERE closure.cycle_id = target.cycle_id
            AND ((closure.document->'document')->'orderedIntentIds' ? NEW.intent_id OR (
                target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
                AND target.protection->>'entryDecisionHash' = (closure.document->'document')->>'contentHash'
                AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                  AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                  AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                  AND system_evidence_source_committed(risk.xmin))))
            AND (closure.document->'document') #>> '{bindings,accountId}' = target.account_id
            AND (closure.document->'document') #>> '{bindings,authorityGenerationHash}' = target.authority_generation_hash
            AND (closure.document->'document') #>> '{bindings,strategyDecisionHash}' = target.decision_hash
            AND (closure.document->'document') #>> '{bindings,policyHash}' = target.policy_hash
            AND ((closure.document->'document')->>'createdAt')::timestamptz <= NEW.occurred_at
            AND system_evidence_source_committed(closure.xmin)
          ON CONFLICT DO NOTHING;
      END IF;
    END IF;

    -- 3. Close replan source (metadata fast path avoids TOAST reads when every replan has metadata).
    SELECT count(*) INTO replan_count
    FROM autonomous_cycle_paper_close_replans
    WHERE cycle_id = target.cycle_id;

    IF replan_count > 0 THEN
      SELECT count(*) INTO replan_meta_count
      FROM public.execution_cycle_close_replan_metadata
      WHERE cycle_id = target.cycle_id;

      IF replan_meta_count = replan_count THEN
        INSERT INTO execution_decision_admissions(event_id, decision_id)
          SELECT NEW.event_id, meta.close_decision_hash
          FROM public.execution_cycle_close_replan_metadata AS meta
          JOIN autonomous_cycle_paper_close_replans AS replan
            ON replan.content_hash = meta.content_hash
          WHERE meta.cycle_id = target.cycle_id
            AND (meta.ordered_intent_ids ? NEW.intent_id OR (
                target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
                AND target.protection->>'entryDecisionHash' = meta.close_decision_hash
                AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                  AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                  AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                  AND system_evidence_source_committed(risk.xmin))))
            AND meta.account_id = target.account_id
            AND meta.authority_generation_hash = target.authority_generation_hash
            AND meta.strategy_decision_hash = target.decision_hash
            AND meta.policy_hash = target.policy_hash
            AND meta.document_created_at <= NEW.occurred_at
            AND system_evidence_source_committed(replan.xmin)
          ON CONFLICT DO NOTHING;
      ELSE
        INSERT INTO execution_decision_admissions(event_id, decision_id)
          SELECT NEW.event_id, (replan.document->'document')->>'contentHash'
          FROM autonomous_cycle_paper_close_replans AS replan
          WHERE replan.cycle_id = target.cycle_id
            AND ((replan.document->'document')->'orderedIntentIds' ? NEW.intent_id OR (
                target.protection->>'_tag' IN ('Oco','StopLimit','EquityShortOco','EquityShortStopLimit')
                AND target.protection->>'entryDecisionHash' = (replan.document->'document')->>'contentHash'
                AND EXISTS(SELECT 1 FROM risk_decisions risk WHERE risk.intent_id=target.intent_id
                  AND risk.decision_id=target.risk_decision_id AND risk.outcome='APPROVED'
                  AND risk.decided_at<=NEW.occurred_at AND risk.expires_at>=NEW.occurred_at
                  AND system_evidence_source_committed(risk.xmin))))
            AND (replan.document->'document') #>> '{bindings,accountId}' = target.account_id
            AND (replan.document->'document') #>> '{bindings,authorityGenerationHash}' = target.authority_generation_hash
            AND (replan.document->'document') #>> '{bindings,strategyDecisionHash}' = target.decision_hash
            AND (replan.document->'document') #>> '{bindings,policyHash}' = target.policy_hash
            AND ((replan.document->'document')->>'createdAt')::timestamptz <= NEW.occurred_at
            AND system_evidence_source_committed(replan.xmin)
          ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    RETURN NEW;
  END $function$`

  yield* sql`CREATE OR REPLACE FUNCTION public.retain_protection_close_decision_admission() RETURNS trigger LANGUAGE plpgsql AS $function$
  DECLARE
    has_closure_meta boolean := false;
    v_proof_id text;
    has_plan_meta boolean := false;
  BEGIN
    SELECT true, cm.protection_proof_id
    INTO has_closure_meta, v_proof_id
    FROM intents AS target
    JOIN public.execution_cycle_closure_metadata AS cm
      ON cm.cycle_id = target.cycle_id
    WHERE target.intent_id = NEW.intent_id
      AND target.protection IS NULL;

    IF has_closure_meta THEN
      IF v_proof_id IS NULL THEN
        RETURN NEW;
      END IF;
      SELECT EXISTS (
        SELECT 1
        FROM public.protection_release_close_plan_metadata AS plan_meta
        WHERE plan_meta.proof_id = v_proof_id
      ) INTO has_plan_meta;
      IF has_plan_meta THEN
        INSERT INTO execution_decision_admissions(event_id, decision_id)
        SELECT NEW.event_id, plan_meta.close_decision_hash
        FROM intents AS target
        JOIN public.execution_cycle_closure_metadata AS closure_meta
          ON closure_meta.cycle_id = target.cycle_id
        JOIN public.protection_release_close_plan_metadata AS plan_meta
          ON plan_meta.cycle_id = target.cycle_id
          AND plan_meta.proof_id = closure_meta.protection_proof_id
          AND plan_meta.content_hash = closure_meta.content_hash
          AND plan_meta.document_digest = closure_meta.document_digest
        JOIN protection_release_close_plans AS plan
          ON plan.proof_id = plan_meta.proof_id
        JOIN risk_decisions AS risk
          ON risk.intent_id = target.intent_id AND risk.decision_id = target.risk_decision_id
        WHERE target.intent_id = NEW.intent_id AND target.protection IS NULL
          AND plan_meta.ordered_intent_ids = jsonb_build_array(target.intent_id)
          AND plan_meta.account_id = target.account_id
          AND plan_meta.authority_generation_hash = target.authority_generation_hash
          AND plan_meta.strategy_decision_hash = target.decision_hash
          AND plan_meta.policy_hash = target.policy_hash
          AND plan_meta.first_delta_risk_decision_id = risk.decision_id
          AND plan_meta.first_delta_risk_input_hash = risk.input_hash
          AND risk.policy_hash = target.policy_hash
          AND plan_meta.first_delta_risk_decided_at = risk.decided_at
          AND plan_meta.first_delta_risk_expires_at = risk.expires_at
          AND risk.outcome = 'APPROVED' AND risk.decided_at <= NEW.occurred_at AND risk.expires_at > NEW.occurred_at
          AND plan_meta.created_at <= NEW.occurred_at
          AND system_evidence_source_committed(plan.xmin)
        ON CONFLICT DO NOTHING;
        RETURN NEW;
      END IF;
    END IF;

    INSERT INTO execution_decision_admissions(event_id, decision_id)
    SELECT NEW.event_id, plan.document #>> '{document,contentHash}'
    FROM intents AS target
    JOIN autonomous_cycle_paper_closures AS closure USING (cycle_id)
    JOIN protection_release_close_plans AS plan ON plan.cycle_id = target.cycle_id
      AND plan.proof_id = closure.document #>> '{document,plannerInput,protectionClose,proofId}'
      AND plan.document = closure.document
    JOIN risk_decisions AS risk ON risk.intent_id = target.intent_id AND risk.decision_id = target.risk_decision_id
    WHERE target.intent_id = NEW.intent_id AND target.protection IS NULL
      AND plan.document #> '{document,orderedIntentIds}' = jsonb_build_array(target.intent_id)
      AND plan.document #>> '{document,bindings,accountId}' = target.account_id
      AND plan.document #>> '{document,bindings,authorityGenerationHash}' = target.authority_generation_hash
      AND plan.document #>> '{document,bindings,strategyDecisionHash}' = target.decision_hash
      AND plan.document #>> '{document,bindings,policyHash}' = target.policy_hash
      AND plan.document #>> '{document,deltaRisk,0,evaluation,decision,decisionId}' = risk.decision_id
      AND plan.document #>> '{document,deltaRisk,0,evaluation,decision,inputHash}' = risk.input_hash
      AND risk.policy_hash = target.policy_hash
      AND (plan.document #>> '{document,deltaRisk,0,evaluation,decision,decidedAt}')::timestamptz = risk.decided_at
      AND (plan.document #>> '{document,deltaRisk,0,evaluation,decision,expiresAt}')::timestamptz = risk.expires_at
      AND risk.outcome = 'APPROVED' AND risk.decided_at <= NEW.occurred_at AND risk.expires_at > NEW.occurred_at
      AND (plan.document->>'createdAt')::timestamptz <= NEW.occurred_at
      AND system_evidence_source_committed(plan.xmin)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
  END $function$`
})
