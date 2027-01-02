import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 2B: Persist in-flight Alpaca submit leases in a dedicated table outside public.intents
// so the 0177 enforce_intent_transition() trigger remains unchanged while WriterFence is released
// around unlocked broker preflight and POST /v2/orders.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`
    CREATE TABLE public.intent_submit_leases (
      intent_id text PRIMARY KEY REFERENCES public.intents(intent_id),
      account_id text NOT NULL,
      lease_expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `

  yield* sql`
    CREATE INDEX intent_submit_leases_account_expires_idx
      ON public.intent_submit_leases (account_id, lease_expires_at)
  `
})
