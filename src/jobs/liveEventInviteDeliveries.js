const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');

function retryAt(attempts, now = Date.now()) {
  const delayMs = Math.min(15 * 60 * 1000, 60 * 1000 * (2 ** Math.max(0, attempts - 1)));
  return new Date(now + delayMs).toISOString();
}

async function runLiveEventInviteDeliveries({ admin = supabaseAdmin, send = sendPushToUser, limit = 50, now = Date.now() } = {}) {
  if (!admin) return { claimed: 0, sent: 0, failed: 0 };
  const { data, error } = await admin.rpc('claim_live_event_invite_deliveries', { p_limit: limit });
  if (error) throw error;
  const rows = Array.isArray(data) ? data : [];
  let sent = 0;
  let failed = 0;

  for (const delivery of rows) {
    let acceptedByProvider = false;
    try {
      const result = await send(delivery.user_id, {
        title: 'Private LIVE Event invitation',
        body: 'You have been invited to ' + String(delivery.event_title || 'a LIVE Event'),
        data: { type: 'live_event_invitation', eventId: delivery.event_id, creatorId: delivery.creator_id },
      });
      acceptedByProvider = Number(result?.sent || 0) > 0;
    } catch (sendError) {
      console.warn('[live-events] invitation push attempt failed:', sendError?.message || 'provider error');
    }

    const acceptedAt = new Date(now).toISOString();
    const attemptCount = Number(delivery.attempts || 1);
    const { error: updateError } = await admin.from('live_event_invite_deliveries')
      .update({
        status: acceptedByProvider ? 'sent' : 'failed',
        sent_at: acceptedByProvider ? acceptedAt : null,
        next_attempt_at: acceptedByProvider ? acceptedAt : retryAt(attemptCount, now),
        last_error: acceptedByProvider ? null : 'No push device accepted the invitation; retry is scheduled.',
        claimed_at: null,
        updated_at: acceptedAt,
      })
      .eq('id', delivery.delivery_id)
      .eq('status', 'sending');
    if (updateError) throw updateError;
    if (acceptedByProvider) sent += 1;
    else failed += 1;
  }
  return { claimed: rows.length, sent, failed };
}

function startLiveEventInviteDeliveryWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runLiveEventInviteDeliveries({ limit: 50 });
      if (summary.claimed) console.info('[live-events] invitation delivery batch', summary);
    } catch (error) {
      console.error('[live-events] invitation delivery worker failed:', error?.message || error);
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

module.exports = { retryAt, runLiveEventInviteDeliveries, startLiveEventInviteDeliveryWorker };
