import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Per-account monotonic revision epochs for reconciliation fingerprinting +
// missing (account_id, broker_event_id) index on accounting_transactions.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE INDEX IF NOT EXISTS accounting_transactions_account_broker_event_idx
    ON accounting_transactions (account_id, broker_event_id)`

  yield* sql`CREATE TABLE IF NOT EXISTS reconciliation_account_revisions (
    account_id text NOT NULL,
    table_name text NOT NULL,
    revision bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, table_name)
  )`

  yield* sql`CREATE OR REPLACE FUNCTION bump_reconciliation_account_revision(
      p_account_id text,
      p_table_name text
    )
    RETURNS void
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF p_account_id IS NULL THEN
        RETURN;
      END IF;
      INSERT INTO reconciliation_account_revisions (account_id, table_name, revision)
      VALUES (p_account_id, p_table_name, 1)
      ON CONFLICT (account_id, table_name)
      DO UPDATE SET revision = reconciliation_account_revisions.revision + 1;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_account_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_table text := TG_ARGV[0];
    BEGIN
      IF TG_OP = 'INSERT' THEN
        PERFORM bump_reconciliation_account_revision(NEW.account_id, v_table);
      ELSIF TG_OP = 'DELETE' THEN
        PERFORM bump_reconciliation_account_revision(OLD.account_id, v_table);
      ELSE
        PERFORM bump_reconciliation_account_revision(NEW.account_id, v_table);
        IF OLD.account_id IS DISTINCT FROM NEW.account_id THEN
          PERFORM bump_reconciliation_account_revision(OLD.account_id, v_table);
        END IF;
      END IF;
      RETURN NULL;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_truncate_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_table text := TG_ARGV[0];
    BEGIN
      PERFORM bump_reconciliation_account_revision('__global__', v_table);
      RETURN NULL;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_broker_events_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.event_kind = 'FILL' THEN
          PERFORM bump_reconciliation_account_revision(NEW.account_id, 'fill_events');
        END IF;
      ELSIF TG_OP = 'DELETE' THEN
        IF OLD.event_kind = 'FILL' THEN
          PERFORM bump_reconciliation_account_revision(OLD.account_id, 'fill_events');
        END IF;
      ELSE
        IF NEW.event_kind = 'FILL' THEN
          PERFORM bump_reconciliation_account_revision(NEW.account_id, 'fill_events');
        END IF;
        IF OLD.event_kind = 'FILL' AND OLD.account_id IS DISTINCT FROM NEW.account_id THEN
          PERFORM bump_reconciliation_account_revision(OLD.account_id, 'fill_events');
        END IF;
      END IF;
      RETURN NULL;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_orders_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.parent_broker_order_id IS NOT NULL THEN
          PERFORM bump_reconciliation_account_revision(NEW.account_id, 'children');
        END IF;
      ELSIF TG_OP = 'DELETE' THEN
        IF OLD.parent_broker_order_id IS NOT NULL THEN
          PERFORM bump_reconciliation_account_revision(OLD.account_id, 'children');
        END IF;
      ELSE
        IF NEW.parent_broker_order_id IS NOT NULL OR OLD.parent_broker_order_id IS NOT NULL THEN
          PERFORM bump_reconciliation_account_revision(NEW.account_id, 'children');
          IF OLD.account_id IS DISTINCT FROM NEW.account_id THEN
            PERFORM bump_reconciliation_account_revision(OLD.account_id, 'children');
          END IF;
        END IF;
      END IF;
      RETURN NULL;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_receipts_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_new_account text;
      v_old_account text;
    BEGIN
      IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        SELECT account_id INTO v_new_account FROM broker_events WHERE event_id = NEW.broker_event_id;
        IF v_new_account IS NULL THEN
          SELECT account_id INTO v_new_account FROM accounting_transactions WHERE broker_event_id = NEW.broker_event_id LIMIT 1;
        END IF;
        PERFORM bump_reconciliation_account_revision(v_new_account, 'receipts');
      END IF;
      IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.broker_event_id IS DISTINCT FROM NEW.broker_event_id) THEN
        SELECT account_id INTO v_old_account FROM broker_events WHERE event_id = OLD.broker_event_id;
        IF v_old_account IS NULL THEN
          SELECT account_id INTO v_old_account FROM accounting_transactions WHERE broker_event_id = OLD.broker_event_id LIMIT 1;
        END IF;
        IF v_old_account IS DISTINCT FROM v_new_account THEN
          PERFORM bump_reconciliation_account_revision(v_old_account, 'receipts');
        END IF;
      END IF;
      RETURN NULL;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION trg_bump_reconciliation_mutations_revision()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_new_account text;
      v_old_account text;
    BEGIN
      IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        SELECT account_id INTO v_new_account FROM intents WHERE intent_id = NEW.intent_id;
        PERFORM bump_reconciliation_account_revision(v_new_account, 'mutations');
      END IF;
      IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.intent_id IS DISTINCT FROM NEW.intent_id) THEN
        SELECT account_id INTO v_old_account FROM intents WHERE intent_id = OLD.intent_id;
        IF v_old_account IS DISTINCT FROM v_new_account THEN
          PERFORM bump_reconciliation_account_revision(v_old_account, 'mutations');
        END IF;
      END IF;
      RETURN NULL;
    END
    $fn$`

  const directTables: readonly (readonly [string, string])[] = [
    ['accounting_transactions', 'tx'],
    ['fills', 'fills'],
    ['intents', 'intents'],
    ['broker_cash_settlements', 'settlements'],
    ['broker_fee_accounting', 'fees'],
    ['broker_fee_accruals', 'accruals'],
    ['broker_fee_accrual_matches', 'matches'],
    ['broker_fee_match_corrections', 'corrections'],
    ['broker_fee_posting_acknowledgements', 'acks'],
  ]

  for (const [table, key] of directTables) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS reconciliation_rev_${key} ON ${table}`)
    yield* sql.unsafe(
      `CREATE TRIGGER reconciliation_rev_${key} AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION trg_bump_reconciliation_account_revision('${key}')`,
    )
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS reconciliation_rev_${key}_trunc ON ${table}`)
    yield* sql.unsafe(
      `CREATE TRIGGER reconciliation_rev_${key}_trunc AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION trg_bump_reconciliation_truncate_revision('${key}')`,
    )
  }

  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_fill_events ON broker_events`
  yield* sql`CREATE TRIGGER reconciliation_rev_fill_events
    AFTER INSERT OR UPDATE OR DELETE ON broker_events
    FOR EACH ROW EXECUTE FUNCTION trg_bump_reconciliation_broker_events_revision()`
  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_fill_events_trunc ON broker_events`
  yield* sql`CREATE TRIGGER reconciliation_rev_fill_events_trunc
    AFTER TRUNCATE ON broker_events
    FOR EACH STATEMENT EXECUTE FUNCTION trg_bump_reconciliation_truncate_revision('fill_events')`

  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_children ON orders`
  yield* sql`CREATE TRIGGER reconciliation_rev_children
    AFTER INSERT OR UPDATE OR DELETE ON orders
    FOR EACH ROW EXECUTE FUNCTION trg_bump_reconciliation_orders_revision()`
  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_children_trunc ON orders`
  yield* sql`CREATE TRIGGER reconciliation_rev_children_trunc
    AFTER TRUNCATE ON orders
    FOR EACH STATEMENT EXECUTE FUNCTION trg_bump_reconciliation_truncate_revision('children')`

  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_receipts ON accounting_receipts`
  yield* sql`CREATE TRIGGER reconciliation_rev_receipts
    AFTER INSERT OR UPDATE OR DELETE ON accounting_receipts
    FOR EACH ROW EXECUTE FUNCTION trg_bump_reconciliation_receipts_revision()`
  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_receipts_trunc ON accounting_receipts`
  yield* sql`CREATE TRIGGER reconciliation_rev_receipts_trunc
    AFTER TRUNCATE ON accounting_receipts
    FOR EACH STATEMENT EXECUTE FUNCTION trg_bump_reconciliation_truncate_revision('receipts')`

  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_mutations ON mutation_events`
  yield* sql`CREATE TRIGGER reconciliation_rev_mutations
    AFTER INSERT OR UPDATE OR DELETE ON mutation_events
    FOR EACH ROW EXECUTE FUNCTION trg_bump_reconciliation_mutations_revision()`
  yield* sql`DROP TRIGGER IF EXISTS reconciliation_rev_mutations_trunc ON mutation_events`
  yield* sql`CREATE TRIGGER reconciliation_rev_mutations_trunc
    AFTER TRUNCATE ON mutation_events
    FOR EACH STATEMENT EXECUTE FUNCTION trg_bump_reconciliation_truncate_revision('mutations')`
})
