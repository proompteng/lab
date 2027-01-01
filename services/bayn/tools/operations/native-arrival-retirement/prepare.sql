-- One reviewed cohort. No deletes, archive receipts, permission changes or changes to the live table.
DO $prepare$
DECLARE
  original regclass := 'public.native_arrival_chunks'::regclass;
BEGIN
  SET LOCAL lock_timeout = '2s';
  IF current_user <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = original)
     OR to_regclass('public.native_arrival_retirements') IS NOT NULL
     OR to_regclass('public.native_arrival_chunks_superseded') IS NOT NULL
     OR NOT EXISTS (SELECT FROM pg_temp.approved_native_retirements) THEN
    RAISE EXCEPTION 'expected the original journal owner and a nonempty reviewed retirement list';
  END IF;

  CREATE TABLE public.native_arrival_retirement_plan AS
    SELECT capture_id, epoch_hash, end_status, final_hash, durable, observed, chunks, bytes,
           ordered_content_sha256, research_sha256, evidence_sha256, statement_timestamp() AS approved_at
      FROM pg_temp.approved_native_retirements;
  ALTER TABLE public.native_arrival_retirement_plan ADD PRIMARY KEY (capture_id),
    ADD FOREIGN KEY (capture_id) REFERENCES public.native_arrival_ends(capture_id),
    ADD CHECK ((evidence_sha256 ~ '^[0-9a-f]{64}$' AND evidence_sha256 <> repeat('0',64)) IS TRUE);
  CREATE TRIGGER immutable BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON public.native_arrival_retirement_plan FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation();

  CREATE FUNCTION public.check_native_arrival_retirement(original regclass)
    RETURNS void LANGUAGE plpgsql AS $check$
  DECLARE
    first_open timestamptz;
    research_hash text;
    mismatch boolean;
  BEGIN
    SET LOCAL TIME ZONE 'UTC';
    IF NOT EXISTS (
      SELECT FROM pg_class c
      WHERE c.oid = original AND pg_get_userbyid(c.relowner) = current_user
        AND c.relacl IS NULL AND c.relkind = 'r' AND c.relpersistence = 'p'
        AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity AND NOT c.relispartition
        AND c.relreplident = 'd'
    ) OR EXISTS (
      SELECT FROM pg_depend d
      WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = original AND d.deptype <> 'i'
        AND NOT (d.classid = 'pg_constraint'::regclass AND EXISTS (
          SELECT FROM pg_constraint c WHERE c.oid = d.objid AND c.conrelid = original
        )) AND NOT (d.classid = 'pg_trigger'::regclass AND EXISTS (
          SELECT FROM pg_trigger t WHERE t.oid = d.objid AND t.tgrelid = original
        ))
    ) OR EXISTS (
      SELECT FROM pg_depend d JOIN pg_class c ON c.oid = original JOIN pg_type t ON t.oid = c.reltype
       WHERE d.refclassid = 'pg_type'::regclass AND d.refobjid IN (c.reltype, t.typarray) AND d.deptype <> 'i'
    ) OR EXISTS (
      SELECT FROM pg_attribute WHERE attrelid = original AND attacl IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'unexpected native arrival owner, privileges or relation dependency';
    END IF;

    -- The immutable ordered headers commit to every compressed digest. Recheck the exact sealed prefix.
    EXECUTE format($query$
      WITH bounds AS (
        SELECT capture_id, count(*) AS n, min(ordinal) AS lo, max(ordinal) AS hi,
               sum(octet_length(compressed)) AS bytes,
               encode(sha256(convert_to(string_agg(content_hash,'' ORDER BY ordinal),'UTF8')),'hex') AS digest
          FROM %1$s GROUP BY capture_id
      )
      SELECT EXISTS (
        SELECT FROM public.native_arrival_retirement_plan p
          LEFT JOIN public.native_arrival_epochs e USING (capture_id)
          LEFT JOIN public.native_arrival_ends s USING (capture_id)
          LEFT JOIN bounds b USING (capture_id)
          LEFT JOIN %1$s t ON t.capture_id = p.capture_id AND t.ordinal = b.hi
        WHERE (p.epoch_hash = e.content_hash AND p.end_status = s.payload->>'status'
          AND p.final_hash = s.payload->>'lastChunkHash' AND p.final_hash = t.content_hash
          AND p.durable::text = s.payload->>'durableConsumerSequence'
          AND p.durable::text = t.header::jsonb->>'lastConsumerSequence'
          AND p.observed::text = s.payload->>'observedConsumerSequence'
          AND p.chunks = b.n AND b.lo = 0 AND b.hi + 1 = b.n AND p.bytes = b.bytes
          AND p.ordered_content_sha256 = b.digest) IS NOT TRUE
      )
    $query$, original) INTO mismatch;
    IF mismatch THEN RAISE EXCEPTION 'approved arrival set differs from the sealed journal'; END IF;

    -- Only take the short reference locks after both body and inventory comparisons.
    LOCK TABLE public.native_arrival_epochs, public.native_arrival_ends, public.native_arrival_archives,
      public.native_arrival_retirement_plan, public.system_source_records, public.system_evidence_cuts,
      public.system_assessment_receipts, public.operational_assessment_receipts, public.system_replay_execution_receipts,
      public.system_qualification_origin, public.system_qualification_registrations, public.system_pending_evidence,
      public.system_durable_observations, public.qualification_locks, public.qualification_results,
      public.qualification_incumbent_witnesses, public.qualification_pair_seals, public.research_inference_receipts,
      public.research_inference_runs, public.simulated_broker_checkpoints, public.simulated_execution_clocks,
      public.simulated_snapshot_references, public.research_experiments IN SHARE MODE;
    -- This cut predates any archive transfer. Nothing may be writing a new epoch.
    IF EXISTS (SELECT FROM public.native_arrival_archives)
      OR EXISTS (SELECT FROM public.native_arrival_epochs e
          LEFT JOIN public.native_arrival_ends s USING (capture_id) WHERE s.capture_id IS NULL) THEN
      RAISE EXCEPTION 'active or archived native arrivals require a separate cut';
    END IF;

    SELECT min(e.recorded_at) INTO first_open FROM public.native_arrival_retirement_plan p
      JOIN public.native_arrival_epochs e USING (capture_id);
    -- Fail closed on new or concurrent evidence, including opaque hash-only references.
    IF first_open IS NULL
      OR EXISTS (SELECT FROM public.system_qualification_registrations WHERE last_close_at >= first_open
                   OR last_close_at >= now() - interval '7 days' OR created_at >= first_open)
      OR EXISTS (
        SELECT FROM public.native_arrival_retirement_plan p
        JOIN public.native_arrival_epochs e USING (capture_id)
        CROSS JOIN public.system_qualification_registrations r
        CROSS JOIN LATERAL jsonb_array_elements(r.payload_text::jsonb->'policies') q(policy)
        WHERE e.payload::jsonb #>> '{build,sourceRevision}' = q.policy->>'sourceRevision'
          AND e.payload::jsonb #>> '{build,imageDigest}' = 'sha256:' || (q.policy->>'imageDigest')
          AND e.payload::jsonb #>> '{build,strategyBehaviorHash}' = q.policy->>'strategyHash'
          AND e.payload::jsonb #>> '{build,strategyParameterHash}' = q.policy->>'parametersHash'
      )
      OR EXISTS (SELECT FROM public.system_source_records WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.system_evidence_cuts WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.system_assessment_receipts WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.operational_assessment_receipts WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.system_replay_execution_receipts WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.system_qualification_origin WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.system_pending_evidence WHERE source_at >= first_open)
      OR EXISTS (SELECT FROM public.system_durable_observations WHERE witnessed_at >= first_open)
      OR EXISTS (SELECT FROM public.qualification_locks WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.qualification_results WHERE committed_at >= first_open)
      OR EXISTS (SELECT FROM public.qualification_incumbent_witnesses WHERE admitted_at >= first_open)
      OR EXISTS (SELECT FROM public.qualification_pair_seals WHERE admitted_at >= first_open)
      OR EXISTS (SELECT FROM public.research_inference_receipts WHERE created_at >= first_open)
      OR EXISTS (SELECT FROM public.research_inference_runs WHERE claimed_at >= first_open)
      OR EXISTS (SELECT FROM public.simulated_broker_checkpoints)
      OR EXISTS (SELECT FROM public.simulated_execution_clocks)
      OR EXISTS (SELECT FROM public.simulated_snapshot_references) THEN
      RAISE EXCEPTION 'native arrival dependency set changed or overlaps the proposed retirement';
    END IF;
    SELECT encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n'
      ORDER BY experiment_id COLLATE "C"), ''), 'UTF8')), 'hex') INTO research_hash
      FROM public.research_experiments x;
    IF EXISTS (SELECT FROM public.native_arrival_retirement_plan WHERE research_sha256 IS DISTINCT FROM research_hash)
      OR EXISTS (
        WITH experiments AS MATERIALIZED (SELECT to_jsonb(x)::text AS body FROM public.research_experiments x)
        SELECT FROM experiments CROSS JOIN public.native_arrival_retirement_plan p
        WHERE strpos(body, p.capture_id) > 0 OR strpos(body, p.epoch_hash) > 0 OR strpos(body, p.final_hash) > 0
      ) THEN
      RAISE EXCEPTION 'research holdings changed or reference an arrival selected for retirement';
    END IF;
  END
  $check$;
  PERFORM public.check_native_arrival_retirement(original);

  CREATE TABLE public.native_arrival_chunks_retained (
    LIKE public.native_arrival_chunks INCLUDING ALL,
    CONSTRAINT native_arrival_chunks_capture_id_fkey FOREIGN KEY (capture_id)
      REFERENCES public.native_arrival_epochs(capture_id)
  ) WITH (toast.autovacuum_vacuum_cost_limit = 40, toast.log_autovacuum_min_duration = 1000);
  CREATE TRIGGER native_arrival_chunks_immutable BEFORE UPDATE OR DELETE ON public.native_arrival_chunks_retained
    FOR EACH ROW EXECUTE FUNCTION public.guard_native_arrival_chunks_mutation();
  CREATE TRIGGER native_arrival_chunks_no_truncate BEFORE TRUNCATE ON public.native_arrival_chunks_retained
    FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation();

  CREATE FUNCTION public.copy_retained_native_arrivals(id text, batch_size integer)
    RETURNS integer LANGUAGE plpgsql AS $copy$
  DECLARE
    n integer;
  BEGIN
    IF (batch_size BETWEEN 1 AND 256) IS NOT TRUE
       OR current_user <> (SELECT pg_get_userbyid(relowner) FROM pg_class
                            WHERE oid = 'public.native_arrival_chunks'::regclass)
       OR NOT EXISTS (SELECT FROM public.native_arrival_ends WHERE capture_id = id)
       OR EXISTS (SELECT FROM public.native_arrival_retirement_plan WHERE capture_id = id) THEN
      RAISE EXCEPTION 'expected an unlisted sealed capture and 1..256 rows';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(id, 49181));
    INSERT INTO public.native_arrival_chunks_retained
      SELECT * FROM public.native_arrival_chunks
       WHERE capture_id = id AND ordinal > coalesce((
         SELECT max(ordinal) FROM public.native_arrival_chunks_retained WHERE capture_id = id
       ), -1) ORDER BY ordinal LIMIT batch_size;
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END
  $copy$;
  REVOKE ALL ON FUNCTION public.copy_retained_native_arrivals(text,integer) FROM PUBLIC;
  REVOKE ALL ON FUNCTION public.check_native_arrival_retirement(regclass) FROM PUBLIC;
  CREATE FUNCTION public.verify_native_arrival_replacement(original regclass, replacement regclass)
    RETURNS void LANGUAGE plpgsql AS $verify$
  DECLARE
    mismatch boolean;
  BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'the cut must observe current evidence after taking its locks';
    END IF;

    -- Validation on copy may strengthen a NOT VALID check. Its predicate must be identical.
    IF (SELECT count(DISTINCT shape) FROM (
      SELECT jsonb_build_array(c.relowner, c.relacl, c.reloptions, t.reloptions, c.relreplident,
        (SELECT jsonb_agg(jsonb_build_array(attname, atttypid, atttypmod, attnotnull, attstorage,
                 attcompression, attcollation, attacl) ORDER BY attnum)
         FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0 AND NOT attisdropped),
        (SELECT jsonb_agg(predicate ORDER BY predicate) FROM (
           SELECT regexp_replace(pg_get_constraintdef(oid), ' NOT VALID$', '') AS predicate
             FROM pg_constraint WHERE conrelid = c.oid
        ) checks),
        (SELECT jsonb_agg(jsonb_build_array(tgname, tgtype, tgfoid, tgenabled, tgargs) ORDER BY tgname)
           FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal AND tgname <> 'superseded_readonly')
      ) AS shape FROM pg_class c JOIN pg_class t ON t.oid = c.reltoastrelid
        WHERE c.oid IN (original, replacement)
    ) relations) <> 1 OR EXISTS (
      SELECT FROM pg_index WHERE indrelid IN (original, replacement) AND NOT (indisvalid AND indisready)
    ) THEN
      RAISE EXCEPTION 'replacement journal storage, ownership or integrity guards differ';
    END IF;

    EXECUTE format($query$
      SELECT EXISTS (
        SELECT FROM (
          SELECT c.* FROM %1$s c WHERE NOT EXISTS (
            SELECT FROM public.native_arrival_retirement_plan p WHERE p.capture_id = c.capture_id
          )
        ) old FULL JOIN %2$s retained USING (capture_id, ordinal)
        WHERE old.content_hash IS DISTINCT FROM retained.content_hash
           OR old.header IS DISTINCT FROM retained.header OR old.compressed IS DISTINCT FROM retained.compressed
      )
    $query$, original, replacement) INTO mismatch;
    IF mismatch THEN RAISE EXCEPTION 'retained native arrivals differ from the approved complement'; END IF;
    PERFORM public.check_native_arrival_retirement(original);
  END
  $verify$;
  REVOKE ALL ON FUNCTION public.verify_native_arrival_replacement(regclass,regclass) FROM PUBLIC;
END
$prepare$;
