import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutoverSql from './0269_xenon_marketable_entry_execution.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutoverSql)
})
