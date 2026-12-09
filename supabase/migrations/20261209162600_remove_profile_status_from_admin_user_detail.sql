-- profiles.status is user-authored profile text, not an account enforcement status.
-- Remove it from the privileged admin detail contract to prevent accidental disclosure.
drop function if exists public.get_admin_user_detail(uuid);
create function public.get_admin_user_detail(p_user_id uuid)
returns table (
  user_id uuid,
  name text,
  username text,
  avatar_color text,
  online boolean,
  created_at timestamptz,
  conversation_count bigint,
  direct_call_count bigint,
  group_call_count bigint,
  reports_received bigint,
  live_stream_count bigint,
  active_live_stream_count bigint,
  live_reports_received bigint,
  channel_count bigint
)
language sql
security invoker
set search_path = ''
as $function$
  select p.id,p.name,p.username,p.avatar_color,p.online,p.created_at,
    (select count(*)::bigint from public.conversation_participants cp where cp.user_id=p.id),
    (select count(*)::bigint from public.call_sessions cs where cs.caller_id=p.id or cs.callee_id=p.id),
    (select count(*)::bigint from public.group_call_participants gp where gp.user_id=p.id),
    (select count(*)::bigint from public.reports r where r.reported_user_id=p.id),
    (select count(*)::bigint from public.live_streams ls where ls.creator_id=p.id),
    (select count(*)::bigint from public.live_streams ls where ls.creator_id=p.id and ls.status='live'),
    (select count(*)::bigint from public.live_stream_reports lr join public.live_streams ls on ls.id=lr.stream_id where ls.creator_id=p.id),
    (select count(*)::bigint from public.channels ch where ch.owner_id=p.id)
  from public.profiles p where p.id=p_user_id;
$function$;
revoke all on function public.get_admin_user_detail(uuid) from public, anon, authenticated;
grant execute on function public.get_admin_user_detail(uuid) to service_role;
