create table if not exists private.platform_admin_sessions (
  id uuid primary key default gen_random_uuid(),
  session_hash text not null unique check (session_hash ~ '^[a-f0-9]{64}$'),
  admin_id uuid not null,
  admin_email text not null,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  check (expires_at > issued_at),
  check (revoked_reason is null or length(revoked_reason) between 5 and 500)
);
create index if not exists platform_admin_sessions_actor_expiry_idx on private.platform_admin_sessions(admin_id, expires_at desc);
alter table private.platform_admin_sessions enable row level security;
revoke all on table private.platform_admin_sessions from public, anon, authenticated, service_role;
grant select, insert, update on table private.platform_admin_sessions to service_role;
grant usage on schema private to service_role;

create or replace function public.register_platform_admin_session(p_admin_id uuid,p_admin_email text,p_session_hash text,p_expires_at timestamptz)
returns uuid language plpgsql security invoker set search_path = ''
as $function$
declare v_id uuid;
begin
  if p_admin_id is null or p_admin_email is null or length(p_admin_email)>254 or p_session_hash is null
     or p_session_hash !~ '^[a-f0-9]{64}$' or p_expires_at is null
     or p_expires_at<=now() or p_expires_at>now()+interval '3 hours' then
    raise exception 'Invalid administrator session registration';
  end if;
  insert into private.platform_admin_sessions(session_hash,admin_id,admin_email,expires_at)
  values(p_session_hash,p_admin_id,p_admin_email,p_expires_at) returning id into v_id;
  perform public.record_admin_audit_event(p_admin_id,'platform.admin.session.created','admin_session',v_id,null,null,'success',jsonb_build_object('expiresAt',p_expires_at));
  return v_id;
end;
$function$;

create or replace function public.is_platform_admin_session_active(p_admin_id uuid,p_session_id uuid,p_session_hash text)
returns boolean language sql security invoker set search_path = ''
as $function$
  select exists(select 1 from private.platform_admin_sessions s where s.id=p_session_id and s.admin_id=p_admin_id and s.session_hash=p_session_hash and s.revoked_at is null and s.expires_at>now());
$function$;

create or replace function public.list_platform_admin_sessions(p_admin_id uuid)
returns table(session_id uuid,issued_at timestamptz,expires_at timestamptz,last_seen_at timestamptz,revoked_at timestamptz,revoked_reason text)
language sql security invoker set search_path = ''
as $function$
  select s.id,s.issued_at,s.expires_at,s.last_seen_at,s.revoked_at,s.revoked_reason from private.platform_admin_sessions s where s.admin_id=p_admin_id order by s.issued_at desc limit 50;
$function$;

create or replace function public.revoke_platform_admin_session(p_admin_id uuid,p_session_id uuid,p_reason text)
returns boolean language plpgsql security invoker set search_path = ''
as $function$
declare v_row private.platform_admin_sessions%rowtype;
begin
  if p_admin_id is null or p_session_id is null or p_reason is null or length(trim(p_reason))<5 or length(p_reason)>500 then raise exception 'A valid session and revocation reason are required'; end if;
  update private.platform_admin_sessions s set revoked_at=now(),revoked_reason=trim(p_reason) where s.id=p_session_id and s.admin_id=p_admin_id and s.revoked_at is null returning * into v_row;
  if not found then return false; end if;
  perform public.record_admin_audit_event(p_admin_id,'platform.admin.session.revoked','admin_session',p_session_id,trim(p_reason),null,'success',jsonb_build_object('sessionIssuedAt',v_row.issued_at,'sessionExpiresAt',v_row.expires_at));
  return true;
end;
$function$;

revoke all on function public.register_platform_admin_session(uuid,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.is_platform_admin_session_active(uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.list_platform_admin_sessions(uuid) from public,anon,authenticated;
revoke all on function public.revoke_platform_admin_session(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.register_platform_admin_session(uuid,text,text,timestamptz) to service_role;
grant execute on function public.is_platform_admin_session_active(uuid,uuid,text) to service_role;
grant execute on function public.list_platform_admin_sessions(uuid) to service_role;
grant execute on function public.revoke_platform_admin_session(uuid,uuid,text) to service_role;
