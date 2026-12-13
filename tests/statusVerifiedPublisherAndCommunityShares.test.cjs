const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const migration = read('supabase/migrations/20261212225742_status_verified_publisher_and_community_shares.sql');
const applicantRoute = read('src/routes/creatorVerification.js');
const adminRoute = read('src/routes/platformCreatorVerification.js');
const channelsRoute = read('src/routes/channels.js');
const index = read('src/index.js');

test('verification migration is a single transaction with one definition per RPC', () => {
  assert.equal((migration.match(/COMMIT;/g) || []).length, 1);
  assert.equal((migration.match(/CREATE OR REPLACE FUNCTION public.update_creator_verification_draft/g) || []).length, 1);
  assert.equal((migration.match(/CREATE OR REPLACE FUNCTION public.submit_creator_verification_application/g) || []).length, 1);
});

test('verification applications, evidence and audit remain private and append-only', () => {
  assert.match(migration, /private\.creator_verification_applications/i);
  assert.match(migration, /private\.creator_verification_evidence/i);
  assert.match(migration, /private\.creator_verification_audit/i);
  assert.match(migration, /creator-verification-evidence','creator-verification-evidence',false/i);
  assert.match(migration, /before update or delete on private\.creator_verification_audit/i);
  assert.match(migration, /revoke all on table private\.creator_verification_applications[\s\S]*from public,anon,authenticated/i);
});

test('approved publisher badge exposes only safe public metadata', () => {
  assert.match(migration, /public\.creator_verified_publishers/i);
  assert.match(migration, /for select to anon,authenticated using\(true\)/i);
  assert.match(migration, /grant select on table public\.creator_verified_publishers to anon,authenticated/i);
  assert.doesNotMatch(migration, /grant insert,update,delete on table public\.creator_verified_publishers to anon,authenticated/i);
  assert.match(migration, /p_decision='approved'[\s\S]*insert into public\.creator_verified_publishers/i);
});

test('verification application submission requires evidence and a single active application', () => {
  assert.match(migration, /creator_verification_one_active_idx/i);
  assert.match(migration, /v_count not between 1 and 5/i);
  assert.match(migration, /creator-verification-evidence/i);
  assert.match(applicantRoute, /createSignedUploadUrl/);
  assert.match(applicantRoute, /10 \* 1024 \* 1024/);
  assert.match(applicantRoute, /add_creator_verification_evidence/);
  assert.match(applicantRoute, /submit_creator_verification_application/);
});

test('admin review is permission-scoped, paginated and signs private evidence briefly', () => {
  assert.match(adminRoute, /creator\.verification\.read/);
  assert.match(adminRoute, /creator\.verification\.review/);
  assert.match(adminRoute, /createSignedUrl\(item\.storage_path, 300/);
  assert.match(adminRoute, /list_admin_creator_verification_applications/);
  assert.match(adminRoute, /review_creator_verification_application/);
});

test('Status-to-channel shares require active public discovery and do not copy source Status text', () => {
  assert.match(migration, /audience='public'/i);
  assert.match(migration, /status_discovery_preferences[\s\S]*discoverable=true/i);
  assert.match(migration, /expires_at>now\(\)/i);
  assert.match(migration, /on delete cascade/i);
  assert.match(migration, /v_body:=coalesce\(nullif\(btrim\(p_caption\),''\),'Shared a Status'\)/i);
  assert.match(channelsRoute, /router\.post\('\/:channelId\/status-shares'/);
  assert.match(channelsRoute, /get_status_report_target/);
  assert.match(channelsRoute, /statusShare:/);
  assert.match(channelsRoute, /status-media/);
});

test('verification and channel share routes are mounted', () => {
  assert.match(index, /creatorVerificationRouter/);
  assert.match(index, /platformCreatorVerificationRouter/);
  assert.match(index, /isFeatureEnabled\('STATUS_VERIFIED_PUBLISHER_ENABLED'\)[\s\S]*?app\.use\('\/creator-verification'/);
  assert.match(index, /isFeatureEnabled\('STATUS_VERIFIED_PUBLISHER_ENABLED'\)[\s\S]*?app\.use\('\/admin\/creator-verification'/);
  assert.match(channelsRoute, /STATUS_VERIFIED_PUBLISHER_ENABLED/);
});

test('applicant evidence upload is authenticated, bounded, private and owner-scoped', () => {
  assert.match(applicantRoute, /router\.use\(requireAuth/);
  assert.match(applicantRoute, /createSignedUploadUrl/);
  assert.match(applicantRoute, /item\.application_id === applicationId/);
  assert.match(applicantRoute, /startsWith\(req\.user\.id/);
  assert.match(applicantRoute, /10 \* 1024 \* 1024/);
  assert.match(migration, /p_storage_path !~ \('\^'\|\|p_actor_id::text/);
  assert.match(migration, /creator_verification_one_active_idx/);
});

test('verification decisions require dedicated admin permissions and append audit events', () => {
  assert.match(adminRoute, /requirePlatformPermission\('creator\.verification\.read'\)/);
  assert.match(adminRoute, /requirePlatformPermission\('creator\.verification\.review'\)/);
  assert.match(migration, /record_admin_audit_event\([\s\S]*platform\.creator_verification\.review/i);
  assert.match(migration, /creator_verification_audit_append_only/);
  assert.ok(migration.includes('not silently revoke'));
  assert.ok(migration.includes('already-approved publisher badge'));
});
