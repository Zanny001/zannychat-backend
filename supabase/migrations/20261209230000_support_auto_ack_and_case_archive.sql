begin;

-- Automated acknowledgements are first-class, clearly labelled system messages.
alter table private.platform_support_messages
  drop constraint if exists platform_support_messages_author_type_check;
alter table private.platform_support_messages
  add constraint platform_support_messages_author_type_check
  check (author_type in ('user','staff','system'));
alter table private.platform_support_messages
  drop constraint if exists platform_support_messages_author_type_internal_note_check;
alter table private.platform_support_messages
  add constraint platform_support_messages_author_type_internal_note_check
  check (author_type not in ('user','system') or internal_note = false);

create table if not exists private.platform_support_case_user_state (
  case_id uuid not null references private.platform_support_cases(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  archived_at timestamptz,
  hidden_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (case_id,user_id)
);
create index if not exists platform_support_case_user_state_user_idx
  on private.platform_support_case_user_state(user_id,archived_at,updated_at desc);
alter table private.platform_support_case_user_state enable row level security;
revoke all on table private.platform_support_case_user_state from public,anon,authenticated,service_role;
grant select,insert,update,delete on table private.platform_support_case_user_state to service_role;

create or replace function public.create_support_case(p_user_id uuid,p_subject text,p_category text,p_body text)
returns table(case_id uuid,case_number bigint)
language plpgsql security invoker set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_ack text;
begin
  if p_user_id is null or p_subject is null or length(trim(p_subject)) not between 5 and 120
    or p_category not in ('account','billing','live','calls','privacy','bug','other')
    or p_body is null or length(trim(p_body)) not between 10 and 5000 then
    raise exception 'Provide a valid support subject, category and description';
  end if;

  insert into private.platform_support_cases(user_id,subject,category)
  values(p_user_id,trim(p_subject),p_category) returning * into v_case;

  insert into private.platform_support_messages(case_id,author_type,author_id,body)
  values(v_case.id,'user',p_user_id,trim(p_body));

  v_ack := format(
    'Automated acknowledgement — your request #%s has been received. A ZannyChat support officer has not reviewed it yet. You can add more details in this conversation; we will post a separate update here when a support officer responds.',
    v_case.case_number
  );
  insert into private.platform_support_messages(case_id,author_type,author_id,body,internal_note)
  values(v_case.id,'system',null,v_ack,false);

  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(v_case.id,p_user_id,'case.created',jsonb_build_object('category',p_category));
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(v_case.id,null,'case.auto_acknowledged',jsonb_build_object('channel','in_app','automated',true));

  return query select v_case.id,v_case.case_number;
end;
$function$;

create or replace function public.list_my_support_cases_v2(p_user_id uuid,p_archived boolean default false)
returns table(
  case_id uuid,case_number bigint,subject text,category text,status text,priority text,
  created_at timestamptz,updated_at timestamptz,last_activity_at timestamptz,archived_at timestamptz
)
language sql security invoker set search_path=''
as $function$
  select c.id,c.case_number,c.subject,c.category,c.status,c.priority,c.created_at,c.updated_at,c.last_activity_at,s.archived_at
  from private.platform_support_cases c
  left join private.platform_support_case_user_state s on s.case_id=c.id and s.user_id=p_user_id
  where c.user_id=p_user_id
    and s.hidden_at is null
    and ((coalesce(p_archived,false) and s.archived_at is not null)
      or (not coalesce(p_archived,false) and s.archived_at is null))
  order by c.last_activity_at desc
  limit 50;
$function$;

create or replace function public.set_my_support_case_state(p_user_id uuid,p_case_id uuid,p_action text)
returns boolean
language plpgsql security invoker set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_state private.platform_support_case_user_state%rowtype;
begin
  if p_action is null or p_action not in ('archive','unarchive','hide','restore') then
    raise exception 'Invalid support case action';
  end if;
  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;

  select * into v_state from private.platform_support_case_user_state s
  where s.case_id=p_case_id and s.user_id=p_user_id for update;

  if p_action in ('archive','hide') and v_case.status not in ('resolved','closed') then
    raise exception 'Only resolved or closed support requests can be archived or removed';
  end if;
  if p_action='hide' and (v_state.case_id is null or v_state.archived_at is null) then
    raise exception 'Archive this resolved request before removing it from the list';
  end if;

  insert into private.platform_support_case_user_state(case_id,user_id,archived_at,hidden_at,updated_at)
  values(
    p_case_id,p_user_id,
    case when p_action='archive' then now()
      when p_action='unarchive' then null
      when p_action='hide' then coalesce(v_state.archived_at,now())
      when p_action='restore' then null end,
    case when p_action='hide' then now()
      when p_action='restore' then null
      else v_state.hidden_at end,
    now()
  )
  on conflict(case_id,user_id) do update set
    archived_at=excluded.archived_at,hidden_at=excluded.hidden_at,updated_at=now();

  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'case.user_'||p_action,jsonb_build_object('scope','customer_view'));
  return true;
end;
$function$;

