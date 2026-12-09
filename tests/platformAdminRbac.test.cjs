const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209160007_platform_admin_staff_rbac.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const safety = fs.readFileSync(path.join(root, 'src/routes/platformSafetyAdmin.js'), 'utf8');

test('staff RBAC registry is private, RLS-protected and service-role-only', () => {
  assert.match(migration, /create table if not exists private\.platform_admin_staff/i);
  assert.match(migration, /create table if not exists private\.platform_admin_role_permissions/i);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /revoke all on table private\.platform_admin_staff, private\.platform_admin_role_permissions from public, anon, authenticated, service_role/i);
  assert.match(migration, /grant select, insert, update on table private\.platform_admin_staff to service_role/i);
  assert.match(migration, /grant select on table private\.platform_admin_role_permissions to service_role/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /grant execute on function public\.has_platform_admin_permission[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.upsert_platform_admin_staff[\s\S]*to service_role/i);
  assert.match(migration, /9db699e7-9aab-4102-b296-981b73be0e10/);
});

test('super administrator is explicitly denied payout-review and payout-execution scopes', () => {
  const superAdminSeed = migration.slice(migration.indexOf("select 'super_admin'"), migration.indexOf("on conflict do nothing;"));
  assert.match(superAdminSeed, /platform\.staff\.manage/);
  assert.match(superAdminSeed, /safety\.case\.manage/);
  assert.doesNotMatch(superAdminSeed, /finance\.payouts\.review|finance\.payouts\.execute/);
  assert.match(migration, /'payout_reviewer','finance\.payouts\.review'/);
});

test('staff role updates require management permission, a reason and protect the last super administrator', () => {
  assert.match(migration, /platform\.staff\.manage/);
  assert.match(migration, /length\(p_reason\) < 5/);
  assert.match(migration, /Cannot disable or demote the last enabled super administrator/);
  assert.match(migration, /platform\.staff\.permission\.update/);
  assert.match(route, /router\.get\('\/staff', requirePlatformPermission\('platform.staff.read'\)/);
  assert.match(route, /router\.put\('\/staff\/:userId', requirePlatformPermission\('platform.staff.manage'\)/);
});

test('platform endpoints enforce least-privilege scopes and fail closed on permission service errors', () => {
  assert.match(route, /function requirePlatformPermission\(permission\)/);
  assert.match(route, /has_platform_admin_permission/);
  assert.match(route, /data !== true/);
  assert.match(route, /status\(403\)/);
  assert.match(route, /status\(503\)/);
  assert.match(route, /requirePlatformPermission\('people.read'\)/);
  assert.match(route, /requirePlatformPermission\('creators.read'\)/);
  assert.match(route, /requirePlatformPermission\('live.rooms.read'\)/);
  assert.match(route, /requirePlatformPermission\('live.reports.review'\)/);
  assert.match(route, /requirePlatformPermission\('platform.audit.read'\)/);
  assert.match(safety, /requirePlatformPermission\('safety.read'\)/);
  assert.match(safety, /requirePlatformPermission\('safety.case.manage'\)/);
});

test('staff assignment target must be an existing profile and cannot remove the final super administrator', () => {
  const hardening = fs.readFileSync(path.join(root, 'supabase/migrations/20261209160227_validate_platform_admin_staff_targets.sql'), 'utf8');
  assert.match(hardening, /exists \(select 1 from public\.profiles p where p\.id = p_user_id\)/);
  assert.match(hardening, /Cannot disable or demote the last enabled super administrator/);
  assert.match(hardening, /platform\.staff\.manage/);
});

test('only an enabled super administrator may grant or change super-admin roles', () => {
  const safeguard = fs.readFileSync(path.join(root, 'supabase/migrations/20261209160540_restrict_super_admin_role_grants.sql'), 'utf8');
  assert.match(safeguard, /v_actor_is_super/);
  assert.match(safeguard, /Only an enabled super administrator may grant or change a super administrator role/);
  assert.match(safeguard, /p_role_key = 'super_admin'/);
});

test('admin access context returns only the authenticated staff member permissions', () => {
  const permissionsMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209160804_list_platform_admin_permissions.sql'), 'utf8');
  assert.match(permissionsMigration, /security invoker/i);
  assert.match(permissionsMigration, /private\.platform_admin_role_permissions/);
  assert.match(permissionsMigration, /grant execute on function public\.list_platform_admin_permissions\(uuid\) to service_role/i);
  assert.match(route, /list_platform_admin_permissions/);
  assert.match(route, /permissions\.includes\('platform\.overview\.read'\)/);
  assert.match(route, /return res\.json\(\{ isAdmin, permissions \}\)/);
});


test('LIVE economy write access is separate from read access and payout review', () => {
  const financePermission = fs.readFileSync(path.join(root, 'supabase/migrations/20261209234200_platform_finance_economy_manage_permission.sql'), 'utf8');
  assert.match(financePermission, /'super_admin', 'finance\.economy\.manage'/);
  assert.doesNotMatch(financePermission, /finance_analyst|payout_reviewer|finance\.payouts\.review/);
  assert.match(migration, /'finance_analyst','finance\.economy\.read'/);
  assert.match(migration, /'payout_reviewer','finance\.payouts\.review'/);
});
