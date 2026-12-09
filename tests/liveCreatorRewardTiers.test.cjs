const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const migration = fs.readFileSync(path.join(root, 'supabase/migrations/20261209110500_live_creator_revenue_share_tiers.sql'), 'utf8');
const route = fs.readFileSync(path.join(root, 'src/routes/liveCreatorRewardPolicy.js'), 'utf8');
const earnings = fs.readFileSync(path.join(root, 'src/routes/liveCreatorEarnings.js'), 'utf8');

test('the standard reward rule is 75% and premium creator tiers are fixed at 77% and 80%', () => {
  assert.match(migration, /live_creator_reward_rules_standard_share_only[\s\S]*CHECK \(creator_share_bps = 7500\)/);
  assert.match(migration, /tier_key = 'high_performing' AND creator_share_bps = 7700/);
  assert.match(migration, /tier_key = 'elite' AND creator_share_bps = 8000/);
  assert.match(route, /creatorShareBps !== 7500/);
});

test('premium tiers require a staff-reviewed reason and internal evidence reference', () => {
  assert.match(migration, /p_tier_key IN \('high_performing', 'elite'\)[\s\S]*v_evidence IS NULL/);
  assert.match(migration, /p_evidence_reference/);
  assert.match(migration, /p_reason IS NULL/);
  assert.match(route, /evidenceReference/);
  assert.match(route, /reason/);
});

test('creator tier assignment is serialized, server-owned and audited append-only', () => {
  assert.match(migration, /pg_advisory_xact_lock\(hashtextextended\('live-creator-reward-tier:'/);
  assert.match(migration, /live_creator_reward_tier_audit/);
  assert.match(migration, /BEFORE UPDATE OR DELETE ON public\.live_creator_reward_tier_audit/);
  assert.match(migration, /REVOKE ALL ON public\.live_creator_reward_tier_assignments FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE ALL ON public\.live_creator_reward_tier_audit FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.set_live_creator_reward_tier/);
  assert.match(migration, /TO service_role/);
});

test('every gift earning snapshots its tier and exact share before the ledger insert commits', () => {
  assert.match(migration, /live_creator_reward_tier_snapshot/);
  assert.match(migration, /BEFORE INSERT ON public\.live_creator_earnings_ledger/);
  assert.match(migration, /NEW\.creator_tier_key := v_tier_key/);
  assert.match(migration, /NEW\.creator_share_bps := v_share_bps/);
  assert.match(migration, /FLOOR\(NEW\.gross_minor::numeric \* v_share_bps \/ 10000\)/);
  assert.match(migration, /NEW\.platform_fee_minor := NEW\.gross_minor - NEW\.net_minor/);
  assert.match(earnings, /creator_tier_key,creator_share_bps/);
});

test('only the existing LIVE economy administrator can manage tiers through authenticated routes', () => {
  assert.match(route, /router\.get\('\/tiers', requireRewardPolicyAdmin/);
  assert.match(route, /router\.get\('\/tiers\/audit', requireRewardPolicyAdmin/);
  assert.match(route, /router\.post\('\/tiers\/:creatorId', requireRewardPolicyAdmin/);
  assert.match(route, /LIVE_ECONOMY_ADMIN_USER_IDS/);
  assert.match(route, /supabaseAdmin\.rpc\('set_live_creator_reward_tier'/);
  assert.doesNotMatch(route, /LIVE_PAYOUT_ADMIN_USER_IDS/);
});
