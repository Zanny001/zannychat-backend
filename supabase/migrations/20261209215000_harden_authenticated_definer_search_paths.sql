-- Remove the exposed public schema from SECURITY DEFINER function resolution.
-- Every relation and non-catalog helper in these routines is schema-qualified.
-- The empty path prevents future public objects from shadowing dependencies.
ALTER FUNCTION public.can_view_status(uuid, uuid) SET search_path = '';
ALTER FUNCTION public.create_conversation_event(uuid, text, timestamptz, text, text) SET search_path = '';
ALTER FUNCTION public.get_conversation_read_state(uuid) SET search_path = '';
ALTER FUNCTION public.get_my_read_cursors() SET search_path = '';
ALTER FUNCTION public.get_public_profile_details(uuid) SET search_path = '';
ALTER FUNCTION public.get_visible_presence() SET search_path = '';
ALTER FUNCTION public.get_visible_profile_avatar_path(uuid) SET search_path = '';
ALTER FUNCTION public.get_visible_profile_cover_path(uuid) SET search_path = '';
ALTER FUNCTION public.heartbeat_presence(boolean) SET search_path = '';
ALTER FUNCTION public.respond_to_conversation_event(uuid, text) SET search_path = '';
