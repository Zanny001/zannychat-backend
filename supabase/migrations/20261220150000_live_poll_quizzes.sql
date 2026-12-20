-- Add a private answer key to LIVE polls for quiz mode.
ALTER TABLE public.live_stream_polls
  ADD COLUMN kind text NOT NULL DEFAULT 'poll',
  ADD COLUMN correct_option_index integer;

ALTER TABLE public.live_stream_polls
  ADD CONSTRAINT live_stream_polls_kind_answer_check CHECK (
    (kind = 'poll' AND correct_option_index IS NULL)
    OR
    (kind = 'quiz'
      AND correct_option_index IS NOT NULL
      AND correct_option_index >= 0
      AND correct_option_index < jsonb_array_length(options))
  );

COMMENT ON COLUMN public.live_stream_polls.kind IS
  'poll shows aggregate voting only; quiz reveals the private answer key after closure.';
COMMENT ON COLUMN public.live_stream_polls.correct_option_index IS
  'Private quiz answer key. Never returned by the API while the interaction is active.';
