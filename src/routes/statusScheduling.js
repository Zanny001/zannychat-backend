const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { conversationsLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUDIENCES = new Set(['contacts', 'selected_contacts', 'only_me']);
const EXPIRY_HOURS = new Set([6, 12, 24, 48]);

router.use(requireAuth, conversationsLimiter);

function enabled(res) {
  if (!supabaseAdmin) {
    res.status(500).json({ error: 'Backend is not configured' });
    return false;
  }
  if (String(process.env.STATUS_SCHEDULING_ENABLED || '').trim().toLowerCase() !== 'true') {
    res.status(503).json({ error: 'Status scheduling is not enabled yet' });
    return false;
  }
  return true;
}

function parseScheduleTime(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = new Date(value);
  const time = parsed.getTime();
  if (!Number.isFinite(time)) return null;
  const delta = time - Date.now();
  if (delta < 5 * 60_000 || delta > 30 * 24 * 60 * 60_000) return null;
  return parsed.toISOString();
}

router.get('/', async (req, res) => {
  if (!enabled(res)) return;
  const { data, error } = await supabaseAdmin.rpc('list_scheduled_statuses', {
    p_owner_id: req.user.id,
  });
  if (error) {
    console.error('[status-scheduling] list failed:', error.message);
    return res.status(500).json({ error: 'Unable to load scheduled statuses' });
  }
  return res.json({ scheduledStatuses: data || [] });
});

router.post('/', async (req, res) => {
  if (!enabled(res)) return;
  const body = req.body || {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const audience = typeof body.audience === 'string' ? body.audience : '';
  const mediaKind = body.mediaKind == null ? null : body.mediaKind;
  const extension = typeof body.fileExtension === 'string' ? body.fileExtension.trim().toLowerCase() : '';
  const expiryHours = Number(body.expiryHours);
  const scheduledFor = parseScheduleTime(body.scheduledFor);
  const recipientIds = Array.isArray(body.recipientIds) ? body.recipientIds : [];

  if (!AUDIENCES.has(audience)) return res.status(400).json({ error: 'Invalid Status audience' });
  if (!EXPIRY_HOURS.has(expiryHours)) return res.status(400).json({ error: 'Expiry must be 6, 12, 24 or 48 hours' });
  if (!scheduledFor) return res.status(400).json({ error: 'Choose a time between 5 minutes and 30 days from now' });
  if (text.length > 500 || (!text && !mediaKind)) return res.status(400).json({ error: 'Add text or media; captions are limited to 500 characters' });
  if (mediaKind != null && !['image', 'video'].includes(mediaKind)) return res.status(400).json({ error: 'Invalid Status media kind' });
  if (mediaKind === 'image' && !['jpg', 'png', 'webp', 'gif', 'heic', 'heif'].includes(extension)) return res.status(400).json({ error: 'Unsupported Status image extension' });
  if (mediaKind === 'video' && !['mp4', 'mov'].includes(extension)) return res.status(400).json({ error: 'Unsupported Status video extension' });
  if (mediaKind == null && extension) return res.status(400).json({ error: 'Text statuses cannot include a media extension' });
  if (recipientIds.length > 100 || recipientIds.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) {
    return res.status(400).json({ error: 'Selected audience must contain at most 100 valid contact IDs' });
  }
  if (audience === 'selected_contacts' && recipientIds.length === 0) {
    return res.status(400).json({ error: 'Choose at least one eligible contact or audience circle member' });
  }
  if (audience !== 'selected_contacts' && recipientIds.length) {
    return res.status(400).json({ error: 'Recipient IDs are only valid for selected-contact audiences' });
  }

  const { data, error } = await supabaseAdmin.rpc('create_scheduled_status', {
    p_owner_id: req.user.id,
    p_text: text || null,
    p_target_audience: audience,
    p_media_kind: mediaKind,
    p_file_extension: extension || null,
    p_expiry_hours: expiryHours,
    p_scheduled_for: scheduledFor,
    p_recipient_ids: recipientIds,
  });
  if (error) {
    const message = error.message || '';
    const status = /eligible|audience|scheduled time|expiry|extension|characters|limit/i.test(message) ? 400 : 500;
    if (status === 500) console.error('[status-scheduling] create failed:', message);
    return res.status(status).json({ error: status === 400 ? message : 'Unable to schedule this status' });
  }
  const scheduledStatus = Array.isArray(data) ? data[0] : null;
  if (!scheduledStatus?.status_id) return res.status(500).json({ error: 'Unable to schedule this status' });
  return res.status(201).json({ scheduledStatus });
});

router.post('/:statusId/confirm', async (req, res) => {
  if (!enabled(res)) return;
  const { statusId } = req.params;
  if (!UUID_RE.test(statusId)) return res.status(400).json({ error: 'Invalid status ID' });
  const { data, error } = await supabaseAdmin.rpc('confirm_scheduled_status_upload', {
    p_owner_id: req.user.id,
    p_status_id: statusId,
  });
  if (error) {
    console.error('[status-scheduling] upload confirmation failed:', error.message);
    return res.status(400).json({ error: 'The media upload is incomplete or the scheduled status is unavailable' });
  }
  return res.json({ ready: Boolean(data) });
});

router.delete('/:statusId', async (req, res) => {
  if (!enabled(res)) return;
  const { statusId } = req.params;
  if (!UUID_RE.test(statusId)) return res.status(400).json({ error: 'Invalid status ID' });
  const { data, error } = await supabaseAdmin.rpc('cancel_scheduled_status', {
    p_owner_id: req.user.id,
    p_status_id: statusId,
  });
  if (error) {
    console.error('[status-scheduling] cancel failed:', error.message);
    return res.status(404).json({ error: 'Scheduled status not found or cannot be cancelled' });
  }
  const result = Array.isArray(data) ? data[0] : null;
  const mediaPath = result?.media_path;
  if (mediaPath) {
    const { error: storageError } = await supabaseAdmin.storage.from('status-media').remove([mediaPath]);
    if (storageError) {
      console.error('[status-scheduling] cancelled media cleanup failed:', storageError.message);
      return res.status(500).json({ error: 'Status cancelled; media cleanup will retry when you try again' });
    }
  }
  const { data: finalized, error: finalizeError } = await supabaseAdmin.rpc('finalize_cancel_scheduled_status', {
    p_owner_id: req.user.id,
    p_status_id: statusId,
  });
  if (finalizeError || !finalized) {
    console.error('[status-scheduling] cancel finalization failed:', finalizeError?.message || 'not finalized');
    return res.status(500).json({ error: 'Status cancelled; cleanup is pending' });
  }
  return res.status(204).end();
});

module.exports = router;
