const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/livePurchases.js'), 'utf8');
const verifier = fs.readFileSync(path.join(__dirname, '../src/services/googlePlayBilling.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261123230000_live_google_play_sparks_fulfilment.sql'),
  'utf8',
);

test('native Play verification requires auth, a server-owned package for new orders and a configured provider', () => {
  assert.match(route, /router\.use\(requireAuth/);
  assert.match(route, /LIVE_GOOGLE_PLAY_BILLING_ENABLED === 'true'/);
  assert.match(route, /GOOGLE_PLAY_SERVICE_ACCOUNT_JSON/);
  assert.match(route, /\.eq\('provider', 'google_play'\)[\s\S]*\.eq\('currency', 'NGN'\)[\s\S]*\.eq\('package_id', packageId\)\.maybeSingle\(\)/);
  assert.match(route, /if \(!existing && \(!pack\?\.is_active/);
  assert.match(route, /obfuscatedAccountId: sha256Hex\(req\.user\.id\)/);
  assert.doesNotMatch(route, /amount_minor:\s*req\.body/);
  assert.doesNotMatch(route, /sparks:\s*req\.body/);
});

test('native Play verification fulfils through the existing atomic ledger RPC and leaves store finalization to the native client', () => {
  const fulfil = route.indexOf("rpc('fulfill_live_spark_purchase'");
  assert.ok(fulfil > 0);
  assert.match(route, /storeAcknowledgementRequired: true/);
  assert.doesNotMatch(route.slice(route.indexOf("router.post('/native/verify'"), route.indexOf('module.exports')), /consumeProductPurchase/);
  assert.match(route, /provider_transaction_id/);
  assert.match(route, /provider_fee_minor: verified\.providerFeeMinor/);
  assert.match(route, /amount_minor: verified\.amountMinor/);
  assert.match(route, /p_amount_minor: verified\.amountMinor/);
  assert.match(route, /gplay:' \+ sha256Hex\(purchaseToken\)/);
  assert.match(route, /consumptionState === 1 && \(!existing \|\| existing\.status !== 'paid'\)/);
});

test('Google verifier requires a completed purchase, account binding and Nigeria Play region', () => {
  assert.match(verifier, /purchase\?\.purchaseState !== 0/);
  assert.match(verifier, /obfuscatedExternalAccountId !== obfuscatedAccountId/);
  assert.match(verifier, /purchase\?\.regionCode !== 'NG'/);
  assert.match(verifier, /purchases\/products/);
  assert.match(verifier, /:consume/);
  assert.match(verifier, /\/orders\//);
  assert.match(verifier, /developerRevenueInBuyerCurrency/);
  assert.match(verifier, /buyerCountry !== 'NG'/);
  assert.match(verifier, /GOOGLE_PLAY_SCOPE/);
});

test('database fulfilment permits Paystack and Google Play only, remains service-role-only and is idempotent', () => {
  assert.match(migration, /v_purchase\.provider NOT IN \('paystack', 'google_play'\)/);
  assert.match(migration, /p_provider_transaction_id/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /v_purchase\.status = 'paid'/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.fulfill_live_spark_purchase[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.fulfill_live_spark_purchase[\s\S]*TO service_role/);
});

test('verified Google Play purchases generate a private owner-scoped receipt after atomic fulfilment', () => {
  assert.match(route, /require\('\.\.\/services\/livePurchaseReceiptService'\)/);
  const fulfil = route.indexOf("rpc('fulfill_live_spark_purchase'");
  const receipt = route.indexOf('ensureLivePurchaseReceipt(purchase.provider_reference', fulfil);
  assert.ok(receipt > fulfil);
  assert.match(route.slice(receipt), /channel: 'Google Play'/);
});


test('Google Play and Apple acknowledgement retries remain valid after catalogue deactivation or repricing', () => {
  const googleStart = route.indexOf("router.post('/native/verify'");
  const appleStart = route.indexOf("router.post('/apple/verify'");
  const google = route.slice(googleStart, appleStart);
  const apple = route.slice(appleStart);
  for (const section of [google, apple]) {
    assert.match(section, /select\('package_id,sparks,amount_minor,currency,is_active'\)/);
    assert.match(section, /select\('id,user_id,package_id,provider_reference[\s\S]*sparks'\)/);
    assert.match(section, /if \(!existing && \(!pack\?\.is_active/);
    assert.match(section, /expectedAmountMinor = Number\(existing \? existing\.amount_minor : pack\.amount_minor\)/);
    assert.match(section, /sparksToCredit = Number\(existing \? existing\.sparks : pack\.sparks\)/);
    assert.match(section, /sparks: sparksToCredit/);
    assert.match(section, /storeAcknowledgementRequired: true/);
  }
});
