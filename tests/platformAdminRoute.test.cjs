const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const route = fs.readFileSync(path.join(root, 'src/routes/platformAdmin.js'), 'utf8');
const index = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');

test('platform admin access is independently session-authenticated, allowlisted and rate-limited', () => {
  assert.match(route, /router\.use\(requireAdminSession, makeLimiter/);
  assert.match(route, /PLATFORM_ADMIN_USER_IDS/);
  assert.match(route, /router\.get\('\/access'/);
  assert.match(route, /router\.get\('\/overview', requirePlatformPermission\('platform.overview.read'\)/);
  assert.match(route, /status\(403\)/);
  assert.match(route, /status\(503\)/);
  assert.match(route, /Cache-Control', 'no-store'/);
  assert.match(index, /app\.use\(['"]\/admin\/platform['"], platformAdminRouter\)/);
  assert.doesNotMatch(route, /LIVE_PAYOUT_ADMIN_USER_IDS/);
});

test('platform overview returns only bounded aggregate counts and preserves unavailable state', () => {
  assert.match(route, /select\('id', \{ count: 'exact', head: true \}\)/);
  assert.match(route, /countRows\('profiles'\)/);
  assert.match(route, /countRows\('reports'\)/);
  assert.match(route, /value: null, available: false/);
  assert.match(route, /registeredUsers/);
  assert.match(route, /reportsReceived/);
  assert.match(route, /observedAt/);
  assert.match(route, /Counts are exact database aggregates/);
  assert.doesNotMatch(route, /\.select\('\*'/);
  assert.doesNotMatch(route, /message.*body|email|account_number|service_role_key/i);
});

test('platform admin allowlist is documented separately from LIVE economy and payout scopes', () => {
  assert.match(envExample, /PLATFORM_ADMIN_USER_IDS=/);
  assert.match(envExample, /LIVE_ECONOMY_ADMIN_USER_IDS=/);
  assert.match(envExample, /LIVE_PAYOUT_ADMIN_USER_IDS=/);
});

test('platform user directory is paginated, allowlisted and excludes private profile fields', () => {
  assert.match(route, /router\.get\('\/users', requirePlatformPermission\('people.read'\)/);
  assert.match(route, /req\.query\.q/);
  assert.match(route, /query\.length < 2/);
  assert.match(route, /limit > 50/);
  assert.match(route, /offset > 10000/);
  assert.match(route, /select\('id,name,username,avatar_color,online,created_at'/);
  assert.match(route, /\.range\(offset, offset \+ limit - 1\)/);
  assert.doesNotMatch(route, /select\('\*'/);
  const usersRoute = route.slice(route.indexOf("router.get('/users'"), route.indexOf("router.get('/staff'"));
  assert.doesNotMatch(usersRoute, /email|status text|avatar_url|message_id|reason/i);
});

test('creator directory is audited, paginated and excludes payout/earnings details', () => {
  assert.match(route, /router\.get\('\/creators', requirePlatformPermission\('creators.read'\)/);
  assert.match(route, /list_admin_creators/);
  assert.match(route, /platform\.creators\.search/);
  assert.match(route, /queryLength: query\.length/);
  assert.match(route, /total_count/);
  assert.doesNotMatch(route, /payout_account|bank_account|account_number|net_minor|gross_minor/);
});

test('LIVE room operations endpoint is audited and excludes internal room credentials and descriptions', () => {
  assert.match(route, /router\.get\('\/live\/rooms', requirePlatformPermission\('live.rooms.read'\)/);
  assert.match(route, /list_admin_live_rooms/);
  assert.match(route, /platform\.live\.rooms\.search/);
  assert.match(route, /status && !\['live', 'ended'\]\.includes\(status\)/);
  assert.doesNotMatch(route, /room_name|livekit_token|description|participant_identity/);
});

test('calls operations endpoint is permission-scoped, audited and privacy-minimized', () => {
  assert.match(route, /router\.get\('\/calls', requirePlatformPermission\('calls\.read'\)/);
  assert.match(route, /list_admin_call_operations/);
  assert.match(route, /platform\.calls\.search/);
  assert.match(route, /kind && !\['direct', 'group'\]\.includes\(kind\)/);
  assert.match(route, /queryLength: query\.length/);
  assert.doesNotMatch(route, /recording_url|media_token|signal_payload|message_body|room_name/);
});

test('user detail endpoint is permission-scoped, audited and exposes only bounded account aggregates', () => {
  assert.match(route, /router\.get\('\/users\/:userId', requirePlatformPermission\('people\.read'\)/);
  assert.match(route, /get_admin_user_detail/);
  assert.match(route, /platform\.people\.detail\.read/);
  assert.match(route, /Invalid user identifier/);
  assert.match(route, /User not found/);
  assert.doesNotMatch(route, /message_body|email_address|phone_number|password_hash|auth_token/);
});

test('admin account detail never exposes the user-authored profiles.status field', () => {
  const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209162600_remove_profile_status_from_admin_user_detail.sql'), 'utf8');
  assert.match(migration, /drop function if exists public\.get_admin_user_detail/);
  assert.match(migration, /p\.online,p\.created_at/);
  assert.doesNotMatch(migration, /p\.status|status text/);
});
