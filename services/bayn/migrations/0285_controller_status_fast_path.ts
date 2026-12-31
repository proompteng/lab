import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // Derive the lookup key for retained and new registrations without disabling immutability.
  yield* sql`ALTER TABLE system_qualification_registrations
    ADD COLUMN controller_plan_hash text GENERATED ALWAYS AS (
      payload_text::jsonb #>> '{obligations,configuration,controllerPlanHash}'
    ) STORED`

  yield* sql`CREATE INDEX system_qualification_registrations_controller_plan_window_idx
    ON system_qualification_registrations (controller_plan_hash, last_close_at, first_open_at)
    WHERE controller_plan_hash IS NOT NULL`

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
})
