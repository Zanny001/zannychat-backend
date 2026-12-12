-- Private creator/business verification workflow and privacy-safe Status channel sharing.
BEGIN;

CREATE TABLE IF NOT EXISTS private.creator_verification_applications (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 applicant_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 applicant_type text NOT NULL CHECK(applicant_type IN ('individual','business')),
 display_name text NOT NULL CHECK(char_length(btrim(display_name)) BETWEEN 2 AND 100),
 legal_name text NOT NULL CHECK(char_length(btrim(legal_name)) BETWEEN 2 AND 150),
 business_name text,
 country_code text NOT NULL CHECK(country_code ~ '^[A-Z]{2}$'),
 website_url text,
 social_links jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(social_links)='object'),
 statement text NOT NULL CHECK(char_length(btrim(statement)) BETWEEN 20 AND 1500),
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','in_review','needs_more_info','approved','rejected','withdrawn')),
 reviewer_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 reviewer_notes text,
 review_reason text,
 submitted_at timestamptz,
 reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(applicant_type <> 'business' OR char_length(btrim(COALESCE(business_name,''))) BETWEEN 2 AND 150),
 CHECK(website_url IS NULL OR (length(website_url)<=300 AND website_url ~ '^https://'))
);
CREATE INDEX IF NOT EXISTS creator_verification_review_queue_idx ON private.creator_verification_applications(status,submitted_at,created_at) WHERE status IN ('submitted','in_review','needs_more_info');
CREATE INDEX IF NOT EXISTS creator_verification_applicant_idx ON private.creator_verification_applications(applicant_id,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS creator_verification_one_active_idx ON private.creator_verification_applications(applicant_id) WHERE status IN ('draft','submitted','in_review','needs_more_info');

CREATE TABLE IF NOT EXISTS private.creator_verification_evidence (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 application_id uuid NOT NULL REFERENCES private.creator_verification_applications(id) ON DELETE CASCADE,
 applicant_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 storage_path text NOT NULL UNIQUE,
 evidence_kind text NOT NULL CHECK(evidence_kind IN ('identity','business_registration','portfolio','social_presence','other')),
 mime_type text NOT NULL CHECK(mime_type IN ('image/jpeg','image/png','application/pdf')),
 byte_size bigint NOT NULL CHECK(byte_size BETWEEN 1 AND 10485760),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS private.creator_verification_audit (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 application_id uuid NOT NULL REFERENCES private.creator_verification_applications(id) ON DELETE CASCADE,
 actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
 action text NOT NULL CHECK(action IN ('application_created','application_updated','evidence_added','application_submitted','review_started','more_info_requested','application_approved','application_rejected','application_withdrawn')),
 details jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS creator_verification_evidence_app_idx ON private.creator_verification_evidence(application_id,created_at);
CREATE INDEX IF NOT EXISTS creator_verification_audit_app_idx ON private.creator_verification_audit(application_id,created_at DESC);
ALTER TABLE private.creator_verification_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.creator_verification_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.creator_verification_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.creator_verification_applications,private.creator_verification_evidence,private.creator_verification_audit FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE private.creator_verification_applications,private.creator_verification_evidence TO service_role;
GRANT SELECT,INSERT ON TABLE private.creator_verification_audit TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE TABLE IF NOT EXISTS public.creator_verified_publishers (
 user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
 applicant_type text NOT NULL CHECK(applicant_type IN ('individual','business')),
 display_name text NOT NULL,
 business_name text,
 country_code text NOT NULL CHECK(country_code ~ '^[A-Z]{2}$'),
 website_url text,
 verified_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.creator_verified_publishers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS creator_verified_publishers_public_read ON public.creator_verified_publishers;
CREATE POLICY creator_verified_publishers_public_read ON public.creator_verified_publishers FOR SELECT TO anon,authenticated USING(true);
REVOKE ALL ON TABLE public.creator_verified_publishers FROM PUBLIC,anon,authenticated;
GRANT SELECT ON TABLE public.creator_verified_publishers TO anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.creator_verified_publishers TO service_role;

INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
VALUES('creator-verification-evidence','creator-verification-evidence',false,10485760,ARRAY['image/jpeg','image/png','application/pdf'])
ON CONFLICT(id) DO UPDATE SET public=false,file_size_limit=10485760,allowed_mime_types=ARRAY['image/jpeg','image/png','application/pdf'];

CREATE OR REPLACE FUNCTION private.prevent_creator_verification_audit_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path TO ''
AS $function$ BEGIN RAISE EXCEPTION 'Creator verification audit is append-only' USING ERRCODE='55000'; END; $function$;
DROP TRIGGER IF EXISTS creator_verification_audit_append_only ON private.creator_verification_audit;
CREATE TRIGGER creator_verification_audit_append_only BEFORE UPDATE OR DELETE ON private.creator_verification_audit FOR EACH ROW EXECUTE FUNCTION private.prevent_creator_verification_audit_mutation();

CREATE OR REPLACE FUNCTION public.create_creator_verification_draft(
 p_actor_id uuid,p_applicant_type text,p_display_name text,p_legal_name text,p_business_name text,
 p_country_code text,p_website_url text,p_social_links jsonb,p_statement text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_id uuid;
BEGIN
 IF p_actor_id IS NULL
 OR COALESCE(p_applicant_type,'') NOT IN ('individual','business')
 OR char_length(btrim(COALESCE(p_display_name,''))) < 2 OR char_length(btrim(COALESCE(p_display_name,''))) > 100
 OR char_length(btrim(COALESCE(p_legal_name,''))) < 2 OR char_length(btrim(COALESCE(p_legal_name,''))) > 150
 OR p_country_code IS NULL OR char_length(p_country_code) <> 2 OR p_country_code <> upper(p_country_code) OR p_country_code ~ '[^A-Z]'
 OR char_length(btrim(COALESCE(p_statement,''))) < 20 OR char_length(btrim(COALESCE(p_statement,''))) > 1500
 OR (p_applicant_type='business' AND (char_length(btrim(COALESCE(p_business_name,''))) < 2 OR char_length(btrim(COALESCE(p_business_name,''))) > 150))
 OR (p_website_url IS NOT NULL AND (length(p_website_url)>300 OR left(p_website_url,8)<>'https://'))
 OR jsonb_typeof(COALESCE(p_social_links,'{}'::jsonb))<>'object' THEN
  RAISE EXCEPTION 'Invalid creator verification application' USING ERRCODE='22023';
 END IF;
 INSERT INTO private.creator_verification_applications(applicant_id,applicant_type,display_name,legal_name,business_name,country_code,website_url,social_links,statement)
 VALUES(p_actor_id,p_applicant_type,btrim(p_display_name),btrim(p_legal_name),NULLIF(btrim(COALESCE(p_business_name,'')),''),
 p_country_code,NULLIF(btrim(COALESCE(p_website_url,'')),''),COALESCE(p_social_links,'{}'::jsonb),btrim(p_statement))
 RETURNING id INTO v_id;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action) VALUES(v_id,p_actor_id,'application_created');
 RETURN v_id;
END; $function$;

CREATE OR REPLACE FUNCTION public.add_creator_verification_evidence(
 p_actor_id uuid,p_application_id uuid,p_storage_path text,p_evidence_kind text,p_mime_type text,p_byte_size bigint
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_id uuid;
BEGIN
 IF p_actor_id IS NULL OR p_application_id IS NULL OR p_storage_path IS NULL
 OR p_storage_path !~ ('^'||p_actor_id::text||'/'||p_application_id::text||'/[A-Za-z0-9._-]{1,120}$')
 OR p_evidence_kind NOT IN ('identity','business_registration','portfolio','social_presence','other')
 OR p_mime_type NOT IN ('image/jpeg','image/png','application/pdf') OR p_byte_size NOT BETWEEN 1 AND 10485760 THEN
  RAISE EXCEPTION 'Invalid creator verification evidence' USING ERRCODE='22023';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM private.creator_verification_applications a WHERE a.id=p_application_id AND a.applicant_id=p_actor_id AND a.status IN('draft','needs_more_info'))
 THEN RAISE EXCEPTION 'Verification draft not found' USING ERRCODE='P0002'; END IF;
 IF (SELECT count(*) FROM private.creator_verification_evidence e WHERE e.application_id=p_application_id) >= 5
 THEN RAISE EXCEPTION 'A maximum of five evidence files is allowed' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM storage.objects o WHERE o.bucket_id='creator-verification-evidence' AND o.name=p_storage_path
 AND COALESCE(o.metadata->>'mimetype','')=p_mime_type AND COALESCE((o.metadata->>'size')::bigint,0)=p_byte_size)
 THEN RAISE EXCEPTION 'Uploaded evidence could not be verified' USING ERRCODE='22023'; END IF;
 INSERT INTO private.creator_verification_evidence(application_id,applicant_id,storage_path,evidence_kind,mime_type,byte_size)
 VALUES(p_application_id,p_actor_id,p_storage_path,p_evidence_kind,p_mime_type,p_byte_size) RETURNING id INTO v_id;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details)
 VALUES(p_application_id,p_actor_id,'evidence_added',jsonb_build_object('evidenceKind',p_evidence_kind,'mimeType',p_mime_type,'byteSize',p_byte_size));
 RETURN v_id;
END; $function$;

CREATE OR REPLACE FUNCTION public.update_creator_verification_draft(
 p_actor_id uuid,p_application_id uuid,p_applicant_type text,p_display_name text,p_legal_name text,
 p_business_name text,p_country_code text,p_website_url text,p_social_links jsonb,p_statement text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
 IF p_actor_id IS NULL OR p_application_id IS NULL
 OR COALESCE(p_applicant_type,'') NOT IN('individual','business')
 OR char_length(btrim(COALESCE(p_display_name,''))) < 2 OR char_length(btrim(COALESCE(p_display_name,''))) > 100
 OR char_length(btrim(COALESCE(p_legal_name,''))) < 2 OR char_length(btrim(COALESCE(p_legal_name,''))) > 150
 OR p_country_code IS NULL OR char_length(p_country_code) <> 2 OR p_country_code <> upper(p_country_code) OR p_country_code ~ '[^A-Z]'
 OR char_length(btrim(COALESCE(p_statement,''))) < 20 OR char_length(btrim(COALESCE(p_statement,''))) > 1500
 OR (p_applicant_type='business' AND (char_length(btrim(COALESCE(p_business_name,''))) < 2 OR char_length(btrim(COALESCE(p_business_name,''))) > 150))
 OR (p_website_url IS NOT NULL AND (length(p_website_url)>300 OR left(p_website_url,8)<>'https://'))
 OR jsonb_typeof(COALESCE(p_social_links,'{}'::jsonb))<>'object' THEN
  RAISE EXCEPTION 'Invalid creator verification application' USING ERRCODE='22023';
 END IF;
 UPDATE private.creator_verification_applications SET
 applicant_type=p_applicant_type,display_name=btrim(p_display_name),legal_name=btrim(p_legal_name),
 business_name=NULLIF(btrim(COALESCE(p_business_name,'')),''),country_code=p_country_code,
 website_url=NULLIF(btrim(COALESCE(p_website_url,'')),''),social_links=COALESCE(p_social_links,'{}'::jsonb),
 statement=btrim(p_statement),updated_at=now()
 WHERE id=p_application_id AND applicant_id=p_actor_id AND status IN('draft','needs_more_info');
 IF NOT FOUND THEN RAISE EXCEPTION 'Verification draft not found or no longer editable' USING ERRCODE='P0002'; END IF;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action)
 VALUES(p_application_id,p_actor_id,'application_updated');
 RETURN true;
END; $function$;

CREATE OR REPLACE FUNCTION public.submit_creator_verification_application(p_actor_id uuid,p_application_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_count integer;
BEGIN
 SELECT count(*) INTO v_count FROM private.creator_verification_evidence e
 WHERE e.application_id=p_application_id AND e.applicant_id=p_actor_id;
 IF v_count NOT BETWEEN 1 AND 5 THEN
  RAISE EXCEPTION 'Add between one and five evidence files before submitting' USING ERRCODE='22023';
 END IF;
 UPDATE private.creator_verification_applications
 SET status='submitted',submitted_at=now(),updated_at=now()
 WHERE id=p_application_id AND applicant_id=p_actor_id AND status IN('draft','needs_more_info');
 IF NOT FOUND THEN RAISE EXCEPTION 'Verification draft not found or already submitted' USING ERRCODE='P0002'; END IF;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action)
 VALUES(p_application_id,p_actor_id,'application_submitted');
 RETURN true;
END; $function$;

CREATE OR REPLACE FUNCTION public.list_my_creator_verification_applications(p_actor_id uuid)
RETURNS TABLE(application_id uuid,applicant_type text,display_name text,legal_name text,business_name text,country_code text,website_url text,social_links jsonb,statement text,status text,reviewer_notes text,submitted_at timestamptz,reviewed_at timestamptz,created_at timestamptz,evidence_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT a.id,a.applicant_type,a.display_name,a.legal_name,a.business_name,a.country_code,a.website_url,a.social_links,a.statement,a.status,
 CASE WHEN a.status IN('needs_more_info','rejected') THEN a.reviewer_notes ELSE NULL END,a.submitted_at,a.reviewed_at,a.created_at,
 (SELECT count(*) FROM private.creator_verification_evidence e WHERE e.application_id=a.id)
 FROM private.creator_verification_applications a WHERE a.applicant_id=p_actor_id ORDER BY a.created_at DESC LIMIT 20;
$function$;

CREATE OR REPLACE FUNCTION public.list_admin_creator_verification_applications(p_status text DEFAULT NULL,p_limit integer DEFAULT 25,p_offset integer DEFAULT 0)
RETURNS TABLE(application_id uuid,applicant_id uuid,applicant_type text,display_name text,legal_name text,business_name text,country_code text,website_url text,social_links jsonb,statement text,status text,reviewer_notes text,submitted_at timestamptz,created_at timestamptz,evidence_count bigint,total_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT a.id,a.applicant_id,a.applicant_type,a.display_name,a.legal_name,a.business_name,a.country_code,a.website_url,a.social_links,a.statement,a.status,a.reviewer_notes,a.submitted_at,a.created_at,
 (SELECT count(*) FROM private.creator_verification_evidence e WHERE e.application_id=a.id),count(*) OVER()::bigint
 FROM private.creator_verification_applications a
 WHERE a.status IN('submitted','in_review','needs_more_info','approved','rejected') AND (p_status IS NULL OR a.status=p_status)
 ORDER BY a.submitted_at NULLS LAST,a.created_at LIMIT LEAST(GREATEST(COALESCE(p_limit,25),1),50) OFFSET LEAST(GREATEST(COALESCE(p_offset,0),0),10000);
$function$;

CREATE OR REPLACE FUNCTION public.list_creator_verification_evidence(p_application_id uuid)
RETURNS TABLE(evidence_id uuid,evidence_kind text,storage_path text,mime_type text,byte_size bigint,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT e.id,e.evidence_kind,e.storage_path,e.mime_type,e.byte_size,e.created_at
 FROM private.creator_verification_evidence e
 WHERE e.application_id=p_application_id
 ORDER BY e.created_at
 LIMIT 5;
$function$;

CREATE OR REPLACE FUNCTION public.review_creator_verification_application(p_actor_id uuid,p_application_id uuid,p_decision text,p_reason text,p_reviewer_notes text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_app private.creator_verification_applications%ROWTYPE;
BEGIN
 IF p_actor_id IS NULL OR p_application_id IS NULL OR p_decision NOT IN('in_review','needs_more_info','approved','rejected')
 OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 5 AND 500 OR (p_reviewer_notes IS NOT NULL AND char_length(p_reviewer_notes)>2000)
 THEN RAISE EXCEPTION 'Invalid creator verification review' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_app FROM private.creator_verification_applications WHERE id=p_application_id FOR UPDATE;
 IF NOT FOUND OR v_app.status NOT IN('submitted','in_review','needs_more_info') THEN RAISE EXCEPTION 'Creator verification application is not reviewable' USING ERRCODE='P0002'; END IF;
 UPDATE private.creator_verification_applications SET status=p_decision,reviewer_id=p_actor_id,reviewer_notes=p_reviewer_notes,review_reason=btrim(p_reason),
 reviewed_at=CASE WHEN p_decision IN('approved','rejected') THEN now() ELSE NULL END,updated_at=now() WHERE id=p_application_id;
 IF p_decision='approved' THEN
  INSERT INTO public.creator_verified_publishers(user_id,applicant_type,display_name,business_name,country_code,website_url,verified_at)
  VALUES(v_app.applicant_id,v_app.applicant_type,v_app.display_name,v_app.business_name,v_app.country_code,v_app.website_url,now())
  ON CONFLICT(user_id) DO UPDATE SET applicant_type=EXCLUDED.applicant_type,display_name=EXCLUDED.display_name,business_name=EXCLUDED.business_name,country_code=EXCLUDED.country_code,website_url=EXCLUDED.website_url,verified_at=now();
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'application_approved',jsonb_build_object('reason',btrim(p_reason)));
 ELSIF p_decision='rejected' THEN
  -- Rejection of a new or renewal application must not silently revoke an
  -- already-approved publisher badge. Revocation is a separate audited action.
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'application_rejected',jsonb_build_object('reason',btrim(p_reason)));
 ELSIF p_decision='needs_more_info' THEN
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'more_info_requested',jsonb_build_object('reason',btrim(p_reason)));
 ELSE
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'review_started',jsonb_build_object('reason',btrim(p_reason)));
 END IF;
 PERFORM public.record_admin_audit_event(p_actor_id,'platform.creator_verification.review','creator_verification_application',p_application_id,btrim(p_reason),NULL,'success',jsonb_build_object('decision',p_decision,'applicantId',v_app.applicant_id));
 RETURN true;
END; $function$;

INSERT INTO private.platform_admin_role_permissions(role_key,permission_key) VALUES
 ('super_admin','creator.verification.read'),('super_admin','creator.verification.review'),
 ('creator_operations','creator.verification.read'),('creator_operations','creator.verification.review')
ON CONFLICT DO NOTHING;

ALTER TABLE public.channel_posts ADD COLUMN IF NOT EXISTS status_id uuid REFERENCES public.status_updates(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS channel_posts_one_status_share_idx ON public.channel_posts(channel_id,status_id) WHERE status_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS channel_posts_status_id_idx ON public.channel_posts(status_id) WHERE status_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_status_channel_share(p_actor_id uuid,p_status_id uuid,p_channel_id uuid,p_caption text DEFAULT NULL)
RETURNS public.channel_posts LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_status public.status_updates%ROWTYPE; v_channel public.channels%ROWTYPE; v_post public.channel_posts%ROWTYPE; v_body text;
BEGIN
 IF p_actor_id IS NULL OR p_status_id IS NULL OR p_channel_id IS NULL OR (p_caption IS NOT NULL AND char_length(btrim(p_caption))>1000)
 THEN RAISE EXCEPTION 'Invalid Status community share' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_status FROM public.status_updates WHERE id=p_status_id AND user_id=p_actor_id AND expires_at>now()
 AND (scheduled_at IS NULL OR scheduled_at<=now()) AND audience='public' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Only your active public Status can be shared to a channel' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.status_discovery_preferences WHERE user_id=p_actor_id AND discoverable=true)
 THEN RAISE EXCEPTION 'Enable public Status discovery before sharing to a channel' USING ERRCODE='42501'; END IF;
 SELECT * INTO v_channel FROM public.channels WHERE id=p_channel_id FOR UPDATE;
 IF NOT FOUND OR v_channel.owner_id<>p_actor_id THEN RAISE EXCEPTION 'Only the channel owner can share a Status to this channel' USING ERRCODE='42501'; END IF;
 v_body:=COALESCE(NULLIF(btrim(p_caption),''),'Shared a Status');
 INSERT INTO public.channel_posts(channel_id,author_id,body,status_id) VALUES(p_channel_id,p_actor_id,v_body,p_status_id)
 ON CONFLICT(channel_id,status_id) WHERE status_id IS NOT NULL DO NOTHING RETURNING * INTO v_post;
 IF NOT FOUND THEN SELECT * INTO v_post FROM public.channel_posts WHERE channel_id=p_channel_id AND status_id=p_status_id; END IF;
 RETURN v_post;
END; $function$;

REVOKE ALL ON FUNCTION private.prevent_creator_verification_audit_mutation() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.create_creator_verification_draft(uuid,text,text,text,text,text,text,jsonb,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.add_creator_verification_evidence(uuid,uuid,text,text,text,bigint) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.update_creator_verification_draft(uuid,uuid,text,text,text,text,text,text,jsonb,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.submit_creator_verification_application(uuid,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_my_creator_verification_applications(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_admin_creator_verification_applications(text,integer,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_creator_verification_evidence(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.review_creator_verification_application(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.create_status_channel_share(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_creator_verification_draft(uuid,text,text,text,text,text,text,jsonb,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.add_creator_verification_evidence(uuid,uuid,text,text,text,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_creator_verification_draft(uuid,uuid,text,text,text,text,text,text,jsonb,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_creator_verification_application(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_my_creator_verification_applications(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_admin_creator_verification_applications(text,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_creator_verification_evidence(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.review_creator_verification_application(uuid,uuid,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_status_channel_share(uuid,uuid,uuid,text) TO service_role;

COMMENT ON TABLE private.creator_verification_applications IS 'Private reviewed applications for creator and business publisher verification.';
COMMENT ON TABLE private.creator_verification_evidence IS 'Private evidence metadata; objects live in a private Storage bucket.';
COMMENT ON TABLE public.creator_verified_publishers IS 'Public-safe badge metadata for approved creator and business publishers.';
COMMENT ON COLUMN public.channel_posts.status_id IS 'Optional source Status for a community share; deleting the source deletes the share.';

COMMIT;

 OR p_statement IS NULL OR char_length(btrim(p_statement)) NOT BETWEEN 20 AND 1500
 OR (p_applicant_type='business' AND char_length(btrim(COALESCE(p_business_name,''))) NOT BETWEEN 2 AND 150)
 OR (p_website_url IS NOT NULL AND (length(p_website_url)>300 OR p_website_url !~ '^https://'))
 OR jsonb_typeof(COALESCE(p_social_links,'{}'::jsonb))<>'object' THEN
  RAISE EXCEPTION 'Invalid creator verification application' USING ERRCODE='22023';
 END IF;
 UPDATE private.creator_verification_applications SET
 applicant_type=p_applicant_type,display_name=btrim(p_display_name),legal_name=btrim(p_legal_name),
 business_name=NULLIF(btrim(COALESCE(p_business_name,'')),''),country_code=p_country_code,
 website_url=NULLIF(btrim(COALESCE(p_website_url,'')),''),social_links=COALESCE(p_social_links,'{}'::jsonb),
 statement=btrim(p_statement),updated_at=now()
 WHERE id=p_application_id AND applicant_id=p_actor_id AND status IN('draft','needs_more_info');
 IF NOT FOUND THEN RAISE EXCEPTION 'Verification draft not found or no longer editable' USING ERRCODE='P0002'; END IF;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action)
 VALUES(p_application_id,p_actor_id,'application_updated');
 RETURN true;
END; $function$;

CREATE OR REPLACE FUNCTION public.submit_creator_verification_application(p_actor_id uuid,p_application_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_count integer;
BEGIN
 SELECT count(*) INTO v_count FROM private.creator_verification_evidence e WHERE e.application_id=p_application_id AND e.applicant_id=p_actor_id;
 IF v_count NOT BETWEEN 1 AND 5 THEN RAISE EXCEPTION 'Add between one and five evidence files before submitting' USING ERRCODE='22023'; END IF;
 UPDATE private.creator_verification_applications SET status='submitted',submitted_at=now(),updated_at=now()
 WHERE id=p_application_id AND applicant_id=p_actor_id AND status IN('draft','needs_more_info');
 IF NOT FOUND THEN RAISE EXCEPTION 'Verification draft not found or already submitted' USING ERRCODE='P0002'; END IF;
 INSERT INTO private.creator_verification_audit(application_id,actor_id,action) VALUES(p_application_id,p_actor_id,'application_submitted');
 RETURN true;
END; $function$;

CREATE OR REPLACE FUNCTION public.list_my_creator_verification_applications(p_actor_id uuid)
RETURNS TABLE(application_id uuid,applicant_type text,display_name text,legal_name text,business_name text,country_code text,website_url text,social_links jsonb,statement text,status text,reviewer_notes text,submitted_at timestamptz,reviewed_at timestamptz,created_at timestamptz,evidence_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT a.id,a.applicant_type,a.display_name,a.legal_name,a.business_name,a.country_code,a.website_url,a.social_links,a.statement,a.status,
 CASE WHEN a.status IN('needs_more_info','rejected') THEN a.reviewer_notes ELSE NULL END,a.submitted_at,a.reviewed_at,a.created_at,
 (SELECT count(*) FROM private.creator_verification_evidence e WHERE e.application_id=a.id)
 FROM private.creator_verification_applications a WHERE a.applicant_id=p_actor_id ORDER BY a.created_at DESC LIMIT 20;
$function$;

CREATE OR REPLACE FUNCTION public.list_admin_creator_verification_applications(p_status text DEFAULT NULL,p_limit integer DEFAULT 25,p_offset integer DEFAULT 0)
RETURNS TABLE(application_id uuid,applicant_id uuid,applicant_type text,display_name text,legal_name text,business_name text,country_code text,website_url text,social_links jsonb,statement text,status text,reviewer_notes text,submitted_at timestamptz,created_at timestamptz,evidence_count bigint,total_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT a.id,a.applicant_id,a.applicant_type,a.display_name,a.legal_name,a.business_name,a.country_code,a.website_url,a.social_links,a.statement,a.status,a.reviewer_notes,a.submitted_at,a.created_at,
 (SELECT count(*) FROM private.creator_verification_evidence e WHERE e.application_id=a.id),count(*) OVER()::bigint
 FROM private.creator_verification_applications a
 WHERE a.status IN('submitted','in_review','needs_more_info','approved','rejected') AND (p_status IS NULL OR a.status=p_status)
 ORDER BY a.submitted_at NULLS LAST,a.created_at LIMIT LEAST(GREATEST(COALESCE(p_limit,25),1),50) OFFSET LEAST(GREATEST(COALESCE(p_offset,0),0),10000);
$function$;

CREATE OR REPLACE FUNCTION public.list_creator_verification_evidence(p_application_id uuid)
RETURNS TABLE(evidence_id uuid,evidence_kind text,storage_path text,mime_type text,byte_size bigint,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT e.id,e.evidence_kind,e.storage_path,e.mime_type,e.byte_size,e.created_at
 FROM private.creator_verification_evidence e
 WHERE e.application_id=p_application_id
 ORDER BY e.created_at
 LIMIT 5;
$function$;

CREATE OR REPLACE FUNCTION public.review_creator_verification_application(p_actor_id uuid,p_application_id uuid,p_decision text,p_reason text,p_reviewer_notes text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_app private.creator_verification_applications%ROWTYPE;
BEGIN
 IF p_actor_id IS NULL OR p_application_id IS NULL OR p_decision NOT IN('in_review','needs_more_info','approved','rejected')
 OR p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 5 AND 500 OR (p_reviewer_notes IS NOT NULL AND char_length(p_reviewer_notes)>2000)
 THEN RAISE EXCEPTION 'Invalid creator verification review' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_app FROM private.creator_verification_applications WHERE id=p_application_id FOR UPDATE;
 IF NOT FOUND OR v_app.status NOT IN('submitted','in_review','needs_more_info') THEN RAISE EXCEPTION 'Creator verification application is not reviewable' USING ERRCODE='P0002'; END IF;
 UPDATE private.creator_verification_applications SET status=p_decision,reviewer_id=p_actor_id,reviewer_notes=p_reviewer_notes,review_reason=btrim(p_reason),
 reviewed_at=CASE WHEN p_decision IN('approved','rejected') THEN now() ELSE NULL END,updated_at=now() WHERE id=p_application_id;
 IF p_decision='approved' THEN
  INSERT INTO public.creator_verified_publishers(user_id,applicant_type,display_name,business_name,country_code,website_url,verified_at)
  VALUES(v_app.applicant_id,v_app.applicant_type,v_app.display_name,v_app.business_name,v_app.country_code,v_app.website_url,now())
  ON CONFLICT(user_id) DO UPDATE SET applicant_type=EXCLUDED.applicant_type,display_name=EXCLUDED.display_name,business_name=EXCLUDED.business_name,country_code=EXCLUDED.country_code,website_url=EXCLUDED.website_url,verified_at=now();
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'application_approved',jsonb_build_object('reason',btrim(p_reason)));
 ELSIF p_decision='rejected' THEN
  DELETE FROM public.creator_verified_publishers WHERE user_id=v_app.applicant_id;
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'application_rejected',jsonb_build_object('reason',btrim(p_reason)));
 ELSIF p_decision='needs_more_info' THEN
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'more_info_requested',jsonb_build_object('reason',btrim(p_reason)));
 ELSE
  INSERT INTO private.creator_verification_audit(application_id,actor_id,action,details) VALUES(p_application_id,p_actor_id,'review_started',jsonb_build_object('reason',btrim(p_reason)));
 END IF;
 PERFORM public.record_admin_audit_event(p_actor_id,'platform.creator_verification.review','creator_verification_application',p_application_id,btrim(p_reason),NULL,'success',jsonb_build_object('decision',p_decision,'applicantId',v_app.applicant_id));
 RETURN true;
END; $function$;

INSERT INTO private.platform_admin_role_permissions(role_key,permission_key) VALUES
 ('super_admin','creator.verification.read'),('super_admin','creator.verification.review'),
 ('creator_operations','creator.verification.read'),('creator_operations','creator.verification.review')
ON CONFLICT DO NOTHING;

ALTER TABLE public.channel_posts ADD COLUMN IF NOT EXISTS status_id uuid REFERENCES public.status_updates(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS channel_posts_one_status_share_idx ON public.channel_posts(channel_id,status_id) WHERE status_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS channel_posts_status_id_idx ON public.channel_posts(status_id) WHERE status_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_status_channel_share(p_actor_id uuid,p_status_id uuid,p_channel_id uuid,p_caption text DEFAULT NULL)
RETURNS public.channel_posts LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE v_status public.status_updates%ROWTYPE; v_channel public.channels%ROWTYPE; v_post public.channel_posts%ROWTYPE; v_body text;
BEGIN
 IF p_actor_id IS NULL OR p_status_id IS NULL OR p_channel_id IS NULL OR (p_caption IS NOT NULL AND char_length(btrim(p_caption))>1000)
 THEN RAISE EXCEPTION 'Invalid Status community share' USING ERRCODE='22023'; END IF;
 SELECT * INTO v_status FROM public.status_updates WHERE id=p_status_id AND user_id=p_actor_id AND expires_at>now()
 AND (scheduled_at IS NULL OR scheduled_at<=now()) AND audience='public' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Only your active public Status can be shared to a channel' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.status_discovery_preferences WHERE user_id=p_actor_id AND discoverable=true)
 THEN RAISE EXCEPTION 'Enable public Status discovery before sharing to a channel' USING ERRCODE='42501'; END IF;
 SELECT * INTO v_channel FROM public.channels WHERE id=p_channel_id FOR UPDATE;
 IF NOT FOUND OR v_channel.owner_id<>p_actor_id THEN RAISE EXCEPTION 'Only the channel owner can share a Status to this channel' USING ERRCODE='42501'; END IF;
 v_body:=COALESCE(NULLIF(btrim(p_caption),''),'Shared a Status');
 INSERT INTO public.channel_posts(channel_id,author_id,body,status_id) VALUES(p_channel_id,p_actor_id,v_body,p_status_id)
 ON CONFLICT(channel_id,status_id) WHERE status_id IS NOT NULL DO NOTHING RETURNING * INTO v_post;
 IF NOT FOUND THEN SELECT * INTO v_post FROM public.channel_posts WHERE channel_id=p_channel_id AND status_id=p_status_id; END IF;
 RETURN v_post;
END; $function$;

REVOKE ALL ON FUNCTION private.prevent_creator_verification_audit_mutation() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.create_creator_verification_draft(uuid,text,text,text,text,text,text,jsonb,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.add_creator_verification_evidence(uuid,uuid,text,text,text,bigint) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.submit_creator_verification_application(uuid,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_my_creator_verification_applications(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_admin_creator_verification_applications(text,integer,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.list_creator_verification_evidence(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.review_creator_verification_application(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.create_status_channel_share(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_creator_verification_draft(uuid,text,text,text,text,text,text,jsonb,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.add_creator_verification_evidence(uuid,uuid,text,text,text,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_creator_verification_application(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_my_creator_verification_applications(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_admin_creator_verification_applications(text,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_creator_verification_evidence(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.review_creator_verification_application(uuid,uuid,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_status_channel_share(uuid,uuid,uuid,text) TO service_role;

COMMENT ON TABLE private.creator_verification_applications IS 'Private reviewed applications for creator and business publisher verification.';
COMMENT ON TABLE private.creator_verification_evidence IS 'Private evidence metadata; objects live in a private Storage bucket.';
COMMENT ON TABLE public.creator_verified_publishers IS 'Public-safe badge metadata for approved creator and business publishers.';
COMMENT ON COLUMN public.channel_posts.status_id IS 'Optional source Status for a community share; deleting the source deletes the share.';

COMMIT;
