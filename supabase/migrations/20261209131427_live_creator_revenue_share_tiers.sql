-- Creator revenue-share tiers are assigned only after a documented staff review.
-- Standard is the default 75%; verified high-performing and elite tiers are 77% and 80%.
-- The earning ledger snapshots the applied tier and share at gift settlement time.
BEGIN;

-- The single active reward rule remains the standard 75% policy and continues
-- to own the existing clearance period and minimum-withdrawal settings.
ALTER TABLE public.live_creator_reward_rules
  ADD CONSTRAINT live_creator_reward_rules_standard_share_only
  CHECK (creator_share_bps = 7500);

ALTER TABLE public.live_creator_earnings_ledger
  ADD COLUMN IF NOT EXISTS creator_tier_key text,
  ADD COLUMN IF NOT EXISTS creator_share_bps integer;

-- Preserve the historic rule's actual share when a legacy ledger row exists.
UPDATE public.live_creator_earnings_ledger e
SET creator_share_bps = COALESCE(r.creator_share_bps, 7500),
    creator_tier_key = CASE
      WHEN r.creator_share_bps = 7700 THEN 'high_performing'
      WHEN r.creator_share_bps = 8000 THEN 'elite'
      WHEN r.creator_share_bps = 7500 OR r.id IS NULL THEN 'standard'
      ELSE 'legacy'
    END
FROM public.live_creator_reward_rules r
WHERE e.reward_rule_id = r.id
  AND (e.creator_share_bps IS NULL OR e.creator_tier_key IS NULL);

UPDATE public.live_creator_earnings_ledger
SET creator_share_bps = COALESCE(creator_share_bps, 7500),
    creator_tier_key = COALESCE(creator_tier_key, 'standard')
WHERE creator_share_bps IS NULL OR creator_tier_key IS NULL;

ALTER TABLE public.live_creator_earnings_ledger
  ALTER COLUMN creator_share_bps SET DEFAULT 7500,
  ALTER COLUMN creator_share_bps SET NOT NULL,
  ALTER COLUMN creator_tier_key SET DEFAULT 'standard',
  ALTER COLUMN creator_tier_key SET NOT NULL;

ALTER TABLE public.live_creator_earnings_ledger
  ADD CONSTRAINT live_creator_earnings_tier_key_check
    CHECK (creator_tier_key IN ('standard', 'high_performing', 'elite', 'legacy')),
  ADD CONSTRAINT live_creator_earnings_share_bps_check
    CHECK (creator_share_bps BETWEEN 1 AND 10000);

CREATE TABLE IF NOT EXISTS public.live_creator_reward_tier_assignments (
  creator_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
  tier_key text NOT NULL CHECK (tier_key IN ('high_performing', 'elite')),
  creator_share_bps integer NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 3 AND 120),
  assigned_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT live_creator_reward_tier_rate_check CHECK (
    (tier_key = 'high_performing' AND creator_share_bps = 7700)
    OR (tier_key = 'elite' AND creator_share_bps = 8000)
  )
);
ALTER TABLE public.live_creator_reward_tier_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_creator_reward_tier_assignments FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_creator_reward_tier_assignments TO service_role;

CREATE TABLE IF NOT EXISTS public.live_creator_reward_tier_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  admin_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('assigned', 'reset')),
  previous_tier_key text NOT NULL CHECK (previous_tier_key IN ('standard', 'high_performing', 'elite')),
  new_tier_key text NOT NULL CHECK (new_tier_key IN ('standard', 'high_performing', 'elite')),
  creator_share_bps integer NOT NULL CHECK (creator_share_bps IN (7500, 7700, 8000)),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  evidence_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.live_creator_reward_tier_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_creator_reward_tier_audit FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.live_creator_reward_tier_audit TO service_role;

CREATE OR REPLACE FUNCTION public.prevent_live_creator_reward_tier_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  RAISE EXCEPTION 'creator reward tier audit is append-only' USING ERRCODE = '55000';
END;
$function$;

DROP TRIGGER IF EXISTS live_creator_reward_tier_audit_append_only
  ON public.live_creator_reward_tier_audit;
CREATE TRIGGER live_creator_reward_tier_audit_append_only
  BEFORE UPDATE OR DELETE ON public.live_creator_reward_tier_audit
  FOR EACH ROW EXECUTE FUNCTION public.prevent_live_creator_reward_tier_audit_mutation();

