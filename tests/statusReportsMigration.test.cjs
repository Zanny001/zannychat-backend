const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/safety.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211100000_status_report_target.sql'),
  'utf8'
);

test('status report target is resolved through the authenticated viewer RLS context', () => {
  const start = route.indexOf("router.post('/report'");
  const end = route.indexOf("\n});", start);
  assert.ok(start >= 0 && end > start);
  const handler = route.slice(start, end);
  assert.match(handler, /statusId/);
  assert.match(handler, /createClient\(supabaseUrl, anonKey/);
  assert.match(handler, /Authorization: `Bearer \${token}`/);
  assert.match(handler, /userClient\.from\('status_updates'\)/);
  assert.match(handler, /\.select\('id, user_id'\)/);
  assert.match(handler, /Status not found or no longer available/);
  assert.match(handler, /resolvedReportedUserId = status\.user_id/);
  assert.match(handler, /status_id: statusId \|\| null/);
});

test('status report schema change is additive and keeps existing report policies intact', () => {
  assert.match(migration, /alter table public\.reports[\s\S]*add column if not exists status_id uuid/i);
  assert.match(migration, /references public\.status_updates \(id\)[\s\S]*on delete set null/i);
  assert.match(migration, /reports_status_id_created_at_idx/i);
  assert.doesNotMatch(migration, /drop table|drop policy|create policy|alter policy|truncate/i);
});
