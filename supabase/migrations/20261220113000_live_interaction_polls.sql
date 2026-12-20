-- LIVE audience polls are server-authoritative and independent of chat polls.
CREATE TABLE IF NOT EXISTS public.live_stream_polls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id uuid NOT NULL REFERENCES public.live_streams(id) ON DELETE CASCADE,
  creator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  question text NOT NULL CHECK (char_length(btrim(question)) BETWEEN 1 AND 180),
  options jsonb NOT NULL CHECK (
    jsonb_typeof(options) = 'array'
    AND jsonb_array_length(options) BETWEEN 2 AND 5
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  closed_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS live_stream_polls_one_active_per_stream
  ON public.live_stream_polls(stream_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS live_stream_polls_stream_created_idx
  ON public.live_stream_polls(stream_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.live_stream_poll_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  poll_id uuid NOT NULL REFERENCES public.live_stream_polls(id) ON DELETE CASCADE,
  stream_id uuid NOT NULL REFERENCES public.live_streams(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  option_index integer NOT NULL CHECK (option_index >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_stream_poll_votes_one_vote_per_user UNIQUE (poll_id, user_id)
);

CREATE INDEX IF NOT EXISTS live_stream_poll_votes_poll_idx
  ON public.live_stream_poll_votes(poll_id);

ALTER TABLE public.live_stream_polls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_stream_poll_votes ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.live_stream_polls FROM anon, authenticated;
REVOKE ALL ON public.live_stream_poll_votes FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.live_stream_polls TO service_role;
GRANT SELECT, INSERT ON public.live_stream_poll_votes TO service_role;

COMMENT ON TABLE public.live_stream_polls IS
  'LIVE room polls. Access and moderation are enforced by authenticated backend routes.';
COMMENT ON TABLE public.live_stream_poll_votes IS
  'Append-only LIVE poll votes. One vote per authenticated participant and poll.';
