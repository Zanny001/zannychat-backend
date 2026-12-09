-- Retryable push fallback for failed LIVE stream invitations and guest decisions.
BEGIN;

CREATE TABLE IF NOT EXISTS public.live_stream_invite_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id uuid NOT NULL REFERENCES public.live_streams(id) ON DELETE CASCADE,
  invited_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  recipient_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  notification_type text NOT NULL
    CHECK (notification_type IN ('viewer_invitation','guest_invitation','guest_request','guest_decision')),
  invitation_updated_at timestamptz NOT NULL,
  notification_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claimed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stream_id, invited_user_id, notification_type, invitation_updated_at)
);

CREATE INDEX IF NOT EXISTS live_stream_invite_deliveries_due_idx
  ON public.live_stream_invite_deliveries(status, next_attempt_at, claimed_at)
  WHERE status IN ('pending','failed','sending');

ALTER TABLE public.live_stream_invite_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_stream_invite_deliveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_stream_invite_deliveries TO service_role;

CREATE OR REPLACE FUNCTION public.queue_live_stream_invite_delivery(
  p_stream_id uuid,
  p_invited_user_id uuid,
  p_notification_type text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_stream public.live_streams%ROWTYPE;
  v_invite public.live_stream_invites%ROWTYPE;
  v_recipient_id uuid;
  v_data jsonb;
  v_inserted integer := 0;
BEGIN
  IF p_stream_id IS NULL OR p_invited_user_id IS NULL
    OR p_notification_type IS NULL
    OR p_notification_type NOT IN ('viewer_invitation','guest_invitation','guest_request','guest_decision') THEN
    RAISE EXCEPTION 'Invalid LIVE invitation delivery request' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_stream
  FROM public.live_streams
  WHERE id = p_stream_id
  FOR SHARE;
  IF NOT FOUND OR v_stream.status <> 'live' THEN
    RAISE EXCEPTION 'LIVE stream is no longer active' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_invite
  FROM public.live_stream_invites
  WHERE stream_id = p_stream_id AND user_id = p_invited_user_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LIVE invitation no longer exists' USING ERRCODE = 'P0001';
  END IF;

  IF v_invite.invited_by IS DISTINCT FROM v_stream.creator_id THEN
    RAISE EXCEPTION 'LIVE invitation creator does not match the stream' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.blocked_users b
    WHERE (b.blocker_id = v_stream.creator_id AND b.blocked_id = p_invited_user_id)
       OR (b.blocker_id = p_invited_user_id AND b.blocked_id = v_stream.creator_id)
  ) THEN
    RAISE EXCEPTION 'A block relationship prevents this LIVE notification' USING ERRCODE = '42501';
  END IF;

  IF p_notification_type = 'viewer_invitation' THEN
    IF v_stream.visibility <> 'private' OR v_invite.invitation_type <> 'viewer' OR v_invite.status <> 'pending' THEN
      RAISE EXCEPTION 'Viewer invitation is no longer pending' USING ERRCODE = 'P0001';
    END IF;
    v_recipient_id := v_invite.user_id;
    v_data := jsonb_build_object('type','live_invitation','streamId',p_stream_id,'creatorId',v_stream.creator_id);
  ELSIF p_notification_type = 'guest_invitation' THEN
    IF v_invite.invitation_type <> 'guest' OR v_invite.status <> 'accepted' OR v_invite.requested_by IS NOT NULL OR NOT v_stream.allow_guests THEN
      RAISE EXCEPTION 'Guest invitation is no longer active' USING ERRCODE = 'P0001';
    END IF;
    v_recipient_id := v_invite.user_id;
    v_data := jsonb_build_object('type','live_guest_invitation','streamId',p_stream_id,'creatorId',v_stream.creator_id);
  ELSIF p_notification_type = 'guest_request' THEN
    IF v_invite.invitation_type <> 'guest' OR v_invite.status <> 'requested'
      OR v_invite.requested_by IS DISTINCT FROM v_invite.user_id OR NOT v_stream.allow_guests THEN
      RAISE EXCEPTION 'Guest request is no longer pending' USING ERRCODE = 'P0001';
    END IF;
    v_recipient_id := v_stream.creator_id;
    v_data := jsonb_build_object('type','live_guest_request','streamId',p_stream_id,'requesterId',v_invite.user_id);
  ELSE
    IF v_invite.invitation_type <> 'guest' OR v_invite.status NOT IN ('accepted','declined')
      OR v_invite.requested_by IS DISTINCT FROM v_invite.user_id THEN
      RAISE EXCEPTION 'Guest decision is no longer current' USING ERRCODE = 'P0001';
    END IF;
    v_recipient_id := v_invite.user_id;
    v_data := jsonb_build_object('type','live_guest_decision','streamId',p_stream_id,'creatorId',v_stream.creator_id,'status',v_invite.status);
  END IF;

  INSERT INTO public.live_stream_invite_deliveries(
    stream_id, invited_user_id, recipient_id, notification_type,
    invitation_updated_at, notification_data
  ) VALUES (
    p_stream_id, p_invited_user_id, v_recipient_id, p_notification_type,
    v_invite.updated_at, v_data
  )
  ON CONFLICT (stream_id, invited_user_id, notification_type, invitation_updated_at) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted;
