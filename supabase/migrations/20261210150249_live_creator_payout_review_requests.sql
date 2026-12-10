-- Let an authenticated creator request payout verification without uploading
-- sensitive identity data to ZannyChat. Approval remains a separate admin action.
BEGIN;

CREATE TABLE IF NOT EXISTS public.live_creator_payout_verification_request_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  request_type text NOT NULL CHECK (request_type IN ('submitted', 'resubmitted')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.live_creator_payout_verification_request_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_creator_payout_verification_request_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_creator_payout_verification_request_events TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_live_creator_payout_verification_request_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RAISE EXCEPTION 'creator payout verification request events are append-only' USING ERRCODE = '55000';
END;
$function$;

DROP TRIGGER IF EXISTS live_creator_payout_verification_request_events_append_only
  ON public.live_creator_payout_verification_request_events;
CREATE TRIGGER live_creator_payout_verification_request_events_append_only
  BEFORE UPDATE OR DELETE ON public.live_creator_payout_verification_request_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_live_creator_payout_verification_request_event_mutation();

CREATE OR REPLACE FUNCTION public.request_live_creator_payout_profile_review(
  p_creator_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_profile public.live_creator_payout_profiles%ROWTYPE;
  v_request_type text;
  v_created boolean := false;
BEGIN
  IF p_creator_id IS NULL THEN
    RAISE EXCEPTION 'creator id is required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM auth.users WHERE id = p_creator_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'creator account not found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_creator_id::text || ':payout-review-request', 0));

  SELECT * INTO v_profile
  FROM public.live_creator_payout_profiles
  WHERE creator_id = p_creator_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.live_creator_payout_profiles
      (creator_id, verification_status, payout_hold, updated_at)
    VALUES (p_creator_id, 'pending', false, now())
    RETURNING * INTO v_profile;
    v_request_type := 'submitted';
    v_created := true;
  ELSIF v_profile.verification_status IN ('unverified', 'rejected') THEN
    UPDATE public.live_creator_payout_profiles
    SET verification_status = 'pending',
        verification_provider = NULL,
        verification_reference = NULL,
        verified_at = NULL,
        updated_at = now()
    WHERE creator_id = p_creator_id
    RETURNING * INTO v_profile;
    v_request_type := 'resubmitted';
    v_created := true;
  END IF;

  IF v_created THEN
    INSERT INTO public.live_creator_payout_verification_request_events
      (creator_id, request_type)
    VALUES (p_creator_id, v_request_type);
  END IF;

  RETURN jsonb_build_object(
    'creatorId', v_profile.creator_id,
    'verificationStatus', v_profile.verification_status,
    'requestCreated', v_created,
    'payoutHold', v_profile.payout_hold,
    'updatedAt', v_profile.updated_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.prevent_live_creator_payout_verification_request_event_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.request_live_creator_payout_profile_review(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_live_creator_payout_profile_review(uuid)
  TO service_role;

COMMENT ON TABLE public.live_creator_payout_verification_request_events IS
  'Append-only audit of creator-submitted payout verification requests; contains no identity documents or national ID numbers.';

COMMIT;
