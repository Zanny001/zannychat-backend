const express = require('express');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { removeRoomParticipant, deleteLiveKitRoom } = require('../services/livekitRoomAdmin');
const { getLiveKitEgressConfig, listEgress, stopEgress } = require('../services/livekitEgress');
const { clearLiveReplayStop } = require('../jobs/liveReplayWorker');
const { sendPushToUser } = require('../config/pushClient');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function platformAdminIds() {
  return new Set(String(process.env.PLATFORM_ADMIN_USER_IDS || '')
    .split(',').map((value) => value.trim().toLowerCase()).filter((value) => UUID.test(value)));
}

async function signAdminSupportAttachments(messages, caseId) {
  return Promise.all((messages || []).map(async (message) => {
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    const signed = await Promise.all(attachments.map(async (item) => {
      const path = typeof item?.path === 'string' ? item.path : '';
      const [casePath, ownerId, fileName] = path.split('/');
      if (casePath !== caseId || !UUID.test(ownerId || '') || !/^[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$/.test(fileName || '')) {
        return { ...item, signedUrl: null };
      }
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

async function writeAuditEvent(req, event) {
  if (!supabaseAdmin) throw new Error('Admin audit storage is unavailable');
  const { error } = await supabaseAdmin.rpc('record_admin_audit_event', {
    p_actor_id: req.user.id,
    p_action: event.action,
    p_target_type: event.targetType,
    p_target_id: event.targetId || null,
    p_reason: event.reason || null,
    p_request_id: req.requestId || null,
    p_outcome: event.outcome || 'success',
    p_metadata: event.metadata || {},
  });
  if (error) throw error;
}

function requirePlatformAdmin(req, res, next) {
  const allowed = platformAdminIds();
  if (allowed.size === 0) return res.status(503).json({ error: 'Platform administration is not configured' });
  if (!allowed.has(String(req.user?.id || '').toLowerCase())) {
    return res.status(403).json({ error: 'Platform administrator access is required' });
  }
  return next();
}

function requirePlatformPermission(permission) {
  return async (req, res, next) => {
    const actorId = String(req.user?.id || '').toLowerCase();
    if (!supabaseAdmin) return res.status(503).json({ error: 'Platform permission service is unavailable' });
    try {
      const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
        p_actor_id: actorId, p_permission: permission,
      });
      if (error) throw error;
      if (data !== true) {
        await writeAuditEvent(req, { action: 'platform.permission.denied', targetType: 'platform_permission', outcome: 'denied', metadata: { permission } });
        return res.status(403).json({ error: 'Your staff role does not grant this permission' });
      }
      return next();
    } catch (error) {
      console.error('[platform-admin] permission check failed:', error?.message || error);
      return res.status(503).json({ error: 'Platform permission verification is temporarily unavailable' });
    }
  };
}

router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(requireAdminSession, makeLimiter({
  windowMs: 60 * 1000,
  max: 20,
  error: 'Platform administration requests are rate-limited.',
}));

router.get('/access', async (req, res) => {
  const actorId = String(req.user?.id || '').toLowerCase();
  try {
    if (!supabaseAdmin) throw new Error('Platform permission service is unavailable');
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_permissions', { p_actor_id: actorId });
    if (error) throw error;
    const permissions = (data || []).map((item) => item.permission_key).filter((value) => typeof value === 'string');
    const isAdmin = permissions.includes('platform.overview.read');
    await writeAuditEvent(req, {
      action: 'platform.access.check',
      targetType: 'platform_admin_access',
      outcome: isAdmin ? 'success' : 'denied',
      metadata: { permissionsCount: permissions.length, rolePermissionGranted: isAdmin },
    });
    return res.json({ isAdmin, permissions });
  } catch (error) {
    console.error('[platform-admin] access audit failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform access verification is temporarily unavailable' });
  }
});

async function countRows(table) {
  if (!supabaseAdmin) return { value: null, available: false };
  const { count, error } = await supabaseAdmin.from(table).select('id', { count: 'exact', head: true });
  if (error) {
    console.error('[platform-admin] aggregate query failed:', { table, code: error.code || null });
    return { value: null, available: false };
  }
  return { value: Number.isSafeInteger(count) ? count : null, available: Number.isSafeInteger(count) };
}

router.get('/live/rooms/:streamId/participants', requirePlatformPermission('live.reports.read'), async (req, res) => {
  const streamId = String(req.params.streamId || '');
  if (!UUID.test(streamId)) return res.status(400).json({ error: 'Invalid LIVE room identifier' });
  try {
    const { data: stream, error: streamError } = await supabaseAdmin.from('live_streams')
      .select('id,title,status,creator_id').eq('id', streamId).maybeSingle();
    if (streamError) throw streamError;
    if (!stream) return res.status(404).json({ error: 'LIVE room not found' });
    const { data: rows, error: participantError } = await supabaseAdmin.from('live_stream_participants')
      .select('id,user_id,role,status,joined_at,left_at')
      .eq('stream_id', streamId).in('role', ['viewer','guest']).in('status', ['joined','blocked'])
      .order('joined_at', { ascending: true }).limit(500);
    if (participantError) throw participantError;
    const userIds = [...new Set((rows || []).map((row) => row.user_id).filter((id) => UUID.test(String(id || ''))))];
    const { data: profiles, error: profileError } = userIds.length
      ? await supabaseAdmin.from('profiles').select('id,name,username').in('id', userIds)
      : { data: [], error: null };
    if (profileError) throw profileError;
    const profileById = new Map((profiles || []).map((profile) => [profile.id, profile]));
    await writeAuditEvent(req, { action: 'platform.live.participants.read', targetType: 'live_room',
      targetId: streamId, metadata: { returnedCount: (rows || []).length, roomStatus: stream.status } });
    return res.json({ room: { streamId, title: stream.title, status: stream.status },
      participants: (rows || []).map((row) => ({ participantId: row.id, userId: row.user_id,
        name: profileById.get(row.user_id)?.name || 'ZannyChat user',
        username: profileById.get(row.user_id)?.username || null,
        role: row.role, status: row.status, joinedAt: row.joined_at, leftAt: row.left_at })),
      observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] LIVE participant list failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE participant list is temporarily unavailable' });
  }
});

router.post('/live/rooms/:streamId/participants/:userId/remove', requirePlatformPermission('live.participants.moderate'), async (req, res) => {
  const streamId = String(req.params.streamId || '');
  const userId = String(req.params.userId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(streamId) || !UUID.test(userId) || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid LIVE participant and a reason of 5–500 characters.' });
  }
  let participant = null;
  let stream = null;
  try {
    const { data, error } = await supabaseAdmin.from('live_streams')
      .select('id,title,status,creator_id,room_name').eq('id', streamId).maybeSingle();
    if (error) throw error;
    stream = data;
    if (!stream || stream.status !== 'live') return res.status(404).json({ error: 'LIVE room is not active' });
    if (userId === stream.creator_id) return res.status(400).json({ error: 'The creator cannot be removed as a participant' });
    const { data: found, error: participantError } = await supabaseAdmin.from('live_stream_participants')
      .select('id,user_id,role,status').eq('stream_id', streamId).eq('user_id', userId).maybeSingle();
    if (participantError) throw participantError;
    participant = found;
    if (!participant || !['viewer','guest'].includes(participant.role) || !['joined','blocked'].includes(participant.status)) {
      return res.status(404).json({ error: 'Joined or previously blocked participant not found' });
    }
    await writeAuditEvent(req, { action: 'platform.live.participant.remove.requested', targetType: 'live_stream_participant',
      targetId: participant.id, reason, outcome: 'success', metadata: { streamId, userId, role: participant.role, stage: 'requested' } });
    if (participant.status === 'joined') {
      const now = new Date().toISOString();
      const { data: blocked, error: blockError } = await supabaseAdmin.from('live_stream_participants')
        .update({ status: 'blocked', left_at: now, last_seen_at: now })
        .eq('id', participant.id).eq('status', 'joined').select('id').maybeSingle();
      if (blockError) throw blockError;
      if (!blocked) return res.status(409).json({ error: 'Participant state changed. Refresh and try again.' });
    }
    try {
      await removeRoomParticipant(stream.room_name, userId);
    } catch (mediaError) {
      if (mediaError.status !== 404) {
        await writeAuditEvent(req, { action: 'platform.live.participant.remove.completed', targetType: 'live_stream_participant',
          targetId: participant.id, reason, outcome: 'failure', metadata: { streamId, userId, databaseBlocked: true, mediaDisconnected: false } });
        return res.status(503).json({ removed: false, blocked: true, disconnected: false,
          error: 'Participant access was blocked, but the media disconnect could not be confirmed. Retry the removal.' });
      }
    }
    const now = new Date().toISOString();
    const { error: inviteError } = await supabaseAdmin.from('live_stream_invites')
      .update({ status: 'revoked', updated_at: now })
      .eq('stream_id', streamId).eq('user_id', userId).eq('invitation_type', 'guest');
    if (inviteError) throw inviteError;
    await writeAuditEvent(req, { action: 'platform.live.participant.removed', targetType: 'live_stream_participant',
      targetId: participant.id, reason, metadata: { streamId, userId, role: participant.role, mediaDisconnected: true } });
    let notification = { acceptedByExpo: 0, failed: 0, noTokens: true };
    try {
      const push = await sendPushToUser(userId, { title: 'Removed from LIVE',
        body: 'A ZannyChat safety moderator removed you from this LIVE stream.',
        data: { type: 'live_participant_removed', streamId, moderator: true } });
      notification = { acceptedByExpo: Number(push?.sent) || 0, failed: Number(push?.failed) || 0, noTokens: Boolean(push?.noTokens) };
    } catch (pushError) {
      console.warn('[platform-admin] LIVE participant notification failed:', pushError?.message || pushError);
    }
    return res.json({ removed: true, blocked: true, disconnected: true, notification });
  } catch (error) {
    console.error('[platform-admin] LIVE participant removal failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not complete LIVE participant removal' });
  }
});

router.post('/live/rooms/:streamId/participants/:userId/restore', requirePlatformPermission('live.participants.moderate'), async (req, res) => {
  const streamId = String(req.params.streamId || '');
  const userId = String(req.params.userId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(streamId) || !UUID.test(userId) || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid LIVE participant and a reason of 5–500 characters.' });
  }
  try {
    const { data: stream, error: streamError } = await supabaseAdmin.from('live_streams')
      .select('id,status').eq('id', streamId).maybeSingle();
    if (streamError) throw streamError;
    if (!stream || stream.status !== 'live') return res.status(404).json({ error: 'LIVE room is not active' });
    const { data: participant, error: participantError } = await supabaseAdmin.from('live_stream_participants')
      .select('id,role,status').eq('stream_id', streamId).eq('user_id', userId).maybeSingle();
    if (participantError) throw participantError;
    if (!participant || participant.status !== 'blocked') return res.status(404).json({ error: 'Blocked LIVE participant not found' });
    if (participant.role !== 'viewer') return res.status(409).json({ error: 'A removed guest must receive a new creator invitation before returning to the stage.' });
    await writeAuditEvent(req, { action: 'platform.live.participant.restore.requested', targetType: 'live_stream_participant',
      targetId: participant.id, reason, outcome: 'success', metadata: { streamId, userId, role: participant.role, stage: 'requested' } });
    const now = new Date().toISOString();
    const { data: restored, error: restoreError } = await supabaseAdmin.from('live_stream_participants')
      .update({ status: 'left', left_at: now, last_seen_at: now })
      .eq('id', participant.id).eq('status', 'blocked').select('id').maybeSingle();
    if (restoreError) throw restoreError;
    if (!restored) return res.status(409).json({ error: 'Participant state changed. Refresh and try again.' });
    await writeAuditEvent(req, { action: 'platform.live.participant.restored', targetType: 'live_stream_participant',
      targetId: participant.id, reason, metadata: { streamId, userId, role: participant.role } });
    return res.json({ restored: true, canRequestToRejoin: true });
  } catch (error) {
    console.error('[platform-admin] LIVE participant restore failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not restore LIVE participant access' });
  }
});

router.get('/live/reports', requirePlatformPermission('live.reports.read'), async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((status && !['open','reviewing','resolved','dismissed'].includes(status))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Invalid LIVE report filters or pagination.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'LIVE report review is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_live_reports', {
      p_status: status || null, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.live.reports.read',
      targetType: 'live_report_queue',
      metadata: { status: status || null, returnedCount: (data || []).length, limit, offset },
    });
    const total = Number.isSafeInteger(data?.[0]?.total_count) ? data[0].total_count : null;
    return res.json({
      reports: (data || []).map(({ total_count, ...report }) => report),
      pagination: { limit, offset, total, hasMore: total === null ? (data || []).length === limit : offset + (data || []).length < total },
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[platform-admin] LIVE report queue failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE report queue is temporarily unavailable' });
  }
});

router.patch('/live/reports/:reportId', requirePlatformPermission('live.reports.review'), async (req, res) => {
  const { reportId } = req.params;
  const { status, reason } = req.body || {};
  if (!UUID.test(reportId) || !['reviewing','resolved','dismissed'].includes(status)
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500) {
    return res.status(400).json({ error: 'Provide a valid LIVE report status and review reason.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('review_admin_live_report', {
      p_actor_id: req.user.id, p_report_id: reportId, p_status: status, p_reason: reason.trim(),
    });
    if (error) throw error;
    return res.json({ report: data?.[0] || null });
  } catch (error) {
    if (error?.code === 'P0001') return res.status(400).json({ error: error.message || 'The LIVE report cannot be updated.' });
    if (error?.code === 'PGRST116') return res.status(404).json({ error: 'LIVE report not found.' });
    console.error('[platform-admin] LIVE report review failed:', { code: error?.code || null, message: error?.message || 'unknown' });
    return res.status(503).json({ error: 'LIVE report review is temporarily unavailable' });
  }
});

router.get('/support/metrics', requirePlatformPermission('support.read'), async (req, res) => {
  const days = Number(req.query.days || 7);
  if (![1, 7, 30].includes(days)) return res.status(400).json({ error: 'Choose a 1, 7 or 30 day reporting window.' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_support_metrics', { p_days: days });
    if (error) throw error;
    await writeAuditEvent(req, { action: 'platform.support.metrics.read', targetType: 'support_metrics',
      metadata: { days, returned: Boolean(data?.[0]) } });
    return res.json({ metrics: data?.[0] || null, days, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] support metrics failed:', error?.message || error);
    return res.status(503).json({ error: 'Support metrics are temporarily unavailable' });
  }
});

router.get('/support/assignees', requirePlatformPermission('support.manage'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('list_support_assignees');
    if (error) throw error;
    await writeAuditEvent(req, { action: 'platform.support.assignees.read', targetType: 'support_assignee_directory',
      metadata: { returnedCount: (data || []).length } });
    return res.json({ assignees: data || [] });
  } catch (error) {
    console.error('[platform-admin] support assignee directory failed:', error?.message || error);
    return res.status(503).json({ error: 'Support assignees are temporarily unavailable' });
  }
});

router.get('/support/cases', requirePlatformPermission('support.read'), async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const priority = typeof req.query.priority === 'string' ? req.query.priority : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((query && (query.length < 2 || query.length > 120))
      || (status && !['open','in_progress','waiting_on_user','resolved','closed'].includes(status))
      || (priority && !['low','normal','high','urgent'].includes(priority))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Provide valid support filters and pagination.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_support_cases', {
      p_query: query || null, p_status: status || null, p_priority: priority || null, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    await writeAuditEvent(req, { action: 'platform.support.cases.search', targetType: 'support_case_queue',
      metadata: { queryLength: query.length, status: status || null, priority: priority || null, returnedCount: (data || []).length, limit, offset } });
    const totalValue = data?.[0]?.total_count;
    const total = totalValue === undefined ? null : Number(totalValue);
    return res.json({ cases: (data || []).map(({ total_count, ...item }) => item),
      pagination: { limit, offset, total: Number.isSafeInteger(total) ? total : null,
        hasMore: Number.isSafeInteger(total) ? offset + (data || []).length < total : (data || []).length === limit },
      observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] support case queue failed:', error?.message || error);
    return res.status(503).json({ error: 'Support case queue is temporarily unavailable' });
  }
});

router.get('/support/cases/:caseId', requirePlatformPermission('support.read'), async (req, res) => {
  const caseId = String(req.params.caseId || '');
  if (!UUID.test(caseId)) return res.status(400).json({ error: 'Invalid support case identifier' });
  try {
    const [{ data: cases, error: caseError }, { data: messages, error: messageError }, { data: events, error: eventError }] = await Promise.all([
      supabaseAdmin.rpc('get_admin_support_case', { p_case_id: caseId }),
      supabaseAdmin.rpc('list_admin_support_messages', { p_case_id: caseId }),
      supabaseAdmin.rpc('list_admin_support_events', { p_case_id: caseId }),
    ]);
    if (caseError) throw caseError;
    if (messageError) throw messageError;
    if (eventError) throw eventError;
    if (!cases?.[0]) return res.status(404).json({ error: 'Support case not found' });
    await writeAuditEvent(req, { action: 'platform.support.case.read', targetType: 'support_case', targetId: caseId,
      metadata: { messageCount: (messages || []).length, eventCount: (events || []).length } });
    return res.json({ case: cases[0], messages: await signAdminSupportAttachments(messages || [], caseId), events: events || [], observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] support case detail failed:', error?.message || error);
    return res.status(503).json({ error: 'Support case detail is temporarily unavailable' });
  }
});

router.patch('/support/cases/:caseId', requirePlatformPermission('support.manage'), async (req, res) => {
  const caseId = String(req.params.caseId || '');
  const status = req.body?.status === undefined ? null : req.body.status;
  const priority = req.body?.priority === undefined ? null : req.body.priority;
  const hasAssigneeChange = Object.prototype.hasOwnProperty.call(req.body || {}, 'assignedStaffId');
  const assignedStaffId = hasAssigneeChange ? req.body.assignedStaffId : null;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(caseId) || (status !== null && !['open','in_progress','waiting_on_user','resolved','closed'].includes(status))
      || (priority !== null && !['low','normal','high','urgent'].includes(priority))
      || (hasAssigneeChange && assignedStaffId !== null && !UUID.test(String(assignedStaffId)))
      || reason.length < 5 || reason.length > 500 || (status === null && priority === null && !hasAssigneeChange)) {
    return res.status(400).json({ error: 'Provide a valid status, priority or assignee and a reason of at least 5 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('update_admin_support_case', {
      p_case_id: caseId, p_actor_id: req.user.id, p_status: status, p_priority: priority,
      p_assigned_staff_id: assignedStaffId, p_reason: reason, p_clear_assignee: hasAssigneeChange && assignedStaffId === null,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Support case not found' });
    return res.json({ updated: true });
  } catch (error) {
    console.error('[platform-admin] support case update failed:', error?.message || error);
    return res.status(400).json({ error: error?.message?.includes('Assignee') ? 'Assignee must be an enabled support agent.' : 'Support case could not be updated.' });
  }
});

router.post('/support/cases/:caseId/messages', requirePlatformPermission('support.manage'), async (req, res) => {
  const caseId = String(req.params.caseId || '');
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  const internalNote = req.body?.internalNote === true;
  if (!UUID.test(caseId) || body.length < 1 || body.length > 5000) {
    return res.status(400).json({ error: 'Provide a valid case and message (1–5000 characters).' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('add_admin_support_message', {
      p_case_id: caseId, p_actor_id: req.user.id, p_body: body, p_internal_note: internalNote,
    });
    if (error) throw error;
    let notification = { acceptedByExpo: 0, failed: 0, noTokens: true, skipped: internalNote };
    if (!internalNote) {
      try {
        const { data: cases, error: caseError } = await supabaseAdmin.rpc('get_admin_support_case', { p_case_id: caseId });
        if (caseError) throw caseError;
        const supportCase = cases?.[0];
        if (supportCase?.user_id) {
          const { sendPushToUser } = require('../config/pushClient');
          const result = await sendPushToUser(supportCase.user_id, {
            title: 'ZannyChat Support replied',
            body: 'Your support request #' + supportCase.case_number + ' has a new reply.',
            data: { type: 'support_reply', caseId, caseNumber: supportCase.case_number, messageId: data },
          });
          notification = { acceptedByExpo: Number(result?.sent) || 0, failed: Number(result?.failed) || 0, noTokens: Boolean(result?.noTokens), muted: Boolean(result?.muted) };
        }
      } catch (pushError) {
        console.warn('[platform-admin] support reply push was not accepted:', pushError?.message || pushError);
        notification = { acceptedByExpo: 0, failed: 1, noTokens: false, unavailable: true };
      }
    }
    return res.status(201).json({ sent: true, messageId: data, notification });
  } catch (error) {
    console.error('[platform-admin] support message failed:', error?.message || error);
    return res.status(400).json({ error: 'Support message could not be sent.' });
  }
});


router.get('/security/posture', requirePlatformPermission('platform.security.read'), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('get_admin_security_posture');
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.security.posture.read',
      targetType: 'platform_security_posture',
      metadata: {},
    });
    return res.json({ posture: data || null, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] security posture failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform security posture is temporarily unavailable' });
  }
});

router.get('/analytics', requirePlatformPermission('platform.analytics.read'), async (req, res) => {
  const parsedDays = Number.parseInt(String(req.query.days || '7'), 10);
  const days = Number.isInteger(parsedDays) ? Math.max(1, Math.min(parsedDays, 30)) : 7;
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_platform_analytics', { p_days: days });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.analytics.read',
      targetType: 'platform_analytics',
      metadata: { days },
    });
    return res.json({ analytics: data || null, days, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] platform analytics failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform analytics are temporarily unavailable' });
  }
});

router.get('/calls/quality', requirePlatformPermission('calls.read'), async (req, res) => {
  const parsedDays = Number.parseInt(String(req.query.days || '7'), 10);
  const days = Number.isInteger(parsedDays) ? Math.max(1, Math.min(parsedDays, 30)) : 7;
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_call_quality_metrics', { p_days: days });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.calls.quality.read',
      targetType: 'call_quality_metrics',
      metadata: { days },
    });
    return res.json({ metrics: Array.isArray(data) ? data[0] || null : data || null, days, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] call quality metrics failed:', error?.message || error);
    return res.status(503).json({ error: 'Call quality metrics are temporarily unavailable' });
  }
});

router.get('/calls/diagnostics', requirePlatformPermission('calls.read'), async (req, res) => {
  const days = Number(req.query.days || 7);
  const limit = Number(req.query.limit || 25);
  if (![1, 7, 30].includes(days) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    return res.status(400).json({ error: 'Choose a 1, 7 or 30 day window and a valid limit.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Call diagnostics are unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_client_diagnostic_summary', {
      p_sector: 'calls', p_days: days, p_limit: limit,
    });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.calls.diagnostics.read',
      targetType: 'client_diagnostic_summary',
      metadata: { sector: 'calls', days, returnedCount: (data || []).length, limit },
    });
    return res.json({ diagnostics: data || [], days, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] call diagnostics query failed:', error?.message || error);
    return res.status(503).json({ error: 'Call diagnostics are temporarily unavailable' });
  }
});

router.get('/calls', requirePlatformPermission('calls.read'), async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const kind = typeof req.query.kind === 'string' ? req.query.kind : '';
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((query && (query.length < 2 || query.length > 64 || !/^[A-Za-z0-9 .-]+$/.test(query)))
      || (kind && !['direct', 'group'].includes(kind))
      || (status && (status.length > 32 || !/^[a-z_]+$/.test(status)))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Provide valid call filters and pagination.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Call operations are unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_call_operations', {
      p_query: query || null, p_kind: kind || null, p_status: status || null, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.calls.search',
      targetType: 'call_directory',
      metadata: { queryLength: query.length, kind: kind || null, status: status || null, returnedCount: (data || []).length, limit, offset },
    });
    const totalValue = data?.[0]?.total_count;
    const total = totalValue === undefined ? null : Number(totalValue);
    return res.json({
      calls: (data || []).map(({ total_count, ...call }) => call),
      pagination: { limit, offset, total: Number.isSafeInteger(total) ? total : null, hasMore: Number.isSafeInteger(total) ? offset + (data || []).length < total : (data || []).length === limit },
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[platform-admin] call operations query failed:', error?.message || error);
    return res.status(503).json({ error: 'Call operations are temporarily unavailable' });
  }
});

router.get('/live/rooms', requirePlatformPermission('live.rooms.read'), async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((query && (query.length < 2 || query.length > 64 || !/^[A-Za-z0-9 .-]+$/.test(query)))
      || (status && !['live', 'ended'].includes(status))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Provide valid LIVE room filters and pagination.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'LIVE room operations are unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_live_rooms', {
      p_query: query || null, p_status: status || null, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.live.rooms.search',
      targetType: 'live_room_directory',
      metadata: { queryLength: query.length, status: status || null, returnedCount: (data || []).length, limit, offset },
    });
    const total = Number.isSafeInteger(data?.[0]?.total_count) ? data[0].total_count : null;
    return res.json({
      rooms: (data || []).map(({ total_count, ...room }) => room),
      pagination: { limit, offset, total, hasMore: total === null ? (data || []).length === limit : offset + (data || []).length < total },
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[platform-admin] LIVE room directory query failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE room directory is temporarily unavailable' });
  }
});

router.get('/creators', requirePlatformPermission('creators.read'), async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((query && (query.length < 2 || query.length > 64 || !/^[A-Za-z0-9 .-]+$/.test(query)))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Provide a valid creator search and pagination.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Creator directory is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_creators', {
      p_query: query || null, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.creators.search',
      targetType: 'creator_directory',
      metadata: { queryLength: query.length, returnedCount: (data || []).length, limit, offset },
    });
    const total = Number.isSafeInteger(data?.[0]?.total_count) ? data[0].total_count : null;
    return res.json({
      creators: (data || []).map(({ total_count, ...creator }) => creator),
      pagination: { limit, offset, total, hasMore: total === null ? (data || []).length === limit : offset + (data || []).length < total },
      observedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[platform-admin] creator directory query failed:', error?.message || error);
    return res.status(503).json({ error: 'Creator directory is temporarily unavailable' });
  }
});

