-- Server-authoritative LIVE audience Q&A. Client access is denied; API enforces room membership and moderation.
CREATE TABLE IF NOT EXISTS public.live_stream_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id uuid NOT NULL REFERENCES public.live_streams(id) ON DELETE CASCADE,
  asker_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  question text NOT NULL CHECK (char_length(btrim(question)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered')),
  answer text CHECK (answer IS NULL OR char_length(answer) <= 1000),
  answered_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  answered_at timestamptz,
  pinned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_stream_questions_answer_state CHECK (
    (status = 'open' AND answer IS NULL AND answered_at IS NULL AND answered_by IS NULL)
    OR (status = 'answered' AND answer IS NOT NULL AND answered_at IS NOT NULL AND answered_by IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS live_stream_questions_stream_order_idx
  ON public.live_stream_questions(stream_id, pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS live_stream_questions_open_by_asker_idx
  ON public.live_stream_questions(stream_id, asker_id) WHERE status = 'open';

ALTER TABLE public.live_stream_questions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_stream_questions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.live_stream_questions TO service_role;

COMMENT ON TABLE public.live_stream_questions IS
  'LIVE room Q&A. All reads and mutations are mediated by authenticated backend routes.';
