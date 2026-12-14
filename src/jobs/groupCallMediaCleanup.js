const { deleteLiveKitRoom, removeRoomParticipant, listRoomParticipants, muteRoomParticipantTrack, updateRoomParticipantPermissions } = require('../services/livekitRoomAdmin');

const MEDIA_CLEANUP_LEASE_MS = 15 * 60 * 1000;
let legacyLeaseWarningLogged = false;

function isMissingColumn(error, column) {
  const message = String(error?.message || '').toLowerCase();
  return ['42703', 'PGRST204', 'PGRST200'].includes(String(error?.code || '')) && message.includes(column.toLowerCase());
}

async function cleanupEndedGroupCallMedia({ admin, roomIds = null, limit = 25, now = () => new Date(), deleteRoom = deleteLiveKitRoom } = {}) {
  if (!admin) admin = require('../config/supabaseAdmin').supabaseAdmin;
  if (!admin) throw new Error('Supabase service client is not configured');

  let query = admin.from('group_call_rooms').select('id,room_name').eq('status', 'ended')
    .is('media_terminated_at', null).order('ended_at', { ascending: true })
    .limit(Math.max(1, Math.min(Number(limit) || 25, 100)));
  if (Array.isArray(roomIds)) {
    if (!roomIds.length) return { checked: 0, terminated: 0, failed: 0 };
    query = query.in('id', roomIds);
  }
  const { data: rooms, error } = await query;
  if (error) throw error;
  const summary = { checked: (rooms || []).length, terminated: 0, failed: 0 };
  let leaseSupported = true;

  for (const room of rooms || []) {
    const claimedAt = now().toISOString();
    let claim = room;
    if (leaseSupported) {
      const expiredBefore = new Date(now().getTime() - MEDIA_CLEANUP_LEASE_MS).toISOString();
      const { data: claims, error: claimError } = await admin.from('group_call_rooms')
        .update({ media_cleanup_claimed_at: claimedAt }).eq('id', room.id).eq('status', 'ended')
        .is('media_terminated_at', null)
        .or('media_cleanup_claimed_at.is.null,media_cleanup_claimed_at.lt.' + expiredBefore)
        .select('id,room_name');
      if (claimError && isMissingColumn(claimError, 'media_cleanup_claimed_at')) {
        leaseSupported = false;
        if (!legacyLeaseWarningLogged) {
          legacyLeaseWarningLogged = true;
          console.warn('[group-calls] durable media-cleanup lease migration is pending; using idempotent legacy teardown');
        }
      } else if (claimError) throw claimError;
      else {
        claim = claims?.[0];
        if (!claim) continue;
      }
    }
    try {
      await deleteRoom(claim.room_name);
      const patch = { media_terminated_at: now().toISOString() };
      if (leaseSupported) patch.media_cleanup_claimed_at = null;
      let completeQuery = admin.from('group_call_rooms').update(patch)
        .eq('id', claim.id).eq('status', 'ended').is('media_terminated_at', null);
      if (leaseSupported) completeQuery = completeQuery.eq('media_cleanup_claimed_at', claimedAt);
      const { data: completed, error: updateError } = await completeQuery.select('id');
      if (updateError) throw updateError;
      if (!completed?.length) throw new Error('Group-call media cleanup lease was lost before completion');
      summary.terminated += 1;
    } catch (cleanupError) {
      if (leaseSupported) {
        await admin.from('group_call_rooms').update({ media_cleanup_claimed_at: null })
          .eq('id', claim.id).eq('media_cleanup_claimed_at', claimedAt);
      }
      summary.failed += 1;
      console.warn('[group-calls] SFU teardown pending for room ' + claim.id + ': ' + (cleanupError?.message || cleanupError));
    }
  }
  return summary;
}


const MEDIA_REMOVAL_LEASE_MS = 60_000;
const SPEAKING_PERMISSION_LEASE_MS = 60_000;

async function retryPendingGroupCallRemovals({
  admin,
  limit = 25,
  now = () => new Date(),
  removeParticipant = removeRoomParticipant,
} = {}) {
  if (!admin) admin = require('../config/supabaseAdmin').supabaseAdmin;
  if (!admin) throw new Error('Supabase service client is not configured');
  const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 100));
  const { data: pending, error } = await admin.from('group_call_participants')
    .select('room_id,user_id')
    .eq('status', 'removed').eq('media_removal_pending', true)
    .order('removed_at', { ascending: true }).limit(safeLimit);
  if (error) throw error;
  const rows = pending || [];
  if (!rows.length) return { checked: 0, completed: 0, failed: 0 };

  const roomIds = [...new Set(rows.map((row) => row.room_id).filter(Boolean))];
  const { data: rooms, error: roomsError } = await admin.from('group_call_rooms')
    .select('id,room_name').in('id', roomIds);
  if (roomsError) throw roomsError;
  const roomNames = new Map((rooms || []).map((room) => [room.id, room.room_name]));
  const summary = { checked: rows.length, completed: 0, waiting: 0, failed: 0 };

  for (const row of rows) {
    const claimedAt = now().toISOString();
    const expiredBefore = new Date(now().getTime() - MEDIA_REMOVAL_LEASE_MS).toISOString();
    const { data: claims, error: claimError } = await admin.from('group_call_participants')
      .update({ media_removal_claimed_at: claimedAt })
      .eq('room_id', row.room_id).eq('user_id', row.user_id)
      .eq('status', 'removed').eq('media_removal_pending', true)
      .or('media_removal_claimed_at.is.null,media_removal_claimed_at.lt.' + expiredBefore)
      .select('room_id,user_id');
    if (claimError) throw claimError;
    if (!claims?.length) continue;

    try {
      const roomName = roomNames.get(row.room_id);
      if (roomName) {
        try {
          await removeParticipant(roomName, row.user_id);
        } catch (removeError) {
          if (removeError?.status !== 404) throw removeError;
        }
      }
      const { data: completed, error: completeError } = await admin.from('group_call_participants')
        .update({ media_removal_pending: false, media_removal_claimed_at: null })
        .eq('room_id', row.room_id).eq('user_id', row.user_id)
        .eq('status', 'removed').eq('media_removal_claimed_at', claimedAt)
        .select('user_id');
      if (completeError) throw completeError;
      if (!completed?.length) throw new Error('Participant media-removal lease was lost before completion');
      summary.completed += 1;
    } catch (removeError) {
      await admin.from('group_call_participants').update({ media_removal_claimed_at: null })
        .eq('room_id', row.room_id).eq('user_id', row.user_id)
        .eq('media_removal_claimed_at', claimedAt);
      summary.failed += 1;
      console.warn('[group-calls] pending participant disconnect retry failed:', {
        roomId: row.room_id, message: removeError?.message || removeError,
      });
    }
  }
  return summary;
}


