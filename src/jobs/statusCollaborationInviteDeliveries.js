const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');

const MAX_ATTEMPTS = 10;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;

function retryAt(attempts, now = Date.now()) {
  const delayMs = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * (2 ** Math.max(0, Math.min(20, attempts - 1))));
  return new Date(now + delayMs).toISOString();
}

async function completeDelivery(admin, deliveryId, status, { error = null, nextAttemptAt = null, sentAt = null } = {}) {
  const { data, error: rpcError } = await admin.rpc('complete_status_collaboration_invite_delivery', {
    p_delivery_id: deliveryId,
    p_status: status,
    p_last_error: error,
    p_next_attempt_at: nextAttemptAt,
    p_sent_at: sentAt,
  });
  if (rpcError) throw rpcError;
  if (data !== true) throw new Error('Status collaboration delivery lease was not completed');
}

async function runStatusCollaborationInviteDeliveries({
  admin = supabaseAdmin,
  send = sendPushToUser,
  limit = 50,
  now = Date.now(),
} = {}) {
  if (!admin) return { claimed: 0, sent: 0, failed: 0, expired: 0, retried: 0, noTokens: 0 };
  const { data, error } = await admin.rpc('claim_status_collaboration_invite_deliveries', { p_limit: limit });
  if (error) throw error;
  const jobs = Array.isArray(data) ? data : [];
  const summary = { claimed: jobs.length, sent: 0, failed: 0, expired: 0, retried: 0, noTokens: 0 };

  for (const job of jobs) {
    try {
      const { data: owner, error: ownerError } = await admin.from('profiles')
        .select('name')
        .eq('id', job.owner_id)
        .maybeSingle();
      if (ownerError) throw ownerError;
      const ownerName = String(owner?.name || 'A ZannyChat contact').replace(/[\r\n\t]/g, ' ').slice(0, 80);
      const result = await send(job.recipient_id, {
        title: 'Status collaboration invitation',
        body: ownerName + ' invited you to co-author a Status.',
        data: {
          type: 'status_collaboration_invitation',
          inviteId: job.invite_id,
          statusId: job.status_id,
        },
      });

      if (result?.muted === true) {
        await completeDelivery(admin, job.delivery_id, 'expired', {
          error: 'Recipient disabled Status collaboration invitation notifications.',
          nextAttemptAt: new Date(now).toISOString(),
        });
        summary.expired += 1;
        continue;
      }

      if (Number(result?.sent || 0) > 0) {
        await completeDelivery(admin, job.delivery_id, 'sent', {
          sentAt: new Date(now).toISOString(),
          nextAttemptAt: new Date(now).toISOString(),
        });
        summary.sent += 1;
        continue;
      }

      const attempts = Number.isInteger(job.attempts) ? job.attempts : 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      const nextAttemptAt = retryAt(attempts, now);
      await completeDelivery(admin, job.delivery_id, exhausted ? 'expired' : 'failed', {
        error: result?.noTokens
          ? 'No registered push devices for recipient; retry scheduled.'
          : 'No device accepted the Status collaboration invitation push.',
        nextAttemptAt,
      });
      if (result?.noTokens) summary.noTokens += 1;
      if (exhausted) summary.expired += 1;
      else {
        summary.failed += 1;
        summary.retried += 1;
      }
    } catch (sendError) {
      const attempts = Number.isInteger(job.attempts) ? job.attempts : 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      try {
        await completeDelivery(admin, job.delivery_id, exhausted ? 'expired' : 'failed', {
          error: String(sendError?.message || 'Status collaboration push failed').replace(/[\r\n\t]/g, ' ').slice(0, 300),
          nextAttemptAt: retryAt(attempts, now),
        });
      } catch (completionError) {
        console.error('[status-collaboration] delivery completion failed:', completionError?.message || completionError);
      }
      if (exhausted) summary.expired += 1;
      else {
        summary.failed += 1;
        summary.retried += 1;
      }
    }
  }
  return summary;
}

function startStatusCollaborationInviteDeliveryWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runStatusCollaborationInviteDeliveries({ limit: 50 });
      if (summary.claimed) console.info('[status-collaboration] invite delivery batch', summary);
    } catch (error) {
      console.error('[status-collaboration] invite delivery worker failed:', error?.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 15_000);
  warmup.unref?.();
  return timer;
}

module.exports = { retryAt, runStatusCollaborationInviteDeliveries, startStatusCollaborationInviteDeliveryWorker };
