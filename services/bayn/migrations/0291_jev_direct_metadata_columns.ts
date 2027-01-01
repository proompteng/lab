import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 19C: add direct nullable metadata columns + BEFORE INSERT triggers + native xid8
// tamper guards directly onto the 6 JEV/observation base tables (zero sidecar tables,
// zero table rewrites). Eliminates TOAST detoasts across JEV triggers, expense coverage
// checks, and decision/batch binding, and suppresses premature inference expense wakes on
// unresolved v59/v60 handoffs and receipts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // 1. Instant metadata-only nullable columns (DEFAULT NULL; never STORED generated)
  //    on the 6 base tables. Existing table-level grants (including bayn_audit_ro on
  //    intraday_candidate_observations) automatically cover new columns.
  yield* sql`ALTER TABLE intraday_candidate_observations
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS schema_version text,
    ADD COLUMN IF NOT EXISTS authority_generation_hash text,
    ADD COLUMN IF NOT EXISTS portfolio_purpose text,
    ADD COLUMN IF NOT EXISTS account_id text,
    ADD COLUMN IF NOT EXISTS manifest_observed_at text,
    ADD COLUMN IF NOT EXISTS manifest_snapshot_id text,
    ADD COLUMN IF NOT EXISTS manifest_range_end_at text`

  yield* sql`ALTER TABLE jev_evaluation_requests
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS protocol_schema_version text,
    ADD COLUMN IF NOT EXISTS request_schema_version text,
    ADD COLUMN IF NOT EXISTS decision_purpose text,
    ADD COLUMN IF NOT EXISTS request_model text,
    ADD COLUMN IF NOT EXISTS observed_at timestamptz,
    ADD COLUMN IF NOT EXISTS expires_at timestamptz`

  yield* sql`ALTER TABLE jev_inference_handoffs
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS schema_version text,
    ADD COLUMN IF NOT EXISTS disposition_status text`

  yield* sql`ALTER TABLE jev_evaluation_receipts
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS schema_version text,
    ADD COLUMN IF NOT EXISTS outcome_status text,
    ADD COLUMN IF NOT EXISTS outcome_failure text`

  yield* sql`ALTER TABLE jev_batch_plans
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS schema_version text,
    ADD COLUMN IF NOT EXISTS observed_at timestamptz,
    ADD COLUMN IF NOT EXISTS expires_at timestamptz`

  yield* sql`ALTER TABLE jev_batch_results
    ADD COLUMN IF NOT EXISTS inserted_xid xid8,
    ADD COLUMN IF NOT EXISTS payload_sha256 bytea,
    ADD COLUMN IF NOT EXISTS schema_version text,
    ADD COLUMN IF NOT EXISTS completed_at timestamptz`

  // 2. BEFORE INSERT metadata triggers named zz_<table>_populate_metadata so existing
  //    validation BEFORE INSERT triggers run first (avoiding wasted sha256 on rejected rows),
  //    while all AFTER INSERT triggers and downstream readers see populated columns on NEW.
  //    Uses pg_catalog.pg_input_is_valid(..., 'timestamptz') (zero subxact allocation) so
  //    malformed payloads still reach table CHECK constraints without polluting xmin.
  yield* sql`CREATE OR REPLACE FUNCTION populate_intraday_candidate_observations_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.schema_version := NULL;
        NEW.authority_generation_hash := NULL;
        NEW.portfolio_purpose := NULL;
        NEW.account_id := NULL;
        NEW.manifest_observed_at := NULL;
        NEW.manifest_snapshot_id := NULL;
        NEW.manifest_range_end_at := NULL;
        RETURN NEW;
      END IF;
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.schema_version := NULLIF(NEW.payload->>'schemaVersion', '');
      NEW.authority_generation_hash := NULLIF(NEW.payload->>'authorityGenerationHash', '');
      NEW.portfolio_purpose := NULLIF(NEW.payload #>> '{portfolio,purpose}', '');
      NEW.account_id := NULLIF(NEW.payload #>> '{portfolio,brokerState,account,accountId}', '');
      NEW.manifest_observed_at := NULLIF(NEW.payload #>> '{manifest,observedAt}', '');
      NEW.manifest_snapshot_id := NULLIF(NEW.payload #>> '{manifest,snapshotId}', '');
      NEW.manifest_range_end_at := NULLIF(NEW.payload #>> '{manifest,rangeEndAt}', '');
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_intraday_candidate_observations_populate_metadata
    ON intraday_candidate_observations`
  yield* sql`CREATE TRIGGER zz_intraday_candidate_observations_populate_metadata
    BEFORE INSERT ON intraday_candidate_observations
    FOR EACH ROW EXECUTE FUNCTION populate_intraday_candidate_observations_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION populate_jev_evaluation_requests_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_observed_at text;
      v_expires_at text;
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.protocol_schema_version := NULL;
        NEW.request_schema_version := NULL;
        NEW.decision_purpose := NULL;
        NEW.request_model := NULL;
        NEW.observed_at := NULL;
        NEW.expires_at := NULL;
        RETURN NEW;
      END IF;
      v_observed_at := NULLIF(NEW.payload->>'observedAt', '');
      v_expires_at := NULLIF(NEW.payload->>'expiresAt', '');
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.protocol_schema_version := NULLIF(NEW.payload #>> '{request,protocol,schemaVersion}', '');
      NEW.request_schema_version := NULLIF(NEW.payload #>> '{request,schemaVersion}', '');
      NEW.decision_purpose := NULLIF(NEW.payload #>> '{request,state,task,decisionPurpose}', '');
      NEW.request_model := NULLIF(NEW.payload #>> '{request,model}', '');
      NEW.observed_at := CASE
        WHEN pg_catalog.pg_input_is_valid(v_observed_at, 'timestamptz')
        THEN v_observed_at::timestamptz
        ELSE NULL
      END;
      NEW.expires_at := CASE
        WHEN pg_catalog.pg_input_is_valid(v_expires_at, 'timestamptz')
        THEN v_expires_at::timestamptz
        ELSE NULL
      END;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_jev_evaluation_requests_populate_metadata
    ON jev_evaluation_requests`
  yield* sql`CREATE TRIGGER zz_jev_evaluation_requests_populate_metadata
    BEFORE INSERT ON jev_evaluation_requests
    FOR EACH ROW EXECUTE FUNCTION populate_jev_evaluation_requests_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION populate_jev_inference_handoffs_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.schema_version := NULL;
        NEW.disposition_status := NULL;
        RETURN NEW;
      END IF;
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.schema_version := NULLIF(NEW.payload->>'schemaVersion', '');
      NEW.disposition_status := NULLIF(NEW.payload #>> '{disposition,status}', '');
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_jev_inference_handoffs_populate_metadata
    ON jev_inference_handoffs`
  yield* sql`CREATE TRIGGER zz_jev_inference_handoffs_populate_metadata
    BEFORE INSERT ON jev_inference_handoffs
    FOR EACH ROW EXECUTE FUNCTION populate_jev_inference_handoffs_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION populate_jev_evaluation_receipts_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.schema_version := NULL;
        NEW.outcome_status := NULL;
        NEW.outcome_failure := NULL;
        RETURN NEW;
      END IF;
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.schema_version := NULLIF(NEW.payload->>'schemaVersion', '');
      NEW.outcome_status := NULLIF(NEW.payload #>> '{outcome,status}', '');
      NEW.outcome_failure := NULLIF(NEW.payload #>> '{outcome,failure}', '');
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_jev_evaluation_receipts_populate_metadata
    ON jev_evaluation_receipts`
  yield* sql`CREATE TRIGGER zz_jev_evaluation_receipts_populate_metadata
    BEFORE INSERT ON jev_evaluation_receipts
    FOR EACH ROW EXECUTE FUNCTION populate_jev_evaluation_receipts_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION populate_jev_batch_plans_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_observed_at text;
      v_expires_at text;
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.schema_version := NULL;
        NEW.observed_at := NULL;
        NEW.expires_at := NULL;
        RETURN NEW;
      END IF;
      v_observed_at := NULLIF(NEW.payload->>'observedAt', '');
      v_expires_at := NULLIF(NEW.payload->>'expiresAt', '');
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.schema_version := NULLIF(NEW.payload->>'schemaVersion', '');
      NEW.observed_at := CASE
        WHEN pg_catalog.pg_input_is_valid(v_observed_at, 'timestamptz')
        THEN v_observed_at::timestamptz
        ELSE NULL
      END;
      NEW.expires_at := CASE
        WHEN pg_catalog.pg_input_is_valid(v_expires_at, 'timestamptz')
        THEN v_expires_at::timestamptz
        ELSE NULL
      END;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_jev_batch_plans_populate_metadata
    ON jev_batch_plans`
  yield* sql`CREATE TRIGGER zz_jev_batch_plans_populate_metadata
    BEFORE INSERT ON jev_batch_plans
    FOR EACH ROW EXECUTE FUNCTION populate_jev_batch_plans_metadata()`

  yield* sql`CREATE OR REPLACE FUNCTION populate_jev_batch_results_metadata()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_completed_at text;
    BEGIN
      IF NEW.payload IS NULL THEN
        NEW.inserted_xid := NULL;
        NEW.payload_sha256 := NULL;
        NEW.schema_version := NULL;
        NEW.completed_at := NULL;
        RETURN NEW;
      END IF;
      v_completed_at := NULLIF(NEW.payload->>'completedAt', '');
      NEW.inserted_xid := pg_catalog.pg_current_xact_id();
      NEW.payload_sha256 := pg_catalog.sha256(pg_catalog.convert_to(NEW.payload::text, 'UTF8'));
      NEW.schema_version := NULLIF(NEW.payload->>'schemaVersion', '');
      NEW.completed_at := CASE
        WHEN pg_catalog.pg_input_is_valid(v_completed_at, 'timestamptz')
        THEN v_completed_at::timestamptz
        ELSE NULL
      END;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS zz_jev_batch_results_populate_metadata
    ON jev_batch_results`
  yield* sql`CREATE TRIGGER zz_jev_batch_results_populate_metadata
    BEFORE INSERT ON jev_batch_results
    FOR EACH ROW EXECUTE FUNCTION populate_jev_batch_results_metadata()`

  // 3. Zero-TOAST trigger & function rewrites using optimistic inserted_xid fast-path
  //    with full payload fallback (handles pre-migration NULLs, SAVEPOINT subxids, and
  //    tampered UPDATEs whose xmin advances past inserted_xid::xid).
  yield* sql`CREATE OR REPLACE FUNCTION guard_jev_inference_work()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        SELECT CASE
          WHEN observation.inserted_xid IS NOT NULL
            AND observation.xmin <> '2'::xid
            AND observation.xmin = observation.inserted_xid::xid
            AND observation.payload_sha256 IS NOT NULL
          THEN observation.payload_sha256
          ELSE pg_catalog.sha256(pg_catalog.convert_to(observation.payload::text, 'UTF8'))
        END INTO STRICT NEW.source_sha256
        FROM jev_batch_plans AS plan
        JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
        WHERE plan.batch_id = NEW.batch_id;
        RETURN NEW;
      END IF;
      IF TG_OP = 'DELETE' OR OLD.batch_id IS DISTINCT FROM NEW.batch_id
        OR OLD.dispatches IS DISTINCT FROM NEW.dispatches
        OR OLD.admission_deadline_at IS DISTINCT FROM NEW.admission_deadline_at
        OR OLD.created_at IS DISTINCT FROM NEW.created_at
        OR OLD.source_sha256 IS DISTINCT FROM NEW.source_sha256
        OR OLD.claimed_at IS NOT NULL OR NEW.claimed_at IS NULL THEN
        RAISE EXCEPTION 'Jev inference work permits only its first dispatch claim';
      END IF;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION enqueue_unresolved_jev_batch_plan()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_account_id text;
      v_observed_at timestamptz;
      v_expires_at timestamptz;
    BEGIN
      SELECT cycle.account_id INTO v_account_id
      FROM autonomous_cycles AS cycle
      WHERE cycle.cycle_id = NEW.cycle_id;
      v_observed_at := COALESCE(NEW.observed_at, (NEW.payload->>'observedAt')::timestamptz);
      v_expires_at := COALESCE(NEW.expires_at, (NEW.payload->>'expiresAt')::timestamptz);
      INSERT INTO jev_batch_plans_unresolved (batch_id, account_id, cycle_id, observed_at, expires_at)
      VALUES (NEW.batch_id, v_account_id, NEW.cycle_id, v_observed_at, v_expires_at)
      ON CONFLICT (batch_id) DO UPDATE SET
        account_id = EXCLUDED.account_id,
        cycle_id = EXCLUDED.cycle_id,
        observed_at = EXCLUDED.observed_at,
        expires_at = EXCLUDED.expires_at;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION enqueue_system_evidence()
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
          s_kind := 'BATCH';
          s_hash := NEW.result_hash;
          s_at := COALESCE(NEW.completed_at, (NEW.payload->>'completedAt')::timestamptz);
          SELECT
            cycle.account_id,
            plan.authority_generation_hash,
            CASE
              WHEN plan.inserted_xid IS NOT NULL
                AND plan.xmin <> '2'::xid
                AND plan.xmin = plan.inserted_xid::xid
                AND plan.observed_at IS NOT NULL
              THEN plan.observed_at
              ELSE (plan.payload->>'observedAt')::timestamptz
            END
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
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION enforce_entry_completion_policy()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      v_request_schema_version text;
      ready boolean;
      ablation boolean;
      outcome text;
    BEGIN
      IF NEW.payload #>> '{outcome,status}' IS DISTINCT FROM 'COMPLETED' THEN
        RETURN NEW;
      END IF;
      SELECT CASE
        WHEN req.inserted_xid IS NOT NULL
          AND req.xmin <> '2'::xid
          AND req.xmin = req.inserted_xid::xid
        THEN req.request_schema_version
        ELSE req.payload #>> '{request,schemaVersion}'
      END
      INTO STRICT v_request_schema_version
      FROM jev_evaluation_requests AS req
      WHERE req.request_id = NEW.request_id;
      ready := NEW.payload #>> '{outcome,completion,handoff,disposition,status}' = 'READY';
      ablation := v_request_schema_version = 'bayn.entry-ablation-input.v1';
      outcome := NEW.payload #>> '{outcome,completion,jev,status}';
      IF (ready AND ablation AND outcome IS DISTINCT FROM 'OMITTED_BY_POLICY')
        OR (ready AND NOT ablation AND outcome NOT IN ('RECEIVED', 'FAILED', 'NOT_DISPATCHED'))
        OR (NOT ready AND outcome IS DISTINCT FROM 'NOT_REQUESTED')
        OR ready IS NULL OR ablation IS NULL OR outcome IS NULL
      THEN
        RAISE EXCEPTION 'entry completion differs from its source provider policy' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`CREATE OR REPLACE FUNCTION enforce_entry_inference_receipt()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      v_source_schema_version text;
      v_source_request_model text;
      v_source_decision_purpose text;
      v_source_expires_at timestamptz;
      v_handoff_exists boolean;
      v_handoff_sha256 bytea;
      v_handoff_payload jsonb;
    BEGIN
      SELECT
        CASE
          WHEN req.inserted_xid IS NOT NULL
            AND req.xmin <> '2'::xid
            AND req.xmin = req.inserted_xid::xid
          THEN req.schema_version
          ELSE req.payload->>'schemaVersion'
        END,
        CASE
          WHEN req.inserted_xid IS NOT NULL
            AND req.xmin <> '2'::xid
            AND req.xmin = req.inserted_xid::xid
          THEN req.request_model
          ELSE req.payload #>> '{request,model}'
        END,
        CASE
          WHEN req.inserted_xid IS NOT NULL
            AND req.xmin <> '2'::xid
            AND req.xmin = req.inserted_xid::xid
          THEN req.decision_purpose
          ELSE req.payload #>> '{request,state,task,decisionPurpose}'
        END,
        CASE
          WHEN req.inserted_xid IS NOT NULL
            AND req.xmin <> '2'::xid
            AND req.xmin = req.inserted_xid::xid
          THEN req.expires_at
          WHEN req.payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v2'
          THEN (req.payload->>'expiresAt')::timestamptz
          ELSE NULL
        END
      INTO v_source_schema_version, v_source_request_model, v_source_decision_purpose, v_source_expires_at
      FROM jev_evaluation_requests AS req
      WHERE req.request_id = NEW.request_id
      FOR UPDATE;

      IF v_source_schema_version = 'bayn.jev-evaluation-request.v1'
        AND v_source_request_model = 'jev-1.16.0'
        AND v_source_decision_purpose = 'MANAGE'
        AND NEW.payload->>'schemaVersion' = 'bayn.jev-evaluation-receipt.v1'
      THEN
        RETURN NEW;
      END IF;

      IF NOT COALESCE(
        (v_source_schema_version = 'bayn.jev-evaluation-request.v3'
          AND NEW.payload->>'schemaVersion' = 'bayn.jev-evaluation-receipt.v3')
        OR (v_source_schema_version = 'bayn.jev-evaluation-request.v2'
          AND NEW.payload->>'schemaVersion' = 'bayn.jev-evaluation-receipt.v2'
          AND v_source_expires_at <= clock_timestamp()),
        false
      ) THEN
        RAISE EXCEPTION 'retired entry inference request cannot receive new evidence' USING ERRCODE = '23514';
      END IF;

      IF NEW.payload #>> '{outcome,status}' = 'COMPLETED' THEN
        SELECT
          true,
          CASE
            WHEN h.inserted_xid IS NOT NULL
              AND h.xmin <> '2'::xid
              AND h.xmin = h.inserted_xid::xid
              AND h.payload_sha256 IS NOT NULL
            THEN h.payload_sha256
            ELSE NULL
          END,
          CASE
            WHEN h.inserted_xid IS NOT NULL
              AND h.xmin <> '2'::xid
              AND h.xmin = h.inserted_xid::xid
              AND h.payload_sha256 IS NOT NULL
            THEN NULL
            ELSE h.payload
          END
        INTO v_handoff_exists, v_handoff_sha256, v_handoff_payload
        FROM jev_inference_handoffs AS h
        WHERE h.request_id = NEW.request_id;

        IF NOT COALESCE(v_handoff_exists, false)
          OR (
            v_handoff_sha256 IS NOT NULL
            AND v_handoff_sha256 IS DISTINCT FROM pg_catalog.sha256(
              pg_catalog.convert_to((NEW.payload #> '{outcome,completion,handoff}')::text, 'UTF8')
            )
          )
          OR (
            v_handoff_sha256 IS NULL
            AND v_handoff_payload IS DISTINCT FROM (NEW.payload #> '{outcome,completion,handoff}')
          )
        THEN
          RAISE EXCEPTION 'entry inference receipt has no matching committed provider handoff' USING ERRCODE = '23514';
        END IF;
      END IF;

      IF NEW.payload #>> '{outcome,failure}' = 'NOT_DISPATCHED' AND (
        EXISTS(SELECT 1 FROM jev_inference_handoffs WHERE request_id = NEW.request_id)
        OR EXISTS(SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id = NEW.request_id)
        OR EXISTS(SELECT 1 FROM jev_chart_dispatch_claims WHERE request_id = NEW.request_id)
      ) THEN
        RAISE EXCEPTION 'undispatched receipt cannot omit a committed provider handoff' USING ERRCODE = '23514';
      END IF;

      RETURN NEW;
    END
    $function$`

  yield* sql`CREATE OR REPLACE FUNCTION inference_expense_source_needs_quotes(source_request_id text)
    RETURNS boolean
    LANGUAGE plpgsql
    STABLE
    AS $function$
    DECLARE
      v_schema_version text;
      v_protocol_version text;
      v_resolved boolean;
      v_result boolean;
    BEGIN
      SELECT
        CASE
          WHEN request.inserted_xid IS NOT NULL
            AND request.xmin <> '2'::xid
            AND request.xmin = request.inserted_xid::xid
          THEN request.schema_version
          ELSE request.payload->>'schemaVersion'
        END,
        CASE
          WHEN request.inserted_xid IS NOT NULL
            AND request.xmin <> '2'::xid
            AND request.xmin = request.inserted_xid::xid
          THEN request.protocol_schema_version
          ELSE request.payload #>> '{request,protocol,schemaVersion}'
        END,
        resolution.request_id IS NOT NULL
      INTO v_schema_version, v_protocol_version, v_resolved
      FROM jev_evaluation_requests AS request
      LEFT JOIN jev_evaluation_resolutions AS resolution ON resolution.request_id = request.request_id
      WHERE request.request_id = source_request_id;

      IF NOT FOUND THEN
        RETURN false;
      END IF;

      -- Single-stage v59/v60 requests require 0 quotes while unresolved and 1 JEV quote once resolved.
      IF v_schema_version = 'bayn.jev-evaluation-request.v3'
        AND v_protocol_version IN ('bayn.jev.protocol.v59', 'bayn.jev.protocol.v60')
        AND NOT v_resolved
      THEN
        RETURN false;
      END IF;

      SELECT COALESCE((
        SELECT count(DISTINCT quote.provider_stage) < CASE
          WHEN v_schema_version = 'bayn.jev-evaluation-request.v3'
            AND NOT v_resolved
            AND v_protocol_version IN ('bayn.jev.protocol.v59', 'bayn.jev.protocol.v60')
          THEN 0
          WHEN v_schema_version = 'bayn.jev-evaluation-request.v3'
            AND NOT v_resolved
            AND NOT EXISTS (
              SELECT 1 FROM jev_staged_terminal_receipts
              WHERE request_id = source_request_id AND stage = 'CHART'
                AND payload->>'schemaVersion' = 'bayn.staged-terminal-receipt.v2'
                AND payload #>> '{outcome,status}' = 'NOT_DISPATCHED'
            )
          THEN
            (SELECT count(*) FROM jev_staged_dispatch_claims WHERE request_id = source_request_id) +
            (SELECT count(*) FROM jev_staged_skip_receipts WHERE request_id = source_request_id)
          WHEN v_schema_version = 'bayn.jev-evaluation-request.v3' THEN
            CASE
              WHEN v_protocol_version IN ('bayn.jev.protocol.v59', 'bayn.jev.protocol.v60') THEN 1
              WHEN v_protocol_version IN (
                'bayn.jev.protocol.v40', 'bayn.jev.protocol.v41', 'bayn.jev.protocol.v42', 'bayn.jev.protocol.v43',
                'bayn.jev.protocol.v44', 'bayn.jev.protocol.v45', 'bayn.jev.protocol.v46', 'bayn.jev.protocol.v47',
                'bayn.jev.protocol.v49', 'bayn.jev.protocol.v50', 'bayn.jev.protocol.v52', 'bayn.jev.protocol.v53',
                'bayn.jev.protocol.v54', 'bayn.jev.protocol.v55', 'bayn.jev.protocol.v56', 'bayn.jev.protocol.v57',
                'bayn.jev.protocol.v58'
              ) THEN 2
              ELSE 3
            END
          WHEN chart_claim.request_id IS NOT NULL
            AND NOT v_resolved
            AND NOT EXISTS (
              SELECT 1 FROM jev_staged_terminal_receipts
              WHERE request_id = source_request_id AND stage = 'CHART'
                AND payload->>'schemaVersion' = 'bayn.staged-terminal-receipt.v2'
                AND payload #>> '{outcome,status}' = 'NOT_DISPATCHED'
            )
          THEN 1
          WHEN v_schema_version = 'bayn.jev-evaluation-request.v2' THEN 2
          ELSE 1
        END
        FROM (SELECT source_request_id AS request_id) AS request
        LEFT JOIN jev_evaluation_receipts AS receipt ON receipt.request_id = request.request_id
        LEFT JOIN jev_inference_handoffs AS handoff ON handoff.request_id = request.request_id
        LEFT JOIN jev_chart_dispatch_claims AS chart_claim ON chart_claim.request_id = request.request_id
        LEFT JOIN jev_chart_terminal_receipts AS chart_terminal ON chart_terminal.request_id = request.request_id
        LEFT JOIN inference_expense_quotes AS quote ON quote.request_id = request.request_id
          AND quote.not_dispatched_terminal_hash IS NOT DISTINCT FROM (
            SELECT terminal_hash FROM jev_staged_terminal_receipts
            WHERE request_id = request.request_id AND stage = 'CHART'
              AND payload->>'schemaVersion' = 'bayn.staged-terminal-receipt.v2'
              AND payload #>> '{outcome,status}' = 'NOT_DISPATCHED'
          )
          AND quote.handoff_hash IS NOT DISTINCT FROM CASE
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3' AND (
              EXISTS (SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id = request.request_id AND stage = quote.provider_stage)
              OR EXISTS (SELECT 1 FROM jev_staged_skip_receipts WHERE request_id = request.request_id AND stage = quote.provider_stage)
            ) THEN NULL
            WHEN quote.provider_stage = 'CHART' AND chart_claim.request_id IS NOT NULL THEN NULL
            ELSE handoff.handoff_hash
          END
          AND quote.chart_claim_hash IS NOT DISTINCT FROM CASE WHEN quote.provider_stage = 'CHART' THEN chart_claim.claim_hash ELSE NULL END
          AND quote.chart_terminal_hash IS NOT DISTINCT FROM CASE WHEN quote.provider_stage = 'CHART' THEN chart_terminal.terminal_hash ELSE NULL END
          AND quote.stage_claim_hash IS NOT DISTINCT FROM CASE
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3'
            THEN (SELECT claim_hash FROM jev_staged_dispatch_claims WHERE request_id = request.request_id AND stage = quote.provider_stage)
            ELSE NULL
          END
          AND quote.stage_terminal_hash IS NOT DISTINCT FROM CASE
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3'
            THEN (SELECT terminal_hash FROM jev_staged_terminal_receipts WHERE request_id = request.request_id AND stage = quote.provider_stage)
            ELSE NULL
          END
          AND quote.stage_skip_hash IS NOT DISTINCT FROM CASE
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3'
            THEN (SELECT skip_hash FROM jev_staged_skip_receipts WHERE request_id = request.request_id AND stage = quote.provider_stage)
            ELSE NULL
          END
          AND quote.receipt_hash IS NOT DISTINCT FROM CASE
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3' AND (
              EXISTS (SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id = request.request_id AND stage = quote.provider_stage)
              OR EXISTS (SELECT 1 FROM jev_staged_skip_receipts WHERE request_id = request.request_id AND stage = quote.provider_stage)
            ) THEN NULL
            WHEN quote.provider_stage = 'CHART' AND chart_claim.request_id IS NOT NULL THEN NULL
            WHEN v_schema_version = 'bayn.jev-evaluation-request.v3' AND quote.provider_stage IN ('CHART', 'BASE_START')
              AND NOT COALESCE(
                CASE
                  WHEN receipt.inserted_xid IS NOT NULL
                    AND receipt.xmin <> '2'::xid
                    AND receipt.xmin = receipt.inserted_xid::xid
                  THEN receipt.outcome_failure
                  ELSE receipt.payload #>> '{outcome,failure}'
                END = 'NOT_DISPATCHED',
                false
              )
            THEN NULL
            WHEN quote.provider_stage = 'CHART'
              AND NOT COALESCE(
                CASE
                  WHEN receipt.inserted_xid IS NOT NULL
                    AND receipt.xmin <> '2'::xid
                    AND receipt.xmin = receipt.inserted_xid::xid
                  THEN receipt.outcome_failure
                  ELSE receipt.payload #>> '{outcome,failure}'
                END = 'NOT_DISPATCHED',
                false
              )
            THEN NULL
            WHEN quote.provider_stage = 'JEV'
              AND handoff.handoff_hash IS NOT NULL
              AND CASE
                WHEN handoff.inserted_xid IS NOT NULL
                  AND handoff.xmin <> '2'::xid
                  AND handoff.xmin = handoff.inserted_xid::xid
                THEN handoff.disposition_status
                ELSE handoff.payload #>> '{disposition,status}'
              END <> 'READY'
            THEN NULL
            ELSE receipt.receipt_hash
          END
        WHERE v_resolved
          OR chart_claim.request_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id = request.request_id)
          OR EXISTS (SELECT 1 FROM jev_staged_skip_receipts WHERE request_id = request.request_id)
        GROUP BY request.request_id, chart_claim.request_id
      ), false)
      INTO v_result;

      RETURN v_result;
    END
    $function$`

  yield* sql`CREATE OR REPLACE FUNCTION enqueue_inference_expense_source()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_TABLE_NAME IN ('jev_inference_handoffs', 'jev_evaluation_receipts')
        AND pg_catalog.to_regclass('jev_evaluation_resolutions') IS NOT NULL
        AND pg_catalog.to_regclass('inference_expense_quotes') IS NOT NULL
      THEN
        IF NOT inference_expense_source_needs_quotes(NEW.request_id) THEN
          RETURN NEW;
        END IF;
      END IF;
      INSERT INTO inference_expense_source_pending(request_id) VALUES (NEW.request_id)
      ON CONFLICT(request_id) DO UPDATE SET revision = nextval('inference_expense_source_revision');
      RETURN NEW;
    END
    $function$`
})
