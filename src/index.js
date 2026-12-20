require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createCorsOptions } = require('./config/corsOptions');
const { requestObservability } = require('./middleware/requestObservability');

const adminAuthRouter = require('./routes/adminAuth');
const adminStaffInvitationsRouter = require('./routes/adminStaffInvitations');
const platformAdminRouter = require('./routes/platformAdmin').router;
const platformSafetyAdminRouter = require('./routes/platformSafetyAdmin').router;
const healthRouter = require('./routes/health');
const clientDiagnosticsRouter = require('./routes/clientDiagnostics');
const conversationsRouter = require('./routes/conversations');
const aiRouter = require('./routes/ai');
const internalRouter = require('./routes/internal');
const liveKitEgressWebhookRouter = require('./routes/livekitEgressWebhook');
const { startLiveReplayWorker } = require('./jobs/liveReplayWorker');
const { startLiveEventReminderWorker } = require('./jobs/liveEventReminders');
const { startScheduledCallDeliveryWorker } = require('./jobs/scheduledCallDeliveries');
const { startLiveEventInviteDeliveryWorker } = require('./jobs/liveEventInviteDeliveries');
const { startLiveStreamInviteDeliveryWorker } = require('./jobs/liveStreamInviteDeliveries');
const { startStatusCollaborationInviteDeliveryWorker } = require('./jobs/statusCollaborationInviteDeliveries');
const { startStatusActivityPushDeliveryWorker } = require('./jobs/statusActivityPushDeliveries');
const { startLiveStreamTimeoutWarningWorker } = require('./jobs/liveStreamTimeoutWorker');
const { startLivePayoutReconciliationWorker } = require('./jobs/livePayoutReconciliationWorker');
const { startLivePkBattleSettlementWorker } = require('./jobs/livePkBattleSettlementWorker');
const linkPreviewRouter = require('./routes/linkPreview');
const safetyRouter = require('./routes/safety');
const statusSchedulingRouter = require('./routes/statusScheduling');
const statusArchiveRouter = require('./routes/statusArchive');
const statusDiscoveryRouter = require('./routes/statusDiscovery');
const statusCollaborationRouter = require('./routes/statusCollaboration');
const creatorVerificationRouter = require('./routes/creatorVerification');
const platformCreatorVerificationRouter = require('./routes/platformCreatorVerification');
const supportRouter = require('./routes/support');
const accountRouter = require('./routes/account');
const channelsRouter = require('./routes/channels');
const discoveryRouter = require('./routes/discovery');
const callsRouter = require('./routes/calls');
const scheduledCallsRouter = require('./routes/scheduledCalls');
const callHistoryRouter = require('./routes/callHistory');
const liveHistoryRouter = require('./routes/liveHistory');
const groupCallsRouter = require('./routes/groupCalls');
const liveStreamsRouter = require('./routes/liveStreams');
const liveGiftsRouter = require('./routes/liveGifts');
const livePollsRouter = require('./routes/livePolls');
const liveQuestionsRouter = require('./routes/liveQuestions');
const liveHighlightsRouter = require('./routes/liveHighlights');
const liveBattlesRouter = require('./routes/liveBattles');
const liveCaptionsRouter = require('./routes/liveCaptions');
const livePurchasesRouter = require('./routes/livePurchases');
const liveCreatorEarningsRouter = require('./routes/liveCreatorEarnings');
const liveCreatorPayoutsRouter = require('./routes/liveCreatorPayouts');
const liveCreatorPayoutReviewRouter = require('./routes/liveCreatorPayoutReview');
const liveRiskOperationsRouter = require('./routes/liveRiskOperations');
const liveCreatorRewardPolicyRouter = require('./routes/liveCreatorRewardPolicy');
const liveSparkCatalogueAdminRouter = require('./routes/liveSparkCatalogueAdmin');
const liveEconomyReconciliationRouter = require('./routes/liveEconomyReconciliation');
const paystackCreatorPayoutWebhookRouter = require('./routes/paystackCreatorPayoutWebhook');
const paystackLiveWebhookRouter = require('./routes/paystackLiveWebhook');
const paystackLiveRiskWebhookRouter = require('./routes/paystackLiveRiskWebhook');
const googlePlayWebhookRouter = require('./routes/googlePlayWebhook');
const appleStoreNotificationsRouter = require('./routes/appleStoreNotifications');
const liveEventsRouter = require('./routes/liveEvents');

