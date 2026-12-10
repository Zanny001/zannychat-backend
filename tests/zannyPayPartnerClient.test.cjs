const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  isZannyPayPartnerConfigured,
  zannyPayPartnerRequest,
} = require('../src/utils/zannyPayPartnerClient');

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

test('ZannyPay partner client signs exact body bytes and sends only server-side auth headers', async () => {
  process.env.ZANNYPAY_PARTNER_BASE_URL = 'https://zannypay-backend.onrender.com/api/v1';
  process.env.ZANNYPAY_PARTNER_KEY_ID = 'zannychat-prod-key';
  process.env.ZANNYPAY_PARTNER_HMAC_SECRET = 'test-partner-secret-with-more-than-32-bytes';
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ status: 'pending' }) };
  };
  const body = { amountKobo: 12345, currency: 'NGN' };
  const result = await zannyPayPartnerRequest('/partner/payouts', { method: 'POST', body });
  assert.deepEqual(result, { status: 'pending' });
  assert.equal(request.url, 'https://zannypay-backend.onrender.com/api/v1/partner/payouts');
  const timestamp = request.options.headers['x-zp-timestamp'];
  const nonce = request.options.headers['x-zp-nonce'];
  const expected = crypto.createHmac('sha256', process.env.ZANNYPAY_PARTNER_HMAC_SECRET)
    .update(timestamp).update('.').update(nonce).update('.').update(JSON.stringify(body)).digest('hex');
  assert.equal(request.options.headers['x-zp-signature'], 'sha256=' + expected);
  assert.equal(request.options.headers['x-zp-key-id'], 'zannychat-prod-key');
  assert.equal(isZannyPayPartnerConfigured(), true);
});

test('ZannyPay partner client marks timeouts as uncertain, never safe to resubmit', async () => {
  process.env.ZANNYPAY_PARTNER_BASE_URL = 'https://zannypay-backend.onrender.com/api/v1';
  process.env.ZANNYPAY_PARTNER_KEY_ID = 'zannychat-prod-key';
  process.env.ZANNYPAY_PARTNER_HMAC_SECRET = 'test-partner-secret-with-more-than-32-bytes';
  global.fetch = async () => { throw new Error('timeout'); };
  await assert.rejects(
    zannyPayPartnerRequest('/partner/payouts', { method: 'POST', body: { payoutId: 'payout-123456' } }),
    (error) => error.uncertain === true,
  );
});

test.after(() => {
  global.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});
