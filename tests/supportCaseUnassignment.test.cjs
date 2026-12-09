const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209211000_support_case_unassignment.sql'), 'utf8');

test('support case updates distinguish unchanged assignment from an explicit unassignment', () => {
  assert.match(route, /hasAssigneeChange = Object\.prototype\.hasOwnProperty\.call\(req\.body \|\| \{\}, 'assignedStaffId'\)/);
  assert.match(route, /p_clear_assignee: hasAssigneeChange && assignedStaffId === null/);
  assert.match(route, /hasAssigneeChange && assignedStaffId !== null && !UUID\.test/);
});

test('support unassignment is reasoned, transactional, audited and retains enabled-agent validation', () => {
  assert.match(migration, /drop function if exists public\.update_admin_support_case\(uuid,uuid,text,text,uuid,text\)/);
  assert.match(migration, /p_clear_assignee boolean default false/);
  assert.match(migration, /if p_clear_assignee and p_assigned_staff_id is not null/);
  assert.match(migration, /when p_clear_assignee then null/);
  assert.match(migration, /s\.enabled = true/);
  assert.match(migration, /s\.role_key in \('support_agent','super_admin'\)/);
  assert.match(migration, /for update/);
  assert.match(migration, /'assigneeCleared',coalesce\(p_clear_assignee,false\)/);
  assert.match(migration, /record_admin_audit_event/);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /revoke all on function public\.update_admin_support_case\(uuid,uuid,text,text,uuid,text,boolean\) from public,anon,authenticated/);
  assert.match(migration, /grant execute on function public\.update_admin_support_case\(uuid,uuid,text,text,uuid,text,boolean\) to service_role/);
});
