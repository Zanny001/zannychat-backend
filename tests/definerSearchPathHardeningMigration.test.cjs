const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const migrationPath = path.join(__dirname, '../supabase/migrations/20261110202304_harden_qualified_definer_search_paths_0063.sql');
const migration = fs.readFileSync(migrationPath, 'utf8');

test('reviewed SECURITY DEFINER routines are conditionally pinned to an empty search_path', () => {
  const expected = [
    'public.get_channel_post_stats(uuid[], uuid)',
    'public.get_own_status_view_counts(uuid[])',
    'public.get_conversation_poll_vote_counts(uuid)',
    'public.get_poll_vote_counts_for_ids(uuid, uuid[])',
    'public.cast_poll_vote(uuid, uuid[])',
    'public.cast_poll_vote(uuid, uuid)',
    'public.create_conversation_poll(uuid, text, text[], timestamptz, boolean)',
    'public.create_conversation_poll(uuid, text, text[], timestamptz)',
    'public.set_pinned_message_snapshot()',
    'public.deliver_due_scheduled_messages(integer)',
  ];
  const normalized = migration.replace(/\s+/g, ' ').toLowerCase();
  for (const signature of expected) {
    assert.ok(normalized.includes(signature.toLowerCase()), 'missing reviewed signature ' + signature);
  }
  assert.match(migration, /to_regprocedure\(v_signature\)/i);
  assert.match(migration, /if v_function is not null then[\s\S]*?alter function/i);
  assert.match(migration, /set search_path = %l/i);
});

test('migration is configuration-only and documents its reviewed scope', () => {
  assert.match(migration, /schema-qualify/i);
  assert.doesNotMatch(migration, /\b(drop|truncate|delete from|update|insert into)\b/i);
});
