-- Record recent successful administrator session use without writing on every request.
create or replace function public.is_platform_admin_session_active(
  p_admin_id uuid,
  p_session_id uuid,
  p_session_hash text
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_active boolean := false;
begin
  update private.platform_admin_sessions s
  set last_seen_at = now()
  where s.id = p_session_id
    and s.admin_id = p_admin_id
    and s.session_hash = p_session_hash
    and s.revoked_at is null
    and s.expires_at > now()
    and (s.last_seen_at is null or s.last_seen_at <= now() - interval '5 minutes');

  if found then
    return true;
  end if;

  select exists (
    select 1
    from private.platform_admin_sessions s
    where s.id = p_session_id
      and s.admin_id = p_admin_id
      and s.session_hash = p_session_hash
      and s.revoked_at is null
      and s.expires_at > now()
  ) into v_active;

  return v_active;
end;
$function$;

revoke all on function public.is_platform_admin_session_active(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.is_platform_admin_session_active(uuid,uuid,text) to service_role;
