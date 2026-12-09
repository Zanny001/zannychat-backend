const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209154123_platform_admin_safety_cases.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/platformSafetyAdmin.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');

test('staff safety data is private, RLS protected and service-role-only', () => {
  assert.match(migration, /create table if not exists private\.admin_safety_cases/i);
  assert.match(migration, /create table if not exists private\.admin_safety_case_notes/i);
  assert.match(migration, /alter table private\.admin_safety_cases enable row level security/i);
  assert.match(migration, /alter table private\.admin_safety_case_notes enable row level security/i);
  assert.match(migration, /revoke all on table private\.admin_safety_cases, private\.admin_safety_case_notes from public, anon, authenticated, service_role/i);
  assert.match(migration, /grant select, insert, update on table private\.admin_safety_cases to service_role/i);
  assert.match(migration, /grant select, insert on table private\.admin_safety_case_notes to service_role/i);
  assert.match(migration, /before update or delete on private\.admin_safety_case_notes/i);
  assert.match(migration, /before delete on private\.admin_safety_cases/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /grant execute on function public\.create_admin_safety_case[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.update_admin_safety_case[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.add_admin_safety_case_note[\s\S]*to service_role/i);
});

test('staff safety APIs require platform admin sessions and audit all sensitive reads', () => {
  assert.match(route, /router\.use\(requireAdminSession/);
  assert.match(route, /requirePlatformPermission\('safety.read'\)/);
  assert.match(route, /requirePlatformPermission\('safety.case.manage'\)/);
  assert.match(route, /router\.get\('\/reports'/);
  assert.match(route, /router\.get\('\/cases'/);
  assert.match(route, /router\.post\('\/cases'/);
  assert.match(route, /router\.patch\('\/cases\/:caseId'/);
  assert.match(route, /router\.post\('\/cases\/:caseId\/notes'/);
  assert.match(route, /platform\.safety\.reports\.read/);
  assert.match(route, /platform\.safety\.cases\.read/);
  assert.match(route, /platform\.safety\.case\.notes\.read/);
  assert.match(route, /platformAdminIds\(\)\.has\(assignedTo\.toLowerCase\(\)\)/);
  assert.match(route, /p_reason: reason\.trim\(\)/);
  assert.match(index, /app\.use\(['"]\/admin\/platform\/safety['"], platformSafetyAdminRouter\)/);
  assert.doesNotMatch(route, /\.from\(['"]reports['"]\)/);
  assert.doesNotMatch(route, /\.from\(['"]messages['"]\)/);
});

test('case creation uses a named unique constraint to avoid PL/pgSQL output-column ambiguity', () => {
  const fix = fs.readFileSync(path.join(root, 'supabase/migrations/20261209154507_fix_admin_safety_case_create_conflict.sql'), 'utf8');
  assert.match(fix, /on conflict on constraint admin_safety_cases_report_id_key do nothing/i);
  assert.match(fix, /where safety_case\.report_id = p_report_id/i);
  assert.match(fix, /p_severity is null/);
  assert.match(fix, /p_category is null/);
});

test('specific safety router is mounted before the general platform router to avoid double middleware', () => {
  const safetyMount = index.indexOf("app.use('/admin/platform/safety', platformSafetyAdminRouter)");
  const generalMount = index.indexOf("app.use('/admin/platform', platformAdminRouter)");
  assert.ok(safetyMount >= 0 && generalMount >= 0 && safetyMount < generalMount);
});
