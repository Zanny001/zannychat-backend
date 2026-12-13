const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211095000_status_report_visibility_rpc.sql'),
  'utf8'
);

test('Status report target resolver reuses canonical visibility and is service-role-only', () => {
  assert.match(migration, /create or replace function public\.get_status_report_target\([\s\S]*p_status_id uuid[\s\S]*p_viewer_id uuid/i);
  assert.match(migration, /security definer[\s\S]*set search_path = ''/i);
  assert.match(migration, /set_config\('request\.jwt\.claim\.sub', p_viewer_id::text, true\)/i);
  assert.match(migration, /set_config\('request\.jwt\.claims', jsonb_build_object\('sub', p_viewer_id\)::text, true\)/i);
  assert.match(migration, /public\.can_view_status\(p_status_id, p_viewer_id\)/i);
  assert.match(migration, /revoke all on function public\.get_status_report_target\(uuid, uuid\) from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.get_status_report_target\(uuid, uuid\) to service_role/i);
});
