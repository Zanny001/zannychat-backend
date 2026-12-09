const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209161217_platform_admin_channel_content_ops.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');

test('channel and content report RPCs are service-role-only and security invoker', () => {
  assert.match(migration, /security invoker/i);
  assert.match(migration, /public\.channel_post_reports/);
  assert.match(migration, /left\(coalesce\(post\.body,comment\.body\),500\)/);
  assert.match(migration, /grant execute on function public\.list_admin_channels[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.list_admin_channel_reports[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.review_admin_channel_report[\s\S]*to service_role/i);
  assert.match(migration, /public\.record_admin_audit_event/);
  assert.match(migration, /platform\.content\.report\.review/);
});

test('channel directory and report review endpoints enforce content permissions and audit reads', () => {
  assert.ok(route.includes("router.get('/channels', requirePlatformPermission('content.read')"));
  assert.ok(route.includes("router.get('/content/reports', requirePlatformPermission('content.read')"));
  assert.ok(route.includes("router.patch('/content/reports/:reportId', requirePlatformPermission('content.manage')"));
  assert.match(route, /platform\.content\.channels\.read/);
  assert.match(route, /platform\.content\.reports\.read/);
  assert.match(route, /p_reason: reason\.trim\(\)/);
});
