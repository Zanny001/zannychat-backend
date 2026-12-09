const crypto = require('node:crypto');
const { requireAuth } = require('./requireAuth');

const ISSUER = 'zannychat-admin';
const AUDIENCE = 'zannychat-admin-api';

function secret() {
  const value = process.env.ADMIN_AUTH_JWT_SECRET || '';
  return value.length >= 48 ? value : null;
}
function decodeSegment(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}
function configuredAdmins() {
  try {
    const parsed = JSON.parse(process.env.ADMIN_AUTH_USERS || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => entry && entry.enabled !== false
      && typeof entry.email === 'string' && typeof entry.adminId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entry.adminId));
  } catch (_) { return []; }
}
function sign(payload, key) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = header + '.' + body;
  const signature = crypto.createHmac('sha256', key).update(input).digest('base64url');
  return input + '.' + signature;
}
function verify(token) {
  const key = secret();
  if (!key || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const input = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', key).update(input).digest();
  let actual;
  try { actual = Buffer.from(parts[2], 'base64url'); } catch (_) { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const header = JSON.parse(decodeSegment(parts[0]));
    const payload = JSON.parse(decodeSegment(parts[1]));
    const now = Math.floor(Date.now() / 1000);
    if (header.alg !== 'HS256' || payload.iss !== ISSUER || payload.aud !== AUDIENCE
        || !Number.isInteger(payload.exp) || payload.exp <= now
        || !Number.isInteger(payload.iat) || payload.iat > now + 30
        || typeof payload.sub !== 'string' || typeof payload.email !== 'string') return null;
    const admin = configuredAdmins().find((entry) => entry.adminId === payload.sub
      && entry.email.toLowerCase() === payload.email.toLowerCase());
    if (!admin) return null;
    return { id: admin.adminId, email: admin.email, role: 'admin', sessionId: payload.jti };
  } catch (_) { return null; }
}
function requireAdminSession(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const admin = verify(token);
  if (admin) {
    req.user = { id: admin.id, email: admin.email };
    req.admin = admin;
    return next();
  }
  // Transitional compatibility: keep existing Supabase-authenticated staff
  // access until the independent dashboard is deployed. Set ADMIN_AUTH_ONLY=true
  // after the new dashboard login has been verified to disable this path.
  if (String(process.env.ADMIN_AUTH_ONLY || '').trim().toLowerCase() === 'true') {
    return res.status(401).json({ error: 'Valid independent administrator session required' });
  }
  return requireAuth(req, res, () => {
    req.admin = { id: req.user.id, email: req.user.email || null, role: 'legacy-transition' };
    return next();
  });
}
module.exports = { requireAdminSession, configuredAdmins, signAdminToken: sign, verify, adminAuthSecret: secret, ADMIN_AUTH_ISSUER: ISSUER, ADMIN_AUTH_AUDIENCE: AUDIENCE };
