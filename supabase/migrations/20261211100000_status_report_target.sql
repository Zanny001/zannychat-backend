-- Status reports reuse the existing write-only safety reports workflow.
-- The target is nullable so existing user/message reports remain unchanged.
-- Status ownership is resolved through the reporting user's JWT/RLS in the
-- API before the service-role insert; this migration does not loosen RLS.
alter table public.reports
  add column if not exists status_id uuid
  references public.status_updates (id)
  on delete set null;

create index if not exists reports_status_id_created_at_idx
  on public.reports (status_id, created_at desc)
  where status_id is not null;

comment on column public.reports.status_id is
  'Optional Status target. The API resolves owner and visibility through the authenticated viewer RLS context before writing.';
