const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261209234000_per_user_chat_history_visibility.sql'),
  'utf8',
);

describe('per-user chat history visibility migration', () => {
  test('uses account-scoped markers with row-level security', () => {
    expect(migration).toMatch(/create table if not exists public\.user_hidden_messages/i);
    expect(migration).toMatch(/alter table public\.user_hidden_messages enable row level security/i);
    expect(migration).toMatch(/primary key \(user_id, message_id\)/i);
    expect(migration).toMatch(/user_id = \(select auth\.uid\(\)\)/i);
  });

  test('restrictively filters messages and shared pin snapshots', () => {
    expect(migration).toMatch(/on public\.messages as restrictive for select to authenticated/i);
    expect(migration).toMatch(/on public\.pinned_messages as restrictive for select to authenticated/i);
    expect(migration).toMatch(/h\.message_id = messages\.id/i);
    expect(migration).toMatch(/h\.message_id = pinned_messages\.message_id/i);
  });

  test('exposes only authenticated invoker functions with a fixed search path', () => {
    for (const fn of ['clear_my_conversation_history', 'restore_my_conversation_history', 'get_my_hidden_conversation_history_count']) {
      const start = migration.indexOf('create or replace function public.' + fn);
      const end = migration.indexOf('$function$;', start);
      const block = migration.slice(start, end + 11);
      expect(block).toMatch(/security invoker/i);
      expect(block).toMatch(/set search_path = ''/i);
      expect(migration).toContain('grant execute on function public.' + fn + '(uuid) to authenticated');
      expect(migration).toContain('revoke all on function public.' + fn + '(uuid) from public, anon, authenticated');
    }
  });

  test('never hard-deletes messages or storage objects and supports restoration', () => {
    expect(migration).toMatch(/insert into public\.user_hidden_messages/i);
    expect(migration).toMatch(/delete from public\.user_hidden_messages/i);
    expect(migration).not.toMatch(/delete\s+from\s+public\.messages/i);
    expect(migration).not.toMatch(/delete\s+from\s+storage\.objects/i);
    expect(migration).toMatch(/restore_my_conversation_history/i);
  });
});
