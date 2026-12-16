const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const migration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261216162309_scheduled_calls.sql'),'utf8');
const startMigration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261216205229_scheduled_call_start_join.sql'),'utf8');
const cancelMigration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261216205855_scheduled_call_cancel_after_start_guard.sql'),'utf8');
const capacityMigration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261216210502_scheduled_call_group_capacity_guard.sql'),'utf8');
const startCapacityMigration=fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261216211251_scheduled_call_start_capacity_guard.sql'),'utf8');
const route=fs.readFileSync(path.join(__dirname,'../src/routes/scheduledCalls.js'),'utf8');
const worker=fs.readFileSync(path.join(__dirname,'../src/jobs/scheduledCallDeliveries.js'),'utf8');
const index=fs.readFileSync(path.join(__dirname,'../src/index.js'),'utf8');
test('scheduled calls persist IANA timezone, type and bounded future start',()=>{assert.match(migration,/CREATE TABLE public\.scheduled_calls/);assert.match(migration,/time_zone text NOT NULL/);assert.match(migration,/call_type text NOT NULL CHECK/);assert.match(migration,/pg_catalog\.pg_timezone_names/);assert.match(migration,/p_starts_at<pg_catalog\.now\(\)\+interval '5 minutes'/);assert.match(migration,/p_starts_at>pg_catalog\.now\(\)\+interval '90 days'/);assert.match(migration,/v_call\.starts_at-o\.minutes\*interval '1 minute'>=pg_catalog\.now\(\)/);});
test('invitees are unique existing accounts, capped and privacy checked',()=>{assert.match(capacityMigration,/cardinality\(v_ids\)>15/);assert.match(migration,/LEFT JOIN auth\.users/);assert.match(migration,/public\.blocked_users/);assert.match(route,/evaluateCallInvitePrivacy/);assert.match(route,/invitees\.length>15/);});
test('schedule and delivery tables are RLS protected and RPCs service-only',()=>{assert.match(migration,/ENABLE ROW LEVEL SECURITY/);assert.match(migration,/REVOKE ALL ON public\.scheduled_calls/);assert.match(migration,/GRANT ALL ON public\.scheduled_calls[\s\S]*TO service_role/);assert.match(migration,/REVOKE ALL ON FUNCTION public\.create_scheduled_call[\s\S]*authenticated/);assert.match(migration,/SET search_path=''/);});
test('delivery claims are leased, retryable, block-aware and never auto-dial',()=>{assert.match(migration,/FOR UPDATE OF d SKIP LOCKED/);assert.match(migration,/d\.attempts<8/);assert.match(migration,/claimed_at<pg_catalog\.now\(\)-interval '5 minutes'/);assert.match(worker,/claim_scheduled_call_deliveries/);assert.doesNotMatch(worker,/create_call|start_call|livekit-token/i);});
test('authenticated endpoints cover list, create, respond and organizer cancellation',()=>{assert.match(route,/router\.use\(requireAuth/);assert.match(route,/Intl\.DateTimeFormat/);assert.match(route,/router\.get\('\//);assert.match(route,/visibleAfter=new Date\(Date\.now\(\)-240\*60\*1000\)/);assert.ok(route.includes('!row.started_at'));assert.match(route,/duration_minutes\|\|60/);assert.match(route,/router\.post\('\//);assert.match(route,/router\.post\('\/:scheduleId\/respond'/);assert.match(route,/router\.delete\('\/:scheduleId'/);assert.match(route,/\.is\('started_at',null\)/);assert.match(route,/scheduled_call_cancelled/);assert.match(route,/notification_type','reminder'/);});
test('scheduled delivery worker sends typed invite/reminder payloads and is mounted',()=>{assert.match(worker,/scheduled_call_invite/);assert.match(worker,/scheduled_call_reminder/);assert.match(worker,/status:\s*'sent'/);assert.match(index,/startScheduledCallDeliveryWorker\(\)/);});

test('scheduled calls provision one shared group conversation for organizer and accepted invitees',()=>{
 assert.ok(startMigration.includes('ADD COLUMN conversation_id uuid REFERENCES public.conversations'));
 assert.ok(startMigration.includes('CREATE FUNCTION public.start_scheduled_call'));
 assert.ok(startMigration.includes('FOR UPDATE'));
 assert.ok(startMigration.includes("i.status='accepted'"));
 assert.ok(startMigration.includes("v_call.starts_at-interval '15 minutes'"));
 assert.ok(startMigration.includes('GRANT EXECUTE ON FUNCTION public.start_scheduled_call(uuid,uuid) TO service_role'));
 assert.ok(route.includes("router.post('/:scheduleId/start'"));
 assert.ok(route.includes('p_schedule_id:scheduleId,p_actor_id:req.user.id'));
 assert.ok(route.includes('conversationId,conversationName:call.title,callType:call.call_type'));
 assert.ok(route.includes("from('group_call_rooms')"));
 assert.ok(route.includes("in('status',['ringing','active'])"));
 assert.ok(route.includes('shouldCreateRoom:true'));
 assert.ok(route.includes('roomId:activeRoom.id'));
});

test('organizers cannot cancel a scheduled call after shared-call setup begins',()=>{
 assert.match(cancelMigration,/AND started_at IS NULL/);
 assert.match(cancelMigration,/REVOKE ALL ON FUNCTION public\.cancel_scheduled_call/);
 assert.match(cancelMigration,/GRANT EXECUTE ON FUNCTION public\.cancel_scheduled_call\(uuid,uuid\) TO service_role/);
 assert.match(route,/startedAt:row\.started_at\|\|null/);
});

test('scheduled group calls respect the 16-person group-call room capacity',()=>{
 assert.match(capacityMigration,/cardinality\(v_ids\)>15/);
 assert.match(capacityMigration,/maximum 15 for a 16-person group call/);
 assert.match(route,/invitees\.length>15/);
});

test('legacy schedules cannot start with more accepted invitees than group-call capacity',()=>{
 assert.match(startCapacityMigration,/v_invitee_count=0 OR v_invitee_count>15/);
 assert.match(startCapacityMigration,/1 to 15 accepted invitees/);
 assert.match(route,/exceeds 15 accepted invitees/);
});
