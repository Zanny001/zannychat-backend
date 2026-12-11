-- Private-to-owner custom Status audience circles. Circle membership is
-- never itself a visibility grant: publishing still snapshots members into
-- status_audience_recipients and can_view_status remains the final gate.
create table if not exists public.status_audience_circles (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint status_audience_circles_id_owner_key unique (id, owner_id)
);

create unique index if not exists status_audience_circles_owner_name_key
  on public.status_audience_circles (owner_id, lower(btrim(name)));

create table if not exists public.status_audience_circle_members (
  circle_id uuid not null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  member_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (circle_id, member_id),
  constraint status_audience_circle_members_owner_not_member check (owner_id <> member_id),
  constraint status_audience_circle_members_circle_owner_fkey
    foreign key (circle_id, owner_id)
    references public.status_audience_circles (id, owner_id)
    on delete cascade
);

create index if not exists status_audience_circle_members_owner_circle_idx
  on public.status_audience_circle_members (owner_id, circle_id);

alter table public.status_audience_circles enable row level security;
alter table public.status_audience_circle_members enable row level security;

revoke all on table public.status_audience_circles, public.status_audience_circle_members from public, anon;
grant select, insert, update, delete on table public.status_audience_circles to authenticated;
grant select, insert, update, delete on table public.status_audience_circle_members to authenticated;

drop policy if exists "Owners manage their own status audience circles" on public.status_audience_circles;
create policy "Owners manage their own status audience circles"
  on public.status_audience_circles
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists "Owners read their own status audience circle members" on public.status_audience_circle_members;
create policy "Owners read their own status audience circle members"
  on public.status_audience_circle_members
  for select to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists "Owners manage eligible status audience circle members" on public.status_audience_circle_members;
create policy "Owners manage eligible status audience circle members"
  on public.status_audience_circle_members
  for all to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and member_id <> (select auth.uid())
    and exists (
      select 1
      from public.conversation_participants mine
      join public.conversation_participants theirs
        on theirs.conversation_id = mine.conversation_id
      where mine.user_id = (select auth.uid())
        and theirs.user_id = status_audience_circle_members.member_id
    )
    and not exists (
      select 1 from public.blocked_users b
      where (b.blocker_id = (select auth.uid()) and b.blocked_id = status_audience_circle_members.member_id)
         or (b.blocker_id = status_audience_circle_members.member_id and b.blocked_id = (select auth.uid()))
    )
  );

create or replace function public.replace_status_audience_circle_members(
  p_circle_id uuid,
  p_member_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_owner uuid := auth.uid();
  v_ids uuid[] := coalesce(p_member_ids, '{}'::uuid[]);
  v_count integer;
begin
  if v_owner is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_circle_id is null or not exists (
    select 1 from public.status_audience_circles c
    where c.id = p_circle_id and c.owner_id = v_owner
  ) then
    raise exception 'Status audience circle not found' using errcode = 'P0002';
  end if;
  if cardinality(v_ids) > 100 then
    raise exception 'A status audience circle can contain at most 100 members' using errcode = '22023';
  end if;
  if cardinality(v_ids) <> (select count(distinct member_id) from unnest(v_ids) as members(member_id)) then
    raise exception 'Circle members must be unique' using errcode = '22023';
  end if;
  if exists (
    select 1 from unnest(v_ids) as candidate(member_id)
    where candidate.member_id = v_owner
       or not exists (
         select 1
         from public.conversation_participants mine
         join public.conversation_participants theirs
           on theirs.conversation_id = mine.conversation_id
         where mine.user_id = v_owner and theirs.user_id = candidate.member_id
       )
       or exists (
         select 1 from public.blocked_users b
         where (b.blocker_id = v_owner and b.blocked_id = candidate.member_id)
            or (b.blocker_id = candidate.member_id and b.blocked_id = v_owner)
       )
  ) then
    raise exception 'Every circle member must be an eligible contact' using errcode = '22023';
  end if;

  delete from public.status_audience_circle_members m
  where m.circle_id = p_circle_id and m.owner_id = v_owner;

  insert into public.status_audience_circle_members (circle_id, owner_id, member_id)
  select p_circle_id, v_owner, candidate.member_id
  from unnest(v_ids) as candidate(member_id);

  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

revoke all on function public.replace_status_audience_circle_members(uuid, uuid[]) from public, anon;
grant execute on function public.replace_status_audience_circle_members(uuid, uuid[]) to authenticated;

comment on table public.status_audience_circles is
  'Owner-only reusable named groups for composing selected-contact Status audiences.';
comment on table public.status_audience_circle_members is
  'Owner-only membership; members are expanded into per-status recipients at publish time.';
