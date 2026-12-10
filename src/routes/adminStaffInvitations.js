const express = require('express');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const scrypt = promisify(crypto.scrypt);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES = new Set(['platform_operator','trust_safety','creator_operations','finance_analyst','payout_reviewer','support_agent','content_moderator','security_admin']);
const inviteLimiter = makeLimiter({ windowMs: 15 * 60 * 1000, max: 8, error: 'Too many staff invitation attempts. Please wait and retry.' });

async function hasManagePermission(actorId) {
  const { data, error } = await supabaseAdmin.rpc('has_platform_admin_permission', {
    p_actor_id: actorId, p_permission: 'platform.staff.manage',
  });
  if (error) throw error;
  return data === true;
}

async function passwordHash(password) {
  const salt = crypto.randomBytes(32);
  const derived = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return 'scrypt$32768$8$1$' + salt.toString('hex') + '$' + derived.toString('hex');
}

router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

router.post('/', inviteLimiter, requireAdminSession, async (req, res) => {
  const actorId = req.user?.id;
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : '';
  const roleKey = typeof req.body?.roleKey === 'string' ? req.body.roleKey : '';
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(String(actorId || '')) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254
      || fullName.length < 1 || fullName.length > 120 || !ROLES.has(roleKey) || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid email, full name, staff role and reason. Super administrator invitations are not supported.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Staff invitation service is unavailable' });
  try {
    if (!await hasManagePermission(actorId)) return res.status(403).json({ error: 'Your staff role cannot invite platform staff.' });
    const { data: rows, error } = await supabaseAdmin.rpc('create_platform_admin_invite', {
      p_actor_id: actorId, p_email: email, p_full_name: fullName, p_role_key: roleKey, p_reason: reason,
    });
    if (error) {
      if (error.code === 'P0001') return res.status(409).json({ error: error.message });
      throw error;
    }
    const invite = rows?.[0];
    if (!invite?.invite_id) throw new Error('Invitation record was not created');
    const { data: recipientUserId, error: recipientLookupError } = await supabaseAdmin.rpc(
      'get_verified_platform_member_id', { p_email: email },
    );
    if (recipientLookupError) throw recipientLookupError;
    if (recipientUserId) {
      return res.status(201).json({
        invitation: { id: invite.invite_id, email, fullName, roleKey,
          expiresAt: invite.expires_at, status: 'pending' },
        delivery: 'in_app',
      });
    }
    if (invite.recipient_user_id) {
      const { error: auditError } = await supabaseAdmin.rpc('record_admin_audit_event', {
        p_actor_id: req.user.id, p_action: 'platform.staff.invite.resent',
        p_target_type: 'platform_staff_invite', p_target_id: invite.id,
        p_reason: 'Refreshed in-app staff invitation availability', p_request_id: req.requestId || null,
        p_outcome: 'success', p_metadata: { email: invite.email, roleKey: invite.role_key, deliveryMode: 'in_app' },
      });
      if (auditError) throw auditError;
      return res.json({ resent: true, delivery: 'in_app', invitationId: invite.id, expiresAt: invite.expires_at });
    }
    const baseUrl = String(process.env.ADMIN_DASHBOARD_URL || 'https://zannychat-admin.vercel.app').replace(/\/+$/, '');
    const redirectTo = baseUrl + '/staff/accept?inviteId=' + encodeURIComponent(invite.invite_id);
    let delivery;
    const invited = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
      data: { admin_staff_invitation: invite.invite_id, full_name: fullName },
      redirectTo,
    });
    if (!invited.error) {
      delivery = 'invitation';
    } else {
      // Existing ZannyChat accounts receive a sign-in email instead of a duplicate account.
      const otp = await supabaseAdmin.auth.signInWithOtp({
        email, options: { emailRedirectTo: redirectTo, shouldCreateUser: false },
      });
      if (otp.error) {
        await supabaseAdmin.rpc('revoke_platform_admin_invite', {
          p_actor_id: actorId, p_invite_id: invite.invite_id, p_reason: 'Invitation email delivery failed',
        }).catch(() => {});
        console.warn('[admin-staff-invites] email delivery failed:', otp.error.message || invited.error.message);
        return res.status(502).json({ error: 'The invitation was recorded but email delivery failed. No staff access was granted; retry after checking Supabase Auth email configuration.' });
      }
      delivery = 'verification';
    }
    return res.status(201).json({ invitation: { id: invite.invite_id, email, fullName, roleKey,
      expiresAt: invite.expires_at, status: 'pending' }, delivery });
  } catch (error) {
    console.error('[admin-staff-invites] create failed:', error?.message || error);
    return res.status(503).json({ error: 'The staff invitation could not be completed.' });
  }
});

