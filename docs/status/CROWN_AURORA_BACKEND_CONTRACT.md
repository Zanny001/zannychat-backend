# ZannyChat Status — Backend Contract & Security Plan

**Status:** Active implementation milestone  
**Branch:** `feat/status-crown-aurora-22-area`  
**Baseline:** `main`

## Existing schema capabilities confirmed in repository

The migration history already includes:
- `status_updates` text/media/video content and expiry.
- Private `status-media` storage.
- `status_views` receipts and own-status aggregated view counts.
- `status_reactions` and `status_replies`.
- Realtime status updates.
- Muted status users and contact exclusions.
- Selected audience recipient records.
- Server-enforced expiry and bidirectional block visibility protections.
- Storage path, MIME and upload hardening.

Relevant existing migrations include 0016, 0022–0032, 0044–0047, 0050 and later status hardening migrations. Treat migration history as authoritative; do not recreate these objects.

## Required backend contracts by capability

### Existing core
Preserve current schema, RPCs, storage bucket, RLS and service contracts for publish/list/view/react/reply/mute/exclusion/expiry. Confirm exact current function and policy definitions before changing any.

### Viewer
- Every read and interaction must call or inherit a server-side authorization check.
- View receipts must be recorded only for an eligible viewer and must not expose private receipt identities beyond owner permissions.
- Reactions and replies must remain bound to active, visible statuses.
- Signed media URLs must be short-lived and minted only after status visibility is established.
- Expired statuses must be inaccessible even if a client retains cached metadata or media URLs.

### Custom circles
Proposed normalized entities: owner-scoped circles, circle memberships and membership audit/version metadata. Publishing must snapshot or deterministically resolve recipients according to a documented policy. Enforce no self-membership, contact/block eligibility, owner-only mutation and audience checks on all downstream resources. Define whether membership edits affect already-published statuses before implementation; default to immutable publish-time recipient snapshot for predictable privacy.

### Archive and Highlights
- Archive is owner-only and must not make expired content available to former viewers.
- Define retention, deletion, account-deletion cleanup and storage lifecycle.
- Highlights are explicitly owner-published profile content with separate visibility policy and expiry/retention rules; never silently convert private statuses into public/profile content.
- Media access must use dedicated authorization, not bypass private status RLS.

### Scheduling and drafts
- Server-side schedule records need owner-only access, idempotent worker claims, retry limits, timezone-safe scheduling and cancellation race handling.
- Drafts remain private to the author.
- Publishing worker must revalidate current account status, audience membership, media ownership, policy and expiry at execution time.

### Collaboration
- Invitation, acceptance, revocation and contributor attribution must be explicit.
- Only the owner controls publication and final audience unless a clearly defined co-owner model is approved.
- Contributors cannot expand audience or retrieve private viewer lists.
- Audit changes and moderate/report contributions.

### Public discovery and business/creator
- Public content must be an explicit opt-in content class, not a client-side filter over contact statuses.
- Add moderation, reporting, rate limits, ranking abuse controls and creator/business identity verification where needed.
- No precise location disclosure without explicit per-post consent.
- Separate analytics aggregates from identifiable viewer receipts; enforce minimum cohort thresholds where appropriate.

### AI and multilingual
- AI calls must be opt-in, disclose processing/provider, minimize submitted data and avoid sending private audience metadata.
- Apply rate limits, quotas, retention controls and provider failure handling.
- Translation is a derived artifact with provenance; original content remains available.
- Never use AI processing to broaden access or infer sensitive attributes.

### Safety, privacy and notifications
- Report/block/mute enforcement must apply consistently to discovery, playback, replies, mentions, collaboration and notifications.
- Notification jobs must re-check current permission and status validity before delivery.
- Privacy transparency endpoints must explain actual server state, not infer access from stale client state.

## Migration discipline

