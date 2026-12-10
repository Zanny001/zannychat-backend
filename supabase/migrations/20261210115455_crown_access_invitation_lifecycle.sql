-- Complete Crown Access invitation lifecycle visibility and identity binding.
-- The service-role API verifies the bearer session before calling these RPCs.
DROP FUNCTION IF EXISTS public.list_platform_admin_invites(uuid);
CREATE FUNCTION public.list_platform_admin_invites(p_actor_id uuid)
RETURNS TABLE(
  id uuid, email text, full_name text, role_key text, reason text,
  expires_at timestamptz, accepted_at timestamptz, revoked_at timestamptz,
  created_at timestamptz, recipient_user_id uuid, declined_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT i.id, i.email, i.full_name, i.role_key, i.reason,
         i.expires_at, i.accepted_at, i.revoked_at, i.created_at,
         i.recipient_user_id, i.declined_at
    FROM private.platform_admin_invites i
   WHERE public.has_platform_admin_permission(p_actor_id, 'platform.staff.manage')
   ORDER BY i.created_at DESC
   LIMIT 100;
$function$;
REVOKE ALL ON FUNCTION public.list_platform_admin_invites(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_platform_admin_invites(uuid) TO service_role;

-- Bind in-app acceptance to the exact verified account selected at invitation
-- creation. Email-link invitations continue to require the same verified email.
CREATE OR REPLACE FUNCTION public.accept_platform_admin_invite(
  p_invite_id uuid, p_user_id uuid, p_email text, p_password_hash text
) RETURNS TABLE(admin_id uuid, email text, role_key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_invite private.platform_admin_invites%rowtype;
  v_auth_email text;
BEGIN
  IF p_invite_id IS NULL OR p_user_id IS NULL OR p_email IS NULL
     OR p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[a-f0-9]{32,128}\$[a-f0-9]{64,128}$' THEN
    RAISE EXCEPTION 'Invalid invitation acceptance';
  END IF;
  SELECT lower(u.email) INTO v_auth_email
    FROM auth.users u
   WHERE u.id = p_user_id AND u.email_confirmed_at IS NOT NULL;
  IF v_auth_email IS NULL OR v_auth_email <> lower(trim(p_email)) THEN
    RAISE EXCEPTION 'Verified email does not match the invitation';
  END IF;
  SELECT * INTO v_invite
    FROM private.platform_admin_invites i
   WHERE i.id = p_invite_id
   FOR UPDATE;
  IF NOT FOUND OR v_invite.accepted_at IS NOT NULL
     OR v_invite.revoked_at IS NOT NULL OR v_invite.declined_at IS NOT NULL
     OR v_invite.expires_at <= now() OR v_invite.email <> v_auth_email
     OR (v_invite.recipient_user_id IS NOT NULL AND v_invite.recipient_user_id <> p_user_id) THEN
    RAISE EXCEPTION 'Invitation is invalid, expired, revoked, declined or already used';
  END IF;
  IF EXISTS (
    SELECT 1 FROM private.platform_admin_staff s
     WHERE s.user_id = p_user_id AND s.enabled
  ) THEN
    RAISE EXCEPTION 'This account already has active platform staff access';
  END IF;
  INSERT INTO private.platform_admin_staff(user_id, role_key, enabled, reason, created_by, updated_by)
  VALUES (p_user_id, v_invite.role_key, true, v_invite.reason, v_invite.invited_by, v_invite.invited_by)
  ON CONFLICT(user_id) DO UPDATE
    SET role_key = excluded.role_key, enabled = true, reason = excluded.reason,
        updated_by = excluded.updated_by, updated_at = now();
  INSERT INTO private.platform_admin_credentials(admin_id, email, password_hash, enabled)
  VALUES (p_user_id, v_auth_email, p_password_hash, true)
  ON CONFLICT(admin_id) DO UPDATE
    SET email = excluded.email, password_hash = excluded.password_hash,
        enabled = true, updated_at = now();
  UPDATE private.platform_admin_invites SET accepted_at = now() WHERE id = p_invite_id;
  PERFORM public.record_admin_audit_event(
    p_user_id, 'platform.staff.invite.accepted', 'platform_staff', p_user_id,
    v_invite.reason, null, 'success',
    jsonb_build_object('inviteId', p_invite_id, 'roleKey', v_invite.role_key)
  );
  RETURN QUERY SELECT p_user_id, v_auth_email, v_invite.role_key;
END;
$function$;
REVOKE ALL ON FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text) TO service_role;
