-- Read-only LIVE room operations directory. Internal room names and descriptions are not exposed.
create or replace function public.list_admin_live_rooms(
  p_query text default null,
  p_status text default null,
  p_limit integer default 25,
  p_offset integer default 0
)
returns table (
  stream_id uuid,
  creator_id uuid,
  creator_name text,
  creator_username text,
  title text,
  category text,
  experience_mode text,
  visibility text,
  status text,
  started_at timestamptz,
  ended_at timestamptz,
  active_participants bigint,
  report_count bigint,
  total_count bigint
)
language sql
security invoker
set search_path = ''
as $function$
  with participant_summary as (
    select p.stream_id,
      count(*) filter (where p.left_at is null and p.status <> 'left')::bigint as active_participants
    from public.live_stream_participants p
    group by p.stream_id
  ),
  report_summary as (
    select r.stream_id, count(*)::bigint as report_count
    from public.live_stream_reports r
    group by r.stream_id
  )
  select s.id, s.creator_id, p.name, p.username,
    s.title, s.category, s.experience_mode, s.visibility, s.status,
    s.started_at, s.ended_at,
    coalesce(ps.active_participants, 0), coalesce(rs.report_count, 0),
    count(*) over()::bigint as total_count
  from public.live_streams s
  join public.profiles p on p.id = s.creator_id
  left join participant_summary ps on ps.stream_id = s.id
  left join report_summary rs on rs.stream_id = s.id
  where (p_status is null or s.status = p_status)
    and (p_query is null or s.title ilike ('%' || p_query || '%')
      or p.name ilike ('%' || p_query || '%') or p.username ilike ('%' || p_query || '%'))
  order by s.started_at desc, s.id
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

revoke all on function public.list_admin_live_rooms(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.list_admin_live_rooms(text, text, integer, integer) to service_role;
