BEGIN;

-- The super-admin role retains top-level oversight of creator payout decisions.
INSERT INTO private.platform_admin_role_permissions (role_key, permission_key)
VALUES ('super_admin', 'finance.payouts.review')
ON CONFLICT (role_key, permission_key) DO NOTHING;

ALTER TABLE public.live_creator_payouts
  ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_reason text;

ALTER TABLE public.live_creator_payouts
  DROP CONSTRAINT IF EXISTS live_creator_payouts_review_status_check;
ALTER TABLE public.live_creator_payouts
  ADD CONSTRAINT live_creator_payouts_review_status_check
  CHECK (review_status IN ('pending', 'approved', 'rejected'));

ALTER TABLE public.live_creator_payouts
  DROP CONSTRAINT IF EXISTS live_creator_payouts_review_metadata_check;
ALTER TABLE public.live_creator_payouts
  ADD CONSTRAINT live_creator_payouts_review_metadata_check
  CHECK (
    (review_status = 'pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
    OR
    (review_status IN ('approved', 'rejected')
      AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
      AND length(trim(COALESCE(review_reason, ''))) BETWEEN 10 AND 500)
  );

CREATE INDEX IF NOT EXISTS live_creator_payouts_review_queue_idx
  ON public.live_creator_payouts(requested_at)
  WHERE status = 'requested' AND review_status = 'pending';

CREATE TABLE IF NOT EXISTS public.live_creator_payout_decision_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL REFERENCES public.live_creator_payouts(id) ON DELETE RESTRICT,
  creator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  reviewed_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 10 AND 500),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency = 'NGN'),
  provider text NOT NULL CHECK (provider = 'zannypay'),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.live_creator_payout_decision_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_creator_payout_decision_audit FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_creator_payout_decision_audit TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_live_creator_payout_decision_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RAISE EXCEPTION 'creator payout decision audit is append-only' USING ERRCODE = '55000';
END;
$function$;

DROP TRIGGER IF EXISTS live_creator_payout_decision_audit_append_only
  ON public.live_creator_payout_decision_audit;
CREATE TRIGGER live_creator_payout_decision_audit_append_only
  BEFORE UPDATE OR DELETE ON public.live_creator_payout_decision_audit
  FOR EACH ROW EXECUTE FUNCTION public.prevent_live_creator_payout_decision_audit_mutation();

