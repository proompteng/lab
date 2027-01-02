import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // Persist the minimum immutable evidence needed to rebuild and reprice an accepted EXIT
  // after a crash or transient quote failure without adding a second queue or FK table.
  yield* sql`ALTER TABLE public.jev_exit_advice_evaluations
    ADD COLUMN context_snapshot_id text CHECK (context_snapshot_id IS NULL OR context_snapshot_id ~ '^[0-9a-f]{64}$'),
    ADD COLUMN facts jsonb`

  // NOT VALID skips pre-0298 rows while enforcing non-null JSON object facts on all new EXIT writes.
  yield* sql`ALTER TABLE public.jev_exit_advice_evaluations
    ADD CONSTRAINT jev_exit_advice_evaluations_exit_evidence_check CHECK (
      (action = 'HOLD' AND context_snapshot_id IS NULL AND facts IS NULL)
      OR (action = 'EXIT' AND facts IS NOT NULL AND jsonb_typeof(facts) = 'object')
    ) NOT VALID`
})
