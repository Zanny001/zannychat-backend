const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/platformSafetyAdmin.js'), 'utf8');

test('Trust and Safety case assignment uses the enabled platform staff directory', () => {
  assert.match(route, /router\.patch\('\/cases\/:caseId'/);
  assert.match(route, /router.get\\('\\/assignees', requirePlatformPermission\\('safety\\.case\\.manage'\\)/);
  assert.match(route, /list_platform_admin_staff/);
  assert.match(route, /platform\\.safety\\.assignees\\.read/);
  assert.match(route, /member\.enabled === true/);
  assert.match(route, /\['trust_safety', 'super_admin'\]/);
  assert.match(route, /Safety cases can only be assigned to enabled Trust & Safety staff/);
  assert.doesNotMatch(route, /platformAdminIds\(\)/);
});

test('case assignment remains protected by safety.case.manage and audited RPC update', () => {
  assert.match(route, /requirePlatformPermission\('safety\.case\.manage'\)/);
  assert.match(route, /update_admin_safety_case/);
  assert.match(route, /p_actor_id: req\.user\.id/);
  assert.match(route, /p_reason: reason\.trim\(\)/);
});
