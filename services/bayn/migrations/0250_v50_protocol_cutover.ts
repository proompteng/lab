import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutover from './0250_v50_protocol_cutover.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutover)
})
