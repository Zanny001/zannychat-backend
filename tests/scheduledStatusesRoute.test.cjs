const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/statusScheduling.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');

test('scheduled Status API is authenticated, feature-gated and time-bounded', () => {
  assert.match(route, /router\.use\(requireAuth, conversationsLimiter\)/);
  assert.match(route, /STATUS_SCHEDULING_ENABLED/);
  assert.match(route, /5 \* 60_000/);
  assert.match(route, /30 \* 24 \* 60 \* 60_000/);
  assert.match(route, /create_scheduled_status/);
  assert.match(route, /list_scheduled_statuses/);
  assert.match(route, /confirm_scheduled_status_upload/);
  assert.match(route, /cancel_scheduled_status/);
  assert.match(route, /finalize_cancel_scheduled_status/);
});

test('scheduled Status media is removed before the cancelled placeholder is finalized', () => {
  const remove = route.indexOf("storage.from('status-media').remove([mediaPath])");
  const finalize = route.indexOf("rpc('finalize_cancel_scheduled_status'");
  assert.ok(remove >= 0 && finalize > remove);
  assert.match(route, /if \(storageError\)[\s\S]*return res\.status\(500\)/);
});

test('scheduled Status route and worker are mounted only behind the feature flag', () => {
  assert.match(index, /isFeatureEnabled\('STATUS_SCHEDULING_ENABLED'\)[\s\S]*app\.use\('\/status\/scheduled', statusSchedulingRouter\)/);
  assert.match(index, /STATUS_SCHEDULING_ENABLED[\s\S]*startScheduledStatusWorker\(\)/);
});