1. Audit current main schema, policies, indexes, RPCs and migration ledger.
2. Add only additive, forward-only migrations with stable timestamped names.
3. Include migration regression tests and RLS tests for both allowed and denied cases.
4. Never loosen existing status policies to make a new UI feature work.
5. Do not apply production migrations as part of this planning/audit checkpoint.
6. Use the repository's approved migration workflow and verify its run result before enabling dependent UI.
7. Test rollback/forward recovery strategy; prefer safe feature flags for staged rollout.

## Backend acceptance gates

- Owner, eligible viewer, ineligible viewer, blocked user and expired-status test matrix.
- Contacts, excluded contacts, selected contacts and custom circles.
- Media storage path ownership and short-lived signed URL checks.
- Receipt/reaction/reply privacy and rate limits.
- Idempotent scheduling and publishing, cancellation races and worker lease recovery.
- Archive/Highlights retention, deletion and account-deletion cleanup.
- Collaboration permission changes and revocation.
- Discovery cannot return private statuses or private metadata.
- Notification delivery revalidates permissions.
- Query plans and indexes for high-volume viewer/discovery paths.
- Full existing backend test suite remains green.

## Kickoff status

This branch initially contains only this contract document. No schema, production data, secrets, feature flags or deployment settings have been changed. Implementation begins after Gate 0 identifies exact gaps and proves each proposed change is necessary.

## Live production schema audit (read-only kickoff)

Project inspected: ZannyChat Supabase project `vithpppgyjmazxvogvno`; status `ACTIVE_HEALTHY`; PostgreSQL 17.6.1.155.

### Current Status tables confirmed in production
- `status_updates`
- `status_views`
- `status_reactions`
- `status_replies`
- `status_audience_recipients`
- `status_excluded_users`
- `muted_status_users`

All seven tables have RLS enabled. The live status media bucket `status-media` is private and permits image/jpeg, image/png, image/webp, image/gif, image/heic, image/heif, video/mp4 and video/quicktime; configured object limit is 50 MiB.

No dedicated Status tables were found for archive, Highlights, custom circles, scheduled statuses, collaborations, public discovery, creator/business publishing, Status reports, or translation artifacts. These are genuine schema/worker/API gaps and must not be represented as already implemented.

### Live policy/function observations
- Active status reads use `can_view_status`; the live function checks the caller identity against `auth.uid()`, expiry, owner access, bidirectional blocks, exclusions and contact/selected-recipient eligibility.
- Receipt inserts are caller-bound and require `can_view_status`; owner-only receipt reads are enforced by RLS.
- Reactions and replies are tied to `can_view_status` and active status rows.
- `get_own_status_view_counts` requires an authenticated caller, limits requests to 1–200 IDs and counts only statuses owned by that caller.
- Both `can_view_status` and `get_own_status_view_counts` are SECURITY DEFINER with an empty search_path and explicit qualified references. Supabase Security Advisor flags authenticated execution generically; do not revoke EXECUTE blindly because the first function is used inside RLS policies. Any privilege redesign must include a complete RLS regression test.
- The production expiry policy supports 6, 12, 24 and 48-hour lifetimes. The 24-hour database default is not a 24-hour maximum.

### Security Advisor baseline
- Status-specific advisor warnings: authenticated users can execute the two SECURITY DEFINER functions above. Their bodies were inspected and include caller/owner checks; retain this as an explicit review item rather than weakening RLS or breaking policies.
- The overall project also reports unrelated RLS/no-policy and leaked-password-protection advisories. Do not conflate unrelated project-wide findings with the Status milestone; record only Status-relevant changes and re-run advisors after migrations.

### Migration/API design constraints
- Supabase's 2026-10-30 Data API change means new public-schema tables must not be assumed automatically exposed. Every new table must be intentionally exposed only if required, with explicit grants and RLS; private/internal tables should remain outside exposed schemas where appropriate.
- No live schema or data was modified during this audit.


## Runtime checkpoint — Status abuse reporting target (2026-12-11)

