const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209155628_platform_admin_live_report_review.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');

test('LIVE report review RPCs are service-role-only and update report plus audit atomically', () => {
  assert.match(migration, /security invoker/i);
  assert.match(migration, /review_admin_live_report/);
  assert.match(migration, /for update/);
  assert.match(migration, /v_before\.status not in \('open','reviewing'\)/);
  assert.match(migration, /public\.record_admin_audit_event/);
  assert.match(migration, /platform\.live\.report\.review/);
  assert.match(migration, /revoke all on function public\.review_admin_live_report[\s\S]*from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.review_admin_live_report[\s\S]*to service_role/i);
});

test('platform LIVE report queue is audited and status updates require a reason', () => {
  assert.match(route, /router\.get\('\/live\/reports', requirePlatformPermission\\('live.reports.read'\\)/);
  assert.match(route, /router\.patch\('\/live\/reports\/:reportId', requirePlatformPermission\\('live.reports.review'\\)/);
  assert.match(route, /platform\.live\.reports\.read/);
  assert.match(route, /p_reason: reason\.trim\(\)/);
  assert.match(route, /\['reviewing','resolved','dismissed'\]\.includes\(status\)/);
  assert.doesNotMatch(route, /livekit_token|room_name|bank_account|account_number/);
});
