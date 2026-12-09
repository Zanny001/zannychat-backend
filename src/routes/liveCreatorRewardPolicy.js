const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
router.use(requireAdminSession, makeLimiter({ windowMs: 60 * 1000, max: 12, error: 'Creator reward policy requests are rate-limited.' }));

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

async function hasRewardPolicyPermission(actorId, permission) {
  if (!supabaseAdmin || !validUuid(actorId)) return false;
  const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
    p_actor_id: actorId, p_permission: permission,
  });
  if (error) throw error;
  return data === true;
}

function requireRewardPolicyPermission(permission) {
  return async (req, res, next) => {
    try {
      if (!supabaseAdmin) return res.status(503).json({ error: 'Finance permission service is unavailable' });
      if (!await hasRewardPolicyPermission(req.user?.id, permission)) {
        return res.status(403).json({ error: 'Your administrator role does not grant ' + permission });
      }
      return next();
    } catch (error) {
      console.error('[live-reward-policy] permission check failed:', error?.message || error);
      return res.status(503).json({ error: 'Finance permission verification is temporarily unavailable' });
    }
  };
}

router.get('/access', async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Finance permission service is unavailable' });
  try {
    const isAdmin = await hasRewardPolicyPermission(req.user?.id, 'finance.economy.read');
    return res.json({ isAdmin });
  } catch (error) {
    console.error('[live-reward-policy] access check failed:', error?.message || error);
    return res.status(503).json({ error: 'Finance permission verification is temporarily unavailable' });
  }
});

router.get('/rules', requireRewardPolicyPermission('finance.economy.read'), async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_creator_reward_rules')
      .select('id,currency,creator_share_bps,clearance_hours,minimum_withdrawal_minor,is_active,created_by,created_at')
      .order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    return res.json({
      rules: data || [],
      activationReady: process.env.LIVE_CREATOR_REVENUE_SETTLEMENT_READY === 'true',
      activationBlockReason: process.env.LIVE_CREATOR_REVENUE_SETTLEMENT_READY === 'true' ? null : 'Activation is blocked until provider settlement deductions, applicable tax treatment, and refund/chargeback reconciliation are verified end to end.',
    });
  } catch (error) {
    console.error('[live-reward-policy] rule list failed:', error?.message || error);
    return res.status(503).json({ error: 'Creator reward policies are temporarily unavailable' });
  }
});


router.get('/tiers/audit', requireRewardPolicyPermission('finance.economy.read'), async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_creator_reward_tier_audit')
      .select('id,creator_id,admin_id,action,previous_tier_key,new_tier_key,creator_share_bps,reason,evidence_reference,created_at')
      .order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return res.json({ audit: data || [] });
  } catch (error) {
    console.error('[live-reward-policy] tier audit lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Creator reward tier audit is temporarily unavailable' });
  }
});

router.get('/tiers', requireRewardPolicyPermission('finance.economy.read'), async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('live_creator_reward_tier_assignments')
      .select('creator_id,tier_key,creator_share_bps,reason,evidence_reference,assigned_by,created_at,updated_at')
      .order('updated_at', { ascending: false }).limit(500);
    if (error) throw error;
    return res.json({ assignments: data || [], defaultTier: 'standard', defaultCreatorShareBps: 7500 });
  } catch (error) {
    console.error('[live-reward-policy] tier list failed:', error?.message || error);
    return res.status(503).json({ error: 'Creator reward tier assignments are temporarily unavailable' });
  }
});

router.post('/tiers/:creatorId', requireRewardPolicyPermission('finance.economy.manage'), async (req, res) => {
  if (!validUuid(req.params.creatorId)) return res.status(400).json({ error: 'Invalid creator id' });
  const { tierKey, reason, evidenceReference } = req.body || {};
  const evidence = typeof evidenceReference === 'string' ? evidenceReference.trim() : null;
  if (!['standard', 'high_performing', 'elite'].includes(tierKey)
      || typeof reason !== 'string' || reason.trim().length < 10 || reason.trim().length > 500
      || (tierKey !== 'standard' && (!evidence || evidence.length < 3 || evidence.length > 120
        || !/^[A-Za-z0-9._:/-]+$/.test(evidence)))
      || (tierKey === 'standard' && evidence && (evidence.length > 120 || !/^[A-Za-z0-9._:/-]+$/.test(evidence)))) {
    return res.status(400).json({ error: 'Provide a valid tier, a review reason, and an internal evidence reference for verified tiers' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('set_live_creator_reward_tier', {
      p_admin_id: req.user.id,
      p_creator_id: req.params.creatorId,
      p_tier_key: tierKey,
      p_reason: reason.trim(),
      p_evidence_reference: evidence || null,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ error: 'Creator account not found' });
      if (error.code === '22023') return res.status(400).json({ error: error.message || 'Invalid creator tier assignment' });
      throw error;
    }
    return res.status(200).json({ assignment: data });
  } catch (error) {
    console.error('[live-reward-policy] tier assignment failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not update the creator reward tier' });
  }
});

router.post('/rules', requireRewardPolicyPermission('finance.economy.manage'), async (req, res) => {
  const { creatorShareBps, clearanceHours, minimumWithdrawalMinor } = req.body || {};
  if (!Number.isSafeInteger(creatorShareBps) || creatorShareBps !== 7500
      || !Number.isSafeInteger(clearanceHours) || clearanceHours < 0 || clearanceHours > 720
      || !Number.isSafeInteger(minimumWithdrawalMinor) || minimumWithdrawalMinor <= 0) {
    return res.status(400).json({ error: 'The standard reward rule must use a 75% creator share (7500 basis points), with a valid clearance period and minimum withdrawal in NGN minor units. Higher tiers are assigned through audited creator review.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('create_live_creator_reward_rule', {
      p_admin_id: req.user.id,
      p_creator_share_bps: creatorShareBps,
      p_clearance_hours: clearanceHours,
      p_minimum_withdrawal_minor: minimumWithdrawalMinor,
    });
    if (error) throw error;
    return res.status(201).json({ rule: data });
  } catch (error) {
    console.error('[live-reward-policy] draft creation failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not create the inactive reward policy draft' });
  }
});

router.post('/rules/:ruleId/activate', requireRewardPolicyPermission('finance.economy.manage'), async (req, res) => {
  if (!validUuid(req.params.ruleId)) return res.status(400).json({ error: 'Invalid reward rule id' });
  if (req.body?.confirmation !== 'ACTIVATE_CREATOR_REWARD_RULE') {
    return res.status(400).json({ error: 'Explicit reward policy activation confirmation is required' });
  }
  if (process.env.LIVE_CREATOR_REVENUE_SETTLEMENT_READY !== 'true') {
    return res.status(409).json({
      error: 'Creator reward policy activation is blocked until provider settlement deductions, applicable tax treatment, and refund/chargeback reconciliation are verified end to end.',
      activationReady: false,
    });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('activate_live_creator_reward_rule', {
      p_admin_id: req.user.id,
      p_rule_id: req.params.ruleId,
    });
    if (error) {
      if (error.code === 'P0002') return res.status(404).json({ error: 'Reward policy draft not found' });
      throw error;
    }
    return res.json({ rule: data });
  } catch (error) {
    console.error('[live-reward-policy] activation failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not activate the creator reward policy' });
  }
});

module.exports = router;
