const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211101000_admin_status_report_context.sql'),
  'utf8'
);

test('staff report intake exposes Status context without changing the existing report RPC grants', () => {
  assert.match(migration, /drop function if exists public\.list_admin_safety_reports\(integer, integer\)/i);
  assert.match(migration, /status_id uuid[\s\S]*status_text text[\s\S]*status_media_kind text[\s\S]*status_created_at timestamptz[\s\S]*status_expires_at timestamptz/i);
  assert.match(migration, /left join public\.status_updates s on s\.id = r\.status_id/i);
  assert.match(migration, /language sql[\s\S]*security invoker[\s\S]*set search_path = ''/i);
  assert.match(migration, /revoke all on function public\.list_admin_safety_reports\(integer, integer\) from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.list_admin_safety_reports\(integer, integer\) to service_role/i);
});
