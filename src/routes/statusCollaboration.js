const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_TEXT_LIMIT = 700;

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use(requireAuth, makeLimiter({
  windowMs: 60 * 1000,
  max: 20,
  error: 'Status collaboration is rate-limited. Please wait before trying again.',
}));

function unavailable(res) {
  return res.status(503).json({ error: 'Status collaboration is not available yet' });
}

function validUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function rpcFailure(res, error, fallback) {
  const code = error?.code;
  if (code === 'P0002') {
    return res.status(404).json({ error: 'Status collaboration record not found or no longer active' });
  }
  if (code === '42501') {
    return res.status(403).json({ error: 'You do not have permission to edit this Status' });
  }
  if (code === '23505') {
    return res.status(409).json({ error: 'A pending or accepted invitation already exists' });
  }
  if (code === '22023') {
    return res.status(400).json({ error: 'Invalid Status collaboration request' });
  }
  console.error('[status-collaboration] RPC failed', error);
  return res.status(500).json({ error: fallback });
}

router.get('/invites', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  const { data, error } = await supabaseAdmin.rpc('list_status_collaboration_invites', {
    p_user_id: req.user.id,
  });
  if (error) return rpcFailure(res, error, 'Could not load Status collaborations');

  const invites = (Array.isArray(data) ? data : [])
    .filter((invite) => invite.owner_id === req.user.id || invite.collaborator_id === req.user.id)
    .map((invite) => ({
      inviteId: invite.invite_id,
      statusId: invite.status_id,
      ownerId: invite.owner_id,
      collaboratorId: invite.collaborator_id,
      role: invite.owner_id === req.user.id ? 'owner' : 'collaborator',
      state: invite.state,
      canEditText: invite.can_edit_text === true,
      createdAt: invite.created_at,
      respondedAt: invite.responded_at,
      revokedAt: invite.revoked_at,
    }));

  return res.json({ invites });
});

router.post('/:statusId/invites', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!validUuid(req.params.statusId)) {
    return res.status(400).json({ error: 'A valid Status ID is required' });
  }
  const collaboratorId = req.body?.collaboratorId;
  if (!validUuid(collaboratorId)) {
    return res.status(400).json({ error: 'A valid collaborator ID is required' });
  }

  const canEditText = req.body?.canEditText === true
    || req.body?.permissions?.canEditText === true;
  const { data, error } = await supabaseAdmin.rpc('create_status_collaboration_invite', {
    p_owner_id: req.user.id,
    p_status_id: req.params.statusId,
    p_collaborator_id: collaboratorId,
    p_can_edit_text: canEditText,
  });
  if (error) return rpcFailure(res, error, 'Could not create Status collaboration invitation');
  return res.status(201).json({ invite: data });
});

router.patch('/invites/:inviteId/respond', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!validUuid(req.params.inviteId) || typeof req.body?.accept !== 'boolean') {
    return res.status(400).json({ error: 'A valid invitation ID and accept decision are required' });
  }

  const { data, error } = await supabaseAdmin.rpc('respond_status_collaboration_invite', {
    p_collaborator_id: req.user.id,
    p_invite_id: req.params.inviteId,
    p_accept: req.body.accept,
  });
  if (error) return rpcFailure(res, error, 'Could not update Status collaboration invitation');
  return res.json({ invite: data });
});

router.delete('/invites/:inviteId', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!validUuid(req.params.inviteId)) {
    return res.status(400).json({ error: 'A valid invitation ID is required' });
  }

  const { data, error } = await supabaseAdmin.rpc('revoke_status_collaboration_invite', {
    p_owner_id: req.user.id,
    p_invite_id: req.params.inviteId,
  });
  if (error) return rpcFailure(res, error, 'Could not revoke Status collaboration invitation');
  return res.json({ invite: data });
});

router.patch('/:statusId/text', async (req, res) => {
  if (!supabaseAdmin) return unavailable(res);
  if (!validUuid(req.params.statusId)) {
    return res.status(400).json({ error: 'A valid Status ID is required' });
  }
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > STATUS_TEXT_LIMIT) {
    return res.status(400).json({ error: 'Status text must contain 1–700 characters' });
  }

  const { data, error } = await supabaseAdmin.rpc('update_collaborative_status_text', {
    p_actor_id: req.user.id,
    p_status_id: req.params.statusId,
    p_text: text,
  });
  if (error) return rpcFailure(res, error, 'Could not update collaborative Status text');
  return res.json({ updated: data === true });
});

module.exports = router;
