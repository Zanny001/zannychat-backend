const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const route = fs.readFileSync(path.join(__dirname, '..', 'src/routes/liveCreatorRewardPolicy.js'), 'utf8');

test('creator reward policy activation is blocked by default until net settlement readiness is explicitly verified', () => {
  assert.match(route, /process\.env\.LIVE_CREATOR_REVENUE_SETTLEMENT_READY === 'true'/);
  assert.match(route, /activationReady:/);
  assert.match(route, /provider settlement deductions, applicable tax treatment, and refund\/chargeback reconciliation/);
  assert.match(route, /res\.status\(409\)/);
});

test('the settlement readiness gate runs before the activation RPC', () => {
  const gateIndex = route.indexOf("if (process.env.LIVE_CREATOR_REVENUE_SETTLEMENT_READY !== 'true')");
  const rpcIndex = route.indexOf("supabaseAdmin.rpc('activate_live_creator_reward_rule'");
  assert.ok(gateIndex >= 0 && rpcIndex > gateIndex, 'activation gate must execute before the privileged activation RPC');
});
