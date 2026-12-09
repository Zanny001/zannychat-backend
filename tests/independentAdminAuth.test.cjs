const test = require('node:test');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const express = require('express');
const request = require('supertest');
const scrypt = promisify(crypto.scrypt);

const adminId = '123e4567-e89b-42d3-a456-426614174000';
const email = 'operator@example.com';
const password = 'a-long-unique-admin-password-2026';
const secret = crypto.randomBytes(48).toString('hex');
const salt = crypto.randomBytes(32);

test('independent administrator login registers a revocable session and validates it on protected requests', async () => {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const previousFetch = global.fetch;
  process.env.SUPABASE_URL = 'https://admin-session-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  global.fetch = async (input) => {
    const url = String(input);
    let payload = null;
    if (url.includes('/rpc/register_platform_admin_session')) payload = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    else if (url.includes('/rpc/is_platform_admin_session_active')) payload = true;
    else if (url.includes('/rpc/has_platform_admin_permission')) payload = true;
    else if (url.includes('/rpc/list_platform_admin_sessions')) payload = [];
    else if (url.includes('/rpc/revoke_platform_admin_session')) payload = true;
    else return new Response(JSON.stringify({ message: 'Unexpected test request' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const hash = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  process.env.ADMIN_AUTH_JWT_SECRET = secret;
  process.env.ADMIN_AUTH_USERS = JSON.stringify([{
    email, adminId, enabled: true,
    passwordHash: 'scrypt$32768$8$1$' + salt.toString('hex') + '$' + hash.toString('hex'),
  }]);
  const app = express();
  app.use(express.json());
  app.use('/admin-auth', require('../src/routes/adminAuth'));
  const login = await request(app).post('/admin-auth/login').send({ email, password });
  assert.equal(login.status, 200);
  assert.equal(login.body.tokenType, 'Bearer');
  assert.equal(login.body.expiresIn, 7200);
  assert.equal(login.body.admin.email, email);
  assert.ok(login.body.accessToken);
  const session = await request(app).get('/admin-auth/session').set('Authorization', 'Bearer ' + login.body.accessToken);
  assert.equal(session.status, 200);
  assert.equal(session.body.authenticated, true);
  assert.equal(session.body.admin.email, email);
  const sessions = await request(app).get('/admin-auth/sessions').set('Authorization', 'Bearer ' + login.body.accessToken);
  assert.equal(sessions.status, 200);
  assert.deepEqual(sessions.body.sessions, []);
  const logout = await request(app).post('/admin-auth/logout').set('Authorization', 'Bearer ' + login.body.accessToken);
  assert.equal(logout.status, 200);
  assert.equal(logout.body.signedOut, true);
  global.fetch = previousFetch;
  if (previousUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previousUrl;
  if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
});

test('independent administrator login rejects invalid credentials and tampered tokens', async () => {
  const previousAdminOnly = process.env.ADMIN_AUTH_ONLY;
  process.env.ADMIN_AUTH_ONLY = 'true';
  const app = express();
  app.use(express.json());
  app.use('/admin-auth', require('../src/routes/adminAuth'));
  const bad = await request(app).post('/admin-auth/login').send({ email, password: 'incorrect-password-value' });
  assert.equal(bad.status, 401);
  const auth = require('../src/middleware/requireAdminSession');
  const now = Math.floor(Date.now() / 1000);
  const token = auth.signAdminToken({
    iss: auth.ADMIN_AUTH_ISSUER, aud: auth.ADMIN_AUTH_AUDIENCE,
    sub: adminId, email, iat: now, exp: now + 60, jti: 'tamper-test',
  }, auth.adminAuthSecret());
  const invalid = await request(app).get('/admin-auth/session').set('Authorization', 'Bearer ' + token + 'x');
  assert.equal(invalid.status, 401);
  const expired = auth.signAdminToken({
    iss: auth.ADMIN_AUTH_ISSUER, aud: auth.ADMIN_AUTH_AUDIENCE,
    sub: adminId, email, iat: now - 3600, exp: now - 1, jti: 'expired-test',
  }, auth.adminAuthSecret());
  assert.equal(auth.verify(expired), null);
  if (previousAdminOnly === undefined) delete process.env.ADMIN_AUTH_ONLY; else process.env.ADMIN_AUTH_ONLY = previousAdminOnly;
});

test('disabled administrator accounts invalidate previously issued sessions', () => {
  const auth = require('../src/middleware/requireAdminSession');
  const now = Math.floor(Date.now() / 1000);
  const token = auth.signAdminToken({
    iss: auth.ADMIN_AUTH_ISSUER, aud: auth.ADMIN_AUTH_AUDIENCE,
    sub: adminId, email, iat: now, exp: now + 60, jti: 'disabled-test',
  }, auth.adminAuthSecret());
  process.env.ADMIN_AUTH_USERS = JSON.stringify([{ email, adminId, enabled: false }]);
  assert.equal(auth.verify(token), null);
});

test('ADMIN_AUTH_ONLY rejects legacy or missing bearer sessions after rollout', () => {
  const previous = process.env.ADMIN_AUTH_ONLY;
  process.env.ADMIN_AUTH_ONLY = 'true';
  const auth = require('../src/middleware/requireAdminSession');
  let status = null; let payload = null; let passed = false;
  const req = { headers: {} };
  const res = { status(code) { status = code; return this; }, json(body) { payload = body; return this; } };
  auth.requireAdminSession(req, res, () => { passed = true; });
  assert.equal(status, 401);
  assert.equal(payload.error, 'Valid independent administrator session required');
  assert.equal(passed, false);
  if (previous === undefined) delete process.env.ADMIN_AUTH_ONLY; else process.env.ADMIN_AUTH_ONLY = previous;
});


test('independent LIVE admin routers are mounted before general Supabase-authenticated LIVE routers', () => {
  const source = fs.readFileSync(require.resolve('../src/index.js'), 'utf8');
  const generalLiveMount = source.indexOf("app.use('/live', liveEventsRouter)");
  assert.notEqual(generalLiveMount, -1, 'general LIVE router mount must exist');
  for (const mount of [
    "app.use('/live/admin/payout-review', liveCreatorPayoutReviewRouter)",
    "app.use('/live/admin/reward-policy', liveCreatorRewardPolicyRouter)",
    "app.use('/live/admin/spark-catalogue', liveSparkCatalogueAdminRouter)",
    "app.use('/live/admin/economy-reconciliation', liveEconomyReconciliationRouter)",
  ]) {
    const adminMount = source.indexOf(mount);
    assert.notEqual(adminMount, -1, 'admin LIVE router mount must exist: ' + mount);
    assert.ok(adminMount < generalLiveMount, 'admin LIVE routes must precede general /live middleware: ' + mount);
  }
});
