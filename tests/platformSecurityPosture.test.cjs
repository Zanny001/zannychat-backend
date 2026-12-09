const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209181000_platform_security_posture.sql'), 'utf8');

test('security posture endpoint is permission-gated and audited', () => {
  assert.match(route, /router\.get\('\/security\/posture', requirePlatformPermission\('platform\.security\.read'\)/);
  assert.match(route, /get_admin_security_posture/);
  assert.match(route, /platform\.security\.posture\.read/);
  assert.match(route, /targetType: 'platform_security_posture'/);
});

test('security posture RPC is super-admin-only and reports RLS, grants, functions, sessions and audit', () => {
  assert.match(migration, /'super_admin', 'platform\.security\.read'/);
  assert.match(migration, /create or replace function public\.get_admin_security_posture/);
  for (const token of ['rls_without_policy_tables','no_policy_tables_with_client_grants','security_definer_authenticated_functions','security_definer_anon_functions','security_definer_unpinned_search_path_functions','active_admin_sessions','successful_admin_actions_7d','unsuccessful_admin_actions_7d']) {
    assert.ok(migration.includes(token), 'missing security posture metric: ' + token);
  }
  assert.match(migration, /revoke all on function public\.get_admin_security_posture\(\) from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.get_admin_security_posture\(\) to service_role/);
  assert.doesNotMatch(migration, /security definer/i);
});
