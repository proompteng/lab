-- Run outside capture windows with writers fenced. Keep the original until readback and recovery checks pass.
DO $swap$
DECLARE
  original regclass := 'public.native_arrival_chunks'::regclass;
  retained regclass := 'public.native_arrival_chunks_retained'::regclass;
BEGIN
  SET LOCAL lock_timeout = '2s';
  LOCK TABLE public.native_arrival_chunks, public.native_arrival_chunks_retained IN ACCESS EXCLUSIVE MODE;
  CREATE TRIGGER native_arrival_chunks_prefix BEFORE INSERT ON public.native_arrival_chunks_retained
    FOR EACH ROW EXECUTE FUNCTION public.native_arrival_append_guard();
  PERFORM public.verify_native_arrival_replacement(original, retained);

  DROP FUNCTION public.copy_retained_native_arrivals(text,integer);
  ALTER TABLE public.native_arrival_chunks RENAME TO native_arrival_chunks_superseded;
  ALTER TABLE public.native_arrival_chunks_superseded RENAME CONSTRAINT native_arrival_chunks_pkey
    TO native_arrival_chunks_superseded_pkey;
  CREATE TRIGGER superseded_readonly BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON public.native_arrival_chunks_superseded FOR EACH STATEMENT EXECUTE FUNCTION public.reject_evidence_mutation();
  ALTER TABLE public.native_arrival_chunks_retained RENAME TO native_arrival_chunks;
  ALTER TABLE public.native_arrival_chunks RENAME CONSTRAINT native_arrival_chunks_retained_pkey
    TO native_arrival_chunks_pkey;
END
$swap$;
