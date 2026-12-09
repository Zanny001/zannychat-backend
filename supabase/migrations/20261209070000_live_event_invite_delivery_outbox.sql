-- Durable, deduplicated push delivery for private LIVE Event invitations.
BEGIN;

CREATE TABLE IF NOT EXISTS public.live_event_invite_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.live_events(id) ON DELETE CASCADE,
  invited_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  invitation_updated_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claimed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, invited_user_id, invitation_updated_at)
);

CREATE INDEX IF NOT EXISTS live_event_invite_deliveries_due_idx
  ON public.live_event_invite_deliveries(status, next_attempt_at, claimed_at)
  WHERE status IN ('pending','failed','sending');

ALTER TABLE public.live_event_invite_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_event_invite_deliveries FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_event_invite_deliveries TO service_role;

CREATE OR REPLACE FUNCTION public.queue_live_event_invites(
  p_event_id uuid,
  p_inviter_id uuid,
  p_invitee_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_event public.live_events%ROWTYPE;
  v_invitee uuid;
  v_updated_at timestamptz;
  v_queued integer := 0;
BEGIN
  IF p_event_id IS NULL OR p_inviter_id IS NULL
    OR p_invitee_ids IS NULL OR cardinality(p_invitee_ids) < 1
    OR cardinality(p_invitee_ids) > 25 THEN
    RAISE EXCEPTION 'Choose between one and 25 invitees' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_event
  FROM public.live_events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND OR v_event.creator_id IS DISTINCT FROM p_inviter_id
    OR v_event.visibility <> 'private'
    OR v_event.status <> 'scheduled'
    OR v_event.starts_at <= now() THEN
    RAISE EXCEPTION 'Private LIVE Event is not accepting invitations' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_invitee_ids) AS invitee(user_id)
    WHERE invitee.user_id IS NULL OR invitee.user_id = p_inviter_id
  ) THEN
    RAISE EXCEPTION 'Invalid LIVE Event invitee' USING ERRCODE = '22023';
  END IF;

  FOR v_invitee IN
    SELECT DISTINCT invitee.user_id
    FROM unnest(p_invitee_ids) AS invitee(user_id)
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.blocked_users b
      WHERE (b.blocker_id = p_inviter_id AND b.blocked_id = v_invitee)
         OR (b.blocker_id = v_invitee AND b.blocked_id = p_inviter_id)
    ) THEN
      RAISE EXCEPTION 'A block relationship prevents this invitation' USING ERRCODE = '42501';
    END IF;

    v_updated_at := clock_timestamp();
    INSERT INTO public.live_event_invites (
      event_id, invited_user_id, invited_by, status, updated_at
    ) VALUES (
      p_event_id, v_invitee, p_inviter_id, 'pending', v_updated_at
    )
    ON CONFLICT (event_id, invited_user_id) DO UPDATE
      SET invited_by = EXCLUDED.invited_by,
          status = 'pending',
          updated_at = EXCLUDED.updated_at
      WHERE public.live_event_invites.status <> 'accepted'
    RETURNING updated_at INTO v_updated_at;

    IF FOUND THEN
      INSERT INTO public.live_event_invite_deliveries (
        event_id, invited_user_id, invitation_updated_at
      ) VALUES (
        p_event_id, v_invitee, v_updated_at
      )
      ON CONFLICT (event_id, invited_user_id, invitation_updated_at) DO NOTHING;
      v_queued := v_queued + 1;
    END IF;
  END LOOP;

  RETURN v_queued;
END;
$function$;

REVOKE ALL ON FUNCTION public.queue_live_event_invites(uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.queue_live_event_invites(uuid, uuid, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_live_event_invite_deliveries(p_limit integer DEFAULT 50)
RETURNS TABLE (
  delivery_id uuid,
  event_id uuid,
  user_id uuid,
  creator_id uuid,
  event_title text,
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
    FROM public.live_event_invite_deliveries d
    JOIN public.live_event_invites i
      ON i.event_id = d.event_id
     AND i.invited_user_id = d.invited_user_id
     AND i.updated_at = d.invitation_updated_at
     AND i.status = 'pending'
    JOIN public.live_events e ON e.id = d.event_id
    WHERE e.visibility = 'private'
      AND e.status = 'scheduled'
      AND e.starts_at > now()
      AND d.attempts < 5
      AND d.next_attempt_at <= now()
      AND (
        d.status IN ('pending','failed')
        OR (d.status = 'sending' AND d.claimed_at < now() - interval '10 minutes')
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_users b
        WHERE (b.blocker_id = e.creator_id AND b.blocked_id = d.invited_user_id)
           OR (b.blocker_id = d.invited_user_id AND b.blocked_id = e.creator_id)
      )
    ORDER BY d.next_attempt_at, d.created_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
    FOR UPDATE OF d SKIP LOCKED
  ), claimed AS (
    UPDATE public.live_event_invite_deliveries d
    SET status = 'sending',
        attempts = d.attempts + 1,
        claimed_at = now(),
        updated_at = now(),
        last_error = NULL
    FROM candidates c
    WHERE d.id = c.id
    RETURNING d.id, d.event_id, d.invited_user_id, d.attempts
  )
  SELECT c.id, c.event_id, c.invited_user_id, e.creator_id, e.title, c.attempts
  FROM claimed c
  JOIN public.live_events e ON e.id = c.event_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_live_event_invite_deliveries(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_live_event_invite_deliveries(integer) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
