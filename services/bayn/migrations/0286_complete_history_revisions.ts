import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Scope complete-history revisions to the exact rows verified by BrokerEventStore.completeHistory.
// fills, accounting_transactions, and accounting_receipts already have full-table revision triggers
// from 0284_reconciliation_account_revisions; orders (all rows) and non-account/position broker_events
// get dedicated full-scope revision tracks in public.reconciliation_account_revisions.
const sources = [
  {
    table: 'orders',
    revisionKey: 'complete_history_orders',
    functionName: 'bump_complete_history_orders',
    filter: '',
  },
  {
    table: 'broker_events',
    revisionKey: 'complete_history_broker_events',
    functionName: 'bump_complete_history_broker_events',
    filter:
      "WHERE event_kind NOT IN ('ACCOUNT', 'POSITION') OR (source_event_id NOT LIKE 'account:%' AND source_event_id NOT LIKE 'position:%')",
  },
] as const

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  for (const { table, revisionKey, functionName, filter } of sources) {
    const accounts = (rows: string) => `SELECT COALESCE(account_id, '') AS account_id FROM ${rows} ${filter}`
    const bump = (query: string) => `
      INSERT INTO public.reconciliation_account_revisions (account_id, table_name)
      SELECT DISTINCT account_id, '${revisionKey}' FROM (${query}) AS changed
      ORDER BY account_id
      ON CONFLICT (account_id, table_name) DO UPDATE SET revision = EXCLUDED.revision;`

    yield* sql.unsafe(`CREATE FUNCTION public.${functionName}()
      RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
      BEGIN
        IF TG_OP = 'INSERT' THEN
          ${bump(accounts('new_rows'))}
        ELSIF TG_OP = 'DELETE' THEN
          ${bump(accounts('old_rows'))}
        ELSIF TG_OP = 'UPDATE' THEN
          ${bump(`${accounts('old_rows')} UNION ALL ${accounts('new_rows')}`)}
        ELSE
          ${bump("SELECT '' AS account_id")}
        END IF;
        RETURN NULL;
      END
      $fn$`)

    for (const [event, transition] of [
      ['INSERT', 'REFERENCING NEW TABLE AS new_rows'],
      ['DELETE', 'REFERENCING OLD TABLE AS old_rows'],
      ['UPDATE', 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows'],
      ['TRUNCATE', ''],
    ] as const) {
      yield* sql.unsafe(`CREATE TRIGGER complete_history_rev_${event.toLowerCase()}
        AFTER ${event} ON public.${table} ${transition}
        FOR EACH STATEMENT EXECUTE FUNCTION public.${functionName}()`)
    }
  }
})
