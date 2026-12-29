import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  // Replayed receipts still run both triggers. Exclude only the exact durable key before decoding
  // any registration JSON. Other registrations can still need this same event in the same snapshot.
  yield* sql`CREATE OR REPLACE FUNCTION public.queue_system_evidence(s_kind text, s_hash text, s_at timestamptz,
    s_window_at timestamptz, s_issued_at timestamptz, s_account text, s_generation text,
    s_controller text, s_plan text, s_correct boolean) RETURNS void LANGUAGE plpgsql AS $function$
  DECLARE observed_at timestamptz := clock_timestamp();
  BEGIN
    IF s_hash IS NULL OR s_at IS NULL THEN RETURN; END IF;
    s_window_at := coalesce(s_window_at, s_at);
    WITH unwitnessed AS MATERIALIZED (
      SELECT r.registration_hash, r.first_open_at, r.last_close_at, r.program, r.payload_text::jsonb AS payload
      FROM public.system_qualification_registrations r
      WHERE (r.program = 'BAYN_OPERATIONAL_RELIABILITY' OR r.last_close_at >= observed_at - interval '1 day')
        AND NOT EXISTS (
          SELECT 1 FROM public.system_durable_observations prior
          WHERE prior.registration_hash = r.registration_hash AND prior.kind = s_kind AND prior.source_hash = s_hash
        )
    ), windows AS (
      SELECT registration_hash, first_open_at, payload,
        last_close_at + CASE WHEN program = 'BAYN_OPERATIONAL_RELIABILITY'
          THEN make_interval(secs => greatest(
            (payload #>> '{obligations,decisionWindowMs}')::double precision,
            (payload #>> '{obligations,reconciliationFreshnessMs}')::double precision) / 1000)
          ELSE interval '0' END AS cutoff
      FROM unwitnessed
    )
    INSERT INTO public.system_pending_evidence(registration_hash, kind, source_hash, source_at, correct)
      SELECT registration.registration_hash, s_kind, s_hash, s_at, s_correct
      FROM windows registration
      CROSS JOIN LATERAL jsonb_array_elements(registration.payload->'policies') policy
      JOIN public.authority_generations generation ON generation.generation_hash = policy->>'authorityGenerationHash'
      WHERE policy->>'policy' = 'JEV'
        AND registration.cutoff >= observed_at - interval '1 day'
        AND (s_kind IN ('RECONCILIATION', 'CONTROLLER') OR generation.generation_hash = s_generation)
        AND (s_kind = 'CONTROLLER' OR generation.account_id = s_account)
        AND (s_kind <> 'CONTROLLER' OR (generation.broker_identity_hash = s_controller
          AND registration.payload #>> '{obligations,configuration,controllerPlanHash}' = s_plan))
        AND ((s_kind = 'MUTATION' AND s_at >= registration.first_open_at)
          OR (s_kind = 'BATCH' AND s_window_at >= registration.first_open_at AND s_window_at < registration.cutoff)
          OR (s_kind IN ('DECISION', 'RECONCILIATION', 'CONTROLLER')
            AND (s_window_at BETWEEN registration.first_open_at AND registration.cutoff
              OR s_issued_at BETWEEN registration.first_open_at AND registration.cutoff)))
      ON CONFLICT DO NOTHING;
  END $function$`
})
