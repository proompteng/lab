import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutover from './0242_v47_protocol_cutover.sql' with { type: 'text' }

// Loader IDs 242 and 243 are already assigned to controller order evidence and mutation observation fence.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutover)
})