The backend now extends the existing safety report contract to accept an optional `statusId` target:
- `src/routes/safety.js` uses the backend-verified `req.user.id` with the service-role-only `get_status_report_target` RPC. That RPC temporarily sets transaction-local JWT subject claims and reuses the canonical `can_view_status` function, so the existing expiry, block, exclusion, contacts and selected-recipient rules remain the authorization source. No new Render anon-key environment variable is required.
- The reported account ID is derived from the authorised status row, not trusted from the caller. A caller-supplied owner ID must match. Private, blocked, excluded, selected-audience-ineligible or expired statuses resolve as unavailable.
- The existing write-only reports table receives a nullable `status_id` foreign key via `20261211100000_status_report_target.sql`; `20261211095000_status_report_visibility_rpc.sql` adds the restricted resolver first. Existing user/message reports and RLS policies are preserved.
- `20261211101000_admin_status_report_context.sql` extends the service-role-only staff report projection with status ID, text, media kind, creation and expiry metadata. Existing case workflow and audit controls remain in place.
- Focused tests are wired into backend quality through `npm run test:status-reports`: route/RPC contract, resolver grants and policy reuse, additive report schema, and staff intake context.
- The first backend CI run for `ca526e3` passed before the resolver and staff-context hardening were added. The latest commits still require a fresh backend-quality run.
- None of these migrations has been applied to production. Schema rollout must precede deploying the route or enabling the client action in production.
- Moderation remains a review queue workflow, not an automated enforcement pipeline. The API returns `received` and does not claim a report was actioned.


## Runtime checkpoint — custom Status audience circles (2026-12-11)

- `20261211102000_status_audience_circles.sql` adds owner-private `status_audience_circles` and `status_audience_circle_members` tables with RLS, case-insensitive per-owner names, and cascading ownership.
- Circle membership writes are deliberately restricted to the authenticated `replace_status_audience_circle_members` RPC. Direct authenticated INSERT/UPDATE privileges are revoked. The RPC enforces owner identity, maximum 100 members, unique member IDs, shared conversation eligibility, no self-membership, and bidirectional block checks.
- Circle membership is not a visibility grant. The frontend expands selected circle members into the existing `status_audience_recipients` snapshot at publish time. Existing `can_view_status` remains the final authorization gate, so expiry, blocks, exclusions and recipient rules remain effective.
- `tests/statusAudienceCirclesMigration.test.cjs` is wired into `npm run test:status-circles` and backend quality CI.
- The migration has not been applied to production. It must be reviewed and applied after the Status report migrations through the approved migration workflow before circle UI is enabled in production.


## Runtime checkpoint — scheduled Status delivery and production migration gates (2026-12-11)

- `20261211103000_scheduled_statuses.sql` adds a private, service-role-only schedule queue and recipient snapshot table. The backend creates a private placeholder Status row with `audience='only_me'`; the visibility function and SELECT policy hide future rows even from their owner.
- Authenticated clients cannot set `scheduled_at` directly: insert/update policies require it to be null, and direct deletion is blocked until the row is published or expired. Expired own rows remain owner-readable/cleanable without becoming viewable to contacts.
- The authenticated backend API validates the owner, audience, time window (5 minutes to 30 days), expiry, media type/extension, contact eligibility, exclusions and a 50-pending-status limit. Media must be uploaded and confirmed before delivery.
- The API supports list, upload confirmation and cancellation. Cancellation marks the row private/expired, removes media through the service role, then finalizes the row.
- `src/jobs/scheduledStatuses.js` invokes the bounded `deliver_due_scheduled_statuses` RPC. The SQL worker uses `FOR UPDATE SKIP LOCKED`, publishes only ready/due statuses, snapshots selected recipients and clears the scheduled visibility gate atomically. The worker and route remain disabled unless `STATUS_SCHEDULING_ENABLED=true`.
- CI includes migration, route, worker and migration-workflow contract tests. Backend quality passed on the corrected scheduling head.
- Manual production migration workflows are now included: `.github/workflows/status-production-migrations-preview.yml` is dry-run only; `.github/workflows/apply-approved-status-migrations.yml` requires explicit boolean confirmation, main branch, production environment and an exact six-migration pending set. Neither workflow has been run; no production migration was applied.
- The six Status migrations are `20261211095000`, `20261211100000`, `20261211101000`, `20261211102000`, and `20261211103000`, and `20261211104000`. Apply only after PR #347 is reviewed/merged and the preview workflow confirms the exact pending set.


