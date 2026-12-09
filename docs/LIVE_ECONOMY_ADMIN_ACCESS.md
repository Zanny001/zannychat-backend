# LIVE economy administration access

The LIVE Sparks catalogue, reward-policy, and economy-reconciliation screens are
restricted to accounts explicitly listed in the backend environment variable
`LIVE_ECONOMY_ADMIN_USER_IDS`. The frontend only displays these tools after the
backend confirms access; hiding the screen is not the security boundary.

## Find the correct Supabase Auth user UUID

1. Open the ZannyChat Supabase project dashboard and select **SQL Editor**.
2. Run this query after replacing the email with the email used to sign in to
   the ZannyChat account that should administer the LIVE economy:

   ```sql
   select id
   from auth.users
   where lower(email) = lower('YOUR_ZANNYCHAT_LOGIN_EMAIL');
   ```

3. Confirm that the returned account is yours. Copy the UUID from the `id`
   column. Do not use a username, display name, email address, or the literal
   word `true`.

## Enable catalogue and reward-policy administration

In Render, open the ZannyChat backend service and add:

- Key: `LIVE_ECONOMY_ADMIN_USER_IDS`
- Value: the exact Supabase Auth UUID returned above.

For more than one trusted operator, use a comma-separated list of UUIDs. Keep
this list limited to named operators who need access. The server verifies the
signed-in user's Supabase ID against this allowlist on every admin request.

After saving the environment variable and the service redeploys, sign in to
ZannyChat with that same account. The restricted LIVE economy tools should then
appear in LIVE settings. The Sparks catalogue screen can create inactive drafts
and activate a package only after a separate confirmation.

## Payout review is a separate permission

Do not set `LIVE_PAYOUT_ADMIN_USER_IDS` to `true`. If payout identity review is
needed, set it to the same kind of comma-separated Supabase Auth UUID list, but
only after deciding which trusted operator should be allowed to review creator
payout identities. This permission is separate from Sparks catalogue access.

## Safety

- Never put a service-role key, Google service-account JSON, or other secret in
  either allowlist.
- Do not grant access by guessing a user ID or by selecting an arbitrary
  existing profile.
- The admin screens do not enable purchases, creator withdrawals, or provider
  transfers. Those remain controlled by their own independent backend gates.
