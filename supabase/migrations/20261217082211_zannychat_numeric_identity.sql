-- Permanent numeric ZannyChat identity for every authenticated account.
-- IDs are public lookup handles, not credentials. The auth trigger assigns them;
-- the backfill preserves every existing auth/profile UUID and all related rows.
BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS zannychat_id text;

CREATE UNIQUE INDEX IF NOT EXISTS profiles_zannychat_id_unique
  ON public.profiles (zannychat_id)
  WHERE zannychat_id IS NOT NULL;

-- Provision an ID for existing profiles. Ten decimal digits are stored as text
-- so leading zeroes remain significant in the numeric keypad.
DO $block$
DECLARE
  v_profile_id uuid;
  v_candidate text;
  v_assigned boolean;
BEGIN
  FOR v_profile_id IN
    SELECT id FROM public.profiles
    WHERE zannychat_id IS NULL OR btrim(zannychat_id) = ''
    ORDER BY id
  LOOP
    v_assigned := false;
    WHILE NOT v_assigned LOOP
      v_candidate := lpad(floor(random() * 10000000000)::bigint::text, 10, '0');
      BEGIN
        UPDATE public.profiles
        SET zannychat_id = v_candidate
        WHERE id = v_profile_id
          AND (zannychat_id IS NULL OR btrim(zannychat_id) = '');
        v_assigned := FOUND;
      EXCEPTION WHEN unique_violation THEN
        -- Generate another candidate if an extraordinarily rare collision occurs.
        v_assigned := false;
      END;
    END LOOP;
  END LOOP;
END;
$block$;

ALTER TABLE public.profiles
  ALTER COLUMN zannychat_id SET NOT NULL;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_zannychat_id_format
  CHECK (zannychat_id ~ '^[0-9]{10}$');

-- Extend the existing auth trigger without changing its privacy-safe username
-- behaviour. Existing IDs are immutable and are never regenerated on login.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_name text;
  v_base text;
  v_username text;
  v_zannychat_id text;
  v_attempt integer := 0;
BEGIN
  v_name := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    'ZannyChat User'
  );

  v_base := left(regexp_replace(lower(v_name), '[^a-z0-9_]', '', 'g'), 14);
  IF length(v_base) < 3 THEN
    v_base := 'zannyuser';
  END IF;
  v_username := v_base || substr(replace(new.id::text, '-', ''), 1, 8);

  SELECT p.zannychat_id INTO v_zannychat_id
  FROM public.profiles p
  WHERE p.id = new.id;

  IF v_zannychat_id IS NULL THEN
    LOOP
      v_attempt := v_attempt + 1;
      IF v_attempt > 20 THEN
        RAISE EXCEPTION 'Unable to allocate a unique ZannyChat ID';
      END IF;
      v_zannychat_id := lpad(floor(random() * 10000000000)::bigint::text, 10, '0');
      BEGIN
        INSERT INTO public.profiles (id, name, username, zannychat_id)
        VALUES (new.id, v_name, v_username, v_zannychat_id)
        ON CONFLICT (id) DO UPDATE
          SET name = CASE
            WHEN public.profiles.name IS NULL OR btrim(public.profiles.name) = ''
              OR public.profiles.name = 'New user'
            THEN excluded.name
            ELSE public.profiles.name
          END,
          username = coalesce(nullif(btrim(public.profiles.username), ''), excluded.username),
          zannychat_id = coalesce(public.profiles.zannychat_id, excluded.zannychat_id);
        RETURN new;
      EXCEPTION WHEN unique_violation THEN
        v_zannychat_id := NULL;
      END;
    END LOOP;
  END IF;

  INSERT INTO public.profiles (id, name, username, zannychat_id)
  VALUES (new.id, v_name, v_username, v_zannychat_id)
  ON CONFLICT (id) DO UPDATE
    SET name = CASE
      WHEN public.profiles.name IS NULL OR btrim(public.profiles.name) = ''
        OR public.profiles.name = 'New user'
      THEN excluded.name
      ELSE public.profiles.name
    END,
    username = coalesce(nullif(btrim(public.profiles.username), ''), excluded.username),
    zannychat_id = coalesce(public.profiles.zannychat_id, excluded.zannychat_id);

  RETURN new;
