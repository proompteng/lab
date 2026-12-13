import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE execution_controller_observations
    ADD COLUMN orders_sha256 bytea,
    ADD COLUMN orders_source_id bigint REFERENCES execution_controller_observations(observation_id)`
  yield* sql`CREATE TABLE execution_controller_order_sources (
    controller_key text NOT NULL,
    orders_sha256 bytea NOT NULL,
    PRIMARY KEY (controller_key, orders_sha256),
    observation_id bigint NOT NULL REFERENCES execution_controller_observations(observation_id)
      DEFERRABLE INITIALLY DEFERRED
  )`
  yield* sql`CREATE TRIGGER execution_controller_order_sources_immutable BEFORE UPDATE OR DELETE
    ON execution_controller_order_sources FOR EACH ROW EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`CREATE TRIGGER execution_controller_order_sources_no_truncate BEFORE TRUNCATE
    ON execution_controller_order_sources FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`CREATE FUNCTION retain_controller_orders() RETURNS trigger LANGUAGE plpgsql AS $body$
    DECLARE
      path CONSTANT text[] := '{last_pass,positionHold,evidence,portfolio,brokerState,orders}';
      payload jsonb := NEW.status #> path;
      original jsonb;
    BEGIN
      IF NEW.orders_sha256 IS NOT NULL OR NEW.orders_source_id IS NOT NULL THEN
        RAISE EXCEPTION 'controller observations require original broker evidence' USING ERRCODE = '23514';
      END IF;
      IF jsonb_typeof(payload) IS DISTINCT FROM 'array' OR payload = '[]'::jsonb THEN RETURN NEW; END IF;
      NEW.orders_sha256 := sha256(convert_to(payload::text, 'UTF8'));
      INSERT INTO public.execution_controller_order_sources (controller_key, orders_sha256, observation_id)
        VALUES (NEW.controller_key, NEW.orders_sha256, NEW.observation_id) ON CONFLICT (controller_key, orders_sha256) DO NOTHING;
      IF FOUND THEN RETURN NEW; END IF;
      SELECT o.observation_id, o.status #> path INTO STRICT NEW.orders_source_id, original
        FROM public.execution_controller_order_sources s
        JOIN public.execution_controller_observations o USING (controller_key, observation_id, orders_sha256)
        WHERE s.controller_key = NEW.controller_key AND s.orders_sha256 = NEW.orders_sha256 AND o.orders_source_id IS NULL;
      IF original::text IS DISTINCT FROM payload::text THEN
        RAISE EXCEPTION 'controller broker evidence differs from retained content' USING ERRCODE = '23514';
      END IF;
      NEW.status := NEW.status #- path;
      RETURN NEW;
    END $body$`
  yield* sql`CREATE TRIGGER execution_controller_observations_orders BEFORE INSERT
    ON execution_controller_observations FOR EACH ROW EXECUTE FUNCTION retain_controller_orders()`
  yield* sql`CREATE FUNCTION replay_controller_status(observation public.execution_controller_observations) RETURNS jsonb
    LANGUAGE plpgsql STABLE AS $body$
    DECLARE
      path CONSTANT text[] := '{last_pass,positionHold,evidence,portfolio,brokerState,orders}';
      payload jsonb;
    BEGIN
      IF observation.orders_source_id IS NULL THEN
        IF observation.orders_sha256 IS NULL THEN RETURN observation.status; END IF;
        payload := observation.status #> path;
      ELSE
        IF observation.status #> path IS NOT NULL OR jsonb_typeof(observation.status #> path[1:5]) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'invalid controller broker reference' USING ERRCODE = '23514';
        END IF;
        SELECT status #> path INTO STRICT payload FROM public.execution_controller_observations
          WHERE controller_key = observation.controller_key AND observation_id = observation.orders_source_id
            AND orders_sha256 = observation.orders_sha256 AND orders_source_id IS NULL;
      END IF;
      IF sha256(convert_to(payload::text, 'UTF8')) IS DISTINCT FROM observation.orders_sha256 THEN
        RAISE EXCEPTION 'invalid controller broker evidence' USING ERRCODE = '23514';
      END IF;
      RETURN CASE WHEN observation.orders_source_id IS NULL THEN observation.status ELSE jsonb_set(observation.status, path, payload) END;
    END $body$`
})
