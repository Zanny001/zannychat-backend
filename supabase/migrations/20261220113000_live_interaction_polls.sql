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


-- Aggregate results inside Postgres so large rooms are never truncated by API row limits.
CREATE OR REPLACE FUNCTION public.get_live_stream_poll_results(
  p_poll_id uuid,
  p_viewer_id uuid
)
RETURNS TABLE(option_index integer, vote_count bigint, viewer_option integer)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH target_poll AS (
    SELECT id, options
    FROM public.live_stream_polls
    WHERE id = p_poll_id
  ),
  option_counts AS (
    SELECT v.option_index, COUNT(*)::bigint AS vote_count
    FROM public.live_stream_poll_votes v
    WHERE v.poll_id = p_poll_id
    GROUP BY v.option_index
  ),
  viewer_vote AS (
    SELECT v.option_index
    FROM public.live_stream_poll_votes v
    WHERE v.poll_id = p_poll_id AND v.user_id = p_viewer_id
    LIMIT 1
  )
  SELECT
    (option.ordinality - 1)::integer,
    COALESCE(option_counts.vote_count, 0),
    viewer_vote.option_index
  FROM target_poll
  CROSS JOIN LATERAL jsonb_array_elements_text(target_poll.options)
    WITH ORDINALITY AS option(value, ordinality)
  LEFT JOIN option_counts ON option_counts.option_index = option.ordinality - 1
  LEFT JOIN viewer_vote ON true
  ORDER BY option.ordinality;
$$;

REVOKE ALL ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) TO service_role;
