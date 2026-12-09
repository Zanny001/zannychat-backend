const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209055745_live_economy_reconciliation.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/liveEconomyReconciliation.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/live-economy-reconciliation-migration.yml'), 'utf8');
const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const renderBlueprint = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');

test('LIVE economy reconciliation checks Sparks, purchases, gifts, earnings and payouts without exposing identities', () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.reconcile_live_economy\(\)/);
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

test('LIVE economy reconciliation API is authenticated, allowlisted, rate-limited and aggregate-only', () => {
  assert.match(route, /router\.use\(requireAuth, makeLimiter/);
  assert.match(route, /LIVE_ECONOMY_ADMIN_USER_IDS/);
  assert.match(route, /router\.get\('\/access'/);
  assert.match(route, /status\(403\)/);
  assert.match(route, /supabaseAdmin\.rpc\('reconcile_live_economy'\)/);
  assert.match(route, /reconciliation: data/);
  assert.match(index, /app\.use\(['"]\/live\/admin\/economy-reconciliation['"], liveEconomyReconciliationRouter\)/);
});

test('production reconciliation migration requires explicit approval and exact pending migration set', () => {
  assert.match(workflow, /workflow_dispatch/);
  assert.match(workflow, /branches:\\n\\s+- main/);
  assert.match(workflow, /github\.event_name == 'push'/);
  assert.match(workflow, /confirm_production_apply/);
  assert.match(workflow, /default: false/);
  assert.match(workflow, /if: inputs\.confirm_production_apply == true/);
  assert.match(workflow, /EXPECTED="20261209055745"/);
  assert.match(workflow, /supabase db push --dry-run --linked/);
  assert.match(workflow, /supabase db push --linked --yes/);
});

test('LIVE economy and payout admin allowlists are documented as UUID lists, not boolean flags', () => {
  for (const key of ['LIVE_ECONOMY_ADMIN_USER_IDS', 'LIVE_PAYOUT_ADMIN_USER_IDS']) {
    assert.match(envExample, new RegExp('^' + key + '=$', 'm'));
    assert.match(renderBlueprint, new RegExp('key: ' + key + '\\n\\s+sync: false'));
  }
  assert.match(envExample, /never use the literal value "true"/);
});
