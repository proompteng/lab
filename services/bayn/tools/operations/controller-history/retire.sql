DO $retire$
DECLARE
  original regclass := 'public.execution_controller_observations_superseded'::regclass;
BEGIN
  SET LOCAL lock_timeout = '2s';
  LOCK TABLE ONLY public.execution_controller_observations IN SHARE UPDATE EXCLUSIVE MODE;
  IF pg_partition_root('public.execution_controller_observations_legacy'::regclass)
        IS DISTINCT FROM 'public.execution_controller_observations'::regclass
    OR NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_trigger t ON t.tgrelid = c.oid
      WHERE c.oid = original AND NOT c.relispartition AND pg_get_userbyid(c.relowner) = current_user
        AND t.tgname = 'superseded_readonly' AND t.tgenabled = 'O'
        AND t.tgfoid = 'public.reject_evidence_mutation()'::regprocedure
    )
    OR EXISTS (
      SELECT FROM public.execution_controller_observations_superseded old
      LEFT JOIN public.execution_controller_observations_legacy active USING (observation_id, recorded_at, controller_key)
      LEFT JOIN public.execution_controller_order_sources s ON s.controller_key = active.controller_key
        AND s.orders_sha256 = active.orders_blob_sha256
      WHERE active.observation_id IS NULL OR active.orders_source_id IS NOT NULL
        OR (old.orders_sha256 IS NOT NULL AND old.orders_sha256 IS DISTINCT FROM active.orders_blob_sha256)
        OR (old.orders_source_id IS NOT NULL AND s.observation_id IS DISTINCT FROM old.orders_source_id)
    ) THEN
    RAISE EXCEPTION 'detached controller history or its replacement could not be verified';
  END IF;
  DROP TABLE public.execution_controller_observations_superseded;
END
$retire$;
