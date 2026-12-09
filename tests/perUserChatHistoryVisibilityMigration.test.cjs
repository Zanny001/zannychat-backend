const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261209234000_per_user_chat_history_visibility.sql'),
  'utf8',
);

test('cleared chat history is represented by account-scoped reversible markers', () => {
  assert.match(migration, /create table if not exists public\.user_hidden_messages/i);
  assert.match(migration, /primary key \(user_id, message_id\)/i);
  assert.match(migration, /alter table public\.user_hidden_messages enable row level security/i);
  assert.match(migration, /user_id = \(select auth\.uid\(\)\)/i);
  assert.match(migration, /conversation_participants/i);
});

test('hidden messages and shared pin snapshots are filtered with restrictive RLS policies', () => {
  assert.match(migration, /on public\.messages as restrictive for select to authenticated/i);
  assert.match(migration, /on public\.pinned_messages as restrictive for select to authenticated/i);
  assert.match(migration, /h\.message_id = messages\.id/i);
  assert.match(migration, /h\.message_id = pinned_messages\.message_id/i);
});

test('clear, restore and count RPCs are authenticated invoker functions with an empty search path', () => {
  for (const fn of ['clear_my_conversation_history', 'restore_my_conversation_history', 'get_my_hidden_conversation_history_count']) {
    const block = migration.slice(migration.indexOf('create or replace function public.' + fn), migration.indexOf('$function$;', migration.indexOf('create or replace function public.' + fn)) + 11);
    assert.match(block, /security invoker/i, fn);
    assert.match(block, /set search_path = ''/i, fn);
    assert.match(migration, new RegExp('grant execute on function public\\.' + fn + '\\\(uuid\\) to authenticated', 'i'), fn);
  }
});

test('clearing history never hard-deletes messages or stored attachments and is reversible', () => {
  assert.match(migration, /insert into public\.user_hidden_messages/i);
  assert.match(migration, /delete from public\.user_hidden_messages/i);
  assert.doesNotMatch(migration, /delete\s+from\s+public\.messages/i);
  assert.doesNotMatch(migration, /delete\s+from\s+storage\.objects/i);
  assert.match(migration, /restore_my_conversation_history/i);
});
