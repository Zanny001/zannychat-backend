-- Attribute the initial Standard policy draft to the enabled super administrator
-- and write the required append-only policy audit event.
-- The migration is replay-safe and refuses ambiguous admin/policy matches.
BEGIN;

DO $$
DECLARE
  v_admin_id uuid;
  v_admin_count integer;
  v_rule public.live_creator_reward_rules%ROWTYPE;
BEGIN
  -- A clean local replay has no real platform-admin Auth account. Attribute the
  -- audit only when exactly one enabled super-admin also exists in auth.users.
  SELECT count(*)::integer, (array_agg(s.user_id ORDER BY s.user_id))[1]
    INTO v_admin_count, v_admin_id
  FROM private.platform_admin_staff s
  JOIN auth.users u ON u.id = s.user_id
  WHERE s.enabled = true AND s.role_key = 'super_admin';

  IF v_admin_count = 0 THEN
    RETURN;
  END IF;
  IF v_admin_count <> 1 THEN
    RAISE EXCEPTION 'ambiguous enabled super administrator';
  END IF;

  SELECT * INTO STRICT v_rule
  FROM public.live_creator_reward_rules
  WHERE currency = 'NGN'
    AND creator_share_bps = 7500
    AND clearance_hours = 48
    AND minimum_withdrawal_minor = 500000
    AND is_active = false
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  UPDATE public.live_creator_reward_rules
  SET created_by = v_admin_id
  WHERE id = v_rule.id AND created_by IS NULL;

  INSERT INTO public.live_creator_reward_rule_audit
    (admin_id, action, rule_id, creator_share_bps, clearance_hours, minimum_withdrawal_minor)
  SELECT v_admin_id, 'draft_created', v_rule.id, v_rule.creator_share_bps,
    v_rule.clearance_hours, v_rule.minimum_withdrawal_minor
  WHERE NOT EXISTS (
    SELECT 1 FROM public.live_creator_reward_rule_audit
    WHERE rule_id = v_rule.id AND action = 'draft_created'
  );
END;
$$;

COMMIT;
