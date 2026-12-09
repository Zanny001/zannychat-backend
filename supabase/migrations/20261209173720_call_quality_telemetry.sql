-- Direct-call quality samples are private operational telemetry, not user-visible content.
create table if not exists private.call_quality_samples (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.call_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  transport text not null default 'webrtc' check (transport = 'webrtc'),
  platform text not null check (platform in ('ios','android','web','unknown')),
  sample_type text not null check (sample_type in ('initial','periodic','final')),
  connection_state text not null check (connection_state in ('new','connecting','connected','disconnected','failed','closed','unknown')),
  ice_state text not null check (ice_state in ('new','checking','connected','completed','disconnected','failed','closed','unknown')),
  rtt_ms numeric check (rtt_ms is null or rtt_ms between 0 and 5000),
  jitter_ms numeric check (jitter_ms is null or jitter_ms between 0 and 1000),
  packet_loss_pct numeric check (packet_loss_pct is null or packet_loss_pct between 0 and 100),
  available_outgoing_bitrate_kbps numeric check (available_outgoing_bitrate_kbps is null or available_outgoing_bitrate_kbps between 0 and 50000),
  connection_setup_ms integer check (connection_setup_ms is null or connection_setup_ms between 0 and 120000),
  sampled_at timestamptz not null default now()
);

create index if not exists call_quality_samples_call_idx
  on private.call_quality_samples(call_id, sampled_at desc);
create index if not exists call_quality_samples_time_idx
  on private.call_quality_samples(sampled_at desc, platform);

alter table private.call_quality_samples enable row level security;
revoke all on table private.call_quality_samples from anon, authenticated;
grant select, insert on table private.call_quality_samples to service_role;

create or replace function public.record_call_quality_sample(
  p_call_id uuid,
  p_user_id uuid,
  p_platform text,
  p_sample_type text,
  p_connection_state text,
  p_ice_state text,
  p_rtt_ms numeric default null,
  p_jitter_ms numeric default null,
  p_packet_loss_pct numeric default null,
  p_available_outgoing_bitrate_kbps numeric default null,
  p_connection_setup_ms integer default null
)
returns boolean
language plpgsql
set search_path to ''
as $function$
declare
  v_call public.call_sessions%rowtype;
  v_recent integer;
  v_total integer;
begin
  if p_call_id is null or p_user_id is null
    or p_platform not in ('ios','android','web','unknown')
    or p_sample_type not in ('initial','periodic','final')
    or p_connection_state not in ('new','connecting','connected','disconnected','failed','closed','unknown')
    or p_ice_state not in ('new','checking','connected','completed','disconnected','failed','closed','unknown')
    or (p_rtt_ms is not null and p_rtt_ms not between 0 and 5000)
    or (p_jitter_ms is not null and p_jitter_ms not between 0 and 1000)
    or (p_packet_loss_pct is not null and p_packet_loss_pct not between 0 and 100)
    or (p_available_outgoing_bitrate_kbps is not null and p_available_outgoing_bitrate_kbps not between 0 and 50000)
    or (p_connection_setup_ms is not null and p_connection_setup_ms not between 0 and 120000) then
    raise exception 'Invalid call quality sample';
  end if;

  select * into v_call
  from public.call_sessions c
  where c.id = p_call_id
    and c.group_room_id is null
    and p_user_id in (c.caller_id, c.callee_id)
    and (c.status = 'accepted' or (c.status = 'ended' and c.ended_at >= now() - interval '5 minutes'));
  if not found then return false; end if;

  select count(*) into v_recent
  from private.call_quality_samples s
  where s.call_id = p_call_id and s.user_id = p_user_id
    and s.sampled_at > now() - interval '60 seconds';
  if v_recent >= 6 then return false; end if;

  select count(*) into v_total
  from private.call_quality_samples s
  where s.call_id = p_call_id and s.user_id = p_user_id;
  if v_total >= 60 then return false; end if;

  insert into private.call_quality_samples(
    call_id,user_id,platform,sample_type,connection_state,ice_state,
    rtt_ms,jitter_ms,packet_loss_pct,available_outgoing_bitrate_kbps,connection_setup_ms
  ) values (
    p_call_id,p_user_id,p_platform,p_sample_type,p_connection_state,p_ice_state,
    p_rtt_ms,p_jitter_ms,p_packet_loss_pct,p_available_outgoing_bitrate_kbps,p_connection_setup_ms
  );
  return true;
end;
$function$;

create or replace function public.list_admin_call_quality_metrics(p_days integer default 7)
returns table(
  samples_count bigint,
  calls_sampled bigint,
  android_samples bigint,
  ios_samples bigint,
  web_samples bigint,
  median_rtt_ms numeric,
  median_jitter_ms numeric,
  p95_packet_loss_pct numeric,
  median_connection_setup_ms numeric,
  latest_sample_at timestamptz
)
language sql
set search_path to ''
as $function$
  with recent as (
    select * from private.call_quality_samples
    where sampled_at >= now() - make_interval(days => least(greatest(coalesce(p_days,7),1),30))
  )
  select
    count(*)::bigint,
    count(distinct call_id)::bigint,
    count(*) filter (where platform='android')::bigint,
    count(*) filter (where platform='ios')::bigint,
    count(*) filter (where platform='web')::bigint,
    percentile_cont(0.5) within group(order by rtt_ms)::numeric,
    percentile_cont(0.5) within group(order by jitter_ms)::numeric,
    percentile_cont(0.95) within group(order by packet_loss_pct)::numeric,
    percentile_cont(0.5) within group(order by connection_setup_ms)::numeric,
    max(sampled_at)
  from recent;
$function$;

revoke all on function public.record_call_quality_sample(uuid,uuid,text,text,text,text,numeric,numeric,numeric,numeric,integer) from public, anon, authenticated;
revoke all on function public.list_admin_call_quality_metrics(integer) from public, anon, authenticated;
grant execute on function public.record_call_quality_sample(uuid,uuid,text,text,text,text,numeric,numeric,numeric,numeric,integer) to service_role;
grant execute on function public.list_admin_call_quality_metrics(integer) to service_role;
