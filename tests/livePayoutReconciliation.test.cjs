const test = require('node:test');
const assert = require('node:assert/strict');
const {
  reconcilePendingCreatorPayouts,
  mapPaystackTransferStatus,
  transferMatchesPayout,
  DEFAULT_RECONCILIATION_AGE_MS,
  MAX_RECONCILIATION_BATCH,
} = require('../src/services/livePayoutReconciliation');

function fakeSupabase(payouts, recipientCode = 'RCP_test') {
  const state = { cutoff: null, statuses: null, limit: null, updates: [], beneficiaryLookups: [] };
  const supabase = {
    from(table) {
      if (table === 'live_payout_beneficiaries') {
        const lookup = {};
        const query = {
          select(columns) { lookup.columns = columns; return query; },
          eq(column, value) { lookup[column] = value; return query; },
          maybeSingle: async () => {
            state.beneficiaryLookups.push(lookup);
            return {
              data: recipientCode ? {
                provider_recipient_code: recipientCode,
                provider: 'zannypay',
                provider_beneficiary_token: 'b'.repeat(64),
                status: 'verified',
              } : null,
              error: null,
            };
          },
        };
        return query;
      }
      assert.equal(table, 'live_creator_payouts');
      const query = {
        select(columns) { state.columns = columns; return query; },
        eq() { return query; },
        maybeSingle: async () => ({ data: payouts[0] || null, error: null }),
        in(column, values) { state.statuses = { column, values }; return query; },
        lt(column, value) { state.cutoff = { column, value }; return query; },
        order(column, options) { state.order = { column, options }; return query; },
        limit(value) { state.limit = value; return Promise.resolve({ data: payouts, error: null }); },
        update(values) {
          const update = { values };
          const updateQuery = {
            eq(column, value) { update.reference = { column, value }; return updateQuery; },
            in(column, values) { update.allowedStatuses = { column, values }; return updateQuery; },
            select(columns) { update.columns = columns; return updateQuery; },
            maybeSingle: async () => {
              state.updates.push(update);
              return { data: { id: 'payout-1', status: values.status }, error: null };
            },
          };
          return updateQuery;
        },
      };
      return query;
    },
  };
  return { supabase, state };
}

function paystackResponse(data) {
  return { ok: true, json: async () => ({ status: true, data }) };
}

function makePayout(overrides = {}) {
  return {
    id: 'payout-1',
    creator_id: 'creator-1',
    beneficiary_id: 'beneficiary-1',
    provider_reference: 'zanny-payout-123',
    amount_minor: 250000,
    currency: 'NGN',
    status: 'requested',
    review_status: 'approved',
    requested_at: '2026-11-23T10:00:00.000Z',
    ...overrides,
  };
}

function makeTransfer(overrides = {}) {
  return {
    reference: 'zanny-payout-123',
    amount: 250000,
    currency: 'NGN',
    status: 'success',
    transfer_code: 'TRF_test',
    recipient: { recipient_code: 'RCP_test' },
    ...overrides,
  };
}

test('Paystack transfer statuses map only to the supported payout states', () => {
  assert.equal(mapPaystackTransferStatus('success'), 'paid');
  assert.equal(mapPaystackTransferStatus('failed'), 'failed');
  assert.equal(mapPaystackTransferStatus('reversed'), 'reversed');
  assert.equal(mapPaystackTransferStatus('pending'), 'processing');
  assert.equal(mapPaystackTransferStatus('otp'), 'processing');
  assert.equal(mapPaystackTransferStatus('unknown'), null);
});

