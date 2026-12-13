-- Server-only bridge for reporting a Status while reusing the canonical
-- can_view_status policy. The backend first verifies the caller's bearer token
-- with Supabase Auth, then supplies that verified user id to this RPC. The
-- temporary JWT subject is transaction-local and the function is executable
-- only by service_role; clients cannot impersonate another viewer.
create or replace function public.get_status_report_target(
  p_status_id uuid,
  p_viewer_id uuid
)
returns table (owner_id uuid)
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if p_status_id is null or p_viewer_id is null then
    return;
  end if;

  perform set_config('request.jwt.claim.sub', p_viewer_id::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_viewer_id)::text, true);

  return query
    select s.user_id
    from public.status_updates s
    where s.id = p_status_id
      and public.can_view_status(p_status_id, p_viewer_id);
end;
$function$;

revoke all on function public.get_status_report_target(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_status_report_target(uuid, uuid) to service_role;

comment on function public.get_status_report_target(uuid, uuid) is
  'Service-role-only report target resolver. Reuses can_view_status under a transaction-local subject derived from a backend-verified JWT.';
