import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // Hard-migrate new Jev System One MANAGE requests to v2: state.chart either binds to an attached
  // bayn_chart_image_<sha256> asset with legend or sets chart='UNAVAILABLE' with neither asset
  // nor legend. NOT VALID retains existing historical v1 rows without re-validating them, while
  // excluding MANAGE and v1 exit-advice state rows from previous_check so no new v1 MANAGE row
  // can be inserted. Unaffected ENTRY rows continue through previous_check.
  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.jev_evaluation_requests IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid = 'public.jev_evaluation_requests'::regclass
      AND conname = 'jev_evaluation_requests_check' AND contype = 'c';
    EXECUTE format($check$
      ALTER TABLE public.jev_evaluation_requests DROP CONSTRAINT jev_evaluation_requests_check,
        ADD CONSTRAINT jev_evaluation_requests_check CHECK (
          (
            (%s)
            AND (payload #>> '{request,state,task,decisionPurpose}') IS DISTINCT FROM 'MANAGE'
            AND (payload #>> '{request,state,schemaVersion}') IS DISTINCT FROM 'bayn.jev-exit-advice-state.v1'
          ) OR COALESCE(
            jsonb_typeof(payload) = 'object'
            AND payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
            AND payload->>'requestId' = request_id
            AND payload->>'cycleId' = cycle_id
            AND payload->>'authorityGenerationHash' = authority_generation_hash
            AND payload #>> '{request,model}' = 'jev-1.16.0'
            AND payload #>> '{request,state,schemaVersion}' = 'bayn.jev-exit-advice-state.v2'
            AND payload #>> '{request,state,symbol}' = payload->>'symbol'
            AND (payload->>'requestHash') ~ '^[0-9a-f]{64}$'
            AND jsonb_typeof(payload #> '{request,questions}') = 'object'
            AND (payload->>'expiresAt')::timestamptz > (payload->>'observedAt')::timestamptz
            AND payload #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
            AND (
              (
                NOT (payload->'request' ? 'assets')
                AND payload #>> '{request,state,chart}' = 'UNAVAILABLE'
                AND NOT (payload->'request'->'state' ? 'legend')
              )
              OR (
                jsonb_typeof(payload #> '{request,assets}') = 'object'
                AND (payload #>> '{request,state,chart}') ~ '^bayn_chart_image_[0-9a-f]{64}$'
                AND (payload #> '{request,assets}') ? (payload #>> '{request,state,chart}')
                AND jsonb_typeof(payload #> '{request,state,legend}') = 'object'
              )
            )
          , false)
        ) NOT VALID
    $check$, previous_check);
  END $migration$`
})
