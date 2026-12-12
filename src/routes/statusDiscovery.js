const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireAuth, makeLimiter({
  windowMs: 60 * 1000,
  max: 12,
  error: 'Public Status discovery is rate-limited. Please wait before trying again.',
}));

function isSafeStatusMediaPath(row) {
  if (!row || !row.id || !row.user_id || !row.media_path || row.media_path === 'pending') return false;
  const extension = String(row.media_path).split('.').pop().toLowerCase();
  if (row.media_kind === 'image') {
    return ['jpg', 'png', 'webp', 'gif', 'heic', 'heif'].includes(extension)
      && row.media_path === `${row.user_id}/${row.id}/photo.${extension}`;
  }
  if (row.media_kind === 'video') {
    return ['mp4', 'mov'].includes(extension)
      && row.media_path === `${row.user_id}/${row.id}/video.${extension}`;
  }
  return false;
}

function buildNextCursor(rows, visible, limit) {
  if (visible.length === limit) {
    const lastVisible = visible[visible.length - 1];
    return lastVisible ? `${lastVisible.created_at}|${lastVisible.id}` : null;
  }
  const scannedLast = rows[rows.length - 1];
  return rows.length >= limit * 4 && scannedLast
    ? `${scannedLast.created_at}|${scannedLast.id}` : null;
}

function isPublicAvatarVisible(privacy) {
  return privacy?.profile_visibility === 'everyone' && privacy?.photo_visibility === 'everyone';
}

function unavailable(res) {
  return res.status(503).json({ error: 'Public Status discovery is not available yet' });
}

router.get('/settings', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { data, error } = await supabaseAdmin
    .from('status_discovery_preferences')
    .select('discoverable,updated_at')
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) {
    console.error('[status-discovery] settings read failed:', error.message);
    return res.status(503).json({ error: 'Unable to load public Status settings' });
  }
  return res.json({ discoverable: data?.discoverable === true, updatedAt: data?.updated_at || null });
});

router.put('/settings', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (typeof req.body?.discoverable !== 'boolean') {
    return res.status(400).json({ error: 'discoverable must be true or false' });
  }
  const { data, error } = await supabaseAdmin
    .from('status_discovery_preferences')
    .upsert({
      user_id: req.user.id,
      discoverable: req.body.discoverable,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' })
    .select('discoverable,updated_at')
    .single();
  if (error) {
    console.error('[status-discovery] settings update failed:', error.message);
    return res.status(503).json({ error: 'Unable to update public Status settings' });
  }
  return res.json({ discoverable: data.discoverable === true, updatedAt: data.updated_at });
});

router.get('/feed', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const requestedLimit = Number.parseInt(String(req.query.limit || '20'), 10);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(30, requestedLimit)) : 20;
  const now = new Date().toISOString();
  let query = supabaseAdmin.from('status_updates')
    .select('id,user_id,text,media_kind,media_path,created_at,expires_at')
    .eq('audience', 'public')
    .is('scheduled_at', null)
    .gt('expires_at', now)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit * 4);
  if (typeof req.query.before === 'string' && req.query.before.length <= 100) {
    const [createdAtValue, idValue] = req.query.before.split('|');
    const before = new Date(createdAtValue);
    const validTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(createdAtValue || '');
    if (!validTimestamp || Number.isNaN(before.getTime()) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idValue || '')) {
      return res.status(400).json({ error: 'Invalid feed cursor' });
    }
    query = query.or(`created_at.lt.${createdAtValue},and(created_at.eq.${createdAtValue},id.lt.${idValue})`);
  }

  const { data: rows, error } = await query;
  if (error) {
    console.error('[status-discovery] feed query failed:', error.message);
    return res.status(503).json({ error: 'Unable to load public Status updates' });
  }
  if (!rows?.length) return res.json({ statuses: [], nextCursor: null });

  const ownerIds = [...new Set(rows.map((row) => row.user_id).filter(Boolean))];
  const [{ data: preferences, error: preferencesError }, { data: mutedRows, error: mutedError }] = await Promise.all([
    supabaseAdmin.from('status_discovery_preferences')
      .select('user_id')
      .in('user_id', ownerIds)
      .eq('discoverable', true),
    supabaseAdmin.from('muted_status_users')
      .select('muted_user_id')
      .eq('user_id', req.user.id),
  ]);
  if (preferencesError || mutedError) {
    console.error('[status-discovery] preference/mute filter failed');
    return res.status(503).json({ error: 'Unable to verify public Status visibility' });
  }
  const enabledOwners = new Set((preferences || []).map((row) => row.user_id));
  const mutedOwners = new Set((mutedRows || []).map((row) => row.muted_user_id));
  const candidates = rows.filter((row) => enabledOwners.has(row.user_id) && !mutedOwners.has(row.user_id));

  const visibility = await Promise.all(candidates.map(async (status) => {
    const { data, error: visibilityError } = await supabaseAdmin.rpc('get_status_report_target', {
      p_status_id: status.id,
      p_viewer_id: req.user.id,
    });
    if (visibilityError) throw visibilityError;
    const target = Array.isArray(data) ? data[0] : null;
    return target?.owner_id === status.user_id ? status : null;
  }).map((promise) => promise.catch((error) => ({ visibilityError: error }))));

  if (visibility.some((item) => item?.visibilityError)) {
    console.error('[status-discovery] canonical visibility check failed');
    return res.status(503).json({ error: 'Unable to verify public Status visibility' });
  }
  const visible = visibility.filter(Boolean).slice(0, limit);
  if (!visible.length) {
    return res.json({ statuses: [], nextCursor: buildNextCursor(rows, visible, limit) });
  }

  const visibleOwnerIds = [...new Set(visible.map((row) => row.user_id))];
  const [profilesResult, detailsResult] = await Promise.all([
    supabaseAdmin.from('profiles').select('id,name,avatar_url').in('id', visibleOwnerIds),
    supabaseAdmin.from('profile_details').select('user_id,profile_visibility,photo_visibility').in('user_id', visibleOwnerIds),
  ]);
  if (profilesResult.error || detailsResult.error) {
    console.error('[status-discovery] public profile lookup failed');
    return res.status(503).json({ error: 'Unable to load public Status creators' });
  }
  const profiles = new Map((profilesResult.data || []).map((row) => [row.id, row]));
  const details = new Map((detailsResult.data || []).map((row) => [row.user_id, row]));

  const statuses = await Promise.all(visible.map(async (row) => {
    const profile = profiles.get(row.user_id);
    const privacy = details.get(row.user_id);
    let mediaUrl = null;
    if (isSafeStatusMediaPath(row)) {
      const { data: signed, error: signedError } = await supabaseAdmin.storage
        .from('status-media').createSignedUrl(row.media_path, 300);
      if (!signedError) mediaUrl = signed?.signedUrl || null;
    }
    return {
      id: row.id,
      text: row.text,
      mediaKind: row.media_kind,
      mediaUrl,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      creator: {
        id: row.user_id,
        name: privacy?.profile_visibility === 'everyone' ? (profile?.name || 'ZannyChat creator') : 'ZannyChat creator',
        avatarUrl: isPublicAvatarVisible(privacy) ? (profile?.avatar_url || null) : null,
      },
    };
  }));

  const last = visible[visible.length - 1];
  const scannedLast = rows[rows.length - 1];
  const nextCursor = buildNextCursor(rows, visible, limit);
  return res.json({ statuses, nextCursor });
});

module.exports = router;
module.exports._test = { buildNextCursor, isPublicAvatarVisible };
