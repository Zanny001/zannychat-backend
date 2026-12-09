alter table private.platform_support_cases add column if not exists first_staff_response_at timestamptz;
create or replace function public.add_admin_support_message(p_case_id uuid,p_actor_id uuid,p_body text,p_internal_note boolean default false)
returns uuid language plpgsql security invoker set search_path=''
as $function$
declare v_message_id uuid; v_case private.platform_support_cases%rowtype;
begin
 if p_body is null or length(trim(p_body)) not between 1 and 5000 then raise exception 'Message must contain between 1 and 5000 characters'; end if;
 select * into v_case from private.platform_support_cases c where c.id=p_case_id for update;
 if not found then raise exception 'Support case not found'; end if;
 if not coalesce(p_internal_note,false) and v_case.status='closed' then raise exception 'Cannot send a public reply to a closed case'; end if;
 insert into private.platform_support_messages(case_id,author_type,author_id,body,internal_note) values(p_case_id,'staff',p_actor_id,trim(p_body),coalesce(p_internal_note,false)) returning id into v_message_id;
 update private.platform_support_cases set updated_at=now(),last_activity_at=now(),
 status=case when coalesce(p_internal_note,false) then status else 'waiting_on_user' end,
 first_staff_response_at=case when coalesce(p_internal_note,false) then first_staff_response_at else coalesce(first_staff_response_at,now()) end where id=p_case_id;
 insert into private.platform_support_events(case_id,actor_id,action,metadata) values(p_case_id,p_actor_id,case when coalesce(p_internal_note,false) then 'staff.note_added' else 'staff.replied' end,jsonb_build_object('internalNote',coalesce(p_internal_note,false)));
 perform public.record_admin_audit_event(p_actor_id,case when coalesce(p_internal_note,false) then 'platform.support.note.added' else 'platform.support.reply.sent' end,'support_case',p_case_id,null,null,'success',jsonb_build_object('internalNote',coalesce(p_internal_note,false)));
 return v_message_id;
end;$function$;
create or replace function public.list_admin_support_metrics(p_days integer default 7)
returns table(cases_created bigint,open_backlog bigint,urgent_backlog bigint,unassigned_backlog bigint,cases_resolved bigint,median_first_response_minutes numeric,median_resolution_minutes numeric)
language sql security invoker set search_path=''
as $function$
 with all_cases as (select c.* from private.platform_support_cases c),
 recent as (select * from all_cases where created_at>=now()-make_interval(days=>least(greatest(coalesce(p_days,7),1),30)))
 select (select count(*)::bigint from recent),
 (select count(*)::bigint from all_cases where status not in ('resolved','closed')),
 (select count(*)::bigint from all_cases where priority='urgent' and status not in ('resolved','closed')),
 (select count(*)::bigint from all_cases where assigned_staff_id is null and status not in ('resolved','closed')),
 (select count(*)::bigint from all_cases where resolved_at>=now()-make_interval(days=>least(greatest(coalesce(p_days,7),1),30))),
 (select percentile_cont(0.5) within group (order by extract(epoch from (first_staff_response_at-created_at))/60)::numeric from recent where first_staff_response_at is not null),
 (select percentile_cont(0.5) within group (order by extract(epoch from (resolved_at-created_at))/60)::numeric from recent where resolved_at is not null);
$function$;
revoke all on function public.add_admin_support_message(uuid,uuid,text,boolean) from public,anon,authenticated;
revoke all on function public.list_admin_support_metrics(integer) from public,anon,authenticated;
grant execute on function public.add_admin_support_message(uuid,uuid,text,boolean) to service_role;
grant execute on function public.list_admin_support_metrics(integer) to service_role;
