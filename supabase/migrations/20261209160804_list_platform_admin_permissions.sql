create or replace function public.list_platform_admin_permissions(p_actor_id uuid)
returns table (permission_key text)
language sql security invoker set search_path = ''
as $function$
  select rp.permission_key
  from private.platform_admin_staff s
  join private.platform_admin_role_permissions rp on rp.role_key=s.role_key
  where s.user_id=p_actor_id and s.enabled
  order by rp.permission_key;
$function$;
revoke all on function public.list_platform_admin_permissions(uuid) from public, anon, authenticated;
grant execute on function public.list_platform_admin_permissions(uuid) to service_role;
