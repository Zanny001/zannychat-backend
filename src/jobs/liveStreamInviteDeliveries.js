const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');

function retryAt(attempts, now = Date.now()) {
  const delayMs = Math.min(15 * 60 * 1000, 60 * 1000 * (2 ** Math.max(0, attempts - 1)));
  return new Date(now + delayMs).toISOString();
}

function notificationFor(delivery) {
  const data = delivery.notification_data || {};
  switch (delivery.notification_type) {
    case 'viewer_invitation':
      return {
        title: 'Private LIVE invitation',
        body: 'You have been invited to join a private LIVE stream.',
        data,
      };
    case 'guest_invitation':
      return {
        title: 'You are invited to the LIVE stage',
        body: 'The creator invited you to join the LIVE as a guest.',
        data,
      };
    case 'guest_request':
      return {
        title: 'LIVE guest request',
        body: 'A viewer requested to join your LIVE as a guest.',
        data,
      };
    case 'guest_decision':
      return {
        title: data.status === 'accepted' ? 'You can join as a LIVE guest' : 'LIVE guest request update',
        body: data.status === 'accepted'
          ? 'The creator approved your guest request. You can now join the LIVE as a guest.'
          : 'The creator declined your request to join the LIVE as a guest.',
        data,
      };
    default:
      return null;
  }
}

async function runLiveStreamInviteDeliveries({ admin = supabaseAdmin, send = sendPushToUser, limit = 50, now = Date.now() } = {}) {
  if (!admin) return { claimed: 0, sent: 0, failed: 0 };
  const { data, error } = await admin.rpc('claim_live_stream_invite_deliveries', { p_limit: limit });
  if (error) throw error;
  const rows = Array.isArray(data) ? data : [];
  let sent = 0;
  let failed = 0;

  for (const delivery of rows) {
    let acceptedByProvider = false;
    const notification = notificationFor(delivery);
    try {
      if (!notification) throw new Error('Unsupported LIVE invitation notification type');
      const result = await send(delivery.recipient_id, notification);
      acceptedByProvider = Number(result?.sent || 0) > 0;
    } catch (sendError) {
      console.warn('[live] invitation push attempt failed:', sendError?.message || 'provider error');
    }

    const acceptedAt = new Date(now).toISOString();
    const attemptCount = Number(delivery.attempts || 1);
    const { error: updateError } = await admin.from('live_stream_invite_deliveries')
      .update({
        status: acceptedByProvider ? 'sent' : 'failed',
        sent_at: acceptedByProvider ? acceptedAt : null,
        next_attempt_at: acceptedByProvider ? acceptedAt : retryAt(attemptCount, now),
        last_error: acceptedByProvider ? null : 'No push device accepted the LIVE notification; retry is scheduled.',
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

function startLiveStreamInviteDeliveryWorker() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runLiveStreamInviteDeliveries({ limit: 50 });
      if (summary.claimed) console.info('[live] invitation delivery batch', summary);
    } catch (error) {
      console.error('[live] invitation delivery worker failed:', error?.message || error);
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

module.exports = { retryAt, notificationFor, runLiveStreamInviteDeliveries, startLiveStreamInviteDeliveryWorker };
