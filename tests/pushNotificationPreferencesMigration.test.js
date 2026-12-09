const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(
  path.join(__dirname, '../supabase/migrations/20261209234500_notification_delivery_preferences.sql'),
  'utf8',
);

describe('per-device notification delivery preferences migration', () => {
  test('stores sound, support mute, quiet hours and timezone on each device token', () => {
    for (const column of ['sound_enabled', 'support_updates_enabled', 'quiet_hours_enabled', 'quiet_hours_start', 'quiet_hours_end', 'timezone']) {
      expect(migration).toMatch(new RegExp('add column if not exists ' + column));
    }
    expect(migration).toMatch(/alter table public\.push_tokens/i);
  });

  test('validates local clock values and bounds timezone identifiers', () => {
    expect(migration).toMatch(/quiet_hours_start ~ '\^\(\[01\]\[0-9\]\|2\[0-3\]\):\[0-5\]\[0-9\]\$'/);
    expect(migration).toMatch(/quiet_hours_end ~/);
    expect(migration).toMatch(/length\(timezone\) between 1 and 64/);
  });

  test('keeps existing owner-scoped token policies as the preference authorization boundary', () => {
    expect(migration).not.toMatch(/drop policy/i);
    expect(migration).not.toMatch(/create policy/i);
    expect(migration).toMatch(/users can change preferences only on their own registered device tokens/i);
  });
});
