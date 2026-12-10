const express = require('express');
const crypto = require('node:crypto');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { isZannyPayPartnerConfigured, zannyPayPartnerRequest } = require('../utils/zannyPayPartnerClient');

const router = express.Router();
router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 12, error: 'Creator payout requests are rate-limited.' }));

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

function payoutConfigured() {
  return isZannyPayPartnerConfigured()
    && process.env.ZANNYPAY_PARTNER_API_ENABLED === 'true'
    && process.env.LIVE_PAYOUTS_ENABLED === 'true'
    && process.env.LIVE_PAYOUTS_TRANSFER_OTP_DISABLED === 'true'
    && process.env.LIVE_PAYOUTS_FEE_POLICY_CONFIGURED === 'true';
}


router.post('/verification/request', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('request_live_creator_payout_profile_review', {
      p_creator_id: req.user.id,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ error: 'Creator account not found' });
      if (error.code === '22023') return res.status(400).json({ error: 'Invalid verification request' });
      throw error;
    }
    return res.status(data?.requestCreated ? 202 : 200).json({
      reviewRequest: data,
      message: data?.verificationStatus === 'verified'
        ? 'Your creator payout verification is already approved.'
        : data?.verificationStatus === 'pending'
          ? 'Your payout verification request is pending review.'
          : 'Your payout verification status is not eligible for a new request.',
    });
  } catch (error) {
    console.error('[live-payouts] verification request failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not submit your payout verification request' });
  }
});

router.get('/eligibility', async (req, res) => {
  try {
    const [{ data: profile, error: profileError }, { data: rule, error: ruleError }] = await Promise.all([
      supabaseAdmin.from('live_creator_payout_profiles')
        .select('verification_status,payout_hold,verified_at').eq('creator_id', req.user.id).maybeSingle(),
      supabaseAdmin.from('live_creator_reward_rules')
        .select('minimum_withdrawal_minor').eq('is_active', true).maybeSingle(),
    ]);
    if (profileError) throw profileError;
    if (ruleError) throw ruleError;
    const providerConfigured = isZannyPayPartnerConfigured() && process.env.ZANNYPAY_PARTNER_API_ENABLED === 'true';
    const withdrawalsEnabled = process.env.LIVE_PAYOUTS_ENABLED === 'true';
    const transferOtpDisabled = process.env.LIVE_PAYOUTS_TRANSFER_OTP_DISABLED === 'true';
    const feePolicyConfigured = process.env.LIVE_PAYOUTS_FEE_POLICY_CONFIGURED === 'true';
    const verified = profile?.verification_status === 'verified' && profile?.payout_hold !== true;
    return res.json({
      enabled: providerConfigured && withdrawalsEnabled && transferOtpDisabled && feePolicyConfigured && verified && Boolean(rule),
      providerConfigured,
      withdrawalsEnabled,
      transferOtpDisabled,
      feePolicyConfigured,
      verificationStatus: profile?.verification_status || 'unverified',
      payoutHold: profile?.payout_hold === true,
      minimumWithdrawalMinor: rule?.minimum_withdrawal_minor || null,
      currency: 'NGN',
      reason: !providerConfigured ? 'PAYOUTS_NOT_CONFIGURED'
        : !withdrawalsEnabled ? 'PAYOUTS_NOT_ENABLED'
          : !transferOtpDisabled ? 'PAYOUT_TRANSFER_APPROVAL_REQUIRED'
          : !feePolicyConfigured ? 'PAYOUT_FEE_POLICY_REQUIRED'
            : !verified ? 'PAYOUT_KYC_REQUIRED'
          : !rule ? 'CREATOR_REWARD_POLICY_NOT_CONFIGURED' : null,
    });
  } catch (error) {
    console.error('[live-payouts] eligibility lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Payout eligibility is temporarily unavailable' });
  }
});

router.get('/banks', async (_req, res) => {
  if (!isZannyPayPartnerConfigured() || process.env.ZANNYPAY_PARTNER_API_ENABLED !== 'true') {
    return res.status(503).json({ error: 'Bank verification is not configured' });
  }
  try {
    const result = await zannyPayPartnerRequest('/partner/banks');
    return res.json({ banks: result.banks || [] });
  } catch (error) {
    console.error('[live-payouts] ZannyPay bank list lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Nigerian bank list is temporarily unavailable' });
  }
});

