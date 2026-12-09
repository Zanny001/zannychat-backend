const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261209080000_live_stream_invite_delivery_outbox.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveStreams.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const render = fs.readFileSync(path.join(__dirname, '../render.yaml'), 'utf8');
const migrationWorkflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/apply-live-invitation-outbox-migrations.yml'), 'utf8');

test('LIVE stream invitation delivery outbox is service-role-only and idempotent per invitation revision', () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.live_stream_invite_deliveries/);
  assert.match(migration, /UNIQUE \(stream_id, invited_user_id, notification_type, invitation_updated_at\)/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL ON public\.live_stream_invite_deliveries FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT ALL ON public\.live_stream_invite_deliveries TO service_role/);
  assert.match(migration, /FUNCTION public\.queue_live_stream_invite_delivery/);
  assert.match(migration, /FUNCTION public\.claim_live_stream_invite_deliveries/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.queue_live_stream_invite_delivery/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.queue_live_stream_invite_delivery/);
});

test('LIVE invite queue validates the current invitation state and both-direction block relationship', () => {
  assert.match(migration, /v_invite\.updated_at/);
  assert.match(migration, /p_notification_type IS NULL/);
  assert.match(migration, /v_invite\.invitation_type <> 'viewer'/);
  assert.match(migration, /v_invite\.status <> 'pending'/);
  assert.match(migration, /v_invite\.requested_by IS DISTINCT FROM v_invite\.user_id/);
  assert.match(migration, /v_stream.visibility <> 'private'/);
  assert.match(migration, /v_stream.allow_guests/);
  assert.match(migration, /v_invite.invited_by IS DISTINCT FROM v_stream.creator_id/);
  assert.match(migration, /b\.blocker_id = v_stream\.creator_id AND b\.blocked_id = p_invited_user_id/);
  assert.match(migration, /b\.blocker_id = p_invited_user_id AND b\.blocked_id = v_stream\.creator_id/);
  assert.match(migration, /ON CONFLICT \(stream_id, invited_user_id, notification_type, invitation_updated_at\) DO NOTHING/);
});

test('LIVE invite delivery claims are concurrency-safe, current-revision-only and bounded', () => {
  assert.match(migration, /FOR UPDATE OF d SKIP LOCKED/);
  assert.match(migration, /s\.status = 'live'/);
  assert.match(migration, /d\.attempts < 5/);
  assert.match(migration, /d\.claimed_at < now\(\) - interval '10 minutes'/);
  assert.match(migration, /i\.updated_at = d\.invitation_updated_at/);
  assert.match(migration, /NOT EXISTS \([\s\S]*?public\.blocked_users/);
});

test('LIVE invite route queues only failed direct pushes when the outbox flag is enabled', () => {
  assert.match(route, /function streamInviteOutboxEnabled\(\)/);
  assert.match(route, /process\.env\.LIVE_STREAM_INVITE_OUTBOX_ENABLED/);
  assert.match(route, /rpc\('queue_live_stream_invite_delivery'/);
  assert.match(route, /if \(acceptedByProvider \|\| !streamInviteOutboxEnabled\(\)\) return acceptedByProvider/);
  assert.match(route, /notifyLiveInviteUsers\(inviteeIds/);
  assert.match(route, /notifyLiveInviteDelivery\(stream\.creator_id, req\.user\.id/);
  assert.match(route, /'viewer_invitation'/);
  assert.match(route, /'guest_invitation'/);
  assert.match(route, /'guest_request'/);
  assert.match(route, /'guest_decision'/);
  assert.match(route, /updated_at: invitationUpdatedAt/);
  assert.match(route, /updated_at: new Date\(\)\.toISOString\(\)/);
  assert.match(index, /startLiveStreamInviteDeliveryWorker/);
  assert.match(index, /LIVE_STREAM_INVITE_OUTBOX_ENABLED/);
  assert.match(render, /key: LIVE_STREAM_INVITE_OUTBOX_ENABLED\s+value: 'false'/);
});

test('LIVE stream invitation worker retries failures with bounded exponential backoff', async () => {
  const { retryAt, notificationFor, runLiveStreamInviteDeliveries } = require('../src/jobs/liveStreamInviteDeliveries');
  const now = Date.parse('2026-12-09T07:00:00.000Z');
  assert.equal(retryAt(1, now), '2026-12-09T07:01:00.000Z');
  assert.equal(retryAt(2, now), '2026-12-09T07:02:00.000Z');
  assert.equal(retryAt(10, now), '2026-12-09T07:15:00.000Z');
  assert.equal(notificationFor({ notification_type: 'guest_decision', notification_data: { status: 'accepted' } }).title, 'You can join as a LIVE guest');
  assert.equal(notificationFor({ notification_type: 'guest_decision', notification_data: { status: 'declined' } }).title, 'LIVE guest request update');
  assert.equal(notificationFor({ notification_type: 'unknown', notification_data: {} }), null);

  const updates = [];
  const admin = {
    rpc: async (name, args) => {
      assert.equal(name, 'claim_live_stream_invite_deliveries');
      assert.equal(args.p_limit, 50);
      return { data: [
        { delivery_id: 'delivery-1', recipient_id: 'user-1', notification_type: 'viewer_invitation', notification_data: { type: 'live_invitation', streamId: 'stream-1' }, attempts: 1 },
        { delivery_id: 'delivery-2', recipient_id: 'user-2', notification_type: 'guest_request', notification_data: { type: 'live_guest_request', streamId: 'stream-2' }, attempts: 2 },
      ], error: null };
    },
    from: (table) => {
      assert.equal(table, 'live_stream_invite_deliveries');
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
  const sent = [];
  const result = await runLiveStreamInviteDeliveries({
    admin,
    now,
    send: async (userId, notification) => {
      sent.push({ userId, notification });
      return { sent: userId === 'user-1' ? 1 : 0 };
    },
  });
  assert.deepEqual(result, { claimed: 2, sent: 1, failed: 1 });
  assert.deepEqual(sent.map((row) => row.userId), ['user-1','user-2']);
  assert.equal(sent[0].notification.data.type, 'live_invitation');
  assert.equal(updates[0].values.status, 'sent');
  assert.equal(updates[1].values.status, 'failed');
  assert.equal(updates[1].values.next_attempt_at, '2026-12-09T07:02:00.000Z');
  assert.equal(updates[1].column, 'id');
  assert.equal(updates[1].value, 'delivery-2');
  assert.equal(updates[1].nextColumn, 'status');
  assert.equal(updates[1].nextValue, 'sending');
});


test('LIVE invitation migrations have an exact-set, dry-run-first production workflow', () => {
  assert.match(migrationWorkflow, /workflow_dispatch/);
  assert.match(migrationWorkflow, /confirm_production_apply/);
  assert.match(migrationWorkflow, /environment: production/);
  assert.match(migrationWorkflow, /20261209070000 20261209080000/);
  assert.match(migrationWorkflow, /supabase db push --dry-run --linked/);
  assert.match(migrationWorkflow, /supabase db push --linked --yes/);
  assert.match(migrationWorkflow, /Production pending migration set changed; refusing apply/);
  assert.match(migrationWorkflow, /Unexpected pending migrations remain after apply/);
});
