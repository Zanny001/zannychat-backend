const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();

async function hasEconomyReadPermission(actorId) {
  if (!supabaseAdmin || !actorId) return false;
  const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
    p_actor_id: actorId,
    p_permission: 'finance.economy.read',
  });
  if (error) throw error;
  return data === true;
}

router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 20,
  error: 'LIVE risk operations requests are rate-limited.',
}));
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/access', async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Finance permission service is unavailable' });
    return res.json({ isAdmin: await hasEconomyReadPermission(req.user?.id) });
  } catch (error) {
    console.error('[live-risk-operations] access check failed:', error?.message || error);
    return res.status(503).json({ error: 'Finance permission verification is temporarily unavailable' });
  }
});

router.get('/queue', async (req, res) => {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'LIVE risk operations data is unavailable' });
    if (!await hasEconomyReadPermission(req.user?.id)) {
      return res.status(403).json({ error: 'Your administrator role does not grant finance.economy.read' });
    }
    const { data, error } = await supabaseAdmin.from('live_purchase_risk_events')
      .select('id,purchase_id,event_type,provider_reference,provider_status,resolution,amount_minor,currency,status,provider_due_at,created_at,updated_at')
      .in('status', ['open', 'unmatched', 'failed'])
      .order('provider_due_at', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: true })
      .limit(100);
    if (error) throw error;
    return res.json({ cases: data || [], limit: 100 });
  } catch (error) {
    console.error('[live-risk-operations] queue lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE risk operations queue is temporarily unavailable' });
  }
});

module.exports = router;
