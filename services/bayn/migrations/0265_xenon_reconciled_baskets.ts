import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutoverSql from './0265_xenon_reconciled_baskets.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutoverSql)
})