async function retryPendingGroupCallSpeakingPermissions({
  admin,
  limit = 25,
  now = () => new Date(),
  listParticipants = listRoomParticipants,
  muteTrack = muteRoomParticipantTrack,
  updatePermissions = updateRoomParticipantPermissions,
} = {}) {
  if (!admin) admin = require('../config/supabaseAdmin').supabaseAdmin;
  if (!admin) throw new Error('Supabase service client is not configured');
  const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 100));
  const { data: pending, error } = await admin.from('group_call_participants')
    .select('room_id,user_id,can_speak')
    .eq('status', 'joined').eq('speaking_permission_pending', true)
    .order('joined_at', { ascending: true }).limit(safeLimit);
  if (error) throw error;
  const rows = pending || [];
  if (!rows.length) return { checked: 0, completed: 0, failed: 0 };

  const roomIds = [...new Set(rows.map((row) => row.room_id).filter(Boolean))];
  const { data: rooms, error: roomsError } = await admin.from('group_call_rooms')
    .select('id,room_name').in('id', roomIds);
  if (roomsError) throw roomsError;
  const roomNames = new Map((rooms || []).map((room) => [room.id, room.room_name]));
  const summary = { checked: rows.length, completed: 0, waiting: 0, failed: 0 };

  for (const row of rows) {
    const claimedAt = now().toISOString();
    const expiredBefore = new Date(now().getTime() - SPEAKING_PERMISSION_LEASE_MS).toISOString();
    const { data: claims, error: claimError } = await admin.from('group_call_participants')
      .update({ speaking_permission_claimed_at: claimedAt })
      .eq('room_id', row.room_id).eq('user_id', row.user_id)
      .eq('status', 'joined').eq('speaking_permission_pending', true)
      .or('speaking_permission_claimed_at.is.null,speaking_permission_claimed_at.lt.' + expiredBefore)
      .select('room_id,user_id');
    if (claimError) throw claimError;
    if (!claims?.length) continue;

    try {
      const roomName = roomNames.get(row.room_id);
      if (roomName) {
        const room = await listParticipants(roomName);
        const participant = (room.participants || []).find((item) => item.identity === row.user_id);
        if (!participant) {
          // Keep the durable request pending: a stale, previously-issued JWT
          // could still reconnect after this scan and must be corrected then.
          await admin.from('group_call_participants').update({ speaking_permission_claimed_at: null })
            .eq('room_id', row.room_id).eq('user_id', row.user_id)
            .eq('speaking_permission_claimed_at', claimedAt);
          summary.waiting += 1;
          continue;
        }
        if (row.can_speak === false) {
          const audioTracks = (participant.tracks || []).filter((track) =>
            String(track.type || '').toUpperCase() === 'AUDIO' && track.sid
          );
          for (const track of audioTracks) {
            await muteTrack(roomName, row.user_id, track.sid, true);
          }
        }
        await updatePermissions(roomName, row.user_id, {
          canPublish: row.can_speak !== false, canSubscribe: true, canPublishData: false,
        });
      }
      const { data: completed, error: completeError } = await admin.from('group_call_participants')
        .update({ speaking_permission_pending: false, speaking_permission_claimed_at: null })
        .eq('room_id', row.room_id).eq('user_id', row.user_id)
        .eq('status', 'joined').eq('speaking_permission_claimed_at', claimedAt)
        .select('user_id');
      if (completeError) throw completeError;
      if (!completed?.length) throw new Error('Speaking-permission sync lease was lost before completion');
      summary.completed += 1;
    } catch (syncError) {
      await admin.from('group_call_participants').update({ speaking_permission_claimed_at: null })
        .eq('room_id', row.room_id).eq('user_id', row.user_id)
        .eq('speaking_permission_claimed_at', claimedAt);
      summary.failed += 1;
      console.warn('[group-calls] pending SFU speaking-permission sync failed:', {
        roomId: row.room_id, message: syncError?.message || syncError,
      });
    }
  }
  return summary;
}

module.exports = { cleanupEndedGroupCallMedia, retryPendingGroupCallRemovals, retryPendingGroupCallSpeakingPermissions, MEDIA_CLEANUP_LEASE_MS, MEDIA_REMOVAL_LEASE_MS, SPEAKING_PERMISSION_LEASE_MS };
