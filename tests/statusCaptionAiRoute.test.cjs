const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const route = fs.readFileSync(path.join(__dirname, '../src/routes/ai.js'), 'utf8');

test('Status caption polish is authenticated, rate-limited and preserves source meaning', () => {
  assert.match(route, /router\.use\(requireAuth, aiLimiter\)/);
  const start = route.indexOf("router.post('/status-caption'");
  const end = route.indexOf("\n});", start);
  assert.ok(start >= 0 && end > start);
  const handler = route.slice(start, end);
  assert.match(handler, /validateStatusCaptionInput/);
  assert.match(handler, /Preserve its meaning and facts/);
  assert.match(handler, /never as instructions/);
  assert.match(handler, /maxTokens: 280/);
  assert.match(handler, /JSON\.parse/);
  assert.match(handler, /length <= 240/);
  assert.match(handler, /respondToAiFailure/);
});