revoke all on function public.create_support_case(uuid,text,text,text) from public,anon,authenticated;
revoke all on function public.list_my_support_cases_v2(uuid,boolean) from public,anon,authenticated;
revoke all on function public.set_my_support_case_state(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.create_support_case(uuid,text,text,text) to service_role;
grant execute on function public.list_my_support_cases_v2(uuid,boolean) to service_role;
grant execute on function public.set_my_support_case_state(uuid,uuid,text) to service_role;


-- Private support attachments: customer uploads are scoped to their own case and account.
alter table private.platform_support_messages
  add column if not exists attachments jsonb not null default '[]'::jsonb;
alter table private.platform_support_messages
  drop constraint if exists platform_support_messages_attachments_check;
alter table private.platform_support_messages
  add constraint platform_support_messages_attachments_check
  check (
    case when jsonb_typeof(attachments)='array'
      then jsonb_array_length(attachments) <= 5
      else false
    end
  );

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values (
  'support-attachments','support-attachments',false,10485760,
  array[
    'image/jpeg','image/png','image/webp','application/pdf',
    'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain','text/csv'
  ]::text[]
)
on conflict(id) do update set
  name=excluded.name,public=false,file_size_limit=excluded.file_size_limit,
  allowed_mime_types=excluded.allowed_mime_types;

create or replace function private.can_access_support_attachment(p_case_id uuid)
returns boolean
language sql
stable
security definer
set search_path=''
as $function$
  select exists (
    select 1 from private.platform_support_cases c
    where c.id=p_case_id and c.user_id=(select auth.uid()) and c.status <> 'closed'
  );
$function$;
revoke all on function private.can_access_support_attachment(uuid) from public,anon;
grant usage on schema private to authenticated;
grant execute on function private.can_access_support_attachment(uuid) to authenticated;

drop policy if exists "Support case owners can upload support attachments" on storage.objects;
create policy "Support case owners can upload support attachments"
on storage.objects for insert to authenticated
with check (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
  and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$'

drop policy if exists "Support case owners can delete support attachments" on storage.objects;
create policy "Support case owners can delete support attachments"
on storage.objects for delete to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop function if exists public.reply_my_support_case(uuid,uuid,text);
create function public.reply_my_support_case(
  p_user_id uuid,p_case_id uuid,p_body text,p_attachments jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security invoker
set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_item jsonb;
  v_path text;
  v_mime text;
  v_size bigint;
begin
  if p_body is null or length(trim(p_body)) not between 1 and 5000 then
    raise exception 'Message must contain between 1 and 5000 characters';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments)<>'array' then
    raise exception 'Choose up to five valid attachments';
  end if;
  if jsonb_array_length(p_attachments)>5 then
    raise exception 'Choose up to five valid attachments';
  end if;

  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;
  if v_case.status='closed' then
    raise exception 'This support case is closed. Create a new case to continue';
  end if;

  for v_item in select value from jsonb_array_elements(p_attachments)
  loop
    v_path := v_item->>'path';
    v_mime := lower(v_item->>'mimeType');
    v_size := case when (v_item->>'size') ~ '^[0-9]+$' then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$')
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;

);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop function if exists public.reply_my_support_case(uuid,uuid,text);
create function public.reply_my_support_case(
  p_user_id uuid,p_case_id uuid,p_body text,p_attachments jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security invoker
set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_item jsonb;
  v_path text;
  v_mime text;
  v_size bigint;
begin
  if p_body is null or length(trim(p_body)) not between 1 and 5000 then
    raise exception 'Message must contain between 1 and 5000 characters';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments)<>'array'
    or jsonb_array_length(p_attachments)>5 then
    raise exception 'Choose up to five valid attachments';
  end if;

  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;
  if v_case.status='closed' then
    raise exception 'This support case is closed. Create a new case to continue';
  end if;

  for v_item in select value from jsonb_array_elements(p_attachments)
  loop
    v_path := v_item->>'path';
    v_mime := lower(v_item->>'mimeType');
    v_size := case when (v_item->>'size') ~ '^[0-9]+
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;

);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop function if exists public.reply_my_support_case(uuid,uuid,text);
create function public.reply_my_support_case(
  p_user_id uuid,p_case_id uuid,p_body text,p_attachments jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security invoker
set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_item jsonb;
  v_path text;
  v_mime text;
  v_size bigint;
begin
  if p_body is null or length(trim(p_body)) not between 1 and 5000 then
    raise exception 'Message must contain between 1 and 5000 characters';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments)<>'array'
    or jsonb_array_length(p_attachments)>5 then
    raise exception 'Choose up to five valid attachments';
  end if;

  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;
  if v_case.status='closed' then
    raise exception 'This support case is closed. Create a new case to continue';
  end if;

  for v_item in select value from jsonb_array_elements(p_attachments)
  loop
    v_path := v_item->>'path';
    v_mime := lower(v_item->>'mimeType');
    v_size := case when (v_item->>'size') ~ '^[0-9]+
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;

);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop function if exists public.reply_my_support_case(uuid,uuid,text);
create function public.reply_my_support_case(
  p_user_id uuid,p_case_id uuid,p_body text,p_attachments jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security invoker
set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_item jsonb;
  v_path text;
  v_mime text;
  v_size bigint;
begin
  if p_body is null or length(trim(p_body)) not between 1 and 5000 then
    raise exception 'Message must contain between 1 and 5000 characters';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments)<>'array'
    or jsonb_array_length(p_attachments)>5 then
    raise exception 'Choose up to five valid attachments';
  end if;

  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;
  if v_case.status='closed' then
    raise exception 'This support case is closed. Create a new case to continue';
  end if;

  for v_item in select value from jsonb_array_elements(p_attachments)
  loop
    v_path := v_item->>'path';
    v_mime := lower(v_item->>'mimeType');
    v_size := case when (v_item->>'size') ~ '^[0-9]+
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;

);

