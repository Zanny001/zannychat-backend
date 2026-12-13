const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/safety.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211100000_status_report_target.sql'),
  'utf8'
);

test('status report target is resolved through the authenticated viewer policy RPC', () => {
  const start = route.indexOf("router.post('/report'");
  const end = route.indexOf("\n});", start);
  assert.ok(start >= 0 && end > start);
  const handler = route.slice(start, end);
  assert.ok(handler.includes("process.env.STATUS_REPORTS_ENABLED"));
  assert.ok(handler.includes('Status reporting is not available yet'));
  assert.ok(handler.includes('statusId'));
  assert.ok(handler.includes("supabaseAdmin.rpc('get_status_report_target'"));
  assert.ok(handler.includes('p_status_id: statusId'));
  assert.ok(handler.includes('p_viewer_id: req.user.id'));
  assert.ok(handler.includes('visibleTargets'));
  assert.ok(handler.includes('Status not found or no longer available'));
  assert.ok(handler.includes('resolvedReportedUserId = status.owner_id'));
  assert.ok(handler.includes('status_id: statusId || null'));
});

test('status report schema change is additive and keeps existing report policies intact', () => {
  assert.match(migration, /alter table public\.reports[\s\S]*add column if not exists status_id uuid/i);
  assert.match(migration, /references public\.status_updates \(id\)[\s\S]*on delete set null/i);
  assert.match(migration, /reports_status_id_created_at_idx/i);
  assert.doesNotMatch(migration, /drop table|drop policy|create policy|alter policy|truncate/i);
});
