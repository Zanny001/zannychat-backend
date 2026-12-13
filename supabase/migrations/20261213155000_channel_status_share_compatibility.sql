-- Minimal compatibility schema for the already-deployed channel discovery query.
-- The larger Status verification/community-sharing migration remains separately gated.
BEGIN;

ALTER TABLE public.channel_posts
  ADD COLUMN IF NOT EXISTS status_id uuid
  REFERENCES public.status_updates(id) ON DELETE CASCADE;

CREATE UNIQUE INDEX IF NOT EXISTS channel_posts_one_status_share_idx
  ON public.channel_posts(channel_id, status_id)
  WHERE status_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS channel_posts_status_id_idx
  ON public.channel_posts(status_id)
  WHERE status_id IS NOT NULL;

COMMIT;
