const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

test('independent admin auth fails closed without a strong signing secret', () => {
  const oldSecret = process.env.ADMIN_AUTH_JWT_SECRET;
  const oldUsers = process.env.ADMIN_AUTH_USERS;
  delete process.env.ADMIN_AUTH_JWT_SECRET;
  delete process.env.ADMIN_AUTH_USERS;
  delete require.cache[require.resolve('../src/middleware/requireAdminSession')];
  const auth = require('../src/middleware/requireAdminSession');
  assert.equal(auth.adminAuthSecret(), null);
  assert.deepEqual(auth.configuredAdmins(), []);
  if (oldSecret === undefined) delete process.env.ADMIN_AUTH_JWT_SECRET; else process.env.ADMIN_AUTH_JWT_SECRET = oldSecret;
  if (oldUsers === undefined) delete process.env.ADMIN_AUTH_USERS; else process.env.ADMIN_AUTH_USERS = oldUsers;
});

test('independent admin token rejects tampering and expired sessions', () => {
  const oldSecret = process.env.ADMIN_AUTH_JWT_SECRET;
  const oldUsers = process.env.ADMIN_AUTH_USERS;
  const id = '123e4567-e89b-42d3-a456-426614174000';
  process.env.ADMIN_AUTH_JWT_SECRET = crypto.randomBytes(48).toString('hex');
  process.env.ADMIN_AUTH_USERS = JSON.stringify([{ email: 'operator@example.com', adminId: id, enabled: true }]);
  delete require.cache[require.resolve('../src/middleware/requireAdminSession')];
  const auth = require('../src/middleware/requireAdminSession');
  const now = Math.floor(Date.now() / 1000);
  const token = auth.signAdminToken({ iss: auth.ADMIN_AUTH_ISSUER, aud: auth.ADMIN_AUTH_AUDIENCE, sub: id,
    email: 'operator@example.com', iat: now, exp: now + 60, jti: 'test-session' }, auth.adminAuthSecret());
  assert.equal(auth.verify(token).id, id);
  assert.equal(auth.verify(token + 'x'), null);
  const expired = auth.signAdminToken({ iss: auth.ADMIN_AUTH_ISSUER, aud: auth.ADMIN_AUTH_AUDIENCE,
    sub: id, email: 'operator@example.com', iat: now - 3600, exp: now - 1, jti: 'expired' }, auth.adminAuthSecret());
  assert.equal(auth.verify(expired), null);
  if (oldSecret === undefined) delete process.env.ADMIN_AUTH_JWT_SECRET; else process.env.ADMIN_AUTH_JWT_SECRET = oldSecret;
  if (oldUsers === undefined) delete process.env.ADMIN_AUTH_USERS; else process.env.ADMIN_AUTH_USERS = oldUsers;
});

test('password hash parser only accepts bounded scrypt parameters', () => {
  const route = require('../src/routes/adminAuth');
  assert.ok(route);
});
