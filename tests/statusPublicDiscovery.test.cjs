const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211110000_status_public_discovery_opt_in.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/statusDiscovery.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const discoveryRouter = require('../src/routes/statusDiscovery');

test('Public Status discovery is disabled by default and requires explicit owner opt-in', () => {
  assert.ok(migration.includes('discoverable boolean not null default false'));
  assert.ok(migration.includes('to authenticated, service_role'));
  assert.ok(migration.includes("new.audience = 'public'"));
  assert.ok(migration.includes('Enable public Status discovery before publishing publicly'));
  assert.ok(migration.includes("s.audience = 'public'"));
  assert.ok(migration.includes('d.discoverable = true'));
  assert.ok(migration.includes("not in ('contacts', 'selected_contacts', 'only_me', 'public')"));
  assert.ok(migration.includes('grant execute on function public.create_status_update(text, text, text, integer) to authenticated'));
});

test('Canonical Status visibility retains expiry, scheduled time, block and exclusion checks for public audience', () => {
  assert.ok(migration.includes('s.expires_at > now()'));
  assert.ok(migration.includes('s.scheduled_at is null or s.scheduled_at <= now()'));
  assert.ok(migration.includes('public.blocked_users'));
  assert.ok(migration.includes('public.status_excluded_users'));
  assert.ok(migration.includes('s.audience = \'public\''));
});

test('Public discovery API uses opt-in settings and canonical visibility before signing private media', () => {
  assert.ok(route.includes("router.put('/settings'"));
  assert.ok(route.includes("router.get('/feed'"));
  assert.ok(route.includes(".eq('audience', 'public')"));
  assert.ok(route.includes("status_discovery_preferences"));
  assert.ok(route.includes('get_status_report_target'));
  assert.ok(route.includes("from('muted_status_users')"));
  assert.ok(route.includes('!mutedOwners.has(row.user_id)'));
  assert.ok(route.includes('createSignedUrl'));
  assert.ok(route.includes("privacy?.profile_visibility === 'everyone'"));
  assert.ok(route.includes("privacy?.profile_visibility === 'everyone' && privacy?.photo_visibility === 'everyone'"));
  assert.ok(route.includes("if (!visible.length) {"));
  assert.ok(route.includes("rows.length >= limit * 4 && scannedLast"));
  assert.ok(route.includes('function isSafeStatusMediaPath(row)'));
  assert.ok(route.includes('${row.user_id}/${row.id}/photo.${extension}'));
  assert.ok(route.includes('${row.user_id}/${row.id}/video.${extension}'));
  assert.ok(route.includes('if (isSafeStatusMediaPath(row))'));
  assert.ok(route.includes('Cache-Control'));
  assert.ok(route.includes('created_at.lt.'));
  assert.ok(route.includes('id.lt.'));
  assert.ok(route.includes('created_at.eq.${createdAtValue}'));
  assert.ok(!route.includes('before.toISOString()'));
  assert.ok(route.includes('nextCursor'));
  assert.ok(index.includes("isFeatureEnabled('STATUS_PUBLIC_DISCOVERY_ENABLED')"));
  assert.ok(index.includes("isFeatureEnabled('STATUS_REPORTS_ENABLED')"));
  assert.ok(index.includes("app.use('/status/discovery', statusDiscoveryRouter)"));
});

test('Public discovery cursor continues after a fully filtered batch and preserves visible-page ordering', () => {
  const { buildNextCursor } = discoveryRouter._test;
  const rows = Array.from({ length: 80 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    created_at: `2026-12-12T05:00:${String(index % 60).padStart(2, '0')}.123456Z`,
  }));
  assert.equal(buildNextCursor(rows, [], 20), `${rows[79].created_at}|${rows[79].id}`);
  assert.equal(buildNextCursor(rows, [rows[0], rows[1]], 20), `${rows[79].created_at}|${rows[79].id}`);
  assert.equal(buildNextCursor(rows, rows.slice(0, 20), 20), `${rows[19].created_at}|${rows[19].id}`);
  assert.equal(buildNextCursor(rows.slice(0, 10), [], 20), null);
});

test('Public creator avatars require both profile and photo visibility to be everyone', () => {
  const { isPublicAvatarVisible } = discoveryRouter._test;
  assert.equal(isPublicAvatarVisible({ profile_visibility: 'everyone', photo_visibility: 'everyone' }), true);
  assert.equal(isPublicAvatarVisible({ profile_visibility: 'contacts', photo_visibility: 'everyone' }), false);
  assert.equal(isPublicAvatarVisible({ profile_visibility: 'everyone', photo_visibility: 'contacts' }), false);
  assert.equal(isPublicAvatarVisible({ profile_visibility: 'public', photo_visibility: 'everyone' }), false);
  assert.equal(isPublicAvatarVisible(null), false);
});
