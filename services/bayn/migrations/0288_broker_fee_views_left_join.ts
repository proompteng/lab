import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Replace correlated target-list scalar subqueries on broker_fee_accrual_matches in
// broker_inventory_debits and broker_cash_fee_deltas with grouped LEFT JOINs so PostgreSQL
// plans a single scan / Hash Left Join instead of per-row SubPlan loops.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`CREATE OR REPLACE VIEW broker_inventory_debits AS
    SELECT
      f.account_id,
      f.data->'coinDebit'->>'symbol' AS symbol,
      (f.data->'coinDebit'->>'quantityAtoms')::numeric - COALESCE(m.matched_coin_quantity_atoms, 0) AS quantity_atoms,
      f.coin_cost_basis_micros AS cost_basis_micros,
      f.first_observed_at AS effective_at,
      f.posted_at IS NOT NULL AS posted
    FROM broker_fee_accounting f
    LEFT JOIN (
      SELECT
        account_id,
        activity_id,
        sum(coin_quantity_atoms) AS matched_coin_quantity_atoms
      FROM broker_fee_accrual_matches
      WHERE coin_quantity_atoms IS NOT NULL
      GROUP BY account_id, activity_id
    ) m ON m.account_id = f.account_id AND m.activity_id = f.activity_id
    WHERE f.data ? 'coinDebit'
    UNION ALL
    SELECT
      account_id,
      symbol,
      coin_quantity_atoms,
      expense_micros,
      observed_at,
      posted_at IS NOT NULL
    FROM broker_fee_accruals
    WHERE kind = 'COIN'`

  yield* sql`CREATE OR REPLACE VIEW broker_cash_fee_deltas AS
    SELECT
      f.account_id,
      f.net_amount_micros + COALESCE(m.matched_accrual_cash_micros, 0) AS cash_delta_micros,
      f.first_observed_at AS effective_at,
      f.posted_at
    FROM broker_fee_accounting f
    LEFT JOIN (
      SELECT
        account_id,
        activity_id,
        sum(accrual_cash_micros) AS matched_accrual_cash_micros
      FROM broker_fee_accrual_matches
      WHERE accrual_cash_micros IS NOT NULL
      GROUP BY account_id, activity_id
    ) m ON m.account_id = f.account_id AND m.activity_id = f.activity_id
    UNION ALL
    SELECT
      account_id,
      -cash_debit_micros,
      observed_at,
      posted_at
    FROM broker_fee_accruals
    WHERE kind = 'CASH'
    UNION ALL
    SELECT
      account_id,
      -cash_debit_micros,
      (data->'readEvidence'->>'observedAt')::timestamptz,
      posted_at
    FROM broker_fee_match_corrections`
})
