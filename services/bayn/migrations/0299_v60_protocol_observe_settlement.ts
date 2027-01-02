import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import settlementSql from './0299_v60_protocol_observe_settlement.sql' with { type: 'text' }

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(settlementSql)
})