CREATE OR REPLACE FUNCTION public.review_live_creator_payout_request(
  p_admin_id uuid,
  p_payout_id uuid,
  p_decision text,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_payout public.live_creator_payouts%ROWTYPE;
  v_review_status text;
  v_timestamp timestamptz := now();
  v_reason text := trim(COALESCE(p_reason, ''));
BEGIN
  IF p_admin_id IS NULL OR p_payout_id IS NULL
     OR p_decision IS NULL OR p_decision NOT IN ('approve', 'reject')
     OR length(v_reason) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid creator payout decision' USING ERRCODE = '22023';
  END IF;

  IF NOT COALESCE(public.has_platform_admin_permission(p_admin_id, 'finance.payouts.review'), false) THEN
    RAISE EXCEPTION 'payout review permission is required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_payout
  FROM public.live_creator_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'creator payout request not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_admin_id = v_payout.creator_id THEN
    RAISE EXCEPTION 'a creator cannot review their own payout request' USING ERRCODE = '42501';
  END IF;

  IF v_payout.provider <> 'zannypay' THEN
    RAISE EXCEPTION 'only ZannyPay partner payouts are eligible for this review workflow' USING ERRCODE = '22023';
  END IF;

  v_review_status := CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'rejected' END;

  IF v_payout.review_status <> 'pending' THEN
    IF v_payout.review_status = v_review_status THEN
      RETURN jsonb_build_object(
        'payoutId', v_payout.id,
        'status', v_payout.status,
        'reviewStatus', v_payout.review_status,
        'reviewedAt', v_payout.reviewed_at,
        'idempotent', true
      );
    END IF;
    RAISE EXCEPTION 'creator payout request has already been reviewed' USING ERRCODE = '23505';
  END IF;

  IF v_payout.status <> 'requested' THEN
    RAISE EXCEPTION 'creator payout request is no longer awaiting review' USING ERRCODE = '22023';
  END IF;

  IF v_review_status = 'approved' THEN
    UPDATE public.live_creator_payouts
    SET review_status = 'approved',
        reviewed_by = p_admin_id,
        reviewed_at = v_timestamp,
        review_reason = v_reason,
        updated_at = v_timestamp
    WHERE id = p_payout_id
    RETURNING * INTO v_payout;
  ELSE
    UPDATE public.live_creator_payouts
    SET review_status = 'rejected',
        reviewed_by = p_admin_id,
        reviewed_at = v_timestamp,
        review_reason = v_reason,
        status = 'cancelled',
        failure_code = 'payout_review_rejected',
        failure_message = 'Withdrawal rejected by finance review',
        completed_at = v_timestamp,
        updated_at = v_timestamp
    WHERE id = p_payout_id
    RETURNING * INTO v_payout;
  END IF;

  INSERT INTO public.live_creator_payout_decision_audit
    (payout_id, creator_id, reviewed_by, decision, reason, amount_minor, currency, provider)
  VALUES
    (v_payout.id, v_payout.creator_id, p_admin_id, v_review_status, v_reason,
     v_payout.amount_minor, v_payout.currency, v_payout.provider);

  RETURN jsonb_build_object(
    'payoutId', v_payout.id,
    'status', v_payout.status,
    'reviewStatus', v_payout.review_status,
    'reviewedAt', v_payout.reviewed_at,
    'idempotent', false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.prevent_live_creator_payout_decision_audit_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.review_live_creator_payout_request(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_live_creator_payout_request(uuid, uuid, text, text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.request_live_creator_payout(
  p_creator_id uuid,
  p_beneficiary_id uuid,
  p_amount_minor bigint,
  p_provider_reference text
) RETURNS public.live_creator_payouts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_profile public.live_creator_payout_profiles%ROWTYPE;
  v_beneficiary public.live_payout_beneficiaries%ROWTYPE;
  v_rule public.live_creator_reward_rules%ROWTYPE;
  v_payout public.live_creator_payouts%ROWTYPE;
  v_available bigint;
BEGIN
  IF p_creator_id IS NULL OR p_beneficiary_id IS NULL
     OR p_amount_minor IS NULL OR p_amount_minor <= 0
     OR p_provider_reference IS NULL OR length(p_provider_reference) NOT BETWEEN 8 AND 128 THEN
    RAISE EXCEPTION 'invalid creator payout request' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_creator_id::text || ':live-payout', 0));

  UPDATE public.live_creator_earnings_ledger
    SET status = 'available'
    WHERE creator_id = p_creator_id AND entry_type = 'earning'
      AND status = 'pending' AND available_at IS NOT NULL AND available_at <= now();

  SELECT * INTO v_profile FROM public.live_creator_payout_profiles
    WHERE creator_id = p_creator_id FOR UPDATE;
  IF NOT FOUND OR v_profile.verification_status <> 'verified' OR v_profile.payout_hold THEN
    RAISE EXCEPTION 'creator payout identity verification is required or account is on hold' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_beneficiary FROM public.live_payout_beneficiaries
    WHERE id = p_beneficiary_id AND creator_id = p_creator_id
      AND provider = 'zannypay'
      AND provider_beneficiary_token IS NOT NULL
      AND status = 'verified' AND currency = 'NGN' FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a verified ZannyPay bank beneficiary is required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_rule FROM public.live_creator_reward_rules
    WHERE is_active = true ORDER BY created_at DESC LIMIT 1 FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'creator reward policy is not configured' USING ERRCODE = 'P0001'; END IF;
  IF p_amount_minor < v_rule.minimum_withdrawal_minor THEN
    RAISE EXCEPTION 'withdrawal is below the configured minimum' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(net_minor), 0) INTO v_available
  FROM public.live_creator_earnings_ledger
  WHERE creator_id = p_creator_id AND entry_type = 'earning' AND status = 'available';

  SELECT v_available
    - COALESCE((SELECT SUM(net_minor) FROM public.live_creator_earnings_ledger
      WHERE creator_id = p_creator_id AND entry_type = 'reversal' AND status = 'reversed'), 0)
    - COALESCE((SELECT SUM(amount_minor) FROM public.live_creator_payouts
      WHERE creator_id = p_creator_id AND status IN ('requested', 'processing', 'paid')), 0)
    INTO v_available;

  IF v_available < p_amount_minor THEN
    RAISE EXCEPTION 'insufficient available creator earnings' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.live_creator_payouts
    (creator_id, beneficiary_id, amount_minor, currency, status, provider, provider_reference)
  VALUES
    (p_creator_id, p_beneficiary_id, p_amount_minor, 'NGN', 'requested', 'zannypay', p_provider_reference)
  RETURNING * INTO v_payout;

  RETURN v_payout;
END;
$function$;

REVOKE ALL ON FUNCTION public.request_live_creator_payout(uuid, uuid, bigint, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_live_creator_payout(uuid, uuid, bigint, text)
  TO service_role;

COMMIT;
