const express=require('express');
const {requireAuth}=require('../middleware/requireAuth');
const {makeLimiter}=require('../middleware/rateLimit');
const {supabaseAdmin}=require('../config/supabaseAdmin');
const {sendPushToUser}=require('../config/pushClient');
const {evaluateCallInvitePrivacy}=require('../utils/callInvitePrivacy.cjs');
const router=express.Router();
router.use(requireAuth,makeLimiter({windowMs:60000,max:20,error:'Scheduled calls are rate-limited.'}));
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
async function loadCallInvitePrivacyContext(callerId,inviteeIds){
 const ids=[...new Set((inviteeIds||[]).filter(id=>id&&id!==callerId))];
 if(!ids.length)return {profileDetails:[],membershipRows:[],blockedRows:[]};
 const [details,members,blocks]=await Promise.all([
  supabaseAdmin.from('profile_details').select('user_id,call_permission').in('user_id',ids),
  supabaseAdmin.from('conversation_participants').select('conversation_id,user_id').in('user_id',[callerId,...ids]),
  supabaseAdmin.from('blocked_users').select('blocker_id,blocked_id').or(`blocker_id.eq.${callerId},blocked_id.eq.${callerId}`)
 ]);
 if((details.error&&details.error.code!=='42P01')||members.error||blocks.error)throw new Error('Unable to check scheduled-call invitation permissions');
 return {profileDetails:details.error?[]:(details.data||[]),membershipRows:members.data||[],blockedRows:blocks.data||[]};
}
function shape(row,invitees,userId){
 const mine=invitees.find(item=>item.user_id===userId);
 return {id:row.id,organizerId:row.organizer_id,title:row.title,callType:row.call_type,startsAt:row.starts_at,timeZone:row.time_zone,durationMinutes:row.duration_minutes,startedAt:row.started_at||null,status:row.status,myStatus:row.organizer_id===userId?'organizer':mine?.status||null,invitees:invitees.map(item=>({userId:item.user_id,status:item.status}))};
}
router.get('/',async(req,res)=>{
 try{
  const visibleAfter=new Date(Date.now()-240*60*1000).toISOString();
  const [owned,invited]=await Promise.all([
   supabaseAdmin.from('scheduled_calls').select('*').eq('organizer_id',req.user.id).eq('status','scheduled').gt('starts_at',visibleAfter).order('starts_at').limit(50),
   supabaseAdmin.from('scheduled_call_invitees').select('schedule_id').eq('user_id',req.user.id).in('status',['invited','accepted']).limit(100)
  ]);
  if(owned.error||invited.error)throw owned.error||invited.error;
  const ids=[...new Set([...(owned.data||[]).map(x=>x.id),...(invited.data||[]).map(x=>x.schedule_id)])];
  if(!ids.length)return res.json({scheduledCalls:[]});
  const [calls,participants]=await Promise.all([
   supabaseAdmin.from('scheduled_calls').select('*').in('id',ids).eq('status','scheduled').gt('starts_at',visibleAfter).order('starts_at'),
   supabaseAdmin.from('scheduled_call_invitees').select('schedule_id,user_id,status').in('schedule_id',ids)
  ]);
  if(calls.error||participants.error)throw calls.error||participants.error;
  const now=Date.now();
  const visibleCalls=(calls.data||[]).filter(row=>Date.parse(row.starts_at)+Number(row.duration_minutes||60)*60000>now&&(row.organizer_id===req.user.id||!row.started_at||(participants.data||[]).some(item=>item.schedule_id===row.id&&item.user_id===req.user.id&&item.status==='accepted')));
  return res.json({scheduledCalls:visibleCalls.map(row=>shape(row,(participants.data||[]).filter(x=>x.schedule_id===row.id),req.user.id))});
 }catch(error){console.error('[scheduled-calls] list failed:',error?.message||error);return res.status(503).json({error:'Could not load scheduled calls'});}
});
router.post('/',async(req,res)=>{
 const body=req.body||{},allowed=new Set(['title','callType','startsAt','timeZone','durationMinutes','inviteeIds']);
 if(Object.keys(body).some(k=>!allowed.has(k)))return res.status(400).json({error:'Unexpected scheduled call field'});
 const title=body.title===undefined?'Scheduled call':(typeof body.title==='string'?body.title.trim():'');
 const callType=body.callType,startsAt=typeof body.startsAt==='string'&&/(?:Z|[+-]\d{2}:\d{2})$/i.test(body.startsAt)?Date.parse(body.startsAt):NaN;
 const timeZone=typeof body.timeZone==='string'?body.timeZone:'',duration=body.durationMinutes??60,invitees=body.inviteeIds??[];
 let zoneValid=false;try{new Intl.DateTimeFormat('en-US',{timeZone}).format(new Date());zoneValid=true;}catch(_){}
 if(!title||title.length>80||!['audio','video'].includes(callType)||!Number.isFinite(startsAt)||startsAt<Date.now()+300000||startsAt>Date.now()+90*86400000||!zoneValid||!Number.isInteger(duration)||duration<5||duration>240||!Array.isArray(invitees)||invitees.length>15||invitees.some(id=>!UUID.test(String(id)))||new Set(invitees).size!==invitees.length||invitees.includes(req.user.id))return res.status(400).json({error:'Scheduled calls support up to 15 invitees (16 people including the organizer)'});
 try{
  const privacyContext=await loadCallInvitePrivacyContext(req.user.id,invitees);
  const privacy=evaluateCallInvitePrivacy({callerId:req.user.id,inviteeIds:invitees,...privacyContext});
  if(!privacy.allowed)return res.status(403).json({error:privacy.reason});
  const {data,error}=await supabaseAdmin.rpc('create_scheduled_call',{p_organizer_id:req.user.id,p_title:title,p_call_type:callType,p_starts_at:new Date(startsAt).toISOString(),p_time_zone:timeZone,p_duration_minutes:duration,p_invitee_ids:invitees});
  if(error){if(error.code==='42501')return res.status(403).json({error:'An invitee is unavailable for this call'});if(error.code==='54000')return res.status(429).json({error:'You have reached the upcoming scheduled-call limit'});if(error.code==='22023')return res.status(400).json({error:'Invalid scheduled call details'});throw error;}
  return res.status(201).json({scheduledCall:shape(data,invitees.map(user_id=>({user_id,status:'invited'})),req.user.id)});
 }catch(error){console.error('[scheduled-calls] create failed:',error?.message||error);return res.status(503).json({error:'Could not schedule this call'});}
});
router.post('/:scheduleId/start',async(req,res)=>{
 const {scheduleId}=req.params;
 if(!UUID.test(scheduleId))return res.status(400).json({error:'Invalid scheduled call id'});
 try{
  const {data:conversationId,error}=await supabaseAdmin.rpc('start_scheduled_call',{p_schedule_id:scheduleId,p_actor_id:req.user.id});
  if(error){
   if(error.code==='P0001')return res.status(409).json({error:'This call is outside its start window, has no accepted invitees, exceeds 15 accepted invitees, or is no longer available'});
   if(error.code==='42501')return res.status(403).json({error:'Only the organizer or an accepted invitee can start this call'});
   throw error;
  }
  if(!conversationId)return res.status(409).json({error:'The scheduled call could not be prepared'});
  const {data:call,error:callError}=await supabaseAdmin.from('scheduled_calls')
   .select('id,organizer_id,title,call_type,starts_at,duration_minutes,conversation_id')
   .eq('id',scheduleId).eq('conversation_id',conversationId).maybeSingle();
  if(callError)throw callError;
  if(!call)return res.status(409).json({error:'The scheduled call is no longer available'});
  const {data:activeRoom,error:roomError}=await supabaseAdmin.from('group_call_rooms')
   .select('id,conversation_id,call_type,status')
   .eq('conversation_id',conversationId).in('status',['ringing','active'])
   .maybeSingle();
  if(roomError)throw roomError;
  if(activeRoom){
   return res.json({scheduleId,conversationId,roomId:activeRoom.id,conversationName:call.title,
    callType:activeRoom.call_type||call.call_type,startsAt:call.starts_at,durationMinutes:call.duration_minutes,roomReady:true});
  }
  if(req.user.id!==call.organizer_id){
   return res.status(409).json({error:'The organizer has not started this scheduled call yet. Please wait for the call invitation.'});
  }
  return res.json({scheduleId,conversationId,conversationName:call.title,callType:call.call_type,
   startsAt:call.starts_at,durationMinutes:call.duration_minutes,shouldCreateRoom:true});
 }catch(error){console.error('[scheduled-calls] start failed:',error?.message||error);return res.status(503).json({error:'Could not prepare this scheduled call'});}
});
router.post('/:scheduleId/respond',async(req,res)=>{
 const {scheduleId}=req.params,status=req.body?.status;
 if(!UUID.test(scheduleId)||!['accepted','declined'].includes(status)||Object.keys(req.body||{}).some(k=>k!=='status'))return res.status(400).json({error:'Invalid scheduled call response'});
 try{
  const {data:call,error:callError}=await supabaseAdmin.from('scheduled_calls').select('organizer_id,title').eq('id',scheduleId).eq('status','scheduled').is('started_at',null).gt('starts_at',new Date().toISOString()).maybeSingle();
  if(callError)throw callError;if(!call)return res.status(404).json({error:'Scheduled call invitation not found or no longer available'});
  const {data,error}=await supabaseAdmin.from('scheduled_call_invitees').update({status,updated_at:new Date().toISOString()}).eq('schedule_id',scheduleId).eq('user_id',req.user.id).eq('status','invited').select('schedule_id').maybeSingle();
  if(error)throw error;if(!data)return res.status(404).json({error:'Scheduled call invitation not found or already answered'});
  if(status==='declined'){const {error:deliveryError}=await supabaseAdmin.from('scheduled_call_delivery_outbox').update({status:'cancelled',updated_at:new Date().toISOString()}).eq('schedule_id',scheduleId).eq('user_id',req.user.id).eq('notification_type','reminder').in('status',['pending','failed','sending']);if(deliveryError)throw deliveryError;}
  void sendPushToUser(call.organizer_id,{title:status==='accepted'?'Scheduled call accepted':'Scheduled call declined',body:(call.title||'Your scheduled call')+(status==='accepted'?' was accepted.':' was declined.'),data:{type:'scheduled_call_response',scheduledCallId:scheduleId,status}}).catch(()=>{});
  return res.json({scheduleId,status});
 }catch(error){console.error('[scheduled-calls] response failed:',error?.message||error);return res.status(503).json({error:'Could not update the scheduled call invitation'});}
});
router.delete('/:scheduleId',async(req,res)=>{
 const {scheduleId}=req.params;if(!UUID.test(scheduleId))return res.status(400).json({error:'Invalid scheduled call id'});
 try{
  const {data:invitees,error:inviteError}=await supabaseAdmin.from('scheduled_call_invitees').select('user_id').eq('schedule_id',scheduleId).in('status',['invited','accepted']);
  if(inviteError)throw inviteError;
  const {data,error}=await supabaseAdmin.rpc('cancel_scheduled_call',{p_schedule_id:scheduleId,p_organizer_id:req.user.id});
  if(error)throw error;if(data!==true)return res.status(404).json({error:'Scheduled call not found or cannot be cancelled'});
  await Promise.allSettled((invitees||[]).map(row=>sendPushToUser(row.user_id,{title:'Scheduled call cancelled',body:'The organizer cancelled this scheduled call.',data:{type:'scheduled_call_cancelled',scheduledCallId:scheduleId}})));
  return res.json({cancelled:true,scheduleId});
 }catch(error){console.error('[scheduled-calls] cancellation failed:',error?.message||error);return res.status(503).json({error:'Could not cancel the scheduled call'});}
});
module.exports=router;
