import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

// Persist the winning tick's bounded exit-advice dispatches on the single-row
// execution_controller_status projection so projected-advance replay recovers them
// without copying dispatch payloads or chart bars into execution_controller_observations.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  yield* sql`
    ALTER TABLE public.execution_controller_status
      ADD COLUMN last_exit_advice_dispatches jsonb
  `

  yield* sql`
    ALTER TABLE public.execution_controller_status
      DROP CONSTRAINT execution_controller_status_completion_evidence
  `

  yield* sql`
    ALTER TABLE public.execution_controller_status
      ADD CONSTRAINT execution_controller_status_completion_evidence CHECK (
        (
          last_sequence IS NULL
          AND last_outcome IS NULL
          AND last_receipt_hash IS NULL
          AND completed_at IS NULL
          AND next_due_at IS NULL
          AND last_pass IS NULL
          AND last_exit_advice_dispatches IS NULL
        )
        OR (
          last_sequence IS NOT NULL
          AND last_outcome IS NOT NULL
          AND last_receipt_hash IS NOT NULL
          AND completed_at IS NOT NULL
          AND next_sequence = last_sequence + 1
          AND (
            last_exit_advice_dispatches IS NULL
            OR (
              jsonb_typeof(last_exit_advice_dispatches) = 'array'
              AND jsonb_array_length(last_exit_advice_dispatches) BETWEEN 1 AND 8
            )
          )
        )
      )
  `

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
             AND NEW.last_exit_advice_dispatches IS NULL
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
           OR NEW.last_exit_advice_dispatches IS NOT NULL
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
                   AND NEW.last_exit_advice_dispatches IS NOT DISTINCT FROM OLD.last_exit_advice_dispatches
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
        obs_status := to_jsonb(NEW) - 'last_pass_orders_blob_sha256' - 'last_exit_advice_dispatches';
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
})
