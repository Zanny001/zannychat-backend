const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209210000_platform_admin_session_activity.sql'), 'utf8');
const authMiddleware = fs.readFileSync(path.join(root, 'src/middleware/requireAdminSession.js'), 'utf8');
const registryMigration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209163000_platform_admin_session_registry.sql'), 'utf8');

test('successful independent admin session checks update last_seen_at at most once per five minutes', () => {
  assert.match(migration, /update private\.platform_admin_sessions s/i);
  assert.match(migration, /set last_seen_at\s*=\s*now\(\)/i);
  assert.match(migration, /last_seen_at is null or s\.last_seen_at <= now\(\) - interval '5 minutes'/i);
  assert.match(migration, /s\.revoked_at is null/);
  assert.match(migration, /s\.expires_at > now\(\)/);
  assert.match(migration, /s\.session_hash = p_session_hash/);
  assert.match(migration, /s\.admin_id = p_admin_id/);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /set search_path = ''/i);
});

test('session activity RPC remains service-role-only and is called by the verified token middleware', () => {
  assert.match(migration, /revoke all on function public\.is_platform_admin_session_active\(uuid,uuid,text\) from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.is_platform_admin_session_active\(uuid,uuid,text\) to service_role/i);
  assert.match(authMiddleware, /rpc\('is_platform_admin_session_active'/);
  assert.match(registryMigration, /last_seen_at timestamptz/);
});
