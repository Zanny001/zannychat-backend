begin;

-- "Clear history" is a reversible, account-scoped visibility change.
-- Messages and attachments remain retained for the conversation and other participants.
create table if not exists public.user_hidden_messages (
  user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  hidden_at timestamptz not null default now(),
  primary key (user_id, message_id),
  constraint user_hidden_messages_conversation_message_unique unique (user_id, conversation_id, message_id)
);

create index if not exists user_hidden_messages_conversation_idx
  on public.user_hidden_messages(user_id, conversation_id, hidden_at desc);

alter table public.user_hidden_messages enable row level security;
revoke all on public.user_hidden_messages from public, anon, authenticated, service_role;
grant select, insert, delete on public.user_hidden_messages to authenticated;
grant all on public.user_hidden_messages to service_role;

drop policy if exists "Users read their own hidden message markers" on public.user_hidden_messages;
create policy "Users read their own hidden message markers"
  on public.user_hidden_messages for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Users hide messages in their conversations" on public.user_hidden_messages;
create policy "Users hide messages in their conversations"
  on public.user_hidden_messages for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.conversation_participants cp
      where cp.conversation_id = user_hidden_messages.conversation_id
        and cp.user_id = (select auth.uid())
    )
    and exists (
      select 1 from public.messages m
      where m.id = user_hidden_messages.message_id
        and m.conversation_id = user_hidden_messages.conversation_id
    )
  );

drop policy if exists "Users restore their own hidden message markers" on public.user_hidden_messages;
create policy "Users restore their own hidden message markers"
  on public.user_hidden_messages for delete to authenticated
  using (user_id = (select auth.uid()));

-- A restrictive policy composes with the existing participant/block policies,
-- so hidden messages are omitted from every normal client SELECT path.
drop policy if exists "Users cannot read their individually hidden messages" on public.messages;
create policy "Users cannot read their individually hidden messages"
  on public.messages as restrictive for select to authenticated
  using (
    not exists (
      select 1 from public.user_hidden_messages h
      where h.user_id = (select auth.uid())
        and h.message_id = messages.id
    )
  );

-- Shared pin snapshots can contain message text, so hide them alongside their source messages.
drop policy if exists "Users cannot read pins for hidden messages" on public.pinned_messages;
create policy "Users cannot read pins for hidden messages"
  on public.pinned_messages as restrictive for select to authenticated
  using (
    not exists (
      select 1 from public.user_hidden_messages h
      where h.user_id = (select auth.uid())
        and h.message_id = pinned_messages.message_id
        and h.conversation_id = pinned_messages.conversation_id
    )
  );

create or replace function public.clear_my_conversation_history(p_conversation_id uuid)
returns integer
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_user_id uuid := (select auth.uid());
  v_hidden_count integer := 0;
begin
  if v_user_id is null or p_conversation_id is null then
    raise exception 'Sign in and choose a valid conversation';
  end if;
  if not exists (
    select 1 from public.conversation_participants cp
    where cp.conversation_id = p_conversation_id and cp.user_id = v_user_id
  ) then
    raise exception 'You are not a participant in this conversation';
  end if;

  insert into public.user_hidden_messages(user_id, conversation_id, message_id)
  select v_user_id, m.conversation_id, m.id
  from public.messages m
  where m.conversation_id = p_conversation_id
  on conflict (user_id, message_id) do nothing;

  get diagnostics v_hidden_count = row_count;
  return v_hidden_count;
end;
$function$;

create or replace function public.restore_my_conversation_history(p_conversation_id uuid)
returns integer
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_user_id uuid := (select auth.uid());
  v_restored_count integer := 0;
begin
  if v_user_id is null or p_conversation_id is null then
    raise exception 'Sign in and choose a valid conversation';
  end if;
  if not exists (
    select 1 from public.conversation_participants cp
    where cp.conversation_id = p_conversation_id and cp.user_id = v_user_id
  ) then
    raise exception 'You are not a participant in this conversation';
  end if;

  delete from public.user_hidden_messages h
  where h.user_id = v_user_id and h.conversation_id = p_conversation_id;
  get diagnostics v_restored_count = row_count;
  return v_restored_count;
end;
$function$;

create or replace function public.get_my_hidden_conversation_history_count(p_conversation_id uuid)
returns integer
language sql
stable
security invoker
set search_path = ''
as $function$
  select count(*)::integer
  from public.user_hidden_messages h
  where h.user_id = (select auth.uid())
    and h.conversation_id = p_conversation_id;
$function$;

revoke all on function public.clear_my_conversation_history(uuid) from public, anon, authenticated;
revoke all on function public.restore_my_conversation_history(uuid) from public, anon, authenticated;
revoke all on function public.get_my_hidden_conversation_history_count(uuid) from public, anon, authenticated;
grant execute on function public.clear_my_conversation_history(uuid) to authenticated;
grant execute on function public.restore_my_conversation_history(uuid) to authenticated;
grant execute on function public.get_my_hidden_conversation_history_count(uuid) to authenticated;

commit;
