const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveQuestions.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220134609_live_audience_questions.sql'), 'utf8');

test('LIVE Q&A is authenticated, rate-limited and respects room visibility and membership', () => {
  assert.match(route, /router\.use\(requireAuth, makeLimiter/);
  assert.match(route, /canViewLiveReplay\(stream, req\.user\.id\)/);
  assert.match(route, /requireJoined\(streamId, req\.user\.id\)/);
  assert.match(route, /canModerateLive\(stream, req\.user\.id\)/);
});

test('LIVE Q&A validates bounded questions and limits open questions per participant', () => {
  assert.match(route, /MAX_QUESTION_LENGTH = 500/);
  assert.match(route, /MAX_OPEN_QUESTIONS_PER_USER = 5/);
  assert.match(route, /question\.length > MAX_QUESTION_LENGTH/);
});

test('Only creator and assigned moderators can answer or pin questions', () => {
  assert.match(route, /Only the LIVE creator or an assigned moderator can manage questions/);
  assert.match(route, /update\.answered_by = update\.answer \? req\.user\.id : null/);
  assert.match(route, /hasPinned && typeof req\.body\.pinned !== 'boolean'/);
});

test('LIVE Q&A does not expose asker identities and records stay private to the backend service', () => {
  assert.match(route, /id: row.id, streamId: row.stream_id,/);
  assert.doesNotMatch(route, /askerId: row\.asker_id/);
  assert.match(route, /MAX_QUESTIONS_PER_STREAM = 100/);
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL ON public\.live_stream_questions FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT SELECT, INSERT, UPDATE, DELETE ON public\.live_stream_questions TO service_role/);
});

test('LIVE Q&A router is mounted before the general LIVE stream router', () => {
  assert.ok(index.indexOf("app.use('/live/questions', liveQuestionsRouter)") < index.indexOf("app.use('/live', liveStreamsRouter)"));
});