END;
$function$;

-- A profile owner may edit display fields, but never their permanent ID.
CREATE OR REPLACE FUNCTION public.guard_zannychat_id_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.zannychat_id IS DISTINCT FROM NEW.zannychat_id THEN
    RAISE EXCEPTION 'ZannyChat ID is permanent and cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS profiles_zannychat_id_immutable ON public.profiles;
CREATE TRIGGER profiles_zannychat_id_immutable
  BEFORE UPDATE OF zannychat_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_zannychat_id_immutable();

-- Only the authenticated owner can read their own ID through this RPC.
CREATE OR REPLACE FUNCTION public.get_my_zannychat_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p.zannychat_id
  FROM public.profiles p
  WHERE p.id = auth.uid();
$function$;

REVOKE ALL ON FUNCTION public.get_my_zannychat_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_zannychat_id() TO authenticated;

-- Exact numeric lookup. Shares the existing people-search quota and applies
-- the same profile visibility, contacts-only and bidirectional block rules.
CREATE OR REPLACE FUNCTION public.lookup_public_profile_by_zannychat_id(p_zannychat_id text)
RETURNS TABLE (
  id uuid,
  name text,
  username text,
  avatar_color text,
  avatar_url text,
  status text,
  online boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_viewer uuid := auth.uid();
  v_query text := coalesce(btrim(p_zannychat_id), '');
  v_window timestamptz := pg_catalog.date_trunc('minute', pg_catalog.clock_timestamp());
  v_request_count integer;
BEGIN
  IF v_viewer IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF v_query !~ '^[0-9]{10}$' THEN
    RETURN;
  END IF;

  INSERT INTO public.people_search_limits (user_id, window_started_at, request_count)
  VALUES (v_viewer, v_window, 1)
  ON CONFLICT (user_id) DO UPDATE
    SET window_started_at = CASE
          WHEN public.people_search_limits.window_started_at < v_window THEN v_window
          ELSE public.people_search_limits.window_started_at
        END,
        request_count = CASE
          WHEN public.people_search_limits.window_started_at < v_window THEN 1
          ELSE public.people_search_limits.request_count + 1
        END
  RETURNING request_count INTO v_request_count;

  IF v_request_count > 30 THEN
    RAISE EXCEPTION 'People search rate limit exceeded' USING ERRCODE = '42900';
  END IF;

  RETURN QUERY
  SELECT p.id, p.name, p.username, p.avatar_color,
    CASE WHEN public.can_view_profile_avatar(p.id) THEN p.avatar_url ELSE NULL END,
    p.status,
    CASE WHEN coalesce(d.show_online_status, true) THEN p.online ELSE false END
  FROM public.profiles p
  LEFT JOIN public.profile_details d ON d.user_id = p.id
  WHERE p.zannychat_id = v_query
    AND p.id <> v_viewer
    AND coalesce(d.profile_visibility, 'everyone') <> 'nobody'
    AND (
      coalesce(d.profile_visibility, 'everyone') <> 'contacts'
      OR EXISTS (
        SELECT 1
        FROM public.conversation_participants mine
        JOIN public.conversation_participants theirs
          ON theirs.conversation_id = mine.conversation_id
        WHERE mine.user_id = v_viewer
          AND theirs.user_id = p.id
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.blocked_users b
      WHERE (b.blocker_id = v_viewer AND b.blocked_id = p.id)
         OR (b.blocker_id = p.id AND b.blocked_id = v_viewer)
    )
  LIMIT 1;
END;
$function$;

REVOKE ALL ON FUNCTION public.lookup_public_profile_by_zannychat_id(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_public_profile_by_zannychat_id(text) TO authenticated;

COMMIT;
