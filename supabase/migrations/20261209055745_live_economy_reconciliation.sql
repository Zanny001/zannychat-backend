-- Read-only integrity diagnostics for the LIVE Sparks and creator-cash ledgers.
-- Returns aggregate counts only; never exposes user IDs or payment identifiers.
BEGIN;

CREATE OR REPLACE FUNCTION public.reconcile_live_economy()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_wallet_lot_balance_mismatches bigint := 0;
  v_paid_purchase_missing_lot bigint := 0;
  v_paid_purchase_missing_grant bigint := 0;
  v_purchase_lot_mismatches bigint := 0;
  v_gift_amount_mismatches bigint := 0;
  v_gift_missing_spend_ledger bigint := 0;
  v_spend_ledger_missing_gift bigint := 0;
  v_purchased_spend_allocation_mismatches bigint := 0;
  v_earning_missing_gift bigint := 0;
  v_earning_value_mismatches bigint := 0;
  v_processing_payout_missing_transfer_code bigint := 0;
  v_paid_payout_missing_transfer_code bigint := 0;
  v_payout_beneficiary_mismatches bigint := 0;
  v_open_risk_events bigint := 0;
  v_unmatched_risk_events bigint := 0;
  v_failed_risk_events bigint := 0;
  v_spark_packages bigint := 0;
  v_active_spark_packages bigint := 0;
  v_active_reward_rules bigint := 0;
  v_paid_purchases bigint := 0;
  v_gift_transactions bigint := 0;
  v_creator_earnings bigint := 0;
  v_payouts bigint := 0;
  v_issue_count bigint := 0;
