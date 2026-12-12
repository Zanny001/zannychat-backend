const { Expo } = require('expo-server-sdk');
const { supabaseAdmin } = require('./supabaseAdmin');
const { summarizePushTickets } = require('./pushTicketSummary');

const expo = new Expo();

function parseClockMinutes(value) {
  if (typeof value !== 'string' || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)) return null;
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

function isWithinQuietHours(tokenRow, now = new Date()) {
  if (!tokenRow?.quiet_hours_enabled) return false;
  const start = parseClockMinutes(tokenRow.quiet_hours_start);
  const end = parseClockMinutes(tokenRow.quiet_hours_end);
  if (start === null || end === null || start === end) return false;
  try {
    const timeZone = typeof tokenRow.timezone === 'string' && tokenRow.timezone.length <= 64 ? tokenRow.timezone : 'UTC';
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(now);
    const [hours, minutes] = local.split(':').map(Number);
    const current = hours * 60 + minutes;
    return start < end ? current >= start && current < end : current >= start || current < end;
  } catch (_) {
    return false;
  }
}

function isMissingPreferenceColumns(error) {
  return ['42703', 'PGRST204'].includes(error?.code)
    || /column .* does not exist|could not find the .* column|schema cache/i.test(error?.message || '');
}

// Sends one notification to every registered device for a user. Expo may
// accept a ticket but still fail delivery later; callers therefore receive
// `sent` as accepted-by-Expo, not delivered-to-device.
async function sendPushToUser(userId, { title, body, data }) {
  const preferenceColumns = 'expo_push_token,sound_enabled,support_updates_enabled,status_replies_enabled,status_reactions_enabled,status_collaboration_invites_enabled,quiet_hours_enabled,quiet_hours_start,quiet_hours_end,timezone';
  let { data: tokenRows, error } = await supabaseAdmin
    .from('push_tokens')
    .select(preferenceColumns)
    .eq('user_id', userId);

  // Keep old app/database deployments functional while the preference migration rolls out.
  if (error && isMissingPreferenceColumns(error)) {
    const fallback = await supabaseAdmin.from('push_tokens').select('expo_push_token').eq('user_id', userId);
    tokenRows = (fallback.data || []).map((row) => ({ ...row, sound_enabled: true, support_updates_enabled: true, status_replies_enabled: true, status_reactions_enabled: true, status_collaboration_invites_enabled: true }));
    error = fallback.error;
  }
  if (error) throw error;
  if (!tokenRows || tokenRows.length === 0) return { sent: 0, failed: 0, noTokens: true };

  const isCallAlert = ['incoming_call', 'group_call_invite'].includes(data?.type);
  const isSupportAlert = data?.type === 'support_reply';
  const isStatusReply = data?.type === 'status_reply';
  const isStatusReaction = data?.type === 'status_reaction';
  const isStatusCollaborationInvite = data?.type === 'status_collaboration_invitation';
  const isStatusAlert = isStatusReply || isStatusReaction || isStatusCollaborationInvite;
  const eligibleRows = tokenRows.filter((row) => Expo.isExpoPushToken(row.expo_push_token)
    && (!isSupportAlert || row.support_updates_enabled !== false)
    && (!isStatusReply || row.status_replies_enabled !== false)
    && (!isStatusReaction || row.status_reactions_enabled !== false)
    && (!isStatusCollaborationInvite || row.status_collaboration_invites_enabled !== false));
  if (eligibleRows.length === 0) {
    return { sent: 0, failed: 0, noTokens: false, muted: isSupportAlert || isStatusAlert };
  }

  const messages = eligibleRows.map((row) => {
    const quietNow = !isCallAlert && isWithinQuietHours(row);
    const soundEnabled = isCallAlert || (row.sound_enabled !== false && !quietNow);
    const channelId = isCallAlert ? 'calls'
      : isSupportAlert ? (soundEnabled ? 'support' : 'support-silent')
        : isStatusAlert ? (soundEnabled ? 'status' : 'status-silent')
          : (soundEnabled ? 'default' : 'default-silent');
    return {
      to: row.expo_push_token,
      sound: isCallAlert ? 'call_ring.wav' : soundEnabled ? 'default' : null,
      categoryId: data?.type === 'incoming_call' ? 'incoming-call' : undefined,
      title,
      body,
      data: data || {},
      channelId,
      ...(isCallAlert || isSupportAlert || isStatusAlert ? { priority: 'high' } : {}),
      ...(isCallAlert ? { collapseId: data.callId || data.groupCallId } : isStatusAlert ? { collapseId: String(data.statusId || data.type) + ':' + String(data.type || 'status') } : {}),
    };
  });


  const chunks = expo.chunkPushNotifications(messages);
  const staleTokens = new Set();
  let sent = 0;
  let failed = 0;
  const acceptedTickets = [];

  for (const chunk of chunks) {
    try {
      const tickets = await expo.sendPushNotificationsAsync(chunk);
      const summary = summarizePushTickets(tickets, chunk);
      sent += summary.accepted;
      failed += summary.failed;
      summary.acceptedTickets.forEach((ticket) => acceptedTickets.push({ ...ticket, user_id: userId }));
      summary.staleTokens.forEach((token) => staleTokens.add(token));
    } catch (err) {
      failed += chunk.length;
      console.error('[push] chunk send failed:', err.message);
    }
  }

  // Persist ticket IDs for later Expo receipt checks. A persistence failure
  // must not turn an accepted push into a failed message-send operation.
  if (acceptedTickets.length > 0 && supabaseAdmin) {
    const rows = acceptedTickets.map((ticket) => ({
      ticket_id: ticket.ticketId, user_id: ticket.user_id, expo_push_token: ticket.token,
      receipt_status: 'pending', sent_at: new Date().toISOString(),
    }));
    const { error: receiptStoreError } = await supabaseAdmin
      .from('push_receipt_tickets').upsert(rows, { onConflict: 'ticket_id', ignoreDuplicates: true });
    if (receiptStoreError) console.error('[push] receipt ticket persistence failed:', receiptStoreError.message);
  }

  if (staleTokens.size > 0) {
    const { error: cleanupError } = await supabaseAdmin
      .from('push_tokens')
      .delete()
      .in('expo_push_token', [...staleTokens]);
    if (cleanupError) console.error('[push] stale-token cleanup failed:', cleanupError.message);
  }

  return { sent, failed };
}

module.exports = { sendPushToUser, isWithinQuietHours, parseClockMinutes };
