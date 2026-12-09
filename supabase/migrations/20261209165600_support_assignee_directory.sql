create or replace function public.list_support_assignees()
returns table(user_id uuid,name text,username text,role_key text)
language sql security invoker set search_path=''
as $function$
 select s.user_id,p.name,p.username,s.role_key
 from private.platform_admin_staff s
 join public.profiles p on p.id=s.user_id
 where s.enabled=true and s.role_key in ('support_agent','super_admin')
 order by case when s.role_key='support_agent' then 0 else 1 end,p.name,p.username
 limit 100;
$function$;
revoke all on function public.list_support_assignees() from public,anon,authenticated;
grant execute on function public.list_support_assignees() to service_role;
