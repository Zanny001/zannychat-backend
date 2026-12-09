const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { requirePlatformPermission } = require('./platformAdmin');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['new', 'triage', 'investigating', 'escalated', 'resolved', 'dismissed']);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const CATEGORIES = new Set(['harassment', 'spam', 'impersonation', 'fraud', 'harmful_content', 'other']);

router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 15,
  error: 'Trust and Safety administration requests are rate-limited.',
}));

async function recordRead(req, action, metadata) {
  const { error } = await supabaseAdmin.rpc('record_admin_audit_event', {
    p_actor_id: req.user.id,
    p_action: action,
    p_target_type: 'safety_operations',
    p_target_id: null,
    p_reason: null,
    p_request_id: req.requestId || null,
    p_outcome: 'success',
    p_metadata: metadata,
  });
  if (error) throw error;
}

async function listEligibleSafetyAssignees() {
  const { data, error } = await supabaseAdmin.rpc('list_platform_admin_staff', {
    p_limit: 100, p_offset: 0,
  });
  if (error) throw error;
  return (data || []).filter((member) => member.enabled === true
    && ['trust_safety', 'super_admin'].includes(member.role_key))
    .map((member) => ({
      user_id: member.user_id,
      name: member.name || null,
      username: member.username || null,
      role_key: member.role_key,
    }));
}

function pagination(req, defaultLimit = 25) {
  const limit = Number(req.query.limit || defaultLimit);
  const offset = Number(req.query.offset || 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 10000) return null;
  return { limit, offset };
}

function sendRpcError(res, error, fallback) {
  if (error?.code === 'P0001') return res.status(400).json({ error: error.message || 'The requested safety operation is invalid.' });
  if (error?.code === '23503' || error?.code === 'PGRST116') return res.status(404).json({ error: 'The requested safety record was not found.' });
  console.error('[platform-safety-admin] operation failed:', { code: error?.code || null, message: error?.message || 'unknown' });
  return res.status(503).json({ error: fallback });
}

router.get('/assignees', requirePlatformPermission('safety.case.manage'), async (req, res) => {
  try {
    const assignees = await listEligibleSafetyAssignees();
    await recordRead(req, 'platform.safety.assignees.read', { returnedCount: assignees.length });
    return res.json({ assignees, observedAt: new Date().toISOString() });
  } catch (error) {
    return sendRpcError(res, error, 'Trust & Safety assignees are temporarily unavailable.');
  }
});

router.get('/reports', requirePlatformPermission('safety.read'), async (req, res) => {
  const page = pagination(req);
  if (!page) return res.status(400).json({ error: 'Invalid report pagination.' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_safety_reports', { p_limit: page.limit, p_offset: page.offset });
    if (error) throw error;
    await recordRead(req, 'platform.safety.reports.read', { limit: page.limit, offset: page.offset, returnedCount: (data || []).length });
    return res.json({ reports: data || [], pagination: page, observedAt: new Date().toISOString() });
  } catch (error) {
    return sendRpcError(res, error, 'Safety report intake is temporarily unavailable.');
  }
});

router.get('/cases', requirePlatformPermission('safety.read'), async (req, res) => {
  const page = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  if (!page || (status && !STATUSES.has(status))) return res.status(400).json({ error: 'Invalid case filters or pagination.' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_safety_cases', { p_status: status || null, p_limit: page.limit, p_offset: page.offset });
    if (error) throw error;
    await recordRead(req, 'platform.safety.cases.read', { status: status || null, limit: page.limit, offset: page.offset, returnedCount: (data || []).length });
    return res.json({ cases: data || [], pagination: page, observedAt: new Date().toISOString() });
  } catch (error) {
    return sendRpcError(res, error, 'Safety cases are temporarily unavailable.');
  }
});

router.post('/cases', requirePlatformPermission('safety.case.manage'), async (req, res) => {
  const { reportId, severity = 'medium', category = 'other' } = req.body || {};
  if (!UUID.test(String(reportId || '')) || !SEVERITIES.has(severity) || !CATEGORIES.has(category)) {
    return res.status(400).json({ error: 'Provide a valid report, severity and category.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('create_admin_safety_case', {
      p_actor_id: req.user.id, p_report_id: reportId, p_severity: severity, p_category: category,
    });
    if (error) throw error;
    return res.status(201).json({ case: data?.[0] || null });
  } catch (error) {
    return sendRpcError(res, error, 'The safety case could not be created.');
  }
});

router.patch('/cases/:caseId', requirePlatformPermission('safety.case.manage'), async (req, res) => {
  const { caseId } = req.params;
  const { status, severity = null, category = null, assignedTo = null, reason } = req.body || {};
  if (!UUID.test(caseId) || !STATUSES.has(status)
      || (severity !== null && !SEVERITIES.has(severity))
      || (category !== null && !CATEGORIES.has(category))
      || (assignedTo !== null && !UUID.test(assignedTo))
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500) {
    return res.status(400).json({ error: 'Provide valid case changes and a reason of 5–500 characters.' });
  }
  try {
    if (assignedTo !== null) {
      const eligibleAssignees = await listEligibleSafetyAssignees();
      const eligibleAssignee = eligibleAssignees.some((member) =>
        String(member.user_id || '').toLowerCase() === assignedTo.toLowerCase()
      );
      if (!eligibleAssignee) {
        return res.status(400).json({ error: 'Safety cases can only be assigned to enabled Trust & Safety staff or super administrators.' });
      }
    }
    const { data, error } = await supabaseAdmin.rpc('update_admin_safety_case', {
      p_actor_id: req.user.id, p_case_id: caseId, p_status: status,
      p_severity: severity, p_category: category, p_assigned_to: assignedTo, p_reason: reason.trim(),
    });
    if (error) throw error;
    return res.json({ case: data?.[0] || null });
  } catch (error) {
    return sendRpcError(res, error, 'The safety case could not be updated.');
  }
});

router.get('/cases/:caseId/notes', requirePlatformPermission('safety.read'), async (req, res) => {
  const { caseId } = req.params;
  const page = pagination(req, 50);
  if (!UUID.test(caseId) || !page || page.limit > 100) return res.status(400).json({ error: 'Invalid case or note pagination.' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_safety_case_notes', {
      p_case_id: caseId, p_limit: page.limit, p_offset: page.offset,
    });
    if (error) throw error;
    await recordRead(req, 'platform.safety.case.notes.read', { caseId, limit: page.limit, offset: page.offset, returnedCount: (data || []).length });
    return res.json({ notes: data || [], pagination: page });
  } catch (error) {
    return sendRpcError(res, error, 'Internal case notes are temporarily unavailable.');
  }
});

router.post('/cases/:caseId/notes', requirePlatformPermission('safety.case.manage'), async (req, res) => {
  const { caseId } = req.params;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (!UUID.test(caseId) || note.length < 3 || note.length > 2000) {
    return res.status(400).json({ error: 'Provide a valid case and a note of 3–2,000 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('add_admin_safety_case_note', {
      p_actor_id: req.user.id, p_case_id: caseId, p_note: note,
    });
    if (error) throw error;
    return res.status(201).json({ note: data?.[0] || null });
  } catch (error) {
    return sendRpcError(res, error, 'The internal note could not be saved.');
  }
});

module.exports = { router };
