const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/livePolls.js'), 'utf8');
const streams = fs.readFileSync(path.join(__dirname, '../src/routes/liveStreams.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220113000_live_interaction_polls.sql'), 'utf8');

test('LIVE polls require authentication and use shared LIVE visibility, moderation and joined-participant checks', () => {
  assert.match(route, /router\.use\(requireAuth, makeLimiter/);
  assert.match(route, /canViewLiveReplay\(stream, req\.user\.id\)/);
  assert.match(route, /canManage, canVote: Boolean\(participant\)/);
  assert.match(route, /stream\.status === 'live' \? canModerateLive/);
  assert.match(route, /stream\.status === 'live' \? requireJoined/);
  assert.match(route, /canModerateLive\(stream, req\.user\.id\)/);
  assert.match(route, /requireJoined\(poll\.stream_id, req\.user\.id\)/);
  assert.match(streams, /module\.exports\.requireJoined = requireJoined/);
  assert.match(streams, /module\.exports\.canModerateLive = canModerateLive/);
});

test('LIVE poll creation validates question, options, duration and enforces one active poll per stream', () => {
  assert.match(route, /question\.length > 180/);
  assert.match(route, /value\.length < 2 \|\| value\.length > 5/);
  assert.match(route, /item\.length > 60/);
  assert.match(route, /MIN_DURATION_SECONDS = 15/);
  assert.match(route, /MAX_DURATION_SECONDS = 600/);
  assert.match(migration, /live_stream_polls_one_active_per_stream/);
});

test('LIVE poll voting is atomic, append-only and limited to one vote per participant', () => {
  assert.match(route, /cast_live_stream_poll_vote/);
  assert.match(route, /voteError\?\.code === '23505'/);
  assert.match(migration, /live_stream_poll_votes_one_vote_per_user/);
  assert.match(migration, /FOR UPDATE/);
  assert.match(migration, /POLL_CLOSED/);
  assert.match(migration, /live_stream_participants/);
  assert.match(migration, /LIVE_ENDED/);
  assert.match(migration, /NOT_JOINED/);
  assert.match(migration, /REVOKE ALL ON public\.live_stream_poll_votes FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE UPDATE, DELETE, TRUNCATE ON public\.live_stream_poll_votes FROM service_role/);
});

test('LIVE poll results are aggregated server-side and do not expose voter identities', () => {
  assert.match(route, /get_live_stream_poll_results/);
  assert.match(migration, /get_live_stream_poll_results/);
  assert.match(migration, /poll_option\.ordinality/);
  assert.doesNotMatch(migration, /option\.ordinality/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.get_live_stream_poll_results\(uuid, uuid\) TO service_role/);
  assert.doesNotMatch(route, /res\.json\(\{[^}]*user_id/);
});

test('LIVE polls router is mounted before the general LIVE router', () => {
  assert.ok(index.indexOf("app.use('/live/polls', livePollsRouter)") < index.indexOf("app.use('/live', liveStreamsRouter)"));
});
