const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209060437_live_economy_reconciliation.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/liveEconomyReconciliation.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const renderBlueprint = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');

test('LIVE economy reconciliation checks Sparks, purchases, gifts, earnings and payouts without exposing identities', () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.reconcile_live_economy\(\)/);
  assert.match(migration, /SECURITY INVOKER/);
  assert.doesNotMatch(migration, /SECURITY DEFINER/);
  for (const check of [
    'walletLotBalanceMismatches',
    'paidPurchaseMissingLot',
    'paidPurchaseMissingGrant',
    'purchaseLotMismatches',
    'giftAmountMismatches',
    'giftMissingSpendLedger',
    'spendLedgerMissingGift',
    'purchasedSpendAllocationMismatches',
    'earningMissingGift',
    'earningValueMismatches',
    'processingPayoutMissingTransferCode',
    'paidPayoutMissingTransferCode',
    'payoutBeneficiaryMismatches',
  ]) assert.ok(migration.includes(check), 'missing reconciliation check: ' + check);
  assert.match(migration, /healthy', v_issue_count = 0/);
  assert.match(migration, /openPurchaseRiskEvents/);
  assert.match(migration, /unmatchedPurchaseRiskEvents/);
  assert.match(migration, /failedPurchaseRiskEvents/);
  assert.match(migration, /sparkPackagesConfigured/);
  assert.match(migration, /activeCreatorRewardRules/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.reconcile_live_economy\(\)[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.reconcile_live_economy\(\)[\s\S]*TO service_role/);
  const responsePayload = migration.slice(migration.indexOf("RETURN jsonb_build_object"), migration.indexOf("END;\n$function$"));
  assert.doesNotMatch(responsePayload, /user_id|creator_id|provider_reference|account_number|email/i);
});

test('LIVE economy reconciliation API is authenticated, finance-RBAC-gated, rate-limited and aggregate-only', () => {
  assert.match(route, /router\.use\(requireAdminSession, makeLimiter/);
  assert.match(route, /has_platform_admin_permission/);
  assert.match(route, /finance\.economy\.read/);
  assert.match(route, /router\.get\('\/access'/);
  assert.match(route, /status\(403\)/);
  assert.doesNotMatch(route, /LIVE_ECONOMY_ADMIN_USER_IDS/);
  assert.match(route, /supabaseAdmin\.rpc\('reconcile_live_economy'\)/);
  assert.match(route, /reconciliation: data/);
  assert.match(route, /runtimeConfiguration/);
  for (const field of ['paystackSecretConfigured', 'paystackWebhookSecretConfigured', 'paystackWebhookLegacyVerificationAvailable', 'purchasesEnabled', 'riskWebhooksReady', 'googlePlayBillingEnabled', 'googlePlayServiceAccountConfigured', 'googlePlayRtdnAudienceConfigured', 'googlePlayRtdnPushAuthConfigured', 'googlePlayRtdnReady', 'payoutsEnabled', 'payoutProviderConfigured', 'payoutTransferOtpDisabled', 'payoutFeePolicyConfigured', 'payoutEnvironmentGatesConfigured']) {
    assert.match(route, new RegExp(field));
  }
  assert.doesNotMatch(route, /PAYSTACK_SECRET_KEY:\\s*process\\.env/);
  assert.doesNotMatch(route, /GOOGLE_PLAY_SERVICE_ACCOUNT_JSON:\\s*process\\.env/);
  assert.doesNotMatch(route, /GOOGLE_PLAY_PUBSUB_AUDIENCE:\\s*process\\.env/);
  assert.doesNotMatch(route, /GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL:\\s*process\\.env/);
  assert.match(index, /app\.use\(['"]\/live\/admin\/economy-reconciliation['"], liveEconomyReconciliationRouter\)/);
});

