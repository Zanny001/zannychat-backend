const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '..', 'supabase', 'migrations', '20261217100000_zannychat_numeric_identity.sql'),
  'utf8',
);

test('numeric ZannyChat IDs are allocated for existing and newly registered accounts', () => {
  assert.match(migration, /add column if not exists public\.profiles/i);
  assert.match(migration, /profiles_zannychat_id_unique/i);
  assert.match(migration, /lpad\(floor\(random\(\) \* 10000000000\)/i);
  assert.match(migration, /where zannychat_id is null or btrim\(zannychat_id\) = ''/i);
  assert.match(migration, /create or replace function public\.handle_new_user\(\)/i);
  assert.match(migration, /insert into public\.profiles\s*\(id, name, username, zannychat_id\)/i);
  assert.match(migration, /alter column zannychat_id set not null/i);
  assert.match(migration, /zannychat_id ~ '\^\[0-9\]\{10\}\$'/i);
});

test('numeric IDs are immutable and only the owner can retrieve their own ID', () => {
  assert.match(migration, /guard_zannychat_id_immutable/i);
  assert.match(migration, /old\.zannychat_id is distinct from new\.zannychat_id/i);
  assert.match(migration, /create or replace function public\.get_my_zannychat_id\(\)/i);
  assert.match(migration, /where p\.id = auth\.uid\(\)/i);
  assert.match(migration, /revoke all on function public\.get_my_zannychat_id\(\) from public, anon/i);
  assert.match(migration, /grant execute on function public\.get_my_zannychat_id\(\) to authenticated/i);
});

test('exact numeric ID lookup is bounded, privacy-aware, and rate-limited', () => {
  assert.match(migration, /lookup_public_profile_by_zannychat_id\(p_zannychat_id text\)/i);
  assert.match(migration, /v_query !~ '\^\[0-9\]\{10\}\$'/i);
  assert.match(migration, /people_search_limits/i);
  assert.match(migration, /v_request_count > 30/i);
  assert.match(migration, /coalesce\(d\.profile_visibility, 'everyone'\) <> 'nobody'/i);
  assert.match(migration, /coalesce\(d\.profile_visibility, 'everyone'\) <> 'contacts'/i);
  assert.match(migration, /b\.blocker_id = v_viewer and b\.blocked_id = p\.id/i);
  assert.match(migration, /b\.blocker_id = p\.id and b\.blocked_id = v_viewer/i);
  assert.match(migration, /public\.can_view_profile_avatar\(p\.id\)/i);
  assert.match(migration, /revoke all on function public\.lookup_public_profile_by_zannychat_id\(text\) from public, anon/i);
  assert.match(migration, /grant execute on function public\.lookup_public_profile_by_zannychat_id\(text\) to authenticated/i);
  const projection = migration.match(/returns table\s*\(([\s\S]*?)\)\s*language/i)?.[1] || '';
  assert.doesNotMatch(projection, /email|phone|raw_user_meta_data/i);
});
