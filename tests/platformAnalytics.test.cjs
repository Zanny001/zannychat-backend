const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209180000_platform_analytics_overview.sql'), 'utf8');

test('platform analytics endpoint is permission-gated, bounded and audited', () => {
  assert.match(route, /router\.get\('\/analytics', requirePlatformPermission\('platform\.analytics\.read'\)/);
  assert.match(route, /list_admin_platform_analytics/);
  assert.match(route, /platform\.analytics\.read/);
  assert.match(route, /targetType: 'platform_analytics'/);
  assert.match(route, /Math\.max\(1, Math\.min\(parsedDays, 30\)\)/);
});

test('analytics RPC exposes aggregate-only metrics and is service-role-only', () => {
  assert.match(migration, /insert into private\.platform_admin_role_permissions/);
  assert.match(migration, /'super_admin', 'platform\.analytics\.read'/);
  assert.match(migration, /create or replace function public\.list_admin_platform_analytics/);
  assert.match(migration, /daily_activity/);
  assert.match(migration, /e\.currency = 'NGN'/);
  assert.match(migration, /private\.admin_audit_events/);
  assert.match(migration, /private\.call_quality_samples/);
  assert.match(migration, /revoke all on function public\.list_admin_platform_analytics\(integer\) from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.list_admin_platform_analytics\(integer\) to service_role/);
  assert.doesNotMatch(migration, /security definer/i);
});
