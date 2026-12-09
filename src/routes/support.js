const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CATEGORIES = new Set(['account','billing','live','calls','privacy','bug','other']);
const SUPPORT_ATTACHMENT_MIME_TYPES = new Set([
  'image/jpeg','image/png','image/webp','application/pdf',
  'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain','text/csv',
]);
function isMissingSupportRpc(error) {
  return ['PGRST202','42883'].includes(error?.code)
    || /could not find the function|function .* does not exist|schema cache/i.test(error?.message || '');
}
function validateSupportAttachments(attachments, caseId, userId) {
  if (!Array.isArray(attachments) || attachments.length > 5) return false;
  return attachments.every((item) => {
    const path = typeof item?.path === 'string' ? item.path : '';
    const name = typeof item?.name === 'string' ? item.name : '';
    const mimeType = typeof item?.mimeType === 'string' ? item.mimeType.toLowerCase() : '';
    const size = Number(item?.size);
    const expectedPrefix = caseId + '/' + userId + '/';
    return path.startsWith(expectedPrefix)
      && /^[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$/.test(path.slice(expectedPrefix.length))
      && name.length >= 1 && name.length <= 120
      && SUPPORT_ATTACHMENT_MIME_TYPES.has(mimeType)
      && Number.isSafeInteger(size) && size >= 1 && size <= 10485760;
  });
}
async function signSupportAttachments(messages, caseId, userId) {
  return Promise.all((messages || []).map(async (message) => {
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const signed = await Promise.all(attachments.map(async (item) => {
      const path = typeof item?.path === 'string' ? item.path : '';
      if (!path.startsWith(caseId + '/' + userId + '/')) return { ...item, signedUrl: null };
      try {
        const { data, error } = await supabaseAdmin.storage.from('support-attachments').createSignedUrl(path, 600, { download: true });
        return { ...item, signedUrl: error ? null : data?.signedUrl || null };
      } catch (_) {
        return { ...item, signedUrl: null };
      }
    }));
    return { ...message, attachments: signed };
  }));
}

router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 30, error: 'Support requests are rate-limited. Please wait before retrying.' }));

router.get('/cases', async (req, res) => {
  const archived = req.query.archived === 'true';
  if (req.query.archived !== undefined && !['true', 'false'].includes(String(req.query.archived))) {
    return res.status(400).json({ error: 'Invalid support archive filter.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Support service is unavailable' });
  try {
    let { data, error } = await supabaseAdmin.rpc('list_my_support_cases_v2', {
      p_user_id: req.user.id, p_archived: archived,
    });
    // Keep the existing Support Centre available during a rolling deployment before the new migration is applied.
    if (error && isMissingSupportRpc(error)) {
      if (archived) {
        res.set('Cache-Control', 'no-store');
        return res.json({ cases: [], archived: true, archiveUnavailable: true });
      }
      ({ data, error } = await supabaseAdmin.rpc('list_my_support_cases', { p_user_id: req.user.id }));
    }
    if (error) throw error;
    res.set('Cache-Control', 'no-store');
    return res.json({ cases: data || [], archived });
  } catch (error) {
    console.error('[support] user case list failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not load your support requests' });
  }
});

router.patch('/cases/:caseId/state', async (req, res) => {
  const caseId = String(req.params.caseId || '');
  const action = typeof req.body?.action === 'string' ? req.body.action : '';
  if (!UUID.test(caseId) || !['archive', 'unarchive', 'hide', 'restore'].includes(action)) {
    return res.status(400).json({ error: 'Provide a valid support case and action.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Support service is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('set_my_support_case_state', {
      p_user_id: req.user.id, p_case_id: caseId, p_action: action,
    });
    if (error) {
      if (/only resolved or closed|archive this resolved/i.test(error.message || '')) {
        return res.status(409).json({ error: error.message });
      }
      throw error;
    }
    if (data !== true) return res.status(404).json({ error: 'Support case not found' });
    return res.json({ updated: true, action });
  } catch (error) {
    console.error('[support] user case state update failed:', error?.message || error);
    return res.status(503).json({ error: 'Your support request could not be updated' });
  }
});

