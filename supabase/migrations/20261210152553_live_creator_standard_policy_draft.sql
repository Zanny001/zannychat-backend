-- Records the approved Standard creator policy draft without activating it.
-- Amounts are stored in minor currency units: NGN 500,000 kobo = NGN 5,000.
-- This migration is idempotent and deliberately leaves every rule inactive.
BEGIN;

INSERT INTO public.live_creator_reward_rules
  (currency, creator_share_bps, clearance_hours, minimum_withdrawal_minor, is_active, created_by)
SELECT 'NGN', 7500, 48, 500000, false, NULL
WHERE NOT EXISTS (
  SELECT 1
  FROM public.live_creator_reward_rules
  WHERE currency = 'NGN'
    AND creator_share_bps = 7500
    AND clearance_hours = 48
    AND minimum_withdrawal_minor = 500000
    AND is_active = false
);

COMMIT;