## Runtime checkpoint — private archive, Highlights and opt-in AI Studio (2026-12-11)

- 20261211104000_status_archive_highlights.sql creates the private status-archive bucket, owner-private archive/Highlight tables in the existing private schema, and service-role-only RPCs. No authenticated/anon table access or public media access is granted.
- POST /status/archive/expired copies expired media from the existing private status-media bucket into status-archive before the transactional archive finalizer removes the expired live row. Source-media cleanup is retried on list/read, and the archive worker removes retained source and archive media after 365 days.
- Archive API routes are authenticated, rate-limited, feature-gated, and always scope RPC calls to req.user.id. Media keys are validated against the owner/status naming contract; signed archive URLs expire after five minutes.
- Private Highlights support up to 20 items per Highlight and up to 20 Highlights per owner. The creation RPC locks the owner row to serialize cap checks. Highlight items cannot reference another owner's archive.
- src/jobs/accountStorageCleanup.js now includes status-archive among the user's personal buckets so account deletion cleans archived media as well as live Status media.
- POST /ai/status-caption is authenticated and uses the existing AI limiter. Input text and output suggestions are bounded; only a list of short suggestions is returned. The prompt treats user text as source content, not instructions, and preserves the source meaning/facts. The frontend requires explicit consent and never publishes a suggestion automatically.
- Existing /ai/translate is reused for opt-in Status translation. Both AI actions use the existing provider configuration and failure/cooldown handling; no new provider secret or database schema is introduced.
- New focused tests cover archive migration, owner-scoped route, retention worker, account-deletion bucket inclusion, caption validation and caption route. Backend quality passed on checkpoint 36d03f5.
- All six Status migrations remain unapplied in production. The manual preview/apply workflows are main-only; preview is dry-run only, and apply requires explicit confirmation plus an exact six-migration pending set. No production schema or data has been changed by this implementation branch.
- The archive/Highlights API and retention worker remain disabled until the migration is applied and STATUS_ARCHIVE_ENABLED=true is configured in the backend environment.


## Implementation checkpoint — runtime capabilities added (2026-12-11)

This section supersedes the earlier kickoff note that described the branch as documentation-only. The branch now includes runtime code, migrations, route/worker tests and guarded production migration workflows.

- Status reporting now resolves a report target through the canonical status visibility function, so a viewer cannot report a status they are not permitted to see. The report records the status reference and resolves the owner on the server.
- Private named audience circles are owner-scoped, bounded to 100 eligible contacts, reject self-membership and bidirectional blocks, and expand to the existing immutable per-status recipient snapshot. The existing can_view_status function remains the final visibility gate.
- Scheduled Status publishing uses private pending rows, authenticated owner-scoped endpoints, private media upload confirmation, bounded scheduling windows/queue sizes, cancellation and a SKIP LOCKED idempotent delivery worker. Unready media cannot publish.
- Archive and Highlights use a separate private storage bucket and private-schema records, owner-scoped service-role RPCs, short-lived signed media URLs and a 365-day retention cleanup worker. Source media is removed only after archive copy/finalization succeeds; account storage cleanup includes the archive bucket.
- AI caption suggestions use the authenticated AI limiter, bounded inputs/outputs and explicit prompt instructions treating user caption text as untrusted content. Suggestions do not publish content.
- Six additive migrations are included: 20261211095000, 20261211100000, 20261211101000, 20261211102000, 20261211103000 and 20261211104000. The main-only preview workflow is dry-run only; the apply workflow requires explicit boolean confirmation and revalidates the exact pending set immediately before apply.
- Backend quality passed on checkpoint 2f1d6bf, including new report, circles, scheduling, archive, retention, account-cleanup and AI caption tests.
- No production migration has been applied and no production feature flag has been enabled. The backend PR remains draft/unmerged.
- Still outside this backend slice: explicit collaboration invitation/acceptance/revocation, separately opted-in public discovery and community moderation, verified creator/business publishing, and status-specific notification delivery. These require further security and product implementation before they can be enabled.


