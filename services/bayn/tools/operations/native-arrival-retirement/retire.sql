-- Separate irreversible boundary, after replay checks and approval of the independent recovery point.
DO $retire$
DECLARE
  original regclass := 'public.native_arrival_chunks_superseded'::regclass;
  retained regclass := 'public.native_arrival_chunks'::regclass;
BEGIN
  SET LOCAL lock_timeout = '2s';
  LOCK TABLE public.native_arrival_chunks_superseded IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.native_arrival_chunks IN SHARE MODE;
  IF NOT EXISTS (
    SELECT FROM pg_trigger WHERE tgrelid = original AND tgname = 'superseded_readonly'
      AND tgenabled = 'O' AND tgfoid = 'public.reject_evidence_mutation()'::regprocedure
  ) THEN RAISE EXCEPTION 'expected read-only superseded journal'; END IF;
  PERFORM public.verify_native_arrival_replacement(original, retained);
  DROP TABLE public.native_arrival_chunks_superseded RESTRICT;
  DROP FUNCTION public.verify_native_arrival_replacement(regclass, regclass);
  DROP FUNCTION public.check_native_arrival_retirement(regclass);
  ALTER TABLE public.native_arrival_retirement_plan RENAME TO native_arrival_retirements;
END
$retire$;
