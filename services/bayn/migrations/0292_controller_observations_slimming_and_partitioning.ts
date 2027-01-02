import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 19D-1: Transparent storage-layer slimming of execution_controller_observations via
// content-addressed execution_controller_blob_sources, direct promoted columns with an
// inserted_xid xid8 tamper guard, and zero-rewrite weekly RANGE (recorded_at) partitioning
// via ATTACH PARTITION in public.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // Acquire locks in runtime write order (status -> observations -> legacy order_sources) to avoid AB-BA deadlocks.
  yield* sql`LOCK TABLE
    public.execution_controller_status,
    public.execution_controller_observations,
    public.execution_controller_order_sources
    IN ACCESS EXCLUSIVE MODE`

  // 1. Content-addressed append-only blob store (not granted directly to bayn_audit_ro;
  //    rehydrated via SECURITY DEFINER replay_controller_status).
  yield* sql`CREATE TABLE IF NOT EXISTS public.execution_controller_blob_sources (
    blob_sha256 bytea PRIMARY KEY CHECK (octet_length(blob_sha256) = 32),
    kind text NOT NULL CHECK (kind IN ('ORDERS', 'CALENDAR', 'ENTRY_ABSTENTION', 'HOLD_SOURCE')),
    payload jsonb NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_blob_sources_immutable
    ON public.execution_controller_blob_sources`
  yield* sql`CREATE TRIGGER execution_controller_blob_sources_immutable
    BEFORE UPDATE OR DELETE ON public.execution_controller_blob_sources
    FOR EACH ROW EXECUTE FUNCTION public.reject_evidence_mutation()`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_blob_sources_no_truncate
    ON public.execution_controller_blob_sources`
  yield* sql`CREATE TRIGGER execution_controller_blob_sources_no_truncate
    BEFORE TRUNCATE ON public.execution_controller_blob_sources
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation()`

  // 2. Migrate execution_controller_status from last_pass_orders_source_id/sha256
  //    to last_pass_orders_blob_sha256 REFERENCES public.execution_controller_blob_sources(blob_sha256).
  yield* sql`ALTER TABLE public.execution_controller_status
    ADD COLUMN IF NOT EXISTS last_pass_orders_blob_sha256 bytea
      REFERENCES public.execution_controller_blob_sources(blob_sha256)`

  yield* sql`DO $migration$
  DECLARE
    v_has_legacy_ref boolean;
    v_missing_count bigint;
  BEGIN
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'execution_controller_status'
        AND column_name = 'last_pass_orders_source_id'
    ) INTO v_has_legacy_ref;

    IF v_has_legacy_ref THEN
      SELECT count(*)
      INTO v_missing_count
      FROM public.execution_controller_status AS s
      LEFT JOIN public.execution_controller_observations AS o
        ON o.controller_key = s.controller_key
       AND o.observation_id = s.last_pass_orders_source_id
       AND o.orders_sha256 = s.last_pass_orders_sha256
       AND o.orders_source_id IS NULL
      WHERE s.last_pass_orders_source_id IS NOT NULL
        AND (
          o.observation_id IS NULL
          OR jsonb_typeof(o.status #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}') IS DISTINCT FROM 'array'
          OR (o.status #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}') = '[]'::jsonb
          OR pg_catalog.sha256(
            pg_catalog.convert_to(
              (o.status #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}')::text,
              'UTF8'
            )
          ) IS DISTINCT FROM s.last_pass_orders_sha256
        );

      IF v_missing_count > 0 THEN
        RAISE EXCEPTION 'execution_controller_status contains unverifiable legacy order reference'
          USING ERRCODE = '23514';
      END IF;

      INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
      SELECT DISTINCT
        s.last_pass_orders_sha256,
        'ORDERS',
        o.status #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}'
      FROM public.execution_controller_status AS s
      JOIN public.execution_controller_observations AS o
        ON o.controller_key = s.controller_key
       AND o.observation_id = s.last_pass_orders_source_id
       AND o.orders_sha256 = s.last_pass_orders_sha256
       AND o.orders_source_id IS NULL
      WHERE s.last_pass_orders_source_id IS NOT NULL
      ON CONFLICT (blob_sha256) DO NOTHING;

      DROP TRIGGER IF EXISTS execution_controller_status_orders_ref ON public.execution_controller_status;
      DROP TRIGGER IF EXISTS execution_controller_status_transition ON public.execution_controller_status;
      DROP TRIGGER IF EXISTS retain_execution_controller_observation ON public.execution_controller_status;

      UPDATE public.execution_controller_status
      SET last_pass_orders_blob_sha256 = last_pass_orders_sha256
      WHERE last_pass_orders_source_id IS NOT NULL;

      ALTER TABLE public.execution_controller_status
        DROP CONSTRAINT IF EXISTS execution_controller_status_orders_ref_pair,
        DROP CONSTRAINT IF EXISTS execution_controller_status_orders_ref_shape,
        DROP COLUMN last_pass_orders_source_id,
        DROP COLUMN last_pass_orders_sha256;
    END IF;
  END
  $migration$`

  yield* sql`ALTER TABLE public.execution_controller_status
    DROP CONSTRAINT IF EXISTS execution_controller_status_orders_ref_shape,
    ADD CONSTRAINT execution_controller_status_orders_ref_shape CHECK (
      last_pass_orders_blob_sha256 IS NULL
      OR (
        octet_length(last_pass_orders_blob_sha256) = 32
        AND jsonb_typeof(last_pass) = 'object'
        AND jsonb_typeof(last_pass #> '{positionHold,evidence,portfolio,brokerState}') = 'object'
        AND last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NULL
      )
    )`

  yield* sql`CREATE OR REPLACE FUNCTION public.verify_execution_controller_status_orders_ref()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.last_pass_orders_blob_sha256 IS NULL
        OR octet_length(NEW.last_pass_orders_blob_sha256) <> 32
        OR NEW.last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL
        OR jsonb_typeof(NEW.last_pass #> '{positionHold,evidence,portfolio,brokerState}') IS DISTINCT FROM 'object'
        OR NOT EXISTS (
          SELECT 1
          FROM public.execution_controller_blob_sources AS b
          WHERE b.blob_sha256 = NEW.last_pass_orders_blob_sha256
            AND b.kind = 'ORDERS'
            AND jsonb_typeof(b.payload) = 'array'
            AND b.payload <> '[]'::jsonb
        ) THEN
        RAISE EXCEPTION 'invalid execution controller status broker order reference' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_status_orders_ref ON public.execution_controller_status`
  yield* sql`CREATE TRIGGER execution_controller_status_orders_ref
    BEFORE INSERT OR UPDATE ON public.execution_controller_status
    FOR EACH ROW
    WHEN (NEW.last_pass_orders_blob_sha256 IS NOT NULL)
    EXECUTE FUNCTION public.verify_execution_controller_status_orders_ref()`

  yield* sql`CREATE OR REPLACE FUNCTION public.enforce_execution_controller_status_transition()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'execution controller status cannot be deleted' USING ERRCODE = '55000';
      END IF;
      IF TG_OP = 'INSERT' THEN
        RETURN NEW;
      END IF;
      IF NEW.controller_key <> OLD.controller_key THEN
        RAISE EXCEPTION 'execution controller identity is immutable' USING ERRCODE = '55000';
      END IF;
      IF NEW.next_sequence < OLD.next_sequence THEN
        RAISE EXCEPTION 'execution controller sequence cannot move backward' USING ERRCODE = '23514';
      END IF;
      IF NEW.plan_hash <> OLD.plan_hash
         AND OLD.plan_hash <> repeat('0', 64)
         AND NOT (
           (
             OLD.active = false
             AND NEW.active = true
             AND NEW.epoch = OLD.epoch
             AND NEW.next_sequence = OLD.next_sequence
           )
           OR (
             OLD.active = true
             AND NEW.active = true
             AND NEW.epoch = OLD.epoch + 1
             AND NEW.next_sequence = OLD.next_sequence
             AND NEW.last_sequence IS NULL
             AND NEW.last_outcome IS NULL
             AND NEW.last_receipt_hash IS NULL
             AND NEW.completed_at IS NULL
             AND NEW.next_due_at IS NULL
             AND NEW.last_pass IS NULL
             AND NEW.last_pass_orders_blob_sha256 IS NULL
           )
         ) THEN
        RAISE EXCEPTION 'execution controller plan change requires inactive activation or an exact atomic successor'
          USING ERRCODE = '23514';
      END IF;
      IF OLD.active = false
         AND NEW.active = true
         AND NEW.epoch = OLD.epoch
         AND NEW.next_sequence = OLD.next_sequence
         AND (
           NEW.last_sequence IS NOT NULL
           OR NEW.last_outcome IS NOT NULL
           OR NEW.last_receipt_hash IS NOT NULL
           OR NEW.completed_at IS NOT NULL
           OR NEW.next_due_at IS NOT NULL
           OR NEW.last_pass IS NOT NULL
           OR NEW.last_pass_orders_blob_sha256 IS NOT NULL
         ) THEN
        RAISE EXCEPTION 'execution controller activation cannot inherit prior completion evidence'
          USING ERRCODE = '23514';
      END IF;
      IF NEW.epoch < OLD.epoch
         OR (
           NEW.epoch = OLD.epoch
           AND (
             NEW.next_sequence < OLD.next_sequence
             OR (
               NEW.next_sequence = OLD.next_sequence
               AND NOT (
                 (OLD.active = false AND NEW.active = true)
                 OR (
                   OLD.plan_hash = repeat('0', 64)
                   AND NEW.plan_hash <> OLD.plan_hash
                   AND OLD.active = true
                   AND NEW.active = true
                   AND NEW.last_sequence IS NOT DISTINCT FROM OLD.last_sequence
                   AND NEW.last_outcome IS NOT DISTINCT FROM OLD.last_outcome
                   AND NEW.last_receipt_hash IS NOT DISTINCT FROM OLD.last_receipt_hash
                   AND NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at
                   AND NEW.next_due_at IS NOT DISTINCT FROM OLD.next_due_at
                   AND NEW.last_pass IS NOT DISTINCT FROM OLD.last_pass
                   AND NEW.last_pass_orders_blob_sha256 IS NOT DISTINCT FROM OLD.last_pass_orders_blob_sha256
                 )
               )
             )
           )
         ) THEN
        RAISE EXCEPTION 'execution controller status must advance monotonically' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_status_transition ON public.execution_controller_status`
  yield* sql`CREATE TRIGGER execution_controller_status_transition
    BEFORE UPDATE ON public.execution_controller_status
    FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
    EXECUTE FUNCTION public.enforce_execution_controller_status_transition()`

  yield* sql`CREATE OR REPLACE FUNCTION public.retain_execution_controller_observation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      obs_status jsonb;
    BEGIN
      IF NEW.last_receipt_hash IS NOT NULL AND jsonb_typeof(NEW.last_pass) = 'object'
        AND (TG_OP = 'INSERT' OR NEW.last_receipt_hash IS DISTINCT FROM OLD.last_receipt_hash
          OR NEW.last_sequence IS DISTINCT FROM OLD.last_sequence OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
          OR NEW.last_pass IS DISTINCT FROM OLD.last_pass OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
          OR NEW.last_pass_orders_blob_sha256 IS DISTINCT FROM OLD.last_pass_orders_blob_sha256) THEN
        obs_status := to_jsonb(NEW) - 'last_pass_orders_blob_sha256';
        IF NEW.last_pass_orders_blob_sha256 IS NOT NULL THEN
          INSERT INTO public.execution_controller_observations(controller_key, status, orders_blob_sha256)
            VALUES (NEW.controller_key, obs_status, NEW.last_pass_orders_blob_sha256);
        ELSE
          INSERT INTO public.execution_controller_observations(controller_key, status)
            VALUES (NEW.controller_key, obs_status);
        END IF;
      ELSE
        PERFORM public.witness_committed_system_evidence(NEW.controller_key, NEW.plan_hash);
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`DROP TRIGGER IF EXISTS retain_execution_controller_observation ON public.execution_controller_status`
  yield* sql`CREATE TRIGGER retain_execution_controller_observation
    AFTER INSERT OR UPDATE ON public.execution_controller_status
    FOR EACH ROW EXECUTE FUNCTION public.retain_execution_controller_observation()`

  // 3. Drop blocking FKs referencing public.execution_controller_observations(observation_id)
  //    (self-referential orders_source_id FK and execution_controller_order_sources.observation_id FK).
  yield* sql`DO $migration$
  DECLARE
    v_fk record;
  BEGIN
    FOR v_fk IN
      SELECT c.conname, c.conrelid::regclass AS rel
      FROM pg_constraint AS c
      WHERE c.confrelid = 'public.execution_controller_observations'::regclass
        AND c.contype = 'f'
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', v_fk.rel, v_fk.conname);
    END LOOP;
  END
  $migration$`

  // 4. Drop replay_controller_status BEFORE renaming execution_controller_observations so it rebinds
  //    to the new partitioned parent's row type OID instead of the renamed legacy child OID.
  yield* sql`DROP FUNCTION IF EXISTS public.replay_controller_status(public.execution_controller_observations)`

  // 5. Zero-rewrite weekly RANGE (recorded_at) partitioning cutover in public schema
  //    (avoids CREATE SCHEMA so non-superuser DB owners like bayn_app in CNPG succeed cleanly;
  //    child partitions carry no direct grants to bayn_audit_ro so auditReaderGrantedRelnames stays exact).
  yield* sql`DO $migration$
  DECLARE
    v_relkind "char";
    v_seq_name text;
    v_seq_last bigint := 0;
    v_seq_is_called boolean := false;
    v_max_id bigint := 0;
    v_next_id bigint;
    v_max_recorded_at timestamptz;
    v_current_week_start timestamptz;
    v_cutover timestamptz;
    v_week_base timestamptz;
    v_from timestamptz;
    v_to timestamptz;
    v_part_name text;
    v_time_idx_name text;
    k integer;
  BEGIN
    SELECT c.relkind
    INTO v_relkind
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'execution_controller_observations';

    IF v_relkind = 'r' THEN
      -- Drop old row triggers on the legacy table so ATTACH PARTITION does not duplicate them
      -- (keep execution_controller_observations_no_truncate because PostgreSQL does not propagate
      -- statement-level BEFORE TRUNCATE triggers from partitioned parents to child partitions).
      DROP TRIGGER IF EXISTS execution_controller_observations_orders ON public.execution_controller_observations;
      DROP TRIGGER IF EXISTS execution_controller_observations_system_evidence ON public.execution_controller_observations;
      DROP TRIGGER IF EXISTS execution_controller_observations_witness ON public.execution_controller_observations;
      DROP TRIGGER IF EXISTS execution_controller_observations_immutable ON public.execution_controller_observations;

      v_seq_name := pg_catalog.pg_get_serial_sequence('public.execution_controller_observations', 'observation_id');
      IF v_seq_name IS NOT NULL THEN
        EXECUTE format('SELECT last_value, is_called FROM %s', v_seq_name)
          INTO v_seq_last, v_seq_is_called;
      END IF;
      SELECT COALESCE(max(observation_id), 0), max(recorded_at)
      INTO v_max_id, v_max_recorded_at
      FROM public.execution_controller_observations;

      v_next_id := GREATEST(
        CASE WHEN v_seq_is_called THEN v_seq_last ELSE 0 END,
        v_max_id
      ) + 1;

      -- Instant metadata-only column additions on the legacy table.
      ALTER TABLE public.execution_controller_observations
        ADD COLUMN IF NOT EXISTS calendar_blob_sha256 bytea,
        ADD COLUMN IF NOT EXISTS entry_abstention_blob_sha256 bytea,
        ADD COLUMN IF NOT EXISTS orders_blob_sha256 bytea,
        ADD COLUMN IF NOT EXISTS hold_source_blob_sha256 bytea,
        ADD COLUMN IF NOT EXISTS inserted_xid xid8,
        ADD COLUMN IF NOT EXISTS plan_hash text,
        ADD COLUMN IF NOT EXISTS active boolean,
        ADD COLUMN IF NOT EXISTS epoch bigint,
        ADD COLUMN IF NOT EXISTS last_sequence bigint,
        ADD COLUMN IF NOT EXISTS last_receipt_hash text,
        ADD COLUMN IF NOT EXISTS completed_at timestamptz,
        ADD COLUMN IF NOT EXISTS execution_issued_at timestamptz,
        ADD COLUMN IF NOT EXISTS execution_build_source_revision text,
        ADD COLUMN IF NOT EXISTS execution_build_image_digest text,
        ADD COLUMN IF NOT EXISTS has_last_pass_object boolean;

      -- Drop identity (frees the standard sequence name) and old single-column PK before renaming legacy table.
      ALTER TABLE public.execution_controller_observations
        ALTER COLUMN observation_id DROP IDENTITY IF EXISTS,
        DROP CONSTRAINT IF EXISTS execution_controller_observations_pkey;

      ALTER TABLE public.execution_controller_observations
        RENAME TO execution_controller_observations_legacy;
      ALTER INDEX public.execution_controller_observations_time
        RENAME TO execution_controller_observations_legacy_time;

      -- Revoke direct grants on the renamed legacy partition so bayn_audit_ro authorizes exclusively via parent.
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        REVOKE ALL ON TABLE public.execution_controller_observations_legacy FROM bayn_audit_ro;
      END IF;

      -- Create the new partitioned parent table in public with identical status CHECK expression
      -- so ATTACH PARTITION skips detoasting status on legacy rows.
      CREATE TABLE public.execution_controller_observations (
        observation_id bigint GENERATED ALWAYS AS IDENTITY,
        controller_key text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        status jsonb NOT NULL CONSTRAINT execution_controller_observations_status_check CHECK (jsonb_typeof(status) = 'object'),
        orders_sha256 bytea,
        orders_source_id bigint,
        calendar_blob_sha256 bytea,
        entry_abstention_blob_sha256 bytea,
        orders_blob_sha256 bytea,
        hold_source_blob_sha256 bytea,
        inserted_xid xid8,
        plan_hash text,
        active boolean,
        epoch bigint,
        last_sequence bigint,
        last_receipt_hash text,
        completed_at timestamptz,
        execution_issued_at timestamptz,
        execution_build_source_revision text,
        execution_build_image_digest text,
        has_last_pass_object boolean,
        CONSTRAINT execution_controller_observations_calendar_blob_sha256_check
          CHECK (calendar_blob_sha256 IS NULL OR octet_length(calendar_blob_sha256) = 32),
        CONSTRAINT execution_controller_observations_entry_abstention_blob_sha256_check
          CHECK (entry_abstention_blob_sha256 IS NULL OR octet_length(entry_abstention_blob_sha256) = 32),
        CONSTRAINT execution_controller_observations_orders_blob_sha256_check
          CHECK (orders_blob_sha256 IS NULL OR octet_length(orders_blob_sha256) = 32),
        CONSTRAINT execution_controller_observations_hold_source_blob_sha256_check
          CHECK (hold_source_blob_sha256 IS NULL OR octet_length(hold_source_blob_sha256) = 32),
        PRIMARY KEY (observation_id, recorded_at)
      ) PARTITION BY RANGE (recorded_at);

      PERFORM pg_catalog.setval(
        pg_catalog.pg_get_serial_sequence('public.execution_controller_observations', 'observation_id'),
        v_next_id,
        false
      );

      CREATE INDEX execution_controller_observations_time
        ON public.execution_controller_observations (controller_key, recorded_at);

      -- Compute cutover strictly above every existing legacy row.
      v_current_week_start := date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      IF v_max_recorded_at IS NULL OR v_max_recorded_at < v_current_week_start THEN
        v_cutover := v_current_week_start;
      ELSE
        v_cutover := GREATEST(v_max_recorded_at + interval '1 microsecond', clock_timestamp());
      END IF;

      -- Add & validate inline heap-only constraints so ATTACH PARTITION skips detoasting status.
      EXECUTE format(
        $sql$
          ALTER TABLE public.execution_controller_observations_legacy
            ADD CONSTRAINT execution_controller_observations_legacy_recorded_at_check
              CHECK (recorded_at < %L::timestamptz) NOT VALID,
            ADD CONSTRAINT execution_controller_observations_calendar_blob_sha256_check
              CHECK (calendar_blob_sha256 IS NULL OR octet_length(calendar_blob_sha256) = 32) NOT VALID,
            ADD CONSTRAINT execution_controller_observations_entry_abstention_blob_sha256_check
              CHECK (entry_abstention_blob_sha256 IS NULL OR octet_length(entry_abstention_blob_sha256) = 32) NOT VALID,
            ADD CONSTRAINT execution_controller_observations_orders_blob_sha256_check
              CHECK (orders_blob_sha256 IS NULL OR octet_length(orders_blob_sha256) = 32) NOT VALID,
            ADD CONSTRAINT execution_controller_observations_hold_source_blob_sha256_check
              CHECK (hold_source_blob_sha256 IS NULL OR octet_length(hold_source_blob_sha256) = 32) NOT VALID
        $sql$,
        v_cutover
      );

      ALTER TABLE public.execution_controller_observations_legacy
        VALIDATE CONSTRAINT execution_controller_observations_legacy_recorded_at_check,
        VALIDATE CONSTRAINT execution_controller_observations_calendar_blob_sha256_check,
        VALIDATE CONSTRAINT execution_controller_observations_entry_abstention_blob_sha256_check,
        VALIDATE CONSTRAINT execution_controller_observations_orders_blob_sha256_check,
        VALIDATE CONSTRAINT execution_controller_observations_hold_source_blob_sha256_check;

      EXECUTE format(
        'ALTER TABLE public.execution_controller_observations ATTACH PARTITION public.execution_controller_observations_legacy FOR VALUES FROM (MINVALUE) TO (%L)',
        v_cutover
      );

      ALTER TABLE public.execution_controller_observations_legacy
        DROP CONSTRAINT execution_controller_observations_legacy_recorded_at_check;

      -- Pre-create current week + next 12 weekly Monday-to-Monday UTC partitions (UTC arithmetic avoids local DST shifts).
      v_week_base := date_trunc('week', v_cutover AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
      FOR k IN 0..12 LOOP
        v_from := CASE
          WHEN k = 0 AND v_cutover > v_week_base THEN v_cutover
          ELSE ((v_week_base AT TIME ZONE 'UTC') + (k * interval '7 days')) AT TIME ZONE 'UTC'
        END;
        v_to := ((v_week_base AT TIME ZONE 'UTC') + ((k + 1) * interval '7 days')) AT TIME ZONE 'UTC';
        v_part_name := 'execution_controller_observations_w'
          || to_char((v_week_base AT TIME ZONE 'UTC') + (k * interval '7 days'), 'YYYY_MM_DD');

        EXECUTE format(
          'CREATE TABLE public.%I PARTITION OF public.execution_controller_observations FOR VALUES FROM (%L) TO (%L)',
          v_part_name,
          v_from,
          v_to
        );
        SELECT idx.relname INTO v_time_idx_name
        FROM pg_inherits AS inh
        JOIN pg_class AS idx ON idx.oid = inh.inhrelid
        JOIN pg_index AS ix ON ix.indexrelid = idx.oid
        WHERE inh.inhparent = 'public.execution_controller_observations_time'::regclass
          AND ix.indrelid = format('public.%I', v_part_name)::regclass;
        IF v_time_idx_name IS NOT NULL AND v_time_idx_name <> v_part_name || '_time' THEN
          EXECUTE format('ALTER INDEX public.%I RENAME TO %I', v_time_idx_name, v_part_name || '_time');
        END IF;
        EXECUTE format(
          'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation()',
          v_part_name || '_no_truncate',
          v_part_name
        );
      END LOOP;

      -- Safety-net DEFAULT partition guarantees inserts never fail with missing partition.
      CREATE TABLE public.execution_controller_observations_default
        PARTITION OF public.execution_controller_observations DEFAULT;
      SELECT idx.relname INTO v_time_idx_name
      FROM pg_inherits AS inh
      JOIN pg_class AS idx ON idx.oid = inh.inhrelid
      JOIN pg_index AS ix ON ix.indexrelid = idx.oid
      WHERE inh.inhparent = 'public.execution_controller_observations_time'::regclass
        AND ix.indrelid = 'public.execution_controller_observations_default'::regclass;
      IF v_time_idx_name IS NOT NULL AND v_time_idx_name <> 'execution_controller_observations_default_time' THEN
        EXECUTE format(
          'ALTER INDEX public.%I RENAME TO execution_controller_observations_default_time',
          v_time_idx_name
        );
      END IF;
      CREATE TRIGGER execution_controller_observations_default_no_truncate
        BEFORE TRUNCATE ON public.execution_controller_observations_default
        FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation();
    END IF;
  END
  $migration$`

  // 6. Weekly partition maintenance helper (idempotent, owner-only).
  //    Handles both pre-creation of empty weeks and atomic splitting of already-populated
  //    ranges out of public.execution_controller_observations_default so observations never
  //    stay trapped in DEFAULT if maintenance runs late.
  yield* sql`CREATE OR REPLACE FUNCTION public.guard_execution_controller_observations_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      IF TG_OP = 'DELETE'
        AND TG_TABLE_SCHEMA = 'public'
        AND TG_TABLE_NAME = 'execution_controller_observations_default'
        AND pg_catalog.current_setting('bayn.allow_default_partition_split', true) = 'on'
        AND pg_catalog.pg_has_role(
          current_user,
          (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = TG_RELID),
          'MEMBER'
        ) THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'evidence table % is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION public.ensure_execution_controller_observation_partition(p_at timestamptz)
    RETURNS regclass
    LANGUAGE plpgsql
    SET search_path = pg_catalog, public
    AS $fn$
    DECLARE
      v_week_start_utc timestamp := date_trunc('week', p_at AT TIME ZONE 'UTC');
      v_week_start timestamptz := v_week_start_utc AT TIME ZONE 'UTC';
      v_week_end timestamptz := (v_week_start_utc + interval '7 days') AT TIME ZONE 'UTC';
      v_part_name text := 'execution_controller_observations_w' || to_char(v_week_start_utc, 'YYYY_MM_DD');
      v_existing regclass;
      v_legacy_upper timestamptz;
      v_time_idx_name text;
      v_has_default boolean;
      v_moved_count bigint := 0;
    BEGIN
      IF p_at IS NULL THEN
        RAISE EXCEPTION 'partition timestamp is required' USING ERRCODE = '22004';
      END IF;

      -- Fast path: zero locks when the weekly partition already exists.
      v_existing := to_regclass(format('public.%I', v_part_name));
      IF v_existing IS NOT NULL THEN
        RETURN v_existing;
      END IF;

      SELECT (regexp_match(
        pg_get_expr(c.relpartbound, c.oid),
        $$TO \\('([^']+)'$$
      ))[1]::timestamptz
      INTO v_legacy_upper
      FROM pg_inherits AS inh
      JOIN pg_class AS c ON c.oid = inh.inhrelid
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE inh.inhparent = 'public.execution_controller_observations'::regclass
        AND n.nspname = 'public'
        AND c.relname = 'execution_controller_observations_legacy';

      IF v_legacy_upper IS NOT NULL AND p_at < v_legacy_upper THEN
        RETURN 'public.execution_controller_observations_legacy'::regclass;
      END IF;

      IF v_legacy_upper IS NOT NULL AND v_week_start < v_legacy_upper THEN
        v_week_start := v_legacy_upper;
      END IF;

      -- Acquire locks in PostgreSQL's own partition-attachment order (parent -> DEFAULT)
      -- to serialize concurrent partition creation and any DEFAULT range split without deadlocks.
      LOCK TABLE public.execution_controller_observations IN SHARE UPDATE EXCLUSIVE MODE;
      v_has_default := to_regclass('public.execution_controller_observations_default') IS NOT NULL;
      IF v_has_default THEN
        LOCK TABLE public.execution_controller_observations_default IN ACCESS EXCLUSIVE MODE;
      END IF;

      -- Double-check after locking in case a concurrent caller already created the partition.
      v_existing := to_regclass(format('public.%I', v_part_name));
      IF v_existing IS NOT NULL THEN
        RETURN v_existing;
      END IF;

      -- If rows for this week already landed in DEFAULT, stage and remove them atomically
      -- before attaching the weekly partition, then re-insert them verbatim into the new partition.
      IF v_has_default AND EXISTS (
        SELECT 1
        FROM public.execution_controller_observations_default
        WHERE recorded_at >= v_week_start
          AND recorded_at < v_week_end
        LIMIT 1
      ) THEN
        DROP TABLE IF EXISTS pg_temp._bayn_obs_default_split;
        CREATE TEMP TABLE _bayn_obs_default_split (
          observation_id bigint NOT NULL,
          controller_key text NOT NULL,
          recorded_at timestamptz NOT NULL,
          status jsonb NOT NULL,
          orders_sha256 bytea,
          orders_source_id bigint,
          calendar_blob_sha256 bytea,
          entry_abstention_blob_sha256 bytea,
          orders_blob_sha256 bytea,
          hold_source_blob_sha256 bytea,
          inserted_xid xid8,
          plan_hash text,
          active boolean,
          epoch bigint,
          last_sequence bigint,
          last_receipt_hash text,
          completed_at timestamptz,
          execution_issued_at timestamptz,
          execution_build_source_revision text,
          execution_build_image_digest text,
          has_last_pass_object boolean
        ) ON COMMIT DROP;

        INSERT INTO pg_temp._bayn_obs_default_split (
          observation_id,
          controller_key,
          recorded_at,
          status,
          orders_sha256,
          orders_source_id,
          calendar_blob_sha256,
          entry_abstention_blob_sha256,
          orders_blob_sha256,
          hold_source_blob_sha256,
          inserted_xid,
          plan_hash,
          active,
          epoch,
          last_sequence,
          last_receipt_hash,
          completed_at,
          execution_issued_at,
          execution_build_source_revision,
          execution_build_image_digest,
          has_last_pass_object
        )
        SELECT
          d.observation_id,
          d.controller_key,
          d.recorded_at,
          d.status,
          d.orders_sha256,
          d.orders_source_id,
          d.calendar_blob_sha256,
          d.entry_abstention_blob_sha256,
          d.orders_blob_sha256,
          d.hold_source_blob_sha256,
          CASE
            WHEN d.inserted_xid IS NOT NULL AND d.xmin <> '2'::xid AND d.xmin = d.inserted_xid::xid
            THEN d.inserted_xid
            ELSE NULL
          END,
          d.plan_hash,
          d.active,
          d.epoch,
          d.last_sequence,
          d.last_receipt_hash,
          d.completed_at,
          d.execution_issued_at,
          d.execution_build_source_revision,
          d.execution_build_image_digest,
          d.has_last_pass_object
        FROM public.execution_controller_observations_default AS d
        WHERE d.recorded_at >= v_week_start
          AND d.recorded_at < v_week_end;

        GET DIAGNOSTICS v_moved_count = ROW_COUNT;

        PERFORM pg_catalog.set_config('bayn.allow_default_partition_split', 'on', true);
        DELETE FROM public.execution_controller_observations_default AS d
        USING pg_temp._bayn_obs_default_split AS s
        WHERE d.observation_id = s.observation_id
          AND d.recorded_at = s.recorded_at;
        PERFORM pg_catalog.set_config('bayn.allow_default_partition_split', 'off', true);
      END IF;

      EXECUTE format(
        'CREATE TABLE public.%I PARTITION OF public.execution_controller_observations FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_week_start,
        v_week_end
      );
      SELECT idx.relname INTO v_time_idx_name
      FROM pg_inherits AS inh
      JOIN pg_class AS idx ON idx.oid = inh.inhrelid
      JOIN pg_index AS ix ON ix.indexrelid = idx.oid
      WHERE inh.inhparent = 'public.execution_controller_observations_time'::regclass
        AND ix.indrelid = format('public.%I', v_part_name)::regclass;
      IF v_time_idx_name IS NOT NULL AND v_time_idx_name <> v_part_name || '_time' THEN
        EXECUTE format('ALTER INDEX public.%I RENAME TO %I', v_time_idx_name, v_part_name || '_time');
      END IF;
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation()',
        v_part_name || '_no_truncate',
        v_part_name
      );

      IF v_moved_count > 0 THEN
        PERFORM pg_catalog.set_config('bayn.replaying_default_partition_split', 'on', true);
        EXECUTE format(
          $ins$
            INSERT INTO public.%I (
              observation_id,
              controller_key,
              recorded_at,
              status,
              orders_sha256,
              orders_source_id,
              calendar_blob_sha256,
              entry_abstention_blob_sha256,
              orders_blob_sha256,
              hold_source_blob_sha256,
              inserted_xid,
              plan_hash,
              active,
              epoch,
              last_sequence,
              last_receipt_hash,
              completed_at,
              execution_issued_at,
              execution_build_source_revision,
              execution_build_image_digest,
              has_last_pass_object
            )
            OVERRIDING SYSTEM VALUE
            SELECT
              observation_id,
              controller_key,
              recorded_at,
              status,
              orders_sha256,
              orders_source_id,
              calendar_blob_sha256,
              entry_abstention_blob_sha256,
              orders_blob_sha256,
              hold_source_blob_sha256,
              inserted_xid,
              plan_hash,
              active,
              epoch,
              last_sequence,
              last_receipt_hash,
              completed_at,
              execution_issued_at,
              execution_build_source_revision,
              execution_build_image_digest,
              has_last_pass_object
            FROM pg_temp._bayn_obs_default_split
            ORDER BY observation_id
          $ins$,
          v_part_name
        );
        PERFORM pg_catalog.set_config('bayn.replaying_default_partition_split', 'off', true);
        DROP TABLE IF EXISTS pg_temp._bayn_obs_default_split;
      END IF;

      RETURN format('public.%I', v_part_name)::regclass;
    END
    $fn$`
  yield* sql`REVOKE ALL ON FUNCTION public.ensure_execution_controller_observation_partition(timestamptz) FROM PUBLIC`

  // 7. Transparent storage-layer slimming + direct promoted column extraction trigger.
  yield* sql`CREATE OR REPLACE FUNCTION public.retain_controller_observations()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $body$
    DECLARE
      p_calendar CONSTANT text[] := '{last_pass,closedEntryWindow,calendar}';
      p_entry_abstention CONSTANT text[] := '{last_pass,entryAbstention}';
      p_orders CONSTANT text[] := '{last_pass,positionHold,evidence,portfolio,brokerState,orders}';
      p_hold_source CONSTANT text[] := '{last_pass,positionHold,evidence,source}';
      v_promotable boolean := true;
      v_field jsonb;
      v_build jsonb;
      v_blob jsonb;
      v_digest bytea;
    BEGIN
      -- When splitting pre-existing rows out of DEFAULT into their newly attached weekly partition,
      -- preserve the exact already-slimmed status, blob references, and promoted columns verbatim.
      IF pg_catalog.current_setting('bayn.replaying_default_partition_split', true) = 'on'
        AND pg_catalog.pg_has_role(
          current_user,
          (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = TG_RELID),
          'MEMBER'
        ) THEN
        NEW.inserted_xid := CASE WHEN NEW.inserted_xid IS NOT NULL THEN pg_catalog.pg_current_xact_id() ELSE NULL END;
        RETURN NEW;
      END IF;

      -- Reject callers attempting to forge blob or legacy order reference columns directly.
      IF NEW.orders_sha256 IS NOT NULL
        OR NEW.orders_source_id IS NOT NULL
        OR NEW.calendar_blob_sha256 IS NOT NULL
        OR NEW.entry_abstention_blob_sha256 IS NOT NULL
        OR NEW.hold_source_blob_sha256 IS NOT NULL THEN
        RAISE EXCEPTION 'controller observations require original broker evidence' USING ERRCODE = '23514';
      END IF;

      -- Pre-stripped orders_blob_sha256 is permitted only via execution_controller_status retention trigger.
      IF NEW.orders_blob_sha256 IS NOT NULL THEN
        IF pg_trigger_depth() < 2
          OR octet_length(NEW.orders_blob_sha256) <> 32
          OR NEW.status #> p_orders IS NOT NULL
          OR jsonb_typeof(NEW.status #> p_orders[1:5]) IS DISTINCT FROM 'object'
          OR NOT EXISTS (
            SELECT 1
            FROM public.execution_controller_blob_sources AS b
            WHERE b.blob_sha256 = NEW.orders_blob_sha256
              AND b.kind = 'ORDERS'
              AND jsonb_typeof(b.payload) = 'array'
              AND b.payload <> '[]'::jsonb
          ) THEN
          RAISE EXCEPTION 'controller observations require original broker evidence' USING ERRCODE = '23514';
        END IF;
      END IF;

      -- Always derive promoted columns directly from NEW.status (never trust caller-supplied values).
      v_field := NEW.status->'plan_hash';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.plan_hash := NULL;
      ELSIF jsonb_typeof(v_field) = 'string' THEN
        NEW.plan_hash := NEW.status->>'plan_hash';
      ELSE
        NEW.plan_hash := NULL;
        v_promotable := false;
      END IF;

      v_field := NEW.status->'active';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.active := NULL;
      ELSIF jsonb_typeof(v_field) = 'boolean' THEN
        NEW.active := (NEW.status->>'active')::boolean;
      ELSE
        NEW.active := NULL;
        v_promotable := false;
      END IF;

      v_field := NEW.status->'epoch';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.epoch := NULL;
      ELSIF jsonb_typeof(v_field) = 'number'
        AND pg_catalog.pg_input_is_valid(NEW.status->>'epoch', 'bigint') THEN
        NEW.epoch := (NEW.status->>'epoch')::bigint;
      ELSE
        NEW.epoch := NULL;
        v_promotable := false;
      END IF;

      v_field := NEW.status->'last_sequence';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.last_sequence := NULL;
      ELSIF jsonb_typeof(v_field) = 'number'
        AND pg_catalog.pg_input_is_valid(NEW.status->>'last_sequence', 'bigint') THEN
        NEW.last_sequence := (NEW.status->>'last_sequence')::bigint;
      ELSE
        NEW.last_sequence := NULL;
        v_promotable := false;
      END IF;

      v_field := NEW.status->'last_receipt_hash';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.last_receipt_hash := NULL;
      ELSIF jsonb_typeof(v_field) = 'string' THEN
        NEW.last_receipt_hash := NEW.status->>'last_receipt_hash';
      ELSE
        NEW.last_receipt_hash := NULL;
        v_promotable := false;
      END IF;

      v_field := NEW.status->'completed_at';
      IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
        NEW.completed_at := NULL;
      ELSIF jsonb_typeof(v_field) = 'string'
        AND pg_catalog.pg_input_is_valid(NEW.status->>'completed_at', 'timestamptz') THEN
        NEW.completed_at := (NEW.status->>'completed_at')::timestamptz;
      ELSE
        NEW.completed_at := NULL;
        v_promotable := false;
      END IF;

      NEW.has_last_pass_object := COALESCE(jsonb_typeof(NEW.status->'last_pass') = 'object', false);

      IF NEW.has_last_pass_object THEN
        v_field := NEW.status #> '{last_pass,executionIssuedAt}';
        IF v_field IS NULL OR jsonb_typeof(v_field) = 'null' THEN
          NEW.execution_issued_at := NULL;
        ELSIF jsonb_typeof(v_field) = 'string'
          AND pg_catalog.pg_input_is_valid(NEW.status #>> '{last_pass,executionIssuedAt}', 'timestamptz') THEN
          NEW.execution_issued_at := (NEW.status #>> '{last_pass,executionIssuedAt}')::timestamptz;
        ELSE
          NEW.execution_issued_at := NULL;
          v_promotable := false;
        END IF;

        v_build := NEW.status #> '{last_pass,executionBuild}';
        IF v_build IS NULL OR jsonb_typeof(v_build) = 'null' THEN
          NEW.execution_build_source_revision := NULL;
          NEW.execution_build_image_digest := NULL;
        ELSIF jsonb_typeof(v_build) = 'object' THEN
          NEW.execution_build_source_revision := v_build->>'sourceRevision';
          NEW.execution_build_image_digest := v_build->>'imageDigest';
        ELSE
          NEW.execution_build_source_revision := NULL;
          NEW.execution_build_image_digest := NULL;
          v_promotable := false;
        END IF;

        -- Path 1: CALENDAR
        v_blob := NEW.status #> p_calendar;
        IF v_blob IS NOT NULL AND jsonb_typeof(v_blob) <> 'null' THEN
          v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
          INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
            VALUES (v_digest, 'CALENDAR', v_blob)
            ON CONFLICT (blob_sha256) DO NOTHING;
          NEW.calendar_blob_sha256 := v_digest;
          NEW.status := NEW.status #- p_calendar;
        END IF;

        -- Path 2: ENTRY_ABSTENTION
        v_blob := NEW.status #> p_entry_abstention;
        IF v_blob IS NOT NULL AND jsonb_typeof(v_blob) <> 'null' THEN
          v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
          INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
            VALUES (v_digest, 'ENTRY_ABSTENTION', v_blob)
            ON CONFLICT (blob_sha256) DO NOTHING;
          NEW.entry_abstention_blob_sha256 := v_digest;
          NEW.status := NEW.status #- p_entry_abstention;
        END IF;

        -- Path 3: ORDERS
        IF NEW.orders_blob_sha256 IS NULL THEN
          v_blob := NEW.status #> p_orders;
          IF jsonb_typeof(v_blob) = 'array' AND v_blob <> '[]'::jsonb THEN
            v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
            INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
              VALUES (v_digest, 'ORDERS', v_blob)
              ON CONFLICT (blob_sha256) DO NOTHING;
            NEW.orders_blob_sha256 := v_digest;
            NEW.status := NEW.status #- p_orders;
          END IF;
        END IF;

        -- Path 4: HOLD_SOURCE
        v_blob := NEW.status #> p_hold_source;
        IF v_blob IS NOT NULL AND jsonb_typeof(v_blob) <> 'null' THEN
          v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
          INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
            VALUES (v_digest, 'HOLD_SOURCE', v_blob)
            ON CONFLICT (blob_sha256) DO NOTHING;
          NEW.hold_source_blob_sha256 := v_digest;
          NEW.status := NEW.status #- p_hold_source;
        END IF;
      ELSE
        NEW.execution_issued_at := NULL;
        NEW.execution_build_source_revision := NULL;
        NEW.execution_build_image_digest := NULL;
      END IF;

      NEW.inserted_xid := CASE WHEN v_promotable THEN pg_catalog.pg_current_xact_id() ELSE NULL END;
      RETURN NEW;
    END
    $body$`

  yield* sql`DROP FUNCTION IF EXISTS public.retain_controller_orders()`

  // 8. Update AFTER INSERT triggers on execution_controller_observations to support child partitions
  //    (TG_TABLE_NAME is the leaf partition name) and read promoted columns directly without detoasting.
  yield* sql`CREATE OR REPLACE FUNCTION public.enqueue_system_evidence()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE s_kind text; s_hash text; s_at timestamptz; s_window_at timestamptz; s_issued_at timestamptz;
      s_account text; s_generation text; s_controller text; s_plan text; s_document jsonb; s_correct boolean := true;
    BEGIN
      IF TG_TABLE_NAME = 'execution_controller_observations'
        OR (TG_TABLE_SCHEMA = 'public'
          AND starts_with(TG_TABLE_NAME, 'execution_controller_observations_')
          AND pg_catalog.pg_partition_root(TG_RELID) = 'public.execution_controller_observations'::regclass) THEN
        IF pg_catalog.current_setting('bayn.replaying_default_partition_split', true) = 'on'
          AND pg_catalog.pg_has_role(
            current_user,
            (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = TG_RELID),
            'MEMBER'
          ) THEN
          RETURN NEW;
        END IF;
        s_kind := 'CONTROLLER';
        s_controller := NEW.controller_key;
        IF NEW.inserted_xid IS NOT NULL THEN
          IF NEW.has_last_pass_object IS DISTINCT FROM true THEN RETURN NEW; END IF;
          s_hash := NEW.last_receipt_hash;
          s_at := NEW.completed_at;
          s_issued_at := NEW.execution_issued_at;
          s_plan := NEW.plan_hash;
        ELSE
          s_hash := NEW.status->>'last_receipt_hash';
          s_at := (NEW.status->>'completed_at')::timestamptz;
          s_issued_at := (NEW.status #>> '{last_pass,executionIssuedAt}')::timestamptz;
          s_plan := NEW.status->>'plan_hash';
          IF jsonb_typeof(NEW.status->'last_pass') IS DISTINCT FROM 'object' THEN RETURN NEW; END IF;
        END IF;
      ELSE
        CASE TG_TABLE_NAME
          WHEN 'jev_batch_results' THEN
            s_kind := 'BATCH';
            s_hash := NEW.result_hash;
            s_at := COALESCE(NEW.completed_at, (NEW.payload->>'completedAt')::timestamptz);
            SELECT
              cycle.account_id,
              plan.authority_generation_hash,
              CASE
                WHEN plan.inserted_xid IS NOT NULL
                  AND plan.xmin <> '2'::xid
                  AND plan.xmin = plan.inserted_xid::xid
                  AND plan.observed_at IS NOT NULL
                THEN plan.observed_at
                ELSE (plan.payload->>'observedAt')::timestamptz
              END
              INTO STRICT s_account, s_generation, s_window_at
              FROM jev_batch_plans plan JOIN autonomous_cycles cycle USING(cycle_id) WHERE plan.batch_id = NEW.batch_id;
          WHEN 'autonomous_cycle_shadow_decisions' THEN
            s_kind := 'DECISION';
            s_hash := NEW.decision_hash;
            s_at := NEW.created_at;
            SELECT m.authority_generation_hash INTO s_generation
              FROM public.execution_shadow_decision_metadata AS m
              WHERE m.cycle_id = NEW.cycle_id AND m.decision_hash = NEW.decision_hash;
            IF s_generation IS NULL THEN
              s_generation := NEW.document #>> '{bindings,authorityGenerationHash}';
            END IF;
            SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
          WHEN 'autonomous_cycle_paper_closures' THEN
            s_kind := 'DECISION';
            SELECT m.close_decision_hash, m.document_created_at, m.authority_generation_hash
              INTO s_hash, s_at, s_generation
              FROM public.execution_cycle_closure_metadata AS m
              WHERE m.cycle_id = NEW.cycle_id;
            IF NOT FOUND THEN
              s_document := NEW.document->'document';
              s_hash := s_document->>'contentHash';
              s_at := (s_document->>'createdAt')::timestamptz;
              s_generation := s_document #>> '{bindings,authorityGenerationHash}';
            END IF;
            SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
          WHEN 'autonomous_cycle_paper_close_replans' THEN
            s_kind := 'DECISION';
            SELECT m.close_decision_hash, m.document_created_at, m.authority_generation_hash
              INTO s_hash, s_at, s_generation
              FROM public.execution_cycle_close_replan_metadata AS m
              WHERE m.content_hash = NEW.content_hash;
            IF NOT FOUND THEN
              s_document := NEW.document->'document';
              s_hash := s_document->>'contentHash';
              s_at := (s_document->>'createdAt')::timestamptz;
              s_generation := s_document #>> '{bindings,authorityGenerationHash}';
            END IF;
            SELECT account_id INTO STRICT s_account FROM autonomous_cycles WHERE cycle_id = NEW.cycle_id;
          WHEN 'reconciliations' THEN
            s_kind := 'RECONCILIATION'; s_hash := NEW.content_hash; s_at := NEW.reconciled_at;
            s_account := NEW.account_id; s_correct := NEW.status = 'EXACT';
          WHEN 'mutation_events' THEN
            s_kind := 'MUTATION'; s_hash := NEW.event_id; s_at := NEW.occurred_at;
            SELECT account_id, authority_generation_hash INTO STRICT s_account, s_generation
              FROM intents WHERE intent_id = NEW.intent_id;
          ELSE RAISE EXCEPTION 'unsupported evidence source %', TG_TABLE_NAME;
        END CASE;
      END IF;
      PERFORM queue_system_evidence(s_kind, s_hash, s_at, s_window_at, s_issued_at,
        s_account, s_generation, s_controller, s_plan, s_correct);
      RETURN NEW;
    END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION public.witness_execution_controller_observation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF pg_catalog.current_setting('bayn.replaying_default_partition_split', true) = 'on'
        AND pg_catalog.pg_has_role(
          current_user,
          (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = TG_RELID),
          'MEMBER'
        ) THEN
        RETURN NEW;
      END IF;
      PERFORM public.witness_committed_system_evidence(
        NEW.controller_key,
        CASE WHEN NEW.inserted_xid IS NOT NULL THEN NEW.plan_hash ELSE NEW.status->>'plan_hash' END
      );
      RETURN NEW;
    END
    $function$`

  // Attach all row & statement triggers on the partitioned parent table (row triggers propagate to all partitions).
  yield* sql`DROP TRIGGER IF EXISTS execution_controller_observations_orders
    ON public.execution_controller_observations`
  yield* sql`CREATE TRIGGER execution_controller_observations_orders
    BEFORE INSERT ON public.execution_controller_observations
    FOR EACH ROW EXECUTE FUNCTION public.retain_controller_observations()`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_observations_system_evidence
    ON public.execution_controller_observations`
  yield* sql`CREATE TRIGGER execution_controller_observations_system_evidence
    AFTER INSERT ON public.execution_controller_observations
    FOR EACH ROW EXECUTE FUNCTION public.enqueue_system_evidence()`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_observations_witness
    ON public.execution_controller_observations`
  yield* sql`CREATE TRIGGER execution_controller_observations_witness
    AFTER INSERT ON public.execution_controller_observations
    FOR EACH ROW EXECUTE FUNCTION public.witness_execution_controller_observation()`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_observations_immutable
    ON public.execution_controller_observations`
  yield* sql`CREATE TRIGGER execution_controller_observations_immutable
    BEFORE UPDATE OR DELETE ON public.execution_controller_observations
    FOR EACH ROW EXECUTE FUNCTION public.guard_execution_controller_observations_mutation()`

  yield* sql`DROP TRIGGER IF EXISTS execution_controller_observations_no_truncate
    ON public.execution_controller_observations`
  yield* sql`CREATE TRIGGER execution_controller_observations_no_truncate
    BEFORE TRUNCATE ON public.execution_controller_observations
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation()`

  // 9. Lossless SHA-256-verified rehydration across all 4 blob paths + legacy orders_source_id compatibility.
  //    SECURITY INVOKER matches pre-0292 semantics (zero extra prosecdef surface for bayn_research_writer
  //    and usable by any reader role granted SELECT on execution_controller_observations & blob_sources).
  yield* sql`CREATE OR REPLACE FUNCTION public.replay_controller_status(
    observation public.execution_controller_observations
  ) RETURNS jsonb
    LANGUAGE plpgsql
    STABLE
    SET search_path = pg_catalog, public
    AS $body$
    DECLARE
      p_calendar CONSTANT text[] := '{last_pass,closedEntryWindow,calendar}';
      p_entry_abstention CONSTANT text[] := '{last_pass,entryAbstention}';
      p_orders CONSTANT text[] := '{last_pass,positionHold,evidence,portfolio,brokerState,orders}';
      p_hold_source CONSTANT text[] := '{last_pass,positionHold,evidence,source}';
      v_status jsonb := observation.status;
      v_blob jsonb;
    BEGIN
      IF v_status IS NULL THEN
        RETURN NULL;
      END IF;

      IF observation.orders_blob_sha256 IS NOT NULL
        AND (observation.orders_source_id IS NOT NULL OR observation.orders_sha256 IS NOT NULL) THEN
        RAISE EXCEPTION 'invalid controller broker reference' USING ERRCODE = '23514';
      END IF;

      -- Path 1: CALENDAR
      IF observation.calendar_blob_sha256 IS NOT NULL THEN
        IF v_status #> p_calendar IS NOT NULL
          OR jsonb_typeof(v_status #> p_calendar[1:2]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller calendar blob reference' USING ERRCODE = '23514';
        END IF;
        SELECT b.payload INTO STRICT v_blob
        FROM public.execution_controller_blob_sources AS b
        WHERE b.blob_sha256 = observation.calendar_blob_sha256;
        IF pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.calendar_blob_sha256 THEN
          RAISE EXCEPTION 'invalid controller calendar blob evidence' USING ERRCODE = '23514';
        END IF;
        v_status := jsonb_set(v_status, p_calendar, v_blob, true);
      END IF;

      -- Path 2: ENTRY_ABSTENTION
      IF observation.entry_abstention_blob_sha256 IS NOT NULL THEN
        IF v_status #> p_entry_abstention IS NOT NULL
          OR jsonb_typeof(v_status #> p_entry_abstention[1:1]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller entry abstention blob reference' USING ERRCODE = '23514';
        END IF;
        SELECT b.payload INTO STRICT v_blob
        FROM public.execution_controller_blob_sources AS b
        WHERE b.blob_sha256 = observation.entry_abstention_blob_sha256;
        IF pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.entry_abstention_blob_sha256 THEN
          RAISE EXCEPTION 'invalid controller entry abstention blob evidence' USING ERRCODE = '23514';
        END IF;
        v_status := jsonb_set(v_status, p_entry_abstention, v_blob, true);
      END IF;

      -- Path 3: ORDERS (content-addressed blob store + legacy orders_source_id/orders_sha256 fallback)
      IF observation.orders_blob_sha256 IS NOT NULL THEN
        IF v_status #> p_orders IS NOT NULL
          OR jsonb_typeof(v_status #> p_orders[1:5]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller broker reference' USING ERRCODE = '23514';
        END IF;
        SELECT b.payload INTO STRICT v_blob
        FROM public.execution_controller_blob_sources AS b
        WHERE b.blob_sha256 = observation.orders_blob_sha256;
        IF jsonb_typeof(v_blob) IS DISTINCT FROM 'array'
          OR v_blob = '[]'::jsonb
          OR pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.orders_blob_sha256 THEN
          RAISE EXCEPTION 'invalid controller broker evidence' USING ERRCODE = '23514';
        END IF;
        v_status := jsonb_set(v_status, p_orders, v_blob, true);
      ELSIF observation.orders_source_id IS NOT NULL THEN
        IF observation.orders_sha256 IS NULL
          OR v_status #> p_orders IS NOT NULL
          OR jsonb_typeof(v_status #> p_orders[1:5]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller broker reference' USING ERRCODE = '23514';
        END IF;
        SELECT o.status #> p_orders INTO STRICT v_blob
        FROM public.execution_controller_observations AS o
        WHERE o.controller_key = observation.controller_key
          AND o.observation_id = observation.orders_source_id
          AND o.orders_sha256 = observation.orders_sha256
          AND o.orders_source_id IS NULL
          AND o.orders_blob_sha256 IS NULL;
        IF pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.orders_sha256 THEN
          RAISE EXCEPTION 'invalid controller broker evidence' USING ERRCODE = '23514';
        END IF;
        v_status := jsonb_set(v_status, p_orders, v_blob, true);
      ELSIF observation.orders_sha256 IS NOT NULL THEN
        v_blob := v_status #> p_orders;
        IF pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.orders_sha256 THEN
          RAISE EXCEPTION 'invalid controller broker evidence' USING ERRCODE = '23514';
        END IF;
      END IF;

      -- Path 4: HOLD_SOURCE
      IF observation.hold_source_blob_sha256 IS NOT NULL THEN
        IF v_status #> p_hold_source IS NOT NULL
          OR jsonb_typeof(v_status #> p_hold_source[1:3]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller hold source blob reference' USING ERRCODE = '23514';
        END IF;
        SELECT b.payload INTO STRICT v_blob
        FROM public.execution_controller_blob_sources AS b
        WHERE b.blob_sha256 = observation.hold_source_blob_sha256;
        IF pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8')) IS DISTINCT FROM observation.hold_source_blob_sha256 THEN
          RAISE EXCEPTION 'invalid controller hold source blob evidence' USING ERRCODE = '23514';
        END IF;
        v_status := jsonb_set(v_status, p_hold_source, v_blob, true);
      END IF;

      RETURN v_status;
    END
    $body$`

  // 10. Grant audit reader SELECT on the partitioned parent table and content-addressed blob store
  //     without granting direct SELECT on child partitions.
  yield* sql`DO $migration$
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
      GRANT USAGE ON SCHEMA public TO bayn_audit_ro;
      GRANT SELECT ON TABLE
        public.execution_controller_blob_sources,
        public.execution_controller_observations
      TO bayn_audit_ro;
    END IF;
  END
  $migration$`
})
