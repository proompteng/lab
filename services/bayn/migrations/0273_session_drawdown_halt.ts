import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  // Preserve the full constraint installed by 0267, including its NOT VALID
  // state. The new code is valid only for a denial before broker submission.
  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.mutation_events IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid = 'public.mutation_events'::regclass
      AND conname = 'mutation_events_denial_reason_check' AND contype = 'c';
    EXECUTE format($check$
      ALTER TABLE public.mutation_events DROP CONSTRAINT mutation_events_denial_reason_check,
        ADD CONSTRAINT mutation_events_denial_reason_check CHECK (
          (%s) OR (event_type = 'SUBMIT_DENIED' AND denial_reason = 'SESSION_DRAWDOWN_HALTED')
        ) NOT VALID
    $check$, previous_check);
  END $migration$`
})
