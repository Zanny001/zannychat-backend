-- Read-only, privacy-minimized operations directory for direct and group calls.
create or replace function public.list_admin_call_operations(
  p_query text default null,
  p_kind text default null,
  p_status text default null,
  p_limit integer default 25,
  p_offset integer default 0
)
returns table (
  call_id uuid,
  call_kind text,
  primary_user_id uuid,
  primary_name text,
  primary_username text,
  secondary_user_id uuid,
  secondary_name text,
  secondary_username text,
  call_type text,
  status text,
  started_at timestamptz,
  ended_at timestamptz,
  participant_count bigint,
  total_count bigint
)
language sql
security invoker
set search_path = ''
as $function$
  with calls as (
    select c.id as call_id, 'direct'::text as call_kind,
      c.caller_id as primary_user_id, c.callee_id as secondary_user_id,
      c.call_type, c.status, coalesce(c.accepted_at,c.created_at) as started_at,
      c.ended_at,
      case when c.accepted_at is null then 0::bigint else 2::bigint end as participant_count
    from public.call_sessions c
    union all
    select r.id, 'group'::text, r.host_user_id, null::uuid,
      r.call_type, r.status, coalesce(r.started_at,r.created_at), r.ended_at,
      (select count(*)::bigint from public.group_call_participants gp
       where gp.room_id=r.id and gp.joined_at is not null and gp.left_at is null)
    from public.group_call_rooms r
  )
  select c.call_id, c.call_kind, c.primary_user_id, p1.name, p1.username,
    c.secondary_user_id, p2.name, p2.username, c.call_type, c.status,
    c.started_at, c.ended_at, c.participant_count,
    count(*) over()::bigint
  from calls c
  left join public.profiles p1 on p1.id=c.primary_user_id
  left join public.profiles p2 on p2.id=c.secondary_user_id
  where (p_kind is null or c.call_kind=p_kind)
    and (p_status is null or c.status=p_status)
    and (p_query is null or p1.name ilike ('%'||p_query||'%') or p1.username ilike ('%'||p_query||'%')
      or p2.name ilike ('%'||p_query||'%') or p2.username ilike ('%'||p_query||'%'))
  order by c.started_at desc, c.call_id
  limit least(greatest(coalesce(p_limit,25),1),50)
  offset least(greatest(coalesce(p_offset,0),0),10000);
$function$;
revoke all on function public.list_admin_call_operations(text,text,text,integer,integer) from public, anon, authenticated;
grant execute on function public.list_admin_call_operations(text,text,text,integer,integer) to service_role;
