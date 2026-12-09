const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const source = fs.readFileSync(path.join(__dirname, '..', 'src/routes/liveCreatorEarnings.js'), 'utf8');

test('creator earnings history falls back safely while the additive tier snapshot columns are not yet visible', () => {
  assert.match(source, /\['42703', 'PGRST204'\]/);
  assert.match(source, /creator_tier_key\|creator_share_bps/);
  assert.match(source, /creator_tier_key: null/);
  assert.match(source, /creator_share_bps: null/);
  assert.match(source, /The additive tier migration may not have reached a deployment yet/);
});

test('creator earnings history still selects immutable tier snapshots when the migration is available', () => {
  assert.match(source, /net_minor,creator_tier_key,creator_share_bps,currency/);
});
