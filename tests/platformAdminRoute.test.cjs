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

test('call diagnostics endpoint reads only aggregated allow-listed telemetry and is audited', () => {
  assert.match(route, /router\.get\('\/calls\/diagnostics', requirePlatformPermission\('calls\.read'\)/);
  assert.match(route, /list_admin_client_diagnostic_summary/);
  assert.match(route, /platform\.calls\.diagnostics\.read/);
  assert.match(route, /\[1, 7, 30\]\.includes\(days\)/);
  assert.match(route, /p_sector: 'calls'/);
  assert.doesNotMatch(route, /componentStack|request_url|message_body|user_email/);
});

test('client diagnostics persistence stores only redacted, allow-listed error metadata without user identity', () => {
  const source = fs.readFileSync(require.resolve('../src/routes/clientDiagnostics.js'), 'utf8');
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165000_platform_client_diagnostic_telemetry.sql'), 'utf8');
  assert.match(source, /safeDiagnosticText/);
  assert.match(source, /record_client_diagnostic_event/);
  assert.match(source, /persisted/);
  assert.match(migration, /private\.client_diagnostic_events/);
  assert.match(migration, /received_at < now\(\)-interval '30 days'/);
  assert.doesNotMatch(migration, /user_id|email|ip_address|component_stack|request_url/);
  assert.match(migration, /grant execute on function public\.list_admin_client_diagnostic_summary/);
});

test('support admin APIs enforce scoped permissions, audit reads and require reasons for changes', () => {
  assert.match(route, /router\.get\('\/support\/cases', requirePlatformPermission\('support\.read'\)/);
  assert.match(route, /router\.get\('\/support\/cases\/:caseId', requirePlatformPermission\('support\.read'\)/);
  assert.match(route, /router\.patch\('\/support\/cases\/:caseId', requirePlatformPermission\('support\.manage'\)/);
  assert.match(route, /router\.post\('\/support\/cases\/:caseId\/messages', requirePlatformPermission\('support\.manage'\)/);
  assert.match(route, /platform\.support\.cases\.search/);
  assert.match(route, /platform\.support\.case\.read/);
  assert.match(route, /reason.length < 5/);
  assert.match(route, /add_admin_support_message/);
});

test('user support routes scope cases to authenticated actor and hide internal notes', () => {
  const source = fs.readFileSync(require.resolve('../src/routes/support.js'), 'utf8');
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165500_platform_support_case_management.sql'), 'utf8');
  assert.match(source, /router\.use\(requireAuth/);
  assert.match(source, /p_user_id: req\.user\.id/);
  assert.match(source, /create_support_case/);
  assert.match(source, /reply_my_support_case/);
  assert.match(migration, /m\.internal_note=false/);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /private\.platform_support_messages/);
  assert.match(migration, /grant execute on function public\.list_admin_support_messages/);
  assert.match(migration, /platform\.support\.case\.updated/);
  assert.doesNotMatch(migration, /grant execute on function public\.create_support_case[^;]+ to authenticated/);
});

test('support assignee directory is limited to enabled support staff and audited', () => {
  assert.match(route, /router\.get\('\/support\/assignees', requirePlatformPermission\('support\.manage'\)/);
  assert.match(route, /list_support_assignees/);
  assert.match(route, /platform\.support\.assignees\.read/);
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165600_support_assignee_directory.sql'), 'utf8');
  assert.match(migration, /s\.enabled=true/);
  assert.match(migration, /'support_agent','super_admin'/);
  assert.match(migration, /SECURITY INVOKER/i);
  assert.match(migration, /to service_role/);
});

test('support case detail includes the private lifecycle timeline for authorized staff', () => {
  assert.match(route, /list_admin_support_events/);
  assert.match(route, /eventCount/);
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165700_support_case_timeline.sql'), 'utf8');
  assert.match(migration, /private\.platform_support_events/);
  assert.match(migration, /e\.case_id=p_case_id/);
  assert.match(migration, /SECURITY INVOKER/i);
  assert.match(migration, /to service_role/);
});

test('support message authors can be removed without blocking retained case-history cleanup', () => {
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165800_support_message_author_retention.sql'), 'utf8');
  assert.match(migration, /alter column author_id drop not null/);
  assert.match(migration, /foreign key \(author_id\) references auth\.users\(id\) on delete set null/);
});

test('support metrics are permission-gated, audited and report actual response/resolution durations', () => {
  assert.match(route, /router\.get\('\/support\/metrics', requirePlatformPermission\('support\.read'\)/);
  assert.match(route, /list_admin_support_metrics/);
  assert.match(route, /platform\.support\.metrics\.read/);
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209165900_support_response_metrics.sql'), 'utf8');
  assert.match(migration, /first_staff_response_at/);
  assert.match(migration, /median_first_response_minutes/);
  assert.match(migration, /median_resolution_minutes/);
  assert.match(migration, /percentile_cont\(0\.5\)/);
  assert.match(migration, /SECURITY INVOKER/i);
  assert.match(migration, /to service_role/);
});

test('public support replies send a generic push while internal notes never notify customers', () => {
  assert.match(route, /if \(!internalNote\)/);
  assert.match(route, /sendPushToUser/);
  assert.match(route, /type: 'support_reply'/);
  assert.match(route, /messageId: data/);
  assert.match(route, /Your support request #/);
  assert.match(route, /notification = \{ acceptedByExpo: 0, failed: 0, noTokens: true, skipped: internalNote \}/);
  assert.doesNotMatch(route, /body: body\.slice|body: body,/);
});

test('LIVE participant moderation is permission-gated, reason-required, audited and media-aware', () => {
  assert.match(route, /router\.get\('\/live\/rooms\/:streamId\/participants', requirePlatformPermission\('live\.reports\.read'\)/);
  assert.match(route, /router\.post\('\/live\/rooms\/:streamId\/participants\/:userId\/remove', requirePlatformPermission\('live\.participants\.moderate'\)/);
  assert.match(route, /router\.post\('\/live\/rooms\/:streamId\/participants\/:userId\/restore', requirePlatformPermission\('live\.participants\.moderate'\)/);
  assert.match(route, /removeRoomParticipant\(stream\.room_name, userId\)/);
  assert.match(route, /platform\.live\.participant\.remove\.requested/);
  assert.match(route, /platform\.live\.participant\.removed/);
  assert.match(route, /mediaDisconnected: false/);
  assert.match(route, /role !== 'viewer'/);
  assert.match(route, /canRequestToRejoin: true/);
  assert.match(route, /sendPushToUser/);
  assert.match(route, /reason.length < 5/);
  const migration = fs.readFileSync(require.resolve('../supabase/migrations/20261209170100_live_participant_admin_moderation.sql'), 'utf8');
  assert.match(migration, /live\.participants\.moderate/);
  assert.match(migration, /trust_safety/);
});

test('LIVE moderation uses only supported immutable audit outcome values', () => {
  assert.doesNotMatch(route, /outcome: 'attempted'|outcome: 'partial'/);
  assert.match(route, /outcome: 'success'.*stage: 'requested'/);
  assert.match(route, /outcome: 'failure'.*mediaDisconnected: false/);
});


test('whole-room LIVE termination is super-admin scoped, reason-required, audited and cleanup-retryable', () => {
  assert.match(route, /router\.post\('\\/live\\/rooms\\/:streamId\\/terminate', requirePlatformPermission\('live\.rooms\.terminate'\)/);
  assert.match(route, /stopAdminRoomReplays\(streamId\)/);
  assert.match(route, /deleteLiveKitRoom\(stream\.room_name\)/);
  assert.match(route, /end_live_stream/);
  assert.match(route, /Promise\.allSettled/);
  assert.match(route, /cleanupPending: true/);
  assert.match(route, /platform\.live\.room\.termination\.requested/);
  assert.match(route, /platform\.live\.room\.terminated/);
  assert.match(route, /outcome: 'failure'/);
  assert.match(route, /reason\.length < 5/);
  assert.doesNotMatch(route, /LIVE_PAYOUT_ADMIN_USER_IDS/);
  const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209173000_live_room_admin_termination_permission.sql'), 'utf8');
  assert.match(migration, /'super_admin','live\.rooms\.terminate'/);
  assert.doesNotMatch(migration, /trust_safety/);
});
