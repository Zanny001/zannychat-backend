# Google Play Sparks production configuration checklist

This service verifies Google Play consumable Sparks purchases on the backend. Keep
billing disabled until the complete provider setup and a real license-tester
purchase/refund cycle have passed.

## Render environment

Set these on the backend service only. Never add service-account credentials to
the mobile app, an `EXPO_PUBLIC_*` variable, source control, or build artifacts.

| Variable | Value / source |
| --- | --- |
| `LIVE_GOOGLE_PLAY_BILLING_ENABLED` | Keep `false` until the release gates below pass. |
| `GOOGLE_PLAY_PACKAGE_NAME` | `com.zannychat.app` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Complete Google Play Developer API service-account JSON; store as a Render secret. |
| `GOOGLE_PLAY_PUBSUB_AUDIENCE` | `https://zannychat-backend-1.onrender.com/webhooks/google-play/` (must exactly match the push subscription's OIDC audience). |
| `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL` | Email of the service account selected for authenticated Pub/Sub push delivery; this is distinct from the Play Developer API service account. |

The Render blueprint declares these values as secrets or safe disabled defaults.
It does not create Google credentials, grant Play Console access, create products,
or enable billing.

RTDN notification authentication is independent of the new-purchase checkout flag.
After the server credentials and Pub/Sub OIDC settings are configured, you can
send and verify test notifications while `LIVE_GOOGLE_PLAY_BILLING_ENABLED`
remains `false`; enabling new purchases remains a separate release gate.

## Google Play Console and Google Cloud

1. Confirm the Android app is registered in Play Console with package name
   `com.zannychat.app`.
2. Create each Sparks item as a consumable one-time product. Record the exact
   product ID and Nigerian price from Play Console; do not invent either value.
3. Confirm the product is available to the Nigeria Play country and that the
   configured price corresponds to the NGN amount entered in ZannyChat's
   inactive catalogue draft (minor units: kobo).
4. Enable the Google Play Developer API in the Google Cloud project.
5. Create a dedicated Play Developer API service account. Grant it only the
   Play Console app permissions needed to read orders and purchases, consume
   purchases, and inspect voided purchases. Link it to the correct Play Console
   developer account. Store its complete JSON key only in Render's
   `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` secret field. Do not commit it.
6. Create a Pub/Sub topic, for example `zannychat-play-rtdn`, and grant
   `google-play-developer-notifications@system.gserviceaccount.com` the
   Pub/Sub Publisher role on that topic. In Play Console's real-time developer
   notifications settings, enter the full topic name
   `projects/PROJECT_ID/topics/zannychat-play-rtdn`, send a test message, and
   enable one-time product and voided-purchase notifications.
7. Create an authenticated push subscription for that topic:
   - **Endpoint:** `https://zannychat-backend-1.onrender.com/webhooks/google-play/`
   - **OIDC audience:** use that same exact endpoint string. The backend compares
     the token's `aud` claim against `GOOGLE_PLAY_PUBSUB_AUDIENCE`.
   - **Authentication service account:** choose a dedicated service account
     whose email you will put in `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL`.
   - Grant the Pub/Sub service agent
     `service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com` the
     `roles/iam.serviceAccountTokenCreator` role on that push-auth service
     account so Pub/Sub can mint its OIDC token.
8. Set `GOOGLE_PLAY_PUBSUB_AUDIENCE` to the exact endpoint above and
   `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL` to the push-auth service
   account's email. These are different identities: the Play API service
   account verifies purchases; the push-auth service account authenticates
   Pub/Sub delivery.
9. Keep all three Google credentials/audience settings on Render only. Never
   place the JSON key or server-side values in the app, GitHub, or
   `EXPO_PUBLIC_*` variables.

## ZannyChat catalogue

1. An authorised operator creates an inactive `google_play` package draft using
   the exact Play Console product ID, Sparks quantity, NGN price in kobo, and
   display order.
2. Compare the product ID, country availability, and displayed NGN price
   against Play Console before activation.
3. Activate only after the store product is live/available and a test build can
   query it. The backend still refuses to credit a purchase unless Google
   verifies its product ID, completed state, account binding, country, order
   total, and developer proceeds.

## Required release tests

- Purchase succeeds for a registered license tester and credits exactly once.
- A repeated verification of the same purchase token does not credit twice.
- Pending or declined payment does not credit Sparks.
- A token linked to another ZannyChat account is rejected.
- A non-Nigeria purchase and a mismatched product/price are rejected.
- A consumed token cannot be used to create a second credit.
- Pub/Sub push requests without a valid Google OIDC token are rejected.
- A Google Play voided-purchase notification is independently verified and
  reconciled; replayed notifications do not create duplicate reversals.
- The app finalizes/consumes the store transaction only after successful
  backend verification, and purchase history/wallet balances reconcile.

## Enablement rule

Do not set `LIVE_GOOGLE_PLAY_BILLING_ENABLED=true` until all provider setup,
catalogue review, and release tests are complete. Do not enable LIVE creator
payout transfers as part of this work; purchase verification and creator
withdrawals are separate release gates.
