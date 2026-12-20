const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveHighlights.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220101935_live_replay_highlights.sql'), 'utf8');
const immutableMigration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220102021_live_replay_highlights_immutable.sql'), 'utf8');

test('Replay highlights are authenticated and only replay owners can create or delete them', () => {
  assert.match(route, /router\.use\(requireAuth, makeLimiter/);
  assert.match(route, /replay\.creator_id !== req\.user\.id/);
  assert.match(route, /eq\('creator_id', req\.user\.id\)/);
  assert.match(route, /module\.exports = router/);
});

test('Highlight time ranges are validated against ready replay duration and safe limits', () => {
  assert.match(route, /MAX_HIGHLIGHT_SECONDS = 60/);
  assert.match(route, /MAX_HIGHLIGHTS_PER_REPLAY = 20/);
  assert.match(route, /replay\.status !== 'ready'/);
  assert.match(route, /endSeconds > durationSeconds/);
  assert.match(migration, /live_replay_highlights_max_60_seconds/);
});

test('Highlights are private metadata only and do not copy or expose replay files', () => {
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL ON public\.live_replay_highlights FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT SELECT, INSERT, DELETE ON public\.live_replay_highlights TO service_role/);
  assert.match(immutableMigration, /REVOKE ALL ON public\.live_replay_highlights FROM service_role/);
  assert.match(immutableMigration, /GRANT SELECT, INSERT, DELETE ON public\.live_replay_highlights TO service_role/);
  assert.doesNotMatch(route, /file_path|createSignedUrl|storage\.from/);
});

test('Highlights route is mounted before the general LIVE router', () => {
  assert.ok(index.indexOf("app.use('/live/highlights', liveHighlightsRouter)") < index.indexOf("app.use('/live', liveStreamsRouter)"));
});