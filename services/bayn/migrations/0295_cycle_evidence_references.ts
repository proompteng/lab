import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

export const cycleEvidenceReaders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE OR REPLACE FUNCTION evidence_manifest(ref jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE STRICT AS $fn$
    DECLARE body jsonb;
    BEGIN
      IF ref->>'snapshotSchemaVersion' = 'bayn.streaming-market-snapshot.v1' THEN
        SELECT manifest INTO STRICT body FROM public.streaming_snapshot_references
          WHERE snapshot_id = ref->>'snapshotId' AND content_hash = ref->>'contentHash';
      ELSIF ref->>'snapshotSchemaVersion' = 'bayn.simulated-market-snapshot.v2' THEN
        SELECT manifest INTO STRICT body FROM public.simulated_snapshot_references
          WHERE snapshot_id = ref->>'snapshotId' AND content_hash = ref->>'contentHash';
      ELSE
        RAISE EXCEPTION 'unknown snapshot reference' USING ERRCODE = '23514';
      END IF;
      RETURN body;
    END $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION candidate_manifest(body jsonb) RETURNS jsonb
    LANGUAGE sql STABLE STRICT AS $fn$
      SELECT CASE WHEN body #>> '{manifest,schemaVersion}' = 'bayn.candidate-manifest-ref.v1'
        THEN evidence_manifest(body->'manifest') ELSE body->'manifest' END
    $fn$`
  yield* sql`CREATE OR REPLACE FUNCTION candidate_observation_payload(body jsonb) RETURNS jsonb
    LANGUAGE sql STABLE STRICT AS $fn$
      SELECT CASE WHEN body #>> '{manifest,schemaVersion}' = 'bayn.candidate-manifest-ref.v1'
        THEN jsonb_set(body, '{manifest}', candidate_manifest(body)) ELSE body END
    $fn$`

  yield* sql`CREATE OR REPLACE FUNCTION cycle_decision_document(body jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE STRICT AS $fn$
    DECLARE
      e jsonb; ref jsonb;
      obs jsonb; plan jsonb; result jsonb; field text; binding jsonb;
    BEGIN
      -- Materialize the TOAST value once, including for large pre-conversion documents.
      body := body || '{}'::jsonb;
      e := body #> '{strategyDecision,evidence}';
      ref := e->'inputRef';
      IF ref IS NOT NULL THEN
        SELECT public.candidate_observation_payload(o.payload) INTO STRICT obs
        FROM public.intraday_candidate_observations o
        WHERE o.content_hash = ref->>'observationHash' AND o.cycle_id = body #>> '{bindings,cycleId}';
        e := (e - 'inputRef') || jsonb_build_object('observation', obs);
        IF ref ? 'batchId' THEN
          SELECT p.payload, r.payload INTO STRICT plan, result
          FROM public.jev_batch_plans p JOIN public.jev_batch_results r USING(batch_id)
          WHERE p.batch_id = ref->>'batchId' AND p.observation_hash = ref->>'observationHash'
            AND r.result_hash = ref->>'resultHash' AND p.cycle_id = body #>> '{bindings,cycleId}';
          e := e || jsonb_build_object('batchPlan', plan, 'batchResult', result);
        END IF;
        body := jsonb_set(body, '{strategyDecision,evidence}', e);
      END IF;
      FOREACH field IN ARRAY ARRAY['decisionMarketData','executionMarketData'] LOOP
        binding := body #> ARRAY['bindings',field];
        IF binding ? 'manifestRef' THEN
          body := jsonb_set(body, ARRAY['bindings',field],
            evidence_manifest(binding->'manifestRef') || jsonb_build_object(
              'schemaVersion',binding->>'schemaVersion','snapshotSchemaVersion',binding #>> '{manifestRef,snapshotSchemaVersion}'));
        END IF;
      END LOOP;
      RETURN body;
    END $fn$`
})

// Restrict PostgreSQL's default PUBLIC function access to the existing audit role.
// The functions also check SELECT on the parent relation on each invocation.
export const restrictAuditEvidenceReaders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`REVOKE ALL ON FUNCTION public.audit_cycle_decision_document(text,text),
    public.audit_candidate_observation_payload(text,text) FROM PUBLIC`
  yield* sql`DO $migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        GRANT EXECUTE ON FUNCTION public.audit_cycle_decision_document(text,text),
          public.audit_candidate_observation_payload(text,text) TO bayn_audit_ro;
      END IF;
    END $migration$`
})

// No scan or rewrite during startup. Full documents cross the validation boundary, but
// only the source owns each body. Reads resolve references inside one MVCC snapshot.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`SET LOCAL lock_timeout = '2s'`
  yield* sql`ALTER TABLE autonomous_cycle_shadow_decisions
    ADD COLUMN observation_hash text,
    ADD COLUMN batch_id text,
    ADD CONSTRAINT decision_observation_fk FOREIGN KEY (observation_hash)
      REFERENCES intraday_candidate_observations(content_hash) NOT VALID,
    ADD CONSTRAINT decision_batch_fk FOREIGN KEY (batch_id) REFERENCES jev_batch_results(batch_id) NOT VALID`

  yield* cycleEvidenceReaders

  // The original SELECT grants cover complete rows, including their nested evidence.
  // Only expand a persisted identity. Never run caller-supplied JSON as the owner.
  // SET ROLE changes the effective invoker, while SECURITY DEFINER replaces current_user.
  yield* sql`CREATE FUNCTION public.audit_cycle_decision_document(p_cycle text, p_decision text) RETURNS jsonb
    LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE caller name := coalesce(nullif(current_setting('role'), 'none')::name, session_user);
      body jsonb;
    BEGIN
      IF has_table_privilege(caller, 'public.autonomous_cycle_shadow_decisions', 'SELECT') IS NOT TRUE THEN
        RAISE EXCEPTION 'decision SELECT required' USING ERRCODE = '42501';
      END IF;
      SELECT public.cycle_decision_document(d.document) INTO STRICT body
      FROM public.autonomous_cycle_shadow_decisions d
      WHERE d.cycle_id = p_cycle AND d.decision_hash = p_decision;
      RETURN body;
    END $fn$`
  yield* sql`CREATE FUNCTION public.audit_candidate_observation_payload(p_cycle text, p_observation text) RETURNS jsonb
    LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
    DECLARE caller name := coalesce(nullif(current_setting('role'), 'none')::name, session_user);
      body jsonb;
    BEGIN
      IF has_table_privilege(caller, 'public.intraday_candidate_observations', 'SELECT') IS NOT TRUE THEN
        RAISE EXCEPTION 'observation SELECT required' USING ERRCODE = '42501';
      END IF;
      SELECT public.candidate_observation_payload(o.payload) INTO STRICT body
      FROM public.intraday_candidate_observations o
      WHERE o.cycle_id = p_cycle AND o.content_hash = p_observation;
      RETURN body;
    END $fn$`

  yield* restrictAuditEvidenceReaders

  yield* sql`CREATE FUNCTION compact_candidate_payload(body jsonb) RETURNS jsonb
    LANGUAGE plpgsql STRICT AS $fn$
    DECLARE m jsonb := body->'manifest'; id text := m->>'snapshotId';
    BEGIN
      CASE m->>'schemaVersion'
        WHEN 'bayn.streaming-market-snapshot.v1' THEN
          INSERT INTO public.streaming_snapshot_references(snapshot_id, schema_version, content_hash, observed_at, manifest)
          VALUES (id, 'bayn.streaming-snapshot-reference.v1', m->>'contentHash', (m->>'observedAt')::timestamptz, m)
          ON CONFLICT (snapshot_id) DO NOTHING;
        WHEN 'bayn.simulated-market-snapshot.v2' THEN
          INSERT INTO public.simulated_snapshot_references(snapshot_id, schema_version, content_hash, observed_at, manifest)
          VALUES (id, 'bayn.simulated-snapshot-reference.v2', m->>'contentHash', (m->>'observedAt')::timestamptz, m)
          ON CONFLICT (snapshot_id) DO NOTHING;
        WHEN 'bayn.candidate-manifest-ref.v1' THEN
          RAISE EXCEPTION 'a new observation requires a full verified manifest' USING ERRCODE = '23514';
        ELSE RETURN body;
      END CASE;
      -- Keep the scalars used by the observation-window indexes.
      body := jsonb_set(body, '{manifest}', jsonb_build_object(
        'schemaVersion','bayn.candidate-manifest-ref.v1', 'snapshotSchemaVersion',m->>'schemaVersion',
        'snapshotId',id, 'contentHash',m->>'contentHash', 'observedAt',m->>'observedAt',
        'rangeStartAt',m->>'rangeStartAt', 'rangeEndAt',m->>'rangeEndAt'));
      IF NOT FOUND AND (SELECT public.candidate_manifest(body))::text IS DISTINCT FROM m::text THEN
        RAISE EXCEPTION 'snapshot differs from its immutable manifest' USING ERRCODE = '23514';
      END IF;
      RETURN body;
    END $fn$`

  // The preceding 0291 trigger seals the original bytes, including on a SAVEPOINT.
  yield* sql`CREATE FUNCTION compact_candidate_insert() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      NEW.payload := public.compact_candidate_payload(NEW.payload);
      RETURN NEW;
    END $fn$`
  yield* sql`CREATE TRIGGER zzz_compact_candidate BEFORE INSERT ON intraday_candidate_observations
    FOR EACH ROW EXECUTE FUNCTION compact_candidate_insert()`

  yield* sql`CREATE FUNCTION compact_cycle_document(body jsonb, obs_hash text) RETURNS jsonb
    LANGUAGE plpgsql IMMUTABLE AS $fn$
    DECLARE e jsonb := body #> '{strategyDecision,evidence}'; ref jsonb; field text; binding jsonb;
    BEGIN
      IF e ? 'inputRef' THEN RAISE EXCEPTION 'expected original decision evidence' USING ERRCODE = '23514'; END IF;
      IF obs_hash IS NOT NULL THEN
        ref := jsonb_build_object('observationHash',obs_hash);
        IF e ? 'batchPlan' THEN
          ref := ref || jsonb_build_object('batchId',e #>> '{batchPlan,batchId}', 'resultHash',e #>> '{batchResult,resultHash}');
        END IF;
        body := jsonb_set(body, '{strategyDecision,evidence}',
          (e - ARRAY['observation','batchPlan','batchResult']) || jsonb_build_object('inputRef',ref));
      END IF;
      FOREACH field IN ARRAY ARRAY['decisionMarketData','executionMarketData'] LOOP
        binding := body #> ARRAY['bindings',field];
        IF binding ? 'manifestRef' THEN RAISE EXCEPTION 'expected original market evidence' USING ERRCODE = '23514'; END IF;
        IF binding->>'schemaVersion' IN ('bayn.execution-market-data-binding.v3','bayn.execution-market-data-binding.v4') THEN
          body := jsonb_set(body, ARRAY['bindings',field], jsonb_build_object(
            'schemaVersion',binding->>'schemaVersion', 'manifestRef',jsonb_build_object(
              'snapshotSchemaVersion',binding->>'snapshotSchemaVersion',
              'snapshotId',binding->>'snapshotId','contentHash',binding->>'contentHash')));
        END IF;
      END LOOP;
      RETURN body;
    END $fn$`

  yield* sql`CREATE FUNCTION decision_observation_hash(body jsonb) RETURNS text
    LANGUAGE plpgsql STABLE STRICT AS $fn$
    DECLARE e jsonb := body #> '{strategyDecision,evidence}'; identity text;
    BEGIN
      IF e ? 'batchPlan' THEN
        RETURN e #>> '{batchPlan,observationHash}';
      ELSIF e #>> '{observation,schemaVersion}' IS NOT NULL THEN
        SELECT content_hash INTO STRICT identity FROM public.intraday_candidate_observations
        WHERE cycle_id = body #>> '{bindings,cycleId}' AND observed_at = (e #>> '{observation,observedAt}')::timestamptz
          AND public.candidate_observation_payload(payload)::text = (e->'observation')::text;
      END IF;
      RETURN identity;
    END $fn$`

  // Keep admission and direct inserts on one identity and provenance contract.
  yield* sql`CREATE FUNCTION decision_batch_matches(body jsonb) RETURNS boolean
    LANGUAGE plpgsql STABLE STRICT AS $fn$
    DECLARE e jsonb := body #> '{strategyDecision,evidence}'; b jsonb := body->'bindings';
    BEGIN
      RETURN EXISTS (
      SELECT 1 FROM jev_batch_plans AS plan
      JOIN jev_batch_results AS result USING (batch_id)
      JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
      LEFT JOIN jev_inference_work AS work ON work.batch_id = plan.batch_id
      WHERE plan.batch_id = e #>> '{batchPlan,batchId}'
        AND CASE
          WHEN plan.inserted_xid IS NOT NULL
            AND plan.xmin <> '2'::xid
            AND plan.xmin = plan.inserted_xid::xid
            AND plan.payload_sha256 IS NOT NULL
          THEN plan.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((e->'batchPlan')::text, 'UTF8'))
          ELSE plan.payload = (e->'batchPlan')
        END
        AND result.result_hash = e #>> '{batchResult,resultHash}'
        AND CASE
          WHEN result.inserted_xid IS NOT NULL
            AND result.xmin <> '2'::xid
            AND result.xmin = result.inserted_xid::xid
            AND result.payload_sha256 IS NOT NULL
          THEN result.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((e->'batchResult')::text, 'UTF8'))
          ELSE result.payload = (e->'batchResult')
        END
        AND CASE
          WHEN observation.inserted_xid IS NOT NULL
            AND observation.xmin <> '2'::xid
            AND observation.xmin = observation.inserted_xid::xid
            AND observation.payload_sha256 IS NOT NULL
          THEN observation.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((e->'observation')::text, 'UTF8'))
          WHEN observation.inserted_xid IS NULL AND work.source_sha256 IS NOT NULL
          THEN work.source_sha256 = pg_catalog.sha256(pg_catalog.convert_to((e->'observation')::text, 'UTF8'))
          ELSE candidate_observation_payload(observation.payload) = (e->'observation')
        END
        AND plan.cycle_id = b->>'cycleId'
        AND plan.observation_hash = e #>> '{batchPlan,observationHash}'
        AND plan.authority_generation_hash = b->>'authorityGenerationHash'
        AND plan.snapshot_id = b->>'snapshotId'
        AND observation.cycle_id = plan.cycle_id
        AND coalesce(plan.expires_at, (plan.payload->>'expiresAt')::timestamptz) > (body->>'createdAt')::timestamptz
        AND coalesce(observation.account_id, observation.payload #>> '{portfolio,brokerState,account,accountId}') = b->>'accountId'
        AND coalesce(observation.portfolio_purpose, observation.payload #>> '{portfolio,purpose}') = 'ENTRY'
        AND coalesce(observation.authority_generation_hash, observation.payload->>'authorityGenerationHash') = plan.authority_generation_hash
        AND coalesce(observation.manifest_snapshot_id, observation.payload #>> '{manifest,snapshotId}') = plan.snapshot_id
    );
    END $fn$`

  // Project the original document before dropping the repeated bodies. The metadata FK
  // remains mandatory at commit, just like the existing cycle-to-decision binding.
  yield* sql`ALTER TABLE execution_shadow_decision_metadata
    ALTER CONSTRAINT execution_shadow_decision_metadata_cycle_id_decision_hash_fkey DEFERRABLE INITIALLY DEFERRED`
  yield* sql`CREATE OR REPLACE FUNCTION project_execution_shadow_decision_metadata() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
    DECLARE e jsonb := NEW.document #> '{strategyDecision,evidence}'; binding jsonb; field text;
    BEGIN
      PERFORM public.insert_execution_shadow_decision_metadata(
        NEW.cycle_id, NEW.document->>'contentHash', NEW.schema_version, NEW.created_at, NEW.document);
      NEW.batch_id := e #>> '{batchPlan,batchId}';
      NEW.observation_hash := public.decision_observation_hash(NEW.document);
      IF e ?| ARRAY['batchPlan','batchResult'] AND
        (NEW.batch_id IS NULL OR NEW.cycle_id IS DISTINCT FROM NEW.document #>> '{bindings,cycleId}'
          OR public.decision_batch_matches(NEW.document) IS NOT TRUE) THEN
        RAISE EXCEPTION 'decision batch identity differs' USING ERRCODE = '23514';
      END IF;
      FOREACH field IN ARRAY ARRAY['decisionMarketData','executionMarketData'] LOOP
        binding := NEW.document #> ARRAY['bindings',field];
        IF binding->>'schemaVersion' IN ('bayn.execution-market-data-binding.v3','bayn.execution-market-data-binding.v4') AND
          (SELECT public.evidence_manifest(binding))::text IS DISTINCT FROM
            ((binding - 'snapshotSchemaVersion') || jsonb_build_object('schemaVersion',binding->>'snapshotSchemaVersion'))::text
        THEN RAISE EXCEPTION 'decision market data differs' USING ERRCODE = '23514'; END IF;
      END LOOP;
      NEW.document := public.compact_cycle_document(NEW.document, NEW.observation_hash);
      RETURN NEW;
    END $fn$`
  yield* sql`DROP TRIGGER autonomous_cycle_shadow_decisions_metadata ON autonomous_cycle_shadow_decisions`
  yield* sql`CREATE TRIGGER autonomous_cycle_shadow_decisions_metadata BEFORE INSERT ON autonomous_cycle_shadow_decisions
    FOR EACH ROW EXECUTE FUNCTION project_execution_shadow_decision_metadata()`

  yield* sql`DO $migration$
    DECLARE item record; definition text;
    BEGIN
      FOR item IN SELECT * FROM (VALUES
        ('guard_jev_inference_work()', 'convert_to(observation.payload::text',
          'convert_to(public.candidate_observation_payload(observation.payload)::text'),
        ('check_strategy_bound_source_cut()', 'retained.payload=supplied',
          'public.candidate_observation_payload(retained.payload)=supplied'),
        ('enforce_strategy_protection_plan()', 'SELECT d.document INTO root',
          'SELECT public.cycle_decision_document(d.document) INTO root')
      ) AS patch(proc, original, replacement) LOOP
        definition := pg_get_functiondef(item.proc::regprocedure);
        IF strpos(definition, item.original) = 0 THEN RAISE EXCEPTION 'unexpected evidence reader %', item.proc; END IF;
        EXECUTE replace(definition, item.original, item.replacement);
      END LOOP;
    END $migration$`
})
