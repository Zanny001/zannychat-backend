const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211105000_status_activity_push_notifications.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/internal.js'), 'utf8');
const statusRoute = route.slice(route.indexOf("router.post('/status-activity'"));
const push = fs.readFileSync(path.join(__dirname, '../src/config/pushClient.js'), 'utf8');

test('Status activity push migration adds independent per-device reply and reaction preferences', () => {
  assert.ok(migration.includes('status_replies_enabled boolean not null default true'));
  assert.ok(migration.includes('status_reactions_enabled boolean not null default true'));
  assert.ok(migration.includes('after insert on public.status_replies'));
  assert.ok(migration.includes('after insert on public.status_reactions'));
  assert.ok(migration.includes('app.backend_url'));
  assert.ok(migration.includes('app.webhook_secret'));
  assert.ok(migration.includes('revoke all on function public.notify_status_activity() from public, anon, authenticated'));
});

test('Status activity webhook revalidates the actor visibility before notifying the owner', () => {
  assert.ok(statusRoute.includes("router.post('/status-activity', requireInternalSecret"));
  assert.ok(statusRoute.includes('get_status_report_target'));
  assert.ok(statusRoute.includes('target.owner_id === actorId'));
  assert.ok(statusRoute.includes('Someone replied to your status'));
  assert.ok(statusRoute.includes('Someone reacted to your status'));
  assert.ok(statusRoute.includes("title: 'Status activity'"));
  assert.ok(!statusRoute.includes("from('profiles')"));
  assert.ok(!statusRoute.includes('replyBody'));
});

test('Status push payload contains identifiers only and honors independent preference columns', () => {
  assert.ok(statusRoute.includes('data: { type: activityType, statusId }'));
  assert.ok(push.includes('status_replies_enabled'));
  assert.ok(push.includes('status_reactions_enabled'));
  assert.ok(push.includes('status-silent'));
});
