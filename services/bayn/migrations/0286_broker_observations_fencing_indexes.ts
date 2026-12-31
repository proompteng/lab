import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Add missing (account_id, admitted_at DESC) index on jev_be30_commands so
// broker_observations publish fencing (ticketUnfencedConditions) can short-circuit
// via an index probe instead of scanning historical commands.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE INDEX IF NOT EXISTS jev_be30_commands_account_admitted_at_idx
    ON jev_be30_commands (account_id, admitted_at DESC)`
})
