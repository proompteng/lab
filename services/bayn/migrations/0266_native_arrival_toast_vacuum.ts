import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  // Freezing compressed chunks can flood synchronous replication with full-page images.
  // Budget roughly two dirtied pages per 2 ms delay and log slow passes for attribution.
  yield* sql`ALTER TABLE native_arrival_chunks SET (
    toast.autovacuum_vacuum_cost_limit = 40,
    toast.log_autovacuum_min_duration = 1000
  )`
})
