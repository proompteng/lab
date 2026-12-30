import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import cutoverSql from './0272_v60_order_flow_cutover.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(cutoverSql)
})
