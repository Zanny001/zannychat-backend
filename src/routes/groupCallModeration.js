const express = require('express');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router({ mergeParams: true });
router.use(makeLimiter({ windowMs: 60 * 1000, max: 12, error: 'Group-call moderation actions are rate-limited.' }));

function validId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

async function loadJoinedViewer(roomId, userId) {
  const { data: room, error: roomError } = await supabaseAdmin.from('group_call_rooms')
    .select('id,conversation_id,host_user_id,source_call_id,status,max_participants')
    .eq('id', roomId).maybeSingle();
  if (roomError) throw roomError;
  if (!room || !['ringing','active'].includes(room.status)) return { response: { status: 404, error: 'This call is no longer active' } };
  if (room.source_call_id) return { response: { status: 409, error: 'Moderation controls are available for group conversation calls' } };
  const { data: viewer, error: viewerError } = await supabaseAdmin.from('group_call_participants')
    .select('role,status').eq('room_id', roomId).eq('user_id', userId).maybeSingle();
  if (viewerError) throw viewerError;
  if (!viewer || viewer.status !== 'joined') return { response: { status: 403, error: 'Only connected participants can manage room state' } };
  return { room, viewer };
}

function rpcStatus(error) {
  if (error?.code === '42501') return 403;
  if (error?.code === '22023') return 400;
  if (error?.code === 'P0001') return 409;
  return 503;
}

router.get('/state', async (req, res) => {
  const roomId = req.params.roomId;
  if (!validId(roomId)) return res.status(400).json({ error: 'Invalid group call room' });
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    const { data: participants, error } = await supabaseAdmin.from('group_call_participants')
      .select('user_id,role,status,joined_at,hand_raised_at')
      .eq('room_id', roomId).eq('status', 'joined')
      .order('hand_raised_at', { ascending: true, nullsFirst: false })
      .order('joined_at', { ascending: true });
    if (error) throw error;
    return res.json({
      roomId,
      hostUserId: access.room.host_user_id,
      capacity: access.room.max_participants,
      viewerRole: access.viewer.role,
      participants: participants || [],
      participantIds: (participants || []).map((participant) => participant.user_id),
    });
  } catch (error) {
    console.error('[group-calls] moderation state failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not load group-call room state' });
  }
});

router.post('/hand', async (req, res) => {
  const roomId = req.params.roomId;
  const raised = req.body?.raised;
  if (!validId(roomId) || typeof raised !== 'boolean') {
    return res.status(400).json({ error: 'Choose whether your hand is raised' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    const { data, error } = await supabaseAdmin.rpc('set_group_call_hand_raised', {
      p_room_id: roomId, p_user_id: req.user.id, p_raised: raised,
    });
    if (error) return res.status(rpcStatus(error)).json({ error: error.message || 'Could not update hand state' });
    return res.json({ raised, handRaisedAt: data || null });
  } catch (error) {
    console.error('[group-calls] hand state update failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not update your hand state' });
  }
});

router.post('/hand/:userId/dismiss', async (req, res) => {
  const { roomId, userId } = req.params;
  if (!validId(roomId) || !validId(userId) || userId === req.user.id) {
    return res.status(400).json({ error: 'Choose another participant with a raised hand' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    if (!['host','moderator'].includes(access.viewer.role)) {
      return res.status(403).json({ error: 'Only the host or a moderator can manage the hand queue' });
    }
    const { data, error } = await supabaseAdmin.rpc('dismiss_group_call_hand', {
      p_room_id: roomId, p_actor_user_id: req.user.id, p_target_user_id: userId,
    });
    if (error) return res.status(rpcStatus(error)).json({ error: error.message || 'Could not dismiss the raised hand' });
    return res.json({ userId, dismissed: Boolean(data) });
  } catch (error) {
    console.error('[group-calls] hand dismissal failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not dismiss the raised hand' });
  }
});

router.put('/moderators/:userId', async (req, res) => {
  const { roomId, userId } = req.params;
  const enabled = req.body?.enabled;
  if (!validId(roomId) || !validId(userId) || typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'Choose a valid participant and moderator state' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    if (access.viewer.role !== 'host' || access.room.host_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the current host can appoint or remove moderators' });
    }
    const { data, error } = await supabaseAdmin.rpc('set_group_call_moderator', {
      p_room_id: roomId, p_actor_user_id: req.user.id,
      p_target_user_id: userId, p_enabled: enabled,
    });
    if (error) return res.status(rpcStatus(error)).json({ error: error.message || 'Could not update moderator role' });
    return res.json({ userId, role: data });
  } catch (error) {
    console.error('[group-calls] moderator update failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not update moderator role' });
  }
});

router.post('/host-transfer', async (req, res) => {
  const roomId = req.params.roomId;
  const userId = req.body?.userId;
  if (!validId(roomId) || !validId(userId)) {
    return res.status(400).json({ error: 'Choose a valid connected participant' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    if (access.viewer.role !== 'host' || access.room.host_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the current host can transfer room ownership' });
    }
    const { data, error } = await supabaseAdmin.rpc('transfer_group_call_host', {
      p_room_id: roomId, p_actor_user_id: req.user.id, p_target_user_id: userId,
    });
    if (error) return res.status(rpcStatus(error)).json({ error: error.message || 'Could not transfer room ownership' });
    return res.json({ hostUserId: data, previousHostRole: 'moderator' });
  } catch (error) {
    console.error('[group-calls] host transfer failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not transfer room ownership' });
  }
});

module.exports = router;
