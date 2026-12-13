-- Durable Status reply/reaction notification delivery with bounded retries and per-minute grouping.
BEGIN;

CREATE TABLE IF NOT EXISTS public.status_activity_push_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_table text NOT NULL CHECK(source_table IN ('status_replies','status_reactions')),
  source_id uuid NOT NULL,
  status_id uuid NOT NULL REFERENCES public.status_updates(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  activity_type text NOT NULL CHECK(activity_type IN ('status_reply','status_reaction')),
  dedupe_key text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','sent','skipped','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 10),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source_table,source_id),
  CHECK((state='processing') = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS status_activity_push_outbox_due_idx
  ON public.status_activity_push_outbox(available_at,created_at)
  WHERE state IN ('pending','processing');
ALTER TABLE public.status_activity_push_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.status_activity_push_outbox FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON TABLE public.status_activity_push_outbox TO service_role;

-- Replace the previous best-effort pg_net callback with a durable enqueue.
-- A dedupe key groups repeated actions by the same actor/status/type for one minute.
CREATE OR REPLACE FUNCTION public.notify_status_activity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_activity_type text; v_actor_id uuid; v_source_id uuid; v_dedupe_key text;
BEGIN
  IF TG_TABLE_NAME='status_replies' THEN
    v_activity_type:='status_reply'; v_actor_id:=NEW.sender_id; v_source_id:=NEW.id;
  ELSIF TG_TABLE_NAME='status_reactions' THEN
    v_activity_type:='status_reaction'; v_actor_id:=NEW.viewer_id; v_source_id:=gen_random_uuid();
  ELSE
    RETURN NEW;
  END IF;
  IF NEW.status_id IS NULL OR v_actor_id IS NULL OR v_source_id IS NULL THEN RETURN NEW; END IF;
  v_dedupe_key:=NEW.status_id::text||':'||v_actor_id::text||':'||v_activity_type||':'||
    floor(extract(epoch FROM now())/60)::bigint::text;
  INSERT INTO public.status_activity_push_outbox(
    source_table,source_id,status_id,actor_id,activity_type,dedupe_key
  ) VALUES(TG_TABLE_NAME,v_source_id,NEW.status_id,v_actor_id,v_activity_type,v_dedupe_key)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS on_status_reply_created ON public.status_replies;
CREATE TRIGGER on_status_reply_created AFTER INSERT ON public.status_replies
FOR EACH ROW EXECUTE FUNCTION public.notify_status_activity();
DROP TRIGGER IF EXISTS on_status_reaction_created ON public.status_reactions;
CREATE TRIGGER on_status_reaction_created AFTER INSERT ON public.status_reactions
FOR EACH ROW EXECUTE FUNCTION public.notify_status_activity();

CREATE OR REPLACE FUNCTION public.claim_status_activity_push_deliveries(p_limit integer DEFAULT 50)
RETURNS TABLE(
  delivery_id uuid,status_id uuid,actor_id uuid,activity_type text,
  attempts integer,lease_token uuid
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT o.id FROM public.status_activity_push_outbox o
    WHERE (o.state='pending' AND o.available_at<=now())
       OR (o.state='processing' AND o.lease_expires_at<=now())
    ORDER BY o.available_at,o.created_at,o.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit,50),1),100)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.status_activity_push_outbox o
  SET state='processing',attempts=LEAST(o.attempts+1,10),lease_token=gen_random_uuid(),
      lease_expires_at=now()+interval '2 minutes',updated_at=now()
  FROM candidates c WHERE o.id=c.id
  RETURNING o.id,o.status_id,o.actor_id,o.activity_type,o.attempts,o.lease_token;
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_status_activity_push_delivery(
  p_delivery_id uuid,p_lease_token uuid,p_state text,p_last_error text DEFAULT NULL,
  p_next_attempt_at timestamptz DEFAULT NULL,p_sent_at timestamptz DEFAULT NULL
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
  IF p_delivery_id IS NULL OR p_lease_token IS NULL
     OR p_state NOT IN ('sent','skipped','pending','dead')
     OR (p_state='pending' AND p_next_attempt_at IS NULL)
     OR (p_last_error IS NOT NULL AND length(p_last_error)>300) THEN
    RAISE EXCEPTION 'Invalid Status activity delivery completion' USING ERRCODE='22023';
  END IF;
  UPDATE public.status_activity_push_outbox
  SET state=p_state,last_error=NULLIF(p_last_error,''),
      available_at=COALESCE(p_next_attempt_at,available_at),
      sent_at=CASE WHEN p_state='sent' THEN COALESCE(p_sent_at,now()) ELSE sent_at END,
      lease_token=NULL,lease_expires_at=NULL,updated_at=now()
  WHERE id=p_delivery_id AND state='processing' AND lease_token=p_lease_token;
  RETURN FOUND;
END;
$function$;

REVOKE ALL ON FUNCTION public.notify_status_activity() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.claim_status_activity_push_deliveries(integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.complete_status_activity_push_delivery(uuid,uuid,text,text,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_status_activity_push_deliveries(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_status_activity_push_delivery(uuid,uuid,text,text,timestamptz,timestamptz) TO service_role;

COMMENT ON TABLE public.status_activity_push_outbox IS
  'Durable, lease-claimed Status activity push outbox with retries and one-minute actor/status grouping.';
COMMENT ON FUNCTION public.notify_status_activity() IS
  'Enqueues minimal Status reply/reaction identifiers for durable backend delivery; never calls the network from a database trigger.';

COMMIT;
