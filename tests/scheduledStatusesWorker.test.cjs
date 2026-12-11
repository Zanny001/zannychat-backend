const test = require('node:test');
const assert = require('node:assert/strict');
const { runScheduledStatusDelivery } = require('../src/jobs/scheduledStatuses');

test('scheduled Status worker drains the bounded due-status RPC', async () => {
  const calls = [];
  const admin = { rpc: async (name, args) => { calls.push({ name, args }); return { data: 4, error: null }; } };
  assert.deepEqual(await runScheduledStatusDelivery({ admin, limit: 25 }), { published: 4 });
  assert.deepEqual(calls, [{ name: 'deliver_due_scheduled_statuses', args: { p_limit: 25 } }]);
});

test('scheduled Status worker surfaces database errors rather than claiming delivery', async () => {
  const admin = { rpc: async () => ({ data: null, error: new Error('database unavailable') }) };
  await assert.rejects(runScheduledStatusDelivery({ admin }), /database unavailable/);
});

test('scheduled Status worker requires an admin client', async () => {
  await assert.rejects(runScheduledStatusDelivery(), /Supabase admin client is required/);
});
