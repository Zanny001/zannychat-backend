const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveCreatorPayouts.js'), 'utf8');
const partnerClient = fs.readFileSync(path.join(__dirname, '../src/utils/zannyPayPartnerClient.js'), 'utf8');
const webhook = fs.readFileSync(path.join(__dirname, '../src/routes/paystackCreatorPayoutWebhook.js'), 'utf8');
const partnerMigration = fs.readFileSync(\n  path.join(__dirname, '../supabase/migrations/20261210190000_live_payouts_use_zannypay_partner.sql'),\n  'utf8',\n);\nconst migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261123190000_live_creator_payout_reservations.sql'),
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
  assert.match(route, /zannyPayPartnerRequest\('\/partner\/payouts'/);
  assert.doesNotMatch(route, /Authorization: 'Bearer ' \+ process\.env\.PAYSTACK_SECRET_KEY/);
});

test('bank input validation accepts only numeric Nigerian bank codes and 10-digit account numbers', () => {
  assert.match(route, /!\/^\\d\{2,8\}\$\//);
  assert.match(route, /!\/^\\d\{10\}\$\//);
});

test('bank beneficiaries are verified by ZannyPay and only the opaque token plus masked details are stored', () => {
  assert.match(route, /zannyPayPartnerRequest\('\/partner\/beneficiaries'/);
  assert.match(route, /provider_beneficiary_token: beneficiary\.token/);
  assert.match(route, /account_last4: beneficiary\.accountLast4/);
  assert.doesNotMatch(route, /provider_recipient_code: recipient\.recipient_code/);
  assert.match(route, /partner\/beneficiaries\/revoke/);
});

test('approved payout amount and stable payout ID are passed to ZannyPay without a customer wallet transfer', () => {
  assert.match(route, /payoutId: payout\.id/);
  assert.match(route, /idempotencyKey: 'zannychat-payout-' \+ payout\.id/);
  assert.match(route, /amountKobo: amountMinor/);
  assert.match(route, /beneficiaryToken: beneficiary\.provider_beneficiary_token/);
  assert.match(route, /reconciliationPending: true/);
});

test('legacy Paystack webhook remains scoped to old Paystack payouts while ZannyPay payouts reconcile by partner status', () => {
  assert.match(webhook, /payout\.provider !== 'paystack'/);
  assert.match(route, /provider: 'zannypay'/);\n  assert.match(partnerMigration, /provider_beneficiary_token/);\n  assert.match(partnerMigration, /'paystack', 'zannypay'/);
});