CREATE OR REPLACE FUNCTION public.set_live_creator_reward_tier(
  p_admin_id uuid,
  p_creator_id uuid,
  p_tier_key text,
  p_reason text,
  p_evidence_reference text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_previous_tier text := 'standard';
  v_share_bps integer;
  v_evidence text;
  v_assignment public.live_creator_reward_tier_assignments%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL OR p_creator_id IS NULL
     OR p_tier_key IS NULL OR p_tier_key NOT IN ('standard', 'high_performing', 'elite')
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'invalid creator reward tier assignment' USING ERRCODE = '22023';
  END IF;

  v_evidence := NULLIF(btrim(p_evidence_reference), '');
  IF p_tier_key IN ('high_performing', 'elite')
     AND (v_evidence IS NULL OR length(v_evidence) NOT BETWEEN 3 AND 120
       OR v_evidence !~ '^[A-Za-z0-9._:/-]+$') THEN
    RAISE EXCEPTION 'verified reward tiers require a valid internal evidence reference' USING ERRCODE = '22023';
  END IF;
  IF p_tier_key = 'standard' AND v_evidence IS NOT NULL
     AND (length(v_evidence) > 120 OR v_evidence !~ '^[A-Za-z0-9._:/-]+$') THEN
    RAISE EXCEPTION 'invalid evidence reference' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM auth.users WHERE id = p_admin_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'admin account not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM auth.users WHERE id = p_creator_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'creator account not found' USING ERRCODE = 'P0002'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('live-creator-reward-tier:' || p_creator_id::text, 0));
  SELECT tier_key INTO v_previous_tier
  FROM public.live_creator_reward_tier_assignments
  WHERE creator_id = p_creator_id
  FOR UPDATE;
  v_previous_tier := COALESCE(v_previous_tier, 'standard');

  v_share_bps := CASE p_tier_key
    WHEN 'high_performing' THEN 7700
    WHEN 'elite' THEN 8000
    ELSE 7500
  END;

  IF p_tier_key = 'standard' THEN
    DELETE FROM public.live_creator_reward_tier_assignments WHERE creator_id = p_creator_id;
  ELSE
    INSERT INTO public.live_creator_reward_tier_assignments
      (creator_id, tier_key, creator_share_bps, reason, evidence_reference, assigned_by)
    VALUES (p_creator_id, p_tier_key, v_share_bps, btrim(p_reason), v_evidence, p_admin_id)
    ON CONFLICT (creator_id) DO UPDATE SET
      tier_key = EXCLUDED.tier_key,
      creator_share_bps = EXCLUDED.creator_share_bps,
      reason = EXCLUDED.reason,
      evidence_reference = EXCLUDED.evidence_reference,
      assigned_by = EXCLUDED.assigned_by,
      updated_at = now()
    RETURNING * INTO v_assignment;
  END IF;

  INSERT INTO public.live_creator_reward_tier_audit
    (creator_id, admin_id, action, previous_tier_key, new_tier_key,
     creator_share_bps, reason, evidence_reference)
  VALUES
    (p_creator_id, p_admin_id,
     CASE WHEN p_tier_key = 'standard' THEN 'reset' ELSE 'assigned' END,
     v_previous_tier, p_tier_key, v_share_bps, btrim(p_reason), v_evidence);

  RETURN jsonb_build_object(
    'creatorId', p_creator_id,
    'tierKey', p_tier_key,
    'creatorShareBps', v_share_bps,
    'evidenceReference', v_evidence,
    'updatedAt', now()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.apply_live_creator_reward_tier_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_tier_key text := 'standard';
  v_share_bps integer := 7500;
BEGIN
  IF NEW.entry_type <> 'earning' OR NEW.reward_rule_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT tier_key, creator_share_bps
  INTO v_tier_key, v_share_bps
  FROM public.live_creator_reward_tier_assignments
  WHERE creator_id = NEW.creator_id;

  IF NOT FOUND THEN
    v_tier_key := 'standard';
    v_share_bps := 7500;
  END IF;

  NEW.creator_tier_key := v_tier_key;
  NEW.creator_share_bps := v_share_bps;
  NEW.net_minor := FLOOR(NEW.gross_minor::numeric * v_share_bps / 10000)::bigint;
  NEW.platform_fee_minor := NEW.gross_minor - NEW.net_minor;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS live_creator_reward_tier_snapshot
  ON public.live_creator_earnings_ledger;
CREATE TRIGGER live_creator_reward_tier_snapshot
  BEFORE INSERT ON public.live_creator_earnings_ledger
  FOR EACH ROW EXECUTE FUNCTION public.apply_live_creator_reward_tier_snapshot();

REVOKE ALL ON FUNCTION public.prevent_live_creator_reward_tier_audit_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.apply_live_creator_reward_tier_snapshot()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.set_live_creator_reward_tier(uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_live_creator_reward_tier(uuid, uuid, text, text, text)
  TO service_role;

COMMIT;
