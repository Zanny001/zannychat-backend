-- Screen 03: durable group-audio roles, hand state, and host handoff.
-- All mutations remain server-mediated through service_role RPCs.
BEGIN;

ALTER TABLE public.group_call_participants
  DROP CONSTRAINT IF EXISTS group_call_participants_role_check;
ALTER TABLE public.group_call_participants
  ADD CONSTRAINT group_call_participants_role_check
  CHECK (role IN ('host','moderator','member'));

ALTER TABLE public.group_call_participants
  DROP CONSTRAINT IF EXISTS group_call_participants_status_check;
ALTER TABLE public.group_call_participants
  ADD CONSTRAINT group_call_participants_status_check
  CHECK (status IN ('invited','joined','left','declined','removed'));

ALTER TABLE public.group_call_participants
  ADD COLUMN IF NOT EXISTS hand_raised_at timestamptz,
  ADD COLUMN IF NOT EXISTS removed_at timestamptz,
  ADD COLUMN IF NOT EXISTS removed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS removal_reason text,
  ADD COLUMN IF NOT EXISTS can_speak boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS media_removal_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS media_removal_claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS speaking_permission_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS speaking_permission_claimed_at timestamptz;

CREATE INDEX IF NOT EXISTS group_call_participants_hand_queue_idx
  ON public.group_call_participants(room_id, hand_raised_at)
  WHERE status = 'joined' AND hand_raised_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS group_call_one_joined_host_per_room_idx
  ON public.group_call_participants(room_id)
  WHERE role = 'host' AND status = 'joined';

CREATE OR REPLACE FUNCTION public.guard_group_call_participant_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.removed_at IS NOT NULL AND NEW.status <> 'removed' THEN
    RAISE EXCEPTION 'removed participants cannot rejoin this call' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'joined' AND NEW.status = 'left' AND OLD.role = 'host'
     AND EXISTS (
       SELECT 1
         FROM public.group_call_rooms r
         JOIN public.group_call_participants p ON p.room_id = r.id
        WHERE r.id = OLD.room_id
          AND r.source_call_id IS NULL
          AND r.status IN ('ringing','active')
          AND p.user_id <> OLD.user_id
          AND p.status = 'joined'
     ) THEN
    RAISE EXCEPTION 'host must transfer ownership or end the call before leaving'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.status <> 'joined' THEN
    NEW.hand_raised_at := NULL;
    NEW.speaking_permission_pending := false;
    NEW.speaking_permission_claimed_at := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS group_call_participant_lifecycle_guard
  ON public.group_call_participants;
CREATE TRIGGER group_call_participant_lifecycle_guard
BEFORE UPDATE OF status ON public.group_call_participants
FOR EACH ROW EXECUTE FUNCTION public.guard_group_call_participant_lifecycle();

CREATE OR REPLACE FUNCTION public.set_group_call_hand_raised(
  p_room_id uuid, p_user_id uuid, p_raised boolean
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_hand_raised_at timestamptz;
BEGIN
  IF p_room_id IS NULL OR p_user_id IS NULL OR p_raised IS NULL THEN
    RAISE EXCEPTION 'room, user, and hand state are required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active')
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.group_call_participants
     SET hand_raised_at = CASE WHEN p_raised THEN COALESCE(hand_raised_at, now()) ELSE NULL END
   WHERE room_id = p_room_id AND user_id = p_user_id AND status = 'joined'
   RETURNING hand_raised_at INTO v_hand_raised_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'only a connected participant can change their hand state' USING ERRCODE = '42501';
  END IF;
  RETURN v_hand_raised_at;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_group_call_moderator(
  p_room_id uuid, p_actor_user_id uuid, p_target_user_id uuid, p_enabled boolean
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_room public.group_call_rooms%rowtype;
  v_actor_role text;
  v_target_role text;
BEGIN
  IF p_room_id IS NULL OR p_actor_user_id IS NULL OR p_target_user_id IS NULL
     OR p_actor_user_id = p_target_user_id OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'valid room, actor, target, and moderator state are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_room FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active') FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;

  SELECT role INTO v_actor_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_actor_user_id AND status = 'joined';
  IF v_actor_role IS DISTINCT FROM 'host' OR v_room.host_user_id <> p_actor_user_id THEN
    RAISE EXCEPTION 'only the current host can appoint or remove moderators' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_target_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_target_user_id AND status = 'joined'
   FOR UPDATE;
  IF NOT FOUND OR v_target_role = 'host' THEN
    RAISE EXCEPTION 'choose a connected non-host participant' USING ERRCODE = '42501';
  END IF;

  UPDATE public.group_call_participants
     SET role = CASE WHEN p_enabled THEN 'moderator' ELSE 'member' END
   WHERE room_id = p_room_id AND user_id = p_target_user_id;
  RETURN CASE WHEN p_enabled THEN 'moderator' ELSE 'member' END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.transfer_group_call_host(
  p_room_id uuid, p_actor_user_id uuid, p_target_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_room public.group_call_rooms%rowtype;
  v_target_role text;
BEGIN
  IF p_room_id IS NULL OR p_actor_user_id IS NULL OR p_target_user_id IS NULL
     OR p_actor_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'a different connected host recipient is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_room FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active') FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;
  IF v_room.host_user_id <> p_actor_user_id OR NOT EXISTS (
    SELECT 1 FROM public.group_call_participants
     WHERE room_id = p_room_id AND user_id = p_actor_user_id
       AND role = 'host' AND status = 'joined'
  ) THEN
    RAISE EXCEPTION 'only the connected host can transfer ownership' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_target_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_target_user_id AND status = 'joined'
   FOR UPDATE;
  IF NOT FOUND OR v_target_role = 'host' THEN
    RAISE EXCEPTION 'choose another connected participant' USING ERRCODE = '42501';
  END IF;

  -- Release the unique joined-host slot before assigning it to the recipient.
  UPDATE public.group_call_participants
     SET role = 'moderator'
   WHERE room_id = p_room_id AND user_id = p_actor_user_id;
  UPDATE public.group_call_participants
     SET role = 'host'
   WHERE room_id = p_room_id AND user_id = p_target_user_id;
  UPDATE public.group_call_rooms SET host_user_id = p_target_user_id
   WHERE id = p_room_id;
  RETURN p_target_user_id;
