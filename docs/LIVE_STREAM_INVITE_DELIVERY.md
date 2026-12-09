# LIVE stream invitation push retry outbox

## Purpose

LIVE private-viewer invitations, guest invitations, guest requests, and guest decisions are persisted in `live_stream_invites`. The API first attempts the existing direct push. If the push provider throws or accepts no device ticket, and the outbox flag is enabled, the API queues a retryable delivery record. In-app invitation/request state remains authoritative even when push delivery fails.

## Safe rollout

The feature is disabled by default:

- `LIVE_STREAM_INVITE_OUTBOX_ENABLED=false` (or unset): the existing direct push behavior remains; no outbox rows are created and the worker does not start.
- Apply the exact pending outbox migration set through the approved guarded workflow: `20261209070000_live_event_invite_delivery_outbox.sql` and `20261209080000_live_stream_invite_delivery_outbox.sql`. The workflow rechecks that these are the only pending versions before applying either migration.
- Verify the table, RLS, service-role-only queue/claim RPC grants, and migration ledger.
- Run the backend test suite and confirm the worker can claim an empty batch.
- Only then set `LIVE_STREAM_INVITE_OUTBOX_ENABLED=true` on Render and deploy.

Do not enable the flag before the migration is installed. This source PR does not apply the production migration or change Render environment variables.

## Covered notifications

- Private viewer invitation.
- Creator-invited LIVE guest.
- Viewer guest-stage request to the creator.
- Creator approval/decline of a guest-stage request.

Creator-follow and stream-start notifications continue using their existing push path.

## Delivery and safety semantics

- The outbox is only a retry fallback for direct sends that throw or return zero accepted tickets; successful direct sends are not queued.
- A delivery is deduplicated by stream, invited user, notification type, and the invitation row's `updated_at` revision.
- The queue RPC validates the current invitation type/status and the stream's live state; it derives the recipient and notification payload server-side.
- Both directions of a block relationship are checked before queueing and again before claiming.
- The table and both RPCs are inaccessible to anon/authenticated roles; only the backend service role can use them.
- Claims use `FOR UPDATE SKIP LOCKED`; abandoned sending claims are recoverable after ten minutes.
- Retry uses bounded exponential backoff and at most five attempts.
- A push ticket accepted by Expo is recorded as `sent`; this means accepted by the provider, not guaranteed delivered to a physical device. Physical-device delivery and app-navigation behavior still require two-account device verification.

## Verification

Run `npm test`, `npm run test:live-streams`, and the migration-reconciliation tests. Validate with two authenticated accounts and registered devices after the migration and feature flag are enabled. Do not claim physical-device delivery from unit tests alone.
