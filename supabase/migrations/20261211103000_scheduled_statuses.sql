-- Scheduled Statuses use a private queue and a private-only service worker.
-- A placeholder status row is created with audience=only_me and scheduled_at
-- in the future. can_view_status hides it from everyone, including its owner,
-- until the worker atomically publishes the requested audience.
alter table public.status_updates
  add column if not exists scheduled_at timestamptz;

create index if not exists status_updates_scheduled_at_idx
  on public.status_updates (scheduled_at)
  where scheduled_at is not null;

-- Scheduled rows are service-managed. Clients cannot create, edit or delete
-- a future scheduled row, and even its owner cannot read it before delivery.
drop policy if exists "Authorized viewers can read active statuses" on public.status_updates;
create policy "Authorized viewers can read active statuses"
  on public.status_updates
  for select to authenticated
  using (
    expires_at > now()
    and (scheduled_at is null or scheduled_at <= now())
    and (
      user_id = (select auth.uid())
      or public.can_view_status(id, (select auth.uid()))
    )
  );

drop policy if exists "Users can publish own statuses" on public.status_updates;
create policy "Users can publish own statuses"
  on public.status_updates
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and scheduled_at is null
    and expires_at > now()
    and expires_at <= (created_at + interval '48 hours')
    and (
      (media_kind is null and media_path is null and text is not null
        and char_length(btrim(text)) between 1 and 700)
      or (media_kind = 'image' and media_path = 'pending'
        and char_length(btrim(coalesce(text, ''))) <= 700)
      or (media_kind = 'video' and media_path = 'pending'
        and char_length(btrim(coalesce(text, ''))) <= 700)
    )
  );

drop policy if exists "Users can update own media status path" on public.status_updates;
create policy "Users can update own media status path"
  on public.status_updates
  for update to authenticated
  using (user_id = (select auth.uid()) and scheduled_at is null)
  with check (
    user_id = (select auth.uid())
    and scheduled_at is null
    and expires_at > now()
    and expires_at <= (created_at + interval '48 hours')
    and (
      (media_kind = 'image'
        and media_path = (((user_id::text || '/'::text) || id::text) || '/photo.'::text || split_part(media_path, '.'::text, 2))
        and split_part(media_path, '.'::text, 2) = any (array['jpg','png','webp']))
      or (media_kind = 'video'
        and media_path = (((user_id::text || '/'::text) || id::text) || '/video.mp4'::text))
    )
  );

drop policy if exists "Users can delete own statuses" on public.status_updates;
create policy "Users can delete own statuses"
  on public.status_updates
  for delete to authenticated
  using (
    user_id = (select auth.uid())
    and (scheduled_at is null or expires_at <= now())
  );

-- Expired content is not viewable, but the owner needs its metadata/path to
-- retry private media cleanup. This policy is owner-only and expiry-scoped.
drop policy if exists "Owners can read expired own statuses for cleanup" on public.status_updates;
create policy "Owners can read expired own statuses for cleanup"
  on public.status_updates
  for select to authenticated
  using (user_id = (select auth.uid()) and expires_at <= now());

