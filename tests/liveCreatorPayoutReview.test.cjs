const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveCreatorPayoutReview.js'), 'utf8');
const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261124005000_live_creator_payout_review_workflow.sql'),
  'utf8',
);
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
const approvalMigration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210180000_live_creator_payout_request_approval.sql'), 'utf8');
const migrationWorkflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/apply-live-creator-payout-review-migration.yml'), 'utf8');

test('payout review administration uses independent admin sessions and the dedicated staff permission', () => {
  assert.match(route, /requireAdminSession/);
  assert.match(route, /router\.use\(requireAdminSession/);
  assert.match(route, /has_platform_admin_permission/);
  assert.match(route, /finance\.payouts\.review/);
  assert.doesNotMatch(route, /finance\.economy\.manage/);
  assert.doesNotMatch(route, /LIVE_PAYOUT_ADMIN_USER_IDS/);
  assert.doesNotMatch(route, /payoutReviewAdminIds/);
});

test('the access probe reports only the current administrator permission result', () => {
  assert.match(route, /router\.get\('\/access'/);
  assert.match(route, /isAdmin: await hasPayoutReviewPermission\(req\.user\?\.id\)/);
});

test('only staff with payout review permission can access the queue and submit decisions', () => {
  assert.match(route, /router\.get\('\/queue', requirePayoutReviewAdmin/);
  assert.match(route, /router\.post\('\/:creatorId', requirePayoutReviewAdmin/);
  assert.match(route, /verificationReference\.trim\(\)/);
  assert.match(route, /payoutHold/);
});

test('withdrawal approval queue and decisions require payout review permission and audited reasons', () => {
  assert.match(route, /router\\.get\\('\/payouts\/queue', requirePayoutReviewAdmin/);
  assert.match(route, /router\\.post\\('\/payouts\/:payoutId\/decision', requirePayoutReviewAdmin/);
  assert.match(route, /review_live_creator_payout_request/);
  assert.match(approvalMigration, /public\.has_platform_admin_permission\(p_admin_id, 'finance\.payouts\.review'\)/);
  assert.match(approvalMigration, /live_creator_payout_decision_audit_append_only/);
  assert.match(approvalMigration, /payout_review_rejected/);
  assert.match(approvalMigration, /provider = 'zannypay'/);
});

test('verification approvals require an evidence provider and reference', () => {
  assert.match(route, /verificationProvider\.trim\(\)\.length < 2/);
  assert.match(route, /verificationReference\.trim\(\)\.length < 3/);
  assert.match(migration, /new_status <> 'verified'/);
  assert.match(migration, /verification_reference/);
});

test('review decisions and reviewer identity are stored in a service-role-only append-only audit', () => {
  assert.match(migration, /reviewed_by uuid NOT NULL/);
  assert.match(migration, /live_creator_payout_review_audit_append_only/);
  assert.match(migration, /REVOKE ALL ON public\.live_creator_payout_review_audit[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.review_live_creator_payout_profile[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.review_live_creator_payout_profile[\s\S]*TO service_role/);
});

test('admin payout review route is mounted behind authentication', () => {
  assert.match(index, /app\.use\('\/live\/admin\/payout-review', liveCreatorPayoutReviewRouter\)/);
});

test('creator payout review migration is guarded by an exact pending-set check and explicit apply confirmation', () => {
  assert.match(migrationWorkflow, /workflow_dispatch/);
  assert.match(migrationWorkflow, /confirm_production_apply/);
  assert.match(migrationWorkflow, /default: false/);
  assert.match(migrationWorkflow, /EXPECTED="20261209084500"/);
  assert.match(migrationWorkflow, /supabase db push --dry-run --linked/);
  assert.match(migrationWorkflow, /supabase db push --linked --yes/);
  assert.match(migrationWorkflow, /if: inputs\.confirm_production_apply == true/);
  assert.match(migrationWorkflow, /Refusing to continue: production pending migrations do not match/);
});
