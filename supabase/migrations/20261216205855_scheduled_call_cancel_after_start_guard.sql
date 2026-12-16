BEGIN;
CREATE OR REPLACE FUNCTION public.cancel_scheduled_call(p_schedule_id uuid,p_organizer_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE v_updated integer;
BEGIN
 UPDATE public.scheduled_calls SET status='cancelled',updated_at=pg_catalog.now()
 WHERE id=p_schedule_id AND organizer_id=p_organizer_id AND status='scheduled'
  AND starts_at>pg_catalog.now() AND started_at IS NULL;
 GET DIAGNOSTICS v_updated=ROW_COUNT;
 IF v_updated=0 THEN RETURN false; END IF;
 UPDATE public.scheduled_call_invitees SET status='cancelled',updated_at=pg_catalog.now()
 WHERE schedule_id=p_schedule_id AND status IN ('invited','accepted');
 UPDATE public.scheduled_call_delivery_outbox SET status='cancelled',updated_at=pg_catalog.now()
 WHERE schedule_id=p_schedule_id AND status IN ('pending','failed','sending');
 RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.cancel_scheduled_call(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_scheduled_call(uuid,uuid) TO service_role;
COMMIT;