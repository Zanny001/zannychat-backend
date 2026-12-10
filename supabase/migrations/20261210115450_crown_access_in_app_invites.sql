-- Crown Access: deliver staff invitations to an existing authenticated ZannyChat
-- member without relying on outbound email. The invite remains unusable until
-- the member's verified Supabase identity matches the stored recipient/email.
ALTER TABLE private.platform_admin_invites
  ADD COLUMN IF NOT EXISTS recipient_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS declined_at timestamptz,
  ADD COLUMN IF NOT EXISTS declined_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS platform_admin_invites_recipient_pending_idx
  ON private.platform_admin_invites(recipient_user_id, created_at DESC)
  WHERE recipient_user_id IS NOT NULL AND accepted_at IS NULL AND revoked_at IS NULL AND declined_at IS NULL;

-- Backfill only unambiguous existing accounts whose verified email exactly
-- matches the invitation address. Unregistered invitees remain email-link only.
UPDATE private.platform_admin_invites i
   SET recipient_user_id = u.id
  FROM auth.users u
 WHERE i.recipient_user_id IS NULL
   AND lower(u.email) = lower(i.email)
   AND u.email_confirmed_at IS NOT NULL
   AND i.accepted_at IS NULL
   AND i.revoked_at IS NULL
   AND i.declined_at IS NULL;

CREATE OR REPLACE FUNCTION public.list_my_platform_admin_invites(p_user_id uuid)
RETURNS TABLE(
  id uuid, full_name text, email text, role_key text, reason text,
  invited_by uuid, created_at timestamptz, expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_email text;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated member required';
  END IF;
  SELECT lower(u.email) INTO v_email
    FROM auth.users u
   WHERE u.id = p_user_id AND u.email_confirmed_at IS NOT NULL;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Verified account required';
  END IF;
  RETURN QUERY
    SELECT i.id, i.full_name, i.email, i.role_key, i.reason,
           i.invited_by, i.created_at, i.expires_at
      FROM private.platform_admin_invites i
     WHERE i.recipient_user_id = p_user_id
       AND i.email = v_email
       AND i.accepted_at IS NULL
       AND i.revoked_at IS NULL
       AND i.declined_at IS NULL
       AND i.expires_at > now()
     ORDER BY i.created_at DESC
     LIMIT 20;
END;
$function$;

CREATE OR REPLACE FUNCTION public.decline_platform_admin_invite(
  p_invite_id uuid, p_user_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_invite private.platform_admin_invites%rowtype;
  v_email text;
BEGIN
  IF p_invite_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'Invitation and authenticated member are required';
  END IF;
  SELECT lower(u.email) INTO v_email
    FROM auth.users u
   WHERE u.id = p_user_id AND u.email_confirmed_at IS NOT NULL;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'Verified account required';
  END IF;
  SELECT * INTO v_invite
    FROM private.platform_admin_invites i
   WHERE i.id = p_invite_id
     AND i.recipient_user_id = p_user_id
     AND i.email = v_email
   FOR UPDATE;
  IF NOT FOUND OR v_invite.accepted_at IS NOT NULL
     OR v_invite.revoked_at IS NOT NULL OR v_invite.declined_at IS NOT NULL
     OR v_invite.expires_at <= now() THEN
    RETURN false;
  END IF;
  UPDATE private.platform_admin_invites
     SET declined_at = now(), declined_by = p_user_id
   WHERE id = p_invite_id;
  PERFORM public.record_admin_audit_event(
    p_user_id, 'platform.staff.invite.declined', 'platform_staff_invite',
    p_invite_id, 'Invitee declined staff invitation', null, 'success',
    jsonb_build_object('roleKey', v_invite.role_key)
  );
  RETURN true;
END;
$function$;

-- Include the recipient binding when a new invitation is created. A matching
-- verified existing account receives the in-app invitation; unknown or
-- unverified addresses remain eligible for the separately configured email flow.
CREATE OR REPLACE FUNCTION public.create_platform_admin_invite(
  p_actor_id uuid, p_email text, p_full_name text, p_role_key text, p_reason text
)
RETURNS TABLE(invite_id uuid, email text, full_name text, role_key text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_invite private.platform_admin_invites%rowtype;
  v_email text;
  v_recipient uuid;
BEGIN
  v_email := lower(trim(coalesce(p_email,'')));
  IF p_actor_id IS NULL OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     OR length(v_email)>254 OR p_full_name IS NULL OR length(trim(p_full_name)) NOT BETWEEN 1 AND 120
     OR p_role_key NOT IN ('platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')
     OR p_reason IS NULL OR length(trim(p_reason)) NOT BETWEEN 5 AND 500 THEN
    RAISE EXCEPTION 'Provide a valid email, name, non-super-admin role and reason';
  END IF;
  IF NOT public.has_platform_admin_permission(p_actor_id,'platform.staff.manage') THEN
    RAISE EXCEPTION 'Platform staff management permission required';
  END IF;
  IF EXISTS (
    SELECT 1 FROM private.platform_admin_staff s
    JOIN auth.users u ON u.id=s.user_id
    WHERE lower(u.email)=v_email AND s.enabled
  ) THEN
    RAISE EXCEPTION 'This email already belongs to an active platform staff member';
  END IF;
  SELECT u.id INTO v_recipient FROM auth.users u
   WHERE lower(u.email)=v_email AND u.email_confirmed_at IS NOT NULL
   LIMIT 1;
  UPDATE private.platform_admin_invites i
     SET revoked_at=now()
   WHERE lower(i.email)=v_email AND i.accepted_at IS NULL
     AND i.revoked_at IS NULL AND i.declined_at IS NULL;
  INSERT INTO private.platform_admin_invites(
    email, full_name, role_key, reason, invited_by, recipient_user_id
  ) VALUES (v_email,trim(p_full_name),p_role_key,trim(p_reason),p_actor_id,v_recipient)
  RETURNING * INTO v_invite;
  PERFORM public.record_admin_audit_event(
    p_actor_id,'platform.staff.invite.created','platform_staff_invite',
    v_invite.id,trim(p_reason),null,'success',
    jsonb_build_object('email',v_email,'roleKey',p_role_key,
      'recipientUserId',v_recipient,'expiresAt',v_invite.expires_at,
      'deliveryMode',CASE WHEN v_recipient IS NULL THEN 'email_link' ELSE 'in_app' END)
  );
  RETURN QUERY SELECT v_invite.id,v_invite.email,v_invite.full_name,
    v_invite.role_key,v_invite.expires_at;
END;
$function$;

REVOKE ALL ON FUNCTION public.list_my_platform_admin_invites(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.decline_platform_admin_invite(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_my_platform_admin_invites(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.decline_platform_admin_invite(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_verified_platform_member_id(p_email text)
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT u.id
    FROM auth.users u
   WHERE lower(u.email) = lower(trim(p_email))
     AND u.email_confirmed_at IS NOT NULL
   LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.get_verified_platform_member_id(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_verified_platform_member_id(text) TO service_role;
