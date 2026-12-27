import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_research_writer') THEN
        BEGIN
          CREATE ROLE bayn_research_writer NOLOGIN NOINHERIT NOSUPERUSER
            NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        EXCEPTION
          WHEN duplicate_object OR unique_violation THEN NULL; -- Roles are shared across databases.
          WHEN insufficient_privilege THEN
            -- The production schema owner cannot provision logins. Keep research optional for Bayn startup.
            RAISE NOTICE 'Provision bayn_research_writer and reapply migration 0234 before enabling the research writer';
            RETURN;
        END;
      END IF;

      ALTER FUNCTION public.upsert_research_experiment(
        text, date, text, text[], text, double precision, double precision,
        double precision, double precision, text, jsonb, text, text, text, text
      ) SECURITY DEFINER SET search_path = public, pg_temp;

      GRANT USAGE ON SCHEMA public TO bayn_research_writer;
      GRANT SELECT ON TABLE public.research_experiments TO bayn_research_writer;
      -- 0233 revoked PUBLIC execution. This is the writer's only path to change a row.
      GRANT EXECUTE ON FUNCTION public.upsert_research_experiment(
        text, date, text, text[], text, double precision, double precision,
        double precision, double precision, text, jsonb, text, text, text, text
      ) TO bayn_research_writer;
    END $migration$`
})