## Release checkpoint — 2026-12-11 17:23 WAT

- Backend PR #347 is open, mergeable and draft at `f4c8fa19fade3eaa4c5469792cad637a04ecffaa`; paired frontend PR #416 is open and draft at `c861af547d3f787a71bc7eb8279636765f98cd45`.
- GitHub Actions Backend quality passed at the exact backend PR head. This confirms repository CI only; it does not prove production migration compatibility or device-level integration.
- A read-only production migration-ledger check confirms that the six Status migrations in this PR are not yet applied: `20261211095000`, `20261211100000`, `20261211101000`, `20261211102000`, `20261211103000`, and `20261211104000`. Production project remains ACTIVE_HEALTHY. No live schema or data was changed by this check.
- Do not apply these migrations from the feature branch or enable dependent production flags yet. First review the exact pending migration set after merge, run the repository's guarded main-only preview workflow, inspect its output, and use the explicit apply confirmation only after the preview is clean.
- The Status migration rollout must be coordinated with deployment of the backend routes and frontend. Keep archive/scheduling/circle/report/AI dependent UI flags disabled until the matching schema and backend are deployed and smoke-tested.
- Latest verified stop point: backend CI green at `f4c8fa1`; six Status migrations remain pending in production; no production apply or merge has occurred. Remaining backend scope includes safe discovery/public-content contracts, collaboration permissions, creator/business publishing, notification permission revalidation, and locale-aware API behavior.


## Status activity notification extension — 2026-12-11

- Added per-device status_replies_enabled and status_reactions_enabled preferences to push token records.
- New reply/reaction insert triggers emit a minimal authenticated webhook containing only activity type, status ID and actor ID. The backend confirms the activity exists and reuses the server-only get_status_report_target visibility RPC for the actor before notifying the status owner.
- Lock-screen text contains only the actor display name and a generic activity description; private Status text, reply bodies and media URLs are never included.
- Expo delivery honors independent reply/reaction preferences, existing quiet-hour/timezone and sound settings, dedicated Android status/status-silent channels, and receipt-ticket tracking.
- Frontend Notifications settings expose independent Status replies and Status reactions controls, sync them to each registered device, apply them to foreground presentation, and route notification taps to Status Updates.
- Focused frontend and backend contract tests have been added and wired into quality workflows.
- The guarded production migration set now contains seven pending Status migrations, including 20261211105000. Preview/apply workflows and exact-set tests have been updated; they remain main-only and apply still requires explicit confirmation.
- This webhook path uses the existing pg_net fire-and-forget dispatch pattern. Expo ticket/receipt tracking records provider acceptance and later receipt outcomes; it is not a guarantee of handset delivery. Device-level delivery verification remains required.


## Explicit public Status discovery — 2026-12-11

- Added owner-scoped status_discovery_preferences with discoverable=false by default and RLS restricted to the owning account.
- Added the public audience value, canonical can_view_status extension, and a database trigger that rejects a public Status unless the owner has explicitly opted in.
- The canonical visibility function still enforces expiry, scheduled-time gating, mutual blocks and owner exclusions before granting public visibility. Disabling opt-in immediately hides existing public posts from other viewers without deleting them.
- Added authenticated GET/PUT settings and a rate-limited public feed endpoint. Feed candidates are rechecked through the service-role get_status_report_target RPC before any private-bucket media URL is signed.
- Public feed creator identity is privacy-aware: profile name and avatar are returned only where the profile/photo visibility settings permit them; otherwise a generic creator label is used.
- Added backend contract tests and updated the guarded production migration workflow to an exact set of eight pending Status migrations through 20261211110000. Production preview/apply remains main-only; no migration has been applied.
- Existing public Channels already have channel owner/moderator roles, subscriptions and post moderation/reporting surfaces; a dedicated Status-to-community publishing workflow and community discovery ranking still require implementation and E2E verification.

