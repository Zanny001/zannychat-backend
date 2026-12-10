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

## 3. Nigerian tax timing

The Federal Ministry of Finance announced three 2026 tax instruments signed on 30 November 2026, with an effective date of 1 January 2027. The instruments include the VAT (Modification) Order 2026, Deduction of Tax at Source (Withholding) Regulations 2026 and Income Tax (Significant Economic Presence) Order 2026.

The effective date is in the future relative to this review date. Do not apply those instruments prematurely. Equally, do not assume that the existing tax treatment remains unchanged after 1 January 2027. Obtain a written determination from a qualified Nigerian tax professional on:
- ZannyChat's legal entity and registration position;
- VAT treatment of digital goods, platform services and provider fees;
- withholding obligations, thresholds, exemptions and filing responsibilities;
- whether creator payouts create any withholding or reporting obligations;
- cross-border creator and payment-provider treatment;
- evidence and invoice/receipt retention.

Official announcement: https://www.finance.gov.ng/post?slug=FEDERAL+GOVERNMENT+APPROVES

## 4. Activation controls

Until the above is approved and tested:
- Keep `LIVE_CREATOR_REVENUE_SETTLEMENT_READY` false or unset.
- Keep paid LIVE Sparks purchase activation disabled unless each enabled provider rail has passed the complete purchase/refund/dispute reconciliation acceptance.
- Keep payout transfers independently disabled until beneficiary verification, transfer fee/duty treatment, idempotency, webhook verification and a real test-mode payout cycle pass.
- Do not mark a policy active merely because a draft exists.
- Keep creator payout review separate from permission to initiate transfers.
- Preserve the creator's tier and basis-point share snapshot on every earnings ledger entry.

A finance administrator may prepare an inactive draft after the owner approves the clearance period and minimum withdrawal. Draft creation must not enable earnings or payouts.
