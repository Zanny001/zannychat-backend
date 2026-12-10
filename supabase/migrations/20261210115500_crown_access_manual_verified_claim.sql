-- Claim a manually delivered invitation only after the recipient signs in with
-- the exact verified email address recorded by the platform administrator.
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

  -- This is the manual-delivery handoff: a pending invitation addressed to
  -- this verified email becomes bound to this exact account, never by a
  -- caller-supplied user ID or an unverified email claim.
  UPDATE private.platform_admin_invites i
     SET recipient_user_id = p_user_id
   WHERE i.recipient_user_id IS NULL
     AND lower(i.email) = v_email
     AND i.accepted_at IS NULL
     AND i.revoked_at IS NULL
     AND i.declined_at IS NULL
     AND i.expires_at > now();

  RETURN QUERY
    SELECT i.id, i.full_name, i.email, i.role_key, i.reason,
           i.invited_by, i.created_at, i.expires_at
      FROM private.platform_admin_invites i
     WHERE i.recipient_user_id = p_user_id
       AND lower(i.email) = v_email
       AND i.accepted_at IS NULL
       AND i.revoked_at IS NULL
       AND i.declined_at IS NULL
       AND i.expires_at > now()
     ORDER BY i.created_at DESC
     LIMIT 20;
END;
$function$;
REVOKE ALL ON FUNCTION public.list_my_platform_admin_invites(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_my_platform_admin_invites(uuid) TO service_role;
