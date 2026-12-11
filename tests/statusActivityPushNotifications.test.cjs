const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211105000_status_activity_push_notifications.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/internal.js'), 'utf8');
const statusRoute = route.slice(route.indexOf("router.post('/status-activity'"));
const push = fs.readFileSync(path.join(__dirname, '../src/config/pushClient.js'), 'utf8');

test('Status activity push migration adds independent per-device reply and reaction preferences', () => {
  assert.match(migration, /status_replies_enabled boolean not null default true/);
  assert.match(migration, /status_reactions_enabled boolean not null default true/);
  assert.match(migration, /after insert on public\\.status_replies/);
  assert.match(migration, /after insert on public\\.status_reactions/);
  assert.match(migration, /app\\.backend_url/);
  assert.match(migration, /app\\.webhook_secret/);
  assert.match(migration, /revoke all on function public\\.notify_status_activity\\(\\) from public, anon, authenticated/);
});

test('Status activity webhook revalidates the actor visibility before notifying the owner', () => {
  assert.match(statusRoute, /router\\.post\\('\\/status-activity', requireInternalSecret/);
  assert.match(statusRoute, /get_status_report_target/);
  assert.match(statusRoute, /target\\.owner_id === actorId/);
  assert.match(statusRoute, /Someone replied to your status/);
  assert.match(statusRoute, /Someone reacted to your status/);
  assert.match(statusRoute, /title: 'Status activity'/);
  assert.doesNotMatch(statusRoute, /from\\('profiles'\\)/);
  assert.doesNotMatch(statusRoute, /data: \\{[^}]*replyBody/);
});

test('Status push payload contains identifiers only and honors independent preference columns', () => {
  assert.match(statusRoute, /data: \\{ type: activityType, statusId \\}/);
  assert.match(push, /status_replies_enabled/);
  assert.match(push, /status_reactions_enabled/);
  assert.match(push, /status-silent/);
});