END;
$function$;

-- Rebuild the latest hardened admission RPC: preserve moderator assignments
-- through stale-disconnect recovery, and permanently reject removed users.
CREATE OR REPLACE FUNCTION public.join_group_call_room(p_room_id uuid, p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_room public.group_call_rooms%rowtype;
  v_joined integer;
  v_role text;
  v_existing_status text;
  v_existing_role text;
  v_invited_at timestamptz;
  v_left_at timestamptz;
  v_last_seen_at timestamptz;
  v_removed_at timestamptz;
BEGIN
  IF p_room_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'group call room and user are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_room FROM public.group_call_rooms
   WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.status NOT IN ('ringing','active') THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.conversations c
    JOIN public.conversation_participants cp ON cp.conversation_id = c.id
    WHERE c.id = v_room.conversation_id AND c.is_group = true AND cp.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'user is not a member of this group' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.group_call_participants current_participant
    JOIN public.blocked_users b
      ON (b.blocker_id = p_user_id AND b.blocked_id = current_participant.user_id)
      OR (b.blocker_id = current_participant.user_id AND b.blocked_id = p_user_id)
    WHERE current_participant.room_id = p_room_id
      AND current_participant.user_id <> p_user_id
      AND current_participant.status = 'joined'
  ) THEN
    RAISE EXCEPTION 'blocked users cannot share a group call' USING ERRCODE = '42501';
  END IF;

  SELECT status, role, invited_at, left_at, last_seen_at, removed_at
    INTO v_existing_status, v_existing_role, v_invited_at, v_left_at, v_last_seen_at, v_removed_at
    FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_user_id;
  IF NOT FOUND OR v_existing_status = 'declined' OR v_existing_status = 'removed'
     OR v_removed_at IS NOT NULL
     OR (v_existing_status = 'left' AND (
       v_left_at IS NULL OR v_last_seen_at IS NULL
       OR v_last_seen_at >= v_left_at - interval '30 seconds'
     )) THEN
    RAISE EXCEPTION 'user was not invited to this group call' USING ERRCODE = '42501';
  END IF;

  IF v_existing_status = 'invited' AND v_invited_at IS NOT NULL
     AND v_invited_at <= now() - interval '2 minutes' THEN
    RAISE EXCEPTION 'group call invitation has expired' USING ERRCODE = 'P0001';
  END IF;

  IF v_existing_status <> 'joined' THEN
    SELECT count(*) INTO v_joined FROM public.group_call_participants
     WHERE room_id = p_room_id AND status = 'joined';
    IF v_joined >= v_room.max_participants THEN
      RAISE EXCEPTION 'group call is full' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_role := CASE
    WHEN p_user_id = v_room.host_user_id THEN 'host'
    WHEN v_existing_role = 'moderator' THEN 'moderator'
    ELSE 'member'
  END;

  INSERT INTO public.group_call_participants(
    room_id, user_id, role, status, joined_at, left_at, last_seen_at
  ) VALUES (p_room_id, p_user_id, v_role, 'joined', now(), NULL, now())
  ON CONFLICT (room_id, user_id) DO UPDATE
    SET role = EXCLUDED.role, status = 'joined', joined_at = now(),
        left_at = NULL, last_seen_at = now(), hand_raised_at = NULL;

  UPDATE public.group_call_rooms SET status = 'active',
    started_at = COALESCE(started_at, now())
   WHERE id = p_room_id AND status = 'ringing';
  RETURN v_role;
