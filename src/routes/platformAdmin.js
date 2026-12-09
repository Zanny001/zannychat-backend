const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function platformAdminIds() {
  return new Set(String(process.env.PLATFORM_ADMIN_USER_IDS || '')
    .split(',').map((value) => value.trim().toLowerCase()).filter((value) => UUID.test(value)));
}

function requirePlatformAdmin(req, res, next) {
  const allowed = platformAdminIds();
  if (allowed.size === 0) return res.status(503).json({ error: 'Platform administration is not configured' });
  if (!allowed.has(String(req.user?.id || '').toLowerCase())) {
    return res.status(403).json({ error: 'Platform administrator access is required' });
  }
  return next();
}

router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 20,
  error: 'Platform administration requests are rate-limited.',
}));

router.get('/access', (req, res) => res.json({
  isAdmin: platformAdminIds().has(String(req.user?.id || '').toLowerCase()),
}));

async function countRows(table) {
  if (!supabaseAdmin) return { value: null, available: false };
  const { count, error } = await supabaseAdmin.from(table).select('id', { count: 'exact', head: true });
  if (error) {
    console.error('[platform-admin] aggregate query failed:', { table, code: error.code || null });
    return { value: null, available: false };
  }
  return { value: Number.isSafeInteger(count) ? count : null, available: Number.isSafeInteger(count) };
}

router.get('/users', requirePlatformAdmin, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if (query.length < 2 || query.length > 64 || !/^[A-Za-z0-9 .-]+$/.test(query)
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Provide a 2–64 character name or username search and valid pagination.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Platform user directory is unavailable' });
  try {
    const pattern = '%' + query + '%';
    const { data, count, error } = await supabaseAdmin.from('profiles')
      .select('id,name,username,avatar_color,online,created_at', { count: 'exact' })
      .or('name.ilike.' + pattern + ',username.ilike.' + pattern)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) throw error;
    return res.json({
      users: data || [],
      pagination: { limit, offset, total: Number.isSafeInteger(count) ? count : null, hasMore: Number.isSafeInteger(count) ? offset + (data || []).length < count : null },
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[platform-admin] user directory query failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform user directory is temporarily unavailable' });
  }
});

router.get('/overview', requirePlatformAdmin, async (_req, res) => {
  const observedAt = new Date().toISOString();
  try {
    const [registeredUsers, reportsReceived] = await Promise.all([
      countRows('profiles'),
      countRows('reports'),
    ]);
    return res.json({
      observedAt,
      metrics: {
        registeredUsers: { ...registeredUsers, label: 'Registered users', source: 'profiles' },
        reportsReceived: { ...reportsReceived, label: 'Reports received', source: 'reports' },
      },
      note: 'Counts are exact database aggregates at request time. Unavailable values are null, never represented as zero.',
    });
  } catch (error) {
    console.error('[platform-admin] overview failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform overview is temporarily unavailable' });
  }
});

module.exports = { router, platformAdminIds, requirePlatformAdmin };
