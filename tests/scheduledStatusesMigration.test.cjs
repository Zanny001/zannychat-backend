const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211103000_scheduled_statuses.sql'),
  'utf8'
);

test('scheduled Statuses stay invisible until the scheduled time', () => {
  assert.match(migration, /add column if not exists scheduled_at timestamptz/i);
  assert.match(migration, /s\.scheduled_at is null or s\.scheduled_at <= now\(\)/i);
  assert.match(migration, /insert into public\.status_updates[\s\S]*'only_me'[\s\S]*p_scheduled_for[\s\S]*p_scheduled_for/i);
  assert.match(migration, /set audience = item\.target_audience/i);
});

test('scheduled Status storage and recipient records are private and service-role-only', () => {
  assert.match(migration, /create table if not exists private\.scheduled_statuses/i);
  assert.match(migration, /create table if not exists private\.scheduled_status_recipients/i);
  assert.match(migration, /revoke all on table private\.scheduled_statuses, private\.scheduled_status_recipients from public, anon, authenticated/i);
  assert.match(migration, /grant all on table private\.scheduled_statuses, private\.scheduled_status_recipients to service_role/i);
  assert.match(migration, /grant execute on function public\.create_scheduled_status[\s\S]*to service_role/i);
  assert.match(migration, /grant execute on function public\.deliver_due_scheduled_statuses[\s\S]*to service_role/i);
});

test('scheduled Status delivery is bounded, idempotent and revalidates visibility through the existing gate', () => {
  assert.match(migration, /scheduled_for <= now\(\)/i);
  assert.match(migration, /for update of s skip locked/i);
  assert.match(migration, /s\.ready = true or u\.expires_at <= now\(\)/i);
  assert.match(migration, /on conflict do nothing/i);
  assert.match(migration, /status_audience_recipients/i);
  assert.match(migration, /target_audience in \('contacts','selected_contacts','only_me'\)/i);
  assert.match(migration, /expiry_hours in \(6,12,24,48\)/i);
});

test('scheduled Status creation validates time, media extension, recipient eligibility and bounded queue size', () => {
  assert.match(migration, /interval '5 minutes'[\s\S]*interval '30 days'/i);
  assert.match(migration, /cardinality\(v_recipient_ids\) > 100/i);
  assert.match(migration, /public\.conversation_participants mine[\s\S]*join public\.conversation_participants theirs/i);
  assert.match(migration, /public\.blocked_users b/i);
  assert.match(migration, /public\.status_excluded_users x/i);
  assert.match(migration, /count\(\*\)[\s\S]*>= 50/i);
  assert.match(migration, /'jpg','png','webp','gif','heic','heif'/i);
  assert.match(migration, /'mp4','mov'/i);
});

test('clients cannot create, read early, mutate or directly delete scheduled rows', () => {
  assert.match(migration, /Authorized viewers can read active statuses[\s\S]*scheduled_at is null or scheduled_at <= now\(\)/i);
  assert.match(migration, /Users can publish own statuses[\s\S]*scheduled_at is null/i);
  assert.match(migration, /Users can update own media status path[\s\S]*scheduled_at is null/i);
  assert.match(migration, /Users can delete own statuses[\s\S]*scheduled_at is null/i);
  assert.match(migration, /Owners can read expired own statuses for cleanup[\s\S]*expires_at <= now\(\)/i);
  assert.match(migration, /set audience = 'only_me', scheduled_at = null, expires_at = now\(\)/i);
  assert.match(migration, /set audience = item\.target_audience, scheduled_at = null/i);
});