test('reconciles a pending payout only after Paystack verifies reference, amount, NGN and reserved beneficiary', async () => {
  const { supabase, state } = fakeSupabase([makePayout()]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: 'test-secret',
    now: new Date('2026-11-23T10:10:00.000Z'),
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://api.paystack.co/transfer/verify/zanny-payout-123');
      assert.equal(options.headers.Authorization, 'Bearer test-secret');
      assert.equal(options.signal instanceof AbortSignal, true);
      return paystackResponse(makeTransfer());
    },
    logger: { info() {}, warn() {} },
  });

  assert.equal(summary.scanned, 1);
  assert.equal(summary.reconciled, 1);
  assert.equal(summary.errors, 0);
  assert.equal(state.cutoff.column, 'requested_at');
  assert.equal(state.cutoff.value, new Date(Date.parse('2026-11-23T10:10:00.000Z') - DEFAULT_RECONCILIATION_AGE_MS).toISOString());
  assert.equal(state.statuses.column, 'status');
  assert.deepEqual(state.statuses.values, ['requested', 'processing', 'paid']);
  assert.equal(state.order.column, 'updated_at');
  assert.equal(state.limit, MAX_RECONCILIATION_BATCH);
  assert.deepEqual(state.beneficiaryLookups[0], {
    columns: 'provider_recipient_code',
    id: 'beneficiary-1',
    creator_id: 'creator-1',
  });
  assert.equal(state.updates[0].values.status, 'paid');
  assert.equal(state.updates[0].values.completed_at, '2026-11-23T10:10:00.000Z');
  assert.deepEqual(state.updates[0].allowedStatuses.values, ['requested', 'processing', 'paid']);
});

test('does not mutate a payout if verified Paystack transfer recipient differs from the reserved beneficiary', async () => {
  const { supabase, state } = fakeSupabase([makePayout()], 'RCP_reserved');
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: 'test-secret',
    fetchImpl: async () => paystackResponse(makeTransfer({ recipient: { recipient_code: 'RCP_other' } })),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.errors, 1);
  assert.equal(state.updates.length, 0);
});

test('does not mutate a payout when Paystack returns an unknown non-final state', async () => {
  const { supabase, state } = fakeSupabase([makePayout()]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: 'test-secret',
    fetchImpl: async () => paystackResponse(makeTransfer({ status: 'queued' })),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.pending, 1);
  assert.equal(state.updates.length, 0);
});

test('does not mutate a payout when verified amount or currency differs', async () => {
  const { supabase, state } = fakeSupabase([makePayout()]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: 'test-secret',
    fetchImpl: async () => paystackResponse(makeTransfer({ amount: 249999 })),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.errors, 1);
  assert.equal(state.updates.length, 0);
});


test('retries an approved payout submission with the same idempotency key before status reconciliation', async () => {
  const payout = makePayout({ provider: 'zannypay', review_status: 'approved' });
  const { supabase, state } = fakeSupabase([payout]);
  process.env.ZANNYPAY_PARTNER_API_ENABLED = 'true';
  process.env.ZANNYPAY_PARTNER_BASE_URL = 'https://zannypay-backend.onrender.com/api/v1';
  process.env.ZANNYPAY_PARTNER_KEY_ID = 'zannychat-prod-key';
  process.env.ZANNYPAY_PARTNER_HMAC_SECRET = 'a'.repeat(64);
  let submitCalls = 0;
  let statusCalls = 0;
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: 'test-secret',
    submitPartnerRequest: async (path, options) => {
      submitCalls += 1;
      assert.equal(path, '/partner/payouts');
      assert.equal(options.body.idempotencyKey, 'zannychat-payout-payout-1');
      return { payoutId: 'payout-1', status: 'pending', reference: 'zanny-payout-123', amountKobo: 250000, currency: 'NGN' };
    },
    partnerRequest: async (path) => {
      statusCalls += 1;
      assert.equal(path, '/partner/payouts/payout-1');
      return { payoutId: 'payout-1', status: 'pending', reference: 'zanny-payout-123', amountKobo: 250000, currency: 'NGN' };
    },
    now: new Date('2026-11-23T10:10:00.000Z'),
    minimumAgeMs: 0,
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.reconciled, 1);
  assert.equal(submitCalls, 1);
  assert.equal(statusCalls, 1);
  assert.equal(state.updates.length, 2);
});

