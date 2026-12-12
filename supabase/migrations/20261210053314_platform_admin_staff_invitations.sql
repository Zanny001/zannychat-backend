-- Database-backed staff onboarding for the independent ZannyChat admin identity.
create table if not exists private.platform_admin_credentials (
  admin_id uuid primary key,
  email text not null unique check (email = lower(trim(email)) and length(email) between 3 and 254),
  password_hash text not null check (password_hash ~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[a-f0-9]{32,128}\$[a-f0-9]{64,128}$'),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists private.platform_admin_invites (
  id uuid primary key default gen_random_uuid(),
  email text not null check (email = lower(trim(email)) and length(email) between 3 and 254),
  full_name text not null check (length(trim(full_name)) between 1 and 120),
  role_key text not null check (role_key in ('platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')),
  reason text not null check (length(trim(reason)) between 5 and 500),
  invited_by uuid not null,
  expires_at timestamptz not null default now() + interval '48 hours',
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (expires_at > created_at),
  check (accepted_at is null or revoked_at is null)
);
create index if not exists platform_admin_invites_email_created_idx on private.platform_admin_invites(email, created_at desc);
create index if not exists platform_admin_invites_pending_expiry_idx on private.platform_admin_invites(expires_at) where accepted_at is null and revoked_at is null;

alter table private.platform_admin_credentials enable row level security;
alter table private.platform_admin_invites enable row level security;
revoke all on table private.platform_admin_credentials, private.platform_admin_invites from public, anon, authenticated, service_role;
grant select, insert, update on table private.platform_admin_credentials to service_role;
grant select, insert, update on table private.platform_admin_invites to service_role;
grant usage on schema private to service_role;

create or replace function public.create_platform_admin_invite(
  p_actor_id uuid, p_email text, p_full_name text, p_role_key text, p_reason text
) returns table(invite_id uuid,email text,full_name text,role_key text,expires_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_invite private.platform_admin_invites%rowtype; v_email text;
begin
  v_email := lower(trim(coalesce(p_email,'')));
  if p_actor_id is null or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     or length(v_email)>254 or p_full_name is null or length(trim(p_full_name)) not between 1 and 120
     or p_role_key not in ('platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')
     or p_reason is null or length(trim(p_reason)) not between 5 and 500 then
    raise exception 'Provide a valid email, name, non-super-admin role and reason';
  end if;
  if not public.has_platform_admin_permission(p_actor_id,'platform.staff.manage') then
    raise exception 'Platform staff management permission required';
  end if;
  if exists(select 1 from private.platform_admin_staff s join auth.users u on u.id=s.user_id
            where lower(u.email)=v_email and s.enabled) then
    raise exception 'This email already belongs to an active platform staff member';
  end if;
  update private.platform_admin_invites set revoked_at=now()
   where lower(email)=v_email and accepted_at is null and revoked_at is null;
  insert into private.platform_admin_invites(email,full_name,role_key,reason,invited_by)
   values(v_email,trim(p_full_name),p_role_key,trim(p_reason),p_actor_id)
   returning * into v_invite;
  perform public.record_admin_audit_event(p_actor_id,'platform.staff.invite.created','platform_staff_invite',v_invite.id,trim(p_reason),null,'success',
    jsonb_build_object('email',v_email,'roleKey',p_role_key,'expiresAt',v_invite.expires_at));
  return query select v_invite.id,v_invite.email,v_invite.full_name,v_invite.role_key,v_invite.expires_at;
end;
$function$;

create or replace function public.accept_platform_admin_invite(
  p_invite_id uuid, p_user_id uuid, p_email text, p_password_hash text
) returns table(admin_id uuid,email text,role_key text)
language plpgsql security invoker set search_path = ''
as $function$
declare v_invite private.platform_admin_invites%rowtype; v_auth_email text;
begin
  if p_invite_id is null or p_user_id is null or p_email is null
     or p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[a-f0-9]{32,128}\$[a-f0-9]{64,128}$' then
    raise exception 'Invalid invitation acceptance';
  end if;
  select lower(u.email) into v_auth_email from auth.users u
   where u.id=p_user_id and u.email_confirmed_at is not null;
  if v_auth_email is null or v_auth_email<>lower(trim(p_email)) then
    raise exception 'Verified email does not match the invitation';
  end if;
  select * into v_invite from private.platform_admin_invites i
   where i.id=p_invite_id for update;
  if not found or v_invite.accepted_at is not null or v_invite.revoked_at is not null or v_invite.expires_at<=now()
     or v_invite.email<>v_auth_email then
    raise exception 'Invitation is invalid, expired, revoked or already used';
  end if;
  if exists(select 1 from private.platform_admin_staff s where s.user_id=p_user_id and s.enabled) then
    raise exception 'This account already has active platform staff access';
  end if;
  insert into private.platform_admin_staff(user_id,role_key,enabled,reason,created_by,updated_by)
   values(p_user_id,v_invite.role_key,true,v_invite.reason,v_invite.invited_by,v_invite.invited_by)
   on conflict(user_id) do update set role_key=excluded.role_key,enabled=true,reason=excluded.reason,updated_by=excluded.updated_by,updated_at=now();
  insert into private.platform_admin_credentials(admin_id,email,password_hash,enabled)
   values(p_user_id,v_auth_email,p_password_hash,true)
   on conflict(admin_id) do update set email=excluded.email,password_hash=excluded.password_hash,enabled=true,updated_at=now();
  update private.platform_admin_invites set accepted_at=now() where id=p_invite_id;
  perform public.record_admin_audit_event(p_user_id,'platform.staff.invite.accepted','platform_staff',p_user_id,v_invite.reason,null,'success',
    jsonb_build_object('inviteId',p_invite_id,'roleKey',v_invite.role_key));
  return query select p_user_id,v_auth_email,v_invite.role_key;
end;
$function$;

create or replace function public.revoke_platform_admin_invite(p_actor_id uuid,p_invite_id uuid,p_reason text)
returns boolean language plpgsql security invoker set search_path = ''
as $function$
declare v_invite private.platform_admin_invites%rowtype;
begin
  if p_actor_id is null or p_invite_id is null or p_reason is null or length(trim(p_reason)) not between 5 and 500 then
    raise exception 'A valid invitation and revocation reason are required';
  end if;
  if not public.has_platform_admin_permission(p_actor_id,'platform.staff.manage') then
    raise exception 'Platform staff management permission required';
  end if;
  update private.platform_admin_invites set revoked_at=now()
   where id=p_invite_id and accepted_at is null and revoked_at is null and expires_at>now()
   returning * into v_invite;
  if not found then return false; end if;
  perform public.record_admin_audit_event(p_actor_id,'platform.staff.invite.revoked','platform_staff_invite',p_invite_id,trim(p_reason),null,'success',
    jsonb_build_object('email',v_invite.email,'roleKey',v_invite.role_key));
  return true;
end;
$function$;

create or replace function public.is_platform_admin_identity_active(p_admin_id uuid,p_email text)
returns boolean language sql security invoker set search_path = ''
as $function$
  select exists(
    select 1 from private.platform_admin_staff s
    join private.platform_admin_credentials c on c.admin_id=s.user_id
    where s.user_id=p_admin_id and s.enabled and c.enabled
      and lower(c.email)=lower(trim(p_email))
  );
$function$;



create or replace function public.list_platform_admin_invites(p_actor_id uuid)
returns table(id uuid,email text,full_name text,role_key text,reason text,expires_at timestamptz,accepted_at timestamptz,revoked_at timestamptz,created_at timestamptz)
language sql security definer set search_path = ''
as $function$
  select i.id,i.email,i.full_name,i.role_key,i.reason,i.expires_at,i.accepted_at,i.revoked_at,i.created_at
  from private.platform_admin_invites i
  where public.has_platform_admin_permission(p_actor_id,'platform.staff.manage')
  order by i.created_at desc limit 100;
$function$;
revoke all on function public.list_platform_admin_invites(uuid) from public,anon,authenticated;
grant execute on function public.list_platform_admin_invites(uuid) to service_role;

create or replace function public.get_platform_admin_credential(p_email text)
returns table(admin_id uuid,email text,password_hash text)
language sql security definer set search_path = ''
as $function$
  select c.admin_id,c.email,c.password_hash
  from private.platform_admin_credentials c
  join private.platform_admin_staff s on s.user_id=c.admin_id and s.enabled
  where c.enabled and c.email=lower(trim(p_email))
  limit 1;
$function$;
revoke all on function public.get_platform_admin_credential(text) from public,anon,authenticated;
grant execute on function public.get_platform_admin_credential(text) to service_role;

revoke all on function public.create_platform_admin_invite(uuid,text,text,text,text) from public,anon,authenticated;
revoke all on function public.accept_platform_admin_invite(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.revoke_platform_admin_invite(uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.is_platform_admin_identity_active(uuid,text) from public,anon,authenticated;
grant execute on function public.create_platform_admin_invite(uuid,text,text,text,text) to service_role;
grant execute on function public.accept_platform_admin_invite(uuid,uuid,text,text) to service_role;
grant execute on function public.revoke_platform_admin_invite(uuid,uuid,text) to service_role;
grant execute on function public.is_platform_admin_identity_active(uuid,text) to service_role;
