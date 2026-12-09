const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209153633_platform_admin_append_only_audit.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');

test('admin audit ledger is private, RLS-protected and append-only', () => {
  assert.match(migration, /create schema if not exists private/i);
  assert.match(migration, /create table if not exists private\.admin_audit_events/i);
  assert.match(migration, /alter table private\.admin_audit_events enable row level security/i);
  assert.match(migration, /revoke all on table private\.admin_audit_events from public, anon, authenticated, service_role/i);
  assert.match(migration, /grant select, insert on table private\.admin_audit_events to service_role/i);
  assert.match(migration, /before update or delete on private\.admin_audit_events/i);
  assert.match(migration, /Administrative audit events are append-only/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = ''/i);
  assert.match(migration, /revoke all on function public\.record_admin_audit_event[\s\S]*from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.record_admin_audit_event[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.list_admin_audit_events[\s\S]*to service_role/i);
});

test('platform admin reads are durably audited and the audit explorer is bounded', () => {
  assert.match(route, /record_admin_audit_event/);
  assert.match(route, /platform\.access\.check/);
  assert.match(route, /platform\.overview\.read/);
  assert.match(route, /platform\.users\.search/);
  assert.match(route, /platform\.audit\.read/);
  assert.match(route, /router\.get\('\/audit', requirePlatformAdmin/);
  assert.match(route, /p_limit: limit/);
  assert.match(route, /p_offset: offset/);
  assert.match(route, /queryLength: query\.length/);
  assert.doesNotMatch(route, /metadata: \{[^}]*query[,}]/);
});
