const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();

function economyAdminIds() {
  return new Set(String(process.env.LIVE_ECONOMY_ADMIN_USER_IDS || '')
    .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
}

router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 10,
  error: 'LIVE economy reconciliation requests are rate-limited.',
}));

router.get('/access', (req, res) => {
  return res.json({
    isAdmin: economyAdminIds().has(String(req.user?.id || '').toLowerCase()),
  });
});

router.get('/', async (req, res) => {
  const allowed = economyAdminIds();
  if (allowed.size === 0) {
    return res.status(503).json({ error: 'LIVE economy administration is not configured' });
  }
  if (!allowed.has(String(req.user?.id || '').toLowerCase())) {
    return res.status(403).json({ error: 'LIVE economy administrator access is required' });
  }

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
