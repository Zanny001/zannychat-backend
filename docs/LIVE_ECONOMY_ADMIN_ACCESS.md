# LIVE economy administrator authorization

LIVE Sparks catalogue, creator reward-policy, and economy-reconciliation routes require an independent administrator session and the appropriate platform finance permission. They no longer use a second LIVE_ECONOMY_ADMIN_USER_IDS allowlist check.

## Audit actor identity

The admin session's adminId is an internal UUID used for audit attribution. It must correspond to an enabled row in private.platform_admin_staff. It is not a password, login credential, or authorization grant by itself.

To confirm the existing account UUID in a trusted Supabase SQL session:

```sql
select id from auth.users where lower(email) = lower('YOUR_EXISTING_ZANNYCHAT_ACCOUNT_EMAIL');
```

The account must also have an enabled platform staff record and the required role permissions.

## Finance permission model

- finance.economy.read: view reward policies, creator tier history, and aggregate economy reconciliation.
- finance.economy.manage: create policy drafts, assign creator reward tiers, and perform other economy management actions.
- finance.economy.manage is granted only to the existing super_admin role.
- finance.payouts.review and any payout-execution permission remain separate. Economy management does not grant payout access.

If the dashboard reports access restricted, verify the independent session, the enabled platform staff record, and the required finance permission. Do not add the account to a duplicate UUID allowlist as a workaround.

## Independent login configuration

Configure the independent credentials described in docs/INDEPENDENT_ADMIN_AUTH.md:

- ADMIN_AUTH_JWT_SECRET: a strong random signing secret.
- ADMIN_AUTH_USERS: JSON records containing the dedicated admin email, audit actor UUID, and salted scrypt password hash.

Generate the password hash locally with scripts/generate-admin-password-hash.cjs. The script prompts interactively. Do not commit it or send it in chat. Store ADMIN_AUTH_JWT_SECRET and ADMIN_AUTH_USERS only in Render environment settings.

LIVE_ECONOMY_ADMIN_USER_IDS is deprecated for the finance routes described here. Existing Render values can remain during cleanup; they are not the authorization source.

## Payout separation

Creator payout-profile verification uses an independent administrator session and the dedicated `finance.payouts.review` permission. The permission is assigned through the platform staff role registry (normally `payout_reviewer`); it is not inherited from `finance.economy.manage`. The legacy `LIVE_PAYOUT_ADMIN_USER_IDS` environment-variable allowlist is not an authorization source and should not be configured as a workaround. This permission controls identity-verification review only; it does not authorize payout execution or enable transfers.

Do not activate payout transfers or creator withdrawals as part of the independent-login or finance-dashboard changes.

## Safety

- Never put a service-role key, Google service-account JSON, password, password hash, or JWT signing secret in GitHub or browser-visible environment variables.
- Disable an administrator by setting enabled=false in ADMIN_AUTH_USERS and redeploying the backend.
- Admin sessions expire after two hours. Rotating ADMIN_AUTH_JWT_SECRET invalidates all outstanding admin sessions.
