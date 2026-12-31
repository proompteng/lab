import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Optimize execution_controller_status hot paths:
// 1. Add trigger-maintained controller_plan_hash column + index on system_qualification_registrations
//    so upsert RETURNING and witness checks avoid repeated payload_text::jsonb casts.
// 2. Add a partial expression index on execution_controller_observations matching lookupCommittedOrdersRef.
// 3. Add witness_committed_system_evidence_for_status() so callers can witness pending system evidence
//    without issuing a dummy self-UPDATE on execution_controller_status.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`ALTER TABLE system_qualification_registrations
    ADD COLUMN IF NOT EXISTS controller_plan_hash text`

  yield* sql`CREATE OR REPLACE FUNCTION populate_system_qualification_registration_plan_hash()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      NEW.controller_plan_hash := NEW.payload_text::jsonb #>> '{obligations,configuration,controllerPlanHash}';
      RETURN NEW;
    END
    $function$`

  yield* sql`DROP TRIGGER IF EXISTS system_qualification_registrations_plan_hash
    ON system_qualification_registrations`

  yield* sql`CREATE TRIGGER system_qualification_registrations_plan_hash
    BEFORE INSERT ON system_qualification_registrations
    FOR EACH ROW EXECUTE FUNCTION populate_system_qualification_registration_plan_hash()`

  yield* sql`ALTER TABLE system_qualification_registrations
    DISABLE TRIGGER system_qualification_registrations_immutable`

  yield* sql`UPDATE system_qualification_registrations
    SET controller_plan_hash = payload_text::jsonb #>> '{obligations,configuration,controllerPlanHash}'
    WHERE controller_plan_hash IS NULL`

  yield* sql`ALTER TABLE system_qualification_registrations
    ENABLE TRIGGER system_qualification_registrations_immutable`

  yield* sql`CREATE INDEX IF NOT EXISTS system_qualification_registrations_controller_plan_window_idx
    ON system_qualification_registrations (controller_plan_hash, last_close_at, first_open_at)
    WHERE controller_plan_hash IS NOT NULL`

  yield* sql`CREATE INDEX IF NOT EXISTS execution_controller_observations_controller_receipt_seq_idx
    ON execution_controller_observations (
      controller_key,
      (status->>'last_receipt_hash'),
      (status->>'last_sequence'),
      observation_id DESC
    )
    WHERE orders_sha256 IS NOT NULL`

  yield* sql`CREATE OR REPLACE FUNCTION witness_committed_system_evidence(s_controller text, s_plan text)
    RETURNS void
    LANGUAGE plpgsql
    AS $function$
    DECLARE registration record; account text; controller_identity text; generation text;
      observed_at timestamptz := clock_timestamp();
    BEGIN
      IF pg_trigger_depth() = 0 THEN
        RAISE EXCEPTION 'durable evidence requires a controller observation trigger' USING ERRCODE='55000';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM system_pending_evidence WHERE source_at <= observed_at) THEN
        RETURN;
      END IF;
      FOR registration IN SELECT * FROM system_qualification_registrations
        WHERE first_open_at <= observed_at AND last_close_at >= observed_at - interval '1 day'
          AND controller_plan_hash = s_plan LOOP
        SELECT policy->>'authorityGenerationHash' INTO generation
          FROM jsonb_array_elements(registration.payload_text::jsonb->'policies') policy WHERE policy->>'policy' = 'JEV';
        SELECT account_id, broker_identity_hash INTO account, controller_identity FROM authority_generations WHERE generation_hash = generation;
        IF account IS NULL OR controller_identity IS DISTINCT FROM s_controller THEN CONTINUE; END IF;
        INSERT INTO system_durable_observations(registration_hash, kind, source_hash, source_at, correct)
          SELECT pending.registration_hash, pending.kind, pending.source_hash, pending.source_at, pending.correct
          FROM system_pending_evidence pending
          WHERE pending.registration_hash = registration.registration_hash AND pending.source_at <= observed_at
            AND system_evidence_source_committed(pending.xmin)
          ON CONFLICT DO NOTHING;
        DELETE FROM system_pending_evidence pending USING system_durable_observations witnessed
          WHERE pending.registration_hash = registration.registration_hash
            AND pending.registration_hash = witnessed.registration_hash AND pending.kind = witnessed.kind
            AND pending.source_hash = witnessed.source_hash;
      END LOOP;
      RETURN;
    END $function$`

  yield* sql`CREATE OR REPLACE FUNCTION witness_committed_system_evidence_for_status(
      s_controller text,
      s_plan text,
      s_epoch bigint,
      s_next_sequence bigint,
      s_last_receipt_hash text
    )
    RETURNS void
    LANGUAGE plpgsql
    AS $function$
    DECLARE registration record; account text; controller_identity text; generation text;
      observed_at timestamptz := clock_timestamp();
    BEGIN
      IF s_last_receipt_hash IS NULL THEN
        RETURN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM system_pending_evidence WHERE source_at <= observed_at) THEN
        RETURN;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM execution_controller_status
        WHERE controller_key = s_controller
          AND plan_hash = s_plan
          AND epoch = s_epoch
          AND next_sequence = s_next_sequence
          AND last_receipt_hash = s_last_receipt_hash
      ) THEN
        RETURN;
      END IF;
      FOR registration IN SELECT * FROM system_qualification_registrations
        WHERE first_open_at <= observed_at AND last_close_at >= observed_at - interval '1 day'
          AND controller_plan_hash = s_plan LOOP
        SELECT policy->>'authorityGenerationHash' INTO generation
          FROM jsonb_array_elements(registration.payload_text::jsonb->'policies') policy WHERE policy->>'policy' = 'JEV';
        SELECT account_id, broker_identity_hash INTO account, controller_identity FROM authority_generations WHERE generation_hash = generation;
        IF account IS NULL OR controller_identity IS DISTINCT FROM s_controller THEN CONTINUE; END IF;
        INSERT INTO system_durable_observations(registration_hash, kind, source_hash, source_at, correct)
          SELECT pending.registration_hash, pending.kind, pending.source_hash, pending.source_at, pending.correct
          FROM system_pending_evidence pending
          WHERE pending.registration_hash = registration.registration_hash AND pending.source_at <= observed_at
            AND system_evidence_source_committed(pending.xmin)
          ON CONFLICT DO NOTHING;
        DELETE FROM system_pending_evidence pending USING system_durable_observations witnessed
          WHERE pending.registration_hash = registration.registration_hash
            AND pending.registration_hash = witnessed.registration_hash AND pending.kind = witnessed.kind
            AND pending.source_hash = witnessed.source_hash;
      END LOOP;
      RETURN;
    END $function$`
})
