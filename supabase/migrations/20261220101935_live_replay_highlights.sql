-- Timecoded highlight markers reference existing private replay objects.
-- No additional video copies, buckets, or media-processing jobs are created.
CREATE TABLE IF NOT EXISTS public.live_replay_highlights (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  replay_id uuid NOT NULL REFERENCES public.live_stream_replays(id) ON DELETE CASCADE,
  stream_id uuid NOT NULL REFERENCES public.live_streams(id) ON DELETE CASCADE,
  creator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
  start_seconds integer NOT NULL CHECK (start_seconds >= 0),
  end_seconds integer NOT NULL CHECK (end_seconds > start_seconds),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_replay_highlights_max_60_seconds CHECK (end_seconds - start_seconds <= 60)
);

CREATE INDEX IF NOT EXISTS live_replay_highlights_creator_created_idx
  ON public.live_replay_highlights(creator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS live_replay_highlights_replay_idx
  ON public.live_replay_highlights(replay_id);

ALTER TABLE public.live_replay_highlights ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_replay_highlights FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.live_replay_highlights TO service_role;

COMMENT ON TABLE public.live_replay_highlights IS
  'Private timecoded markers into existing LIVE replays; no clip files are generated.';
