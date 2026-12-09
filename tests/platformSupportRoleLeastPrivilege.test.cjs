const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209212000_support_agent_least_privilege.sql'), 'utf8');
const supportRoute = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const dashboard = fs.readFileSync(path.join(root, '..', 'zannychat-admin-dashboard', 'app/page.tsx'), 'utf8');

test('support agent role loses broad people, global audit and overview permissions', () => {
  assert.match(migration, /delete from private\.platform_admin_role_permissions/i);
  assert.match(migration, /where role_key = 'support_agent'/);
  for (const permission of ['people.read','platform.audit.read','platform.overview.read']) assert.ok(migration.includes("'" + permission + "'"));
});

test('support case operations remain gated by dedicated support permissions', () => {
  assert.match(supportRoute, /router\.get\('\/support\/cases', requirePlatformPermission\('support\.read'\)/);
  assert.match(supportRoute, /router\.patch\('\/support\/cases\/:caseId', requirePlatformPermission\('support\.manage'\)/);
  assert.match(supportRoute, /router\.post\('\/support\/cases\/:caseId\/messages', requirePlatformPermission\('support\.manage'\)/);
});
