-- RETURNS TABLE exposes "email" as a PL/pgSQL output variable. Qualify the
-- target table column in the pending-invitation update to avoid an ambiguous
-- reference when the service-role invitation RPC is executed.
CREATE OR REPLACE FUNCTION public.create_platform_admin_invite(
  p_actor_id uuid, p_email text, p_full_name text, p_role_key text, p_reason text
)
RETURNS TABLE(invite_id uuid, email text, full_name text, role_key text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_invite private.platform_admin_invites%rowtype;
  v_email text;
begin
  v_email := lower(trim(coalesce(p_email,'')));
  if p_actor_id is null or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$'
     or length(v_email)>254 or p_full_name is null or length(trim(p_full_name)) not between 1 and 120
     or p_role_key not in ('platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')
     or p_reason is null or length(trim(p_reason)) not between 5 and 500 then
    raise exception 'Provide a valid email, name, non-super-admin role and reason';
  end if;
  if not public.has_platform_admin_permission(p_actor_id,'platform.staff.manage') then
    raise exception 'Platform staff management permission required';
  end if;
  if exists(
    select 1 from private.platform_admin_staff s
    join auth.users u on u.id=s.user_id
    where lower(u.email)=v_email and s.enabled
  ) then
    raise exception 'This email already belongs to an active platform staff member';
  end if;
  update private.platform_admin_invites i
     set revoked_at=now()
   where lower(i.email)=v_email and i.accepted_at is null and i.revoked_at is null;
  insert into private.platform_admin_invites(email,full_name,role_key,reason,invited_by)
    values(v_email,trim(p_full_name),p_role_key,trim(p_reason),p_actor_id)
    returning * into v_invite;
  perform public.record_admin_audit_event(p_actor_id,'platform.staff.invite.created',
    'platform_staff_invite',v_invite.id,trim(p_reason),null,'success',
    jsonb_build_object('email',v_email,'roleKey',p_role_key,'expiresAt',v_invite.expires_at));
  return query select v_invite.id,v_invite.email,v_invite.full_name,v_invite.role_key,v_invite.expires_at;
end;
$function$;

-- Keep the restricted execution boundary intact after replacing the function.
REVOKE ALL ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_platform_admin_invite(uuid, text, text, text, text)
  TO service_role;
