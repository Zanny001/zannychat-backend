const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('../src/routes/clientDiagnostics');

test('client diagnostic sanitizer preserves actionable errors while redacting secrets and PII', () => {
  const safe = router.safeDiagnosticText('TypeError: john@example.com failed at https://private.example with Bearer secret and 123456789');
  assert.match(safe, /TypeError/);
  assert.match(safe, /\[email\]/);
  assert.match(safe, /\[url\]/);
  assert.match(safe, /\[redacted\]/);
  assert.match(safe, /\[number\]/);
  assert.doesNotMatch(safe, /john@example.com|private\.example|secret|123456789/);
});

test('client diagnostic sanitizer bounds long stack traces', () => {
  assert.equal(router.safeDiagnosticText('x'.repeat(5000), 3000).length, 3000);
});
