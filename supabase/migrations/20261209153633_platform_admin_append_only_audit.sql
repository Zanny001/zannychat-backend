-- Private, append-only audit trail for platform administration.
-- The table is not in an exposed API schema; all access is through service-role-only RPCs.
create schema if not exists private;

revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists private.admin_audit_events (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  action text not null check (length(action) between 3 and 120 and action ~ '^[a-z0-9][a-z0-9._-]*$'),
  target_type text not null check (length(target_type) between 2 and 80 and target_type ~ '^[a-z0-9][a-z0-9._-]*$'),
  target_id uuid,
  reason text check (reason is null or length(reason) <= 500),
  request_id text check (request_id is null or length(request_id) <= 128),
  outcome text not null check (outcome in ('success', 'failure', 'denied')),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 4096),
  created_at timestamptz not null default now()
);

alter table private.admin_audit_events enable row level security;
revoke all on table private.admin_audit_events from public, anon, authenticated, service_role;
grant select, insert on table private.admin_audit_events to service_role;

create index if not exists admin_audit_events_created_at_idx
  on private.admin_audit_events (created_at desc);
create index if not exists admin_audit_events_actor_created_idx
  on private.admin_audit_events (actor_id, created_at desc);
create index if not exists admin_audit_events_target_created_idx
  on private.admin_audit_events (target_type, target_id, created_at desc);

create or replace function private.prevent_admin_audit_mutation()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  raise exception 'Administrative audit events are append-only';
end;
$function$;

revoke all on function private.prevent_admin_audit_mutation() from public, anon, authenticated, service_role;

drop trigger if exists admin_audit_events_append_only on private.admin_audit_events;
create trigger admin_audit_events_append_only
before update or delete on private.admin_audit_events
for each row execute function private.prevent_admin_audit_mutation();

create or replace function public.record_admin_audit_event(
  p_actor_id uuid,
  p_action text,
  p_target_type text,
  p_target_id uuid default null,
  p_reason text default null,
  p_request_id text default null,
  p_outcome text default 'success',
  p_metadata jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_id uuid;
begin
  if p_actor_id is null
    or p_action is null or length(p_action) not between 3 and 120 or p_action !~ '^[a-z0-9][a-z0-9._-]*$'
    or p_target_type is null or length(p_target_type) not between 2 and 80 or p_target_type !~ '^[a-z0-9][a-z0-9._-]*$'
    or (p_reason is not null and length(p_reason) > 500)
    or (p_request_id is not null and length(p_request_id) > 128)
    or p_outcome not in ('success', 'failure', 'denied')
    or p_metadata is null or jsonb_typeof(p_metadata) <> 'object' or pg_column_size(p_metadata) > 4096 then
    raise exception 'Invalid administrative audit event';
  end if;

  insert into private.admin_audit_events (
    actor_id, action, target_type, target_id, reason, request_id, outcome, metadata
  ) values (
    p_actor_id, p_action, p_target_type, p_target_id, p_reason, p_request_id, p_outcome, p_metadata
  ) returning id into v_id;

  return v_id;
end;
$function$;

revoke all on function public.record_admin_audit_event(uuid, text, text, uuid, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_admin_audit_event(uuid, text, text, uuid, text, text, text, jsonb) to service_role;

create or replace function public.list_admin_audit_events(
  p_limit integer default 50,
  p_offset integer default 0,
  p_actor_id uuid default null,
  p_action text default null
)
returns table (
  id uuid,
  actor_id uuid,
  action text,
  target_type text,
  target_id uuid,
  reason text,
  request_id text,
  outcome text,
  metadata jsonb,
  created_at timestamptz
)
language sql
security invoker
set search_path = ''
as $function$
  select e.id, e.actor_id, e.action, e.target_type, e.target_id,
         e.reason, e.request_id, e.outcome, e.metadata, e.created_at
  from private.admin_audit_events e
  where (p_actor_id is null or e.actor_id = p_actor_id)
    and (p_action is null or e.action = p_action)
  order by e.created_at desc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$function$;

revoke all on function public.list_admin_audit_events(integer, integer, uuid, text) from public, anon, authenticated;
grant execute on function public.list_admin_audit_events(integer, integer, uuid, text) to service_role;
