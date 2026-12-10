const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210120000_crown_access_in_app_invites.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/adminStaffInvitations.js'), 'utf8');

test('Crown Access binds invitations only to verified matching member identities', () => {
  assert.match(migration, /recipient_user_id uuid REFERENCES auth\.users\(id\)/i);
  assert.match(migration, /u\.email_confirmed_at IS NOT NULL/i);
  assert.match(migration, /lower\(u\.email\) = lower\(i\.email\)/i);
  assert.match(migration, /i\.recipient_user_id = p_user_id/i);
});

test('Crown Access member inbox is scoped to authenticated verified identity', () => {
  assert.match(route, /router\.get\('\/mine'/);
  assert.match(route, /supabaseAdmin\.auth\.getUser\(accessToken\)/);
  assert.match(route, /list_my_platform_admin_invites/);
  assert.match(route, /router\.post\('\/decline'/);
  assert.match(route, /decline_platform_admin_invite/);
});

test('existing verified members receive in-app delivery without outbound SMTP', () => {
  assert.match(route, /get_verified_platform_member_id/);
  assert.match(route, /delivery: 'in_app'/);
  assert.ok(route.indexOf('get_verified_platform_member_id') < route.indexOf('inviteUserByEmail'));
});

test('invitation acceptance still requires verified identity and a separate password', () => {
  assert.match(route, /user\?\.email_confirmed_at/);
  assert.match(route, /password\.length < 16/);
  assert.match(route, /accept_platform_admin_invite/);
});
