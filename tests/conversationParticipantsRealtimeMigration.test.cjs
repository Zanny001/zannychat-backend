const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const sql = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261117003943_publish_conversation_participants_realtime.sql'),
  'utf8',
);

test('conversation participant realtime publication migration is safe on replay', () => {
  assert.match(sql, /do \$migration\$/i);
  assert.match(sql, /pg_catalog\.pg_publication/i);
  assert.match(sql, /pg_catalog\.pg_publication_tables/i);
  assert.match(sql, /pubname = 'supabase_realtime'/i);
  assert.match(sql, /schemaname = 'public'/i);
  assert.match(sql, /tablename = 'conversation_participants'/i);
  assert.match(sql, /alter publication supabase_realtime add table public\.conversation_participants/i);
});
