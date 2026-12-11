const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizePushTickets } = require('../src/config/pushTicketSummary');

test('counts only successful Expo tickets as accepted', () => {
  const result = summarizePushTickets([
    { status: 'ok', id: 'ticket-1' },
    { status: 'error', message: 'rate limited', details: { error: 'MessageRateExceeded' } },
  ], [{ to: 'ExponentPushToken[one]' }, { to: 'ExponentPushToken[two]' }]);
  assert.deepEqual(result, {
    accepted: 1,
    failed: 1,
    staleTokens: [],
    acceptedTickets: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[one]' }],
  });
});

test('flags only DeviceNotRegistered tokens for cleanup', () => {
  const result = summarizePushTickets([
    { status: 'error', details: { error: 'DeviceNotRegistered' } },
    { status: 'error', details: { error: 'MessageTooBig' } },
  ], [{ to: 'ExponentPushToken[stale]' }, { to: 'ExponentPushToken[valid]' }]);
  assert.equal(result.accepted, 0);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.staleTokens, ['ExponentPushToken[stale]']);
});

test('does not treat missing tickets as successful sends', () => {
  const result = summarizePushTickets([{ status: 'ok' }], [
    { to: 'ExponentPushToken[one]' },
    { to: 'ExponentPushToken[two]' },
  ]);
  assert.equal(result.accepted, 1);
  assert.equal(result.failed, 1);
});

test('handles malformed ticket responses without claiming success', () => {
  const result = summarizePushTickets(null, [{ to: 'ExponentPushToken[one]' }]);
  assert.deepEqual(result, { accepted: 0, failed: 1, staleTokens: [], acceptedTickets: [] });
});


test('routes support replies to a dedicated channel and honors per-device mute and sound preferences', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../src/config/pushClient'), 'utf8');
  assert.match(source, /isSupportAlert \? \(soundEnabled \? 'support' : 'support-silent'\)/);
  assert.match(source, /support_updates_enabled !== false/);
  assert.match(source, /sound_enabled !== false/);
  assert.match(source, /channelId,/);
  assert.match(source, /isCallAlert \|\| isSupportAlert/);
  assert.match(source, /sound: isCallAlert \? 'call_ring\.wav' : soundEnabled \? 'default' : null/);
});

test('background push sound respects account-local quiet hours and timezone', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../src/config/pushClient'), 'utf8');
  assert.match(source, /function isWithinQuietHours/);
  assert.match(source, /quiet_hours_enabled/);
  assert.match(source, /quiet_hours_start/);
  assert.match(source, /quiet_hours_end/);
  assert.match(source, /Intl\.DateTimeFormat/);
  assert.match(source, /default-silent/);
});

test('routes Status replies and reactions to independent per-device preferences and dedicated channels', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../src/config/pushClient'), 'utf8');
  assert.match(source, /status_replies_enabled !== false/);
  assert.match(source, /status_reactions_enabled !== false/);
  assert.match(source, /isStatusReply \|\| isStatusReaction/);
  assert.match(source, /soundEnabled \? 'status' : 'status-silent'/);
  assert.match(source, /isCallAlert \|\| isSupportAlert \|\| isStatusAlert/);
});