BEGIN
  -- The aggregate Sparks balance must equal the sum of all remaining source lots.
  WITH lot_balances AS (
    SELECT user_id, SUM(remaining_sparks)::bigint AS remaining_sparks
    FROM public.live_spark_lots
    WHERE user_id IS NOT NULL
    GROUP BY user_id
  )
  SELECT COUNT(*) INTO v_wallet_lot_balance_mismatches
  FROM (
    SELECT COALESCE(w.user_id, l.user_id) AS user_id
    FROM public.live_gift_wallets w
    FULL JOIN lot_balances l ON l.user_id = w.user_id
    WHERE COALESCE(w.balance_sparks, 0) <> COALESCE(l.remaining_sparks, 0)
  ) mismatches;

  SELECT COUNT(*) INTO v_paid_purchase_missing_lot
  FROM public.live_spark_purchases p
  WHERE p.status = 'paid'
    AND NOT EXISTS (
      SELECT 1 FROM public.live_spark_lots l WHERE l.purchase_id = p.id
    );

  SELECT COUNT(*) INTO v_paid_purchase_missing_grant
  FROM public.live_spark_purchases p
  WHERE p.status = 'paid'
    AND NOT EXISTS (
      SELECT 1 FROM public.live_gift_ledger g
      WHERE g.entry_type = 'grant'
        AND g.reference_type = 'purchase'
        AND g.reference_id = p.id
    );

  SELECT COUNT(*) INTO v_purchase_lot_mismatches
  FROM public.live_spark_lots l
  LEFT JOIN public.live_spark_purchases p ON p.id = l.purchase_id
  WHERE l.purchase_id IS NOT NULL
    AND (
      p.id IS NULL
      OR l.source <> 'purchase'
      OR l.user_id IS DISTINCT FROM p.user_id
      OR l.granted_sparks <> p.sparks
    );

  -- Source breakdown columns were introduced with the creator-reward accrual
  -- migration. Exclude older gift rows whose source breakdown was not recorded.
  SELECT COUNT(*) INTO v_gift_amount_mismatches
  FROM public.live_gift_transactions gt
  WHERE gt.created_at >= TIMESTAMPTZ '2026-11-23 18:00:00+00'
    AND gt.total_sparks <> (
      gt.purchased_sparks_spent
      + gt.promotional_sparks_spent
      + gt.legacy_sparks_spent
    );

  SELECT COUNT(*) INTO v_gift_missing_spend_ledger
  FROM public.live_gift_transactions gt
  WHERE NOT EXISTS (
    SELECT 1 FROM public.live_gift_ledger g
    WHERE g.entry_type = 'spend'
      AND g.reference_type = 'gift'
      AND g.reference_id = gt.id
  );

  SELECT COUNT(*) INTO v_spend_ledger_missing_gift
  FROM public.live_gift_ledger g
  WHERE g.entry_type = 'spend'
    AND g.reference_type = 'gift'
    AND NOT EXISTS (
      SELECT 1 FROM public.live_gift_transactions gt WHERE gt.id = g.reference_id
    );

  SELECT COUNT(*) INTO v_purchased_spend_allocation_mismatches
  FROM public.live_gift_transactions gt
  LEFT JOIN (
    SELECT gift_transaction_id, SUM(sparks_spent)::bigint AS sparks_spent
    FROM public.live_spark_spend_allocations
    GROUP BY gift_transaction_id
  ) allocations ON allocations.gift_transaction_id = gt.id
  WHERE gt.created_at >= TIMESTAMPTZ '2026-11-23 18:00:00+00'
    AND gt.purchased_sparks_spent <> COALESCE(allocations.sparks_spent, 0);

  SELECT COUNT(*) INTO v_earning_missing_gift
  FROM public.live_creator_earnings_ledger e
  WHERE e.entry_type = 'earning'
    AND NOT EXISTS (
      SELECT 1 FROM public.live_gift_transactions gt
      WHERE gt.id = e.gift_transaction_id
    );

  SELECT COUNT(*) INTO v_earning_value_mismatches
  FROM public.live_creator_earnings_ledger e
  LEFT JOIN (
    SELECT gift_transaction_id, SUM(purchase_value_minor)::bigint AS purchase_value_minor
    FROM public.live_spark_spend_allocations
    GROUP BY gift_transaction_id
  ) allocations ON allocations.gift_transaction_id = e.gift_transaction_id
  WHERE e.entry_type = 'earning'
    AND e.gross_minor <> COALESCE(allocations.purchase_value_minor, 0);

  SELECT COUNT(*) INTO v_processing_payout_missing_transfer_code
  FROM public.live_creator_payouts p
  WHERE p.status = 'processing' AND p.provider_transfer_code IS NULL;

  SELECT COUNT(*) INTO v_paid_payout_missing_transfer_code
  FROM public.live_creator_payouts p
  WHERE p.status = 'paid' AND p.provider_transfer_code IS NULL;

  SELECT COUNT(*) INTO v_payout_beneficiary_mismatches
  FROM public.live_creator_payouts p
  LEFT JOIN public.live_payout_beneficiaries b ON b.id = p.beneficiary_id
  WHERE p.creator_id IS NOT NULL
    AND p.status IN ('requested', 'processing', 'paid')
    AND (
      b.id IS NULL
      OR b.creator_id IS DISTINCT FROM p.creator_id
      OR b.provider IS DISTINCT FROM p.provider
    );

  SELECT COUNT(*) INTO v_open_risk_events
  FROM public.live_purchase_risk_events WHERE status = 'open';

  SELECT COUNT(*) INTO v_unmatched_risk_events
  FROM public.live_purchase_risk_events WHERE status = 'unmatched';

  SELECT COUNT(*) INTO v_failed_risk_events
  FROM public.live_purchase_risk_events WHERE status = 'failed';

  SELECT COUNT(*), COUNT(*) FILTER (WHERE is_active)
  INTO v_spark_packages, v_active_spark_packages
  FROM public.live_spark_packages;

  SELECT COUNT(*) INTO v_active_reward_rules
  FROM public.live_creator_reward_rules WHERE is_active = true;

  SELECT COUNT(*) INTO v_paid_purchases
  FROM public.live_spark_purchases WHERE status = 'paid';

  SELECT COUNT(*) INTO v_gift_transactions
  FROM public.live_gift_transactions;

  SELECT COUNT(*) INTO v_creator_earnings
  FROM public.live_creator_earnings_ledger WHERE entry_type = 'earning';

  SELECT COUNT(*) INTO v_payouts
  FROM public.live_creator_payouts;

  v_issue_count :=
    v_wallet_lot_balance_mismatches
    + v_paid_purchase_missing_lot
    + v_paid_purchase_missing_grant
    + v_purchase_lot_mismatches
    + v_gift_amount_mismatches
    + v_gift_missing_spend_ledger
    + v_spend_ledger_missing_gift
    + v_purchased_spend_allocation_mismatches
    + v_earning_missing_gift
    + v_earning_value_mismatches
    + v_processing_payout_missing_transfer_code
    + v_paid_payout_missing_transfer_code
    + v_payout_beneficiary_mismatches;

  RETURN jsonb_build_object(
    'checkedAt', now(),
    'healthy', v_issue_count = 0,
    'issueCount', v_issue_count,
    'riskClear', (v_open_risk_events + v_unmatched_risk_events + v_failed_risk_events) = 0,
    'openPurchaseRiskEvents', v_open_risk_events,
    'unmatchedPurchaseRiskEvents', v_unmatched_risk_events,
    'failedPurchaseRiskEvents', v_failed_risk_events,
    'configuration', jsonb_build_object(
      'sparkPackagesConfigured', v_spark_packages,
      'activeSparkPackages', v_active_spark_packages,
      'activeCreatorRewardRules', v_active_reward_rules
    ),
    'recordCounts', jsonb_build_object(
      'paidPurchases', v_paid_purchases,
      'giftTransactions', v_gift_transactions,
      'creatorEarnings', v_creator_earnings,
      'payouts', v_payouts
    ),
    'checks', jsonb_build_object(
      'walletLotBalanceMismatches', v_wallet_lot_balance_mismatches,
      'paidPurchaseMissingLot', v_paid_purchase_missing_lot,
      'paidPurchaseMissingGrant', v_paid_purchase_missing_grant,
      'purchaseLotMismatches', v_purchase_lot_mismatches,
      'giftAmountMismatches', v_gift_amount_mismatches,
      'giftMissingSpendLedger', v_gift_missing_spend_ledger,
      'spendLedgerMissingGift', v_spend_ledger_missing_gift,
      'purchasedSpendAllocationMismatches', v_purchased_spend_allocation_mismatches,
      'earningMissingGift', v_earning_missing_gift,
      'earningValueMismatches', v_earning_value_mismatches,
      'processingPayoutMissingTransferCode', v_processing_payout_missing_transfer_code,
      'paidPayoutMissingTransferCode', v_paid_payout_missing_transfer_code,
      'payoutBeneficiaryMismatches', v_payout_beneficiary_mismatches
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_live_economy()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_live_economy()
  TO service_role;

COMMIT;
