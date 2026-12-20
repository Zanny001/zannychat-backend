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

REVOKE ALL ON public.live_stream_polls FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.live_stream_poll_votes FROM PUBLIC, anon, authenticated;
REVOKE DELETE, TRUNCATE ON public.live_stream_polls FROM service_role;
REVOKE UPDATE, DELETE, TRUNCATE ON public.live_stream_poll_votes FROM service_role;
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
    (poll_option.ordinality - 1)::integer,
    COALESCE(option_counts.vote_count, 0),
    viewer_vote.option_index
  FROM target_poll
  CROSS JOIN LATERAL jsonb_array_elements_text(target_poll.options)
    WITH ORDINALITY AS poll_option(value, ordinality)
  LEFT JOIN option_counts ON option_counts.option_index = poll_option.ordinality - 1
  LEFT JOIN viewer_vote ON true
  ORDER BY poll_option.ordinality;
$$;

REVOKE ALL ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) TO service_role;


-- Serialize voting against poll closure so a vote cannot slip in after a poll is ended.
CREATE OR REPLACE FUNCTION public.cast_live_stream_poll_vote(
  p_poll_id uuid,
  p_user_id uuid,
  p_option_index integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  target_poll public.live_stream_polls%ROWTYPE;
BEGIN
  SELECT * INTO target_poll
  FROM public.live_stream_polls
  WHERE id = p_poll_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'POLL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF target_poll.status <> 'active' OR target_poll.ends_at <= now() THEN
    RAISE EXCEPTION 'POLL_CLOSED' USING ERRCODE = 'P0001';
  END IF;

  PERFORM 1 FROM public.live_streams
  WHERE id = target_poll.stream_id AND status = 'live'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LIVE_ENDED' USING ERRCODE = 'P1001';
  END IF;

  PERFORM 1 FROM public.live_stream_participants
  WHERE stream_id = target_poll.stream_id AND user_id = p_user_id
    AND status = 'joined' AND left_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_JOINED' USING ERRCODE = 'P1002';
  END IF;
  IF p_option_index < 0 OR p_option_index >= jsonb_array_length(target_poll.options) THEN
    RAISE EXCEPTION 'INVALID_POLL_OPTION' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.live_stream_poll_votes(poll_id, stream_id, user_id, option_index)
  VALUES (target_poll.id, target_poll.stream_id, p_user_id, p_option_index);
END;
$$;

REVOKE ALL ON FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) TO service_role;
