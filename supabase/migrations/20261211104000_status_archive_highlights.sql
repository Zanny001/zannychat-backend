-- Owner-only Status archive and private Highlights. Archived media is copied
-- into a separate private bucket before the expired live Status row is removed.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'status-archive',
  'status-archive',
  false,
  52428800,
  array['image/jpeg','image/png','image/webp','image/gif','image/heic','image/heif','video/mp4','video/quicktime']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create table if not exists private.status_archives (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  source_status_id uuid not null,
  status_text text,
  media_kind text check (media_kind in ('image','video') or media_kind is null),
  media_path text,
  source_media_path text,
  media_unavailable boolean not null default false,
  original_created_at timestamptz not null,
  original_expires_at timestamptz not null,
  archived_at timestamptz not null default now(),
  retention_expires_at timestamptz not null default (now() + interval '365 days'),
  unique (owner_id, source_status_id)
);

create index if not exists status_archives_owner_archived_idx
  on private.status_archives (owner_id, archived_at desc);

create index if not exists status_archives_retention_idx
  on private.status_archives (retention_expires_at);

create table if not exists private.status_highlights (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists status_highlights_owner_created_idx
  on private.status_highlights (owner_id, created_at desc);

create table if not exists private.status_highlight_items (
  id uuid primary key default gen_random_uuid(),
  highlight_id uuid not null references private.status_highlights(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  archive_id uuid not null references private.status_archives(id) on delete cascade,
  sort_order integer not null check (sort_order between 0 and 19),
  created_at timestamptz not null default now(),
  unique (highlight_id, archive_id),
  unique (highlight_id, sort_order)
);

alter table private.status_archives enable row level security;
alter table private.status_highlights enable row level security;
alter table private.status_highlight_items enable row level security;
revoke all on table private.status_archives, private.status_highlights, private.status_highlight_items from public, anon, authenticated;
grant all on table private.status_archives, private.status_highlights, private.status_highlight_items to service_role;
grant usage on schema private to service_role;

create or replace function public.list_expired_statuses_for_archive(p_owner_id uuid, p_limit integer default 100)
returns table (
  status_id uuid,
  status_text text,
  media_kind text,
  media_path text,
  created_at timestamptz,
  expires_at timestamptz
)
language sql
security definer
set search_path = ''
as $function$
  select s.id, s.text, s.media_kind, s.media_path, s.created_at, s.expires_at
  from public.status_updates s
  where s.user_id = p_owner_id
    and s.expires_at <= now()
    and not exists (
      select 1 from private.status_archives a
      where a.owner_id = p_owner_id and a.source_status_id = s.id
    )
  order by s.expires_at asc
  limit least(greatest(coalesce(p_limit, 100), 1), 100);
$function$;

create or replace function public.finalize_status_archive(
  p_owner_id uuid,
  p_status_id uuid,
  p_archive_media_path text,
  p_media_unavailable boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_status public.status_updates%rowtype;
  v_archive_id uuid;
begin
  select * into v_status
  from public.status_updates s
  where s.id = p_status_id and s.user_id = p_owner_id and s.expires_at <= now()
  for update;

  if not found then
    select a.id into v_archive_id
    from private.status_archives a
    where a.owner_id = p_owner_id and a.source_status_id = p_status_id;
    if v_archive_id is not null then return v_archive_id; end if;
    raise exception 'Expired Status not found for this owner' using errcode = 'P0002';
  end if;

  if v_status.media_kind is null and p_archive_media_path is not null then
    raise exception 'Text-only Status cannot have an archive media path' using errcode = '22023';
  end if;
  if v_status.media_kind is not null and p_archive_media_path is null and not coalesce(p_media_unavailable, false) then
    raise exception 'Media must be archived or explicitly marked unavailable' using errcode = '22023';
  end if;
  if p_archive_media_path is not null and not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'status-archive' and o.name = p_archive_media_path
  ) then
    raise exception 'Archived media object is missing' using errcode = '22023';
  end if;

  insert into private.status_archives (
    owner_id, source_status_id, status_text, media_kind, media_path,
    source_media_path, media_unavailable, original_created_at, original_expires_at
  ) values (
    p_owner_id, p_status_id, v_status.text, v_status.media_kind, p_archive_media_path,
    v_status.media_path, coalesce(p_media_unavailable, false), v_status.created_at, v_status.expires_at
  )
  on conflict (owner_id, source_status_id) do update
    set status_text = excluded.status_text
  returning id into v_archive_id;

  delete from public.status_updates s
  where s.id = p_status_id and s.user_id = p_owner_id;

  return v_archive_id;
end;
$function$;

create or replace function public.mark_status_archive_source_cleaned(p_owner_id uuid, p_archive_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  update private.status_archives
  set source_media_path = null
  where id = p_archive_id and owner_id = p_owner_id;
  return found;
end;
$function$;

create or replace function public.list_status_archives(p_owner_id uuid)
returns table (
  archive_id uuid,
  source_status_id uuid,
  status_text text,
  media_kind text,
  media_path text,
  source_media_path text,
  media_unavailable boolean,
  original_created_at timestamptz,
  original_expires_at timestamptz,
  archived_at timestamptz,
  retention_expires_at timestamptz
)
language sql
security definer
set search_path = ''
as $function$
  select a.id, a.source_status_id, a.status_text, a.media_kind, a.media_path,
         a.source_media_path, a.media_unavailable, a.original_created_at,
         a.original_expires_at, a.archived_at, a.retention_expires_at
  from private.status_archives a
  where a.owner_id = p_owner_id and a.retention_expires_at > now()
  order by a.archived_at desc
  limit 200;
$function$;

create or replace function public.list_expired_status_archives_for_cleanup(p_limit integer default 100)
returns table (owner_id uuid, archive_id uuid, media_path text, source_media_path text)
language sql
security definer
set search_path = ''
as $function$
  select a.owner_id, a.id, a.media_path, a.source_media_path
  from private.status_archives a
  where a.retention_expires_at <= now()
  order by a.retention_expires_at asc
  limit least(greatest(coalesce(p_limit, 100), 1), 500);
$function$;

create or replace function public.get_status_archive_media_paths(p_owner_id uuid, p_archive_id uuid)
returns table (media_path text, source_media_path text)
language sql
security definer
set search_path = ''
as $function$
  select a.media_path, a.source_media_path
  from private.status_archives a
  where a.id = p_archive_id and a.owner_id = p_owner_id;
$function$;

create or replace function public.delete_status_archive(p_owner_id uuid, p_archive_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  delete from private.status_archives a
  where a.id = p_archive_id and a.owner_id = p_owner_id;
  return found;
end;
$function$;

create or replace function public.create_status_highlight(
  p_owner_id uuid,
  p_title text,
  p_archive_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_highlight_id uuid := gen_random_uuid();
  v_ids uuid[] := coalesce(p_archive_ids, '{}'::uuid[]);
begin
  if p_owner_id is null then raise exception 'Owner is required' using errcode = '22023'; end if;
  -- Serialize per-owner Highlight creation so concurrent requests cannot exceed the cap.
  perform 1 from auth.users u where u.id = p_owner_id for update;
  if not found then raise exception 'Owner not found' using errcode = 'P0002'; end if;
  if p_title is null or char_length(btrim(p_title)) < 1 or char_length(btrim(p_title)) > 32 then
    raise exception 'Highlight title must be 1–32 characters' using errcode = '22023';
  end if;
  if cardinality(v_ids) < 1 or cardinality(v_ids) > 20 then
    raise exception 'Choose between 1 and 20 archived statuses' using errcode = '22023';
  end if;
  if cardinality(v_ids) <> (select count(distinct archive_id) from unnest(v_ids) as items(archive_id)) then
    raise exception 'Highlight items must be unique' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(v_ids) as items(archive_id)
    where not exists (
      select 1 from private.status_archives a
      where a.id = items.archive_id and a.owner_id = p_owner_id and a.retention_expires_at > now()
    )
  ) then
    raise exception 'One or more archived statuses are unavailable' using errcode = '22023';
  end if;
  if (select count(*) from private.status_highlights h where h.owner_id = p_owner_id) >= 20 then
    raise exception 'You can create at most 20 Highlights' using errcode = '22023';
  end if;

  insert into private.status_highlights (id, owner_id, title)
  values (v_highlight_id, p_owner_id, btrim(p_title));

  insert into private.status_highlight_items (highlight_id, owner_id, archive_id, sort_order)
  select v_highlight_id, p_owner_id, items.archive_id, (items.ordinality - 1)::integer
  from unnest(v_ids) with ordinality as items(archive_id, ordinality);

  return v_highlight_id;
end;
$function$;

create or replace function public.list_status_highlights(p_owner_id uuid)
returns table (highlight_id uuid, title text, created_at timestamptz, updated_at timestamptz, item_count bigint)
language sql
security definer
set search_path = ''
as $function$
  select h.id, h.title, h.created_at, h.updated_at, count(a.id)
  from private.status_highlights h
  left join private.status_highlight_items i on i.highlight_id = h.id and i.owner_id = h.owner_id
  left join private.status_archives a on a.id = i.archive_id and a.owner_id = h.owner_id
    and a.retention_expires_at > now()
  where h.owner_id = p_owner_id
  group by h.id, h.title, h.created_at, h.updated_at
  order by h.created_at desc
  limit 20;
$function$;

create or replace function public.list_status_highlight_items(p_owner_id uuid, p_highlight_id uuid)
returns table (
  archive_id uuid,
  status_text text,
  media_kind text,
  media_path text,
  media_unavailable boolean,
  original_created_at timestamptz,
  sort_order integer
)
language sql
security definer
set search_path = ''
as $function$
  select a.id, a.status_text, a.media_kind, a.media_path, a.media_unavailable,
         a.original_created_at, i.sort_order
  from private.status_highlights h
  join private.status_highlight_items i on i.highlight_id = h.id and i.owner_id = h.owner_id
  join private.status_archives a on a.id = i.archive_id and a.owner_id = h.owner_id
    and a.retention_expires_at > now()
  where h.id = p_highlight_id and h.owner_id = p_owner_id
  order by i.sort_order asc;
$function$;

create or replace function public.delete_status_highlight(p_owner_id uuid, p_highlight_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  delete from private.status_highlights h
  where h.id = p_highlight_id and h.owner_id = p_owner_id;
  return found;
end;
$function$;

revoke all on function public.list_expired_statuses_for_archive(uuid,integer) from public, anon, authenticated;
revoke all on function public.finalize_status_archive(uuid,uuid,text,boolean) from public, anon, authenticated;
revoke all on function public.mark_status_archive_source_cleaned(uuid,uuid) from public, anon, authenticated;
revoke all on function public.list_status_archives(uuid) from public, anon, authenticated;
revoke all on function public.get_status_archive_media_paths(uuid,uuid) from public, anon, authenticated;
revoke all on function public.list_expired_status_archives_for_cleanup(integer) from public, anon, authenticated;
revoke all on function public.delete_status_archive(uuid,uuid) from public, anon, authenticated;
revoke all on function public.create_status_highlight(uuid,text,uuid[]) from public, anon, authenticated;
revoke all on function public.list_status_highlights(uuid) from public, anon, authenticated;
revoke all on function public.list_status_highlight_items(uuid,uuid) from public, anon, authenticated;
revoke all on function public.delete_status_highlight(uuid,uuid) from public, anon, authenticated;

grant execute on function public.list_expired_statuses_for_archive(uuid,integer) to service_role;
grant execute on function public.finalize_status_archive(uuid,uuid,text,boolean) to service_role;
grant execute on function public.mark_status_archive_source_cleaned(uuid,uuid) to service_role;
grant execute on function public.list_status_archives(uuid) to service_role;
grant execute on function public.get_status_archive_media_paths(uuid,uuid) to service_role;
grant execute on function public.list_expired_status_archives_for_cleanup(integer) to service_role;
grant execute on function public.delete_status_archive(uuid,uuid) to service_role;
grant execute on function public.create_status_highlight(uuid,text,uuid[]) to service_role;
grant execute on function public.list_status_highlights(uuid) to service_role;
grant execute on function public.list_status_highlight_items(uuid,uuid) to service_role;
grant execute on function public.delete_status_highlight(uuid,uuid) to service_role;

comment on table private.status_archives is 'Owner-private Status archive with separate private media storage and 365-day retention.';
comment on table private.status_highlights is 'Owner-private curated Status Highlights; no public visibility until a separate explicit sharing feature is implemented.';
