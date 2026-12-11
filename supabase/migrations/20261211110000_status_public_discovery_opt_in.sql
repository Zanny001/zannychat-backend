begin;

create table if not exists public.status_discovery_preferences (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  discoverable boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.status_discovery_preferences enable row level security;
revoke all on public.status_discovery_preferences from public, anon;
grant select, insert, update, delete on public.status_discovery_preferences to authenticated;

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
