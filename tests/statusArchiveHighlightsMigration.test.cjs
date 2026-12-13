const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261211104000_status_archive_highlights.sql'),
  'utf8'
);

test('Status archive and Highlights use private storage and service-role-only records', () => {
  assert.match(migration, /'status-archive',[\s\S]*false[\s\S]*52428800/i);
  assert.match(migration, /create table if not exists private\.status_archives/i);
  assert.match(migration, /create table if not exists private\.status_highlights/i);
  assert.match(migration, /create table if not exists private\.status_highlight_items/i);
  assert.match(migration, /sort_order integer not null check \(sort_order between 0 and 19\)/i);
  assert.doesNotMatch(migration, /\bposition integer\b/i);
  assert.match(migration, /revoke all on table private\.status_archives, private\.status_highlights, private\.status_highlight_items from public, anon, authenticated/i);
  assert.match(migration, /grant all on table private\.status_archives, private\.status_highlights, private\.status_highlight_items to service_role/i);
});

test('expired Status rows are archived only for their owner and only after expiry', () => {
  assert.match(migration, /s\.user_id = p_owner_id[\s\S]*s\.expires_at <= now\(\)/i);
  assert.match(migration, /v_status\.media_path/i);
  assert.match(migration, /storage\.objects o[\s\S]*o\.bucket_id = 'status-archive'/i);
  assert.match(migration, /delete from public\.status_updates s[\s\S]*s\.user_id = p_owner_id/i);
  assert.match(migration, /retention_expires_at timestamptz not null default \(now\(\) \+ interval '365 days'\)/i);
  assert.match(migration, /list_expired_status_archives_for_cleanup/i);
});

test('Highlights are private, bounded and can only reference the same owner archive', () => {
  assert.match(migration, /char_length\(btrim\(title\)\) between 1 and 32/i);
  assert.match(migration, /cardinality\(v_ids\) > 20/i);
  assert.match(migration, /count\(\*\)[\s\S]*>= 20/i);
  assert.match(migration, /for update[\s\S]*serialize per-owner Highlight creation/i);
  assert.match(migration, /a\.owner_id = p_owner_id[\s\S]*retention_expires_at > now\(\)/i);
  assert.match(migration, /comment on table private\.status_highlights[\s\S]*no public visibility/i);
  const route = fs.readFileSync(path.join(__dirname, '../src/routes/statusArchive.js'), 'utf8');
  assert.match(route, /position: item\.sort_order/);
});
