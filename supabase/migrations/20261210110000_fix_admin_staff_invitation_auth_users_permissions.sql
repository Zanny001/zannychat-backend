-- Staff invitation routines must read auth.users to prevent duplicate active staff
-- accounts and to bind acceptance to a confirmed Supabase identity. The service-role
-- API is the only caller; SECURITY DEFINER lets these narrowly scoped routines perform
-- that lookup without granting direct access to auth.users.
--
-- Both routines already validate their inputs and enforce invitation/identity checks.
-- create_platform_admin_invite additionally requires platform.staff.manage.
ALTER FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  SECURITY DEFINER;
ALTER FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  SET search_path TO '';

ALTER FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text)
  SECURITY DEFINER;
ALTER FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text)
  SET search_path TO '';

-- Preserve the existing service-role-only execution boundary explicitly.
REVOKE ALL ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_platform_admin_invite(uuid, uuid, text, text)
  TO service_role;
