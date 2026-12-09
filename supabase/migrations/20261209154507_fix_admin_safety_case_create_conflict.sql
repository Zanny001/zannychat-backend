-- Avoid PL/pgSQL output-parameter ambiguity in the idempotent case creation RPC.
create or replace function public.create_admin_safety_case(
  p_actor_id uuid,
  p_report_id uuid,
  p_severity text default 'medium',
  p_category text default 'other'
)
returns table (case_id uuid, report_id uuid, status text, severity text, category text, assigned_to uuid, created_at timestamptz)
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_case private.admin_safety_cases%rowtype;
begin
  if p_actor_id is null or p_report_id is null
     or p_severity is null or p_severity not in ('low','medium','high','critical')
     or p_category is null or p_category not in ('harassment','spam','impersonation','fraud','harmful_content','other') then
    raise exception 'Invalid safety case input';
  end if;
  if not exists (select 1 from public.reports r where r.id = p_report_id) then
    raise exception 'Report not found';
  end if;

  insert into private.admin_safety_cases as safety_case (
    report_id, severity, category, created_by, updated_by
  ) values (
    p_report_id, p_severity, p_category, p_actor_id, p_actor_id
  )
  on conflict on constraint admin_safety_cases_report_id_key do nothing;

  select * into v_case
  from private.admin_safety_cases as safety_case
  where safety_case.report_id = p_report_id;

  perform public.record_admin_audit_event(
    p_actor_id, 'platform.safety.case.create', 'safety_case', v_case.id, null, null, 'success',
    jsonb_build_object('reportId', p_report_id, 'severity', v_case.severity, 'category', v_case.category)
  );
  return query select v_case.id, v_case.report_id, v_case.status, v_case.severity, v_case.category, v_case.assigned_to, v_case.created_at;
end;
$function$;

revoke all on function public.create_admin_safety_case(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.create_admin_safety_case(uuid, uuid, text, text) to service_role;
