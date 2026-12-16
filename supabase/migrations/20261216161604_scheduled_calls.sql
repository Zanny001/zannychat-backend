BEGIN;
CREATE TABLE public.scheduled_calls (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organizer_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
 call_type text NOT NULL CHECK (call_type IN ('audio','video')),
 starts_at timestamptz NOT NULL,
 time_zone text NOT NULL CHECK (char_length(time_zone) BETWEEN 1 AND 80),
 duration_minutes smallint NOT NULL DEFAULT 60 CHECK (duration_minutes BETWEEN 5 AND 240),
 status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled','completed')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_calls_organizer_upcoming_idx ON public.scheduled_calls(organizer_id,starts_at) WHERE status='scheduled';
CREATE TABLE public.scheduled_call_invitees (
 schedule_id uuid NOT NULL REFERENCES public.scheduled_calls(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','accepted','declined','cancelled')),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(schedule_id,user_id)
);
CREATE INDEX scheduled_call_invitees_user_idx ON public.scheduled_call_invitees(user_id,status,schedule_id);
CREATE TABLE public.scheduled_call_delivery_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 schedule_id uuid NOT NULL REFERENCES public.scheduled_calls(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 notification_type text NOT NULL CHECK (notification_type IN ('invite','reminder')),
 reminder_offset_minutes smallint,
 due_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','cancelled')),
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
 claimed_at timestamptz,
 sent_at timestamptz,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((notification_type='invite' AND reminder_offset_minutes IS NULL) OR (notification_type='reminder' AND reminder_offset_minutes IN (5,15))),
 UNIQUE(schedule_id,user_id,notification_type,reminder_offset_minutes)
);
CREATE INDEX scheduled_call_delivery_due_idx ON public.scheduled_call_delivery_outbox(due_at,created_at) WHERE status IN ('pending','failed','sending');
ALTER TABLE public.scheduled_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_call_invitees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_call_delivery_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.scheduled_calls,public.scheduled_call_invitees,public.scheduled_call_delivery_outbox FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.scheduled_calls,public.scheduled_call_invitees,public.scheduled_call_delivery_outbox TO service_role;

CREATE FUNCTION public.create_scheduled_call(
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
 IF pg_catalog.cardinality(v_ids)>30
 OR pg_catalog.cardinality(v_ids)<>pg_catalog.cardinality(coalesce(p_invitee_ids,ARRAY[]::uuid[]))
 OR p_organizer_id=ANY(v_ids)
 OR EXISTS(SELECT 1 FROM pg_catalog.unnest(v_ids) i(user_id) LEFT JOIN auth.users u ON u.id=i.user_id WHERE u.id IS NULL) THEN
  RAISE EXCEPTION 'invitees must be unique existing accounts (maximum 30)' USING ERRCODE='22023';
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

CREATE FUNCTION public.claim_scheduled_call_deliveries(p_limit integer DEFAULT 50)
RETURNS TABLE(delivery_id uuid,schedule_id uuid,user_id uuid,notification_type text,reminder_offset_minutes smallint,title text,call_type text,starts_at timestamptz,time_zone text,organizer_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
BEGIN
 RETURN QUERY
 WITH candidates AS (
  SELECT d.id FROM public.scheduled_call_delivery_outbox d
  JOIN public.scheduled_calls s ON s.id=d.schedule_id
  WHERE s.status='scheduled' AND s.starts_at>pg_catalog.now() AND d.due_at<=pg_catalog.now()
  AND d.attempts<8 AND (d.status IN ('pending','failed')
   OR (d.status='sending' AND d.claimed_at<pg_catalog.now()-interval '5 minutes'))
  AND ((d.notification_type='invite' AND EXISTS(
    SELECT 1 FROM public.scheduled_call_invitees i
    WHERE i.schedule_id=d.schedule_id AND i.user_id=d.user_id AND i.status='invited'))
   OR (d.notification_type='reminder' AND (d.user_id=s.organizer_id OR EXISTS(
    SELECT 1 FROM public.scheduled_call_invitees i WHERE i.schedule_id=d.schedule_id
    AND i.user_id=d.user_id AND i.status IN ('invited','accepted')))))
  AND (d.user_id=s.organizer_id OR NOT EXISTS(
    SELECT 1 FROM public.blocked_users b WHERE (b.blocker_id=s.organizer_id AND b.blocked_id=d.user_id)
    OR (b.blocker_id=d.user_id AND b.blocked_id=s.organizer_id)))
  ORDER BY d.due_at,d.created_at LIMIT LEAST(GREATEST(coalesce(p_limit,50),1),100)
  FOR UPDATE OF d SKIP LOCKED
 ), claimed AS (
  UPDATE public.scheduled_call_delivery_outbox d SET status='sending',attempts=d.attempts+1,
   claimed_at=pg_catalog.now(),updated_at=pg_catalog.now(),last_error=NULL
  FROM candidates c WHERE d.id=c.id
  RETURNING d.id,d.schedule_id,d.user_id,d.notification_type,d.reminder_offset_minutes
 )
 SELECT c.id,c.schedule_id,c.user_id,c.notification_type,c.reminder_offset_minutes,
  s.title,s.call_type,s.starts_at,s.time_zone,s.organizer_id
 FROM claimed c JOIN public.scheduled_calls s ON s.id=c.schedule_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_scheduled_call_deliveries(integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_scheduled_call_deliveries(integer) TO service_role;

CREATE FUNCTION public.cancel_scheduled_call(p_schedule_id uuid,p_organizer_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE v_updated integer;
BEGIN
 UPDATE public.scheduled_calls SET status='cancelled',updated_at=pg_catalog.now()
 WHERE id=p_schedule_id AND organizer_id=p_organizer_id AND status='scheduled' AND starts_at>pg_catalog.now();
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
