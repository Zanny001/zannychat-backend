const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/statusArchive.js'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');

test('archive endpoints are authenticated, feature-gated and owner-scoped', () => {
  assert.match(route, /router\.use\(requireAuth, conversationsLimiter\)/);
  assert.match(route, /STATUS_ARCHIVE_ENABLED/);
  assert.match(route, /req\.user\.id/);
  assert.match(route, /list_expired_statuses_for_archive/);
  assert.match(route, /finalize_status_archive/);
  assert.match(route, /list_status_archives/);
  assert.match(route, /create_status_highlight/);
  assert.match(route, /list_status_highlights/);
  assert.match(route, /delete_status_highlight/);
  assert.match(index, /isFeatureEnabled\('STATUS_ARCHIVE_ENABLED'\)[\s\S]*app\.use\('\/status\/archive', statusArchiveRouter\)/);
});

test('expired media is copied into private archive storage before live status finalization', () => {
  const expiredRoute = route.slice(route.indexOf("router.post('/expired'"), route.indexOf("router.get('/',"));
  const download = expiredRoute.indexOf("storage.from('status-media').download");
  const upload = expiredRoute.indexOf("storage.from('status-archive')");
  const finalize = expiredRoute.indexOf("rpc('finalize_status_archive'");
  assert.ok(download >= 0 && upload > download && finalize > upload);
  assert.match(route, /isSafeOwnerStatusPath/);
  assert.match(route, /failed: failed \+ \(more \? 1 : 0\)/);
  assert.match(route, /mark_status_archive_source_cleaned/);
});

test('archive and Highlight media are signed only by the owner-authenticated backend', () => {
  assert.match(route, /createSignedUrl\(mediaPath, 300\)/);
  assert.match(route, /router\.get\('\/highlights'/);
  assert.match(route, /list_status_highlight_items/);
  assert.match(route, /media_url: await signArchivePath/);
  assert.match(route, /router\.delete\('\/highlights\/:highlightId'/);
});
