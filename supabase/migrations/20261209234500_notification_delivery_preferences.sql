begin;

-- Persist per-device presentation preferences so background push delivery
-- honors the same sound, support-mute and quiet-hour controls as the app.
alter table public.push_tokens
  add column if not exists sound_enabled boolean not null default true,
  add column if not exists support_updates_enabled boolean not null default true,
  add column if not exists quiet_hours_enabled boolean not null default false,
  add column if not exists quiet_hours_start text not null default '22:00',
  add column if not exists quiet_hours_end text not null default '08:00',
  add column if not exists timezone text not null default 'UTC';

alter table public.push_tokens
  drop constraint if exists push_tokens_quiet_hours_start_format,
  drop constraint if exists push_tokens_quiet_hours_end_format,
  drop constraint if exists push_tokens_timezone_length;

alter table public.push_tokens
  add constraint push_tokens_quiet_hours_start_format
    check (quiet_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  add constraint push_tokens_quiet_hours_end_format
    check (quiet_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  add constraint push_tokens_timezone_length
    check (length(timezone) between 1 and 64);

-- Existing owner-scoped push-token RLS policies remain authoritative:
-- users can change preferences only on their own registered device tokens.
commit;
