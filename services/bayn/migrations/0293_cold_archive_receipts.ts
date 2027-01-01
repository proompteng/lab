import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 19D-2: Immutable cold-archive receipt tables (public.native_arrival_archives and
// public.execution_controller_observation_archives) plus gated archived-chunk purge guard
// on public.native_arrival_chunks. 100% idempotent and non-superuser CNPG safe.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`CREATE TABLE IF NOT EXISTS public.native_arrival_archives (
    capture_id text PRIMARY KEY REFERENCES public.native_arrival_ends (capture_id) ON DELETE RESTRICT,
    schema_version text NOT NULL CHECK (schema_version = 'bayn.native-arrival-archive.v1'),
    chunk_schema_version text NOT NULL CHECK (
      chunk_schema_version IN ('bayn.native-arrival-chunk.v1', 'bayn.native-arrival-chunk.v2')
    ),
    through_ordinal bigint NOT NULL CHECK (through_ordinal >= 0),
    final_chunk_hash text NOT NULL CHECK (final_chunk_hash ~ '^[0-9a-f]{64}$'),
    data_s3_uri text NOT NULL CHECK (data_s3_uri ~ '^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/.+'),
    data_sha256 text NOT NULL CHECK (data_sha256 ~ '^[0-9a-f]{64}$'),
    data_bytes bigint NOT NULL CHECK (data_bytes > 0),
    manifest_s3_uri text NOT NULL CHECK (manifest_s3_uri ~ '^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/.+'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    source_receipt_s3_uri text NOT NULL CHECK (source_receipt_s3_uri ~ '^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/.+'),
    source_receipt_sha256 text NOT NULL CHECK (source_receipt_sha256 ~ '^[0-9a-f]{64}$'),
    verified_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`

  yield* sql`CREATE OR REPLACE FUNCTION public.validate_native_arrival_archive_receipt()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      v_last_chunk_hash text;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.capture_id, 49181));
      SELECT e.payload->>'lastChunkHash'
        INTO v_last_chunk_hash
        FROM public.native_arrival_ends AS e
        WHERE e.capture_id = NEW.capture_id;
      IF NOT FOUND OR v_last_chunk_hash IS NULL OR NEW.final_chunk_hash IS DISTINCT FROM v_last_chunk_hash THEN
        RAISE EXCEPTION 'native arrival archive receipt final_chunk_hash does not match sealed epoch end'
          USING ERRCODE = '23514';
      END IF;
      IF NOT EXISTS (
        SELECT 1
        FROM public.native_arrival_chunks AS c
        WHERE c.capture_id = NEW.capture_id
          AND c.ordinal = NEW.through_ordinal
          AND c.content_hash = NEW.final_chunk_hash
      ) THEN
        RAISE EXCEPTION 'native arrival archive receipt does not match retained final chunk at through_ordinal'
          USING ERRCODE = '23514';
      END IF;
      IF EXISTS (
        SELECT 1
        FROM public.native_arrival_chunks AS c
        WHERE c.capture_id = NEW.capture_id
          AND c.ordinal > NEW.through_ordinal
      ) THEN
        RAISE EXCEPTION 'native arrival archive receipt does not cover all retained chunks in sealed epoch'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.native_arrival_archives'::regclass
          AND tgname = 'native_arrival_archives_validate'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER native_arrival_archives_validate
          BEFORE INSERT ON public.native_arrival_archives
          FOR EACH ROW EXECUTE FUNCTION public.validate_native_arrival_archive_receipt();
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.native_arrival_archives'::regclass
          AND tgname = 'native_arrival_archives_immutable'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER native_arrival_archives_immutable
          BEFORE UPDATE OR DELETE ON public.native_arrival_archives
          FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.native_arrival_archives'::regclass
          AND tgname = 'native_arrival_archives_no_truncate'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER native_arrival_archives_no_truncate
          BEFORE TRUNCATE ON public.native_arrival_archives
          FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
    END $migration$`

  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_controller_observation_archives (
    partition_name text PRIMARY KEY CHECK (length(partition_name) > 0 AND partition_name = btrim(partition_name)),
    schema_version text NOT NULL CHECK (schema_version = 'bayn.controller-observation-archive.v1'),
    recorded_from timestamptz,
    recorded_to timestamptz NOT NULL,
    row_count bigint NOT NULL CHECK (row_count >= 0),
    min_observation_id bigint,
    max_observation_id bigint,
    data_s3_uri text NOT NULL CHECK (data_s3_uri ~ '^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/.+'),
    data_sha256 text NOT NULL CHECK (data_sha256 ~ '^[0-9a-f]{64}$'),
    data_bytes bigint NOT NULL CHECK (data_bytes > 0),
    verified_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (recorded_from IS NULL OR recorded_from < recorded_to),
    CHECK (
      (row_count = 0 AND min_observation_id IS NULL AND max_observation_id IS NULL)
      OR (
        row_count > 0
        AND min_observation_id IS NOT NULL
        AND max_observation_id IS NOT NULL
        AND min_observation_id <= max_observation_id
      )
    )
  )`

  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.execution_controller_observation_archives'::regclass
          AND tgname = 'execution_controller_observation_archives_immutable'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER execution_controller_observation_archives_immutable
          BEFORE UPDATE OR DELETE ON public.execution_controller_observation_archives
          FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.execution_controller_observation_archives'::regclass
          AND tgname = 'execution_controller_observation_archives_no_truncate'
          AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER execution_controller_observation_archives_no_truncate
          BEFORE TRUNCATE ON public.execution_controller_observation_archives
          FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation();
      END IF;
    END $migration$`

  yield* sql`CREATE OR REPLACE FUNCTION public.guard_native_arrival_chunks_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
      END IF;
      IF TG_OP = 'DELETE' THEN
        IF current_setting('bayn.allow_archived_chunk_purge', true) IS NOT DISTINCT FROM 'on'
          AND EXISTS (
            SELECT 1
            FROM public.native_arrival_ends AS e
            WHERE e.capture_id = OLD.capture_id
          )
          AND EXISTS (
            SELECT 1
            FROM public.native_arrival_archives AS a
            WHERE a.capture_id = OLD.capture_id
              AND a.verified_at IS NOT NULL
              AND a.through_ordinal >= OLD.ordinal
          )
        THEN
          RETURN OLD;
        END IF;
        RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
      END IF;
      RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
    END
    $function$`

  yield* sql`DO $migration$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger AS t
        JOIN pg_proc AS p ON p.oid = t.tgfoid
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE t.tgrelid = 'public.native_arrival_chunks'::regclass
          AND t.tgname = 'native_arrival_chunks_immutable'
          AND NOT t.tgisinternal
          AND n.nspname = 'public'
          AND p.proname = 'guard_native_arrival_chunks_mutation'
      ) THEN
        DROP TRIGGER IF EXISTS native_arrival_chunks_immutable ON public.native_arrival_chunks;
        CREATE TRIGGER native_arrival_chunks_immutable
          BEFORE UPDATE OR DELETE ON public.native_arrival_chunks
          FOR EACH ROW EXECUTE FUNCTION public.guard_native_arrival_chunks_mutation();
      END IF;
    END $migration$`

  // CNPG owns the login; disposable databases intentionally do not have it.
  yield* sql`DO $migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        GRANT USAGE ON SCHEMA public TO bayn_audit_ro;
        GRANT SELECT ON TABLE
          public.execution_controller_observation_archives,
          public.native_arrival_archives
        TO bayn_audit_ro;
      END IF;
    END $migration$`
})
