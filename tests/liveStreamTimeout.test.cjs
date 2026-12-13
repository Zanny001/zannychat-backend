const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worker = require('../src/jobs/liveStreamTimeoutWorker');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261119220130_live_stream_hard_timeout.sql'),
  'utf8',
);
const leaseMigration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261120120000_durable_worker_claim_leases.sql'),
  'utf8',
);
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const heartbeatMigration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261115014920_media_participant_heartbeat_leases.sql'),
  'utf8',
);

test('LIVE has a four-hour server-enforced hard maximum and a ten-minute warning window', () => {
  assert.equal(worker.LIVE_STREAM_MAX_DURATION_SECONDS, 4 * 60 * 60);
  assert.equal(worker.LIVE_STREAM_WARNING_SECONDS, 10 * 60);
  assert.match(migration, /started_at <= now\(\) - interval '4 hours'/);
  assert.match(migration, /started_at <= now\(\) - interval '3 hours 50 minutes'/);
  assert.match(migration, /timeout_warning_sent_at IS NULL/);
  assert.match(leaseMigration, /timeout_warning_claimed_at IS NULL/);
  assert.match(leaseMigration, /timeout_warning_claimed_at < now\(\) - interval '10 minutes'/);
  assert.match(leaseMigration, /mark_live_stream_timeout_warning_sent/);
});

test('hard timeout ends connected creators too while preserving stale-heartbeat cleanup', () => {
  assert.match(migration, /s\.started_at <= now\(\) - interval '4 hours'\s+OR EXISTS/);
  assert.match(migration, /creator\.last_seen_at < p_stale_before/);
  assert.match(migration, /status = 'ended', ended_at = COALESCE\(s\.ended_at, now\(\)\)/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.cleanup_stale_media_participants\(timestamptz\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.cleanup_stale_media_participants\(timestamptz\) TO service_role/);
  assert.match(heartbeatMigration, /CREATE OR REPLACE FUNCTION public\.cleanup_stale_media_participants/);
});

test('timeout warning claim and retry release are service-role-only', () => {
  assert.match(migration, /UPDATE public\.live_streams AS s/);
  assert.match(leaseMigration, /SET timeout_warning_claimed_at = now\(\)/);
  assert.match(leaseMigration, /SET timeout_warning_sent_at = now\(\)/);
  assert.match(migration, /timeout_warning_sent_at IS NULL/);
  assert.match(leaseMigration, /REVOKE ALL ON FUNCTION public\.claim_live_stream_timeout_warnings\(\) FROM PUBLIC, anon, authenticated/);
  assert.match(leaseMigration, /GRANT EXECUTE ON FUNCTION public\.claim_live_stream_timeout_warnings\(\) TO service_role/);
  assert.match(leaseMigration, /release_live_stream_timeout_warning/);
  assert.match(leaseMigration, /GRANT EXECUTE ON FUNCTION public.mark_live_stream_timeout_warning_sent\(uuid\) TO service_role/);
  assert.match(leaseMigration, /GRANT EXECUTE ON FUNCTION public\.release_live_stream_timeout_warning\(uuid\) TO service_role/);
});

test('warning worker remains quiet until the explicitly approved migration exists', async () => {
  const summary = await worker.runLiveStreamTimeoutWarnings({
    admin: { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'claim_live_stream_timeout_warnings not found' } }) },
    send: async () => { throw new Error('must not send before RPC is available'); },
  });
  assert.deepEqual(summary, { claimed: 0, sent: 0, failed: 0, migrationPending: true });
});

test('warning worker releases failed pushes for retry and keeps successful claims', async () => {
  const rpcCalls = [];
  let attempt = 0;
  const summary = await worker.runLiveStreamTimeoutWarnings({
    admin: { rpc: async (name, args) => {
      rpcCalls.push({ name, args });
      if (name === 'claim_live_stream_timeout_warnings') {
        return { data: [
          { recipient_id: 'creator-1', broadcast_id: 'stream-failed', broadcast_title: 'Retry LIVE' },
          { recipient_id: 'creator-2', broadcast_id: 'stream-sent', broadcast_title: 'Sent LIVE' },
        ], error: null };
      }
      return { data: true, error: null };
    } },
    send: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('provider unavailable');
      return { sent: 1 };
    },
  });
  assert.deepEqual(summary, { claimed: 2, sent: 1, failed: 1 });
  assert.deepEqual(rpcCalls.filter((call) => call.name === 'mark_live_stream_timeout_warning_sent'), [
    { name: 'mark_live_stream_timeout_warning_sent', args: { p_broadcast_id: 'stream-sent' } },
  ]);
  assert.deepEqual(rpcCalls.filter((call) => call.name === 'release_live_stream_timeout_warning'), [
    { name: 'release_live_stream_timeout_warning', args: { p_broadcast_id: 'stream-failed' } },
  ]);
});

test('legacy production claim RPC stays quiet when lease acknowledgement RPCs are not deployed', async () => {
  const calls = [];
  const infos = [];
  const errors = [];
  const originalInfo = console.info;
  const originalError = console.error;
  let sends = 0;
  console.info = (...args) => infos.push(args);
  console.error = (...args) => errors.push(args);
  try {
    const summary = await worker.runLiveStreamTimeoutWarnings({
      admin: {
        rpc: async (name, args) => {
          calls.push({ name, args });
          if (name === 'claim_live_stream_timeout_warnings') {
            return { data: [
              { recipient_id: 'creator-1', broadcast_id: 'stream-sent', broadcast_title: 'Sent LIVE' },
              { recipient_id: 'creator-2', broadcast_id: 'stream-failed', broadcast_title: 'Retry LIVE' },
            ], error: null };
          }
          return { data: null, error: { code: 'PGRST202', message: name + ' not found' } };
        },
      },
      send: async () => {
        sends += 1;
        if (sends === 2) throw new Error('provider unavailable');
        return { sent: 1 };
      },
    });
    assert.deepEqual(summary, { claimed: 2, sent: 1, failed: 1 });
    assert.equal(calls.some((call) => call.name === 'mark_live_stream_timeout_warning_sent'), true);
    assert.equal(calls.some((call) => call.name === 'release_live_stream_timeout_warning'), true);
    assert.equal(infos.some((args) => String(args[0]).includes('lease migration pending')), true);
    assert.equal(errors.length, 0);
  } finally {
    console.info = originalInfo;
    console.error = originalError;
  }
});

test('backend starts the warning worker alongside stale participant and replay cleanup', () => {
  assert.match(index, /startLiveStreamTimeoutWarningWorker\(\)/);
  assert.match(index, /startMediaParticipantHeartbeatCleanupWorker\(\)/);
  assert.match(index, /startLiveReplayWorker\(\)/);
});
