const DEFAULT_RECONCILIATION_AGE_MS = 5 * 60 * 1000;
const MAX_RECONCILIATION_BATCH = 100;
const TRANSFER_STATUS_MAP = Object.freeze({
  success: 'paid',
  failed: 'failed',
  reversed: 'reversed',
  pending: 'processing',
  otp: 'processing',
});

function mapPaystackTransferStatus(value) {
  return TRANSFER_STATUS_MAP[String(value || '').toLowerCase()] || null;
}

function transferMatchesPayout(transfer, payout) {
  if (!transfer || !payout) return false;
  const verifiedAmount = Number(transfer.amount);
  const expectedAmount = Number(payout.amount_minor);
  const expectedRecipientCode = String(payout.provider_recipient_code || '');
  const actualRecipientCode = String(transfer.recipient?.recipient_code || '');
  return String(transfer.reference || '') === String(payout.provider_reference || '')
    && Number.isSafeInteger(verifiedAmount)
    && Number.isSafeInteger(expectedAmount)
    && verifiedAmount === expectedAmount
    && String(transfer.currency || '').toUpperCase() === String(payout.currency || '').toUpperCase()
    && expectedRecipientCode.length > 0
    && actualRecipientCode === expectedRecipientCode;
}

function mapZannyPayPayoutStatus(result) {
  if (result?.status === 'completed') return 'paid';
  if (result?.status === 'failed' && result?.providerStatus === 'reversed') return 'reversed';
  if (result?.status === 'failed') return 'failed';
  if (result?.status === 'pending' || result?.status === 'initiating') return 'processing';
  return null;
}

