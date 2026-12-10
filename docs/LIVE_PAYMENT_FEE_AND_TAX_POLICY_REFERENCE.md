# LIVE payment fee and tax policy reference

Last reviewed: 2026-12-10

This document records public provider pricing inputs for finance review. It is not a signed ZannyChat commercial policy, legal opinion, tax opinion, or confirmation of the rates on ZannyChat's merchant account. Verify the actual merchant dashboard, settlement reports, contract, and tax advice before configuring or activating creator earnings.

## 1. Paystack published Nigeria pricing reference

Paystack's published standard pricing currently lists:

| Payment / transfer rail | Published standard rate |
| --- | --- |
| Local NGN transactions | 1.5% + ₦100; the ₦100 component is waived below ₦2,500; local transaction fees are capped at ₦2,000 |
| International NGN card transactions (Visa, Mastercard, Verve) | 3.9% + ₦100 |
| International NGN American Express | 4.5% |
| USD card transactions for Nigeria merchants | 3.9% for Visa, Mastercard and Verve; confirm the actual currency/rail in the merchant account |
| Dedicated virtual accounts | 1% per transaction, capped at ₦300 |
| Bank transfers sent from Paystack balance | ₦10 up to ₦5,000; ₦25 from ₦5,001 to ₦50,000; ₦50 above ₦50,000 |

Paystack also documents a ₦50 stamp-duty charge on transfers of ₦10,000 or more from a merchant's Paystack balance, separate from the transfer fee. Its documentation states an exemption for merchants officially registered and approved for payroll processing. Do not assume ZannyChat has that payroll exemption.

Sources (official Paystack):
- Transaction pricing: https://support.paystack.com/en/articles/2130306
- Transfers pricing: https://support.paystack.com/en/articles/2130370
- Stamp duty on NGN transfers: https://support.paystack.com/en/articles/7573314
- Public pricing page: https://paystack.com/pricing

Paystack may offer custom pricing and rates can change. These published values must never be hard-coded as the actual merchant fee when a verified transaction response or settlement report provides the actual fee. Keep each payment rail and currency distinct.

## 2. Creator revenue-share calculation boundary

The approved creator share schedule remains:

| Tier | Creator share | Platform share |
| --- | ---: | ---: |
| Standard | 75% | 25% |
| Verified high-performing | 77% | 23% |
| Elite | 80% | 20% |

These percentages apply to eligible net provider proceeds from purchased Sparks allocated to gifts, not gross customer charge, raw Sparks face value, promotional Sparks, or PK points.

For every provider rail, finance must verify and document:
1. Gross amount charged and currency.
2. Actual provider/store fee and any fee tax shown by the provider.
3. Refunds, reversals, voids and chargeback adjustments.
4. Net proceeds actually attributable to the purchase.
5. The creator and platform share calculated from that net amount.
6. The payout transfer fee and any transfer duty as a separate settlement cost.

Do not deduct payout transfer fees, stamp duty, VAT, withholding tax, or any other cost from creator earnings unless a lawful, contractually disclosed and approved policy explicitly assigns that cost. Do not deduct the same provider fee twice.

## 3. Refund and dispute operating constraints

Paystack's current refund guidance states that its original transaction processing charges are non-refundable. Refunds may be deducted from pending payouts or, for eligible registered businesses, the Paystack balance. Refund initiation is not the same as successful completion: track the provider's `refund.pending`, `refund.processing`, `refund.processed` and `refund.failed` notifications and reconcile the final provider status before releasing or reversing any held Sparks or creator earnings.

From 15 October 2026, Paystack's published refund guidance applies a one-year refund window to card, bank-transfer, mobile-money and other payment channels. The same one-year age restriction applies to disputes. The exact eligibility of each transaction must be checked with Paystack before creating a refund or dispute response.

Paystack provides API operations to create full or partial refunds, list/fetch refunds, list/fetch disputes, obtain a signed evidence-upload URL, add dispute evidence, update a dispute and resolve it. A dispute evidence workflow needs a private receipts repository and must submit only verified purchase/delivery evidence. Do not put customer email, phone, identity or receipt contents into the general-purpose risk queue or client logs.

Sources (official Paystack):
- Refund API: https://paystack.com/docs/api/refund/
- Refund notifications and partial refunds: https://docs-v2.paystack.com/docs/payments/refunds/
- Refund windows and non-refundable transaction fees: https://support.paystack.com/en/articles/2127106
- Dispute API: https://paystack.com/docs/api/dispute/
- Dispute operations guide: https://docs-v2.paystack.com/docs/payments/manage-disputes/

