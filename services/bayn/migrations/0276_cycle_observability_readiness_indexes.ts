import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`
    CREATE INDEX IF NOT EXISTS position_snapshots_account_legacy_observed_at_idx
    ON position_snapshots (account_id, observed_at DESC)
    WHERE NOT ingestion_order_trusted
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS autonomous_cycles_run_unfinished_idx
    ON autonomous_cycles (qualification_run_id, execution_session_date DESC, created_at DESC, cycle_id)
    WHERE state IN ('PENDING', 'ACTIVE')
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS autonomous_cycles_run_terminal_idx
    ON autonomous_cycles (qualification_run_id, execution_session_date DESC, terminal_at DESC, cycle_id)
    WHERE state IN ('COMPLETED', 'NO_TRADE', 'BLOCKED')
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS autonomous_cycles_run_account_terminal_at_idx
    ON autonomous_cycles (qualification_run_id, account_id, terminal_at DESC)
    WHERE terminal_at IS NOT NULL
  `

  yield* sql`
    CREATE INDEX IF NOT EXISTS intents_account_nonterminal_idx
    ON intents (account_id, intent_id)
    WHERE state <> 'TERMINAL'
  `
})