END;
$function$;

REVOKE ALL ON FUNCTION public.queue_live_stream_invite_delivery(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.queue_live_stream_invite_delivery(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_live_stream_invite_deliveries(p_limit integer DEFAULT 50)
RETURNS TABLE (
  delivery_id uuid,
  recipient_id uuid,
  notification_type text,
  notification_data jsonb,
  attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT d.id
    FROM public.live_stream_invite_deliveries d
    JOIN public.live_stream_invites i
      ON i.stream_id = d.stream_id
     AND i.user_id = d.invited_user_id
     AND i.updated_at = d.invitation_updated_at
     AND i.invited_by = (SELECT creator_id FROM public.live_streams WHERE id = d.stream_id)
    JOIN public.live_streams s ON s.id = d.stream_id
    WHERE s.status = 'live'
      AND d.attempts < 5
      AND d.next_attempt_at <= now()
      AND (
        (d.notification_type = 'viewer_invitation' AND i.invitation_type = 'viewer' AND i.status = 'pending')
        OR (d.notification_type = 'guest_invitation' AND s.allow_guests AND i.invitation_type = 'guest' AND i.status = 'accepted' AND i.requested_by IS NULL)
        OR (d.notification_type = 'guest_request' AND s.allow_guests AND i.invitation_type = 'guest' AND i.status = 'requested' AND i.requested_by = i.user_id)
        OR (d.notification_type = 'guest_decision' AND i.invitation_type = 'guest' AND i.status IN ('accepted','declined') AND i.requested_by = i.user_id)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_users b
        WHERE (b.blocker_id = s.creator_id AND b.blocked_id = d.invited_user_id)
           OR (b.blocker_id = d.invited_user_id AND b.blocked_id = s.creator_id)
      )
      AND NOT (
        d.notification_type IN ('guest_invitation','guest_decision')
        AND d.notification_data->>'status' IS DISTINCT FROM 'declined'
        AND EXISTS (
          SELECT 1 FROM public.live_stream_participants p
          WHERE p.stream_id = d.stream_id AND p.user_id = d.invited_user_id
            AND p.role = 'guest' AND p.status = 'joined'
        )
      )
      AND (
        d.status IN ('pending','failed')
        OR (d.status = 'sending' AND d.claimed_at < now() - interval '10 minutes')
      )
    ORDER BY d.next_attempt_at, d.created_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
    FOR UPDATE OF d SKIP LOCKED
  ), claimed AS (
    UPDATE public.live_stream_invite_deliveries d
    SET status = 'sending',
        attempts = d.attempts + 1,
        claimed_at = now(),
        updated_at = now(),
        last_error = NULL
    FROM candidates c
    WHERE d.id = c.id
    RETURNING d.id, d.recipient_id, d.notification_type, d.notification_data, d.attempts
  )
  SELECT c.id, c.recipient_id, c.notification_type, c.notification_data, c.attempts
  FROM claimed c;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_live_stream_invite_deliveries(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_live_stream_invite_deliveries(integer) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
