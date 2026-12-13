const express = require('express');
const crypto = require('node:crypto');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
const EVIDENCE_KINDS = new Set(['identity', 'business_registration', 'portfolio', 'social_presence', 'other']);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireAuth, makeLimiter({ windowMs: 60_000, max: 12, error: 'Verification requests are rate-limited.' }));

function unavailable(res) { return res.status(503).json({ error: 'Creator verification is temporarily unavailable.' }); }
function fail(res, error, fallback) {
  if (error?.code === '22023') return res.status(400).json({ error: error.message || 'Invalid verification request.' });
  if (error?.code === '23505') return res.status(409).json({ error: 'An active verification application already exists.' });
  if (error?.code === 'P0002') return res.status(404).json({ error: 'Verification application was not found or is no longer editable.' });
  console.error('[creator-verification] request failed:', error?.message || error);
  return res.status(503).json({ error: fallback });
}

router.get('/applications/me', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { data, error } = await supabaseAdmin.rpc('list_my_creator_verification_applications', { p_actor_id: req.user.id });
  if (error) return fail(res, error, 'Could not load your verification applications.');
  return res.json({ applications: data || [] });
});

router.get('/badge/me', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { data, error } = await supabaseAdmin.from('creator_verified_publishers')
    .select('user_id,applicant_type,display_name,business_name,country_code,website_url,verified_at')
    .eq('user_id', req.user.id).maybeSingle();
  if (error) return fail(res, error, 'Could not load verification status.');
  return res.json({ verified: Boolean(data), badge: data || null });
});

router.post('/applications', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const body = req.body || {};
  const socialLinks = body.socialLinks && typeof body.socialLinks === 'object' && !Array.isArray(body.socialLinks) ? body.socialLinks : {};
  const { data, error } = await supabaseAdmin.rpc('create_creator_verification_draft', {
    p_actor_id: req.user.id,
    p_applicant_type: body.applicantType,
    p_display_name: body.displayName,
    p_legal_name: body.legalName,
    p_business_name: body.businessName || null,
    p_country_code: typeof body.countryCode === 'string' ? body.countryCode.toUpperCase() : body.countryCode,
    p_website_url: body.websiteUrl || null,
    p_social_links: socialLinks,
    p_statement: body.statement,
  });
  if (error) return fail(res, error, 'Could not create verification application.');
  return res.status(201).json({ applicationId: data, status: 'draft' });
});

router.patch('/applications/:applicationId', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!UUID.test(req.params.applicationId)) return res.status(400).json({ error: 'Invalid application identifier.' });
  const body = req.body || {};
  const socialLinks = body.socialLinks && typeof body.socialLinks === 'object' && !Array.isArray(body.socialLinks) ? body.socialLinks : {};
  const { data, error } = await supabaseAdmin.rpc('update_creator_verification_draft', {
    p_actor_id: req.user.id, p_application_id: req.params.applicationId,
    p_applicant_type: body.applicantType, p_display_name: body.displayName,
    p_legal_name: body.legalName, p_business_name: body.businessName || null,
    p_country_code: typeof body.countryCode === 'string' ? body.countryCode.toUpperCase() : body.countryCode,
    p_website_url: body.websiteUrl || null, p_social_links: socialLinks, p_statement: body.statement,
  });
  if (error) return fail(res, error, 'Could not update verification application.');
  return res.json({ updated: data === true });
});

router.post('/applications/:applicationId/evidence/upload-url', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { applicationId } = req.params;
  const { fileName, mimeType, byteSize, evidenceKind } = req.body || {};
  if (!UUID.test(applicationId) || !EVIDENCE_KINDS.has(evidenceKind) || !MIME_EXT[mimeType]
      || !Number.isInteger(byteSize) || byteSize < 1 || byteSize > 10 * 1024 * 1024
      || typeof fileName !== 'string' || fileName.length > 120 || /[\\/\0]/.test(fileName)) {
    return res.status(400).json({ error: 'Choose a supported PDF, JPEG or PNG file up to 10 MB.' });
  }
  const { data: applications, error: lookupError } = await supabaseAdmin.rpc('list_my_creator_verification_applications', { p_actor_id: req.user.id });
  if (lookupError) return fail(res, lookupError, 'Could not verify application ownership.');
  const application = (applications || []).find((item) => item.application_id === applicationId && ['draft', 'needs_more_info'].includes(item.status));
  if (!application) return res.status(404).json({ error: 'Editable verification draft not found.' });
  if (Number(application.evidence_count || 0) >= 5) return res.status(400).json({ error: 'A maximum of five evidence files is allowed.' });
  const safeName = crypto.randomUUID() + '.' + MIME_EXT[mimeType];
  const storagePath = req.user.id + '/' + applicationId + '/' + safeName;
  const { data, error } = await supabaseAdmin.storage.from('creator-verification-evidence')
    .createSignedUploadUrl(storagePath, { upsert: false });
  if (error) return fail(res, error, 'Could not prepare a secure evidence upload.');
  return res.status(201).json({
    path: storagePath,
    signedUrl: data?.signedUrl || null,
    token: data?.token || null,
    bucket: 'creator-verification-evidence',
    mimeType,
    byteSize,
    evidenceKind,
  });
});

router.post('/applications/:applicationId/evidence/confirm', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { applicationId } = req.params;
  const { path: storagePath, mimeType, byteSize, evidenceKind } = req.body || {};
  if (!UUID.test(applicationId) || typeof storagePath !== 'string'
      || !storagePath.startsWith(req.user.id + '/' + applicationId + '/')
      || !MIME_EXT[mimeType] || !EVIDENCE_KINDS.has(evidenceKind)
      || !Number.isInteger(byteSize) || byteSize < 1 || byteSize > 10 * 1024 * 1024) {
    return res.status(400).json({ error: 'Invalid evidence confirmation.' });
  }
  const { data, error } = await supabaseAdmin.rpc('add_creator_verification_evidence', {
    p_actor_id: req.user.id, p_application_id: applicationId, p_storage_path: storagePath,
    p_evidence_kind: evidenceKind, p_mime_type: mimeType, p_byte_size: byteSize,
  });
  if (error) return fail(res, error, 'Uploaded evidence could not be verified.');
  return res.status(201).json({ evidenceId: data });
});

router.post('/applications/:applicationId/submit', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!UUID.test(req.params.applicationId)) return res.status(400).json({ error: 'Invalid application identifier.' });
  const { data, error } = await supabaseAdmin.rpc('submit_creator_verification_application', {
    p_actor_id: req.user.id, p_application_id: req.params.applicationId,
  });
  if (error) return fail(res, error, 'Could not submit verification application.');
  return res.json({ submitted: data === true, status: 'submitted' });
});

module.exports = router;