router.get('/beneficiaries', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_payout_beneficiaries')
      .select('id,bank_code,bank_name,account_name,account_last4,currency,status,verified_at,created_at')
      .eq('creator_id', req.user.id).order('created_at', { ascending: false }).limit(20);
    if (error) throw error;
    return res.json({ beneficiaries: data || [] });
  } catch (error) {
    console.error('[live-payouts] beneficiary lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Saved bank accounts are temporarily unavailable' });
  }
});

router.post('/beneficiaries', async (req, res) => {
  if (!isZannyPayPartnerConfigured() || process.env.ZANNYPAY_PARTNER_API_ENABLED !== 'true') {
    return res.status(503).json({ error: 'Bank verification is not configured yet' });
  }
  const { bankCode, accountNumber } = req.body || {};
  if (typeof bankCode !== 'string' || !/^\d{2,8}$/.test(bankCode)
      || typeof accountNumber !== 'string' || !/^\d{10}$/.test(accountNumber)) {
    return res.status(400).json({ error: 'Enter a valid bank and 10-digit account number' });
  }
  try {
    const result = await zannyPayPartnerRequest('/partner/beneficiaries', {
      method: 'POST',
      body: { bankCode, accountNumber },
    });
    const beneficiary = result.beneficiary;
    if (!beneficiary?.token || beneficiary.status !== 'active') {
      throw new Error('ZannyPay did not return a verified beneficiary token');
    }
    const { data, error } = await supabaseAdmin.from('live_payout_beneficiaries')
      .insert({
        creator_id: req.user.id,
        provider: 'zannypay',
        provider_beneficiary_token: beneficiary.token,
        bank_code: beneficiary.bankCode,
        bank_name: beneficiary.bankName,
        account_name: beneficiary.accountName,
        account_last4: beneficiary.accountLast4,
        currency: 'NGN',
        status: 'verified',
        verified_at: new Date().toISOString(),
      })
      .select('id,bank_code,bank_name,account_name,account_last4,currency,status,verified_at')
      .single();
    if (error) throw error;
    return res.status(201).json({ beneficiary: data });
  } catch (error) {
    console.error('[live-payouts] ZannyPay beneficiary creation failed:', error?.message || error);
    return res.status(error?.providerRejected ? 422 : 502).json({
      error: error?.providerRejected ? 'Could not verify this bank account' : 'Bank verification is temporarily unavailable',
    });
  }
});

router.delete('/beneficiaries/:beneficiaryId', async (req, res) => {
  if (!validUuid(req.params.beneficiaryId)) return res.status(400).json({ error: 'Invalid bank account id' });
  try {
    const existing = await supabaseAdmin.from('live_payout_beneficiaries')
      .select('id,provider,provider_beneficiary_token')
      .eq('id', req.params.beneficiaryId).eq('creator_id', req.user.id).maybeSingle();
    if (existing.error) throw existing.error;
    if (!existing.data) return res.status(404).json({ error: 'Bank account not found' });
    const { data, error } = await supabaseAdmin.from('live_payout_beneficiaries')
      .update({ status: 'disabled', updated_at: new Date().toISOString() })
      .eq('id', req.params.beneficiaryId).eq('creator_id', req.user.id)
      .select('id,status').maybeSingle();
    if (error) throw error;
    if (existing.data.provider === 'zannypay' && existing.data.provider_beneficiary_token) {
      try {
        await zannyPayPartnerRequest('/partner/beneficiaries/revoke', {
          method: 'POST',
          body: { beneficiaryToken: existing.data.provider_beneficiary_token },
        });
      } catch (revokeError) {
        console.error('[live-payouts] ZannyPay beneficiary revoke deferred:', revokeError?.message || revokeError);
      }
    }
    return res.json({ beneficiary: data });
  } catch (error) {
    console.error('[live-payouts] beneficiary disable failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not disable this bank account' });
  }
});

