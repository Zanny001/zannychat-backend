const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { requirePlatformPermission } = require('./platformAdmin');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['submitted', 'in_review', 'needs_more_info', 'approved', 'rejected']);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireAdminSession, makeLimiter({ windowMs: 60_000, max: 20, error: 'Verification review requests are rate-limited.' }));

function failure(res, error, fallback) {
  if (error?.code === '22023') return res.status(400).json({ error: error.message || 'Invalid review request.' });
  if (error?.code === 'P0002') return res.status(404).json({ error: 'Verification application is no longer reviewable.' });
  console.error('[platform-creator-verification] request failed:', error?.message || error);
  return res.status(503).json({ error: fallback });
}

router.get('/applications', requirePlatformPermission('creator.verification.read'), async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Verification service unavailable.' });
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : null;
  const limit = Number(req.query.limit || 25), offset = Number(req.query.offset || 0);
  if ((status && !STATUSES.has(status)) || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) return res.status(400).json({ error: 'Invalid verification queue filters.' });
  const { data, error } = await supabaseAdmin.rpc('list_admin_creator_verification_applications', {
    p_status: status, p_limit: limit, p_offset: offset,
  });
  if (error) return failure(res, error, 'Verification queue is temporarily unavailable.');
  return res.json({ applications: data || [], pagination: { limit, offset }, observedAt: new Date().toISOString() });
});

router.get('/applications/:applicationId/evidence', requirePlatformPermission('creator.verification.read'), async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Verification service unavailable.' });
  if (!UUID.test(req.params.applicationId)) return res.status(400).json({ error: 'Invalid application identifier.' });
  const { data, error } = await supabaseAdmin.rpc('list_creator_verification_evidence', { p_application_id: req.params.applicationId });
  if (error) return failure(res, error, 'Verification evidence is temporarily unavailable.');
  const evidence = await Promise.all((data || []).map(async (item) => {
    const { data: signed, error: signError } = await supabaseAdmin.storage.from('creator-verification-evidence')
      .createSignedUrl(item.storage_path, 300, { download: true });
    return { evidenceId: item.evidence_id, kind: item.evidence_kind, mimeType: item.mime_type,
      byteSize: item.byte_size, createdAt: item.created_at, signedUrl: signError ? null : signed?.signedUrl || null };
  }));
  return res.json({ evidence });
});

router.patch('/applications/:applicationId', requirePlatformPermission('creator.verification.review'), async (req, res) => {
  if (!supabaseAdmin) return res.status(503).json({ error: 'Verification service unavailable.' });
  const { decision, reason, reviewerNotes = null } = req.body || {};
  if (!UUID.test(req.params.applicationId) || !['in_review','needs_more_info','approved','rejected'].includes(decision)
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500
      || (reviewerNotes !== null && (typeof reviewerNotes !== 'string' || reviewerNotes.length > 2000))) {
    return res.status(400).json({ error: 'Provide a valid decision and review reason.' });
  }
  const { data, error } = await supabaseAdmin.rpc('review_creator_verification_application', {
    p_actor_id: req.user.id, p_application_id: req.params.applicationId,
    p_decision: decision, p_reason: reason.trim(), p_reviewer_notes: reviewerNotes,
  });
  if (error) return failure(res, error, 'Verification review could not be saved.');
  return res.json({ reviewed: data === true, decision });
});

module.exports = router;
