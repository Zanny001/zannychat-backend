const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211105000_status_activity_push_notifications.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/internal.js'), 'utf8');
const push = fs.readFileSync(path.join(__dirname, '../src/config/pushClient.js'), 'utf8');

test('Status activity push migration adds independent per-device reply and reaction preferences', () => {
  assert.match(migration, /status_replies_enabled boolean not null default true/);
  assert.match(migration, /status_reactions_enabled boolean not null default true/);
  assert.match(migration, /after insert on public\.status_replies/);
  assert.match(migration, /after insert on public\.status_reactions/);
  assert.match(migration, /app\.backend_url/);
  assert.match(migration, /app\.webhook_secret/);
  assert.match(migration, /revoke all on function public\.notify_status_activity\(\) from public, anon, authenticated/);
});

test('Status activity webhook revalidates the actor visibility before notifying the owner', () => {
  assert.match(route, /router\.post\('\/status-activity', requireInternalSecret/);
  assert.match(route, /get_status_report_target/);
  assert.match(route, /target\.owner_id === actorId/);
  assert.match(route, /Someone replied to your status/);
  assert.match(route, /Someone reacted to your status/);
  assert.match(route, /title: 'Status activity'/);
  assert.doesNotMatch(route, /from\('profiles'\)/);
  assert.doesNotMatch(route, /data: \{[^}]*replyBody/);
});

test('Status push payload contains identifiers only and honors independent preference columns', () => {
  assert.match(route, /data: \{ type: activityType, statusId \}/);
  assert.match(push, /status_replies_enabled/);
  assert.match(push, /status_reactions_enabled/);
  assert.match(push, /status-silent/);
});
