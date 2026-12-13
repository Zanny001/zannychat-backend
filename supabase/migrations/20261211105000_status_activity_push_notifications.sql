begin;

-- Status activity notifications are independent of chat and support alerts.
-- These per-device preferences are enforced by the server-side push sender.
alter table public.push_tokens
  add column if not exists status_replies_enabled boolean not null default true,
  add column if not exists status_reactions_enabled boolean not null default true;

create or replace function public.notify_status_activity()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  backend_url text;
  webhook_secret text;
  activity_type text;
  actor_id uuid;
begin
  backend_url := nullif(current_setting('app.backend_url', true), '');
  webhook_secret := nullif(current_setting('app.webhook_secret', true), '');

  if backend_url is null or webhook_secret is null then
    return new;
  end if;
  if backend_url !~ '^https?://' then
    return new;
  end if;

  if tg_table_name = 'status_replies' then
    activity_type := 'status_reply';
    actor_id := new.sender_id;
  elsif tg_table_name = 'status_reactions' then
    activity_type := 'status_reaction';
    actor_id := new.viewer_id;
  else
    return new;
  end if;

  if new.status_id is null or actor_id is null then
    return new;
  end if;

  perform net.http_post(
    url := rtrim(backend_url, '/') || '/webhooks/status-activity',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || webhook_secret
    ),
    body := jsonb_build_object(
      'activityType', activity_type,
      'statusId', new.status_id,
      'actorId', actor_id
    )
  );
  return new;
end;
$function$;

drop trigger if exists on_status_reply_created on public.status_replies;
create trigger on_status_reply_created
  after insert on public.status_replies
  for each row execute function public.notify_status_activity();

drop trigger if exists on_status_reaction_created on public.status_reactions;
create trigger on_status_reaction_created
  after insert on public.status_reactions
  for each row execute function public.notify_status_activity();

revoke all on function public.notify_status_activity() from public, anon, authenticated;

comment on function public.notify_status_activity() is
  'Dispatches a minimal, secret-authenticated Status activity webhook after a new reply or first reaction. Backend revalidates viewer visibility before push delivery.';

commit;
