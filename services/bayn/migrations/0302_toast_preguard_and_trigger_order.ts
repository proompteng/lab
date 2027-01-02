import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Wave 1A: Guard content-addressed blob and snapshot reference inserts with PK existence
// checks before executing INSERT ... ON CONFLICT DO NOTHING so duplicate writes skip
// speculative TOAST tuple allocation, and rename the 0300 active-generation fencing
// triggers on intraday_candidate_observations and autonomous_cycle_shadow_decisions so
// they fire after metadata population and before snapshot reference compaction.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // 1. Pre-guard all four execution_controller_blob_sources inserts in retain_controller_observations().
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
          IF NOT EXISTS (
            SELECT 1
            FROM public.execution_controller_blob_sources AS b
            WHERE b.blob_sha256 = v_digest
          ) THEN
            INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
              VALUES (v_digest, 'CALENDAR', v_blob)
              ON CONFLICT (blob_sha256) DO NOTHING;
          END IF;
          NEW.calendar_blob_sha256 := v_digest;
          NEW.status := NEW.status #- p_calendar;
        END IF;

        -- Path 2: ENTRY_ABSTENTION
        v_blob := NEW.status #> p_entry_abstention;
        IF v_blob IS NOT NULL AND jsonb_typeof(v_blob) <> 'null' THEN
          v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
          IF NOT EXISTS (
            SELECT 1
            FROM public.execution_controller_blob_sources AS b
            WHERE b.blob_sha256 = v_digest
          ) THEN
            INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
              VALUES (v_digest, 'ENTRY_ABSTENTION', v_blob)
              ON CONFLICT (blob_sha256) DO NOTHING;
          END IF;
          NEW.entry_abstention_blob_sha256 := v_digest;
          NEW.status := NEW.status #- p_entry_abstention;
        END IF;

        -- Path 3: ORDERS
        IF NEW.orders_blob_sha256 IS NULL THEN
          v_blob := NEW.status #> p_orders;
          IF jsonb_typeof(v_blob) = 'array' AND v_blob <> '[]'::jsonb THEN
            v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
            IF NOT EXISTS (
              SELECT 1
              FROM public.execution_controller_blob_sources AS b
              WHERE b.blob_sha256 = v_digest
            ) THEN
              INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
                VALUES (v_digest, 'ORDERS', v_blob)
                ON CONFLICT (blob_sha256) DO NOTHING;
            END IF;
            NEW.orders_blob_sha256 := v_digest;
            NEW.status := NEW.status #- p_orders;
          END IF;
        END IF;

        -- Path 4: HOLD_SOURCE
        v_blob := NEW.status #> p_hold_source;
        IF v_blob IS NOT NULL AND jsonb_typeof(v_blob) <> 'null' THEN
          v_digest := pg_catalog.sha256(pg_catalog.convert_to(v_blob::text, 'UTF8'));
          IF NOT EXISTS (
            SELECT 1
            FROM public.execution_controller_blob_sources AS b
            WHERE b.blob_sha256 = v_digest
          ) THEN
            INSERT INTO public.execution_controller_blob_sources (blob_sha256, kind, payload)
              VALUES (v_digest, 'HOLD_SOURCE', v_blob)
              ON CONFLICT (blob_sha256) DO NOTHING;
          END IF;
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

  // 2. Pre-guard execution_controller_blob_sources ORDERS insert in compact_controller_status().
  yield* sql`CREATE OR REPLACE FUNCTION public.compact_controller_status() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    DECLARE
      path CONSTANT text[] := '{positionHold,evidence,portfolio,brokerState,orders}';
      orders jsonb;
      v_inserted boolean := false;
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
      IF NOT EXISTS (
        SELECT 1
        FROM public.execution_controller_blob_sources
        WHERE blob_sha256 = NEW.last_pass_orders_blob_sha256
      ) THEN
        INSERT INTO public.execution_controller_blob_sources(blob_sha256, kind, payload)
          VALUES (NEW.last_pass_orders_blob_sha256, 'ORDERS', orders)
          ON CONFLICT (blob_sha256) DO NOTHING;
        v_inserted := FOUND;
      END IF;
      IF NOT v_inserted AND NOT EXISTS (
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

  // 3. Pre-guard streaming/simulated snapshot reference inserts in compact_candidate_payload().
  yield* sql`CREATE OR REPLACE FUNCTION public.compact_candidate_payload(body jsonb) RETURNS jsonb
    LANGUAGE plpgsql STRICT AS $fn$
    DECLARE
      m jsonb := body->'manifest';
      id text := m->>'snapshotId';
      v_inserted boolean := false;
    BEGIN
      CASE m->>'schemaVersion'
        WHEN 'bayn.streaming-market-snapshot.v1' THEN
          IF NOT EXISTS (
            SELECT 1
            FROM public.streaming_snapshot_references
            WHERE snapshot_id = id
          ) THEN
            INSERT INTO public.streaming_snapshot_references(snapshot_id, schema_version, content_hash, observed_at, manifest)
            VALUES (id, 'bayn.streaming-snapshot-reference.v1', m->>'contentHash', (m->>'observedAt')::timestamptz, m)
            ON CONFLICT (snapshot_id) DO NOTHING;
            v_inserted := FOUND;
          END IF;
        WHEN 'bayn.simulated-market-snapshot.v2' THEN
          IF NOT EXISTS (
            SELECT 1
            FROM public.simulated_snapshot_references
            WHERE snapshot_id = id
          ) THEN
            INSERT INTO public.simulated_snapshot_references(snapshot_id, schema_version, content_hash, observed_at, manifest)
            VALUES (id, 'bayn.simulated-snapshot-reference.v2', m->>'contentHash', (m->>'observedAt')::timestamptz, m)
            ON CONFLICT (snapshot_id) DO NOTHING;
            v_inserted := FOUND;
          END IF;
        WHEN 'bayn.candidate-manifest-ref.v1' THEN
          RAISE EXCEPTION 'a new observation requires a full verified manifest' USING ERRCODE = '23514';
        ELSE RETURN body;
      END CASE;
      -- Keep the scalars used by the observation-window indexes.
      body := jsonb_set(body, '{manifest}', jsonb_build_object(
        'schemaVersion','bayn.candidate-manifest-ref.v1', 'snapshotSchemaVersion',m->>'schemaVersion',
        'snapshotId',id, 'contentHash',m->>'contentHash', 'observedAt',m->>'observedAt',
        'rangeStartAt',m->>'rangeStartAt', 'rangeEndAt',m->>'rangeEndAt'));
      IF NOT v_inserted AND (SELECT public.candidate_manifest(body))::text IS DISTINCT FROM m::text THEN
        RAISE EXCEPTION 'snapshot differs from its immutable manifest' USING ERRCODE = '23514';
      END IF;
      RETURN body;
    END $fn$`

  // 4. Rename 0300 active-generation fencing triggers so COLLATE "C" ordering guarantees:
  //    - intraday_candidate_observations:
  //        zz_intraday_candidate_observations_populate_metadata
  //        < zz_z_fence_active_gen_candidate_observations
  //        < zzz_compact_candidate
  //    - autonomous_cycle_shadow_decisions:
  //        autonomous_cycle_shadow_decisions_metadata
  //        < zz_z_fence_active_gen_shadow_decisions
  yield* sql`DROP TRIGGER IF EXISTS trg_fence_active_gen_candidate_observations
    ON public.intraday_candidate_observations`
  yield* sql`DROP TRIGGER IF EXISTS zz_z_fence_active_gen_candidate_observations
    ON public.intraday_candidate_observations`
  yield* sql`CREATE TRIGGER zz_z_fence_active_gen_candidate_observations
    BEFORE INSERT ON public.intraday_candidate_observations
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes()`

  yield* sql`DROP TRIGGER IF EXISTS trg_fence_active_gen_shadow_decisions
    ON public.autonomous_cycle_shadow_decisions`
  yield* sql`DROP TRIGGER IF EXISTS zz_z_fence_active_gen_shadow_decisions
    ON public.autonomous_cycle_shadow_decisions`
  yield* sql`CREATE TRIGGER zz_z_fence_active_gen_shadow_decisions
    BEFORE INSERT ON public.autonomous_cycle_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION public.fence_active_generation_serving_writes()`
})
