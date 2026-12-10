const test = require('node:test');
const assert = require('node:assert/strict');
const { submitApprovedCreatorPayout } = require('../src/services/liveCreatorPayoutSubmission');

function fakeDb({ reviewStatus = 'approved', status = 'requested' } = {}) {
  process.env.ZANNYPAY_PARTNER_API_ENABLED = 'true';
  process.env.ZANNYPAY_PARTNER_BASE_URL = 'https://zannypay-backend.onrender.com/api/v1';
  process.env.ZANNYPAY_PARTNER_KEY_ID = 'zannychat-prod-key';
  process.env.ZANNYPAY_PARTNER_HMAC_SECRET = 'a'.repeat(64);
  const state = { updates: [], tables: [] };
  const payout = {
    id: 'payout-0001',
    creator_id: 'creator-0001',
    beneficiary_id: 'beneficiary-0001',
    amount_minor: 500000,
    currency: 'NGN',
    status,
    provider: 'zannypay',
    provider_reference: 'ZC_PAYOUT_REF',
    review_status: reviewStatus,
  };
  const beneficiary = {
    provider: 'zannypay',
    provider_beneficiary_token: 'b'.repeat(64),
    status: 'verified',
  };
  const db = {
    from(table) {
      state.tables.push(table);
      let operation = 'select';
      let patch = null;
      const query = {
        select() { operation = operation === 'update' ? 'update' : 'select'; return query; },
        update(value) { operation = 'update'; patch = value; state.updates.push(value); return query; },
        eq() { return query; },
        maybeSingle() {
          if (table === 'live_creator_payouts' && operation === 'select' && state.tables.filter((v) => v === table).length === 1) {
            return Promise.resolve({ data: payout, error: null });
          }
          if (table === 'live_payout_beneficiaries') return Promise.resolve({ data: beneficiary, error: null });
          if (table === 'live_creator_payouts' && operation === 'update') {
            return Promise.resolve({ data: { id: payout.id, status: patch.status || payout.status, provider_reference: patch.provider_reference || payout.provider_reference }, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        },
      };
      return query;
    },
  };
  return { db, state };
}

test('does not submit a creator payout until its finance review status is approved', async () => {
  const { db, state } = fakeDb({ reviewStatus: 'pending' });
  let calls = 0;
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async () => { calls += 1; },
  });
  assert.equal(result.submitted, false);
  assert.equal(result.reviewStatus, 'pending');
  assert.equal(calls, 0);
  assert.equal(state.updates.length, 0);
});

test('does not submit an approved payout when the ZannyPay release flag is disabled', async () => {
  const { db, state } = fakeDb();
  process.env.ZANNYPAY_PARTNER_API_ENABLED = 'false';
  let calls = 0;
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async () => { calls += 1; },
  });
  assert.equal(result.submissionBlocked, true);
  assert.equal(result.reason, 'partner_not_configured');
  assert.equal(calls, 0);
  assert.equal(state.updates.length, 0);
});

test('submits an approved payout with its stable ID and opaque beneficiary token', async () => {
  const { db, state } = fakeDb();
  let request;
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async (path, options) => {
      request = { path, options };
      return {
        payoutId: 'payout-0001',
        status: 'pending',
        reference: 'zc-ref-0001',
        amountKobo: 500000,
        currency: 'NGN',
        transferCode: 'TRF_0001',
      };
    },
    now: () => new Date('2026-12-10T18:00:00.000Z'),
  });
  assert.equal(request.path, '/partner/payouts');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.body.idempotencyKey, 'zannychat-payout-payout-0001');
  assert.equal(request.options.body.amountKobo, 500000);
  assert.equal(request.options.body.beneficiaryToken, 'b'.repeat(64));
  assert.equal(result.status, 'processing');
  assert.equal(result.submitted, true);
  assert.equal(state.updates[0].status, 'processing');
  assert.equal(state.updates[0].provider_reference, 'zc-ref-0001');
});

test('leaves an approved payout pending reconciliation after an uncertain provider response', async () => {
  const { db, state } = fakeDb();
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async () => {
      const error = new Error('timeout');
      error.uncertain = true;
      throw error;
    },
  });
  assert.equal(result.status, 'requested');
  assert.equal(result.reconciliationPending, true);
  assert.equal(state.updates.length, 0);
});

test('releases a reservation when ZannyPay definitively rejects an approved payout', async () => {
  const { db, state } = fakeDb();
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async () => {
      const error = new Error('rejected');
      error.providerRejected = true;
      throw error;
    },
    now: () => new Date('2026-12-10T18:00:00.000Z'),
  });
  assert.equal(result.status, 'failed');
  assert.equal(state.updates[0].status, 'failed');
  assert.equal(state.updates[0].failure_code, 'zannypay_provider_rejected');
});

test('does not trust a provider response with a different payout ID or amount', async () => {
  const { db, state } = fakeDb();
  const result = await submitApprovedCreatorPayout('payout-0001', {
    db,
    partnerRequest: async () => ({
      payoutId: 'different-payout',
      status: 'completed',
      reference: 'zc-ref-0001',
      amountKobo: 1,
      currency: 'NGN',
    }),
  });
  assert.equal(result.status, 'requested');
  assert.equal(result.reconciliationPending, true);
  assert.equal(state.updates.length, 0);
});
