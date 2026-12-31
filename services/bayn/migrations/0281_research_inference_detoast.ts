import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Eliminate full-table TOAST detoasts on research_inference_receipts and research_inference_runs
// during expense coverage, continuation, and pending queue polling.
// Stored generated columns are maintained by PostgreSQL DDL without firing DML update triggers,
// preserving the immutable evidence invariants on both tables.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`ALTER TABLE research_inference_receipts
    ADD COLUMN IF NOT EXISTS schema_version text GENERATED ALWAYS AS (payload->>'schemaVersion') STORED,
    ADD COLUMN IF NOT EXISTS has_cost_pico_usd boolean GENERATED ALWAYS AS ((payload->>'costPicoUsd') IS NOT NULL) STORED,
    ADD COLUMN IF NOT EXISTS outcome text GENERATED ALWAYS AS (payload->>'outcome') STORED`

  yield* sql`ALTER TABLE research_inference_runs
    ADD COLUMN IF NOT EXISTS has_cost_basis boolean GENERATED ALWAYS AS ((payload->>'costBasis') IS NOT NULL) STORED`

  yield* sql`CREATE INDEX IF NOT EXISTS research_inference_receipts_pending_priced_idx
    ON research_inference_receipts (run_id)
    WHERE verified_at IS NULL AND has_cost_pico_usd`
})
