-- Explicit owner-approved Status collaboration with scoped text-edit permission.
-- Invitations never bypass blocks or owner exclusions. Accepted collaborators gain
-- access only to the invited active Status, and only the owner controls its audience.
BEGIN;

CREATE TABLE IF NOT EXISTS private.status_collaboration_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status_id uuid NOT NULL REFERENCES public.status_updates(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  collaborator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'accepted', 'declined', 'revoked')),
  can_edit_text boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  revoked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_collaboration_invites_distinct_users
    CHECK (owner_id <> collaborator_id),
  CONSTRAINT status_collaboration_invites_status_collaborator_key
    UNIQUE (status_id, collaborator_id)
);

CREATE INDEX IF NOT EXISTS status_collaboration_invites_collaborator_state_idx
  ON private.status_collaboration_invites (collaborator_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS status_collaboration_invites_owner_status_idx
  ON private.status_collaboration_invites (owner_id, status_id, created_at DESC);

ALTER TABLE public.push_tokens
  ADD COLUMN IF NOT EXISTS status_collaboration_invites_enabled boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS private.status_collaboration_invite_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_id uuid NOT NULL REFERENCES private.status_collaboration_invites(id) ON DELETE CASCADE,
  recipient_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'expired')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_collaboration_invite_deliveries_invite_key UNIQUE (invite_id)
);

CREATE INDEX IF NOT EXISTS status_collaboration_invite_deliveries_claim_idx
  ON private.status_collaboration_invite_deliveries (status, next_attempt_at, created_at);

CREATE TABLE IF NOT EXISTS private.status_collaboration_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_id uuid,
  status_id uuid NOT NULL,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN (
    'invite_created', 'invite_accepted', 'invite_declined',
    'invite_revoked', 'text_updated'
  )),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_collaboration_audit_status_created_idx
  ON private.status_collaboration_audit (status_id, created_at DESC);

ALTER TABLE private.status_collaboration_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.status_collaboration_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.status_collaboration_invite_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.status_collaboration_invites, private.status_collaboration_audit, private.status_collaboration_invite_deliveries
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.status_collaboration_invites, private.status_collaboration_audit, private.status_collaboration_invite_deliveries
  TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE OR REPLACE FUNCTION private.prevent_status_collaboration_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  RAISE EXCEPTION 'Status collaboration audit is append-only' USING ERRCODE = '55000';
END;
$function$;

DROP TRIGGER IF EXISTS status_collaboration_audit_append_only
  ON private.status_collaboration_audit;
CREATE TRIGGER status_collaboration_audit_append_only
  BEFORE UPDATE OR DELETE ON private.status_collaboration_audit
  FOR EACH ROW EXECUTE FUNCTION private.prevent_status_collaboration_audit_mutation();

