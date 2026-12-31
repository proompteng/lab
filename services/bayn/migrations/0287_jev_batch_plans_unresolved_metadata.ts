import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Denormalize account_id, cycle_id, observed_at, and expires_at onto
// jev_batch_plans_unresolved so unresolved polling and terminal batch
// settlement avoid joining and detoasting the full jev_batch_plans table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  // Drain writers before changing their trigger. A blocked invocation of the old
  // function could otherwise append a bare batch ID after the backfill commits.
  yield* sql`LOCK TABLE jev_batch_plans IN SHARE ROW EXCLUSIVE MODE`

  yield* sql`ALTER TABLE jev_batch_plans_unresolved
    ADD COLUMN IF NOT EXISTS account_id text,
    ADD COLUMN IF NOT EXISTS cycle_id text,
    ADD COLUMN IF NOT EXISTS observed_at timestamptz,
    ADD COLUMN IF NOT EXISTS expires_at timestamptz`

  yield* sql`UPDATE jev_batch_plans_unresolved AS unresolved_plan
    SET
      account_id = cycle.account_id,
      cycle_id = plan.cycle_id,
      observed_at = (plan.payload->>'observedAt')::timestamptz,
      expires_at = (plan.payload->>'expiresAt')::timestamptz
    FROM jev_batch_plans AS plan
    JOIN autonomous_cycles AS cycle ON cycle.cycle_id = plan.cycle_id
    WHERE plan.batch_id = unresolved_plan.batch_id
      AND (
        unresolved_plan.account_id IS NULL
        OR unresolved_plan.cycle_id IS NULL
        OR unresolved_plan.observed_at IS NULL
        OR unresolved_plan.expires_at IS NULL
      )`

  yield* sql`CREATE OR REPLACE FUNCTION enqueue_unresolved_jev_batch_plan()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_account_id text;
      v_expires_at timestamptz;
    BEGIN
      SELECT cycle.account_id INTO v_account_id
      FROM autonomous_cycles AS cycle
      WHERE cycle.cycle_id = NEW.cycle_id;
      v_expires_at := (NEW.payload->>'expiresAt')::timestamptz;
      INSERT INTO jev_batch_plans_unresolved (batch_id, account_id, cycle_id, observed_at, expires_at)
      VALUES (NEW.batch_id, v_account_id, NEW.cycle_id, (NEW.payload->>'observedAt')::timestamptz, v_expires_at)
      ON CONFLICT (batch_id) DO UPDATE SET
        account_id = EXCLUDED.account_id,
        cycle_id = EXCLUDED.cycle_id,
        observed_at = EXCLUDED.observed_at,
        expires_at = EXCLUDED.expires_at;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE INDEX IF NOT EXISTS jev_batch_plans_unresolved_account_expires_idx
    ON jev_batch_plans_unresolved (account_id, expires_at, batch_id COLLATE "C")`
})
