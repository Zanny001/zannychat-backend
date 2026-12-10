const { supabaseAdmin } = require('../config/supabaseAdmin');
const { isZannyPayPartnerConfigured, zannyPayPartnerRequest } = require('../utils/zannyPayPartnerClient');

async function updatePayout(db, payoutId, patch) {
  const { data, error } = await db.from('live_creator_payouts')
    .update(patch)
    .eq('id', payoutId)
    .eq('status', 'requested')
    .eq('review_status', 'approved')
    .select('id,status,provider_reference')
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function submitApprovedCreatorPayout(payoutId, {
  db = supabaseAdmin,
  partnerRequest = zannyPayPartnerRequest,
  now = () => new Date(),
} = {}) {
  if (!db) throw new Error('Creator payout database is unavailable');
  const { data: payout, error: payoutError } = await db.from('live_creator_payouts')
    .select('id,creator_id,beneficiary_id,amount_minor,currency,status,provider,provider_reference,review_status')
    .eq('id', payoutId)
    .maybeSingle();
  if (payoutError) throw payoutError;
  if (!payout) {
    const error = new Error('Creator payout request was not found');
    error.statusCode = 404;
    throw error;
  }
  if (payout.review_status !== 'approved') {
    return { payoutId: payout.id, status: payout.status, reviewStatus: payout.review_status, submitted: false };
  }
  if (payout.status !== 'requested') {
    return { payoutId: payout.id, status: payout.status, reviewStatus: payout.review_status, submitted: false };
  }
  if (payout.provider !== 'zannypay' || payout.currency !== 'NGN') {
    await updatePayout(db, payout.id, {
      status: 'failed',
      failure_code: 'partner_contract_invalid',
      failure_message: 'Approved payout failed provider contract validation',
      completed_at: now().toISOString(),
      updated_at: now().toISOString(),
    });
    return { payoutId: payout.id, status: 'failed', reviewStatus: 'approved', submitted: false };
  }

  const { data: beneficiary, error: beneficiaryError } = await db.from('live_payout_beneficiaries')
    .select('provider,provider_beneficiary_token,status')
    .eq('id', payout.beneficiary_id)
    .eq('creator_id', payout.creator_id)
    .maybeSingle();
  if (beneficiaryError) throw beneficiaryError;
  if (!beneficiary || beneficiary.provider !== 'zannypay'
      || beneficiary.status !== 'verified' || !beneficiary.provider_beneficiary_token) {
    await updatePayout(db, payout.id, {
      status: 'failed',
      failure_code: 'verified_beneficiary_unavailable',
      failure_message: 'The approved payout beneficiary is no longer verified',
      completed_at: now().toISOString(),
      updated_at: now().toISOString(),
    });
    return { payoutId: payout.id, status: 'failed', reviewStatus: 'approved', submitted: false };
  }

  if (process.env.ZANNYPAY_PARTNER_API_ENABLED !== 'true' || !isZannyPayPartnerConfigured()) {
    return {
      payoutId: payout.id,
      status: 'requested',
      reviewStatus: 'approved',
      submitted: false,
      submissionBlocked: true,
      reason: 'partner_not_configured',
    };
  }

  let transfer;
  try {
    transfer = await partnerRequest('/partner/payouts', {
      method: 'POST',
      body: {
        payoutId: payout.id,
        idempotencyKey: 'zannychat-payout-' + payout.id,
        amountKobo: Number(payout.amount_minor),
        currency: 'NGN',
        beneficiaryToken: beneficiary.provider_beneficiary_token,
        reason: 'ZannyChat LIVE creator earnings',
      },
    });
  } catch (providerError) {
    if (!providerError?.providerRejected) {
      return {
        payoutId: payout.id,
        status: 'requested',
        reviewStatus: 'approved',
        submitted: false,
        reconciliationPending: true,
      };
    }
    await updatePayout(db, payout.id, {
      status: 'failed',
      failure_code: 'zannypay_provider_rejected',
      failure_message: 'ZannyPay rejected the approved payout request',
      completed_at: now().toISOString(),
      updated_at: now().toISOString(),
    });
    return { payoutId: payout.id, status: 'failed', reviewStatus: 'approved', submitted: false };
  }

  if (String(transfer?.payoutId || '') !== String(payout.id)
      || Number(transfer?.amountKobo) !== Number(payout.amount_minor)
      || String(transfer?.currency || '').toUpperCase() !== 'NGN'
      || typeof transfer?.reference !== 'string' || !transfer.reference) {
    return {
      payoutId: payout.id,
      status: 'requested',
      reviewStatus: 'approved',
      submitted: false,
      reconciliationPending: true,
    };
  }

  const status = transfer.status === 'completed' ? 'paid'
    : transfer.status === 'failed' ? 'failed' : 'processing';
  const timestamp = now().toISOString();
  const patch = {
    provider: 'zannypay',
    provider_reference: transfer.reference,
    provider_transfer_code: transfer.transferCode || null,
    status,
    updated_at: timestamp,
    ...(status === 'paid' || status === 'failed' ? { completed_at: timestamp } : {}),
    ...(status === 'failed' ? {
      failure_code: transfer.failureCode || 'provider_failed',
      failure_message: 'ZannyPay reported a failed transfer',
    } : {}),
  };
  const updated = await updatePayout(db, payout.id, patch);
  if (updated) return { payoutId: payout.id, status: updated.status, reviewStatus: 'approved', reference: transfer.reference, submitted: true };

  const { data: current, error: currentError } = await db.from('live_creator_payouts')
    .select('id,status,provider_reference')
    .eq('id', payout.id)
    .maybeSingle();
  if (currentError) throw currentError;
  return {
    payoutId: payout.id,
    status: current?.status || 'requested',
    reviewStatus: 'approved',
    reference: current?.provider_reference || transfer.reference,
    submitted: false,
    reconciliationPending: true,
  };
}

module.exports = { submitApprovedCreatorPayout };
