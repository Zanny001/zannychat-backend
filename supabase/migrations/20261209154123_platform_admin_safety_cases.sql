-- Staff-only report case management. Original user reports remain immutable intake.
-- All operational access is through service-role-only SECURITY INVOKER RPCs.
create table if not exists private.admin_safety_cases (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null unique references public.reports(id) on delete restrict,
  status text not null default 'new' check (status in ('new','triage','investigating','escalated','resolved','dismissed')),
  severity text not null default 'medium' check (severity in ('low','medium','high','critical')),
  category text not null default 'other' check (category in ('harassment','spam','impersonation','fraud','harmful_content','other')),
  assigned_to uuid,
  created_by uuid not null,
  updated_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table if not exists private.admin_safety_case_notes (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references private.admin_safety_cases(id) on delete restrict,
  author_id uuid not null,
  note text not null check (length(note) between 3 and 2000),
  created_at timestamptz not null default now()
);

alter table private.admin_safety_cases enable row level security;
alter table private.admin_safety_case_notes enable row level security;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;
revoke all on table private.admin_safety_cases, private.admin_safety_case_notes from public, anon, authenticated, service_role;
grant select, insert, update on table private.admin_safety_cases to service_role;
grant select, insert on table private.admin_safety_case_notes to service_role;

create index if not exists admin_safety_cases_status_updated_idx
  on private.admin_safety_cases (status, updated_at desc);
create index if not exists admin_safety_cases_assigned_updated_idx
  on private.admin_safety_cases (assigned_to, updated_at desc);
create index if not exists admin_safety_case_notes_case_created_idx
  on private.admin_safety_case_notes (case_id, created_at desc);

create or replace function private.prevent_admin_safety_case_delete()
returns trigger language plpgsql set search_path = ''
as $function$
begin raise exception 'Administrative safety cases cannot be deleted'; end;
$function$;
revoke all on function private.prevent_admin_safety_case_delete() from public, anon, authenticated, service_role;

create or replace function private.prevent_admin_safety_note_mutation()
returns trigger language plpgsql set search_path = ''
as $function$
begin raise exception 'Administrative safety notes are append-only'; end;
$function$;
revoke all on function private.prevent_admin_safety_note_mutation() from public, anon, authenticated, service_role;

drop trigger if exists admin_safety_cases_no_delete on private.admin_safety_cases;
create trigger admin_safety_cases_no_delete before delete on private.admin_safety_cases
for each row execute function private.prevent_admin_safety_case_delete();

drop trigger if exists admin_safety_case_notes_append_only on private.admin_safety_case_notes;
create trigger admin_safety_case_notes_append_only before update or delete on private.admin_safety_case_notes
for each row execute function private.prevent_admin_safety_note_mutation();

create or replace function public.list_admin_safety_reports(p_limit integer default 25, p_offset integer default 0)
returns table (
  report_id uuid, reporter_id uuid, reporter_name text, reporter_username text,
  reported_user_id uuid, reported_name text, reported_username text, reason text,
  created_at timestamptz, case_id uuid, case_status text, case_severity text
)
language sql security invoker set search_path = ''
as $function$
  select r.id, r.reporter_id, reporter.name, reporter.username,
         r.reported_user_id, reported.name, reported.username, r.reason,
         r.created_at, c.id, c.status, c.severity
  from public.reports r
  left join public.profiles reporter on reporter.id = r.reporter_id
  left join public.profiles reported on reported.id = r.reported_user_id
  left join private.admin_safety_cases c on c.report_id = r.id
  order by r.created_at desc
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

create or replace function public.list_admin_safety_cases(p_status text default null, p_limit integer default 25, p_offset integer default 0)
returns table (
  case_id uuid, report_id uuid, status text, severity text, category text, assigned_to uuid,
  created_by uuid, updated_by uuid, created_at timestamptz, updated_at timestamptz, resolved_at timestamptz,
  reporter_id uuid, reporter_name text, reporter_username text,
  reported_user_id uuid, reported_name text, reported_username text, report_reason text
)
language sql security invoker set search_path = ''
as $function$
  select c.id, c.report_id, c.status, c.severity, c.category, c.assigned_to,
         c.created_by, c.updated_by, c.created_at, c.updated_at, c.resolved_at,
         r.reporter_id, reporter.name, reporter.username,
         r.reported_user_id, reported.name, reported.username, r.reason
  from private.admin_safety_cases c
  join public.reports r on r.id = c.report_id
  left join public.profiles reporter on reporter.id = r.reporter_id
  left join public.profiles reported on reported.id = r.reported_user_id
  where p_status is null or c.status = p_status
  order by c.updated_at desc
  limit least(greatest(coalesce(p_limit, 25), 1), 50)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

create or replace function public.list_admin_safety_case_notes(p_case_id uuid, p_limit integer default 50, p_offset integer default 0)
returns table (note_id uuid, author_id uuid, note text, created_at timestamptz)
language sql security invoker set search_path = ''
as $function$
  select n.id, n.author_id, n.note, n.created_at
  from private.admin_safety_case_notes n
  where n.case_id = p_case_id
  order by n.created_at desc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

create or replace function public.create_admin_safety_case(p_actor_id uuid, p_report_id uuid, p_severity text default 'medium', p_category text default 'other')
returns table (case_id uuid, report_id uuid, status text, severity text, category text, assigned_to uuid, created_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_case private.admin_safety_cases%rowtype;
begin
  if p_actor_id is null or p_report_id is null
     or p_severity not in ('low','medium','high','critical')
     or p_category not in ('harassment','spam','impersonation','fraud','harmful_content','other') then
    raise exception 'Invalid safety case input';
  end if;
  if not exists (select 1 from public.reports r where r.id = p_report_id) then raise exception 'Report not found'; end if;
  insert into private.admin_safety_cases (report_id, severity, category, created_by, updated_by)
  values (p_report_id, p_severity, p_category, p_actor_id, p_actor_id)
  on conflict (report_id) do nothing;
  select * into v_case from private.admin_safety_cases c where c.report_id = p_report_id;
  perform public.record_admin_audit_event(
    p_actor_id, 'platform.safety.case.create', 'safety_case', v_case.id, null, null, 'success',
    jsonb_build_object('reportId', p_report_id, 'severity', v_case.severity, 'category', v_case.category)
  );
  return query select v_case.id, v_case.report_id, v_case.status, v_case.severity, v_case.category, v_case.assigned_to, v_case.created_at;
end;
$function$;

create or replace function public.update_admin_safety_case(p_actor_id uuid, p_case_id uuid, p_status text, p_severity text, p_category text, p_assigned_to uuid, p_reason text)
returns table (case_id uuid, report_id uuid, status text, severity text, category text, assigned_to uuid, updated_at timestamptz, resolved_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_before private.admin_safety_cases%rowtype; v_after private.admin_safety_cases%rowtype;
begin
  if p_actor_id is null or p_case_id is null
     or p_status not in ('new','triage','investigating','escalated','resolved','dismissed')
     or (p_severity is not null and p_severity not in ('low','medium','high','critical'))
     or (p_category is not null and p_category not in ('harassment','spam','impersonation','fraud','harmful_content','other'))
     or p_reason is null or length(p_reason) < 5 or length(p_reason) > 500 then
    raise exception 'Invalid safety case update';
  end if;
  select * into v_before from private.admin_safety_cases c where c.id = p_case_id for update;
  if not found then raise exception 'Safety case not found'; end if;
  update private.admin_safety_cases c
  set status = p_status, severity = coalesce(p_severity, c.severity),
      category = coalesce(p_category, c.category), assigned_to = coalesce(p_assigned_to, c.assigned_to),
      updated_by = p_actor_id, updated_at = now(),
      resolved_at = case when p_status in ('resolved','dismissed') then coalesce(c.resolved_at, now()) else null end
  where c.id = p_case_id returning * into v_after;
  perform public.record_admin_audit_event(
    p_actor_id, 'platform.safety.case.update', 'safety_case', v_after.id, p_reason, null, 'success',
    jsonb_build_object('fromStatus', v_before.status, 'toStatus', v_after.status,
      'fromSeverity', v_before.severity, 'toSeverity', v_after.severity,
      'fromCategory', v_before.category, 'toCategory', v_after.category, 'assignedTo', v_after.assigned_to)
  );
  return query select v_after.id, v_after.report_id, v_after.status, v_after.severity, v_after.category, v_after.assigned_to, v_after.updated_at, v_after.resolved_at;
end;
$function$;

create or replace function public.add_admin_safety_case_note(p_actor_id uuid, p_case_id uuid, p_note text)
returns table (note_id uuid, case_id uuid, author_id uuid, created_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_note private.admin_safety_case_notes%rowtype;
begin
  if p_actor_id is null or p_case_id is null or p_note is null or length(p_note) not between 3 and 2000 then
    raise exception 'Invalid safety case note';
  end if;
  if not exists (select 1 from private.admin_safety_cases c where c.id = p_case_id) then raise exception 'Safety case not found'; end if;
  insert into private.admin_safety_case_notes (case_id, author_id, note)
  values (p_case_id, p_actor_id, p_note) returning * into v_note;
  perform public.record_admin_audit_event(
    p_actor_id, 'platform.safety.case.note', 'safety_case', p_case_id, 'Internal case note added', null, 'success',
    jsonb_build_object('noteId', v_note.id)
  );
  return query select v_note.id, v_note.case_id, v_note.author_id, v_note.created_at;
end;
$function$;

revoke all on function public.list_admin_safety_reports(integer, integer) from public, anon, authenticated;
revoke all on function public.list_admin_safety_cases(text, integer, integer) from public, anon, authenticated;
revoke all on function public.list_admin_safety_case_notes(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.create_admin_safety_case(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.update_admin_safety_case(uuid, uuid, text, text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.add_admin_safety_case_note(uuid, uuid, text) from public, anon, authenticated;

grant execute on function public.list_admin_safety_reports(integer, integer) to service_role;
grant execute on function public.list_admin_safety_cases(text, integer, integer) to service_role;
grant execute on function public.list_admin_safety_case_notes(uuid, integer, integer) to service_role;
grant execute on function public.create_admin_safety_case(uuid, uuid, text, text) to service_role;
grant execute on function public.update_admin_safety_case(uuid, uuid, text, text, text, uuid, text) to service_role;
grant execute on function public.add_admin_safety_case_note(uuid, uuid, text) to service_role;
