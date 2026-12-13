-- Extend the staff-only report intake projection with the Status target.
-- Drop/recreate is required because PostgreSQL cannot change a table-returning
-- function's row type via CREATE OR REPLACE. Execute remains service-role-only.
drop function if exists public.list_admin_safety_reports(integer, integer);

create function public.list_admin_safety_reports(p_limit integer default 25, p_offset integer default 0)
returns table (
  report_id uuid,
  reporter_id uuid,
  reporter_name text,
  reporter_username text,
  reported_user_id uuid,
  reported_name text,
  reported_username text,
  reason text,
  created_at timestamptz,
  case_id uuid,
  case_status text,
  case_severity text,
  status_id uuid,
  status_text text,
  status_media_kind text,
  status_created_at timestamptz,
  status_expires_at timestamptz
)
language sql
security invoker
set search_path = ''
as $function$
  select
    r.id,
    r.reporter_id,
    reporter.name,
    reporter.username,
    r.reported_user_id,
    reported.name,
    reported.username,
    r.reason,
    r.created_at,
    c.id,
    c.status,
    c.severity,
    r.status_id,
    s.text,
    s.media_kind,
    s.created_at,
    s.expires_at
  from public.reports r
  left join public.profiles reporter on reporter.id = r.reporter_id
  left join public.profiles reported on reported.id = r.reported_user_id
  left join public.status_updates s on s.id = r.status_id
  left join private.admin_safety_cases c on c.report_id = r.id
  order by r.created_at desc
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

revoke all on function public.list_admin_safety_reports(integer, integer) from public, anon, authenticated;
grant execute on function public.list_admin_safety_reports(integer, integer) to service_role;
