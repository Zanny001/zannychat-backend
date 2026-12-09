-- Audited staff review of LIVE stream reports; no room enforcement is performed.
create or replace function public.list_admin_live_reports(
  p_status text default null,
  p_limit integer default 25,
  p_offset integer default 0
)
returns table (
  report_id uuid, stream_id uuid, stream_title text, creator_id uuid,
  creator_name text, creator_username text, reporter_id uuid, reporter_name text,
  reporter_username text, reason text, details text, status text, created_at timestamptz,
  reviewed_by uuid, reviewed_at timestamptz, total_count bigint
)
language sql security invoker set search_path = ''
as $function$
  select r.id, r.stream_id, s.title, s.creator_id, creator.name, creator.username,
    r.reporter_id, reporter.name, reporter.username, r.reason, r.details,
    r.status, r.created_at, r.reviewed_by, r.reviewed_at,
    count(*) over()::bigint as total_count
  from public.live_stream_reports r
  join public.live_streams s on s.id = r.stream_id
  left join public.profiles creator on creator.id = s.creator_id
  left join public.profiles reporter on reporter.id = r.reporter_id
  where p_status is null or r.status = p_status
  order by r.created_at desc, r.id
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

create or replace function public.review_admin_live_report(p_actor_id uuid, p_report_id uuid, p_status text, p_reason text)
returns table (report_id uuid, stream_id uuid, status text, reviewed_by uuid, reviewed_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_before public.live_stream_reports%rowtype; v_after public.live_stream_reports%rowtype;
begin
  if p_actor_id is null or p_report_id is null
     or p_status is null or p_status not in ('reviewing','resolved','dismissed')
     or p_reason is null or length(p_reason) < 5 or length(p_reason) > 500 then
    raise exception 'Invalid LIVE report review';
  end if;
  select * into v_before from public.live_stream_reports r where r.id = p_report_id for update;
  if not found then raise exception 'LIVE report not found'; end if;
  if v_before.status not in ('open','reviewing') then raise exception 'LIVE report is already closed'; end if;
  update public.live_stream_reports r
  set status = p_status, reviewed_by = p_actor_id,
      reviewed_at = case when p_status = 'reviewing' then null else now() end
  where r.id = p_report_id returning * into v_after;
  perform public.record_admin_audit_event(
    p_actor_id, 'platform.live.report.review', 'live_report', v_after.id, p_reason, null, 'success',
    jsonb_build_object('streamId', v_after.stream_id, 'fromStatus', v_before.status, 'toStatus', v_after.status)
  );
  return query select v_after.id, v_after.stream_id, v_after.status, v_after.reviewed_by, v_after.reviewed_at;
end;
$function$;

revoke all on function public.list_admin_live_reports(text, integer, integer) from public, anon, authenticated;
revoke all on function public.review_admin_live_report(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.list_admin_live_reports(text, integer, integer) to service_role;
grant execute on function public.review_admin_live_report(uuid, uuid, text, text) to service_role;
