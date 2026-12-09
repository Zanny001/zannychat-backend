const { supabaseAdmin } = require('../config/supabaseAdmin');
const { MAX_REPLAY_SECONDS, MAX_REPLAY_BYTES, isLiveReplayEnabled } = require('./livekitEgress');

const MONTHLY_REPLAY_SECONDS = 3000;
const REPLAY_STORAGE_CAP_BYTES = 700_000_000;

async function getLiveReplayQuotaSummary({
  admin = supabaseAdmin,
  enabled = isLiveReplayEnabled(),
  now = new Date(),
} = {}) {
  if (!admin) throw new Error('Replay quota storage is unavailable');
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const [quotaResult, storageResult] = await Promise.all([
    admin.from('live_replay_quota')
      .select('month_start,reserved_seconds,used_seconds,active_replay_id')
      .eq('singleton', true)
      .maybeSingle(),
    admin.rpc('get_live_replay_storage_bytes'),
  ]);
  if (quotaResult.error) throw quotaResult.error;
  if (storageResult.error) throw storageResult.error;

  const row = quotaResult.data || null;
  const hasActiveReplay = Boolean(row?.active_replay_id);
  const quotaMonthMatches = row?.month_start === monthStart;
  const resetPending = Boolean(row && !quotaMonthMatches && hasActiveReplay);
  const monthlyUsedSeconds = row && (quotaMonthMatches || hasActiveReplay)
    ? Math.max(0, Number(row.used_seconds) || 0) : 0;
  const monthlyReservedSeconds = row && (quotaMonthMatches || hasActiveReplay)
    ? Math.max(0, Number(row.reserved_seconds) || 0) : 0;
  const storageBytes = Number(storageResult.data || 0);
  const storageKnown = Number.isFinite(storageBytes) && storageBytes >= 0;
  const normalizedStorageBytes = storageKnown ? storageBytes : null;
  const remainingSeconds = Math.max(0, MONTHLY_REPLAY_SECONDS - monthlyUsedSeconds - monthlyReservedSeconds);
  const storageRemainingBytes = storageKnown
    ? Math.max(0, REPLAY_STORAGE_CAP_BYTES - normalizedStorageBytes) : null;
  let blockedReason = 'available';
  if (!enabled) blockedReason = 'disabled';
  else if (resetPending || hasActiveReplay) blockedReason = 'active_replay';
  else if (!storageKnown || normalizedStorageBytes + MAX_REPLAY_BYTES > REPLAY_STORAGE_CAP_BYTES) blockedReason = 'storage_limit';
  else if (monthlyUsedSeconds + monthlyReservedSeconds + MAX_REPLAY_SECONDS > MONTHLY_REPLAY_SECONDS) blockedReason = 'monthly_limit';

  return {
    monthStart,
    monthlyLimitSeconds: MONTHLY_REPLAY_SECONDS,
    monthlyUsedSeconds,
    monthlyReservedSeconds,
    remainingSeconds,
    remainingMinutes: Math.floor(remainingSeconds / 60),
    maxDurationSeconds: MAX_REPLAY_SECONDS,
    maxFileBytes: MAX_REPLAY_BYTES,
    storageLimitBytes: REPLAY_STORAGE_CAP_BYTES,
    storageBytes: normalizedStorageBytes,
    storageRemainingBytes,
    retentionDays: 7,
    activeReplay: hasActiveReplay,
    resetPending,
    canStart: blockedReason === 'available',
    blockedReason,
  };
}

module.exports = {
  MONTHLY_REPLAY_SECONDS,
  REPLAY_STORAGE_CAP_BYTES,
  getLiveReplayQuotaSummary,
};