Creator accounting boundary:
- Reverse the eligible creator earnings attributable to a confirmed refund using the original earning snapshots and actual refunded amount.
- Keep non-refundable provider charges visible as a platform settlement cost unless a separately approved and lawful contract explicitly assigns them elsewhere.
- Do not reverse earnings when a refund is merely pending or processing; hold the affected balance until the provider confirms the final result.
- A failed refund must restore the appropriate held amount and must not leave creator earnings permanently reversed.
- Never treat a dispute as a refund until the provider confirms its resolution and any resulting refund.

## 4. Nigerian tax timing

The Federal Ministry of Finance announced three 2026 tax instruments signed on 30 November 2026, with an effective date of 1 January 2027. The instruments include the VAT (Modification) Order 2026, Deduction of Tax at Source (Withholding) Regulations 2026 and Income Tax (Significant Economic Presence) Order 2026.

The effective date is in the future relative to this review date. Do not apply those instruments prematurely. Equally, do not assume that the existing tax treatment remains unchanged after 1 January 2027. Obtain a written determination from a qualified Nigerian tax professional on:
- ZannyChat's legal entity and registration position;
- VAT treatment of digital goods, platform services and provider fees;
- withholding obligations, thresholds, exemptions and filing responsibilities;
- whether creator payouts create any withholding or reporting obligations;
- cross-border creator and payment-provider treatment;
- evidence and invoice/receipt retention.

Official announcement: https://www.finance.gov.ng/post?slug=FEDERAL+GOVERNMENT+APPROVES

## 5. Paystack webhook-signing readiness

The backend verifies the timestamped `Paystack-Signature` header with `PAYSTACK_WEBHOOK_SECRET` (and the optional previous secret during rotation). It supports the legacy `X-Paystack-Signature` header with `PAYSTACK_SECRET_KEY` only while Paystack is still sending the legacy header.

The Render service's direct environment-variable listing contains `PAYSTACK_SECRET_KEY` but does not list `PAYSTACK_WEBHOOK_SECRET` or `PAYSTACK_WEBHOOK_SECRET_PREVIOUS`. Render's listing omits variables inherited from linked environment groups, so those groups must also be checked before declaring the signing secret absent. The backend can verify legacy signatures with the API secret, but it cannot verify timestamped signing-secret webhooks unless the matching `whsec_` value is available to the process. If a signing secret has already been generated in the Paystack Dashboard but is not available to the process, Paystack's timestamped events will be rejected. Do not generate or rotate the signing secret without first coordinating the secret deployment.

Before switching to timestamped signatures:
1. Generate separate test-mode and live-mode webhook signing secrets in Paystack Dashboard.
2. Add the matching secret to the corresponding Render environment as `PAYSTACK_WEBHOOK_SECRET`; during rotation, temporarily retain the previous value in `PAYSTACK_WEBHOOK_SECRET_PREVIOUS`.
3. Confirm the endpoint verifies the timestamped header using the exact raw body and a five-minute timestamp tolerance.
4. Trigger test-mode payment, refund and transfer events; confirm HTTP 200 and the expected ledger reconciliation.
5. Only then enable risk-webhook readiness for the relevant purchase provider.

Never paste either signing secret into ChatGPT, GitHub issues, logs or source code.

Sources (official Paystack):
- Webhook signing secrets and legacy header transition: https://paystack.com/docs/payments/webhooks/
- Restricted API keys and webhook signing secrets: https://support.paystack.com/en/articles/11633026

## 6. Activation controls

Until the above is approved and tested:
- Keep `LIVE_CREATOR_REVENUE_SETTLEMENT_READY` false or unset.
- Keep paid LIVE Sparks purchase activation disabled unless each enabled provider rail has passed the complete purchase/refund/dispute reconciliation acceptance.
- Keep payout transfers independently disabled until beneficiary verification, transfer fee/duty treatment, idempotency, webhook verification and a real test-mode payout cycle pass.
- Do not mark a policy active merely because a draft exists.
- Keep creator payout review separate from permission to initiate transfers.
- Preserve the creator's tier and basis-point share snapshot on every earnings ledger entry.

A finance administrator may prepare an inactive draft after the owner approves the clearance period and minimum withdrawal. Draft creation must not enable earnings or payouts.
