# Independent ZannyChat Admin authentication

The admin console uses a dedicated credential store and short-lived backend-signed sessions. It does not authenticate administrators with Supabase Auth.

## Render backend environment

Configure these values on the ZannyChat backend service before enabling the new dashboard login:

- `ADMIN_AUTH_JWT_SECRET`: a random secret of at least 48 characters (use 64 random bytes encoded as hex).
- `ADMIN_AUTH_USERS`: JSON array of administrator records. Each record has `email`, `adminId`, `passwordHash`, and optional `enabled` (defaults to enabled).
- `ADMIN_AUTH_ONLY`: set to `true` after the independent dashboard is deployed and verified. This disables the temporary legacy Supabase-token fallback for admin routes. Leave unset during the coordinated transition only.

Example shape (replace every placeholder; never paste an actual password or hash into source control):

```json
[
  {
    "email": "admin@example.com",
    "adminId": "EXISTING_AUTHORIZED_ADMIN_UUID",
    "passwordHash": "scrypt$32768$8$1$SALT_HEX$HASH_HEX",
    "enabled": true
  }
]
```

The `adminId` is an internal audit actor UUID. It must already be explicitly authorized by `LIVE_ECONOMY_ADMIN_USER_IDS` for LIVE economy operations. It is not used to sign in, and no Supabase Auth session is requested or accepted by the admin API routes.

## Generate values safely

Run locally in a trusted terminal:

```sh
openssl rand -hex 64
node scripts/generate-admin-password-hash.cjs "YOUR-UNIQUE-PASSWORD-AT-LEAST-16-CHARS"
```

Use the first output for `ADMIN_AUTH_JWT_SECRET`; use the second output as the `passwordHash` value. Do not commit generated values, put them in GitHub, or send them in chat. Store them only in Render environment settings and the password in a password manager.

## Safe deployment sequence

1. Configure ADMIN_AUTH_JWT_SECRET and ADMIN_AUTH_USERS in Render before deploying the new dashboard.
2. Deploy the backend. During the transition, ADMIN_AUTH_ONLY may remain unset so the current dashboard's Supabase staff session continues to work.
3. Deploy the independent-login dashboard and verify a fresh administrator login plus the protected LIVE economy screens.
4. Set ADMIN_AUTH_ONLY=true in Render and redeploy. This disables Supabase Auth tokens on the admin-only API routes; the new independent admin session remains accepted.
5. Confirm the old Supabase login no longer authorizes any admin operation.

Do not leave the compatibility period open longer than needed.

## Session and protection model

- Passwords are stored as salted scrypt hashes; plaintext passwords are never stored.
- Login is rate limited to five attempts per 15 minutes per source IP.
- Successful login returns a backend-signed HS256 bearer token with a two-hour lifetime.
- Every independent admin request verifies the signature, issuer, audience, expiry, and current enabled status of the account.
- ADMIN_AUTH_ONLY=true disables the temporary Supabase-auth compatibility path.
- Admin routes continue to enforce the existing LIVE economy UUID allowlist and audit actor identity.
- Payout review remains a separate permission and is not granted by this authentication system.
- Disabling an account in `ADMIN_AUTH_USERS` invalidates its outstanding tokens on the next request.

This is the backend foundation. The dashboard must store the returned token only in a Secure, HttpOnly, SameSite=Strict cookie and proxy protected requests server-side. Do not store the token in localStorage or expose it to client JavaScript.
