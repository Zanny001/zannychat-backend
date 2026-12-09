create or replace function public.upsert_platform_admin_staff(
  p_actor_id uuid, p_user_id uuid, p_role_key text, p_enabled boolean, p_reason text
)
returns table (user_id uuid, role_key text, enabled boolean, reason text, updated_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_before private.platform_admin_staff%rowtype; v_after private.platform_admin_staff%rowtype; v_super_count integer; v_actor_is_super boolean;
begin
  if p_actor_id is null or p_user_id is null
     or p_role_key is null or p_role_key not in ('super_admin','platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin')
     or p_enabled is null or p_reason is null or length(p_reason) < 5 or length(p_reason) > 500 then
    raise exception 'Invalid platform staff update';
  end if;
  if not public.has_platform_admin_permission(p_actor_id, 'platform.staff.manage') then
    raise exception 'Platform staff management permission required';
  end if;
  if not exists (select 1 from public.profiles p where p.id = p_user_id) then
    raise exception 'Staff target must be an existing platform profile';
  end if;
  select exists(select 1 from private.platform_admin_staff s where s.user_id=p_actor_id and s.role_key='super_admin' and s.enabled)
    into v_actor_is_super;
  select * into v_before from private.platform_admin_staff s where s.user_id = p_user_id for update;
  if (p_role_key = 'super_admin' or (found and v_before.role_key = 'super_admin')) and not v_actor_is_super then
    raise exception 'Only an enabled super administrator may grant or change a super administrator role';
  end if;
  if found then
    if v_before.role_key = 'super_admin' and (p_role_key <> 'super_admin' or not p_enabled) then
      select count(*) into v_super_count from private.platform_admin_staff s
      where s.role_key='super_admin' and s.enabled and s.user_id <> p_user_id;
      if v_super_count = 0 then raise exception 'Cannot disable or demote the last enabled super administrator'; end if;
    end if;
    update private.platform_admin_staff s
    set role_key=p_role_key, enabled=p_enabled, reason=p_reason, updated_by=p_actor_id, updated_at=now()
    where s.user_id=p_user_id returning * into v_after;
  else
    insert into private.platform_admin_staff (user_id,role_key,enabled,reason,created_by,updated_by)
    values (p_user_id,p_role_key,p_enabled,p_reason,p_actor_id,p_actor_id)
    returning * into v_after;
  end if;
  perform public.record_admin_audit_event(
    p_actor_id, 'platform.staff.permission.update', 'platform_staff', p_user_id, p_reason, null, 'success',
    jsonb_build_object('fromRole',v_before.role_key,'toRole',v_after.role_key,'fromEnabled',v_before.enabled,'toEnabled',v_after.enabled)
  );
  return query select v_after.user_id,v_after.role_key,v_after.enabled,v_after.reason,v_after.updated_at;
end;
$function$;
revoke all on function public.upsert_platform_admin_staff(uuid,uuid,text,boolean,text) from public, anon, authenticated;
grant execute on function public.upsert_platform_admin_staff(uuid,uuid,text,boolean,text) to service_role;
