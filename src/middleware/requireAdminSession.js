const crypto = require('node:crypto');
const { requireAuth } = require('./requireAuth');
const { supabaseAdmin } = require('../config/supabaseAdmin');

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
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') return null;
    try {
      const entries = JSON.parse(process.env.ADMIN_AUTH_USERS || '[]');
      if (Array.isArray(entries) && entries.some((entry) => entry && entry.adminId === payload.sub
          && typeof entry.email === 'string' && entry.email.toLowerCase() === payload.email.toLowerCase()
          && entry.enabled === false)) return null;
    } catch (_) { return null; }
    return { id: payload.sub, email: payload.email, role: 'admin', sessionId: payload.jti,
      sessionVersion: payload.sv === 2 ? 2 : 1,
      sessionRecordId: typeof payload.sid === 'string' ? payload.sid : null };
  } catch (_) { return null; }
}
async function requireAdminSession(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const admin = verify(token);
  if (admin) {
    const legacyConfigured = configuredAdmins().some((entry) =>
      entry.adminId === admin.id && entry.email.toLowerCase() === admin.email.toLowerCase());
    let databaseIdentityActive = false;
    if (!legacyConfigured && supabaseAdmin) {
      try {
        const { data, error } = await supabaseAdmin.rpc('is_platform_admin_identity_active', {
          p_admin_id: admin.id, p_email: admin.email,
        });
        if (error) throw error;
        databaseIdentityActive = data === true;
      } catch (error) {
        console.error('[admin-auth] identity registry check failed:', error?.message || error);
        return res.status(503).json({ error: 'Administrator identity verification is temporarily unavailable' });
      }
    }
    if (!databaseIdentityActive && !legacyConfigured) {
      return res.status(401).json({ error: 'Administrator access is disabled. Contact a platform owner.' });
    }
    if (admin.sessionVersion === 2) {
      if (!supabaseAdmin || !admin.sessionRecordId) {
        return res.status(503).json({ error: 'Administrator session registry is unavailable' });
      }
      try {
        const sessionHash = crypto.createHash('sha256').update(admin.sessionId).digest('hex');
        const { data, error } = await supabaseAdmin.rpc('is_platform_admin_session_active', {
          p_admin_id: admin.id, p_session_id: admin.sessionRecordId, p_session_hash: sessionHash,
        });
        if (error) throw error;
        if (data !== true) return res.status(401).json({ error: 'Administrator session expired or revoked. Sign in again.' });
      } catch (error) {
        console.error('[admin-auth] session registry check failed:', error?.message || error);
        return res.status(503).json({ error: 'Administrator session verification is temporarily unavailable' });
      }
    }
    req.user = { id: admin.id, email: admin.email };
    req.admin = admin;
    return next();
  }
  // Transitional compatibility: keep existing Supabase-authenticated staff
  // access until ADMIN_AUTH_ONLY is enabled after independent login validation.
  if (String(process.env.ADMIN_AUTH_ONLY || '').trim().toLowerCase() === 'true') {
    return res.status(401).json({ error: 'Valid independent administrator session required' });
  }
  return requireAuth(req, res, () => {
    req.admin = { id: req.user.id, email: req.user.email || null, role: 'legacy-transition' };
    return next();
  });
}
module.exports = { requireAdminSession, configuredAdmins, signAdminToken: sign, verify, adminAuthSecret: secret, ADMIN_AUTH_ISSUER: ISSUER, ADMIN_AUTH_AUDIENCE: AUDIENCE };
