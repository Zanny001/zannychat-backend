BEGIN;
CREATE OR REPLACE FUNCTION public.create_scheduled_call(
 p_organizer_id uuid,p_title text,p_call_type text,p_starts_at timestamptz,
 p_time_zone text,p_duration_minutes integer,p_invitee_ids uuid[]
) RETURNS public.scheduled_calls
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE v_call public.scheduled_calls%ROWTYPE; v_ids uuid[]; v_count integer;
BEGIN
 IF p_organizer_id IS NULL OR p_starts_at IS NULL OR p_call_type NOT IN ('audio','video')
 OR p_duration_minutes NOT BETWEEN 5 AND 240 OR p_time_zone IS NULL
 OR char_length(p_time_zone) NOT BETWEEN 1 AND 80
 OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name=p_time_zone)
 OR p_starts_at<pg_catalog.now()+interval '5 minutes'
 OR p_starts_at>pg_catalog.now()+interval '90 days' THEN
  RAISE EXCEPTION 'invalid scheduled call details' USING ERRCODE='22023';
 END IF;
 IF p_title IS NULL OR char_length(pg_catalog.btrim(p_title)) NOT BETWEEN 1 AND 80 THEN
  RAISE EXCEPTION 'invalid scheduled call title' USING ERRCODE='22023';
 END IF;
 SELECT coalesce(pg_catalog.array_agg(x.user_id ORDER BY x.user_id),ARRAY[]::uuid[]) INTO v_ids
 FROM (SELECT DISTINCT u.user_id FROM pg_catalog.unnest(coalesce(p_invitee_ids,ARRAY[]::uuid[])) u(user_id)) x;
 IF pg_catalog.cardinality(v_ids)>15
 OR pg_catalog.cardinality(v_ids)<>pg_catalog.cardinality(coalesce(p_invitee_ids,ARRAY[]::uuid[]))
 OR p_organizer_id=ANY(v_ids)
 OR EXISTS(SELECT 1 FROM pg_catalog.unnest(v_ids) i(user_id) LEFT JOIN auth.users u ON u.id=i.user_id WHERE u.id IS NULL) THEN
  RAISE EXCEPTION 'invitees must be unique existing accounts (maximum 15 for a 16-person group call)' USING ERRCODE='22023';
 END IF;
 PERFORM 1 FROM auth.users WHERE id=p_organizer_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'organizer account not found' USING ERRCODE='P0002'; END IF;
 IF EXISTS(SELECT 1 FROM public.blocked_users b JOIN pg_catalog.unnest(v_ids) i(user_id)
 ON (b.blocker_id=p_organizer_id AND b.blocked_id=i.user_id)
 OR (b.blocker_id=i.user_id AND b.blocked_id=p_organizer_id)) THEN
  RAISE EXCEPTION 'a scheduled call invitee is unavailable' USING ERRCODE='42501';
 END IF;
 SELECT count(*) INTO v_count FROM public.scheduled_calls
 WHERE organizer_id=p_organizer_id AND status='scheduled' AND starts_at>pg_catalog.now();
 IF v_count>=20 THEN RAISE EXCEPTION 'up to 20 upcoming scheduled calls are allowed' USING ERRCODE='54000'; END IF;
 INSERT INTO public.scheduled_calls(organizer_id,title,call_type,starts_at,time_zone,duration_minutes)
 VALUES(p_organizer_id,pg_catalog.btrim(p_title),p_call_type,p_starts_at,p_time_zone,p_duration_minutes)
 RETURNING * INTO v_call;
 INSERT INTO public.scheduled_call_invitees(schedule_id,user_id)
 SELECT v_call.id,i.user_id FROM pg_catalog.unnest(v_ids) i(user_id);
 INSERT INTO public.scheduled_call_delivery_outbox(schedule_id,user_id,notification_type,due_at)
 SELECT v_call.id,i.user_id,'invite',pg_catalog.now() FROM pg_catalog.unnest(v_ids) i(user_id);
 INSERT INTO public.scheduled_call_delivery_outbox(schedule_id,user_id,notification_type,reminder_offset_minutes,due_at)
 SELECT v_call.id,r.user_id,'reminder',o.minutes,v_call.starts_at-o.minutes*interval '1 minute'
 FROM (SELECT p_organizer_id user_id UNION SELECT i.user_id FROM pg_catalog.unnest(v_ids) i(user_id)) r
 CROSS JOIN (VALUES(15::smallint),(5::smallint)) o(minutes)
 WHERE v_call.starts_at-o.minutes*interval '1 minute'>=pg_catalog.now();
 RETURN v_call;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_scheduled_call(uuid,text,text,timestamptz,text,integer,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_scheduled_call(uuid,text,text,timestamptz,text,integer,uuid[]) TO service_role;
COMMIT;