async function reconcilePendingCreatorPayouts({
  supabase,
  fetchImpl = fetch,
  partnerRequest,
  submitPartnerRequest,
  secret = process.env.PAYSTACK_SECRET_KEY,
  now = new Date(),
  minimumAgeMs = DEFAULT_RECONCILIATION_AGE_MS,
  limit = MAX_RECONCILIATION_BATCH,
  logger = console,
} = {}) {
  if (!supabase) return { skipped: true, reason: 'supabase_not_configured' };
  if (!secret && !partnerRequest && !require('../utils/zannyPayPartnerClient').isZannyPayPartnerConfigured()) {
    return { skipped: true, reason: 'paystack_not_configured' };
  }

  const cutoff = new Date(now.getTime() - minimumAgeMs).toISOString();
  const { data: payouts, error: queryError } = await supabase
    .from('live_creator_payouts')
    .select('id,creator_id,beneficiary_id,provider,provider_reference,amount_minor,currency,status,review_status,requested_at,updated_at')
    .in('status', ['requested', 'processing', 'paid'])
    .lt('requested_at', cutoff)
    .order('updated_at', { ascending: true })
    .limit(Math.min(MAX_RECONCILIATION_BATCH, Math.max(1, limit)));
  if (queryError) throw queryError;

  const summary = { skipped: false, scanned: Array.isArray(payouts) ? payouts.length : 0, reconciled: 0, pending: 0, errors: 0 };
  for (const payout of Array.isArray(payouts) ? payouts : []) {
    try {
      if (payout.provider === 'zannypay' && payout.review_status !== 'approved') {
        summary.pending += 1;
        continue;
      }
      if (payout.provider === 'zannypay') {
        if (payout.review_status === 'approved' && payout.status === 'requested'
            && process.env.ZANNYPAY_PARTNER_API_ENABLED === 'true') {
          const submit = require('../services/liveCreatorPayoutSubmission').submitApprovedCreatorPayout;
          const submitRequest = submitPartnerRequest || require('../utils/zannyPayPartnerClient').zannyPayPartnerRequest;
          const submission = await submit(payout.id, { db: supabase, partnerRequest: submitRequest });
          if (submission.submissionBlocked) {
            summary.pending += 1;
            continue;
          }
          if (submission.status === 'failed') {
            summary.reconciled += 1;
            continue;
          }
        }
        const request = partnerRequest || require('../utils/zannyPayPartnerClient').zannyPayPartnerRequest;
        const result = await request('/partner/payouts/' + encodeURIComponent(String(payout.id)));
        if (String(result?.payoutId || '') !== String(payout.id)
            || Number(result?.amountKobo) !== Number(payout.amount_minor)
            || String(result?.currency || '').toUpperCase() !== 'NGN'
            || !result?.reference) {
          throw new Error('ZannyPay payout status does not match the reserved creator payout');
        }
        let status = mapZannyPayPayoutStatus(result);
        if (payout.status === 'paid' && status && status !== 'reversed') status = 'paid';
        if (!status) {
          summary.pending += 1;
          continue;
        }
        const timestamp = now.toISOString();
        const update = {
          status,
          provider_reference: result.reference,
          provider_transfer_code: result.transferCode || null,
          updated_at: timestamp,
          ...(['paid', 'failed', 'reversed'].includes(status) ? { completed_at: timestamp } : {}),
          ...(status === 'failed' || status === 'reversed'
            ? { failure_code: result.failureCode || status, failure_message: 'ZannyPay transfer ' + status }
            : {}),
        };
        const { data, error } = await supabase
          .from('live_creator_payouts')
          .update(update)
          .eq('id', String(payout.id))
          .eq('provider', 'zannypay')
          .in('status', ['requested', 'processing', 'paid'])
          .select('id,status')
          .maybeSingle();
        if (error) throw error;
        if (data) summary.reconciled += 1;
        else summary.pending += 1;
        continue;
      }

      if (!secret) {
        summary.pending += 1;
        continue;
      }
      const response = await fetchImpl(
        'https://api.paystack.co/transfer/verify/' + encodeURIComponent(String(payout.provider_reference)),
        {
          headers: { Authorization: 'Bearer ' + secret },
          signal: AbortSignal.timeout(12000),
        },
      );
      const payload = await response.json();
      if (!response.ok || payload?.status !== true || !payload?.data) {
        throw new Error('Paystack transfer verification was unavailable');
      }

      const { data: beneficiary, error: beneficiaryError } = await supabase
        .from('live_payout_beneficiaries')
        .select('provider_recipient_code')
        .eq('id', payout.beneficiary_id)
        .eq('creator_id', payout.creator_id)
        .maybeSingle();
      if (beneficiaryError) throw beneficiaryError;

      const transfer = payload.data;
      if (!transferMatchesPayout(transfer, {
        ...payout,
        provider_recipient_code: beneficiary?.provider_recipient_code,
      })) {
        throw new Error('Verified Paystack transfer does not match the reserved payout and beneficiary');
      }

      let status = mapPaystackTransferStatus(transfer.status);
      if (payout.status === 'paid' && status !== 'reversed') status = 'paid';
      if (!status) {
        summary.pending += 1;
        continue;
      }

      const isFinal = ['paid', 'failed', 'reversed'].includes(status);
      const timestamp = now.toISOString();
      const update = {
        status,
        provider_transfer_code: transfer.transfer_code || null,
        updated_at: timestamp,
        ...(isFinal ? { completed_at: timestamp } : {}),
        ...(status === 'failed' || status === 'reversed'
          ? {
              failure_code: String(transfer.failure_code || status),
              failure_message: 'Transfer ' + status,
            }
          : {}),
      };
      const { data, error } = await supabase
        .from('live_creator_payouts')
        .update(update)
        .eq('provider_reference', String(payout.provider_reference))
        .in('status', ['requested', 'processing', 'paid'])
        .select('id,status')
        .maybeSingle();
      if (error) throw error;
      if (data) summary.reconciled += 1;
      else summary.pending += 1;
    } catch (error) {
      if (payout.provider === 'zannypay' && error?.statusCode === 404) {
        const timestamp = now.toISOString();
        const { data, error: updateError } = await supabase
          .from('live_creator_payouts')
          .update({ status: 'failed', failure_code: 'partner_payout_not_found', failure_message: 'ZannyPay has no matching payout record after the reconciliation delay', completed_at: timestamp, updated_at: timestamp })
          .eq('id', String(payout.id))
          .eq('provider', 'zannypay')
          .in('status', ['requested', 'processing'])
          .select('id,status')
          .maybeSingle();
        if (updateError) throw updateError;
        if (data) summary.reconciled += 1;
        else summary.pending += 1;
        continue;
      }
      summary.errors += 1;
      logger.warn?.('[reconciliation] payout verification deferred:', error?.message || 'provider error');
    }
  }

  logger.info?.('[reconciliation] payout reconciliation complete', summary);
  return summary;
}

module.exports = {
  reconcilePendingCreatorPayouts,
  mapPaystackTransferStatus,
  mapZannyPayPayoutStatus,
  transferMatchesPayout,
  DEFAULT_RECONCILIATION_AGE_MS,
  MAX_RECONCILIATION_BATCH,
};
