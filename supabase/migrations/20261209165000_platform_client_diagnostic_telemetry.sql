create table if not exists private.client_diagnostic_events (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null unique,
  sector text not null check (sector in ('app','calls','live','chats','messages','profile','settings','media')),
  route_name text not null check (length(route_name) between 1 and 48),
  platform text not null check (platform in ('web','ios','android','unknown')),
  error_name text not null check (length(error_name) between 1 and 80 and error_name ~ '^[A-Za-z0-9_$.-]+$'),
  phase text not null check (phase in ('render','unknown')),
  occurred_at timestamptz,
  received_at timestamptz not null default now()
);
create index if not exists client_diagnostic_events_received_idx on private.client_diagnostic_events(received_at desc);
create index if not exists client_diagnostic_events_sector_route_idx on private.client_diagnostic_events(sector,route_name,received_at desc);
alter table private.client_diagnostic_events enable row level security;
revoke all on table private.client_diagnostic_events from public,anon,authenticated,service_role;
grant select,insert,delete on table private.client_diagnostic_events to service_role;
grant usage on schema private to service_role;

create or replace function public.record_client_diagnostic_event(
  p_event_id uuid,p_sector text,p_route_name text,p_platform text,p_error_name text,p_phase text,p_occurred_at timestamptz default null
)
returns boolean language plpgsql security invoker set search_path = ''
as $function$
begin
  if p_event_id is null or p_sector not in ('app','calls','live','chats','messages','profile','settings','media')
    or p_route_name is null or length(p_route_name) not between 1 and 48
    or p_platform not in ('web','ios','android','unknown')
    or p_error_name is null or length(p_error_name) not between 1 and 80 or p_error_name !~ '^[A-Za-z0-9_$.-]+$'
    or p_phase not in ('render','unknown') then
    raise exception 'Invalid client diagnostic event';
  end if;
  insert into private.client_diagnostic_events(event_id,sector,route_name,platform,error_name,phase,occurred_at)
  values(p_event_id,p_sector,p_route_name,p_platform,p_error_name,p_phase,p_occurred_at)
  on conflict(event_id) do nothing;
  delete from private.client_diagnostic_events where received_at < now()-interval '30 days';
  return true;
end;
$function$;

create or replace function public.list_admin_client_diagnostic_summary(
  p_sector text default null,p_days integer default 7,p_limit integer default 25
)
returns table(sector text,route_name text,platform text,error_name text,phase text,occurrences bigint,latest_at timestamptz)
language sql security invoker set search_path = ''
as $function$
  select d.sector,d.route_name,d.platform,d.error_name,d.phase,count(*)::bigint,max(d.received_at)
  from private.client_diagnostic_events d
  where d.received_at>=now()-make_interval(days=>least(greatest(coalesce(p_days,7),1),30))
    and (p_sector is null or d.sector=p_sector)
  group by d.sector,d.route_name,d.platform,d.error_name,d.phase
  order by count(*) desc,max(d.received_at) desc
  limit least(greatest(coalesce(p_limit,25),1),50);
$function$;

revoke all on function public.record_client_diagnostic_event(uuid,text,text,text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.list_admin_client_diagnostic_summary(text,integer,integer) from public,anon,authenticated;
grant execute on function public.record_client_diagnostic_event(uuid,text,text,text,text,text,timestamptz) to service_role;
grant execute on function public.list_admin_client_diagnostic_summary(text,integer,integer) to service_role;
