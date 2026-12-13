const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/liveCreatorRewardPolicy.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261124064825_live_creator_reward_policy_admin.sql'), 'utf8');
const draftAuditMigration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210152805_audit_live_creator_standard_policy_draft.sql'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');

test('reward policy access is resolved through platform finance RBAC, not a duplicate UUID allowlist', () => {
  assert.match(route, /has_platform_admin_permission/);
  assert.match(route, /finance\.economy\.read/);
  assert.match(route, /finance\.economy\.manage/);
  assert.match(route, /requireRewardPolicyPermission/);
  assert.doesNotMatch(route, /LIVE_ECONOMY_ADMIN_USER_IDS/);
  assert.match(route, /router\.get\('\/access'/);
});

test('reward policy drafts validate basis points, clearance hours and NGN minor units', () => {
  assert.match(route, /creatorShareBps !== 7500/);
  assert.match(route, /clearanceHours < 0 \|\| clearanceHours > 720/);
  assert.match(route, /minimumWithdrawalMinor <= 0/);
  assert.match(migration, /is_active, created_by\)[\s\S]*false, p_admin_id/);
});

test('only explicit activation confirmation can activate a rule through the service-role RPC', () => {
  assert.match(route, /ACTIVATE_CREATOR_REWARD_RULE/);
  assert.match(route, /activate_live_creator_reward_rule/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.activate_live_creator_reward_rule[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.activate_live_creator_reward_rule[\s\S]*TO service_role/);
});

test('reward rule changes are recorded in a service-role-only append-only audit', () => {
  assert.match(migration, /live_creator_reward_rule_audit/);
  assert.match(migration, /BEFORE UPDATE OR DELETE/);
  assert.match(migration, /REVOKE ALL ON public\.live_creator_reward_rule_audit[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /action, previous_rule_id, rule_id/);
});

test('reward policy admin route is mounted behind authentication', () => {
  assert.match(index, /app\.use\('\/live\/admin\/reward-policy', liveCreatorRewardPolicyRouter\)/);
});


test('the production draft audit uses a real Auth administrator but remains replay-safe without one locally', () => {
  assert.match(draftAuditMigration, /join auth\.users u on u\.id = s\.user_id/i);
  assert.match(draftAuditMigration, /if v_admin_count = 0 then\s+return;/i);
  assert.match(draftAuditMigration, /if v_admin_count <> 1 then[\s\S]*ambiguous enabled super administrator/i);
  assert.match(draftAuditMigration, /insert into public\.live_creator_reward_rule_audit/);
});
