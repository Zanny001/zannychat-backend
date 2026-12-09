const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261209234200_platform_finance_economy_manage_permission.sql'),
  'utf8',
);

describe('finance economy management permission', () => {
  test('grants the new management scope only to the existing super-admin role', () => {
    expect(migration).toMatch(/'super_admin', 'finance\.economy\.manage'/);
    expect(migration).not.toMatch(/finance_analyst|payout_reviewer|finance\.payouts\.review/);
  });

  test('does not enable payouts or change any settlement gates', () => {
    expect(migration).not.toMatch(/LIVE_PAYOUTS_ENABLED|LIVE_CREATOR_REVENUE_SETTLEMENT_READY/);
    expect(migration).not.toMatch(/finance\.payouts\.execute|finance\.payouts\.review/);
  });
});
