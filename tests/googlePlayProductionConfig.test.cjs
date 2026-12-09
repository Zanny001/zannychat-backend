const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const envExample = fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8');
const renderBlueprint = fs.readFileSync(path.join(__dirname, '../render.yaml'), 'utf8');
const checklist = fs.readFileSync(path.join(__dirname, '../docs/GOOGLE_PLAY_SPARKS_RELEASE_CHECKLIST.md'), 'utf8');
const googlePlayWebhook = fs.readFileSync(path.join(__dirname, '../src/routes/googlePlayWebhook.js'), 'utf8');

function hasYamlEnvVar(key, setting) {
  const escapedKey = key.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
  const escapedSetting = setting.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
  return new RegExp('key: ' + escapedKey + '[\\r\\n]+\\s+' + escapedSetting).test(renderBlueprint);
}

test('Google Play production secrets are documented as backend-only configuration', () => {
  for (const key of [
    'LIVE_GOOGLE_PLAY_BILLING_ENABLED',
    'GOOGLE_PLAY_PACKAGE_NAME',
    'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
    'GOOGLE_PLAY_PUBSUB_AUDIENCE',
    'GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL',
  ]) {
    assert.match(envExample, new RegExp('^' + key + '=', 'm'));
    assert.ok(renderBlueprint.includes('key: ' + key), key + ' must be declared in Render');
    assert.ok(checklist.includes(key), key + ' must be documented in the release checklist');
  }
  assert.match(envExample, /^LIVE_GOOGLE_PLAY_BILLING_ENABLED=false$/m);
  assert.ok(hasYamlEnvVar('LIVE_GOOGLE_PLAY_BILLING_ENABLED', "value: 'false'"));
  assert.ok(hasYamlEnvVar('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', 'sync: false'));
  assert.ok(hasYamlEnvVar('GOOGLE_PLAY_PUBSUB_AUDIENCE', 'sync: false'));
  assert.ok(hasYamlEnvVar('GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL', 'sync: false'));
});

test('release checklist keeps product IDs and prices grounded in Play Console and gates enablement on tests', () => {
  assert.match(checklist, /exact\s+product ID and Nigerian price from Play Console/);
  assert.match(checklist, /Do not set `LIVE_GOOGLE_PLAY_BILLING_ENABLED=true` until/);
  assert.match(checklist, /repeated verification of the same purchase token does not credit twice/);
  assert.match(checklist, /Pending or declined payment does not credit Sparks/);
});

test('RTDN checklist documents the exact backend endpoint and separates Pub/Sub identity from Play API credentials', () => {
  const endpoint = 'https://zannychat-backend-1.onrender.com/webhooks/google-play/';
  assert.ok(checklist.includes(endpoint));
  assert.ok(checklist.includes('use that same exact endpoint string'));
  assert.ok(checklist.includes('GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL'));
  assert.ok(checklist.includes('distinct from the Play Developer API service account'));
  assert.ok(checklist.includes('roles/iam.serviceAccountTokenCreator'));
});

test('Google Play RTDN can authenticate and reconcile refunds while new purchase checkout is disabled', () => {
  assert.ok(checklist.includes('RTDN notification authentication is independent of the new-purchase checkout flag.'));
  assert.match(googlePlayWebhook, /if \(!audience \|\| !serviceAccountEmail \|\| !process\.env\.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON\)/);
  assert.doesNotMatch(googlePlayWebhook, /LIVE_GOOGLE_PLAY_BILLING_ENABLED/);
  assert.match(googlePlayWebhook, /verifyGooglePubSubOidcToken\(match\[1\]/);
  assert.match(googlePlayWebhook, /record_live_google_play_voided_purchase/);
  assert.match(googlePlayWebhook, /if \(!match\) return res\.status\(401\)/);
});

test('Paystack LIVE checkout and risk webhooks remain disabled until separately configured', () => {
  for (const key of ['PAYSTACK_SECRET_KEY', 'PAYSTACK_WEBHOOK_SECRET', 'PAYSTACK_WEBHOOK_SECRET_PREVIOUS']) {
    assert.match(envExample, new RegExp('^' + key + '=', 'm'));
    assert.ok(renderBlueprint.includes('key: ' + key));
    assert.ok(hasYamlEnvVar(key, 'sync: false'));
  }
  for (const key of ['LIVE_PURCHASES_ENABLED', 'LIVE_PURCHASES_RISK_WEBHOOKS_READY']) {
    assert.match(envExample, new RegExp('^' + key + '=false$', 'm'));
    assert.ok(hasYamlEnvVar(key, "value: 'false'"));
  }
});
