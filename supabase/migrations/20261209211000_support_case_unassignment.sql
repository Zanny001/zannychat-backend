-- Permit support leads to return a case to the unassigned queue.
drop function if exists public.update_admin_support_case(uuid,uuid,text,text,uuid,text);

create function public.update_admin_support_case(
  p_case_id uuid,
  p_actor_id uuid,
  p_status text,
  p_priority text,
  p_assigned_staff_id uuid,
  p_reason text,
  p_clear_assignee boolean default false
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
begin
  if p_reason is null or length(trim(p_reason)) < 5 or length(p_reason) > 500 then
    raise exception 'A reason of at least 5 characters is required';
  end if;
  if p_status is not null and p_status not in ('open','in_progress','waiting_on_user','resolved','closed') then
    raise exception 'Invalid support case status';
  end if;
  if p_priority is not null and p_priority not in ('low','normal','high','urgent') then
    raise exception 'Invalid support priority';
  end if;
  if p_clear_assignee and p_assigned_staff_id is not null then
    raise exception 'Cannot assign and clear a support assignee in the same update';
  end if;
  if p_assigned_staff_id is not null and not exists (
    select 1 from private.platform_admin_staff s
    where s.user_id = p_assigned_staff_id
      and s.enabled = true
      and s.role_key in ('support_agent','super_admin')
  ) then
    raise exception 'Assignee must be an enabled support agent';
  end if;

  select * into v_case
  from private.platform_support_cases c
  where c.id = p_case_id
  for update;
  if not found then return false; end if;

  update private.platform_support_cases c
  set status = coalesce(p_status,c.status),
      priority = coalesce(p_priority,c.priority),
      assigned_staff_id = case
        when p_clear_assignee then null
        when p_assigned_staff_id is not null then p_assigned_staff_id
        else c.assigned_staff_id
      end,
      updated_at = now(),
      last_activity_at = now(),
      resolved_at = case
        when coalesce(p_status,c.status)='resolved' then coalesce(c.resolved_at,now())
        when p_status in ('open','in_progress','waiting_on_user') then null
        else c.resolved_at
      end,
      closed_at = case
        when coalesce(p_status,c.status)='closed' then coalesce(c.closed_at,now())
        when p_status in ('open','in_progress','waiting_on_user','resolved') then null
        else c.closed_at
      end
  where c.id = p_case_id;

  insert into private.platform_support_events(case_id,actor_id,action,reason,metadata)
  values (
    p_case_id,p_actor_id,'case.updated',trim(p_reason),
    jsonb_build_object('status',p_status,'priority',p_priority,
      'assignedStaffId',p_assigned_staff_id,'assigneeCleared',coalesce(p_clear_assignee,false))
  );
  perform public.record_admin_audit_event(
    p_actor_id,'platform.support.case.updated','support_case',p_case_id,
    trim(p_reason),null,'success',
    jsonb_build_object('status',p_status,'priority',p_priority,
      'assignedStaffId',p_assigned_staff_id,'assigneeCleared',coalesce(p_clear_assignee,false))
  );
  return true;
end;
$function$;

revoke all on function public.update_admin_support_case(uuid,uuid,text,text,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.update_admin_support_case(uuid,uuid,text,text,uuid,text,boolean) to service_role;
