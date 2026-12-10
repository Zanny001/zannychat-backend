const express = require('express');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { makeLimiter } = require('../middleware/rateLimit');
const { configuredAdmins, signAdminToken, adminAuthSecret, ADMIN_AUTH_ISSUER, ADMIN_AUTH_AUDIENCE, requireAdminSession } = require('../middleware/requireAdminSession');
const { supabaseAdmin } = require('../config/supabaseAdmin');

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
  let admin = configuredAdmins().find((entry) => entry.email.toLowerCase() === email) || null;
  let credentialHash = null;
  if (!admin && supabaseAdmin) {
    try {
      const { data: rows, error } = await supabaseAdmin.rpc('get_platform_admin_credential', { p_email: email });
      if (error) throw error;
      const credential = rows?.[0];
      if (credential) {
        admin = { adminId: credential.admin_id, email: credential.email };
        credentialHash = credential.password_hash;
      }
    } catch (error) {
      console.error('[admin-auth] database credential lookup failed:', error?.message || error);
      return res.status(503).json({ error: 'Administrator identity service is temporarily unavailable' });
    }
  }
  // Run a scrypt operation for unknown users too, reducing account-enumeration timing differences.
  const dummy = ['scrypt', 32768, 8, 1, 'a'.repeat(64), 'b'.repeat(128)].join(String.fromCharCode(36));
  const valid = await verifyPassword(password, credentialHash || admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'a'.repeat(64) + '
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'b'.repeat(128);
  const valid = await verifyPassword(password, credentialHash || admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'a'.repeat(64) + ' return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'a'.repeat(64) + '
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'b'.repeat(128);
  const valid = await verifyPassword(password, credentialHash || admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'b'.repeat(128);
  const valid = await verifyPassword(password, credentialHash || admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'a'.repeat(64) + '
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
 + 'b'.repeat(128);
  const valid = await verifyPassword(password, credentialHash || admin?.passwordHash || dummy);
  if (!admin || !valid) return res.status(401).json({ error: 'Email or password is incorrect' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = 60 * 60 * 2;
  const jti = crypto.randomUUID();
  const sessionHash = crypto.createHash('sha256').update(jti).digest('hex');
  const expiresAt = new Date((now + expiresIn) * 1000).toISOString();
  try {
    const { data: registeredId, error: registerError } = await supabaseAdmin.rpc('register_platform_admin_session', {
      p_admin_id: admin.adminId, p_admin_email: admin.email, p_session_hash: sessionHash, p_expires_at: expiresAt,
    });
    if (registerError || typeof registeredId !== 'string') throw registerError || new Error('Session registry did not return an identifier');
    const token = signAdminToken({
      iss: ADMIN_AUTH_ISSUER, aud: ADMIN_AUTH_AUDIENCE, sub: admin.adminId,
      email: admin.email, role: 'admin', iat: now, exp: now + expiresIn,
      jti, sid: registeredId, sv: 2,
    }, adminAuthSecret());
    return res.json({ accessToken: token, tokenType: 'Bearer', expiresIn, admin: { email: admin.email, role: 'admin' } });
  } catch (error) {
    console.error('[admin-auth] session registration failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be securely registered. Please retry.' });
  }
});

async function hasSessionPermission(req, res, permission) {
  if (!supabaseAdmin) { res.status(503).json({ error: 'Platform permission service is unavailable' }); return false; }
  try {
    const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', { p_actor_id: req.user.id, p_permission: permission });
    if (error) throw error;
    if (data !== true) { res.status(403).json({ error: 'Your staff role does not grant this permission' }); return false; }
    return true;
  } catch (error) {
    console.error('[admin-auth] session permission check failed:', error?.message || error);
    res.status(503).json({ error: 'Session security permission check is temporarily unavailable' });
    return false;
  }
}

router.get('/session', sessionLimiter, requireAdminSession, (req, res) => {
  return res.json({ authenticated: true, admin: { email: req.admin.email, role: 'admin' } });
});

router.get('/sessions', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.read')) return;
  if (!supabaseAdmin) return res.status(503).json({ error: 'Administrator session registry is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_sessions', { p_admin_id: req.user.id });
    if (error) throw error;
    return res.json({
      sessions: (data || []).map((session) => ({
        ...session, current: session.session_id === req.admin.sessionRecordId,
        state: session.revoked_at ? 'revoked' : new Date(session.expires_at).getTime() <= Date.now() ? 'expired' : 'active',
      })),
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[admin-auth] session inventory failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator sessions are temporarily unavailable' });
  }
});

router.post('/sessions/:sessionId/revoke', sessionLimiter, requireAdminSession, async (req, res) => {
  if (!await hasSessionPermission(req, res, 'platform.security.sessions.manage')) return;
  const sessionId = String(req.params.sessionId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)
      || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid session and a revocation reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
      p_admin_id: req.user.id, p_session_id: sessionId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Active session not found for this administrator' });
    return res.json({ revoked: true, currentSession: sessionId === req.admin.sessionRecordId });
  } catch (error) {
    console.error('[admin-auth] session revocation failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrator session could not be revoked' });
  }
});

router.post('/logout', sessionLimiter, requireAdminSession, async (req, res) => {
  if (req.admin.sessionVersion === 2 && req.admin.sessionRecordId && supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.rpc('revoke_platform_admin_session', {
        p_admin_id: req.user.id, p_session_id: req.admin.sessionRecordId, p_reason: 'Administrator signed out',
      });
      if (error) throw error;
    } catch (error) {
      console.error('[admin-auth] logout revocation failed:', error?.message || error);
      return res.status(503).json({ error: 'The administrator session could not be securely revoked' });
    }
  }
  return res.json({ signedOut: true });
});

module.exports = router;
