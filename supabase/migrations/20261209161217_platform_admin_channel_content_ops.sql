-- Read-only channel inventory and audited staff review of user-submitted content reports.
create or replace function public.list_admin_channels(p_query text default null,p_limit integer default 25,p_offset integer default 0)
returns table(channel_id uuid,title text,owner_id uuid,owner_name text,owner_username text,is_private boolean,created_at timestamptz,updated_at timestamptz,subscriber_count bigint,post_count bigint,open_report_count bigint,total_count bigint)
language sql security invoker set search_path = ''
as $function$
  with subscriptions as (select s.channel_id,count(*)::bigint as subscriber_count from public.channel_subscriptions s group by s.channel_id),
  posts as (select p.channel_id,count(*)::bigint as post_count from public.channel_posts p group by p.channel_id),
  reports as (select r.channel_id,count(*)::bigint as open_report_count from public.channel_post_reports r where r.status='open' group by r.channel_id)
  select c.id,c.title,c.owner_id,owner.name,owner.username,c.is_private,c.created_at,c.updated_at,
    coalesce(subs.subscriber_count,0),coalesce(posts.post_count,0),coalesce(reports.open_report_count,0),count(*) over()::bigint
  from public.channels c join public.profiles owner on owner.id=c.owner_id
  left join subscriptions subs on subs.channel_id=c.id left join posts on posts.channel_id=c.id left join reports on reports.channel_id=c.id
  where p_query is null or c.title ilike ('%'||p_query||'%') or owner.name ilike ('%'||p_query||'%') or owner.username ilike ('%'||p_query||'%')
  order by c.updated_at desc,c.id
  limit least(greatest(coalesce(p_limit,25),1),50) offset least(greatest(coalesce(p_offset,0),0),10000);
$function$;

create or replace function public.list_admin_channel_reports(p_status text default null,p_limit integer default 25,p_offset integer default 0)
returns table(report_id uuid,channel_id uuid,channel_title text,post_id uuid,comment_id uuid,target_type text,target_author_id uuid,target_author_name text,target_author_username text,reporter_id uuid,reporter_name text,reporter_username text,reason text,details text,content_excerpt text,status text,created_at timestamptz,reviewed_by uuid,reviewed_at timestamptz,total_count bigint)
language sql security invoker set search_path = ''
as $function$
  select r.id,r.channel_id,ch.title,r.post_id,r.comment_id,case when r.comment_id is not null then 'comment' else 'post' end,
    coalesce(post.author_id,comment.user_id),coalesce(author.name,comment_author.name),coalesce(author.username,comment_author.username),
    r.reporter_id,reporter.name,reporter.username,r.reason,r.details,left(coalesce(post.body,comment.body),500),
    r.status,r.created_at,r.reviewed_by,r.reviewed_at,count(*) over()::bigint
  from public.channel_post_reports r join public.channels ch on ch.id=r.channel_id
  left join public.channel_posts post on post.id=r.post_id
  left join public.channel_post_comments comment on comment.id=r.comment_id
  left join public.profiles author on author.id=post.author_id
  left join public.profiles comment_author on comment_author.id=comment.user_id
  left join public.profiles reporter on reporter.id=r.reporter_id
  where p_status is null or r.status=p_status
  order by r.created_at desc,r.id
  limit least(greatest(coalesce(p_limit,25),1),50) offset least(greatest(coalesce(p_offset,0),0),10000);
$function$;

create or replace function public.review_admin_channel_report(p_actor_id uuid,p_report_id uuid,p_status text,p_reason text)
returns table(report_id uuid,channel_id uuid,status text,reviewed_by uuid,reviewed_at timestamptz)
language plpgsql security invoker set search_path = ''
as $function$
declare v_before public.channel_post_reports%rowtype; v_after public.channel_post_reports%rowtype;
begin
  if p_actor_id is null or p_report_id is null or p_status is null or p_status not in ('reviewed','dismissed')
     or p_reason is null or length(p_reason)<5 or length(p_reason)>500 then raise exception 'Invalid channel report review'; end if;
  select * into v_before from public.channel_post_reports r where r.id=p_report_id for update;
  if not found then raise exception 'Channel report not found'; end if;
  if v_before.status <> 'open' then raise exception 'Channel report is already closed'; end if;
  update public.channel_post_reports r set status=p_status,reviewed_by=p_actor_id,reviewed_at=now()
  where r.id=p_report_id returning * into v_after;
  perform public.record_admin_audit_event(p_actor_id,'platform.content.report.review','channel_content_report',v_after.id,p_reason,null,'success',
    jsonb_build_object('channelId',v_after.channel_id,'postId',v_after.post_id,'commentId',v_after.comment_id,'fromStatus',v_before.status,'toStatus',v_after.status));
  return query select v_after.id,v_after.channel_id,v_after.status,v_after.reviewed_by,v_after.reviewed_at;
end;
$function$;

revoke all on function public.list_admin_channels(text,integer,integer) from public,anon,authenticated;
revoke all on function public.list_admin_channel_reports(text,integer,integer) from public,anon,authenticated;
revoke all on function public.review_admin_channel_report(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.list_admin_channels(text,integer,integer) to service_role;
grant execute on function public.list_admin_channel_reports(text,integer,integer) to service_role;
grant execute on function public.review_admin_channel_report(uuid,uuid,text,text) to service_role;
