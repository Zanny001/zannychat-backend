const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();

async function hasEconomyReadPermission(actorId) {
  if (!supabaseAdmin || !actorId) return false;
  const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
    p_actor_id: actorId, p_permission: 'finance.economy.read',
  });
  if (error) throw error;
  return data === true;
}

async function requireEconomyReadPermission(req, res, next) {
  try {
    if (!supabaseAdmin) return res.status(503).json({ error: 'Finance permission service is unavailable' });
    if (!await hasEconomyReadPermission(req.user?.id)) {
      return res.status(403).json({ error: 'Your administrator role does not grant finance.economy.read' });
    }
    return next();
  } catch (error) {
    console.error('[live-economy-reconciliation] permission check failed:', error?.message || error);
    return res.status(503).json({ error: 'Finance permission verification is temporarily unavailable' });
  }
}

router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 10,
  error: 'LIVE economy reconciliation requests are rate-limited.',
}));

router.get('/access', async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Finance permission service is unavailable' });
  try {
    return res.json({ isAdmin: await hasEconomyReadPermission(req.user?.id) });
  } catch (error) {
    console.error('[live-economy-reconciliation] access check failed:', error?.message || error);
    return res.status(503).json({ error: 'Finance permission verification is temporarily unavailable' });
  }
});

router.get('/', requireEconomyReadPermission, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('reconcile_live_economy');
    if (error) throw error;
    const enabled = (key) => String(process.env[key] || '').trim().toLowerCase() === 'true';
    return res.json({
      reconciliation: data || null,
      runtimeConfiguration: {
        paystackSecretConfigured: Boolean(String(process.env.PAYSTACK_SECRET_KEY || '').trim()),
        paystackWebhookSecretConfigured: Boolean(String(process.env.PAYSTACK_WEBHOOK_SECRET || '').trim()),
        paystackWebhookLegacyVerificationAvailable: Boolean(String(process.env.PAYSTACK_SECRET_KEY || '').trim()),
        purchasesEnabled: enabled('LIVE_PURCHASES_ENABLED'),
        riskWebhooksReady: enabled('LIVE_PURCHASES_RISK_WEBHOOKS_READY'),
        googlePlayBillingEnabled: enabled('LIVE_GOOGLE_PLAY_BILLING_ENABLED'),
        googlePlayServiceAccountConfigured: Boolean(String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim()),
        googlePlayRtdnAudienceConfigured: Boolean(String(process.env.GOOGLE_PLAY_PUBSUB_AUDIENCE || '').trim()),
        googlePlayRtdnPushAuthConfigured: Boolean(String(process.env.GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL || '').trim()),
        googlePlayRtdnReady: Boolean(String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '').trim())
          && Boolean(String(process.env.GOOGLE_PLAY_PUBSUB_AUDIENCE || '').trim())
          && Boolean(String(process.env.GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL || '').trim()),
        payoutsEnabled: enabled('LIVE_PAYOUTS_ENABLED'),
        payoutProviderConfigured: Boolean(String(process.env.PAYSTACK_SECRET_KEY || '').trim()),
        payoutTransferOtpDisabled: enabled('LIVE_PAYOUTS_TRANSFER_OTP_DISABLED'),
        payoutFeePolicyConfigured: enabled('LIVE_PAYOUTS_FEE_POLICY_CONFIGURED'),
        payoutEnvironmentGatesConfigured: Boolean(String(process.env.PAYSTACK_SECRET_KEY || '').trim())
          && enabled('LIVE_PAYOUTS_ENABLED')
          && enabled('LIVE_PAYOUTS_TRANSFER_OTP_DISABLED')
          && enabled('LIVE_PAYOUTS_FEE_POLICY_CONFIGURED'),
      },
    });
  } catch (error) {
    console.error('[live-economy-reconciliation] failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE economy reconciliation is temporarily unavailable' });
  }
});

module.exports = router;