// Retry transient call-push failures while the API process is awake. The
// authenticated /calls/:id/notify route handles immediate delivery; this
// worker drains due retries and recovers stale processing leases.
function startCallEndNotificationWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { runCallEndNotifications } = require('./jobs/callEndNotifications');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runCallEndNotifications({ admin: supabaseAdmin, limit: 20 });
    } catch (error) {
      console.error('[calls] background call-ended notification retry failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 6_000);
  warmup.unref?.();
  return timer;
}

function startCallSessionCleanupWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { cleanupStaleCallSessions } = require('./jobs/callSessionCleanupWorker');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await cleanupStaleCallSessions({ admin: supabaseAdmin });
      if (summary.deletedSignals) {
        console.info('[call-session-cleanup] removed stale signaling records', summary);
      }
    } catch (error) {
      console.error('[call-session-cleanup] failed:', error.message || error);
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

function startMediaParticipantHeartbeatCleanupWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { cleanupStaleMediaParticipants, cleanupEndedLiveRooms } = require('./jobs/mediaParticipantHeartbeatCleanup');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await cleanupStaleMediaParticipants({ admin: supabaseAdmin });
      const roomCleanup = await cleanupEndedLiveRooms({ admin: supabaseAdmin });
      if (summary.liveStreamsEnded || summary.liveParticipantsLeft
          || summary.groupParticipantsLeft || summary.groupRoomsEnded
          || roomCleanup.deleted || roomCleanup.failed) {
        console.info('[media-presence] stale participant cleanup', { ...summary, endedLiveRooms: roomCleanup });
      }
    } catch (error) {
      console.error('[media-presence] stale participant cleanup failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 12_000);
  warmup.unref?.();
  return timer;
}

function startGroupCallMediaCleanupWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { cleanupEndedGroupCallMedia, retryPendingGroupCallRemovals, retryPendingGroupCallSpeakingPermissions } = require('./jobs/groupCallMediaCleanup');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await cleanupEndedGroupCallMedia({ admin: supabaseAdmin, limit: 25 });
      const pendingRemovals = await retryPendingGroupCallRemovals({ admin: supabaseAdmin, limit: 25 });
      const pendingPermissions = await retryPendingGroupCallSpeakingPermissions({ admin: supabaseAdmin, limit: 25 });
      if (pendingRemovals.completed || pendingRemovals.failed) {
        console.info('[group-calls] pending SFU participant removal retry', pendingRemovals);
      }
      if (pendingPermissions.completed || pendingPermissions.failed) {
        console.info('[group-calls] pending SFU speaking-permission retry', pendingPermissions);
      }
    } catch (error) {
      console.error('[group-calls] background SFU teardown retry failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 7_500);
  warmup.unref?.();
  return timer;
}

function startAccountStorageCleanupWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { runAccountStorageCleanup } = require('./jobs/accountStorageCleanup');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runAccountStorageCleanup({ admin: supabaseAdmin, limit: 10 });
      if (summary.processed || summary.failed) {
        console.info('[account-storage-cleanup] personal media cleanup', summary);
      }
    } catch (error) {
      console.error('[account-storage-cleanup] worker failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 20_000);
  warmup.unref?.();
  return timer;
}

function startStatusArchiveRetentionWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { runStatusArchiveRetentionCleanup } = require('./jobs/statusArchiveRetention');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runStatusArchiveRetentionCleanup({ admin: supabaseAdmin, limit: 100 });
      if (summary.cleaned || summary.failed) console.info('[status-archive] retention cleanup', summary);
    } catch (error) {
      console.error('[status-archive] retention worker failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 6 * 60 * 60 * 1000);
  timer.unref?.();
  const warmup = setTimeout(tick, 60_000);
  warmup.unref?.();
  return timer;
}

function startScheduledStatusWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { runScheduledStatusDelivery } = require('./jobs/scheduledStatuses');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await runScheduledStatusDelivery({ admin: supabaseAdmin, limit: 50 });
      if (summary.published) console.info('[status-scheduling] published due statuses', summary);
    } catch (error) {
      console.error('[status-scheduling] worker failed:', error.message || error);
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

function startCallInvitationWorker() {
  const { supabaseAdmin } = require('./config/supabaseAdmin');
  if (!supabaseAdmin) return null;
  const { runCallInvitationNotifications } = require('./jobs/callInvitationNotifications');
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runCallInvitationNotifications({ admin: supabaseAdmin, limit: 20 });
    } catch (error) {
      console.error('[calls] background invitation retry failed:', error.message || error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 30_000);
  timer.unref?.();
  const warmup = setTimeout(tick, 5_000);
  warmup.unref?.();
  return timer;
}

const app = express();

function isFeatureEnabled(name) {
  return String(process.env[name] || '').trim().toLowerCase() === 'true';
}

// This is a JSON API, not a document host. Disable Express fingerprinting
// and apply conservative browser security headers without adding a runtime
// dependency. HSTS is only emitted in production, where the public service is
// expected to be reached over HTTPS behind the trusted platform proxy.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Chat, account, and discovery responses can contain personal data. Avoid
  // browser/proxy storage of API payloads unless a future endpoint opts in.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});

// Correlate requests without recording raw URLs, bodies, identities, or secrets.
app.use(requestObservability);

// Render (like most PaaS hosts) terminates TLS at a proxy one hop in
// front of this process — trust exactly that one hop so req.ip is the
// real client IP, which the rate limiter keys on when there's no
// authenticated user. Setting this to `true` instead would let a
// client spoof X-Forwarded-For and dodge the IP fallback limit.
app.set('trust proxy', 1);

app.use(cors(createCorsOptions()));
// Keep API payloads deliberately small: media uploads go directly to private storage,
// so application JSON should never need large request bodies.
// LiveKit signs the raw webhook bytes; mount before express.json consumes the body.
app.use('/webhooks/livekit', liveKitEgressWebhookRouter);
// Payment providers sign the exact request bytes. Keep this raw-body route before JSON parsing.
app.use('/webhooks/paystack/live', paystackLiveWebhookRouter);
app.use('/webhooks/paystack/live-risk', paystackLiveRiskWebhookRouter);
app.use('/webhooks/paystack/live-payouts', paystackCreatorPayoutWebhookRouter);
/*
 * Paystack exposes one webhook URL per integration. Keep the specific legacy
 * paths above for compatibility, and provide one dispatcher URL for all
 * purchase, refund/dispute and creator-payout events.
 */
app.use('/webhooks/paystack',
  express.raw({ type: 'application/json', limit: '100kb' }),
  paystackLiveWebhookRouter,
  paystackLiveRiskWebhookRouter,
  paystackCreatorPayoutWebhookRouter,
  (req, res) => res.status(200).json({ received: true, ignored: true }),
);

app.use(express.json({ limit: '100kb', strict: true }));
app.use('/webhooks/google-play', googlePlayWebhookRouter);
app.use('/webhooks/apple/app-store-server', appleStoreNotificationsRouter);

// Root discovery endpoint: useful for platform smoke checks and avoids an
// ambiguous 404 when operators open the service URL directly. No secrets or
// internal configuration are exposed here.
app.get('/', (req, res) => {
  res.json({ service: 'zannychat-backend', status: 'ok', health: '/health', liveness: '/health/live', readiness: '/health/ready' });
});

app.use('/admin-auth', adminAuthRouter);
app.use('/admin-auth/invitations', adminStaffInvitationsRouter);
app.use('/admin/platform/safety', platformSafetyAdminRouter);
app.use('/admin/platform', platformAdminRouter);
app.use('/health', healthRouter);
app.use('/diagnostics', clientDiagnosticsRouter);
app.use('/conversations', conversationsRouter);
app.use('/ai', aiRouter);
app.use('/link-preview', linkPreviewRouter);
app.use('/safety', safetyRouter);
if (isFeatureEnabled('STATUS_SCHEDULING_ENABLED')) app.use('/status/scheduled', statusSchedulingRouter);
if (isFeatureEnabled('STATUS_ARCHIVE_ENABLED')) app.use('/status/archive', statusArchiveRouter);
if (isFeatureEnabled('STATUS_PUBLIC_DISCOVERY_ENABLED') && isFeatureEnabled('STATUS_REPORTS_ENABLED')) {
  app.use('/status/discovery', statusDiscoveryRouter);
}
if (isFeatureEnabled('STATUS_COLLABORATION_ENABLED')) {
  app.use('/status/collaboration', statusCollaborationRouter);
}
if (isFeatureEnabled('STATUS_VERIFIED_PUBLISHER_ENABLED')) {
  app.use('/creator-verification', creatorVerificationRouter);
  app.use('/admin/creator-verification', platformCreatorVerificationRouter);
}
app.use('/support', supportRouter);
app.use('/account', accountRouter);
app.use('/channels', channelsRouter);
app.use('/discovery', discoveryRouter);
app.use('/calls/scheduled', scheduledCallsRouter);
app.use('/calls/history', callHistoryRouter);
app.use('/calls', callsRouter);
app.use('/group-calls', groupCallsRouter);
// Dedicated LIVE admin routers must be mounted before the general /live routers.
// The general routers apply Supabase requireAuth globally; mounting them first
// intercepts independent admin sessions and returns 401 before admin middleware.
app.use('/live/admin/payout-review', liveCreatorPayoutReviewRouter);
app.use('/live/admin/risk-operations', liveRiskOperationsRouter);
app.use('/live/admin/reward-policy', liveCreatorRewardPolicyRouter);
app.use('/live/admin/spark-catalogue', liveSparkCatalogueAdminRouter);
app.use('/live/admin/economy-reconciliation', liveEconomyReconciliationRouter);
app.use('/live', liveEventsRouter);
app.use('/live/highlights', liveHighlightsRouter);
app.use('/live/polls', livePollsRouter);
app.use('/live/questions', liveQuestionsRouter);
app.use('/live', liveStreamsRouter);
app.use('/live/gifts', liveGiftsRouter);
app.use('/live/battles', liveBattlesRouter);
app.use('/live/captions', liveCaptionsRouter);
app.use('/live/purchases', livePurchasesRouter);
app.use('/live/creator-earnings', liveCreatorEarningsRouter);
app.use('/live/creator-payouts', liveCreatorPayoutsRouter);
app.use('/live', liveHistoryRouter);
// Called by the Postgres trigger (see 0003_groups_voice_push.sql) on
// every new message, not by an external provider — JSON body, shared-
// secret auth. See internal.js / requireInternalSecret.
app.use('/webhooks', internalRouter);

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.corsOrigin) console.warn('[cors] rejected browser origin', err.corsOrigin);
  else console.error(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  const message = status === 403 ? 'Origin not allowed'
    : status === 413 ? 'Request body too large'
      : 'Internal server error';
  res.status(status).json({ error: message });
});

