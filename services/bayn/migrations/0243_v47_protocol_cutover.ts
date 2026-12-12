import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutover from './0242_v47_protocol_cutover.sql' with { type: 'text' }

// Loader ID 242 is already assigned to immutable controller order evidence.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutover)
})
