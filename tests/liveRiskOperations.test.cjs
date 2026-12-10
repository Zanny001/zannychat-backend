const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const route = fs.readFileSync(require('node:path').join(__dirname, '../src/routes/liveRiskOperations.js'), 'utf8');
const index = fs.readFileSync(require('node:path').join(__dirname, '../src/index.js'), 'utf8');

test('LIVE risk operations queue is restricted to independent admin session and finance read permission', () => {
  assert.match(route, /requireAdminSession/);
  assert.match(route, /finance\.economy\.read/);
  assert.match(route, /has_platform_admin_permission/);
  assert.match(route, /Cache-Control', 'no-store'/);
});

test('LIVE risk operations exposes only open, unmatched and failed provider risk events', () => {
  assert.match(route, /live_purchase_risk_events/);
  assert.match(route, /\['open', 'unmatched', 'failed'\]/);
  assert.match(route, /provider_due_at/);
  assert.match(route, /\.limit\(100\)/);
  assert.match(route, /res\\.status\\(403\\)/);
});

test('LIVE risk operations route is mounted under the admin namespace', () => {
  assert.match(index, /require\('\.\/routes\/liveRiskOperations'\)/);
  assert.match(index, /\/live\/admin\/risk-operations/);
});
