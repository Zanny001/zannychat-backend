const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');

const MAX_ATTEMPTS = 10;
const BASE_RETRY_MS = 15_000;
const MAX_RETRY_MS = 15 * 60_000;

function retryAt(attempts, now = Date.now()) {
  const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * (2 ** Math.max(0, Math.min(20, attempts - 1))));
  return new Date(now + delay).toISOString();
}

async function completeDelivery(admin, job, state, { error = null, nextAttemptAt = null, sentAt = null } = {}) {
  const { data, error: rpcError } = await admin.rpc('complete_status_activity_push_delivery', {
    p_delivery_id: job.delivery_id,
    p_lease_token: job.lease_token,
    p_state: state,
    p_last_error: error,
    p_next_attempt_at: nextAttemptAt,
    p_sent_at: sentAt,
  });
  if (rpcError) throw rpcError;
  if (data !== true) throw new Error('Status activity delivery lease was not completed');
}

async function runStatusActivityPushDeliveries({
  admin = supabaseAdmin,
  send = sendPushToUser,
  limit = 50,
  now = Date.now(),
} = {}) {
  if (!admin) return { claimed: 0, sent: 0, skipped: 0, failed: 0, retried: 0, dead: 0 };
  const { data, error } = await admin.rpc('claim_status_activity_push_deliveries', { p_limit: limit });
  if (error) throw error;
  const jobs = Array.isArray(data) ? data : [];
  const summary = { claimed: jobs.length, sent: 0, skipped: 0, failed: 0, retried: 0, dead: 0 };

  for (const job of jobs) {
    try {
      const { data: targets, error: visibilityError } = await admin.rpc('get_status_report_target', {
        p_status_id: job.status_id,
        p_viewer_id: job.actor_id,
      });
      if (visibilityError) throw visibilityError;
      const target = Array.isArray(targets) ? targets[0] : null;
      if (!target?.owner_id || target.owner_id === job.actor_id) {
        await completeDelivery(admin, job, 'skipped', { error: 'Status visibility or recipient eligibility changed before delivery.' });
        summary.skipped += 1;
        continue;
      }

      const isReply = job.activity_type === 'status_reply';
      const result = await send(target.owner_id, {
        title: 'Status activity',
        body: isReply ? 'Someone replied to your status' : 'Someone reacted to your status',
        data: { type: job.activity_type, statusId: job.status_id },
      });
      if (result?.muted === true) {
        await completeDelivery(admin, job, 'skipped', { error: 'Recipient disabled this Status notification type.' });
        summary.skipped += 1;
        continue;
      }
      if (Number(result?.sent || 0) > 0) {
        await completeDelivery(admin, job, 'sent', { sentAt: new Date(now).toISOString() });
        summary.sent += 1;
        continue;
      }

      const exhausted = Number(job.attempts || 1) >= MAX_ATTEMPTS;
      const nextAttemptAt = retryAt(Number(job.attempts || 1), now);
      await completeDelivery(admin, job, exhausted ? 'dead' : 'pending', {
        error: result?.noTokens ? 'No registered push devices; retry scheduled.' : 'No device accepted the Status activity push.',
        nextAttemptAt,
      });
      if (exhausted) summary.dead += 1;
      else { summary.failed += 1; summary.retried += 1; }
    } catch (deliveryError) {
      const attempts = Number(job.attempts || 1);
      const exhausted = attempts >= MAX_ATTEMPTS;
      try {
        await completeDelivery(admin, job, exhausted ? 'dead' : 'pending', {
          error: String(deliveryError?.message || 'Status activity push failed').replace(/[\r\n\t]/g, ' ').slice(0, 300),
          nextAttemptAt: retryAt(attempts, now),
        });
      } catch (completionError) {
        console.error('[status-activity] delivery lease completion failed:', completionError?.message || completionError);
      }
      if (exhausted) summary.dead += 1;
      else { summary.failed += 1; summary.retried += 1; }
    }
  }
  return summary;
}

function startStatusActivityPushDeliveryWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runStatusActivityPushDeliveries({ limit: 50 });
      if (summary.claimed) console.info('[status-activity] push delivery batch', summary);
    } catch (error) {
      console.error('[status-activity] push delivery worker failed:', error?.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 10_000);
  warmup.unref?.();
  return timer;
}

module.exports = { retryAt, runStatusActivityPushDeliveries, startStatusActivityPushDeliveryWorker };
