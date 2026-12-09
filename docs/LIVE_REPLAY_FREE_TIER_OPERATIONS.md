# LIVE replay: zero-cost operating policy

**Decision:** Keep creator replay on the existing LiveKit Cloud Build/free allowance and Supabase Free Storage only. Do not add a paid egress provider, external video host, or paid Supabase plan without explicit owner approval.

## Verified free-plan ceilings

As checked on 2026-12-09 against the providers' current documentation:

- LiveKit Cloud Build includes **60 transcode minutes per month** for composite Egress and **60 track-Egress minutes per month**. The free allowance is a hard cap: new requests fail after it is exhausted rather than creating a paid overage. Build supports at most **2 concurrent Egress requests**.
- Supabase Free includes **1 GB Storage** and a maximum **50 MB per file**. Storage object bytes count toward the project's shared Storage quota.

Provider references:
- LiveKit Egress quotas and metered resources: https://docs.livekit.io/deploy/admin/quotas-and-limits/
- Supabase Storage file limits: https://supabase.com/docs/guides/storage/uploads/file-limits
- Supabase Storage quota: https://supabase.com/docs/guides/storage/pricing
- Supabase Free plan comparison: https://supabase.com/pricing

## Existing ZannyChat enforcement

The backend already enforces tighter limits than those provider ceilings:

| Control | ZannyChat limit | Purpose |
| --- | ---: | --- |
| One replay output | 300 seconds (5 minutes) | Prevent long unbounded recordings |
| Monthly composite Egress reservation | 3,000 seconds (50 minutes) | Keep 10 minutes of headroom below LiveKit's 60-minute Build allowance |
| Per-file output | 48,000,000 bytes | Stay below Supabase Free's 50 MB file limit |
| Total replay bucket threshold | 700,000,000 bytes | Keep about 300 MB below the 1 GB Free Storage quota for non-replay headroom |
| Replay retention | 7 days | Automatically expire private recordings |
| Concurrent replay starts | One active global reservation | Stay below LiveKit's two-Egress concurrency ceiling |

The replay bucket is private. Playback uses a time-limited signed URL. The creator is the only account allowed to start/stop or delete their replay, and replay viewing continues to obey stream visibility, participant removal, and block rules.

The monthly quota is reserved before Egress starts and finalized from the actual Egress duration. Failed/ambiguous starts retain or release quota through the recovery worker rather than silently granting extra minutes. The storage threshold is checked before each start; a failed/oversized output is removed.

## Creator quota visibility API

The authenticated `GET /live/replays/config` endpoint returns a read-only `quota` object for creator controls. It includes:

- `monthStart`, `monthlyLimitSeconds`, `monthlyUsedSeconds`, `monthlyReservedSeconds`, `remainingSeconds`, and `remainingMinutes`.
- `maxDurationSeconds`, `maxFileBytes`, `storageLimitBytes`, `storageBytes`, and `storageRemainingBytes`.
- `retentionDays`, `activeReplay`, `resetPending`, `canStart`, and `blockedReason`.

`blockedReason` is one of `available`, `disabled`, `active_replay`, `monthly_limit`, or `storage_limit`. If quota or storage accounting cannot be read, the route returns `quota: null`; creator clients must fail closed and disable new recording starts. A month rollover is presented as fresh only when no active reservation exists. An active reservation from a prior month remains blocked until the recovery/finalizer path completes.

The quota response contains aggregate values only: no creator IDs, user IDs, storage object paths, bank data, or provider credentials. It is a display/guardrail contract, not an authorization bypass. The start endpoint and atomic database reservation remain authoritative even if a client has stale quota state.

## Current production observation (2026-12-09)

- Render startup logs report `replayEnabled: true`.
- Egress credentials are configured and the read-only Egress API authentication check succeeded.
- Supabase Storage credentials are configured and the read-only S3 ListObjects check succeeded.
- Production `live_stream_replays` currently has 0 rows (0 active, 0 ready).
- The private `live-replays` bucket currently has 0 objects and 0 bytes.
- The quota ledger has no active reservation. Its last persisted month is November 2026 with 101 seconds used; the next reservation rolls the ledger to the current month and resets the monthly counters.

These checks verify configuration and current storage/quota state only. They do **not** prove that a physical-device replay has successfully recorded, uploaded, played back, or expired end-to-end. No test recording was started as part of this audit.

## Creator-facing product promise

Until a two-account physical-device acceptance test succeeds, describe replay as a **limited creator feature**, not unlimited cloud recording:

- Up to 5 minutes per replay.
- Up to 50 minutes total per calendar month across the project.
- Each output must remain below 48 MB.
- Replays expire after 7 days.
- New recording requests are refused when the monthly or storage safety cap is reached.
- If LiveKit's free Egress allowance is exhausted, recording requests fail closed until the next monthly allowance reset.

The monthly limit is global to the project, not a separate 50-minute allowance for every creator. Do not sell replay minutes or promise guaranteed recording until actual end-to-end acceptance and a sustainable storage/egress budget exist.

## Required acceptance before claiming replay is complete

1. Use two authenticated test accounts and two registered physical devices.
2. Start a LIVE as creator A and start a replay; verify creator-only controls and the 5-minute stop.
3. Verify the signed Egress completion webhook or worker reconciliation finalizes the replay and the quota.
4. Verify creator A can play the private replay and an unauthorized account cannot.
5. Verify creator A can delete it; verify the retention worker deletes expired objects after 7 days.
6. Verify the monthly reservation and 700 MB storage guard refuse new recordings at the cap.
7. Confirm the provider dashboard's Build Egress meter stays within the 60-minute free allowance.

No test recording or cap manipulation should be performed against production merely to satisfy this checklist. Use a controlled test window and a test LIVE.
