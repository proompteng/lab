import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`CREATE TABLE IF NOT EXISTS public.broker_order_tails (
    tail_hash text PRIMARY KEY CHECK (tail_hash ~ '^[0-9a-f]{64}$'),
    schema_version text NOT NULL CHECK (schema_version = 'bayn.settled-order-tail.v1'),
    account_id text NOT NULL CHECK (length(account_id) > 0 AND account_id = btrim(account_id)),
    order_count integer NOT NULL CHECK (order_count > 0),
    orders jsonb NOT NULL CHECK (jsonb_typeof(orders) = 'array' AND jsonb_array_length(orders) = order_count),
    created_at timestamptz NOT NULL DEFAULT now()
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS broker_order_tails_account_created_idx
    ON public.broker_order_tails (account_id, created_at DESC)`

  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.broker_order_tails'::regclass
          AND tgname = 'broker_order_tails_append_only'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER broker_order_tails_append_only
          BEFORE UPDATE OR DELETE ON public.broker_order_tails
          FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.broker_order_tails'::regclass
          AND tgname = 'broker_order_tails_reject_truncate'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER broker_order_tails_reject_truncate
          BEFORE TRUNCATE ON public.broker_order_tails
          FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
    END $migration$`

  yield* sql`ALTER TABLE public.reconciliations ADD COLUMN IF NOT EXISTS settled_order_tail_hash text`

  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.reconciliations'::regclass
          AND conname = 'reconciliation_settled_order_tail_hash_format'
      ) THEN
        ALTER TABLE public.reconciliations
          ADD CONSTRAINT reconciliation_settled_order_tail_hash_format
          CHECK (settled_order_tail_hash IS NULL OR settled_order_tail_hash ~ '^[0-9a-f]{64}$');
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.reconciliations'::regclass
          AND conname = 'reconciliation_settled_order_tail_fk'
      ) THEN
        ALTER TABLE public.reconciliations
          ADD CONSTRAINT reconciliation_settled_order_tail_fk
          FOREIGN KEY (settled_order_tail_hash)
          REFERENCES public.broker_order_tails(tail_hash)
          ON DELETE RESTRICT NOT VALID;
      END IF;
    END $migration$`

  // CNPG owns the login; disposable databases intentionally do not have it.
  yield* sql`DO $migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        GRANT USAGE ON SCHEMA public TO bayn_audit_ro;
        GRANT SELECT ON TABLE public.broker_order_tails TO bayn_audit_ro;
      END IF;
    END $migration$`
})
