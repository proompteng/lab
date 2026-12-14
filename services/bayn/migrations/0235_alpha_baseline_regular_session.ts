import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // The trading cycle uses regular hours, while baseline acquisition can begin in the data session.
  yield* sql`DO $migration$
    DECLARE
      definition text := pg_get_functiondef('public.guard_alpha_baseline_preparation()'::regprocedure);
      old_bounds text := $old$AND cycle.execution_open_at=(scope #>> '{nativeSession,openAt}')::timestamptz
          AND cycle.execution_close_at=(scope #>> '{nativeSession,closeAt}')::timestamptz
          AND (source #>> '{acquisition,startedAt}')::timestamptz>=cycle.execution_open_at$old$;
      new_bounds text := $new$AND cycle.execution_open_at=(scope #>> '{providerSession,regularOpenAt}')::timestamptz
          AND cycle.execution_close_at=(scope #>> '{providerSession,regularCloseAt}')::timestamptz
          AND (source #>> '{acquisition,startedAt}')::timestamptz>=(scope #>> '{nativeSession,openAt}')::timestamptz$new$;
    BEGIN
      IF strpos(definition, old_bounds) = 0 THEN
        RAISE EXCEPTION 'unexpected alpha baseline session guard predecessor' USING ERRCODE = '55000';
      END IF;
      EXECUTE replace(definition, old_bounds, new_bounds);
    END $migration$`
})
