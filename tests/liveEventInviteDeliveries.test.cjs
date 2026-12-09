const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261209070000_live_event_invite_delivery_outbox.sql'), 'utf8');
const workerSource = fs.readFileSync(path.join(__dirname, '../src/jobs/liveEventInviteDeliveries.js'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveEvents.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const render = fs.readFileSync(path.join(__dirname, '../render.yaml'), 'utf8');

test('private LIVE Event invitations are queued atomically by a service-role RPC', () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.live_event_invite_deliveries/);
  assert.match(migration, /UNIQUE \(event_id, invited_user_id, invitation_updated_at\)/);
  assert.match(migration, /FUNCTION public\.queue_live_event_invites/);
  assert.match(migration, /INSERT INTO public\.live_event_invite_deliveries/);
  assert.match(migration, /ON CONFLICT \(event_id, invited_user_id, invitation_updated_at\) DO NOTHING/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.queue_live_event_invites/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.queue_live_event_invites/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL ON public\.live_event_invite_deliveries FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT ALL ON public\.live_event_invite_deliveries TO service_role/);
});

test('invite delivery claims are concurrency-safe, private-event scoped and block-aware', () => {
  assert.match(migration, /FUNCTION public\.claim_live_event_invite_deliveries/);
  assert.match(migration, /FOR UPDATE OF d SKIP LOCKED/);
  assert.match(migration, /e\.visibility = 'private'/);
  assert.match(migration, /e\.status = 'scheduled'/);
  assert.match(migration, /i\.status = 'pending'/);
  assert.match(migration, /d\.attempts < 5/);
  assert.match(migration, /d\.claimed_at < now\(\) - interval '10 minutes'/);
  assert.match(migration, /b\.blocker_id = e\.creator_id AND b\.blocked_id = d\.invited_user_id/);
  assert.match(migration, /b\.blocker_id = d\.invited_user_id AND b\.blocked_id = e\.creator_id/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.claim_live_event_invite_deliveries\(integer\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.claim_live_event_invite_deliveries\(integer\) TO service_role/);
});

test('LIVE Event invite delivery retries with bounded exponential backoff and tracks accepted tickets', async () => {
  const { retryAt, runLiveEventInviteDeliveries } = require('../src/jobs/liveEventInviteDeliveries');
  const now = Date.parse('2026-12-09T07:00:00.000Z');
  assert.equal(retryAt(1, now), '2026-12-09T07:01:00.000Z');
  assert.equal(retryAt(2, now), '2026-12-09T07:02:00.000Z');
  assert.equal(retryAt(10, now), '2026-12-09T07:15:00.000Z');

  const updates = [];
  const admin = {
    rpc: async (name, args) => {
      assert.equal(name, 'claim_live_event_invite_deliveries');
      assert.equal(args.p_limit, 50);
      return { data: [
        { delivery_id: 'delivery-1', event_id: 'event-1', user_id: 'user-1', creator_id: 'creator-1', event_title: 'Creator room', attempts: 1 },
        { delivery_id: 'delivery-2', event_id: 'event-2', user_id: 'user-2', creator_id: 'creator-2', event_title: 'Private class', attempts: 2 },
      ], error: null };
    },
    from: (table) => {
      assert.equal(table, 'live_event_invite_deliveries');
      return { update: (values) => ({
        eq: (column, value) => ({
          eq: async (nextColumn, nextValue) => {
            updates.push({ values, column, value, nextColumn, nextValue });
            return { error: null };
          },
        }),
      }) };
    },
  };
  const sentUsers = [];
  const result = await runLiveEventInviteDeliveries({
    admin,
    now,
    send: async (userId, message) => {
      sentUsers.push({ userId, message });
      return { sent: userId === 'user-1' ? 1 : 0 };
    },
  });
  assert.deepEqual(result, { claimed: 2, sent: 1, failed: 1 });
  assert.deepEqual(sentUsers.map((row) => row.userId), ['user-1', 'user-2']);
  assert.equal(sentUsers[0].message.data.type, 'live_event_invitation');
  assert.equal(updates[0].values.status, 'sent');
  assert.equal(updates[0].values.sent_at, '2026-12-09T07:00:00.000Z');
  assert.equal(updates[1].values.status, 'failed');
  assert.equal(updates[1].values.next_attempt_at, '2026-12-09T07:02:00.000Z');
  assert.equal(updates[1].column, 'id');
  assert.equal(updates[1].value, 'delivery-2');
  assert.equal(updates[1].nextColumn, 'status');
  assert.equal(updates[1].nextValue, 'sending');
});

test('invite outbox is opt-in; direct push remains active while the feature is disabled', () => {
  assert.match(route, /function inviteOutboxEnabled\(\)/);
  assert.match(route, /if \(inviteOutboxEnabled\(\)\)/);
  assert.match(route, /rpc\('queue_live_event_invites'/);
  assert.match(route, /sendPushToUser\(userId/);
  assert.match(workerSource, /claim_live_event_invite_deliveries/);
  assert.match(index, /startLiveEventInviteDeliveryWorker/);
  assert.match(index, /LIVE_EVENT_INVITE_OUTBOX_ENABLED/);
  assert.match(index, /if \(String\(process\.env\.LIVE_EVENT_INVITE_OUTBOX_ENABLED/);
  assert.match(render, /key: LIVE_EVENT_INVITE_OUTBOX_ENABLED\s+value: 'false'/);
});
