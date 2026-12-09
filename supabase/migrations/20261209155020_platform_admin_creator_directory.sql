-- Read-only creator operations directory. Earnings and payout details are deliberately excluded.
create or replace function public.list_admin_creators(
  p_query text default null,
  p_limit integer default 25,
  p_offset integer default 0
)
returns table (
  creator_id uuid,
  name text,
  username text,
  total_streams bigint,
  active_streams bigint,
  last_stream_at timestamptz,
  tier_key text,
  creator_share_bps integer,
  total_count bigint
)
language sql
security invoker
set search_path = ''
as $function$
  with creator_ids as (
    select s.creator_id from public.live_streams s
    union
    select e.creator_id from public.live_creator_earnings_ledger e where e.creator_id is not null
    union
    select t.creator_id from public.live_creator_reward_tier_assignments t
  ),
  stream_summary as (
    select s.creator_id,
      count(*)::bigint as total_streams,
      count(*) filter (where s.status = 'live')::bigint as active_streams,
      max(s.started_at) as last_stream_at
    from public.live_streams s
    group by s.creator_id
  )
  select p.id, p.name, p.username,
    coalesce(ss.total_streams, 0), coalesce(ss.active_streams, 0), ss.last_stream_at,
    t.tier_key, t.creator_share_bps,
    count(*) over()::bigint as total_count
  from creator_ids ci
  join public.profiles p on p.id = ci.creator_id
  left join stream_summary ss on ss.creator_id = ci.creator_id
  left join public.live_creator_reward_tier_assignments t on t.creator_id = ci.creator_id
  where p_query is null or p.name ilike ('%' || p_query || '%') or p.username ilike ('%' || p_query || '%')
  order by coalesce(ss.last_stream_at, p.created_at) desc, p.id
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

revoke all on function public.list_admin_creators(text, integer, integer) from public, anon, authenticated;
grant execute on function public.list_admin_creators(text, integer, integer) to service_role;
