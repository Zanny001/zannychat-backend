const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261209215000_harden_authenticated_definer_search_paths.sql'),
  'utf8',
);

const hardenedFunctions = [
  'can_view_status(uuid, uuid)',
  'create_conversation_event(uuid, text, timestamptz, text, text)',
  'get_conversation_read_state(uuid)',
  'get_my_read_cursors()',
  'get_public_profile_details(uuid)',
  'get_visible_presence()',
  'get_visible_profile_avatar_path(uuid)',
  'get_visible_profile_cover_path(uuid)',
  'heartbeat_presence(boolean)',
  'respond_to_conversation_event(uuid, text)',
];

test('all authenticated SECURITY DEFINER RPCs with public in search_path are hardened', () => {
  for (const signature of hardenedFunctions) {
    const escaped = signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(migration, new RegExp('ALTER FUNCTION public\\.' + escaped + ' SET search_path =', 'i'));
  }
  assert.equal((migration.match(/SET search_path = ''/gi) || []).length, hardenedFunctions.length);
});

test('hardening migration changes function resolution only, not RPC execution grants', () => {
  assert.doesNotMatch(migration, /GRANT|REVOKE|DROP FUNCTION|CREATE OR REPLACE FUNCTION/i);
  assert.match(migration, /Every relation and non-catalog helper.*schema-qualified/s);
});
