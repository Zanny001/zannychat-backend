const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveCreatorPayouts.js'), 'utf8');
const partnerClient = fs.readFileSync(path.join(__dirname, '../src/utils/zannyPayPartnerClient.js'), 'utf8');
const webhook = fs.readFileSync(path.join(__dirname, '../src/routes/paystackCreatorPayoutWebhook.js'), 'utf8');
const submission = fs.readFileSync(path.join(__dirname, '../src/services/liveCreatorPayoutSubmission.js'), 'utf8');
const partnerMigration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261210175129_live_payouts_use_zannypay_partner.sql'),
  'utf8',
);
const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261123120046_live_creator_payout_reservations_20261123190000.sql'),
  'utf8',
);

test('creator payouts require verified identity, verified beneficiary and explicit release gates', () => {
  assert.match(route, /ZANNYPAY_PARTNER_API_ENABLED === 'true'/);
  assert.match(route, /LIVE_PAYOUTS_ENABLED === 'true'/);
  assert.match(route, /LIVE_PAYOUTS_TRANSFER_OTP_DISABLED === 'true'/);
  assert.match(route, /LIVE_PAYOUTS_FEE_POLICY_CONFIGURED === 'true'/);
  assert.match(route, /verificationStatus: profile\?\.verification_status/);
  assert.match(migration, /verification_status <> 'verified'/);
  assert.match(migration, /payout_hold/);
});

test('ZannyChat signs raw server-to-server requests and never sends partner credentials to clients', () => {
  assert.match(partnerClient, /createHmac\('sha256'/);
  assert.match(partnerClient, /x-zp-timestamp/);
  assert.match(partnerClient, /x-zp-nonce/);
  assert.match(partnerClient, /x-zp-signature/);
  assert.match(partnerClient, /redirect: 'error'/);
  assert.match(submission, /partnerRequest\('\/partner\/payouts'/);
  assert.doesNotMatch(route, /Authorization: 'Bearer ' \+ process\.env\.PAYSTACK_SECRET_KEY/);
});

test('bank beneficiaries are verified by ZannyPay and only opaque tokens plus masked details are stored', () => {
  assert.match(route, /zannyPayPartnerRequest\('\/partner\/beneficiaries'/);
  assert.match(route, /provider_beneficiary_token: beneficiary\.token/);
  assert.match(route, /account_last4: beneficiary\.accountLast4/);
  assert.match(route, /partner\/beneficiaries\/revoke/);
  assert.match(partnerMigration, /provider_beneficiary_token/);
  assert.match(partnerMigration, /'paystack', 'zannypay'/);
});

test('approved payout amount and stable payout ID are passed to ZannyPay without a customer wallet transfer', () => {
  assert.match(submission, /payoutId: payout\.id/);
  assert.match(submission, /idempotencyKey: 'zannychat-payout-' \+ payout\.id/);
  assert.match(submission, /amountKobo: Number\(payout\.amount_minor\)/);
  assert.match(submission, /beneficiaryToken: beneficiary\.provider_beneficiary_token/);
  assert.match(submission, /reconciliationPending: true/);
  assert.match(route, /reviewStatus: payout\.review_status \|\| 'pending'/);
  assert.doesNotMatch(route.slice(route.indexOf("router.post('/request'"), route.indexOf("router.get('/history'")), /zannyPayPartnerRequest/);
});

test('legacy Paystack webhook remains scoped to old Paystack payouts', () => {
  assert.match(webhook, /payout\.provider !== 'paystack'/);
  assert.match(route, /provider: 'zannypay'/);
});

test('read-only bank directory remains available while payout submission release gate is closed', () => {
  const bankRoute = route.slice(
    route.indexOf("router.get('/banks'"),
    route.indexOf("router.get('/beneficiaries'"),
  );
  assert.match(bankRoute, /if \(!isZannyPayPartnerConfigured\(\)\)/);
  assert.doesNotMatch(bankRoute, /ZANNYPAY_PARTNER_API_ENABLED/);
  assert.match(bankRoute, /zannyPayPartnerRequest\('\/partner\/banks'\)/);
  assert.match(partnerClient, /url\.hostname === 'zannypay-backend\.onrender\.com'/);
});
