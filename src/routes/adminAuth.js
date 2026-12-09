const express = require('express');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { makeLimiter } = require('../middleware/rateLimit');
const { configuredAdmins, signAdminToken, adminAuthSecret, ADMIN_AUTH_ISSUER, ADMIN_AUTH_AUDIENCE } = require('../middleware/requireAdminSession');

const router = express.Router();
router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
const scrypt = promisify(crypto.scrypt);
const loginLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, max: 5, error: 'Too many administrator sign-in attempts. Wait 15 minutes and try again.' });
const sessionLimiter = makeLimiter({ windowMs: 60 * 1000, max: 60, error: 'Too many administrator session checks. Wait a moment and retry.' });

function parsePasswordHash(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
  if (!Number.isInteger(N) || N < 16384 || N > 262144 || !Number.isInteger(r) || r < 1 || r > 16
      || !Number.isInteger(p) || p < 1 || p > 4 || !/^[a-f0-9]{32,128}$/i.test(parts[4])
      || !/^[a-f0-9]{64,128}$/i.test(parts[5])) return null;
  return { N, r, p, salt: parts[4], hash: parts[5] };
}
async function verifyPassword(password, encoded) {
  const parsed = parsePasswordHash(encoded);
  if (!parsed || typeof password !== 'string' || password.length < 12 || password.length > 256) return false;
  try {
    const actual = await scrypt(password, Buffer.from(parsed.salt, 'hex'), parsed.hash.length / 2,
      { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: 64 * 1024 * 1024 });
    return crypto.timingSafeEqual(actual, Buffer.from(parsed.hash, 'hex'));
  } catch (_) { return false; }
}

router.post('/login', loginLimiter, async (req, res) => {
  if (!adminAuthSecret()) return res.status(503).json({ error: 'Independent administrator authentication is not configured' });
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!email || email.length > 254 || password.length < 16 || password.length > 256) return res.status(400).json({ error: 'Enter a valid administrator email and password' });
  const admins = configuredAdmins();
  const admin = admins.find((entry) => entry.email.toLowerCase() === email);
  // Run a scrypt operation for unknown users too, reducing account-enumeration timing differences.
  const dummy = 'scrypt$32768$8$1$' + 'a'.repeat(64) + '$' + 'b'.repeat(128);
  const valid = await verifyPassword(password, admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const token = signAdminToken({
    iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
    email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
    jti: crypto.randomUUID(),
  }, adminAuthSecret());
  return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
});

router.get('/session', sessionLimiter, (req, res) => {
  const { requireAdminSession } = require('../middleware/requireAdminSession');
  return requireAdminSession(req, res, () => res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } }));
});

module.exports = router;
 + 'a'.repeat(64) + '$' + 'b'.repeat(128);
  const valid = await verifyPassword(password, admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const token = signAdminToken({
    iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
    email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
    jti: crypto.randomUUID(),
  }, adminAuthSecret());
  return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
});

router.get('/session', sessionLimiter, (req, res) => {
  const { requireAdminSession } = require('../middleware/requireAdminSession');
  return requireAdminSession(req, res, () => res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } }));
});

module.exports = router;
