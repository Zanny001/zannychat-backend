const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220100946_live_poll_function_security.sql'), 'utf8');

test('LIVE poll RPCs execute as invoker with an empty search path', () => {
  assert.match(migration, /get_live_stream_poll_results\(uuid, uuid\) SECURITY INVOKER/);
  assert.match(migration, /cast_live_stream_poll_vote\(uuid, uuid, integer\) SECURITY INVOKER/);
  assert.match(migration, /SET search_path = ''/);
  assert.doesNotMatch(migration, /SECURITY DEFINER/);
});

test('LIVE poll RPC execution remains restricted to the backend service role', () => {
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.get_live_stream_poll_results\(uuid, uuid\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.get_live_stream_poll_results\(uuid, uuid\) TO service_role/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.cast_live_stream_poll_vote\(uuid, uuid, integer\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.cast_live_stream_poll_vote\(uuid, uuid, integer\) TO service_role/);
});