begin;

create table if not exists public.status_discovery_preferences (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  discoverable boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.status_discovery_preferences enable row level security;
revoke all on public.status_discovery_preferences from public, anon;
grant select, insert, update, delete on public.status_discovery_preferences to authenticated, service_role;

drop policy if exists "Owners manage their Status discovery preference" on public.status_discovery_preferences;
create policy "Owners manage their Status discovery preference"
  on public.status_discovery_preferences for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

alter table public.status_updates drop constraint if exists status_updates_audience_check;
alter table public.status_updates add constraint status_updates_audience_check
  check (audience in ('contacts', 'only_me', 'selected_contacts', 'public'));

create index if not exists status_updates_public_feed_idx
  on public.status_updates (created_at desc, id desc)
  where audience = 'public';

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
              or (
                s.audience = 'public'
                and exists (
                  select 1
                  from public.status_discovery_preferences d
                  where d.user_id = s.user_id
                    and d.discoverable = true
                )
              )
            )
          )
        )
    ),
    false
  );
$function$;

create or replace function public.create_status_update(
  p_text text,
  p_audience text,
  p_media_kind text,
  p_expiry_hours integer
)
returns public.status_updates
language plpgsql
set search_path = ''
as $function$
declare
  v_user uuid := auth.uid();
  v_created timestamptz := pg_catalog.now();
  v_row public.status_updates%rowtype;
  v_hours integer := coalesce(p_expiry_hours, 24);
  v_text text := nullif(pg_catalog.btrim(coalesce(p_text, '')), '');
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if v_hours not in (6, 12, 24, 48) then
    raise exception 'Invalid status expiry. Choose 6, 12, 24 or 48 hours.' using errcode = '22023';
  end if;
  if coalesce(p_audience, '') not in ('contacts', 'selected_contacts', 'only_me', 'public') then
    raise exception 'Invalid status audience.' using errcode = '22023';
  end if;
  if p_media_kind is not null and p_media_kind not in ('image', 'video') then
    raise exception 'Invalid status media type.' using errcode = '22023';
  end if;
  if p_media_kind is null and v_text is null then
    raise exception 'Write a status before publishing.' using errcode = '22023';
  end if;
  if pg_catalog.char_length(coalesce(v_text, '')) > 700 then
    raise exception 'Status text is too long.' using errcode = '22023';
  end if;

  insert into public.status_updates (
    user_id, text, audience, media_kind, media_path, created_at, expires_at
  ) values (
    v_user, v_text, p_audience, p_media_kind,
    case when p_media_kind is null then null else 'pending' end,
    v_created, v_created + pg_catalog.make_interval(hours => v_hours)
  )
  returning * into v_row;
  return v_row;
end;
$function$;

revoke all on function public.create_status_update(text, text, text, integer) from public, anon;
grant execute on function public.create_status_update(text, text, text, integer) to authenticated;

create or replace function public.enforce_public_status_discovery_opt_in()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.audience = 'public' and not exists (
    select 1
    from public.status_discovery_preferences d
    where d.user_id = new.user_id
      and d.discoverable = true
  ) then
    raise exception 'Enable public Status discovery before publishing publicly'
      using errcode = '42501';
  end if;
  return new;
end;
$function$;

drop trigger if exists enforce_public_status_discovery_opt_in on public.status_updates;
create trigger enforce_public_status_discovery_opt_in
  before insert or update of audience on public.status_updates
  for each row execute function public.enforce_public_status_discovery_opt_in();

revoke all on function public.enforce_public_status_discovery_opt_in() from public, anon, authenticated;
comment on table public.status_discovery_preferences is
  'Explicit owner opt-in for public Status discovery; disabled by default and checked by the canonical Status visibility function.';
comment on function public.enforce_public_status_discovery_opt_in() is
  'Prevents publishing a public Status unless the owner has explicitly enabled public Status discovery.';

commit;