- The authenticated create_status_update RPC now accepts the public audience, while the database trigger rejects it unless the owner opted in. Existing contacts/selected/only-me behavior and server-timed expiry remain unchanged.
- Public media signing additionally validates the canonical owner/status object-key format and allowed image/video extensions before generating a short-lived signed URL.


## Deferred schema rollout gates — 2026-12-13

The production Status migration preview/apply workflow intentionally includes only the eight approved Status migrations through `20261211110000`. Later schema-dependent features must remain unavailable until their own migrations have been applied and verified:

- `STATUS_COLLABORATION_ENABLED=true` enables the Status collaboration API and invitation-delivery worker only after `20261212153628_status_collaboration_invites.sql` is applied.
- `STATUS_VERIFIED_PUBLISHER_ENABLED=true` enables applicant/admin creator-verification APIs and Status-to-Channel share publishing/reading only after `20261212225742_status_verified_publisher_and_community_shares.sql` is applied.
- `STATUS_ACTIVITY_PUSH_OUTBOX_ENABLED=true` enables the Status activity outbox worker only after `20261212231517_status_activity_push_outbox.sql` is applied.

All three flags are off unless explicitly set to the literal value `true`. Do not enable them as part of the initial eight-migration rollout. Their contract suites run in backend quality CI.


## Initial Status API rollout flags — 2026-12-13

The first eight approved Status migrations are deployed as one guarded release. To avoid serving schema-dependent endpoints during the code-before-migration deployment window, keep these server flags disabled until the production migration preview succeeds and the exact migration set is applied:

- `STATUS_REPORTS_ENABLED=true` enables Status-ID reporting inside the existing safety report API after migrations `20261211095000` and `20261211100000` are applied. Generic user/message reports remain available while Status reporting is disabled.
- `STATUS_PUBLIC_DISCOVERY_ENABLED=true` mounts the public Status discovery API after migration `20261211110000` is applied, but only when `STATUS_REPORTS_ENABLED=true` is also set so every discoverable Status remains reportable.
- `STATUS_SCHEDULING_ENABLED=true` mounts scheduled Status APIs and starts its delivery worker after migration `20261211103000` is applied.
- `STATUS_ARCHIVE_ENABLED=true` mounts private archive/Highlight APIs and starts retention cleanup after migration `20261211104000` is applied.
- `STATUS_COLLABORATION_ENABLED`, `STATUS_VERIFIED_PUBLISHER_ENABLED`, and `STATUS_ACTIVITY_PUSH_OUTBOX_ENABLED` remain separate later-migration flags as documented above.

Every flag defaults to disabled. Enable only the features whose schema has been applied and smoke-tested; never enable all flags merely because the backend deployment is healthy.


## Status-only migration workspace boundary — 2026-12-13

The protected Status preview/apply workspaces exclude four unrelated migrations that are still pending in the production ledger and must be reviewed/released independently: `20261120120000_durable_worker_claim_leases.sql`, `20261120140000_list_my_auth_sessions.sql`, `20261209070000_live_event_invite_delivery_outbox.sql`, and `20261209080000_live_stream_invite_delivery_outbox.sql`. They are not silently folded into the eight-migration Status release. The three later Status migrations for collaboration, verified publisher/community shares and activity outbox remain excluded as well. The preview must report exactly the eight approved Status migrations; if any other migration appears pending, it must stop without applying changes.
