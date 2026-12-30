import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`ALTER TABLE execution_controller_status
    ADD COLUMN last_pass_orders_sha256 bytea,
    ADD COLUMN last_pass_orders_source_id bigint REFERENCES execution_controller_observations(observation_id)`

  yield* sql`ALTER TABLE execution_controller_status
    ADD CONSTRAINT execution_controller_status_orders_ref_pair CHECK (
      (last_pass_orders_sha256 IS NULL) = (last_pass_orders_source_id IS NULL)
    ),
    ADD CONSTRAINT execution_controller_status_orders_ref_shape CHECK (
      last_pass_orders_source_id IS NULL
      OR (
        jsonb_typeof(last_pass) = 'object'
        AND jsonb_typeof(last_pass #> '{positionHold,evidence,portfolio,brokerState}') = 'object'
        AND last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NULL
      )
    )`

  yield* sql`CREATE FUNCTION verify_execution_controller_status_orders_ref()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.last_pass_orders_sha256 IS NULL
        OR NEW.last_pass_orders_source_id IS NULL
        OR NEW.last_pass #> '{positionHold,evidence,portfolio,brokerState,orders}' IS NOT NULL
        OR jsonb_typeof(NEW.last_pass #> '{positionHold,evidence,portfolio,brokerState}') IS DISTINCT FROM 'object'
        OR NOT EXISTS (
          SELECT 1
          FROM public.execution_controller_order_sources s
          JOIN public.execution_controller_observations o
            USING (controller_key, observation_id, orders_sha256)
          WHERE s.controller_key = NEW.controller_key
            AND s.orders_sha256 = NEW.last_pass_orders_sha256
            AND s.observation_id = NEW.last_pass_orders_source_id
            AND o.orders_source_id IS NULL
        ) THEN
        RAISE EXCEPTION 'invalid execution controller status broker order reference' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END
    $function$`

  yield* sql`CREATE TRIGGER execution_controller_status_orders_ref
    BEFORE INSERT OR UPDATE ON execution_controller_status
    FOR EACH ROW
    WHEN (NEW.last_pass_orders_source_id IS NOT NULL)
    EXECUTE FUNCTION verify_execution_controller_status_orders_ref()`

  yield* sql`CREATE OR REPLACE FUNCTION enforce_execution_controller_status_transition()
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
             AND NEW.last_pass_orders_sha256 IS NULL
             AND NEW.last_pass_orders_source_id IS NULL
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
           OR NEW.last_pass_orders_sha256 IS NOT NULL
           OR NEW.last_pass_orders_source_id IS NOT NULL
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
                   AND NEW.last_pass_orders_sha256 IS NOT DISTINCT FROM OLD.last_pass_orders_sha256
                   AND NEW.last_pass_orders_source_id IS NOT DISTINCT FROM OLD.last_pass_orders_source_id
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

  yield* sql`CREATE OR REPLACE FUNCTION retain_execution_controller_observation() RETURNS trigger LANGUAGE plpgsql AS $function$
    DECLARE
      obs_status jsonb;
    BEGIN
      IF NEW.last_receipt_hash IS NOT NULL AND jsonb_typeof(NEW.last_pass) = 'object'
        AND (TG_OP = 'INSERT' OR NEW.last_receipt_hash IS DISTINCT FROM OLD.last_receipt_hash
          OR NEW.last_sequence IS DISTINCT FROM OLD.last_sequence OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
          OR NEW.last_pass IS DISTINCT FROM OLD.last_pass OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
          OR NEW.last_pass_orders_sha256 IS DISTINCT FROM OLD.last_pass_orders_sha256
          OR NEW.last_pass_orders_source_id IS DISTINCT FROM OLD.last_pass_orders_source_id) THEN
        obs_status := to_jsonb(NEW) - 'last_pass_orders_sha256' - 'last_pass_orders_source_id';
        IF NEW.last_pass_orders_source_id IS NOT NULL THEN
          INSERT INTO public.execution_controller_observations(controller_key, status, orders_sha256, orders_source_id)
            VALUES (NEW.controller_key, obs_status, NEW.last_pass_orders_sha256, NEW.last_pass_orders_source_id);
        ELSE
          INSERT INTO public.execution_controller_observations(controller_key, status)
            VALUES (NEW.controller_key, obs_status);
        END IF;
      ELSE
        PERFORM witness_committed_system_evidence(NEW.controller_key, NEW.plan_hash);
      END IF;
      RETURN NEW;
    END $function$`

  yield* sql`CREATE OR REPLACE FUNCTION retain_controller_orders() RETURNS trigger LANGUAGE plpgsql AS $body$
    DECLARE
      path CONSTANT text[] := '{last_pass,positionHold,evidence,portfolio,brokerState,orders}';
      payload jsonb := NEW.status #> path;
      payload_text text;
      original jsonb;
    BEGIN
      IF NEW.orders_sha256 IS NOT NULL OR NEW.orders_source_id IS NOT NULL THEN
        IF pg_trigger_depth() < 2
          OR NEW.orders_sha256 IS NULL
          OR NEW.orders_source_id IS NULL
          OR payload IS NOT NULL
          OR jsonb_typeof(NEW.status #> path[1:5]) IS DISTINCT FROM 'object'
          OR NOT EXISTS (
            SELECT 1
            FROM public.execution_controller_order_sources s
            JOIN public.execution_controller_observations o
              USING (controller_key, observation_id, orders_sha256)
            WHERE s.controller_key = NEW.controller_key
              AND s.orders_sha256 = NEW.orders_sha256
              AND s.observation_id = NEW.orders_source_id
              AND o.orders_source_id IS NULL
          ) THEN
          RAISE EXCEPTION 'controller observations require original broker evidence' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      IF jsonb_typeof(payload) IS DISTINCT FROM 'array' OR payload = '[]'::jsonb THEN RETURN NEW; END IF;
      payload_text := payload::text;
      NEW.orders_sha256 := sha256(convert_to(payload_text, 'UTF8'));
      INSERT INTO public.execution_controller_order_sources (controller_key, orders_sha256, observation_id)
        VALUES (NEW.controller_key, NEW.orders_sha256, NEW.observation_id) ON CONFLICT (controller_key, orders_sha256) DO NOTHING;
      IF FOUND THEN RETURN NEW; END IF;
      SELECT o.observation_id, o.status #> path INTO STRICT NEW.orders_source_id, original
        FROM public.execution_controller_order_sources s
        JOIN public.execution_controller_observations o USING (controller_key, observation_id, orders_sha256)
        WHERE s.controller_key = NEW.controller_key AND s.orders_sha256 = NEW.orders_sha256 AND o.orders_source_id IS NULL;
      IF original::text IS DISTINCT FROM payload_text THEN
        RAISE EXCEPTION 'controller broker evidence differs from retained content' USING ERRCODE = '23514';
      END IF;
      NEW.status := NEW.status #- path;
      RETURN NEW;
    END $body$`
})
