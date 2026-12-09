const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const customerRoute = read('src/routes/support.js');
const adminRoute = read('src/routes/platformAdmin.js');
const baseMigration = read('supabase/migrations/20261209165500_platform_support_case_management.sql');
const assigneeMigration = read('supabase/migrations/20261209165600_support_assignee_directory.sql');
const timelineMigration = read('supabase/migrations/20261209165700_support_case_timeline.sql');
const retentionMigration = read('supabase/migrations/20261209165800_support_message_author_retention.sql');
const metricsMigration = read('supabase/migrations/20261209165900_support_response_metrics.sql');
const migrations = [baseMigration, assigneeMigration, timelineMigration, retentionMigration, metricsMigration].join('\n');

test('customer support APIs require authentication, bind ownership to the verified actor and rate-limit intake', () => {
  assert.match(customerRoute, /router\.use\(requireAuth,/);
  assert.match(customerRoute, /windowMs: 60 \* 1000, max: 30/);
  assert.match(customerRoute, /windowMs: 60 \* 60 \* 1000, max: 5/);
  assert.match(customerRoute, /p_user_id: req\.user\.id/);
  assert.match(customerRoute, /p_case_id: caseId/);
  assert.doesNotMatch(customerRoute, /p_user_id:\s*req\.body/);
  assert.doesNotMatch(customerRoute, /req\.body\.(userId|user_id)/);
});

test('customer case reads and replies enforce ownership and hide internal staff notes', () => {
  assert.match(baseMigration, /function public\.get_my_support_case\(p_user_id uuid,p_case_id uuid\)/);
  assert.match(baseMigration, /where c\.user_id=p_user_id and c\.id=p_case_id/);
  assert.match(baseMigration, /function public\.list_my_support_messages\(p_user_id uuid,p_case_id uuid\)/);
  assert.match(baseMigration, /c\.user_id=p_user_id and m\.internal_note=false/);
  assert.match(baseMigration, /function public\.reply_my_support_case\(p_user_id uuid,p_case_id uuid,p_body text\)/);
  assert.match(baseMigration, /where c\.id=p_case_id and c\.user_id=p_user_id for update/);
  assert.match(baseMigration, /if v_case\.status='closed' then raise exception/);
  assert.match(baseMigration, /author_type,author_id,body\) values\(p_case_id,'user',p_user_id/);
});

test('staff support actions are permission-gated, reasoned and audited', () => {
  assert.match(adminRoute, /router\.get\('\/support\/cases', requirePlatformPermission\('support\.read'\)/);
  assert.match(adminRoute, /router\.get\('\/support\/cases\/:caseId', requirePlatformPermission\('support\.read'\)/);
  assert.match(adminRoute, /router\.patch\('\/support\/cases\/:caseId', requirePlatformPermission\('support\.manage'\)/);
  assert.match(adminRoute, /router\.post\('\/support\/cases\/:caseId\/messages', requirePlatformPermission\('support\.manage'\)/);
  assert.match(adminRoute, /p_actor_id: req\.user\.id/);
  assert.match(adminRoute, /reason\.length < 5/);
  assert.match(baseMigration, /s\.enabled=true and s\.role_key in \('support_agent','super_admin'\)/);
  assert.match(baseMigration, /record_admin_audit_event\(p_actor_id,'platform\.support\.case\.updated'/);
  assert.match(metricsMigration, /record_admin_audit_event\(p_actor_id,case when coalesce\(p_internal_note,false\)/);
});

test('staff internal notes never trigger customer push and public replies do', () => {
  const messageRoute = adminRoute.slice(adminRoute.indexOf("router.post('/support/cases/:caseId/messages'"), adminRoute.indexOf("router.get('/security/posture'"));
  assert.match(messageRoute, /p_internal_note: internalNote/);
  assert.match(messageRoute, /if \(!internalNote\)/);
  assert.match(messageRoute, /sendPushToUser/);
  assert.match(messageRoute, /skipped: internalNote/);
  assert.match(metricsMigration, /case when coalesce\(p_internal_note,false\) then status else 'waiting_on_user' end/);
  assert.match(metricsMigration, /first_staff_response_at=case when coalesce\(p_internal_note,false\) then first_staff_response_at/);
});

test('support records are private, RLS-enabled and service-role-only', () => {
  for (const table of ['platform_support_cases','platform_support_messages','platform_support_events']) {
    assert.ok(baseMigration.includes('alter table private.' + table + ' enable row level security'));
  }
  assert.match(baseMigration, /revoke all on table private\.platform_support_cases,private\.platform_support_messages,private\.platform_support_events from public,anon,authenticated,service_role/);
  assert.match(baseMigration, /grant select,insert,update,delete on table private\.platform_support_cases,private\.platform_support_messages,private\.platform_support_events to service_role/);
  for (const fn of ['create_support_case','list_my_support_cases','get_my_support_case','list_my_support_messages','reply_my_support_case','list_admin_support_cases','get_admin_support_case','list_admin_support_messages','update_admin_support_case']) {
    assert.match(migrations, new RegExp('grant execute on function public\\.' + fn + '\\('));
  }
  for (const fn of ['list_support_assignees','list_admin_support_events','add_admin_support_message','list_admin_support_metrics']) {
    assert.match(migrations, new RegExp('grant execute on function public\\.' + fn + '\\('));
    assert.match(migrations, new RegExp('revoke all on function public\\.' + fn + '\\('));
  }
  assert.match(retentionMigration, /on delete set null/);
});


test('support intake creates an explicitly automated acknowledgement without claiming human review', () => {
  const migration = read('supabase/migrations/20261209230000_support_auto_ack_and_case_archive.sql');
  assert.match(migration, /author_type in \('user','staff','system'\)/);
  assert.match(migration, /'system',null,v_ack,false/);
  assert.match(migration, /Automated acknowledgement/);
  assert.match(migration, /has not reviewed it yet/);
  assert.match(migration, /case.auto_acknowledged/);
  assert.doesNotMatch(migration, /set first_staff_response_at\s*=/);
});

test('customer support archive and hide states are per-user and preserve original support records', () => {
  const migration = read('supabase/migrations/20261209230000_support_auto_ack_and_case_archive.sql');
  const customerRoute = read('src/routes/support.js');
  assert.match(migration, /platform_support_case_user_state/);
  assert.match(migration, /primary key \(case_id,user_id\)/);
  assert.match(migration, /s\.hidden_at is null/);
  assert.match(migration, /set_my_support_case_state/);
  assert.match(migration, /Only resolved or closed support requests can be archived or removed/);
  assert.match(migration, /case\.user_/);
  assert.match(customerRoute, /list_my_support_cases_v2/);
  assert.match(customerRoute, /p_archived: archived/);
  assert.match(customerRoute, /router\.patch\('\/cases\/:caseId\/state'/);
  assert.match(customerRoute, /p_user_id: req\.user\.id, p_case_id: caseId, p_action: action/);
  assert.doesNotMatch(migration, /delete from private\.platform_support_cases/i);
});


test('support attachments are private, case-scoped, MIME-restricted and signed only after ownership checks', () => {
  const migration = read('supabase/migrations/20261209230000_support_auto_ack_and_case_archive.sql');
  assert.match(migration, /support-attachments','support-attachments',false,10485760/);
  assert.match(migration, /public\.can_access_support_attachment/);
  assert.match(migration, /revoke all on function public\.can_access_support_attachment\(uuid\) from public,anon,authenticated/);
  assert.match(migration, /grant execute on function public\.can_access_support_attachment\(uuid\) to authenticated/);
  assert.match(migration, /Support case owners can upload support attachments/);
  assert.match(migration, /Support case owners can read support attachments/);
  assert.match(migration, /p_attachments jsonb default '\[\]'/);
  assert.match(migration, /jsonb_array_length\(p_attachments\)>5/);
  assert.match(migration, /v_size > 10485760/);
  assert.match(migration, /v_mime is null[\s\S]*?v_mime not in/);
  assert.match(customerRoute, /validateSupportAttachments\(attachments, caseId, req\.user\.id\)/);
  assert.match(customerRoute, /p_attachments: attachments/);
  assert.match(customerRoute, /createSignedUrl\(path, 600, \{ download: true \}\)/);
  assert.match(adminRoute, /signAdminSupportAttachments/);
});


test('support attachment storage permits only owner-scoped upload, read and cleanup', () => {
  const migration = read('supabase/migrations/20261209230000_support_auto_ack_and_case_archive.sql');
  assert.match(migration, /Support case owners can upload support attachments/);
  assert.match(migration, /Support case owners can read support attachments/);
  assert.match(migration, /Support case owners can delete support attachments/);
  assert.match(migration, /can_delete_unattached_support_attachment/);
  assert.match(migration, /m\.attachments @> jsonb_build_array/);
  assert.match(migration, /bucket_id='support-attachments'/);
  assert.match(migration, /grant execute on function public\.can_access_support_attachment\(uuid\) to authenticated/);
  assert.match(migration, /revoke all on function public\.can_access_support_attachment\(uuid\) from public,anon,authenticated/);
});

test('staff attachment links validate case and owner path segments before signing', () => {
  assert.match(adminRoute, /const \[casePath, ownerId, fileName\] = path\.split\('\/'\)/);
  assert.match(adminRoute, /casePath !== caseId/);
  assert.match(adminRoute, /createSignedUrl\(path, 600, \{ download: true \}\)/);
  assert.match(customerRoute, /path\.startsWith\(caseId \+ '\/' \+ userId \+ '\/'\)/);
});


test('premium support migration is one complete transaction with three closed storage policies', () => {
  const migration = read('supabase/migrations/20261209230000_support_auto_ack_and_case_archive.sql');
  assert.equal((migration.match(/commit;/gi) || []).length, 1);
  assert.equal((migration.match(/create policy /gi) || []).length, 3);
  assert.equal((migration.match(/drop function if exists public\.list_my_support_messages/gi) || []).length, 1);
  assert.ok(migration.includes("and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}_[A-Za-z0-9._-]{1,120}$'\n);"));
});


test('support APIs remain compatible until the guarded database migration is applied', () => {
  assert.match(customerRoute, /isMissingSupportRpc/);
  assert.match(customerRoute, /rpc\('list_my_support_cases', \{ p_user_id: req\.user\.id \}\)/);
  assert.match(customerRoute, /attachments\.length === 0 && isMissingSupportRpc/);
  assert.match(customerRoute, /rpc\('reply_my_support_case', \{[\s\S]*?p_body: message,[\s\S]*?\}\)/);
});


test('support reply delivery reports when the customer has muted support notifications', () => {
  const messageRoute = adminRoute.slice(adminRoute.indexOf("router.post('/support/cases/:caseId/messages'"), adminRoute.indexOf("router.get('/security/posture'"));
  assert.match(messageRoute, /muted: Boolean\(result\?\.muted\)/);
  const pushClient = read('src/config/pushClient.js');
  assert.match(pushClient, /support_updates_enabled !== false/);
});