const PORT = process.env.PORT || 3000;
// Only listen when run directly (`node src/index.js`) — requiring this
// module from a test (supertest drives app in-process) must not open a
// real port.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`ZannyChat backend listening on port ${PORT}`);
    startCallInvitationWorker();
    if (String(process.env.STATUS_SCHEDULING_ENABLED || '').trim().toLowerCase() === 'true') startScheduledStatusWorker();
    if (String(process.env.STATUS_ARCHIVE_ENABLED || '').trim().toLowerCase() === 'true') startStatusArchiveRetentionWorker();
    startCallEndNotificationWorker();
    startGroupCallMediaCleanupWorker();
    startMediaParticipantHeartbeatCleanupWorker();
    startCallSessionCleanupWorker();
    startAccountStorageCleanupWorker();
    startLiveReplayWorker();
    startLiveEventReminderWorker();
    startScheduledCallDeliveryWorker();
    if (isFeatureEnabled('STATUS_COLLABORATION_ENABLED')) startStatusCollaborationInviteDeliveryWorker();
    if (isFeatureEnabled('STATUS_ACTIVITY_PUSH_OUTBOX_ENABLED')) startStatusActivityPushDeliveryWorker();
    if (String(process.env.LIVE_EVENT_INVITE_OUTBOX_ENABLED || '').trim().toLowerCase() === 'true') {
      startLiveEventInviteDeliveryWorker();
    }
    if (String(process.env.LIVE_STREAM_INVITE_OUTBOX_ENABLED || '').trim().toLowerCase() === 'true') {
      startLiveStreamInviteDeliveryWorker();
    }
    startLiveStreamTimeoutWarningWorker();
    startLivePayoutReconciliationWorker();
    startLivePkBattleSettlementWorker();
  });
}

module.exports = app;
