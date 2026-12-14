const express = require('express');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { listRoomParticipants, muteRoomParticipantTrack, updateRoomParticipantPermissions, removeRoomParticipant } = require('../services/livekitRoomAdmin');

const router = express.Router({ mergeParams: true });
router.use(makeLimiter({ windowMs: 60 * 1000, max: 12, error: 'Group-call moderation actions are rate-limited.' }));

function validId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));
}

async function loadJoinedViewer(roomId, userId) {
  const { data: room, error: roomError } = await supabaseAdmin.from('group_call_rooms')
    .select('id,conversation_id,host_user_id,source_call_id,status,max_participants,room_name')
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
      .select('user_id,role,status,joined_at,hand_raised_at,can_speak')
      .eq('room_id', roomId).eq('status', 'joined')
      .order('hand_raised_at', { ascending: true, nullsFirst: false })
      .order('joined_at', { ascending: true });
    if (error) throw error;
    let pendingRemovalParticipants = [];
    if (['host','moderator'].includes(access.viewer.role)) {
      const { data: pending, error: pendingError } = await supabaseAdmin.from('group_call_participants')
        .select('user_id,role,media_removal_pending,removed_at')
        .eq('room_id', roomId).eq('status', 'removed').eq('media_removal_pending', true);
      if (pendingError) throw pendingError;
      pendingRemovalParticipants = pending || [];
    }
    return res.json({
      roomId,
      hostUserId: access.room.host_user_id,
      capacity: access.room.max_participants,
      viewerRole: access.viewer.role,
      participants: participants || [],
      pendingRemovalParticipants,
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


async function loadModerationTarget(roomId, userId) {
  const { data: target, error } = await supabaseAdmin.from('group_call_participants')
    .select('user_id,role,status,removed_at')
    .eq('room_id', roomId).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  if (!target || target.role === 'host') return { response: { status: 404, error: 'That participant cannot be moderated' } };
  if (!['joined','removed'].includes(target.status)) return { response: { status: 409, error: 'That participant is no longer in this call' } };
  return { target };
}

function canModerateTarget(viewerRole, targetRole) {
  if (viewerRole === 'host') return targetRole === 'member' || targetRole === 'moderator';
  return viewerRole === 'moderator' && targetRole === 'member';
}


async function clearSpeakingPermissionPending(roomId, userId) {
  const { error } = await supabaseAdmin.from('group_call_participants')
    .update({ speaking_permission_pending: false, speaking_permission_claimed_at: null })
    .eq('room_id', roomId).eq('user_id', userId).eq('status', 'joined');
  if (error) throw error;
}

router.post('/participants/:userId/mute', async (req, res) => {
  const { roomId, userId } = req.params;
  if (!validId(roomId) || !validId(userId) || userId === req.user.id) {
    return res.status(400).json({ error: 'Choose another participant to mute' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    const targetAccess = await loadModerationTarget(roomId, userId);
    if (targetAccess.response) return res.status(targetAccess.response.status).json({ error: targetAccess.response.error });
    if (!canModerateTarget(access.viewer.role, targetAccess.target.role)) {
      return res.status(403).json({ error: 'Your room role cannot mute this participant' });
    }
    const { error: speakingPermissionError } = await supabaseAdmin.rpc('set_group_call_speaking_permission', {
      p_room_id: roomId, p_actor_user_id: req.user.id, p_target_user_id: userId, p_enabled: false,
    });
    if (speakingPermissionError) return res.status(rpcStatus(speakingPermissionError))
      .json({ error: speakingPermissionError.message || 'Could not revoke speaking permission' });
    const roomParticipants = await listRoomParticipants(access.room.room_name);
    const liveParticipant = (roomParticipants.participants || []).find((participant) => participant.identity === userId);
    if (!liveParticipant) {
      await clearSpeakingPermissionPending(roomId, userId);
      return res.json({ userId, muted: true, alreadyDisconnected: true, tracksMuted: 0 });
    }
    const audioTracks = (liveParticipant.tracks || []).filter((track) =>
      String(track.type || '').toUpperCase() === 'AUDIO' && track.sid
    );
    for (const track of audioTracks) {
      await muteRoomParticipantTrack(access.room.room_name, userId, track.sid, true);
    }
    // A track mute alone is not durable if the client republishes. Revoke
    // publishing at the SFU while preserving receive-only audio participation.
    await updateRoomParticipantPermissions(access.room.room_name, userId, {
      canPublish: false, canSubscribe: true, canPublishData: false,
    });
    await clearSpeakingPermissionPending(roomId, userId);
    return res.json({ userId, muted: true, publishingRevoked: true, tracksMuted: audioTracks.length });
  } catch (error) {
    console.error('[group-calls] SFU participant mute failed:', error?.message || error);
    return res.status(error?.status === 401 || error?.status === 403 ? 503 : 502)
      .json({ error: 'Could not confirm the participant was muted in the audio room' });
  }
});


router.post('/participants/:userId/speaking-permission', async (req, res) => {
  const { roomId, userId } = req.params;
  const enabled = req.body?.enabled;
  if (!validId(roomId) || !validId(userId) || userId === req.user.id || typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'Choose another participant and a valid speaking permission' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    const targetAccess = await loadModerationTarget(roomId, userId);
    if (targetAccess.response) return res.status(targetAccess.response.status).json({ error: targetAccess.response.error });
    if (targetAccess.target.status !== 'joined') {
      return res.status(409).json({ error: 'Only a connected participant can change speaking permission' });
    }
    if (!canModerateTarget(access.viewer.role, targetAccess.target.role)) {
      return res.status(403).json({ error: 'Your room role cannot change this participant’s speaking permission' });
    }
    const { data: persistedPermission, error: permissionError } = await supabaseAdmin.rpc('set_group_call_speaking_permission', {
      p_room_id: roomId, p_actor_user_id: req.user.id, p_target_user_id: userId, p_enabled: enabled,
    });
    if (permissionError) return res.status(rpcStatus(permissionError)).json({ error: permissionError.message || 'Could not update speaking permission' });
    const roomParticipants = await listRoomParticipants(access.room.room_name);
    const liveParticipant = (roomParticipants.participants || []).find((participant) => participant.identity === userId);
    if (liveParticipant) {
      if (!enabled) {
        const audioTracks = (liveParticipant.tracks || []).filter((track) =>
          String(track.type || '').toUpperCase() === 'AUDIO' && track.sid
        );
        for (const track of audioTracks) {
          await muteRoomParticipantTrack(access.room.room_name, userId, track.sid, true);
        }
      }
      await updateRoomParticipantPermissions(access.room.room_name, userId, {
        canPublish: enabled, canSubscribe: true, canPublishData: false,
      });
    }
    await clearSpeakingPermissionPending(roomId, userId);
    return res.json({
      userId, canPublish: persistedPermission === true,
      microphoneState: 'participant-controlled',
      note: enabled ? 'The participant may choose to turn on their microphone.' : 'Publishing is disabled at the room level.',
    });
  } catch (error) {
    console.error('[group-calls] SFU speaking permission update failed:', error?.message || error);
    return res.status(502).json({ error: 'Could not update the participant’s speaking permission in the audio room' });
  }
});

router.post('/participants/:userId/remove', async (req, res) => {
  const { roomId, userId } = req.params;
  if (!validId(roomId) || !validId(userId) || userId === req.user.id) {
    return res.status(400).json({ error: 'Choose another participant to remove' });
  }
  try {
    const access = await loadJoinedViewer(roomId, req.user.id);
    if (access.response) return res.status(access.response.status).json({ error: access.response.error });
    const targetAccess = await loadModerationTarget(roomId, userId);
    if (targetAccess.response) return res.status(targetAccess.response.status).json({ error: targetAccess.response.error });
    if (!canModerateTarget(access.viewer.role, targetAccess.target.role)) {
      return res.status(403).json({ error: 'Your room role cannot remove this participant' });
    }
    const { data: removed, error: removalError } = await supabaseAdmin.rpc('remove_group_call_participant', {
      p_room_id: roomId, p_actor_user_id: req.user.id, p_target_user_id: userId,
    });
    if (removalError) return res.status(rpcStatus(removalError)).json({ error: removalError.message || 'Could not remove participant' });
    if (!removed) return res.status(409).json({ error: 'Participant removal was not confirmed' });
    try {
      await removeRoomParticipant(access.room.room_name, userId);
      const { error: syncError } = await supabaseAdmin.from('group_call_participants')
        .update({ media_removal_pending: false })
        .eq('room_id', roomId).eq('user_id', userId).eq('status', 'removed');
      if (syncError) throw syncError;
      return res.json({ userId, removed: true, mediaDisconnected: true, mediaRemovalPending: false });
    } catch (mediaError) {
      if (mediaError?.status === 404) {
        const { error: syncError } = await supabaseAdmin.from('group_call_participants')
          .update({ media_removal_pending: false })
          .eq('room_id', roomId).eq('user_id', userId).eq('status', 'removed');
        if (syncError) throw syncError;
        return res.json({ userId, removed: true, mediaDisconnected: true, alreadyDisconnected: true, mediaRemovalPending: false });
      }
      console.error('[group-calls] participant removal is pending SFU disconnect:', mediaError?.message || mediaError);
      return res.status(202).json({
        userId, removed: true, mediaDisconnected: false,
        mediaRemovalPending: true,
        message: 'Access is revoked in the room record; the media disconnect must be retried.',
      });
    }
  } catch (error) {
    console.error('[group-calls] participant removal failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not remove this participant' });
  }
});

module.exports = router;
