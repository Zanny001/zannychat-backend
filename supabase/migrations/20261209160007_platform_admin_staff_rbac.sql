create table if not exists private.platform_admin_staff (
  user_id uuid primary key,
  role_key text not null check (role_key in ('super_admin','platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')),
  enabled boolean not null default true,
  reason text not null check (length(reason) between 5 and 500),
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists private.platform_admin_role_permissions (
  role_key text not null check (role_key in ('super_admin','platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')),
  permission_key text not null check (length(permission_key) between 3 and 120 and permission_key ~ '^[a-z0-9][a-z0-9._-]*$'),
  created_at timestamptz not null default now(),
  primary key (role_key, permission_key)
);

alter table private.platform_admin_staff enable row level security;
alter table private.platform_admin_role_permissions enable row level security;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;
revoke all on table private.platform_admin_staff, private.platform_admin_role_permissions from public, anon, authenticated, service_role;
grant select, insert, update on table private.platform_admin_staff to service_role;
grant select on table private.platform_admin_role_permissions to service_role;

insert into private.platform_admin_role_permissions (role_key, permission_key)
select 'super_admin', permission_key from unnest(array[
  'platform.overview.read','platform.health.read','platform.audit.read','platform.staff.read','platform.staff.manage',
  'people.read','creators.read','safety.read','safety.case.manage','live.rooms.read','live.reports.read','live.reports.review',
  'finance.economy.read','content.read','content.manage','calls.read','support.read','support.manage'
]) as permissions(permission_key)
on conflict do nothing;

insert into private.platform_admin_role_permissions (role_key, permission_key)
select role_key, permission_key from (values
  ('platform_operator','platform.overview.read'),('platform_operator','platform.health.read'),('platform_operator','live.rooms.read'),('platform_operator','live.reports.read'),('platform_operator','calls.read'),('platform_operator','platform.audit.read'),
  ('trust_safety','platform.overview.read'),('trust_safety','people.read'),('trust_safety','safety.read'),('trust_safety','safety.case.manage'),('trust_safety','live.rooms.read'),('trust_safety','live.reports.read'),('trust_safety','live.reports.review'),('trust_safety','platform.audit.read'),
  ('creator_operations','platform.overview.read'),('creator_operations','people.read'),('creator_operations','creators.read'),('creator_operations','live.rooms.read'),('creator_operations','platform.audit.read'),
  ('finance_analyst','platform.overview.read'),('finance_analyst','finance.economy.read'),('finance_analyst','platform.audit.read'),
  ('payout_reviewer','platform.overview.read'),('payout_reviewer','finance.economy.read'),('payout_reviewer','finance.payouts.review'),('payout_reviewer','platform.audit.read'),
  ('support_agent','platform.overview.read'),('support_agent','people.read'),('support_agent','support.read'),('support_agent','support.manage'),('support_agent','platform.audit.read'),
  ('content_moderator','platform.overview.read'),('content_moderator','content.read'),('content_moderator','content.manage'),('content_moderator','safety.read'),('content_moderator','platform.audit.read'),
  ('security_admin','platform.overview.read'),('security_admin','platform.health.read'),('security_admin','platform.audit.read'),('security_admin','platform.staff.read'),('security_admin','platform.staff.manage')
) as grants(role_key, permission_key)
on conflict do nothing;

insert into private.platform_admin_staff (user_id, role_key, enabled, reason, created_by, updated_by)
values ('9db699e7-9aab-4102-b296-981b73be0e10'::uuid,'super_admin',true,'Initial platform super-administrator provisioning','9db699e7-9aab-4102-b296-981b73be0e10'::uuid,'9db699e7-9aab-4102-b296-981b73be0e10'::uuid)
on conflict (user_id) do update set role_key='super_admin', enabled=true, updated_by=excluded.updated_by, updated_at=now();

create or replace function public.has_platform_admin_permission(p_actor_id uuid, p_permission text)
returns boolean language sql security invoker set search_path = ''
as $function$
  select exists (
    select 1 from private.platform_admin_staff s
    join private.platform_admin_role_permissions rp on rp.role_key=s.role_key
    where s.user_id=p_actor_id and s.enabled and rp.permission_key=p_permission
  );
$function$;

create or replace function public.list_platform_admin_staff(p_limit integer default 50, p_offset integer default 0)
returns table (user_id uuid, name text, username text, role_key text, enabled boolean, reason text, created_by uuid, updated_by uuid, created_at timestamptz, updated_at timestamptz)
language sql security invoker set search_path = ''
as $function$
  select s.user_id, p.name, p.username, s.role_key, s.enabled, s.reason, s.created_by, s.updated_by, s.created_at, s.updated_at
  from private.platform_admin_staff s
  left join public.profiles p on p.id=s.user_id
  order by s.created_at asc, s.user_id
  limit least(greatest(coalesce(p_limit,50),1),100)
  offset least(greatest(coalesce(p_offset,0),0),10000);
$function$;

create or replace function public.upsert_platform_admin_staff(p_actor_id uuid, p_user_id uuid, p_role_key text, p_enabled boolean, p_reason text)
returns table (user_id uuid, role_key text, enabled boolean, reason text, updated_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_before private.platform_admin_staff%rowtype; v_after private.platform_admin_staff%rowtype; v_super_count integer;
begin
  if p_actor_id is null or p_user_id is null
     or p_role_key not in ('super_admin','platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')
     or p_enabled is null or p_reason is null or length(p_reason) < 5 or length(p_reason) > 500 then
    raise exception 'Invalid platform staff update';
  end if;
  if not public.has_platform_admin_permission(p_actor_id,'platform.staff.manage') then raise exception 'Platform staff management permission required'; end if;
  select * into v_before from private.platform_admin_staff s where s.user_id=p_user_id for update;
  if found then
    if v_before.role_key='super_admin' and (p_role_key<>'super_admin' or not p_enabled) then
      select count(*) into v_super_count from private.platform_admin_staff s where s.role_key='super_admin' and s.enabled and s.user_id<>p_user_id;
      if v_super_count=0 then raise exception 'Cannot disable or demote the last enabled super administrator'; end if;
    end if;
    update private.platform_admin_staff s set role_key=p_role_key, enabled=p_enabled, reason=p_reason, updated_by=p_actor_id, updated_at=now()
    where s.user_id=p_user_id returning * into v_after;
  else
    insert into private.platform_admin_staff(user_id,role_key,enabled,reason,created_by,updated_by)
    values(p_user_id,p_role_key,p_enabled,p_reason,p_actor_id,p_actor_id) returning * into v_after;
  end if;
  perform public.record_admin_audit_event(p_actor_id,'platform.staff.permission.update','platform_staff',p_user_id,p_reason,null,'success',
    jsonb_build_object('fromRole',v_before.role_key,'toRole',v_after.role_key,'fromEnabled',v_before.enabled,'toEnabled',v_after.enabled));
  return query select v_after.user_id,v_after.role_key,v_after.enabled,v_after.reason,v_after.updated_at;
end;
$function$;

revoke all on function public.has_platform_admin_permission(uuid,text) from public, anon, authenticated;
revoke all on function public.list_platform_admin_staff(integer,integer) from public, anon, authenticated;
revoke all on function public.upsert_platform_admin_staff(uuid,uuid,text,boolean,text) from public, anon, authenticated;
grant execute on function public.has_platform_admin_permission(uuid,text) to service_role;
grant execute on function public.list_platform_admin_staff(integer,integer) to service_role;
grant execute on function public.upsert_platform_admin_staff(uuid,uuid,text,boolean,text) to service_role;
