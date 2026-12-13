const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261213155000_channel_status_share_compatibility.sql'),
  'utf8',
);
const route = fs.readFileSync(path.join(__dirname, '../src/routes/channels.js'), 'utf8');

test('channel discovery schema contains the optional Status-share column queried by the feed', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS status_id uuid/i);
  assert.match(migration, /REFERENCES public\.status_updates\(id\) ON DELETE CASCADE/i);
  assert.match(migration, /channel_posts_one_status_share_idx/);
  assert.match(migration, /channel_posts_status_id_idx/);
  assert.match(route, /status_id/);
  assert.doesNotMatch(migration, /creator_verification|creator_verified_publishers/i);
});
