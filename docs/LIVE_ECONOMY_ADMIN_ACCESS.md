# LIVE economy administrator authorization

The LIVE Sparks catalogue, reward-policy, and economy-reconciliation APIs require an independent administrator session AND an explicit backend allowlist entry. The login credentials are not the Supabase login used by the ZannyChat app.

## Existing audit actor UUID

The database audit RPCs record an internal UUID in the admin_id / created_by fields. This UUID is an audit actor reference only; it is not used to authenticate the administrator.

1. Open the ZannyChat Supabase project dashboard and select SQL Editor.
2. Run the following query for the existing account UUID that is already authorized for LIVE economy administration:

```sql
select id from auth.users where lower(email) = lower('YOUR_EXISTING_ZANNYCHAT_ACCOUNT_EMAIL');
```

3. Confirm that this is the intended audit actor UUID. Do not use a display name or email as the UUID.

## Backend environment

Keep LIVE_ECONOMY_ADMIN_USER_IDS as a comma-separated list of UUIDs for authorized audit actors. The existing authorized UUID can remain in this list. This is a second authorization check, not a login mechanism.

Configure the independent credentials described in docs/INDEPENDENT_ADMIN_AUTH.md:

- ADMIN_AUTH_JWT_SECRET: a strong random signing secret.
- ADMIN_AUTH_USERS: JSON records containing a dedicated admin email, the existing audit actor UUID, and a salted scrypt password hash.

Generate the password hash locally with scripts/generate-admin-password-hash.cjs. Do not commit it or send it in chat. Store ADMIN_AUTH_JWT_SECRET and ADMIN_AUTH_USERS only in Render environment settings.

## Permission separation

Do not set `LIVE_PAYOUT_ADMIN_USER_IDS` to `true`. Payout identity review is a separate permission from Sparks catalogue access and must not be granted by enabling the independent admin login. Do not activate payout transfers or creator withdrawals as part of this authentication change.

## Safety

- Never put a service-role key, Google service-account JSON, password, password hash, or JWT signing secret in GitHub or browser-visible environment variables.
- Disable an administrator immediately by setting enabled=false in ADMIN_AUTH_USERS and redeploying the backend.
- Admin sessions expire after two hours. Rotating ADMIN_AUTH_JWT_SECRET invalidates all outstanding admin sessions.