router.post('/cases', makeLimiter({ windowMs: 60 * 60 * 1000, max: 5, error: 'You have created too many support requests. Please try again later.' }), async (req, res) => {
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const category = typeof req.body?.category === 'string' ? req.body.category : '';
  const body = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (subject.length < 5 || subject.length > 120 || !CATEGORIES.has(category) || body.length < 10 || body.length > 5000) {
    return res.status(400).json({ error: 'Enter a subject (5–120 characters), category and description (10–5000 characters).' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Support service is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('create_support_case', {
      p_user_id: req.user.id, p_subject: subject, p_category: category, p_body: body,
    });
    if (error) throw error;
    const created = data?.[0];
    if (!created?.case_id) throw new Error('Support case creation returned no case identifier');
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({ case: created });
  } catch (error) {
    console.error('[support] case creation failed:', error?.message || error);
    return res.status(503).json({ error: 'Your support request could not be created. Please retry.' });
  }
});

router.get('/cases/:caseId', async (req, res) => {
  const caseId = String(req.params.caseId || '');
  if (!UUID.test(caseId)) return res.status(400).json({ error: 'Invalid support case identifier' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'Support service is unavailable' });
  try {
    const [{ data: cases, error: caseError }, { data: messages, error: messageError }] = await Promise.all([
      supabaseAdmin.rpc('get_my_support_case', { p_user_id: req.user.id, p_case_id: caseId }),
      supabaseAdmin.rpc('list_my_support_messages', { p_user_id: req.user.id, p_case_id: caseId }),
    ]);
    if (caseError) throw caseError;
    if (messageError) throw messageError;
    if (!cases?.[0]) return res.status(404).json({ error: 'Support case not found' });
    res.set('Cache-Control', 'no-store');
    return res.json({ case: cases[0], messages: await signSupportAttachments(messages || [], caseId, req.user.id) });
  } catch (error) {
    console.error('[support] case detail failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not load this support request' });
  }
});

router.post('/cases/:caseId/messages', async (req, res) => {
  const caseId = String(req.params.caseId || '');
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const attachments = req.body?.attachments === undefined ? [] : req.body.attachments;
  if (!UUID.test(caseId) || message.length < 1 || message.length > 5000
      || !validateSupportAttachments(attachments, caseId, req.user.id)) {
    return res.status(400).json({ error: 'Provide a valid case, message and up to five supported attachments (10 MiB each).' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Support service is unavailable' });
  try {
    let { data, error } = await supabaseAdmin.rpc('reply_my_support_case', {
      p_user_id: req.user.id, p_case_id: caseId, p_body: message, p_attachments: attachments,
    });
    // Text-only replies remain compatible with the pre-migration RPC during rolling deploys.
    if (error && attachments.length === 0 && isMissingSupportRpc(error)) {
      ({ data, error } = await supabaseAdmin.rpc('reply_my_support_case', {
        p_user_id: req.user.id, p_case_id: caseId, p_body: message,
      }));
    }
    if (error) {
      if (/closed/i.test(error.message || '')) return res.status(409).json({ error: 'This case is closed. Create a new request to continue.' });
      throw error;
    }
    if (data !== true) return res.status(404).json({ error: 'Support case not found' });
    return res.status(201).json({ sent: true });
  } catch (error) {
    if (attachments.length > 0 && supabaseAdmin) {
      const paths = attachments.map((item) => item.path);
      await supabaseAdmin.storage.from('support-attachments').remove(paths).catch(() => {});
    }
    console.error('[support] user reply failed:', error?.message || error);
    return res.status(503).json({ error: 'Your reply could not be sent. Please retry.' });
  }
});

module.exports = router;