END;
$function$;

CREATE OR REPLACE FUNCTION public.dismiss_group_call_hand(
  p_room_id uuid, p_actor_user_id uuid, p_target_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_role text;
  v_target_role text;
BEGIN
  IF p_room_id IS NULL OR p_actor_user_id IS NULL OR p_target_user_id IS NULL
     OR p_actor_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'a different participant with a raised hand is required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active')
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;

  SELECT role INTO v_actor_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_actor_user_id AND status = 'joined';
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('host','moderator') THEN
    RAISE EXCEPTION 'only the host or a moderator can manage the hand queue' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_target_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_target_user_id
     AND status = 'joined' AND hand_raised_at IS NOT NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'this participant has no raised hand' USING ERRCODE = 'P0001';
  END IF;

  IF v_actor_role = 'moderator' AND v_target_role <> 'member' THEN
    RAISE EXCEPTION 'moderators can manage member hand requests only' USING ERRCODE = '42501';
  END IF;

  UPDATE public.group_call_participants
     SET hand_raised_at = NULL
   WHERE room_id = p_room_id AND user_id = p_target_user_id;
  RETURN true;
END;
$function$;



CREATE OR REPLACE FUNCTION public.set_group_call_speaking_permission(
  p_room_id uuid, p_actor_user_id uuid, p_target_user_id uuid, p_enabled boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_role text;
  v_target_role text;
BEGIN
  IF p_room_id IS NULL OR p_actor_user_id IS NULL OR p_target_user_id IS NULL
     OR p_actor_user_id = p_target_user_id OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'a different participant and speaking permission are required' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active') FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;
  SELECT role INTO v_actor_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_actor_user_id AND status = 'joined';
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('host','moderator') THEN
    RAISE EXCEPTION 'only a connected host or moderator can change speaking permission' USING ERRCODE = '42501';
  END IF;
  SELECT role INTO v_target_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_target_user_id AND status = 'joined'
   FOR UPDATE;
  IF v_target_role IS NULL OR v_target_role = 'host'
     OR (v_actor_role = 'moderator' AND v_target_role <> 'member') THEN
    RAISE EXCEPTION 'the selected participant cannot have speaking permission changed' USING ERRCODE = '42501';
  END IF;
  UPDATE public.group_call_participants
     SET can_speak = p_enabled, speaking_permission_pending = true,
         speaking_permission_claimed_at = NULL
   WHERE room_id = p_room_id AND user_id = p_target_user_id;
  RETURN p_enabled;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_group_call_speaking_permission(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_group_call_speaking_permission(uuid, uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.remove_group_call_participant(
  p_room_id uuid, p_actor_user_id uuid, p_target_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_room public.group_call_rooms%rowtype;
  v_actor_role text;
  v_target_role text;
BEGIN
  IF p_room_id IS NULL OR p_actor_user_id IS NULL OR p_target_user_id IS NULL
     OR p_actor_user_id = p_target_user_id THEN
    RAISE EXCEPTION 'a different room participant is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_room FROM public.group_call_rooms
   WHERE id = p_room_id AND status IN ('ringing','active') FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'group call is no longer active' USING ERRCODE = 'P0001';
  END IF;

  SELECT role INTO v_actor_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_actor_user_id AND status = 'joined';
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('host','moderator') THEN
    RAISE EXCEPTION 'only a connected host or moderator can remove participants' USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_target_role FROM public.group_call_participants
   WHERE room_id = p_room_id AND user_id = p_target_user_id
     AND status IN ('joined','removed')
   FOR UPDATE;
  IF NOT FOUND OR v_target_role = 'host' THEN
    RAISE EXCEPTION 'the selected participant cannot be removed' USING ERRCODE = '42501';
  END IF;
  IF v_actor_role = 'moderator' AND v_target_role <> 'member' THEN
    RAISE EXCEPTION 'moderators can remove members only' USING ERRCODE = '42501';
  END IF;

  UPDATE public.group_call_participants
     SET status = 'removed', removed_at = COALESCE(removed_at, now()),
         removed_by = p_actor_user_id, removal_reason = 'moderation',
         left_at = COALESCE(left_at, now()), hand_raised_at = NULL,
         media_removal_pending = true, media_removal_claimed_at = NULL
   WHERE room_id = p_room_id AND user_id = p_target_user_id;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.remove_group_call_participant(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_group_call_participant(uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.set_group_call_hand_raised(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_group_call_hand_raised(uuid, uuid, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.dismiss_group_call_hand(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dismiss_group_call_hand(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.set_group_call_moderator(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_group_call_moderator(uuid, uuid, uuid, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.transfer_group_call_host(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.transfer_group_call_host(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.join_group_call_room(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_group_call_room(uuid, uuid) TO service_role;

COMMIT;
