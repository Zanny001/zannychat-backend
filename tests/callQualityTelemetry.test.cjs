const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const callsRoute = fs.readFileSync(path.join(root, 'src/routes/calls.js'), 'utf8');
const adminRoute = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const telemetryMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209173720_call_quality_telemetry.sql'), 'utf8');
const retentionMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209173748_call_quality_retention.sql'), 'utf8');
const cronSetupMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261124004247_supabase_cron_pk_settlement.sql'), 'utf8');

test('call quality ingestion is authenticated, participant-bound, bounded and rate-limited by the database RPC', () => {
  assert.match(callsRoute, /router\.use\(requireAuth/);
  assert.match(callsRoute, /router\.post\('\/:callId\/quality'/);
  assert.match(callsRoute, /record_call_quality_sample/);
  assert.match(callsRoute, /p_user_id: req\.user\.id/);
  assert.match(callsRoute, /availableOutgoingBitrateKbps/);
  assert.match(callsRoute, /Invalid call quality sample/);
  assert.match(callsRoute, /recorded: data === true/);
});

test('admin quality metrics are aggregate-only and permission/audit protected', () => {
  assert.match(adminRoute, /router\.get\('\/calls\/quality', requirePlatformPermission\('calls\.read'\)/);
  assert.match(adminRoute, /list_admin_call_quality_metrics/);
  assert.match(adminRoute, /platform\.calls\.quality\.read/);
  assert.match(adminRoute, /targetType: 'call_quality_metrics'/);
});

test('call quality migration restores private table constraints, service-role-only access and aggregate RPCs', () => {
  assert.match(telemetryMigration, /create table if not exists private\.call_quality_samples/);
  assert.match(telemetryMigration, /alter table private\.call_quality_samples enable row level security/);
  assert.match(telemetryMigration, /revoke all on table private\.call_quality_samples from anon, authenticated/);
  assert.match(telemetryMigration, /grant select, insert on table private\.call_quality_samples to service_role/);
  assert.match(telemetryMigration, /v_recent >= 6/);
  assert.match(telemetryMigration, /v_total >= 60/);
  assert.match(telemetryMigration, /group_room_id is null/);
  assert.match(telemetryMigration, /grant execute on function public\.record_call_quality_sample/);
  assert.match(telemetryMigration, /grant execute on function public\.list_admin_call_quality_metrics/);
  assert.doesNotMatch(telemetryMigration, /security definer/i);
});

test('call quality retention is scheduled daily and removes samples older than 30 days', () => {
  assert.match(cronSetupMigration, /create extension if not exists pg_cron with schema pg_catalog/i);
  assert.doesNotMatch(retentionMigration, /create extension/i);
  assert.match(retentionMigration, /purge-call-quality-samples/);
  assert.match(retentionMigration, /17 3 \* \* \*/);
  assert.match(retentionMigration, /sampled_at < now\(\) - interval '30 days'/);
});
