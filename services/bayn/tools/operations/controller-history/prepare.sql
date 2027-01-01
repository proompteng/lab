DO $prepare$
DECLARE
  history regclass := 'public.execution_controller_observations_legacy'::regclass;
BEGIN
  IF current_user <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = history)
    OR pg_partition_root(history) IS DISTINCT FROM 'public.execution_controller_observations'::regclass
    OR to_regclass('public.execution_controller_observations_superseded') IS NOT NULL THEN
    RAISE EXCEPTION 'expected the original attached history partition and its owner';
  END IF;
  IF to_regclass('public.execution_controller_observations_compact') IS NOT NULL THEN
    RAISE EXCEPTION 'already prepared, resume with CALL public.compact_controller_history(...)';
  END IF;

  CREATE TABLE public.execution_controller_observations_compact (
    LIKE public.execution_controller_observations INCLUDING CONSTRAINTS INCLUDING DEFAULTS,
    PRIMARY KEY (observation_id, recorded_at)
  );
  CREATE INDEX execution_controller_observations_compact_time
    ON public.execution_controller_observations_compact(controller_key, recorded_at);
  EXECUTE format(
    'ALTER TABLE public.execution_controller_observations_compact ADD CONSTRAINT compact_range CHECK (%s)',
    pg_get_partition_constraintdef(history)
  );

  CREATE FUNCTION public.verify_compact_controller_pass() RETURNS trigger
  LANGUAGE plpgsql AS $verify$
  DECLARE
    original public.execution_controller_observations_legacy%ROWTYPE;
    compact public.execution_controller_observations;
  BEGIN
    SELECT o.* INTO STRICT original FROM public.execution_controller_observations_legacy o
      WHERE o.observation_id = NEW.observation_id AND o.recorded_at = NEW.recorded_at
        AND o.controller_key = NEW.controller_key;
    IF original.orders_sha256 IS NOT NULL AND (
      original.orders_sha256 IS DISTINCT FROM NEW.orders_blob_sha256 OR NOT EXISTS (
        SELECT FROM public.execution_controller_order_sources s
        WHERE s.controller_key = original.controller_key AND s.orders_sha256 = original.orders_sha256
          AND s.observation_id = coalesce(original.orders_source_id, original.observation_id)
      )
    ) THEN
      RAISE EXCEPTION 'order source mismatch for pass %', NEW.observation_id;
    END IF;
    compact := NEW;
    IF public.replay_controller_status(compact)::text IS DISTINCT FROM public.replay_controller_status(original)::text THEN
      RAISE EXCEPTION 'replay mismatch for pass %', NEW.observation_id;
    END IF;
    NEW.inserted_xid := NULL;
    RETURN NEW;
  END
  $verify$;

  CREATE TRIGGER compact_pass BEFORE INSERT ON public.execution_controller_observations_compact
    FOR EACH ROW EXECUTE FUNCTION public.retain_controller_observations();
  CREATE TRIGGER verify_pass BEFORE INSERT ON public.execution_controller_observations_compact
    FOR EACH ROW EXECUTE FUNCTION public.verify_compact_controller_pass();
  CREATE TRIGGER compact_immutable BEFORE UPDATE OR DELETE ON public.execution_controller_observations_compact
    FOR EACH ROW EXECUTE FUNCTION public.reject_evidence_mutation();
  CREATE TRIGGER compact_no_truncate BEFORE TRUNCATE ON public.execution_controller_observations_compact
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation();

  CREATE PROCEDURE public.compact_controller_history(
    starts_at timestamptz, ends_at timestamptz, batch_size integer, max_batches integer
  ) LANGUAGE plpgsql AS $copy$
  DECLARE
    first_id bigint;
    last_id bigint;
    copied bigint;
    cursor_id bigint;
    cursor_at timestamptz;
  BEGIN
    IF (starts_at < ends_at AND batch_size BETWEEN 1 AND 1000 AND max_batches BETWEEN 1 AND 10000) IS NOT TRUE THEN
      RAISE EXCEPTION 'supply a half-open time range, 1..1000 rows per batch and 1..10000 batches';
    END IF;
    SELECT min(observation_id), max(observation_id) INTO first_id, last_id
      FROM public.execution_controller_observations_legacy
      WHERE recorded_at >= starts_at AND recorded_at < ends_at;
    IF first_id IS NULL THEN RETURN; END IF;
    cursor_id := first_id;
    cursor_at := '-infinity';
    FOR batch IN 1..max_batches LOOP
      SET LOCAL lock_timeout = '2s';
      WITH pending AS MATERIALIZED (
        SELECT o.observation_id, o.recorded_at
        FROM public.execution_controller_observations_legacy o
        WHERE (o.observation_id, o.recorded_at) > (cursor_id, cursor_at)
          AND o.observation_id <= last_id AND o.recorded_at >= starts_at AND o.recorded_at < ends_at
          AND NOT EXISTS (
            SELECT FROM public.execution_controller_observations_compact c
            WHERE (c.observation_id, c.recorded_at) > (cursor_id, cursor_at)
              AND (c.observation_id, c.recorded_at) = (o.observation_id, o.recorded_at)
          )
        ORDER BY o.observation_id, o.recorded_at LIMIT batch_size
      ), inserted AS (
        INSERT INTO public.execution_controller_observations_compact(observation_id, controller_key, recorded_at, status)
          SELECT o.observation_id, o.controller_key, o.recorded_at, public.replay_controller_status(o)
          FROM pending p JOIN public.execution_controller_observations_legacy o USING (observation_id, recorded_at)
        RETURNING observation_id, recorded_at
      )
      SELECT observation_id, recorded_at, count(*) OVER () INTO cursor_id, cursor_at, copied
        FROM inserted ORDER BY observation_id DESC, recorded_at DESC LIMIT 1;
      COMMIT;
      EXIT WHEN copied IS NULL OR copied < batch_size;
    END LOOP;
  END
  $copy$;
  REVOKE ALL ON PROCEDURE public.compact_controller_history(timestamptz, timestamptz, integer, integer) FROM PUBLIC;
END
$prepare$;
