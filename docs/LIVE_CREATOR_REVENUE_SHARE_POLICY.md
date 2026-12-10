# LIVE creator revenue-share policy

## Approved share rates

| Creator tier | Creator share | ZannyChat share |
|---|---:|---:|
| Standard | 75% | 25% |
| Verified high-performing | 77% | 23% |
| Elite | 80% | 20% |

The percentages apply to eligible net provider proceeds from purchased Sparks allocated to gifts. They do not apply to raw Sparks face value, promotional Sparks, PK points, or unverified purchases.

## Tier assignment

- Standard is the default tier.
- 77% and 80% are manually assigned only after an authorized LIVE economy administrator review.
- Premium assignments require a business reason and an internal evidence reference. Do not store identity documents or sensitive personal data in the reference.
- A tier change affects new eligible gift earnings only. Each earnings ledger row snapshots the exact tier and basis-point share applied at the time of accrual.
- PK scoring remains a separate points system and does not create cash earnings.

## Current Standard policy draft

The owner-approved Standard policy draft is recorded in production with:

- Creator share: 75% (7,500 basis points).
- Earnings clearance: 48 hours.
- Minimum withdrawal: ₦5,000 (500,000 kobo).

The draft is **inactive**. Production verification currently shows zero active reward rules and one inactive Standard draft. This records the commercial settings only; it does not start creator earnings, activate Sparks packages, or enable withdrawals or transfers. The draft and its creation are recorded in the append-only finance audit.

## Settlement readiness and activation gate

The Standard policy draft is configured but remains inactive unless and until LIVE_CREATOR_REVENUE_SETTLEMENT_READY=true is deliberately approved. That flag must remain unset or false until finance/operations has verified, end to end:

1. The actual provider proceeds basis for each enabled payment rail.
2. Provider processing/store fees and any applicable transaction taxes are correctly represented without double deduction.
3. Refunds, voids and chargebacks reverse or hold the original creator liability correctly.
4. Gift allocations, creator earnings, PK attribution and reconciliation agree for a test purchase/refund cycle.

The current purchase ledger records provider fee deductions, including the verified Google Play developer-proceeds basis and Paystack transaction fee. It does not yet hold a separate universally verified tax amount for every provider. Therefore the activation gate must remain closed until the tax treatment is confirmed and represented correctly. Do not set the flag merely to bypass the block.

## Payout separation

This policy does not enable withdrawals, bank verification, or payout transfers. Payout-profile verification is separately permissioned through finance.payouts.review; that role does not activate a reward rule or enable transfer execution. All payout gates remain independently controlled.
