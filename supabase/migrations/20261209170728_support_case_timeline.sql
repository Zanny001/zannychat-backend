create or replace function public.list_admin_support_events(p_case_id uuid)
returns table(event_id uuid,action text,actor_name text,reason text,created_at timestamptz)
language sql security invoker set search_path=''
as $function$
 select e.id,e.action,p.name,e.reason,e.created_at
 from private.platform_support_events e
 left join public.profiles p on p.id=e.actor_id
 where e.case_id=p_case_id
 order by e.created_at asc
 limit 300;
$function$;
revoke all on function public.list_admin_support_events(uuid) from public,anon,authenticated;
grant execute on function public.list_admin_support_events(uuid) to service_role;
