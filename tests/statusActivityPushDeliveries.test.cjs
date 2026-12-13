const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { retryAt, runStatusActivityPushDeliveries } = require('../src/jobs/statusActivityPushDeliveries');

const root = path.resolve(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261212231517_status_activity_push_outbox.sql'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
const pushClient = fs.readFileSync(path.join(root, 'src/config/pushClient.js'), 'utf8');

function makeAdmin(job, target = { owner_id: 'owner-1' }) {
  const completed = [];
  return {
    completed,
    async rpc(name, args) {
      if (name === 'claim_status_activity_push_deliveries') return { data: job ? [job] : [], error: null };
      if (name === 'get_status_report_target') return { data: target ? [target] : [], error: null };
      if (name === 'complete_status_activity_push_delivery') {
        completed.push(args);
        return { data: true, error: null };
      }
      throw new Error('Unexpected RPC: ' + name);
    },
  };
}

const job = (overrides = {}) => ({
  delivery_id: 'delivery-1',
  status_id: 'status-1',
  actor_id: 'actor-1',
  activity_type: 'status_reply',
  attempts: 1,
  lease_token: 'lease-1',
  ...overrides,
});

test('retry schedule uses bounded exponential backoff', () => {
  const now = 1_800_000_000_000;
  assert.equal(new Date(retryAt(1, now)).getTime() - now, 15_000);
  assert.equal(new Date(retryAt(2, now)).getTime() - now, 30_000);
  assert.equal(new Date(retryAt(20, now)).getTime() - now, 15 * 60_000);
});

test('outbox worker revalidates visibility and sends only privacy-safe generic activity', async () => {
  const admin = makeAdmin(job());
  let delivered;
  const summary = await runStatusActivityPushDeliveries({
    admin,
    now: 1_800_000_000_000,
    send: async (userId, payload) => { delivered = { userId, payload }; return { sent: 1, failed: 0 }; },
  });
  assert.equal(summary.sent, 1);
  assert.equal(delivered.userId, 'owner-1');
  assert.equal(delivered.payload.body, 'Someone replied to your status');
  assert.deepEqual(delivered.payload.data, { type: 'status_reply', statusId: 'status-1' });
  assert.equal(admin.completed[0].p_state, 'sent');
});

test('outbox skips delivery when the actor can no longer view the Status or is its owner', async () => {
  const hiddenAdmin = makeAdmin(job(), null);
  const hidden = await runStatusActivityPushDeliveries({ admin: hiddenAdmin, send: async () => { throw new Error('must not send'); } });
  assert.equal(hidden.skipped, 1);
  assert.equal(hiddenAdmin.completed[0].p_state, 'skipped');

  const ownAdmin = makeAdmin(job(), { owner_id: 'actor-1' });
  const own = await runStatusActivityPushDeliveries({ admin: ownAdmin, send: async () => { throw new Error('must not send'); } });
  assert.equal(own.skipped, 1);
});

test('no device tokens and transient provider errors are retried; exhausted deliveries become dead', async () => {
  const noTokensAdmin = makeAdmin(job());
  const noTokens = await runStatusActivityPushDeliveries({ admin: noTokensAdmin, now: 1_800_000_000_000, send: async () => ({ sent: 0, failed: 0, noTokens: true }) });
  assert.equal(noTokens.retried, 1);
  assert.equal(noTokensAdmin.completed[0].p_state, 'pending');

  const errorAdmin = makeAdmin(job({ attempts: 10 }));
  const exhausted = await runStatusActivityPushDeliveries({ admin: errorAdmin, send: async () => { throw new Error('provider offline'); } });
  assert.equal(exhausted.dead, 1);
  assert.equal(errorAdmin.completed[0].p_state, 'dead');
});

test('outbox schema is private to service role, lease-claimed and minute-grouped', () => {
  assert.match(migration, /status_activity_push_outbox/i);
  assert.match(migration, /TG_TABLE_NAME='status_reactions'/);
  assert.match(migration, /v_source_id:=gen_random_uuid\(\)/);
  assert.match(migration, /for update skip locked/i);
  assert.match(migration, /lease_token/);
  assert.match(migration, /floor\(extract\(epoch from now\(\)\)\/60\)/i);
  assert.match(migration, /revoke all on table public\.status_activity_push_outbox from public,anon,authenticated/i);
  assert.match(index, /isFeatureEnabled\('STATUS_ACTIVITY_PUSH_OUTBOX_ENABLED'\)\) startStatusActivityPushDeliveryWorker\(\)/);
  assert.match(pushClient, /isStatusAlert \? \{ collapseId:/);
});
