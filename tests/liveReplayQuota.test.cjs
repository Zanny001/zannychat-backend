const test = require('node:test');
const assert = require('node:assert/strict');
const { getLiveReplayQuotaSummary } = require('../src/services/liveReplayQuota');

function makeAdmin({ quota = null, storageBytes = 0, quotaError = null, storageError = null } = {}) {
  return {
    from(table) {
      assert.equal(table, 'live_replay_quota');
      return {
        select(columns) {
          assert.equal(columns, 'month_start,reserved_seconds,used_seconds,active_replay_id');
          return {
            eq(column, value) {
              assert.equal(column, 'singleton');
              assert.equal(value, true);
              return { maybeSingle: async () => ({ data: quota, error: quotaError }) };
            },
          };
        },
      };
    },
    async rpc(name) {
      assert.equal(name, 'get_live_replay_storage_bytes');
      return { data: storageBytes, error: storageError };
    },
  };
}

const NOW = new Date('2026-12-09T08:00:00.000Z');

test('new month quota is presented as fresh when no previous replay reservation is active', async () => {
  const summary = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ quota: { month_start: '2026-11-01', used_seconds: 101, reserved_seconds: 0, active_replay_id: null } }),
    enabled: true,
    now: NOW,
  });
  assert.equal(summary.monthStart, '2026-12-01');
  assert.equal(summary.monthlyUsedSeconds, 0);
  assert.equal(summary.monthlyReservedSeconds, 0);
  assert.equal(summary.remainingSeconds, 3000);
  assert.equal(summary.remainingMinutes, 50);
  assert.equal(summary.canStart, true);
  assert.equal(summary.blockedReason, 'available');
});

test('current monthly usage includes reservations and preserves a five-minute start reserve', async () => {
  const allowed = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ quota: { month_start: '2026-12-01', used_seconds: 1800, reserved_seconds: 300, active_replay_id: null } }),
    enabled: true,
    now: NOW,
  });
  assert.equal(allowed.remainingSeconds, 900);
  assert.equal(allowed.canStart, true);

  const blocked = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ quota: { month_start: '2026-12-01', used_seconds: 2701, reserved_seconds: 0, active_replay_id: null } }),
    enabled: true,
    now: NOW,
  });
  assert.equal(blocked.remainingSeconds, 299);
  assert.equal(blocked.canStart, false);
  assert.equal(blocked.blockedReason, 'monthly_limit');
});

test('one global active replay prevents another creator from starting a recording', async () => {
  const summary = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ quota: { month_start: '2026-12-01', used_seconds: 0, reserved_seconds: 300, active_replay_id: 'active-replay' } }),
    enabled: true,
    now: NOW,
  });
  assert.equal(summary.activeReplay, true);
  assert.equal(summary.canStart, false);
  assert.equal(summary.blockedReason, 'active_replay');
});

test('a stale month with an active reservation remains blocked until recovery finalizes it', async () => {
  const summary = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ quota: { month_start: '2026-11-01', used_seconds: 101, reserved_seconds: 300, active_replay_id: 'stale-active-replay' } }),
    enabled: true,
    now: NOW,
  });
  assert.equal(summary.resetPending, true);
  assert.equal(summary.canStart, false);
  assert.equal(summary.blockedReason, 'active_replay');
});

test('storage headroom is checked against the 700 MB ceiling and 48 MB maximum output', async () => {
  const allowed = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ storageBytes: 652_000_000 }),
    enabled: true,
    now: NOW,
  });
  assert.equal(allowed.storageRemainingBytes, 48_000_000);
  assert.equal(allowed.canStart, true);

  const blocked = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ storageBytes: 652_000_001 }),
    enabled: true,
    now: NOW,
  });
  assert.equal(blocked.canStart, false);
  assert.equal(blocked.blockedReason, 'storage_limit');
});

test('quota status fails closed when storage accounting is unavailable or replay is disabled', async () => {
  const unavailable = await getLiveReplayQuotaSummary({
    admin: makeAdmin({ storageBytes: Number.NaN }),
    enabled: true,
    now: NOW,
  });
  assert.equal(unavailable.canStart, false);
  assert.equal(unavailable.blockedReason, 'storage_limit');

  const disabled = await getLiveReplayQuotaSummary({
    admin: makeAdmin(),
    enabled: false,
    now: NOW,
  });
  assert.equal(disabled.canStart, false);
  assert.equal(disabled.blockedReason, 'disabled');
});

test('quota query errors are surfaced to the route for fail-closed presentation', async () => {
  await assert.rejects(
    getLiveReplayQuotaSummary({ admin: makeAdmin({ quotaError: new Error('quota read failed') }), enabled: true, now: NOW }),
    /quota read failed/,
  );
  await assert.rejects(
    getLiveReplayQuotaSummary({ admin: makeAdmin({ storageError: new Error('storage read failed') }), enabled: true, now: NOW }),
    /storage read failed/,
  );
});
