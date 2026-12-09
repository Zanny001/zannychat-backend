# Platform Admin API — Verified Gap Inventory

This document tracks backend prerequisites for the ZannyChat Admin platform command centre. It is intentionally evidence-based: a mobile-client endpoint is not treated as an admin endpoint, and a table is not treated as a moderation workflow merely because it stores reports.

## Verified current backend state

### Authentication and authorization
- `src/routes/adminAuth.js` exposes dedicated administrator login and session verification.
- `src/middleware/requireAdminSession.js` validates signed independent admin sessions and retains a legacy Supabase-auth fallback unless `ADMIN_AUTH_ONLY=true`.
- The current independent token role is the generic `admin`; there is no general platform staff RBAC/permission matrix.
- LIVE economy administration is separately protected by `LIVE_ECONOMY_ADMIN_USER_IDS` in the dedicated LIVE economy routers.
- Payout review has its own route and permission boundary. This separation must remain intact.

### Existing user-facing routes — not staff tools
- `src/routes/safety.js` supports a user's own block/unblock/list and report submission.
- The `reports` table created by `0006_safety_reactions_and_hardening.sql` stores reporter, reported user, optional message, reason and creation time. Client RLS lets a reporter submit and read only their own reports.
- There is no staff report queue, assignment, case status, severity, reviewer note, disposition, appeal, or moderation-action audit model in that migration.
- `src/routes/account.js` provides account deletion, not staff account management.
- Conversations, calls, channels, discovery and LIVE client routes are product APIs; they must not be repurposed as staff administration endpoints.

### Existing operational endpoints
- `/health/live` and `/health/ready` provide process liveness and bounded database readiness.
- LIVE economy has dedicated policy, Spark catalogue, reconciliation and payout-review admin routes.
- `requestObservability` logs matched route templates and intentionally avoids raw URLs, query strings and payloads.

## Required backend foundation

### Platform staff authorization
Create a dedicated platform-admin permission boundary, separate from LIVE economy and payout review:
- Independent session authentication remains mandatory.
- Require an explicit platform staff allowlist or a server-side role/permission registry.
- Permissions must be named scopes (for example `platform.overview.read`, `users.read`, `users.restrict`, `safety.cases.read`, `safety.cases.resolve`, `live.rooms.read`, `live.rooms.moderate`, `finance.read`, `payouts.review`, `platform.audit.read`, `staff.access.manage`).
- Never infer payout authority from platform-admin or LIVE-economy authority.
- Fail closed when permission configuration is missing or malformed.
- Every mutation must check scope on the backend, not just hide a browser control.

### Overview read model
Provide a bounded `GET /admin/platform/overview` endpoint:
- Return only counts/aggregates that have verified source tables and precise definitions.
- Return explicit `available`, `unavailable`, and source timestamp metadata per metric.
- Use bounded exact-count queries or maintained aggregate tables; avoid full table downloads.
- Initial candidates: profile count, pending report count once a case lifecycle exists, current LIVE room count if a reliable active-room source is confirmed, service readiness and recent operational alert counts when a durable source exists.
- Do not expose message text, emails, tokens, payment credentials, or user-level records in the overview response.
- Do not substitute zero when a query fails.

### Trust & Safety case lifecycle
Keep the original user report record immutable. Add a separate case/workflow model with:
- report reference, queue status, severity, category, assignment, timestamps and SLA fields;
- internal notes with author and timestamps, access-controlled separately from reporter-visible data;
- decision/disposition and linked enforcement action;
- appeal/review state and reversal history where policy requires;
- append-only action log with actor, scope, reason, outcome, request ID and timestamps.
- Evidence access must be least-privilege and should not expose unrelated private conversation content.
- Human review is required for consequential enforcement; automation can prioritize or flag but must not silently issue severe penalties.

### User and creator operations
Before exposing staff user lookup or controls:
- define which profile/auth fields may be viewed by each role;
- use paginated search and privacy-safe filters;
- create explicit account restriction/suspension/restore workflows with reason, duration, actor, idempotency and audit;
- do not allow direct arbitrary profile mutation or manual auth-user deletion from the dashboard.

### Audit and security
- Append-only audit records for all administrative reads that expose sensitive records and all mutations.
- Record actor, permission scope, target, action, reason, before/after summary, request/correlation ID, timestamp and outcome.
- Redact credentials, session tokens, message bodies and unnecessary personal data from logs.
- Add tests for unauthenticated, wrong-role, missing-scope, malformed configuration, rate-limit, idempotency, and audit-write failure paths.

## Delivery tracking

1. [x] Inspect admin auth, route mounts, safety routes, current report schema and health probes.
2. [x] Establish that existing user-facing report/block endpoints do not provide staff moderation.
3. [ ] Implement platform staff permission boundary and safe overview read model.
4. [ ] Implement moderation case schema, staff queue/read APIs and append-only audit.
5. [ ] Implement scoped user/creator investigation and controlled account actions.
6. [ ] Implement LIVE operations read model and scoped moderation controls.
7. [ ] Implement finance/ledger visibility with payout-review isolation.
8. [ ] Add integration/security tests and production smoke tests for each workflow.

## Non-negotiable release gates

- No direct browser access to Supabase service-role credentials.
- No admin action without backend scope enforcement and audit.
- No invented metrics or success states.
- No payout execution or permission widening as a side effect of platform-admin work.
- Migrations must be additive, reviewed, tested and applied through the established deployment workflow.
- Merge only after required CI checks pass; verify the production deployment and safe smoke tests.