router.get('/', requireAdminSession, async (req, res) => {
  try {
    if (!await hasManagePermission(req.user.id)) return res.status(403).json({ error: 'Your staff role cannot view invitations.' });
    const { data, error } = await supabaseAdmin.rpc('list_platform_admin_invites', { p_actor_id: req.user.id });
    if (error) throw error;
    const now = Date.now();
    return res.json({ invitations: (data || []).map((row) => ({ ...row,
      status: row.accepted_at ? 'accepted' : row.revoked_at ? 'revoked' : row.declined_at ? 'declined' : new Date(row.expires_at).getTime() <= now ? 'expired' : 'pending',
    })) });
  } catch (error) {
    console.error('[admin-staff-invites] list failed:', error?.message || error);
    return res.status(503).json({ error: 'Staff invitations are temporarily unavailable.' });
  }
});

router.post('/accept', inviteLimiter, async (req, res) => {
  const inviteId = String(req.body?.inviteId || '');
  const accessToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!UUID.test(inviteId) || accessToken.length < 20 || accessToken.length > 8192 || password.length < 16 || password.length > 256) {
    return res.status(400).json({ error: 'Complete email verification and choose a password of at least 16 characters.' });
  }
  if (!supabaseAdmin) return res.status(503).json({ error: 'Staff invitation service is unavailable' });
  try {
    const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
    const user = authData?.user;
    if (authError || !user?.id || !user.email || !user.email_confirmed_at) {
      return res.status(401).json({ error: 'Verify the invitation email before setting up administrator access.' });
    }
    const encoded = await passwordHash(password);
    const { data, error } = await supabaseAdmin.rpc('accept_platform_admin_invite', {
      p_invite_id: inviteId, p_user_id: user.id, p_email: user.email, p_password_hash: encoded,
    });
    if (error) {
      if (error.code === 'P0001') return res.status(409).json({ error: error.message });
      throw error;
    }
    return res.json({ accepted: true, admin: { email: data?.[0]?.email, roleKey: data?.[0]?.role_key },
      next: '/sign-in' });
  } catch (error) {
    console.error('[admin-staff-invites] acceptance failed:', error?.message || error);
    return res.status(503).json({ error: 'The invitation could not be accepted. Request a fresh invitation if it has expired.' });
  }
});