router.post('/request', async (req, res) => {
  if (!payoutConfigured()) return res.status(503).json({ error: 'Creator withdrawals are not enabled yet' });
  const { beneficiaryId, amountMinor } = req.body || {};
  if (!validUuid(beneficiaryId) || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return res.status(400).json({ error: 'Enter a valid withdrawal amount and verified bank account' });
  }

  try {
    const reference = 'ZC_PAYOUT_' + crypto.randomUUID().replace(/-/g, '');
    const { data: payout, error } = await supabaseAdmin.rpc('request_live_creator_payout', {
      p_creator_id: req.user.id,
      p_beneficiary_id: beneficiaryId,
      p_amount_minor: amountMinor,
      p_provider_reference: reference,
    });
    if (error) {
      if (error.code === '42501') return res.status(403).json({ error: error.message || 'Payout verification is required' });
      if (error.code === '22023') return res.status(400).json({ error: error.message || 'Invalid withdrawal request' });
      if (error.code === 'P0001') return res.status(409).json({ error: error.message || 'Not enough available creator earnings' });
      throw error;
    }

    try {
      const { data: beneficiary, error: beneficiaryError } = await supabaseAdmin.from('live_payout_beneficiaries')
        .select('provider,provider_beneficiary_token,status')
        .eq('id', beneficiaryId).eq('creator_id', req.user.id).single();
      if (beneficiaryError) {
        const error = new Error('Could not load the selected verified bank account');
        error.providerRejected = true;
        throw error;
      }
      if (beneficiary.provider !== 'zannypay' || beneficiary.status !== 'verified' || !beneficiary.provider_beneficiary_token) {
        const error = new Error('A verified ZannyPay beneficiary is required');
        error.providerRejected = true;
        throw error;
      }

      const { error: providerMarkError } = await supabaseAdmin.from('live_creator_payouts')
        .update({ provider: 'zannypay', updated_at: new Date().toISOString() })
        .eq('id', payout.id).eq('status', 'requested');
      if (providerMarkError) {
        await supabaseAdmin.from('live_creator_payouts')
          .update({ status: 'failed', failure_code: 'partner_provider_not_ready', failure_message: 'ZannyPay provider configuration could not be recorded', updated_at: new Date().toISOString() })
          .eq('id', payout.id).eq('status', 'requested');
        throw providerMarkError;
      }
      const transfer = await zannyPayPartnerRequest('/partner/payouts', {
        method: 'POST',
        body: {
          payoutId: payout.id,
          idempotencyKey: 'zannychat-payout-' + payout.id,
          amountKobo: amountMinor,
          currency: 'NGN',
          beneficiaryToken: beneficiary.provider_beneficiary_token,
          reason: 'ZannyChat LIVE creator earnings',
        },
      });
      const payoutStatus = transfer.status === 'completed' ? 'paid'
        : transfer.status === 'failed' ? 'failed' : 'processing';
      const timestamp = new Date().toISOString();
      const update = {
        provider: 'zannypay',
        provider_reference: transfer.reference,
        provider_transfer_code: transfer.transferCode || null,
        status: payoutStatus,
        updated_at: timestamp,
        ...(payoutStatus === 'paid' || payoutStatus === 'failed' ? { completed_at: timestamp } : {}),
        ...(payoutStatus === 'failed' ? { failure_code: transfer.failureCode || 'provider_failed', failure_message: 'ZannyPay reported a failed transfer' } : {}),
      };
      const { data: updatedPayout, error: updateError } = await supabaseAdmin.from('live_creator_payouts')
        .update(update).eq('id', payout.id).eq('status', 'requested')
        .select('id,status').maybeSingle();
      if (updateError) throw updateError;
      const current = updatedPayout || (await supabaseAdmin.from('live_creator_payouts')
        .select('id,status').eq('id', payout.id).maybeSingle()).data;
      if (payoutStatus === 'failed') {
        return res.status(502).json({ error: 'The payout provider rejected the withdrawal. Reserved earnings have been released.' });
      }
      return res.status(202).json({
        payout: { id: payout.id, amountMinor, currency: 'NGN', status: current?.status || 'requested', reference: transfer.reference },
      });
    } catch (providerError) {
      if (providerError?.providerRejected) {
        await supabaseAdmin.from('live_creator_payouts')
          .update({ provider: 'zannypay', status: 'failed', failure_message: 'ZannyPay rejected the payout request', updated_at: new Date().toISOString() })
          .eq('id', payout.id).eq('status', 'requested');
        return res.status(502).json({ error: 'The payout provider rejected the withdrawal. Reserved earnings have been released.' });
      }
      console.error('[live-payouts] ZannyPay transfer submission outcome is uncertain:', providerError?.message || providerError);
      return res.status(202).json({
        payout: { id: payout.id, amountMinor, currency: 'NGN', status: 'requested', reference, reconciliationPending: true },
      });
    }
  } catch (error) {
    console.error('[live-payouts] payout request failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not create this withdrawal request' });
  }
});

router.get('/history', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_creator_payouts')
      .select('id,beneficiary_id,amount_minor,currency,status,provider_reference,failure_code,failure_message,requested_at,completed_at,updated_at')
      .eq('creator_id', req.user.id).order('requested_at', { ascending: false }).limit(50);
    if (error) throw error;
    return res.json({ payouts: data || [] });
  } catch (error) {
    console.error('[live-payouts] payout history lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Withdrawal history is temporarily unavailable' });
  }
});

module.exports = router;
