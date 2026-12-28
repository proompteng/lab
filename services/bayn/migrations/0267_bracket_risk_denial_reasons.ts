import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  // Every retained event already satisfies the validated predecessor. Keep its full
  // predicate and enforce the two additional denial codes on writes without rescanning history.
  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.mutation_events IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid = 'public.mutation_events'::regclass
      AND conname = 'mutation_events_denial_reason_check' AND contype = 'c' AND convalidated;
    EXECUTE format($check$
      ALTER TABLE public.mutation_events DROP CONSTRAINT mutation_events_denial_reason_check,
        ADD CONSTRAINT mutation_events_denial_reason_check CHECK (
          (%s) OR (event_type = 'SUBMIT_DENIED' AND denial_reason IN (
            'PROJECTED_ENTRY_RISK_EXCEEDED', 'ENTRY_PROTECTION_UNVERIFIED'
          ))
        ) NOT VALID
    $check$, previous_check);
  END $migration$`
})