router.get('/users/:userId', requirePlatformPermission('people.read'), async (req, res) => {
  const userId = String(req.params.userId || '').toLowerCase();
  if (!UUID.test(userId)) return res.status(400).json({ error: 'Invalid user identifier' });
  if (!supabaseAdmin) return res.status(503).json({ error: 'User detail is unavailable' });
  try {
    const { data, error } = await supabaseAdmin.rpc('get_admin_user_detail', { p_user_id: userId });
    if (error) throw error;
    const user = data?.[0];
    if (!user) return res.status(404).json({ error: 'User not found' });
    await writeAuditEvent(req, {
      action: 'platform.people.detail.read',
      targetType: 'platform_user',
      targetId: userId,
      metadata: { fields: ['profile_summary', 'conversation_count', 'call_counts', 'reports_received', 'live_activity', 'channel_count'] },
    });
    return res.json({ user, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] user detail query failed:', error?.message || error);
    return res.status(503).json({ error: 'User detail is temporarily unavailable' });
  }
});

router.get('/users', requirePlatformPermission('people.read'), async (req, res) => {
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
    await writeAuditEvent(req, {
      action: 'platform.users.search',
      targetType: 'profile_directory',
      metadata: { queryLength: query.length, returnedCount: (data || []).length, limit, offset },
    });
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

router.get('/channels', requirePlatformPermission('content.read'), async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((query && (query.length < 2 || query.length > 64 || !/^[A-Za-z0-9 .-]+$/.test(query)))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Invalid channel search or pagination.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_channels', { p_query: query || null, p_limit: limit, p_offset: offset });
    if (error) throw error;
    await writeAuditEvent(req, { action: 'platform.content.channels.read', targetType: 'channel_directory', metadata: { queryLength: query.length, returnedCount: (data || []).length, limit, offset } });
    const total = Number.isSafeInteger(data?.[0]?.total_count) ? data[0].total_count : null;
    return res.json({ channels: (data || []).map(({ total_count, ...channel }) => channel), pagination: { limit, offset, total, hasMore: total === null ? (data || []).length === limit : offset + (data || []).length < total }, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] channel directory failed:', error?.message || error);
    return res.status(503).json({ error: 'Channel directory is temporarily unavailable' });
  }
});

router.get('/content/reports', requirePlatformPermission('content.read'), async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const limit = Number(req.query.limit || 25);
  const offset = Number(req.query.offset || 0);
  if ((status && !['open','reviewed','dismissed'].includes(status))
      || !Number.isInteger(limit) || limit < 1 || limit > 50
      || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Invalid content report filters or pagination.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('list_admin_channel_reports', { p_status: status || null, p_limit: limit, p_offset: offset });
    if (error) throw error;
    await writeAuditEvent(req, { action: 'platform.content.reports.read', targetType: 'channel_content_report_queue', metadata: { status: status || null, returnedCount: (data || []).length, limit, offset } });
    const total = Number.isSafeInteger(data?.[0]?.total_count) ? data[0].total_count : null;
    return res.json({ reports: (data || []).map(({ total_count, ...report }) => report), pagination: { limit, offset, total, hasMore: total === null ? (data || []).length === limit : offset + (data || []).length < total }, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] content report queue failed:', error?.message || error);
    return res.status(503).json({ error: 'Content report queue is temporarily unavailable' });
  }
});

router.patch('/content/reports/:reportId', requirePlatformPermission('content.manage'), async (req, res) => {
  const { reportId } = req.params;
  const { status, reason } = req.body || {};
  if (!UUID.test(reportId) || !['reviewed','dismissed'].includes(status)
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500) {
    return res.status(400).json({ error: 'Provide a valid content report status and review reason.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('review_admin_channel_report', {
      p_actor_id: req.user.id, p_report_id: reportId, p_status: status, p_reason: reason.trim(),
    });
    if (error) throw error;
    return res.json({ report: data?.[0] || null });
  } catch (error) {
    if (error?.code === 'P0001') return res.status(400).json({ error: error.message || 'The content report cannot be updated.' });
    if (error?.code === 'PGRST116') return res.status(404).json({ error: 'Content report not found.' });
    console.error('[platform-admin] content report review failed:', { code: error?.code || null, message: error?.message || 'unknown' });
    return res.status(503).json({ error: 'Content report review is temporarily unavailable' });
  }
});

router.get('/staff', requirePlatformPermission('platform.staff.read'), async (req, res) => {
  const limit = Number(req.query.limit || 50);
  const offset = Number(req.query.offset || 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return res.status(400).json({ error: 'Invalid staff pagination.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_staff', { p_limit: limit, p_offset: offset });
    if (error) throw error;
    await writeAuditEvent(req, {
      action: 'platform.staff.read', targetType: 'platform_staff_directory',
      metadata: { returnedCount: (data || []).length, limit, offset },
    });
    return res.json({ staff: data || [], pagination: { limit, offset }, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] staff directory failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform staff directory is temporarily unavailable' });
  }
});

router.put('/staff/:userId', requirePlatformPermission('platform.staff.manage'), async (req, res) => {
  const { userId } = req.params;
  const { roleKey, enabled, reason } = req.body || {};
  const roles = new Set(['super_admin','platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin']);
  if (!UUID.test(userId) || !roles.has(roleKey) || typeof enabled !== 'boolean'
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500
      || (roleKey === 'super_admin' && !platformAdminIds().has(userId.toLowerCase()))) {
    return res.status(400).json({ error: 'Provide a valid staff role, enabled state and reason.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('upsert_platform_admin_staff', {
      p_actor_id: req.user.id, p_user_id: userId, p_role_key: roleKey, p_enabled: enabled, p_reason: reason.trim(),
    });
    if (error) throw error;
    return res.json({ staff: data?.[0] || null });
  } catch (error) {
    if (error?.code === 'P0001') return res.status(400).json({ error: error.message || 'The staff change is not permitted.' });
    console.error('[platform-admin] staff update failed:', error?.message || error);
    return res.status(503).json({ error: 'Platform staff update is temporarily unavailable' });
  }
});

router.get('/audit', requirePlatformPermission('platform.audit.read'), async (req, res) => {
  const limit = Number(req.query.limit || 50);
  const offset = Number(req.query.offset || 0);
  const actorId = typeof req.query.actorId === 'string' ? req.query.actorId.trim() : '';
  const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || !Number.isInteger(offset) || offset < 0 || offset > 10000
      || (actorId && !UUID.test(actorId))
      || (action && (action.length > 120 || !/^[a-z0-9][a-z0-9._-]*$/.test(action)))) {
    return res.status(400).json({ error: 'Invalid audit filters or pagination.' });
  }
  try {
    await writeAuditEvent(req, {
      action: 'platform.audit.read',
      targetType: 'admin_audit_events',
      metadata: { limit, offset, actorFilterApplied: Boolean(actorId), actionFilterApplied: Boolean(action) },
    });
    const { data, error } = await supabaseAdmin.rpc('list_admin_audit_events', {
      p_limit: limit,
      p_offset: offset,
      p_actor_id: actorId || null,
      p_action: action || null,
    });
    if (error) throw error;
    return res.json({ events: data || [], pagination: { limit, offset }, observedAt: new Date().toISOString() });
  } catch (error) {
    console.error('[platform-admin] audit lookup failed:', error?.message || error);
    return res.status(503).json({ error: 'Administrative audit history is temporarily unavailable' });
  }
});

router.get('/overview', requirePlatformPermission('platform.overview.read'), async (_req, res) => {
  const observedAt = new Date().toISOString();
  try {
    const [registeredUsers, reportsReceived] = await Promise.all([
      countRows('profiles'),
      countRows('reports'),
    ]);
    await writeAuditEvent(_req, {
      action: 'platform.overview.read',
      targetType: 'platform_overview',
      metadata: { registeredUsersAvailable: registeredUsers.available, reportsReceivedAvailable: reportsReceived.available },
    });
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


function egressMatchesReplay(info, replay) {
  if (!replay.file_path) return false;
  const request = info?.request || info?.egress || info?.roomComposite || info?.room_composite || {};
  const outputs = request.outputs || request.fileOutputs || request.file_outputs || [];
  const paths = outputs.map((output) => {
    const file = output?.file || output?.config?.file || output;
    return file?.filepath || file?.filePath || '';
  });
  const results = info?.fileResults || info?.file_results || [];
  paths.push(...results.map((item) => item?.filename || item?.filepath || ''));
  return paths.some((path) => path === replay.file_path || path.endsWith('/' + replay.file_path) || path.endsWith(replay.file_path));
}

async function stopAdminRoomReplays(streamId) {
  const { data: replays, error } = await supabaseAdmin.from('live_stream_replays')
    .select('id,egress_id,status,room_name,file_path')
    .eq('stream_id', streamId)
    .in('status', ['starting', 'recording'])
    .limit(10);
  if (error) throw error;
  const rows = replays || [];
  if (!rows.length) return { stopped: 0 };

  const config = getLiveKitEgressConfig();
  if (!config) throw new Error('LIVE replay Egress is not configured; room termination cleanup is pending');

  let stopped = 0;
  for (const replay of rows) {
    if (!replay.room_name) throw new Error('An active LIVE replay has no room reference');
    let egressId = replay.egress_id;
    if (!egressId) {
      const listed = await listEgress(replay.room_name, config, undefined, { active: false });
      const match = (listed?.items || []).find((item) => egressMatchesReplay(item, replay));
      egressId = match?.egress_id || match?.egressId || null;
    }
    if (!egressId) throw new Error('An active LIVE replay could not be matched to its Egress job');
    try {
      await stopEgress(egressId, config);
    } catch (error) {
      if (!String(error?.message || '').includes('HTTP 404')) throw error;
    }
    const { error: updateError } = await supabaseAdmin.from('live_stream_replays')
      .update({ egress_id: egressId, status: 'processing' })
      .eq('id', replay.id)
      .in('status', ['starting', 'recording']);
    if (updateError) throw updateError;
    clearLiveReplayStop(replay.id);
    stopped += 1;
  }
  return { stopped };
}

router.post('/live/rooms/:streamId/terminate', requirePlatformPermission('live.rooms.terminate'), async (req, res) => {
  const streamId = String(req.params.streamId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(streamId) || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid LIVE room and a reason of 5–500 characters.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'LIVE room termination is unavailable' });

  try {
    const { data: stream, error: streamError } = await supabaseAdmin.from('live_streams')
      .select('id,creator_id,title,status,room_name')
      .eq('id', streamId).maybeSingle();
    if (streamError) throw streamError;
    if (!stream) return res.status(404).json({ error: 'LIVE room not found' });
    if (!['live', 'ended'].includes(stream.status)) {
      return res.status(409).json({ error: 'This LIVE room is not in a terminable state.' });
    }
    if (stream.status === 'live' && !stream.room_name) {
      return res.status(503).json({ error: 'The LIVE media room reference is missing; termination was not started.' });
    }

    let participantIds = [];
    let endedNow = false;
    if (stream.status === 'live') {
      await writeAuditEvent(req, {
        action: 'platform.live.room.termination.requested',
        targetType: 'live_room',
        targetId: streamId,
        reason,
        metadata: { roomTitleLength: String(stream.title || '').length },
      });
      const { data: participants, error: participantError } = await supabaseAdmin.from('live_stream_participants')
        .select('user_id').eq('stream_id', streamId).eq('status', 'joined').limit(1000);
      if (!participantError) participantIds = [...new Set((participants || []).map((row) => row.user_id).filter((id) => UUID.test(String(id || ''))))];

      const { data: ended, error: endError } = await supabaseAdmin.rpc('end_live_stream', {
        p_stream_id: streamId,
        p_creator_id: stream.creator_id,
      });
      if (endError) throw endError;
      endedNow = ended === true;
      if (!endedNow) {
        const { data: current, error: currentError } = await supabaseAdmin.from('live_streams')
          .select('status').eq('id', streamId).maybeSingle();
        if (currentError) throw currentError;
        if (current?.status !== 'ended') return res.status(409).json({ error: 'LIVE room state changed. Refresh before retrying.' });
      }
    }

    if (endedNow) {
      const recipients = participantIds.filter((id) => id !== stream.creator_id);
      void Promise.allSettled(recipients.map((userId) => sendPushToUser(userId, {
        title: 'LIVE has ended',
        body: 'A ZannyChat safety administrator ended this LIVE broadcast.',
        data: { type: 'live_stream_ended', streamId, administrator: true },
      }))).then((results) => {
        const failures = results.filter((result) => result.status === 'rejected').length;
        if (failures) console.warn('[platform-admin] LIVE termination notifications were not all accepted', { streamId, failures });
      });
    }

    const cleanup = await Promise.allSettled([
      stopAdminRoomReplays(streamId),
      stream.room_name ? deleteLiveKitRoom(stream.room_name) : Promise.resolve({ deleted: true, alreadyAbsent: true }),
    ]);
    const replayStopped = cleanup[0].status === 'fulfilled';
    const roomDeleted = cleanup[1].status === 'fulfilled';
    if (!replayStopped || !roomDeleted) {
      await writeAuditEvent(req, {
        action: 'platform.live.room.termination.cleanup',
        targetType: 'live_room',
        targetId: streamId,
        reason,
        outcome: 'failure',
        metadata: {
          replayStopped,
          roomDeleted,
          replayError: replayStopped ? null : String(cleanup[0].reason?.message || 'Replay cleanup failed').slice(0, 120),
          roomError: roomDeleted ? null : String(cleanup[1].reason?.message || 'Room cleanup failed').slice(0, 120),
        },
      });
      return res.status(503).json({
        ended: true,
        alreadyEnded: !endedNow,
        replayStopped,
        roomDeleted,
        cleanupPending: true,
        error: 'The LIVE session ended, but media cleanup is incomplete. Retry termination to finish cleanup.',
      });
    }

    await writeAuditEvent(req, {
      action: 'platform.live.room.terminated',
      targetType: 'live_room',
      targetId: streamId,
      reason,
      metadata: { replayStopped, roomDeleted, alreadyEnded: !endedNow },
    });
    return res.json({ ended: true, alreadyEnded: !endedNow, replayStopped, roomDeleted, cleanupPending: false });
  } catch (error) {
    try {
      await writeAuditEvent(req, {
        action: 'platform.live.room.termination.failed',
        targetType: 'live_room',
        targetId: UUID.test(streamId) ? streamId : null,
        reason,
        outcome: 'failure',
        metadata: { stage: 'request_or_cleanup' },
      });
    } catch (auditError) {
      console.error('[platform-admin] LIVE termination failure audit could not be persisted:', auditError?.message || auditError);
    }
    console.error('[platform-admin] LIVE room termination failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE room termination is temporarily unavailable. Retry after checking the room state.' });
  }
});

module.exports = { router, platformAdminIds, requirePlatformAdmin, requirePlatformPermission };
