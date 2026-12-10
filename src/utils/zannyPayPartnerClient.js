const crypto = require('node:crypto');

function isZannyPayPartnerConfigured() {
  const base = process.env.ZANNYPAY_PARTNER_BASE_URL || '';
  const keyId = process.env.ZANNYPAY_PARTNER_KEY_ID || '';
  const secret = process.env.ZANNYPAY_PARTNER_HMAC_SECRET || '';
  try {
    const url = new URL(base);
    return url.protocol === 'https:'
      && url.hostname === 'zannypay-backend.onrender.com'
      && !url.username && !url.password && !url.search && !url.hash
      && keyId.length >= 8 && secret.length >= 32;
  } catch (_) {
    return false;
  }
}

async function zannyPayPartnerRequest(path, { method = 'GET', body } = {}) {
  if (!isZannyPayPartnerConfigured()) {
    const error = new Error('ZannyPay partner integration is not configured');
    error.providerRejected = true;
    throw error;
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(18).toString('base64url');
  const rawBody = body === undefined ? '' : JSON.stringify(body);
  const signature = crypto.createHmac('sha256', process.env.ZANNYPAY_PARTNER_HMAC_SECRET)
    .update(timestamp).update('.').update(nonce).update('.').update(rawBody).digest('hex');
  const base = process.env.ZANNYPAY_PARTNER_BASE_URL.replace(/\/$/, '');
  let response;
  let payload;
  try {
    response = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-zp-key-id': process.env.ZANNYPAY_PARTNER_KEY_ID,
        'x-zp-timestamp': timestamp,
        'x-zp-nonce': nonce,
        'x-zp-signature': 'sha256=' + signature,
      },
      ...(body === undefined ? {} : { body: rawBody }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    payload = await response.json().catch(() => ({}));
  } catch (cause) {
    const error = new Error('ZannyPay payout status is uncertain; reconcile by payout ID before retrying');
    error.uncertain = true;
    error.cause = cause;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(payload?.message || 'ZannyPay partner request failed');
    error.providerRejected = response.status >= 400 && response.status < 500 && response.status !== 429;
    error.uncertain = !error.providerRejected;
    error.statusCode = response.status;
    throw error;
  }
  return payload;
}

module.exports = { isZannyPayPartnerConfigured, zannyPayPartnerRequest };
