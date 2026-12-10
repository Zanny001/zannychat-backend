const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210120000_crown_access_in_app_invites.sql'), 'utf8');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/adminStaffInvitations.js'), 'utf8');
const lifecycle = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210122000_crown_access_invitation_lifecycle.sql'), 'utf8');
const manualClaim = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210123000_crown_access_manual_verified_claim.sql'), 'utf8');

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

test('verified existing members receive in-app delivery and unknown members get a manual no-SMTP handoff', () => {
  assert.match(route, /get_verified_platform_member_id/);
  assert.match(route, /delivery: 'in_app'/);
  assert.match(route, /delivery: 'manual_verified_account'/);
  assert.doesNotMatch(route, /inviteUserByEmail|signInWithOtp/);
});

test('invitation acceptance requires verified identity and a separate strong password', () => {
  assert.match(route, /user\.email_confirmed_at/);
  assert.match(route, /password\.length < 16/);
  assert.match(route, /accept_platform_admin_invite/);
});

test('Crown Access acceptance is bound to the originally selected verified member', () => {
  assert.match(lifecycle, /v_invite\.recipient_user_id IS NOT NULL AND v_invite\.recipient_user_id <> p_user_id/i);
  assert.match(lifecycle, /v_invite\.declined_at IS NOT NULL/i);
});

test('admin invitation queue exposes decline state and recipient delivery mode', () => {
  assert.match(lifecycle, /recipient_user_id uuid, declined_at timestamptz/i);
  assert.match(route, /row\.declined_at \? 'declined'/);
  assert.match(route, /delivery: 'in_app'/);
});

test('manual invitations are claimed only after a verified email match', () => {
  assert.match(manualClaim, /u\.email_confirmed_at IS NOT NULL/i);
  assert.match(manualClaim, /lower\(i\.email\) = v_email/i);
  assert.match(manualClaim, /SET recipient_user_id = p_user_id/i);
});
