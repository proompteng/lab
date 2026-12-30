import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutoverSql from './0261_v59_session_schedule.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutoverSql)
})