test('does not reconcile or fail a ZannyPay payout while it is awaiting finance review', async () => {
  const payout = makePayout({ provider: 'zannypay', review_status: 'pending' });
  const { supabase, state } = fakeSupabase([payout]);
  let calls = 0;
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: null,
    partnerRequest: async () => { calls += 1; throw new Error('must not call provider'); },
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.pending, 1);
  assert.equal(summary.errors, 0);
  assert.equal(calls, 0);
  assert.equal(state.updates.length, 0);
});

test('reconciles ZannyPay partner payouts by stable payout ID and exact amount', async () => {
  const payout = makePayout({ provider: 'zannypay' });
  const { supabase, state } = fakeSupabase([payout]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: null,
    partnerRequest: async (path) => {
      assert.equal(path, '/partner/payouts/payout-1');
      return {
        payoutId: 'payout-1',
        amountKobo: 250000,
        currency: 'NGN',
        status: 'completed',
        providerStatus: 'success',
        reference: 'zc-provider-ref',
        transferCode: 'TRF_partner',
      };
    },
    now: new Date('2026-11-23T10:10:00.000Z'),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.reconciled, 1);
  assert.equal(summary.errors, 0);
  assert.equal(state.updates[0].values.status, 'paid');
  assert.equal(state.updates[0].values.provider_reference, 'zc-provider-ref');
  assert.equal(state.updates[0].values.provider_transfer_code, 'TRF_partner');
});


test('releases a ZannyPay reservation after the delayed status lookup confirms no partner payout record exists', async () => {
  const payout = makePayout({ provider: 'zannypay' });
  const { supabase, state } = fakeSupabase([payout]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: null,
    partnerRequest: async () => {
      const error = new Error('not found');
      error.statusCode = 404;
      throw error;
    },
    now: new Date('2026-11-23T10:10:00.000Z'),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.reconciled, 1);
  assert.equal(state.updates[0].values.status, 'failed');
  assert.equal(state.updates[0].values.failure_code, 'partner_payout_not_found');
});

test('does not settle a ZannyPay payout when its returned amount or payout ID differs', async () => {
  const payout = makePayout({ provider: 'zannypay' });
  const { supabase, state } = fakeSupabase([payout]);
  const summary = await reconcilePendingCreatorPayouts({
    supabase,
    secret: null,
    partnerRequest: async () => ({
      payoutId: 'different-payout',
      amountKobo: 250000,
      currency: 'NGN',
      status: 'completed',
      reference: 'zc-provider-ref',
    }),
    logger: { info() {}, warn() {} },
  });
  assert.equal(summary.errors, 1);
  assert.equal(state.updates.length, 0);
});

test('reconciliation stays disabled without Paystack or ZannyPay partner credentials', async () => {
  const { supabase } = fakeSupabase([]);
  const keys = ['ZANNYPAY_PARTNER_API_ENABLED', 'ZANNYPAY_PARTNER_BASE_URL', 'ZANNYPAY_PARTNER_KEY_ID', 'ZANNYPAY_PARTNER_HMAC_SECRET'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  keys.forEach((key) => { delete process.env[key]; });
  const summary = await reconcilePendingCreatorPayouts({ supabase, secret: '' });
  keys.forEach((key) => {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  });
  assert.deepEqual(summary, { skipped: true, reason: 'paystack_not_configured' });
});

test('verified transfer matching requires exact reserved reference, integer amount, currency and recipient code', () => {
  const payout = {
    provider_reference: 'zanny-payout-123',
    amount_minor: 250000,
    currency: 'NGN',
    provider_recipient_code: 'RCP_test',
  };
  assert.equal(transferMatchesPayout(makeTransfer(), payout), true);
  assert.equal(transferMatchesPayout(makeTransfer({ reference: 'another-reference' }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer({ amount: 249999 }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer({ currency: 'USD' }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer({ amount: 250000.5 }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer({ recipient: { recipient_code: 'RCP_other' } }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer({ recipient: null }), payout), false);
  assert.equal(transferMatchesPayout(makeTransfer(), { ...payout, provider_recipient_code: null }), false);
});
