import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Forward idempotent grant reconciliation for CNPG-managed bayn_research_writer.
// Works both on fresh databases and on live databases where migration 0234 recorded
// a skip before CNPG provisioned the login role, without blocking Bayn startup if absent.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DO $migration$
    BEGIN
      ALTER FUNCTION public.upsert_research_experiment(
        text, date, text, text[], text, double precision, double precision,
        double precision, double precision, text, jsonb, text, text, text, text
      ) SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

      REVOKE ALL ON FUNCTION public.upsert_research_experiment(
        text, date, text, text[], text, double precision, double precision,
        double precision, double precision, text, jsonb, text, text, text, text
      ) FROM PUBLIC;

      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_research_writer') THEN
        -- CNPG owns the login role. Keep research writer optional so an absent role never blocks Bayn startup.
        RAISE NOTICE 'CNPG managed role bayn_research_writer is absent; skipping optional research writer grants without blocking Bayn startup';
        RETURN;
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_database
        WHERE datname = current_database() AND pg_has_role(current_user, datdba, 'USAGE')
      ) THEN
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO bayn_research_writer', current_database());
      END IF;

      GRANT USAGE ON SCHEMA public TO bayn_research_writer;
      GRANT SELECT ON TABLE public.research_experiments TO bayn_research_writer;
      -- PUBLIC execute is revoked above; this function is the writer's only path to change a row.
      GRANT EXECUTE ON FUNCTION public.upsert_research_experiment(
        text, date, text, text[], text, double precision, double precision,
        double precision, double precision, text, jsonb, text, text, text, text
      ) TO bayn_research_writer;
    END $migration$`
})
