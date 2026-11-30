import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // Baselines may be acquired within the IEX data session. Durable trading cycles use regular hours.
  yield* sql`CREATE OR REPLACE FUNCTION guard_alpha_baseline_preparation() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE source jsonb := NEW.payload_text::jsonb; scope jsonb := NEW.scope_text::jsonb;
      actual timestamptz := clock_timestamp(); parameters_hash text;
    BEGIN
      NEW.recorded_at := date_trunc('milliseconds',actual)
        + CASE WHEN actual>date_trunc('milliseconds',actual) THEN interval '1 millisecond' ELSE interval '0' END;
      parameters_hash := encode(sha256(convert_to((NEW.payload_text::json->'policy')::text,'UTF8')),'hex');
      IF NOT EXISTS (
        SELECT 1 FROM autonomous_cycles cycle JOIN authority_generations generation ON generation.generation_hash=NEW.authority_generation_hash
        WHERE cycle.cycle_id=NEW.cycle_id AND cycle.account_id=NEW.account_id AND cycle.strategy_name='jev'
          AND cycle.qualification_run_id=COALESCE(generation.qualification_run_id,generation.research_plan_hash,generation.generation_hash)
          AND cycle.execution_session_date=NEW.session_date
          AND (generation.account_id IS NULL OR generation.account_id=NEW.account_id)
          AND (generation.strategy_parameter_hash IS NULL OR generation.strategy_parameter_hash=parameters_hash)
          AND (generation.strategy_protocol_hash IS NULL OR generation.strategy_protocol_hash=cycle.strategy_protocol_hash)
          AND cycle.execution_open_at=(scope #>> '{providerSession,regularOpenAt}')::timestamptz
          AND cycle.execution_close_at=(scope #>> '{providerSession,regularCloseAt}')::timestamptz
          AND (source #>> '{acquisition,startedAt}')::timestamptz>=(scope #>> '{nativeSession,openAt}')::timestamptz
          AND NEW.recorded_at<cycle.execution_close_at
      ) OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(source #> '{calendar,sessions}') session
        WHERE session=scope->'nativeSession' AND (session->>'date')::date=NEW.session_date)
        OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(source #> '{calendar,providerSessions}') session
        WHERE session=scope->'providerSession' AND (session->>'date')::date=NEW.session_date) THEN
        RAISE EXCEPTION 'prepared baseline differs from its native cycle, authority or calendar' USING ERRCODE='23514';
      END IF;
      IF (source #>> '{acquisition,startedAt}')::timestamptz < (scope #>> '{providerSession,regularOpenAt}')::timestamptz
        AND (EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(source #> '{acquisition,query,symbols}') requested(symbol)
          WHERE NOT coalesce(
            (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'priorSessions'])::numeric
              >= (source #>> '{acquisition,query,minimumSessions}')::numeric
            AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'prevClose'])::numeric > 0
            AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'atr14Ratio'])::numeric > 0
            AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'atr14Ratio'])::numeric <= 0.5, false)
        ) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(source #> '{acquisition,query,noiseAreaSymbols}') requested(symbol)
            CROSS JOIN jsonb_array_elements_text(source #> '{policy,noiseArea,checkpointMinutesFromOpen}') checkpoint(minute)
          WHERE NOT coalesce(
            (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'avgSwingByCheckpoint',checkpoint.minute])::numeric > 0
            AND (source #>> ARRAY['acquisition','trailingBaseline','symbols',requested.symbol,'avgSwingByCheckpoint',checkpoint.minute])::numeric <= 0.5, false)
        )) THEN
        RAISE EXCEPTION 'preopen baseline preparation requires complete symbol and noise-checkpoint coverage' USING ERRCODE='23514';
      END IF;
      RETURN NEW;
    END $function$`
})