create table if not exists private.scheduled_statuses (
  id uuid primary key default gen_random_uuid(),
  status_id uuid not null unique references public.status_updates(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  scheduled_for timestamptz not null,
  target_audience text not null check (target_audience in ('contacts','selected_contacts','only_me')),
  expiry_hours integer not null check (expiry_hours in (6,12,24,48)),
  state text not null default 'pending' check (state in ('pending','published','cancelled','expired')),
  ready boolean not null default false,
  media_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  published_at timestamptz
);

create index if not exists scheduled_statuses_due_idx
  on private.scheduled_statuses (scheduled_for, created_at)
  where state = 'pending' and ready = true;

create index if not exists scheduled_statuses_owner_pending_idx
  on private.scheduled_statuses (owner_id, scheduled_for)
  where state in ('pending','expired');

create table if not exists private.scheduled_status_recipients (
  scheduled_status_id uuid not null references private.scheduled_statuses(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (scheduled_status_id, recipient_id)
);

alter table private.scheduled_statuses enable row level security;
alter table private.scheduled_status_recipients enable row level security;
revoke all on table private.scheduled_statuses, private.scheduled_status_recipients from public, anon, authenticated;
grant all on table private.scheduled_statuses, private.scheduled_status_recipients to service_role;
grant usage on schema private to service_role;

-- Keep the existing visibility contract and add a scheduled-time gate.
create or replace function public.can_view_status(p_status_id uuid, p_viewer_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(
    p_viewer_id = (select auth.uid())
    and exists (
      select 1
      from public.status_updates s
      where s.id = p_status_id
        and s.expires_at > now()
        and (s.scheduled_at is null or s.scheduled_at <= now())
        and (
          s.user_id = p_viewer_id
          or (
            s.user_id <> p_viewer_id
            and not exists (
              select 1 from public.blocked_users b
              where (b.blocker_id = s.user_id and b.blocked_id = p_viewer_id)
                 or (b.blocker_id = p_viewer_id and b.blocked_id = s.user_id)
            )
            and not exists (
              select 1 from public.status_excluded_users x
              where x.owner_id = s.user_id and x.excluded_user_id = p_viewer_id
            )
            and (
              (
                s.audience = 'contacts'
                and exists (
                  select 1
                  from public.conversation_participants mine
                  join public.conversation_participants theirs
                    on theirs.conversation_id = mine.conversation_id
                  where mine.user_id = p_viewer_id and theirs.user_id = s.user_id
                )
              )
              or (
                s.audience = 'selected_contacts'
                and exists (
                  select 1
                  from public.status_audience_recipients r
                  where r.status_id = s.id
                    and r.owner_id = s.user_id
                    and r.recipient_id = p_viewer_id
                )
              )
            )
          )
        )
    ),
    false
  );
$function$;

create or replace function public.create_scheduled_status(
  p_owner_id uuid,
  p_text text,
  p_target_audience text,
  p_media_kind text,
  p_file_extension text,
  p_expiry_hours integer,
  p_scheduled_for timestamptz,
  p_recipient_ids uuid[] default '{}'::uuid[]
)
returns table (status_id uuid, media_path text, ready boolean)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_status_id uuid := gen_random_uuid();
  v_schedule_id uuid := gen_random_uuid();
  v_recipient_ids uuid[] := coalesce(p_recipient_ids, '{}'::uuid[]);
  v_extension text := lower(btrim(coalesce(p_file_extension, '')));
  v_media_path text;
  v_ready boolean := p_media_kind is null;
begin
  if p_owner_id is null then
    raise exception 'Owner is required' using errcode = '22023';
  end if;
  if p_scheduled_for is null or p_scheduled_for < now() + interval '5 minutes'
     or p_scheduled_for > now() + interval '30 days' then
    raise exception 'Scheduled time must be between 5 minutes and 30 days from now' using errcode = '22023';
  end if;
  if p_expiry_hours is null or p_expiry_hours not in (6,12,24,48) then
    raise exception 'Expiry must be 6, 12, 24 or 48 hours' using errcode = '22023';
  end if;
  if p_target_audience is null or p_target_audience not in ('contacts','selected_contacts','only_me') then
    raise exception 'Invalid Status audience' using errcode = '22023';
  end if;
  if p_media_kind is not null and p_media_kind not in ('image','video') then
    raise exception 'Invalid Status media kind' using errcode = '22023';
  end if;
  if coalesce(char_length(btrim(p_text)),0) > 500 then
    raise exception 'Status text is limited to 500 characters' using errcode = '22023';
  end if;
  if p_media_kind is null and coalesce(char_length(btrim(p_text)),0) = 0 then
    raise exception 'A text or media payload is required' using errcode = '22023';
  end if;
  if p_media_kind = 'image' and v_extension not in ('jpg','png','webp','gif','heic','heif') then
    raise exception 'Unsupported Status image extension' using errcode = '22023';
  end if;
  if p_media_kind = 'video' and v_extension not in ('mp4','mov') then
    raise exception 'Unsupported Status video extension' using errcode = '22023';
  end if;
  if p_media_kind is null and v_extension <> '' then
    raise exception 'Text statuses cannot include a media extension' using errcode = '22023';
  end if;

  if p_target_audience = 'selected_contacts' then
    if cardinality(v_recipient_ids) < 1 or cardinality(v_recipient_ids) > 100 then
      raise exception 'Select between 1 and 100 audience contacts' using errcode = '22023';
    end if;
    if cardinality(v_recipient_ids) <> (
      select count(distinct recipient_id)
      from unnest(v_recipient_ids) as recipients(recipient_id)
    ) then
      raise exception 'Selected audience contacts must be unique' using errcode = '22023';
    end if;
    if exists (
      select 1
      from unnest(v_recipient_ids) as recipients(recipient_id)
      where recipients.recipient_id = p_owner_id
         or not exists (
           select 1
           from public.conversation_participants mine
           join public.conversation_participants theirs
             on theirs.conversation_id = mine.conversation_id
           where mine.user_id = p_owner_id and theirs.user_id = recipients.recipient_id
         )
         or exists (
           select 1 from public.blocked_users b
           where (b.blocker_id = p_owner_id and b.blocked_id = recipients.recipient_id)
              or (b.blocker_id = recipients.recipient_id and b.blocked_id = p_owner_id)
         )
         or exists (
           select 1 from public.status_excluded_users x
           where x.owner_id = p_owner_id and x.excluded_user_id = recipients.recipient_id
         )
    ) then
      raise exception 'One or more selected audience contacts are no longer eligible' using errcode = '22023';
    end if;
  elsif cardinality(v_recipient_ids) > 0 then
    raise exception 'Recipient IDs are only valid for selected-contact audiences' using errcode = '22023';
  end if;

  if (select count(*) from private.scheduled_statuses s
      where s.owner_id = p_owner_id and s.state = 'pending') >= 50 then
    raise exception 'You can have at most 50 pending scheduled statuses' using errcode = '22023';
  end if;

  if p_media_kind = 'image' then
    v_media_path := p_owner_id::text || '/' || v_status_id::text || '/photo.' || v_extension;
  elsif p_media_kind = 'video' then
    v_media_path := p_owner_id::text || '/' || v_status_id::text || '/video.' || v_extension;
  end if;

  insert into public.status_updates (
    id, user_id, text, audience, media_kind, media_path, created_at, expires_at, scheduled_at
  ) values (
    v_status_id, p_owner_id, nullif(btrim(p_text), ''), 'only_me', p_media_kind, v_media_path,
    p_scheduled_for, p_scheduled_for + make_interval(hours => p_expiry_hours), p_scheduled_for
  );

  insert into private.scheduled_statuses (
    id, status_id, owner_id, scheduled_for, target_audience, expiry_hours, ready, media_path
  ) values (
    v_schedule_id, v_status_id, p_owner_id, p_scheduled_for, p_target_audience, p_expiry_hours, v_ready, v_media_path
  );

  if p_target_audience = 'selected_contacts' then
    insert into private.scheduled_status_recipients (scheduled_status_id, recipient_id)
    select v_schedule_id, recipients.recipient_id
    from unnest(v_recipient_ids) as recipients(recipient_id);
  end if;

  return query select v_status_id, v_media_path, v_ready;
end;
$function$;

create or replace function public.confirm_scheduled_status_upload(p_owner_id uuid, p_status_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_media_path text;
begin
  select s.media_path into v_media_path
  from private.scheduled_statuses s
  join public.status_updates u on u.id = s.status_id
  where s.status_id = p_status_id
    and s.owner_id = p_owner_id
    and s.state = 'pending'
    and u.expires_at > now()
  for update of s;

  if not found or v_media_path is null then
    raise exception 'Scheduled Status upload is unavailable' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'status-media' and o.name = v_media_path
  ) then
    raise exception 'Scheduled Status media upload is incomplete' using errcode = '22023';
  end if;

  update private.scheduled_statuses
  set ready = true, updated_at = now()
  where status_id = p_status_id and owner_id = p_owner_id;
  return true;
end;
$function$;

create or replace function public.list_scheduled_statuses(p_owner_id uuid)
returns table (
  status_id uuid,
  status_text text,
  media_kind text,
  scheduled_for timestamptz,
  target_audience text,
  expiry_hours integer,
  ready boolean,
  state text,
  created_at timestamptz
)
language sql
security definer
set search_path = ''
as $function$
  select s.status_id, u.text, u.media_kind, s.scheduled_for, s.target_audience,
         s.expiry_hours, s.ready, s.state, s.created_at
  from private.scheduled_statuses s
  join public.status_updates u on u.id = s.status_id
  where s.owner_id = p_owner_id and s.state in ('pending','expired')
  order by s.scheduled_for asc, s.created_at asc
  limit 100;
$function$;

create or replace function public.cancel_scheduled_status(p_owner_id uuid, p_status_id uuid)
returns table (media_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_media_path text;
  v_state text;
begin
  select s.media_path, s.state into v_media_path, v_state
  from private.scheduled_statuses s
  where s.status_id = p_status_id and s.owner_id = p_owner_id
  for update;

  if not found or v_state not in ('pending','expired','cancelled') then
    raise exception 'Scheduled Status cannot be cancelled' using errcode = 'P0002';
  end if;

  update private.scheduled_statuses
  set state = 'cancelled', updated_at = now()
  where status_id = p_status_id and owner_id = p_owner_id;

  update public.status_updates
  set audience = 'only_me', scheduled_at = null, expires_at = now()
  where id = p_status_id and user_id = p_owner_id;

  return query select v_media_path;
end;
$function$;

create or replace function public.finalize_cancel_scheduled_status(p_owner_id uuid, p_status_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if not exists (
    select 1 from private.scheduled_statuses s
    where s.status_id = p_status_id and s.owner_id = p_owner_id and s.state = 'cancelled'
  ) then
    return false;
  end if;
  delete from public.status_updates u where u.id = p_status_id and u.user_id = p_owner_id;
  return true;
end;
$function$;

create or replace function public.deliver_due_scheduled_statuses(p_limit integer default 100)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  item private.scheduled_statuses%rowtype;
  v_delivered integer := 0;
  v_status_expiry timestamptz;
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'p_limit must be between 1 and 500' using errcode = '22023';
  end if;

  for item in
    select s.*
    from private.scheduled_statuses s
    join public.status_updates u on u.id = s.status_id
    where s.state = 'pending'
      and s.scheduled_for <= now()
      and (s.ready = true or u.expires_at <= now())
    order by s.scheduled_for, s.created_at
    for update of s skip locked
    limit p_limit
  loop
    select u.expires_at into v_status_expiry
    from public.status_updates u where u.id = item.status_id;

    if v_status_expiry is null or v_status_expiry <= now() then
      update private.scheduled_statuses
      set state = 'expired', updated_at = now()
      where id = item.id;
      update public.status_updates
      set audience = 'only_me', scheduled_at = null
      where id = item.status_id and user_id = item.owner_id;
      continue;
    end if;

    if not item.ready then
      continue;
    end if;

    if item.target_audience = 'selected_contacts' then
      insert into public.status_audience_recipients (status_id, owner_id, recipient_id)
      select item.status_id, item.owner_id, r.recipient_id
      from private.scheduled_status_recipients r
      where r.scheduled_status_id = item.id
      on conflict do nothing;
    end if;

    update public.status_updates
    set audience = item.target_audience, scheduled_at = null
    where id = item.status_id and user_id = item.owner_id
      and scheduled_at <= now() and expires_at > now();

    if found then
      update private.scheduled_statuses
      set state = 'published', published_at = now(), updated_at = now()
      where id = item.id;
      v_delivered := v_delivered + 1;
    else
      update private.scheduled_statuses
      set state = 'expired', updated_at = now()
      where id = item.id;
    end if;
  end loop;

  return v_delivered;
end;
$function$;

revoke all on function public.create_scheduled_status(uuid,text,text,text,text,integer,timestamptz,uuid[]) from public, anon, authenticated;
revoke all on function public.confirm_scheduled_status_upload(uuid,uuid) from public, anon, authenticated;
revoke all on function public.list_scheduled_statuses(uuid) from public, anon, authenticated;
revoke all on function public.cancel_scheduled_status(uuid,uuid) from public, anon, authenticated;
revoke all on function public.finalize_cancel_scheduled_status(uuid,uuid) from public, anon, authenticated;
revoke all on function public.deliver_due_scheduled_statuses(integer) from public, anon, authenticated;

grant execute on function public.create_scheduled_status(uuid,text,text,text,text,integer,timestamptz,uuid[]) to service_role;
grant execute on function public.confirm_scheduled_status_upload(uuid,uuid) to service_role;
grant execute on function public.list_scheduled_statuses(uuid) to service_role;
grant execute on function public.cancel_scheduled_status(uuid,uuid) to service_role;
grant execute on function public.finalize_cancel_scheduled_status(uuid,uuid) to service_role;
grant execute on function public.deliver_due_scheduled_statuses(integer) to service_role;

comment on function public.deliver_due_scheduled_statuses(integer) is
  'Idempotent SKIP LOCKED worker that publishes due, ready scheduled Status rows after the scheduled visibility gate.';
