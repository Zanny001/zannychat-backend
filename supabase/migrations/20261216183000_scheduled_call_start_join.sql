BEGIN;
ALTER TABLE public.scheduled_calls
 ADD COLUMN conversation_id uuid REFERENCES public.conversations(id) ON DELETE SET NULL,
 ADD COLUMN started_at timestamptz;
CREATE UNIQUE INDEX scheduled_calls_conversation_unique_idx
 ON public.scheduled_calls(conversation_id) WHERE conversation_id IS NOT NULL;

CREATE FUNCTION public.start_scheduled_call(p_schedule_id uuid,p_actor_id uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE
 v_call public.scheduled_calls%ROWTYPE;
 v_conversation_id uuid;
 v_invitee_count integer;
BEGIN
 IF p_schedule_id IS NULL OR p_actor_id IS NULL THEN
  RAISE EXCEPTION 'invalid scheduled call actor' USING ERRCODE='22023';
 END IF;
 SELECT * INTO v_call FROM public.scheduled_calls
 WHERE id=p_schedule_id FOR UPDATE;
 IF NOT FOUND OR v_call.status<>'scheduled' THEN
  RAISE EXCEPTION 'scheduled call unavailable' USING ERRCODE='P0001';
 END IF;
 IF v_call.organizer_id<>p_actor_id AND NOT EXISTS(
  SELECT 1 FROM public.scheduled_call_invitees i
  WHERE i.schedule_id=p_schedule_id AND i.user_id=p_actor_id AND i.status='accepted'
 ) THEN
  RAISE EXCEPTION 'actor is not an accepted participant' USING ERRCODE='42501';
 END IF;
 IF pg_catalog.now()<v_call.starts_at-interval '15 minutes'
 OR pg_catalog.now()>v_call.starts_at+(v_call.duration_minutes||' minutes')::interval THEN
  RAISE EXCEPTION 'scheduled call is outside its start window' USING ERRCODE='P0001';
 END IF;
 SELECT count(*) INTO v_invitee_count FROM public.scheduled_call_invitees
 WHERE schedule_id=p_schedule_id AND status='accepted';
 IF v_invitee_count=0 THEN
  RAISE EXCEPTION 'scheduled call has no accepted invitees' USING ERRCODE='P0001';
 END IF;
 v_conversation_id:=v_call.conversation_id;
 IF v_conversation_id IS NULL THEN
  INSERT INTO public.conversations(name,is_group)
  VALUES(v_call.title,true) RETURNING id INTO v_conversation_id;
  INSERT INTO public.conversation_participants(conversation_id,user_id,is_admin)
  VALUES(v_conversation_id,v_call.organizer_id,true);
  INSERT INTO public.conversation_participants(conversation_id,user_id,is_admin)
  SELECT v_conversation_id,i.user_id,false FROM public.scheduled_call_invitees i
  WHERE i.schedule_id=p_schedule_id AND i.status='accepted';
  UPDATE public.scheduled_calls SET conversation_id=v_conversation_id,
   started_at=pg_catalog.now(),updated_at=pg_catalog.now() WHERE id=p_schedule_id;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.conversation_participants
  WHERE conversation_id=v_conversation_id AND user_id=p_actor_id) THEN
  RAISE EXCEPTION 'actor is not a call participant' USING ERRCODE='42501';
 END IF;
 RETURN v_conversation_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.start_scheduled_call(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.start_scheduled_call(uuid,uuid) TO service_role;
COMMIT;
