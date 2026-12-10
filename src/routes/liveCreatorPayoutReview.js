const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { submitApprovedCreatorPayout } = require('../services/liveCreatorPayoutSubmission');

const router = express.Router();
router.use(requireAdminSession, makeLimiter({ windowMs: 60 * 1000, max: 20, error: 'Payout review requests are rate-limited.' }));
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

async function hasPayoutReviewPermission(actorId) {
  if (!supabaseAdmin || !validUuid(actorId)) return false;
  const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
    p_actor_id: actorId, p_permission: 'finance.payouts.review',
  });
  if (error) throw error;
  return data === true;
}

async function requirePayoutReviewAdmin(req, res, next) {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Payout review permission service is unavailable' });
    if (!await hasPayoutReviewPermission(req.user?.id)) {
      return res.status(403).json({ error: 'Your administrator role does not grant payout review access' });
    }
    return next();
  } catch (error) {
    console.error('[live-payout-review] permission check failed:', error?.message || error);
    return res.status(503).json({ error: 'Payout review permission verification is temporarily unavailable' });
  }
}

router.get('/access', async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Payout review permission service is unavailable' });
    return res.json({ isAdmin: await hasPayoutReviewPermission(req.user?.id) });
  } catch (error) {
    console.error('[live-payout-review] access check failed:', error?.message || error);
    return res.status(503).json({ error: 'Payout review permission verification is temporarily unavailable' });
  }
});

router.get('/queue', requirePayoutReviewAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_creator_payout_profiles')
      .select('creator_id,verification_status,verification_provider,verified_at,payout_hold,updated_at')
      .in('verification_status', ['pending', 'unverified', 'rejected'])
      .order('updated_at', { ascending: true }).limit(100);
    if (error) throw error;
    return res.json({ reviews: data || [] });
  } catch (error) {
    console.error('[live-payout-review] queue lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Payout review queue is temporarily unavailable' });
  }
});


router.get('/payouts/queue', requirePayoutReviewAdmin, async (_req, res) => {
  try {
    const { data: payouts, error } = await supabaseAdmin.from('live_creator_payouts')
      .select('id,creator_id,beneficiary_id,amount_minor,currency,status,review_status,requested_at')
      .eq('provider', 'zannypay')
      .eq('status', 'requested')
      .eq('review_status', 'pending')
      .order('requested_at', { ascending: true })
      .limit(100);
    if (error) throw error;
    const beneficiaryIds = (payouts || []).map((item) => item.beneficiary_id).filter(Boolean);
    const { data: beneficiaries, error: beneficiaryError } = beneficiaryIds.length
      ? await supabaseAdmin.from('live_payout_beneficiaries')
        .select('id,bank_name,account_name,account_last4,bank_code')
        .in('id', beneficiaryIds)
      : { data: [], error: null };
    if (beneficiaryError) throw beneficiaryError;
    const byId = new Map((beneficiaries || []).map((item) => [item.id, item]));
    return res.json({
      payouts: (payouts || []).map((item) => ({
        ...item,
        amount_minor: Number(item.amount_minor),
        beneficiary: byId.get(item.beneficiary_id) || null,
      })),
    });
  } catch (error) {
    console.error('[live-payout-review] payout queue lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Creator withdrawal approval queue is temporarily unavailable' });
  }
});

router.post('/payouts/:payoutId/decision', requirePayoutReviewAdmin, async (req, res) => {
  if (!validUuid(req.params.payoutId)) return res.status(400).json({ error: 'Invalid payout id' });
  const { decision, reason } = req.body || {};
  if (!['approve', 'reject'].includes(decision)
      || typeof reason !== 'string' || reason.trim().length < 10 || reason.trim().length > 500) {
    return res.status(400).json({ error: 'Choose approve or reject and provide a 10–500 character audit reason' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('review_live_creator_payout_request', {
      p_admin_id: req.user.id,
      p_payout_id: req.params.payoutId,
      p_decision: decision,
      p_reason: reason.trim(),
    });
    if (error) {
      if (error.code === '42501') return res.status(403).json({ error: 'Your administrator role cannot review this payout' });
      if (error.code === '22023') return res.status(409).json({ error: 'This payout is no longer eligible for review' });
      if (error.code === '23505') return res.status(409).json({ error: 'This payout has already received a different review decision' });
      if (error.code === 'P0002') return res.status(404).json({ error: 'Creator payout request not found' });
      throw error;
    }
    if (decision === 'reject') return res.json({ review: data, payout: { status: 'cancelled', reviewStatus: 'rejected' } });

    const payout = await submitApprovedCreatorPayout(req.params.payoutId);
    return res.status(payout.reconciliationPending || payout.submissionBlocked ? 202 : 200).json({ review: data, payout });
  } catch (error) {
    console.error('[live-payout-review] payout decision failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not complete the creator payout review decision' });
  }
});

router.post('/:creatorId', requirePayoutReviewAdmin, async (req, res) => {
  if (!validUuid(req.params.creatorId)) return res.status(400).json({ error: 'Invalid creator id' });
  const { verificationStatus, verificationProvider, verificationReference, payoutHold = false } = req.body || {};
  if (!['pending', 'verified', 'rejected'].includes(verificationStatus)
      || typeof payoutHold !== 'boolean') {
    return res.status(400).json({ error: 'Provide a valid verification decision and payout hold state' });
  }
  if (verificationStatus === 'verified'
      && (typeof verificationProvider !== 'string' || verificationProvider.trim().length < 2
        || verificationProvider.trim().length > 80
        || typeof verificationReference !== 'string' || verificationReference.trim().length < 3
        || verificationReference.trim().length > 200)) {
    return res.status(400).json({ error: 'Verified decisions require a verification provider and evidence reference' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('review_live_creator_payout_profile', {
      p_admin_id: req.user.id,
      p_creator_id: req.params.creatorId,
      p_verification_status: verificationStatus,
      p_verification_provider: verificationStatus === 'verified' ? verificationProvider.trim() : null,
      p_verification_reference: verificationStatus === 'verified' ? verificationReference.trim() : null,
      p_payout_hold: payoutHold,
    });
    if (error) {
      if (error.code === '22023') return res.status(400).json({ error: 'Invalid payout review decision' });
      if (error.code === 'P0002') return res.status(404).json({ error: 'Creator account not found' });
      throw error;
    }
    return res.json({ review: data });
  } catch (error) {
    console.error('[live-payout-review] decision failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not save the payout review decision' });
  }
});

module.exports = router;
