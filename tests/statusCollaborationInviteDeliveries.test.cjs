const test = require('node:test');
const assert = require('node:assert/strict');
const { retryAt, runStatusCollaborationInviteDeliveries } = require('../src/jobs/statusCollaborationInviteDeliveries');

function createAdmin(job, completeCalls) {
  return {
    async rpc(name, args) {
      if (name === 'claim_status_collaboration_invite_deliveries') {
        assert.equal(args.p_limit, 50);
        return { data: job ? [job] : [], error: null };
      }
      if (name === 'complete_status_collaboration_invite_delivery') {
        completeCalls.push(args);
        return { data: true, error: null };
      }
      throw new Error('Unexpected RPC: ' + name);
    },
    from(table) {
      assert.equal(table, 'profiles');
      return {
        select(columns) {
          assert.equal(columns, 'name');
          return {
            eq(column, value) {
              assert.equal(column, 'id');
              assert.equal(value, 'owner-1');
              return { maybeSingle: async () => ({ data: { name: 'Ari' }, error: null }) };
            },
          };
        },
      };
    },
  };
}

test('retryAt uses bounded exponential backoff', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(new Date(retryAt(1, now)).getTime(), now + 15_000);
  assert.equal(new Date(retryAt(2, now)).getTime(), now + 30_000);
  assert.equal(new Date(retryAt(20, now)).getTime(), now + 15 * 60_000);
});

test('invite delivery sends privacy-safe push data and completes the outbox lease', async () => {
  const completeCalls = [];
  let sentTo = null;
  let message = null;
  const summary = await runStatusCollaborationInviteDeliveries({
    admin: createAdmin({
      delivery_id: 'delivery-1',
      invite_id: 'invite-1',
      status_id: 'status-1',
      owner_id: 'owner-1',
      recipient_id: 'recipient-1',
      attempts: 1,
    }, completeCalls),
    send: async (userId, payload) => {
      sentTo = userId;
      message = payload;
      return { sent: 1, failed: 0 };
    },
    now: Date.UTC(2026, 0, 1),
  });
  assert.equal(summary.sent, 1);
  assert.equal(sentTo, 'recipient-1');
  assert.equal(message.title, 'Status collaboration invitation');
  assert.equal(message.data.type, 'status_collaboration_invitation');
  assert.equal(message.data.statusId, 'status-1');
  assert.equal('text' in message.data, false);
  assert.equal(completeCalls[0].p_status, 'sent');
});

test('muted collaboration invitations are not retried', async () => {
  const completeCalls = [];
  const summary = await runStatusCollaborationInviteDeliveries({
    admin: createAdmin({
      delivery_id: 'delivery-2', invite_id: 'invite-2', status_id: 'status-2',
      owner_id: 'owner-1', recipient_id: 'recipient-2', attempts: 1,
    }, completeCalls),
    send: async () => ({ sent: 0, failed: 0, muted: true }),
    now: Date.UTC(2026, 0, 1),
  });
  assert.equal(summary.expired, 1);
  assert.equal(completeCalls[0].p_status, 'expired');
});

test('missing devices are retried with a bounded next attempt', async () => {
  const completeCalls = [];
  const now = Date.UTC(2026, 0, 1);
  const summary = await runStatusCollaborationInviteDeliveries({
    admin: createAdmin({
      delivery_id: 'delivery-3', invite_id: 'invite-3', status_id: 'status-3',
      owner_id: 'owner-1', recipient_id: 'recipient-3', attempts: 2,
    }, completeCalls),
    send: async () => ({ sent: 0, failed: 0, noTokens: true }),
    now,
  });
  assert.equal(summary.noTokens, 1);
  assert.equal(summary.retried, 1);
  assert.equal(completeCalls[0].p_status, 'failed');
  assert.equal(new Date(completeCalls[0].p_next_attempt_at).getTime(), now + 30_000);
});
