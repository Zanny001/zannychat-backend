const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261209230118_support_storage_policy_helpers_private.sql'),
  'utf8',
);

test('support attachment RLS helpers live outside the exposed public Data API schema', () => {
  assert.match(migration, /create schema if not exists support_storage/i);
  assert.match(migration, /revoke all on schema support_storage from public,anon/i);
  assert.match(migration, /grant usage on schema support_storage to authenticated/i);
  assert.match(migration, /support_storage\.can_access_support_attachment/);
  assert.match(migration, /support_storage\.can_delete_unattached_support_attachment/);
  assert.match(migration, /security definer[\s\S]*?set search_path=''/i);
  assert.match(migration, /revoke all on function support_storage\.can_access_support_attachment\(uuid\) from public,anon,authenticated/i);
  assert.match(migration, /grant execute on function support_storage\.can_access_support_attachment\(uuid\) to authenticated/i);
  assert.match(migration, /revoke all on function support_storage\.can_delete_unattached_support_attachment\(uuid,text\) from public,anon,authenticated/i);
  assert.match(migration, /grant execute on function support_storage\.can_delete_unattached_support_attachment\(uuid,text\) to authenticated/i);
});

test('support Storage policies use only the private helper schema and preserve per-user folder binding', () => {
  const policies = migration.slice(migration.indexOf('drop policy if exists "Support case owners can upload'), migration.indexOf('-- These helpers are no longer needed'));
  assert.match(policies, /support_storage\.can_access_support_attachment/);
  assert.match(policies, /support_storage\.can_delete_unattached_support_attachment/);
  assert.match(policies, /storage\.foldername\(name\)\)\[2\]=\(select auth\.uid\(\)\)::text/);
  assert.doesNotMatch(policies, /public\.can_(access|delete)_support_attachment/);
  assert.match(migration, /drop function if exists public\.can_access_support_attachment\(uuid\)/);
  assert.match(migration, /drop function if exists public\.can_delete_unattached_support_attachment\(uuid,text\)/);
});

test('support helper migration is transactional and does not delete stored customer files or messages', () => {
  assert.match(migration, /^begin;/);
  assert.match(migration, /commit;\s*$/);
  assert.doesNotMatch(migration, /delete\s+from\s+(storage\.objects|private\.platform_support_messages)/i);
});
