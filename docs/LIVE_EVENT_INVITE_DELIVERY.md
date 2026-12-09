# LIVE Event invitation delivery outbox

## Purpose

Private LIVE Event invitations are persisted before delivery. The outbox worker retries transient Expo push failures and deduplicates one notification attempt per invitation revision. The invitation remains visible in the in-app invitation list even if push delivery cannot be accepted.

## Safe rollout

The feature is disabled by default:

- `LIVE_EVENT_INVITE_OUTBOX_ENABLED=false` (or unset): existing direct push path remains active; the new worker does not start.
- Apply migration `20261209070000_live_event_invite_delivery_outbox.sql` through the approved guarded migration workflow.
- Verify the outbox table, trigger, service-role-only grants and claim RPC are present.
- Only then set `LIVE_EVENT_INVITE_OUTBOX_ENABLED=true` on Render and deploy.

Do not enable the flag before the migration is installed. No production migration or environment variable change is performed by this source PR.

## Delivery semantics

- The service-role queue RPC writes the pending invitation and its durable outbox row in one database transaction. The application calls this RPC only when the feature flag is enabled.
- Claiming is concurrency-safe with `FOR UPDATE SKIP LOCKED`; stale claims are recoverable after ten minutes.
- Delivery is limited to scheduled private Events with a still-pending matching invitation revision.
- Both directions of a block relationship are checked before delivery.
- Failed/no-token attempts retry with bounded exponential backoff, up to five attempts.
- A push ticket accepted by Expo is recorded as `sent`; this means accepted by the provider, not guaranteed delivered to a physical device. Existing push receipt reconciliation remains authoritative for later ticket outcomes.
- The API continues to use the existing direct-send path until the feature flag is enabled; no outbox rows are created during that legacy path, so enabling the worker later cannot replay notifications already sent by the direct path.

## Verification

Run `npm run test:live-events` and the full backend CI suite. Confirm the migration ledger and worker health before enabling the flag. Validate delivery with two authenticated accounts and real registered devices; do not claim physical-device delivery from unit tests alone.
