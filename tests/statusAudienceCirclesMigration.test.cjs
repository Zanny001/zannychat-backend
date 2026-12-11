const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211102000_status_audience_circles.sql'),
  'utf8'
);

test('custom Status circles are owner-scoped, RLS-protected and bounded', () => {
  assert.match(migration, /create table if not exists public\.status_audience_circles/i);
  assert.match(migration, /create table if not exists public\.status_audience_circle_members/i);
  assert.match(migration, /alter table public\.status_audience_circles enable row level security/i);
  assert.match(migration, /alter table public\.status_audience_circle_members enable row level security/i);
  assert.match(migration, /grant select, insert, update, delete on table public\.status_audience_circles to authenticated/i);
  assert.match(migration, /grant select, delete on table public\.status_audience_circle_members to authenticated/i);
  assert.doesNotMatch(migration, /grant (?:insert|update|select, insert|select, update) on table public\.status_audience_circle_members to authenticated/i);
  assert.match(migration, /owner_id = \(select auth\.uid\(\)\)/i);
  assert.match(migration, /cardinality\(v_ids\) > 100/i);
});

test('circle membership is contact- and block-checked and never bypasses status visibility', () => {
  assert.match(migration, /conversation_participants mine[\s\S]*join public\.conversation_participants theirs/i);
  assert.match(migration, /public\.blocked_users b[\s\S]*b\.blocker_id = v_owner/i);
  assert.ok(migration.includes('constraint status_audience_circle_members_owner_not_member check (owner_id <> member_id)'));
  assert.ok(migration.includes('candidate.member_id = v_owner'));
  assert.match(migration, /replace_status_audience_circle_members/);
  assert.match(migration, /status_audience_recipients and can_view_status remains the final gate/i);
  assert.doesNotMatch(migration, /alter table public\.status_updates[\s\S]*disable row level security/i);
});
