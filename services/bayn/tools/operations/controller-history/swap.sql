DO $swap$
DECLARE
  history regclass := 'public.execution_controller_observations_legacy'::regclass;
  bounds text;
BEGIN
  SET LOCAL lock_timeout = '2s';
  LOCK TABLE ONLY public.execution_controller_observations IN SHARE UPDATE EXCLUSIVE MODE;
  LOCK TABLE public.execution_controller_observations_legacy,
    public.execution_controller_observations_compact IN SHARE MODE;
  SELECT pg_get_expr(relpartbound, oid) INTO STRICT bounds FROM pg_class
    WHERE oid = history AND pg_get_userbyid(relowner) = current_user
      AND pg_partition_root(oid) = 'public.execution_controller_observations'::regclass;

  IF EXISTS (
    SELECT FROM public.execution_controller_observations_legacy o
    FULL JOIN public.execution_controller_observations_compact c USING (observation_id, recorded_at)
    WHERE o.controller_key IS DISTINCT FROM c.controller_key
      OR c.orders_source_id IS NOT NULL OR c.orders_sha256 IS NOT NULL
      OR (o.orders_sha256 IS NOT NULL AND o.orders_sha256 IS DISTINCT FROM c.orders_blob_sha256)
  ) OR EXISTS (
    SELECT FROM public.execution_controller_order_sources s
    WHERE NOT EXISTS (
      SELECT FROM public.execution_controller_observations_compact c
      WHERE c.observation_id = s.observation_id AND c.controller_key = s.controller_key
        AND c.orders_blob_sha256 = s.orders_sha256
    )
  ) OR EXISTS (
    SELECT FROM public.execution_controller_observations
    WHERE tableoid <> history AND orders_source_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'controller history incomplete or unresolved order sources';
  END IF;

  DROP PROCEDURE public.compact_controller_history(timestamptz, timestamptz, integer, integer);
  DROP TRIGGER compact_pass ON public.execution_controller_observations_compact;
  DROP TRIGGER verify_pass ON public.execution_controller_observations_compact;
  DROP TRIGGER compact_immutable ON public.execution_controller_observations_compact;
  DROP FUNCTION public.verify_compact_controller_pass();

  ALTER TABLE public.execution_controller_observations
    DETACH PARTITION public.execution_controller_observations_legacy;
  ALTER TABLE public.execution_controller_observations_legacy
    RENAME TO execution_controller_observations_superseded;
  CREATE TRIGGER superseded_readonly BEFORE INSERT OR UPDATE OR DELETE
    ON public.execution_controller_observations_superseded
    FOR EACH ROW EXECUTE FUNCTION public.reject_evidence_mutation();

  ALTER TABLE public.execution_controller_observations_compact
    RENAME TO execution_controller_observations_legacy;
  EXECUTE format(
    'ALTER TABLE public.execution_controller_observations ATTACH PARTITION public.execution_controller_observations_legacy %s',
    bounds
  );
  ALTER TABLE public.execution_controller_observations_legacy DROP CONSTRAINT compact_range;
END
$swap$;
