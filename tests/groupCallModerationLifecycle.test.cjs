const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261216161336_restore_group_call_moderation_lifecycle.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/groupCallModeration.js'), 'utf8');
const mount = fs.readFileSync(path.join(__dirname, '../src/routes/groupCalls.js'), 'utf8');
const cleanupJob = fs.readFileSync(path.join(__dirname, '../src/jobs/groupCallMediaCleanup.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');

test('group-call roles and lifecycle states include host, moderator, member, and removed', () => {
  assert.match(migration, /role IN \('host','moderator','member'\)/);
  assert.match(migration, /status IN \('invited','joined','left','declined','removed'\)/);
  assert.match(migration, /removed_at/);
  assert.match(migration, /removed_by/);
});

test('hand raising is durable, self-scoped, and only available to joined participants', () => {
  assert.match(migration, /FUNCTION public\.set_group_call_hand_raised/);
  assert.match(migration, /status = 'joined'/);
  assert.match(route, /p_user_id: req\.user\.id, p_raised: raised/);
  assert.match(route, /router\.post\('\/hand'/);
});

test('only the connected host can appoint moderators and transfer host ownership', () => {
  assert.match(migration, /only the current host can appoint or remove moderators/);
  assert.match(migration, /only the connected host can transfer ownership/);
  assert.match(route, /access\.viewer\.role !== 'host'/);
  assert.match(route, /router\.put\('\/moderators\/:userId'/);
  assert.match(route, /router\.post\('\/host-transfer'/);
});

test('moderator assignments survive stale-disconnect rejoin and removed participants cannot rejoin', () => {
  assert.match(migration, /WHEN v_existing_role = 'moderator' THEN 'moderator'/);
  assert.match(migration, /v_existing_status = 'removed'/);
  assert.match(migration, /v_removed_at IS NOT NULL/);
  assert.match(migration, /OLD\.removed_at IS NOT NULL/);
});

test('host cannot abandon an active room while other participants remain', () => {
  assert.match(migration, /host must transfer ownership or end the call before leaving/);
  assert.match(migration, /OLD\.role = 'host'/);
  assert.match(migration, /r\.source_call_id IS NULL/);
  assert.match(migration, /group_call_one_joined_host_per_room_idx/);
});

test('moderation state is returned only to connected participants and preserves legacy participantIds', () => {
  assert.match(route, /Only connected participants can manage room state/);
  assert.match(route, /participantIds:/);
  assert.match(route, /viewerRole:/);
  assert.match(route, /capacity: access\.room\.max_participants/);
  assert.match(mount, /groupCallModeration/);
});

test('host handoff frees the unique host slot before assigning it to the new host', () => {
  const demote = migration.indexOf("SET role = 'moderator'");
  const promote = migration.indexOf("SET role = 'host'", demote);
  const roomUpdate = migration.indexOf('SET host_user_id = p_target_user_id', promote);
  assert.ok(demote >= 0);
  assert.ok(promote > demote);
  assert.ok(roomUpdate > promote);
});

test('host and moderators can dismiss hand requests within role hierarchy', () => {
  assert.match(migration, /FUNCTION public\.dismiss_group_call_hand/);
  assert.match(migration, /v_actor_role NOT IN \('host','moderator'\)/);
  assert.match(migration, /v_actor_role IS NULL OR v_actor_role NOT IN/);
  assert.match(migration, /v_actor_role = 'moderator' AND v_target_role <> 'member'/);
  assert.match(route, /router\.post\('\/hand\/:userId\/dismiss'/);
  assert.match(route, /Only the host or a moderator can manage the hand queue/);
});

test('all privileged moderation RPCs are service-role-only', () => {
  for (const fn of [
    'set_group_call_hand_raised(uuid, uuid, boolean)',
    'set_group_call_moderator(uuid, uuid, uuid, boolean)',
    'transfer_group_call_host(uuid, uuid, uuid)',
    'dismiss_group_call_hand(uuid, uuid, uuid)',
    'join_group_call_room(uuid, uuid)',
  ]) {
    assert.ok(migration.includes(`REVOKE ALL ON FUNCTION public.${fn} FROM PUBLIC, anon, authenticated`));
    assert.ok(migration.includes(`GRANT EXECUTE ON FUNCTION public.${fn} TO service_role`));
  }
});


test('host and moderator mute actions are enforced at the LiveKit SFU, not only in the database', () => {
  assert.match(route, /listRoomParticipants\(access\.room\.room_name\)/);
  assert.match(route, /muteRoomParticipantTrack\(access\.room\.room_name, userId, track\.sid, true\)/);
  assert.match(route, /updateRoomParticipantPermissions\(access\.room\.room_name, userId/);
  assert.match(route, /canPublish: false, canSubscribe: true, canPublishData: false/);
  assert.match(route, /canModerateTarget\(access\.viewer\.role, targetAccess\.target\.role\)/);
});

test('participant removal records the permanent ban before disconnecting the LiveKit participant', () => {
  assert.match(migration, /FUNCTION public\.remove_group_call_participant/);
  assert.match(migration, /status = 'removed', removed_at = COALESCE\(removed_at, now\(\)\)/);
  assert.match(migration, /removed_by = p_actor_user_id/);
  assert.match(route, /rpc\('remove_group_call_participant'/);
  assert.match(route, /removeRoomParticipant\(access\.room\.room_name, userId\)/);
  assert.match(route, /mediaRemovalPending: true/);
});

test('moderators cannot mute or remove hosts or other moderators', () => {
  assert.match(route, /viewerRole === 'moderator' && targetRole === 'member'/);
  assert.match(migration, /v_actor_role = 'moderator' AND v_target_role <> 'member'/);
  assert.match(migration, /v_target_role = 'host'/);
});


test('speaker/listener permission changes are enforced by LiveKit while microphone activation stays participant-controlled', () => {
  assert.match(route, /router\.post\('\/participants\/:userId\/speaking-permission'/);
  assert.match(route, /canPublish: enabled, canSubscribe: true, canPublishData: false/);
  assert.match(route, /microphoneState: 'participant-controlled'/);
  assert.match(route, /Only a connected participant can change speaking permission/);
});


test('speaker permission is durable, role-authorized, and enforced again when a participant rejoins', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS can_speak boolean NOT NULL DEFAULT true/);
  assert.match(migration, /FUNCTION public\.set_group_call_speaking_permission/);
  assert.match(migration, /SET can_speak = p_enabled, speaking_permission_pending = true/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.set_group_call_speaking_permission\(uuid, uuid, uuid, boolean\) TO service_role/);
  assert.match(route, /p_enabled: enabled/);
  assert.match(mount, /select\('can_speak,status'\)/);
  assert.match(mount, /canPublish = participant\.can_speak !== false/);
});


test('mute persists the listener state so a reconnect cannot silently regain publishing rights', () => {
  assert.match(route, /p_enabled: false/);
  assert.match(route, /updateRoomParticipantPermissions/);
  assert.match(migration, /SET can_speak = p_enabled, speaking_permission_pending = true/);
  assert.match(mount, /canPublish = participant\.can_speak !== false/);
});


test('failed SFU removals remain visible to room managers and can be retried', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS media_removal_pending boolean NOT NULL DEFAULT false/);
  assert.match(migration, /media_removal_pending = true/);
  assert.match(route, /pendingRemovalParticipants/);
  assert.match(route, /media_removal_pending: false/);
  assert.match(route, /mediaRemovalPending: true/);
});


test('pending SFU removals are retried automatically with a lease and cleared only after confirmed disconnect', () => {
  assert.match(cleanupJob, /retryPendingGroupCallRemovals/);
  assert.match(cleanupJob, /MEDIA_REMOVAL_LEASE_MS/);
  assert.match(cleanupJob, /media_removal_claimed_at/);
  assert.match(cleanupJob, /media_removal_pending: false/);
  assert.match(server, /retryPendingGroupCallRemovals\(\{ admin: supabaseAdmin, limit: 25 \}\)/);
  assert.match(server, /setInterval\(tick, 30_000\)/);
});


test('pending speaker permission sync is retried automatically and cleared only after SFU reconciliation', () => {
  assert.match(migration, /speaking_permission_pending boolean NOT NULL DEFAULT false/);
  assert.match(migration, /speaking_permission_claimed_at timestamptz/);
  assert.match(migration, /speaking_permission_pending = true/);
  assert.match(route, /clearSpeakingPermissionPending/);
  assert.match(cleanupJob, /retryPendingGroupCallSpeakingPermissions/);
  assert.match(cleanupJob, /SPEAKING_PERMISSION_LEASE_MS/);
  assert.match(cleanupJob, /speaking_permission_claimed_at/);
  assert.match(server, /retryPendingGroupCallSpeakingPermissions\(\{ admin: supabaseAdmin, limit: 25 \}\)/);
});


test('permission sync remains queued when the SFU participant is absent so stale tokens are corrected on reconnect', () => {
  assert.match(cleanupJob, /if \(!participant\)/);
  assert.match(cleanupJob, /speaking_permission_claimed_at: null/);
  assert.match(cleanupJob, /summary\.waiting \+= 1/);
  assert.match(cleanupJob, /retryPendingGroupCallSpeakingPermissions/);
});


test('speaker permission requests remain pending while a participant is temporarily absent from the SFU', () => {
  assert.match(route, /syncPending: true/);
  assert.match(route, /syncPending: !liveParticipant/);
  assert.match(route, /if \(liveParticipant\)[\s\S]*clearSpeakingPermissionPending/);
  assert.match(cleanupJob, /if \(!participant\)[\s\S]*summary\.waiting \+= 1/);
});


test('removed participants appear as ended, not ringing, in group-call history', () => {
  assert.match(mount, /participant\.status === 'removed' \? 'ended'/);
});
