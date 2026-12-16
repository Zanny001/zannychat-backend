const { supabaseAdmin } = require('../config/supabaseAdmin');
const { sendPushToUser } = require('../config/pushClient');
async function runScheduledCallDeliveries({admin=supabaseAdmin,send=sendPushToUser,limit=50}={}) {
 if(!admin)return {claimed:0,sent:0,failed:0};
 const {data,error}=await admin.rpc('claim_scheduled_call_deliveries',{p_limit:limit});
 if(error)throw error;
 const rows=Array.isArray(data)?data:[];let sent=0,failed=0;
 for(const row of rows){
  const invite=row.notification_type==='invite',offset=Number(row.reminder_offset_minutes||0);
  const when=new Date(row.starts_at).toLocaleString('en-US',{timeZone:row.time_zone,dateStyle:'medium',timeStyle:'short'});
  let accepted=false;
  try{
   const result=await send(row.user_id,{
    title:invite?'Scheduled call invitation':'Your call starts soon',
    body:invite?'You were invited to '+(row.title||'a call')+' on '+when+'.':(row.title||'Your scheduled call')+' starts in '+offset+' minutes.',
    data:{type:invite?'scheduled_call_invite':'scheduled_call_reminder',scheduledCallId:row.schedule_id,callType:row.call_type,startsAt:row.starts_at,timeZone:row.time_zone}
   });
   accepted=Number(result?.sent||0)>0;
  }catch(sendError){console.warn('[scheduled-calls] push delivery failed:',sendError?.message||'provider error');}
  const now=new Date();
  const patch=accepted?{status:'sent',sent_at:now.toISOString(),last_error:null,updated_at:now.toISOString()}
   :{status:'failed',due_at:new Date(now.getTime()+120000).toISOString(),last_error:'No push device accepted the notification; retry is scheduled.',updated_at:now.toISOString()};
  const {error:updateError}=await admin.from('scheduled_call_delivery_outbox').update(patch).eq('id',row.delivery_id).eq('status','sending');
  if(updateError)throw updateError;
  if(accepted)sent++;else failed++;
 }
 return {claimed:rows.length,sent,failed};
}
function startScheduledCallDeliveryWorker(){
 let running=false;
 const tick=async()=>{if(running)return;running=true;try{const summary=await runScheduledCallDeliveries({limit:50});if(summary.claimed)console.info('[scheduled-calls] delivery batch',summary);}catch(error){console.error('[scheduled-calls] delivery worker failed:',error?.message||error);}finally{running=false;}};
 const timer=setInterval(tick,30000);timer.unref?.();
 const warmup=setTimeout(tick,15000);warmup.unref?.();return timer;
}
module.exports={runScheduledCallDeliveries,startScheduledCallDeliveryWorker};
