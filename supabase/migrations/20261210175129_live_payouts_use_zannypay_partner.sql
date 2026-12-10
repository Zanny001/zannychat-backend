BEGIN;

-- ZannyPay owns the Paystack recipient token. ZannyChat stores only the
-- opaque, partner-scoped beneficiary token returned by ZannyPay.
ALTER TABLE public.live_payout_beneficiaries
  ALTER COLUMN provider_recipient_code DROP NOT NULL;
ALTER TABLE public.live_payout_beneficiaries
  ADD COLUMN IF NOT EXISTS provider_beneficiary_token text;
ALTER TABLE public.live_payout_beneficiaries
  DROP CONSTRAINT IF EXISTS live_payout_beneficiaries_provider_check;
ALTER TABLE public.live_payout_beneficiaries
  ADD CONSTRAINT live_payout_beneficiaries_provider_check
  CHECK (provider IN ('paystack', 'zannypay'));
CREATE UNIQUE INDEX IF NOT EXISTS live_payout_beneficiaries_partner_token_idx
  ON public.live_payout_beneficiaries(provider_beneficiary_token)
  WHERE provider_beneficiary_token IS NOT NULL;

ALTER TABLE public.live_creator_payouts
  DROP CONSTRAINT IF EXISTS live_creator_payouts_provider_check;
ALTER TABLE public.live_creator_payouts
  ADD CONSTRAINT live_creator_payouts_provider_check
  CHECK (provider IN ('paystack', 'zannypay'));

COMMENT ON COLUMN public.live_payout_beneficiaries.provider_beneficiary_token IS
  'Opaque single-partner token owned by ZannyPay; the raw bank account number and Paystack recipient code are never stored in ZannyChat.';

COMMIT;