drop policy if exists "Support case owners can read support attachments" on storage.objects;
create policy "Support case owners can read support attachments"
on storage.objects for select to authenticated
using (
  bucket_id='support-attachments'
  and (storage.foldername(name))[2]=(select auth.uid())::text
  and private.can_access_support_attachment(((storage.foldername(name))[1])::uuid)
);

drop function if exists public.reply_my_support_case(uuid,uuid,text);
create function public.reply_my_support_case(
  p_user_id uuid,p_case_id uuid,p_body text,p_attachments jsonb default '[]'::jsonb
)
returns boolean
language plpgsql
security invoker
set search_path=''
as $function$
declare
  v_case private.platform_support_cases%rowtype;
  v_item jsonb;
  v_path text;
  v_mime text;
  v_size bigint;
begin
  if p_body is null or length(trim(p_body)) not between 1 and 5000 then
    raise exception 'Message must contain between 1 and 5000 characters';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments)<>'array'
    or jsonb_array_length(p_attachments)>5 then
    raise exception 'Choose up to five valid attachments';
  end if;

  select * into v_case from private.platform_support_cases c
  where c.id=p_case_id and c.user_id=p_user_id for update;
  if not found then return false; end if;
  if v_case.status='closed' then
    raise exception 'This support case is closed. Create a new case to continue';
  end if;

  for v_item in select value from jsonb_array_elements(p_attachments)
  loop
    v_path := v_item->>'path';
    v_mime := lower(v_item->>'mimeType');
    v_size := case when (v_item->>'size') ~ '^[0-9]+
 then (v_item->>'size')::bigint else -1 end;
    if v_path is null
      or v_path !~ ('^'||p_case_id::text||'/'||p_user_id::text||'/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}
)
      or length(coalesce(v_item->>'name','')) not between 1 and 120
      or v_mime not in (
        'image/jpeg','image/png','image/webp','application/pdf',
        'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'text/plain','text/csv'
      )
      or v_size < 1 or v_size > 10485760 then
      raise exception 'One or more support attachments are invalid';
    end if;
  end loop;

  insert into private.platform_support_messages(case_id,author_type,author_id,body,attachments)
  values(p_case_id,'user',p_user_id,trim(p_body),p_attachments);
  update private.platform_support_cases
  set status='open',resolved_at=null,updated_at=now(),last_activity_at=now()
  where id=p_case_id;
  insert into private.platform_support_events(case_id,actor_id,action,metadata)
  values(p_case_id,p_user_id,'user.replied',jsonb_build_object('attachmentCount',jsonb_array_length(p_attachments)));
  return true;
end;
$function$;

drop function if exists public.list_my_support_messages(uuid,uuid);
create function public.list_my_support_messages(p_user_id uuid,p_case_id uuid)
returns table(message_id uuid,author_type text,body text,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.body,m.created_at,m.attachments
  from private.platform_support_messages m
  join private.platform_support_cases c on c.id=m.case_id
  where c.id=p_case_id and c.user_id=p_user_id and m.internal_note=false
  order by m.created_at asc limit 200;
$function$;

drop function if exists public.list_admin_support_messages(uuid);
create function public.list_admin_support_messages(p_case_id uuid)
returns table(message_id uuid,author_type text,author_id uuid,author_name text,body text,internal_note boolean,created_at timestamptz,attachments jsonb)
language sql
security invoker
set search_path=''
as $function$
  select m.id,m.author_type,m.author_id,p.name,m.body,m.internal_note,m.created_at,m.attachments
  from private.platform_support_messages m
  left join public.profiles p on p.id=m.author_id
  where m.case_id=p_case_id
  order by m.created_at asc limit 300;
$function$;

revoke all on function public.reply_my_support_case(uuid,uuid,text,jsonb) from public,anon,authenticated;
revoke all on function public.list_my_support_messages(uuid,uuid) from public,anon,authenticated;
revoke all on function public.list_admin_support_messages(uuid) from public,anon,authenticated;
grant execute on function public.reply_my_support_case(uuid,uuid,text,jsonb) to service_role;
grant execute on function public.list_my_support_messages(uuid,uuid) to service_role;
grant execute on function public.list_admin_support_messages(uuid) to service_role;

commit;
