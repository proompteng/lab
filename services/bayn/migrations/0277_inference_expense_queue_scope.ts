import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Scope columns/index on inference_expense_source_pending, partial index on unverified
// inference_expense_quotes, and trigger-maintained jev_batch_plans_unresolved queue.
// Uses unqualified relation names so isolated schema fixtures (matching 0173/0197) work identically.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE INDEX IF NOT EXISTS inference_expense_quotes_unverified_idx
    ON inference_expense_quotes (account_id, quote_hash COLLATE "C")
    WHERE verified_at IS NULL`

  yield* sql`ALTER TABLE inference_expense_source_pending
    ADD COLUMN IF NOT EXISTS account_id text,
    ADD COLUMN IF NOT EXISTS execution_session_date date`

  yield* sql`UPDATE inference_expense_source_pending AS pending
    SET account_id = cycle.account_id,
        execution_session_date = cycle.execution_session_date
    FROM jev_evaluation_requests AS request
    JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
    WHERE request.request_id = pending.request_id
      AND (pending.account_id IS NULL OR pending.execution_session_date IS NULL)`

  yield* sql`CREATE OR REPLACE FUNCTION populate_inference_expense_source_pending_scope()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF NEW.account_id IS NULL OR NEW.execution_session_date IS NULL THEN
        SELECT cycle.account_id, cycle.execution_session_date
        INTO NEW.account_id, NEW.execution_session_date
        FROM jev_evaluation_requests AS request
        JOIN autonomous_cycles AS cycle ON cycle.cycle_id = request.cycle_id
        WHERE request.request_id = NEW.request_id;
      END IF;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS populate_inference_expense_source_pending_scope
    ON inference_expense_source_pending`
  yield* sql`CREATE TRIGGER populate_inference_expense_source_pending_scope
    BEFORE INSERT ON inference_expense_source_pending
    FOR EACH ROW EXECUTE FUNCTION populate_inference_expense_source_pending_scope()`

  yield* sql`CREATE INDEX IF NOT EXISTS inference_expense_source_pending_scope_idx
    ON inference_expense_source_pending (account_id, execution_session_date, request_id)`

  yield* sql`CREATE TABLE IF NOT EXISTS jev_batch_plans_unresolved (
    batch_id text PRIMARY KEY REFERENCES jev_batch_plans (batch_id) ON DELETE CASCADE
  )`

  yield* sql`CREATE OR REPLACE FUNCTION enqueue_unresolved_jev_batch_plan()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      INSERT INTO jev_batch_plans_unresolved (batch_id)
      VALUES (NEW.batch_id)
      ON CONFLICT (batch_id) DO NOTHING;
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION dequeue_unresolved_jev_batch_plan()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      DELETE FROM jev_batch_plans_unresolved
      WHERE batch_id = NEW.batch_id;
      RETURN NEW;
    END
    $fn$`

  yield* sql`DROP TRIGGER IF EXISTS enqueue_unresolved_jev_batch_plan
    ON jev_batch_plans`
  yield* sql`CREATE TRIGGER enqueue_unresolved_jev_batch_plan
    AFTER INSERT ON jev_batch_plans
    FOR EACH ROW EXECUTE FUNCTION enqueue_unresolved_jev_batch_plan()`

  yield* sql`DROP TRIGGER IF EXISTS dequeue_unresolved_jev_batch_plan
    ON jev_batch_results`
  yield* sql`CREATE TRIGGER dequeue_unresolved_jev_batch_plan
    AFTER INSERT ON jev_batch_results
    FOR EACH ROW EXECUTE FUNCTION dequeue_unresolved_jev_batch_plan()`

  yield* sql`INSERT INTO jev_batch_plans_unresolved (batch_id)
    SELECT plan.batch_id
    FROM jev_batch_plans AS plan
    WHERE NOT EXISTS (
      SELECT 1 FROM jev_batch_results AS result
      WHERE result.batch_id = plan.batch_id
    )
    ON CONFLICT (batch_id) DO NOTHING`
})
