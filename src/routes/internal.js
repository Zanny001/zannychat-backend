const express = require('express');
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');
const { checkPendingPushReceipts } = require('../config/pushReceiptClient');
const { runMessageAttachmentCleanup } = require('../jobs/messageAttachmentCleanup');
const { runCallInvitationNotifications } = require('../jobs/callInvitationNotifications');

const router = express.Router();

// Not user-facing — this is called by the pg_net trigger in
// 0003_groups_voice_push.sql on every message insert, authenticated by
// a shared secret rather than a user session (there's no user request
// here, just Postgres). See that migration's bottom comment for the
// required ALTER DATABASE step this depends on.
// Constant-time comparison rather than !== — the audit flagged the
// plain string compare as a (low-risk, but free-to-fix) timing side
// channel. timingSafeEqual throws on unequal lengths, so that's
// checked first; length leaking is fine, it's not the secret.
function secretsEqual(provided, expected) {
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireInternalSecret(req, res, next) {
  const expected = process.env.INTERNAL_WEBHOOK_SECRET;
  const provided = (req.headers.authorization || '').replace('Bearer ', '');

  if (!expected) {
    console.warn('[webhooks/new-message] INTERNAL_WEBHOOK_SECRET is not set — rejecting.');
    return res.status(501).json({ error: 'Push notifications are not configured on this backend yet' });
  }
  if (!secretsEqual(provided, expected)) {
    return res.status(401).json({ error: 'Invalid internal secret' });
  }
  next();
}

function previewFor(text, mediaType) {
  if (text) return text;
  if (mediaType === 'image') return '📷 Photo';
  if (mediaType === 'file') return '📄 File';
  if (mediaType === 'voice') return '🎤 Voice message';
  if (mediaType === 'contact') return '👤 Contact';
  return 'New message';
}

// Deliver persisted call invitations to registered devices. Re-running this
// endpoint is safe: the queue is claimed with SKIP LOCKED and completed rows
// are not sent again. Schedule it periodically to recover transient pg_net/push failures.
router.post('/call-notifications', requireInternalSecret, async (req, res) => {
  try {
    const limit = Number.isInteger(req.body?.limit) ? Math.max(1, Math.min(100, req.body.limit)) : 20;
    const summary = await runCallInvitationNotifications({ limit });
    return res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[webhooks/call-notifications] worker failed');
    return res.status(500).json({ error: 'Unable to deliver call invitations' });
  }
});

// Retryable message-media cleanup. The worker rechecks references and uses
// Supabase Storage API; it never deletes storage.objects rows directly.
router.post('/attachment-cleanup', requireInternalSecret, async (req, res) => {
  try {
    const limit = Number.isInteger(req.body?.limit) ? Math.max(1, Math.min(100, req.body.limit)) : 20;
    const summary = await runMessageAttachmentCleanup({ limit });
    return res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[webhooks/attachment-cleanup] worker failed');
    return res.status(500).json({ error: 'Unable to process attachment cleanup queue' });
  }
});

// Called by a trusted scheduler (or an operator) using the same internal
// secret. Expo receipts are only usually available after ~15 minutes.
router.post('/push-receipts', requireInternalSecret, async (req, res) => {
  try {
    const summary = await checkPendingPushReceipts();
    res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('[webhooks/push-receipts] failed:', err.message);
    res.status(500).json({ error: 'Unable to check push receipts' });
  }
});

router.post('/new-message', requireInternalSecret, async (req, res) => {
  const { conversationId, senderId, text, mediaType } = req.body || {};
  if (!conversationId || !senderId) {
    return res.status(400).json({ error: 'conversationId and senderId are required' });
  }

  try {
    const [{ data: conversation }, { data: participants }, { data: sender }] = await Promise.all([
      supabaseAdmin.from('conversations').select('name, is_group').eq('id', conversationId).single(),
      supabaseAdmin.from('conversation_participants').select('user_id, is_muted').eq('conversation_id', conversationId),
      supabaseAdmin.from('profiles').select('name').eq('id', senderId).single(),
    ]);

    // Two recipient-side filters beyond "not the sender", both added
    // with 0006:
    //   * is_muted — muting a conversation means no lock-screen pings
    //     from it, not just a quiet badge in the list.
    //   * blocked — someone who blocked the sender should never get a
    //     push for their message. The message itself is already
    //     rejected by RLS in a 1:1; in a group the message exists but
    //     the notification still doesn't reach the blocker.
    const candidateRecipients = (participants || [])
      .filter((p) => p.user_id !== senderId && !p.is_muted)
      .map((p) => p.user_id);

    let recipients = candidateRecipients;
    if (candidateRecipients.length > 0) {
      const { data: blocks } = await supabaseAdmin
        .from('blocked_users')
        .select('blocker_id')
        .eq('blocked_id', senderId)
        .in('blocker_id', candidateRecipients);
      const blockerIds = new Set((blocks || []).map((b) => b.blocker_id));
      recipients = candidateRecipients.filter((id) => !blockerIds.has(id));
    }
    const title = conversation?.is_group ? `${conversation.name || 'Group'} · ${sender?.name || 'Someone'}` : sender?.name || 'New message';
    const body = previewFor(text, mediaType);

    const results = await Promise.allSettled(
      recipients.map((userId) =>
        sendPushToUser(userId, {
          title,
          body,
          data: { conversationId },
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const sent = fulfilled.reduce((sum, r) => sum + (r.value?.sent || 0), 0);
    const failed = fulfilled.reduce((sum, r) => sum + (r.value?.failed || 0), 0);
    const failedRecipients = results.filter((r) => r.status === 'rejected').length;
    res.json({ recipients: recipients.length, sent, failed, failedRecipients });
  } catch (err) {
    // Errors here should never surface to whoever sent the message —
    // this endpoint exists purely as a side effect of that insert, not
    // something the sender is waiting on.
    console.error('[webhooks/new-message] failed:', err.message);
    res.status(500).json({ error: 'Unable to process message notification' });
  }
});

// Status replies/reactions are pushed only after the backend revalidates that
// the actor could view the target status. The webhook contains identifiers only;
// no private status text, reply body, or media URL is ever put on a lock screen.
router.post('/status-activity', requireInternalSecret, async (req, res) => {
  const { activityType, statusId, actorId } = req.body || {};
  if (!['status_reply', 'status_reaction'].includes(activityType)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(statusId || '')
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actorId || '')) {
    return res.status(400).json({ error: 'Invalid Status activity payload' });
  }
  try {
    const table = activityType === 'status_reply' ? 'status_replies' : 'status_reactions';
    const actorColumn = activityType === 'status_reply' ? 'sender_id' : 'viewer_id';
    const { data: activity, error: activityError } = await supabaseAdmin.from(table)
      .select(`status_id,${actorColumn}`)
      .eq('status_id', statusId)
      .eq(actorColumn, actorId)
      .limit(1)
      .maybeSingle();
    if (activityError) throw activityError;
    if (!activity) return res.status(404).json({ error: 'Status activity not found' });

    const { data: targets, error: visibilityError } = await supabaseAdmin.rpc('get_status_report_target', {
      p_status_id: statusId,
      p_viewer_id: actorId,
    });
    if (visibilityError) throw visibilityError;
    const target = Array.isArray(targets) ? targets[0] : null;
    if (!target?.owner_id || target.owner_id === actorId) return res.json({ sent: 0, skipped: true });

    const { data: actor } = await supabaseAdmin.from('profiles').select('name').eq('id', actorId).maybeSingle();
    const actorName = String(actor?.name || 'Someone').trim().slice(0, 80) || 'Someone';
    const isReply = activityType === 'status_reply';
    const result = await sendPushToUser(target.owner_id, {
      title: actorName,
      body: isReply ? 'Replied to your status' : 'Reacted to your status',
      data: { type: activityType, statusId },
    });
    return res.json({ sent: result.sent || 0, failed: result.failed || 0, muted: Boolean(result.muted) });
  } catch (err) {
    console.error('[webhooks/status-activity] delivery failed:', err.message);
    return res.status(500).json({ error: 'Unable to process Status notification' });
  }
});

module.exports = router;