CREATE OR REPLACE FUNCTION public.create_status_collaboration_invite(
  p_owner_id uuid,
  p_status_id uuid,
  p_collaborator_id uuid,
  p_can_edit_text boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_status_owner uuid;
  v_invite private.status_collaboration_invites%ROWTYPE;
BEGIN
  IF p_owner_id IS NULL OR p_status_id IS NULL OR p_collaborator_id IS NULL
     OR p_owner_id = p_collaborator_id THEN
    RAISE EXCEPTION 'Invalid Status collaboration invitation' USING ERRCODE = '22023';
  END IF;

  SELECT s.user_id INTO v_status_owner
  FROM public.status_updates s
  WHERE s.id = p_status_id
    AND s.expires_at > pg_catalog.now()
  FOR UPDATE;

  IF NOT FOUND OR v_status_owner <> p_owner_id THEN
    RAISE EXCEPTION 'Active Status not found for this owner' USING ERRCODE = 'P0002';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_collaborator_id) THEN
    RAISE EXCEPTION 'Collaborator account not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO private.status_collaboration_invites (
    status_id, owner_id, collaborator_id, state, can_edit_text,
    created_at, responded_at, revoked_at, updated_at
  ) VALUES (
    p_status_id, p_owner_id, p_collaborator_id, 'pending',
    COALESCE(p_can_edit_text, false), pg_catalog.now(), NULL, NULL, pg_catalog.now()
  )
  ON CONFLICT (status_id, collaborator_id) DO UPDATE
    SET state = 'pending',
        can_edit_text = EXCLUDED.can_edit_text,
        created_at = pg_catalog.now(),
        responded_at = NULL,
        revoked_at = NULL,
        updated_at = pg_catalog.now()
    WHERE private.status_collaboration_invites.state IN ('declined', 'revoked')
  RETURNING * INTO v_invite;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'A pending or accepted Status collaboration invitation already exists' USING ERRCODE = '23505';
  END IF;

  INSERT INTO private.status_collaboration_audit (
    invite_id, status_id, actor_id, action, details
  ) VALUES (
    v_invite.id, p_status_id, p_owner_id, 'invite_created',
    pg_catalog.jsonb_build_object('canEditText', v_invite.can_edit_text)
  );

  INSERT INTO private.status_collaboration_invite_deliveries (invite_id, recipient_id)
  VALUES (v_invite.id, v_invite.collaborator_id)
  ON CONFLICT (invite_id) DO UPDATE
    SET status = 'pending',
        attempts = 0,
        next_attempt_at = pg_catalog.now(),
        claimed_at = NULL,
        sent_at = NULL,
        last_error = NULL,
        updated_at = pg_catalog.now();

  RETURN pg_catalog.jsonb_build_object(
    'inviteId', v_invite.id,
    'statusId', v_invite.status_id,
    'collaboratorId', v_invite.collaborator_id,
    'state', v_invite.state,
    'canEditText', v_invite.can_edit_text,
    'createdAt', v_invite.created_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.respond_status_collaboration_invite(
  p_collaborator_id uuid,
  p_invite_id uuid,
  p_accept boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_invite private.status_collaboration_invites%ROWTYPE;
  v_action text;
BEGIN
  IF p_collaborator_id IS NULL OR p_invite_id IS NULL OR p_accept IS NULL THEN
    RAISE EXCEPTION 'Invalid Status collaboration response' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM private.status_collaboration_invites i
    JOIN public.status_updates s ON s.id = i.status_id
    WHERE i.id = p_invite_id
      AND i.collaborator_id = p_collaborator_id
      AND i.state = 'pending'
      AND s.expires_at > pg_catalog.now()
  ) THEN
    RAISE EXCEPTION 'Pending active Status collaboration invitation not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE private.status_collaboration_invites i
  SET state = CASE WHEN p_accept THEN 'accepted' ELSE 'declined' END,
      responded_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  WHERE i.id = p_invite_id
    AND i.collaborator_id = p_collaborator_id
    AND i.state = 'pending'
  RETURNING * INTO v_invite;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pending Status collaboration invitation not found' USING ERRCODE = 'P0002';
  END IF;

  v_action := CASE WHEN p_accept THEN 'invite_accepted' ELSE 'invite_declined' END;
  INSERT INTO private.status_collaboration_audit (
    invite_id, status_id, actor_id, action
  ) VALUES (v_invite.id, v_invite.status_id, p_collaborator_id, v_action);

  RETURN pg_catalog.jsonb_build_object(
    'inviteId', v_invite.id,
    'statusId', v_invite.status_id,
    'state', v_invite.state,
    'canEditText', v_invite.can_edit_text,
    'respondedAt', v_invite.responded_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.revoke_status_collaboration_invite(
  p_owner_id uuid,
  p_invite_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_invite private.status_collaboration_invites%ROWTYPE;
BEGIN
  IF p_owner_id IS NULL OR p_invite_id IS NULL THEN
    RAISE EXCEPTION 'Invalid Status collaboration revocation' USING ERRCODE = '22023';
  END IF;

  UPDATE private.status_collaboration_invites i
  SET state = 'revoked',
      revoked_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  WHERE i.id = p_invite_id
    AND i.owner_id = p_owner_id
    AND i.state IN ('pending', 'accepted')
  RETURNING * INTO v_invite;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Status collaboration invitation not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO private.status_collaboration_audit (
    invite_id, status_id, actor_id, action
  ) VALUES (v_invite.id, v_invite.status_id, p_owner_id, 'invite_revoked');

  RETURN pg_catalog.jsonb_build_object(
    'inviteId', v_invite.id,
    'statusId', v_invite.status_id,
    'state', v_invite.state,
    'revokedAt', v_invite.revoked_at
  );
END;
$function$;


CREATE OR REPLACE FUNCTION public.claim_status_collaboration_invite_deliveries(
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  delivery_id uuid,
  invite_id uuid,
  status_id uuid,
  owner_id uuid,
  recipient_id uuid,
  attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE private.status_collaboration_invite_deliveries d
  SET status = 'expired',
      claimed_at = NULL,
      updated_at = pg_catalog.now(),
      last_error = 'Invitation is no longer pending or its Status has expired.'
  FROM private.status_collaboration_invites i
  LEFT JOIN public.status_updates s ON s.id = i.status_id
  WHERE d.invite_id = i.id
    AND d.status IN ('pending', 'failed')
    AND (i.state <> 'pending' OR s.id IS NULL OR s.expires_at <= pg_catalog.now());

  RETURN QUERY
  WITH candidates AS (
    SELECT d.id
    FROM private.status_collaboration_invite_deliveries d
    JOIN private.status_collaboration_invites i ON i.id = d.invite_id
    JOIN public.status_updates s ON s.id = i.status_id
    WHERE i.state = 'pending'
      AND s.expires_at > pg_catalog.now()
      AND (
        (d.status IN ('pending', 'failed') AND d.next_attempt_at <= pg_catalog.now())
        OR (d.status = 'sending' AND (d.claimed_at IS NULL OR d.claimed_at < pg_catalog.now() - interval '5 minutes'))
      )
    ORDER BY d.next_attempt_at, d.created_at
    FOR UPDATE OF d SKIP LOCKED
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 100))
  ),
  claimed AS (
    UPDATE private.status_collaboration_invite_deliveries d
    SET status = 'sending',
        attempts = d.attempts + 1,
        claimed_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    FROM candidates c
    WHERE d.id = c.id
    RETURNING d.id, d.invite_id, d.recipient_id, d.attempts
  )
  SELECT c.id, c.invite_id, i.status_id, i.owner_id, c.recipient_id, c.attempts
  FROM claimed c
  JOIN private.status_collaboration_invites i ON i.id = c.invite_id;
END;
$function$;


CREATE OR REPLACE FUNCTION public.complete_status_collaboration_invite_delivery(
  p_delivery_id uuid,
  p_status text,
  p_last_error text DEFAULT NULL,
  p_next_attempt_at timestamptz DEFAULT NULL,
  p_sent_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_delivery_id IS NULL OR p_status NOT IN ('sent', 'failed', 'expired') THEN
    RAISE EXCEPTION 'Invalid Status collaboration delivery result' USING ERRCODE = '22023';
  END IF;

  UPDATE private.status_collaboration_invite_deliveries d
  SET status = p_status,
      sent_at = CASE WHEN p_status = 'sent' THEN COALESCE(p_sent_at, pg_catalog.now()) ELSE NULL END,
      next_attempt_at = COALESCE(p_next_attempt_at, pg_catalog.now()),
      claimed_at = NULL,
      last_error = CASE
        WHEN p_status = 'sent' THEN NULL
        ELSE pg_catalog.left(COALESCE(p_last_error, 'Status collaboration push delivery failed'), 300)
      END,
      updated_at = pg_catalog.now()
  WHERE d.id = p_delivery_id
    AND d.status = 'sending';

  RETURN FOUND;
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_status_collaboration_invites(p_user_id uuid)
RETURNS TABLE (
  invite_id uuid,
  status_id uuid,
  owner_id uuid,
  collaborator_id uuid,
  state text,
  can_edit_text boolean,
  created_at timestamptz,
  responded_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT i.id, i.status_id, i.owner_id, i.collaborator_id, i.state,
         i.can_edit_text, i.created_at, i.responded_at, i.revoked_at
  FROM private.status_collaboration_invites i
  JOIN public.status_updates s ON s.id = i.status_id
  WHERE p_user_id IS NOT NULL
    AND s.expires_at > pg_catalog.now()
    AND (i.owner_id = p_user_id OR i.collaborator_id = p_user_id)
  ORDER BY i.created_at DESC
  LIMIT 200;
$function$;

CREATE OR REPLACE FUNCTION public.list_my_status_collaboration_permissions()
RETURNS TABLE (
  status_id uuid,
  owner_id uuid,
  can_edit_text boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT i.status_id, i.owner_id, i.can_edit_text
  FROM private.status_collaboration_invites i
  JOIN public.status_updates s ON s.id = i.status_id
  WHERE i.collaborator_id = (SELECT auth.uid())
    AND i.state = 'accepted'
    AND s.expires_at > pg_catalog.now()
    AND NOT EXISTS (
      SELECT 1 FROM public.blocked_users b
      WHERE (b.blocker_id = i.owner_id AND b.blocked_id = i.collaborator_id)
         OR (b.blocker_id = i.collaborator_id AND b.blocked_id = i.owner_id)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.status_excluded_users x
      WHERE x.owner_id = i.owner_id
        AND x.excluded_user_id = i.collaborator_id
    );
$function$;

CREATE OR REPLACE FUNCTION public.update_collaborative_status_text(
  p_actor_id uuid,
  p_status_id uuid,
  p_text text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_status public.status_updates%ROWTYPE;
  v_invite private.status_collaboration_invites%ROWTYPE;
  v_old_length integer;
BEGIN
  IF p_actor_id IS NULL OR p_status_id IS NULL OR p_text IS NULL
     OR pg_catalog.char_length(pg_catalog.btrim(p_text)) < 1
     OR pg_catalog.char_length(pg_catalog.btrim(p_text)) > 700 THEN
    RAISE EXCEPTION 'Status text must contain 1–700 characters' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_status
  FROM public.status_updates s
  WHERE s.id = p_status_id
    AND s.expires_at > pg_catalog.now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active Status not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_status.user_id <> p_actor_id THEN
    SELECT * INTO v_invite
    FROM private.status_collaboration_invites i
    WHERE i.status_id = p_status_id
      AND i.owner_id = v_status.user_id
      AND i.collaborator_id = p_actor_id
      AND i.state = 'accepted'
      AND i.can_edit_text = true
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Text-edit permission is required' USING ERRCODE = '42501';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.blocked_users b
      WHERE (b.blocker_id = v_status.user_id AND b.blocked_id = p_actor_id)
         OR (b.blocker_id = p_actor_id AND b.blocked_id = v_status.user_id)
    ) OR EXISTS (
      SELECT 1 FROM public.status_excluded_users x
      WHERE x.owner_id = v_status.user_id AND x.excluded_user_id = p_actor_id
    ) THEN
      RAISE EXCEPTION 'Status collaboration is no longer available' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_old_length := pg_catalog.char_length(COALESCE(v_status.text, ''));
  UPDATE public.status_updates
  SET text = pg_catalog.btrim(p_text)
  WHERE id = p_status_id;

  INSERT INTO private.status_collaboration_audit (
    invite_id, status_id, actor_id, action, details
  ) VALUES (
    CASE WHEN v_status.user_id = p_actor_id THEN NULL ELSE v_invite.id END,
    p_status_id, p_actor_id, 'text_updated',
    pg_catalog.jsonb_build_object(
      'previousLength', v_old_length,
      'newLength', pg_catalog.char_length(pg_catalog.btrim(p_text))
    )
  );

  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.can_view_status(p_status_id uuid, p_viewer_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT COALESCE(
    p_viewer_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
      FROM public.status_updates s
      WHERE s.id = p_status_id
        AND s.expires_at > pg_catalog.now()
        AND (s.scheduled_at IS NULL OR s.scheduled_at <= pg_catalog.now())
        AND (
          s.user_id = p_viewer_id
          OR (
            s.user_id <> p_viewer_id
            AND NOT EXISTS (
              SELECT 1
              FROM public.blocked_users b
              WHERE (b.blocker_id = s.user_id AND b.blocked_id = p_viewer_id)
                 OR (b.blocker_id = p_viewer_id AND b.blocked_id = s.user_id)
            )
            AND NOT EXISTS (
              SELECT 1
              FROM public.status_excluded_users x
              WHERE x.owner_id = s.user_id
                AND x.excluded_user_id = p_viewer_id
            )
            AND (
              (
                s.audience = 'contacts'
                AND EXISTS (
                  SELECT 1
                  FROM public.conversation_participants mine
                  JOIN public.conversation_participants theirs
                    ON theirs.conversation_id = mine.conversation_id
                  WHERE mine.user_id = p_viewer_id
                    AND theirs.user_id = s.user_id
                )
              )
              OR (
                s.audience = 'selected_contacts'
                AND EXISTS (
                  SELECT 1
                  FROM public.status_audience_recipients r
                  WHERE r.status_id = s.id
                    AND r.owner_id = s.user_id
                    AND r.recipient_id = p_viewer_id
                )
              )
              OR (
                s.audience = 'public'
                AND EXISTS (
                  SELECT 1
                  FROM public.status_discovery_preferences d
                  WHERE d.user_id = s.user_id
                    AND d.discoverable = true
                )
              )
              OR EXISTS (
                SELECT 1
                FROM private.status_collaboration_invites i
                WHERE i.status_id = s.id
                  AND i.owner_id = s.user_id
                  AND i.collaborator_id = p_viewer_id
                  AND i.state = 'accepted'
              )
            )
          )
        )
    ),
    false
  );
$function$;

REVOKE ALL ON FUNCTION private.prevent_status_collaboration_audit_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.create_status_collaboration_invite(uuid, uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.respond_status_collaboration_invite(uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_status_collaboration_invite(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_status_collaboration_invites(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_status_collaboration_invite_deliveries(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_status_collaboration_invite_delivery(uuid, text, text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_my_status_collaboration_permissions()
  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_collaborative_status_text(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.can_view_status(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_status_collaboration_invite(uuid, uuid, uuid, boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.respond_status_collaboration_invite(uuid, uuid, boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_status_collaboration_invite(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.list_status_collaboration_invites(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_status_collaboration_invite_deliveries(integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_status_collaboration_invite_delivery(uuid, text, text, timestamptz, timestamptz)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.list_my_status_collaboration_permissions()
  TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_collaborative_status_text(uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.can_view_status(uuid, uuid)
  TO authenticated, service_role;

COMMENT ON TABLE private.status_collaboration_invites IS
  'Owner-approved invitations to co-author one active Status, with scoped text-edit permission.';
COMMENT ON TABLE private.status_collaboration_audit IS
  'Append-only audit history for Status collaboration invitations, decisions, revocations and edits.';
COMMENT ON TABLE private.status_collaboration_invite_deliveries IS
  'Durable, retryable push-delivery outbox for Status collaboration invitations.';

COMMIT;