router.post('/:inviteId/resend', inviteLimiter, requireAdminSession, async (req, res) => {
  const inviteId = String(req.params.inviteId || '');
  if (!UUID.test(inviteId)) return res.status(400).json({ error: 'Invalid invitation identifier.' });
  try {
    if (!await hasManagePermission(req.user.id)) return res.status(403).json({ error: 'Your staff role cannot resend invitations.' });
    const { data: rows, error } = await supabaseAdmin.rpc('list_platform_admin_invites', { p_actor_id: req.user.id });
    if (error) throw error;
    const invite = (rows || []).find((item) => item.id === inviteId);
    if (!invite || invite.accepted_at || invite.revoked_at || new Date(invite.expires_at).getTime() <= Date.now()) {
      return res.status(409).json({ error: 'Only an unexpired pending invitation can be resent. Create a new invitation if this one has expired.' });
    }
    const baseUrl = String(process.env.ADMIN_DASHBOARD_URL || 'https://zannychat-admin.vercel.app').replace(new RegExp('/+$'), '');
    const redirectTo = baseUrl + '/staff/accept?inviteId=' + encodeURIComponent(invite.id);
    const { error: deliveryError } = await supabaseAdmin.auth.signInWithOtp({
      email: invite.email, options: { emailRedirectTo: redirectTo, shouldCreateUser: false },
    });
    if (deliveryError) {
      console.warn('[admin-staff-invites] resend email failed:', deliveryError.message || deliveryError);
      return res.status(502).json({ error: 'The invitation remains pending, but its email could not be resent. Check Supabase Auth email delivery and retry.' });
    }
    const { error: auditError } = await supabaseAdmin.rpc('record_admin_audit_event', {
      p_actor_id: req.user.id, p_action: 'platform.staff.invite.resent',
      p_target_type: 'platform_staff_invite', p_target_id: invite.id,
      p_reason: 'Resent staff invitation email', p_request_id: req.requestId || null,
      p_outcome: 'success', p_metadata: { email: invite.email, roleKey: invite.role_key },
    });
    if (auditError) throw auditError;
    return res.json({ resent: true, invitationId: invite.id, expiresAt: invite.expires_at });
  } catch (error) {
    console.error('[admin-staff-invites] resend failed:', error?.message || error);
    return res.status(503).json({ error: 'The invitation email could not be resent.' });
  }
});

router.post('/:inviteId/revoke', requireAdminSession, async (req, res) => {
  const inviteId = String(req.params.inviteId || '');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!UUID.test(inviteId) || reason.length < 5 || reason.length > 500) {
    return res.status(400).json({ error: 'Provide a valid invitation and a reason of 5–500 characters.' });
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_platform_admin_invite', {
      p_actor_id: req.user.id, p_invite_id: inviteId, p_reason: reason,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'Pending invitation not found.' });
    return res.json({ revoked: true });
  } catch (error) {
    console.error('[admin-staff-invites] revoke failed:', error?.message || error);
    return res.status(503).json({ error: 'The invitation could not be revoked.' });
  }
});


router.get('/mine', inviteLimiter, async (req, res) => {
  const accessToken = typeof req.headers.authorization === 'string'
    ? req.headers.authorization.replace(/^Bearer\s+/i, '') : '';
  if (accessToken.length < 20 || accessToken.length > 8192) {
    return res.status(401).json({ error: 'Sign in to view staff invitations.' });
  }
  try {
    const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
    const user = authData?.user;
    if (authError || !user?.id || !user.email || !user.email_confirmed_at) {
      return res.status(401).json({ error: 'A verified ZannyChat account is required.' });
    }
    const { data, error } = await supabaseAdmin.rpc('list_my_platform_admin_invites', { p_user_id: user.id });
    if (error) throw error;
    return res.json({ invitations: (data || []).map((row) => ({ ...row, status: 'pending' })) });
  } catch (error) {
    console.error('[admin-staff-invites] member list failed:', error?.message || error);
    return res.status(503).json({ error: 'Your staff invitations are temporarily unavailable.' });
  }
});

router.post('/decline', inviteLimiter, async (req, res) => {
  const inviteId = String(req.body?.inviteId || '');
  const accessToken = typeof req.headers.authorization === 'string'
    ? req.headers.authorization.replace(/^Bearer\s+/i, '') : '';
  if (!UUID.test(inviteId) || accessToken.length < 20 || accessToken.length > 8192) {
    return res.status(400).json({ error: 'A valid invitation and signed-in account are required.' });
  }
  try {
    const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
    const user = authData?.user;
    if (authError || !user?.id || !user.email || !user.email_confirmed_at) {
      return res.status(401).json({ error: 'A verified ZannyChat account is required.' });
    }
    const { data, error } = await supabaseAdmin.rpc('decline_platform_admin_invite', {
      p_invite_id: inviteId, p_user_id: user.id,
    });
    if (error) throw error;
    if (data !== true) return res.status(404).json({ error: 'This invitation is no longer available.' });
    return res.json({ declined: true, invitationId: inviteId });
  } catch (error) {
    console.error('[admin-staff-invites] decline failed:', error?.message || error);
    return res.status(503).json({ error: 'The invitation could not be declined.' });
  }
});

module.exports = router;
