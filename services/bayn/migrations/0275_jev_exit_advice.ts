import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`

  // Allow v1 Jev System One MANAGE requests and receipts alongside v2/v3 entry rows
  // without disturbing any existing entry constraints or NOT VALID states.
  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.jev_evaluation_requests IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid = 'public.jev_evaluation_requests'::regclass
      AND conname = 'jev_evaluation_requests_check' AND contype = 'c';
    EXECUTE format($check$
      ALTER TABLE public.jev_evaluation_requests DROP CONSTRAINT jev_evaluation_requests_check,
        ADD CONSTRAINT jev_evaluation_requests_check CHECK (
          (%s) OR COALESCE(
            jsonb_typeof(payload) = 'object'
            AND payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
            AND payload->>'requestId' = request_id
            AND payload->>'cycleId' = cycle_id
            AND payload->>'authorityGenerationHash' = authority_generation_hash
            AND payload #>> '{request,model}' = 'jev-1.16.0'
            AND payload #>> '{request,state,schemaVersion}' = 'bayn.jev-exit-advice-state.v1'
            AND payload #>> '{request,state,symbol}' = payload->>'symbol'
            AND (payload->>'requestHash') ~ '^[0-9a-f]{64}$'
            AND jsonb_typeof(payload #> '{request,questions}') = 'object'
            AND (payload->>'expiresAt')::timestamptz > (payload->>'observedAt')::timestamptz
            AND payload #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
          , false)
        ) NOT VALID
    $check$, previous_check);
  END $migration$`

  yield* sql`DO $migration$
  DECLARE previous_check text;
  BEGIN
    LOCK TABLE public.jev_evaluation_receipts IN ACCESS EXCLUSIVE MODE;
    SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid = 'public.jev_evaluation_receipts'::regclass
      AND conname = 'jev_evaluation_receipts_check' AND contype = 'c';
    EXECUTE format($check$
      ALTER TABLE public.jev_evaluation_receipts DROP CONSTRAINT jev_evaluation_receipts_check,
        ADD CONSTRAINT jev_evaluation_receipts_check CHECK (
          (%s) OR COALESCE(
            jsonb_typeof(payload) = 'object'
            AND payload->>'schemaVersion' = 'bayn.jev-evaluation-receipt.v1'
            AND payload->>'requestId' = request_id
            AND payload->>'receiptHash' = receipt_hash
            AND payload #>> '{outcome,status}' IN ('RECEIVED', 'FAILED')
          , false)
        ) NOT VALID
    $check$, previous_check);
  END $migration$`

  yield* sql`CREATE OR REPLACE FUNCTION public.enforce_entry_policy_identity()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE ablation boolean; declared text; protocol text;
    BEGIN
      IF TG_TABLE_NAME = 'jev_evaluation_requests'
        AND NEW.payload->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
        AND NEW.payload #>> '{request,model}' = 'jev-1.16.0'
        AND NEW.payload #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
      THEN
        IF NOT EXISTS (
          SELECT 1 FROM authority_generations generation
          JOIN autonomous_cycles cycle ON cycle.cycle_id = NEW.cycle_id
          WHERE generation.generation_hash = NEW.authority_generation_hash
            AND generation.strategy_name = 'jev'
            AND generation.strategy_parameter_schema_version = 'bayn.jev.protocol.v60'
            AND generation.maximum = 'PAPER'
            AND generation.broker_environment = 'sandbox'
            AND generation.broker_provider = 'alpaca'
            AND cycle.strategy_name = 'jev'
            AND generation.strategy_protocol_hash = cycle.strategy_protocol_hash
            AND generation.account_id = cycle.account_id
        ) THEN
          RAISE EXCEPTION 'exit advice policy differs from its cycle and authority identity' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END IF;
      ablation := CASE TG_TABLE_NAME WHEN 'jev_batch_plans' THEN
        NEW.payload->>'schemaVersion' = 'bayn.entry-ablation-batch.v1'
        ELSE NEW.payload #>> '{request,schemaVersion}' = 'bayn.entry-ablation-input.v1' END;
      SELECT generation.strategy_parameter_schema_version, cycle.strategy_protocol_hash INTO declared, protocol
        FROM authority_generations generation JOIN autonomous_cycles cycle ON cycle.cycle_id = NEW.cycle_id
        WHERE generation.generation_hash = NEW.authority_generation_hash;
      IF declared IN ('bayn.repeated-momentum-policy.v1', 'bayn.intraday-alpha-policy.v1', 'bayn.intraday-alpha-policy.v2', 'bayn.intraday-alpha-policy.v3', 'bayn.intraday-alpha-policy.v4')
        OR ablation IS DISTINCT FROM (declared IS NOT DISTINCT FROM 'bayn.entry-ablation-policy.v1')
        OR (ablation AND NOT EXISTS (
          SELECT 1 FROM authority_generations generation JOIN autonomous_cycles cycle ON cycle.cycle_id = NEW.cycle_id
          WHERE generation.generation_hash = NEW.authority_generation_hash
            AND generation.strategy_name = 'jev' AND cycle.strategy_name = 'jev'
            AND generation.strategy_protocol_hash = protocol
            AND generation.account_id = cycle.account_id
        )) THEN RAISE EXCEPTION 'entry policy differs from its cycle and authority identity' USING ERRCODE = '23514'; END IF;
      IF TG_TABLE_NAME = 'jev_evaluation_requests' AND ablation AND (
        NEW.payload #>> '{request,selectionPolicy}' IS DISTINCT FROM 'LOWEST_MODELED_LOSS_THEN_SOURCE_ID'
        OR NOT EXISTS (
          SELECT 1 FROM jev_batch_plans batch, jsonb_array_elements(batch.payload->'candidates') candidate
          WHERE batch.cycle_id = NEW.cycle_id AND batch.authority_generation_hash = NEW.authority_generation_hash
            AND batch.payload->>'schemaVersion' = 'bayn.entry-ablation-batch.v1'
            AND candidate->>'status' = 'REQUESTED' AND candidate->'request' = NEW.payload
        )
      ) THEN RAISE EXCEPTION 'ablation request lacks its exact committed batch policy' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $function$`

  yield* sql`CREATE OR REPLACE FUNCTION public.enforce_entry_inference_receipt()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE source jsonb; handoff jsonb;
    BEGIN
      SELECT payload INTO source FROM jev_evaluation_requests WHERE request_id = NEW.request_id FOR UPDATE;
      IF source->>'schemaVersion' = 'bayn.jev-evaluation-request.v1'
        AND source #>> '{request,model}' = 'jev-1.16.0'
        AND source #>> '{request,state,task,decisionPurpose}' = 'MANAGE'
        AND NEW.payload->>'schemaVersion' = 'bayn.jev-evaluation-receipt.v1'
      THEN RETURN NEW; END IF;
      IF NOT COALESCE(
        (source->>'schemaVersion'='bayn.jev-evaluation-request.v3' AND NEW.payload->>'schemaVersion'='bayn.jev-evaluation-receipt.v3')
        OR (source->>'schemaVersion'='bayn.jev-evaluation-request.v2' AND NEW.payload->>'schemaVersion'='bayn.jev-evaluation-receipt.v2'
          AND (source->>'expiresAt')::timestamptz <= clock_timestamp()),false)
      THEN RAISE EXCEPTION 'retired entry inference request cannot receive new evidence' USING ERRCODE = '23514'; END IF;
      SELECT payload INTO handoff FROM jev_inference_handoffs WHERE request_id = NEW.request_id;
      IF NEW.payload #>> '{outcome,status}' = 'COMPLETED' AND (
        handoff IS NULL OR handoff IS DISTINCT FROM NEW.payload #> '{outcome,completion,handoff}'
      ) THEN RAISE EXCEPTION 'entry inference receipt has no matching committed provider handoff' USING ERRCODE = '23514'; END IF;
      IF NEW.payload #>> '{outcome,failure}' = 'NOT_DISPATCHED' AND (handoff IS NOT NULL
        OR EXISTS(SELECT 1 FROM jev_staged_dispatch_claims WHERE request_id=NEW.request_id)
        OR EXISTS(SELECT 1 FROM jev_chart_dispatch_claims WHERE request_id=NEW.request_id))
      THEN RAISE EXCEPTION 'undispatched receipt cannot omit a committed provider handoff' USING ERRCODE = '23514'; END IF;
      RETURN NEW;
    END $function$`

  yield* sql`CREATE TABLE jev_exit_advice_claims (
    cycle_id text NOT NULL REFERENCES autonomous_cycles(cycle_id),
    entry_decision_hash text NOT NULL CHECK (entry_decision_hash ~ '^[0-9a-f]{64}$'),
    symbol text NOT NULL,
    checkpoint_minute_end_at timestamptz NOT NULL,
    request_id text NOT NULL UNIQUE REFERENCES jev_evaluation_requests(request_id),
    PRIMARY KEY (cycle_id, entry_decision_hash, symbol, checkpoint_minute_end_at)
  )`
  yield* sql`CREATE TABLE jev_exit_advice_evaluations (
    request_id text PRIMARY KEY REFERENCES jev_exit_advice_claims(request_id)
      REFERENCES jev_evaluation_receipts(request_id) REFERENCES jev_evaluation_resolutions(request_id),
    facts_hash text NOT NULL CHECK (facts_hash ~ '^[0-9a-f]{64}$'),
    policy_hash text NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
    action text NOT NULL CHECK (action IN ('HOLD', 'EXIT')),
    subreason text CHECK (
      (action = 'HOLD' AND subreason IS NULL)
      OR (action = 'EXIT' AND subreason IS NOT NULL AND subreason IN ('FAILED_THESIS', 'PROTECT_WINNER'))
    ),
    evaluated_at timestamptz NOT NULL
  )`
  yield* sql`CREATE TRIGGER jev_exit_advice_claims_immutable
    BEFORE UPDATE OR DELETE OR TRUNCATE ON jev_exit_advice_claims
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`
  yield* sql`CREATE TRIGGER jev_exit_advice_evaluations_immutable
    BEFORE UPDATE OR DELETE OR TRUNCATE ON jev_exit_advice_evaluations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_evidence_mutation()`
})
