const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const route = fs.readFileSync(require.resolve('../src/routes/calls.js'), 'utf8');
const admin = fs.readFileSync(require.resolve('../src/routes/platformAdmin.js'), 'utf8');

test('call quality ingestion is authenticated, bounded and tied to the actual call participant', () => {
  assert.match(route, /router\.use\(requireAuth/);
  assert.match(route, /router\.post\('\/:callId\/quality'/);
  assert.match(route, /p_user_id: req\.user\.id/);
  assert.match(route, /record_call_quality_sample/);
  assert.match(route, /makeLimiter\(\{ windowMs: 60 \* 1000, max: 8/);
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209170200_call_quality_telemetry.sql'), 'utf8');
  assert.match(migration, /c\.group_room_id is null/);
  assert.match(migration, /p_user_id in \(c\.caller_id,c\.callee_id\)/);
  assert.match(migration, /v_recent>=6/);
  assert.match(migration, /v_total>=60/);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /to service_role/);
  assert.doesNotMatch(migration, /candidate_ip|ice_candidate|sdp|signal_payload|remote_ip|user_agent/);
});

test('call quality metrics are bounded, permission-gated and audited', () => {
  assert.match(admin, /router\.get\('\/calls\/quality-metrics', requirePlatformPermission\('calls\.read'\)/);
  assert.match(admin, /list_admin_call_quality_metrics/);
  assert.match(admin, /platform\.calls\.quality_metrics\.read/);
  const retention = fs.readFileSync(require.resolve('../supabase/migrations/20261209170300_call_quality_retention.sql'), 'utf8');
  assert.match(retention, /purge-call-quality-samples/);
  assert.match(retention, /interval '30 days'/);
});
