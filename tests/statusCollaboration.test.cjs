const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const migration = read('supabase/migrations/20261212153628_status_collaboration_invites.sql');
const route = read('src/routes/statusCollaboration.js');
const index = read('src/index.js');

test('Status collaboration data stays private and audit history is append-only', () => {
  assert.match(migration, /private\.status_collaboration_invites/i);
  assert.match(migration, /private\.status_collaboration_audit/i);
  assert.match(migration, /private\.status_collaboration_invite_deliveries/i);
  assert.match(migration, /status_collaboration_invites_enabled boolean not null default true/i);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /revoke all on table private\.status_collaboration_invites/i);
  assert.match(migration, /to service_role/i);
  assert.match(migration, /before update or delete on private\.status_collaboration_audit/i);
});

test('collaboration grants only accepted invitees visibility without bypassing blocks or exclusions', () => {
  assert.match(migration, /i\.state = 'accepted'/i);
  assert.match(migration, /i\.collaborator_id = p_viewer_id/i);
  assert.match(migration, /public\.blocked_users/i);
  assert.match(migration, /public\.status_excluded_users/i);
  assert.match(migration, /public\.can_view_status/i);
  assert.match(migration, /s\.audience = 'public'[\s\S]*?public\.status_discovery_preferences/i);
  assert.match(migration, /s\.scheduled_at is null or s\.scheduled_at <= pg_catalog\.now\(\)/i);
  assert.match(migration, /list_my_status_collaboration_permissions/i);
  assert.match(migration, /claim_status_collaboration_invite_deliveries/i);
  assert.match(migration, /complete_status_collaboration_invite_delivery/i);
});

test('text editing is scoped to the owner or accepted collaborators with explicit permission', () => {
  assert.match(migration, /i\.can_edit_text = true/i);
  assert.match(migration, /update_collaborative_status_text/i);
  assert.match(migration, /char_length[\s\S]*> 700/i);
  assert.match(migration, /Status collaboration is no longer available/i);
});

test('invitation creation prevents duplicate active invitations and rejects expired Statuses', () => {
  assert.match(migration, /expires_at > pg_catalog\.now\(\)/i);
  assert.match(migration, /state in \('declined', 'revoked'\)/i);
  assert.match(migration, /Pending active Status collaboration invitation not found/i);
});

test('API routes bind all operations to the authenticated actor and enforce validation', () => {
  assert.match(route, /router\.use\(requireAuth, makeLimiter/);
  assert.match(route, /p_owner_id: req\.user\.id/);
  assert.match(route, /p_collaborator_id: req\.user\.id/);
  assert.match(route, /p_actor_id: req\.user\.id/);
  assert.match(route, /STATUS_TEXT_LIMIT = 700/);
  assert.match(route, /router\.delete\('\/invites\/:inviteId'/);
  assert.match(route, /router\.patch\('\/invites\/:inviteId\/respond'/);
});

test('Status collaboration API is mounted', () => {
  assert.match(index, /require\('\.\/routes\/statusCollaboration'\)/);
  assert.match(index, /isFeatureEnabled\('STATUS_COLLABORATION_ENABLED'\)[\s\S]*?app\.use\('\/status\/collaboration', statusCollaborationRouter\)/);
  assert.match(index, /isFeatureEnabled\('STATUS_COLLABORATION_ENABLED'\)\) startStatusCollaborationInviteDeliveryWorker/);
});
