import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  yield* sql`CREATE FUNCTION public.compact_controller_status() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    DECLARE
      path CONSTANT text[] := '{positionHold,evidence,portfolio,brokerState,orders}';
      orders jsonb;
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN
        PERFORM public.witness_committed_system_evidence(OLD.controller_key, OLD.plan_hash);
        RETURN NULL;
      END IF;

      IF NEW.last_pass_orders_blob_sha256 IS NOT NULL OR NEW.last_pass IS NULL THEN
        RETURN NEW;
      END IF;
      orders := NEW.last_pass #> path;
      IF jsonb_typeof(orders) IS DISTINCT FROM 'array' OR orders = '[]'::jsonb THEN
        RETURN NEW;
      END IF;

      -- ON CONFLICT runs BEFORE INSERT even for a stale pass. Let the winning UPDATE retain it.
      IF TG_OP = 'INSERT' AND EXISTS (
        SELECT 1 FROM public.execution_controller_status WHERE controller_key = NEW.controller_key
      ) THEN
        RETURN NEW;
      END IF;
      NEW.last_pass_orders_blob_sha256 := sha256(convert_to(orders::text, 'UTF8'));
      INSERT INTO public.execution_controller_blob_sources(blob_sha256, kind, payload)
        VALUES (NEW.last_pass_orders_blob_sha256, 'ORDERS', orders)
        ON CONFLICT (blob_sha256) DO NOTHING;
      IF NOT FOUND AND NOT EXISTS (
        SELECT FROM public.execution_controller_blob_sources
        WHERE blob_sha256 = NEW.last_pass_orders_blob_sha256 AND kind = 'ORDERS'
          AND payload::text = orders::text
      ) THEN
        RAISE EXCEPTION 'controller order evidence mismatch' USING ERRCODE = '23514';
      END IF;
      NEW.last_pass := NEW.last_pass #- path;
      RETURN NEW;
    END
    $body$`
  yield* sql`CREATE TRIGGER execution_controller_status_compact
    BEFORE INSERT OR UPDATE ON public.execution_controller_status
    FOR EACH ROW EXECUTE FUNCTION public.compact_controller_status()`
})
